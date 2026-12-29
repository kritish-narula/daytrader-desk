/* DayTrader Desk — stock research on the phone (Web Worker). Runs the SAME code as the Node CLIs:
     www/research-core.js (+ research-ens.js)  = tools/research.js         → LDB doc 'model' (merged, v + 1 when anything changed) + 'research_report' (text)
     www/research-candles.js                    = tools/candles_research.js → 'model' (candles section, v + 1) + 'candles_report' (text)
     www/research-btst.js                       = tools/btst_eval.js        → 'btst_stats'
   Data: daily bars from LDB (www/localdb.js, contract LOCAL_MODE.md §1): '<SYM>.NS', '^NSEI', optional 'DELIV:<SYM>'; universe doc
   ('n500', fallback 'n200' when the JS heap limit is small, then cat L/M/S); 'industry_map' doc for the industry-group algorithm.
   Resumable: research-core checkpoints after every horizon fit and every ensemble horizon (LDB docs 'rckpt:*'; data is cut at the first
   attempt's last Nifty bar so a resumed run sees the same rows); finished parts are kept in doc 'research_job'. If Android kills the worker,
   or the main thread stops it (ctl.shouldStop / time budget), the next run continues from the last checkpoint.
   Messages in : {cmd:'run', opts:{parts, universe:'n500'|'n200', max, env, now}} · {cmd:'stop'}
   out: {type:'progress', f, text} · {type:'log', text} · {type:'done', summary, ms} · {type:'paused', part} · {type:'error', message} */
'use strict';
(function (G) {
  const isWorker = typeof importScripts === 'function' && typeof G.ResearchCore === 'undefined';
  if (isWorker) {
    try { importScripts('localdb.js'); } catch (e) {}
    importScripts('engine.js', 'research-ens.js', 'research-core.js', 'research-candles.js', 'research-btst.js');
  }
  const E = G.Engine, RC = G.ResearchCore, CR = G.ResearchCandles, BT = G.ResearchBtst;
  const post = m => { try { G.postMessage(m); } catch (e) {} };
  let STOP = false;
  const FALLBACK = ['RELIANCE', 'TCS', 'HDFCBANK', 'ICICIBANK', 'INFY', 'BHARTIARTL', 'SBIN', 'ITC', 'LT', 'HINDUNILVR', 'KOTAKBANK', 'AXISBANK', 'BAJFINANCE', 'MARUTI', 'SUNPHARMA', 'HCLTECH', 'M&M', 'TITAN', 'ASIANPAINT', 'ULTRACEMCO', 'NTPC', 'POWERGRID', 'ONGC', 'TATASTEEL', 'JSWSTEEL', 'ADANIPORTS', 'COALINDIA', 'WIPRO', 'TECHM', 'NESTLEIND', 'BAJAJFINSV', 'HINDALCO', 'CIPLA', 'DRREDDY', 'EICHERMOT', 'BRITANNIA', 'APOLLOHOSP', 'INDUSINDBK', 'TRENT', 'BEL', 'TATAPOWER', 'IOC', 'BPCL', 'GAIL', 'PNB', 'BANKBARODA', 'CANBK', 'BHEL', 'SAIL', 'NMDC', 'PFC', 'RECLTD', 'SIEMENS', 'ABB', 'PIDILITIND', 'DABUR', 'GODREJCP', 'HAVELLS', 'DMART', 'NAUKRI', 'POLYCAB', 'DIVISLAB', 'LUPIN', 'AUROPHARMA', 'TVSMOTOR', 'ASHOKLEY', 'CHOLAFIN', 'MUTHOOTFIN', 'FEDERALBNK', 'IDFCFIRSTB', 'PERSISTENT', 'COFORGE', 'MPHASIS', 'DIXON', 'IRCTC', 'HINDZINC', 'VOLTAS', 'TATACOMM', 'PAGEIND', 'BALKRISIND']; // = tools/universe.js TRAIN+TEST
  const istNow = t => { const d = new Date(t + 5.5 * 3600e3); return { day: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
  // completed sessions only (a job started during market hours drops today's forming bar)
  function completed(D, now) {
    if (!D || !D.t || !D.c || !D.c.length) return D; const n = D.c.length, p = istNow(now), last = new Date((+D.t[n - 1] + 19800) * 1000).toISOString().slice(0, 10);
    if (last !== p.day || p.mins >= 945) return D;
    const cut = a => a ? Array.prototype.slice.call(a, 0, n - 1) : a; return { t: cut(D.t), o: cut(D.o), h: cut(D.h), l: cut(D.l), c: cut(D.c), v: cut(D.v), day: D.day ? cut(D.day) : undefined };
  }
  const ySym = s => /^\^|[.:=]/.test(s) ? s : s + '.NS';
  const heapLimit = () => { try { return G.performance && G.performance.memory ? G.performance.memory.jsHeapSizeLimit : null; } catch (e) { return null; } };
  // universe: n500 (≈ 450 MB peak research heap) or n200 when the WebView's heap limit is below 1.5 GB (or opts.universe = 'n200')
  async function universe(L, opts) {
    const u = (await L.getDoc('universe').catch(() => null)) || {}, cat = u.cat || {}, lim = heapLimit();
    const want = opts.universe || (lim && lim < 1.5e9 ? 'n200' : 'n500');
    let syms = null, src = '';
    if (want === 'n200' && Array.isArray(u.n200) && u.n200.length >= 150) { syms = u.n200; src = 'Nifty 200 (universe doc' + (lim ? `, heap limit ${(lim / 1e9).toFixed(1)} GB` : '') + ')'; }
    if (!syms && Array.isArray(u.n500) && u.n500.length >= 300) { syms = u.n500; src = 'Nifty 500 (universe doc)'; }
    if (!syms) { const c = Object.keys(cat).filter(s => ['L', 'M', 'S'].includes((cat[s] || [])[0])); if (c.length >= 100) { syms = c; src = 'Nifty 500 (universe doc cat L/M/S)'; } }
    if (!syms) { syms = FALLBACK.slice(); src = 'fallback list (80 stocks; no universe doc yet)'; }
    if (opts.syms) { syms = opts.syms; src = 'opts.syms'; }
    if (opts.max) syms = syms.slice(0, opts.max);
    const imap = (await L.getDoc('industry_map').catch(() => null)) || {};
    return { syms: syms.map(s => String(s).replace(/\.(NS|BO)$/, '')), cat, src, imap };
  }
  async function readModel(L) {
    let doc = null, bundled = null; try { doc = await L.getDoc('model'); } catch (e) {}
    if (typeof fetch === 'function' && !G.__noBundled) { try { const r = await fetch('model.json', { cache: 'no-store' }); if (r.ok) bundled = await r.json(); } catch (e) {} }
    return doc && (!bundled || (doc.v || 0) > (bundled.v || 0)) ? doc : (bundled || doc || {});
  }
  // checkpoints in LDB docs 'rckpt:<key>' (typed arrays are stored natively by IndexedDB)
  const ckpt = L => ({ get: k => L.getDoc('rckpt:' + k).catch(() => null), put: (k, v) => L.putDoc('rckpt:' + k, v), clear: async () => { for (const k of await L.listDocs()) if (String(k).startsWith('rckpt:')) await L.delDoc(k); } });
  // io for the cores — also used by the worker-path parity test (tools/research_worker.test.js) with an in-memory LDB
  function makeIO(L, opts, now) {
    const getBars = async s => { const D = completed(await L.getBars(ySym(s), '1d').catch(() => null), now); return D && D.c && D.c.length ? D : null; };
    return {
      env: Object.assign({}, opts.env || {}), now, quiet: true, getBars,
      getDeliv: async s => { const D = await L.getBars('DELIV:' + s, '1d').catch(() => null); return D && D.c && D.c.length ? { t: D.t, c: D.c } : null; },
      countBars: async syms => { if (!L.getMeta) return 0; let n = 0; for (const s of syms) { const m = await L.getMeta(ySym(s), '1d').catch(() => null); if (m && m.n) n += Math.max(0, m.n - 246); } return n; }, // frame-store preallocation
      readModel: () => readModel(L), writeModel: async (obj) => { await L.putDoc('model', obj); },
      shouldStop: () => STOP, yield: () => new Promise(r => setTimeout(r, 0)),
      progress: (f, text) => post({ type: 'progress', f, text }),
    };
  }
  async function runJob(opts, L) {
    const now = opts.now ? +new Date(opts.now) : Date.now(), t0 = Date.now(), parts = opts.parts || ['research', 'candles']; // 'btst' also available (the postclose job runs BtstCore.evaluate on the main thread)
    await (L.ready ? L.ready() : null);
    const job = (await L.getDoc('research_job').catch(() => null)) || {}, fresh = !job.started || job.finished || now - job.started > 6 * 864e5;
    const J = fresh ? { started: now, done: [] } : job; if (fresh) { await ckpt(L).clear(); await L.putDoc('research_job', J); }
    const U = await universe(L, opts), summary = {};
    const step = (k, a, b) => ({ progress: (f, text) => post({ type: 'progress', f: a + (b - a) * f, text: `${k}: ${text}` }) });
    for (const part of parts) {
      if (J.done.includes(part)) continue;
      if (STOP) { post({ type: 'paused', part }); return { stopped: true }; }
      const span = { research: [0, 0.8], candles: [0.8, 0.95], btst: [0.95, 1] }[part] || [0, 1];
      if (part === 'research') {
        const io = Object.assign(makeIO(L, opts, now), step('research', ...span), { universe: async () => U, ckpt: ckpt(L), writeReport: txt => L.putDoc('research_report', txt) });
        const r = await RC.run(io); if (r.stopped) { post({ type: 'paused', part }); return { stopped: true }; }
        summary.research = { v: r.model ? r.model.v : null, decisions: (r.report.split('==================== DECISION ====================')[1] || '').trim().split('\n').slice(0, 40) };
        await ckpt(L).clear();
      } else if (part === 'candles') {
        const io = Object.assign(makeIO(L, opts, now), step('candles', ...span), { universe: async () => U, writeReport: txt => L.putDoc('candles_report', txt) });
        const r = await CR.run(io); if (r.stopped) { post({ type: 'paused', part }); return { stopped: true }; }
        summary.candles = { v: r.model ? r.model.v : null };
      } else if (part === 'btst') {
        const io = Object.assign(makeIO(L, opts, now), step('btst', ...span), { syms: U.syms });
        try { const m = await readModel(L); if (m && m.v) E.setModel(m); } catch (e) {}
        const r = await BT.run(io); if (!r) { post({ type: 'paused', part }); return { stopped: true }; }
        await L.putDoc('btst_stats', r); summary.btst = { stocks: r.stocks };
      }
      J.done.push(part); await L.putDoc('research_job', J);
    }
    J.finished = Date.now(); await L.putDoc('research_job', J);
    const res = { ok: true, summary, ms: Date.now() - t0, universe: U.src, stocks: U.syms.length };
    post(Object.assign({ type: 'done' }, res)); return res;
  }
  G.ResearchWorker = { runJob, makeIO, universe, completed, stop: () => { STOP = true; }, reset: () => { STOP = false; } };
  if (isWorker) G.onmessage = e => {
    const m = e.data || {};
    if (m.cmd === 'stop') { STOP = true; return; }
    if (m.cmd === 'run') { STOP = false; runJob(m.opts || {}, G.LDB).catch(err => post({ type: 'error', message: String(err && err.stack || err) })); }
  };
})(typeof self !== 'undefined' ? self : globalThis);
