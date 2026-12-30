/**
 * STOCK SCREENER — DATA FETCHER (multi-source, cache-first, refresh-tiered)
 * Orchestrates the provider adapters in providers/, merges their fields into
 * a per-field-group cache, and writes companies.json for screener.js.
 * Run:  node fetchData.js   (then: node screener.js)
 *
 * Active providers: SEC (fundamentals) + Finnhub (valuation, analyst, news).
 * FMP was retired to backup/fmp.js on 2026-08-10 - see that file's header for
 * why and how to re-enable it. Not imported here anymore.
 */

const fs = require('fs');
const path = require('path');

/* ---- load .env (no dependency; shell-exported vars still win) ---- */
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile(path.join(__dirname, '.env'));

const finnhub = require('./providers/finnhub');
const sec = require('./providers/sec');
const fmpCongress = require('./providers/fmpCongress');

const FINNHUB_KEY = process.env.FINNHUB_API_KEY;

const TICKER_DELAY_MS = 350;
const CACHE_DIR = path.join(__dirname, 'cache');
const UNIVERSE_PATH = path.join(__dirname, 'universe.json');

// Refresh tiers: how old a cached group can be before we bother calling a provider again.
const DAILY_MAX_AGE_MS = 20 * 60 * 60 * 1000;      // quote/valuation: price/returns, pe/pb/beta/evEbitda/fcfYield/netDebtEbitda/peg (score-driving)
const WEEKLY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // fundamentals: roe, debtEquity, sector, name
// Analyst consensus and news/sentiment move slowly enough that a daily refetch
// is wasted quota - ~84h sits just past 3 full ~24h cron cycles, so with a
// roughly-daily cron this refreshes every 4th run (~twice a week). Tune by
// moving the hour count into the 48-72h band for a 3-day/~2.3x-week cadence
// instead, or back down to DAILY_MAX_AGE_MS to restore the old behavior.
const ANALYST_NEWS_MAX_AGE_MS = 84 * 60 * 60 * 1000;

// Event-driven fundamentals refresh: a ticker whose nextExpectedFilingDate
// (see providers/sec.js) falls within this many days of today gets a cheap
// submissions.json "peek" even while still fresh by WEEKLY_MAX_AGE_MS - see
// refreshFundamentalsGroup() below. Ten days each side of the ~91-day mark
// is a deliberately generous ~3-week window (real filing dates vary), not a
// guarantee - WEEKLY_MAX_AGE_MS remains the fallback for anything the peek
// misses or that has no known schedule yet (see lastFiledDateFromCandidates()
// in providers/sec.js for the first-run case).
const FILING_DUE_WINDOW_DAYS = 10;

// Congressional trade disclosures: one bulk refresh per run, not per-ticker,
// so it shares the DAILY tier purely to avoid re-fetching twice if the script
// runs more than once in a day - the real coverage comes from accumulating
// each day's newest ~100-per-chamber page into cache/congressTrades.json,
// not from this max-age gate. Records older than ~13 months are pruned on
// write to bound file growth; that's a display-window choice, unrelated to
// this refresh-cadence gate.
const CONGRESS_TRADES_MAX_AGE_MS = DAILY_MAX_AGE_MS;
const CONGRESS_TRADES_RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

function loadUniverse() {
  if (!fs.existsSync(UNIVERSE_PATH)) {
    console.error('\n  universe.json not found. Build it first:');
    console.error('    node buildUniverse.js\n');
    process.exit(1);
  }
  let universe;
  try {
    universe = JSON.parse(fs.readFileSync(UNIVERSE_PATH, 'utf8'));
  } catch (err) {
    console.error('\n  universe.json is unreadable (' + err.message + '). Rebuild it:');
    console.error('    node buildUniverse.js\n');
    process.exit(1);
  }
  const tickers = Array.isArray(universe.constituents) ? universe.constituents.map((c) => c.ticker).filter(Boolean) : [];
  if (!tickers.length) {
    console.error('\n  universe.json has no constituents. Rebuild it:');
    console.error('    node buildUniverse.js\n');
    process.exit(1);
  }
  return tickers;
}

const TICKERS = loadUniverse();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowISO = () => new Date().toISOString();

/* ---- cache: never let a failed request overwrite a good cached value ---- */
function readCache(name) {
  const file = path.join(CACHE_DIR, name);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.warn('  ! cache/' + name + ' unreadable (' + err.message + ') - starting empty');
    return {};
  }
}

function writeCacheAtomic(name, data) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const file = path.join(CACHE_DIR, name);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function mergeCacheEntry(cache, ticker, fields, source) {
  const entry = cache[ticker] || {};
  let changed = false;
  for (const [k, v] of Object.entries(fields)) {
    // The two display-only annual quality ratios deliberately overwrite with
    // null when a newer filing fails their strict economic-validity checks;
    // preserving an older numeric value would misrepresent it as current.
    const nullIsMeaningful = k === 'roic' || k === 'fcfConversion' || k === 'netDebtEbitda';
    if ((v === null || v === undefined) && !nullIsMeaningful) continue; // preserve existing null-protection for every established field
    entry[k] = v;
    changed = true;
  }
  // debtEquityAudit is only set when SEC data was actually read, so a missing
  // ratio beside it means "can't be calculated", not "the fetch failed", and
  // must clear the old number. (mergeFields() drops nulls before this point.)
  if (fields.debtEquityAudit) {
    entry.debtEquity = fields.debtEquity ?? null;
    entry.roe = fields.roe ?? null;
  }
  if (changed) {
    entry.source = source;
    entry.updatedAt = nowISO();
  }
  cache[ticker] = entry;
  return entry;
}

function isFresh(entry, maxAgeMs) {
  if (!entry || !entry.updatedAt) return false;
  const age = Date.now() - new Date(entry.updatedAt).getTime();
  return Number.isFinite(age) && age >= 0 && age < maxAgeMs;
}

// Freshness gate for one cache group: serves the cached entry untouched (no network call)
// when it's still within maxAgeMs, otherwise calls fetchFn and merges the result. A failed
// fetchFn returns {} so mergeCacheEntry falls back to whatever was already cached, and does
// NOT bump updatedAt - so a failed refresh is correctly still "stale" next run, not falsely fresh.
async function refreshGroup(label, cache, ticker, maxAgeMs, fetchFn, source, stats, tickerLog) {
  const cached = cache[ticker];
  if (isFresh(cached, maxAgeMs)) {
    stats.cacheHits++;
    tickerLog.cached.push(label);
    return cached;
  }
  stats.fetchAttempts++;
  tickerLog.fetched.push(label);
  const fresh = await fetchFn(ticker);
  return mergeCacheEntry(cache, ticker, fresh, source);
}

// The newest periodic filing we know about for this ticker: lastFiledDate
// comes from companyfacts.json (what our cached numbers actually reflect),
// lastSeenFilingDate from a submissions.json peek that found a newer filing
// whose numbers companyfacts.json didn't contain yet. SEC sometimes lists a
// 10-Q in submissions.json days or weeks before its facts appear in
// companyfacts.json (seen with combined parent/subsidiary filers such as
// CMS, PCG, KIM, ESS), and without remembering the seen date the peek would
// trigger a full refresh every day until the due window closed.
function latestKnownFilingDate(entry) {
  const a = entry.lastFiledDate || null;
  const b = entry.lastSeenFilingDate || null;
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function isFilingDueSoon(entry) {
  if (!entry) return false;
  const nextDue = sec.nextExpectedFilingDate(latestKnownFilingDate(entry));
  if (!nextDue) return false; // no schedule known - e.g. first run for this ticker
  const dueMs = new Date(nextDue).getTime();
  if (!Number.isFinite(dueMs)) return false;
  const windowMs = FILING_DUE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return Math.abs(Date.now() - dueMs) <= windowMs;
}

// Each ticker's weekly fundamentals refresh is pinned to one weekday
// (Mon-Fri, 1-5 in getUTCDay() terms), derived from a hash of the ticker
// string so it's stable across runs and unaffected by other tickers joining
// or leaving the universe. Without this, every entry refreshed on the same
// day (e.g. after a cold-cache run) expires on the same day 7 days later,
// and stays bunched forever. Weekdays only, not 7 slots: daily.yml only runs
// Mon-Fri, so weekend slots would all land on Monday's run.
const FUNDAMENTALS_REFRESH_SLOTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

function fnv1a32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function refreshSlotWeekday(ticker) {
  return 1 + (fnv1a32(ticker) % FUNDAMENTALS_REFRESH_SLOTS); // 1=Mon .. 5=Fri (UTC)
}

// True when this ticker's slot weekday has come around since the entry was
// last written - i.e. it hasn't been refreshed on or after the start (UTC
// midnight) of its most recent slot day. Anchored to the calendar, not to
// the last refresh, so an early refresh (the due-soon path below) or a
// missed run never permanently shifts a ticker off its slot.
function missedRefreshSlot(entry, ticker, nowMs = Date.now()) {
  if (!entry || !entry.updatedAt) return true;
  const updatedMs = new Date(entry.updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return true;
  const todayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const daysSinceSlot = (new Date(todayStartMs).getUTCDay() - refreshSlotWeekday(ticker) + 7) % 7;
  return updatedMs < todayStartMs - daysSinceSlot * DAY_MS;
}

// Event-driven variant of refreshGroup(), fundamentals-only. Three paths,
// checked in order:
//   1. Not fresh by WEEKLY_MAX_AGE_MS, or this ticker's refresh-slot weekday
//      has come around since it was last refreshed (see missedRefreshSlot()
//      above), or no cache entry at all - full refresh. The WEEKLY_MAX_AGE_MS
//      check is the fallback safety net and never goes away: anything
//      off-schedule or missed by path 2 still gets picked up within a week.
//      The slot check only ever refreshes a ticker earlier than that, never
//      later. Also the only path a brand-new ticker (no lastFiledDate yet)
//      can take, which is how it acquires one.
//   2. Fresh, but a new filing is plausibly due (see isFilingDueSoon()) -
//      peek submissions.json only (cheap: no companyfacts.json). If it shows
//      a filing newer than latestKnownFilingDate(), do the full refresh
//      early. If that refresh succeeds but companyfacts.json still doesn't
//      contain the new filing, record it as lastSeenFilingDate so this
//      filing never triggers another early refresh; the weekly/slot refresh
//      picks up its numbers once SEC publishes them. If the peek shows
//      nothing new, the cache entry is left completely untouched (no
//      mergeCacheEntry call) so it's still due for a peek tomorrow, for as
//      long as the due-soon window lasts.
//   3. Fresh, not due soon - cache hit, zero requests, same as today.
async function refreshFundamentalsGroup(cache, ticker, stats, tickerLog) {
  const cached = cache[ticker];

  // Entries without debtEquityAudit predate the Dec 2026 Debt/Equity and ROE
  // fix, so they are recalculated once instead of waiting out the week.
  const predatesRatioFix = !cached || !cached.debtEquityAudit;
  if (predatesRatioFix || !isFresh(cached, WEEKLY_MAX_AGE_MS) || missedRefreshSlot(cached, ticker)) {
    stats.fetchAttempts++;
    tickerLog.fetched.push('fundamentals');
    const fresh = await fetchFundamentals(ticker);
    return mergeCacheEntry(cache, ticker, fresh, 'sec');
  }

  if (isFilingDueSoon(cached)) {
    stats.submissionsChecked++;
    const cik = await sec.resolveCik(ticker);
    if (cik) {
      const submissions = await sec.fetchSubmissions(cik);
      const latestFiled = sec.latestPeriodicFilingDate(submissions);
      const known = latestKnownFilingDate(cached);
      if (latestFiled && (!known || latestFiled > known)) {
        stats.fetchAttempts++;
        tickerLog.fetched.push('fundamentals(early-filing)');
        const fresh = await fetchFundamentals(ticker);
        const entry = mergeCacheEntry(cache, ticker, fresh, 'sec');
        // Only when the fetch itself succeeded (fresh carries a lastFiledDate)
        // but still predates the filing the peek saw - a failed fetch leaves
        // this unset so tomorrow's run retries it.
        if (fresh.lastFiledDate && fresh.lastFiledDate < latestFiled) {
          entry.lastSeenFilingDate = latestFiled;
          tickerLog.checked.push('fundamentals(filing ' + latestFiled + ' not in companyfacts yet)');
        }
        return entry;
      }
    }
    tickerLog.checked.push('fundamentals(due-soon, nothing new)');
    return cached;
  }

  stats.cacheHits++;
  tickerLog.cached.push('fundamentals');
  return cached;
}

/* ---- congressional trade disclosures: one bulk refresh, not per-ticker ----
 * cache/congressTrades.json shape: { meta: { updatedAt }, trades: [...] }.
 * Each run merges freshly-fetched records into whatever's already stored,
 * deduping by id (see providers/fmpCongress.js) and pruning anything past
 * CONGRESS_TRADES_RETENTION_MS, so coverage accumulates across runs instead
 * of being limited to whatever the free tier's page=0 returns on any one day. */
async function refreshCongressTrades() {
  const FILE = 'congressTrades.json';
  const existing = readCache(FILE);
  const trades = Array.isArray(existing.trades) ? existing.trades : [];

  if (isFresh(existing.meta, CONGRESS_TRADES_MAX_AGE_MS)) {
    console.log('  Congress trades: cached (' + trades.length + ' records, last refreshed ' + existing.meta.updatedAt + ')');
    return;
  }
  if (!process.env.FMP_API_KEY) {
    console.log('  Congress trades: skipped (FMP_API_KEY not set)');
    return;
  }

  const fresh = await fmpCongress.fetchAllLatest();
  const byId = new Map(trades.map((t) => [t.id, t]));
  let added = 0;
  for (const t of fresh) {
    if (!byId.has(t.id)) { byId.set(t.id, t); added++; }
  }

  const cutoffMs = Date.now() - CONGRESS_TRADES_RETENTION_MS;
  const merged = [...byId.values()]
    .filter((t) => {
      const ts = new Date(t.transactionDate).getTime();
      return !Number.isFinite(ts) || ts >= cutoffMs;
    })
    .sort((a, b) => (a.transactionDate < b.transactionDate ? 1 : a.transactionDate > b.transactionDate ? -1 : 0));

  writeCacheAtomic(FILE, { meta: { updatedAt: nowISO() }, trades: merged });
  console.log('  Congress trades: fetched ' + fresh.length + ' latest (' + added + ' new), ' + merged.length + ' total tracked, provider: ' + fmpCongress.health.state);
}

/* ---- S&P 500 benchmark (SPY): one price, isolated from the scored universe ----
 * Written only to cache/benchmark.json - never to companies.json, never
 * through refreshGroup, never added to TICKERS/loadUniverse(). Powers the
 * Paper Trading tab's "Compare to S&P 500" chart line client-side; not a
 * scoring input in any way. Reuses finnhub.fetchQuote(), the exact same
 * function already used for every scored ticker's price - the isolation is
 * entirely about where the result is written (its own file, its own
 * variable, never touching the `companies` array), not a different fetch
 * mechanism. */
async function refreshBenchmark() {
  const FILE = 'benchmark.json';
  const existing = readCache(FILE);

  if (isFresh(existing.meta, DAILY_MAX_AGE_MS)) {
    console.log('  Benchmark (SPY): cached (' + (existing.spy && existing.spy.price) + ')');
    return;
  }

  const q = await finnhub.fetchQuote('SPY');
  if (q.price == null) {
    console.log('  Benchmark (SPY): fetch failed - keeping previous cached value untouched');
    return;
  }

  writeCacheAtomic(FILE, { meta: { updatedAt: nowISO() }, spy: { price: q.price, updatedAt: nowISO() } });
  console.log('  Benchmark (SPY): $' + q.price);
}

/* ---- fundamentals (weekly): SEC-primary ---- */
// name/sector/roe/debtEquity only now - pe/pb/beta moved to the daily valuation
// group below since they're price-derived and price moves daily, not weekly.
const FUNDAMENTALS_FIELDS = ['name', 'sector', 'roe', 'debtEquity', 'roic', 'fcfConversion', 'basicShareChange'];
// secEps/secBookValuePerShare ride along in the same weekly-cached entry purely
// as internal fallback inputs for fetchValuation() - never part of companies.json.
const FUNDAMENTALS_MERGE_FIELDS = [
  ...FUNDAMENTALS_FIELDS,
  'secEps',
  'secBookValuePerShare',
  'revenueGrowth',
  'epsGrowth',
  'fcfGrowth',
  'operatingMargin',
  'marginTrend',
  'annualOcf',
  'annualCapex',
  'annualFcf',
  'annualFcfPeriodStart',
  'annualFcfPeriodEnd',
  'sharesOutstanding',
  'sic',
  'roicAudit',
  'debtEquityAudit',
  'fcfConversionAudit',
  'basicShareChangeAudit',
  'netDebtBalanceCandidates',
  // Scheduling metadata for the event-driven refresh below - never part of
  // companies.json, same as secEps/secBookValuePerShare above.
  'lastFiledDate',
  'nextExpectedFilingDate',
];

// Daily, price-derived valuation fields (ret3m/ret6m/ret1y/pctBelow52wHigh
// included: Finnhub's 13/26/52-week returns and 52-week high come from the
// same /stock/metric call as beta/EPS).
const VALUATION_FIELDS = ['pe', 'pb', 'beta', 'ret3m', 'ret6m', 'ret1y', 'pctBelow52wHigh', 'evEbitda', 'fcfYield', 'netDebtEbitda'];

// SIC 6000-6499 covers banks, credit institutions, securities brokers and
// insurers. Conventional enterprise value/EBITDA is not comparable for these
// businesses because financing is part of operations. REITs (notably SIC
// 6798) are intentionally not excluded.
function isExcludedFinancialInstitution(sic) {
  return Number.isInteger(sic) && sic >= 6000 && sic <= 6499;
}

const EBITDA_SERIES_MAX_AGE_MS = 200 * 24 * 60 * 60 * 1000;
const ANNUAL_FCF_MAX_AGE_MS = 550 * 24 * 60 * 60 * 1000;

function hasCurrentPositiveTtmEbitda(rows, nowMs = Date.now()) {
  if (!Array.isArray(rows) || rows.length < 4) return false;
  const latestFour = rows.slice(0, 4);
  const dates = latestFour.map((row) => new Date(row.period).getTime());
  const values = latestFour.map((row) => row.value);
  if (dates.some((v) => !Number.isFinite(v)) || values.some((v) => !Number.isFinite(v))) return false;
  if (new Set(dates).size !== 4) return false;
  if (dates[0] > nowMs + 14 * 24 * 60 * 60 * 1000 || nowMs - dates[0] > EBITDA_SERIES_MAX_AGE_MS) return false;

  const spanDays = (dates[0] - dates[3]) / (24 * 60 * 60 * 1000);
  if (spanDays < 200 || spanDays > 400) return false;
  for (let i = 0; i < 3; i++) {
    const gapDays = (dates[i] - dates[i + 1]) / (24 * 60 * 60 * 1000);
    if (gapDays < 45 || gapDays > 140) return false;
  }

  return values.reduce((sum, value) => sum + value, 0) > 0;
}

// PEG rate-level floor: epsGrowth already has an upstream floor
// (EPS_GROWTH_MIN_BASE in providers/sec.js), but that one protects a tiny
// PRIOR EPS DOLLAR VALUE, not a tiny GROWTH RATE - a dollar-normal company
// with a barely-positive growth rate (e.g. MKC at 0.34% -> an unguarded PEG
// near 27) sails through that floor untouched. This is a separate,
// PEG-specific gate on the rate itself. Tunable.
const PEG_MIN_GROWTH_PCT = 2;

const NET_DEBT_BALANCE_MAX_AGE_MS = 200 * 24 * 60 * 60 * 1000;

function calculateNetDebtEbitda(metrics, fundamentalsEntry, nowMs = Date.now()) {
  const sic = fundamentalsEntry && fundamentalsEntry.sic;
  const ebitdaAudit = metrics && metrics.ttmEbitdaAudit;
  const audit = {
    reason: null,
    sic: Number.isInteger(sic) ? sic : null,
    latestEbitdaPeriod: ebitdaAudit ? ebitdaAudit.latestPeriod : null,
    ttmEbitda: ebitdaAudit ? ebitdaAudit.ttmEbitda : null,
    ttmEbitdaUnit: 'USD millions',
    ebitdaValidation: ebitdaAudit || null,
    selectedBalance: null,
    balanceOffsetDays: null,
    netDebt: null,
    netDebtUnit: 'USD',
    interpretation: sic === 6798 ? 'REIT: uses GAAP EBITDA, not EBITDAre.' : null,
  };

  if (!Number.isInteger(sic)) audit.reason = 'missing_valid_sic';
  else if (isExcludedFinancialInstitution(sic)) audit.reason = 'financial_institution_excluded';
  else if (!ebitdaAudit) audit.reason = 'ttm_ebitda_audit_missing';
  else if (ebitdaAudit.reason) audit.reason = ebitdaAudit.reason;
  if (audit.reason) return { value: null, audit };

  const targetMs = new Date(ebitdaAudit.latestPeriod).getTime();
  if (!Number.isFinite(targetMs)) {
    audit.reason = 'quarterly_ebitda_invalid_period';
    return { value: null, audit };
  }

  const candidates = Array.isArray(fundamentalsEntry.netDebtBalanceCandidates)
    ? fundamentalsEntry.netDebtBalanceCandidates
    : [];
  const aligned = candidates
    .map((candidate) => ({
      candidate,
      offsetDays: Math.round((new Date(candidate.date).getTime() - targetMs) / (24 * 60 * 60 * 1000)),
    }))
    .filter((row) => Number.isFinite(row.offsetDays) && Math.abs(row.offsetDays) <= 14)
    .sort((a, b) => Math.abs(a.offsetDays) - Math.abs(b.offsetDays) || String(b.candidate.date).localeCompare(String(a.candidate.date)));
  if (!aligned.length) {
    audit.reason = 'aligned_sec_balance_missing';
    return { value: null, audit };
  }

  const selected = aligned[0];
  audit.selectedBalance = selected.candidate;
  audit.balanceOffsetDays = selected.offsetDays;
  const balanceMs = new Date(selected.candidate.date).getTime();
  if (!Number.isFinite(balanceMs) || balanceMs > nowMs + 14 * 24 * 60 * 60 * 1000 || nowMs - balanceMs > NET_DEBT_BALANCE_MAX_AGE_MS) {
    audit.reason = 'sec_balance_stale_or_future';
  } else if (selected.candidate.reason) {
    audit.reason = selected.candidate.reason;
  } else if (!Number.isFinite(selected.candidate.netDebt)) {
    audit.reason = 'net_debt_nonfinite';
  }
  if (audit.reason) return { value: null, audit };

  audit.netDebt = selected.candidate.netDebt;
  const denominator = ebitdaAudit.ttmEbitda * 1e6;
  const rawValue = selected.candidate.netDebt / denominator;
  if (!Number.isFinite(rawValue)) {
    audit.reason = 'net_debt_ebitda_nonfinite';
    return { value: null, audit };
  }
  audit.rawValue = rawValue;
  return { value: +rawValue.toFixed(4), audit };
}

function mergeFields(keys, ...sources) {
  const out = {};
  for (const k of keys) {
    for (const src of sources) {
      if (src && src[k] !== null && src[k] !== undefined) {
        out[k] = src[k];
        break;
      }
    }
  }
  return out;
}

async function fetchFundamentals(sym) {
  const secFields = await sec.fetchFundamentals(sym);
  return mergeFields(FUNDAMENTALS_MERGE_FIELDS, secFields);
}

/* ---- valuation (daily): Finnhub-primary ---- */
// Live price x (Finnhub epsTTM / book-value-per-share) for pe/pb, Finnhub's
// own beta, and Finnhub's pre-computed 13/26-week returns for ret3m/ret6m -
// all from the two calls below. Where Finnhub's basic-financials call is
// missing eps/book-value, falls back to the SEC-derived figures already
// cached on this ticker's weekly fundamentals entry (zero extra SEC calls).
// Never fakes a ratio: missing/non-positive inputs stay null.
async function fetchValuation(sym, fundamentalsEntry) {
  const quote = await finnhub.fetchQuote(sym);
  if (quote.price === null || quote.price === undefined) return {}; // no live price - nothing to compute

  const metrics = await finnhub.fetchMetrics(sym);
  const eps = metrics.epsTTM ?? fundamentalsEntry.secEps ?? null;
  const bookValue = metrics.bookValuePerShare ?? fundamentalsEntry.secBookValuePerShare ?? null;

  // Percent below 52-week high: missing/non-positive high stays null (never
  // faked, same rule as every other ratio here). A stale high that's
  // somehow below the current live price would otherwise produce a negative
  // "percent below" - clamp to 0 rather than show that nonsense.
  let pctBelow52wHigh = null;
  if (metrics.week52High !== null && metrics.week52High !== undefined && metrics.week52High > 0) {
    const raw = ((metrics.week52High - quote.price) / metrics.week52High) * 100;
    pctBelow52wHigh = +Math.max(0, raw).toFixed(2);
  }

  let evEbitda = null;
  if (
    fundamentalsEntry.sic !== null &&
    fundamentalsEntry.sic !== undefined &&
    !isExcludedFinancialInstitution(fundamentalsEntry.sic) &&
    Number.isFinite(metrics.evEbitdaTTM) &&
    metrics.evEbitdaTTM > 0 &&
    metrics.evEbitdaTTM <= 200 &&
    Number.isFinite(metrics.ebitdPerShareTTM) &&
    metrics.ebitdPerShareTTM > 0 &&
    hasCurrentPositiveTtmEbitda(metrics.quarterlyEbitda)
  ) {
    evEbitda = metrics.evEbitdaTTM;
  }

  let fcfYield = null;
  const netDebtResult = calculateNetDebtEbitda(metrics, fundamentalsEntry);
  const calculatedMarketCapitalization = Number.isFinite(fundamentalsEntry.sharesOutstanding) &&
    fundamentalsEntry.sharesOutstanding > 0 && Number.isFinite(quote.price) && quote.price > 0
    ? quote.price * fundamentalsEntry.sharesOutstanding
    : null;
  const finnhubMarketCapitalization = Number.isFinite(metrics.marketCapitalization) && metrics.marketCapitalization > 0
    ? metrics.marketCapitalization * 1e6
    : null;
  const marketCapComparisonRatio = calculatedMarketCapitalization !== null && finnhubMarketCapitalization !== null
    ? calculatedMarketCapitalization / finnhubMarketCapitalization
    : null;
  const marketCapsConsistent = Number.isFinite(marketCapComparisonRatio) &&
    marketCapComparisonRatio >= 0.75 && marketCapComparisonRatio <= 1.25;
  const annualFcfPeriodMs = new Date(fundamentalsEntry.annualFcfPeriodEnd).getTime();
  const annualFcfCurrent = Number.isFinite(annualFcfPeriodMs) &&
    annualFcfPeriodMs <= Date.now() + 14 * 24 * 60 * 60 * 1000 &&
    Date.now() - annualFcfPeriodMs <= ANNUAL_FCF_MAX_AGE_MS;
  if (
    Number.isFinite(fundamentalsEntry.annualFcf) &&
    annualFcfCurrent &&
    !isExcludedFinancialInstitution(fundamentalsEntry.sic) &&
    Number.isFinite(fundamentalsEntry.sharesOutstanding) &&
    fundamentalsEntry.sharesOutstanding > 0 &&
    marketCapsConsistent
  ) {
    const equityMarketValue = calculatedMarketCapitalization;
    if (Number.isFinite(equityMarketValue) && equityMarketValue > 0) {
      fcfYield = +((fundamentalsEntry.annualFcf / equityMarketValue) * 100).toFixed(4);
    }
  }

  const pe = eps !== null && eps > 0 ? +(quote.price / eps).toFixed(2) : null;
  const pb = bookValue !== null && bookValue > 0 ? +(quote.price / bookValue).toFixed(2) : null;

  // PEG = P/E ÷ epsGrowth, using epsGrowth's stored percent value directly
  // (e.g. 22.7 for 22.7% - NO additional *100 scaling). Null-gated, in
  // order: pe null -> null; epsGrowth null -> null (already inherited from
  // epsGrowth's own upstream guard, kept explicit here for safety);
  // epsGrowth <= 0 -> null; epsGrowth < PEG_MIN_GROWTH_PCT -> null (see
  // that constant's comment above). Never clipped - a gated PEG is null,
  // not a capped number.
  const epsGrowth = fundamentalsEntry.epsGrowth ?? null;
  let peg = null;
  if (pe !== null && epsGrowth !== null && epsGrowth > 0 && epsGrowth >= PEG_MIN_GROWTH_PCT) {
    peg = +(pe / epsGrowth).toFixed(3);
  }

  return {
    pe,
    pb,
    beta: metrics.beta ?? null,
    ret3m: metrics.ret3m ?? null,
    ret6m: metrics.ret6m ?? null,
    ret1y: metrics.ret1y ?? null,
    pctBelow52wHigh,
    evEbitda,
    fcfYield,
    netDebtEbitda: netDebtResult.value,
    peg,
    // Internal audit trail only; none of these fields enter companies.json.
    annualOcf: fundamentalsEntry.annualOcf ?? null,
    annualCapex: fundamentalsEntry.annualCapex ?? null,
    annualFcfPeriodStart: fundamentalsEntry.annualFcfPeriodStart ?? null,
    annualFcfPeriodEnd: fundamentalsEntry.annualFcfPeriodEnd ?? null,
    secSharesOutstanding: fundamentalsEntry.sharesOutstanding ?? null,
    calculatedMarketCapitalization,
    finnhubMarketCapitalization,
    marketCapComparisonRatio,
    // Internal Net Debt/EBITDA audit inputs. These stay in quote cache only.
    quarterlyEbitda: metrics.quarterlyEbitda ?? [],
    ttmEbitda: metrics.ttmEbitda ?? null,
    ttmEbitdaLatestPeriod: metrics.ttmEbitdaLatestPeriod ?? null,
    ttmEbitdaAudit: metrics.ttmEbitdaAudit ?? null,
    enterpriseValue: metrics.enterpriseValue ?? null,
    ebitdPerShareTTM: metrics.ebitdPerShareTTM ?? null,
    netDebtEbitdaAudit: netDebtResult.audit,
    // Not part of companies.json's 26-field output (pe/pb/ret1y/pctBelow52wHigh
    // already derive from it) - cached here purely so the report's detail
    // panel can show a real, timestamped price without a live browser-side
    // fetch (see conversation).
    price: quote.price,
  };
}

/* ---- run ---- */
async function main() {
  if (!FINNHUB_KEY) {
    console.error('\n  Missing API key. Set it in .env (see .env.example):');
    console.error('    FINNHUB_API_KEY=your_finnhub_key\n');
    process.exit(1);
  }

  const fundamentalsCache = readCache('fundamentals.json'); // name, sector, roe, debtEquity (+ secEps/secBookValuePerShare)
  const quoteCache = readCache('quote.json');                // pe, pb, beta, ret3m, ret6m
  const analystCache = readCache('analyst.json');             // analyst
  const newsCache = readCache('news.json');                   // sentiment

  await refreshCongressTrades(); // bulk, not per-ticker - see its own comment
  await refreshBenchmark(); // SPY only, isolated from the scored universe - see its own comment

  const companies = [];
  const stats = {
    fundamentals: { cacheHits: 0, fetchAttempts: 0 },
    quote: { cacheHits: 0, fetchAttempts: 0 },
    analyst: { cacheHits: 0, fetchAttempts: 0 },
    news: { cacheHits: 0, fetchAttempts: 0 },
  };
  stats.fundamentals.submissionsChecked = 0; // event-driven "peek" count - see refreshFundamentalsGroup()
  console.log('\n  Fetching ' + TICKERS.length + ' tickers...\n');

  for (const sym of TICKERS) {
    const tickerLog = { cached: [], fetched: [], checked: [] };

    const fundamentals = await refreshFundamentalsGroup(fundamentalsCache, sym, stats.fundamentals, tickerLog);
    const quote = await refreshGroup('quote', quoteCache, sym, DAILY_MAX_AGE_MS, (t) => fetchValuation(t, fundamentals), 'finnhub', stats.quote, tickerLog);
    const analystEntry = await refreshGroup('analyst', analystCache, sym, ANALYST_NEWS_MAX_AGE_MS, finnhub.fetchAnalyst, 'finnhub', stats.analyst, tickerLog);
    const newsEntry = await refreshGroup('news', newsCache, sym, ANALYST_NEWS_MAX_AGE_MS, finnhub.fetchSentiment, 'finnhub', stats.news, tickerLog);

    const tag = [
      tickerLog.cached.length ? 'cache: ' + tickerLog.cached.join(',') : null,
      tickerLog.fetched.length ? 'fetch: ' + tickerLog.fetched.join(',') : null,
      tickerLog.checked.length ? 'checked: ' + tickerLog.checked.join(',') : null,
    ].filter(Boolean).join('  ');
    console.log('  - ' + sym + (tag ? '   (' + tag + ')' : ''));

    companies.push({
      ticker: sym,
      name: fundamentals.name || sym,
      sector: fundamentals.sector || 'Unknown',
      pe: quote.pe ?? null,
      pb: quote.pb ?? null,
      ret3m: quote.ret3m ?? null,
      ret6m: quote.ret6m ?? null,
      ret1y: quote.ret1y ?? null,
      pctBelow52wHigh: quote.pctBelow52wHigh ?? null,
      evEbitda: quote.evEbitda ?? null,
      fcfYield: quote.fcfYield ?? null,
      netDebtEbitda: quote.netDebtEbitda ?? null,
      peg: quote.peg ?? null,
      roe: fundamentals.roe ?? null,
      debtEquity: fundamentals.debtEquity ?? null,
      roic: fundamentals.roic ?? null,
      fcfConversion: fundamentals.fcfConversion ?? null,
      basicShareChange: fundamentals.basicShareChange ?? null,
      revenueGrowth: fundamentals.revenueGrowth ?? null,
      epsGrowth: fundamentals.epsGrowth ?? null,
      fcfGrowth: fundamentals.fcfGrowth ?? null,
      operatingMargin: fundamentals.operatingMargin ?? null,
      marginTrend: fundamentals.marginTrend ?? null,
      sentiment: newsEntry.sentiment ?? null,
      analyst: analystEntry.analyst ?? null,
      beta: quote.beta ?? null,
    });

    // write after every ticker so an interrupted run doesn't lose already-fetched data
    writeCacheAtomic('fundamentals.json', fundamentalsCache);
    writeCacheAtomic('quote.json', quoteCache);
    writeCacheAtomic('analyst.json', analystCache);
    writeCacheAtomic('news.json', newsCache);

    await sleep(TICKER_DELAY_MS);
  }

  const outPath = path.join(__dirname, 'companies.json');
  fs.writeFileSync(outPath, JSON.stringify(companies, null, 2));

  const withValuation = companies.filter((c) => c.pe !== null || c.pb !== null || c.beta !== null).length;
  const withFullValuation = companies.filter((c) => c.pe !== null && c.pb !== null && c.beta !== null).length;
  const withReturns = companies.filter((c) => c.ret3m !== null || c.ret6m !== null).length;
  const withFullReturns = companies.filter((c) => c.ret3m !== null && c.ret6m !== null).length;
  const secFundamentals = companies.filter((c) => c.roe !== null || c.debtEquity !== null).length;
  console.log('\n  Wrote ' + companies.length + ' companies -> ' + outPath);
  console.log('  (' + secFundamentals + ' have roe/debtEquity, ' + withValuation + ' have at least one of pe/pb/beta (' + withFullValuation + ' all three), '
    + withReturns + ' have at least one of ret3m/ret6m (' + withFullReturns + ' both))');

  console.log('\n  Provider health:');
  for (const p of [sec, finnhub, fmpCongress]) {
    const h = p.health;
    console.log('  ' + p.name.padEnd(9) + h.state + (h.detail ? ' (' + h.detail + ')' : ''));
  }

  console.log('\n  Refresh summary (' + TICKERS.length + ' tickers):');
  const fmtStat = (label, tierHours, s) =>
    '  ' + label.padEnd(13) + 'cache: ' + String(s.cacheHits).padStart(2) +
    '   fetched: ' + String(s.fetchAttempts).padStart(2) +
    (s.submissionsChecked ? '   submissions-checked: ' + String(s.submissionsChecked).padStart(2) : '') +
    '   (max age ' + tierHours + 'h)';
  console.log(fmtStat('fundamentals', Math.round(WEEKLY_MAX_AGE_MS / 3600000), stats.fundamentals));
  console.log(fmtStat('quote', Math.round(DAILY_MAX_AGE_MS / 3600000), stats.quote));
  console.log(fmtStat('analyst', Math.round(ANALYST_NEWS_MAX_AGE_MS / 3600000), stats.analyst));
  console.log(fmtStat('news', Math.round(ANALYST_NEWS_MAX_AGE_MS / 3600000), stats.news));

  console.log('\n  Next:  node screener.js\n');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('\n  Fatal error: ' + err.message);
    process.exit(1);
  });
}

// Exported for the controlled, metric-only population/audit workflow. Requiring
// this module does not run the normal refresh pipeline, so unrelated providers
// and cache groups remain untouched.
module.exports = { calculateNetDebtEbitda };
