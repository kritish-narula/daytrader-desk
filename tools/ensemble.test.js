// Unit + parity checks for the multi-algorithm ensemble (www/engine.js E.algoNative / E.algoEval / E.gbt* / E.ensOf, tools/ensemble.js).
// Run: node tools/ensemble.test.js
const assert = require('assert');
const R = require('./research.js'), X = require('./ensemble.js'), E = require('../www/engine.js');
let pass = 0; const t = (name, fn) => { fn(); pass++; console.log('ok  ', name); };
const ok = x => typeof x === 'number' && isFinite(x), isInt = x => Number.isInteger(x);
const bars = (N, sd0, drift = 0.0005) => { let sd = sd0; const r = () => { sd = (sd * 16807) % 2147483647; return sd / 2147483647; }; const D = { t: [], o: [], h: [], l: [], c: [], v: [] }; let p = 300;
  for (let i = 0; i < N; i++) { const op = p * (1 + (r() - 0.5) * 0.01); p *= Math.exp(drift + (r() - 0.5) * 0.04); D.t.push(1.6e9 + i * 86400); D.o.push(op); D.c.push(p); D.h.push(Math.max(op, p) * (1 + r() * 0.01)); D.l.push(Math.min(op, p) * (1 - r() * 0.01)); D.v.push(Math.round(1e6 * (0.5 + r()))); }
  return D; };
const slice = (D, n) => Object.fromEntries(Object.entries(D).map(([k, v]) => [k, Array.isArray(v) ? v.slice(0, n) : v]));

// ---------------- D–H formulas: ranges and edge cases ----------------
t('algoNative: 0–100 when history allows, NaN on short history; deterministic', () => {
  const D = bars(400, 3), I = E.indicators(D);
  const a = E.algoNative(I, 399); for (const k of E.ALGO_NAT) assert(ok(a[k]) && a[k] >= 0 && a[k] <= 100, k + ' ' + a[k]);
  assert.deepStrictEqual(E.algoNative(I, 399), a, 'deterministic');
  const s = E.algoNative(I, 40); assert(E.ALGO_NAT.every(k => isNaN(s[k])), 'i < 60 → all NaN');
  const m = E.algoNative(I, 140); assert(isNaN(m.D) && isNaN(m.E) && isNaN(m.F) && ok(m.G) && ok(m.H), 'D needs 147 bars, E/F 200, G 130');
});
t('algoNative edge cases: zero volume → H not scored; flat (circuit) bars, a 10× split gap and a zero price stay finite / NaN, never throw', () => {
  const D = bars(400, 5); D.v = D.v.map(() => 0); const I = E.indicators(D), a = E.algoNative(I, 399);
  assert(isNaN(a.H), 'no volume → H NaN'); assert(ok(a.D) && ok(a.F));
  const F = bars(400, 6); for (let j = 300; j < 400; j++) { F.o[j] = F.h[j] = F.l[j] = F.c[j] = F.c[299]; } // locked circuit: flat bars
  const b = E.algoNative(E.indicators(F), 399); for (const k of E.ALGO_NAT) assert(ok(b[k]) && b[k] >= 0 && b[k] <= 100, 'flat ' + k + ' ' + b[k]);
  const S = bars(400, 7); for (let j = 350; j < 400; j++) { S.o[j] /= 10; S.h[j] /= 10; S.l[j] /= 10; S.c[j] /= 10; } // unadjusted 1:10 split
  const c = E.algoNative(E.indicators(S), 399); for (const k of E.ALGO_NAT) assert(ok(c[k]) && c[k] >= 0 && c[k] <= 100, 'split ' + k);
  const Z = bars(400, 8); Z.c[399] = 0; const z = E.algoNative(E.indicators(Z), 399); assert(E.ALGO_NAT.every(k => isNaN(z[k])), 'zero price → not scored');
});
t('algoNative direction: a steady low-vol uptrend scores high on D, F, G; a downtrend low', () => {
  const mk = dr => { const D = { t: [], o: [], h: [], l: [], c: [], v: [] }; let p = 100; for (let i = 0; i < 400; i++) { const o = p; p *= Math.exp(dr + 0.004 * Math.sin(i / 3)); D.t.push(1.6e9 + i * 86400); D.o.push(o); D.c.push(p); D.h.push(Math.max(o, p) * 1.003); D.l.push(Math.min(o, p) * 0.997); D.v.push(1e6 + (p > o ? 3e5 : 0)); } return D; };
  const up = E.algoNative(E.indicators(mk(0.002)), 399), dn = E.algoNative(E.indicators(mk(-0.002)), 399);
  for (const k of ['D', 'F', 'G']) assert(up[k] > 70 && dn[k] < 40, `${k}: up ${up[k]} / down ${dn[k]}`);
  assert(up.H > 55, 'H likes up-volume ' + up.H);
});

// ---------------- C: boosted trees ----------------
// mini dataset: synthetic stocks recorded exactly like research.js collect() (E.featuresAt + E.algoNative at lags 0..5)
function miniDS(nStocks, N, i0, step = 1) {
  const names = [], col = new Map(), rows = [], NLAG = 5;
  const colOf = k => { let j = col.get(k); if (j == null) { j = names.length; col.set(k, j); names.push(k); } return j; };
  for (const q of E.FEATS) colOf(q.k);
  const stocks = [];
  for (let s = 0; s < nStocks; s++) {
    const D = bars(N, 101 + s * 7, 0.0003 * (s % 3)), I = E.indicators(D), cache = new Map(), frame = j => { let f = cache.get(j); if (!f) { f = E.featuresAt(I, j); f.al = E.algoNative(I, j); cache.set(j, f); } return f; };
    stocks.push(D);
    for (let i = i0; i < N - 10; i += step) {
      const fr = []; for (let tt = 0; tt <= NLAG; tt++) fr.push(frame(i - tt));
      const xs = fr.map(q => { const a = new Float64Array(160).fill(NaN); for (const [k, v] of Object.entries(q.F)) a[colOf(k)] = v; return a; });
      rows.push({ d: i, s, i, xs, al: X.recordNatives(fr.map(q => q.al)), rule: fr[0].rule, rule1: fr[1].rule, fwd: (D.c[i + 10] / D.c[i] - 1) * 100 });
    }
  }
  rows.sort((a, b) => a.d - b.d || a.s - b.s);
  const NF = names.length, Nr = rows.length, isF = names.map(k => k.startsWith('f.'));
  const put = (A, x, r) => { for (let j = 0; j < NF; j++) { let v = x[j]; if (!ok(v) && isF[j]) v = 0; A[r * NF + j] = v; } };
  const Xm = new Float64Array(Nr * NF), XL = Array.from({ length: NLAG }, () => new Float64Array(Nr * NF));
  rows.forEach((r, k) => { put(Xm, r.xs[0], k); for (let tt = 1; tt <= NLAG; tt++) put(XL[tt - 1], r.xs[tt], k); });
  const DS = { N: Nr, NF, names, X: Xm, XL, NL: NLAG, day: Int32Array.from(rows, r => r.d), stock: Int32Array.from(rows, r => r.s), rows };
  const groups = []; for (let a = 0; a < Nr;) { let b = a; while (b < Nr && DS.day[b] === DS.day[a]) b++; groups.push([a, b]); a = b; } DS.groups = groups;
  X.packNatives(DS, rows);
  return { DS, stocks };
}
const Hh = { scoreRows: R.scoreRows, xAt: R.xAt, scoreIC: (DS, sub, sc, y) => ({ ic: R.spearman(sub.filter(i => ok(sc[i]) && ok(y[i])).map(i => sc[i]), sub.filter(i => ok(sc[i]) && ok(y[i])).map(i => y[i])) }) };
const M0 = miniDS(6, 520, 300, 1), DS = M0.DS, all = Array.from({ length: DS.N }, (_, i) => i);
t('gbtFit learns a known non-linear target; gbtPredict == E.gbtRaw (research vs engine) on every row; compact + valid', () => {
  const j1 = DS.names.indexOf('rsi'), j2 = DS.names.indexOf('ret5'), y = new Float64Array(DS.N);
  for (let i = 0; i < DS.N; i++) y[i] = (DS.X[i * DS.NF + j1] > 55 ? 0.3 : -0.1) + (DS.X[i * DS.NF + j2] < -3 ? 0.2 : 0);
  const cand = DS.names.map((_, j) => j).filter(j => E.featScope(DS.names[j]) === 'stock');
  const g = X.gbtFit(DS, all, y, cand, { nTrees: 60, seed: 3 }, Hh); assert(g && g.G.t.length === 60 * 22 && g.G.f.includes('rsi'), 'model');
  const G = Object.assign(g.G, { cal: { x: [-1, 1], y: [0, 100] } }); assert(E.gbtOk(G), 'engine accepts it');
  const pr = X.gbtPredict(DS, all, G, 1, 0, Hh); let bad = 0, se = 0, s0 = 0; const my = y.reduce((a, b) => a + b, 0) / y.length;
  for (const i of all) { const F = {}; DS.names.forEach((nm, j) => { F[nm] = DS.X[i * DS.NF + j]; }); if (E.gbtRaw(G, F) !== pr[i]) bad++; se += (y[i] - pr[i]) ** 2; s0 += (y[i] - my) ** 2; }
  assert.strictEqual(bad, 0, 'research vs engine'); assert(se < 0.5 * s0, `explains the target: ${(1 - se / s0).toFixed(2)}`);
  const g2 = X.gbtFit(DS, all, y, cand, { nTrees: 60, seed: 3 }, Hh); assert.deepStrictEqual(g2.G.t, g.G.t, 'deterministic');
  for (const bad2 of [Object.assign({}, G, { t: G.t.slice(0, 21) }), Object.assign({}, G, { imp: [] }), Object.assign({}, G, { t: G.t.map((v, k) => k === 0 ? 99 : v) }), Object.assign({}, G, { cal: null })]) assert(!E.gbtOk(bad2));
  const smooth = Object.assign({}, G, { smooth: 3 }), fr = [0, 1, 2].map(lag => { const F = {}; DS.names.forEach((nm, j) => { F[nm] = R.xAt(DS, lag)[50 * DS.NF + j]; }); return F; });
  assert.strictEqual(E.gbtScore(smooth, fr), Math.round(Math.max(0, Math.min(100, E.calMap(G.cal, (E.gbtRaw(G, fr[0]) + E.gbtRaw(G, fr[1]) + E.gbtRaw(G, fr[2])) / 3)))), 'smoothed = mean raw');
  assert.strictEqual(X.gbtPredict(DS, [50], G, 3, 0, Hh)[50], (E.gbtRaw(G, fr[0]) + E.gbtRaw(G, fr[1]) + E.gbtRaw(G, fr[2])) / 3);
});
t('nnls: non-negative, recovers positive weights, zeroes a harmful column', () => {
  let sd = 9; const r = () => { sd = (sd * 16807) % 2147483647; return sd / 2147483647 - 0.5; };
  const n = 3000, a = Array.from({ length: n }, r), b = Array.from({ length: n }, r), c = Array.from({ length: n }, r), y = a.map((x, k) => 2 * x + 1 * b[k] - 1.5 * c[k] + 0.01 * r());
  const w = X.nnls([a, b, c], y); assert(Math.abs(w[0] - 2) < 0.05 && Math.abs(w[1] - 1) < 0.05 && w[2] === 0, w.join());
});

// ---------------- research == engine (E.analyze on the same bars), every algorithm + agree + ensemble, bar n and bar n−1 ----------------
const LIN = (smooth) => Object.assign({ features: ['adx', 'volTr', 'ret5', 'clv5', 'turn', 'hi52', 'f.swing: Closed above #-day high', 'f.short: Active bullish setup (SMC / VCP / trend)'], weights: [0.3, 0.2, 0.25, 0.15, 0.1, 0.1, 0.2, 0.1], intercept: 0,
  mu: [25, 0, 0, 0.5, 8, -0.2, 0, 0], sd: [10, 0.3, 2, 0.3, 1, 0.2, 0.5, 0.5], lo: [5, -2, -10, 0, 5, -1, -1, -1], hi: [60, 2, 10, 1, 11, 0, 1, 1], mmu: 0, msd: 1, rmu: 50, rsd: 15, blend: 1, cal: { x: [-3, 0, 3], y: [0, 50, 100] } }, smooth ? { smooth } : {});
function buildEns(hz, Lb, adopted, nTrees = 40) {
  const h = ['swing', 'short', 'medium', 'long'].indexOf(hz), tg = { rule: Float64Array.from(DS.rows, r => r.rule[hz]), rule1: Float64Array.from(DS.rows, r => r.rule1[hz]), base: Float64Array.from(DS.rows, r => r.rule[hz]), yr: Float64Array.from(DS.rows, r => r.fwd) };
  const cand = DS.names.map((_, j) => j).filter(j => E.featScope(DS.names[j]) === 'stock'), g = X.gbtFit(DS, all, tg.yr, cand, { nTrees, seed: 5 + h }, Hh);
  const M = { k: 5, L: Lb, G: Object.assign(g.G, { smooth: 5 }) }; X.stageTables(DS, all, M, tg, Hh);
  const S = { k: 5, cal: M.cal, gbt: M.G, q: M.q, cut: { A: 58, B: 60, C: 55, D: 58, E: 58, F: 62, G: 58, H: 50 }, w: { A: 0.1, B: 0.2, C: 0.2, D: 0.15, E: 0.05, F: 0.1, G: 0.1, H: 0.1 }, method: 'stack', adopted }; S.w = Object.fromEntries(Object.entries(S.w).filter(([a]) => S.q[a]));
  const d = X.dispAll(DS, all, M, tg, 0, Hh); S.ecal = { x: [0.2, 0.5, 0.8], y: [20, 50, 85] };
  return { S, M, tg, d };
}
t('E.analyze / E.quick == research scoring for every algorithm, agree and the ensemble (bar n and n−1; lin as B, ens.lin as B, adopted and not)', () => {
  const lin = LIN(5), linM = LIN(3);
  const SW = buildEns('swing', lin, true), MD = buildEns('medium', linM, false);
  MD.S.lin = linM;
  const model = { v: 50, w: {}, calib: {}, lin: { swing: lin }, ens: { swing: SW.S, medium: MD.S } };
  assert(E.setModel(JSON.parse(JSON.stringify(model))), 'setModel'); assert(E.MODEL.ens.swing && E.MODEL.ens.medium, 'ens accepted');
  const H1 = { swing: X.dispAll(DS, all, SW.M, SW.tg, 1, Hh), medium: X.dispAll(DS, all, MD.M, MD.tg, 1, Hh) }, H0 = { swing: SW.d, medium: MD.d };
  let checks = 0, ensDiff = 0;
  for (let r = 0; r < DS.N; r += 37) {
    const row = DS.rows[r], D = M0.stocks[row.s];
    for (const [lag, Dx] of [[0, slice(D, row.i + 1)], [1, slice(D, row.i)]]) {
      const A = E.analyze(Dx), q = lag ? null : E.quick(Dx);
      for (const hz of ['swing', 'medium']) {
        const want = X.alAt(lag ? H1[hz] : H0[hz], r), got = A.horizons[hz].algos, S = E.MODEL.ens[hz];
        assert.deepStrictEqual(got, want, `${hz} row ${r} lag ${lag}`); checks++;
        assert(Object.values(got).every(isInt) && Object.keys(got).length === 8, 'eight integer scores');
        assert.deepStrictEqual(A.horizons[hz].agree, E.agreeOf(S, want));
        if (hz === 'swing') { const e = E.ensOf(S, want); assert.strictEqual(A.horizons.swing.ens, e); assert.strictEqual(A.horizons.swing.score, e, 'adopted → app score = ensemble'); assert.strictEqual(A.horizons.swing.rule, want.A); if (e !== want.B) ensDiff++; }
        else { assert.strictEqual(A.horizons.medium.ens, undefined, 'not adopted → no ens'); assert.strictEqual(A.horizons.medium.score, want.A, 'medium app score stays the rule'); assert.strictEqual(want.B, E.linScore(linM, [0, 1, 2].map(tt => { const F = {}; DS.names.forEach((nm, j) => { F[nm] = R.xAt(DS, lag + tt)[r * DS.NF + j]; }); return F; }), want.A), 'B = ens.lin'); }
        if (q) { const j = JSON.parse(JSON.stringify(q)); assert.deepStrictEqual(E.rowAlgos(j.horizons[hz]), got, 'list row (packed, JSON round trip) = page'); assert.deepStrictEqual(E.rowAgree(j[hz]), A.horizons[hz].agree);
          assert(j.horizons[hz].al.length === 8 && j.horizons[hz].al.every(x => x === null || isInt(x)) && j.horizons[hz].ag.every(isInt), 'integers only'); assert.strictEqual(j.horizons[hz].algos, undefined, 'compact form only');
          assert.deepStrictEqual(E.rowAlgos(A.horizons[hz]), got); }
      }
    }
  }
  assert(checks >= 100 && ensDiff > 0, `checks ${checks}, ensemble differs from B on ${ensDiff}`);
  // hzRating: an adopted ensemble is not shrunk / blended with the per-stock backtest; calib bands come from ens.calib when present
  const A = E.analyze(slice(M0.stocks[0], 500), { backtest: true }), r1 = E.hzRating(A.horizons.swing, 'swing'), r2 = E.hzRating(A.horizons.medium, 'medium');
  assert.strictEqual(r1.rating, A.horizons.swing.score); assert.strictEqual(r1.edge, null); assert(r2);
  E.setModel({ v: 1, w: {}, calib: {} });
});
t('ensOk / setModel: malformed sections dropped per horizon; without an ens section A, B (lin), D–H still show (native, cut 58)', () => {
  const S = buildEns('short', null, true).S;
  const bad = [Object.assign({}, S, { k: 0 }), Object.assign({}, S, { w: { A: -1 } }), Object.assign({}, S, { q: {} }), Object.assign({}, S, { ecal: null }), Object.assign({}, S, { gbt: { f: [] } }), Object.assign({}, S, { cal: { Z: S.cal.D } }), Object.assign({}, S, { w: null, adopted: true })];
  for (const b of bad) assert(!E.ensOk(b), JSON.stringify(Object.keys(b)));
  assert(E.ensOk(S)); assert(E.setModel({ v: 2, w: {}, calib: {}, ens: { short: S, swing: bad[0] } })); assert(E.MODEL.ens.short && !E.MODEL.ens.swing);
  E.setModel({ v: 1, w: {}, calib: {} });
  const D = bars(450, 31), A = E.analyze(D), al = A.horizons.swing.algos; assert(al.A === A.horizons.swing.score && !('B' in al) && !('C' in al) && E.ALGO_NAT.every(a => isInt(al[a])));
  assert.strictEqual(A.horizons.swing.agree.of, 6); assert.strictEqual(A.horizons.swing.agree.n, Object.values(al).filter(x => x >= 58).length);
  assert(!A.horizons.intraday.algos, 'intraday has no algorithms');
  const short = E.analyze(bars(120, 3)); assert(!('D' in short.horizons.swing.algos) && !('E' in short.horizons.swing.algos), 'short history → those algorithms are left out');
});
t('stability: k-bar smoothing of D–H cuts the day-over-day change (same bars, bar n vs n−1)', () => {
  const d = { 1: 0, 5: 0 }; let n = 0;
  for (let r = 0; r < DS.N; r += 3) { for (const k of [1, 5]) for (let q = 0; q < 5; q++) { const a = X.natMean(DS, r, q, 0, k), b = X.natMean(DS, r, q, 1, k); if (ok(a) && ok(b)) d[k] += Math.abs(a - b); } n++; }
  assert(d[5] < 0.6 * d[1], `smoothed ${d[5].toFixed(0)} vs single bar ${d[1].toFixed(0)}`);
  // the shown ensemble moves no more than its most jumpy input on these bars
  const SW = buildEns('swing', null, true), d1 = X.dispAll(DS, all, SW.M, SW.tg, 1, Hh), st = (a, b) => R.stab(all, a, b), e0 = Float64Array.from(all, i => E.ensOf(SW.S, X.alAt(SW.d, i))), e1 = Float64Array.from(all, i => E.ensOf(SW.S, X.alAt(d1, i)));
  const sE = st(e0, e1), worst = Math.max(...Object.keys(d1).map(a => st(SW.d[a], d1[a]).mean)); assert(sE.mean <= worst, `ensemble ${sE.mean.toFixed(2)} ≤ worst input ${worst.toFixed(2)}`);
});
t('conviction: minAgree family — research convRowOk == E.convEval on the scan-row shape; missing agree → no signal', () => {
  const grid = R.convGrid('swing', [{ cut: 0, pct: null }], true, true); assert(grid.some(sp => sp.minAgree === 5) && grid.some(sp => sp.minAgree === 6) && grid.length > R.convGrid('swing', [{ cut: 0, pct: null }]).length);
  assert.strictEqual(R.convGrid('swing', [{ cut: 0, pct: null }]).filter(sp => sp.minAgree).length, 0, 'off by default');
  const entry = rule => ({ rule, test: { n: 100, hit: 0.4, hitLo: 0.3, up: 0.6, avg: 1, med: 1, p5: -3, perMonth: 4, baseHit: 0.3, baseAvg: 0.2, fold: 'F1' }, days: 10 });
  let m = 0;
  for (const n of [3, 5, 6, 8]) for (const sp of grid.filter(s => s.minAgree)) {
    const v = { s: { swing: 70, short: 70, medium: 70, long: 70 }, ag: { swing: n }, c: 100, e20: 99, e50: 95, e200: 90, atr: 2, rsi: 60, turn: 1e9, mkt: 1 };
    const row = { price: 100, e20: 99, e50: 95, e200: 90, atr: 2, rsi: 60, turnover: 1e9, horizons: { swing: { score: 70, agree: { n, of: 8 } }, short: { score: 70 }, medium: { score: 70 }, long: { score: 70 } } };
    assert.strictEqual(!!E.convEval(entry(sp), row, 'swing', { niftyAbove200: true }), R.convRowOk(sp, 'swing', v)); m++;
    row.horizons.swing = { score: 70, ag: [n, 8] }; assert.strictEqual(!!E.convEval(entry(sp), row, 'swing', { niftyAbove200: true }), R.convRowOk(sp, 'swing', v), 'packed list-row form');
    delete row.horizons.swing.ag; assert.strictEqual(E.convEval(entry(sp), row, 'swing', { niftyAbove200: true }), null);
  }
  assert(m > 20);
});
t('phone cost: E.quick with a full ensemble model stays small', () => {
  const SW = buildEns('swing', LIN(5), true, 150), SH = buildEns('short', LIN(5), true, 150), MD = buildEns('medium', LIN(3), false, 150), LG = buildEns('long', LIN(3), false, 150); MD.S.lin = LIN(3); LG.S.lin = LIN(3);
  const m0 = { v: 1, w: {}, calib: {}, lin: { swing: LIN(5), short: LIN(5) } }, m1 = JSON.parse(JSON.stringify({ v: 2, w: {}, calib: {}, lin: { swing: LIN(5), short: LIN(5) }, ens: { swing: SW.S, short: SH.S, medium: MD.S, long: LG.S } }));
  const Ds = Array.from({ length: 20 }, (_, k) => bars(495, 40 + k)), time = m => { E.setModel(m); const t0 = process.hrtime.bigint(); for (const D of Ds) E.quick(D, { tick: 0.05 }); return Number(process.hrtime.bigint() - t0) / 1e6 / Ds.length; };
  for (let w = 0; w < 2; w++) { time(m0); time(m1); } // warm-up (JIT)
  let a = Infinity, b = Infinity; for (let w = 0; w < 3; w++) { a = Math.min(a, time(m0)); b = Math.min(b, time(m1)); }
  console.log(`      E.quick ${a.toFixed(2)} ms without / ${b.toFixed(2)} ms with the ensemble (4 horizons, 150-tree C, 5-bar smoothing) → +${(b - a).toFixed(2)} ms`);
  assert(b - a < 5, 'added cost < 5 ms');
  E.setModel({ v: 1, w: {}, calib: {} });
});
console.log(`\n${pass} checks passed`);
