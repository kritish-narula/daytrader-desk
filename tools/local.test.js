// Local mode tests: LDB storage (IndexedDB via fake-indexeddb), scheduler slots (IST, weekends, NSE holidays), incremental history
// sync (Yahoo mock: first full download, then range=5d merges, split re-download, 404s), NSE files (delivery %, F&O ban),
// and the shared cores (scan row/summary, flows, paper) used by both the phone and the Node CLIs. Run: node tools/local.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0, skip = 0;
const T = async (name, fn) => { try { await fn(); pass++; console.log('ok   ', name); } catch (e) { fail++; console.log('FAIL ', name, '\n     ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e); } };
let fidb = null;
for (const p of ['fake-indexeddb/auto', '/tmp/fidb/node_modules/fake-indexeddb/auto']) { try { require(p); fidb = p; break; } catch (e) {} }

const SCH = require('../www/local.js');
const ist = (day, hm) => Date.parse(`${day}T${hm}:00+05:30`);

(async () => {
  // ---------------------------------------------------------------- scheduler (pure)
  await T('holidays: 2026 + 2027 NSE weekday holidays; weekends closed', () => {
    assert.ok(!SCH.isTradingDay('2027-01-26')); assert.ok(!SCH.isTradingDay('2026-12-25')); assert.ok(!SCH.isTradingDay('2027-10-29'));
    assert.ok(!SCH.isTradingDay('2027-01-02')); assert.ok(SCH.isTradingDay('2026-12-29')); assert.ok(SCH.isTradingDay('2027-01-25'));
  });
  await T('slots: trading day has nightly + premarket + 14 session + postclose (IST times)', () => {
    const s = SCH.slotsOf('2026-12-29');
    assert.strictEqual(s.filter(x => x.kind === 'session').length, 14);
    assert.deepStrictEqual(s.filter(x => x.kind !== 'session').map(x => x.kind + ' ' + x.hm), ['nightly 01:30', 'premarket 08:00', 'postclose 15:45']);
    assert.strictEqual(new Date(s.find(x => x.kind === 'premarket').at).toISOString(), '2026-12-29T02:30:00.000Z'); // 08:00 IST
  });
  await T('slots: weekend / holiday → nightly only', () => {
    assert.deepStrictEqual(SCH.slotsOf('2027-01-02').map(x => x.kind), ['nightly']);
    assert.deepStrictEqual(SCH.slotsOf('2027-01-26').map(x => x.kind), ['nightly']);
  });
  await T('upcoming: Friday evening → next scan is Monday 08:00 (skips the weekend)', () => {
    const u = SCH.upcoming(ist('2027-01-01', '16:00'), 5).filter(x => x.kind !== 'nightly');
    assert.strictEqual(u[0].key, '2027-01-04|premarket|08:00');
  });
  await T('upcoming: skips Republic Day 2027 (Tue) and resumes Wednesday', () => {
    const u = SCH.upcoming(ist('2027-01-25', '16:00'), 5).filter(x => x.kind !== 'nightly');
    assert.strictEqual(u[0].key, '2027-01-27|premarket|08:00');
  });
  await T('due: 10:25 on a trading day → the 10:20 session slot only (older session slots are not replayed)', () => {
    const d = SCH.due(ist('2026-12-29', '10:25'), {});
    assert.deepStrictEqual(d.map(x => x.key), ['2026-12-29|session|10:20']);
  });
  await T('due: 08:30 → yesterday\'s missed postclose first, then premarket', () => {
    const d = SCH.due(ist('2026-12-29', '08:30'), {});
    assert.deepStrictEqual(d.map(x => x.key), ['2026-12-28|postclose|15:45', '2026-12-29|premarket|08:00']);
    assert.deepStrictEqual(SCH.due(ist('2026-12-29', '08:30'), { '2026-12-28|postclose|15:45': 1 }).map(x => x.key), ['2026-12-29|premarket|08:00']);
  });
  await T('due: 16:10 → today\'s postclose; done slot is not repeated', () => {
    assert.deepStrictEqual(SCH.due(ist('2026-12-29', '16:10'), {}).map(x => x.key), ['2026-12-29|postclose|15:45']);
    assert.deepStrictEqual(SCH.due(ist('2026-12-29', '16:10'), { '2026-12-29|postclose|15:45': 1 }), []);
  });
  await T('due: Saturday noon → Friday\'s postclose; 02:00 → nightly', () => {
    assert.deepStrictEqual(SCH.due(ist('2027-01-02', '12:00'), {}).map(x => x.key), ['2027-01-01|postclose|15:45']);
    assert.ok(SCH.due(ist('2027-01-02', '02:00'), {}).some(x => x.key === '2027-01-02|nightly|01:30'));
  });
  await T('due: holiday morning (26-Jan-2027) → the 25-Jan postclose, no premarket', () => {
    assert.deepStrictEqual(SCH.due(ist('2027-01-26', '09:00'), {}).map(x => x.key), ['2027-01-25|postclose|15:45']);
  });
  await T('weeklyDue: Sat/Sun nights after 5 days; any night after 8 days', () => {
    const sat = ist('2027-01-02', '02:00'), wed = ist('2026-12-30', '02:00');
    assert.ok(SCH.weeklyDue(sat - 6 * 864e5, sat)); assert.ok(!SCH.weeklyDue(sat - 3 * 864e5, sat));
    assert.ok(!SCH.weeklyDue(wed - 6 * 864e5, wed)); assert.ok(SCH.weeklyDue(wed - 9 * 864e5, wed)); assert.ok(SCH.weeklyDue(0, wed));
  });
  await T('rangeFor: gap → smallest Yahoo range that covers it', () => {
    const now = ist('2026-12-29', '10:00'), s = d => now / 1000 - d * 86400;
    assert.strictEqual(SCH.rangeFor(s(1), now), '5d'); assert.strictEqual(SCH.rangeFor(s(10), now), '1mo'); assert.strictEqual(SCH.rangeFor(s(60), now), '3mo');
    assert.strictEqual(SCH.rangeFor(s(200), now), '1y'); assert.strictEqual(SCH.rangeFor(s(500), now, 2), '2y'); assert.strictEqual(SCH.rangeFor(null, now, 5), '5y');
  });
  await T('complete(): last session bar fetched after 18:00 IST counts as final; same evening 16:00 does not', () => {
    const lastBar = Math.round(ist('2026-12-29', '09:15') / 1000);
    assert.ok(SCH.complete({ last: lastBar, at: ist('2026-12-29', '18:30') }, ist('2026-12-30', '07:00')));
    assert.ok(!SCH.complete({ last: lastBar, at: ist('2026-12-29', '16:00') }, ist('2026-12-30', '07:00')));
    assert.ok(!SCH.complete({ last: lastBar, at: ist('2026-12-29', '18:30') }, ist('2026-12-30', '16:00'))); // today's session finished → needs today's bar
  });
  await T('mismatch(): a 1:2 split in the overlap is detected; tiny revisions are not', () => {
    const t = [1, 2, 3, 4].map(k => Math.round(ist('2026-12-2' + k, '09:15') / 1000));
    const old = { t, c: [100, 101, 102, 103] };
    assert.ok(SCH.mismatch(old, { t, c: [50, 50.5, 51, 51.5] }, 'X.NS', '2026-12-30'));
    assert.ok(!SCH.mismatch(old, { t, c: [100.2, 101, 102.1, 103] }, 'X.NS', '2026-12-30'));
  });

  // ---------------------------------------------------------------- LDB
  if (!fidb) { skip++; console.log('SKIP  LDB + sync tests (npm i fake-indexeddb --no-save)'); }
  else {
    const LDB = require('../www/localdb.js');
    await T('LDB: lossless round trip (float32 Yahoo prices → Float32 storage; other values → Float64)', async () => {
      const D = { t: [1700000000, 1700086400], o: [Math.fround(101.15), Math.fround(102.2)], h: [Math.fround(103.05), Math.fround(104)], l: [Math.fround(99.5), Math.fround(100.1)], c: [Math.fround(102.4), Math.fround(103.3)], v: [123456, 4294967296] };
      await LDB.putBars('A.NS', D, '1d', { tz: 'Asia/Kolkata', regularMarketPrice: 103.3 });
      const G = await LDB.getBars('A.NS'); assert.deepStrictEqual(G.c, D.c); assert.deepStrictEqual(G.v, D.v); assert.deepStrictEqual(G.day, ['2023-11-15', '2023-11-16']);
      assert.ok(Array.isArray(G.c), 'plain arrays by default');
      const D2 = Object.assign({}, D, { c: [102.4, 103.3] }); await LDB.putBars('B.NS', D2); assert.deepStrictEqual((await LDB.getBars('B.NS')).c, [102.4, 103.3]);
      const ty = await LDB.getBars('A.NS', '1d', { typed: true }); assert.ok(ty.c instanceof Float32Array && ty.v instanceof Float64Array);
      assert.strictEqual((await LDB.getInfo('A.NS')).meta.regularMarketPrice, 103.3);
    });
    await T('LDB: mergeBars appends, de-duplicates by exchange day (forming candle re-written), stays sorted', async () => {
      const day = k => Math.round(ist('2026-12-' + String(20 + k).padStart(2, '0'), '09:15') / 1000), mk = (ks, base) => ({ t: ks.map(day), o: ks.map(k => base + k), h: ks.map(k => base + k + 1), l: ks.map(k => base + k - 1), c: ks.map(k => base + k), v: ks.map(() => 10) });
      await LDB.putBars('M.NS', mk([1, 2, 3, 4], 100));
      const forming = mk([4, 5], 200); forming.t[1] += 3 * 3600; // today's candle with an intraday timestamp
      await LDB.mergeBars('M.NS', forming); let G = await LDB.getBars('M.NS');
      assert.deepStrictEqual(G.c, [101, 102, 103, 204, 205]);
      const later = mk([5], 300); later.t[0] += 5 * 3600; await LDB.mergeBars('M.NS', later); G = await LDB.getBars('M.NS');
      assert.deepStrictEqual(G.c, [101, 102, 103, 204, 305]); assert.strictEqual(G.t.length, 5);
      assert.deepStrictEqual(G.day.slice(-2), ['2026-12-24', '2026-12-25']);
      const L = (await LDB.listBars('1d')).find(x => x.sym === 'M.NS'); assert.strictEqual(L.n, 5); assert.strictEqual(L.last, G.t[4]);
      assert.deepStrictEqual((await LDB.getBars('M.NS', '1d', { last: 2 })).c, [204, 305]);
    });
    await T('LDB: docs, special series (DELIV:SYM), bytes()', async () => {
      await LDB.putDoc('scan_in', { rows: [{ sym: 'X' }], generatedAt: 'g' }); assert.strictEqual((await LDB.getDoc('scan_in')).generatedAt, 'g');
      assert.strictEqual(await LDB.getDoc('nope'), null);
      await LDB.mergeBars('DELIV:RELIANCE', { t: [1767000000], o: [55.5], h: [55.5], l: [55.5], c: [55.5], v: [1200000] }); assert.deepStrictEqual((await LDB.getBars('DELIV:RELIANCE')).c, [55.5]);
      const b = await LDB.bytes(); assert.ok(b.used > 0);
    });
    await T('LDB: size of 2,600 × 2 y bars ≈ 24 bytes/bar (Yahoo float32 prices)', async () => {
      const { bars } = require('./fakenet.js'), B = bars('SIZE', Date.parse('2026-12-29T12:00:00Z'), 731), rec = LDB._encode('SIZE.NS', '1d', B, null);
      const per = ['t', 'o', 'h', 'l', 'c', 'v'].reduce((a, k) => a + rec[k].byteLength, 0) / rec.n;
      assert.ok(per <= 24.01, 'bytes/bar ' + per); console.log('      bytes/bar', per, '→ 2,600 × 500 bars + 500 × 750 extra ≈', Math.round(per * (2600 * 500 + 500 * 750) / 1048576), 'MB');
    });

    // ---------------------------------------------------------------- Local.ensureHistory in a browser-like sandbox (mock Yahoo)
    const FN = require('./fakenet.js'), mk = () => {
      const urls = [], ctx = { console, setTimeout, clearTimeout, setInterval, clearInterval, MessageChannel, Promise, Date, Math, JSON, Intl, URL, Map, Set,
        Float32Array, Float64Array, Uint32Array, Array, Object, String, Number, Error, encodeURIComponent, decodeURIComponent, isFinite, performance };
      ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx; ctx.LDB = LDB; ctx.indexedDB = globalThis.indexedDB;
      ctx.ScanCore = require('../www/scancore.js');
      ctx.store = { get: (k, d) => d, set() {} };
      ctx.fetch = async (u, o) => { urls.push(String(u)); if (ctx.failNext && ctx.failNext-- > 0) return { ok: false, status: 429, text: async () => 'rate limited' }; if (ctx.split && /SPLIT/.test(u) && /range=5d/.test(u)) { const r = await FN.fakeFetch(u, o), j = await r.json(); const q = j.chart.result[0].indicators.quote[0]; for (const k of ['open', 'high', 'low', 'close']) q[k] = q[k].map(x => x / 2); return { ok: true, status: 200, text: async () => JSON.stringify(j) }; } return FN.fakeFetch(u, o); };
      vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(ROOT, 'www/local.js'), 'utf8'), ctx, { filename: 'local.js' });
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'www/localscan.js'), 'utf8'), ctx, { filename: 'localscan.js' });
      return { L: ctx.Local, urls, ctx };
    };
    await T('ensureHistory: first run = full 2y download per symbol; second run (fresh) = no requests; stale → range=5d merge', async () => {
      const { L, urls } = mk(), syms = ['STK001.NS', 'STK002.NS', 'STK003.NS', '^NSEI'];
      let st = await L.ensureHistory(syms, { years: 2 }); assert.strictEqual(st.full, 4, JSON.stringify(st)); assert.ok(urls.every(u => /range=2y/.test(u)));
      const n1 = (await LDB.getBars('STK001.NS')).c.length; assert.ok(n1 > 400, 'bars ' + n1);
      urls.length = 0; st = await L.ensureHistory(syms, { years: 2, maxAge: 60e3 }); assert.strictEqual(st.fresh, 4); assert.strictEqual(urls.length, 0);
      st = await L.ensureHistory(syms, { years: 2, maxAge: 0 }); assert.strictEqual(st.merged, 4, JSON.stringify(st)); assert.ok(urls.every(u => /range=5d/.test(u)), urls.join());
      assert.strictEqual((await LDB.getBars('STK001.NS')).c.length, n1, 'no duplicate bars after a 5d merge');
    });
    await T('ensureHistory: years 5 upgrades a 2-year series with one 5y download', async () => {
      const { L, urls } = mk(); const st = await L.ensureHistory(['STK001.NS'], { years: 5 }); assert.strictEqual(st.full, 1); assert.ok(/range=5y/.test(urls[0]));
      assert.ok((await LDB.getBars('STK001.NS')).c.length > 1200); assert.strictEqual((await LDB.getMeta('STK001.NS')).years, 5);
    });
    await T('ensureHistory: split in the new data → full re-download (no mixed-scale history)', async () => {
      const { L, urls, ctx } = mk(); await L.ensureHistory(['SPLIT1.NS'], { years: 2 }); ctx.split = true; urls.length = 0;
      const st = await L.ensureHistory(['SPLIT1.NS'], { years: 2, maxAge: 0 }); assert.strictEqual(st.refetch, 1, JSON.stringify(st)); assert.ok(urls.some(u => /range=2y/.test(u)));
    });
    await T('ensureHistory: 429 → backoff and retry succeeds; unknown symbol (404) is recorded, not retried forever', async () => {
      const { L, ctx, urls } = mk(); ctx.failNext = 2; const st = await L.ensureHistory(['STK010.NS'], { years: 2 }); assert.strictEqual(st.full, 1, JSON.stringify(st)); assert.strictEqual(urls.length, 3);
      urls.length = 0; const s2 = await L.ensureHistory(['NOPE1.NS'], { years: 2 }); assert.strictEqual(s2.none, 1); assert.strictEqual(urls.length, 1);
    });
    await T('universe refresh from NSE files (equity list, F&O lots, cap buckets, Nifty 500/200) → doc universe', async () => {
      const { L } = mk(); const U = await L.universe(true); assert.strictEqual(U.nse.length, 520); assert.strictEqual(U.fo.length, 120); assert.strictEqual(U.idx.NIFTY, 75); assert.strictEqual(U.fno.NIFTY, 75); assert.ok(U.fno.STK000 > 0);
      assert.strictEqual(JSON.stringify(U.cat.STK000), JSON.stringify(['L', 'Financial Services'])); assert.strictEqual(U.n500.length, 500); assert.strictEqual(U.n200.length, 200);
      assert.strictEqual((await LDB.getDoc('universe')).nse.length, 520);
    });
    await T('delivery %: sec_bhavdata_full parsed and stored as DELIV:<SYM> series (newest sessions first, resumable state)', async () => {
      const { ctx } = mk(), LS = ctx.LocalScan, { csvFor } = FN;
      const rows = LS.parseBhav(csvFor('https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_29122026.csv'));
      assert.strictEqual(rows.length, 60); assert.ok(rows[0].sym === 'STK000' && rows[0].p > 0 && rows[0].q > 0);
      const msg = await LS.delivJob({ kind: 'premarket', progress() {}, log() {}, shouldStop: () => false });
      assert.ok(/5 new sessions/.test(msg), msg);
      const D = await LDB.getBars('DELIV:STK000'); assert.strictEqual(D.c.length, 5); assert.ok(D.c.every(x => x > 0 && x <= 100));
      const st = await LDB.getDoc('deliv_state'); assert.strictEqual(st.have.length, 5);
      const x = await LS.delivery('STK000'); assert.ok(x && x.pct === D.c[4] && x.avg20 > 0);
    });
    await T('F&O ban list → doc fo_ban + isBanned()', async () => {
      const { L } = mk(); const b = await L.foBan(); assert.strictEqual(b.date, '2026-12-30'); assert.strictEqual(JSON.stringify(b.syms), '["STK007","STK011"]');
      assert.strictEqual(typeof L.isBanned('STK007'), 'boolean'); assert.ok(!L.isBanned('STK001'));
      assert.strictEqual(JSON.stringify((await LDB.getDoc('fo_ban')).syms), '["STK007","STK011"]');
    });
  }

  // ---------------------------------------------------------------- shared cores
  await T('ScanCore.window2y keeps only the last 730 days (canonical scoring window)', () => {
    const SC = require('../www/scancore.js'), { bars } = require('./fakenet.js'), now = Date.parse('2026-12-29T12:00:00Z'), B = bars('W', now, 1827);
    B.day = B.t.map(t => new Date((t + 19800) * 1000).toISOString().slice(0, 10)); const W = SC.window2y(B, now / 1000);
    assert.ok(W.t[0] >= now / 1000 - 730 * 86400 && W.t.length < B.t.length && W.day.length === W.t.length && W.c[W.c.length - 1] === B.c[B.c.length - 1]);
  });
  await T('CLIs run end-to-end on the fake network (morning, flows, paper) and use the shared cores', () => {
    const cp = require('child_process'), tmp = fs.mkdtempSync('/tmp/dtd-cli-'), env = Object.assign({}, process.env, { FAKENET_NOW: '2026-12-29T12:00:00Z', FLOWS_NOW: '2026-12-29T12:00:00Z' });
    const r = cp.spawnSync('node', ['-r', path.join(__dirname, 'fakenet.js'), path.join(__dirname, 'paper.js'), '--limit', '15', '--out', tmp], { env, encoding: 'utf8', timeout: 300000 });
    assert.strictEqual(r.status, 0, r.stderr.slice(-500)); const P = JSON.parse(fs.readFileSync(path.join(tmp, 'paper.json'), 'utf8')); assert.ok(P.v === 1 && P.strategies.length > 5);
    for (const f of ['morning.js', 'flows.js', 'paper.js']) assert.ok(/www\/(scancore|flowscore|papercore)\.js/.test(fs.readFileSync(path.join(__dirname, f), 'utf8')), f + ' uses the shared core');
  });

  console.log(`\n${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ''}`);
  process.exit(fail ? 1 : 0); // fake-indexeddb keeps timers alive
})();
