/* Phone-side jobs (Local mode): the all-NSE scan (port of tools/morning.js — rows scored with the app's own quickFromBars, i.e. exactly
   what a manual scan / the stock page computes, on the same LDB bars), picks history, NSE delivery % (sec_bhavdata_full), money flow
   (shared www/flowscore.js), paper league (shared www/papercore.js) and the BTST track record (research module hook).
   Every job registers itself with Local (www/local.js) and writes the same documents the GitHub files had (LDB docs). */
(function () {
  'use strict';
  if (!window.Local || !window.LDB) return;
  const L = Local, N = Local.net, IN = 'IN';
  const yOf = s => L.yOf(s);
  const hmNow = () => L.istHM(), dayNow = () => L.istDay();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ======================================================================================================
  // Scan (premarket / session / postclose)
  // ======================================================================================================
  async function scanJob(ctl) {
    if (typeof S === 'undefined' || typeof quickFromBars !== 'function') throw new Error('app not ready');
    const U = await L.universe(false), all = (U.nse || []).map(x => x[0]).filter(Boolean);
    if (all.length < 50) throw new Error('stock list missing');
    const session = ctl.kind === 'session' && !ctl.force;
    // session passes refresh the liquid part of the market (≥ the scanner's turnover filter); the rest keeps its pre-market row
    let scope = all;
    if (session) {
      const by = new Map((await LDB.listBars('1d')).map(x => [x.sym, x])), minT = (S.minTurnover && S.minTurnover.IN) || 1e7;
      scope = all.filter(s => { const x = by.get(yOf(s)); return !x || !x.n || x.turnover == null || x.turnover >= minT; });
    }
    const t0 = Date.now();
    let Q = null; if (marketOpen(IN) && window.MS && MS.ok()) { ctl.progress(0.01, 'Live prices from mStock…'); Q = await msQuotes(scope, IN); }
    const st = await L.ensureHistory(['^NSEI', ...scope.map(yOf)], { years: 2, maxAge: marketOpen(IN) ? 4 * 60e3 : undefined, shouldStop: ctl.shouldStop, onProgress: (d, n) => ctl.progress(0.6 * d / n, `Prices ${d}/${n}`) });
    if (ctl.shouldStop()) throw new Error('stopped — resumes at the next slot');
    // market regime + Nifty context exactly like the app (regime() reads the same LDB bars via dailyBars)
    if (S.regime) S.regime.IN = null; const reg = await regime(IN);
    // pass 1 (full passes, or when no snapshot exists yet): cross-sectional ranks across the whole NSE list (RS rating, 52-week-high,
    // group rank, vol-adjusted momentum). Session passes reuse the saved snapshot, so every row and every stock page read the same one.
    if (!session || !S.xsSnap) { try { await buildXs(all, U, ctl); } catch (e) { ctl.log('cross-section: ' + e.message); } }
    const rows = [], fo = new Set(Object.keys(S.fo || {})); let k = 0, fail = 0, lastY = performance.now();
    for (const sym of scope) {
      if (ctl.shouldStop()) break;
      k++; if (k % 25 === 0) ctl.progress(0.6 + 0.35 * k / scope.length, `Scoring ${k}/${scope.length}`);
      try {
        const ys = yOf(sym), D0 = await LDB.getBars(ys); if (!D0 || D0.c.length < 60) { fail++; continue; }
        const D = ScanCore.window2y(D0), info = (await LDB.getInfo(ys)) || {}, n = D.c.length - 1;
        const deliv = await LDB.getBars('DELIV:' + sym).catch(() => null);
        const q = quickFromBars(sym, IN, D, info.meta || {}, null, Q, { deliv }); if (!q || q.err) { fail++; continue; }
        if (q.horizons) for (const h of Object.values(q.horizons)) if (h && h.fv) delete h.fv;
        ScanCore.slim(q);
        rows.push(Object.assign({ sym }, q, { lastDay: D.day[n], at: Date.now(), src: q.src || 'yf' }));
      } catch (e) { fail++; }
      if (performance.now() - lastY > 30) { await N.tick(); lastY = performance.now(); }
    }
    if (!rows.length) throw new Error('no stock could be scored (no data?)');
    // merge: rows not refreshed this pass keep their previous values
    const prev = await LDB.getDoc('scan_in'), have = new Set(rows.map(r => r.sym));
    if (prev && Array.isArray(prev.rows)) for (const r of prev.rows) if (!have.has(r.sym) && all.includes(r.sym)) rows.push(r);
    const hm = hmNow(), today = dayNow(), nifty = await LDB.getBars('^NSEI', '1d', { last: 2 }), lastDay = nifty ? nifty.day[nifty.day.length - 1] : today;
    const phase = hm < '09:15' ? 'pre-open' : hm >= '15:30' ? 'after close' : 'after open', at = new Date().toISOString();
    const iq = Engine.quick(S.idxD.IN, { tick: 0.05, live: formingBar(S.idxD.IN, IN) });
    const morning = ScanCore.summary(rows, { regime: reg, iq, cat: S.nse.cat || {}, fo, today, hm, lastDay, src: 'phone' });
    morning.phase = phase; morning.generatedAt = at; morning.scope = { n: scope.length, of: all.length, fail, ms: Date.now() - t0 };
    const doc = { date: today, time: hm, phase, generatedAt: at, dataDay: lastDay, regime: reg, rows, src: 'phone', scope: scope.length };
    await LDB.putDoc('scan_in', doc); await LDB.putDoc('morning', morning);
    L.st().lastScan = Date.now();
    if (window.Morning && Morning.ingest) Morning.ingest(doc, morning);
    try { await picksHistory(doc); } catch (e) { ctl.log('picks history: ' + e.message); }
    bgNotify(morning);
    return `${rows.length} stocks (${scope.length} refreshed, ${st.full} new histories, ${st.err} failed) · ${morning.mood} · ${Math.round((Date.now() - t0) / 1000)} s`;
  }
  // headless background run: the morning summary notification goes through the native bridge
  function bgNotify(m) {
    const B = window.DTDBg; if (!B || !B.notify || m.phase !== 'pre-open' || store.get('mnote', '') === m.date) return;
    store.set('mnote', m.date);
    try { B.notify(`☀️ Pre-market scan: ${m.mood} · ${m.breadth.buys} buys, ${m.breadth.sells} sells`, 'Top: ' + (m.top || []).slice(0, 4).map(x => `${x.sym} ${x.rating}`).join(', ')); } catch (e) {}
  }

  // ======================================================================================================
  // Picks history: every pick the app published (top 10 of each list per scan), first appearance per day — kept 30 days
  // doc 'picks_history' = { v:1, days: { 'YYYY-MM-DD': { filter: [{sym, at, rating, price, label, time}] } }, scans: { day: [at…] } }
  // ======================================================================================================
  async function picksHistory(doc) {
    if (typeof rated !== 'function' || typeof FILTERS === 'undefined' || !S.scan.IN) return;
    const H = (await LDB.getDoc('picks_history')) || { v: 1, days: {}, scans: {} }, day = doc.date, D = H.days[day] = H.days[day] || {};
    (H.scans[day] = H.scans[day] || []).push(doc.generatedAt);
    for (const [f] of FILTERS) {
      if (f === 'intraday' || f === 'news') continue; // need live 5-min candles / news: not part of a background scan
      let list = []; try { list = rated(S.scan.IN.rows, f, IN).slice(0, 10); } catch (e) { continue; }
      const cur = D[f] = D[f] || [], seen = new Set(cur.map(x => x.sym));
      for (const x of list) if (!seen.has(x.r.sym)) cur.push({ sym: x.r.sym, at: doc.generatedAt, time: doc.time, rating: x.rating, price: +(+x.r.price).toFixed(2), label: x.label, hz: x.hz, stop: x.btst ? x.btst.stop : x.candle ? x.candle.stop : undefined, t1: x.btst ? x.btst.t1 : x.candle ? x.candle.target : undefined });
    }
    const cut = L.addDays(day, -30); for (const d of Object.keys(H.days)) if (d < cut) { delete H.days[d]; delete H.scans[d]; }
    await LDB.putDoc('picks_history', H);
  }

  // ======================================================================================================
  // Delivery % (NSE sec_bhavdata_full_DDMMYYYY.csv) → LDB series 'DELIV:<SYM>' {t = session 09:15 IST, c = delivery %, v = delivery qty}
  // ======================================================================================================
  const DELIV_URL = d => `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${d.slice(8, 10)}${d.slice(5, 7)}${d.slice(0, 4)}.csv`;
  function parseBhav(text) {
    const R = N.parseCSV(text); if (R.length < 2) return [];
    const h = R[0].map(x => x.trim().toUpperCase()), ix = k => h.indexOf(k), iS = ix('SYMBOL'), iSe = ix('SERIES'), iQ = ix('DELIV_QTY'), iP = ix('DELIV_PER'), iT = ix('TTL_TRD_QNTY');
    if (iS < 0 || iQ < 0 || iP < 0) return [];
    return R.slice(1).filter(r => r.length > iP && ['EQ', 'BE', 'BZ', 'SM', 'ST'].includes((r[iSe] || '').trim())).map(r => ({ sym: r[iS].trim(), q: +r[iQ], p: +r[iP], tq: iT >= 0 ? +r[iT] : null })).filter(x => x.sym && isFinite(x.p) && isFinite(x.q));
  }
  async function delivJob(ctl) {
    const S0 = (await LDB.getDoc('deliv_state')) || { have: [], miss: [] }, have = new Set(S0.have), miss = new Set(S0.miss || []);
    const today = dayNow(), H = null; void H;
    const lastDone = L.isTradingDay(today) && hmNow() >= '19:00' ? today : L.prevTradingDay(today);
    const want = []; for (let d = lastDone, k = 0; k < 500; k++, d = L.prevTradingDay(d)) want.push(d); // ~2 years of sessions, newest first
    const todo = want.filter(d => !have.has(d) && !miss.has(d)).slice(0, ctl.kind === 'premarket' ? 5 : ctl.kind === 'postclose' ? 5 : 60);
    if (!todo.length) return `up to date (${have.size} sessions)`;
    let got = 0, buf = new Map(), n404 = 0;
    const flush = async () => {
      for (const [sym, A] of buf) { A.sort((a, b) => a[0] - b[0]); await LDB.mergeBars('DELIV:' + sym, { t: A.map(x => x[0]), o: A.map(x => x[1]), h: A.map(x => x[1]), l: A.map(x => x[1]), c: A.map(x => x[1]), v: A.map(x => x[2]) }); }
      buf = new Map(); S0.have = [...have]; S0.miss = [...miss]; S0.at = Date.now(); await LDB.putDoc('deliv_state', S0);
    };
    for (const d of todo) {
      if (ctl.shouldStop()) break;
      let t = null; try { t = await N.nseFile(DELIV_URL(d)); } catch (e) { ctl.log(`delivery ${d}: ${e.message}`); await sleep(5000); continue; }
      if (t == null) { miss.add(d); if (++n404 >= 8 && got === 0 && d < L.addDays(today, -7)) break; continue; } // archive ends / not published
      const rows = parseBhav(t); if (!rows.length) { miss.add(d); continue; }
      const ts = Math.round(L.istMs(d, '09:15') / 1000);
      for (const r of rows) { const A = buf.get(r.sym) || []; A.push([ts, r.p, r.q]); buf.set(r.sym, A); }
      have.add(d); got++; ctl.progress(got / todo.length, `Delivery % ${d}`);
      if (got % 15 === 0) await flush();
      await sleep(1200 + Math.random() * 800); // gentle on NSE
    }
    await flush();
    return `${got} new sessions · ${have.size} stored`;
  }
  // latest delivery % for a symbol (for the stock page / engine): { day, pct, qty, avg20 }
  async function delivery(sym) {
    const D = await LDB.getBars('DELIV:' + String(sym).replace(/\.(NS|BO)$/, ''), '1d', { last: 21 }); if (!D || !D.c.length) return null;
    const n = D.c.length - 1, prev = D.c.slice(0, n), avg = prev.length ? prev.reduce((a, b) => a + b, 0) / prev.length : null;
    return { day: D.day[n], pct: D.c[n], qty: D.v[n], avg20: avg };
  }

  // cross-sectional snapshot → S.xsSnap + LDB doc 'xs_snapshot' {at, day, map:{sym:{I,K,P,Q}}}
  async function buildXs(all, U, ctl) {
    if (!Engine.xsRaws || !Engine.xsSnapshot) return;
    const imap = await industryMap(), idx = Engine.industryIndex(imap), cat = (S.nse && S.nse.cat) || {}, ref = new Set(U.n500 && U.n500.length ? U.n500 : all);
    const items = []; let k = 0, lastY = performance.now();
    for (const sym of all) {
      if (ctl.shouldStop()) return;
      if (++k % 100 === 0) ctl.progress(0.6, `Ranking the market ${k}/${all.length}`);
      try { const D0 = await LDB.getBars(yOf(sym)); if (!D0 || D0.c.length < 61) continue; const D = ScanCore.window2y(D0);
        const raws = Engine.xsRaws(D, Engine.ALGO_K, formingBar(D, IN)); if (raws.length) items.push({ sym, grp: Engine.industryOf(sym, idx, (cat[sym] || [])[1]), ref: ref.has(sym), raws }); } catch (e) {}
      if (performance.now() - lastY > 30) { await N.tick(); lastY = performance.now(); }
    }
    if (items.length < 50) return;
    const map = Engine.xsSnapshot(items, Engine.ALGO_K), snap = { at: Date.now(), day: dayNow(), n: items.length, map };
    S.xsSnap = snap; await LDB.putDoc('xs_snapshot', snap);
  }
  async function loadXs() { try { const x = await LDB.getDoc('xs_snapshot'); if (x && x.map && typeof S !== 'undefined' && !S.xsSnap) S.xsSnap = x; } catch (e) {} }

  // ======================================================================================================
  // Money flow (www/flowscore.js) → docs flows / flows_universe / news_sectors
  // ======================================================================================================
  async function industryMap() {
    try { const r = await fetch('industry_map.json', { cache: 'no-store' }); if (r.ok) { const j = await r.json(); LDB.putDoc('industry_map', j).catch(() => {}); return j; } } catch (e) {}
    return (await LDB.getDoc('industry_map')) || {};
  }
  async function flowsJob(ctl) {
    const F = window.FlowsCore; if (!F) throw new Error('flowscore.js missing');
    let FU = await LDB.getDoc('flows_universe');
    const csv = async files => { for (const f of files) for (const b of F.BASES) { try { const t = b.includes('nseindia') ? await N.nseFile(b + f) : (await N.get(b + f)).text; if (t) { const r = N.csvObjects(t).filter(x => x.symbol); if (r.length) return r; } } catch (e) {} } return null; };
    let groups;
    if (!FU || !FU.groups || Date.now() - Date.parse(FU.at || 0) > 6 * 864e5 || ctl.force && ctl.kind === 'nightly') {
      const R = await F.universe(csv, FU || {}, await industryMap()); groups = R.groups; if (R.cache) await LDB.putDoc('flows_universe', R.cache);
    } else { const map = await industryMap(); groups = FU.groups.slice(); for (const [k, v] of Object.entries(map)) if (k[0] !== '_' && v && v.symbols) groups.push({ id: 'fine-' + k, name: v.name, type: 'industry', src: 'curated', q: v.q, syms: [...new Set(v.symbols)] }); groups = groups.filter(g => g.syms.length >= 3); }
    const syms = [...new Set(groups.flatMap(g => g.syms))];
    if (ctl.kind !== 'session') await L.ensureHistory(syms.map(s => s + '.NS'), { years: 2, shouldStop: ctl.shouldStop, onProgress: (d, n) => ctl.progress(0.5 * d / n, `Flow prices ${d}/${n}`) });
    const Bs = {}; let k = 0;
    for (const s of syms) { const D = await LDB.getBars(s + '.NS', '1d', { last: 23 }); if (D && D.c.length >= 11) Bs[s] = D.c.map((c, i) => ({ d: D.day[i], c, v: D.v[i] })); if (++k % 50 === 0) await N.tick(); }
    const out = F.build(groups, Bs, new Date()); if (!out) throw new Error('too little data for money flow');
    out.src = 'phone'; await LDB.putDoc('flows', out);
    // sector news: pre-market / after the close / at most every 2 h
    const old = await LDB.getDoc('news_sectors');
    if (ctl.kind !== 'session' || !old || Date.now() - Date.parse(old.generatedAt || 0) > 2 * 3600e3) {
      const score = window.News && News.score ? News.score : () => 0, NS = {}, gs = groups.filter(g => out.groups.find(x => x.id === g.id));
      await N.pool(gs, 3, async g => { try { const r = await N.get(F.newsURL(F.newsQuery(g)), { accept: 'application/rss+xml,text/xml' }); const x = r.status === 200 ? F.parseNews(r.text, score, new Date()) : null; if (x) NS[g.id] = x; } catch (e) {} }, ctl.shouldStop);
      if (Object.keys(NS).length) await LDB.putDoc('news_sectors', { generatedAt: new Date().toISOString(), groups: NS, src: 'phone' });
    }
    if (window.Flows && Flows.load) Flows.load(true).catch(() => {});
    return `${out.groups.length} groups · ${out.stocks} stocks · as of ${out.asOf}${out.intraday ? ' (intraday)' : ''}`;
  }

  // ======================================================================================================
  // Paper league (www/papercore.js) → docs paper / paper_history / paper_state
  // ======================================================================================================
  async function paperJob(ctl) {
    const P = window.Paper, PC = window.PaperCore; if (!P || !PC) throw new Error('paper modules missing');
    const U = await L.universe(false), n200 = (U.n200 && U.n200.length >= 100 ? U.n200 : Object.keys(U.cat || {}).filter(s => (U.cat[s] || [])[0] === 'L' || (U.cat[s] || [])[0] === 'M').slice(0, 200));
    const foLots = U.foLots || {}, syms = [...new Set([...n200, ...Object.keys(foLots)])].filter(s => !/[^A-Z0-9&-]/.test(s));
    const idxY = { NIFTY: '^NSEI', BANKNIFTY: '^NSEBANK', SENSEX: '^BSESN' };
    await L.ensureHistory([...Object.values(idxY), '^INDIAVIX', ...syms.map(s => s + '.NS')], { years: 2, shouldStop: ctl.shouldStop, onProgress: (d, n) => ctl.progress(0.4 * d / n, `Paper prices ${d}/${n}`) });
    if (ctl.shouldStop()) throw new Error('stopped');
    const clean = D => { if (!D) return null; const o = { t: [], o: [], h: [], l: [], c: [], v: [], day: [] }; for (let i = 0; i < D.c.length; i++) { if (!(D.o[i] > 0 && D.h[i] > 0 && D.l[i] > 0 && D.c[i] > 0)) continue; if (o.day.length && o.day[o.day.length - 1] === D.day[i]) continue; for (const k of ['t', 'o', 'h', 'l', 'c', 'v', 'day']) o[k].push(D[k][i]); } return o.c.length >= 30 ? o : null; };
    const X = {}; for (const [k, y] of Object.entries(idxY)) { const D = clean(await LDB.getBars(y)); if (D) X[k] = P.prep(k, D); }
    if (!X.NIFTY) throw new Error('no Nifty history');
    const vixD = clean(await LDB.getBars('^INDIAVIX')); let k = 0;
    for (const s of syms) { const D = clean(await LDB.getBars(s + '.NS')); if (D) X[s] = P.prep(s, D); if (++k % 20 === 0) { ctl.progress(0.4 + 0.3 * k / syms.length, `Preparing ${k}/${syms.length}`); await N.tick(); } }
    const stocks = syms.filter(s => X[s] && X[s].D.c.length >= 250), fo = {}; for (const s of stocks) if (foLots[s]) fo[s] = foLots[s];
    if (U.idx) for (const [kk, lot] of Object.entries(U.idx)) if (P.IDX_LOT && P.IDX_LOT[kk] != null && lot) P.IDX_LOT[kk] = lot;
    ctl.progress(0.75, 'Running the league…'); await N.tick();
    const state = await LDB.getDoc('paper_state');
    const R = PC.run({ X, stocks, fo, foApprox: !Object.keys(foLots).length, univSrc: `Nifty 200 + F&O (${stocks.length} stocks)`, vixD, state, source: 'This phone · Yahoo daily bars (after the close)', log: (...a) => ctl.log(a.join(' ')) });
    await LDB.putDoc('paper_state', R.state); await LDB.putDoc('paper_history', R.history); await LDB.putDoc('paper', R.paper);
    if (window.PaperUI && PaperUI.reload) PaperUI.reload();
    return `as of ${R.paper.asOf} · ${R.state.open.length} open · ${R.state.pending.length} orders`;
  }

  // ======================================================================================================
  // BTST track record — logic is owned by the research module (agent B). Hook: self.BtstCore.evaluate({ getBars, syms, nifty, onProgress,
  // shouldStop }) → the btst_stats document. Until that module ships, the last stored doc stays.
  // ======================================================================================================
  async function btstJob(ctl) {
    const B = window.BtstCore; if (!B || !B.evaluate) return 'waiting for the research module (BtstCore)';
    const U = await L.universe(false), syms = (U.n500 && U.n500.length ? U.n500 : Object.keys(U.cat || {})).slice(0, 500).map(s => s + '.NS');
    const nifty = await LDB.getBars('^NSEI');
    const doc = await B.evaluate({ getBars: s => LDB.getBars(s), syms, nifty, onProgress: (f, t) => ctl.progress(f, t), shouldStop: ctl.shouldStop });
    if (doc && doc.bands) { doc.src = 'phone'; await LDB.putDoc('btst_stats', doc); store.set('btstStats', doc); store.set('btstDay', dayNow()); }
    return doc && doc.bands ? `${doc.stocks || '?'} stocks` : 'no result';
  }

  // order: scan first (everything else reads its bars), then cheap NSE files, flows, paper
  L.register('scan', { when: ['premarket', 'session', 'postclose'], order: 10, charging: false, label: 'Scan (all NSE)', run: scanJob });
  L.register('flows', { when: ['session', 'postclose'], order: 30, charging: false, label: 'Money flow', run: async ctl => (ctl.kind === 'session' && !['10:50', '12:50', '14:50', '15:20'].includes((ctl.slot || '').split('|')[2] || '') && !ctl.force ? 'next at 10:50 / 12:50 / 14:50 / 15:20' : flowsJob(ctl)) });
  L.register('paper', { when: ['postclose'], order: 40, charging: false, label: 'Paper league', run: paperJob });
  L.register('deliv', { when: ['nightly', 'premarket'], order: 20, charging: false, label: 'Delivery % (NSE)', run: delivJob });
  L.register('btst_stats', { when: ['weekly'], order: 60, label: 'BTST track record', run: btstJob });
  if (window.LDB) LDB.ready().then(loadXs).catch(() => {});
  window.LocalScan = { scanJob, picksHistory, delivJob, delivery, parseBhav, flowsJob, paperJob, btstJob, buildXs, loadXs };
})();
