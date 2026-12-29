/* IPO data layer — everything fetched by the phone and stored on the phone (LOCAL_MODE.md). Global `Ipo`.
   Sources (all reached with native HTTP through Local.net, so no CORS and NSE gets browser headers + cookies):
     NSE    /api/all-upcoming-issues, /api/ipo-current-issue, /api/ipo-detail, /api/ipo-bid-details, /api/public-past-issues
     chittorgarh  dashboard + list (discovery), IPO pages (details, financials, lots, registrar, logo, anchor), subscription pages
     gmpwala.in + ipomaster.net  GMP (unofficial; SEBI's 16-Dec-2026 advisory made investorgain/ipowatch withdraw theirs)
     Yahoo  listing-day open/close + current price of listed IPOs (.NS)      Google News RSS  news per IPO + IPO market news
   LDB docs: 'ipos' (raw source records + merged IPOs + idMap), 'ipo_gmp_history' (daily GMP/subscription snapshots = the phone's
   own decision-point log), 'ipo_history' (past IPOs), 'ipo_news', 'ipo_model' (measured model, see ipo-research.js).
   Rate limits: per host ≥ 1.1 s between requests (chittorgarh 1.5 s), ≤ 2 in flight, jittered; a failing source keeps its last
   good records (IPOEdge rule) and never wipes the list. */
(function (root) {
  'use strict';
  const C = root.IpoCore;
  const NSE = 'https://www.nseindia.com', CH = 'https://www.chittorgarh.com';
  const GMPWALA = 'https://gmpwala.in/', IPOMASTER = 'https://ipomaster.net/ipo-gmp';
  const st = { get: (k, d) => { try { return root.store ? store.get('ipo_' + k, d) : d; } catch (e) { return d; } }, set: (k, v) => { try { root.store && store.set('ipo_' + k, v); } catch (e) {} } };
  const listeners = new Set(); const emit = () => { for (const f of listeners) try { f(); } catch (e) {} };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ------------------------------------------------------------------------------------------------ net (rate-limited)
  const UA = 'Mozilla/5.0 (Linux; Android 14; CPH2581) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const CapHttp = () => { const Cp = root.Capacitor; return Cp && Cp.isNativePlatform && Cp.isNativePlatform() && Cp.Plugins && Cp.Plugins.CapacitorHttp; };
  const hostOf = u => { try { return new URL(u).host; } catch (e) { return ''; } };
  const gap = { 'www.chittorgarh.com': 1500, 'webnodejs.chittorgarh.com': 1500 }, lastAt = {}; let gapScale = 1;
  let inflight = 0; const waiters = [];
  async function slot(host) {
    while (inflight >= 2) await new Promise(r => waiters.push(r));
    inflight++;
    const wait = (lastAt[host] || 0) + (gap[host] || 1100) * gapScale - Date.now(); lastAt[host] = Date.now() + Math.max(0, wait);
    if (wait > 0 && gapScale) await sleep(wait + Math.random() * 250);
  }
  const release = () => { inflight--; const w = waiters.shift(); if (w) w(); };
  /** GET text. NSE goes through Local.net.nseFile (cookie warm-up + one retry); others through Local.net.get (native). */
  async function getText(url, accept) {
    const host = hostOf(url); await slot(host);
    try {
      const L = root.Local && Local.net;
      const nf = root.Local && (Local.nseFetch || (L && L.nseFile));
      if (/nseindia\.com/.test(host) && nf) { const t = await nf(url); if (t == null) throw new Error('404 ' + url); return t; }
      if (L && L.get) { const r = await L.get(url, { accept: accept || 'text/html,application/json,*/*' }); if (r.status !== 200) throw new Error(`HTTP ${r.status} ${host}`); return r.text; }
      const N = CapHttp();
      if (N) { const r = await N.request({ url, method: 'GET', headers: { 'User-Agent': UA, Accept: accept || '*/*', 'Accept-Language': 'en-IN,en;q=0.9', Referer: /nseindia/.test(host) ? NSE + '/' : undefined }, responseType: 'text', connectTimeout: 15000, readTimeout: 30000 }); if (r.status !== 200) throw new Error(`HTTP ${r.status} ${host}`); return typeof r.data === 'string' ? r.data : JSON.stringify(r.data); }
      const r = await fetch(url, { cache: 'no-store' }); if (!r.ok) throw new Error(`HTTP ${r.status} ${host}`); return await r.text();
    } finally { release(); }
  }
  const getJson = async url => { const t = await getText(url, 'application/json, text/plain, */*'); try { return JSON.parse(t); } catch (e) { throw new Error('not JSON from ' + hostOf(url) + ' (' + String(t).slice(0, 60).replace(/\s+/g, ' ') + ')'); } };
  async function yahooBars(sym, range) {
    const L = root.Local && Local.net;
    if (L && L.yahoo) { const y = await L.yahoo(sym, range, '1d', 3); return y ? y.D : null; }
    const j = JSON.parse(await getText(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`, 'application/json'));
    const R = j.chart && j.chart.result && j.chart.result[0]; if (!R || !R.timestamp) return null; const q = R.indicators.quote[0], D = { t: [], o: [], h: [], l: [], c: [], v: [] };
    R.timestamp.forEach((t, i) => { if (q.open[i] == null || q.close[i] == null) return; D.t.push(t); D.o.push(q.open[i]); D.h.push(q.high[i]); D.l.push(q.low[i]); D.c.push(q.close[i]); D.v.push(q.volume[i] || 0); });
    return D;
  }
  const dayOfT = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);

  // ------------------------------------------------------------------------------------------------ storage
  const LDBok = () => !!(root.LDB && LDB.getDoc);
  async function getDoc(name, d) { if (!LDBok()) return st.get('doc_' + name, d); try { await LDB.ready(); const v = await LDB.getDoc(name); return v == null ? d : v; } catch (e) { return d; } }
  async function putDoc(name, v) { if (!LDBok()) return st.set('doc_' + name, v); try { await LDB.ready(); await LDB.putDoc(name, v); } catch (e) {} }

  let DOC = null, MODEL = null, BUNDLED = null, REGIME = null, loading = null;
  const blank = () => ({ v: 1, updatedAt: null, src: {}, health: {}, idMap: {}, ipos: [] });
  async function load() {
    if (DOC) return DOC;
    if (!loading) loading = (async () => { DOC = Object.assign(blank(), await getDoc('ipos', null) || {}); await loadModel(); rescore(); return DOC; })();
    return loading;
  }

  // ------------------------------------------------------------------------------------------------ model + regime
  async function loadModel() {
    if (!BUNDLED) { try { const r = await fetch('ipo_model.json', { cache: 'no-store' }); BUNDLED = await r.json(); } catch (e) { BUNDLED = null; } }
    const m = await getDoc('ipo_model', null);
    // the phone's measured model replaces the bundled prior only when it passed its own out-of-sample gate
    MODEL = m && m.kind === 'measured' && m.gate && m.gate.pass ? m : BUNDLED;
    return MODEL;
  }
  async function regime() {
    if (REGIME && Date.now() - REGIME.at < 6 * 3600e3) return REGIME;
    let nifty = null, vix = null;
    try { if (LDBok()) { nifty = await LDB.getBars('^NSEI'); vix = await LDB.getBars('^INDIAVIX'); } } catch (e) {}
    try { if (!nifty || nifty.c.length < 210) nifty = await yahooBars('^NSEI', '2y'); } catch (e) {}
    try { if (!vix || !vix.c.length) vix = await yahooBars('^INDIAVIX', '3mo'); } catch (e) {}
    const r = { at: Date.now(), risk: null, above200: null, vix: null };
    if (nifty && nifty.c.length >= 210) { const k = 2 / 201; let e = nifty.c[0]; for (const x of nifty.c) e = x * k + e * (1 - k); r.above200 = nifty.c[nifty.c.length - 1] >= e; }
    if (vix && vix.c.length) r.vix = vix.c[vix.c.length - 1];
    r.risk = r.above200 === false || (r.vix != null && r.vix >= 20) ? 'off' : r.above200 == null && r.vix == null ? null : 'on';
    return REGIME = r;
  }
  function rescore() {
    if (!DOC) return; const today = C.istDate();
    for (const d of DOC.ipos) d.rating = C.rate(d, MODEL, { today, regime: REGIME });
  }

  // ------------------------------------------------------------------------------------------------ sources
  const nowIso = () => new Date().toISOString();
  async function srcNse() {
    const at = nowIso(), now = new Date(), out = [];
    const add = list => { for (const r of list) { const p = out.find(x => x.name === r.name); if (p) p.fields = Object.assign({}, p.fields, Object.fromEntries(Object.entries(r.fields).filter(([, v]) => v != null))); else out.push(r); } };
    const [a, b] = await Promise.allSettled([getJson(NSE + '/api/all-upcoming-issues?category=ipo'), getJson(NSE + '/api/ipo-current-issue')]);
    if (a.status === 'rejected' && b.status === 'rejected') throw new Error('NSE lists: ' + (a.reason && a.reason.message));
    if (a.status === 'fulfilled') add(C.parseNseIssueList(a.value, now, at)); if (b.status === 'fulfilled') add(C.parseNseIssueList(b.value, now, at));
    return out;
  }
  async function srcGmp(url, parse) { const html = await getText(url, 'text/html,*/*'); const r = parse(html, new Date(), nowIso()); if (!r.length) throw new Error('no GMP rows from ' + hostOf(url)); return r; }
  async function srcNseDetails(known, prev, cap) {
    const out = [], at = nowIso(), now = new Date();
    for (const tg of C.pickDetailTargets(known, prev, now, cap)) {
      const q = `symbol=${encodeURIComponent(tg.ref.symbol)}&series=${encodeURIComponent(tg.ref.series || 'EQ')}`;
      try {
        const j = await getJson(`${NSE}/api/ipo-detail?${q}`), f = C.parseNseDetail(j, now);
        let bids = C.parseNseBidDetails(j, at);
        if (!bids) { try { bids = C.parseNseBidDetails(await getJson(`${NSE}/api/ipo-bid-details?${q}`), at); } catch (e) {} }
        if (bids) f.subscription = bids;
        out.push({ source: 'nsedetail', name: tg.name, fetchedAt: at, fields: f, ref: { symbol: tg.ref.symbol, series: tg.ref.series || 'EQ' } });
      } catch (e) { /* one issue failing must not stop the others */ }
    }
    return out;
  }
  async function srcChittorgarh(known, prev, cap) {
    const disc = [];
    for (const u of [CH + '/ipo/ipo_dashboard.asp', CH + '/report/ipo-in-india-list-main-board-sme/82/']) { try { disc.push(...C.parseChittorgarhList(await getText(u))); } catch (e) {} }
    if (!disc.length) throw new Error('chittorgarh discovery failed');
    const wanted = disc.filter((d, i) => disc.findIndex(x => x.chittorgarhId === d.chittorgarhId) === i).filter(d => known.some(k => C.namesMatch(k.name, d.name)));
    const prevOf = d => prev.find(p => p.ref && p.ref.chittorgarhId === d.chittorgarhId), polled = p => p ? (p.ref && p.ref.polledAt) || p.fetchedAt : '';
    const fresh = p => p && Date.now() - Date.parse(polled(p)) < 6 * 3600e3;
    const pri = d => known.some(k => (k.source === 'nse' || k.source === 'nsedetail') && C.namesMatch(k.name, d.name)) ? 0 : 1; // exchange-listed issues first, GMP-only names after
    const queue = wanted.filter(d => !fresh(prevOf(d))).sort((a, b) => pri(a) - pri(b) || polled(prevOf(a)).localeCompare(polled(prevOf(b)))), todo = new Set(queue.slice(0, cap).map(d => d.chittorgarhId));
    const out = [], at = nowIso();
    for (const d of wanted) {
      const p = prevOf(d); if (!todo.has(d.chittorgarhId)) { if (p) out.push(p); continue; }
      try { out.push({ source: 'chittorgarh', name: d.name, fetchedAt: at, fields: C.parseChittorgarhDetail(await getText(d.url), d.url, new Date()), ref: { chittorgarhId: d.chittorgarhId, url: d.url, polledAt: at } }); }
      catch (e) { if (p) out.push(p); }
    }
    return out;
  }
  async function srcChsub(known, cap) {
    const today = C.istDate(), out = [], at = nowIso();
    const dates = r => { const same = [r, ...known.filter(k => k !== r && C.namesMatch(k.name, r.name))]; const g = f => (same.find(k => k.fields[f]) || { fields: {} }).fields[f] || null; return { o: g('openDate'), c: g('closeDate'), l: g('listingDate') }; };
    const near = r => { const x = dates(r); return (x.o && x.c && x.o <= today && today <= C.addDays(x.c, 4)) || (x.l && x.l <= today && x.l >= C.addDays(today, -3)); };
    const isOpen = r => { const x = dates(r); return !!(x.o && x.c && x.o <= today && today <= x.c); };
    const targets = known.filter(r => r.source === 'chittorgarh' && r.ref && r.ref.url).filter(near).sort((a, b) => Number(isOpen(b)) - Number(isOpen(a))).slice(0, cap);
    for (const tg of targets) {
      const url = tg.ref.url.replace('/ipo/', '/ipo_subscription/');
      try { const s = C.parseChittorgarhSubscription(await getText(url)); if (s) out.push({ source: 'chsub', name: tg.name, fetchedAt: at, fields: { subscription: Object.assign({}, s, { updatedAt: s.updatedAt || at }) }, ref: { url } }); } catch (e) {}
    }
    return out;
  }
  /** Listed IPOs (≤ 35 days): listing-day open/close + latest close from Yahoo daily bars (NSE symbols). */
  async function srcPrices(ipos) {
    const today = C.istDate(), out = [], at = nowIso();
    const listed = ipos.filter(d => d.symbol && d.listingDate && d.listingDate <= today && d.listingDate >= C.addDays(today, -35) && d.exchanges.some(e => e === 'NSE' || e === 'NSE_EMERGE'));
    for (const d of listed.slice(0, 20)) {
      try {
        const D = await yahooBars(d.symbol + '.NS', '3mo'); if (!D || !D.t.length) continue;
        const i = D.t.findIndex(t => dayOfT(t) === d.listingDate), f = { currentPrice: Math.round(D.c[D.c.length - 1] * 100) / 100 };
        if (i >= 0) { f.listingPrice = Math.round(D.o[i] * 100) / 100; f.listingClose = Math.round(D.c[i] * 100) / 100; }
        out.push({ source: 'nsequote', name: d.name, fetchedAt: at, fields: Object.assign({ symbol: d.symbol }, f) });
      } catch (e) {}
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------ refresh
  const CARRY = ['nse', 'nsedetail', 'chittorgarh', 'chsub', 'nsequote'];
  let running = null;
  /** full = also chittorgarh details (≤ 6 h freshness) + listed prices; light = lists + GMP + live subscription only. */
  function refresh(o = {}) {
    if (running) return running;
    running = (async () => {
      await load(); const D = DOC, now = new Date(), H = D.health, prog = (f, t) => { o.ctl && o.ctl.progress && o.ctl.progress(f, t); o.onProgress && o.onProgress(f, t); };
      const run = async (name, fn) => {
        const prev = D.src[name] || [];
        try { const recs = await fn(prev); D.src[name] = CARRY.includes(name) ? C.carryForward(prev, recs, now) : recs; H[name] = { lastOk: Date.now(), n: recs.length, err: null }; }
        catch (e) { H[name] = Object.assign({}, H[name] || {}, { err: String(e && e.message || e).slice(0, 140), errAt: Date.now() }); }
      };
      prog(0.05, 'NSE issue lists');
      await run('nse', () => srcNse());
      prog(0.2, 'GMP (gmpwala, ipomaster)');
      await Promise.all([run('gmpwala', () => srcGmp(GMPWALA, C.parseGmpwala)), run('ipomaster', () => srcGmp(IPOMASTER, C.parseIpomaster))]);
      const known = () => [].concat(D.src.nse || [], D.src.gmpwala || [], D.src.ipomaster || [], D.src.chittorgarh || []);
      const chAge = H.chittorgarh && H.chittorgarh.lastOk ? Date.now() - H.chittorgarh.lastOk : Infinity;
      if (o.full || chAge > 3 * 3600e3 || !(D.src.chittorgarh || []).length) { prog(0.35, 'Company details (chittorgarh)'); await run('chittorgarh', prev => srcChittorgarh(known(), prev, o.full ? 10 : 6)); }
      prog(0.6, 'Subscription by category'); await run('nsedetail', prev => srcNseDetails(known(), prev, 8));
      await run('chsub', () => srcChsub(known(), 6));
      const merged0 = C.mergeAll(allRecs(D), { now, idMap: D.idMap });
      if (o.full || !(H.nsequote && Date.now() - H.nsequote.lastOk < 3 * 3600e3)) { prog(0.8, 'Listing prices'); await run('nsequote', () => srcPrices(merged0)); }
      prog(0.92, 'Merging');
      await regime().catch(() => null);
      remerge(now);
      D.updatedAt = Date.now(); await putDoc('ipos', D);
      await snapshot(D.ipos); await toHistory(D.ipos);
      alerts(D.ipos);
      prog(1, `${D.ipos.length} IPOs`); emit();
      const errs = Object.entries(H).filter(([, h]) => h.err && (!h.lastOk || h.errAt > h.lastOk)).map(([k]) => k);
      return `${D.ipos.length} IPOs (${D.ipos.filter(d => d.status === 'OPEN').length} open)${errs.length ? ' · failed: ' + errs.join(', ') : ''}`;
    })();
    return running.finally(() => { running = null; });
  }
  const allRecs = D => Object.values(D.src).flat();
  function remerge(now) {
    const D = DOC, prev = new Map(D.ipos.map(d => [d.id, d]));
    D.ipos = C.mergeAll(allRecs(D), { now: now || new Date(), idMap: D.idMap }).map(d => C.carryHistory(prev.get(d.id) || null, d, now || new Date()));
    rescore();
  }
  /** Daily decision-point log (one row per IPO per IST day): GMP, subscription by category, status. Research uses it. */
  async function snapshot(ipos) {
    const G = await getDoc('ipo_gmp_history', { v: 1, ipos: {} }), today = C.istDate();
    for (const d of ipos) {
      if (d.status === 'LISTED' && d.listingDate && d.listingDate < today) continue;
      const s = d.subscription || {}, row = { d: today, st: d.status, gmp: d.gmp, gmpPct: d.gmpPercent, lo: d.gmpLow, hi: d.gmpHigh, total: s.total, qib: s.qib, nii: s.nii, bnii: s.bnii, snii: s.snii, retail: s.retail };
      const e = G.ipos[d.id] = G.ipos[d.id] || { name: d.name, type: d.type, symbol: d.symbol, open: d.openDate, close: d.closeDate, listing: d.listingDate, band: d.priceBandHigh, days: [] };
      Object.assign(e, { symbol: d.symbol || e.symbol, open: d.openDate || e.open, close: d.closeDate || e.close, listing: d.listingDate || e.listing, band: d.priceBandHigh || e.band, sizeCr: d.issueSizeCr, ofsCr: d.ofsCr, pe: d.kpis && d.kpis.pePost, anchorCr: d.anchor && d.anchor.amountCr });
      const i = e.days.findIndex(x => x.d === today); if (i >= 0) e.days[i] = row; else e.days.push(row);
      e.days = e.days.slice(-40);
    }
    await putDoc('ipo_gmp_history', G);
  }
  /** Listed IPOs flow into the history doc (IPOEdge upsertListed): subscription, GMP at listing, prices. */
  async function toHistory(ipos) {
    const H = await getDoc('ipo_history', { v: 1, ipos: [], baseAt: null }); let ch = false;
    for (const d of ipos) {
      if (d.status !== 'LISTED') continue; const inc = C.fromDetail(d), key = C.canonicalKey(d.name);
      const ix = H.ipos.findIndex(x => x.id === d.id || (x.type === d.type && C.canonicalKey(x.name) === key) || (!!x.symbol && x.symbol === d.symbol));
      if (ix >= 0) { const m = C.mergeHist(H.ipos[ix], inc); m.id = d.id; if (JSON.stringify(m) !== JSON.stringify(H.ipos[ix])) { H.ipos[ix] = m; ch = true; } } else { H.ipos.push(inc); ch = true; }
    }
    if (ch) { H.updatedAt = Date.now(); await putDoc('ipo_history', H); }
  }
  /** Weekly: NSE list of every past issue (one ~470 KB call) + chittorgarh's current-year performance tracker + Yahoo prices. */
  async function refreshHistory(ctl) {
    const H = await getDoc('ipo_history', { v: 1, ipos: [], baseAt: null }), now = new Date(), today = C.istDate(), log = t => ctl && ctl.progress && ctl.progress(0, t);
    if (!H.baseAt || Date.now() - H.baseAt > 6 * 864e5) {
      log('NSE past issues'); const base = C.parsePastIssues(await getJson(NSE + '/api/public-past-issues?index=equities'));
      if (!base.length) throw new Error('NSE past-issues returned no rows');
      for (const b of base) { const ix = H.ipos.findIndex(x => x.id === b.id || (!!x.symbol && x.symbol === b.symbol) || (x.type === b.type && C.canonicalKey(x.name) === C.canonicalKey(b.name))); if (ix >= 0) H.ipos[ix] = C.mergeHist(H.ipos[ix], b); else H.ipos.push(C.deriveHist(b)); }
      H.baseAt = Date.now();
    }
    const cy = +today.slice(0, 4), m = +today.slice(5, 7), fy = m >= 4 ? `${cy}-${String(cy + 1).slice(2)}` : `${cy - 1}-${String(cy).slice(2)}`;
    for (const type of ['mainboard', 'sme']) {
      try {
        const rows = C.parseChPerformance(await getJson(`https://webnodejs.chittorgarh.com/cloud/report/data-read/236/1/${m}/${cy}/${fy}/0/${type}?search=&v=1`));
        for (const p of rows) {
          if (!p.listingDate || p.listingDate > today) continue; const T = type === 'sme' ? 'SME' : 'MAINBOARD', key = C.canonicalKey(p.name);
          let h = H.ipos.find(x => (p.symbol && x.symbol === p.symbol) || (x.type === T && C.canonicalKey(x.name) === key));
          if (!h) { h = C.emptyHistoryIpo(p.name, T, cy); h.exchanges = [p.symbol ? (T === 'SME' ? 'NSE_EMERGE' : 'NSE') : (T === 'SME' ? 'BSE_SME' : 'BSE')]; H.ipos.push(h); }
          h.symbol = h.symbol || p.symbol; h.listingDate = h.listingDate || p.listingDate; h.issuePrice = h.issuePrice != null ? h.issuePrice : p.issuePrice; h.issueSizeCr = h.issueSizeCr != null ? h.issueSizeCr : p.issueSizeCr;
          h.listingClose = h.listingClose != null ? h.listingClose : p.listingClose; if (p.currentPrice != null) h.currentPrice = p.currentPrice; C.deriveHist(h);
        }
      } catch (e) {}
    }
    // listing-day open/close for recent mainboard listings without one (Yahoo; ≤ 40 per run, newest first)
    const need = H.ipos.filter(h => h.symbol && h.listingDate && h.listingDate < today && h.listingDate >= C.addDays(today, -400) && h.listingOpen == null && !(H.tried || []).includes(h.id)).sort((a, b) => b.listingDate.localeCompare(a.listingDate)).slice(0, 40);
    H.tried = H.tried || []; let k = 0;
    for (const h of need) {
      if (ctl && ctl.shouldStop && ctl.shouldStop()) break; ctl && ctl.progress && ctl.progress(++k / (need.length + 1), 'Listing prices ' + h.symbol);
      try { const D = await yahooBars(h.symbol + '.NS', '2y'); if (D) { const i = D.t.findIndex(t => dayOfT(t) === h.listingDate); if (i >= 0) { h.listingOpen = +D.o[i].toFixed(2); h.listingClose = +D.c[i].toFixed(2); } h.currentPrice = +D.c[D.c.length - 1].toFixed(2); C.deriveHist(h); } } catch (e) {}
      H.tried.push(h.id);
    }
    H.tried = H.tried.slice(-3000); H.updatedAt = Date.now(); H.ipos.sort((a, b) => (b.listingDate || b.openDate || '').localeCompare(a.listingDate || a.openDate || ''));
    await putDoc('ipo_history', H); emit();
    return `${H.ipos.length} past IPOs`;
  }

  // ------------------------------------------------------------------------------------------------ alerts
  const watchSet = () => new Set(st.get('watch', [])), appliedSet = () => new Set(st.get('applied', []));
  function toggle(kind, id) { const s = new Set(st.get(kind, [])); if (s.has(id)) s.delete(id); else s.add(id); st.set(kind, [...s]); emit(); return s.has(id); }
  const prefs = () => Object.assign({ notifyRated: true, notifyAll: false }, st.get('prefs', {}));
  function tracked(ipos) {
    const P = prefs(), w = watchSet(), a = appliedSet(), out = new Set([...w, ...a]);
    for (const d of ipos) { if (P.notifyAll) out.add(d.id); else if (P.notifyRated && d.rating && d.rating.verdict && /^Apply/.test(d.rating.verdict) && d.type === 'MAINBOARD') out.add(d.id); }
    return out;
  }
  function alerts(ipos) {
    try {
      const prev = st.get('prevStatus', {}), sent = new Set(st.get('sent', [])), list = C.planAlerts(prev, ipos, tracked(ipos), C.istDate(), sent);
      for (const a of list) { sent.add(`${a.kind}:${a.ipoId}`); if (root.Alerts && Alerts.add) Alerts.add({ mkt: 'IN', sym: 'IPO:' + a.ipoId, kind: 'ipo_' + a.kind.toLowerCase(), title: a.title, body: a.body }); }
      // UPI mandate reminder for IPOs marked "applied": fires on a refresh between 3 and 5 PM IST on the close day
      const nowMs = Date.now();
      for (const d of ipos) if (appliedSet().has(d.id) && d.status === 'OPEN') { const at = C.upiFireAt(d.closeDate, nowMs); const k = 'UPI:' + d.id; if (at != null && at <= nowMs && !sent.has(k)) { sent.add(k); root.Alerts && Alerts.add && Alerts.add({ mkt: 'IN', sym: 'IPO:' + d.id, kind: 'ipo_upi', title: `Approve your ${d.name} UPI mandate`, body: 'Mandates must be approved by 5 PM IST today or the bid is rejected.' }); } }
      st.set('sent', [...sent].slice(-600)); st.set('prevStatus', Object.fromEntries(ipos.map(d => [d.id, d.status])));
      root.Alerts && Alerts.flush && Alerts.flush();
    } catch (e) {}
  }

  // ------------------------------------------------------------------------------------------------ news
  async function news(key, query, maxAgeMs = 3 * 3600e3) {
    const N = await getDoc('ipo_news', {}); const c = N[key];
    if (c && Date.now() - c.at < maxAgeMs) return c.items;
    try {
      const xml = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-IN&gl=IN&ceid=IN:en`, 'application/rss+xml,text/xml,*/*');
      const items = C.parseNewsRss(xml, 12); N[key] = { at: Date.now(), items };
      const ks = Object.keys(N); if (ks.length > 80) ks.sort((a, b) => N[a].at - N[b].at).slice(0, ks.length - 80).forEach(k => delete N[k]);
      await putDoc('ipo_news', N); return items;
    } catch (e) { return c ? c.items : []; }
  }
  const newsFor = d => news('ipo:' + d.id, C.newsQuery(d.name));
  const marketNews = () => news('market', 'IPO India GMP OR subscription OR listing', 2 * 3600e3);

  // ------------------------------------------------------------------------------------------------ jobs (Local scheduler)
  function registerJobs() {
    if (!root.Local || !Local.register || registerJobs.done) return; registerJobs.done = true;
    Local.register('ipo', { when: ['premarket', 'session', 'postclose'], order: 45, charging: false, label: 'IPOs', run: async ctl => refresh({ ctl, full: ctl.kind !== 'session' }) });
    Local.register('ipo_history', { when: ['nightly'], order: 46, charging: false, label: 'IPO history', wifiOnly: true, run: async ctl => { const H = await getDoc('ipo_history', {}); if (H.updatedAt && Date.now() - H.updatedAt < 20 * 3600e3) return 'fresh'; return refreshHistory(ctl); } });
    Local.register('ipo_research', { when: 'weekly', order: 47, label: 'IPO model (walk-forward)', wifiOnly: true, run: async ctl => {
      if (!root.IpoResearch) return 'research module missing';
      const r = await IpoResearch.runOnPhone(ctl); await loadModel(); rescore(); emit(); return r;
    } });
  }

  const Ipo = {
    load, refresh, refreshHistory, remerge, rescore, regime, news, newsFor, marketNews, getDoc, putDoc, getText, getJson, yahooBars,
    list: () => (DOC ? DOC.ipos : []), byId: id => DOC && DOC.ipos.find(d => d.id === id), health: () => (DOC ? DOC.health : {}), updatedAt: () => DOC && DOC.updatedAt,
    model: () => MODEL, bundledModel: () => BUNDLED, loadModel, history: () => getDoc('ipo_history', { ipos: [] }),
    watch: id => watchSet().has(id), toggleWatch: id => toggle('watch', id), applied: id => appliedSet().has(id), toggleApplied: id => toggle('applied', id),
    prefs, setPrefs: p => { st.set('prefs', Object.assign(prefs(), p)); emit(); }, running: () => !!running,
    onChange: f => { listeners.add(f); return () => listeners.delete(f); }, registerJobs, _test: { noThrottle: () => { gapScale = 0; }, setDoc: d => { DOC = Object.assign(blank(), d); }, setModel: m => { MODEL = m; } },
  };
  root.Ipo = Ipo;
  if (typeof document !== 'undefined') {
    const boot = () => { registerJobs(); load().then(() => { emit(); const age = DOC.updatedAt ? Date.now() - DOC.updatedAt : Infinity; if (age > 30 * 60e3 && (!root.Local || !Local.enabled || Local.enabled())) setTimeout(() => refresh().catch(() => {}), 9000); }); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else setTimeout(boot, 0);
  }
})(typeof window !== 'undefined' ? window : globalThis);
