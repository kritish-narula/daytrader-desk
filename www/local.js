/* Local mode — the phone fetches, stores and analyses everything itself (no GitHub at runtime). Contract: LOCAL_MODE.md · Contract 2.
   1. Calendar + scheduler slots (IST, NSE holidays) — pure, also exported to Node for tests.
   2. Net: native HTTP (CapacitorHttp: no CORS, custom headers, NSE cookie warm-up) with a fetch fallback.
   3. History sync into LDB: Local.ensureHistory — first time a full 2y/5y download, afterwards incremental (range=5d…), ≤4 requests
      in flight, backoff on 429/5xx (shared pause), split/bonus detection (re-download when stored closes no longer match), resumable
      (every symbol is saved as soon as it arrives; a restart skips what is already fresh).
   4. Job runner: Local.register(name, {when, run}) — premarket / session / postclose / nightly / weekly; catch-up when the app opens,
      comes back online or to the front, and on native alarm wake-ups ('localWake'); status in LDB doc 'local_status'.
   5. Native alarms (ScanKeeper.schedule) + permission prompts, and the Settings "Local mode" screen (vLocal). */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof window === 'undefined';
  const IST = 19800e3;
  // ======================================================================================================
  // 1. Calendar + slots (pure)
  // ======================================================================================================
  // NSE weekday trading holidays (exchange circulars). 2027 per NSE circular of Dec 2026 (10 weekday holidays).
  const HOL = new Set(['2025-02-26', '2025-03-14', '2025-03-31', '2025-04-10', '2025-04-14', '2025-04-18', '2025-05-01', '2025-08-15', '2025-08-27', '2025-10-02', '2025-10-21', '2025-10-22', '2025-11-05', '2025-12-25',
    '2026-01-15', '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31', '2026-04-03', '2026-04-14', '2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02', '2026-10-20', '2026-11-10', '2026-11-24', '2026-12-25',
    '2027-01-26', '2027-03-10', '2027-03-22', '2027-03-26', '2027-04-14', '2027-04-15', '2027-04-19', '2027-05-17', '2027-06-16', '2027-10-29']);
  const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const dow = s => new Date(s + 'T00:00:00Z').getUTCDay();
  const holidays = () => { const h = new Set(HOL); try { if (root.NSE_HOLIDAYS) for (const x of root.NSE_HOLIDAYS) h.add(x); } catch (e) {} try { if (typeof NSE_HOLIDAYS !== 'undefined') for (const x of NSE_HOLIDAYS) h.add(x); } catch (e) {} return h; };
  const isTradingDay = (d, H) => { const w = dow(d); return w !== 0 && w !== 6 && !(H || holidays()).has(d); };
  const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
  const istHM = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(11, 16);
  const istMs = (day, hm) => Date.parse(day + 'T' + hm + ':00Z') - IST; // IST wall clock → epoch ms
  const prevTradingDay = (d, H) => { let x = addDays(d, -1); while (!isTradingDay(x, H)) x = addDays(x, -1); return x; };
  // session slots: every 30 min from 09:20, plus 15:05 / 15:20 for the "Tomorrow" (BTST) pass
  const SESSION = ['09:20', '09:50', '10:20', '10:50', '11:20', '11:50', '12:20', '12:50', '13:20', '13:50', '14:20', '14:50', '15:05', '15:20'];
  const SLOT = { premarket: '08:00', postclose: '15:45', nightly: '01:30' };
  // all slots of one IST calendar day → [{key, kind, day, hm, at}]
  function slotsOf(day, H) {
    const out = [], td = isTradingDay(day, H), add = (kind, hm) => out.push({ key: `${day}|${kind}|${hm}`, kind, day, hm, at: istMs(day, hm) });
    add('nightly', SLOT.nightly); // every night (heavy jobs need charging; weekly jobs on Sat/Sun night)
    if (td) { add('premarket', SLOT.premarket); for (const hm of SESSION) add('session', hm); add('postclose', SLOT.postclose); }
    return out;
  }
  function upcoming(now = Date.now(), days = 14, H) {
    const out = [], d0 = istDay(now); for (let k = 0; k <= days; k++) for (const s of slotsOf(addDays(d0, k), H)) if (s.at > now) out.push(s);
    return out;
  }
  // catch-up: which slot should run now? The latest slot that is due and not done, per these rules:
  //  · a session slot is only worth running inside the session (stale ones are replaced by the newest);
  //  · premarket runs if due today before 09:15, postclose from 15:45 until the next premarket;
  //  · nightly runs between 00:30 and 06:30 (its own window) — elsewhere only a manual "Train tonight".
  function due(now = Date.now(), done = {}, H) {
    H = H || holidays();
    const day = istDay(now), hm = istHM(now), td = isTradingDay(day, H), list = [];
    if (td && hm >= '08:00' && hm < '09:15') list.push({ key: `${day}|premarket|${SLOT.premarket}`, kind: 'premarket', day, hm: SLOT.premarket });
    if (td && hm >= '09:20' && hm < '15:30') { const s = SESSION.filter(x => x <= hm).pop(); list.push({ key: `${day}|session|${s}`, kind: 'session', day, hm: s }); }
    if (td && hm >= '15:45') list.push({ key: `${day}|postclose|${SLOT.postclose}`, kind: 'postclose', day, hm: SLOT.postclose });
    if (!td || hm < '08:00' || (td && hm < '09:15')) { // before today's premarket (or a holiday/weekend): the last trading day's postclose
      const pd = td && hm >= '15:45' ? day : prevTradingDay(day, H);
      if (!(td && hm >= '15:45')) list.push({ key: `${pd}|postclose|${SLOT.postclose}`, kind: 'postclose', day: pd, hm: SLOT.postclose });
    }
    if (hm >= '00:30' && hm < '06:30') list.push({ key: `${day}|nightly|${SLOT.nightly}`, kind: 'nightly', day, hm: SLOT.nightly });
    const todo = list.filter(s => !done[s.key]);
    // order: a missed postclose first (yesterday's btst/paper/flows), then the current slot
    todo.sort((a, b) => (a.kind === 'postclose' && a.day < day ? -1 : 0) - (b.kind === 'postclose' && b.day < day ? -1 : 0));
    return todo;
  }
  // is a weekly job due on this night? (Sat/Sun night = IST day is Sat or Sun; overdue after 8 days → any night)
  function weeklyDue(lastRun, now = Date.now()) {
    const age = now - (lastRun || 0), w = dow(istDay(now));
    return age > 8 * 864e5 || (age > 5 * 864e5 && (w === 6 || w === 0));
  }
  const fullRange = years => years <= 1 ? '1y' : years <= 2 ? '2y' : years <= 5 ? '5y' : years <= 10 ? '10y' : 'max';
  // incremental range for a gap since the last stored bar (calendar days)
  function rangeFor(lastSec, nowMs = Date.now(), years = 2) {
    if (!lastSec) return fullRange(years);
    const g = (nowMs / 1000 - lastSec) / 86400;
    return g <= 6 ? '5d' : g <= 28 ? '1mo' : g <= 85 ? '3mo' : g <= 175 ? '6mo' : g <= 360 ? '1y' : fullRange(years);
  }
  // the stored series is "complete" when its last bar is the last finished session and it was fetched after that day's 18:00 IST
  function complete(meta, now = Date.now(), H) {
    if (!meta || !meta.last) return false;
    const day = istDay(now), hm = istHM(now), td = isTradingDay(day, H);
    const lastDone = td && hm >= '15:30' ? day : prevTradingDay(day, H);
    const lastBar = istDay(meta.last * 1000);
    return lastBar >= lastDone && meta.at >= istMs(lastDone, '18:00');
  }
  // split / bonus / bad-print check: overlapping closes must agree (today's forming bar excluded)
  function mismatch(old, neu, sym, todayStr) {
    if (!old || !old.t || !old.t.length || !neu || !neu.t) return false;
    const dayOf = root.LDB ? root.LDB.dayOf : (t => new Date((t + 19800) * 1000).toISOString().slice(0, 10));
    const m = new Map(); for (let i = 0; i < old.t.length; i++) m.set(dayOf(old.t[i], sym), old.c[i]);
    let bad = 0, n = 0;
    for (let i = 0; i < neu.t.length; i++) { const d = dayOf(neu.t[i], sym); if (d === todayStr || !m.has(d)) continue; n++; if (Math.abs(neu.c[i] / m.get(d) - 1) > 0.02) bad++; }
    return n > 0 && bad >= Math.min(2, n);
  }
  const SCHED = { fullRange, HOL, SESSION, SLOT, addDays, dow, isTradingDay, prevTradingDay, istDay, istHM, istMs, slotsOf, upcoming, due, weeklyDue, rangeFor, complete, mismatch };
  if (isNode) { module.exports = SCHED; return; }

  // ======================================================================================================
  // 2. Net
  // ======================================================================================================
  const UA = 'Mozilla/5.0 (Linux; Android 14; CPH2581) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const Cap = () => root.Capacitor;
  const native = () => { const C = Cap(); return !!(C && C.isNativePlatform && C.isNativePlatform()); };
  const nativeHttp = () => { const C = Cap(); return native() && C.Plugins && C.Plugins.CapacitorHttp; };
  const SK = () => { const C = Cap(); return C && C.Plugins && C.Plugins.ScanKeeper; };
  const BG = () => root.DTDBg || null; // headless background WebView (native/BgRunner.java) exposes this bridge
  let nseCookie = '', nseWarm = 0;
  function keepCookies(h) {
    let v = null; for (const k in (h || {})) if (k.toLowerCase() === 'set-cookie') v = h[k]; if (!v) return;
    const parts = (Array.isArray(v) ? v : String(v).split(/,(?=\s*[A-Za-z0-9_\-]+=)/)).map(s => s.split(';')[0].trim()).filter(s => s.includes('='));
    const jar = new Map(nseCookie ? nseCookie.split('; ').map(s => [s.split('=')[0], s]) : []); for (const p of parts) jar.set(p.split('=')[0], p);
    nseCookie = [...jar.values()].join('; ');
  }
  // GET → { status, text, headers }. Native HTTP when available (no CORS; NSE needs browser headers + cookies), else fetch
  // (in the headless background WebView, fetch is proxied natively by BgRunner, which also keeps NSE cookies).
  async function get(url, o = {}) {
    const N = nativeHttp(), isNse = /nseindia\.com/.test(url);
    if (N) {
      const headers = { 'User-Agent': UA, Accept: o.accept || '*/*', 'Accept-Language': 'en-IN,en;q=0.9' };
      if (isNse) { headers.Referer = 'https://www.nseindia.com/'; if (nseCookie) headers.Cookie = nseCookie; }
      const r = await N.request({ url, method: 'GET', headers, responseType: 'text', connectTimeout: 15000, readTimeout: 30000 });
      if (isNse) keepCookies(r.headers);
      return { status: r.status, text: typeof r.data === 'string' ? r.data : JSON.stringify(r.data), headers: r.headers || {} };
    }
    const r = await fetch(url, { headers: { Accept: o.accept || '*/*' }, cache: 'no-store' });
    return { status: r.status, text: await r.text(), headers: {} };
  }
  async function nseWarmUp(force) {
    if (!force && nseCookie && Date.now() - nseWarm < 4 * 60e3) return;
    try { await get('https://www.nseindia.com/', { accept: 'text/html,application/xhtml+xml' }); nseWarm = Date.now(); } catch (e) {}
  }
  // NSE public file (archives): warm-up cookie, one retry with a fresh cookie on 401/403
  let nseNext = 0; // NSE politeness: requests spaced ≥ 400 ms apart, app-wide (shared by every job: delivery, ban list, lists, F&O)
  async function nseSlot() { const w = nseNext - Date.now(); nseNext = Math.max(Date.now(), nseNext) + 400; if (w > 0) await sleep(w); }
  async function nseFile(url) {
    await nseWarmUp(); await nseSlot();
    let r = await get(url); if (r.status === 401 || r.status === 403) { await nseWarmUp(true); await nseSlot(); r = await get(url); }
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error('NSE HTTP ' + r.status);
    return r.text;
  }
  function parseCSV(t) {
    const rows = []; let row = [], cur = '', q = false; t = String(t || '').replace(/^\ufeff/, '');
    for (let i = 0; i < t.length; i++) { const c = t[i];
      if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (c !== '\r') cur += c; }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows.map(r => r.map(x => x.trim()));
  }
  const csvObjects = t => { const R = parseCSV(t); if (!R.length) return []; const h = R[0].map(x => x.toLowerCase()); return R.slice(1).filter(r => r.length > 1).map(r => Object.fromEntries(h.map((k, i) => [k, r[i] || '']))); };

  // ======================================================================================================
  // 3. Yahoo history → LDB
  // ======================================================================================================
  const YH = 'https://query1.finance.yahoo.com';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // yield without timers (hidden WebViews clamp setTimeout to ≥1 s; MessageChannel is not throttled)
  const tick = () => new Promise(r => { try { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); } catch (e) { setTimeout(r, 0); } });
  const RL = { pauseUntil: 0, n429: 0, req: 0, fail: 0, bytes: 0 };
  async function yahoo(sym, range, interval = '1d', tries = 6) {
    const url = `${YH}/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`;
    for (let a = 0; a < tries; a++) {
      const wait = RL.pauseUntil - Date.now(); if (wait > 0) await sleep(wait);
      let st = 0, txt = '';
      try { RL.req++; const r = await get(url, { accept: 'application/json' }); st = r.status; txt = r.text; RL.bytes += txt.length; } catch (e) { st = -1; }
      if (st === 404) return null;
      if (st === 200) {
        let j; try { j = JSON.parse(txt); } catch (e) { j = null; }
        const R = j && j.chart && j.chart.result && j.chart.result[0];
        if (!R) { const er = j && j.chart && j.chart.error; if (er && /not found|no data/i.test(er.description || er.code || '')) return null; }
        else {
          RL.n429 = 0;
          const q = (R.indicators && R.indicators.quote && R.indicators.quote[0]) || {}, D = { t: [], o: [], h: [], l: [], c: [], v: [] };
          (R.timestamp || []).forEach((t, i) => { if ([q.open && q.open[i], q.high && q.high[i], q.low && q.low[i], q.close && q.close[i]].some(x => x == null)) return; D.t.push(t); D.o.push(q.open[i]); D.h.push(q.high[i]); D.l.push(q.low[i]); D.c.push(q.close[i]); D.v.push((q.volume && q.volume[i]) || 0); });
          const m = R.meta || {};
          return { D, meta: { tz: m.exchangeTimezoneName || null, regularMarketPrice: m.regularMarketPrice, regularMarketTime: m.regularMarketTime, currency: m.currency, chartPreviousClose: m.chartPreviousClose, exchangeTimezoneName: m.exchangeTimezoneName } };
        }
      }
      // 429 / 5xx / network: exponential backoff with jitter, shared by every request in flight
      RL.fail++;
      const back = Math.min(60e3, 1000 * Math.pow(2, a)) * (0.7 + Math.random() * 0.6);
      if (st === 429 || st === 999) { RL.n429++; RL.pauseUntil = Math.max(RL.pauseUntil, Date.now() + back * (1 + Math.min(4, RL.n429 / 3))); }
      else await sleep(back);
    }
    throw new Error('Yahoo unavailable for ' + sym);
  }
  // pool with timer-free yields; stops early when shouldStop() says so
  async function pool(items, n, fn, shouldStop) {
    let i = 0; const out = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { if (shouldStop && shouldStop()) return; const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } await tick(); }
    }));
    return out;
  }
  // one symbol: full download the first time / when more years are wanted / after a split; else an incremental top-up
  async function syncOne(sym, years, o = {}) {
    const meta = await LDB.getMeta(sym);
    if (!o.force && meta && (meta.years || 0) >= years && meta.n > 0) {
      if (o.maxAge != null ? Date.now() - meta.at < o.maxAge : complete(meta)) return 'fresh';
    }
    const wantFull = !meta || !meta.n || (meta.years || 0) < years;
    const range = wantFull ? fullRange(years) : (o.range || rangeFor(meta.last, Date.now(), years));
    const y = await yahoo(sym, range, '1d', o.tries || 6);
    if (!y) { if (meta) await LDB.touch(sym); else await LDB.putBars(sym, { t: [], o: [], h: [], l: [], c: [], v: [] }, '1d', null, { years, dead: Date.now() }); return 'none'; }
    if (wantFull || /y$|max/.test(range)) { await LDB.putBars(sym, y.D, '1d', y.meta, { years: Math.max(years, (meta && meta.years) || 0), full: Date.now() }); return 'full'; }
    const old = await LDB.getBars(sym, '1d', { last: 30 });
    if (mismatch(old, y.D, sym, istDay())) { // split / bonus: history was re-adjusted → download it again
      const f = await yahoo(sym, fullRange(Math.max(years, meta.years || 0))); if (f) { await LDB.putBars(sym, f.D, '1d', f.meta, { years: meta.years || years, full: Date.now(), adj: Date.now() }); return 'refetch'; }
    }
    if (!y.D.t.length) { await LDB.touch(sym); return 'same'; }
    await LDB.mergeBars(sym, y.D, '1d', y.meta); return 'merged';
  }
  async function ensureHistory(syms, o = {}) {
    await LDB.ready();
    const years = o.years || 2, uniq = [...new Set(syms.filter(Boolean))], stat = { fresh: 0, full: 0, merged: 0, refetch: 0, none: 0, same: 0, err: 0, n: uniq.length }; let doneN = 0;
    await pool(uniq, o.conc || 4, async s => {
      try { stat[await syncOne(s, years, o)]++; } catch (e) { stat.err++; }
      doneN++; if (o.onProgress && (doneN % 10 === 0 || doneN === uniq.length)) o.onProgress(doneN, uniq.length, stat);
    }, o.shouldStop);
    return stat;
  }
  // Yahoo symbol of an NSE stock / index (same rule as app.js ySym)
  const yOf = s => { try { return ySym(s, 'IN'); } catch (e) { return /^\^|\.(NS|BO)$/.test(s) ? s : s + '.NS'; } };
  // bars for the app in chart() shape — LDB first (refreshed when older than maxAge), scored on the canonical 2-year window so the list
  // and the stock page see identical history. Falls back to a direct Yahoo download (and stores it).
  async function chart2y(ysym, maxAge) {
    if (!root.LDB) return chart(ysym, '2y', '1d');
    try { await syncOne(ysym, 2, { maxAge: maxAge != null ? maxAge : marketOpenIN() ? 60e3 : undefined, tries: 2 }); } catch (e) {}
    let D = null, info = null; try { D = await LDB.getBars(ysym); info = (await LDB.getInfo(ysym)) || {}; } catch (e) {}
    if (D && D.c.length >= 30) return { D: ScanCore.window2y(D), meta: Object.assign({}, info.meta || {}, { local: true, at: info.at }) };
    return chart(ysym, '2y', '1d');
  }

  // ======================================================================================================
  // 4. Jobs + scheduler
  // ======================================================================================================
  const JOBS = new Map(); // name → {when:[kinds], run, weekly, order}
  let ST = { jobs: {}, done: {}, lastScan: 0, lastTrain: 0, lastSync: 0, log: [] }, stLoaded = null, running = null, stopReq = false;
  const loadST = () => stLoaded || (stLoaded = (async () => { try { const s = await LDB.getDoc('local_status'); if (s) ST = Object.assign(ST, s); } catch (e) {} })());
  let saveT = null; const saveST = () => { clearTimeout(saveT); saveT = setTimeout(() => { trimDone(); LDB.putDoc('local_status', ST).catch(() => {}); }, 400); };
  const trimDone = () => { const cut = istDay(Date.now() - 10 * 864e5); for (const k of Object.keys(ST.done)) if (k.slice(0, 10) < cut) delete ST.done[k]; if (ST.log.length > 80) ST.log = ST.log.slice(-80); };
  function register(name, spec) {
    const when = Array.isArray(spec.when) ? spec.when : [spec.when];
    JOBS.set(name, { name, when: when.flatMap(w => w === 'weekly' ? ['nightly'] : [w]), weekly: when.includes('weekly') || !!spec.weekly, run: spec.run, order: spec.order == null ? 50 : spec.order, charging: spec.charging != null ? spec.charging : when.includes('nightly') || when.includes('weekly'), wifiOnly: !!spec.wifiOnly, label: spec.label || name });
    return true;
  }
  const log = t => { ST.log.push([Date.now(), String(t).slice(0, 200)]); saveST(); };
  async function charging() {
    try { if (BG() && BG().charging) return !!BG().charging(); } catch (e) {}
    try { const p = SK(); if (p && p.power) { const r = await p.power(); return !!r.charging; } } catch (e) {}
    try { if (navigator.getBattery) { const b = await navigator.getBattery(); return !!b.charging; } } catch (e) {}
    return false;
  }
  // Wi-Fi / unmetered? Network Information API (Android WebView); unknown → true when the native side says unmetered, else false
  async function onWifi() {
    try { if (BG() && BG().unmetered) return !!BG().unmetered(); } catch (e) {}
    try { const p = SK(); if (p && p.power) { const r = await p.power(); if (r.unmetered != null) return !!r.unmetered; } } catch (e) {}
    try { const c = navigator.connection; if (c && c.type) return c.type === 'wifi' || c.type === 'ethernet'; if (c && c.saveData) return false; } catch (e) {}
    return false;
  }
  const listeners = new Set(); const emit = () => { for (const f of listeners) try { f(); } catch (e) {} };
  // run every job registered for a slot kind, one after the other (Android may kill us at any point: jobs checkpoint themselves)
  async function runSlot(kind, o = {}) {
    await loadST();
    if (running) { if (o.key) ST.done[o.key] = ST.done[o.key] || 0; return running; }
    stopReq = false;
    running = (async () => {
      const t0 = Date.now(), chg = kind === 'nightly' ? await charging() : true, list = [...JOBS.values()].filter(j => j.when.includes(kind) && (!o.only || o.only.includes(j.name))).sort((a, b) => a.order - b.order);
      keep(true, `DayTrader Desk · ${kind === 'session' ? 'scanning' : kind === 'nightly' ? 'training' : kind} …`);
      let ok = true;
      for (const j of list) {
        if (stopReq) break;
        const J = ST.jobs[j.name] = ST.jobs[j.name] || {};
        if (j.weekly && !o.force && !weeklyDue(J.lastOk)) continue;
        if (j.charging && !chg && !o.force) { J.msg = 'waiting for the charger'; continue; }
        if (j.wifiOnly && !o.force && !(await onWifi())) { J.msg = 'waiting for Wi-Fi'; continue; }
        const s0 = Date.now(); J.running = true; J.progress = 0; J.text = ''; emit();
        const ctl = { kind, slot: o.key, force: !!o.force, reason: o.reason || '', budget: o.budget,
          progress: (f, text) => { J.progress = Math.max(0, Math.min(1, +f || 0)); if (text) J.text = String(text).slice(0, 120); emit(); if (Date.now() - (J._kt || 0) > 20e3) { J._kt = Date.now(); keep(true, `${j.label}: ${J.text || Math.round(J.progress * 100) + '%'}`); } },
          shouldStop: () => stopReq || (o.deadline && Date.now() > o.deadline), log: t => log(`${j.name}: ${t}`) };
        try { const r = await j.run(ctl); J.ok = true; J.msg = typeof r === 'string' ? r : (r && r.msg) || 'done'; J.lastOk = Date.now(); }
        catch (e) { ok = false; J.ok = false; J.msg = String(e && e.message || e).slice(0, 160); log(`${j.name} failed: ${J.msg}`); }
        J.lastRun = Date.now(); J.ms = Date.now() - s0; J.running = false; delete J._kt; J.slot = o.key || kind; saveST(); emit();
      }
      if (o.key && !stopReq) ST.done[o.key] = Date.now();
      if (kind === 'nightly') ST.lastTrain = Date.now();
      ST.lastSlot = { kind, key: o.key, at: t0, ms: Date.now() - t0, ok }; saveST(); emit();
      return ok;
    })();
    try { return await running; } finally { running = null; keep(false); scheduleNative(); emit(); if (BG() && o.bg) try { BG().done(); } catch (e) {} }
  }
  function keep(on, text) {
    try { if (BG()) { if (on && BG().progress) BG().progress(text || ''); return; } } catch (e) {}
    try { if (root.Alerts && Alerts.keepAlive) { if (on) Alerts.keepAlive(true, text); else Alerts.keepAlive(!!(Alerts.prefs && Alerts.prefs().watch), 'Watching your saved stocks'); } } catch (e) {}
  }
  let catchT = 0;
  async function catchUp(reason) {
    if (!enabled() || running || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    if (Date.now() - catchT < 20e3) return; catchT = Date.now();
    await loadST();
    for (const s of due(Date.now(), ST.done)) {
      if (s.kind === 'nightly' && !(await charging())) continue;
      await runSlot(s.kind, { key: s.key, reason });
    }
  }
  const enabled = () => { try { return store.get('localMode', true) !== false; } catch (e) { return true; } };
  // native alarms: the next 14 days of slots (holiday-aware); native re-arms one after another and after a reboot
  async function scheduleNative() {
    const p = SK(); if (!p || !p.schedule) return;
    try { const sl = enabled() ? upcoming(Date.now(), 14).map(s => ({ at: s.at, kind: s.kind, key: s.key })) : []; await p.schedule({ slots: sl }); } catch (e) {}
  }
  function nextSlot() { const u = upcoming(Date.now(), 7).filter(s => s.kind !== 'nightly'); return u[0] || null; }
  async function status() {
    await loadST();
    let bytes = null; try { bytes = await LDB.bytes(); } catch (e) {}
    let coverage = null; try { coverage = await cover(); } catch (e) {}
    const n = nextSlot();
    return { lastScan: ST.lastScan, nextScan: n ? n.at : null, nextKind: n ? n.kind : null, lastTrain: ST.lastTrain, lastSync: ST.lastSync, bytes, coverage, jobs: ST.jobs, running: !!running, log: ST.log.slice(-20), net: { req: RL.req, fail: RL.fail, mb: +(RL.bytes / 1048576).toFixed(1) } };
  }
  async function cover() {
    const U = await universe(false), all = await LDB.listBars('1d'), by = new Map(all.map(x => [x.sym, x]));
    const ref = by.get('^NSEI'), refDay = ref && ref.last ? istDay(ref.last * 1000) : null;
    const eq = (U && U.nse || []).map(x => x[0] + '.NS'); let have = 0, cur = 0;
    for (const s of eq) { const x = by.get(s); if (x && x.n) { have++; if (refDay && istDay(x.last * 1000) >= refDay) cur++; } }
    return { universe: eq.length, stored: have, current: cur, series: all.length, lastDay: refDay };
  }

  // ======================================================================================================
  // 5. Universe (NSE lists, refreshed weekly on the phone; the APK's bundled nse.json is the first-run fallback)
  // ======================================================================================================
  const NSEA = 'https://nsearchives.nseindia.com/content/', CAPS = [['L', ['ind_nifty100list.csv']], ['M', ['ind_niftymidcap150list.csv']], ['S', ['ind_niftysmallcap250list.csv']], ['U', ['ind_niftymicrocap250_list.csv', 'ind_niftymicrocap250list.csv']]];
  const IDX_BASES = [NSEA + 'indices/', 'https://www.niftyindices.com/IndexConstituent/', 'https://archives.nseindia.com/content/indices/'];
  async function indexCSV(files) {
    for (const f of files) for (const b of IDX_BASES) { try { const t = b.includes('nseindia') ? await nseFile(b + f) : (await get(b + f)).text; const r = t ? csvObjects(t).filter(x => x.symbol) : []; if (r.length) return r; } catch (e) {} }
    return null;
  }
  function parseLots(text) {
    const NSE_IDX = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50'], stocks = {}, indices = {}; let secIdx = false;
    for (const r0 of parseCSV(text)) {
      const r = r0.map(x => x.replace(/^"|"$/g, '').trim()); if (!r.some(Boolean)) continue;
      const joined = r.join(' ').toLowerCase();
      if (r.length < 3 || !r[1] || r[1].toUpperCase() === 'SYMBOL') { if (/indices|index/.test(joined)) secIdx = true; else if (/individual|securities|stock/.test(joined)) secIdx = false; continue; }
      const sym = r[1].toUpperCase().replace(/\s/g, ''), lot = r.slice(2).map(x => +x.replace(/,/g, '')).find(x => Number.isInteger(x) && x > 0);
      if (!lot) continue; if (NSE_IDX.includes(sym) || (secIdx && sym.startsWith('NIFTY'))) indices[sym] = lot; else stocks[sym] = lot;
    }
    return { stocks, indices };
  }
  let uniCache = null;
  async function universe(refresh) {
    if (!refresh) { if (uniCache) return uniCache; try { uniCache = await LDB.getDoc('universe'); } catch (e) {} if (uniCache) return uniCache; }
    if (!refresh) { // first run, before any refresh: the bundled list
      const n = (typeof S !== 'undefined' && S.nse) || {}; return { nse: n.eq || [], fo: Object.keys(n.fo || {}), foLots: n.fo || {}, fno: Object.assign({}, n.fo || {}, n.idx || {}), idx: n.idx || {}, cat: n.cat || {}, n500: Object.keys(n.cat || {}).filter(s => ['L', 'M', 'S'].includes((n.cat[s] || [])[0])), updated: n.updated || null, bundled: true };
    }
    const old = (await LDB.getDoc('universe')) || {}, U = { v: 1 };
    try { const t = await nseFile(NSEA + 'equities/EQUITY_L.csv'); const R = t ? parseCSV(t) : []; U.nse = R.slice(1).filter(r => r.length > 2 && ['EQ', 'BE', 'BZ', 'SM', 'ST'].includes(r[2])).map(r => [r[0], r[1], r[6] || '']); } catch (e) {}
    try { const t = await nseFile(NSEA + 'fo/fo_mktlots.csv') || (await get('https://archives.nseindia.com/content/fo/fo_mktlots.csv')).text; const L = parseLots(t || ''); if (Object.keys(L.stocks).length >= 100) { U.foLots = L.stocks; U.idx = L.indices; } } catch (e) {}
    U.cat = {}; for (const [code, files] of CAPS) { const r = await indexCSV(files); if (r) for (const x of r) if (!U.cat[x.symbol]) U.cat[x.symbol] = [code, x.industry || '']; }
    const n5 = await indexCSV(['ind_nifty500list.csv']); if (n5) U.n500 = n5.map(x => x.symbol);
    const n2 = await indexCSV(['ind_nifty200list.csv']); if (n2) U.n200 = n2.map(x => x.symbol);
    const keep = (k, min) => { const v = U[k], ok = Array.isArray(v) ? v.length >= min : v && Object.keys(v).length >= min; if (!ok) U[k] = old[k] || (['nse', 'n500', 'n200'].includes(k) ? [] : {}); return ok; };
    const okEq = keep('nse', 500); keep('foLots', 100); keep('idx', 1); keep('cat', 300); keep('n500', 300); keep('n200', 150);
    U.fo = Object.keys(U.foLots || {}); U.fno = Object.assign({}, U.foLots || {}, U.idx || {}); // F&O underlyings {NAME: lot} incl. NSE indices U.sectors = Object.fromEntries(Object.entries(U.cat).map(([s, c]) => [s, c[1]]));
    U.updated = okEq ? istDay() : (old.updated || null); U.at = Date.now();
    if (U.nse.length >= 500) { await LDB.putDoc('universe', U); uniCache = U; applyUniverse(U); }
    return U;
  }
  // the app's symbol list (S.nse) follows the newest phone-downloaded universe
  function applyUniverse(U) {
    try {
      if (typeof S === 'undefined' || !U || !U.nse || U.nse.length < 500) return false;
      const cur = S.nse || {}; if (!cur.seed && cur.updated && U.updated && cur.updated >= U.updated && (cur.eq || []).length >= U.nse.length * 0.98) return false;
      S.nse = Object.assign({}, cur, { eq: U.nse, fo: Object.keys(U.foLots || {}).length ? U.foLots : cur.fo || {}, idx: Object.keys(U.idx || {}).length ? U.idx : cur.idx || {}, cat: Object.keys(U.cat || {}).length ? U.cat : cur.cat || {}, updated: U.updated, seed: false, local: true });
      if (typeof buildFo === 'function') buildFo();
      return true;
    } catch (e) { return false; }
  }
  // F&O ban list (NSE fo_secban.csv) → doc 'fo_ban' {date, syms, at}
  async function foBan() {
    const t = await nseFile(NSEA + 'fo/fo_secban.csv'); if (t == null) throw new Error('ban list not published');
    const m = t.match(/(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{4})/), M = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
    const date = m ? `${m[3]}-${M[m[2].toUpperCase()] || '01'}-${m[1].padStart(2, '0')}` : istDay();
    const syms = parseCSV(t).filter(r => r.length >= 2 && /^\d+$/.test(r[0]) && /^[A-Z0-9&\-]+$/.test(r[1])).map(r => r[1]);
    const doc = { date, syms, at: Date.now(), src: 'NSE fo_secban.csv' }; await LDB.putDoc('fo_ban', doc); banCache = doc; return doc;
  }
  let banCache = null;
  function isBanned(sym) {
    const b = banCache; if (!b || !b.syms) return false;
    const today = istDay(), ok = b.date >= today || (b.date >= prevTradingDay(today) && istHM() < '09:15'); // list is for its trade date
    return ok && b.syms.includes(String(sym || '').replace(/\.(NS|BO)$/, '').toUpperCase());
  }

  // ======================================================================================================
  // 6. Built-in jobs (scan / delivery / flows / paper live in localscan.js and register themselves there)
  // ======================================================================================================
  register('universe', { when: ['nightly', 'premarket'], order: 1, charging: false, label: 'Stock list', run: async ctl => {
    const U = await universe(false), age = Date.now() - (U.at || 0);
    if (!ctl.force && !U.bundled && age < 6 * 864e5) return `fresh (${U.nse.length} stocks, ${U.updated})`;
    if (ctl.kind === 'premarket' && !U.bundled && age < 13 * 864e5) return 'refresh due tonight';
    const N = await universe(true); return `${N.nse.length} stocks · ${N.fo.length} F&O · ${N.updated}`;
  } });
  register('fo_ban', { when: ['premarket', 'postclose'], order: 2, charging: false, label: 'F&O ban list', run: async () => { const b = await foBan(); return `${b.syms.length} in ban for ${b.date}`; } });
  // deep history for research (Nifty 500 × 5 y + indices) — nightly, resumable
  const INDICES = ['^NSEI', '^NSEBANK', '^BSESN', '^INDIAVIX', '^CNXIT', '^CNXAUTO', '^CNXPHARMA', '^CNXFMCG', '^CNXMETAL', '^CNXREALTY', '^CNXENERGY', '^CNXPSUBANK', '^CNXFIN', '^CNXMEDIA', '^NSMIDCP', '^GSPC', 'INR=X', 'BZ=F', 'NIFTY_FIN_SERVICE.NS', 'NIFTY_MID_SELECT.NS'];
  register('history', { when: ['nightly'], order: 5, label: 'History (5 y)', run: async ctl => {
    const U = await universe(false), n5 = (U.n500 || []).map(s => s + '.NS');
    const st5 = await ensureHistory([...INDICES, ...n5], { years: 5, shouldStop: ctl.shouldStop, onProgress: (d, n) => ctl.progress(0.5 * d / n, `5-year history ${d}/${n}`) });
    const st2 = await ensureHistory((U.nse || []).map(x => x[0] + '.NS'), { years: 2, shouldStop: ctl.shouldStop, onProgress: (d, n) => ctl.progress(0.5 + 0.5 * d / n, `2-year history ${d}/${n}`) });
    ST.lastSync = Date.now();
    return `5y: ${st5.full} new, ${st5.merged} topped up · 2y: ${st2.full} new, ${st2.merged} topped up${st5.err + st2.err ? ` · ${st5.err + st2.err} failed` : ''}`;
  } });

  // ======================================================================================================
  // 7. Native bridge: alarms, wake events, permissions
  // ======================================================================================================
  async function perms() { const p = SK(); if (!p || !p.perms) return null; try { return await p.perms(); } catch (e) { return null; } }
  async function askPerms(which) {
    const p = SK(); if (!p) return null;
    try {
      if (which === 'notify' || !which) await p.requestNotify();
      if (which === 'exact' || (!which && !(await perms() || {}).exact)) await p.requestExact();
      if (which === 'battery' || (!which && !(await perms() || {}).battery)) await p.requestBattery();
    } catch (e) {}
    return perms();
  }
  function bindNative() {
    const p = SK(); if (!p || !p.addListener) return;
    try { p.addListener('localWake', ev => { const kind = ev && ev.kind; if (!kind) return catchUp('alarm'); runSlot(kind, { key: ev.key, reason: 'alarm' }).catch(() => {}); }); } catch (e) {}
  }

  // ======================================================================================================
  // 8. Settings screen (vLocal) + Home/Settings row
  // ======================================================================================================
  const ago = t => { if (!t) return 'never'; const m = (Date.now() - t) / 6e4; return m < 1 ? 'just now' : m < 60 ? Math.round(m) + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
  const when = t => t ? new Date(t).toLocaleString('en-IN', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '–';
  const mb = b => b == null ? '–' : (b / 1048576).toFixed(b > 1e8 ? 0 : 1) + ' MB';
  async function rowHTML() {
    const s = await status().catch(() => null); if (!s) return '';
    const c = s.coverage || {};
    return `${c.stored || 0}/${c.universe || 0} stocks stored · ${mb(s.bytes && s.bytes.used)} · last scan ${ago(s.lastScan)}`;
  }
  async function vLocal() {
    const v = document.querySelector('#view'); if (!v) return;
    v.innerHTML = `<div class="dh"><button class="back" id="back">←</button><div class="t"><div class="s">📱 Local mode</div><div class="f">Everything runs on this phone · no GitHub</div></div></div><div id="lmBody"><div class="empty"><span class="spin"></span> Reading local data…</div></div>`;
    document.querySelector('#back').onclick = () => back();
    const draw = async () => {
      if (S.tab !== 'local') { listeners.delete(draw); return; }
      const s = await status(), P = await perms(), c = s.coverage || {}, b = s.bytes || {};
      const J = Object.entries(s.jobs || {}).sort((a, b2) => (b2[1].lastRun || 0) - (a[1].lastRun || 0));
      const el = document.querySelector('#lmBody'); if (!el) return;
      const permRow = (k, label, note) => P && P[k] != null ? `<div class="srow"><div><b>${label}</b><div class="note">${note}</div></div>${P[k] ? '<span class="up">✓ allowed</span>' : `<button class="btn sm" data-perm="${k}">Allow</button>`}</div>` : '';
      el.innerHTML = `<div class="card"><div class="kv">
        <div><div class="l">Stocks stored</div><div class="v">${c.stored || 0} / ${c.universe || 0}</div></div><div><div class="l">Up to date</div><div class="v">${c.current || 0}${c.lastDay ? ' · ' + esc(c.lastDay) : ''}</div></div>
        <div><div class="l">Storage used</div><div class="v">${mb(b.used)}${b.quota ? ` <span class="mu">of ${mb(b.quota)}</span>` : ''}</div></div><div><div class="l">Series (incl. indices)</div><div class="v">${c.series || 0}</div></div>
        <div><div class="l">Last scan</div><div class="v">${ago(s.lastScan)}</div></div><div><div class="l">Next scan</div><div class="v">${when(s.nextScan)}${s.nextKind ? ` <span class="mu">${esc(s.nextKind)}</span>` : ''}</div></div>
        <div><div class="l">Last training</div><div class="v">${ago(s.lastTrain)}</div></div><div><div class="l">This session</div><div class="v">${s.net.req} requests · ${s.net.mb} MB</div></div></div>
        <div class="lm-btns" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px"><button class="btn sm" id="lmSync">⟳ Sync now</button><button class="btn sm" id="lmScan">📡 Run scan now</button><button class="btn sm g" id="lmTrain">🧠 Train tonight / now</button>${s.running ? '<button class="btn sm g" id="lmStop" style="color:var(--dn)">■ Stop</button>' : ''}</div>
        <div class="note" style="margin-top:8px">${s.running ? '<span class="spin"></span> Working — you can leave the app; a notification shows progress.' : 'Automatic: pre-market 8:00, every 30 min in the session, after the close 15:45 (trading days), training at night while charging.'}</div></div>
      <h3>Jobs</h3><div class="card">${J.length ? J.map(([n, j]) => `<div class="srow"><div style="min-width:0"><b>${esc((JOBS.get(n) || {}).label || n)}</b><div class="note" style="white-space:normal">${j.running ? `<span class="spin"></span> ${Math.round((j.progress || 0) * 100)}% ${esc(j.text || '')}` : `${j.ok === false ? '<span class="dn">✗</span> ' : j.ok ? '<span class="up">✓</span> ' : ''}${esc(j.msg || '')}`}</div></div><div class="note" style="text-align:right;white-space:nowrap">${ago(j.lastRun)}${j.ms ? `<br>${Math.round(j.ms / 1000)} s` : ''}</div></div>`).join('') : '<div class="note">Nothing has run yet. Tap “Sync now”: the first download (about 2,600 stocks × 2 years) takes 10–20 minutes and ~150 MB of data — Wi-Fi recommended.</div>'}</div>
      <h3>Background</h3><div class="card">
        <div class="srow"><div><b>Local mode</b><div class="note">Fetch + scan on this phone on a schedule</div></div><input type="checkbox" class="tg" id="lmOn" ${enabled() ? 'checked' : ''}></div>
        ${permRow('notify', 'Notifications', 'Progress + scan results')}${permRow('exact', 'Exact alarms', 'Scans start on time (else Android may delay them ~10–15 min)')}${permRow('battery', 'Unrestricted battery', 'Needed for background scans on OnePlus / OxygenOS')}
        ${P ? '' : '<div class="note">Background scheduling works in the installed Android app. In a browser, jobs run only while this page is open.</div>'}
        <div class="note" style="margin-top:6px">Android limits: if you force-stop the app or swipe it away with “Unrestricted battery” off, scheduled scans pause until you open it again — the app then catches up at once.</div></div>
      <details class="card"><summary class="note">Log</summary><div class="note" style="white-space:normal">${(s.log || []).slice().reverse().map(([t, x]) => `${new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })} ${esc(x)}`).join('<br>') || '–'}</div></details>`;
      const on = (id, f) => { const e = document.querySelector(id); if (e) e.onclick = f; };
      on('#lmSync', () => { runSlot('premarket', { force: true, only: ['universe', 'scan'], reason: 'manual' }).catch(() => {}); toast('Syncing prices and scanning on this phone…'); setTimeout(draw, 300); });
      on('#lmScan', () => { runSlot(marketOpenIN() ? 'session' : 'postclose', { force: true, only: ['scan'], reason: 'manual' }).catch(() => {}); toast('Scanning on this phone…'); setTimeout(draw, 300); });
      on('#lmTrain', async () => { if (!(await charging())) toast('Not charging: training runs anyway now because you asked. It can take 20–30 min.'); runSlot('nightly', { force: true, reason: 'manual' }).catch(() => {}); setTimeout(draw, 300); });
      on('#lmStop', () => { stopReq = true; toast('Stopping after the current step…'); });
      const t = document.querySelector('#lmOn'); if (t) t.onchange = e => { store.set('localMode', e.target.checked); scheduleNative(); if (e.target.checked) catchUp('enabled'); };
      el.querySelectorAll('[data-perm]').forEach(bt => bt.onclick = async () => { await askPerms(bt.dataset.perm); setTimeout(draw, 800); });
    };
    listeners.add(throttle(draw, 1500)); draw();
  }
  const marketOpenIN = () => { try { return marketOpen('IN'); } catch (e) { const d = istDay(), hm = istHM(); return isTradingDay(d) && hm >= '09:15' && hm < '15:30'; } };
  function throttle(f, ms) { let t = 0, h = null; const g = () => { const now = Date.now(); if (now - t >= ms) { t = now; f(); } else if (!h) h = setTimeout(() => { h = null; t = Date.now(); f(); }, ms - (now - t)); }; g._f = f; return g; }

  // ======================================================================================================
  // 9. Boot: foreground app or headless background run
  // ======================================================================================================
  const until = (f, ms = 30000) => new Promise(res => { const t0 = Date.now(); (function w() { let v = false; try { v = f(); } catch (e) {} if (v || Date.now() - t0 > ms) res(!!v); else setTimeout(w, 100); })(); });
  async function boot() {
    try { await LDB.ready(); } catch (e) { return; }
    try { banCache = await LDB.getDoc('fo_ban'); } catch (e) {}
    await until(() => typeof S !== 'undefined' && S.nse);
    try { const U = await LDB.getDoc('universe'); if (U) { uniCache = U; applyUniverse(U); } } catch (e) {}
    await loadST();
    const bg = BG();
    if (bg) { // headless WebView started by an alarm: run the slot, then tell native we're done
      let kind = '', key = ''; try { kind = bg.kind(); key = bg.key ? bg.key() : ''; } catch (e) {}
      if (root.Learn && Learn.ready) await Promise.race([Learn.ready, sleep(8000)]);
      try { if (typeof regime === 'function') await regime('IN'); } catch (e) {}
      if (kind) await runSlot(kind, { key, reason: 'alarm', bg: true, deadline: Date.now() + (kind === 'nightly' ? 50 : 12) * 60e3 }).catch(() => {});
      else { await catchUp('bg'); try { bg.done(); } catch (e) {} }
      return;
    }
    bindNative(); scheduleNative();
    // ask once (installed app): notifications, exact alarms, unrestricted battery — needed for on-time background scans
    if (SK() && !store.get('lmAsked', false)) setTimeout(async () => {
      if (document.querySelector('.lock') || store.get('lmAsked', false)) return; store.set('lmAsked', true);
      const P = await perms(); if (!P || (P.notify && P.exact && P.battery)) return;
      if (confirm('DayTrader Desk now fetches prices and scans all NSE stocks on this phone (8:00 pre-market, every 30 min in the session, after the close).\n\nAllow notifications, exact alarms and unrestricted battery so these scans run on time in the background?')) await askPerms();
    }, 12000);
    window.addEventListener('online', () => catchUp('online'));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) catchUp('visible'); });
    setInterval(() => catchUp('timer'), 60e3); // while open: run each slot on time
    setTimeout(() => catchUp('open'), 6000);
  }

  root.Local = Object.assign({ ensureHistory, register, status, runSlot, catchUp, chart2y, universe, applyUniverse, isBanned, foBan, perms, askPerms, scheduleNative, onChange: f => { listeners.add(f); return () => listeners.delete(f); },
    stop: () => { stopReq = true; }, running: () => !!running, enabled, cardRow: rowHTML, vLocal, onWifi, nseFetch: nseFile, charging, net: { get, nseFile, parseCSV, csvObjects, yahoo, tick, pool, RL }, st: () => ST, syncOne, yOf, INDICES }, SCHED);
  root.vLocal = vLocal;
  if (typeof document !== 'undefined') { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else setTimeout(boot, 0); }
})(typeof window !== 'undefined' ? window : globalThis);
