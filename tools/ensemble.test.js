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

// ---------------- D–Q formulas: ranges and edge cases ----------------
const idxBars = N => { let sd = 77; const r = () => { sd = (sd * 16807) % 2147483647; return sd / 2147483647; }; const D = { t: [], o: [], h: [], l: [], c: [], v: [] }; let p = 18000;
  for (let i = 0; i < N; i++) { const op = p; p *= Math.exp(0.0003 + (r() - 0.5) * 0.02); D.t.push(1.6e9 + i * 86400); D.o.push(op); D.c.push(p); D.h.push(Math.max(op, p) * 1.003); D.l.push(Math.min(op, p) * 0.997); D.v.push(0); } return D; };
const MKT = idxBars(800);
const NATIVE_ALL = E.ALGO_NAT, NEED_MKT = ['J', 'M'];
t('algoNative: 0–100 when history allows, NaN on short history; deterministic; J/M need Nifty bars; raw cross-sectional inputs present', () => {
  const D = bars(400, 3), I = E.indicators(D), m = E.alignMarket(D, MKT);
  const a = E.algoNative(I, 399, { m }); for (const k of NATIVE_ALL) assert(ok(a[k]) && a[k] >= 0 && a[k] <= 100, k + ' ' + a[k]);
  for (const k of E.XS_RAW) assert(ok(a[k]), 'raw ' + k);
  assert.deepStrictEqual(E.algoNative(I, 399, { m }), a, 'deterministic');
  const nm = E.algoNative(I, 399); assert(NEED_MKT.every(k => isNaN(nm[k])) && NATIVE_ALL.filter(k => !NEED_MKT.includes(k)).every(k => nm[k] === a[k]), 'no market → J, M not scored, the rest unchanged');
  const s = E.algoNative(I, 40, { m }); assert(NATIVE_ALL.every(k => isNaN(s[k])), 'i < 60 → all NaN');
  const q = E.algoNative(I, 140, { m }); assert(isNaN(q.D) && isNaN(q.E) && isNaN(q.F) && ok(q.G) && ok(q.H) && isNaN(q.J) && isNaN(q.N) && ok(q.L) && ok(q.O), 'D needs 147 bars, E/F 200, G 130, J/N 252');
  const xr = E.xsRaws(D, 5); assert.strictEqual(xr.length, 5); for (let tt = 0; tt < 5; tt++) { const na = E.algoNative(I, 399 - tt, { m }); for (const k of E.XS_RAW) assert.strictEqual(xr[tt][k], na[k], `xsRaws ${k} lag ${tt}`); }
  const xl = E.xsRaws(Object.assign({}, D, { c: [...D.c, D.c[399] * 1.1], o: [...D.o, 1], h: [...D.h, 1e9], l: [...D.l, 1], v: [...D.v, 1], t: [...D.t, 2e9] }), 5, true); assert.deepStrictEqual(xl, xr, 'live: the forming bar is dropped');
});
t('algoNative edge cases: zero volume → H, M, O not scored; flat (circuit) bars, a 10× split gap and a zero price stay finite / NaN, never throw', () => {
  const D = bars(400, 5); D.v = D.v.map(() => 0); const I = E.indicators(D), a = E.algoNative(I, 399, { m: E.alignMarket(D, MKT) });
  assert(isNaN(a.H) && isNaN(a.M) && isNaN(a.O), 'no volume → H/M/O NaN'); assert(ok(a.D) && ok(a.F) && ok(a.J) && ok(a.L) && ok(a.N));
  const F = bars(400, 6); for (let j = 300; j < 400; j++) { F.o[j] = F.h[j] = F.l[j] = F.c[j] = F.c[299]; } // locked circuit: flat bars
  const b = E.algoNative(E.indicators(F), 399, { m: E.alignMarket(F, MKT) }); for (const k of NATIVE_ALL) assert(isNaN(b[k]) || (ok(b[k]) && b[k] >= 0 && b[k] <= 100), 'flat ' + k + ' ' + b[k]);
  const S = bars(400, 7); for (let j = 350; j < 400; j++) { S.o[j] /= 10; S.h[j] /= 10; S.l[j] /= 10; S.c[j] /= 10; } // unadjusted 1:10 split
  const c = E.algoNative(E.indicators(S), 399, { m: E.alignMarket(S, MKT) }); for (const k of NATIVE_ALL) assert(ok(c[k]) && c[k] >= 0 && c[k] <= 100, 'split ' + k);
  const Z = bars(400, 8); Z.c[399] = 0; const z = E.algoNative(E.indicators(Z), 399, { m: E.alignMarket(Z, MKT) }); assert(NATIVE_ALL.every(k => isNaN(z[k])), 'zero price → not scored');
});
t('algoNative direction: a steady low-vol uptrend scores high on D, F, G, N; a downtrend low', () => {
  const mk = dr => { const D = { t: [], o: [], h: [], l: [], c: [], v: [] }; let p = 100; for (let i = 0; i < 400; i++) { const o = p; p *= Math.exp(dr + 0.004 * Math.sin(i / 3)); D.t.push(1.6e9 + i * 86400); D.o.push(o); D.c.push(p); D.h.push(Math.max(o, p) * 1.003); D.l.push(Math.min(o, p) * 0.997); D.v.push(1e6 + (p > o ? 3e5 : 0)); } return D; };
  const up = E.algoNative(E.indicators(mk(0.002)), 399), dn = E.algoNative(E.indicators(mk(-0.002)), 399);
  for (const k of ['D', 'F', 'G', 'N']) assert(up[k] > 70 && dn[k] < 40, `${k}: up ${up[k]} / down ${dn[k]}`);
  assert(up.H > 55, 'H likes up-volume ' + up.H); assert(up.hi52r > 0.95 && dn.hi52r < 0.7, 'hi52r'); assert(up.rsw > 0 && dn.rsw < 0 && up.mr12 > dn.mr12, 'rs / momentum raws');
});
t('xsSnapshot: percentiles 0–100, monotone in the raw value, ≥ 10 reference stocks, industry groups need 3 members, lag 0 required', () => {
  const items = Array.from({ length: 30 }, (_, k) => ({ sym: 'S' + k, grp: k < 9 ? 'g1' : k < 18 ? 'g2' : k < 29 ? 'g3' : 'solo', ref: true, raws: Array.from({ length: 5 }, (_, tt) => ({ hi52r: 0.5 + k / 60 - tt / 500, r6: (k < 9 ? 0.3 : k < 18 ? 0.1 : -0.1) + k / 1000, rsw: k / 30 - 0.3, mr6: k / 10, mr12: k / 8 })) }));
  const S = E.xsSnapshot(items, 5);
  for (const a of E.ALGO_XS) for (let k = 1; k < 29; k++) assert(S['S' + k][a] >= S['S' + (k - 1)][a] || a === 'K', `${a} monotone`);
  assert(S.S0.I < 5 && S.S29.I > 95 && S.S0.P < S.S29.P && S.S29.Q > 95, 'range');
  assert(S.S0.K > S.S20.K && !('K' in S.S29), 'group of 1 → no K'); assert(S.S0.K === S.S8.K, 'same group, same K');
  const few = E.xsSnapshot(items.slice(0, 9), 5); assert(Object.values(few).every(x => !Object.keys(x).length), '< 10 reference stocks → nothing');
  const it2 = items.map(x => Object.assign({}, x, { raws: x.sym === 'S5' ? [null, ...x.raws.slice(1)] : x.raws })); assert.deepStrictEqual(E.xsSnapshot(it2, 5).S5, {}, 'missing lag 0 → not scored');
  const nonRef = items.concat([{ sym: 'X', grp: 'g1', ref: false, raws: items[29].raws }]), S3 = E.xsSnapshot(nonRef, 5); assert.deepStrictEqual(S3.X, Object.assign({}, S.S29, { K: S.S0.K }), 'non-reference stock placed into the reference distribution');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(S)), S, 'JSON-safe (stored in scan rows)');
});
t('vetoes + new 🎯 conditions: E.vetoes / E.convEval read the same values as research convRowOk', () => {
  const row = { price: 100, e20: 90, e50: 95, e200: 98, atr: 2, turnover: 5e8, max20: 5, rsi: 60, hi52: 104, chg: 1, volx: 1, xs: { P: 85 }, horizons: { swing: { score: 80, ag: [12, 16] }, short: { score: 70 }, medium: { score: 70 }, long: { score: 70 } } };
  const v = r => ({ c: r.price, e20: r.e20, e50: r.e50, e200: r.e200, atr: r.atr, turn: r.turnover, max20: r.max20, rsi: r.rsi, hi52: r.hi52, P: r.xs.P, s: { swing: 80, short: 70, medium: 70, long: 70 }, ag: { swing: 12 }, agOf: { swing: 16 }, mkt: 1 });
  assert.deepStrictEqual(E.vetoes(row, 'swing').map(x => x.k), ['stretch'], 'stretch: 5 ATR above the 20 EMA');
  const entry = rule => ({ rule, test: { n: 100, hit: 0.4, hitLo: 0.3, up: 0.6, avg: 1, med: 1, p5: -3, perMonth: 4, baseHit: 0.3, baseAvg: 0.2, fold: 'F1' }, days: 10 });
  const grid = R.convGrid('swing', [{ cut: 58, pct: null }, { cut: 75, pct: 5 }], true, true); assert(grid.every(sp => sp.noVeto && sp.regime && sp.minAgreeFrac) && grid.some(sp => sp.minRs) && grid.some(sp => sp.nearHi));
  let pos = 0, n = 0;
  for (const mod of [{}, { e20: 99 }, { e20: 99, e200: 101, e50: 99 }, { e20: 99, turnover: 1e7 }, { e20: 99, max20: 15 }, { e20: 99, atr: 7 }, { e20: 99, xs: { P: 95 } }, { e20: 99, price: 90, e20b: 0 }]) {
    const r2 = Object.assign({}, row, mod); for (const sp of grid) { const want = R.convRowOk(sp, 'swing', v(r2)); assert.strictEqual(!!E.convEval(entry(sp), JSON.parse(JSON.stringify(r2)), 'swing', { niftyAbove200: true }), want, JSON.stringify([mod, sp])); pos += want; n++; } }
  assert(pos > 10 && pos < n, `both outcomes (${pos}/${n})`);
  E.setModel({ v: 3, w: {}, calib: {}, research: { vetoes: { swing: { on: ['stretch'] } } } }); assert(E.vetoCap(row, 'swing') && !E.vetoCap(row, 'short'), 'adopted veto caps only its horizon');
  assert(E.vetoCap(Object.assign({}, row, { e20: 99 }), 'short', { ban: true }), 'live ban always caps'); E.setModel({ v: 1, w: {}, calib: {} });
});

// ---------------- C: boosted trees ----------------
// mini dataset: synthetic stocks recorded by research-core's OWN collect() + dataset() (STEP 1) — every row, its lag frames, natives,
// cross-sectional snapshot — on bars generated here; stocks[s] = the bars of stock s (row r → bar DS.bar[r])
const SECT = ['Banks', 'IT', 'Pharma'];
async function miniDS(nStocks, N) {
  R.configure({ STEP: '1', BTST_STEP: '50', VARIANTS: 'S3', RESEARCH_F64: '1' });
  const Ds = {}; for (let s = 0; s < nStocks; s++) Ds['M' + s] = bars(N, 101 + s * 7, 0.0003 * (s % 3));
  const io = { getBars: async y => y === '^NSEI' ? MKT : Ds[y] || null };
  const U0 = { syms: Object.keys(Ds), cat: Object.fromEntries(Object.keys(Ds).map((k, s) => [k, ['L', SECT[s % 3]]])), src: 'test' };
  const C = await R.collect(io, U0, null), DS = R.dataset(C.H, C.stocks);
  R.addXS(DS, C.stocks); DS.XR = R.dayRanks(DS, DS.X, DS.NF); R.addSnapshots(DS, C.stocks, E.industryIndex({}));
  return { DS, stocks: C.stocks.map(x => Ds[x.sym]), C };
}
const Hh = { scoreRows: R.scoreRows, xAt: R.xAt, xOff: R.xOff, frameObj: R.frameObj, scoreIC: (DS, sub, sc, y) => ({ ic: R.spearman(sub.filter(i => ok(sc[i]) && ok(y[i])).map(i => sc[i]), sub.filter(i => ok(sc[i]) && ok(y[i])).map(i => y[i])) }) };
(async () => {
const M0 = await miniDS(12, 520), DS = M0.DS, all = Array.from({ length: DS.N }, (_, i) => i);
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
  const smooth = Object.assign({}, G, { smooth: 3 }), fr = [0, 1, 2].map(lag => R.frameObj(DS, 50, lag));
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
  const h = ['swing', 'short', 'medium', 'long'].indexOf(hz), tg = { rule: R.colOfDS(DS.RULE, 4, h), rule1: R.colOfDS(DS.RULE1, 4, h), base: R.colOfDS(DS.RULE, 4, h), yr: R.colOfDS(DS.Y, 16, 0) };
  const cand = DS.names.map((_, j) => j).filter(j => E.featScope(DS.names[j]) === 'stock'), g = X.gbtFit(DS, all, tg.yr, cand, { nTrees, seed: 5 + h }, Hh);
  const M = { k: 5, L: Lb, G: Object.assign(g.G, { smooth: 5 }) }; X.stageTables(DS, all, M, tg, Hh);
  const S = { k: 5, cal: M.cal, gbt: M.G, q: M.q, cut: { A: 58, B: 60, C: 55, D: 58, E: 58, F: 62, G: 58, H: 50, I: 60, K: 58, P: 66 }, w: { A: 0.1, B: 0.2, C: 0.2, D: 0.15, E: 0.05, F: 0.1, G: 0.1, H: 0.1, I: 0.05, J: 0.05, K: 0.05, L: 0.02, M: 0.03, N: 0.04, O: 0.02, P: 0.05, Q: 0.06 }, method: 'stack', adopted }; S.w = Object.fromEntries(Object.entries(S.w).filter(([a]) => S.q[a]));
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
  let checks = 0, ensDiff = 0, full17 = 0;
  for (let r = 0; r < DS.N; r += 37) {
    const D = M0.stocks[DS.stock[r]], bi = DS.bar[r];
    for (const [lag, Dx] of [[0, slice(D, bi + 1)], [1, slice(D, bi)]]) {
      const xs = JSON.parse(JSON.stringify(R.xsOf(DS, r, lag))); // the snapshot a scan row stores (row.xs) → passed by the stock page
      const A = E.analyze(Dx, { idx: MKT, xs }), q = lag ? null : E.quick(Dx, { idx: MKT, xs });
      for (const hz of ['swing', 'medium']) {
        const want = X.alAt(lag ? H1[hz] : H0[hz], r), got = A.horizons[hz].algos, S = E.MODEL.ens[hz];
        assert.deepStrictEqual(got, want, `${hz} row ${r} lag ${lag}`); checks++;
        assert(Object.values(got).every(isInt) && Object.keys(got).length >= 13, 'integer scores: ' + Object.keys(got).join('')); if (Object.keys(got).length === E.ALGOS.length) full17++;
        assert.deepStrictEqual(A.horizons[hz].agree, E.agreeOf(S, want));
        if (hz === 'swing') { const e = E.ensOf(S, want, { reg: E.regAt(E.alignMarket(Dx, MKT), Dx.c.length - 1, 5) }); assert.strictEqual(e, E.ensOf(S, want, { reg: X.regArr(DS, Hh, lag, 5)[r] }), 'regime: engine E.regAt == research regArr'); assert.strictEqual(A.horizons.swing.ens, e); assert.strictEqual(A.horizons.swing.score, e, 'adopted → app score = ensemble'); assert.strictEqual(A.horizons.swing.rule, want.A); if (e !== want.B) ensDiff++; }
        else { assert.strictEqual(A.horizons.medium.ens, undefined, 'not adopted → no ens'); assert.strictEqual(A.horizons.medium.score, want.A, 'medium app score stays the rule'); assert.strictEqual(want.B, E.linScore(linM, [0, 1, 2].map(tt => R.frameObj(DS, r, lag + tt)), want.A), 'B = ens.lin'); }
        if (q) { const j = JSON.parse(JSON.stringify(q)); assert.deepStrictEqual(E.rowAlgos(j.horizons[hz]), got, 'list row (packed, JSON round trip) = page'); assert.deepStrictEqual(E.rowAgree(j[hz]), A.horizons[hz].agree);
          assert(j.horizons[hz].al.length === E.ALGOS.length && E.rowAlgos({ al: j.horizons[hz].al.slice(0, 8) }).A === got.A && j.horizons[hz].al.every(x => x === null || isInt(x)) && j.horizons[hz].ag.every(isInt), 'integers only'); assert.strictEqual(j.horizons[hz].algos, undefined, 'compact form only');
          assert.deepStrictEqual(E.rowAlgos(A.horizons[hz]), got); }
      }
    }
  }
  assert(checks >= 100 && ensDiff > 0 && full17 > 50, `checks ${checks}, ensemble differs from B on ${ensDiff}, all 17 algorithms on ${full17}`);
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
  const D = bars(450, 31), A = E.analyze(D), al = A.horizons.swing.algos; assert(al.A === A.horizons.swing.score && !('B' in al) && !('C' in al) && E.ALGO_NAT.filter(a => !NEED_MKT.includes(a)).every(a => isInt(al[a])));
  assert.strictEqual(A.horizons.swing.agree.of, 1 + E.ALGO_NAT.filter(a => isInt(al[a])).length); assert(!('J' in al) && !('M' in al) && !('P' in al), 'no Nifty / no snapshot → J, M and the cross-sectional ones are left out'); assert.strictEqual(A.horizons.swing.agree.n, Object.values(al).filter(x => x >= 58).length);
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
t('conviction: agreement share (minAgreeFrac) — research convRowOk == E.convEval on the scan-row shape; missing agree → no signal', () => {
  const grid = R.convGrid('swing', [{ cut: 0, pct: null }], true, true); assert(grid.some(sp => sp.minAgreeFrac === 0.5) && grid.some(sp => sp.minAgreeFrac === 0.65) && grid.every(sp => sp.noVeto && sp.regime));
  assert.strictEqual(R.convGrid('swing', [{ cut: 0, pct: null }]).filter(sp => sp.minAgreeFrac || sp.noVeto).length, 0, 'old grid without agreement counts');
  const entry = rule => ({ rule, test: { n: 100, hit: 0.4, hitLo: 0.3, up: 0.6, avg: 1, med: 1, p5: -3, perMonth: 4, baseHit: 0.3, baseAvg: 0.2, fold: 'F1' }, days: 10 });
  let m = 0;
  for (const n of [3, 8, 11, 14]) for (const sp of grid) {
    const v = { s: { swing: 70, short: 70, medium: 70, long: 70 }, ag: { swing: n }, agOf: { swing: 16 }, c: 100, e20: 99, e50: 95, e200: 90, atr: 2, rsi: 60, turn: 1e9, max20: 4, hi52: 105, P: 85, mkt: 1 };
    const row = { price: 100, e20: 99, e50: 95, e200: 90, atr: 2, rsi: 60, turnover: 1e9, max20: 4, hi52: 105, xs: { P: 85 }, horizons: { swing: { score: 70, agree: { n, of: 16 } }, short: { score: 70 }, medium: { score: 70 }, long: { score: 70 } } };
    assert.strictEqual(!!E.convEval(entry(sp), row, 'swing', { niftyAbove200: true }), R.convRowOk(sp, 'swing', v)); m++;
    row.horizons.swing = { score: 70, ag: [n, 16] }; assert.strictEqual(!!E.convEval(entry(sp), row, 'swing', { niftyAbove200: true }), R.convRowOk(sp, 'swing', v), 'packed list-row form');
    delete row.horizons.swing.ag; assert.strictEqual(E.convEval(entry(sp), row, 'swing', { niftyAbove200: true }), null);
  }
  assert(m > 20);
});
t('scan snapshot == research snapshot: E.xsRaws over every stock of a day + E.xsSnapshot (what the local scan stores in row.xs) equals research addSnapshots', () => {
  let days = 0, cells = 0;
  for (const [a0, b0] of DS.groups.filter((_, k) => k % 40 === 5)) {
    const items = []; for (let i = a0; i < b0; i++) { const D = M0.stocks[DS.stock[i]]; items.push({ sym: 'r' + i, grp: E.industryOf(M0.C.stocks[DS.stock[i]].sym, E.industryIndex({}), M0.C.stocks[DS.stock[i]].sec), ref: true, raws: E.xsRaws(slice(D, DS.bar[i] + 1), 5) }); }
    const snap = JSON.parse(JSON.stringify(E.xsSnapshot(items, 5)));
    for (let i = a0; i < b0; i++) { assert.deepStrictEqual(snap['r' + i], R.xsOf(DS, i, 0), `day ${DS.day[i]} row ${i}`); cells += Object.keys(snap['r' + i]).length; }
    days++;
  }
  assert(days >= 5 && cells > 100, `${days} days, ${cells} values`);
});
t('combination methods: every method fits on rows, gives E.ensOk-valid sections, and ensRawOf (engine) == combIC scoring; regime weights blend by E.regAt', () => {
  const SW = buildEns('swing', LIN(5), true), tg = SW.tg, reg = X.regArr(DS, Hh, 0, 5), use = E.ALGOS.filter(a => SW.d[a] && SW.M.q[a]);
  const ctx = { DS, H: Hh, tg: Object.assign({ y: tg.yr }, tg), h: 10, div: SW.d, q: SW.M.q, use, reg, pctOf: (a, i) => ok(SW.d[a][i]) ? E.calMap({ x: SW.M.q[a], y: E.ENS_Q }, SW.d[a][i]) : 0.5 };
  const half = all.filter((_, k) => k % 2 === 0); let fitted = 0;
  for (const m of X.METHODS) {
    const S = X.fitComb(m, ctx, half); if (!S) continue; fitted++;
    const full = Object.assign({ k: 5, q: SW.M.q, ecal: { x: [0, 0.5, 1], y: [10, 50, 90] }, cut: {} }, S, { method: m });
    assert(E.ensOk(JSON.parse(JSON.stringify(full))), m + ' valid'); const ic = X.combIC(ctx, S, all); assert(ok(ic), m + ' IC');
    for (const i of all.slice(0, 50)) { const v = E.ensOf(full, X.alAt(SW.d, i), { reg: reg[i] }); assert(Number.isInteger(v) || isNaN(v)); }
  }
  assert(fitted >= 4, 'methods fitted: ' + fitted);
  const S = { k: 5, q: SW.M.q, w: { A: 1 }, wr: { up: { A: 1 }, dn: { D: 1 } }, ecal: { x: [0, 1], y: [0, 100] } }, al = X.alAt(SW.d, 10);
  const pa = E.calMap({ x: S.q.A, y: E.ENS_Q }, al.A), pd = E.calMap({ x: S.q.D, y: E.ENS_Q }, al.D);
  assert(Math.abs(E.ensRawOf(S, al, { reg: 1 }) - pa) < 1e-12 && Math.abs(E.ensRawOf(S, al, { reg: 0 }) - pd) < 1e-12 && Math.abs(E.ensRawOf(S, al, { reg: 0.4 }) - (0.4 * pa + 0.6 * pd)) < 1e-12, 'regime blend');
  assert.strictEqual(E.ensRawOf(S, al, {}), pa, 'unknown regime → pooled weights');
  const MA = E.alignMarket(MKT, MKT); assert.strictEqual(E.regAt(MA, 700, 5), [0, 1, 2, 3, 4].reduce((q, tt) => q + (MA.c[700 - tt] > MA.e200[700 - tt] ? 1 : 0), 0) / 5);
});
t('delivery %: E.alignSeries by IST day (no carry-forward); dlv features only with a DELIV series; E.analyze(opts.deliv) == E.featuresAt(dv)', () => {
  const D = bars(300, 9), dv = { t: D.t.filter((_, k) => k % 7 !== 3), c: D.t.filter((_, k) => k % 7 !== 3).map((_, k) => 30 + (k % 20)) }, A = E.alignSeries(D, dv);
  assert.strictEqual(A.length, 300); assert(isNaN(A[3]) && ok(A[4]), 'missing day → NaN');
  const I = E.indicators(D), F = E.featuresAt(I, 299, { dv: A }).F, F0 = E.featuresAt(I, 299).F; assert(ok(F.dlvP) && ok(F.dlvR) && ok(F.dlv5) && isNaN(F0.dlvP), 'dlv features');
  assert.strictEqual(E.featScope('dlvR'), 'dlv', 'scope dlv (offered to models only once research switches it on)');
  const q = E.quick(D, { deliv: dv }); assert.strictEqual(q.deliv, A[299], 'row carries delivery % (pump veto input)');
  const pump = Object.assign({}, q, { chg: 10, volx: 12, deliv: 6, turnover: 5e7 }); assert(E.vetoes(pump, 'swing').some(x => x.k === 'pump' && x.cap && !x.measured), 'pump veto (live only, caps)');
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
})().catch(e => { console.error(e); process.exit(1); });
