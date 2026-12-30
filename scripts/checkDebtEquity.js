/**
 * Read-only report: derives Debt/Equity and ROE for every company from fresh
 * SEC filings data and prints them. Writes nothing.
 *   node scripts/checkDebtEquity.js <companies.json> <part> <parts>
 */
const fs = require('fs');
const sec = require('../providers/sec');

const [companiesPath, part, parts] = process.argv.slice(2);
const companies = Object.values(JSON.parse(fs.readFileSync(companiesPath, 'utf8')))
  .filter((_, i) => i % Number(parts) === Number(part));

(async () => {
  const lines = [];
  for (const { ticker } of companies) {
    const d = await sec.fetchFundamentals(ticker);
    const a = d.debtEquityAudit || { reason: 'fetch failed' };
    lines.push([ticker, d.debtEquity ?? '', d.roe ?? '', a.reason ? a.reason.slice(0, 14) : (a.method[0].startsWith('last') ? 'debtfree' : '')].join('|'));
  }
  console.log(lines.join('\n'));
  // Annotations are the only output readable through GitHub's API.
  for (let i = 0; i < lines.length; i += 90) console.log('::notice title=Values::' + lines.slice(i, i + 90).join('%0A'));
})();
