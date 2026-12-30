<p align="center">
  <a href="https://kellyc515.github.io/sp500-screener/"><img src="docs/images/banner.png" alt="S&P 500 Screener. Ranks every company in the index each weekday and separates the bargains from the value traps." width="100%"></a>
</p>

<p align="center">
  <a href="https://kellyc515.github.io/sp500-screener/"><img src="https://img.shields.io/badge/Open_the_live_site-10b981?style=for-the-badge" alt="Open the live site"></a>
</p>

<p align="center">
  <a href="https://github.com/kellyc515/sp500-screener/actions/workflows/daily.yml"><img src="https://github.com/kellyc515/sp500-screener/actions/workflows/daily.yml/badge.svg" alt="Daily Refresh status"></a>
  <img src="https://img.shields.io/badge/Node.js-18%2B-5fa04e?logo=nodedotjs&logoColor=white" alt="Node.js 18 or newer">
  <img src="https://img.shields.io/badge/data-SEC_EDGAR_%2B_Finnhub-1f6feb" alt="Data from SEC EDGAR and Finnhub">
</p>

<p align="center">
  <a href="#what-you-can-do-with-it">Features</a> ·
  <a href="#how-the-scoring-works">Scoring</a> ·
  <a href="#run-it-yourself">Run it yourself</a> ·
  <a href="#how-its-built">How it's built</a> ·
  <a href="#backtest">Backtest</a>
</p>

A low price can mean a bargain, or it can mean something is wrong. This screener scores the S&P 500 on both questions, gives each company a plain-English label, and publishes the results as a website every weekday morning.

<a href="https://kellyc515.github.io/sp500-screener/"><img src="docs/images/dashboard.png" alt="The dashboard: top opportunities, value traps to watch, and the best and worst sectors" width="100%"></a>

> [!NOTE]
> This ranks candidates to research. It is not investment advice. The screenshots show data from December 29, 2026.

## What you can do with it

### See the whole index ranked

Search all 503 stocks, sort by any metric, and filter by label.

<img src="docs/images/ranked-table.png" alt="Ranked table of stocks with classification labels, scores, and key metrics" width="100%">

### Open any stock for the full picture

Every metric can be clicked for an explanation of what it means and how to read it.

<img src="docs/images/stock-detail.png" alt="Detail view for one stock, with all its metrics, recent news, and where its score sits among all 503 companies" width="100%">

### Follow Congress and practice trading

<table>
  <tr>
    <td width="50%"><img src="docs/images/political-trades.png" alt="Political Trades tab with the most traded tickers and most active members"></td>
    <td width="50%"><img src="docs/images/paper-trading.png" alt="Paper Trading tab with a simulated portfolio"></td>
  </tr>
  <tr>
    <td valign="top"><b>Political Trades</b><br>Stock trades disclosed by members of Congress. These never affect a score.</td>
    <td valign="top"><b>Paper Trading</b><br>Buy and sell with simulated money. Your portfolio is saved in your own browser.</td>
  </tr>
</table>

## How the scoring works

Each stock gets an overall score from 0 to 100, built from six parts. Valuation, quality, and growth are compared with companies in the same sector, so a bank is measured against other banks.

<img src="docs/images/score-weights.png" alt="Score weights: Valuation 35%, Quality 30%, Growth 10%, Sentiment 10%, Risk 10%, Momentum 5%" width="100%">

Two more scores then ask whether a stock looks cheap and healthy (**Value Opportunity**) or cheap for a reason (**Value Trap Risk**).

<img src="docs/images/opportunity-vs-trap.png" alt="Scatter chart of S&P 500 stocks by Value Opportunity and Value Trap Risk. Stocks labeled undervalued sit at the right with lower trap risk, and possible traps sit near the top." width="100%">

<sub>Each mark is one company, using December 29, 2026 data. The 36 companies without enough data for both scores are not shown.</sub>

<details>
<summary><b>What each label means</b></summary>
<br>

| Label | In plain English |
|---|---|
| 🟢 Undervalued Quality | Cheap, healthy, low risk flags |
| 🟢 Undervalued / High Risk | Cheap, with real risk present |
| 🔴 Possible Value Trap | Cheap, with loud risk flags |
| 🔴 Distressed | Not cheap and healthy, with severe risk flags |
| 🟣 Expensive Quality | Strong business, rich price |
| 🟠 Quality at Fair Value | Strong business, fair price |
| 🔵 Turnaround Candidate | Was struggling, now improving |
| 🟢 Growth at Reasonable Price | Real growth without overpaying for it |
| 🔵 Momentum Leader | Strong recent returns and a decent overall score |
| ⚪ Mixed | No clean pattern, which does not mean bad |

</details>

## Run it yourself

**Just want to use it?** [Open the live site](https://kellyc515.github.io/sp500-screener/). There is nothing to install, and it has everything shown above.

**Want your own copy?** Download it and double-click to start. You don't need any API keys.

<p align="center">
  <a href="https://github.com/kellyc515/sp500-screener/archive/refs/heads/download.zip"><img src="https://img.shields.io/badge/Download_the_ZIP-10b981?style=for-the-badge" alt="Download the ZIP"></a>
</p>

1. Install [Node.js](https://nodejs.org/en/download) if you don't have it. It's free.
2. Download the ZIP and unzip it. On Windows, right-click it and choose **Extract All**.
3. Open the folder and double-click **Start on Windows** or **Start on Mac**.

It downloads the latest published data, builds the report, and opens it in your browser. Run it again any weekday for newer data.

<details>
<summary><b>If your computer shows a security warning</b></summary>
<br>

Windows and Mac often warn about files downloaded from the internet. Both start files are short, and you can read them here first: [Windows](https://github.com/kellyc515/sp500-screener/blob/download/Start%20on%20Windows.bat), [Mac](https://github.com/kellyc515/sp500-screener/blob/download/Start%20on%20Mac.command), and [the script they run](https://github.com/kellyc515/sp500-screener/blob/download/app/start.js).

- **Windows:** click **More info**, then **Run anyway**.
- **Mac:** close the warning, open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**.

</details>

<details>
<summary><b>Developer setup: change the code or download your own data</b></summary>
<br>

You need [Node.js](https://nodejs.org) 18 or newer. There is nothing else to install.

**Try it with sample data**

No API keys needed.

```bash
git clone https://github.com/kellyc515/sp500-screener.git
cd sp500-screener
node screener.js
```

This creates `screener-report.html`. Open it in your browser.

**Use your own live data**

**1. Get a free [Finnhub API key](https://finnhub.io/).** An [FMP key](https://site.financialmodelingprep.com/) is optional and only adds the congressional trades.

**2. Copy `.env.example` to `.env` and fill it in.** The SEC needs no key, but its fair-use policy requires a real contact.

```bash
FINNHUB_API_KEY=your_finnhub_key_here
SEC_USER_AGENT="Your Name your@email.com"
FMP_API_KEY=
```

**3. Build the stock list, download the data, and score it.**

```bash
node buildUniverse.js   # the list of S&P 500 companies, needed once
node fetchData.js       # downloads the data
node screener.js        # scores it and updates the report
```

After that, the everyday routine is just the last two commands.

The first download takes around an hour for all 503 stocks. Later runs only refetch what is out of date. To skip the wait, start from the data the automated run already saved:

```bash
git fetch origin state && git checkout origin/state -- .
```

**Want different priorities?** Edit `BUCKET_WEIGHTS` at the top of `screener.js`. The weights must add up to 1.

</details>

## How it's built

There is no server and no database. GitHub Actions does the work each weekday morning, and the site is one static page with no API keys in it.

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

    classDef source fill:#1e3a5f,stroke:#79b8ff,color:#e6edf3
    classDef step fill:#0f3d30,stroke:#10b981,color:#e6edf3
    classDef store fill:#4a3416,stroke:#f0a868,color:#e6edf3
    classDef out fill:#3b2a5c,stroke:#a78bfa,color:#e6edf3
    class SEC,FH,FMP source
    class HYD,FETCH,RESEARCH,SCORE,GUARD step
    class UNI,STATE store
    class PAGES,USER out
    style Sources fill:transparent,stroke:#8b949e
    style CI fill:transparent,stroke:#10b981
```

| File | What it does |
|---|---|
| `buildUniverse.js` | Builds the list of S&P 500 companies |
| `fetchData.js` | Downloads data from SEC EDGAR, Finnhub, and FMP |
| `screener.js` | Scores and ranks the stocks, then builds the report |
| `research.js` | Pulls extracts from a company's SEC filings |
| `scripts/` | Backtest tools |
| [`download` branch](https://github.com/kellyc515/sp500-screener/tree/download) | The double-click download |

<details>
<summary><b>How the data pipeline works</b></summary>
<br>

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

</details>

<details>
<summary><b>Researching a company's filings</b></summary>
<br>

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

</details>

## Backtest

Would buying the top 20 stocks each month have beaten the index? Not on return: it finished slightly behind SPY, with a smaller worst drop along the way.

<img src="docs/images/backtest.png" alt="Backtest after costs. Total return: screener 29.03%, SPY 30.30%. Worst drop from a peak: screener -4.93%, SPY -6.57%." width="100%">

Read this with care. It covers only 20 months, uses today's index members, and rebuilds 80% of the scoring weight.

> [!WARNING]
> These results were calculated before a December 2026 fix to the Debt/Equity and ROE data. They need a rerun and may change.

<details>
<summary><b>Method and full results</b></summary>
<br>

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

</details>

<details>
<summary><b>Limitations</b></summary>
<br>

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

</details>
