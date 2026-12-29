// Candlestick research (GitHub Actions, workflow_dispatch: .github/workflows/candles.yml; no broker credentials — Yahoo daily bars only).
//
// For each of the 38 patterns of E.candles (www/engine.js — the SAME detector the phone runs) on the Nifty 500 × ~5 years of daily bars
// (same universe + Yahoo cache as tools/research.js):
//  1. Outcomes after the signal bar i, direction-adjusted (bearish patterns = short), after costs:
//       cc1 = close → next close (entry at the close, BTST)     oc1 = next open → next close (entry at tomorrow's open)
//       gap = close → next open (sell into the opening gap)     cc5 = close → close 5 sessions later (swing)
//       hi1 = how far the next day ran in the pattern's favour (next high vs close for bullish, low for bearish) — reported, not a trade.
//     Costs: COST1 (0.25 % round trip) for 1-day trades, COST5 (0.30 %) for 5-day trades. Bars with a > 7-day hole or a > 40 % move
//     (unadjusted split / bad print) are dropped.
//  2. De-duplication: one signal per stock per pattern per max(pattern length, holding period) bars.
//  3. Baseline = the unconditional same-day average over ALL stocks in the universe (same metric, same direction, same cost): a pattern only
//     counts if it beats what any stock did on those same days.
//  4. Context (E.candleCtx, same as the phone): all · uptrend (close > 50 EMA > 200 EMA) · downtrend · above / below 200 EMA · at a 20-day
//     low / high · volume ≥ 1.5× 20-day average · Nifty above / below its 200 EMA.
//  5. Walk-forward by time, DISJOINT test folds, embargo EMB days before each test start:
//       F1 train < 60 % of days − EMB → test 60–80 %   ·   F2 train < 80 % − EMB → test last 20 %.
//     edge:true for a (pattern, context, metric) only if, in BOTH folds: train n ≥ MIN_N with avg > 0 and > baseline, AND test n ≥ MIN_N,
//     ≥ MIN_G distinct dates, avg after cost > 0, avg > same-day baseline, and the 95 % lower bound of the avg (date-clustered standard error —
//     many stocks print the same pattern on the same market day; 5-day blocks for cc5) above zero.
//  6. Trade levels for every edge (data, not folklore): stop ∈ {none, pattern low/high ∓ k·ATR (k 0 / 0.25 / 0.5), 1 ATR}, target ∈ {none,
//     1R, 1.5R, 2R, the 50th / 75th percentile of the favourable move reached (in ATRs, from TRAIN)}; entry / holding period from the metric
//     that proved the edge (gap = exit at the next open, no stop/target). Picked on TRAIN by after-cost average (n ≥ MIN_N), reported on TEST;
//     the stored rule = F2's pick (most recent train window); avgF1 = F1's own pick on F1's test (procedure check). Stop and target are
//     simulated on daily bars: gap through a level fills at the open; stop and target touched the same day = stop (conservative).
//  7. Writes data/candles_report.txt and merges `candles` into www/model.json (every other key kept; v + 1). Also writes the section to
//     CANDLES_SECTION so the workflow can re-merge it onto a newer model.json if a push races another job: --merge <file>.
//  8. Parity: E.candles + E.candleCtx on the truncated history (what the phone sees) == research detection on the full series, and
//     E.candleCall's trade levels == research's levels for sampled edge signals.
//
// env: RESEARCH_SYMS, UNIVERSE_MAX (as research.js), CONC (10), BUDGET_MIN (20: stop fetching new stocks), COST1 (0.25), COST5 (0.30),
//      CANDLE_MIN_N (30), CANDLE_MIN_G (10), EMB (10), RESEARCH_DRY=1 (no files), MODEL_PATH / REPORT_PATH / CANDLES_SECTION (testing), YF_CACHE.
// Dev run without Yahoo: YF_CACHE=/tmp/yfstub RESEARCH_SYMS=A,B,… RESEARCH_DRY=1 node -r ./tools/fno_stub.js tools/candles_research.js
// Round 5: the research lives in www/research-candles.js (shared with the phone's worker). This is the Node CLI (Yahoo cache, files).
const fs = require('fs'), path = require('path');
const RS = require('./research.js'), CR = require('../www/research-candles.js');
const ENV = process.env;
const MODEL_PATH = ENV.MODEL_PATH || path.join(__dirname, '../www/model.json'), REPORT = ENV.REPORT_PATH || path.join(__dirname, '../data/candles_report.txt');
const SECTION = ENV.CANDLES_SECTION || path.join(require('os').tmpdir(), 'candles_section.json');
const io = {
  env: ENV, now: ENV.RESEARCH_NOW || undefined, prefetch: true, getBars: RS.getDaily, universe: async () => RS.universe(),
  readModel: async () => { try { return JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8')); } catch (e) { return {}; } },
  writeModel: async (obj, txt) => fs.writeFileSync(MODEL_PATH, txt),
  writeReport: async txt => { fs.mkdirSync(path.dirname(REPORT), { recursive: true }); fs.writeFileSync(REPORT, txt); },
  writeSection: async sec => fs.writeFileSync(SECTION, JSON.stringify(sec)),
};
async function main() {
  if (process.argv[2] === '--merge') return CR.mergeSection(io, JSON.parse(fs.readFileSync(process.argv[3], 'utf8')), true);
  await CR.run(io);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
module.exports = CR;
