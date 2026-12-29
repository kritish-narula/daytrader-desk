# Pro-app and signal survey (29 Dec 2026)

Already in the app (do not rebuild): algorithms A-H (rules, ridge, boosted trees, TSMOM, pullback, trend template, low-vol trend,
accumulation), hi52/mom/max20/RS-vs-Nifty features, chain PCR / max pain / OI build-up labels, VIX percentile tuning.

Read this first:
- No signal here is "sure shot". Evidence is average cross-sectional edge. The app's own report has ensemble OOS IC about 0.05-0.11 and swing T1 hit rate about 30%.
- SEBI: 87.7% of individual F&O traders lost money in FY26; about 90% of option-only buyers vs 44% of mostly-sellers [S1].
- Backtests on today's index members overstate results (survivorship); one Nifty 50 study found it roughly doubled the momentum crash size, and its reversal strategy lost money after costs [S2].
- NSE hosts are blocked in the dev sandbox: every NSE URL below is UNVERIFIED and must be tested on the phone.

## A. ADD ALGORITHM (ranked by expected value)
| # | Signal | Formula (daily) | Hold | India evidence | On-phone |
|---|---|---|---|---|---|
| 1 | Vol-adjusted momentum (NSE Momentum index style) | mr6 = ret6m/sigma1y, mr12 = ret12m/sigma1y; z-score each across universe; average (methodology weights not in fetched whitepaper; confirm) | 1-6 mo | NSE index: Nifty200 Momentum30 19.19% pa vs Nifty200 15.08% (2005-Feb 2026, index backtest/history, max DD 68%) [S3] | Yahoo |
| 2 | 52-week-high nearness, cross-sectional | c / max(high,252) ranked | 1-6 mo | Raju 2023 (India 2004-23): better return and Sharpe than price momentum (secondary summary) [S4][S5] | Yahoo. Already a feature; promote to its own leg |
| 3 | Frog-in-the-pan quality filter | PRET = 12-1m return; ID = sign(PRET)*(%negDays - %posDays); prefer low ID among winners | 3-8 mo | US only: 6m momentum +5.94% (low ID) vs -2.07% (high ID) [S6]. No India test found | Yahoo, trivial |
| 4 | Low beta / low vol veto | beta vs Nifty 1y; sigma 1y; penalise top decile | months | BAB in India about 29% pa long-short 1998-2013, not achievable long-only; alphas fall as beta rises [S7]. Low-vol effect also documented [S8] | Yahoo. Use as risk gate, not alpha |
| 5 | Delivery spike / low-delivery pump veto | veto if 1d ret 8-15%, vol >10x avg, delivery% <10, turnover >2 cr. Feature: deliv% / avg20 | 1-3 d (veto), test 5-20 d | Vendor study 2022-26, 709 cases: 68% closed lower next day, median -1.9% (not peer reviewed, date range looks odd) [S9] | NSE bhavcopy. History must be accumulated |
| 6 | Earnings-reaction drift (price proxy) | reaction = stock ret - index ret from close before result to +2 d; top decile = tag | up to 40 d | Retail backtest, 18,762 results: +2.4% mean / +0.6% median over 40 d, top 5% of events supplied all gains, failed its robustness test [S10]. A surprise-based study reports +2.93% at 63 d for beats [S11] (needs estimates, not free) | Needs results dates. Tag only, small weight |
| 7 | Sector (industry) momentum / group rank | mean 6m return per sector; rank; bonus for top third | 1-6 mo | No India paper retrieved; US Moskowitz-Grinblatt (from prior knowledge). MarketSmith ranks 197 groups by 6m [S12] | Yahoo + industry_map |
| 8 | Residual momentum | regress daily ret on Nifty (+ sector) 1y; sum residuals t-252..t-21 / sd(resid) | 1-6 mo | No India test found (Blitz et al. non-India, prior knowledge) | Yahoo, cheap |
| 9 | Short-term reversal | -ret5 (in uptrend only) | 1-5 d | Mixed: daily contrarian strong on NSE500 2014-21 gross of costs [S13]; after costs loses on Nifty50 [S2] | Already in leg E; do not add weight |
| 10 | MAX (lottery) penalty | largest 1d return in 20 d | 1 mo | Indian lottery-factor paper exists [S14] (page not retrievable; direction not verified) | Feature exists; test as veto |
| - | Low priority | turn-of-month, same-month seasonality, overnight/intraday split, Amihud (= mean abs(ret)/rupee turnover; use as liquidity gate only) | | weak or unverified for India | Yahoo |

Test each in the existing walk-forward gate (both folds, after cost). Cheap first batch: 1, 3, 7, 8, plus vetoes 4/5/10.

## B. ADD FEATURE (ranked)
1. **Ratings as percentile panel** (RS 1-99 = percentile of 12m return, weighted to recent; A/D grade A-E from up/down volume; Group rank; master score). Copies MarketSmith's readable ratings [S12]. EPS rating not possible without fundamentals.
2. **Disqualifier rule** (Seeking Alpha): a very weak factor caps the rating at HOLD however good the average [S15]. E.g. downtrend, illiquid, F&O ban, low-delivery pump, results tomorrow.
3. **DVM-like split** (Trendlyne): show Momentum (good >59, bad <30) separately from Quality and Valuation; show the latter two only when real data exists, never invented [S16].
4. **Pick checklist on stock page**: pass/fail rows (trend template, RS>=80, sector top third, volume, liquidity, result date, ban). Trendlyne and Tickertape use checklists/scorecards [S16][S17].
5. **"High conviction" filter per horizon** (user wants "sureshot"; name it honestly): all vetoes pass + >=N algorithms agree + regime on + out-of-sample hit rate and sample size shown. Never label it guaranteed. Allow an empty list.
6. **Frozen ratings**: one snapshot per scan with timestamp, list and detail read the same record (pro apps publish end-of-day scores; DVM momentum is recalculated daily [S16]).
7. **Combination scans** (StockEdge/Chartink style): AND saved conditions, with each scan's own backtest beside it [S18][S19].
8. **F&O panel** (Sensibull/Opstra/Quantsapp style) [S20][S21]: IV percentile per underlying (store ATM IV daily), expected move = S*IV*sqrt(d/365), payoff + breakeven + probability, futures OI build-up (price up OI up = long build-up; down/up = short build-up; up/down = short covering; down/down = long unwinding), F&O ban warning, defined-risk spreads as the default suggestion.
9. **PCR and max pain as context only.** PCR-OI predicted Nifty at about 12 days in 2001-13 but not in some regimes [S22]; 2024-26 extremes gave no reliable signal [S23]. Reduce any score weight on PCR (optchain.js currently adds +3/-4); verify by test.
10. **FII futures long/short gauge**: Nifty about 6% annualised after net-short days vs 17% after net-long, no significance or OOS test [S24]. Display only.
11. **Paper-track every published pick** and show realised hit rate by horizon. This is the only honest basis for "rely on it".

## C. ADD DATA SOURCE (ranked)
NSE needs a browser User-Agent and often cookies from a prior www.nseindia.com visit; 403 on bursts. Keep under 1 req/s, cache, never refetch [S25]. Native HTTP (no CORS) required. Trading days only; most files after about 18:00 IST.

| # | Data | URL pattern | Source of pattern |
|---|---|---|---|
| 1 | Delivery % + OHLCV, all symbols in one CSV | https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_DDMMYYYY.csv | [S25][S26] |
| 2 | F&O ban list | https://nsearchives.nseindia.com/content/fo/fo_secban.csv | prior knowledge |
| 3 | F&O UDiFF bhavcopy (futures+options OI, change in OI) | .../content/fo/BhavCopy_NSE_FO_0_0_0_YYYYMMDD_F_0000.csv.zip | filename family [S27], path prior knowledge |
| 4 | Results/board-meeting calendar | https://www.nseindia.com/api/event-calendar (cookie) | [S26] |
| 5 | Participant OI | .../content/nsccl/fao_participant_oi_DDMMYYYY.csv | prior knowledge |
| 6 | All index closes (+P/E, P/B, yield) for sector momentum | .../content/indices/ind_close_all_DDMMYYYY.csv | [S25]; P/E columns from prior knowledge |
| 7 | FII/DII cash | https://www.nseindia.com/api/fiidiiTradeReact (cookie; latest day only, so accumulate) | [S26] |
| 8 | Option chain | /api/option-chain-contract-info?symbol=X then /api/option-chain-v3?type=Indices or Equity&symbol=X&expiry=DD-Mon-YYYY | [S28] |
| 9 | Delivery MTO fallback | .../archives/equities/mto/MTO_DDMMYYYY.DAT | prior knowledge |
| 10 | BSE bhavcopy fallback | https://www.bseindia.com/download/BhavCopy/Equity/BhavCopy_BSE_CM_0_0_0_YYYYMMDD_F_0000.CSV (Referer bseindia.com) | prior knowledge |
| - | Already used | Yahoo v8 chart (no key, unofficial; 429 possible; ~4 concurrent with backoff), Google News RSS news.google.com/rss/search?q=..&hl=en-IN&gl=IN&ceid=IN:en, niftyindices constituent CSVs | repo |

Fundamentals: Screener.in has no public API as far as known (not confirmed by the search). Realistic: none in the core score. Options: results dates from NSE; user-imported Screener export CSV; broker/NSE filings later. Yahoo quoteSummary needs cookie+crumb and is fragile (prior knowledge). ind_close_all gives index-level valuation only.

## Pro-app summary
- MarketSmith India: EPS, RS (1-99, 80+), A/D (A-E), Group Rank, Master Score; chart pattern recognition [S12]. Worth copying: RS, A/D, group rank.
- Trendlyne: DVM 0-100, checklists, SWOT [S16]. Worth copying: split scores + checklist.
- StockEdge / Chartink / TradingView / Streak: ready and combined scans, alerts, rule backtests [S18][S19]. Worth: combos with backtest, alerts. (Tier details not verified.)
- Tickertape: scorecard [S17]. Screener.in: fundamental screens (not portable without data).
- Sensibull / Opstra / Quantsapp: chain, OI, IV, payoff, strategy builder [S20][S21]. Worth: IV percentile, payoff, OI change.
- Seeking Alpha Quant: value, growth, profitability, momentum, EPS revisions, sector-relative grades, disqualifiers [S15]. Zacks = earnings revisions; IBD = EPS/RS composite; Finviz Elite / Stock Rover = screeners (prior knowledge). Revisions data is not free.

## Sources
- S1 https://www.sebi.gov.in/sebi_data/attachdocs/aug-2026/1787233601328.pdf ; https://www.businesstoday.in/personal-finance/story/87-7-of-fo-traders-lost-money-in-fy26-despite-sebi-curbs-why-retail-investors-keep-losing-567419-2026-11-14
- S2 https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7704338
- S3 https://www.niftyindices.com/docs/default-source/indices/nifty200-momentum-30/momentum-strategy-whitepaper_2026.pdf
- S4 https://investologic.com/52-week-high-breakouts-nse-data-success-rate/
- S5 https://www.scribd.com/document/694152012/SSRN-id4587697 (not opened); see also https://inthemoneybyzerodha.substack.com/p/what-happens-after-a-stock-hits-a
- S6 https://academicweb.nd.edu/~zda/Frog.pdf
- S7 https://faculty.iima.ac.in/iffm/Indian-Equities/2014-07-01-Betting-Against-Beta-SSRN-id2464097.pdf
- S8 https://sbm.nmims.edu/docs/working-paper-f2-sbm-nmims.pdf (not opened)
- S9 https://www.multibagg.ai/market-pulse/articles/nse-low-delivery-pump-reversals-cmxh9p9l5000v28mg686p88qa
- S10 https://dev.to/shashank_tickjury/post-earnings-drift-on-nse-5-of-results-carried-more-than-all-the-gain-4jpp
- S11 https://blog.tradingstudio.finance/pead-india/
- S12 https://marketsmithindia.com/mstool/evaluationfaq.jsp
- S13 https://arxiv.org/html/2302.13245v1
- S14 https://www.sciencedirect.com/science/article/pii/S2214845024000267 (not opened)
- S15 https://seekingalpha.com/article/4263303-quant-ratings-factor-grades-faq
- S16 https://trendlyne.com/score-details/
- S17 https://www.tickertape.in/blog/introducing-scorecard-stock-analysis-got-quicker-and-better-with-quantitative-insights/ (not opened)
- S18 https://blog.stockedge.com/ready-combination-scans/ (not opened)
- S19 https://algotest.in/blog/chartink-vs-tradingview.md (not opened)
- S20 https://fyers.in/community/t/options-analytics-17-tools-one-screen/12290 (not opened)
- S21 https://quantsapp.com/ (not opened)
- S22 https://pdfs.semanticscholar.org/9ad5/7c9b21aac894fa7448158baf9c98657c52b0.pdf
- S23 https://strota.in/stories/extreme-nifty-put-call-ratios-told-us-almost-nothing-about-the-next-mo-22cc31
- S24 https://www.marketcalls.in/futures-and-options/what-do-we-actually-know-about-fii-index-futures-shorts.html
- S25 https://nikhilsuthar.github.io/indian-market-data/data-sources.html
- S26 https://huggingface.co/spaces/eshan6704/backend/blob/main/nsepython.py
- S27 https://bennythadikaran.github.io/NseIndiaApi/api.html
- S28 https://bharat-sm-data.readthedocs.io/en/latest/_modules/Derivatives/NSE.html
