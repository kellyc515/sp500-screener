// Run: node --test
const test = require('node:test');
const assert = require('node:assert');
// sec.js requires this at load time; these tests make no network requests.
process.env.SEC_USER_AGENT = process.env.SEC_USER_AGENT || 'offline tests';
const { deriveFundamentals } = require('../providers/sec');

const NOW = Date.parse('2026-12-01');
const row = (val, end = '2026-09-30', accn = 'q3') => ({ val, end, accn, form: '10-Q', fp: 'Q3', filed: '2026-10-25' });
const derive = (tags) => {
  const gaap = { Assets: [row(1000)], StockholdersEquity: [row(100)], ...tags };
  const usGaap = Object.fromEntries(Object.entries(gaap).map(([k, rows]) => [k, { units: { USD: rows } }]));
  return deriveFundamentals({ sic: '4841' }, { facts: { 'us-gaap': usGaap } }, { asOfMs: NOW });
};
const debtEquity = (tags) => derive(tags).debtEquity;

test('uses the consolidated total, not just the small current piece', () => {
  assert.equal(debtEquity({ DebtAndCapitalLeaseObligations: [row(95)], DebtCurrent: [row(4)] }), 0.95);
});
test('blank when only short-term pieces are known', () => {
  assert.equal(debtEquity({ ShortTermBorrowings: [row(4)], LongTermDebtCurrent: [row(1)] }), null);
});
test('does not double count DebtCurrent', () => {
  assert.equal(debtEquity({ LongTermDebtNoncurrent: [row(80)], DebtCurrent: [row(10)], ShortTermBorrowings: [row(6)] }), 0.9);
});
test('ignores a years-old balance from an abandoned tag', () => {
  assert.equal(debtEquity({ LongTermDebtNoncurrent: [row(0, '2019-12-31', 'old')], LongTermDebt: [row(70)] }), 0.7);
  assert.equal(debtEquity({ LongTermDebtNoncurrent: [row(40, '2019-12-31', 'old')] }), null);
});
test('adds short-term borrowings to a long-term-only total', () => {
  assert.equal(debtEquity({ LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities: [row(60)], ShortTermBorrowings: [row(5)] }), 0.65);
});
test('a reported zero stays zero, negative equity is blank', () => {
  assert.equal(debtEquity({ LongTermDebtNoncurrent: [row(0)] }), 0);
  assert.equal(debtEquity({ LongTermDebtNoncurrent: [row(50)], StockholdersEquity: [row(-10)] }), null);
});
test('debt free when the last reported debt is zero, blank when there are no debt tags', () => {
  assert.equal(debtEquity({ LongTermDebt: [row(30, '2022-12-31', 'a'), row(0, '2023-12-31', 'b')] }), 0);
  assert.equal(debtEquity({}), null);
});
test('reads convertible notes', () => {
  assert.equal(debtEquity({ ConvertibleLongTermNotesPayable: [row(20)], ConvertibleNotesPayableCurrent: [row(5)] }), 0.25);
});
test('ROE ignores equity and income tags the company stopped using', () => {
  const year = (val, y) => ({ val, start: y + '-01-01', end: y + '-12-31', accn: 'k' + y, form: '10-K', fp: 'FY', filed: (y + 1) + '-02-10' });
  const { roe } = derive({
    StockholdersEquity: [row(10, '2018-12-31', 'old')],
    StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest: [row(200)],
    NetIncomeLoss: [year(5, 2018)],
    ProfitLoss: [year(30, 2025)],
  });
  assert.equal(roe, 15);
});
