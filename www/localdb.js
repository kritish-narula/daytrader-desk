/* LDB — the phone's local market database (IndexedDB 'dtd-local'). Works on window, inside Web Workers (importScripts) and in
   Node tests (with fake-indexeddb). Contract: LOCAL_MODE.md · Contract 1.
   Bars are stored per symbol + timeframe as typed arrays, chosen per record so storage is LOSSLESS:
     t  Uint32Array (unix seconds)          o,h,l,c  Float32Array when every value is exactly a float32 (Yahoo sends float32
     v  Uint32Array when all are integers < 2^32, else Float64Array          prices), else Float64Array
   → ~24 bytes per daily bar for Yahoo data (2,600 NSE stocks × 2 y + Nifty 500 × 5 y ≈ 40 MB). Reads return PLAIN arrays (the
   engine and MS.basis push into them); pass {typed:true} for zero-copy typed arrays. `day` (YYYY-MM-DD in the exchange time zone)
   is rebuilt on read: fixed +05:30 for Indian symbols, Intl for others (meta.tz). Special series (e.g. 'DELIV:RELIANCE') use the
   same layout. A small 'idx' store keeps {sym, tf, n, first, last, at, years} so listBars() never touches the big arrays. */
(function (root) {
  'use strict';
  const DB = 'dtd-local', VER = 1;
  const IDB = () => (typeof indexedDB !== 'undefined' ? indexedDB : root && root.indexedDB);
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const f = IDB(); if (!f) return rej(new Error('IndexedDB not available'));
      const r = f.open(DB, VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('bars')) d.createObjectStore('bars', { keyPath: 'k' });
        if (!d.objectStoreNames.contains('idx')) d.createObjectStore('idx', { keyPath: 'k' });
        if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'name' });
      };
      r.onsuccess = () => { const d = r.result; d.onversionchange = () => { try { d.close(); } catch (e) {} dbp = null; }; res(d); };
      r.onerror = () => { dbp = null; rej(r.error || new Error('IndexedDB open failed')); };
      r.onblocked = () => {};
    });
    return dbp;
  }
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const done = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('transaction aborted')); });
  const key = (sym, tf) => (tf || '1d') + '|' + sym;

  // ---------- encoding ----------
  const isF32 = a => { for (let i = 0; i < a.length; i++) { const x = a[i]; if (Math.fround(x) !== x) return false; } return true; };
  const isU32 = a => { for (let i = 0; i < a.length; i++) { const x = a[i]; if (!(x >= 0 && x <= 4294967295 && Math.floor(x) === x)) return false; } return true; };
  function encode(sym, tf, D, meta, extra) {
    const n = D.t.length, num = (a, i) => { const x = +a[i]; return isFinite(x) ? x : 0; };
    const t = new Uint32Array(n), P = { o: [], h: [], l: [], c: [] }, v = new Array(n);
    for (let i = 0; i < n; i++) { t[i] = Math.round(+D.t[i]); for (const k of 'ohlc') P[k].push(num(D[k], i)); v[i] = D.v ? num(D.v, i) : 0; }
    const f32 = isF32(P.o) && isF32(P.h) && isF32(P.l) && isF32(P.c), A = f32 ? Float32Array : Float64Array;
    const rec = { k: key(sym, tf), sym, tf: tf || '1d', n, t, o: A.from(P.o), h: A.from(P.h), l: A.from(P.l), c: A.from(P.c), v: isU32(v) ? Uint32Array.from(v) : Float64Array.from(v), meta: meta || null, at: Date.now() };
    if (extra) Object.assign(rec, extra);
    return rec;
  }
  const fmtCache = {};
  function dayOf(t, sym, tz) {
    if (!tz && (/\.(NS|BO)$/.test(sym) || /^\^(NSE|CNX|BSE|INDIAVIX|NIFTY)/.test(sym) || /^(DELIV|OI|FO):/.test(sym) || !/[.^=]/.test(sym))) tz = 'Asia/Kolkata';
    if (!tz || tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return new Date((t + 19800) * 1000).toISOString().slice(0, 10);
    const f = fmtCache[tz] || (fmtCache[tz] = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }));
    return f.format(new Date(t * 1000));
  }
  function decode(rec, o = {}) {
    if (!rec) return null;
    let s = 0; const n = rec.n;
    if (o.since != null) { while (s < n && rec.t[s] < o.since) s++; }
    if (o.last != null) s = Math.max(s, n - o.last);
    const pick = a => (o.typed ? a.subarray(s) : Array.from(a.subarray ? a.subarray(s) : a.slice(s)));
    const D = { t: pick(rec.t), o: pick(rec.o), h: pick(rec.h), l: pick(rec.l), c: pick(rec.c), v: pick(rec.v) };
    if (o.day !== false) { const tz = rec.meta && rec.meta.tz, d = new Array(D.t.length); for (let i = 0; i < D.t.length; i++) d[i] = dayOf(D.t[i], rec.sym, tz); D.day = d; }
    return D;
  }
  // merge two bar sets by timestamp; incoming wins; a bar on the same exchange day as an incoming bar is replaced (today's forming
  // candle comes with a new timestamp on every refresh)
  function mergeD(A, B, sym, tz, tf) {
    if (!A || !A.t) A = { t: [] };
    if (!B || !B.t || !B.t.length) return A;
    const m = new Map(), dk = t => dayOf(+t, sym, tz);
    const isDaily = !tf || /^\d*(d|wk|mo)$/.test(tf);
    const kOf = t => (isDaily ? dk(t) : String(Math.round(+t)));
    for (const X of [A, B]) for (let i = 0; i < X.t.length; i++) m.set(kOf(X.t[i]), [+X.t[i], +X.o[i], +X.h[i], +X.l[i], +X.c[i], X.v ? +X.v[i] : 0]);
    const rows = [...m.values()].sort((a, b) => a[0] - b[0]), D = { t: [], o: [], h: [], l: [], c: [], v: [] };
    for (const r of rows) { D.t.push(r[0]); D.o.push(r[1]); D.h.push(r[2]); D.l.push(r[3]); D.c.push(r[4]); D.v.push(r[5]); }
    return D;
  }

  // ---------- API ----------
  const LDB = {
    name: DB,
    ready: () => open().then(() => true),
    async getBars(sym, tf = '1d', o) {
      const d = await open(); const rec = await req(d.transaction('bars').objectStore('bars').get(key(sym, tf)));
      return rec ? decode(rec, o || {}) : null;
    },
    async getInfo(sym, tf = '1d') { // provider meta (price, time, tz) + fetch time, without decoding the bars
      const d = await open(), rec = await req(d.transaction('bars').objectStore('bars').get(key(sym, tf)));
      return rec ? { meta: rec.meta, at: rec.at, years: rec.years || 0, n: rec.n } : null;
    },
    async getMeta(sym, tf = '1d') { const d = await open(); return (await req(d.transaction('idx').objectStore('idx').get(key(sym, tf)))) || null; },
    async putBars(sym, D, tf = '1d', meta, extra) {
      const d = await open(), tx = d.transaction(['bars', 'idx'], 'readwrite'), rec = encode(sym, tf, D, meta, extra);
      tx.objectStore('bars').put(rec); tx.objectStore('idx').put(idxOf(rec)); await done(tx); return rec.n;
    },
    async mergeBars(sym, D, tf = '1d', meta, extra) {
      const d = await open(), tx = d.transaction(['bars', 'idx'], 'readwrite'), bs = tx.objectStore('bars');
      const old = await req(bs.get(key(sym, tf))), tz = (meta && meta.tz) || (old && old.meta && old.meta.tz);
      const M = mergeD(old ? decode(old, { day: false }) : null, D, sym, tz, tf);
      const rec = encode(sym, tf, M, meta || (old && old.meta) || null, Object.assign({}, old ? { years: old.years, full: old.full } : {}, extra || {}));
      bs.put(rec); tx.objectStore('idx').put(idxOf(rec)); await done(tx); return rec.n;
    },
    async touch(sym, tf = '1d', extra) { // mark "checked now" without changing bars (e.g. no new bar on a holiday)
      const d = await open(), tx = d.transaction(['bars', 'idx'], 'readwrite'), bs = tx.objectStore('bars'), rec = await req(bs.get(key(sym, tf)));
      if (rec) { rec.at = Date.now(); if (extra) Object.assign(rec, extra); bs.put(rec); tx.objectStore('idx').put(idxOf(rec)); }
      await done(tx);
    },
    async delBars(sym, tf = '1d') { const d = await open(), tx = d.transaction(['bars', 'idx'], 'readwrite'); tx.objectStore('bars').delete(key(sym, tf)); tx.objectStore('idx').delete(key(sym, tf)); await done(tx); },
    async listBars(tf = '1d', prefix) {
      const d = await open(), all = await req(d.transaction('idx').objectStore('idx').getAll());
      return all.filter(x => x.tf === (tf || '1d') && (!prefix || x.sym.startsWith(prefix))).map(x => ({ sym: x.sym, n: x.n, first: x.first, last: x.last, at: x.at, years: x.years || 0, full: x.full || 0, price: x.price, turnover: x.turnover }));
    },
    async getDoc(name) { const d = await open(), r = await req(d.transaction('docs').objectStore('docs').get(name)); return r ? r.v : null; },
    async getDocAt(name) { const d = await open(), r = await req(d.transaction('docs').objectStore('docs').get(name)); return r ? r.at : 0; },
    async putDoc(name, v) { const d = await open(), tx = d.transaction('docs', 'readwrite'); tx.objectStore('docs').put({ name, v, at: Date.now() }); await done(tx); return true; },
    async delDoc(name) { const d = await open(), tx = d.transaction('docs', 'readwrite'); tx.objectStore('docs').delete(name); await done(tx); },
    async listDocs() { const d = await open(), ks = await req(d.transaction('docs').objectStore('docs').getAllKeys()); return ks; },
    async bytes() {
      let used = null, quota = null;
      try { if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); used = e.usage; quota = e.quota; } } catch (e) {}
      if (used == null) { // rough count (tests / old WebViews): typed-array bytes + JSON size of docs
        const d = await open(); used = 0;
        for (const r of await req(d.transaction('bars').objectStore('bars').getAll())) used += ['t', 'o', 'h', 'l', 'c', 'v'].reduce((a, k) => a + (r[k] ? r[k].byteLength : 0), 0) + 200;
        for (const r of await req(d.transaction('docs').objectStore('docs').getAll())) { try { used += JSON.stringify(r.v).length; } catch (e) {} }
      }
      return { used, quota };
    },
    async clear() { const d = await open(), tx = d.transaction(['bars', 'idx', 'docs'], 'readwrite'); for (const s of ['bars', 'idx', 'docs']) tx.objectStore(s).clear(); await done(tx); },
    close() { if (dbp) dbp.then(d => d.close()).catch(() => {}); dbp = null; },
    // helpers shared with local.js / tests
    _merge: mergeD, _encode: encode, _decode: decode, dayOf,
  };
  function idxOf(rec) {
    const n = rec.n, last = n ? rec.t[n - 1] : null;
    let tv = null; if (n >= 20) { let s = 0; for (let i = n - 20; i < n; i++) s += rec.c[i] * rec.v[i]; tv = s / 20; }
    return { k: rec.k, sym: rec.sym, tf: rec.tf, n, first: n ? rec.t[0] : null, last, at: rec.at, years: rec.years || 0, full: rec.full || 0, price: n ? rec.c[n - 1] : null, turnover: tv };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = LDB;
  root.LDB = LDB;
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
