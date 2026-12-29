// Tests for the on-phone F&O research (www/fno-core.js + www/fno-worker.js) and the pro option analytics in www/optchain.js.
// Run: node tools/fno_phone.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm'), zlib = require('zlib');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnoph-')); process.env.FNO_CACHE = path.join(tmp, 'cache'); // never touch the real Yahoo cache
require('./fno_stub.js'); // deterministic synthetic Yahoo data via global.fetch
const P = require('../www/paper.js'), OC = require('../www/optchain.js'), C = require('../www/fno-core.js'), R = require('./fno_research.js');
global.NSE_HOLIDAYS = P.HOLIDAYS;
let pass = 0, fail = 0; const q = [];
const t = (name, fn) => q.push([name, fn]);
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b} ± ${eps}, got ${a}`);
const WWW = path.join(__dirname, '..', 'www');

// ---- fake Web Worker: vm context with self, importScripts (from www/) and an in-memory LDB (bars as typed arrays, no `day` field, like IndexedDB)
function fakeLDB(bars, docs) {
  const B = new Map(Object.entries(bars).map(([k, D]) => [k, { t: Float64Array.from(D.t), o: Float64Array.from(D.o), h: Float64Array.from(D.h), l: Float64Array.from(D.l), c: Float64Array.from(D.c), v: Float64Array.from(D.v) }]));
  const Dc = new Map(Object.entries(docs || {})); const writes = [];
  return { B, Dc, writes, ready: async () => true, getBars: async s => B.get(s) || null, getDoc: async n => Dc.has(n) ? JSON.parse(JSON.stringify(Dc.get(n))) : null, putDoc: async (n, o) => { writes.push(n); Dc.set(n, o == null ? null : JSON.parse(JSON.stringify(o))); }, putBars: async () => {}, mergeBars: async () => {}, listBars: async () => [], bytes: async () => ({}) };
}
function worker(ldb) {
  const out = [], ctx = { console, Date, Math, JSON, Promise, setTimeout, clearTimeout, Map, Set, Float64Array, Uint8Array, Array, Object, String, Number, isFinite, isNaN, parseFloat, Error, TextDecoder };
  ctx.self = ctx; ctx.postMessage = m => { out.push(m); if (ctx.onPost) ctx.onPost(m); };
  ctx.importScripts = (...files) => { for (const f of files) { if (f === 'localdb.js') { ctx.LDB = ldb; continue; } vm.runInContext(fs.readFileSync(path.join(WWW, f), 'utf8'), ctx, { filename: f }); } };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(WWW, 'fno-worker.js'), 'utf8'), ctx, { filename: 'fno-worker.js' });
  const send = m => ctx.onmessage({ data: m });
  const until = type => new Promise((res, rej) => { const k = setInterval(() => { const m = out.find(x => x.type === type || x.type === 'error'); if (m) { clearInterval(k); m.type === 'error' && type !== 'error' ? rej(new Error(m.message)) : res(m); } }, 20); });
  return { ctx, out, send, until };
}
const mask = s => s.replace(/configurations, \d+s;/g, 'configurations, Xs;').replace(/Runtime .*\n/, 'Runtime X\n');
const NOW = Date.parse('2026-12-29T02:00:00Z');

t('worker path == Node path (same bars → identical fno_params and report); resumes from a checkpoint after a stop', async () => {
  const data = await R.loadData(); assert.ok(Object.keys(data.bars).length > 60, 'stub bars');
  const opts = { quick: true, limit: 40, now: NOW };
  const node = await C.run(data, opts, {});
  assert.ok(!node.stopped && node.params.index.NIFTY && node.params.stocks, 'node run complete');
  // worker: first run stopped after the first stage
  const ldb = fakeLDB(data.bars, { universe: { fno: data.names } }), W1 = worker(ldb);
  W1.ctx.onPost = m => { if (m.type === 'progress' && /: NIFTY$/.test(m.text || '')) W1.send({ cmd: 'stop' }); };
  W1.send({ cmd: 'run', opts: { quick: true, limit: 40 }, now: NOW }); const p1 = await W1.until('paused');
  assert.strictEqual(p1.done, 1, 'stopped after NIFTY'); const ck = ldb.Dc.get('fno_ckpt'); assert.ok(ck && ck.stages.NIFTY && !ck.stages.BANKNIFTY, 'checkpoint holds NIFTY only'); assert.ok(!ldb.Dc.get('fno_params'));
  // second run (new worker, like after Android killed the app) finishes from the checkpoint
  const W2 = worker(ldb); W2.send({ cmd: 'run', opts: { quick: true, limit: 40 }, now: NOW + 3600e3 }); const done = await W2.until('done');
  const ph = ldb.Dc.get('fno_params'), rep = ldb.Dc.get('fno_report'); assert.strictEqual(ph.source, 'phone'); delete ph.source;
  { const diff = (x, y, p) => { if (JSON.stringify(x) === JSON.stringify(y)) return; if (typeof x !== 'object' || !x || !y) { console.log('DIFF', p, JSON.stringify(x).slice(0, 160), '|', JSON.stringify(y).slice(0, 160)); return; } for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) diff(x[k], y[k], p + '.' + k); }; if (process.env.DBG) diff(ph, JSON.parse(JSON.stringify(node.params)), ''); }
  assert.deepStrictEqual(ph, JSON.parse(JSON.stringify(node.params)), 'fno_params identical (generatedAt kept from the first, checkpointed run)');
  assert.strictEqual(mask(rep).replace(' (resumed from a checkpoint)', ''), mask(node.report), 'report identical');
  assert.strictEqual(ldb.Dc.get('fno_ckpt'), null, 'checkpoint cleared'); assert.ok(/NIFTY (ON|OFF)/.test(done.summary));
  // a clean worker run (no checkpoint) also equals Node
  const l2 = fakeLDB(data.bars, { universe: { fno: data.names } }), W3 = worker(l2); W3.send({ cmd: 'run', opts: { quick: true, limit: 40 }, now: NOW }); await W3.until('done');
  const p3 = l2.Dc.get('fno_params'); delete p3.source; assert.deepStrictEqual(p3, JSON.parse(JSON.stringify(node.params)));
});
t('worker: no index history → clear error; forming bar of today is dropped; universe doc formats', async () => {
  const W = worker(fakeLDB({}, {})); W.send({ cmd: 'run', opts: {} }); const e = await W.until('error'); assert.ok(/No index history/.test(e.message), e.message);
  const ctx = worker(fakeLDB({}, {})).ctx, now = Date.parse('2026-12-29T06:00:00Z'), t0 = Math.floor(Date.parse('2026-12-28T04:00:00Z') / 1000);
  const D = { t: [t0, t0 + 86400], o: [1, 1], h: [1, 1], l: [1, 1], c: [1, 2], v: [0, 0] };
  assert.strictEqual(vm.runInContext('completed', ctx)(D, now).c.length, 1, 'today 11:30 IST: forming bar dropped');
  assert.strictEqual(vm.runInContext('completed', ctx)(D, Date.parse('2026-12-29T11:00:00Z')).c.length, 2, 'after 15:45 IST kept');
  const uni = vm.runInContext('universe', ctx), names = Array.from({ length: 60 }, (_, i) => 'S' + i);
  assert.strictEqual(uni({ fno: names }).names.length, 60); const o = uni({ fno: Object.fromEntries(names.map(n => [n, 100])) }); assert.strictEqual(o.lots.S1, 100); assert.strictEqual(uni(null).src, 'fallback list');
});
t('normBars: typed arrays, IST day, merges duplicate days, drops bad bars, idempotent', () => {
  const t0 = Date.parse('2026-12-01T04:00:00Z') / 1000, D = C.normBars({ t: Float64Array.from([t0, t0 + 3600, t0 + 86400, t0 + 2 * 86400]), o: [10, 11, 12, 0], h: [12, 13, 14, 1], l: [9, 10, 11, 1], c: [11, 12, 13, 1], v: [1, 2, 3, 4] });
  assert.deepStrictEqual(D.day, ['2026-12-01', '2026-12-02']); assert.strictEqual(D.h[0], 13); assert.strictEqual(D.c[0], 12); assert.strictEqual(D.v[0], 3); assert.deepStrictEqual(C.normBars(D), D);
});

// ---- OI build-up, PCR, max pain, IV rank
t('OI build-up: price × OI change → LB / SB / SC / LU; futures thresholds ignore noise', () => {
  assert.strictEqual(OC.interpret(5, 100), 'LB'); assert.strictEqual(OC.interpret(-5, 100), 'SB'); assert.strictEqual(OC.interpret(5, -100), 'SC'); assert.strictEqual(OC.interpret(-5, -100), 'LU'); assert.strictEqual(OC.interpret(0, 100), '');
  assert.strictEqual(OC.futBuildup(0.004, 0.03), 'LB'); assert.strictEqual(OC.futBuildup(-0.004, 0.03), 'SB'); assert.strictEqual(OC.futBuildup(0.004, -0.03), 'SC'); assert.strictEqual(OC.futBuildup(-0.004, -0.03), 'LU');
  assert.strictEqual(OC.futBuildup(0.0004, 0.05), '', 'price flat'); assert.strictEqual(OC.futBuildup(0.01, 0.002), '', 'OI flat'); assert.strictEqual(OC.futBuildup(NaN, 0.1), '');
  const d = { stocks: [{ metadata: { instrumentType: 'Index Futures', expiryDate: '27-Jan-2027', lastPrice: 24200, change: 50, pChange: 0.2 }, marketDeptOrderBook: { tradeInfo: { openInterest: 1000, changeinOpenInterest: 0 } } },
    { metadata: { instrumentType: 'Index Futures', expiryDate: '30-Dec-2026', lastPrice: '24,150.5', change: 120, pChange: 0.5 }, marketDeptOrderBook: { tradeInfo: { openInterest: 20000, changeinOpenInterest: 1500 } } },
    { metadata: { instrumentType: 'Index Options', expiryDate: '30-Dec-2026', lastPrice: 100 } }] };
  const f = OC.parseQuoteDerivative(d); assert.strictEqual(f.exp, '2026-12-30'); assert.strictEqual(f.px, 24150.5); assert.strictEqual(f.b, 'LB'); assert.strictEqual(f.oiAll, 21000); assert.strictEqual(OC.parseQuoteDerivative({}), null);
});
const chain = (rows, spot = 100) => { const ch = { exp: '2027-01-05', spot, rows, T: 7 / 365 }; ch.an = OC.analytics(ch); return ch; };
t('PCR (OI and volume) and max pain by hand; OI walls and build-up summary', () => {
  const rows = [{ k: 90, ce: { oi: 100, vol: 10 }, pe: { oi: 500, vol: 40 } }, { k: 100, ce: { oi: 300, vol: 30 }, pe: { oi: 300, vol: 30 } }, { k: 110, ce: { oi: 600, vol: 60 }, pe: { oi: 100, vol: 5 } }];
  const ch = chain(rows); near(ch.an.pcr, 900 / 1000, 1e-12); near(ch.an.pcrVol, 75 / 100, 1e-12);
  // payout at 90: CE 0 + PE (300·10 + 100·20) = 5000; at 100: CE 100·10 + PE 100·10 = 2000; at 110: CE 100·20 + 300·10 = 5000 + PE 0 → max pain 100
  assert.strictEqual(OC.maxPain(rows), 100); assert.strictEqual(ch.an.res, 110); assert.strictEqual(ch.an.sup, 90);
  const w = OC.walls(Object.assign(ch, { an: Object.assign(ch.an, { step: 10 }) }), 2); assert.deepStrictEqual(w.res.map(x => x.k), [100, 110]); assert.deepStrictEqual(w.sup.map(x => x.k), [100, 90]);
  rows[0].pe.interp = 'SB'; rows[0].pe.doi = 400; rows[2].ce.interp = 'SB'; rows[2].ce.doi = 300; rows[1].ce.interp = 'LU'; rows[1].ce.doi = -100;
  const b = OC.buildupSummary(ch); assert.strictEqual(b.ceDom.k, 'SB'); near(b.ceDom.share, 0.75, 1e-9); assert.strictEqual(b.peDom.k, 'SB'); assert.ok(/Short build-up/.test(b.text));
  assert.strictEqual(OC.buildupSummary(chain([{ k: 100, ce: { oi: 1 }, pe: { oi: 1 } }])), null);
});
t('IV rank / percentile from stored daily ATM IV; needs ≥ 20 days; PCR trend z-score', () => {
  const h = Array.from({ length: 100 }, (_, i) => 0.10 + i * 0.001); // 0.100 … 0.199
  const s = OC.ivStats(h, 0.15); near(s.rank, 50.505, 0.01); near(s.pct, 50, 1e-9); assert.strictEqual(s.n, 100);
  assert.strictEqual(OC.ivStats(h, 0.25).rank, 100); assert.strictEqual(OC.ivStats(h, 0.05).pct, 0); assert.strictEqual(OC.ivStats(h.slice(0, 10), 0.15).pct, undefined, '< 20 days → no percentile');
  assert.ok(/expensive/.test(OC.ivLabel({ pct: 85 }))); assert.ok(/cheap/.test(OC.ivLabel({ pct: 10 })));
  const p = OC.pcrStats([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0.8, 1.2, 0.8, 1.2, 0.8, 1.2, 0.8, 1.2, 0.8, 1.2], 1.4); near(p.avg20, 1, 1e-9); assert.ok(p.z > 2); assert.strictEqual(OC.pcrStats([1, 1], 1).z, null);
});
t('expected move: 1σ range holds ≈ 68%, probabilities are lognormal and symmetric enough', () => {
  near(OC.probBetween(100, 0, Infinity, 0.2, 0.1), 1, 1e-9); const p = OC.probBetween(100, 100 * Math.exp(-0.2 * Math.sqrt(0.1)), 100 * Math.exp(0.2 * Math.sqrt(0.1)), 0.2, 0.1); near(p, 0.68, 0.02);
  const ch = chain([{ k: 100, ce: { ltp: 2, iv: 0.2, oi: 1 }, pe: { ltp: 2, iv: 0.2, oi: 1 } }]); const em = OC.expMove(ch); near(em.sig, 100 * 0.2 * Math.sqrt(7 / 365), 1e-9); near(em.pIn, 0.68, 0.02); assert.strictEqual(em.straddle, 4);
});
t('payoff / Greeks: long call BE = K + premium, loss capped at the premium; bull call spread capped both ways', () => {
  const L1 = [{ k: 100, cp: 'CE', q: 1, px: 3, iv: 0.2 }], p1 = OC.payoff(L1, 100, 7 / 365, 20); near(p1.be[0], 103, 0.01); near(p1.maxLoss, -3, 1e-9); assert.strictEqual(p1.maxProfit, Infinity);
  const L2 = [{ k: 100, cp: 'CE', q: 1, px: 3, iv: 0.2 }, { k: 105, cp: 'CE', q: -1, px: 1, iv: 0.2 }], p2 = OC.payoff(L2, 100, 7 / 365, 20); near(p2.maxProfit, 3, 1e-9); near(p2.maxLoss, -2, 1e-9); near(p2.be[0], 102, 0.01);
  const g = OC.legsGreeks(L2, 100, 7 / 365), a = OC.bs(100, 100, 7 / 365, 0.2, 'CE'), b = OC.bs(100, 105, 7 / 365, 0.2, 'CE'); near(g.delta, a.delta - b.delta, 1e-12); near(g.theta, a.theta - b.theta, 1e-12);
  const pp = OC.payoff([{ k: 100, cp: 'PE', q: -1, px: 2, iv: 0.2 }], 100, 0.02, 20); near(pp.maxLoss, -98, 0.02, 'short put: loss bounded at spot 0'); assert.strictEqual(OC.payoff([{ k: 100, cp: 'CE', q: -1, px: 2, iv: 0.2 }], 100, 0.02, 20).maxLoss, -Infinity, 'naked short call: unlimited');
});

// ---- calendar 2027
t('2027 expiries (NSE circular 179/2026 holidays): NIFTY Tue, SENSEX Thu, monthly last Tue, holiday shifts', () => {
  assert.strictEqual(OC.expiries('NIFTY', '2027-01-20', 1)[0], '2027-01-25', 'Tue 26-Jan-2027 Republic Day → Mon 25-Jan');
  assert.strictEqual(OC.expiries('BANKNIFTY', '2027-01-04', 1)[0], '2027-01-25', 'monthly last Tuesday is a holiday → Monday');
  assert.strictEqual(OC.expiries('SENSEX', '2027-04-12', 1)[0], '2027-04-13', 'Thu 15-Apr (Ram Navami) and Wed 14-Apr (Ambedkar Jayanti) → Tue 13-Apr');
  assert.strictEqual(OC.expiries('BANKNIFTY', '2027-03-01', 1)[0], '2027-03-30'); assert.strictEqual(OC.expiries('SENSEX', '2027-10-25', 1)[0], '2027-10-28');
  assert.deepStrictEqual(OC.expiries('NIFTY', '2027-12-25', 2), ['2027-12-28', '2028-01-04']);
  for (const d of ['2027-01-26', '2027-03-10', '2027-03-22', '2027-03-26', '2027-04-14', '2027-04-15', '2027-04-19', '2027-05-17', '2027-06-16', '2027-10-29']) assert.strictEqual(OC.isTradingDay(d), false, d);
  assert.strictEqual(OC.isTradingDay('2027-03-23'), true); assert.strictEqual(OC.calWarn('2027-12-28'), null); assert.ok(/not published/.test(OC.calWarn('2028-01-04')));
  // research calendar (www/fno-sim.js) gets the same dates when the holiday list is passed as `extra`
  const S = require('../www/fno-sim.js'); assert.strictEqual(S.expiryOf({ und: 'NIFTY', extra: OC.HOL }, '2027-01-21', 1), '2027-01-25');
});
t('lot sizes: dated table and contract-list mismatch warning', () => {
  assert.strictEqual(OC.lotOn('NIFTY', '2025-12-29'), 75); assert.strictEqual(OC.lotOn('NIFTY', '2026-12-29'), 65); assert.strictEqual(OC.lotOn('BANKNIFTY', '2027-01-25'), 30);
  assert.strictEqual(OC.lotWarn('NIFTY', '2027-01-05', 65), null); assert.ok(/revision/.test(OC.lotWarn('NIFTY', '2027-07-06', 75))); assert.strictEqual(OC.lotWarn('RELIANCE', '2027-01-05', 500), null);
});

// ---- bhavcopy + history
const HDR = 'TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,Rmks,Rsvd1,Rsvd2,Rsvd3,Rsvd4';
const row = (tp, sym, exp, k, cp, cl, und, oi, doi, vol, lot) => ['2026-12-24', '2026-12-24', 'FO', 'NSE', tp, 1, '', sym, '', exp, exp, k, cp, '', cl, cl, cl, cl, cl, cl, und, cl, oi, doi, vol, 0, 0, 'F1', lot, '', '', '', '', ''].join(',');
function bhavCSV() {
  const L = [HDR, row('IDF', 'NIFTY', '2026-12-29', '', '', 24120, 24100, 15000, 500, 900, 65), row('IDF', 'NIFTY', '2027-01-26', '', '', 24260, 24100, 5000, 800, 100, 65), row('STF', 'RELIANCE', '2026-12-29', '', '', 1500, 1498, 9000, -100, 50, 500)];
  for (const k of [23900, 24000, 24100, 24200, 24300]) { const T = 5 / 365, c = OC.bs(24100, k, T, 0.12, 'CE').p, p = OC.bs(24100, k, T, 0.12, 'PE').p; L.push(row('IDO', 'NIFTY', '2026-12-29', k, 'CE', c.toFixed(2), 24100, k >= 24200 ? 9000 : 2000, 0, 100, 65), row('IDO', 'NIFTY', '2026-12-29', k, 'PE', p.toFixed(2), 24100, k <= 24000 ? 8000 : 3000, 0, 120, 65)); }
  L.push(row('IDO', 'NIFTY', '2027-01-05', 24100, 'CE', 200, 24100, 1000, 0, 10, 65));
  return L.join('\n') + '\n';
}
t('F&O bhavcopy (UDiFF): PCR all expiries, futures OI summed over expiries, near-expiry max pain / ATM IV, lot', () => {
  const r = OC.parseFoBhav(bhavCSV()); assert.strictEqual(r.day, '2026-12-24'); const n = r.und.NIFTY;
  near(n.pcr, (8000 * 2 + 3000 * 3) / (2000 * 3 + 9000 * 2 + 1000), 1e-4); assert.strictEqual(n.futOI, 20000); assert.strictEqual(n.futPx, 24120); assert.strictEqual(n.lot, 65); assert.strictEqual(n.exp, '2026-12-29'); assert.strictEqual(n.src, 'bhav');
  near(n.atmIV, 0.12, 0.01, 'ATM IV solved from settlement prices'); assert.ok(n.mp >= 24000 && n.mp <= 24200, 'max pain ' + n.mp); assert.strictEqual(n.res, 24200); assert.strictEqual(r.und.RELIANCE.futOI, 9000);
  assert.deepStrictEqual(Object.keys(OC.parseFoBhav(bhavCSV(), ['NIFTY']).und), ['NIFTY']); assert.strictEqual(OC.parseFoBhav('x'), null);
  assert.ok(/BhavCopy_NSE_FO_0_0_0_20261224_F_0000\.csv\.zip$/.test(OC.bhavUrl('2026-12-24')));
});
t('unzipFirst: deflate ZIP (as NSE serves) and stored ZIP', async () => {
  const txt = Buffer.from(bhavCSV()), mk = (method, data) => { const name = Buffer.from('a.csv'), h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6); h.writeUInt16LE(method, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(txt.length, 22); h.writeUInt16LE(name.length, 26); return Buffer.concat([h, name, data]); };
  const a = await OC.unzipFirst(mk(8, zlib.deflateRawSync(txt))); assert.strictEqual(Buffer.from(a).toString(), txt.toString());
  const b = await OC.unzipFirst(mk(0, txt)); assert.strictEqual(Buffer.from(b).toString(), txt.toString());
  await assert.rejects(OC.unzipFirst(Buffer.from('not a zip at all, sorry')));
});
t('history doc: bhav rows win over live rows, live rows refresh each other, series aligned, capped length', () => {
  let d = OC.histPut(null, 'NIFTY', '2026-12-24', { src: 'chain', pcr: 1, atmIV: 0.1 }); d = OC.histPut(d, 'NIFTY', '2026-12-24', { src: 'chain', pcr: 1.1, atmIV: null });
  assert.strictEqual(d.und.NIFTY['2026-12-24'].pcr, 1.1); assert.strictEqual(d.und.NIFTY['2026-12-24'].atmIV, 0.1, 'null does not erase');
  d = OC.histPut(d, 'NIFTY', '2026-12-24', { src: 'bhav', pcr: 1.2, futOI: 5 }); d = OC.histPut(d, 'NIFTY', '2026-12-24', { src: 'chain', pcr: 9, strd: 300 });
  assert.strictEqual(d.und.NIFTY['2026-12-24'].pcr, 1.2, 'official EOD kept'); assert.strictEqual(d.und.NIFTY['2026-12-24'].strd, 300, 'missing field filled');
  for (let i = 1; i <= 5; i++) d = OC.histPut(d, 'NIFTY', `2026-12-${String(24 + i).padStart(2, '0')}`, { src: 'chain', pcr: i }, 4);
  const s = OC.histSeries(d, 'NIFTY'); assert.strictEqual(s.day.length, 4); assert.deepStrictEqual(s.pcr, [2, 3, 4, 5]); assert.strictEqual(OC.histSeries(d, 'NIFTY', '2026-12-28').day.length, 2, 'upTo exclusive');
});
t('PCR / futures-OI strategies: abstain without history or without a TRAIN choice; vote with same-day history only', () => {
  const n = 80, day = []; let x = '2026-08-03'; while (day.length < n) { if (OC.isTradingDay(x)) day.push(x); x = P.addDays(x, 1); }
  const c = day.map((_, k) => 100 + k * 0.2), D = { o: c.slice(), h: c.map(v => v + 0.5), l: c.map(v => v - 0.5), c, v: c.map(() => 1e5), day }, I = require('../www/engine.js').indicators(D), i = n - 1;
  const foh = { day: day.slice(), pcr: day.map((_, k) => 1 + 0.05 * Math.sin(k)), futOI: day.map((_, k) => 1e5 * Math.pow(1.03, k)) }; foh.pcr[i] = 1.6;
  const F = OC.stratFeat(D, I, i, { foh }); assert.ok(F.pcrZ > 1, 'pcr z ' + F.pcrZ); assert.strictEqual(F.oiB, 'LB', 'price ↑ 0.17%, OI ↑ 3%');
  assert.strictEqual(OC.stratVotes(F).pcr, null, 'no TRAIN choice → abstain'); assert.strictEqual(OC.stratVotes(F, { pcr: { mode: 'support' } }).pcr, 'CE'); assert.strictEqual(OC.stratVotes(F, { pcr: { mode: 'contra' } }).pcr, 'PE'); assert.strictEqual(OC.stratVotes(F).oi, 'CE');
  const stale = { day: day.slice(0, n - 1), pcr: foh.pcr.slice(0, n - 1), futOI: foh.futOI.slice(0, n - 1) }, F2 = OC.stratFeat(D, I, i, { foh: stale }); assert.strictEqual(F2.pcrZ, undefined); assert.strictEqual(F2.oiB, undefined, 'yesterday\'s row never votes today');
  assert.strictEqual(OC.stratVotes(OC.stratFeat(D, I, i, {})).oi, null);
});

// ---- call building: ban, context-only PCR, defined-risk spreads, breakeven probability
const mkChain = (pcrPut = 1e5) => { const S0 = 24100, rows = [], exp = '2026-12-01', T = OC.tYears(exp, Date.parse('2026-11-25T10:00:00+05:30'));
  for (let k = 23000; k <= 25200; k += 50) { const mk = (cpx, oi) => { const iv = 0.14, b = OC.bs(S0, k, T, iv, cpx), p = Math.round(b.p * 20) / 20 || 0.05; return { ltp: p, chg: 0, oi, doi: 0, vol: 5e4, ivSrc: iv, bid: p - 0.1, ask: p + 0.1, src: 'NSE' }; }; rows.push({ k, ce: mk('CE', 1e5), pe: mk('PE', pcrPut) }); }
  const ch = { exp, rows, spot: S0, lot: 65, src: 'NSE', hasVol: true, expiries: [exp] }; OC.enrich(ch, Date.parse('2026-11-25T10:00:00+05:30')); ch.an = OC.analytics(ch); return ch; };
const o0 = () => ({ sym: 'NIFTY', side: 'CE', ce: 72, pe: 28, hzKey: 'swing', open: true, late: false, L: { entry: 24100, stop: 23900, t1: 24300, t2: 24500 }, why: [], hzLabel: 'Swing' }), now0 = Date.parse('2026-11-25T10:00:00+05:30');
t('buildCall: banned stock → NO TRADE; PCR is context only (same confidence at PCR 0.5 and 1.5)', () => {
  assert.ok(/ban period/.test(OC.buildCall(Object.assign(o0(), { sym: 'RELIANCE', banned: true }), mkChain(), { now: now0 }).notrade));
  const cfg = Object.assign(OC.cfgFor(null), { minRR: 1 }), a = OC.buildCall(o0(), mkChain(0.5e5), { now: now0, cfg }), b = OC.buildCall(o0(), mkChain(1.5e5), { now: now0, cfg });
  assert.ok(!a.notrade && !b.notrade); assert.strictEqual(a.conf, b.conf); assert.ok(a.why.some(w => /PCR 0\.50.*context/.test(w.t)), 'PCR still shown');
});
t('buildCall: defined-risk alternative always offered; primary spread when the research adopted "always spread"; breakeven probability', () => {
  const cfg = Object.assign(OC.cfgFor(null), { minRR: 1 }), a = OC.buildCall(o0(), mkChain(), { now: now0, cfg }); assert.ok(!a.notrade, a.notrade); assert.ok(a.alt && !a.spread && a.alt.maxLoss === a.alt.debit && a.alt.sellK > a.k); assert.ok(a.pBE > 0 && a.pBE < 0.5, 'P(beyond BE) ' + a.pBE); assert.strictEqual(a.legs.length, 1); near(a.be, a.k + a.ltp, 1e-9);
  const tp = { ivSpread: 0 }, b = OC.buildCall(o0(), mkChain(), { now: now0, tune: tp, cfg: OC.cfgFor(tp) }); assert.ok(!b.notrade, b.notrade); assert.ok(b.spread && !b.alt, 'spread primary'); assert.strictEqual(b.legs.length, 2); assert.strictEqual(b.legs[1].q, -1);
  const pf = OC.payoff(b.legs, b.spot, b.T, 1500); near(pf.maxLoss, -b.spread.debit, 0.11); near(pf.maxProfit, b.spread.width - b.spread.debit, 0.11);
  const c = OC.buildCall(o0(), mkChain(), { now: now0, ivs: { n: 200, pct: 95, rank: 90 } }); assert.ok(c.rich && c.spread, 'IV at 95th percentile → spread');
});

(async () => {
  for (const [name, fn] of q) { try { await fn(); pass++; console.log('ok   ', name); } catch (e) { fail++; console.log('FAIL ', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); } }
  console.log(`\n${pass} passed, ${fail} failed`); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} process.exit(fail ? 1 : 0);
})();
