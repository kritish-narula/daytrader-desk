# Local mode — the phone does everything (no GitHub at runtime)

Goal (user, 29 Dec 2026): run DayTrader Desk fully on the phone (OnePlus 12, Android, Capacitor 7 WebView).
All data is fetched by the phone and stored on the phone; scans, research/retraining, F&O tuning, candle research,
paper league and money flow all run on the phone. GitHub is NOT used at runtime (no raw.githubusercontent.com, no
api.github.com). The Node CLIs in tools/ keep working (tests, optional backup) but the app must never need them.

## Ownership (parallel agents — edit only your files; the lead integrates)
- **A · Platform** — www/localdb.js (new), www/local.js (new: sync + scheduler + status), www/localscan.js (new: port of
  tools/morning.js core), www/morning.js, www/flows.js + ui-flows.js (data layer only), www/paper.js + ui-paper.js
  (data layer only), www/update.js, www/learn.js (model loading only), www/live.js (scheduling only), www/app.js
  (settings/status screen + replacing GitHub fetches; NOT rating/filter code), www/index.html (CSP, script tags),
  native/* + patch_android.py, .github/workflows/apk.yml (build only), tools/morning.js / tools/flows.js / tools/paper.js
  (refactor their cores into shared browser+node modules if useful).
- **B · Stock research + algorithms** — www/engine.js, tools/research.js, tools/ensemble.js, tools/candles_research.js,
  tools/btst_eval.js, new www/research-worker.js (+ any www/research-*.js), research tests.
- **C · F&O research** — tools/fno_research.js, tools/fno_sim.js, tools/fno_stub.js, www/optchain.js, www/ui-options.js,
  new www/fno-worker.js, fno tests.
- **Lead** — integration, rating/filter code in app.js/ui-home.js/ui-detail.js, QA, disabling GitHub schedules.

## Contract 1 — LDB (www/localdb.js) · global `LDB` on window AND inside Web Workers (`self.LDB`, via importScripts)
IndexedDB database `dtd-local` (works in workers). Bars stored compactly (typed arrays / delta-encoded), keyed by Yahoo-style symbol
(`RELIANCE.NS`, `500325.BO`, `^NSEI`, `^NSEBANK`, `^BSESN`, `^INDIAVIX`, `^GSPC`, `INR=X`, `BZ=F`, sector indices `^CNXIT` …).
```
await LDB.ready()
await LDB.getBars(sym, tf = '1d')            → D {t:[sec], o, h, l, c, v} (plain arrays or typed arrays; same shape as app chart()) | null
await LDB.putBars(sym, D, tf = '1d')         // replace
await LDB.mergeBars(sym, D, tf = '1d')       // append/overwrite by timestamp, keeps sorted + deduped (last bar of today may be re-written)
await LDB.listBars(tf = '1d')                → [{ sym, n, first, last }]
await LDB.getDoc(name) / LDB.putDoc(name, obj)   // JSON docs, same schemas the GitHub files had
await LDB.bytes()                            → { used, quota }
```
Doc names (schemas = the old files): `scan_in`, `morning`, `btst_stats`, `flows`, `flows_universe`, `news_sectors`, `paper`,
`paper_history`, `paper_state`, `fno_params`, `fno_report` (text), `model` (same as www/model.json; the app uses the doc when its
`v` > bundled `v`), `research_report` (text), `candles_report` (text), `universe` ({nse:[...], fno:[...], n500:[...], sectors:{}}),
`industry_map`, `local_status` (scheduler state).

## Contract 2 — Local (www/local.js) · data sync + scheduler (A provides, B/C register jobs)
```
await Local.ensureHistory(syms, { years: 5|2, tf: '1d', onProgress })   // first time full fetch, afterwards incremental (range=5d)
Local.register(name, { when: 'nightly'|'premarket'|'session'|'postclose'|'weekly', run: async ctl => {...} })
   ctl.progress(fraction, text)  ctl.shouldStop() → bool (Android may kill us: jobs MUST be resumable/checkpointed)  ctl.log(text)
Local.status() → { lastScan, nextScan, lastTrain, bytes, coverage, jobs:{name:{lastRun, ok, ms, msg}} }
```
Schedule (IST, trading days, holiday-aware via app.js NSE_HOLIDAYS): premarket 08:00–09:10 (full refresh + scan), session every
~30 min 09:15–15:30 (scan; 14:50–15:25 Tomorrow pass), postclose 15:45 (final scan, btst stats, paper league, money flow), nightly
(00:30–06:30, only when charging; research/F&O/candles if their weekly due date passed — `weekly` jobs run on Sat/Sun night).
Native side: AlarmManager (exact alarms where permitted, else inexact) → BroadcastReceiver starts ScanService (foreground, notification
"DayTrader Desk · scanning") and brings the WebView up (headless start of MainActivity or a dedicated background WebView); JS gets a
Capacitor event `localWake` with the slot name. Reschedule on BOOT_COMPLETED / app update. Ask once for: notifications, exact alarms,
battery-optimisation exemption. Everything must also work if the user just opens the app (catch-up on open/online/visibility).

## Rules for everyone
- Rate limits: Yahoo from one mobile IP — max ~4 concurrent requests, jittered, exponential backoff on 429/5xx, resume where stopped.
  Prefer mStock batch quotes (MS.quotes) for live prices when connected. Never re-download history that is already stored.
- Memory/time budget on the phone (WebView worker): research ≤ ~700 MB heap, ≤ ~30 min; checkpoint between stages.
- List = stock page parity, stability cap (p90 day-over-day |Δscore| ≤ 6), out-of-sample gates (both folds) — unchanged rules.
- Same JSON schemas as before so existing UI code keeps working. Old app versions must not break.
- Never commit/push; no secrets; the mStock key stays encrypted on the phone (Sec vault). The app never places orders.
- Tests: keep all node suites green (tools/*.test.js); browser QA = /home/claude/qa/qa.py (being rebuilt) + your own Playwright checks.
