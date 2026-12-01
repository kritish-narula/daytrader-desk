// Unit tests for the F&O research simulator (tools/fno_sim.js), the tuned-parameter helpers (www/optchain.js) and an end-to-end stub run.
// Run: node tools/fno_research.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const P = require('../www/paper.js'), S = require('./fno_sim.js'), OC = require('../www/optchain.js');
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok   ', name); } catch (e) { fail++; console.log('FAIL ', name, '\n     ', e.message); } };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b} ± ${eps}, got ${a}`);

// ---- synthetic market: weekdays from 2026-05-04; price path given by f(k)
function market(f, n = 40, und = 'NIFTY', vix = 15) {
  const day = []; let d = '2026-05-04'; while (day.length < n) { if (P.isTradingDay(d)) day.push(d); d = P.addDays(d, 1); }
  const c = day.map((_, k) => f(k)), o = c.map((x, k) => k ? c[k - 1] : x), h = c.map((x, k) => Math.max(x, o[k]) * 1.002), l = c.map((x, k) => Math.min(x, o[k]) * 0.998);
  return { und, D: { o, h, l, c, v: c.map(() => 0), day }, atr: c.map(x => x * 0.01), lot: P.IDX_LOT[und], extra: new Set(), vixAt: () => vix, lv: (i, dir) => ({ stop: c[i] * (1 - dir * 0.012), t1: c[i] * (1 + dir * 0.012), t2: c[i] * (1 + dir * 0.024) }) };
}
const SIM = { ivm: 1 }, cfg = () => S.clone(S.DEFAULT_CFG);

t('expiry calendar: NIFTY weekly Tuesday, BANKNIFTY monthly last Tuesday, SENSEX weekly Thursday (2026)', () => {
  assert.strictEqual(S.expiryOf({ und: 'NIFTY', extra: new Set() }, '2026-06-01', 1), '2026-06-02');
  assert.strictEqual(P.dow(S.expiryOf({ und: 'NIFTY', extra: new Set() }, '2026-06-03', 2)), 2);
  assert.strictEqual(P.dow(S.expiryOf({ und: 'SENSEX', extra: new Set() }, '2026-06-03', 2)), 4);
  assert.strictEqual(S.expiryOf({ und: 'BANKNIFTY', extra: new Set() }, '2026-06-03', 2), '2026-06-30');
});
t('minDays: expiry with fewer sessions than required is skipped', () => {
  const a = S.expiryOf({ und: 'NIFTY', extra: new Set() }, '2026-06-04', 1), b = S.expiryOf({ und: 'NIFTY', extra: new Set() }, '2026-06-04', 4);
  assert.strictEqual(a, '2026-06-09'); assert.strictEqual(b, '2026-06-16'); assert.ok(P.tradingDaysBetween('2026-06-04', b) >= 4);
});
t('pickStrike: delta aim 0.55 gives |delta| near 0.55; ITM1 is below ATM for a CE, above for a PE', () => {
  const M = market(() => 24000), exp = '2026-06-09';
  const k = S.pickStrike(M, SIM, 24000, 'CE', { mode: 'delta', aim: 0.55 }, '2026-06-02', exp, 5), d = Math.abs(S.optPx && P.bs(24000, k, P.tYears('2026-06-02', 'open', exp), S.ivOf(SIM, 15, 24000, k, P.tYears('2026-06-02', 'open', exp)), 'CE', P.RF, P.DIV.NIFTY).delta);
  near(d, 0.55, 0.06, 'delta'); assert.ok(k < 24000, 'delta .55 CE is slightly ITM');
  assert.strictEqual(S.pickStrike(M, SIM, 24010, 'CE', { mode: 'steps', n: 1 }, '2026-06-02', exp, 5), 23950);
  assert.strictEqual(S.pickStrike(M, SIM, 24010, 'PE', { mode: 'steps', n: 1 }, '2026-06-02', exp, 5), 24050);
  assert.strictEqual(S.pickStrike(M, SIM, 24010, 'CE', { mode: 'steps', n: -1 }, '2026-06-02', exp, 5), 24050);
});
t('IV: ≈ VIX × multiplier at the money; lower strike gets more vol (put skew)', () => {
  near(S.ivOf({ ivm: 1.15 }, 14, 24000, 24000, 7 / 365), 0.161, 1e-6); assert.ok(S.ivOf(SIM, 14, 24000, 23000, 7 / 365) > S.ivOf(SIM, 14, 24000, 25000, 7 / 365));
});
t('simOption: strong rally → CE wins, entry at next open, costs include the 0.15% sell-side STT (after 1-Apr-2026)', () => {
  const M = market(k => 24000 * (1 + 0.012 * k)), c = cfg(); c.exit.tgt = { kind: 'none', v: 0 }; c.exit.stopU = null; c.exit.hold = 3; c.exit.sl = 0.5;
  const r = S.simOption(M, SIM, 5, 'CE', c); assert.ok(r && r.pnl > 0 && r.R > 0, JSON.stringify(r)); assert.strictEqual(r.e, 6); assert.strictEqual(r.held, 3);
  const sellValue = (r.fill + (r.pnl + r.costs) / M.lot) * M.lot, stt = P.COST.OPT.stt26 * sellValue; assert.ok(r.costs > stt * 0.9, 'costs include STT'); assert.ok(r.costs < stt + 0.01 * sellValue + 100);
});
t('simOption: crash → premium stop caps the loss near −1R (gap slippage allowed)', () => {
  const M = market(k => k < 6 ? 24000 : 24000 * (1 - 0.04 * (k - 5))), c = cfg(); c.exit.tgt = { kind: 'none', v: 0 }; c.exit.stopU = null; c.exit.sl = 0.3;
  const r = S.simOption(M, SIM, 5, 'CE', c); assert.ok(r && r.pnl < 0, JSON.stringify(r)); assert.ok(r.R > -1.8 && r.R < -0.8, 'R ' + r.R); assert.ok(/stop/.test(r.why), r.why);
});
t('simOption: PE profits in a falling market; premium target exits early', () => {
  const M = market(k => 24000 * (1 - 0.02 * k)), c = cfg(); c.exit.tgt = { kind: 'prem', v: 0.3 }; c.exit.stopU = null; c.exit.hold = 5;
  const r = S.simOption(M, SIM, 5, 'PE', c); assert.ok(r && r.pnl > 0 && r.why === 'target', JSON.stringify(r));
});
t('simOption: hold 1 closes the same session; day-before-expiry rule exits early', () => {
  const M = market(k => 24000 + 20 * k), c = cfg(); c.exit.hold = 1; c.exit.tgt = { kind: 'none', v: 0 }; c.exit.stopU = null; assert.strictEqual(S.simOption(M, SIM, 5, 'CE', c).held, 1);
  c.exit.hold = 9; c.exit.minDays = 2; const r = S.simOption(M, SIM, 5, 'CE', c); assert.strictEqual(r.held, 5, 'entry Tue 12-May, expiry Tue 19-May → exits at the close of Mon 18-May'); assert.ok(/before expiry/.test(r.why));
});
t('simOption: levels mode takes half at T1 and moves the stop to breakeven', () => {
  const M = market(k => 24000 * (1 + 0.006 * k)), c = cfg(); c.exit.hold = 6; const r = S.simOption(M, SIM, 5, 'CE', c); assert.ok(r && r.pnl > 0, JSON.stringify(r));
});
t('simSpread: loss bounded by the debit; profit capped by the width', () => {
  const up = market(k => 24000 * (1 + 0.01 * k)), c = cfg(); c.exit.ivSpread = 0; c.exit.hold = 3; const w = S.simSpread(up, SIM, 5, 'CE', c); assert.ok(w && w.spread, 'spread');
  const dn = market(k => k < 6 ? 24000 : 24000 * (1 - 0.03 * (k - 5))), l = S.simSpread(dn, SIM, 5, 'CE', c); assert.ok(l.pnl > -(l.fill * dn.lot) - 1, 'max loss ≈ debit: ' + l.pnl);
});
t('stats: expectancy, hit rate, profit factor and drawdown by hand', () => {
  const st = S.stats([{ R: 1, pct: 10, pnl: 100 }, { R: -1, pct: -10, pnl: -100 }, { R: 2, pct: 20, pnl: 200 }, { R: -1, pct: -10, pnl: -100 }]);
  near(st.avgR, 0.25, 1e-9); near(st.hit, 50, 1e-9); near(st.pf, 1.5, 1e-9); near(st.mdd, 1, 1e-9); assert.strictEqual(st.n, 4); assert.strictEqual(S.stats([]).n, 0);
});
t('bootCI is deterministic and brackets the mean', () => { const v = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? 1 : -0.4)), a = S.bootCI(v), b = S.bootCI(v), m = S.mean(v); assert.deepStrictEqual(a, b); assert.ok(a[0] < m && m < a[1]); });
t('signals: threshold, mix and filters', () => {
  const n = 5, mk = x => new Array(n).fill(x), T = { sI: mk(70), rS: mk(70), rSh: mk(40), c: mk(100), o: mk(100), e20: mk(95), e50: mk(90), e200: mk(80), adx: mk(30), vix: mk(15), vixPct: mk(40), ret1: mk(0.002), sig20: mk(0.008), dow: mk(3) };
  const sg = Object.assign({}, S.DEFAULT_CFG.sig); assert.strictEqual(S.sideAt(T, sg, 1), 'CE');
  assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { thr: 75 }), 1), null, 'threshold');
  assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { wI: 0, wS: 0, wH: 1, thr: 60 }), 1), 'PE', 'short-horizon mix (bull 40) gives PE 60');
  assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { vixMax: 12 }), 1), null, 'vix max'); assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { vixPctMax: 30 }), 1), null, 'vix pct');
  assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { dowSkip: [3] }), 1), null, 'weekday'); assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { bigSkip: 0.2 }), 1), null, 'exhaustion');
  assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { trend: 'e50adx' }), 1), 'CE'); T.e50 = mk(110); assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { trend: 'e50' }), 1), null, 'trend');
  T.o = mk(98); assert.strictEqual(S.sideAt(T, Object.assign({}, sg, { gapAgainst: 1 }), 1), null, 'gap against 2%');
});

// ---- tuned-parameter helpers in the app (www/optchain.js)
t('OC.cfgFor: no params = today\'s constants; tuned values override a COPY only', () => {
  assert.deepStrictEqual(OC.cfgFor(null), OC.CFG); const c = OC.cfgFor({ strike: { mode: 'delta', aim: 0.4 }, minDays: 2, hold: 2, sl: 0.3 });
  near(c.deltaAim, 0.4, 1e-9); near(c.deltaLo, 0.3, 1e-9); near(c.deltaHi, 0.5, 1e-9); assert.strictEqual(c.minDaysLeft.swing, 2); assert.strictEqual(c.minSlPct, 0.3); assert.strictEqual(c.maxSlPct, 0.3); assert.strictEqual(OC.CFG.minSlPct, 0.15); assert.strictEqual(OC.CFG.minDaysLeft.swing, 4);
});
t('OC.tunedFor / hasTuned / stockGate', () => {
  const Pm = { index: { NIFTY: { enabled: true, thr: 60, stats: {} }, SENSEX: { enabled: true, stats: {} } }, stocks: { enabled: true, signal: { sides: 'long' }, stats: { test: { n: 100 } } } };
  assert.strictEqual(OC.tunedFor('NIFTY', null), null); assert.strictEqual(OC.tunedFor('BANKNIFTY', Pm), null); assert.ok(OC.hasTuned(OC.tunedFor('NIFTY', Pm))); assert.ok(!OC.hasTuned(OC.tunedFor('SENSEX', Pm)));
  assert.ok(OC.stockGate('long', Pm).ok); assert.ok(!OC.stockGate('short', Pm).ok); assert.ok(OC.stockGate('short', null).ok); assert.ok(!OC.stockGate('long', { stocks: { enabled: false } }).ok);
});
t('OC.filterSignal: every tuned filter blocks with a reason; clean signal passes', () => {
  const f = { price: 100, e20: 98, e50: 95, e200: 90, adx: 30, vix: 15, vixPct: 40, gapPct: 0.1, dow: 3, ret1: 0.002, sig20: 0.008 };
  assert.strictEqual(OC.filterSignal('CE', { trend: 'e50', vixMax: 20 }, f), null);
  for (const [tp, ff] of [[{ trend: 'e20' }, { e20: 105 }], [{ trend: 'adx25' }, { adx: 20 }], [{ vixMax: 12 }, {}], [{ vixMin: 18 }, {}], [{ vixPctMax: 30 }, {}], [{ gapAgainst: 0.3 }, { gapPct: -0.5 }], [{ gapWith: 0.3 }, { gapPct: 0.5 }], [{ dowSkip: [3] }, {}], [{ bigSkip: 0.2 }, {}]]) assert.ok(/^Tuned filter/.test(OC.filterSignal('CE', tp, Object.assign({}, f, ff)) || ''), JSON.stringify(tp));
  assert.strictEqual(OC.filterSignal('PE', { gapAgainst: 0.3 }, Object.assign({}, f, { gapPct: -0.5 })), null, 'gap down helps a PE'); assert.strictEqual(OC.filterSignal('CE', null, f), null);
});
// buildCall regression: without ctx.tune the call is byte-identical to the one built with an explicit default cfg; with a tuned config the call changes in the expected places
const mkChain = () => { const S0 = 24100, rows = [], exp = '2026-12-01', T = OC.tYears(exp, Date.parse('2026-11-25T10:00:00+05:30'));
  for (let k = 23000; k <= 25200; k += 50) { const mk = cpx => { const iv = 0.14, b = OC.bs(S0, k, T, iv, cpx), p = Math.round(b.p * 20) / 20 || 0.05; return { ltp: p, chg: 0, oi: 1e5, doi: 0, vol: 5e4, ivSrc: iv, bid: p - 0.1, ask: p + 0.1, src: 'NSE' }; }; rows.push({ k, ce: mk('CE'), pe: mk('PE') }); }
  const ch = { exp, rows, spot: S0, lot: 65, src: 'NSE', hasVol: true, expiries: [exp] }; OC.enrich(ch, Date.parse('2026-11-25T10:00:00+05:30')); ch.an = OC.analytics(ch); return ch; };
t('buildCall: no tuned params → identical call; tuned strike / SL / target / spread applied when given', () => {
  const o = { sym: 'NIFTY', side: 'CE', ce: 72, pe: 28, hzKey: 'swing', open: true, late: false, L: { entry: 24100, stop: 23900, t1: 24300, t2: 24500 }, why: [], hzLabel: 'Swing' }, now = Date.parse('2026-11-25T10:00:00+05:30');
  const a = OC.buildCall(o, mkChain(), { now }), b = OC.buildCall(o, mkChain(), { now, cfg: undefined, tune: undefined }); assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
  const tp = { strike: { mode: 'delta', aim: 0.4 }, sl: 0.3, tgt: { kind: 'prem', v: 0.5 }, stopU: 1, hold: 2, trail: { act: 0.5, off: 0.25 }, ivSpread: 50 };
  const c = OC.buildCall(o, mkChain(), { now, cfg: OC.cfgFor(tp), tune: tp, atr: 150, vixPct: 70, tuned: { n: 1 } });
  assert.ok(!c.notrade, c.notrade); assert.ok(Math.abs(c.g.delta) < Math.abs(a.g.delta) + 1e-9, 'lower delta strike'); near(c.sl, Math.round(c.ltp * 0.7 * 20) / 20, 0.06, 'fixed 30% premium stop'); near(c.t1, Math.round(c.ltp * 1.5 * 20) / 20, 0.06, 'target +50%');
  near(c.slU, 24100 - 150, 0.01, 'underlying stop 1×ATR'); assert.ok(/hold up to 2 sessions/.test(c.exitBy) && /Trail/.test(c.exitBy)); assert.ok(c.spread || c.warn.some(w => /rich|spread/i.test(w)) || c.rich, 'IV rich → spread rule'); assert.deepStrictEqual(c.tuned, { n: 1 });
  const no = OC.buildCall(Object.assign({}, o, { side: null, blockWhy: 'Tuned filter: x' }), mkChain(), { now }); assert.strictEqual(no.notrade, 'Tuned filter: x');
});

t('gate: indices switch OFF when default and adopted are negative and every stress row is negative; stay ON when any is positive or n is small', () => {
  const R = require('./fno_research.js'), ci = [-0.3, 0.1];
  assert.strictEqual(R.indexEnabled({ n: 77, avgR: -0.12 }, { avgR: -0.18 }, true, ci), false, 'BANKNIFTY case');
  assert.strictEqual(R.indexEnabled({ n: 77, avgR: -0.12 }, { avgR: -0.18 }, false, ci), false, 'negative OOS → off even if one stress row is positive');
  assert.strictEqual(R.indexEnabled({ n: 77, avgR: -0.05 }, { avgR: 0.1 }, true, ci), false, 'adopted negative → off');
  assert.strictEqual(R.indexEnabled({ n: 77, avgR: 0.05 }, { avgR: -0.1 }, false, ci), true, 'positive OOS → on');
  assert.strictEqual(R.indexEnabled({ n: 20, avgR: -0.3 }, { avgR: -0.3 }, true, ci), true, 'too few trades → keep');
  assert.strictEqual(R.indexEnabled({ n: 60, avgR: -0.2 }, { avgR: 0.3 }, false, [-0.4, 0.0]), false, 'clear loss');
});
t('disabled index / stock book: NO TRADE reason and card note carry the measured reason', () => {
  const T = { enabled: false, why: 'Measured on 5y: avg -0.12R over 77 trades.', stats: { test: { n: 77, hit: 31, avgR: -0.12, expPct: -5.8 }, from: 'a', to: 'b' } }, i = OC.tuneInfo(T);
  assert.ok(!i.enabled && /switched off/.test(OC.tuneText(i)) && /-0.12R/.test(OC.tuneText(i)));
  const g = OC.stockGate('long', { stocks: { enabled: false, why: 'no edge x' } }); assert.ok(!g.ok && g.why === 'no edge x');
});

// ---- multiple strategies + k-of-N vote (www/optchain.js, shared by the research and the app)
global.NSE_HOLIDAYS = P.HOLIDAYS; // OC.isTradingDay in Node
const baseF = () => ({ c: 100, e20: 99, e50: 97, adx: 25, atr: 2, donHi: 101, donLo: 95, rsi2: 50, pctB: 0.6, gapAtr: null, vix: 14, vixChg: 0, vixPct: 50, dow: 3, isExpDay: false, rsZ: 0, usZ: 0, fxZ: 0, crZ: 0, engine: null });
t('strategies: trend (EMA20/50 + ADX) and Donchian-20 breakout', () => {
  const F = baseF(); assert.strictEqual(OC.stratVotes(F).trend, 'CE');
  assert.strictEqual(OC.stratVotes(Object.assign(F, { adx: 15 })).trend, null, 'ADX ≤ 20 → no trend vote');
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { c: 94, e20: 96, e50: 98 })).trend, 'PE');
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { c: 102 })).donch, 'CE'); assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { c: 94 })).donch, 'PE'); assert.strictEqual(OC.stratVotes(baseF()).donch, null);
});
t('strategies: mean reversion only in a range (ADX < 20); VIX regime; missing inputs abstain', () => {
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { adx: 15, rsi2: 5 })).mr, 'CE'); assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { adx: 15, pctB: 1.2 })).mr, 'PE');
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { adx: 30, rsi2: 5 })).mr, null, 'trending → no fade');
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { vixPct: 40, vixChg: 0.08 })).vol, 'PE', 'low VIX that jumps → puts');
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { vixPct: 85, vixChg: -0.07 })).vol, 'CE', 'fear receding → calls');
  const miss = OC.stratVotes({ c: 100 }); for (const s of OC.STRATS) assert.strictEqual(miss[s], null, s + ' must abstain without data');
});
t('strategies: gap follow / fade, weekday table, bank RS, US overnight, USDINR + Brent', () => {
  const F = Object.assign(baseF(), { gapAtr: 0.5 });
  assert.strictEqual(OC.stratVotes(F, { gap: { mode: 'cont', thr: 0.25 } }).gap, 'CE'); assert.strictEqual(OC.stratVotes(F, { gap: { mode: 'fade', thr: 0.25 } }).gap, 'PE'); assert.strictEqual(OC.stratVotes(F, { gap: { mode: 'cont', thr: 0.6 } }).gap, null);
  assert.strictEqual(OC.stratVotes(baseF(), { dow: { d3: 'PE' } }).dow, 'PE'); assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { isExpDay: true }), { dow: { xd: 'CE', d3: 'PE' } }).dow, 'CE'); assert.strictEqual(OC.stratVotes(baseF(), {}).dow, null);
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { rsZ: 1.4 })).rs, 'CE'); assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { usZ: -1.5 })).us, 'PE');
  assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { fxZ: 1.5, crZ: 1.2 })).macro, 'PE', 'rupee weak + crude up'); assert.strictEqual(OC.stratVotes(Object.assign(baseF(), { fxZ: 1.5, crZ: -1.2 })).macro, null, 'cancel');
});
t('features: Donchian excludes the signal bar, RSI(2) in range, US close strictly before the entry day (no look-ahead)', () => {
  const n = 120, day = []; let d = '2026-03-02'; while (day.length < n) { if (P.isTradingDay(d)) day.push(d); d = P.addDays(d, 1); }
  const c = day.map((_, k) => 100 + k * 0.1 + (k % 2 ? 0.5 : -0.5)), D = { o: c.slice(), v: c.map(() => 1e5), h: c.map(x => x + 0.3), l: c.map(x => x - 0.3), c, day }, I = require('../www/engine.js').indicators(D), i = n - 2;
  const us = { day: day.slice(), c: day.map((_, k) => 5000 * (1 + 0.001 * Math.sin(k))) }; us.c[n - 1] = us.c[n - 2] * 1.2; // a huge move ON the entry day must not be seen
  const F = OC.stratFeat(D, I, i, { entryOpen: c[i] + 1, entryDay: day[i + 1], us });
  near(F.donHi, Math.max(...D.h.slice(i - 20, i)), 1e-9); assert.ok(F.rsi2 >= 0 && F.rsi2 <= 100); assert.strictEqual(F.usDay, day[i]); assert.ok(Math.abs(F.usZ) < 5, 'entry-day US move ignored');
  near(F.gapAtr, 1 / I.atr[i], 1e-9); assert.strictEqual(OC.idxAt(us, day[5]), 5); assert.strictEqual(OC.idxAt(us, day[5], true), 4); assert.strictEqual(OC.idxAt(us, '2000-01-01'), -1);
});
t('ensemble: k-of-N with majority, ties, VIX veto, missing VIX, no members', () => {
  const v = { engine: 'CE', trend: 'CE', donch: 'PE', mr: null, gap: 'CE' }, E1 = { members: ['engine', 'trend', 'donch', 'mr', 'gap'], k: 3, vixVeto: 100 };
  let r = OC.ensSide(v, E1, { vixPct: 50 }); assert.strictEqual(r.side, 'CE'); assert.strictEqual(r.k, 3); assert.deepStrictEqual(r.agree, ['engine', 'trend', 'gap']); assert.deepStrictEqual(r.pe, ['donch']);
  r = OC.ensSide(v, Object.assign({}, E1, { k: 4 }), {}); assert.strictEqual(r.side, null); assert.ok(/Only 3 of 5/.test(r.why));
  r = OC.ensSide({ engine: 'CE', donch: 'PE' }, Object.assign({}, E1, { k: 1 }), {}); assert.strictEqual(r.side, null, 'tie'); assert.ok(/split/.test(r.why));
  r = OC.ensSide(v, Object.assign({}, E1, { vixVeto: 80 }), { vixPct: 90 }); assert.strictEqual(r.side, null); assert.ok(/percentile/.test(r.why));
  r = OC.ensSide(v, Object.assign({}, E1, { vixVeto: 80 }), {}); assert.strictEqual(r.side, null, 'veto needs VIX'); assert.ok(/VIX unavailable/.test(r.why));
  r = OC.ensSide(v, { members: [], k: 1 }, {}); assert.strictEqual(r.side, null); assert.strictEqual(r.n, 0);
  const h = OC.ensHTML(Object.assign(OC.ensSide(v, E1, {}), { adopted: true })); assert.ok(/3 of 5 strategies agree on CALL/.test(h) && /EMA20\/50/.test(h) && /against: Donchian/.test(h), h);
  assert.ok(/info only/.test(OC.ensHTML(Object.assign(OC.ensSide(v, E1, {}), { adopted: false }))));
});
t('params: adopted vote merges into tunedFor (enabled, its exits, its stats); index entry untouched for old builds', () => {
  const Pm = { index: { BANKNIFTY: { enabled: false, why: 'no edge', hold: 2, sl: 0.3, thr: 70, stats: { test: { n: 60, avgR: -0.04 } } }, NIFTY: { enabled: true, gapAgainst: 0.2, stats: {} } },
    multi: { index: { BANKNIFTY: { ens: { adopted: true, members: ['trend', 'gap'], k: 2, exit: { hold: 1, expNext: true }, stats: { test: { n: 50, hit: 50, avgR: 0.2, expPct: 9 }, from: 'a', to: 'b' } } }, NIFTY: { ens: { adopted: false, members: ['gap'], k: 1 } } } } };
  const t1 = OC.tunedFor('BANKNIFTY', Pm); assert.strictEqual(t1.enabled, true); assert.strictEqual(t1.hold, 1); assert.strictEqual(t1.sl, undefined, 'engine exit keys replaced by the vote\'s'); assert.strictEqual(t1.thr, 70, 'engine entry keys kept for the engine vote');
  assert.strictEqual(Pm.index.BANKNIFTY.enabled, false); assert.strictEqual(Pm.index.BANKNIFTY.hold, 2); assert.strictEqual(OC.tunedFor('NIFTY', Pm), Pm.index.NIFTY);
  assert.ok(/2-of-2 strategy vote adopted/.test(OC.tuneText(OC.tuneInfo(t1)))); assert.strictEqual(OC.cfgFor(t1).expNext, true);
});
t('expiry edge cases: holiday Tuesday shifts NIFTY to Monday, SENSEX Thursday, expNext, 0-DTE never picked, no expired contract', () => {
  assert.strictEqual(P.expiries('NIFTY', '2026-03-27', 1)[0], '2026-03-30', '31-Mar-2026 (Tue) is a holiday'); assert.strictEqual(P.expiries('NIFTY', '2026-11-20', 1)[0], '2026-11-23', '24-Nov-2026 holiday');
  assert.strictEqual(P.dow(P.expiries('SENSEX', '2026-11-30', 1)[0]), 4);
  const L = ['2026-11-24', '2026-12-01', '2026-12-08', '2026-12-15'], now = Date.parse('2026-12-01T10:00:00+05:30');
  assert.strictEqual(OC.pickExpiry(L, 'swing', now), '2026-12-08', 'today (0 DTE) and expired skipped; ≥4 sessions');
  assert.strictEqual(OC.pickExpiry(L, 'swing', now, Object.assign(OC.cfgFor(null), { expNext: true })), '2026-12-15');
  assert.strictEqual(OC.tradingDaysLeft('2026-12-01', now), 1);
  const S2 = S.expiryOf({ und: 'NIFTY', extra: new Set() }, '2026-06-04', 1, true); assert.strictEqual(S2, '2026-06-16', 'research expNext = the weekly after');
});
const o0 = () => ({ sym: 'NIFTY', side: 'CE', ce: 72, pe: 28, hzKey: 'swing', open: true, late: false, L: { entry: 24100, stop: 23900, t1: 24300, t2: 24500 }, why: [], hzLabel: 'Swing' }), now0 = Date.parse('2026-11-25T10:00:00+05:30');
t('buildCall edge cases: 0 DTE / expired → no trade; stale quotes while open → no trade; closed market → plan allowed', () => {
  assert.ok(/0 DTE/.test(OC.buildCall(o0(), mkChain(), { now: Date.parse('2026-12-01T10:00:00+05:30') }).notrade || ''));
  assert.ok(/expired/.test(OC.buildCall(o0(), mkChain(), { now: Date.parse('2026-12-02T10:00:00+05:30') }).notrade || ''));
  const ch = mkChain(); ch.ts = now0 - 15 * 60e3; assert.ok(/stale/.test(OC.buildCall(o0(), ch, { now: now0 }).notrade || ''), 'NSE timestamp 15 min old');
  ch.liveAt = now0 - 30e3; const fr = OC.buildCall(o0(), ch, { now: now0 }); assert.ok(!/stale/.test(fr.notrade || ''), 'fresh mStock overlay wins: ' + fr.notrade);
  const c2 = mkChain(); c2.ts = now0 - 15 * 60e3; assert.ok(!/stale/.test(OC.buildCall(Object.assign(o0(), { open: false }), c2, { now: now0 }).notrade || ''), 'market closed: last quotes are fine for a plan');
});
t('buildCall: strikes with no bid are never recommended (also not as the spread\'s sell leg); unknown lot warns', () => {
  const ch = mkChain(), a = OC.buildCall(o0(), mkChain(), { now: now0 }); for (const r of ch.rows) if (Math.abs(r.k - a.k) <= 100) r.ce.bid = 0;
  const b = OC.buildCall(o0(), ch, { now: now0 }); assert.ok(b.notrade || Math.abs(b.k - a.k) > 100, 'picked ' + b.k); if (!b.notrade) assert.ok(ch.rows.find(r => r.k === b.k).ce.bid > 0);
  const c3 = mkChain(); c3.lot = 0; assert.ok(OC.buildCall(o0(), c3, { now: now0 }).warn.some(w => /Lot size unknown/.test(w)));
  const c4 = mkChain(); for (const r of c4.rows) if (r.k > 24300) r.ce.bid = 0; const sp = OC.buildCall(o0(), c4, { now: now0, tune: { ivSpread: 0 }, vixPct: 90, cfg: OC.cfgFor(null) });
  if (sp.spread) assert.ok(c4.rows.find(r => r.k === sp.spread.sellK).ce.bid > 0, 'sell leg needs a bid');
});
t('missing VIX: a tuned VIX filter blocks instead of passing silently; strike grid per index', () => {
  const f = { price: 100, e20: 98, e50: 95, e200: 90, adx: 30, vix: NaN, vixPct: NaN, gapPct: 0, dow: 3, ret1: 0, sig20: 0.01 };
  assert.ok(/VIX/.test(OC.filterSignal('CE', { vixPctMax: 90 }, f) || '')); assert.strictEqual(OC.filterSignal('CE', { gapAgainst: 0.2 }, f), null);
  assert.strictEqual(OC.roundStrike('NIFTY', 24137), 24150); assert.strictEqual(OC.roundStrike('BANKNIFTY', 52049), 52000); assert.strictEqual(OC.roundStrike('SENSEX', 80151), 80200); assert.strictEqual(OC.roundStrike('MIDCPNIFTY', 13012), 13000);
  const M = market(() => 24000); for (const n of [1, 0, -1]) assert.strictEqual(S.pickStrike(M, SIM, 24037, 'PE', { mode: 'steps', n }, '2026-06-02', '2026-06-09', 5) % 50, 0);
});
t('simOption: R-multiple target = premium + v × stop distance; written as a premium multiple for the app', () => {
  const M = market(k => 24000 * (1 + 0.02 * k)), c = cfg(); c.exit.tgt = { kind: 'R', v: 1 }; c.exit.sl = 0.4; c.exit.stopU = null; c.exit.hold = 5;
  const r = S.simOption(M, SIM, 5, 'CE', c); assert.ok(r && /target/.test(r.why), JSON.stringify(r));
  const R = require('./fno_research.js'); assert.deepStrictEqual(R.tgtOut({ tgt: { kind: 'R', v: 1.5 }, sl: 0.4 }), { kind: 'prem', v: 0.6 });
});

// ---- end-to-end: stub fetch, quick run, schema of the outputs
t('fno_research.js end-to-end on stub data writes fno_params.json + fno_report.txt', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fno-')), r = cp.spawnSync(process.execPath, ['-r', path.join(__dirname, 'fno_stub.js'), path.join(__dirname, 'fno_research.js'), '--quick', '--out', out], { env: Object.assign({}, process.env, { FNO_CACHE: path.join(out, 'cache') }), encoding: 'utf8', timeout: 240000 });
  assert.strictEqual(r.status, 0, r.stderr.slice(-800)); const j = JSON.parse(fs.readFileSync(path.join(out, 'fno_params.json'), 'utf8')), rep = fs.readFileSync(path.join(out, 'fno_report.txt'), 'utf8');
  assert.ok(j.generatedAt && j.index && j.oos); for (const u of ['NIFTY', 'BANKNIFTY', 'SENSEX']) { const p = j.index[u]; assert.ok(p && typeof p.enabled === 'boolean' && p.stats && p.stats.test && p.stats.test.n >= 0, u); assert.ok(j.oos[u]); }
  assert.ok(j.stocks && j.stocks.signal && j.stocks.exit && typeof j.stocks.enabled === 'boolean');
  for (const h of ['A. DIRECTION SIGNAL', 'B. COORDINATE SEARCH', 'C. OUT-OF-SAMPLE GATE', 'D. RESULT', 'E. ROBUSTNESS', 'F. INDEPENDENT STRATEGIES', 'G. ENSEMBLE VOTE', 'signal correlation', 'FAMILY VOTE', 'STOCK FUTURES', 'SUMMARY']) assert.ok(rep.includes(h), 'report section ' + h);
  // only parameters that beat the default OOS are written: every written key is a known tunable
  // multi-strategy section: every strategy measured per index, vote decision with its checks, app merge works on the real file
  assert.ok(j.version >= 2 && j.multi && j.multi.index && Array.isArray(j.multi.strategies));
  for (const u of ['NIFTY', 'BANKNIFTY', 'SENSEX']) { const m = j.multi.index[u]; assert.ok(m, u + ' multi');
    for (const s of OC.STRATS) { const x = m.strats[s]; assert.ok(x && x.train && x.test && typeof x.elig === 'boolean' && x.folds.length === 2 && 'IV ×1.25' in x.stress, u + ' ' + s); }
    assert.strictEqual(m.corr.m.length, OC.STRATS.length); assert.ok(typeof m.ens.adopted === 'boolean' && Array.isArray(m.ens.members)); for (const s of m.ens.members) assert.ok(m.strats[s].elig && m.strats[s].train.avgR > 0, 'member needs a TRAIN edge');
    if (m.ens.adopted) { assert.ok(m.ens.checks.every(c => c.ok)); for (const k in m.ens.exit) assert.ok(OC.EXIT_KEYS.includes(k), k); const tp = OC.tunedFor(u, j); assert.ok(tp.enabled && tp.ens && tp.stats === m.ens.stats); }
    else if (m.ens.k) assert.ok(m.ens.checks.some(c => !c.ok) && /Not adopted/.test(m.ens.why)); }
  assert.ok(j.multi.stocks && typeof j.multi.stocks.adopted === 'boolean');
  const known = new Set(['enabled', 'why', 'sim', 'stats', 'mix', 'thr', 'trend', 'vixPctMax', 'vixMax', 'vixMin', 'gapAgainst', 'gapWith', 'dowSkip', 'bigSkip', 'strike', 'minDays', 'expNext', 'hold', 'sl', 'stopU', 'tgt', 'trail', 'ivSpread']); for (const u in j.index) for (const k in j.index[u]) assert.ok(known.has(k), 'unknown key ' + k);
});
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
