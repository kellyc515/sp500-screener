/**
 * SEC EDGAR adapter. Free, no API key, no daily quota - the primary source
 * for fundamentals now. Supplies name/sector and computes roe/debtEquity from
 * raw filed figures. Also derives secEps/secBookValuePerShare as a fallback
 * input for the orchestrator's price-based pe/pb computation (SEC has no
 * price itself - that still has to come from Finnhub/FMP).
 */

const fs = require('fs');
const path = require('path');
const { createHttpClient } = require('./httpClient');
const { requireSecUserAgent } = require('./secContact');

// SEC requires a descriptive User-Agent (app name + contact) on every request,
// or it returns 403. Comes only from the SEC_USER_AGENT setting.
const SEC_USER_AGENT = requireSecUserAgent();

const SEC_WWW = 'https://www.sec.gov';
const SEC_DATA = 'https://data.sec.gov';
const CACHE_DIR = path.join(__dirname, '..', 'cache');
const CIK_MAP_FILE = path.join(CACHE_DIR, 'sec-cik-map.json');
const CIK_MAP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // ticker/CIK assignments barely ever change

// SEC's fair-use guidance caps shared traffic at ~10 req/sec; pacing well under that.
const client = createHttpClient({
  name: 'sec',
  pacingMs: 250,
  maxAttempts: 2,
  treatAny429AsQuota: false, // SEC 429s are pure rate limiting, not a "you're out for the day" signal
  headers: { 'User-Agent': SEC_USER_AGENT, Accept: 'application/json' },
});

const num = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

/* ---- ticker -> CIK map: fetched once, cached for a month ---- */
let cikMapPromise = null;

function readCikMapCache() {
  if (!fs.existsSync(CIK_MAP_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(CIK_MAP_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeCikMapCache(data) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = CIK_MAP_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, CIK_MAP_FILE);
}

async function loadOrFetchCikMap() {
  const cached = readCikMapCache();
  if (cached && cached.updatedAt) {
    const age = Date.now() - new Date(cached.updatedAt).getTime();
    if (Number.isFinite(age) && age < CIK_MAP_MAX_AGE_MS) return cached.tickers;
  }

  const r = await client.getJSON(SEC_WWW + '/files/company_tickers.json', 'SEC ticker/CIK map');
  if (!r.ok) return cached ? cached.tickers : {}; // fall back to a stale map rather than nothing

  const tickers = {};
  for (const row of Object.values(r.data)) {
    if (!row || !row.ticker || row.cik_str === undefined) continue;
    tickers[String(row.ticker).toUpperCase()] = {
      cik: String(row.cik_str).padStart(10, '0'),
      title: row.title || null,
    };
  }
  writeCikMapCache({ tickers, updatedAt: new Date().toISOString() });
  return tickers;
}

function ensureCikMap() {
  if (!cikMapPromise) cikMapPromise = loadOrFetchCikMap();
  return cikMapPromise;
}

/* ---- XBRL figure helpers ----
 * A single XBRL concept can carry multiple unit-keyed arrays at once - not
 * just "USD vs everything else". A per-share concept like EarningsPerShareDiluted
 * normally only has 'USD/shares', but a company's filing history can contain a
 * stray/legacy alternate-unit entry under the same concept name (confirmed for
 * FDX: EarningsPerShareDiluted had both 'shares' and 'USD/shares' keys, the
 * 'shares' one holding two old mistagged values from FY2008/2009). The old
 * fallback `tag.units.USD || Object.values(tag.units)[0]` silently took
 * whichever unit happened to be first in object-insertion order whenever USD
 * wasn't present - for FDX that grabbed the bogus 'shares' array and produced
 * an epsGrowth of -91.39% against a real XBRL-verified +10.4%.
 * Every call site now states its expected unit explicitly (`preferredUnit`)
 * instead of relying on insertion order. Omitting it preserves the exact old
 * fallback behavior, which is still correct for the plain-USD tags that were
 * never actually broken.
 */
// asOfMs (optional): when supplied, drops every fact filed after that
// instant before any downstream selection logic ever sees it - this is the
// single choke point every other helper below funnels through, so a
// point-in-time cutoff here propagates to all of them automatically.
// Omitted (undefined) = today's exact original behavior, unchanged; every
// existing fetchData.js call site passes nothing and is byte-for-byte
// unaffected. Added for scripts/reconstructScores.js's point-in-time
// backtest, which must never select a fact using knowledge SEC didn't
// publish until after the reconstruction date.
function unitsArray(tag, preferredUnit, asOfMs) {
  if (!tag || !tag.units) return null;
  const arr = preferredUnit
    ? tag.units[preferredUnit]
    : (tag.units.USD || Object.values(tag.units)[0]);
  if (!Array.isArray(arr) || !arr.length) return null;
  if (!Number.isFinite(asOfMs)) return arr;
  const filtered = arr.filter((row) => {
    if (!row || !row.filed) return false;
    const filedMs = new Date(row.filed).getTime();
    return Number.isFinite(filedMs) && filedMs <= asOfMs;
  });
  return filtered.length ? filtered : null;
}

// Point-in-time figures (balance-sheet items like equity, debt, liabilities):
// most recent filed value regardless of form.
function latestInstant(tag, preferredUnit, asOfMs) {
  const arr = unitsArray(tag, preferredUnit, asOfMs);
  if (!arr) return null;
  const sorted = [...arr].sort((a, b) => (a.end < b.end ? 1 : -1));
  return num(sorted[0].val);
}

// Duration figures (income-statement items like net income): prefer a clean
// annual (10-K, full fiscal year) total over a quarterly one, so we don't
// understate the ratio by dividing an annual denominator by a quarterly figure.
function latestAnnual(tag, preferredUnit, asOfMs) {
  const arr = unitsArray(tag, preferredUnit, asOfMs);
  if (!arr) return null;
  const annual = arr.filter((e) => e.fp === 'FY' && e.form && e.form.startsWith('10-K'));
  const pool = annual.length ? annual : arr;
  const sorted = [...pool].sort((a, b) => (a.end < b.end ? 1 : -1));
  return num(sorted[0].val);
}


function annualSeries(tag, preferredUnit, asOfMs) {
  const arr = unitsArray(tag, preferredUnit, asOfMs);
  if (!arr) return [];

  const annual = arr
    .filter((e) => {
      if (
        !e ||
        e.fp !== 'FY' ||
        !e.form ||
        !e.form.startsWith('10-K') ||
        !e.start ||
        !e.end ||
        e.val === null ||
        e.val === undefined
      ) return false;

      // A true annual duration should be roughly one fiscal year.
      // This rejects quarter/transition facts that SEC Company Facts can
      // sometimes label FY because they appeared inside a 10-K.
      const start = new Date(e.start);
      const end = new Date(e.end);
      const days = (end - start) / (1000 * 60 * 60 * 24);

      return Number.isFinite(days) && days >= 300 && days <= 400;
    })
    .sort((a, b) => String(b.end).localeCompare(String(a.end)));

  const unique = [];
  const seen = new Set();

  for (const row of annual) {
    // Same economic period can appear again in later 10-K comparative data.
    const key = `${row.start}|${row.end}`;
    if (seen.has(key)) continue;
    seen.add(key);

    unique.push({
      start: row.start,
      end: row.end,
      value: num(row.val),
      fy: row.fy ?? null,
      fp: row.fp ?? null,
      form: row.form || null,
      filed: row.filed || null,
      accn: row.accn || null,
      frame: row.frame || null,
    });
  }

  return unique;
}

// Display-only annual change in the basic weighted-average share denominator.
// Both periods must be comparative facts from the same latest 10-K accession,
// which keeps stock-split restatements on one basis and avoids mixing this
// duration measure with point-in-time shares outstanding.
function basicShareChangeFromTag(tag, asOfMs = Date.now()) {
  const audit = {
    reason: null,
    concept: 'WeightedAverageNumberOfSharesOutstandingBasic',
    unit: 'shares',
    current: null,
    prior: null,
    rawValue: null,
  };
  const rows = unitsArray(tag, 'shares', asOfMs);
  if (!rows) {
    audit.reason = 'missing annual basic weighted-average shares';
    return { value: null, audit };
  }

  const valid = rows.filter((row) => {
    if (!row || row.form !== '10-K' || row.fp !== 'FY' || !row.accn || !row.filed || !row.start || !row.end) return false;
    const value = num(row.val);
    const startMs = new Date(row.start).getTime();
    const endMs = new Date(row.end).getTime();
    const durationDays = (endMs - startMs) / (24 * 60 * 60 * 1000);
    return Number.isFinite(value) && value > 0 && Number.isFinite(durationDays) && durationDays >= 300 && durationDays <= 400;
  });
  if (!valid.length) {
    audit.reason = 'no valid annual basic weighted-average share facts';
    return { value: null, audit };
  }

  const latest = [...valid].sort((a, b) =>
    String(b.filed).localeCompare(String(a.filed)) || String(b.end).localeCompare(String(a.end))
  )[0];
  audit.accession = latest.accn;
  audit.filingDate = latest.filed;

  const sameAccession = valid.filter((row) => row.accn === latest.accn);
  const groups = new Map();
  for (const row of sameAccession) {
    const key = `${row.start}|${row.end}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const periods = [];
  for (const rowsForPeriod of groups.values()) {
    const values = [...new Set(rowsForPeriod.map((row) => num(row.val)))];
    const row = rowsForPeriod[0];
    const durationDays = (new Date(row.end).getTime() - new Date(row.start).getTime()) / (24 * 60 * 60 * 1000);
    periods.push({
      value: values.length === 1 ? values[0] : null,
      start: row.start,
      end: row.end,
      durationDays,
      fy: row.fy ?? null,
      fp: row.fp,
      form: row.form,
      filed: row.filed,
      accn: row.accn,
      frame: row.frame || null,
      duplicateCount: rowsForPeriod.length,
      duplicatesAgree: values.length === 1,
    });
  }
  audit.contradictoryPeriodCount = periods.filter((period) => !period.duplicatesAgree).length;
  periods.sort((a, b) => String(b.end).localeCompare(String(a.end)));
  if (periods.length < 2) {
    audit.reason = 'latest 10-K lacks a prior annual comparative basic-share fact';
    return { value: null, audit };
  }

  const current = periods[0];
  const prior = periods[1];
  audit.current = current;
  audit.prior = prior;
  if (!current.duplicatesAgree || !prior.duplicatesAgree) {
    audit.reason = 'contradictory annual basic-share facts in selected period';
    return { value: null, audit };
  }
  const currentEndMs = new Date(current.end).getTime();
  audit.asOfDate = Number.isFinite(asOfMs) ? new Date(asOfMs).toISOString().slice(0, 10) : null;
  audit.currentPeriodAgeDays = Number.isFinite(currentEndMs) && Number.isFinite(asOfMs)
    ? Math.floor((asOfMs - currentEndMs) / (24 * 60 * 60 * 1000))
    : null;
  if (!Number.isFinite(currentEndMs) || !Number.isFinite(asOfMs)) {
    audit.reason = 'annual_period_stale';
    return { value: null, audit };
  }
  if (currentEndMs > asOfMs + 14 * 24 * 60 * 60 * 1000) {
    audit.reason = 'annual_period_future_dated';
    return { value: null, audit };
  }
  if (asOfMs - currentEndMs > ANNUAL_QUALITY_MAX_AGE_MS) {
    audit.reason = 'annual_period_stale';
    return { value: null, audit };
  }
  const boundaryGapDays = (new Date(current.start).getTime() - new Date(prior.end).getTime()) / (24 * 60 * 60 * 1000);
  audit.boundaryGapDays = boundaryGapDays;
  if (!Number.isFinite(boundaryGapDays) || boundaryGapDays < 0 || boundaryGapDays > 7) {
    audit.reason = 'annual basic-share periods are not consecutive fiscal years';
    return { value: null, audit };
  }

  const rawValue = ((current.value / prior.value) - 1) * 100;
  audit.rawValue = rawValue;
  if (!Number.isFinite(rawValue)) {
    audit.reason = 'annual basic-share change is non-finite';
    return { value: null, audit };
  }
  return { value: +rawValue.toFixed(4), audit };
}

function firstAnnualSeries(usGaap, tagNames, preferredUnit, asOfMs) {
  const candidates = [];

  for (const tagName of tagNames) {
    const series = annualSeries(usGaap[tagName], preferredUnit, asOfMs);
    if (!series.length) continue;

    candidates.push({
      tagName,
      series,
      latestEnd: series[0].end
    });
  }

  if (!candidates.length) return [];

  // Prefer the tag containing the newest real annual observation.
  // If multiple tags are equally current, preserve the supplied tag priority.
  candidates.sort((a, b) =>
    String(b.latestEnd).localeCompare(String(a.latestEnd))
  );

  return candidates[0].series.map((row) => ({ ...row, tagName: candidates[0].tagName }));
}


// Match two annual SEC fact series by the exact economic period.
// This prevents ratios from mixing values from different fiscal years
// or differently-sized reporting periods.

// Build one consolidated annual revenue series from all supported SEC revenue tags.
//
// A company can report several revenue concepts for the SAME fiscal period.
// Some may represent only a small component of total revenue (common with REITs).
// For each exact start/end period, keep the largest positive revenue observation,
// which is generally the consolidated top-line figure we want for screening.
function bestRevenueSeries(usGaap, asOfMs) {
  const revenueTags = [
    'RevenueFromContractWithCustomerExcludingAssessedTax',
    'SalesRevenueNet',
    'Revenues'
  ];

  const byPeriod = new Map();

  for (const tagName of revenueTags) {
    const series = annualSeries(usGaap[tagName], 'USD', asOfMs);

    for (const row of series) {
      if (
        row.value === null ||
        !Number.isFinite(row.value) ||
        row.value <= 0
      ) continue;

      const key = `${row.start}|${row.end}`;
      const existing = byPeriod.get(key);

      if (!existing || row.value > existing.value) {
        byPeriod.set(key, {
          start: row.start,
          end: row.end,
          value: row.value,
          sourceTag: tagName,
          fy: row.fy,
          fp: row.fp,
          form: row.form,
          filed: row.filed,
          accn: row.accn,
          frame: row.frame,
        });
      }
    }
  }

  return [...byPeriod.values()].sort((a, b) =>
    String(b.end).localeCompare(String(a.end))
  );
}

// Separate allowlist for the display-only annual quality metrics. Including
// assessed tax is required for issuers such as NCLH, but keeping it out of
// bestRevenueSeries() ensures this addition cannot change the existing
// revenueGrowth scoring input.
function bestQualityMetricRevenueSeries(usGaap, asOfMs) {
  const base = bestRevenueSeries(usGaap, asOfMs);
  const includingTax = annualSeries(usGaap.RevenueFromContractWithCustomerIncludingAssessedTax, 'USD', asOfMs)
    .map((row) => ({ ...row, sourceTag: 'RevenueFromContractWithCustomerIncludingAssessedTax' }));
  const byPeriod = new Map();
  for (const row of [...base, ...includingTax]) {
    if (!Number.isFinite(row.value) || row.value <= 0) continue;
    const key = `${row.start}|${row.end}`;
    const existing = byPeriod.get(key);
    if (!existing || row.value > existing.value) byPeriod.set(key, row);
  }
  return [...byPeriod.values()].sort((a, b) => String(b.end).localeCompare(String(a.end)));
}

// Match two already-built annual series by exact start/end dates.
function matchAnnualSeries(numeratorSeries, denominatorSeries) {
  if (!numeratorSeries.length || !denominatorSeries.length) return [];

  const denominatorByPeriod = new Map();

  for (const row of denominatorSeries) {
    denominatorByPeriod.set(
      `${row.start}|${row.end}`,
      row
    );
  }

  const matched = [];

  for (const numerator of numeratorSeries) {
    const denominator = denominatorByPeriod.get(
      `${numerator.start}|${numerator.end}`
    );

    if (!denominator) continue;

    matched.push({
      start: numerator.start,
      end: numerator.end,
      numerator: numerator.value,
      denominator: denominator.value
    });
  }

  return matched.sort((a, b) =>
    String(b.end).localeCompare(String(a.end))
  );
}

function matchedAnnualPeriods(usGaap, numeratorTags, denominatorTags, preferredUnit, asOfMs) {
  const numeratorSeries = firstAnnualSeries(usGaap, numeratorTags, preferredUnit, asOfMs);
  const denominatorSeries = firstAnnualSeries(usGaap, denominatorTags, preferredUnit, asOfMs);

  if (!numeratorSeries.length || !denominatorSeries.length) return [];

  const denominatorByPeriod = new Map();

  for (const row of denominatorSeries) {
    const key = `${row.start || ''}|${row.end || ''}`;
    if (!denominatorByPeriod.has(key)) {
      denominatorByPeriod.set(key, row);
    }
  }

  const matched = [];

  for (const numerator of numeratorSeries) {
    const key = `${numerator.start || ''}|${numerator.end || ''}`;
    const denominator = denominatorByPeriod.get(key);

    if (!denominator) continue;

    matched.push({
      start: numerator.start,
      end: numerator.end,
      numerator: numerator.value,
      denominator: denominator.value
    });
  }

  return matched.sort((a, b) =>
    String(b.end).localeCompare(String(a.end))
  );
}

// Minimum-magnitude floors for the near-zero-base version of the
// negative/tiny-denominator bug class (see positiveBaseGrowthPct below).
// EPS_GROWTH_MIN_BASE: dollars per share - a flat floor is appropriate
// since EPS is already roughly cross-company comparable.
// FCF_GROWTH_MIN_BASE_RATIO: fraction of that period's OCF - a relative
// floor is required here instead, since a "near-zero FCF" year scales with
// company size (a coincidence of OCF landing close to CapEx), not a fixed
// dollar amount.
const EPS_GROWTH_MIN_BASE = 0.25;
const FCF_GROWTH_MIN_BASE_RATIO = 0.10;

function growthPct(current, prior) {
  if (
    current === null ||
    prior === null ||
    !Number.isFinite(current) ||
    !Number.isFinite(prior) ||
    prior === 0
  ) return null;

  return +(((current - prior) / Math.abs(prior)) * 100).toFixed(2);
}


// Percentage growth intended for earnings/cash-flow metrics.
// A zero or negative prior-period base does not produce a comparable
// percentage-growth signal, so return null instead of an explosive ratio.
// A prior base that clears zero but is still tiny has the same problem in
// the opposite direction: a near-zero denominator explodes the percentage
// even though the sign comes out "correct." `minBase`, when supplied, is
// the smallest |prior| this function will treat as a real base to grow
// from - anything smaller is nulled exactly like <= 0, never computed and
// never clipped/capped to a plausible-looking-but-still-fabricated number.
function positiveBaseGrowthPct(current, prior, minBase) {
  if (
    current === null ||
    prior === null ||
    !Number.isFinite(current) ||
    !Number.isFinite(prior) ||
    prior <= 0 ||
    (minBase !== undefined && minBase !== null && prior < minBase)
  ) return null;

  return +(((current - prior) / prior) * 100).toFixed(2);
}

function ratioPct(numerator, denominator) {
  if (
    numerator === null ||
    denominator === null ||
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator === 0
  ) return null;

  return +((numerator / denominator) * 100).toFixed(2);
}

function firstAvailable(usGaap, tagNames, fn) {
  for (const t of tagNames) {
    const v = fn(usGaap[t]);
    if (v !== null) return v;
  }
  return null;
}

const ANNUAL_QUALITY_MAX_AGE_MS = 550 * 24 * 60 * 60 * 1000;
const BALANCE_DATE_TOLERANCE_DAYS = 3;
const DEBT_RECONCILIATION_REL_TOLERANCE = 0.01;
const DEBT_RECONCILIATION_ABS_TOLERANCE = 1_000_000;

function annualPeriodIsCurrent(end, nowMs = Date.now()) {
  const endMs = new Date(end).getTime();
  return Number.isFinite(endMs) &&
    endMs <= nowMs + 14 * 24 * 60 * 60 * 1000 &&
    nowMs - endMs <= ANNUAL_QUALITY_MAX_AGE_MS;
}

function annualFactForPeriod(series, period, preferredAccn, preferLargest = false) {
  const matches = series.filter((row) => row.start === period.start && row.end === period.end);
  if (!matches.length) return null;
  const sameAccession = preferredAccn ? matches.filter((row) => row.accn === preferredAccn) : [];
  const pool = sameAccession.length ? sameAccession : matches;
  if (preferLargest) return [...pool].sort((a, b) => b.value - a.value)[0];
  return pool[0];
}

function instantFactAt(tag, preferredUnit, targetDate, preferredAccn, asOfMs) {
  const arr = unitsArray(tag, preferredUnit, asOfMs);
  if (!arr || !targetDate) return null;
  const targetMs = new Date(targetDate).getTime();
  if (!Number.isFinite(targetMs)) return null;

  const candidates = arr
    .filter((row) => row && row.end && row.val !== null && row.val !== undefined)
    .map((row) => ({
      value: num(row.val),
      end: row.end,
      form: row.form || null,
      filed: row.filed || null,
      accn: row.accn || null,
      frame: row.frame || null,
      offsetDays: Math.round((new Date(row.end).getTime() - targetMs) / (24 * 60 * 60 * 1000)),
    }))
    .filter((row) => Number.isFinite(row.value) && Math.abs(row.offsetDays) <= BALANCE_DATE_TOLERANCE_DAYS)
    .sort((a, b) => {
      const aSame = preferredAccn && a.accn === preferredAccn ? 1 : 0;
      const bSame = preferredAccn && b.accn === preferredAccn ? 1 : 0;
      if (aSame !== bSame) return bSame - aSame;
      if (Math.abs(a.offsetDays) !== Math.abs(b.offsetDays)) return Math.abs(a.offsetDays) - Math.abs(b.offsetDays);
      return String(b.filed).localeCompare(String(a.filed));
    });

  return candidates[0] || null;
}

function firstInstantFactAt(usGaap, tagNames, targetDate, preferredAccn, asOfMs) {
  for (const tagName of tagNames) {
    const fact = instantFactAt(usGaap[tagName], 'USD', targetDate, preferredAccn, asOfMs);
    if (fact) return { ...fact, tagName };
  }
  return null;
}

function debtValuesReconcile(total, components) {
  const componentTotal = components.reduce((sum, value) => sum + value, 0);
  const tolerance = Math.max(DEBT_RECONCILIATION_ABS_TOLERANCE, Math.abs(total) * DEBT_RECONCILIATION_REL_TOLERANCE);
  return Math.abs(total - componentTotal) <= tolerance;
}

function selectDebtAt(usGaap, targetDate, preferredAccn, asOfMs) {
  const get = (tagName) => {
    const fact = instantFactAt(usGaap[tagName], 'USD', targetDate, preferredAccn, asOfMs);
    return fact ? { ...fact, tagName } : null;
  };

  // The conventional current/noncurrent pair is also a useful same-filing
  // reconciliation target when a filer supplies more than one consolidated
  // total. ON Semiconductor, for example, reports both a generic $1.6M
  // DebtAndCapitalLeaseObligations fact and a $4.4594B
  // LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities fact;
  // only the latter reconciles to its complete current/noncurrent debt pair.
  // Evaluate the pair once, but never add it to a selected consolidated total.
  const conventionalCurrent = get('LongTermDebtCurrent');
  const conventionalNoncurrent = get('LongTermDebtNoncurrent');
  const conventionalShortTerm = get('ShortTermBorrowings');
  const hasConventionalComponents = conventionalCurrent && conventionalNoncurrent;
  const conventionalValue = hasConventionalComponents
    ? conventionalCurrent.value + conventionalNoncurrent.value + (conventionalShortTerm ? conventionalShortTerm.value : 0)
    : null;
  const conventionalFacts = [conventionalCurrent, conventionalNoncurrent, conventionalShortTerm].filter(Boolean);

  const families = [
    {
      totals: ['DebtAndCapitalLeaseObligations', 'LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities'],
      current: 'LongTermDebtAndCapitalLeaseObligationsCurrent',
      noncurrent: 'LongTermDebtAndCapitalLeaseObligations',
    },
    {
      totals: ['LongTermDebtAndFinanceLeaseObligations'],
      current: 'LongTermDebtAndFinanceLeaseObligationsCurrent',
      noncurrent: 'LongTermDebtAndFinanceLeaseObligationsNoncurrent',
    },
  ];

  for (const family of families) {
    const totals = family.totals.map(get).filter(Boolean);
    const current = get(family.current);
    const noncurrent = get(family.noncurrent);
    const hasComponents = current && noncurrent;
    const componentValue = hasComponents ? current.value + noncurrent.value : null;

    // Multiple same-date/same-accession totals must not be resolved by object
    // order. Use complete component representations to identify the one
    // trustworthy total. If totals disagree and components cannot uniquely
    // disambiguate them, fail closed instead of guessing.
    if (totals.length > 1) {
      const totalsAgree = totals.every((total) => debtValuesReconcile(totals[0].value, [total.value]));
      const reconciled = totals.filter((total) =>
        (hasComponents && debtValuesReconcile(total.value, [componentValue])) ||
        (hasConventionalComponents && debtValuesReconcile(total.value, [conventionalValue]))
      );
      const reconciledAgree = reconciled.length > 1 &&
        reconciled.every((total) => debtValuesReconcile(reconciled[0].value, [total.value]));

      if (reconciled.length === 1 || reconciledAgree) {
        const selected = reconciled[0];
        return {
          value: selected.value,
          reason: null,
          method: [selected.tagName],
          facts: [...totals, current, noncurrent, ...conventionalFacts].filter(Boolean),
        };
      }
      if (totalsAgree) {
        return {
          value: totals[0].value,
          reason: null,
          method: [totals[0].tagName],
          facts: [...totals, current, noncurrent].filter(Boolean),
        };
      }
      return {
        value: null,
        reason: 'conflicting consolidated debt totals without one reconciled representation',
        facts: [...totals, current, noncurrent, ...conventionalFacts].filter(Boolean),
      };
    }

    const total = totals[0] || null;

    if (total && hasComponents && !debtValuesReconcile(total.value, [current.value, noncurrent.value])) {
      return { value: null, reason: 'consolidated debt total contradicts current/noncurrent components', facts: [total, current, noncurrent] };
    }
    if (total) return { value: total.value, reason: null, method: [total.tagName], facts: [total, current, noncurrent].filter(Boolean) };
    if (hasComponents) return { value: current.value + noncurrent.value, reason: null, method: [current.tagName, noncurrent.tagName], facts: [current, noncurrent] };
  }

  const current = conventionalCurrent;
  const noncurrent = conventionalNoncurrent;
  const shortTerm = conventionalShortTerm;
  const facts = [current, noncurrent, shortTerm].filter(Boolean);
  if (!current || !noncurrent) {
    return {
      value: null,
      reason: facts.length
        ? 'incomplete conventional current/noncurrent debt representation'
        : 'no supported debt representation at balance date',
      facts,
    };
  }

  return {
    value: current.value + noncurrent.value + (shortTerm ? shortTerm.value : 0),
    reason: null,
    method: facts.map((fact) => fact.tagName),
    facts,
  };
}

function balanceInputsAt(usGaap, targetDate, preferredAccn, asOfMs) {
  const debt = selectDebtAt(usGaap, targetDate, preferredAccn, asOfMs);
  const equity = firstInstantFactAt(usGaap, [
    'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
    'StockholdersEquity',
  ], targetDate, preferredAccn, asOfMs);
  const cash = firstInstantFactAt(usGaap, ['CashAndCashEquivalentsAtCarryingValue'], targetDate, preferredAccn, asOfMs);
  const assets = firstInstantFactAt(usGaap, ['Assets'], targetDate, preferredAccn, asOfMs);

  const investedCapital = Number.isFinite(debt.value) && equity && cash
    ? debt.value + equity.value - cash.value
    : null;

  return { targetDate, debt, equity, cash, assets, investedCapital };
}

// Recent balance-sheet candidates for display-only Net Debt/EBITDA. The
// orchestrator aligns one of these exact SEC dates to Finnhub's latest EBITDA
// quarter. Keep rejected candidates too so a null result remains auditable.
function recentNetDebtBalanceCandidates(usGaap, nowMs = Date.now(), asOfMs) {
  const assetsRows = unitsArray(usGaap.Assets, 'USD', asOfMs) || [];
  const byDate = new Map();
  for (const row of assetsRows) {
    if (!row || !row.end || !['10-Q', '10-K'].includes(row.form) || !Number.isFinite(num(row.val))) continue;
    const endMs = new Date(row.end).getTime();
    if (!Number.isFinite(endMs) || endMs > nowMs + 14 * 24 * 60 * 60 * 1000 || nowMs - endMs > 550 * 24 * 60 * 60 * 1000) continue;
    const candidate = {
      date: row.end,
      form: row.form,
      filed: row.filed || null,
      accession: row.accn || null,
      assets: num(row.val),
    };
    const existing = byDate.get(row.end);
    if (!existing || String(candidate.filed).localeCompare(String(existing.filed)) > 0) byDate.set(row.end, candidate);
  }

  return [...byDate.values()]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, 8)
    .map((anchor) => {
      const balance = balanceInputsAt(usGaap, anchor.date, anchor.accession, asOfMs);
      const debtFactsShareDate = Array.isArray(balance.debt.facts) &&
        balance.debt.facts.every((fact) => fact.end === anchor.date);
      const cashSharesDate = balance.cash && balance.cash.end === anchor.date;
      let reason = balance.debt.reason || null;
      if (!reason && !Number.isFinite(balance.debt.value)) reason = 'debt_representation_missing';
      if (!reason && !debtFactsShareDate) reason = 'debt_balance_date_mismatch';
      if (!reason && !balance.cash) reason = 'cash_missing';
      if (!reason && !cashSharesDate) reason = 'cash_balance_date_mismatch';
      const netDebt = !reason && Number.isFinite(balance.debt.value) && balance.cash
        ? balance.debt.value - balance.cash.value
        : null;
      return {
        ...anchor,
        debt: balance.debt,
        cash: balance.cash,
        netDebt,
        reason,
      };
    });
}

// Scoring Debt/Equity. Debt and equity must come from the same balance-sheet
// date, and the main (long-term) piece of debt must be present. The previous
// version summed whichever of four tags existed, each at its own latest date,
// so a missing long-term tag produced a near-zero ratio (Comcast 0.04 against
// a real ~0.9) and an abandoned tag could contribute a years-old balance.
// When the long-term piece can't be found this returns null, never a partial
// sum: a blank is skipped by the scoring engine, a false low number is not.
const SCORING_DEBT_MAX_LAG_DAYS = 300; // reach back to the last 10-K at most

function scoringDebtAt(usGaap, date, accn, asOfMs) {
  const get = (tagName) => {
    const fact = instantFactAt(usGaap[tagName], 'USD', date, accn, asOfMs);
    return fact ? { ...fact, tagName } : null;
  };
  const result = (facts) => ({
    value: facts.reduce((sum, fact) => sum + fact.value, 0),
    method: facts.map((fact) => fact.tagName),
  });
  const shortTerm = get('ShortTermBorrowings') || get('CommercialPaper');

  const selected = selectDebtAt(usGaap, date, accn, asOfMs);
  if (Number.isFinite(selected.value)) {
    // DebtAndCapitalLeaseObligations already covers all debt, and the
    // conventional path already adds ShortTermBorrowings. The remaining
    // representations are long-term only.
    const longTermOnly = selected.method.every((tag) => tag.startsWith('LongTermDebtAnd'));
    return {
      value: selected.value + (longTermOnly && shortTerm ? shortTerm.value : 0),
      method: longTermOnly && shortTerm ? [...selected.method, shortTerm.tagName] : selected.method,
    };
  }
  // A total larger than its long-term pieces also holds short-term debt those
  // pieces leave out (Lennox: 1,621 total = 1,166 + 455 commercial paper).
  const total = get('DebtAndCapitalLeaseObligations');
  const pieces = ['LongTermDebtAndCapitalLeaseObligationsCurrent', 'LongTermDebtAndCapitalLeaseObligations'].map(get).filter(Boolean);
  if (total && pieces.length === 2 && total.value >= pieces[0].value + pieces[1].value) return result([total]);
  // Otherwise two totals that disagree: don't guess.
  if (/conflicting|contradicts/.test(selected.reason || '')) return null;

  const noncurrent = get('LongTermDebtNoncurrent') || get('LongTermDebtAndCapitalLeaseObligations');
  if (noncurrent) {
    // DebtCurrent already includes short-term borrowings and current
    // maturities, so it replaces those pieces rather than adding to them.
    const debtCurrent = get('DebtCurrent');
    if (debtCurrent) return result([noncurrent, debtCurrent]);
    return result([noncurrent, get('LongTermDebtCurrent'), shortTerm].filter(Boolean));
  }
  // LongTermDebt includes current maturities.
  const longTermTotal = get('LongTermDebt');
  if (longTermTotal) return result([longTermTotal, shortTerm].filter(Boolean));
  const combined = get('DebtLongtermAndShorttermCombinedAmount');
  if (combined) return result([combined]);

  // Companies whose only long-term debt is notes or convertibles. Each main
  // tag is paired with its own current-portion tag.
  for (const [main, current] of [
    ['LongTermNotesAndLoans', 'NotesPayableCurrent'],
    ['LongTermNotesPayable', 'NotesPayableCurrent'],
    ['ConvertibleLongTermNotesPayable', 'ConvertibleNotesPayableCurrent'],
    ['ConvertibleDebtNoncurrent', 'ConvertibleDebtCurrent'],
    ['SeniorLongTermNotes', 'SeniorNotesCurrent'],
    ['UnsecuredLongTermDebt', 'UnsecuredDebtCurrent'],
    ['NotesPayable', null],
  ]) {
    const mainFact = get(main);
    if (mainFact) return result([mainFact, current && get(current), shortTerm].filter(Boolean));
  }
  return null;
}

// Companies that pay off their debt usually report 0 once and then stop using
// the tag. If the last word from every debt tag is 0, the company is debt
// free. A company with no debt tags at all stays blank: some (PACCAR, KKR)
// carry large debts under custom tags that SEC's data doesn't expose here.
const DEBT_FREE_TAGS = [
  'DebtAndCapitalLeaseObligations', 'LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities',
  'LongTermDebtAndCapitalLeaseObligations', 'LongTermDebtAndCapitalLeaseObligationsCurrent',
  'LongTermDebtNoncurrent', 'LongTermDebtCurrent', 'LongTermDebt', 'DebtCurrent', 'ShortTermBorrowings',
  'DebtLongtermAndShorttermCombinedAmount', 'DebtInstrumentCarryingAmount', 'OtherLongTermDebtNoncurrent',
  'OtherShortTermBorrowings', 'OtherBorrowings', 'CommercialPaper', 'LineOfCredit', 'LongTermLineOfCredit',
  'NotesPayable', 'NotesPayableCurrent', 'LongTermNotesPayable', 'LongTermNotesAndLoans', 'SeniorNotes',
  'SeniorLongTermNotes', 'SeniorNotesCurrent', 'SecuredDebt', 'UnsecuredDebt', 'UnsecuredLongTermDebt',
  'SubordinatedDebt', 'JuniorSubordinatedNotes', 'ConvertibleDebt', 'ConvertibleDebtNoncurrent',
  'ConvertibleDebtCurrent', 'ConvertibleLongTermNotesPayable', 'ConvertibleNotesPayableCurrent',
];

function reportsNoDebt(usGaap, asOfMs) {
  const latest = DEBT_FREE_TAGS
    .map((tag) => unitsArray(usGaap[tag], 'USD', asOfMs))
    .filter(Boolean)
    .map((rows) => [...rows].sort((a, b) => String(b.end).localeCompare(String(a.end)))[0]);
  if (!latest.length) return false;
  const lastDate = latest.map((row) => row.end).sort().pop();
  return latest.filter((row) => row.end === lastDate).every((row) => num(row.val) === 0);
}

function shareholderEquityAt(usGaap, { date, accession }, asOfMs) {
  return firstInstantFactAt(usGaap, [
    'StockholdersEquity',
    'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
  ], date, accession, asOfMs);
}

// Shareholder equity from the newest balance sheet that reports it.
function latestEquity(usGaap, balanceCandidates, asOfMs) {
  for (const candidate of balanceCandidates) {
    const equity = shareholderEquityAt(usGaap, candidate, asOfMs);
    if (equity) return equity.value;
  }
  return null;
}

// Full-year value from whichever tag has the most recent fiscal year; earlier
// tags in the list win ties.
function freshestAnnual(usGaap, tagNames, asOfMs) {
  let best = null;
  for (const tagName of tagNames) {
    const latest = annualSeries(usGaap[tagName], 'USD', asOfMs)[0];
    if (latest && (!best || latest.end > best.end)) best = latest;
  }
  return best ? best.value : null;
}

function scoringDebtEquity(usGaap, balanceCandidates, sic, asOfMs) {
  const blank = (reason) => ({ value: null, audit: { reason } });
  if (!balanceCandidates.length) return blank('no recent balance sheet');
  const newestMs = new Date(balanceCandidates[0].date).getTime();
  const equityAt = (candidate) => shareholderEquityAt(usGaap, candidate, asOfMs);
  const ratio = (debt, equity, date) => {
    const audit = { reason: null, date, debt: debt.value, equity: equity.value, method: debt.method };
    // Not meaningful for scoring when equity is zero or negative.
    if (equity.value <= 0) return { value: null, audit: { ...audit, reason: 'equity is zero or negative' } };
    return { value: +(debt.value / equity.value).toFixed(3), audit };
  };

  for (const candidate of balanceCandidates) {
    const lagDays = (newestMs - new Date(candidate.date).getTime()) / (24 * 60 * 60 * 1000);
    if (lagDays > SCORING_DEBT_MAX_LAG_DAYS) break;
    const debt = scoringDebtAt(usGaap, candidate.date, candidate.accession, asOfMs);
    const equity = equityAt(candidate);
    if (debt && equity) return ratio(debt, equity, candidate.date);
  }
  // Financial companies often carry debt under custom tags (Ameriprise), so a
  // zero elsewhere proves nothing for them.
  const isFinancial = sic === null || (sic >= 6000 && sic <= 6799);
  const newestEquity = equityAt(balanceCandidates[0]);
  if (!isFinancial && newestEquity && reportsNoDebt(usGaap, asOfMs)) {
    return ratio({ value: 0, method: ['last reported debt is zero'] }, newestEquity, balanceCandidates[0].date);
  }
  return blank('no reliable long-term debt figure');
}

function priorBalanceDate(periodStart) {
  const startMs = new Date(periodStart).getTime();
  return Number.isFinite(startMs) ? new Date(startMs - 24 * 60 * 60 * 1000).toISOString().slice(0, 10) : null;
}

// Companies file a 10-Q/10-K roughly every 91 days. Used only to schedule
// the cheap submissions.json "peek" in fetchData.js - never to gate what
// facts are selected (that's unitsArray()'s job, above).
const QUARTERLY_FILING_CADENCE_DAYS = 91;

// Most-recently-FILED date among a company's own 10-Q/10-K balance-sheet
// facts (the same Assets-tag rows recentNetDebtBalanceCandidates() already
// builds - Assets is about as universal a quarterly-reported tag as XBRL
// has, and reusing it here avoids a second SEC-parsing path). Null when
// there's nothing to go on (no candidates, or all filtered out) - callers
// treat that as "no schedule known," which is exactly the first-run case.
function lastFiledDateFromCandidates(netDebtBalanceCandidates) {
  // Filter on c.filed itself first - new Date(null).getTime() is 0 (Jan 1
  // 1970), not NaN, so a candidate with a missing filed date would
  // otherwise silently pass the finite check below.
  const filedMsValues = (netDebtBalanceCandidates || [])
    .filter((c) => c && c.filed)
    .map((c) => new Date(c.filed).getTime())
    .filter((ms) => Number.isFinite(ms));
  if (!filedMsValues.length) return null;
  return new Date(Math.max(...filedMsValues)).toISOString().slice(0, 10);
}

function nextExpectedFilingDate(lastFiledDate) {
  // new Date(null).getTime() is 0 (Jan 1 1970), not NaN - Number.isFinite()
  // alone doesn't reject it, so a missing lastFiledDate must be checked
  // explicitly here rather than trusting that fallthrough.
  if (!lastFiledDate) return null;
  const lastMs = new Date(lastFiledDate).getTime();
  if (!Number.isFinite(lastMs)) return null;
  return new Date(lastMs + QUARTERLY_FILING_CADENCE_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Pure - reads only submissions.json's own filing list (SEC's parallel-array
// "filings.recent" structure), never companyfacts.json. This is the cheap
// "peek": is there a 10-Q/10-K newer than what we already have cached?
// Strict form match (not e.g. "10-Q/A") so an amendment's filing date never
// masquerades as a new quarter and disrupts the ~91-day cadence signal.
function latestPeriodicFilingDate(submissions) {
  const recent = submissions && submissions.filings && submissions.filings.recent;
  if (!recent || !Array.isArray(recent.form) || !Array.isArray(recent.filingDate)) return null;
  let latestMs = -Infinity, latest = null;
  for (let i = 0; i < recent.form.length; i++) {
    if (recent.form[i] !== '10-Q' && recent.form[i] !== '10-K') continue;
    if (!recent.filingDate[i]) continue; // guards the same new Date(null) -> 0 gotcha fixed above
    const ms = new Date(recent.filingDate[i]).getTime();
    if (Number.isFinite(ms) && ms > latestMs) { latestMs = ms; latest = recent.filingDate[i]; }
  }
  return latest;
}

// Ticker -> CIK resolution, pulled out of fetchFundamentals() so
// fetchData.js's submissions-only "peek" can resolve a CIK without a whole
// fetchFundamentals() call (which would also fetch companyfacts.json).
// Returns the CIK string, or null if the ticker isn't in SEC's map.
async function resolveCik(sym) {
  const map = await ensureCikMap();
  const secTicker = sym.toUpperCase().replace(/\./g, '-');
  const entry = map[secTicker] || map[sym.toUpperCase()];
  return entry ? entry.cik : null;
}

/* ---- per-company lookups ---- */
async function fetchSubmissions(cik) {
  const r = await client.getJSON(SEC_DATA + '/submissions/CIK' + cik + '.json', 'CIK' + cik + ' submissions');
  return r.ok ? r.data : null;
}

async function fetchCompanyFacts(cik) {
  const r = await client.getJSON(SEC_DATA + '/api/xbrl/companyfacts/CIK' + cik + '.json', 'CIK' + cik + ' companyfacts');
  return r.ok ? r.data : null;
}

async function fetchFundamentals(sym, options = {}) {
  const cik = await resolveCik(sym);
  if (!cik) return {}; // not in SEC's map (e.g. wrong ticker/exchange) - let FMP cover it entirely

  const displayMetricsOnly = options.displayMetricsOnly === true;
  const [submissions, facts] = displayMetricsOnly
    ? [null, await fetchCompanyFacts(cik)]
    : await Promise.all([
      fetchSubmissions(cik),
      fetchCompanyFacts(cik),
    ]);

  return deriveFundamentals(submissions, facts, options);
}

// Pure derivation, no network calls - split out of fetchFundamentals() so
// scripts/reconstructScores.js can fetch a ticker's raw submissions/
// companyfacts ONCE and re-derive point-in-time fundamentals for many
// rebalance dates against the same in-memory data (SEC's companyfacts
// response already contains every filing ever made - one fetch covers every
// date), instead of re-fetching that full history on every date.
// options.asOfMs (optional, ms epoch): point-in-time cutoff. Every fact
// filed after this instant is excluded before any selection logic runs
// (see unitsArray()) - undefined/omitted preserves the exact original
// "use whatever's freshest right now" behavior fetchData.js relies on.
function deriveFundamentals(submissions, facts, options = {}) {
  const displayMetricsOnly = options.displayMetricsOnly === true;
  const asOfMs = Number.isFinite(options.asOfMs) ? options.asOfMs : undefined;
  const nowMs = asOfMs !== undefined ? asOfMs : Date.now();

  const usGaap = facts && facts.facts && facts.facts['us-gaap'];
  const dei = facts && facts.facts && facts.facts['dei'];
  const rawSic = displayMetricsOnly ? options.sic : submissions && submissions.sic;
  const sicNumber = Number(rawSic);
  const sic = Number.isFinite(sicNumber) && sicNumber > 0 ? sicNumber : null;
  const qualityMetricEligibilityReason = !Number.isInteger(sic)
    ? 'missing valid SIC for comparability check'
    : sic >= 6000 && sic <= 6499
      ? 'excluded financial institution SIC 6000-6499'
      : sic === 6798
        ? 'excluded REIT SIC 6798'
        : null;
  const excludedQualityMetricSector = qualityMetricEligibilityReason !== null;

  let roe = null;
  let debtEquity = null;
  let secEps = null;
  let secBookValuePerShare = null;
  let revenueGrowth = null;
  let epsGrowth = null;
  let fcfGrowth = null;
  let operatingMargin = null;
  let marginTrend = null;
  let annualOcf = null;
  let annualCapex = null;
  let annualFcf = null;
  let annualFcfPeriodStart = null;
  let annualFcfPeriodEnd = null;
  let sharesOutstanding = null;
  let roic = null;
  let fcfConversion = null;
  let basicShareChange = null;
  let netDebtBalanceCandidates = [];
  let debtEquityAudit = null; // stays null when there was no SEC data to read
  let roicAudit = { reason: 'missing SEC company facts' };
  let fcfConversionAudit = { reason: 'missing SEC company facts' };
  let basicShareChangeAudit = { reason: 'missing SEC company facts' };

  if (usGaap) {
    const shareChangeResult = basicShareChangeFromTag(
      usGaap.WeightedAverageNumberOfSharesOutstandingBasic,
      nowMs
    );
    basicShareChange = shareChangeResult.value;
    basicShareChangeAudit = shareChangeResult.audit;
    netDebtBalanceCandidates = recentNetDebtBalanceCandidates(usGaap, nowMs, asOfMs);
    // Companies switch tags over the years and SEC keeps the old values, so
    // "first tag that exists" can return a figure from long ago (Qualcomm's
    // ROE read 278% against a real ~45%). Take whichever tag is current.
    const netIncome = freshestAnnual(usGaap, [
      'NetIncomeLoss',
      'NetIncomeLossAvailableToCommonStockholdersBasic',
      'ProfitLoss', // includes minority owners' share, so last choice
    ], asOfMs);
    const equity = latestEquity(usGaap, netDebtBalanceCandidates, asOfMs);
    // ROE and Debt/Equity are not economically meaningful for this scoring
    // model when shareholder equity is zero or negative. Keep them null rather
    // than allowing negative equity to create misleading profitability or
    // artificially attractive negative leverage ratios.
    if (
      netIncome !== null &&
      equity !== null &&
      Number.isFinite(equity) &&
      equity > 0
    ) {
      roe = +((netIncome / equity) * 100).toFixed(2);
    }

    ({ value: debtEquity, audit: debtEquityAudit } = scoringDebtEquity(usGaap, netDebtBalanceCandidates, sic, asOfMs));

    // Revenue growth: compare the two most recent comparable annual 10-K periods.
    const revenueSeries = bestRevenueSeries(usGaap, asOfMs);
    const qualityRevenueSeries = bestQualityMetricRevenueSeries(usGaap, asOfMs);

    if (revenueSeries.length >= 2) {
      revenueGrowth = growthPct(
        revenueSeries[0].value,
        revenueSeries[1].value
      );
    }
    // Free cash flow growth:
    // OCF and CapEx MUST represent the exact same annual periods.
    const fcfPeriods = matchedAnnualPeriods(
      usGaap,
      ['NetCashProvidedByUsedInOperatingActivities'],
      [
        'PaymentsToAcquirePropertyPlantAndEquipment',
        'PaymentsForAdditionsToPropertyPlantAndEquipment'
      ],
      'USD',
      asOfMs
    );

    if (fcfPeriods.length >= 1) {
      const currentOcf = fcfPeriods[0].numerator;
      const currentCapex = fcfPeriods[0].denominator;
      if (Number.isFinite(currentOcf) && Number.isFinite(currentCapex)) {
        annualOcf = currentOcf;
        annualCapex = currentCapex;
        annualFcf = currentOcf - Math.abs(currentCapex);
        annualFcfPeriodStart = fcfPeriods[0].start || null;
        annualFcfPeriodEnd = fcfPeriods[0].end || null;
      }
    }

    if (fcfPeriods.length >= 2) {
      const currentFcf =
        fcfPeriods[0].numerator - Math.abs(fcfPeriods[0].denominator);

      const priorFcf =
        fcfPeriods[1].numerator - Math.abs(fcfPeriods[1].denominator);

      // Relative floor, not a flat dollar amount: FCF near zero because a
      // capital-intensive company's OCF and CapEx happened to land close
      // together that year is a coincidence of timing, not a meaningful
      // "base" to grow from - and that coincidence is just as likely for a
      // $2B company as a $200B one, so the floor has to scale with company
      // size. Using that same period's OCF as the scale reference (rather
      // than a separately-fetched revenue series) since it's already in
      // scope and directly related to what FCF is derived from.
      const priorOcf = fcfPeriods[1].numerator;
      const fcfMinBase = Number.isFinite(priorOcf)
        ? Math.abs(priorOcf) * FCF_GROWTH_MIN_BASE_RATIO
        : undefined;

      fcfGrowth = positiveBaseGrowthPct(currentFcf, priorFcf, fcfMinBase);
    }

    // Operating margin and margin trend:
    // Operating income and revenue MUST represent the exact same annual period.
    const operatingIncomeSeries = firstAnnualSeries(
      usGaap,
      ['OperatingIncomeLoss'],
      'USD',
      asOfMs
    );

    const operatingMarginPeriods = matchAnnualSeries(
      operatingIncomeSeries,
      revenueSeries
    );

    if (operatingMarginPeriods.length >= 1) {
      operatingMargin = ratioPct(
        operatingMarginPeriods[0].numerator,
        operatingMarginPeriods[0].denominator
      );
    }

    if (operatingMarginPeriods.length >= 2) {
      const currentMargin = ratioPct(
        operatingMarginPeriods[0].numerator,
        operatingMarginPeriods[0].denominator
      );

      const priorMargin = ratioPct(
        operatingMarginPeriods[1].numerator,
        operatingMarginPeriods[1].denominator
      );

      if (currentMargin !== null && priorMargin !== null) {
        marginTrend = +(currentMargin - priorMargin).toFixed(2);
      }
    }

    // Display-only annual GAAP ROIC. This is intentionally calculated outside
    // the existing scoring metrics and returned with a full internal audit
    // trail so every accepted or rejected input can be reconciled later.
    const operatingIncomeFact = operatingIncomeSeries[0] || null;
    if (!operatingIncomeFact) {
      roicAudit = {
        reason: excludedQualityMetricSector
          ? qualityMetricEligibilityReason
          : 'missing annual operating income',
      };
    } else {
      const period = { start: operatingIncomeFact.start, end: operatingIncomeFact.end };
      const taxSeries = firstAnnualSeries(usGaap, ['IncomeTaxExpenseBenefit'], 'USD', asOfMs);
      const pretaxSeries = firstAnnualSeries(usGaap, [
        'IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest',
        'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments',
      ], 'USD', asOfMs);
      const taxFact = annualFactForPeriod(taxSeries, period, operatingIncomeFact.accn);
      const pretaxFact = annualFactForPeriod(pretaxSeries, period, operatingIncomeFact.accn);
      const begin = balanceInputsAt(usGaap, priorBalanceDate(period.start), operatingIncomeFact.accn, asOfMs);
      const end = balanceInputsAt(usGaap, period.end, operatingIncomeFact.accn, asOfMs);
      const audit = {
        reason: null,
        period,
        operatingIncome: operatingIncomeFact,
        taxExpense: taxFact,
        pretaxIncome: pretaxFact,
        begin,
        end,
      };

      if (excludedQualityMetricSector) audit.reason = qualityMetricEligibilityReason;
      else if (!annualPeriodIsCurrent(period.end, nowMs)) audit.reason = 'annual period is stale or future-dated';
      else if (!taxFact || !pretaxFact) audit.reason = 'missing matching-period tax expense or pretax income';
      else if (!Number.isFinite(pretaxFact.value) || pretaxFact.value <= 0) audit.reason = 'pretax income is not positive';
      else if (begin.debt.reason || end.debt.reason) audit.reason = begin.debt.reason || end.debt.reason;
      else if (!begin.equity || !begin.cash || !begin.assets || !end.equity || !end.cash || !end.assets) audit.reason = 'missing beginning or ending equity, cash, or assets';
      else {
        const effectiveTaxRate = taxFact.value / pretaxFact.value;
        const averageInvestedCapital = (begin.investedCapital + end.investedCapital) / 2;
        const averageAssets = (begin.assets.value + end.assets.value) / 2;
        audit.effectiveTaxRate = effectiveTaxRate;
        audit.averageInvestedCapital = averageInvestedCapital;
        audit.averageAssets = averageAssets;

        if (!Number.isFinite(effectiveTaxRate) || effectiveTaxRate < 0 || effectiveTaxRate > 0.50) audit.reason = 'effective tax rate is outside 0%-50%';
        else if (![begin.investedCapital, end.investedCapital, averageInvestedCapital, averageAssets].every(Number.isFinite) ||
          begin.investedCapital <= 0 || end.investedCapital <= 0 || averageInvestedCapital <= 0 || averageAssets <= 0) {
          audit.reason = 'invested capital or assets are missing, non-finite, or nonpositive';
        } else if (averageInvestedCapital < averageAssets * 0.01) audit.reason = 'average invested capital is below 1% of average assets';
        else {
          const nopat = operatingIncomeFact.value * (1 - effectiveTaxRate);
          const rawRoic = (nopat / averageInvestedCapital) * 100;
          audit.nopat = nopat;
          audit.rawValue = rawRoic;
          if (Number.isFinite(rawRoic)) roic = +rawRoic.toFixed(4);
          else audit.reason = 'ROIC result is non-finite';
        }
      }
      roicAudit = audit;
    }

    // Display-only annual GAAP FCF conversion versus matching-period annual
    // GAAP net income. Negative FCF is preserved when the denominator is a
    // sufficiently meaningful positive earnings base.
    const ocfSeries = firstAnnualSeries(usGaap, ['NetCashProvidedByUsedInOperatingActivities'], 'USD', asOfMs);
    const capexSeries = firstAnnualSeries(usGaap, [
      'PaymentsToAcquirePropertyPlantAndEquipment',
      'PaymentsForAdditionsToPropertyPlantAndEquipment',
    ], 'USD', asOfMs);
    const netIncomeSeries = firstAnnualSeries(usGaap, ['NetIncomeLoss', 'ProfitLoss'], 'USD', asOfMs);
    const ocfFact = ocfSeries[0] || null;
    if (!ocfFact) {
      fcfConversionAudit = { reason: 'missing annual operating cash flow' };
    } else {
      const period = { start: ocfFact.start, end: ocfFact.end };
      const capexFact = annualFactForPeriod(capexSeries, period, ocfFact.accn);
      const netIncomeFact = annualFactForPeriod(netIncomeSeries, period, ocfFact.accn);
      const revenueFact = annualFactForPeriod(qualityRevenueSeries, period, ocfFact.accn, true);
      const audit = { reason: null, period, operatingCashFlow: ocfFact, capex: capexFact, netIncome: netIncomeFact, revenue: revenueFact };

      if (excludedQualityMetricSector) audit.reason = qualityMetricEligibilityReason;
      else if (!annualPeriodIsCurrent(period.end, nowMs)) audit.reason = 'annual period is stale or future-dated';
      else if (!capexFact || !netIncomeFact || !revenueFact) audit.reason = 'missing matching-period CapEx, net income, or revenue';
      else if (!Number.isFinite(netIncomeFact.value) || netIncomeFact.value <= 0) audit.reason = 'net income is not positive';
      else {
        const revenueFloor = revenueFact.value * 0.001;
        audit.revenueFloor = revenueFloor;
        if (!Number.isFinite(revenueFloor) || netIncomeFact.value < revenueFloor) audit.reason = 'net income is below 0.1% of annual revenue';
        else {
          const annualFcfForConversion = ocfFact.value - Math.abs(capexFact.value);
          const rawConversion = (annualFcfForConversion / netIncomeFact.value) * 100;
          audit.annualFcf = annualFcfForConversion;
          audit.rawValue = rawConversion;
          if (Number.isFinite(rawConversion)) fcfConversion = +rawConversion.toFixed(4);
          else audit.reason = 'FCF conversion result is non-finite';
        }
      }
      fcfConversionAudit = audit;
    }


    // EPS: prefer the figure companies actually file over deriving one, since
    // filed EPS already accounts for the correct GAAP share-count methodology.
    secEps = firstAvailable(usGaap, ['EarningsPerShareDiluted', 'EarningsPerShareBasic'], (tag) => latestAnnual(tag, 'USD/shares', asOfMs));
    if (secEps === null && netIncome !== null) {
      const weightedShares = firstAvailable(
        usGaap,
        ['WeightedAverageNumberOfDilutedSharesOutstanding', 'WeightedAverageNumberOfSharesOutstandingBasic'],
        (tag) => latestAnnual(tag, 'shares', asOfMs)
      );
      if (weightedShares) secEps = +(netIncome / weightedShares).toFixed(4);
    }


    // EPS growth: compare the two most recent comparable annual EPS figures.
    const epsSeries = firstAnnualSeries(
      usGaap,
      [
        'EarningsPerShareDiluted',
        'EarningsPerShareBasic'
      ],
      'USD/shares',
      asOfMs
    );

    if (epsSeries.length >= 2) {
      // Absolute floor: EPS is already a per-share, roughly cross-company
      // figure, so a flat dollar minimum (rather than a relative one, as
      // used for FCF below) is appropriate here. $0.25 is chosen to
      // decisively cover a company sitting at practical breakeven (a few
      // cents per share) without nulling out genuinely modest-but-real
      // small earners well above that.
      epsGrowth = positiveBaseGrowthPct(
        epsSeries[0].value,
        epsSeries[1].value,
        EPS_GROWTH_MIN_BASE
      );
    }

    // Book value per share: equity / period-end shares outstanding. dei's cover-page
    // figure is preferred (most current); us-gaap's balance-sheet tag is the fallback.
    sharesOutstanding = (dei && latestInstant(dei.EntityCommonStockSharesOutstanding, 'shares', asOfMs))
      ?? latestInstant(usGaap.CommonStockSharesOutstanding, 'shares', asOfMs);
    if (equity && sharesOutstanding) secBookValuePerShare = +(equity / sharesOutstanding).toFixed(4);
  }

  // Scheduling metadata for fetchData.js's event-driven refresh - derived
  // from the same Assets-tag candidates already computed above for the net
  // debt calc, not a new SEC round-trip. Both null when there's nothing to
  // go on (no usGaap, or no qualifying candidates) - the "no schedule known"
  // case, which callers treat as "fall back to the weekly timer."
  const lastFiledDate = lastFiledDateFromCandidates(netDebtBalanceCandidates);
  const nextFilingDate = nextExpectedFilingDate(lastFiledDate);

  const name = (submissions && submissions.name) || (facts && facts.entityName) || null;
  const sector = (submissions && submissions.sicDescription) || null;
  return {
    name,
    sector,
    roe,
    debtEquity,
    secEps,
    secBookValuePerShare,
    lastFiledDate,
    nextExpectedFilingDate: nextFilingDate,
    revenueGrowth,
    epsGrowth,
    fcfGrowth,
    operatingMargin,
    marginTrend,
    annualOcf,
    annualCapex,
    annualFcf,
    annualFcfPeriodStart,
    annualFcfPeriodEnd,
    roic,
    fcfConversion,
    basicShareChange,
    roicAudit,
    debtEquityAudit,
    fcfConversionAudit,
    basicShareChangeAudit,
    netDebtBalanceCandidates,
    sharesOutstanding: Number.isFinite(sharesOutstanding) && sharesOutstanding > 0 ? sharesOutstanding : null,
    sic,
  };
}

// Controlled population entry point for the display-only annual quality
// metrics. It performs exactly one SEC Company Facts request, reuses the SIC
// already cached by the normal fundamentals pipeline, and returns no unrelated
// fields for persistence.
async function fetchDisplayQualityMetrics(sym, sic) {
  const result = await fetchFundamentals(sym, { displayMetricsOnly: true, sic });
  return {
    roic: result.roic ?? null,
    fcfConversion: result.fcfConversion ?? null,
    roicAudit: result.roicAudit || { reason: 'missing SEC CIK mapping' },
    fcfConversionAudit: result.fcfConversionAudit || { reason: 'missing SEC CIK mapping' },
  };
}

// Controlled population entry point for the display-only annual basic-share
// change. Exactly one Company Facts request; no submissions/profile refresh.
async function fetchDisplayShareMetrics(sym, asOfMs = Date.now()) {
  const result = await fetchFundamentals(sym, { displayMetricsOnly: true, asOfMs });
  return {
    basicShareChange: result.basicShareChange ?? null,
    basicShareChangeAudit: result.basicShareChangeAudit || { reason: 'missing SEC CIK mapping' },
  };
}

module.exports = {
  name: 'sec',
  health: client.health,
  fetchFundamentals,
  fetchDisplayQualityMetrics,
  fetchDisplayShareMetrics,
  recentNetDebtBalanceCandidates,
  basicShareChangeFromTag,
  // Exposed for scripts/reconstructScores.js: fetch a ticker's raw
  // submissions/companyfacts ONCE, then call deriveFundamentals() many
  // times with different options.asOfMs cutoffs against that same
  // in-memory data, instead of re-fetching SEC's full filing history once
  // per rebalance date.
  ensureCikMap,
  fetchSubmissions,
  fetchCompanyFacts,
  deriveFundamentals,
  // Exposed for fetchData.js's event-driven fundamentals refresh: resolveCik()
  // + fetchSubmissions() let it peek a ticker's filing list without pulling
  // companyfacts.json, and latestPeriodicFilingDate() reads that peek's result.
  resolveCik,
  latestPeriodicFilingDate,
  nextExpectedFilingDate,
};
