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
// Round 5: this file is the research CORE shared by the Node CLI (tools/research.js: Yahoo / fs) and the phone (www/research-worker.js:
// LDB bars inside a Web Worker). UMD: module.exports in Node, self.ResearchCore in a worker/browser. All I/O goes through `io` (see run()).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'), require('./research-ens.js'));
  else root.ResearchCore = factory(root.Engine, root.ResearchEns);
})(typeof self !== 'undefined' ? self : this, function (E, ENS) {
'use strict';
let ENV = {}, T0 = Date.now(), NOW = new Date();
const HZ = { swing: 10, short: 30, medium: 60, long: 120 }, HZS = Object.keys(HZ);
let STEP, BSTEP, CONC, BUDGET, COST, BCOST, SCOPE, BASE, FORCE, DRY, MIN_IC_GAIN, MIN_T, STAB_P90_MAX, IC_TOL, TOP_TOL, VARIANTS, VHZ, KV, CONV_MIN_N, DLV_ON, DLV_MIN_MONTHS;
const LIQ = Math.log10(5e7); // ₹5 Cr/day for the "top 10" portfolio
const LAMS = [0.003, 0.01, 0.03, 0.1, 0.3, 1, 3, 10], BLENDS = [0, 0.25, 0.5, 0.75, 1];
const CUTS = [20, 25, 30, 35, 38, 42, 46, 50, 54, 58, 62, 66, 70, 75, 80, 85]; // candidate score cut-offs for thresholds
const SINGLE = ['ret1', 'clv', 'gap1', 'volx']; // single-bar features; their multi-day versions (ret5, clv5, gapAvg20, volx5) stay
let VDEF = {};
// (re)configure from an env-like object (Node: process.env; phone: the worker's settings). Called by run(); also at load in Node.
function configure(env) {
  ENV = env || {};
  STEP = Math.max(1, +ENV.STEP || 3); BSTEP = Math.max(1, +ENV.BTST_STEP || 2); CONC = +ENV.CONC || 10; BUDGET = (+ENV.BUDGET_MIN || 18) * 60e3;
  COST = ENV.COST != null ? +ENV.COST : 0.30; BCOST = ENV.BTST_COST != null ? +ENV.BTST_COST : 0.25;
  SCOPE = new Set((ENV.RESEARCH_SCOPE || 'stock').split(',').map(x => x.trim()));
  BASE = ENV.RESEARCH_BASELINE || 'app'; FORCE = !!ENV.RESEARCH_FORCE; DRY = !!ENV.RESEARCH_DRY;
  MIN_IC_GAIN = ENV.MIN_IC_GAIN != null ? +ENV.MIN_IC_GAIN : 0.003; MIN_T = ENV.MIN_T != null ? +ENV.MIN_T : 1.5;
  STAB_P90_MAX = +(ENV.STAB_P90_MAX || 6); // max day-over-day p90 |Δscore| (points) for any adopted learned score
  IC_TOL = ENV.STAB_IC_TOL != null ? +ENV.STAB_IC_TOL : 0.9; TOP_TOL = ENV.STAB_TOP_TOL != null ? +ENV.STAB_TOP_TOL : 0.10;
  VDEF = {
    base: { k: 1, d: 'single bar (original model)' },
    S3: { k: 3, d: 'score = mean of model output over last 3 bars' },
    S5: { k: 5, d: 'score = mean of model output over last 5 bars' },
    FS: { k: 1, excl: SINGLE, d: 'single-bar features dropped (' + SINGLE.join('/') + ')' },
    'FS+S3': { k: 3, excl: SINGLE, d: 'FS + 3-bar score smoothing' },
    shrink: { k: 1, shrink: true, d: `blend toward rule: most stable blend with inner IC ≥ ${IC_TOL}×best` },
    'S3+shrink': { k: 3, shrink: true, d: 'S3 + shrink toward rule' },
  };
  VARIANTS = ['base', ...(ENV.VARIANTS || Object.keys(VDEF).join(',')).split(',').map(x => x.trim()).filter(x => VDEF[x] && x !== 'base')].map(n => Object.assign({ name: n }, VDEF[n]));
  VHZ = new Set((ENV.VARIANT_HZ != null ? ENV.VARIANT_HZ : 'swing,short').split(',').map(x => x.trim()).filter(Boolean));
  KV = Math.max(1, ...VARIANTS.map(v => v.k));
  CONV_MIN_N = ENV.CONV_MIN_N != null ? +ENV.CONV_MIN_N : 150;
  // delivery % (NSE bhavcopy series DELIV:<SYM>): offered to the models (scope 'dlv') only once ≥ DLV_MIN_MONTHS of history exist on average
  DLV_MIN_MONTHS = ENV.DLV_MIN_MONTHS != null ? +ENV.DLV_MIN_MONTHS : 9; DLV_ON = ENV.DLV !== '0';
  if (ENS.configure) ENS.configure(ENV);
}
configure(typeof process !== 'undefined' && process.env ? process.env : {});
const ok = x => typeof x === 'number' && isFinite(x);
let LOG = [], STAB = [], QUIET = false; const log = (...a) => { const s = a.join(' '); LOG.push(s); if (!QUIET) console.log(s); };
const f3 = x => ok(x) ? (x >= 0 ? '+' : '') + x.toFixed(3) : '  n/a ';
const f2 = x => ok(x) ? (x >= 0 ? '+' : '') + x.toFixed(2) : ' n/a';
const pc = x => ok(x) ? (100 * x).toFixed(0) + '%' : 'n/a';
const pad = (s, n) => String(s).padEnd(n), lpad = (s, n) => String(s).padStart(n);

// ---------------- numerics (exported for tools/research.test.js) ----------------
function cholSolve(A, b, p) { // A p×p symmetric positive definite (row-major), returns x with A x = b
  const L = new Float64Array(p * p);
  for (let i = 0; i < p; i++) for (let j = 0; j <= i; j++) {
    let s = A[i * p + j]; for (let k = 0; k < j; k++) s -= L[i * p + k] * L[j * p + k];
    L[i * p + j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j * p + j];
  }
  const y = new Float64Array(p), x = new Float64Array(p);
  for (let i = 0; i < p; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= L[i * p + k] * y[k]; y[i] = s / L[i * p + i]; }
  for (let i = p - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < p; k++) s -= L[k * p + i] * x[k]; x[i] = s / L[i * p + i]; }
  return x;
}
// ridge on Z (n×p row-major, Float64Array) → y; penalty lam on the per-row-averaged scale (diag of Z'Z/n ≈ 1 for z-scores). Intercept unpenalised.
function gram(Z, y, n, p) {
  const mz = new Float64Array(p); let my = 0;
  for (let r = 0; r < n; r++) { my += y[r]; for (let j = 0; j < p; j++) mz[j] += Z[r * p + j]; }
  my /= n; for (let j = 0; j < p; j++) mz[j] /= n;
  const A = new Float64Array(p * p), c = new Float64Array(p), d = new Float64Array(p);
  for (let r = 0; r < n; r++) {
    const yr = y[r] - my;
    for (let j = 0; j < p; j++) d[j] = Z[r * p + j] - mz[j];
    for (let j = 0; j < p; j++) { const dj = d[j]; c[j] += dj * yr; for (let k = 0; k <= j; k++) A[j * p + k] += dj * d[k]; }
  }
  for (let j = 0; j < p; j++) { c[j] /= n; for (let k = 0; k <= j; k++) { A[j * p + k] /= n; A[k * p + j] = A[j * p + k]; } }
  return { A, c, mz, my, p };
}
function ridgeG(G, lam) {
  const { A, c, mz, my, p } = G, B = Float64Array.from(A); for (let j = 0; j < p; j++) B[j * p + j] += lam;
  const w = cholSolve(B, c, p); let b0 = my; for (let j = 0; j < p; j++) b0 -= w[j] * mz[j];
  return { w: Array.from(w), b: b0 };
}
const ridge = (Z, y, n, p, lam) => ridgeG(gram(Z, y, n, p), lam);
function rankArr(v) { // average ranks, 0-based
  const n = v.length, ix = Array.from({ length: n }, (_, k) => k).sort((a, b) => v[a] - v[b]), r = new Float64Array(n);
  for (let k = 0; k < n;) { let m = k; while (m + 1 < n && v[ix[m + 1]] === v[ix[k]]) m++; const avg = (k + m) / 2; for (let q = k; q <= m; q++) r[ix[q]] = avg; k = m + 1; }
  return r;
}
function pearson(x, y) {
  const n = x.length; if (n < 3) return NaN; let mx = 0, my = 0; for (let k = 0; k < n; k++) { mx += x[k]; my += y[k]; } mx /= n; my /= n;
  let a = 0, b = 0, c = 0; for (let k = 0; k < n; k++) { const dx = x[k] - mx, dy = y[k] - my; a += dx * dy; b += dx * dx; c += dy * dy; }
  return b > 0 && c > 0 ? a / Math.sqrt(b * c) : NaN;
}
const spearman = (x, y) => pearson(rankArr(x), rankArr(y));
function quantile(sorted, q) { if (!sorted.length) return NaN; const p = (sorted.length - 1) * q, a = Math.floor(p), b = Math.ceil(p); return sorted[a] + (sorted[b] - sorted[a]) * (p - a); }
function icStats(ics, h) { // daily ICs → mean, t, overlap-adjusted t (forward windows of h days sampled every STEP days overlap)
  const v = ics.filter(ok), n = v.length; if (n < 5) return { ic: NaN, t: NaN, tAdj: NaN, days: n, pos: NaN };
  const m = v.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1)), t = sd > 0 ? m / sd * Math.sqrt(n) : NaN;
  return { ic: m, t, tAdj: t / Math.sqrt(Math.max(1, h / STEP)), days: n, pos: v.filter(x => x > 0).length / n };
}

// ---------------- data ----------------
const dayKey = t => Math.floor((t + 19800) / 86400);
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { await fn(items[k], k); } catch (e) { console.error('stock', items[k], e.message); } } })); }
// growable typed column store: w values per row
function Col(T, w, cap = 4096) { return { T, w, a: new T(cap * w), n: 0 }; }
function colPush(C) { if ((C.n + 1) * C.w > C.a.length) { const b = new C.T(Math.max(C.a.length * 2, C.w * 1024)); b.set(C.a); C.a = b; } return (C.n++) * C.w; }
function colAdd(C, v) { const o = colPush(C); C.a[o] = v; } // (offset first: colPush may re-allocate C.a)
const colDone = C => C.a.length === C.n * C.w ? C.a : C.a.slice(0, C.n * C.w);
// bars truncated to t ≤ asOf (checkpoint resume sees exactly the data of the first attempt); plain arrays (LDB may hand typed arrays)
function cut(D, asOf) {
  if (!D || !D.c || !D.t) return null; let n = D.t.length; if (asOf) while (n > 0 && D.t[n - 1] > asOf) n--;
  const o = {}; for (const k of ['t', 'o', 'h', 'l', 'c', 'v']) o[k] = Array.from(D[k] || [], x => x == null ? NaN : +x).slice(0, n); if (D.day) o.day = Array.from(D.day).slice(0, n);
  return o;
}

// collect rows (memory-lean: feature frames are stored ONCE per stock-bar and rows point at their lag frames; every column is a typed array).
// Horizon rows: lag frame ids, rule/base score per hz (bar n and n−1), targets per hz, conviction raw values. BTST rows: features, rule/base, next-day targets.
async function collect(io, U0, asOf) {
  const syms = U0.syms, yieldNow = io.yield || (() => null);
  const idx = cut(await io.getBars('^NSEI'), asOf);
  const champ = E.MODEL, champLin = BASE === 'app' ? (champ.lin || {}) : {}, champB = BASE === 'app' ? champ.btst : null;
  // previous bars recorded per row: enough for the largest smoothing window at bar n−1 (stability), the champion's own smoothing and the
  // cross-sectional snapshot (E.ALGO_K bars at bar n−1)
  const NLAG = Math.max(1, KV, E.ALGO_K, ...HZS.map(hz => E.linK(champLin[hz])));
  let grid = idx && idx.t.length ? idx.t.map(dayKey) : null;
  const nifChg = new Map(); if (idx) for (let j = 1; j < idx.c.length; j++) nifChg.set(dayKey(idx.t[j]), (idx.c[j] / idx.c[j - 1] - 1) * 100);
  if (!grid) { const S = new Set(); for (const s of syms.slice(0, 20)) { const D = cut(await io.getBars(s), asOf); if (D) D.t.forEach(t => S.add(dayKey(t))); } grid = [...S].sort((a, b) => a - b); }
  const gidx = new Map(grid.map((d, k) => [d, k]));
  const H = { names: [], col: new Map() }, B = { names: [], col: new Map() };
  const colOf = (S, k) => { let j = S.col.get(k); if (j == null) { j = S.names.length; S.col.set(k, j); S.names.push(k); } return j; };
  for (const q of E.FEATS) colOf(H, q.k); // registry order first
  const NL1 = NLAG + 1, NREC = E.ALGO_REC.length, FA = ENV.RESEARCH_F64 ? Float64Array : Float32Array; // F64: exact engine parity in unit tests (2× memory)
  const R = { day: Col(Int32Array, 1), stock: Col(Int32Array, 1), bar: Col(Int32Array, 1), fr: Col(Int32Array, NL1), y: Col(Float32Array, 16), rule: Col(Float32Array, 4), rule1: Col(Float32Array, 4), base: Col(Float32Array, 4), base1: Col(Float32Array, 4), cv: Col(Float64Array, CVN) };
  const BT = { day: Col(Int32Array, 1), stock: Col(Int32Array, 1), x: Col(Float32Array, 40), rule: Col(Float32Array, 1), base: Col(Float32Array, 1), gap: Col(Float32Array, 1), cc: Col(Float32Array, 1), oc: Col(Float32Array, 1), liq: Col(Uint8Array, 1) };
  // frame store FS (cap frames × W columns, W = known columns + spare) and natives AL (cap × NREC), preallocated from the bar counts so the
  // phone never holds two copies; a stock adding columns beyond W (rare: new engine factor keys) re-lays FS out once with more spare columns
  const SPARE = 12; let nFr = 0, W = 0, cap = 0, FS = null, AL = null;
  const Ds = new Array(syms.length);
  if (io.prefetch) await pool(syms, CONC, async (s, k) => { if (Date.now() - T0 > BUDGET) { budgetHit = true; return; } Ds[k] = await io.getBars(s); });
  let est = 0; if (io.prefetch) for (const D of Ds) est += D && D.t ? Math.max(0, D.t.length - 252 + NLAG + 1) : 0; else if (io.countBars) est = Math.round((await io.countBars(syms)) * 1.0); if (!(est > 0)) est = syms.length * 1100;
  const grow = (nNew, wNeed) => {
    const nc = nFr + nNew > cap ? Math.max(nFr + nNew, Math.ceil(cap * 1.25), est) : cap, nw = wNeed > W ? wNeed + SPARE : W;
    if (nc === cap && nw === W) return;
    const F2 = new FA(nc * nw).fill(NaN); if (FS) { if (nw === W) F2.set(FS.subarray(0, nFr * W)); else for (let r = 0; r < nFr; r++) F2.set(FS.subarray(r * W, r * W + W), r * nw); }
    const A2 = new FA(nc * NREC).fill(NaN); if (AL) A2.set(AL.subarray(0, nFr * NREC));
    FS = F2; AL = A2; cap = nc; W = nw;
  };
  const stocks = []; let skipped = 0, budgetHit = false, dlvStocks = 0, dlvDays = 0;
  // fetch (concurrently, Node / Yahoo) or read (phone / LDB) — then process strictly in universe order so stock ids are deterministic
  for (let k = 0; k < syms.length; k++) {
    const sym = syms[k];
    if (io.shouldStop && io.shouldStop()) { const e = new Error('stopped'); e.stopped = true; throw e; }
    if (k % 10 === 0) { if (io.progress) io.progress(0.02 + 0.28 * k / syms.length, `collect ${k}/${syms.length}`); await yieldNow(); }
    const D = cut(io.prefetch ? Ds[k] : await io.getBars(sym), asOf); Ds[k] = null;
    if (!D || D.c.length < 400) { skipped++; continue; }
    const si = stocks.length; stocks.push({ sym, sec: (U0.cat[sym] || [])[1] || '', cap: (U0.cat[sym] || [])[0] || '' });
    const I = E.indicators(D), m = idx ? E.alignMarket(D, idx) : null, n = D.c.length, C = D.c;
    let dv = null; if (DLV_ON && io.getDeliv) { const S = await io.getDeliv(sym); dv = S ? E.alignSeries(D, cut(S, asOf)) : null; if (dv) { dlvStocks++; dlvDays += dv.filter(ok).length; } }
    // which bars need a frame: every lag of every sampled row
    const sampled = []; for (let i = 252; i < n - 1; i++) { const g = gidx.get(dayKey(D.t[i])); if (g != null && g % STEP === 0) sampled.push(i); }
    const need = new Uint8Array(n); for (const i of sampled) for (let t = 0; t <= NLAG; t++) need[i - t] = 1;
    const fid = new Int32Array(n).fill(-1), Fs = [], f0 = nFr, NAs = [];
    const rules = new Map(); // bar → rule scores {hz}
    for (let j = 0; j < n; j++) {
      if (!need[j]) continue;
      const f = E.featuresAt(I, j, { m, dv }); NAs.push(E.algoNative(I, j, { m }));
      fid[j] = f0 + Fs.length; Fs.push(f.F); rules.set(j, f.rule);
    }
    // write this stock's frames (columns known now; later stocks may add columns → missing = NaN, f.* → 0 at the end)
    for (const F of Fs) for (const key in F) colOf(H, key);
    if (H.names.length > 128) throw new Error('too many features');
    grow(Fs.length, H.names.length);
    Fs.forEach((F, r) => { const o = (f0 + r) * W; for (const key in F) FS[o + H.col.get(key)] = F[key]; const oa = (f0 + r) * NREC, na = NAs[r]; for (let q = 0; q < NREC; q++) AL[oa + q] = na[E.ALGO_REC[q]]; });
    nFr += Fs.length;
    const frameF = j => Fs[fid[j] - f0];
    for (const i of sampled) {
      const c = C[i], g = gidx.get(dayKey(D.t[i])), r0 = rules.get(i), r1 = rules.get(i - 1);
      const o = colPush(R.day); R.day.a[o] = g; colAdd(R.stock, si); colAdd(R.bar, i);
      const of = colPush(R.fr); for (let t = 0; t <= NLAG; t++) R.fr.a[of + t] = fid[i - t];
      const Fl = []; for (let t = 0; t <= NLAG; t++) Fl.push(frameF(i - t));
      const ob = colPush(R.rule), ob1 = colPush(R.rule1), oB = colPush(R.base), oB1 = colPush(R.base1);
      HZS.forEach((hz, h) => {
        R.rule.a[ob + h] = r0[hz]; R.rule1.a[ob1 + h] = r1[hz];
        R.base.a[oB + h] = champLin[hz] ? E.linScore(champLin[hz], Fl, r0[hz]) : r0[hz];
        R.base1.a[oB1 + h] = champLin[hz] ? E.linScore(champLin[hz], Fl.slice(1), r1[hz]) : r1[hz];
      });
      const A = E._atrAt(I, i, c), oy = colPush(R.y); R.y.a.fill(NaN, oy, oy + 16);
      HZS.forEach((hz, h) => {
        const kk = HZ[hz]; if (i + kk >= n) return;
        const L = E._levels(I, i, hz, 1, 1e-9, c); let res = 0, px = NaN;
        for (let j = i + 1; j <= i + kk; j++) {
          if (D.o[j] <= L.stop) { res = -1; px = D.o[j]; break; }
          if (D.l[j] <= L.stop) { res = -1; px = L.stop; break; }
          if (D.h[j] >= L.t1) { res = 1; px = Math.max(L.t1, D.o[j]); break; }
        }
        if (!res) px = C[i + kk];
        R.y.a[oy + h * 4] = (C[i + kk] / c - 1) * 100; R.y.a[oy + h * 4 + 1] = (C[i + kk] - c) / A; R.y.a[oy + h * 4 + 2] = res > 0 ? 1 : 0; R.y.a[oy + h * 4 + 3] = (px / c - 1) * 100;
      });
      { const oc = colPush(R.cv); R.cv.a.set(convRec(D, I, i), oc); }
    }
    // BTST rows
    for (let i = 252; i < n - 1; i++) {
      const g = gidx.get(dayKey(D.t[i])); if (g == null || g % BSTEP) continue;
      const ctx = { frac: 1, nifChg: nifChg.get(dayKey(D.t[i])) };
      const r = E.btstAt(D, I, i, null, ctx); if (!r) continue;
      const F = E.btstFeatures(D, I, i, null, ctx), ox = colPush(BT.x); BT.x.a.fill(NaN, ox, ox + 40);
      for (const [key, v] of Object.entries(F)) { const j = colOf(B, key); if (j >= 40) throw new Error('too many btst features'); BT.x.a[ox + j] = v; }
      const rule = r.rule != null ? r.rule : r.score, base = champB ? E.linScore(champB, F, rule) : rule;
      let tv = 0; for (let j = i - 19; j <= i; j++) tv += C[j] * (D.v[j] || 0);
      colAdd(BT.day, g); colAdd(BT.stock, si); colAdd(BT.rule, rule); colAdd(BT.base, base);
      colAdd(BT.gap, (D.o[i + 1] / C[i] - 1) * 100); colAdd(BT.cc, (C[i + 1] / C[i] - 1) * 100); colAdd(BT.oc, (C[i + 1] / D.o[i + 1] - 1) * 100); colAdd(BT.liq, tv / 20 >= 5e7 ? 1 : 0);
    }
  }
  // assemble the frame store at the final width; f.* missing → 0 (the engine factor did not fire), anything else stays NaN
  // compact FS to the final width in place (forward copy is safe: NF ≤ W), f.* missing → 0; shrink only when > 25% would be wasted
  const NF = H.names.length, isF = H.names.map(k => k.startsWith('f.'));
  if (!FS) grow(0, NF);
  for (let r = 0; r < nFr; r++) { const a = r * W, b = r * NF; for (let j = 0; j < NF; j++) { let v = FS[a + j]; if (!ok(v) && isF[j]) v = 0; FS[b + j] = v; } }
  const need0 = nFr * NF; FS = FS.length > need0 * 1.25 ? FS.slice(0, need0) : FS.subarray(0, need0); AL = AL.length > nFr * NREC * 1.25 ? AL.slice(0, nFr * NREC) : AL.subarray(0, nFr * NREC);
  const H2 = { names: H.names, col: H.col, NF, NL1, NREC, FS, AL, nFr, N: R.day.n,
    day: colDone(R.day), stock: colDone(R.stock), bar: colDone(R.bar), fr: colDone(R.fr), y: colDone(R.y), rule: colDone(R.rule), rule1: colDone(R.rule1), base: colDone(R.base), base1: colDone(R.base1), cv: colDone(R.cv) };
  const NB = B.names.length, bx = BT.x.a; for (let r = 0; r < BT.x.n; r++) for (let j = 0; j < NB; j++) bx[r * NB + j] = bx[r * 40 + j]; // compact 40 → NB columns
  const B2 = { names: B.names, col: B.col, N: BT.day.n, W: NB, x: bx.slice(0, BT.x.n * NB), day: colDone(BT.day), stock: colDone(BT.stock), rule: colDone(BT.rule), base: colDone(BT.base), gap: colDone(BT.gap), cc: colDone(BT.cc), oc: colDone(BT.oc), liq: colDone(BT.liq) };
  return { H: H2, B: B2, stocks, grid, idxOk: !!idx, skipped, budgetHit, src: U0.src, want: syms.length, NLAG, dlvStocks, dlvDays, asOf: asOf || (idx && idx.t.length ? idx.t[idx.t.length - 1] : null) };
}

// raw values the CONVICTION rules + vetoes read — exactly the scan-row fields E.quick / analyze emit (price, e20, e50, e200, atr, rsi, turnover, max20, hi52)
const CVN = 9;
function convRec(D, I, i) { let s = 0, m = 0; for (let j = Math.max(0, i - 19); j <= i; j++) { s += D.c[j] * (D.v[j] || 0); m++; } let hh = -Infinity; for (let j = Math.max(0, i - 251); j <= i; j++) hh = Math.max(hh, D.h[j]); return Float64Array.of(D.c[i], I.e20[i], I.e50[i], I.e200[i], I.atr[i], I.rsi[i], s / m, E.max20At(D.c, i), hh); }

// add cross-sectional features (per day, lag 0 only — as before): momentum ranks, RS rank, sector momentum + its rank, breadth
function addXS(DS, stocks) {
  const NF = DS.NF, X = DS.X, j = k => DS.names.indexOf(k), cm3 = j('mom3'), cm6 = j('mom6'), crs = j('rs3'), cd50 = j('d50');
  const out = ['xs.mom3R', 'xs.mom6R', 'xs.rs3R', 'xs.secMom3', 'xs.secMom3R', 'xs.breadth50'].map(k => j(k));
  const g = (i, c) => X[i * NF + c], put = (i, c, v) => { X[i * NF + c] = v; };
  for (const [a, b] of DS.groups) {
    const rows = []; for (let i = a; i < b; i++) rows.push(i);
    const rk = (cj, oj) => { const v = rows.filter(i => ok(g(i, cj))); if (v.length < 5) return; const R = rankArr(v.map(i => g(i, cj))); v.forEach((i, k) => put(i, oj, R[k] / (v.length - 1))); };
    rk(cm3, out[0]); rk(cm6, out[1]); rk(crs, out[2]);
    const sec = new Map(); for (const i of rows) { const s = stocks[DS.stock[i]].sec; if (!s || !ok(g(i, cm3))) continue; const q = sec.get(s) || { s: 0, n: 0 }; q.s += g(i, cm3); q.n++; sec.set(s, q); }
    const sm = [...sec.entries()].filter(([, q]) => q.n >= 3).map(([s, q]) => [s, q.s / q.n]), smR = rankArr(sm.map(x => x[1])), smap = new Map(sm.map((x, k) => [x[0], [x[1], sm.length > 1 ? smR[k] / (sm.length - 1) : 0.5]]));
    const br = rows.filter(i => ok(g(i, cd50))), b50 = br.length ? br.filter(i => g(i, cd50) > 0).length / br.length : NaN;
    for (const i of rows) { const q = smap.get(stocks[DS.stock[i]].sec); if (q) { put(i, out[3], q[0]); put(i, out[4], q[1]); } put(i, out[5], b50); }
  }
}

// ---------------- dataset helpers ----------------
// DS (horizon rows): rows sorted by (day, stock); X = lag-0 features (N×NF, f.* missing = 0); FS = frame store (every recorded stock-bar,
// NF wide); FRM[t] = frame id of lag t per row, OFF[t] = its offset in FS; AL = natives + raw cross-sectional inputs per frame (E.ALGO_REC);
// column accessors Y (16/row), RULE/RULE1/BASE/BASE1 (4/row), CV (CVN/row); XS0 / XS1 = cross-sectional snapshot {I,K,P,Q} at bar n / n−1.
function perm(day, stock, N) { const p = Array.from({ length: N }, (_, k) => k); p.sort((a, b) => day[a] - day[b] || stock[a] - stock[b] || a - b); return Int32Array.from(p); }
function gather(A, w, P) { const out = new A.constructor(P.length * w); for (let r = 0; r < P.length; r++) { const s = P[r] * w; for (let q = 0; q < w; q++) out[r * w + q] = A[s + q]; } return out; }
function dataset(S, stocks) {
  const N = S.N, NF = S.NF, NL1 = S.NL1, P = perm(S.day, S.stock, N);
  const day = gather(S.day, 1, P), stock = gather(S.stock, 1, P), bar = gather(S.bar, 1, P), fr = gather(S.fr, NL1, P);
  S.fr = null;
  const FRM = Array.from({ length: NL1 }, (_, t) => { const a = new Int32Array(N); for (let i = 0; i < N; i++) a[i] = fr[i * NL1 + t]; return a; });
  const OFF = FRM.map(a => Int32Array.from(a, f => f * NF));
  const X = new S.FS.constructor(N * NF); for (let i = 0; i < N; i++) X.set(S.FS.subarray(OFF[0][i], OFF[0][i] + NF), i * NF);
  const DS = { N, NF, names: S.names, isF: S.names.map(k => k.startsWith('f.')), X, FS: S.FS, FRM, OFF, NL: NL1 - 1, NL1, AL: S.AL, NREC: S.NREC, day, stock, bar,
    Y: gather(S.y, 16, P), RULE: gather(S.rule, 4, P), RULE1: gather(S.rule1, 4, P), BASE: gather(S.base, 4, P), BASE1: gather(S.base1, 4, P), CV: gather(S.cv, CVN, P) };
  S.y = S.rule = S.rule1 = S.base = S.base1 = S.cv = null;
  DS.groups = []; for (let a = 0; a < N;) { let b = a; while (b < N && day[b] === day[a]) b++; DS.groups.push([a, b]); a = b; }
  return DS; // XR (per-day ranks) after addXS: DS.XR = dayRanks(DS, DS.X, DS.NF)
}
// per-day centred ranks of every feature (NaN → 0 = middle): fast univariate rank-IC
function dayRanks(DS, X, NF) {
  const XR = new Float32Array(DS.N * NF);
  for (const [a, b] of DS.groups) for (let j = 0; j < NF; j++) {
    const ix = [], v = []; for (let i = a; i < b; i++) { const x = X[i * NF + j]; if (ok(x)) { ix.push(i); v.push(x); } }
    if (v.length < 3) continue; const R = rankArr(v); for (let k = 0; k < ix.length; k++) XR[ix[k] * NF + j] = R[k] / (v.length - 1) - 0.5;
  }
  return XR;
}
// BTST dataset: X N×NF (f.* missing → 0), columns sorted by (day, stock)
function datasetB(S) {
  const N = S.N, NF = S.names.length, P = perm(S.day, S.stock, N), isF = S.names.map(k => k.startsWith('f.')), X = new Float32Array(N * NF);
  for (let r = 0; r < N; r++) { const s = P[r] * S.W; for (let j = 0; j < NF; j++) { let v = S.x[s + j]; if (!ok(v) && isF[j]) v = 0; X[r * NF + j] = v; } }
  const day = gather(S.day, 1, P), DS = { N, NF, names: S.names.slice(), isF, X, day, stock: gather(S.stock, 1, P), gap: gather(S.gap, 1, P), cc: gather(S.cc, 1, P), oc: gather(S.oc, 1, P), rule: gather(S.rule, 1, P), base: gather(S.base, 1, P), liq: gather(S.liq, 1, P) };
  DS.groups = []; for (let a = 0; a < N;) { let b = a; while (b < N && day[b] === day[a]) b++; DS.groups.push([a, b]); a = b; }
  DS.XR = dayRanks(DS, X, NF); DS.NL = 0; DS.NL1 = 1; DS.FS = X; DS.OFF = [Int32Array.from({ length: N }, (_, i) => i * NF)];
  return DS;
}
// lag t view: {A (array), off (row → offset)}; t = 0 is the row's own bar
const xAt = (DS, t) => { if (t > DS.NL) throw new Error(`lag ${t} not recorded (NLAG ${DS.NL})`); return t === 0 && !DS.OFF ? { A: DS.X, off: null } : { A: DS.FS, off: DS.OFF[t] }; };
const xOff = (V, i, NF) => V.off ? V.off[i] : i * NF;
const colOfDS = (A, w, q) => { const N = A.length / w, o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = A[i * w + q]; return o; };
// cross-sectional snapshot per row at bar n (lags 0..k−1) and bar n−1 (lags 1..k) — E.xsSnapshot on each day's rows (= what the phone's scan does)
function addSnapshots(DS, stocks, imapIdx) {
  const k = E.ALGO_K, NA = E.ALGO_XS.length, rq = E.XS_RAW.map(a => E.ALGO_REC.indexOf(a));
  DS.XS0 = new Float64Array(DS.N * NA).fill(NaN); DS.XS1 = new Float64Array(DS.N * NA).fill(NaN);
  const grp = stocks.map(s => E.industryOf(s.sym, imapIdx, s.sec));
  if (DS.NL < k) throw new Error(`snapshot needs ${k} lags (NLAG ${DS.NL})`);
  for (const [a, b] of DS.groups) for (const [lag0, OUT] of [[0, DS.XS0], [1, DS.XS1]]) {
    const items = []; for (let i = a; i < b; i++) { const raws = []; for (let t = lag0; t < lag0 + k; t++) { const f = DS.FRM[t][i], o = {}; E.XS_RAW.forEach((nm, q) => { o[nm] = DS.AL[f * DS.NREC + rq[q]]; }); raws.push(o); } items.push({ sym: i, grp: grp[DS.stock[i]], ref: true, raws }); }
    const snap = E.xsSnapshot(items, k);
    for (let i = a; i < b; i++) { const x = snap[i] || {}; E.ALGO_XS.forEach((nm, q) => { if (ok(x[nm])) OUT[i * NA + q] = x[nm]; }); }
  }
}
const xsOf = (DS, i, lag) => { const A = lag ? DS.XS1 : DS.XS0; if (!A) return null; const o = {}; E.ALGO_XS.forEach((nm, q) => { const v = A[i * E.ALGO_XS.length + q]; if (ok(v)) o[nm] = v; }); return o; };
// day-over-day stability of a score for the same stock: |score(bar n) − score(bar n−1)| over rows
function stab(rows, s0, s1) {
  const d = []; for (const i of rows) if (ok(s0[i]) && ok(s1[i])) d.push(Math.abs(s0[i] - s1[i]));
  d.sort((a, b) => a - b); const n = d.length;
  return { n, mean: n ? d.reduce((a, b) => a + b, 0) / n : NaN, med: quantile(d, 0.5), p90: quantile(d, 0.9), max: n ? d[n - 1] : NaN, gt10: n ? d.filter(x => x > 10).length / n : NaN };
}
function dayRank(DS, y) { // per-day centred rank of a target (NaN stays NaN)
  const out = new Float32Array(DS.N).fill(NaN);
  for (const [a, b] of DS.groups) { const ix = [], v = []; for (let i = a; i < b; i++) if (ok(y[i])) { ix.push(i); v.push(y[i]); } if (v.length < 3) continue; const R = rankArr(v); for (let k = 0; k < ix.length; k++) out[ix[k]] = R[k] / (v.length - 1) - 0.5; }
  return out;
}
// subset = sorted row indices; split into day groups
function dayGroups(DS, sub) { const g = []; for (let a = 0; a < sub.length;) { let b = a; while (b < sub.length && DS.day[sub[b]] === DS.day[sub[a]]) b++; g.push(sub.slice(a, b)); a = b; } return g; }
const rangeIdx = (DS, pred) => { const o = []; for (let i = 0; i < DS.N; i++) if (pred(i)) o.push(i); return o; };
// univariate IC from precomputed ranks (Pearson of per-day ranks ≈ Spearman)
function featIC(DS, sub, j, yr, h) {
  const ics = [];
  for (const g of dayGroups(DS, sub)) { const a = [], b = []; for (const i of g) if (ok(yr[i])) { a.push(DS.XR[i * DS.NF + j]); b.push(yr[i]); } if (a.length >= 15) ics.push(pearson(a, b)); }
  return icStats(ics, h);
}
// exact per-day Spearman of a score vs a target
function scoreIC(DS, sub, sc, y, h) {
  const ics = [];
  for (const g of dayGroups(DS, sub)) { const a = [], b = []; for (const i of g) if (ok(y[i]) && ok(sc[i])) { a.push(sc[i]); b.push(y[i]); } if (a.length >= 15) ics.push(spearman(a, b)); }
  return icStats(ics, h);
}
// portfolio stats per day, averaged over days: top / bottom decile and "buy the top 10 liquid" (after cost), excess vs the day's universe
function portStats(DS, sub, sc, T, cost, liq) {
  const acc = () => ({ r: 0, h: 0, tr: 0, ex: 0, beat: 0, n: 0, hn: 0, trn: 0 });
  const top = acc(), bot = acc(), t10 = acc(), all = acc();
  const add = (A, rows, mu) => { if (!rows.length) return; let r = 0, h = 0, hn = 0, tr = 0, trn = 0; for (const i of rows) { r += T.ret[i]; if (T.hit && ok(T.hit[i])) { h += T.hit[i]; hn++; } if (T.trade && ok(T.trade[i])) { tr += T.trade[i]; trn++; } }
    r /= rows.length; A.r += r; A.ex += r - mu; A.beat += r > mu ? 1 : 0; A.n++; if (hn) { A.h += h / hn; A.hn++; } if (trn) { A.tr += tr / trn; A.trn++; } };
  for (const g0 of dayGroups(DS, sub)) {
    const g = g0.filter(i => ok(T.ret[i]) && ok(sc[i])); if (g.length < 20) continue;
    const mu = g.reduce((a, i) => a + T.ret[i], 0) / g.length; add(all, g, mu);
    const s = g.slice().sort((a, b) => sc[b] - sc[a]), k = Math.max(1, Math.floor(g.length / 10));
    add(top, s.slice(0, k), mu); add(bot, s.slice(-k), mu); add(t10, s.filter(i => liq(i)).slice(0, 10), mu);
  }
  const fin = A => ({ ret: A.n ? A.r / A.n : NaN, ac: A.n ? A.r / A.n - cost : NaN, ex: A.n ? A.ex / A.n : NaN, beat: A.n ? A.beat / A.n : NaN, hit: A.hn ? A.h / A.hn : NaN, trade: A.trn ? A.tr / A.trn - cost : NaN, days: A.n });
  return { top: fin(top), bot: fin(bot), t10: fin(t10), all: fin(all) };
}
// score bands (cumulative and per band) for thresholds: mean ret after cost, excess vs the day universe (pooled rows)
function bands(DS, sub, sc, T, cost) {
  const dayMu = new Map(); for (const g of dayGroups(DS, sub)) { const v = g.filter(i => ok(T.ret[i])); if (v.length) dayMu.set(DS.day[g[0]], v.reduce((a, i) => a + T.ret[i], 0) / v.length); }
  const edges = [0, ...CUTS, 101], B = edges.slice(0, -1).map((lo, k) => ({ lo, hi: edges[k + 1], n: 0, r: 0, ex: 0, h: 0, hn: 0, up: 0 }));
  for (const i of sub) { if (!ok(T.ret[i]) || !ok(sc[i])) continue; const b = B.find(x => sc[i] >= x.lo && sc[i] < x.hi); if (!b) continue; b.n++; b.r += T.ret[i]; b.ex += T.ret[i] - dayMu.get(DS.day[i]); b.up += T.ret[i] > 0; if (T.hit && ok(T.hit[i])) { b.h += T.hit[i]; b.hn++; } }
  const st = bs => { const n = bs.reduce((a, b) => a + b.n, 0); return { n, ac: n ? bs.reduce((a, b) => a + b.r, 0) / n - cost : NaN, ex: n ? bs.reduce((a, b) => a + b.ex, 0) / n : NaN, hit: bs.reduce((a, b) => a + b.hn, 0) ? bs.reduce((a, b) => a + b.h, 0) / bs.reduce((a, b) => a + b.hn, 0) : NaN }; };
  return { B, above: c => st(B.filter(b => b.lo >= c)), below: c => st(B.filter(b => b.hi <= c)), band: (a, b) => st(B.filter(x => x.lo >= a && x.hi <= b)) };
}
// calibration bins for the app's "track record" (E.calibBins): hit T1 first, avg return, % up
function calibBins(DS, sub, sc, T) {
  const Bn = E.calibBins, bins = Bn.slice(0, -1).map((lo, k) => ({ lo, hi: Bn[k + 1], n: 0, h: 0, r: 0, u: 0 }));
  for (const i of sub) { if (!ok(T.ret[i]) || !ok(sc[i]) || !ok(T.hit[i])) continue; const b = bins[E.binOf(sc[i])]; b.n++; b.h += T.hit[i]; b.r += T.ret[i]; b.u += T.ret[i] > 0; }
  return bins.filter(b => b.n >= 20).map(b => ({ lo: b.lo, hi: b.hi, n: b.n, p: +(b.h / b.n).toFixed(3), ret: +(b.r / b.n).toFixed(2), up: +(b.u / b.n).toFixed(3) }));
}

// ---------------- model fit ----------------
function normParams(DS, sub, cols) {
  return cols.map(j => {
    const v = []; const stepS = Math.max(1, Math.floor(sub.length / 60000));
    for (let k = 0; k < sub.length; k += stepS) { const x = DS.X[sub[k] * DS.NF + j]; if (ok(x)) v.push(x); }
    v.sort((a, b) => a - b); const lo = quantile(v, 0.01), hi = quantile(v, 0.99);
    let m = 0, s = 0, n = 0; for (const x of v) { const c = Math.min(hi, Math.max(lo, x)); m += c; n++; } m /= Math.max(1, n);
    for (const x of v) { const c = Math.min(hi, Math.max(lo, x)); s += (c - m) ** 2; } s = Math.sqrt(s / Math.max(1, n - 1));
    return { j, k: DS.names[j], lo: ok(lo) ? lo : 0, hi: ok(hi) ? hi : 0, mu: ok(m) ? m : 0, sd: s > 1e-9 ? s : 1, cov: v.length * stepS / sub.length };
  });
}
// z-features; k > 1 = mean of the z-features over the row's last k bars (the smoothed model is linear in them: mean of the raw
// output over k bars = intercept + w · mean z, so the ridge is fitted on exactly what E.linScore averages)
function zRows(DS, rows, P, k = 1) {
  const p = P.length, Z = new Float64Array(rows.length * p), Xs = Array.from({ length: k }, (_, t) => xAt(DS, t));
  rows.forEach((i, r) => { for (let q = 0; q < p; q++) { const c = P[q]; let s = 0; for (let t = 0; t < k; t++) s += E.zFeat(c.k, Xs[t].A[xOff(Xs[t], i, DS.NF) + c.j], c.lo, c.hi, c.mu, c.sd); Z[r * p + q] = k === 1 ? s : s / k; } });
  return Z;
}
function predict(DS, rows, P, w, b, k = 1, lag0 = 0) {
  const out = new Float64Array(DS.N).fill(NaN), Xs = Array.from({ length: k }, (_, t) => xAt(DS, lag0 + t));
  for (const i of rows) { let acc = 0; for (let t = 0; t < k; t++) { const o = xOff(Xs[t], i, DS.NF), A = Xs[t].A; let s = b; for (let q = 0; q < P.length; q++) { const c = P[q]; s += w[q] * E.zFeat(c.k, A[o + c.j], c.lo, c.hi, c.mu, c.sd); } acc += s; } out[i] = acc / k; }
  return out;
}
const meanSd = (arr, rows) => { let m = 0, n = 0; for (const i of rows) if (ok(arr[i])) { m += arr[i]; n++; } m /= Math.max(1, n); let s = 0; for (const i of rows) if (ok(arr[i])) s += (arr[i] - m) ** 2; return [m, Math.sqrt(s / Math.max(1, n - 1)) || 1]; };
// split a sorted subset by time at quantile q of its days, with an embargo of `emb` grid days before the split
function timeSplit(DS, sub, q, emb) { const days = [...new Set(sub.map(i => DS.day[i]))]; const cut = days[Math.floor(days.length * q)]; return [sub.filter(i => DS.day[i] < cut - emb), sub.filter(i => DS.day[i] >= cut)]; }

// fit on `train`: returns engine-format L (+ diag). opt.cols forces the candidate feature list.
function fitModel(DS, train, tg, h, opt = {}) {
  const sub = train.filter(i => ok(tg.yr[i]));
  const k = opt.k || 1, excl = new Set(opt.excl || []);
  let cand = opt.cols || DS.names.map((k, j) => j).filter(j => SCOPE.has(E.featScope(DS.names[j])) && !tg.exclude.has(DS.names[j]) && !excl.has(DS.names[j]));
  let P = normParams(DS, sub, cand).filter(c => c.cov >= 0.6 && c.hi > c.lo);
  // feature selection: same IC sign in both halves of the training window
  const [h1, h2] = timeSplit(DS, sub, 0.5, h), sel = [];
  if (!opt.cols) {
    for (const c of P) { const a = featIC(DS, h1, c.j, tg.yr, h), b = featIC(DS, h2, c.j, tg.yr, h); c.ic1 = a.ic; c.ic2 = b.ic; if (ok(a.ic) && ok(b.ic) && Math.sign(a.ic) === Math.sign(b.ic) && Math.min(Math.abs(a.ic), Math.abs(b.ic)) >= 0.003) sel.push(c); }
    if (sel.length < 3) P = P.slice().sort((a, b) => Math.abs((b.ic1 || 0) + (b.ic2 || 0)) - Math.abs((a.ic1 || 0) + (a.ic2 || 0))).slice(0, 5); else P = sel;
  }
  if (!P.length) return null;
  const p = P.length;
  // inner time split for lambda + blend
  const [it, iv] = timeSplit(DS, sub, 0.7, h);
  let best = { lam: 1, ic: -Infinity, blend: 1 };
  if (it.length > 200 && iv.length > 100) {
    const G = gram(zRows(DS, it, P, k), Float64Array.from(it, i => tg.yr[i]), it.length, p);
    for (const lam of LAMS) { const m = ridgeG(G, lam), pr = predict(DS, iv, P, m.w, m.b, k), s = scoreIC(DS, iv, pr, tg.y, h); if (ok(s.ic) && s.ic > best.ic) best = { lam, ic: s.ic, m }; }
    if (best.m) {
      const prT = predict(DS, it, P, best.m.w, best.m.b, k), [mm, ms] = meanSd(prT, it), [rm, rs] = meanSd(tg.rule, it), prV = predict(DS, iv, P, best.m.w, best.m.b, k);
      const prV1 = opt.shrink ? predict(DS, iv, P, best.m.w, best.m.b, k, 1) : null;
      let bb = { b: 1, ic: -Infinity }; const cands = [];
      for (const bl of BLENDS) {
        const sc = new Float64Array(DS.N).fill(NaN); for (const i of iv) sc[i] = bl * (prV[i] - mm) / ms + (1 - bl) * (tg.rule[i] - rm) / rs; const s = scoreIC(DS, iv, sc, tg.y, h); if (ok(s.ic) && s.ic > bb.ic + 1e-4) bb = { b: bl, ic: s.ic };
        if (opt.shrink && ok(s.ic)) { // instability of the blended raw value at bar n vs n−1, in units of its cross-sectional sd
          let d = 0, nd = 0; for (const i of iv) { const v1 = bl * (prV1[i] - mm) / ms + (1 - bl) * (tg.rule1[i] - rm) / rs; if (ok(v1) && ok(sc[i])) { d += Math.abs(sc[i] - v1); nd++; } }
          cands.push({ b: bl, ic: s.ic, ins: nd ? d / nd / meanSd(sc, iv)[1] : Infinity });
        }
      }
      if (opt.shrink && bb.ic > 0) { const c = cands.filter(x => x.ic >= IC_TOL * bb.ic).sort((a, b) => a.ins - b.ins || b.ic - a.ic)[0]; if (c) bb = { b: c.b, ic: c.ic }; }
      best.blend = bb.b; best.blendIC = bb.ic;
    }
  }
  const m = ridge(zRows(DS, sub, P, k), Float64Array.from(sub, i => tg.yr[i]), sub.length, p, best.lam);
  const pr = predict(DS, sub, P, m.w, m.b, k), [mmu, msd] = meanSd(pr, sub), [rmu, rsd] = meanSd(tg.rule, sub);
  // calibration: quantiles of the blended raw value → the same quantiles of the current app score (lists keep their size)
  const raw = [], base = [];
  for (const i of sub) { raw.push(best.blend * (pr[i] - mmu) / msd + (1 - best.blend) * (tg.rule[i] - rmu) / rsd); base.push(tg.base[i]); }
  raw.sort((a, b) => a - b); base.sort((a, b) => a - b);
  const Q = Array.from({ length: 41 }, (_, k) => k / 40), cx = Q.map(q => +quantile(raw, q).toFixed(5)), cy = Q.map(q => +quantile(base, q).toFixed(2));
  for (let k = 1; k < cx.length; k++) if (cx[k] < cx[k - 1]) cx[k] = cx[k - 1];
  for (let k = 1; k < cy.length; k++) if (cy[k] < cy[k - 1]) cy[k] = cy[k - 1];
  const r6 = x => +x.toFixed(6);
  const L = { features: P.map(c => c.k), weights: m.w.map(r6), intercept: r6(m.b), mu: P.map(c => r6(c.mu)), sd: P.map(c => r6(c.sd)), lo: P.map(c => r6(c.lo)), hi: P.map(c => r6(c.hi)),
    mmu: r6(mmu), msd: r6(msd), rmu: r6(rmu), rsd: r6(rsd), blend: best.blend, cal: { x: cx, y: cy }, lambda: best.lam };
  if (k > 1) L.smooth = k; // absent = single bar (backward compatible)
  return { L, P, diag: { lam: best.lam, innerIC: best.ic, blend: best.blend, blendIC: best.blendIC, nTrain: sub.length, nFeat: p } };
}
// score rows with an engine-format model — exactly E.linScore's math (same expression order). lag0 = 1 scores every row as of its
// previous bar (rule must then be the previous bar's rule score). Smoothed models (L.smooth = k) average the raw output over lags
// lag0 … lag0+k−1, like the engine over frames [F(i), F(i−1), …].
function scoreRows(DS, rows, L, rule, lag0 = 0) {
  const cols = L.features.map(k => DS.names.indexOf(k)), out = new Float32Array(DS.N).fill(NaN), k = E.linK(L), /* integer scores: Float32 is exact */ Xs = Array.from({ length: k }, (_, t) => xAt(DS, lag0 + t));
  for (const i of rows) {
    let acc = 0;
    for (let t = 0; t < k; t++) { const X = Xs[t].A, o = xOff(Xs[t], i, DS.NF); let s = L.intercept || 0; for (let q = 0; q < cols.length; q++) s += L.weights[q] * E.zFeat(L.features[q], cols[q] >= 0 ? X[o + cols[q]] : NaN, L.lo[q], L.hi[q], L.mu[q], L.sd[q]); acc += s; }
    const m = (acc / k - L.mmu) / L.msd, r = (rule[i] - L.rmu) / L.rsd, raw = L.blend * m + (1 - L.blend) * r;
    out[i] = Math.round(Math.max(0, Math.min(100, E.calMap(L.cal, raw))));
  }
  return out;
}
function parity(DS, L, rule, rows, lag0 = 0) { // engine E.linScore on reconstructed feature objects (frames for smoothed models) == research scoring
  const sc = scoreRows(DS, rows, L, rule, lag0), k = E.linK(L); let bad = 0;
  for (const i of rows) {
    const Fs = []; for (let t = 0; t < k; t++) Fs.push(frameObj(DS, i, lag0 + t));
    if (E.linScore(L, k === 1 ? Fs[0] : Fs, rule[i]) !== sc[i]) bad++;
  }
  return bad;
}

// thresholds from OOS bands of BOTH folds (BUY searched in 54–85, SELL in 20–46 so a HOLD band always remains): BUY = lowest cut where (score ≥ cut) and the band just above it beat the universe and are
// positive after costs in both folds; SELL = highest cut where (score < cut) lags the universe and loses money (or lags by > cost) in both
function pickThresholds(BF) {
  let buy = null, sell = null;
  for (let k = 0; k < CUTS.length; k++) {
    const c = CUTS[k]; if (c < 54) continue; const nx = CUTS[k + 1] || 101;
    if (BF.every(B => { const a = B.above(c), bd = B.band(c, nx); return a.n >= 100 && a.ac > 0 && a.ex > 0 && (bd.n < 50 || (bd.ex > 0 && bd.ac > 0)); })) { buy = c; break; }
  }
  for (let k = CUTS.length - 1; k >= 0; k--) {
    const c = CUTS[k]; if (c > 46) continue;
    if (BF.every(B => { const a = B.below(c); return a.n >= 100 && a.ex < 0 && (a.ac < 0 || a.ex < -COST); })) { sell = c; break; }
  }
  return { buy, sell };
}

// ---------------- report helpers ----------------
function evalAll(DS, sub, sc, tg, h, cost, liq) { return { ic: scoreIC(DS, sub, sc, tg.y, h), icRet: tg.retY ? scoreIC(DS, sub, sc, tg.retY, h) : null, p: portStats(DS, sub, sc, tg.T, cost, liq) }; }
function line(name, ev) {
  const P = ev.p;
  return `${pad(name, 22)} IC ${f3(ev.ic.ic)} (t ${lpad(ok(ev.ic.tAdj) ? ev.ic.tAdj.toFixed(1) : 'n/a', 5)}, ${pc(ev.ic.pos)} days>0)  top10% ${f2(P.top.ret)}% → after cost ${f2(P.top.ac)}%  hit ${pc(P.top.hit)}  trade ${f2(P.top.trade)}%  vs universe ${f2(P.top.ex)}  | bottom10% ${f2(P.bot.ret)}%  | buy-top-10 ${f2(P.t10.ac)}% after cost, beat universe ${pc(P.t10.beat)} of days`;
}

// ---------------- main ----------------
// io = { env, now (Date), getBars(sym) → D | null (sym: NSE symbol or '^NSEI'), getDeliv?(sym) → {t, c} | null, prefetch (bool: fetch concurrently first),
//        universe() → {syms, cat: {sym: [cap, sector]}, src, imap (industry_map.json object)}, readModel() → obj, writeModel(obj, txt), writeReport(txt),
//        ckpt? {get(key), put(key, val), clear()} (resume after the phone kills us), shouldStop?() → bool, progress?(f, text), yield?() → Promise, quiet }
// → { model, report, stopped }
const memlog = t => { try { const m = process.memoryUsage(); console.error(`MEM ${t}: rss ${(m.rss / 1e6).toFixed(0)} · heap ${(m.heapUsed / 1e6).toFixed(0)} · arrayBuffers ${(m.arrayBuffers / 1e6).toFixed(0)} MB · ${((Date.now() - T0) / 1e3).toFixed(0)} s`); } catch (e) {} };
const stopErr = () => { const e = new Error('stopped'); e.stopped = true; return e; };
async function run(io) {
  configure(io.env || {}); T0 = Date.now(); NOW = io.now ? new Date(io.now) : new Date(); LOG = []; STAB = []; QUIET = !!io.quiet;
  const ck = io.ckpt || null, prog = (f, t) => { if (io.progress) io.progress(f, t); }, stage = async (f, t) => { prog(f, t); if (ENV.RESEARCH_MEMLOG) memlog(t); if (io.yield) await io.yield(); if (io.shouldStop && io.shouldStop()) throw stopErr(); };
  try { return await runInner(io, ck, prog, stage); } catch (e) { if (e && e.stopped) return { stopped: true, report: LOG.join('\n') }; throw e; }
}
async function runInner(io, ck, prog, stage) {
  let model = (await io.readModel()) || {};
  E.setModel(Object.assign({}, model, { v: model.v || 1 })); // champion factor weights + setup stats, exactly what the app runs
  log(`DayTrader Desk — stock research report · ${NOW.toISOString().slice(0, 16)}Z · model.json v${model.v || 0}`);
  log(`Honest-numbers note: everything below is a BACKTEST on historical daily bars (walk-forward, out-of-sample where marked), not live results.`);
  const U0 = await io.universe();
  // checkpoint signature: same settings + same champion model + same universe → resume; data is cut at the first attempt's last Nifty bar
  const sig = JSON.stringify([STEP, BSTEP, COST, BCOST, [...SCOPE], BASE, FORCE, MIN_IC_GAIN, MIN_T, VARIANTS.map(v => v.name), [...VHZ], CONV_MIN_N, model.v || 0, U0.syms.length, U0.syms.slice(0, 5), ENV.ENS_K || '', ENV.GBT_TREES || '', ENV.ENS_HZ || '']);
  let meta = ck ? await ck.get('meta') : null; if (meta && meta.sig !== sig) { await ck.clear(); meta = null; }
  if (meta) log(`Resuming from checkpoint (data as of ${new Date(meta.asOf * 1000).toISOString().slice(0, 10)}; stages done: ${(meta.done || []).join(', ') || 'none'})`);
  const C = await collect(io, U0, meta ? meta.asOf : null);
  if (ck && !meta) { meta = { sig, asOf: C.asOf, done: [] }; await ck.put('meta', meta); }
  const markDone = async k => { if (ck) { meta.done.push(k); await ck.put('meta', meta); } };
  log(`Universe: ${C.src} · ${C.stocks.length}/${C.want} stocks used (${C.skipped} skipped: <400 bars or fetch failed${C.budgetHit ? '; time budget hit — rest skipped' : ''}) · Nifty ${C.idxOk ? 'ok' : 'UNAVAILABLE (mkt features empty)'}`);
  log(`Rows: ${C.H.N} stock-days (every ${STEP} trading days) · ${C.B.N} BTST stock-days (every ${BSTEP}) · ${C.H.nFr} feature frames · collection ${((Date.now() - T0) / 1000).toFixed(0)}s`);
  const dlvMo = C.dlvStocks ? C.dlvDays / C.dlvStocks / 21 : 0;
  if (C.dlvStocks && dlvMo >= DLV_MIN_MONTHS) SCOPE.add('dlv');
  log(`Delivery % (NSE bhavcopy, LDB DELIV:<SYM>): ${C.dlvStocks ? `${C.dlvStocks} stocks, ${dlvMo.toFixed(1)} months on average` : 'no history yet'} → ${SCOPE.has('dlv') ? 'delivery features ON (scope dlv)' : `OFF until ≥ ${DLV_MIN_MONTHS} months accumulate`}`);
  log(`Costs: ${COST}% round trip (multi-day) · ${BCOST}% BTST · baseline = ${BASE === 'app' ? 'current app horizon score (learned model where model.json has one, else the rule score; E.hzRating\'s regime/news/backtest nudges excluded)' : 'rule score'} · adoptable scopes: ${[...SCOPE].join(', ')}`);
  if (C.H.N < 2000) { log('Not enough rows for research — nothing written.'); return finish(io, model, {}, null, C); }
  await stage(0.3, 'dataset');
  const DS = dataset(C.H, C.stocks); C.H.FS = null;
  addXS(DS, C.stocks); DS.XR = dayRanks(DS, DS.X, DS.NF);
  addSnapshots(DS, C.stocks, E.industryIndex(U0.imap));
  const days = [...new Set(DS.day)], nd = days.length, dayAt = q => days[Math.min(nd - 1, Math.floor(nd * q))];
  const half = C.stocks.map(s => { let hsh = 0; for (const ch of s.sym) hsh = (hsh * 31 + ch.charCodeAt(0)) >>> 0; return hsh % 2; });
  const liqJ = DS.names.indexOf('turn'), liq = i => DS.X[i * DS.NF + liqJ] >= LIQ;
  const s1 = dayAt(0.6), s2 = dayAt(0.8);
  const fmtDay = g => { const d = C.grid[g]; return d != null ? new Date(d * 86400e3).toISOString().slice(0, 10) : '?'; };
  log(`Folds (embargo = horizon): F1 train < ${fmtDay(s1)} → test ≥ ${fmtDay(s1)} · F2 train < ${fmtDay(s2)} → test ≥ ${fmtDay(s2)} · stock split: F1 years, train on one half of the stocks, test on the other half`);

  const adopted = {}, newLin = {}, newTh = {}, summary = {}, CV = {}; // CV: per-horizon inputs of the CONVICTION section
  log(`Stability variants for ${[...VHZ].join(', ') || '(none)'}: ${VARIANTS.map(v => v.name).join(', ')} · previous bars recorded per row: ${C.NLAG}`);
  const featRows = []; // per feature IC summary
  for (const hz of HZS) {
    const h = HZ[hz], hi = HZS.indexOf(hz);
    const T = { ret: colOfDS(DS.Y, 16, hi * 4), atr: colOfDS(DS.Y, 16, hi * 4 + 1), hit: colOfDS(DS.Y, 16, hi * 4 + 2), trade: colOfDS(DS.Y, 16, hi * 4 + 3) };
    T.hit = T.hit.map((x, i) => ok(T.ret[i]) ? x : NaN);
    const tg = { y: T.atr, yr: dayRank(DS, T.atr), retY: T.ret, T, rule: colOfDS(DS.RULE, 4, hi), base: colOfDS(DS.BASE, 4, hi), exclude: new Set(),
      rule1: colOfDS(DS.RULE1, 4, hi), base1: colOfDS(DS.BASE1, 4, hi) };
    const all = rangeIdx(DS, i => ok(T.atr[i]));
    const F1tr = all.filter(i => DS.day[i] < s1 - h), F1te = all.filter(i => DS.day[i] >= s1), F2tr = all.filter(i => DS.day[i] < s2 - h), F2te = all.filter(i => DS.day[i] >= s2);
    const F3tr = F1tr.filter(i => half[DS.stock[i]] === 0), F3te = F1te.filter(i => half[DS.stock[i]] === 1);
    CV[hz] = { h, T, rule: tg.rule, base: tg.base, all, folds: { F1: [F1tr, F1te], F2: [F2tr, F2te] }, adopted: false };
    // checkpoint: a finished horizon is restored (report lines, models, decisions) instead of re-fitted
    const ckKey = 'hz:' + hz, saved = ck && meta.done.includes(ckKey) ? await ck.get(ckKey) : null;
    if (saved) {
      saved.log.forEach(x => log(x)); STAB.push(...saved.stab); if (saved.summary) summary[hz] = saved.summary; if (saved.lin) { newLin[hz] = saved.lin; adopted[hz] = true; } if (saved.th) newTh[hz] = saved.th;
      for (const [k, v] of Object.entries(saved.feat)) { const j = DS.names.indexOf(k); if (j < 0) continue; const fr = featRows[j] = featRows[j] || { k, scope: E.featScope(k), hz: {} }; fr.hz[hz] = v; }
      Object.assign(CV[hz], saved.cv, { tg }); continue;
    }
    await stage(0.32 + 0.3 * hi / 4, 'fit ' + hz);
    const L0n = LOG.length, S0n = STAB.length;
    do { // (one pass; `continue` below = done with this horizon)
    log(`\n==================== ${hz.toUpperCase()} · ${h} trading days · ${all.length} rows ====================`);
    // feature IC table rows (full sample + fold stability)
    for (let j = 0; j < DS.NF; j++) {
      const a = featIC(DS, all, j, tg.yr, h), b = featIC(DS, F1tr, j, tg.yr, h), c = featIC(DS, F1te, j, tg.yr, h), d = featIC(DS, F2te, j, tg.yr, h);
      const fr = featRows[j] = featRows[j] || { k: DS.names[j], scope: E.featScope(DS.names[j]), hz: {} };
      fr.hz[hz] = { ic: a.ic, t: a.tAdj, stable: [b.ic, c.ic, d.ic].every(ok) && Math.sign(b.ic) === Math.sign(c.ic) && Math.sign(c.ic) === Math.sign(d.ic) };
    }
    // folds — every variant (only `base` outside VARIANT_HZ); the baselines' fold evaluations are shared
    const folds = [['F1', F1tr, F1te], ['F2', F2tr, F2te], ['stock-split', F3tr, F3te]], VS = VHZ.has(hz) ? VARIANTS : VARIANTS.slice(0, 1), RV = {}, FE = {};
    const champLearned = BASE === 'app' && Object.keys(E.MODEL.lin || {}).includes(hz);
    for (const v of VS) {
      const R = RV[v.name] = {};
      if (v.name !== 'base') log(`\n-- variant ${v.name}: ${v.d} --`);
      for (const [nm, tr, te] of folds) {
        if (tr.length < 500 || te.length < 200) { if (v.name === 'base') log(`${nm}: not enough rows (train ${tr.length}, test ${te.length})`); continue; }
        const fit = fitModel(DS, tr, tg, h, { k: v.k, excl: v.excl, shrink: v.shrink }); if (!fit) { log(`${nm} [${v.name}]: no usable features`); continue; }
        const fe = FE[nm] = FE[nm] || { eb: evalAll(DS, te, tg.base, tg, h, COST, liq), er: champLearned || VHZ.has(hz) ? evalAll(DS, te, tg.rule, tg, h, COST, liq) : null,
          Bb: bands(DS, te, tg.base, T, COST), stR: stab(te, tg.rule, tg.rule1), stB: stab(te, tg.base, tg.base1) };
        const sc = scoreRows(DS, te, fit.L, tg.rule), sc1 = scoreRows(DS, te, fit.L, tg.rule1, 1);
        const em = evalAll(DS, te, sc, tg, h, COST, liq);
        R[nm] = { fit, sc, te, em, eb: fe.eb, er: fe.er, st: stab(te, sc, sc1), B: bands(DS, te, sc, T, COST), Bb: fe.Bb, stR: fe.stR, stB: fe.stB };
        if (v.name === 'base') {
          log(`\n${nm}: train ${tr.length} rows → test ${te.length} rows · ${fit.diag.nFeat} features · lambda ${fit.diag.lam} · blend model/rule ${fit.diag.blend}/${(1 - fit.diag.blend).toFixed(2)} (inner IC ${f3(fit.diag.innerIC)})`);
          log('  ' + line('model (OOS)', R[nm].em)); log('  ' + line('current app score', fe.eb)); if (fe.er) log('  ' + line('rule score only', fe.er));
        } else log('  ' + line(`${nm} ${fit.diag.nFeat}f b${fit.diag.blend}`, em));
      }
    }
    let R = RV.base;
    if (!R.F1 || !R.F2) { log(`${hz}: folds incomplete — not adopted.`); summary[hz] = { adopted: false, reason: 'folds incomplete' }; continue; }
    let pass, vPick = VARIANTS[0];
    if (!VHZ.has(hz)) {
      const gate = ['F1', 'F2'].map(f => ({ f, ic: R[f].em.ic.ic > R[f].eb.ic.ic + MIN_IC_GAIN && R[f].em.ic.ic > 0, top: R[f].em.p.top.ac > R[f].eb.p.top.ac }));
      const sig = R.F1.em.ic.tAdj >= MIN_T; pass = gate.every(g => g.ic && g.top) && sig;
      log(`\nGATE ${hz}: ${gate.map(g => `${g.f} IC ${g.ic ? 'beats' : 'does NOT beat'} baseline, top-decile after cost ${g.top ? 'beats' : 'does NOT beat'}`).join(' · ')} · F1 OOS t ${ok(R.F1.em.ic.tAdj) ? R.F1.em.ic.tAdj.toFixed(1) : 'n/a'} ${sig ? '≥' : '<'} ${MIN_T} → ${pass ? 'PASS' : 'FAIL'}${!pass && FORCE ? ' (RESEARCH_FORCE: writing anyway — testing only)' : ''}`);
    } else {
      // stability selection: eligible = beats the RULE score in both folds (IC + MIN_IC_GAIN, top decile after cost; F1 t ≥ MIN_T) and is
      // not materially worse than the base variant (IC ≥ IC_TOL × base, top decile ≥ base − TOP_TOL) → the most stable eligible one
      const ref = RV.base, el = {}; let parBad = 0, parN = 0;
      for (const v of VS) {
        const Rv = RV[v.name], why = [];
        if (!Rv.F1 || !Rv.F2) why.push('folds incomplete');
        else {
          for (const f of ['F1', 'F2']) {
            const m = Rv[f].em, r = Rv[f].er, b = ref[f].em;
            if (!(m.ic.ic > r.ic.ic + MIN_IC_GAIN && m.ic.ic > 0)) why.push(`${f} IC ≤ rule`);
            if (!(m.p.top.ac > r.p.top.ac)) why.push(`${f} top ≤ rule`);
            if (!(m.ic.ic >= b.ic.ic - Math.abs(b.ic.ic) * (1 - IC_TOL))) why.push(`${f} IC < ${IC_TOL}×base`);
            if (!(m.p.top.ac >= b.p.top.ac - TOP_TOL)) why.push(`${f} top < base−${TOP_TOL}`);
          }
          if (!(Rv.F1.em.ic.tAdj >= MIN_T)) why.push(`F1 t < ${MIN_T}`);
          // HARD stability cap: users must never see a rating jump ~20 points from one day to the next. A jumpier variant is never
          // adopted, whatever its edge; if nothing passes, the current (smoothed) champion stays.
          for (const f of ['F1', 'F2']) if (!(Rv[f].st && Rv[f].st.p90 <= STAB_P90_MAX)) why.push(`${f} p90 |Δ| ${Rv[f].st ? Rv[f].st.p90.toFixed(0) : '?'} > ${STAB_P90_MAX}`);
          // engine parity on the smoothed path too: this variant's F2 model, scored at bar n and at bar n−1
          const smp = Rv.F2.te.filter((_, q) => q % Math.max(1, Math.floor(Rv.F2.te.length / 150)) === 0), bad = parity(DS, Rv.F2.fit.L, tg.rule, smp) + parity(DS, Rv.F2.fit.L, tg.rule1, smp, 1);
          parBad += bad; parN += 2 * smp.length; if (bad) why.push(`PARITY ${bad} MISMATCHES`);
        }
        el[v.name] = { ok: !why.length, why, ins: Rv.F1 && Rv.F2 ? (Rv.F1.st.mean + Rv.F2.st.mean) / 2 : Infinity, minIC: Rv.F1 && Rv.F2 ? Math.min(Rv.F1.em.ic.ic, Rv.F2.em.ic.ic) : -Infinity };
      }
      const okV = VS.filter(v => el[v.name].ok).sort((a, b) => (Math.abs(el[a.name].ins - el[b.name].ins) < 0.05 ? el[b.name].minIC - el[a.name].minIC : el[a.name].ins - el[b.name].ins));
      pass = okV.length > 0; if (pass) { vPick = okV[0]; R = RV[vPick.name]; }
      else if (FORCE && ENV.RESEARCH_FORCE_VARIANT && RV[ENV.RESEARCH_FORCE_VARIANT] && RV[ENV.RESEARCH_FORCE_VARIANT].F2) { vPick = VS.find(v => v.name === ENV.RESEARCH_FORCE_VARIANT); R = RV[vPick.name]; } // testing only
      // STABILITY table (report section + per-horizon copy)
      const sl = x => x ? `${lpad(x.mean.toFixed(1), 5)} ${lpad(x.med.toFixed(0), 3)} ${lpad(x.p90.toFixed(0), 3)} ${lpad(pc(x.gt10), 4)}` : lpad('n/a', 20);
      const S = [`STABILITY ${hz} — |score(bar n) − score(bar n−1)|, same stock, OOS test rows (= the drop-last-bar test): mean med p90 %>10pts · F1 test | F2 test · OOS IC and top-decile after cost F1 / F2`,
        `   ${pad('variant', 11)} ${pad('k', 2)} ${pad('F1: mean med p90 >10', 21)} | ${pad('F2: mean med p90 >10', 21)} | ${pad('IC F1 / F2', 16)} | ${pad('top10% a.c. F1 / F2', 19)} | verdict`,
        `   ${pad('rule score', 11)} ${pad('-', 2)} ${sl(ref.F1.stR)} | ${sl(ref.F2.stR)} | ${f3(ref.F1.er.ic.ic)} / ${f3(ref.F2.er.ic.ic)} | ${f2(ref.F1.er.p.top.ac)}% / ${f2(ref.F2.er.p.top.ac)}% | reference`,
        `   ${pad('current app', 11)} ${pad(String(E.linK((E.MODEL.lin || {})[hz])), 2)} ${sl(ref.F1.stB)} | ${sl(ref.F2.stB)} | ${f3(ref.F1.eb.ic.ic)} / ${f3(ref.F2.eb.ic.ic)} | ${f2(ref.F1.eb.p.top.ac)}% / ${f2(ref.F2.eb.p.top.ac)}% | ${champLearned ? 'learned champion: fitted on ALL rows last run, so in-sample on these test years — shown, not gated on' : 'baseline = rule'}`];
      for (const v of VS) {
        const Rv = RV[v.name], e = el[v.name]; if (!Rv.F1 || !Rv.F2) { S.push(`   ${pad(v.name, 11)} folds incomplete`); continue; }
        S.push(`   ${pad(v.name, 11)} ${pad(String(v.k), 2)} ${sl(Rv.F1.st)} | ${sl(Rv.F2.st)} | ${f3(Rv.F1.em.ic.ic)} / ${f3(Rv.F2.em.ic.ic)} | ${f2(Rv.F1.em.p.top.ac)}% / ${f2(Rv.F2.em.p.top.ac)}% | ${v === vPick && pass ? 'ADOPT' : e.ok ? 'eligible' : 'no: ' + e.why.join(', ')}`);
      }
      S.push(`   tolerance: IC ≥ ${IC_TOL}× base and top-decile after cost ≥ base − ${TOP_TOL}%-pts in both folds, and beat the rule score in both folds (F1 t ≥ ${MIN_T}); pick = lowest mean day-over-day change (F1+F2)`);
      S.push(`   engine parity (E.linScore vs research, every variant's F2 model, bar n and bar n−1): ${parN} rows, ${parBad ? parBad + ' MISMATCHES' : 'all match'}`);
      S.push(`   → ${pass ? `${vPick.name} (${vPick.d})` : 'no variant qualifies — keep current'}`);
      S.forEach(x => log(x)); STAB.push('', ...S);
      summary[hz + '_el'] = el;
      log(`\nGATE ${hz}: ${pass ? `PASS with variant ${vPick.name}` : 'FAIL (no variant beats the rule score in both folds within tolerance)'}${!pass && FORCE ? ' (RESEARCH_FORCE: writing anyway — testing only)' : ''}`);
    }
    // production model: refit on all rows with features selected in both folds (fallback: F2's)
    const s1f = new Set(R.F1.fit.L.features), both = R.F2.fit.L.features.filter(k => s1f.has(k));
    const cols = (both.length >= 3 ? both : R.F2.fit.L.features).map(k => DS.names.indexOf(k));
    const prod = fitModel(DS, all, tg, h, { cols, k: vPick.k });
    prod.L.blend = R.F2.fit.L.blend; // blend from the inner validation of the most recent fold; refit cal with it
    { const pr = predict(DS, all, prod.P, prod.L.weights, prod.L.intercept, vPick.k), raw = [], base = []; for (const i of all) { raw.push(prod.L.blend * (pr[i] - prod.L.mmu) / prod.L.msd + (1 - prod.L.blend) * (tg.rule[i] - prod.L.rmu) / prod.L.rsd); base.push(tg.base[i]); }
      raw.sort((a, b) => a - b); base.sort((a, b) => a - b); const Q = Array.from({ length: 41 }, (_, k) => k / 40); prod.L.cal = { x: Q.map(q => +quantile(raw, q).toFixed(5)), y: Q.map(q => +quantile(base, q).toFixed(2)) };
      for (let k = 1; k < 41; k++) { if (prod.L.cal.x[k] < prod.L.cal.x[k - 1]) prod.L.cal.x[k] = prod.L.cal.x[k - 1]; if (prod.L.cal.y[k] < prod.L.cal.y[k - 1]) prod.L.cal.y[k] = prod.L.cal.y[k - 1]; } }
    log(`\nProduction weights (${hz}${VHZ.has(hz) ? ` · variant ${vPick.name}${vPick.k > 1 ? `, score = mean over ${vPick.k} bars` : ''}` : ''}${pass ? '' : ', NOT adopted'}; refit on all rows; effect of +1 sd of the feature on the model, in model sd; + = bullish):`);
    prod.L.features.map((k, q) => [k, prod.L.weights[q] / prod.L.msd]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).forEach(([k, w]) => log(`   ${f3(w)}  ${pad(k, 44)} ${E.featScope(k) === 'stock' ? '' : '[' + E.featScope(k) + ']'} ${(E.FEATS.find(q => q.k === k) || {}).lbl || ''}`));
    log(`   intercept ${f3(prod.L.intercept)} · blend ${prod.L.blend} model / ${(1 - prod.L.blend).toFixed(2)} rule score · lambda ${prod.L.lambda}`);
    // bands → thresholds (on each fold's own OOS model scores; the score scale is the same calibrated 0–100 scale)
    log(`\nOOS score bands (${hz}) — F1 test | F2 test: n, avg ${h}d return after ${COST}% cost, excess vs universe, hit T1 first`);
    for (let k = 0; k < R.F1.B.B.length; k++) {
      const a = R.F1.B.B[k], b = R.F2.B.B[k]; if (!a.n && !b.n) continue;
      const s = x => x.n ? `${lpad(x.n, 6)} ${f2(x.r / x.n - COST)}% ${f2(x.ex / x.n)} ${x.hn ? pc(x.h / x.hn) : 'n/a'}` : lpad('-', 6) + '                     ';
      log(`   ${lpad(a.lo, 3)}–${pad(a.hi - 1, 3)} ${s(a)} | ${s(b)}`);
    }
    const th = pickThresholds([R.F1.B, R.F2.B]), thB = pickThresholds([R.F1.Bb, R.F2.Bb]);
    log(`Recommended cut-offs (${hz}, model score): BUY ≥ ${th.buy == null ? 'none qualifies (no band was positive after costs AND beat the universe in both folds)' : th.buy} · SELL ≤ ${th.sell == null ? 'none qualifies' : th.sell}   [same rule on the current score: BUY ≥ ${thB.buy == null ? 'none' : thB.buy}, SELL ≤ ${thB.sell == null ? 'none' : thB.sell}; app uses 58/42]`);
    const cur = bands(DS, F1te, tg.base, T, COST).above(58), cur2 = bands(DS, F2te, tg.base, T, COST).above(58);
    log(`What "BUY" means today (current horizon score ≥ 58, before the app's regime/news/backtest nudges): F1 n=${cur.n} ${f2(cur.ac)}% after cost, ${f2(cur.ex)} vs universe, hit ${pc(cur.hit)} | F2 n=${cur2.n} ${f2(cur2.ac)}%, ${f2(cur2.ex)}, hit ${pc(cur2.hit)}`);
    // regime split of the model's top decile (F1 test)
    const mj = DS.names.indexOf('mkt200');
    if (mj >= 0) { const up = R.F1.te.filter(i => DS.X[i * DS.NF + mj] === 1), dn = R.F1.te.filter(i => DS.X[i * DS.NF + mj] === 0);
      const a = portStats(DS, up, R.F1.sc, T, COST, liq), b = portStats(DS, dn, R.F1.sc, T, COST, liq);
      log(`Regime (F1 test, model top decile after cost): Nifty above 200 EMA ${f2(a.top.ac)}% (${a.top.days} days, universe ${f2(a.all.ac)}%) · below ${f2(b.top.ac)}% (${b.top.days} days, universe ${f2(b.all.ac)}%)`); }
    // engine parity: the app's E.linScore gives the same number research measured
    const sample = all.filter((_, k) => k % Math.max(1, Math.floor(all.length / 300)) === 0), bad = parity(DS, prod.L, tg.rule, sample) + parity(DS, prod.L, tg.rule1, sample, 1);
    log(`Engine parity check (E.linScore vs research scoring, ${sample.length} rows at bar n + ${sample.length} at bar n−1${E.linK(prod.L) > 1 ? `, ${E.linK(prod.L)}-bar smoothing` : ''}): ${bad ? bad + ' MISMATCHES' : 'all match'}`);
    const stP = stab(all, scoreRows(DS, all, prod.L, tg.rule), scoreRows(DS, all, prod.L, tg.rule1, 1));
    { // inputs of the ALGORITHMS section (tools/ensemble.js): targets, the fold ridges that stand for algorithm B (the adopted variant; if
      // nothing is adopted but the app runs a smoothed champion, the variant with the champion's smoothing), and the refit ridge
      let RB = R, vB = vPick;
      if (VHZ.has(hz) && !pass && champLearned) { const kc = E.linK(E.MODEL.lin[hz]), vm = VS.find(v => v.k === kc && !v.excl && !v.shrink); if (vm && RV[vm.name] && RV[vm.name].F1 && RV[vm.name].F2) { RB = RV[vm.name]; vB = vm; } }
      Object.assign(CV[hz], { tg, foldL: { F1: RB.F1.fit.L, F2: RB.F2.fit.L }, bOpt: { k: vB.k, excl: vB.excl, shrink: vB.shrink }, prodAny: bad ? null : prod.L });
    }
    if (VHZ.has(hz)) STAB.push(`   production model (${vPick.name}, refit on all rows — in-sample): day-over-day mean ${stP.mean.toFixed(1)} · median ${stP.med.toFixed(0)} · p90 ${stP.p90.toFixed(0)} · max ${stP.max.toFixed(0)} · >10pts ${pc(stP.gt10)} · parity ${bad ? bad + ' MISMATCHES' : 'all match'}`);
    const oos = k => ({ ic: +R[k].em.ic.ic.toFixed(4), icBase: +R[k].eb.ic.ic.toFixed(4), top: +R[k].em.p.top.ac.toFixed(3), topBase: +R[k].eb.p.top.ac.toFixed(3), hit: +(R[k].em.p.top.hit || 0).toFixed(3), t10: +(R[k].em.p.t10.ac || 0).toFixed(3) });
    const el = summary[hz + '_el']; delete summary[hz + '_el'];
    const st2 = x => ({ mean: +x.mean.toFixed(2), p90: +x.p90.toFixed(1) });
    summary[hz] = { adopted: pass, oos: { f1: oos('F1'), f2: oos('F2'), stock: R['stock-split'] ? oos('stock-split') : null }, thresholds: th };
    if (VHZ.has(hz)) Object.assign(summary[hz], { variant: vPick.name, smooth: vPick.k, stab: { f1: st2(R.F1.st), f2: st2(R.F2.st), baseF1: st2(RV.base.F1.st), baseF2: st2(RV.base.F2.st), ruleF1: st2(R.F1.stR), prod: st2(stP) },
      why: pass ? `most stable of ${Object.values(el).filter(e => e.ok).length} eligible variant(s)` : 'none eligible: ' + Object.entries(el).map(([k, e]) => `${k} (${e.why.join(', ')})`).join('; ') });
    if ((pass || FORCE) && !bad) {
      const L = Object.assign(prod.L, { scope: [...new Set(prod.L.features.map(E.featScope))], target: `${h}d forward return in ATRs (per-day rank)`, days: h, date: NOW.toISOString().slice(0, 10),
        calib: calibBins(DS, F1te, R.F1.sc, T), oos: summary[hz].oos });
      newLin[hz] = L; adopted[hz] = true; Object.assign(CV[hz], { adopted: true, L: { F1: R.F1.fit.L, F2: R.F2.fit.L }, prodL: L });
      if (th.buy != null && th.sell != null && th.buy > th.sell + 4) newTh[hz] = { buy: th.buy, sell: th.sell, sbuy: Math.min(95, Math.max(th.buy + 8, CUTS.find(c => c >= th.buy + 8) || th.buy + 10)), ssell: Math.max(5, th.sell - 10) };
    }
    } while (false);
    if (ck) {
      const cvS = {}; for (const k of ['adopted', 'L', 'prodL', 'foldL', 'bOpt', 'prodAny']) if (CV[hz][k] !== undefined) cvS[k] = CV[hz][k];
      const feat = {}; featRows.forEach(fr => { if (fr && fr.hz[hz]) feat[fr.k] = fr.hz[hz]; });
      await ck.put(ckKey, { log: LOG.slice(L0n), stab: STAB.slice(S0n), summary: summary[hz] || null, lin: newLin[hz] || null, th: newTh[hz] || null, feat, cv: cvS }); await markDone(ckKey);
    }
  }
  // ---------------- feature table ----------------
  log(`\n==================== FEATURE RANK-IC (full sample; vs per-day rank of forward ATR return) ====================`);
  log(`${pad('feature', 46)} ${HZS.map(h => lpad(h, 16)).join('')}   (✓ = same sign in F1-train, F1-test, F2-test; t overlap-adjusted)`);
  for (const fr of featRows.filter(Boolean)) log(`${pad(fr.k.slice(0, 44) + (fr.scope === 'stock' ? '' : ' [' + fr.scope + ']'), 46)} ${HZS.map(h => { const x = fr.hz[h]; return x ? lpad(`${f3(x.ic)} ${ok(x.t) ? x.t.toFixed(1) : ''}${x.stable ? '✓' : ' '}`, 16) : lpad('', 16); }).join('')}`);

  // ---------------- ALGORITHMS (multi-algorithm ensemble, tools/ensemble.js) ----------------
  const ensR = await ENS.run(DS, CV, { H: { timeSplit, fitModel, scoreIC, evalAll, stab, scoreRows, xAt, xOff, xsOf, frameObj, calibBins, portStats }, log, HZS, COST, MIN_IC_GAIN, MIN_T, STAB_P90_MAX, liq, SCOPE, newLin, newTh, NOW,
    champLin: BASE === 'app' ? (E.MODEL.lin || {}) : {}, ck, meta, markDone, stage, setLog: () => LOG.length, logSince: n => LOG.slice(n) });
  // ---------------- VETOES (disqualifiers) ----------------
  await stage(0.9, 'vetoes + conviction');
  const vet = vetoes(DS, CV, liq);
  // ---------------- CONVICTION ----------------
  const conv = conviction(DS, CV, C, ensR.conv);
  // ---------------- BTST ----------------
  await stage(0.94, 'btst');
  const btst = runBtst(C, liq);
  return finish(io, model, { newLin, newTh, adopted, summary, conv, ensR, vet }, btst, C);
}

// ---------------- CONVICTION (🎯 high-conviction filter; see header §9) ----------------
// Per daily horizon: a small PRE-DECLARED grid of selection rules (the horizon's app score ≥ BUY 58 / top 10 / 5 / 2 % cut, plus at most two
// of: neighbour-horizon agreement, trend stack, Nifty > 200 EMA, liquidity, not overextended) is searched on the TRAIN part of each fold
// only (objective: lower 95% bound of the T1-before-stop hit rate, subject to n ≥ CONV_MIN_N de-duplicated signals and a positive
// after-cost trade return), then the picked rule is measured on that fold's TEST part. One signal per stock per holding period.
const NB = { swing: ['short'], short: ['swing', 'medium'], medium: ['short', 'long'], long: ['medium'] };
const AGREE_MIN = 58, BUY_MIN = 58, CONV_PCTS = [10, 5, 2], CONV_MIN_TEST = 30, Z95 = 1.96;
const CONV_FAMS = [ // one option per family, at most two families (+ the score condition = at most 3 conditions)
  [{ agree: true }],
  [{ trend: 'stack' }, { trend: 'stack20' }],
  [{ regime: true }],
  [{ minTurnover: 1e8 }, { minTurnover: 5e8 }],
  [{ maxAtrE20: 3, maxRsi: 75 }],
];
const CONV_AGREE_FRAC = [0.5, 0.65]; // share of the scored algorithms at/above their own BUY cut (mandatory where agree counts exist)
const CONV_RS = [{ minRs: 80 }, { minRs: 90 }], CONV_HI = [{ nearHi: 0.9 }];
// research's own evaluation of a rule on one row. v = {s: {hz: app score}, c (close = row price), e20, e50, e200, atr, rsi, turn (₹ 20d avg), mkt (Nifty > 200 EMA: 1/0/NaN)}
function convRowOk(sp, hz, v) {
  if (!(v.s[hz] >= sp.score)) return false;
  if (sp.agree && !sp.agree.every(nb => v.s[nb] >= sp.agreeMin)) return false;
  if (sp.trend && !(v.c > v.e50 && v.e50 > v.e200 && (sp.trend !== 'stack20' || v.e20 > v.e50))) return false;
  if (sp.regime && v.mkt !== 1) return false;
  if (sp.minAgree != null && !(v.ag && v.ag[hz] >= sp.minAgree)) return false;
  if (sp.minAgreeFrac != null && !(v.ag && v.agOf && v.agOf[hz] > 0 && v.ag[hz] / v.agOf[hz] >= sp.minAgreeFrac - 1e-9)) return false;
  if (sp.noVeto && !vetoRowOk(v)) return false;
  if (sp.minRs != null && !(v.P >= sp.minRs)) return false;
  if (sp.nearHi != null && !(v.c >= sp.nearHi * v.hi52)) return false;
  if (sp.minTurnover != null && !(v.turn >= sp.minTurnover)) return false;
  if (sp.maxAtrE20 != null && !(Math.abs(v.c - v.e20) <= sp.maxAtrE20 * v.atr)) return false;
  if (sp.maxRsi != null && !(v.rsi < sp.maxRsi)) return false;
  return true;
}
// no price-based disqualifier (E.VETO_DEFS: downtrend, illiquid, extreme volatility, lottery spike, overextended) — v uses the same field names
function vetoRowOk(v) { for (const d of Object.values(E.VETO_DEFS)) if (d.f(v)) return false; return true; }
// the grid for one horizon; cuts = [{cut, pct}] (pct null = plain BUY ≥ 58)
// Round 5 (lead / PRO_SURVEY B5): 🎯 = ALL disqualifiers pass + the algorithms agree + regime on. Where the ALGORITHMS section produced
// agreement counts (hasAgree), every rule carries noVeto + regime (if Nifty is available) + minAgreeFrac ∈ CONV_AGREE_FRAC, plus the score
// cut and at most ONE optional family (neighbour agreement, trend, liquidity, not stretched, RS rating ≥ 80/90, within 10% of the 52-week high).
// Without agreement counts (ensemble skipped) the old grid (≤ 2 families) is used. An empty list (OFF) is allowed.
function convGrid(hz, cuts, hasMkt = true, hasAgree = false) {
  const out = [];
  if (hasAgree) {
    const fams = [...CONV_FAMS.filter(f => !f[0].regime), CONV_RS, CONV_HI], opts = [null, ...fams.flat()];
    for (const c of cuts) for (const fr of CONV_AGREE_FRAC) for (const o of opts) {
      const sp = Object.assign({ score: c.cut, pct: c.pct, noVeto: true, minAgreeFrac: fr }, hasMkt ? { regime: true } : {}, o || {});
      if (sp.agree) { sp.agree = NB[hz].slice(); sp.agreeMin = AGREE_MIN; } out.push(sp);
    }
    return out;
  }
  const fams = CONV_FAMS.filter(f => hasMkt || !f[0].regime), combos = [];
  const rec = (k, ch) => { combos.push(ch); if (ch.length === 2) return; for (let f = k; f < fams.length; f++) for (const o of fams[f]) rec(f + 1, [...ch, o]); };
  rec(0, []);
  for (const c of cuts) for (const ch of combos) { const sp = Object.assign({ score: c.cut, pct: c.pct }, ...ch); if (sp.agree) { sp.agree = NB[hz].slice(); sp.agreeMin = AGREE_MIN; } out.push(sp); }
  return out;
}
const convKey = sp => [sp.pct || 'buy', sp.agree ? 'agree' : '', sp.trend || '', sp.regime ? 'reg' : '', sp.minTurnover || '', sp.maxAtrE20 != null ? 'ext' : '', sp.minAgree || '', sp.minAgreeFrac || '', sp.noVeto ? 'nv' : '', sp.minRs || '', sp.nearHi || ''].join('|');
function convDesc(sp, hz) {
  const a = [`${hz} score ≥ ${sp.score}${sp.pct ? ` (top ${sp.pct}%)` : ' (BUY)'}`];
  if (sp.agree) a.push(`${sp.agree.join(' & ')} ≥ ${sp.agreeMin}`);
  if (sp.trend) a.push(sp.trend === 'stack20' ? 'close>E50>E200 & E20>E50' : 'close>E50>E200');
  if (sp.regime) a.push('Nifty>200EMA');
  if (sp.minTurnover != null) a.push(`turnover ≥ ₹${sp.minTurnover / 1e7} Cr`);
  if (sp.maxAtrE20 != null) a.push(`≤${sp.maxAtrE20} ATR from E20 & RSI<${sp.maxRsi}`);
  if (sp.minAgree != null) a.push(`≥ ${sp.minAgree} algorithms agree`);
  if (sp.minAgreeFrac != null) a.push(`≥ ${Math.round(sp.minAgreeFrac * 100)}% of algorithms agree`);
  if (sp.noVeto) a.push('no disqualifier');
  if (sp.minRs != null) a.push(`RS rating ≥ ${sp.minRs}`);
  if (sp.nearHi != null) a.push(`within ${Math.round((1 - sp.nearHi) * 100)}% of 52w high`);
  return a.join(' + ');
}
// one signal per stock per holding period: rows in day order; a row is kept only if the stock's last KEPT signal is ≥ h grid days earlier
function convDedup(day, stock, idx, h) { const last = new Map(), out = []; for (const i of idx) { const l = last.get(stock[i]); if (l == null || day[i] >= l + h) { out.push(i); last.set(stock[i], day[i]); } } return out; }
// lower 95% bound of a hit rate: min(Wilson, cluster-robust normal bound with clusters = h-day blocks — signals whose windows share
// the same market path are not independent). Returns {lo, G (clusters)}
function hitLower(y, blk) {
  const n = y.length; if (!n) return { lo: NaN, G: 0 };
  const p = y.reduce((a, b) => a + b, 0) / n, z2 = Z95 * Z95;
  const wil = (p + z2 / (2 * n) - Z95 * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  const S = new Map(); for (let k = 0; k < n; k++) S.set(blk[k], (S.get(blk[k]) || 0) + y[k] - p);
  const G = S.size; let V = 0; for (const x of S.values()) V += x * x;
  const seIid = Math.sqrt(p * (1 - p) / n), seCl = G >= 2 ? Math.sqrt(V * G / (G - 1)) / n : seIid;
  return { lo: Math.max(0, Math.min(wil, p - Z95 * Math.max(seIid, seCl))), G };
}
function convStats(DS, sig, T, h, months) {
  const n = sig.length; if (!n) return { n: 0 };
  const hit = sig.map(i => T.hit[i]), tr = sig.map(i => T.trade[i] - COST).sort((a, b) => a - b), L = hitLower(hit, sig.map(i => Math.floor(DS.day[i] / h)));
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  return { n, hit: mean(hit), hitLo: L.lo, G: L.G, up: sig.filter(i => T.ret[i] > 0).length / n, avg: mean(tr), med: quantile(tr, 0.5), p5: quantile(tr, 0.05),
    endAvg: mean(sig.map(i => T.ret[i])) - COST, perMonth: ok(months) && months > 0 ? n / months : NaN };
}
function conviction(DS, CV, C, EC = {}) {
  const t0 = Date.now(), N = DS.N, out = {}, lines = {}, L0 = [];
  const mj = DS.names.indexOf('mkt200'); let hasMkt = false; if (mj >= 0) for (let i = 0; i < N && !hasMkt; i++) if (DS.X[i * DS.NF + mj] === 1) hasMkt = true;
  L0.push(`\n==================== CONVICTION (🎯 high conviction) ====================`);
  L0.push(`Rule grid per horizon (pre-declared): app score ≥ BUY ${BUY_MIN} / top ${CONV_PCTS.join(' / ')} % cut (score value from the TRAIN rows) + at most 2 of: neighbour horizon(s) ≥ ${AGREE_MIN} · close>E50>E200 (or also E20>E50) · ${hasMkt ? 'Nifty > 200 EMA' : '(Nifty regime unavailable — dropped)'} · 20d turnover ≥ ₹10 / ₹50 Cr · ≤3 ATR from E20 & RSI<75`);
  L0.push(`Picked on TRAIN only: max lower-95% bound of hit = T1 before stop (app levels, E._levels), subject to n ≥ ${CONV_MIN_N} signals and avg after-cost trade > 0; then measured on TEST (same folds + embargo as above).`);
  L0.push(`De-duplicated: one signal per stock per holding period. lo = 95% lower bound (min of Wilson and cluster-robust by holding-period blocks; G = # blocks). trade = stop/T1/time exit, after ${COST}% cost. up = % up at horizon end. /mo = signals per month in the test years (rows are sampled every ${STEP} days, so the real count is somewhat higher).`);
  L0.push(`Where the ALGORITHMS section ran, EVERY rule = score cut + no disqualifier (E.VETO_DEFS) + Nifty > 200 EMA + ≥ ${CONV_AGREE_FRAC.map(x => Math.round(x * 100) + '%').join(' / ')} of the scored algorithms at/above their own BUY cut, plus at most one of: neighbour agreement · trend · liquidity · not stretched · RS rating ≥ 80/90 · within 10% of 52w high.`);
  L0.push(`Score = the score the app will show: the adopted ensemble's fold score where this run adopts the ensemble, else the fold's own model where this run adopts a learned model (in-sample on train, out of sample on test), else the current app score. ON only if the picked rule beats plain BUY ≥ ${BUY_MIN} on hit rate AND avg after-cost trade in BOTH test folds, its avg after-cost trade is > 0 in both, and n_test ≥ ${CONV_MIN_TEST}.`);
  // per-row raw values; scores per (hz, fold) on EVERY row (neighbour agreement needs the other horizons' scores)
  const VB = Array.from({ length: N }, (_, i) => { const o = i * CVN, cv = DS.CV; return { c: cv[o], e20: cv[o + 1], e50: cv[o + 2], e200: cv[o + 3], atr: cv[o + 4], rsi: cv[o + 5], turn: cv[o + 6], max20: cv[o + 7], hi52: cv[o + 8], P: DS.XS0 ? DS.XS0[i * E.ALGO_XS.length + E.ALGO_XS.indexOf('P')] : NaN, mkt: mj >= 0 ? DS.X[i * DS.NF + mj] : NaN, s: null }; });
  const allN = Array.from({ length: N }, (_, i) => i), SC = {};
  for (const hz of HZS) { const cv = CV[hz]; if (!cv) continue; SC[hz] = {}; const ea = EC[hz] && EC[hz].adopted;
    for (const f of ['F1', 'F2']) SC[hz][f] = ea ? EC[hz].sc[f] : cv.adopted ? scoreRows(DS, allN, cv.L[f], cv.rule) : cv.base; SC[hz].P = ea ? EC[hz].sc.P : cv.adopted ? scoreRows(DS, allN, cv.prodL, cv.rule) : cv.base; }
  const months = sub => { if (!sub.length) return NaN; let a = Infinity, b = -Infinity; for (const i of sub) { a = Math.min(a, DS.day[i]); b = Math.max(b, DS.day[i]); } return (C.grid[b] - C.grid[a] + 1) / 30.44; };
  const pick = (hz, sub, S, T, h) => {
    const v = []; for (const i of sub) if (ok(S[i])) v.push(S[i]); v.sort((a, b) => a - b);
    const cuts = [{ cut: BUY_MIN, pct: null }, ...CONV_PCTS.map(p => ({ cut: Math.ceil(quantile(v, 1 - p / 100)), pct: p }))]; // scores are integers: ≥ ceil(q) ⇔ ≥ q
    let best = null, nOk = 0; const grid = convGrid(hz, cuts, hasMkt, !!EC[hz]);
    for (const sp of grid) {
      const sig = convDedup(DS.day, DS.stock, sub.filter(i => convRowOk(sp, hz, VB[i])), h), st = convStats(DS, sig, T, h, NaN);
      if (!(st.n >= CONV_MIN_N && st.avg > 0)) continue; nOk++;
      if (!best || st.hitLo > best.st.hitLo + 1e-12 || (Math.abs(st.hitLo - best.st.hitLo) <= 1e-12 && st.n > best.st.n)) best = { sp, st };
    }
    return { best, nGrid: grid.length, nOk };
  };
  const setS = f => { for (let i = 0; i < N; i++) { const s = {}, ag = {}, agOf = {}; for (const hz of HZS) { s[hz] = SC[hz] ? SC[hz][f][i] : NaN; ag[hz] = EC[hz] ? EC[hz].ag[f][i] : NaN; agOf[hz] = EC[hz] && EC[hz].agOf ? EC[hz].agOf[f][i] : NaN; } VB[i].s = s; VB[i].ag = ag; VB[i].agOf = agOf; } };
  const res = {}; for (const hz of HZS) res[hz] = { folds: {} };
  for (const f of ['F1', 'F2']) {
    setS(f);
    for (const hz of HZS) {
      const cv = CV[hz]; if (!cv) continue; const [tr, te] = cv.folds[f], h = cv.h, T = cv.T;
      if (tr.length < 500 || te.length < 200) { res[hz].folds[f] = { err: `not enough rows (train ${tr.length}, test ${te.length})` }; continue; }
      const P = pick(hz, tr, SC[hz][f], T, h), mo = months(te);
      const base = convStats(DS, convDedup(DS.day, DS.stock, te.filter(i => VB[i].s[hz] >= BUY_MIN), h), T, h, mo), allS = convStats(DS, convDedup(DS.day, DS.stock, te, h), T, h, mo);
      if (!P.best) { res[hz].folds[f] = { err: `no rule met n ≥ ${CONV_MIN_N} and avg after-cost > 0 on train (${P.nGrid} rules)`, base, all: allS }; continue; }
      const test = convStats(DS, convDedup(DS.day, DS.stock, te.filter(i => convRowOk(P.best.sp, hz, VB[i])), h), T, h, mo);
      res[hz].folds[f] = { sp: P.best.sp, train: P.best.st, test, base, all: allS, nOk: P.nOk, nGrid: P.nGrid };
    }
  }
  setS('P');
  const r3 = x => ok(x) ? +x.toFixed(3) : null, r2 = x => ok(x) ? +x.toFixed(2) : null;
  const pub = st => st && st.n ? { n: st.n, hit: r3(st.hit), hitLo: r3(st.hitLo), up: r3(st.up), avg: r2(st.avg), med: r2(st.med), p5: r2(st.p5), endAvg: r2(st.endAvg), perMonth: r2(st.perMonth), G: st.G } : { n: 0 };
  const ruleOut = sp => { const o = { score: sp.score, pct: sp.pct }; for (const k of ['agree', 'agreeMin', 'trend', 'regime', 'minTurnover', 'maxAtrE20', 'maxRsi', 'minAgree', 'minAgreeFrac', 'noVeto', 'minRs', 'nearHi']) if (sp[k] != null && sp[k] !== false) o[k] = sp[k]; return o; };
  const sl = st => st && st.n ? `${lpad(st.n, 5)} ${lpad(ok(st.perMonth) ? st.perMonth.toFixed(1) : '-', 5)} ${lpad(pc(st.hit), 4)} ${lpad(pc(st.hitLo), 4)} ${lpad(st.G, 3)} ${lpad(pc(st.up), 4)} ${lpad(f2(st.avg) + '%', 7)} ${lpad(f2(st.med) + '%', 7)} ${lpad(f2(st.p5) + '%', 8)}` : lpad('none', 5) + ' '.repeat(52);
  for (const hz of HZS) {
    const cv = CV[hz], R = res[hz], h = HZ[hz];
    L0.push(`\n-- ${hz.toUpperCase()} · ${h} trading days · score source: ${cv ? (EC[hz] && EC[hz].adopted ? 'ensemble adopted this run (fold ensembles / production ensemble)' : cv.adopted ? 'learned model adopted this run (fold models / production model)' : 'current app score (model.json as loaded)') : 'n/a'}${EC[hz] ? ' · agreement family on' : ''} --`);
    L0.push(`   ${pad('fold', 5)} ${pad('set', 13)} ${lpad('n', 5)} ${lpad('/mo', 5)} ${lpad('hit', 4)} ${lpad('lo', 4)} ${lpad('G', 3)} ${lpad('up', 4)} ${lpad('avg', 7)} ${lpad('med', 7)} ${lpad('worst5%', 8)}   rule (picked on train)`);
    if (!cv) { lines[hz] = `${pad(hz, 7)} 🎯 OFF · folds incomplete`; out[hz] = { off: true, why: 'folds incomplete' }; L0.push('   folds incomplete'); continue; }
    const why = [], foldsOut = {}; let cand = true, on = true;
    for (const f of ['F1', 'F2']) {
      const x = R.folds[f];
      if (!x || x.err) { on = false; cand = false; why.push(`${f}: ${x ? x.err : 'missing'}`); L0.push(`   ${pad(f, 5)} ${x ? x.err : 'missing'}`); if (x && x.base) { L0.push(`   ${pad(f, 5)} ${pad('BUY≥' + BUY_MIN, 13)} ${sl(x.base)}`); L0.push(`   ${pad(f, 5)} ${pad('all stocks', 13)} ${sl(x.all)}`); } continue; }
      L0.push(`   ${pad(f, 5)} ${pad('train (pick)', 13)} ${sl(x.train)}   ${convDesc(x.sp, hz)}  [${x.nOk}/${x.nGrid} rules feasible]`);
      L0.push(`   ${pad(f, 5)} ${pad('TEST rule', 13)} ${sl(x.test)}`);
      L0.push(`   ${pad(f, 5)} ${pad('TEST BUY≥' + BUY_MIN, 13)} ${sl(x.base)}`);
      L0.push(`   ${pad(f, 5)} ${pad('TEST all', 13)} ${sl(x.all)}`);
      const bH = x.test.n && x.base.n && x.test.hit > x.base.hit, bA = x.test.n && x.base.n && x.test.avg > x.base.avg, bN = x.test.n >= CONV_MIN_TEST, bP = x.test.n && x.test.avg > 0; // round 5: 🎯 must also make money after costs
      if (!(bH && bA && bN && bP)) on = false;
      if (!(bH && bA && bP && x.test.n >= 15)) cand = false;
      why.push(`${f}: hit ${pc(x.test.hit)} vs BUY ${pc(x.base.hit)} ${bH ? '✓' : '✗'}, avg ${f2(x.test.avg)}% vs ${f2(x.base.avg)}% ${bA ? '✓' : '✗'}${bP ? '' : ' (≤ 0 after cost ✗)'}, n ${x.test.n || 0}${bN ? '' : ` < ${CONV_MIN_TEST} ✗`}`);
      foldsOut[f] = { rule: ruleOut(x.sp), train: pub(x.train), test: pub(x.test), base: pub(x.base), all: pub(x.all) };
    }
    // production rule: the same selection procedure on ALL rows with the production score
    const P = pick(hz, cv.all, SC[hz].P, cv.T, h);
    if (P.best) L0.push(`   ${pad('prod', 5)} ${pad('in-sample', 13)} ${sl(P.best.st)}   ${convDesc(P.best.sp, hz)}`);
    else { on = false; why.push(`production pick: no rule met n ≥ ${CONV_MIN_N} and avg > 0 on all rows`); }
    const stable = P.best && ['F1', 'F2'].every(f => R.folds[f] && R.folds[f].sp && convKey(R.folds[f].sp) === convKey(P.best.sp));
    const forced = !on && FORCE && P.best && ['F1', 'F2'].every(f => R.folds[f] && R.folds[f].test && R.folds[f].test.n); // testing only
    const tier = on || forced ? 'confirmed' : cand && P.best && FORCE !== 'off' ? 'candidate' : null; // candidate: beat BUY≥58 on hit AND avg in BOTH test folds, but < 30 test cases
    if (tier) {
      const worst = ['F1', 'F2'].map(f => [f, R.folds[f]]).sort((a, b) => a[1].test.hit - b[1].test.hit)[0], wt = worst[1];
      const test = Object.assign(pub(wt.test), { baseHit: r3(wt.base.hit), baseAvg: r2(wt.base.avg), baseN: wt.base.n, allHit: r3(wt.all.hit), allAvg: r2(wt.all.avg), fold: worst[0] });
      out[hz] = { rule: ruleOut(P.best.sp), desc: convDesc(P.best.sp, hz), test, folds: foldsOut, stable, days: h, date: NOW.toISOString().slice(0, 10),
        tier, note: 'test = the walk-forward fold with the lower out-of-sample hit rate; backtest on daily bars, not live results' + (tier === 'candidate' ? '; CANDIDATE: both test folds beat BUY≥58 but too few cases to confirm' : '') };
      if (forced) out[hz].forced = true;
      lines[hz] = `${pad(hz, 7)} 🎯 ${forced ? 'FORCED (gate FAILED; RESEARCH_FORCE testing only) · ' + why.join(' · ') + ' ·' : tier === 'candidate' ? 'CANDIDATE (both folds beat BUY≥58, n < 30) · ' + why.join(' · ') + ' ·' : 'ON  ·'} ${convDesc(P.best.sp, hz)} · OOS (worst fold ${worst[0]}) hit ${pc(wt.test.hit)} (lo ${pc(wt.test.hitLo)}) vs BUY≥${BUY_MIN} ${pc(wt.base.hit)} · avg ${f2(wt.test.avg)}% vs ${f2(wt.base.avg)}% · n ${wt.test.n} (${ok(wt.test.perMonth) ? wt.test.perMonth.toFixed(1) : '?'}/mo) · rule ${stable ? 'same in F1, F2 and production' : 'differs between folds/production (procedure validated, exact rule not)'}`;
    } else {
      out[hz] = { off: true, why: why.join(' · '), folds: foldsOut };
      lines[hz] = `${pad(hz, 7)} 🎯 OFF · ${why.join(' · ')}`;
    }
    L0.push(`   DECISION ${lines[hz].replace(/^\S+\s+/, '')}`);
    // engine parity: E.convEval (what the phone runs on a scan row, NaN → null like JSON rows) == research's rule evaluation
    if (out[hz].rule) {
      const sp = out[hz].rule, pos = cv.all.filter(i => convRowOk(sp, hz, VB[i])), smp = [...pos.filter((_, k) => k % Math.max(1, Math.floor(pos.length / 200)) === 0), ...cv.all.filter((_, k) => k % Math.max(1, Math.floor(cv.all.length / 400)) === 0)];
      let bad = 0; const nn = x => ok(x) ? x : null;
      for (const i of smp) {
        const v = VB[i], row = { price: nn(v.c), e20: nn(v.e20), e50: nn(v.e50), e200: nn(v.e200), atr: nn(v.atr), rsi: nn(v.rsi), turnover: nn(v.turn), max20: nn(v.max20), hi52: nn(v.hi52), xs: ok(v.P) ? { P: v.P } : undefined,
          horizons: Object.fromEntries(HZS.map(k => [k, Object.assign({ score: nn(v.s[k]) }, ok(v.ag[k]) ? { ag: [v.ag[k], ok(v.agOf[k]) ? v.agOf[k] : E.ALGOS.length] } : {})])) };
        const rr = JSON.parse(JSON.stringify(row)); // JSON round trip, like a stored scan row
        if (!!E.convEval(out[hz], rr, hz, { niftyAbove200: v.mkt === 1 ? true : v.mkt === 0 ? false : undefined }) !== convRowOk(sp, hz, v)) bad++;
      }
      L0.push(`   engine parity (E.convEval on scan-row shape vs research): ${smp.length} rows (${Math.min(pos.length, smp.length)} signals), ${bad ? bad + ' MISMATCHES — conviction OFF' : 'all match'}`);
      if (bad) { out[hz] = { off: true, why: `engine parity: ${bad} mismatches` }; lines[hz] = `${pad(hz, 7)} 🎯 OFF · engine parity ${bad} mismatches`; }
    }
  }
  out.intraday = { off: true, measured: false, why: 'no historical intraday bars — nothing measured; the app may show an unmeasured agreement flag (swing 🎯 + intraday rating ≥ 75)' };
  L0.push(`\nintraday: not measured (no historical intraday data). E.conviction(row, 'intraday') returns an agreement flag marked measured:false only.`);
  L0.push(`conviction runtime ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  L0.forEach(x => log(x));
  return { out, lines };
}

// ---------------- VETOES (disqualifiers; PRO_SURVEY B2) ----------------
// For each price-based veto (E.VETO_DEFS) and horizon: the current app score's top decile per test day (both folds) vs the top decile after
// removing the vetoed stocks (same count per day, refilled from the next-best non-vetoed). Adopted (caps the rating at HOLD in the app) only
// if removing improves the after-cost average of the top decile in BOTH folds. Live-only vetoes (pump, F&O ban, results due) are not measured.
function vetoes(DS, CV, liq) {
  const out = {}, lines = {}, keys = [...Object.keys(E.VETO_DEFS), 'all'], N = DS.N;
  log(`\n==================== VETOES (disqualifiers: cap at HOLD) ====================`);
  log(`Top decile of the current app score per test day vs the same count after removing vetoed stocks; after ${COST}% cost; adopt only if better in BOTH folds. hit = T1 before stop.`);
  const V = Array.from({ length: N }, (_, i) => { const o = i * CVN, cv = DS.CV; return { c: cv[o], e20: cv[o + 1], e50: cv[o + 2], e200: cv[o + 3], atr: cv[o + 4], turn: cv[o + 6], max20: cv[o + 7] }; });
  const flag = {}; for (const k of keys) flag[k] = Uint8Array.from(V, v => k === 'all' ? (vetoRowOk(v) ? 0 : 1) : (E.VETO_DEFS[k].f(v) ? 1 : 0));
  for (const hz of HZS) {
    const cv = CV[hz]; if (!cv) continue; const T = cv.T, sc = cv.base, res = {};
    for (const k of keys) {
      res[k] = {};
      for (const f of ['F1', 'F2']) {
        const te = cv.folds[f][1]; let a = 0, b = 0, ha = 0, hb = 0, nd = 0, rem = 0, tot = 0;
        for (const g0 of dayGroups(DS, te)) {
          const g = g0.filter(i => ok(T.ret[i]) && ok(sc[i])); if (g.length < 20) continue; const kk = Math.max(1, Math.floor(g.length / 10));
          const srt = g.slice().sort((x, y) => sc[y] - sc[x]), top = srt.slice(0, kk), top2 = srt.filter(i => !flag[k][i]).slice(0, kk); if (!top2.length) continue;
          const m = arr => arr.reduce((s, i) => s + T.ret[i], 0) / arr.length, hm = arr => arr.reduce((s, i) => s + (ok(T.hit[i]) ? T.hit[i] : 0), 0) / arr.length;
          a += m(top); b += m(top2); ha += hm(top); hb += hm(top2); nd++; rem += top.filter(i => flag[k][i]).length; tot += top.length;
        }
        res[k][f] = nd ? { base: +(a / nd - COST).toFixed(3), veto: +(b / nd - COST).toFixed(3), hitBase: +(ha / nd).toFixed(3), hitVeto: +(hb / nd).toFixed(3), removed: +(rem / Math.max(1, tot)).toFixed(3), days: nd } : null;
      }
    }
    const on = Object.keys(E.VETO_DEFS).filter(k => ['F1', 'F2'].every(f => res[k][f] && res[k][f].removed > 0 && res[k][f].veto > res[k][f].base));
    out[hz] = { on, tested: res, note: 'backtest: top decile of the app score with vs without the vetoed stocks, both walk-forward test folds; live-only vetoes (pump, ban, results) not measured' };
    log(`-- ${hz} --   veto       F1 top a.c. base → without (removed, hit)          | F2`);
    for (const k of keys) { const q = x => x ? `${f2(x.base)}% → ${f2(x.veto)}% (${pc(x.removed)} out, hit ${pc(x.hitBase)}→${pc(x.hitVeto)})` : 'n/a'; log(`   ${pad(k, 9)} ${pad(q(res[k].F1), 50)} | ${q(res[k].F2)}${on.includes(k) ? '   ✓ ADOPT' : ''}`); }
    lines[hz] = `${pad(hz, 7)} vetoes ${on.length ? 'ON: ' + on.join(', ') : 'none adopted'} (cap at HOLD; live-only pump/ban/results always cap, unmeasured)`;
  }
  return { out, lines };
}

function runBtst(C) {
  log(`\n==================== TOMORROW / BTST (next session) ====================`);
  if (C.B.N < 2000) { log('Not enough BTST rows.'); return null; }
  const DS = datasetB(C.B), days = [...new Set(DS.day)], nd = days.length, s1 = days[Math.floor(nd * 0.6)], s2 = days[Math.floor(nd * 0.8)];
  const gap = DS.gap, cc = DS.cc, oc = DS.oc, rule = DS.rule, base = DS.base, liqA = DS.liq, liq = i => liqA[i] === 1;
  const all = rangeIdx(DS, i => ok(gap[i]) && ok(cc[i]));
  const F = { F1: [all.filter(i => DS.day[i] < s1 - 1), all.filter(i => DS.day[i] >= s1)], F2: [all.filter(i => DS.day[i] < s2 - 1), all.filter(i => DS.day[i] >= s2)] };
  // univariate IC table
  log(`${pad('feature', 14)} ${lpad('IC gap', 10)} ${lpad('IC close', 10)}`);
  const yrG = dayRank(DS, gap), yrC = dayRank(DS, cc);
  for (let j = 0; j < DS.NF; j++) { const a = featIC(DS, all, j, yrG, 1), b = featIC(DS, all, j, yrC, 1); log(`${pad(DS.names[j], 14)} ${lpad(f3(a.ic), 10)} ${lpad(f3(b.ic), 10)}   ${E.BTST_LBL[DS.names[j]] || ''}`); }
  log(`Rule score (E.btstAt) IC: gap ${f3(scoreIC(DS, all, rule, gap, 1).ic)} · close ${f3(scoreIC(DS, all, rule, cc, 1).ic)}`);
  const res = {};
  for (const [tname, y] of [['gap', gap], ['close', cc]]) {
    const tg = { y, yr: dayRank(DS, y), T: { ret: y }, rule, base, exclude: new Set(['lastHr']) };
    log(`\n-- target: next-day ${tname === 'gap' ? 'opening gap (sell at open)' : 'close-to-close (hold to close)'} --`);
    const R = {};
    for (const [nm, [tr, te]] of Object.entries(F)) {
      const fit = fitModel(DS, tr, tg, 1); if (!fit) continue;
      const sc = scoreRows(DS, te, fit.L, rule), em = evalAll(DS, te, sc, tg, 1, BCOST, liq), eb = evalAll(DS, te, base, tg, 1, BCOST, liq);
      R[nm] = { fit, sc, te, em, eb };
      log(`${nm}: ${fit.diag.nFeat} features · lambda ${fit.diag.lam} · blend ${fit.diag.blend}`); log('  ' + line('model (OOS)', em)); log('  ' + line('current BTST score', eb));
    }
    if (!R.F1 || !R.F2) continue;
    const pass = ['F1', 'F2'].every(f => R[f].em.ic.ic > R[f].eb.ic.ic + MIN_IC_GAIN && R[f].em.ic.ic > 0 && R[f].em.p.top.ac > R[f].eb.p.top.ac) && R.F1.em.ic.tAdj >= 2 * MIN_T;
    // exit rule on the model's OOS top decile: sell at open vs hold to close vs "sell at open if it gaps up, else hold"
    const exits = {};
    for (const f of ['F1', 'F2']) {
      const { sc, te } = R[f], acc = { open: [], close: [], cond: [] };
      for (const g of dayGroups(DS, te)) { const s = g.filter(i => ok(sc[i])).sort((a, b) => sc[b] - sc[a]), k = Math.max(1, Math.floor(s.length / 10)); for (const i of s.slice(0, k)) { acc.open.push(gap[i]); acc.close.push(cc[i]); acc.cond.push(gap[i] > 0 ? gap[i] : cc[i]); } }
      exits[f] = Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, { avg: v.reduce((a, b) => a + b, 0) / Math.max(1, v.length) - BCOST, up: v.filter(x => x > BCOST).length / Math.max(1, v.length) }]));
    }
    const best = ['open', 'close', 'cond'].map(k => [k, Math.min(exits.F1[k].avg, exits.F2[k].avg)]).sort((a, b) => b[1] - a[1])[0];
    log(`Exit rule on the model's top decile (after ${BCOST}% cost) — F1 | F2:`);
    for (const k of ['open', 'close', 'cond']) log(`   ${pad({ open: 'sell at the open', close: 'hold to the close', cond: 'sell at open if gap-up, else hold' }[k], 36)} ${f3(exits.F1[k].avg)}% (${pc(exits.F1[k].up)} profitable) | ${f3(exits.F2[k].avg)}% (${pc(exits.F2[k].up)})`);
    log(`   → best in both folds (worst-case): ${best[0]} (${f3(best[1])}% per trade after cost)${best[1] <= 0 ? ' — NO positive after-cost edge; treat Tomorrow picks as watch-list only' : ''}`);
    log(`GATE btst/${tname}: ${pass ? 'PASS' : 'FAIL'} (needs IC and top-decile after cost to beat the current score in both folds, F1 t ≥ ${2 * MIN_T}; F1 t ${ok(R.F1.em.ic.tAdj) ? R.F1.em.ic.tAdj.toFixed(1) : 'n/a'})`);
    res[tname] = { R, pass, best, exits, tg, all };
  }
  // pick: a passing target with the higher worst-case after-cost exit expectancy
  const cands = Object.entries(res).filter(([, r]) => r.pass || FORCE).sort((a, b) => b[1].best[1] - a[1].best[1]);
  const summary = Object.fromEntries(Object.entries(res).map(([k, r]) => [k, { pass: r.pass, exit: r.best[0], exitAfterCost: +r.best[1].toFixed(3), f1: { ic: +r.R.F1.em.ic.ic.toFixed(4), icBase: +r.R.F1.eb.ic.ic.toFixed(4) }, f2: { ic: +r.R.F2.em.ic.ic.toFixed(4), icBase: +r.R.F2.eb.ic.ic.toFixed(4) } }]));
  if (!cands.length) { log('BTST: no learned model adopted (current score kept).'); return { summary }; }
  const [tname, r] = cands[0], R = r.R;
  const s1f = new Set(R.F1.fit.L.features), both = R.F2.fit.L.features.filter(k => s1f.has(k)), cols = (both.length >= 3 ? both : R.F2.fit.L.features).map(k => DS.names.indexOf(k));
  const prod = fitModel(DS, r.all, r.tg, 1, { cols }); if (!prod) return { summary };
  const sample = r.all.filter((_, k) => k % Math.max(1, Math.floor(r.all.length / 300)) === 0), bad = parity(DS, prod.L, rule, sample);
  log(`BTST production model (target ${tname}; weight per +1 sd, in model sd): ${prod.L.features.map((k, q) => `${k} ${f3(prod.L.weights[q] / prod.L.msd)}`).join(', ')} · blend ${prod.L.blend} · parity ${bad ? bad + ' MISMATCHES' : 'all match'}`);
  if (bad) return { summary };
  const txt = { open: 'Sell in the first minutes after the open — on past data the edge was in the opening gap.', close: 'Hold to the close — on past data the gain kept building through the day.', cond: 'Sell at the open if it gaps up; if it opens flat/down, hold to the close.' }[r.best[0]];
  return { summary, L: Object.assign(prod.L, { target: tname, exit: { rule: r.best[0], text: txt, afterCost: +r.best[1].toFixed(3), edge: r.best[1] > 0 }, date: NOW.toISOString().slice(0, 10), oos: summary[tname] }) };
}

async function finish(io, model, H, btst, C) {
  const { newLin = {}, newTh = {}, summary = {}, conv = null, ensR = null, vet = null } = H || {};
  if (STAB.length) { log(`\n==================== STABILITY ====================`); STAB.forEach(x => log(x)); }
  log(`\n==================== DECISION ====================`);
  for (const hz of HZS) { const s = summary[hz]; log(`${pad(hz, 7)} ${s ? (s.adopted ? 'ADOPT learned model' : newLin[hz] ? 'FORCED write (gate FAILED; RESEARCH_FORCE testing only)' : 'keep current') + (s.oos ? ` · OOS IC F1 ${f3(s.oos.f1.ic)} vs ${f3(s.oos.f1.icBase)} · F2 ${f3(s.oos.f2.ic)} vs ${f3(s.oos.f2.icBase)} · top-decile after cost F1 ${f2(s.oos.f1.top)}% vs ${f2(s.oos.f1.topBase)}% · F2 ${f2(s.oos.f2.top)}% vs ${f2(s.oos.f2.topBase)}%` : '') + (newTh[hz] ? ` · cut-offs BUY ≥ ${newTh[hz].buy} SELL ≤ ${newTh[hz].sell}` : newLin[hz] ? ' · no qualifying cut-offs → 58/42' : '') + (s.variant ? ` · variant ${s.variant}${s.smooth > 1 ? ` (smooth=${s.smooth})` : ''}: day-over-day mean |Δ| F1 ${s.stab.f1.mean} / F2 ${s.stab.f2.mean} (p90 ${s.stab.f1.p90} / ${s.stab.f2.p90}) vs base ${s.stab.baseF1.mean} / ${s.stab.baseF2.mean} (p90 ${s.stab.baseF1.p90} / ${s.stab.baseF2.p90}) · why: ${s.why}` : '') : 'no result'}`); }
  if (ensR) for (const hz of HZS) if (ensR.lines[hz]) log(ensR.lines[hz]);
  if (vet) for (const hz of HZS) if (vet.lines[hz]) log(vet.lines[hz]);
  if (conv) for (const hz of HZS) if (conv.lines[hz]) log(conv.lines[hz]);
  log(`btst    ${btst && btst.L ? `ADOPT (${btst.L.target} target, exit: ${btst.L.exit.rule}, ${f3(btst.L.exit.afterCost)}% per trade after cost OOS worst fold)` : 'keep current'}`);
  const mem = typeof process !== 'undefined' && process.memoryUsage ? `${(process.memoryUsage().rss / 1e6).toFixed(0)} MB rss` : (typeof performance !== 'undefined' && performance.memory ? `${(performance.memory.usedJSHeapSize / 1e6).toFixed(0)} MB JS heap` : 'n/a');
  log(`runtime ${((Date.now() - T0) / 60e3).toFixed(1)} min · memory ${mem}`);
  if (DRY) { log('RESEARCH_DRY: nothing written.'); return { model: null, report: LOG.join('\n') + '\n' }; }
  // merge into the CURRENT model (another job may have rewritten it meanwhile); keep every other key
  let cur = model; try { const m2 = await io.readModel(); if (m2) cur = m2; } catch (e) {}
  const lin = Object.assign({}, cur.lin || {}), th = Object.assign({}, cur.thresholds || {});
  let changed = false;
  for (const [hz, L] of Object.entries(newLin)) { lin[hz] = L; if (newTh[hz]) th[hz] = newTh[hz]; else delete th[hz]; changed = true; }
  const out = Object.assign({}, cur);
  if (Object.keys(lin).length) out.lin = lin; if (Object.keys(th).length) out.thresholds = th;
  if (btst && btst.L) { out.btst = btst.L; changed = true; }
  if (ensR && Object.keys(ensR.ens).length) { // per-horizon multi-algorithm section (scores shown for every horizon; `adopted` = the app score)
    const en = Object.assign({}, cur.ens || {}); for (const [hz, S] of Object.entries(ensR.ens)) { if (lin[hz]) delete S.lin; en[hz] = S; } out.ens = en; changed = true; }
  out.research = { date: NOW.toISOString().slice(0, 10), stocks: C ? C.stocks.length : 0, rows: C ? C.H.N : 0, summary, btst: btst ? btst.summary : null, forced: FORCE || undefined,
    conviction: conv ? conv.out : undefined, algos: ensR ? ensR.league : undefined, vetoes: vet ? vet.out : undefined, asOf: C && C.asOf ? new Date(C.asOf * 1000).toISOString().slice(0, 10) : undefined };
  if (changed) { out.v = (cur.v || 0) + 1; out.date = NOW.toISOString().slice(0, 10); }
  if (!E.setModel(out)) throw new Error('model.json failed validation — not written');
  for (const hz of Object.keys(out.lin || {})) if (!E.MODEL.lin[hz]) throw new Error('lin.' + hz + ' failed engine validation');
  if (out.btst && !E.MODEL.btst) throw new Error('btst failed engine validation');
  for (const hz of Object.keys(out.ens || {})) if (!E.MODEL.ens[hz]) throw new Error('ens.' + hz + ' failed engine validation');
  const txt = modelText(out);
  log(`Wrote model${changed ? ` v${out.v} (learned sections: ${[...Object.keys(newLin), ...(btst && btst.L ? ['btst'] : [])].join(', ') || 'none'}${ensR ? '; ens + league table' : ''})` : ' (research summary only; no model change)'}`);
  const report = LOG.join('\n') + '\n';
  await io.writeModel(out, txt); await io.writeReport(report);
  return { model: out, report, txt };
}
// the ens section (boosted trees: thousands of numbers) is written on one line; everything else keeps the usual indentation
function modelText(out) { const ensTxt = out.ens ? JSON.stringify(out.ens) : null, txt = JSON.stringify(Object.assign({}, out, ensTxt ? { ens: '__ENS__' } : {}), null, 1); return ensTxt ? txt.replace('"__ENS__"', () => ensTxt) : txt; }

const frameObj = (DS, i, lag) => { const V = xAt(DS, lag), o = xOff(V, i, DS.NF), F = {}; DS.names.forEach((nm, j) => { F[nm] = V.A[o + j]; }); return F; };

return { run, configure, addXS, dayRanks, addSnapshots, xsOf, colOfDS, cholSolve, ridge, gram, ridgeG, spearman, rankArr, pearson, icStats, pickThresholds, quantile, stab, convRec, convRowOk, convGrid, convDedup, hitLower, NB, pool, scoreRows, xAt, xOff, frameObj, dataset, datasetB, collect, modelText, vetoRowOk, CVN };
});
