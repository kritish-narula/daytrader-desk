/* Auto scan (Local mode): every NSE stock is re-priced and re-analysed ON THIS PHONE before the open (08:00 IST), every 30 min in
   the session and after the close (www/localscan.js, scheduled by www/local.js). Results live in the phone's database (LDB docs
   'scan_in' + 'morning'); this module pulls the newest one into the scanner lists — also when a background run wrote it while the
   app was closed — refreshes the portfolio advice and notifies a morning summary once a day. No GitHub at runtime. */
const Morning = (() => {
  const CACHE = 'dtd-data', OLD = 'https://raw.githubusercontent.com/kritish-narula/daytrader-desk/main/data/'; // OLD: last GitHub copy, read once after the upgrade
  let rep = store.get('morning', null), busy = false, last = 0;
  const istNow = () => new Date(Date.now() + 5.5 * 3600e3), today = () => istNow().toISOString().slice(0, 10);
  const ldb = name => window.LDB ? LDB.getDoc(name).catch(() => null) : Promise.resolve(null);
  async function cached(name) { try { const c = await caches.open(CACHE), r = await c.match(OLD + name); return r ? await r.json() : null; } catch (e) { return null; } }

  // put the scan rows into the app's scanner (keeps any newer on-device analysis of a stock)
  function apply(j, from) {
    if (!j || !Array.isArray(j.rows) || !j.rows.length) return false;
    const at = Date.parse(j.generatedAt) || Date.now(), cur = S.scan.IN;
    if (cur && cur.ci === j.generatedAt) return false;
    const mine = new Map(((cur && cur.rows) || []).filter(r => (r.at || 0) > at || (!cur.ci && cur.at > at)).map(r => [r.sym, r]));
    const rows = j.rows.map(r => { if (mine.has(r.sym)) return mine.get(r.sym); for (const h of ['swing', 'short', 'medium', 'long']) if (r.horizons && r.horizons[h]) r[h] = r.horizons[h]; r.horizons = r.horizons || {}; return r; });
    for (const [s, r] of mine) if (!rows.some(x => x.sym === s)) rows.push(r);
    if (!(S.tab === 'scan' || S.tab === 'detail')) S.frozen = {};
    S.scan.IN = { at, rows, src: `Auto scan ${j.time} IST · ${j.src === 'phone' ? 'on this phone' : 'all NSE'}${j.phase === 'pre-open' ? ' (pre-open)' : ''}`, ci: j.generatedAt };
    try { store.set('scan', Object.assign({}, S.scan, { IN: Object.assign({}, S.scan.IN, { rows: S.scan.IN.rows.slice(0, 400) }) })); } catch (e) {} // small copy; the full set lives in LDB
    if (S.mkt === 'IN' && !S.scanning) { if (S.tab === 'scan') window.drawScan && drawScan(); else if (S.tab === 'home') render(); else if (S.tab === 'fno') window.drawFoList && drawFoList(); }
    return true;
  }
  // a fresh phone scan (called by localscan.js right after it writes the docs)
  function ingest(j, m) {
    const isNew = m && (!rep || rep.generatedAt !== m.generatedAt); if (m) { rep = m; store.set('morning', m); }
    if (apply(j) && window.Portfolio && Portfolio.list('IN').length) Portfolio.check('IN').catch(() => {});
    if (isNew && S.tab === 'home' && S.mkt === 'IN') render();
    notifyOnce();
  }
  async function sync(force) {
    if (busy) return;
    if (!force && Date.now() - last < 60e3) return;
    busy = true; last = Date.now();
    try {
      const m = await ldb('morning');
      if (m && m.generatedAt && (!rep || Date.parse(m.generatedAt) >= Date.parse(rep.generatedAt || 0))) {
        const isNew = !rep || rep.generatedAt !== m.generatedAt; rep = m; store.set('morning', m);
        if (!(S.scan.IN && S.scan.IN.ci === m.generatedAt)) { const j = await ldb('scan_in'); if (j && j.generatedAt === m.generatedAt && apply(j) && window.Portfolio && Portfolio.list('IN').length) Portfolio.check('IN').catch(() => {}); }
        if (isNew && S.tab === 'home' && S.mkt === 'IN') render();
      }
      notifyOnce();
      if (store.get('btstDay', '') !== today()) { const bs = await ldb('btst_stats'); if (bs && bs.bands) { store.set('btstStats', bs); store.set('btstDay', today()); } }
    } catch (e) {} finally { busy = false; }
  }
  // one morning summary alert per day (pre-open report, or the first one seen that day)
  function notifyOnce() {
    const d = today(); if (!rep || rep.date !== d || store.get('mnote', '') === d || !window.Alerts || !Alerts.add) return;
    store.set('mnote', d);
    const pf = (store.get('pfSum', {}) || {}).IN, top = (rep.top || []).slice(0, 4).map(x => `${x.sym} ${x.rating}`).join(', ');
    Alerts.add({ sym: (rep.top[0] || {}).sym || 'NIFTY', mkt: 'IN', kind: 'morning', title: `☀️ ${rep.phase === 'pre-open' ? 'Pre-market' : 'Morning'} scan: ${rep.mood} · ${rep.breadth.buys} buys, ${rep.breadth.sells} sells`, body: `Top: ${top}.${pf && pf.actions ? ` Your portfolio: ${pf.actions} need action.` : ''}` });
    Alerts.flush && Alerts.flush(); window.updBell && updBell();
  }
  async function init() {
    let j = await ldb('scan_in'); if (!j) j = await cached('scan_in.json'); // first start after the upgrade: the last GitHub copy, until the phone scans
    if (j && (!S.scan.IN || !S.scan.IN.ci || S.scan.IN.rows.length < 500 || Date.parse(j.generatedAt) > (S.scan.IN.at || 0))) apply(j);
    sync(true);
  }
  // triggers: app brought to front (a background run may have written a new scan), every 2 min while open
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(true); });
  setInterval(() => sync(), 2 * 60e3);

  // ---------- Home card ----------
  function cardHTML() {
    if (S.mkt !== 'IN' || !rep) return '';
    const d = today(), stale = rep.date !== d, b = rep.breadth || {}, tone = rep.regime >= 52 ? 'up' : rep.regime < 45 ? 'dn' : '';
    const age = Math.round((Date.now() - Date.parse(rep.generatedAt)) / 60e3), ago = age < 60 ? `${age} min ago` : age < 1440 ? `${Math.round(age / 60)} h ago` : rep.date;
    return `<div class="card mr-card" id="mrCard"><div class="mr-h"><div><b>☀️ ${rep.phase === 'pre-open' ? 'Pre-market scan' : 'Auto scan'}</b> <span class="note">all ${b.n || ''} NSE stocks · ${esc(rep.time)} IST · ${ago}${rep.src === 'phone' ? ' · on this phone' : ''}</span></div><span class="mr-mood ${tone}">${esc(rep.mood)}</span></div>
      ${stale ? `<div class="note wa">Latest scan is from ${esc(rep.date)} — today's runs on this phone at 8:00 (or when you open the app). <a href="#" id="mrNow">Scan now</a></div>` : ''}
      <div class="mr-b"><span><b class="up">${b.adv}</b>↑ <b class="dn">${b.dec}</b>↓</span><span>Above 50-DMA <b>${b.a50}%</b></span><span>52w highs <b>${b.hi52}</b> · lows <b>${b.lo52}</b></span><span><b class="up">${b.buys}</b> buy · <b class="dn">${b.sells}</b> sell signals</span></div>
      <div class="note" style="margin:6px 0 4px">Top picks</div><div class="mr-picks">${(rep.top || []).slice(0, 8).map(x => `<button class="mr-p" data-s="${esc(x.sym)}"><b>${esc(x.sym)}</b><span class="${x.rating >= 68 ? 'up' : ''}">${x.rating}</span></button>`).join('')}</div>
      ${(rep.sectors || []).length ? `<div class="note" style="margin-top:6px">Strongest sectors: ${(rep.sectors || []).slice(0, 3).map(s => `${esc(s.sector)} (${s.avg})`).join(' · ')}</div>` : ''}
      <button class="btn sm g" id="mrAll" style="margin-top:8px">All picks by horizon →</button></div>`;
  }
  function bindCard() {
    document.querySelectorAll('#mrCard .mr-p').forEach(b => b.onclick = e => { e.stopPropagation(); openDetail(b.dataset.s); });
    const a = $('#mrAll'); if (a) a.onclick = () => { S.scanFilter = 'top'; S.scanFilters = ['top']; go('scan'); };
    const n = $('#mrNow'); if (n) n.onclick = e => { e.preventDefault(); e.stopPropagation(); if (window.Local) { Local.runSlot(marketOpen('IN') ? 'session' : 'premarket', { force: true, only: ['universe', 'scan'], reason: 'manual' }).catch(() => {}); toast('Scanning all NSE stocks on this phone…'); } };
  }
  return { sync, init, report: () => rep, cardHTML, bindCard, apply, ingest };
})();
window.Morning = Morning;
window.morningCardHTML = Morning.cardHTML; window.bindMorningCard = Morning.bindCard;
