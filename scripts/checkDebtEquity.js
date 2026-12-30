/**
 * Read-only report: runs the current Debt/Equity logic over exported SEC data
 * and compares it with the values the live site shows.
 *   node scripts/checkDebtEquity.js <companies.json> <debt-facts.json>
 */
const fs = require('fs');
const sec = require('../providers/sec');

const [companiesPath, factsPath] = process.argv.slice(2);
const companies = Object.values(JSON.parse(fs.readFileSync(companiesPath, 'utf8')));
const facts = JSON.parse(fs.readFileSync(factsPath, 'utf8'));
const M = (v) => Math.round(v / 1e6);
const NOISE = /Securities|FairValue|Maximum|Available|Remaining|Unused|Proceeds|Repay|Interest|Issuance|Receivable|Maturit.*(Year|Twelve)|Repayments|Amortiz|Discount|Premium|Gain|Loss|Fee|Capacity|Increase|Decrease|Allowance|HeldFor|LoansAnd|Issued|FaceAmount|Collateral|Extinguish/;

const resolved = [], unresolved = [];
for (const c of companies) {
  const gaap = facts[c.ticker];
  if (!gaap) { unresolved.push(c.ticker + '|' + c.debtEquity + '|nodata'); continue; }
  const usGaap = Object.fromEntries(Object.entries(gaap).map(([tag, rows]) => [tag, { units: { USD: rows } }]));
  const d = sec.deriveFundamentals(null, { facts: { 'us-gaap': usGaap } });
  if (d.debtEquity !== null) { const a = d.debtEquityAudit; resolved.push([c.ticker, c.debtEquity, d.debtEquity, M(a.debt), M(a.equity), a.date.slice(2), a.method.map((t) => t.replace(/[a-z]+/g, (w) => w.slice(0, 2))).join('+')].join('|')); continue; }
  const eq = (gaap.StockholdersEquity || gaap.StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest || [])
    .slice().sort((a, b) => b.end.localeCompare(a.end))[0];
  const date = d.netDebtBalanceCandidates[0] && d.netDebtBalanceCandidates[0].date;
  const tags = Object.entries(gaap)
    .filter(([tag]) => /Debt|Notes|Borrow|CommercialPaper|LineOfCredit|Loan/.test(tag) && !NOISE.test(tag))
    .map(([tag, rows]) => [tag, rows.slice().sort((a, b) => b.end.localeCompare(a.end))[0]])
    .sort((a, b) => b[1].val - a[1].val).slice(0, 7)
    .map(([tag, r]) => tag + '=' + M(r.val) + (r.end === date ? '' : '@' + r.end.slice(2, 7)));
  if (d.debtEquityAudit.reason === 'equity is zero or negative') { unresolved.push(c.ticker + '|' + c.debtEquity + '|NEG'); continue; }
  unresolved.push([c.ticker, c.debtEquity, 'eq' + (eq ? M(eq.val) : '?'), ...tags].join('|'));
}
// Annotations are the only output readable through GitHub's API, so the full
// lists go there in chunks as well as into the log.
const emit = (title, lines) => {
  console.log(title + ': ' + lines.length + '\n' + lines.join('\n'));
  let chunk = [], part = 1;
  const flush = () => { if (chunk.length) console.log('::notice title=' + title + ' ' + part++ + '::' + chunk.join('%0A')); chunk = []; };
  for (const line of lines) { if (chunk.join('___').length + line.length > 3500) flush(); chunk.push(line); }
  flush();
};
emit(process.env.PART === 'resolved' ? 'Resolved' : 'Unresolved', process.env.PART === 'resolved' ? resolved : unresolved);
if (process.env.PART === 'unresolved') {
  emit('EquityRows', ['QCOM', 'AVGO', 'UNH', 'CARR', 'HAS', 'ITW', 'CPRT', 'WDC', 'VTRS'].map((t) => t + '|' + (facts[t].StockholdersEquity || [])
    .slice().sort((a, b) => (a.end < b.end ? 1 : -1)).slice(0, 7)
    .map((r) => [r.end.slice(2), M(r.val), r.form, r.filed.slice(2), r.accn.slice(-4)].join(',')).join(' ; ')));
}
