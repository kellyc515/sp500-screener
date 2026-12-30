# Stock Screener

Two scripts:
- **screener.js** — grades and ranks stocks, makes the report
- **fetchData.js** — pulls real stock data from SEC EDGAR + Finnhub

Keep both in the same folder.

> **Data sources:** SEC EDGAR (fundamentals, no key needed) and Finnhub
> (prices, valuation metrics, analyst consensus, news — `FINNHUB_API_KEY`
> required). FMP is optional and only powers the congressional-trades
> display; it has no effect on any score.

---

## First: just see it work (no keys needed)

In Terminal:

```
cd ~/Downloads/Screener        # <- wherever this folder lives
node screener.js
```

This runs on built-in sample data. It prints a ranked list and creates
**screener-report.html** in the same folder. Double-click that file to
open the scoreboard in your browser.

---

## Then: feed it real stocks

1. Get a free Finnhub API key: https://finnhub.io/ (required).
   Optionally, a free FMP key from https://site.financialmodelingprep.com/
   — only needed if you want the congressional-trades display.

2. Copy `.env.example` to `.env` and fill it in:

   ```
   FINNHUB_API_KEY=your_finnhub_key_here
   SEC_USER_AGENT="Your Name your@email.com"
   FMP_API_KEY=                     # optional - leave blank to skip congressional trades
   ```

   SEC needs no key, but its fair-use policy requires a real contact in
   `SEC_USER_AGENT`. The scripts read `.env` automatically.

3. Build the stock list. `universe.json` (the S&P 500 constituent list) is
   no longer tracked in the repo — it's rebuilt each weekday by the
   automated run and stored on the `state` branch. A fresh clone won't
   have it, so do **one** of these first:

   ```
   node buildUniverse.js                                  # build it fresh
   # or, to get everything the automated run has cached:
   git fetch origin state && git checkout origin/state -- .
   ```

   `fetchData.js` exits immediately with "universe.json not found" until
   one of these has been done.

4. Pull the data, then grade it:

   ```
   node fetchData.js     # makes companies.json
   node screener.js      # grades the real data, updates the report
   ```

Once set up, the everyday routine is just those two commands.

---

## Change what it screens

- **Which stocks:** the S&P 500, from `universe.json` (see setup step 3)
- **What matters most:** edit `BUCKET_WEIGHTS` at the top of `screener.js`
  (Valuation / Quality / Growth / Sentiment / Risk / Momentum — must add up to 1)

---

## Heads up

- Needs Node 18 or newer. Check with `node -v`.
- Data is cached with a refresh schedule per type (fundamentals weekly or
  when a new SEC filing is due, prices daily, analyst/news every ~3.5 days),
  so a first run on an empty cache takes around an hour for all 503 stocks;
  later runs only refetch what's stale.
- This ranks *candidates to research* — it is not investment advice.

---

## Architecture

```mermaid
flowchart TD
    subgraph Sources["External data sources"]
        SEC["SEC EDGAR<br/>fundamentals + filing dates"]
        FH["Finnhub<br/>quotes, metrics, analyst, news"]
        FMP["FMP<br/>congressional trades"]
    end

    UNI["universe.json<br/>S&P 500 constituents"]

    subgraph CI["GitHub Actions: Daily Refresh (weekday mornings)"]
        HYD["Load saved state"]
        FETCH["fetchData.js<br/>503 tickers, tiered cache"]
        RESEARCH["research.js<br/>SEC filings, weekly or on demand"]
        SCORE["screener.js<br/>scoring + HTML build"]
        GUARD["Integrity guard"]
    end

    STATE[("state branch<br/>cache, history, companies.json")]
    PAGES["GitHub Pages<br/>screener-report.html"]
    USER(["Browser<br/>static page, no API keys exposed"])

    SEC --> FETCH
    SEC --> RESEARCH
    FH --> FETCH
    FMP --> FETCH
    UNI --> FETCH
    STATE --> HYD --> FETCH --> RESEARCH --> SCORE --> GUARD
    GUARD --> PAGES --> USER
    GUARD -->|"save updated cache"| STATE
```

### How the data pipeline works

Three providers feed the pipeline: SEC EDGAR supplies fundamentals (ROE,
debt/equity, growth, margins), Finnhub supplies live quotes, valuation
metrics, analyst consensus, and news sentiment, and FMP supplies only
congressional stock-trade disclosures. A GitHub Actions workflow runs on
weekday mornings, hydrates the latest cached state, runs `fetchData.js`
then `screener.js`, and publishes the resulting report to GitHub Pages.
Each data group is cached with its own freshness tier so a run doesn't
refetch everything every day: fundamentals stay fresh for a week,
quotes/valuation for about a day, and analyst/news for roughly 3.5 days,
so only the stale slice of the universe gets refetched on any given run.
A failed fetch never overwrites a good cached value — it's simply left
stale rather than falsely marked fresh, so a bad run self-heals on the
next one. Progress is also saved after every single ticker, so an
interrupted run doesn't lose whatever it already fetched. All of this
state — caches, history, research packets, and generated files — lives on
a separate orphan `state` git branch rather than `main`; each run hydrates
from it before fetching and pushes updates back afterward. The published
report itself is a single static HTML file with all data baked in at
generation time — no API keys or backend are ever exposed to the browser.

### Researching a company's filings

`research.js` downloads a company's latest 10-Q, latest 10-K, and major 8-Ks
from the last 180 days, and saves the extracts with their SEC links to
`research/_packets/<TICKER>.json`. It does not write the research note.

- **Weekly:** the Daily Refresh runs it about once every 7 days for the
  flagged companies. If it fails, the refresh still finishes.
- **One company, on GitHub:** Actions → Daily Refresh → Run workflow → type
  a ticker. This is a full refresh, saved as one commit.
- **One company, on your computer:** `node research.js EIX`

**Saving to the `state` branch.** Any commit there counts as that day's
refresh, and "day" means the UTC day, which starts at 7 PM Eastern in winter
and 8 PM in summer. So merge finished notes, and start manual runs, only
*after* that day's refresh has finished and *before* that cutoff. Earlier, or
while a refresh is running, can block that day's refresh; later can make the
next day's refresh skip.

---

## Backtest

`scripts/reconstructScores.js` rebuilds what the composite score would have
been on each monthly rebalance date since 2024-10-01, using only data that
was actually knowable as of that date (SEC fundamentals selected by filing
date, prices from a Polygon backfill). `scripts/backtest.js` then runs a
simple strategy against those reconstructed scores: rebalance monthly, buy
the top 20 stocks by composite, equal-weighted, hold until the next
rebalance, benchmarked against SPY over the same dates using the same
entry/exit-price method. The results below cover the primary period
(January 2025 – September 2026, 20 completed monthly holding periods —
the window where the Momentum bucket is actually populated), shown both
without transaction costs and with a 10 bps round-trip cost assumption.

| | Total return | Max drawdown | Win rate vs SPY | Mean turnover |
|---|---|---|---|---|
| Strategy (0 bps) | 30.00% | -4.80% | 55% (11/20 months) | 3.9 / 20 holdings per rebalance |
| Strategy (10 bps) | 29.03% | -4.93% | 55% (11/20 months) | 3.9 / 20 holdings per rebalance |
| SPY (benchmark) | 30.30% | -6.57% | — | — |

### Limitations

- **Survivorship bias.** The universe is today's 503 S&P 500 constituents —
  companies that were removed from the index at any point during the
  backtest window are absent entirely, which tends to flatter historical
  performance versus what an investor actually holding the index over that
  window would have experienced.
- **80% of scoring weight reconstructed, not 100%.** The Sentiment
  (news + analyst) and Risk (beta) buckets can't be rebuilt historically —
  Finnhub only exposes a live snapshot for those, with no archive — so
  every reconstructed composite rests on Valuation, Quality, Growth, and
  Momentum only.
- **Point-in-time integrity, not point-in-time perfection.** SEC
  fundamentals are selected by each fact's `filed` date, never the
  reporting period date, so no filing is ever used before it was actually
  public — but `ret3m`/`ret6m` are a best-effort trailing-return analog
  from Polygon closes, not a guaranteed match to Finnhub's own undisclosed
  methodology.
- **Short sample, one market regime.** 20 completed months (January 2025 –
  September 2026) is not enough data to draw a statistically confident
  conclusion, and it covers a single market environment — there's no
  guarantee these results would hold across a recession, a rate-cut cycle,
  or a different sector-leadership regime.
