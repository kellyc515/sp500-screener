/**
 * Read-only check: downloads SEC company facts for the whole universe and
 * keeps only the debt, equity, and assets entries, so the Debt/Equity logic in
 * providers/sec.js can be tested against real filings.
 *   node scripts/exportDebtFacts.js <companies.json> <output.json>
 */
const fs = require('fs');
const sec = require('../providers/sec');

const [companiesPath, outPath] = process.argv.slice(2);
const KEEP = /Debt|Notes|Borrow|CommercialPaper|LineOfCredit|Loan|InterestExpense|^StockholdersEquity|^Assets$|^Liabilities$/;

(async () => {
  const companies = Object.values(JSON.parse(fs.readFileSync(companiesPath, 'utf8')));
  const out = {};
  let failed = 0;
  for (const { ticker } of companies) {
    const cik = await sec.resolveCik(ticker);
    const facts = cik ? await sec.fetchCompanyFacts(cik) : null;
    const gaap = facts && facts.facts && facts.facts['us-gaap'];
    if (!gaap) { failed++; console.log('no data: ' + ticker); continue; }
    out[ticker] = {};
    for (const [tag, { units }] of Object.entries(gaap)) {
      if (!KEEP.test(tag) || !units.USD) continue;
      const rows = units.USD.filter((r) => r.end >= '2023-06-30');
      // Remember tags that exist but went quiet, without their old values.
      if (rows.length) out[ticker][tag] = rows;
    }
  }
  fs.writeFileSync(outPath, JSON.stringify(out));
  console.log(Object.keys(out).length + ' companies exported, ' + failed + ' without data');
  if (failed > 25) process.exit(1);
})();
