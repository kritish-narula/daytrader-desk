// Feature lab + walk-forward model fit for the STOCK side (GitHub Actions, weekly; no broker credentials — Yahoo daily bars only).
//
//  1. Universe: Nifty 500 (www/nse.json `cat` L/M/S) else the 80 stocks of tools/universe.js; 5 years daily; Nifty (^NSEI) for context.
//  2. Every STEP-th trading day, for every stock: the feature vector the app itself computes (E.features — engine factor values
//     'f.*' + the research registry in www/engine.js, single source of truth), the current rule score per horizon, and targets:
//     forward return (% and in ATRs) over 10/30/60/120 days, Target-1-before-stop with the app's own levels (E._levels), and
//     the return of that trade (stop / T1 / time exit). Cross-sectional features (ranks across the universe that day) are added after.
//  3. BTST rows (every BTST_STEP-th day): E.btstFeatures + the rule score (E.btstAt) → next-day gap, close-to-close, open-to-close.
//  4. Walk-forward by TIME with an embargo: fold 1 = train first 60% of days → test last 40%; fold 2 = expanding, train 80% → test
//     last 20%; plus a stock split (train on half the stocks in fold-1 train years, test on the OTHER half in fold-1 test years).
//  5. Model per horizon: ridge regression on winsorised z-scored features → per-day rank of the forward ATR return; features kept only
//     when their rank-IC has the same sign in both halves of the training window; lambda and the blend with the rule score are
//     picked on an inner time split of the training window (never on the test years).
//  6. Gate: adopt a horizon's model only if its OOS rank-IC AND its top-decile after-cost expectancy beat the current app score in
//     BOTH time folds (and the IC is positive). Thresholds (BUY / SELL cut-offs) come from OOS score bands of both folds.
//  7. Writes www/model.json sections `lin`, `thresholds`, `btst` (merge: every other key is kept) + data/research_report.txt.
//  8. Stability (VARIANT_HZ, default swing+short): every sampled row also records the feature vectors of the NLAG previous bars
//     (E.featuresAt — what the phone computes), so each candidate is scored at bar n AND bar n−1 for the same stock (= the
//     "drop the last bar" test). Variants: base (single bar, the original model), S3/S5 (score smoothing: mean of the model's raw
//     output over the last 3/5 bars — ridge fitted on the lag-averaged z-features; engine: lin[hz].smooth = k), FS (single-bar
//     features ret1/clv/gap1/volx dropped; their multi-day versions stay), FS+S3, shrink / S3+shrink (blend toward the rule score:
//     the most-stable blend whose inner-split IC ≥ STAB_IC_TOL × the best blend's). Adopted = the most stable variant that, in BOTH
//     time folds, beats the rule score (IC + MIN_IC_GAIN and top-decile after cost; F1 t ≥ MIN_T) AND keeps ≥ STAB_IC_TOL of the base
//     variant's OOS IC and a top-decile after cost within STAB_TOP_TOL %-points of it. Printed in the STABILITY section + DECISION.
//  9. CONVICTION (🎯): per daily horizon, a small pre-declared grid of selection rules (app score ≥ 58 / top 10·5·2 % cut, + ≤ 2 of
//     neighbour agreement, trend stack, Nifty > 200 EMA, liquidity, not overextended) is searched on each fold's TRAIN rows (max lower
//     95% bound of the T1-before-stop hit rate; n ≥ CONV_MIN_N de-duplicated signals; avg after-cost trade > 0) and measured on its TEST
//     rows. Writes model.json research.conviction[hz] = {rule, test, folds} only if the rule beat plain BUY ≥ 58 on hit AND after-cost
//     average in BOTH test folds, else {off, why}. The phone evaluates the same spec with E.conviction (parity checked here).
// 10. ALGORITHMS (tools/ensemble.js): eight phone-computable scorers per horizon (A rule, B ridge, C boosted trees, D time-series
//     momentum, E pullback in uptrend, F trend template, G low-vol quality trend, H accumulation) measured OOS on the same folds (IC,
//     top decile after cost, hit, day-over-day stability, pairwise correlation); equal-weight / stacked ensemble adopted as the app score
//     only if it beats the current app score in BOTH folds with p90 |Δ| ≤ current + 1. Writes model.json `ens` (per-algorithm models +
//     ensemble, always) and research.algos (league table). Conviction's grid gains "≥ 5 / 6 algorithms agree" where agree counts exist.
//
// env: RESEARCH_SYMS (comma list, overrides the universe), UNIVERSE_MAX (cap stocks), STEP (3), BTST_STEP (2), CONC (10), BUDGET_MIN (18: stop fetching new stocks after this),
//      COST (0.30 % round trip, multi-day delivery), BTST_COST (0.25), RESEARCH_SCOPE ('stock' | 'stock,mkt' | 'stock,mkt,xs'),
//      MIN_IC_GAIN (0.003), MIN_T (1.5: overlap-adjusted t of the model's OOS IC in fold 1; BTST needs 2×MIN_T),
//      RESEARCH_BASELINE ('app' = current model.json score, or 'rule'), RESEARCH_FORCE=1 (testing: write even if the gate fails),
//      RESEARCH_DRY=1 (don't write files), MODEL_PATH / REPORT_PATH (testing), YF_CACHE (/tmp/yfcache),
//      VARIANTS ('base,S3,S5,FS,FS+S3,shrink,S3+shrink'), VARIANT_HZ ('swing,short'), STAB_IC_TOL (0.9), STAB_TOP_TOL (0.10 %-points),
//      RESEARCH_FORCE_VARIANT (testing, with RESEARCH_FORCE: write this variant when none qualifies), CONV_MIN_N (150: min train signals per conviction rule),
//      ENS_K / GBT_TREES / GBT_LR / GBT_MIN_LEAF / GBT_SUB / ENS_FORCE / ENS_HZ (see tools/ensemble.js).
// Dev run without Yahoo: YF_CACHE=/tmp/yfstub RESEARCH_SYMS=A,B,… RESEARCH_DRY=1 node -r ./tools/fno_stub.js tools/research.js
//
// Round 5: the research itself lives in www/research-core.js (+ www/research-ens.js) so the PHONE runs the very same code in a Web Worker
// (www/research-worker.js, data from LDB). This file is the Node CLI: Yahoo cache (tools/universe.js), www/nse.json universe, files.
// Extra env: RESEARCH_CKPT (dir: file checkpoints, resumable like the phone), RESEARCH_NOW (ISO date: fixed "today" for reproducible output),
//            ENS_METHODS (combination methods to try), DLV / DLV_MIN_MONTHS (delivery % features; needs DELIV_DIR with <SYM>.json {t, c}).
const fs = require('fs'), path = require('path');
const U = require('./universe.js');
const CORE = require('../www/research-core.js');
const ENV = process.env;

async function getDaily(s) {
  for (let a = 0; a < 3; a++) { try { const D = await U.daily(s); if (D && D.c && D.c.length) return D; } catch (e) { if (a === 2) return null; } await new Promise(r => setTimeout(r, 700 * (a + 1))); }
  return null;
}
function universe() {
  let nse = null; try { nse = JSON.parse(fs.readFileSync(path.join(__dirname, '../www/nse.json'), 'utf8')); } catch (e) {}
  const cat = (nse && nse.cat) || {};
  let syms = Object.entries(cat).filter(([, v]) => ['L', 'M', 'S'].includes(v[0])).map(([k]) => k), src = 'Nifty 500 (nse.json cat L/M/S)';
  if (syms.length < 100) { syms = [...U.TRAIN, ...U.TEST]; src = 'tools/universe.js TRAIN+TEST (nse.json cat unavailable)'; }
  if (ENV.RESEARCH_SYMS) { syms = ENV.RESEARCH_SYMS.split(',').map(x => x.trim()).filter(Boolean); src = 'RESEARCH_SYMS'; }
  if (+ENV.UNIVERSE_MAX) syms = syms.slice(0, +ENV.UNIVERSE_MAX);
  return { syms, cat, src };
}
function imap() { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '../data/industry_map.json'), 'utf8')); } catch (e) { return {}; } }
// file checkpoints (JSON; typed arrays tagged) — the phone uses IndexedDB through the same {get, put, clear} interface
function fileCkpt(dir) {
  const f = k => path.join(dir, k.replace(/[^a-z0-9_-]/gi, '_') + '.json');
  const enc = (k, v) => ArrayBuffer.isView(v) ? { __ta: v.constructor.name, d: Array.from(v, x => isFinite(x) ? x : null) } : v;
  const dec = (k, v) => v && v.__ta ? globalThis[v.__ta].from(v.d, x => x == null ? NaN : x) : v;
  return { get: async k => { try { return JSON.parse(fs.readFileSync(f(k), 'utf8'), dec); } catch (e) { return null; } }, put: async (k, v) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f(k), JSON.stringify(v, enc)); }, clear: async () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} } };
}
function nodeIO() {
  const MODEL_PATH = ENV.MODEL_PATH || path.join(__dirname, '../www/model.json'), REPORT = ENV.REPORT_PATH || path.join(__dirname, '../data/research_report.txt');
  const DRY = !!ENV.RESEARCH_DRY;
  return {
    env: ENV, now: ENV.RESEARCH_NOW || undefined, prefetch: true,
    getBars: getDaily, getDeliv: ENV.DELIV_DIR ? async s => { try { return JSON.parse(fs.readFileSync(path.join(ENV.DELIV_DIR, s + '.json'), 'utf8')); } catch (e) { return null; } } : null,
    universe: async () => Object.assign(universe(), { imap: imap() }),
    readModel: async () => { try { return JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8')); } catch (e) { return {}; } },
    writeModel: async (obj, txt) => { if (!DRY) fs.writeFileSync(MODEL_PATH, txt); },
    writeReport: async txt => { if (DRY) return; fs.mkdirSync(path.dirname(REPORT), { recursive: true }); fs.writeFileSync(REPORT, txt); },
    ckpt: ENV.RESEARCH_CKPT ? fileCkpt(ENV.RESEARCH_CKPT) : null,
    shouldStop: ENV.RESEARCH_STOP_AFTER ? (() => { let n = 0; const lim = +ENV.RESEARCH_STOP_AFTER; return () => ++n > lim; })() : null, // testing: simulate the phone killing the job
  };
}
async function main() {
  const r = await CORE.run(nodeIO());
  if (r.stopped) { console.log('stopped at a checkpoint — run again to resume'); process.exitCode = 3; return; }
  if (ENV.RESEARCH_CKPT && !r.stopped) await fileCkpt(ENV.RESEARCH_CKPT).clear();
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
module.exports = Object.assign({}, CORE, { universe, getDaily, pool: CORE.pool, nodeIO, fileCkpt }); // universe / getDaily / pool: shared with tools/candles_research.js
