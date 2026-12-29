// Multi-algorithm ensemble research (called by research-core.js after its per-horizon walk-forward loop; same rows, folds, embargo,
// targets, costs and helpers — nothing is re-fetched). Runs in Node (tools/ensemble.js re-exports it) and in the phone's research worker.
//
// Algorithms per horizon (engine: www/engine.js E.algoEval): A rule engine · B ridge (lin[hz]; for horizons without an adopted lin,
// research's refit ridge is stored as ens[hz].lin) · C gradient-boosted shallow trees · D time-series momentum · E pullback in an uptrend ·
// F trend template · G low-vol quality trend · H accumulation · J residual momentum · L squeeze breakout · M liquid-uptrend reversal ·
// N frog-in-the-pan · O lottery / illiquidity filter (natives, smoothed over ENS_K bars) · I 52-week-high nearness · K industry group rank ·
// P RS rating · Q vol-adjusted momentum (CROSS-SECTIONAL: E.xsSnapshot of the day's universe, k = E.ALGO_K bars, = the scan's row.xs).
// C–Q are quantile-mapped onto the current app score distribution (ens[hz].cal / gbt.cal), so every algorithm's "≥ BUY cut" selects a
// similar share of stocks.
//
// Per fold (F1, F2 — the same train/test split + embargo as research-core.js):
//   inner   train window → time split 70/30 (embargo = horizon): B and C fitted on the first 70%; every algorithm's IC measured on the last
//           30% ("train IC"). COMBINATION chosen on that 30% only, by a 2-way time cross-fit (fit on one half, IC on the other, both ways):
//             single  the algorithm with the best IC          top3  equal weight over the 3 best (positive IC)
//             eq      equal weight over all positive-IC ones   fwd   greedy forward selection (equal weight, ≤ 6, gain ≥ 0.002)
//             regime  equal weight over the positive-IC algorithms of each Nifty regime (above / below 200 EMA), blended by E.regAt
//             stack   non-negative ridge on pooled percentiles  gbt   boosted trees (depth 3) on the percentiles + regime
//           picked: the simplest method (in that order) within 0.002 of the best cross-fit IC; its weights are then fitted on the whole 30%.
//   full    B = the fold's own ridge from research-core.js, C refitted on the whole train window, calibration + percentile tables on train,
//           ensemble value → current app score distribution (ecal) on train.
//   test    per-algorithm and ensemble OOS rank-IC, top-decile after-cost return, T1-before-stop hit rate of the top decile, day-over-day
//           stability (bar n vs bar n−1, same stock) and pairwise correlation of the algorithms' scores.
// Gate (per horizon): adopt the combination as the app score only if, in BOTH folds, its OOS IC beats the current app score's (+MIN_IC_GAIN)
// and its top-decile after cost beats it, its p90 |Δscore| day over day ≤ min(STAB_P90_MAX, current p90 + 1), F1 t ≥ MIN_T, and engine parity
// holds. "Current app score", out of sample: the fold's own ridge where the app runs a learned model (lin), else the rule score.
// env: ENS_K (5), GBT_TREES (150), GBT_LR (0.05), GBT_MIN_LEAF (200), GBT_SUB (0.5), ENS_FORCE=1 (testing), ENS_HZ, ENS_METHODS (all).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'));
  else root.ResearchEns = factory(root.Engine);
})(typeof self !== 'undefined' ? self : this, function (E) {
'use strict';
let ENV = {};
const ok = x => typeof x === 'number' && isFinite(x);
const NAT = E.ALGO_NAT, XSA = E.ALGO_XS, ALG = E.ALGOS, REC = E.ALGO_REC, NREC = REC.length, NATQ = NAT.map(a => REC.indexOf(a));
const GBT = { trees: 150, lr: 0.05, minLeaf: 200, sub: 0.5, lam: 20, nb: 32, step: 25 };
const METHODS = ['single', 'top3', 'eq', 'fwd', 'regime', 'stack', 'gbt']; // simplicity order (tie-break)
let METH = METHODS.slice();
function configure(env) {
  ENV = env || {};
  Object.assign(GBT, { trees: Math.min(150, Math.max(25, +ENV.GBT_TREES || 150)), lr: +ENV.GBT_LR || 0.05, minLeaf: +ENV.GBT_MIN_LEAF || 200, sub: +ENV.GBT_SUB || 0.5 });
  METH = ENV.ENS_METHODS ? ENV.ENS_METHODS.split(',').map(s => s.trim()).filter(m => METHODS.includes(m)) : METHODS.slice(); if (!METH.length) METH = ['eq'];
}
configure(typeof process !== 'undefined' && process.env ? process.env : {});
const Q41 = E.ENS_Q;

// mean of the native value (E.ALGO_REC index q) over lags lag0 … lag0+k−1 (available ones; NaN if missing at lag0) — exactly E.algoEval's mean
function natMean(DS, i, q, lag0, k) {
  if (lag0 + k > DS.NL1) throw new Error(`native lag ${lag0 + k - 1} not recorded (NLAG ${DS.NL1 - 1})`);
  const v0 = DS.AL[DS.FRM[lag0][i] * DS.NREC + q]; if (!ok(v0)) return NaN;
  let s = 0, n = 0; for (let t = lag0; t < lag0 + k; t++) { const v = DS.AL[DS.FRM[t][i] * DS.NREC + q]; if (ok(v)) { s += v; n++; } }
  return s / n;
}
// Nifty regime share over lags lag0 … lag0+k−1 from the mkt200 feature (= E.regAt on the phone)
function regArr(DS, H, lag0, k) {
  const j = DS.names.indexOf('mkt200'), out = new Float64Array(DS.N).fill(NaN); if (j < 0) return out;
  const Vs = Array.from({ length: k }, (_, t) => H.xAt(DS, lag0 + t));
  for (let i = 0; i < DS.N; i++) { let s = 0, n = 0; for (let t = 0; t < k; t++) { const v = Vs[t].A[H.xOff(Vs[t], i, DS.NF) + j]; if (ok(v)) { s += v > 0.5 ? 1 : 0; n++; } } if (n) out[i] = s / n; }
  return out;
}
// ---------------- numerics ----------------
function quant(sorted, q) { if (!sorted.length) return NaN; const p = (sorted.length - 1) * q, a = Math.floor(p), b = Math.ceil(p); return sorted[a] + (sorted[b] - sorted[a]) * (p - a); }
function qTable(vals, dec) { const v = vals.filter(ok).sort((a, b) => a - b); if (v.length < 50) return null; const x = Q41.map(q => +quant(v, q).toFixed(dec)); for (let k = 1; k < x.length; k++) if (x[k] < x[k - 1]) x[k] = x[k - 1]; return x; }
function calTable(raw, base, dec) { const x = qTable(raw, dec), y = qTable(base, 2); return x && y ? { x, y } : null; }
function rng(seed) { let s = seed % 2147483646 + 1; return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; }; }
// non-negative ridge: min |y − Xw|² / n + lam |w|², w ≥ 0 (projected coordinate descent on the Gram matrix; columns centred)
function nnls(cols, y, lam = 1e-4) {
  const p = cols.length, n = y.length, mu = cols.map(c => c.reduce((a, b) => a + b, 0) / n), my = y.reduce((a, b) => a + b, 0) / n;
  const A = Array.from({ length: p }, () => new Float64Array(p)), c = new Float64Array(p);
  for (let r = 0; r < n; r++) { const yr = y[r] - my; for (let j = 0; j < p; j++) { const dj = cols[j][r] - mu[j]; c[j] += dj * yr; for (let k = 0; k <= j; k++) A[j][k] += dj * (cols[k][r] - mu[k]); } }
  for (let j = 0; j < p; j++) { c[j] /= n; for (let k = 0; k <= j; k++) { A[j][k] /= n; A[k][j] = A[j][k]; } A[j][j] += lam; }
  const w = new Float64Array(p);
  for (let it = 0; it < 500; it++) { let mx = 0; for (let j = 0; j < p; j++) { let r = c[j]; for (let k = 0; k < p; k++) if (k !== j) r -= A[j][k] * w[k]; const nw = Math.max(0, r / A[j][j]); mx = Math.max(mx, Math.abs(nw - w[j])); w[j] = nw; } if (mx < 1e-10) break; }
  return Array.from(w);
}

// ---------------- C: gradient-boosted trees ----------------
// fit on rows (DS row ids) → target y[i]. cand = DS column indices. Returns {G (engine format, no cal), curve: [{n, ic}] on o.evalRows}.
function gbtFit(DS, rows, y, cand, o, H) {
  const nTrees = o.nTrees || GBT.trees, minLeaf = o.minLeaf || GBT.minLeaf, n = rows.length, NF = DS.NF, X = DS.X, rnd = rng(o.seed || 7);
  // imputation (non-f.* missing → train median; f.* are 0 already) + bin edges from a subsample
  const stepS = Math.max(1, Math.floor(n / 20000)), feats = [];
  for (const j of cand) {
    const k = DS.names[j], isF = k.startsWith('f.'), v = []; let miss = 0, tot = 0;
    for (let r = 0; r < n; r += stepS) { const x = X[rows[r] * NF + j]; tot++; if (ok(x)) v.push(x); else miss++; }
    if (v.length < 100 || v.length < 0.6 * tot) continue;
    v.sort((a, b) => a - b); const imp = isF ? 0 : +(+quant(v, 0.5).toPrecision(6));
    if (miss) for (let m = 0; m < miss; m++) v.push(imp); v.sort((a, b) => a - b);
    const ed = []; for (let b = 1; b < GBT.nb; b++) { const e = +(+quant(v, b / GBT.nb).toPrecision(6)); if (!ed.length || e > ed[ed.length - 1]) ed.push(e); }
    if (ed.length && ed[ed.length - 1] >= v[v.length - 1]) ed.pop(); // an edge at the max splits nothing
    if (!ed.length) continue;
    feats.push({ j, k, imp, ed });
  }
  const p = feats.length; if (!p) return null;
  const NB = GBT.nb, bins = new Uint8Array(n * p), xv = (i, f) => { const x = X[i * NF + f.j]; return ok(x) ? x : f.imp; };
  for (let r = 0; r < n; r++) for (let q = 0; q < p; q++) { const x = xv(rows[r], feats[q]), ed = feats[q].ed; let a = 0, b = ed.length; while (a < b) { const m = (a + b) >> 1; if (x <= ed[m]) b = m; else a = m + 1; } bins[r * p + q] = a; }
  let base = 0, nb0 = 0; for (const i of rows) if (ok(y[i])) { base += y[i]; nb0++; } base = nb0 ? base / nb0 : 0; base = +base.toFixed(6);
  const Fp = new Float64Array(n).fill(base), res = new Float64Array(n), node = new Int8Array(n), T = [];
  const ev = o.evalRows || null, Fe = ev ? new Float64Array(DS.N).fill(NaN) : null, curve = [];
  if (ev) for (const i of ev) Fe[i] = base;
  const minS = minLeaf * GBT.sub, Gs = new Float64Array(4 * p * NB), Cn = new Float64Array(4 * p * NB);
  for (let tr = 0; tr < nTrees; tr++) {
    const t = new Array(22).fill(0), split = [];
    for (let r = 0; r < n; r++) { const yy = y[rows[r]]; res[r] = ok(yy) ? yy - Fp[r] : 0; node[r] = ok(yy) && rnd() < GBT.sub ? 0 : -1; }
    for (let d = 0; d < 3; d++) {
      const first = (1 << d) - 1, nn = 1 << d; Gs.fill(0, 0, nn * p * NB); Cn.fill(0, 0, nn * p * NB);
      for (let r = 0; r < n; r++) { const nd = node[r]; if (nd < 0) continue; const bse = (nd - first) * p * NB, rr = res[r], br = r * p; for (let q = 0; q < p; q++) { const ix = bse + q * NB + bins[br + q]; Gs[ix] += rr; Cn[ix]++; } }
      for (let m = 0; m < nn; m++) {
        const bse = m * p * NB; let G = 0, N = 0; for (let b = 0; b < NB; b++) { G += Gs[bse + b]; N += Cn[bse + b]; }
        let best = null; const parent = G * G / (N + GBT.lam);
        for (let q = 0; q < p; q++) { let GL = 0, NL = 0; const nE = feats[q].ed.length;
          for (let b = 0; b < nE; b++) { GL += Gs[bse + q * NB + b]; NL += Cn[bse + q * NB + b]; const NR = N - NL; if (NL < minS) continue; if (NR < minS) break; const GR = G - GL, gain = GL * GL / (NL + GBT.lam) + GR * GR / (NR + GBT.lam) - parent; if (gain > 1e-12 && (!best || gain > best.gain)) best = { q, b, gain }; } }
        const nid = first + m; split[nid] = best; t[2 * nid] = best ? best.q : -1; t[2 * nid + 1] = best ? feats[best.q].ed[best.b] : 0;
      }
      for (let r = 0; r < n; r++) { const nd = node[r]; if (nd < 0) continue; const s = split[nd]; node[r] = 2 * nd + (s && bins[r * p + s.q] > s.b ? 2 : 1); }
    }
    const sg = new Float64Array(8), sc = new Float64Array(8); for (let r = 0; r < n; r++) { const nd = node[r]; if (nd < 0) continue; sg[nd - 7] += res[r]; sc[nd - 7]++; }
    for (let l = 0; l < 8; l++) t[14 + l] = +(GBT.lr * sg[l] / (sc[l] + GBT.lam)).toFixed(6);
    T.push(t);
    for (let r = 0; r < n; r++) { let nd = 0; for (let d = 0; d < 3; d++) { const s = split[nd]; nd = 2 * nd + (s && bins[r * p + s.q] > s.b ? 2 : 1); } Fp[r] += t[14 + nd - 7]; }
    if (ev) {
      for (const i of ev) { let nd = 0; for (let d = 0; d < 3; d++) { const f = t[2 * nd]; nd = 2 * nd + (f >= 0 && xv(i, feats[f]) > t[2 * nd + 1] ? 2 : 1); } Fe[i] += t[14 + nd - 7]; }
      if ((tr + 1) % GBT.step === 0 || tr + 1 === nTrees) curve.push({ n: tr + 1, ic: H.scoreIC(DS, ev, Fe, o.evalY, o.h).ic });
    }
  }
  const G = compactG({ f: feats.map(f => f.k), imp: feats.map(f => f.imp), b: base, t: T.flat() });
  return G.f.length ? { G, curve } : null; // no split anywhere → no model
}
// keep only the features the trees use (re-indexed); trees truncated to nKeep
function compactG(G, nKeep) {
  const t = nKeep ? G.t.slice(0, nKeep * 22) : G.t.slice(), used = [...new Set(t.filter((_, k) => k % 22 < 14 && k % 2 === 0).filter(f => f >= 0))].sort((a, b) => a - b), map = new Map(used.map((f, k) => [f, k]));
  for (let o = 0; o < t.length; o += 22) for (let q = 0; q < 7; q++) if (t[o + 2 * q] >= 0) t[o + 2 * q] = map.get(t[o + 2 * q]);
  return { f: used.map(f => G.f[f]), imp: used.map(f => G.imp[f]), b: G.b, t };
}
// raw output averaged over lags lag0 … lag0+k−1 — exactly E.gbtRaw / E.gbtScore's mean (same missing-value rule, same summation order)
function gbtPredict(DS, rows, G, k, lag0, H) {
  const out = new Float64Array(DS.N).fill(NaN), cols = G.f.map(nm => DS.names.indexOf(nm)), isF = G.f.map(nm => nm.startsWith('f.')), p = cols.length, x = new Float64Array(p), T = G.t;
  const Xs = Array.from({ length: k }, (_, t) => H.xAt(DS, lag0 + t));
  for (const i of rows) {
    let acc = 0;
    for (let t = 0; t < k; t++) {
      const X = Xs[t].A, o = H.xOff(Xs[t], i, DS.NF); for (let q = 0; q < p; q++) { const v = cols[q] >= 0 ? X[o + cols[q]] : NaN; x[q] = ok(v) ? v : isF[q] ? 0 : G.imp[q]; }
      let s = G.b; for (let o = 0; o < T.length; o += 22) { let nd = 0; for (let d = 0; d < 3; d++) { const f = T[o + 2 * nd]; nd = 2 * nd + (f >= 0 && x[f] > T[o + 2 * nd + 1] ? 2 : 1); } s += T[o + 14 + nd - 7]; }
      acc += s;
    }
    out[i] = acc / k;
  }
  return out;
}

// ---------------- shown scores of every algorithm (research's vectorised mirror of E.algoEval) ----------------
// M = {k, L (ridge used as B, or null), G (gbt with cal, or null), cal: {D..Q}}; returns {A..Q: Float64Array(N)} (NaN = not scored)
function dispAll(DS, rows, M, tg, lag0, H) {
  const N = DS.N, out = {}, rule = lag0 ? tg.rule1 : tg.rule, mk = () => new Float32Array(N).fill(NaN); // integer scores: Float32 exact
  out.A = mk(); for (const i of rows) if (ok(rule[i])) out.A[i] = rule[i];
  if (M.L) out.B = H.scoreRows(DS, rows, M.L, rule, lag0);
  if (M.G) { const raw = gbtPredict(DS, rows, M.G, M.G.smooth || 1, lag0, H); out.C = mk(); for (const i of rows) out.C[i] = Math.round(Math.max(0, Math.min(100, E.calMap(M.G.cal, raw[i])))); }
  NAT.forEach((a, n) => {
    const c = M.cal && M.cal[a], o = out[a] = mk(), q = NATQ[n];
    for (const i of rows) { const m = natMean(DS, i, q, lag0, M.k); if (ok(m)) o[i] = Math.round(Math.max(0, Math.min(100, c ? E.calMap(c, m) : m))); }
  });
  const XS = lag0 ? DS.XS1 : DS.XS0;
  if (XS) XSA.forEach((a, q) => {
    const c = M.cal && M.cal[a], o = out[a] = mk();
    for (const i of rows) { const v = XS[i * XSA.length + q]; if (ok(v)) o[i] = Math.round(Math.max(0, Math.min(100, c ? E.calMap(c, v) : v))); }
  });
  return out;
}
const alAt = (disp, i) => { const al = {}; for (const a of ALG) if (disp[a] && ok(disp[a][i])) al[a] = disp[a][i]; return al; };
// raw (pre-calibration) value of an algorithm: native mean / snapshot value
function rawOf(DS, i, a, k) { const n = NAT.indexOf(a); if (n >= 0) return natMean(DS, i, NATQ[n], 0, k); const q = XSA.indexOf(a); return q >= 0 && DS.XS0 ? DS.XS0[i * XSA.length + q] : NaN; }

// fit the per-algorithm calibration (C–Q → current app score distribution) and percentile tables on rows S
function stageTables(DS, Srows, M, tg, H) {
  if (M.G && !M.G.f.length) M.G = null;
  if (M.G) { const raw = gbtPredict(DS, Srows, M.G, M.G.smooth || 1, 0, H); M.G.cal = calTable(Srows.map(i => raw[i]), Srows.map(i => tg.base[i]), 6); if (!M.G.cal) M.G = null; }
  M.cal = {};
  for (const a of [...NAT, ...XSA]) { const c = calTable(Srows.map(i => rawOf(DS, i, a, M.k)), Srows.map(i => tg.base[i]), 4); if (c) M.cal[a] = c; }
  const d = dispAll(DS, Srows, M, tg, 0, H); M.q = {};
  for (const a of ALG) if (d[a]) { const x = qTable(Srows.map(i => d[a][i]), 2); if (x) M.q[a] = x; }
  return d;
}

// ---------------- combination methods (fitted on rows R of the inner validation; P = percentile columns, reg = regime share) ----------------
// each returns an S-like object {w, wr?, sg?} usable by E.ensRawOf (with q tables of the stage)
function fitComb(method, ctx, R) {
  const { DS, H, tg, h, div, q, use, reg, pctOf } = ctx, icA = {};
  const icOfDisp = (a, rows) => H.scoreIC(DS, rows, div[a], tg.y, h).ic;
  for (const a of use) icA[a] = icOfDisp(a, R);
  const pos = use.filter(a => ok(icA[a]) && icA[a] > 0).sort((x, y) => icA[y] - icA[x] || (x < y ? -1 : 1));
  const eqW = list => list.length ? Object.fromEntries(list.map(a => [a, +(1 / list.length).toFixed(4)])) : null;
  if (method === 'single') return pos.length ? { w: { [pos[0]]: 1 } } : null;
  if (method === 'top3') return pos.length ? { w: eqW(pos.slice(0, 3)) } : null;
  if (method === 'eq') return pos.length ? { w: eqW(pos) } : null;
  if (method === 'fwd') {
    let sel = [], best = -Infinity;
    while (sel.length < 6) {
      let pick = null, pIc = best;
      for (const a of pos) { if (sel.includes(a)) continue; const ic = combIC(ctx, { w: eqW([...sel, a]) }, R); if (ok(ic) && ic > pIc + (sel.length ? 0.002 : 0)) { pIc = ic; pick = a; } }
      if (!pick) break; sel.push(pick); best = pIc;
    }
    return sel.length ? { w: eqW(sel) } : null;
  }
  if (method === 'regime') {
    if (!pos.length) return null; const up = R.filter(i => reg[i] >= 0.5), dn = R.filter(i => ok(reg[i]) && reg[i] < 0.5);
    if (up.length < 100 || dn.length < 100) return null;
    const wr = {}; for (const [k, rr] of [['up', up], ['dn', dn]]) { const l = use.filter(a => { const ic = icOfDisp(a, rr); return ok(ic) && ic > 0; }); if (!l.length) return null; wr[k] = eqW(l); }
    return { w: eqW(pos), wr };
  }
  if (method === 'stack') {
    const cols = use.map(a => R.map(i => pctOf(a, i))), y = R.map(i => ok(tg.yr[i]) ? tg.yr[i] : 0), w = nnls(cols, y), s = w.reduce((x, z) => x + z, 0);
    if (!(s > 0)) return null; const W = Object.fromEntries(use.map((a, k) => [a, +(w[k] / s).toFixed(4)]).filter(x => x[1] > 0)); return Object.keys(W).length ? { w: W } : null;
  }
  if (method === 'gbt') {
    const names = [...use.map(a => 'p' + a), 'reg'], p = names.length, PDS = { N: DS.N, NF: p, names, X: new Float32Array(DS.N * p).fill(NaN), day: DS.day };
    for (const i of R) { use.forEach((a, k) => { if (ok(div[a][i])) PDS.X[i * p + k] = pctOf(a, i); }); PDS.X[i * p + p - 1] = reg[i]; }
    const g = gbtFit(PDS, R, tg.yr, names.map((_, j) => j), { nTrees: 60, seed: 23, minLeaf: Math.max(100, Math.floor(R.length / 40)) }, H);
    return g ? { w: eqW(pos.length ? pos : use), sg: g.G } : null;
  }
  return null;
}
function combIC(ctx, S, rows) { const { DS, H, tg, h, div, q, reg } = ctx, SS = Object.assign({ q }, S), sc = new Float64Array(DS.N).fill(NaN); for (const i of rows) sc[i] = E.ensRawOf(SS, alAt(div, i), { reg: reg[i] }); return H.scoreIC(DS, rows, sc, tg.y, h).ic; }

async function run(DS, CV, X) {
  const { H, log, HZS, COST, MIN_IC_GAIN, MIN_T, liq, SCOPE, newLin, newTh, champLin, ck, meta, markDone, stage } = X, t0 = Date.now();
  const P90MAX = X.STAB_P90_MAX || 6, NOWD = (X.NOW || new Date()).toISOString().slice(0, 10);
  const f3 = x => ok(x) ? (x >= 0 ? '+' : '') + x.toFixed(3) : '  n/a ', f2 = x => ok(x) ? (x >= 0 ? '+' : '') + x.toFixed(2) : ' n/a', pc = x => ok(x) ? (100 * x).toFixed(0) + '%' : 'n/a';
  const pad = (s, n) => String(s).padEnd(n), lpad = (s, n) => String(s).padStart(n), r3 = x => ok(x) ? +x.toFixed(3) : null, r4 = x => ok(x) ? +x.toFixed(4) : null;
  const K = Math.max(1, Math.min(+ENV.ENS_K || 5, DS.NL1 - 1)), HZON = new Set((ENV.ENS_HZ || HZS.join(',')).split(',').map(s => s.trim()));
  const ens = {}, league = {}, conv = {}, lines = {};
  const say = x => log(x);
  say(`\n==================== ALGORITHMS (multi-algorithm ensemble) ====================`);
  say(`${ALG.map(a => a + ' ' + E.ALGO_LBL[a]).join(' · ')}`);
  say(`C–H, J, L–O: mean over the last ${K} bars; I, K, P, Q: cross-sectional snapshot (E.xsSnapshot, ${E.ALGO_K} bars, the scan's row.xs); all quantile-mapped onto the current app score distribution (train rows). agree = # algorithms ≥ their own BUY cut.`);
  say(`Combination picked on the INNER split of each train window by a 2-way time cross-fit: ${METH.join(' · ')} (simplest within 0.002 of the best cross-fit IC). Gate: beat the current app score OOS in both folds (IC + ${MIN_IC_GAIN}, top decile after cost), p90 |Δ| ≤ min(${P90MAX}, current + 1), F1 t ≥ ${MIN_T}, engine parity.`);
  say(`Columns per fold (F1 | F2 test): IC = OOS rank-IC vs forward ATR return · top = top-decile after ${COST}% cost · hit = top decile hit T1 before stop · stab = day-over-day |Δscore| mean / p90 (F1 test).`);
  const REG0 = regArr(DS, H, 0, K), REG1 = regArr(DS, H, 1, K);
  let hi = 0;
  for (const hz of HZS) {
    hi++;
    const cv = CV[hz]; if (!cv || !cv.tg || !HZON.has(hz)) continue;
    const ckKey = 'ens:' + hz;
    if (ck && meta && meta.done.includes(ckKey)) { const sv = await ck.get(ckKey); if (sv) { sv.log.forEach(say); if (sv.ens) ens[hz] = sv.ens; if (sv.league) league[hz] = sv.league; if (sv.line) lines[hz] = sv.line; if (sv.conv) conv[hz] = sv.conv; continue; } }
    if (stage) await stage(0.62 + 0.26 * (hi - 1) / HZS.length, 'algorithms ' + hz);
    const Ln = X.setLog ? X.setLog() : 0;
    const res = horizon(hz);
    if (ck) { await ck.put(ckKey, { log: X.logSince ? X.logSince(Ln) : [], ens: ens[hz] || null, league: league[hz] || null, line: lines[hz] || null, conv: conv[hz] || null }); await markDone(ckKey); }
    void res;
  }
  say(`\nensemble runtime ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  return { ens, league, conv, lines };

  function horizon(hz) {
    const cv = CV[hz], tg = cv.tg, h = cv.h, T = cv.T, all = cv.all, appLin = !!(newLin[hz] || champLin[hz]);
    const cutApp = E.cuts(hz).buy, cut = { A: 58, B: newTh[hz] ? newTh[hz].buy : appLin ? cutApp : 58 }; for (const a of ['C', ...NAT, ...XSA]) cut[a] = cutApp;
    const cand = DS.names.map((k, j) => j).filter(j => SCOPE.has(E.featScope(DS.names[j])) && !tg.exclude.has(DS.names[j]));
    let foldL = cv.foldL, bOpt = cv.bOpt || {}, prodB = cv.prodAny || null;
    if (!appLin) {
      foldL = {}; for (const f of ['F1', 'F2']) { const fit = H.fitModel(DS, cv.folds[f][0], tg, h, { k: K }); foldL[f] = fit ? fit.L : null; }
      bOpt = { k: K }; prodB = null;
      if (foldL.F1 && foldL.F2) { const s1 = new Set(foldL.F1.features), both = foldL.F2.features.filter(k => s1.has(k)), cols = (both.length >= 3 ? both : foldL.F2.features).map(k => DS.names.indexOf(k)); const fit = H.fitModel(DS, all, tg, h, { cols, k: K }); prodB = fit ? fit.L : null; }
    }
    say(`\n-- ${hz.toUpperCase()} · ${h} trading days · B = ${appLin ? 'lin (app model)' : `${K}-bar smoothed ridge fitted here (stored as ens.${hz}.lin)`} --`);
    const FR = {};
    for (const f of ['F1', 'F2']) {
      const [tr, te] = cv.folds[f]; if (tr.length < 500 || te.length < 200 || !foldL || !foldL[f]) { say(`   ${f}: not enough rows / no fold ridge`); continue; }
      const tf = Date.now();
      // ---- inner: B, C on the first 70% of the train window, everything measured on the last 30% ----
      const [it, iv] = H.timeSplit(DS, tr, 0.7, h);
      if (it.length < 300 || iv.length < 150) { say(`   ${f}: inner split too small`); continue; }
      const Lin = (H.fitModel(DS, it, tg, h, bOpt) || {}).L || null;
      const [ia, ib] = H.timeSplit(DS, it, 0.8, h), g0 = ia.length >= 300 && ib.length >= 100 ? gbtFit(DS, ia, tg.yr, cand, { evalRows: ib, evalY: tg.y, h, seed: 11 }, H) : null;
      const best = g0 ? g0.curve.filter(c => ok(c.ic)).sort((a, b) => b.ic - a.ic || a.n - b.n)[0] : null, nT = best ? best.n : GBT.trees;
      const Min = { k: K, L: Lin, G: g0 ? Object.assign(compactG(g0.G, nT), { smooth: K }) : null };
      stageTables(DS, it, Min, tg, H);
      const div = dispAll(DS, iv, Min, tg, 0, H), icIn = {};
      for (const a of ALG) if (div[a]) icIn[a] = H.scoreIC(DS, iv, div[a], tg.y, h).ic;
      const use = ALG.filter(a => div[a] && Min.q[a]);
      let S = null, why = '';
      if (use.some(a => ok(icIn[a]) && icIn[a] > 0)) {
        const ctx = { DS, H, tg, h, div, q: Min.q, use, reg: REG0, pctOf: (a, i) => ok(div[a][i]) ? E.calMap({ x: Min.q[a], y: Q41 }, div[a][i]) : 0.5 };
        const [v1, v2] = H.timeSplit(DS, iv, 0.5, 0), cfIC = {};
        for (const m of METH) {
          const cf = []; for (const [a, b] of [[v1, v2], [v2, v1]]) { if (a.length < 100 || b.length < 100) continue; const Sm = fitComb(m, ctx, a); if (Sm) cf.push(combIC(ctx, Sm, b)); }
          cfIC[m] = cf.length === 2 && cf.every(ok) ? (cf[0] + cf[1]) / 2 : NaN;
        }
        const top = Math.max(...METH.map(m => ok(cfIC[m]) ? cfIC[m] : -Infinity));
        const method = METH.find(m => ok(cfIC[m]) && cfIC[m] >= top - 0.002) || null;
        const Sf = method ? fitComb(method, ctx, iv) : null;
        if (Sf) S = Object.assign({ method, icIn, cfIC, nT }, Sf); else why = 'no combination could be fitted';
      } else why = 'no algorithm had a positive train IC';
      // ---- full train window ----
      const g1 = g0 ? gbtFit(DS, tr, tg.yr, cand, { nTrees: nT, seed: 13 }, H) : null;
      const M = { k: K, L: foldL[f], G: g1 ? Object.assign(g1.G, { smooth: K }) : null };
      const dTr = stageTables(DS, tr, M, tg, H);
      const SS = Object.assign({ k: K, cut, q: M.q }, S ? { w: S.w, method: S.method } : {}, S && S.wr ? { wr: S.wr } : {}, S && S.sg ? { sg: S.sg } : {});
      if (S) dropMissing(SS);
      if (S) { const raw = tr.map(i => E.ensRawOf(SS, alAt(dTr, i), { reg: REG0[i] })); SS.ecal = calTable(raw, tr.map(i => tg.base[i]), 6); if (!SS.ecal) { delete SS.w; why = 'ensemble calibration failed'; } }
      // ---- scores on ALL rows (conviction needs train + test), test at bar n−1 for stability ----
      const d0 = dispAll(DS, all, M, tg, 0, H), d1 = dispAll(DS, te, M, tg, 1, H);
      const e0 = new Float64Array(DS.N).fill(NaN), e1 = new Float64Array(DS.N).fill(NaN), ag = new Float32Array(DS.N).fill(NaN), agOf = new Float32Array(DS.N).fill(NaN);
      for (const i of all) { const al = alAt(d0, i), A = E.agreeOf(SS, al); ag[i] = A.n; agOf[i] = A.of; if (SS.w) e0[i] = E.ensOf(SS, al, { reg: REG0[i] }); }
      if (SS.w) for (const i of te) e1[i] = E.ensOf(SS, alAt(d1, i), { reg: REG1[i] });
      const base = appLin ? d0.B : tg.rule, base1 = appLin ? d1.B : tg.rule1;
      const per = {}; for (const a of ALG) if (d0[a]) per[a] = { ev: H.evalAll(DS, te, d0[a], tg, h, COST, liq), st: H.stab(te, d0[a], d1[a]) };
      FR[f] = { tr, te, M, SS, S, why, d0, e0, e1, ag, agOf, per, ens: SS.w ? { ev: H.evalAll(DS, te, e0, tg, h, COST, liq), st: H.stab(te, e0, e1) } : null,
        base: { ev: H.evalAll(DS, te, base, tg, h, COST, liq), st: H.stab(te, base, base1) }, app: { ev: H.evalAll(DS, te, tg.base, tg, h, COST, liq), st: H.stab(te, tg.base, tg.base1) }, secs: (Date.now() - tf) / 1000 };
    }
    if (!FR.F1 || !FR.F2) { lines[hz] = `${pad(hz, 7)} ensemble: folds incomplete — keep current`; say('   folds incomplete'); return; }
    // ---- league table ----
    const sl = s => `${lpad(s.mean.toFixed(1), 4)} / ${lpad(s.p90.toFixed(0), 2)}`;
    say(`   ${pad('algo', 30)} ${pad('IC F1 | F2', 16)} ${pad('top a.c. F1 | F2', 18)} ${pad('hit F1|F2', 10)} ${pad('stab F1', 9)} ${pad('train IC F1|F2', 16)} weight F1|F2`);
    const row = (nm, a, b, extra) => `   ${pad(nm, 30)} ${f3(a.ev.ic.ic)} | ${f3(b.ev.ic.ic)}  ${lpad(f2(a.ev.p.top.ac) + '%', 7)} | ${lpad(f2(b.ev.p.top.ac) + '%', 7)}  ${lpad(pc(a.ev.p.top.hit), 3)}|${lpad(pc(b.ev.p.top.hit), 3)}   ${sl(a.st)}  ${extra || ''}`;
    const wOf = (f, a) => { const s = FR[f].SS; if (!s.w) return '-'; if (s.sg) return s.sg.f.includes('p' + a) ? 'tree' : '0'; if (s.wr) return `${((s.wr.up[a] || 0)).toFixed(2)}/${((s.wr.dn[a] || 0)).toFixed(2)}`; return (s.w[a] || 0).toFixed(2); };
    for (const a of ALG) { if (!FR.F1.per[a] || !FR.F2.per[a]) continue; const ti = f => FR[f].S ? f3(FR[f].S.icIn[a]) : ' n/a ';
      say(row(`${a} ${E.ALGO_LBL[a]}`, FR.F1.per[a], FR.F2.per[a], `${ti('F1')} | ${ti('F2')}   ${wOf('F1', a)} | ${wOf('F2', a)}`)); }
    if (FR.F1.ens && FR.F2.ens) say(row(`COMBINED (${FR.F1.SS.method} | ${FR.F2.SS.method})`, FR.F1.ens, FR.F2.ens, `C trees ${FR.F1.S.nT}/${FR.F2.S.nT}`));
    say(row(appLin ? 'baseline: fold ridge (OOS)' : 'baseline: rule (= app)', FR.F1.base, FR.F2.base));
    say(row('current app (champion)', FR.F1.app, FR.F2.app, appLin ? 'in-sample on test years — shown, not gated on' : ''));
    for (const f of ['F1', 'F2']) if (FR[f].S) say(`   ${f} inner cross-fit IC by method: ${METH.map(m => `${m} ${f3(FR[f].S.cfIC[m])}`).join(' · ')} → ${FR[f].S.method}`);
    const pres = ALG.filter(a => FR.F1.d0[a]), corr = {};
    say(`   correlation of scores (mean per-day Spearman, F1 test): ${pres.map(a => lpad(a, 6)).join('')}`);
    for (const a of pres) { const cells = pres.map(b => { if (a === b) return lpad('1', 6); const k = a < b ? a + b : b + a; if (corr[k] == null) corr[k] = r3(H.scoreIC(DS, FR.F1.te, FR.F1.d0[a], FR.F1.d0[b], 1).ic); return lpad(ok(corr[k]) ? corr[k].toFixed(2) : 'n/a', 6); }); say(`      ${pad(a, 52)}${cells.join('')}`); }
    // ---- gate ----
    const gw = [];
    for (const f of ['F1', 'F2']) {
      const x = FR[f]; if (!x.ens) { gw.push(`${f}: no ensemble (${x.why || 'n/a'})`); continue; }
      if (!(x.ens.ev.ic.ic > x.base.ev.ic.ic + MIN_IC_GAIN && x.ens.ev.ic.ic > 0)) gw.push(`${f} IC ${f3(x.ens.ev.ic.ic)} ≤ ${f3(x.base.ev.ic.ic)}`);
      if (!(x.ens.ev.p.top.ac > x.base.ev.p.top.ac)) gw.push(`${f} top ${f2(x.ens.ev.p.top.ac)}% ≤ ${f2(x.base.ev.p.top.ac)}%`);
      if (!(x.ens.st.p90 <= Math.min(P90MAX, x.app.st.p90 + 1))) gw.push(`${f} stability p90 ${x.ens.st.p90.toFixed(0)} > min(${P90MAX}, current ${x.app.st.p90.toFixed(0)} + 1)`);
    }
    if (FR.F1.ens && !(FR.F1.ens.ev.ic.tAdj >= MIN_T)) gw.push(`F1 t ${ok(FR.F1.ens.ev.ic.tAdj) ? FR.F1.ens.ev.ic.tAdj.toFixed(1) : 'n/a'} < ${MIN_T}`);
    // ---- production: B = the app's ridge (or research's refit), C refit on all rows with F2's tree count, F2's combination ----
    const Lp = newLin[hz] || champLin[hz] || prodB, nTp = FR.F2.S ? FR.F2.S.nT : GBT.trees;
    const gp = gbtFit(DS, all, tg.yr, cand, { nTrees: nTp, seed: 17 }, H);
    const MP = { k: K, L: Lp, G: gp ? Object.assign(gp.G, { smooth: K }) : null }, dP = stageTables(DS, all, MP, tg, H);
    const SP = { k: K, cut, cal: MP.cal, q: MP.q };
    if (MP.G) SP.gbt = MP.G; if (!appLin && prodB) SP.lin = prodB;
    if (FR.F2.SS.w) {
      SP.w = FR.F2.SS.w; SP.method = FR.F2.SS.method; if (FR.F2.SS.wr) SP.wr = FR.F2.SS.wr; if (FR.F2.SS.sg) SP.sg = FR.F2.SS.sg; dropMissing(SP);
      const raw = all.map(i => E.ensRawOf(SP, alAt(dP, i), { reg: REG0[i] })); SP.ecal = calTable(raw, all.map(i => tg.base[i]), 6);
      if (!SP.ecal || !Object.keys(SP.w).length) { delete SP.w; delete SP.ecal; delete SP.method; delete SP.wr; delete SP.sg; gw.push('production ensemble calibration failed'); }
    }
    // engine parity on a sample (bar n and bar n−1): E.algoEval / E.agreeOf / E.ensOf on reconstructed frames == research's scores
    const smp = all.filter((_, k) => k % Math.max(1, Math.floor(all.length / 250)) === 0), dP1 = dispAll(DS, smp, MP, tg, 1, H); let bad = 0, nPar = 0;
    const kF = Math.max(K, E.linK(Lp));
    for (const [lag, dd, RG] of [[0, dP, REG0], [1, dP1, REG1]]) for (const i of smp) {
      const FV = [], NA = []; for (let t = 0; t < kF && lag + t < DS.NL1; t++) FV.push(H.frameObj(DS, i, lag + t));
      for (let t = 0; t < K; t++) { const o = {}; NAT.forEach((a, n) => { o[a] = DS.AL[DS.FRM[lag + t][i] * DS.NREC + NATQ[n]]; }); NA.push(o); }
      const XS = JSON.parse(JSON.stringify(H.xsOf(DS, i, lag) || {})); // as stored in a scan row (JSON)
      const al = E.algoEval({ rule: (lag ? tg.rule1 : tg.rule)[i], FV, NA, XS }, SP, Lp), want = alAt(dd, i); nPar++;
      if (ALG.some(a => (al[a] == null) !== (want[a] == null) || (al[a] != null && al[a] !== want[a]))) bad++;
      else if (SP.w && E.ensOf(SP, al, { reg: RG[i] }) !== E.ensOf(SP, want, { reg: RG[i] })) bad++;
    }
    if (bad) gw.push(`PARITY ${bad} MISMATCHES`);
    const adopt = (!gw.length || (!!ENV.ENS_FORCE && !bad)) && !!SP.w && !!FR.F1.ens && !!FR.F2.ens;
    SP.adopted = adopt; SP.date = NOWD;
    if (adopt) SP.calib = H.calibBins(DS, FR.F1.te, FR.F1.e0, T);
    if (!E.ensOk(SP)) throw new Error('ens.' + hz + ' failed engine validation');
    ens[hz] = SP;
    say(`   engine parity (E.algoEval / E.agreeOf / E.ensOf on reconstructed frames + snapshot vs research, production models, bar n and n−1): ${nPar} rows, ${bad ? bad + ' MISMATCHES' : 'all match'}`);
    const wP = !SP.w ? '-' : SP.sg ? `trees on ${SP.sg.f.join(', ')}` : SP.wr ? `up ${Object.entries(SP.wr.up).map(([a, w]) => `${a} ${w.toFixed(2)}`).join(' · ')} / down ${Object.entries(SP.wr.dn).map(([a, w]) => `${a} ${w.toFixed(2)}`).join(' · ')}` : Object.entries(SP.w).map(([a, w]) => `${a} ${w.toFixed(2)}`).join(' · ');
    lines[hz] = `${pad(hz, 7)} ensemble ${adopt ? (gw.length ? 'FORCED (gate FAILED; ENS_FORCE testing only)' : 'ADOPT') : 'keep current'} · method ${SP.method || '-'} · ${FR.F1.ens ? `OOS IC F1 ${f3(FR.F1.ens.ev.ic.ic)} vs ${f3(FR.F1.base.ev.ic.ic)} · F2 ${f3(FR.F2.ens ? FR.F2.ens.ev.ic.ic : NaN)} vs ${f3(FR.F2.base.ev.ic.ic)} · top a.c. F1 ${f2(FR.F1.ens.ev.p.top.ac)}% vs ${f2(FR.F1.base.ev.p.top.ac)}% · F2 ${f2(FR.F2.ens ? FR.F2.ens.ev.p.top.ac : NaN)}% vs ${f2(FR.F2.base.ev.p.top.ac)}% · p90 |Δ| ${FR.F1.ens.st.p90.toFixed(0)}/${FR.F2.ens ? FR.F2.ens.st.p90.toFixed(0) : '?'} vs current ${FR.F1.app.st.p90.toFixed(0)}/${FR.F2.app.st.p90.toFixed(0)} · ` : ''}weights ${wP}${gw.length ? ' · ' + gw.join(', ') : ''}`;
    say(`   GATE ${hz}: ${gw.length ? 'FAIL · ' + gw.join(' · ') : 'PASS'}${adopt && gw.length ? ' (ENS_FORCE: adopted anyway — testing only)' : ''} · fold runtime ${FR.F1.secs.toFixed(0)}s / ${FR.F2.secs.toFixed(0)}s`);
    // ---- outputs: league table (model.research.algos), conviction inputs ----
    const m2 = (a, b) => ok(a) && ok(b) ? (a + b) / 2 : NaN, fold = x => ({ IC: r4(x.ev.ic.ic), top: r3(x.ev.p.top.ac), hit: r3(x.ev.p.top.hit), stab: r3(x.st.p90), stabMean: r3(x.st.mean) });
    const perAlgo = {};
    for (const a of ALG) { const A1 = FR.F1.per[a], A2 = FR.F2.per[a]; if (!A1 || !A2 || !ok(A1.ev.ic.ic) || !ok(A2.ev.ic.ic)) continue; // not scored (e.g. K without industry data)
      perAlgo[a] = { name: E.ALGO_LBL[a], IC: r4(m2(A1.ev.ic.ic, A2.ev.ic.ic)), top: r3(m2(A1.ev.p.top.ac, A2.ev.p.top.ac)), hit: r3(m2(A1.ev.p.top.hit, A2.ev.p.top.hit)), stab: r3(Math.max(A1.st.p90, A2.st.p90)), stabMean: r3(m2(A1.st.mean, A2.st.mean)),
        weight: SP.w ? r4(SP.w[a] || 0) : 0, cut: cut[a], f1: fold(A1), f2: fold(A2) }; }
    const rank = Object.entries(perAlgo).filter(x => ok(x[1].f1.top) && ok(x[1].f2.top)).sort((x, y) => (Math.min(y[1].f1.top, y[1].f2.top) - Math.min(x[1].f1.top, x[1].f2.top)) || (y[1].IC - x[1].IC)).map(x => x[0]);
    say(`   league (worst-fold top decile after cost): ${rank.map((a, k) => `${k + 1}. ${a} ${f2(Math.min(perAlgo[a].f1.top, perAlgo[a].f2.top))}%`).join(' · ')}`);
    league[hz] = { perAlgo, rank, corr, adopted: adopt, method: SP.method || null, methods: { F1: FR.F1.S ? FR.F1.S.cfIC : null, F2: FR.F2.S ? FR.F2.S.cfIC : null }, why: gw.length ? gw.join(' · ') : 'beat the current app score out of sample in both folds, stability within the cap', k: K,
      ensemble: FR.F1.ens && FR.F2.ens ? { method: SP.method || null, IC: r4(m2(FR.F1.ens.ev.ic.ic, FR.F2.ens.ev.ic.ic)), top: r3(m2(FR.F1.ens.ev.p.top.ac, FR.F2.ens.ev.p.top.ac)), hit: r3(m2(FR.F1.ens.ev.p.top.hit, FR.F2.ens.ev.p.top.hit)), stab: r3(Math.max(FR.F1.ens.st.p90, FR.F2.ens.st.p90)),
        f1: fold(FR.F1.ens), f2: fold(FR.F2.ens), base: { f1: fold(FR.F1.base), f2: fold(FR.F2.base), what: appLin ? 'fold ridge (OOS analogue of the app score)' : 'rule score' }, app: { f1: fold(FR.F1.app), f2: fold(FR.F2.app) } } : null,
      note: 'backtest on daily bars (walk-forward, out of sample), not live results' };
    const scP = new Float32Array(DS.N).fill(NaN), agP = new Float32Array(DS.N).fill(NaN), ofP = new Float32Array(DS.N).fill(NaN);
    for (const i of all) { const al = alAt(dP, i), A = E.agreeOf(SP, al); agP[i] = A.n; ofP[i] = A.of; if (SP.w) scP[i] = E.ensOf(SP, al, { reg: REG0[i] }); }
    const f32 = a => Float32Array.from(a);
    conv[hz] = { adopted: adopt, sc: { F1: f32(FR.F1.e0), F2: f32(FR.F2.e0), P: scP }, ag: { F1: FR.F1.ag, F2: FR.F2.ag, P: agP }, agOf: { F1: FR.F1.agOf, F2: FR.F2.agOf, P: ofP } };
    return true;
  }
}
// algorithms without a percentile table can't be combined: drop them from the weights (and the trees' inputs must all have tables)
function dropMissing(S) {
  const has = a => Array.isArray(S.q[a]); if (S.w) S.w = Object.fromEntries(Object.entries(S.w).filter(([a]) => has(a)));
  if (S.wr) for (const r of ['up', 'dn']) S.wr[r] = Object.fromEntries(Object.entries(S.wr[r]).filter(([a]) => has(a)));
  if (S.sg && !S.sg.f.every(k => k === 'reg' || has(k.slice(1)))) { delete S.sg; if (S.method === 'gbt') S.method = 'eq'; }
}

return { run, configure, natMean, gbtFit, gbtPredict, compactG, dispAll, stageTables, nnls, alAt, regArr, fitComb, combIC, GBT, METHODS };
});
