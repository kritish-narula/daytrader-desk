/* DayTrader Desk — F&O research on the phone (Web Worker). Runs www/fno-core.js (the same code as tools/fno_research.js in Node) on bars
   stored in LDB (www/localdb.js) and writes LDB docs 'fno_params' (same schema as data/fno_params.json) and 'fno_report' (text).
   Started by OC.runOnPhone(ctl) (www/optchain.js) from the Local scheduler's 'weekly' slot or the user's "Run now".
   Resumable: after every stage (NIFTY, BANKNIFTY, SENSEX, stock futures) a checkpoint is saved in LDB doc 'fno_ckpt'; if Android kills the
   worker (or the main thread terminates it on ctl.shouldStop / the time budget) the next run continues from the last finished stage.
   Budget: ~1.5k bars × (7 series + ≤ 260 F&O stocks) ≈ 25 MB of bars + indicators; peak heap well under 400 MB.
   Messages in : {cmd:'run', opts:{quick, limit, indices}, now?}   out: {type:'progress', f, text} · {type:'log', text} · {type:'done', summary} ·
   {type:'paused', done, of} · {type:'error', message} */
'use strict';
let LDB_OK = true;
try { importScripts('localdb.js'); } catch (e) { LDB_OK = false; }
importScripts('engine.js', 'paper.js', 'optchain.js', 'fno-sim.js', 'fno-core.js');
const FALLBACK_FNO = ['RELIANCE','TCS','HDFCBANK','ICICIBANK','INFY','BHARTIARTL','SBIN','ITC','LT','HINDUNILVR','KOTAKBANK','AXISBANK','BAJFINANCE','MARUTI','SUNPHARMA','HCLTECH','M&M','TITAN','ASIANPAINT','ULTRACEMCO','NTPC','POWERGRID','ONGC','TATASTEEL','JSWSTEEL','ADANIPORTS','COALINDIA','WIPRO','TECHM','NESTLEIND','BAJAJFINSV','HINDALCO','CIPLA','DRREDDY','EICHERMOT','BRITANNIA','APOLLOHOSP','INDUSINDBK','TRENT','BEL','TATAPOWER','IOC','BPCL','GAIL','PNB','BANKBARODA','CANBK','BHEL','SAIL','NMDC','PFC','RECLTD','SIEMENS','ABB','PIDILITIND','DABUR','GODREJCP','HAVELLS','DMART','NAUKRI','POLYCAB','DIVISLAB','LUPIN','AUROPHARMA','TVSMOTOR','ASHOKLEY','CHOLAFIN','MUTHOOTFIN','FEDERALBNK','IDFCFIRSTB','PERSISTENT','COFORGE','MPHASIS','DIXON','IRCTC','HINDZINC','VOLTAS','TATACOMM','PAGEIND','BALKRISIND']; // same fallback list as tools/universe.js (used only when LDB has no 'universe' doc)
const post = m => { try { self.postMessage(m); } catch (e) {} };
const istNow = t => { const d = new Date(t + 5.5 * 3600e3); return { day: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
// drop today's still-forming bar (the research uses completed sessions only, like the Sunday CI run)
function completed(D, now) {
  if (!D || !D.t || !D.c || !D.c.length) return D; const n = D.c.length, p = istNow(now), last = new Date((+D.t[n - 1] + 19800) * 1000).toISOString().slice(0, 10);
  if (last !== p.day || p.mins >= 945) return D;
  const cut = a => a ? Array.prototype.slice.call(a, 0, n - 1) : a; return { t: cut(D.t), o: cut(D.o), h: cut(D.h), l: cut(D.l), c: cut(D.c), v: cut(D.v), day: D.day ? cut(D.day) : undefined };
}
// universe doc: {fno: ['RELIANCE', …]} or {fno: {RELIANCE: lot, …}} (+ optional {lots: {…}})
function universe(u) {
  const f = u && u.fno; let names = null, lots = (u && u.lots) || {};
  if (Array.isArray(f) && f.length >= 50) names = f.map(x => typeof x === 'string' ? x : x && (x.sym || x.name)).filter(Boolean);
  else if (f && typeof f === 'object' && Object.keys(f).length >= 50) { names = Object.keys(f); lots = Object.assign({}, f, lots); }
  for (const k in lots) if (!(+lots[k] > 0)) delete lots[k];
  return { names: names || FALLBACK_FNO.slice(), lots, src: names ? 'universe doc' : 'fallback list' };
}
// all inputs from LDB → the object FnoCore.run expects
async function loadFromLDB(opts, now) {
  await LDB.ready();
  const bars = {}, U = universe(await LDB.getDoc('universe').catch(() => null));
  for (const y of FnoCore.symbolsFor(opts)) { const D = completed(await LDB.getBars(y, '1d').catch(() => null), now); if (D) bars[y] = D; }
  for (const s of FnoCore.stockCandidates(U.names, opts)) { const D = completed(await LDB.getBars(s + '.NS', '1d').catch(() => null), now); if (D) bars[s + '.NS'] = D; }
  const fh = await LDB.getDoc('fno_hist').catch(() => null);
  return { bars, lots: U.lots, names: U.names, foHist: fh ? OC.histAll(fh) : null, uniSrc: U.src };
}
async function runJob(msg) {
  if (!LDB_OK || typeof LDB === 'undefined') throw new Error('LDB (localdb.js) is not available in the worker');
  const opts = msg.opts || {}, now = msg.now || Date.now(), t0 = Date.now();
  post({ type: 'progress', f: 0, text: 'F&O research: reading stored bars' });
  const data = await loadFromLDB(opts, now), nIdx = ['^NSEI', '^NSEBANK', '^BSESN'].filter(y => data.bars[y] && data.bars[y].c.length >= FnoCore.MIN_BARS).length;
  post({ type: 'log', text: `bars: ${Object.keys(data.bars).length} series (${nIdx}/3 indices with ≥ ${FnoCore.MIN_BARS} sessions) · stocks from the ${data.uniSrc}` });
  if (!nIdx) throw new Error('No index history stored yet (needs ≥ ' + FnoCore.MIN_BARS + ' daily bars of ^NSEI / ^NSEBANK / ^BSESN)');
  const r = await FnoCore.run(data, Object.assign({}, opts, { now }), {
    log: (...a) => post({ type: 'log', text: a.join(' ') }),
    progress: (f, text) => post({ type: 'progress', f, text }),
    load: () => LDB.getDoc('fno_ckpt'), save: ck => LDB.putDoc('fno_ckpt', ck),
    shouldStop: () => self.__stop === true,
  });
  if (r.stopped) { post({ type: 'paused', done: r.done, of: r.of }); return; }
  r.params = JSON.parse(JSON.stringify(r.params)); r.params.source = 'phone'; // same JSON as data/fno_params.json (NaN → null); source = provenance shown in the app
  await LDB.putDoc('fno_params', r.params); await LDB.putDoc('fno_report', r.report); await LDB.putDoc('fno_ckpt', null);
  const idx = r.params.index || {}, summary = Object.keys(idx).map(u => u + ' ' + (idx[u].enabled ? 'ON' : 'OFF')).join(' · ') + (r.params.stocks ? ' · stocks ' + (r.params.stocks.enabled ? 'ON' : 'OFF') : '');
  post({ type: 'done', summary, ms: Date.now() - t0, generatedAt: r.params.generatedAt });
}
self.onmessage = e => {
  const m = e.data || {};
  if (m.cmd === 'stop') { self.__stop = true; return; }
  if (m.cmd === 'run') runJob(m).catch(err => post({ type: 'error', message: String(err && err.message || err) }));
};
if (typeof module !== 'undefined') module.exports = { universe, completed, loadFromLDB, runJob }; // Node tests (vm sandbox)
