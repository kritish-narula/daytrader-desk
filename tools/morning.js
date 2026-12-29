// Morning scan (GitHub Actions, every NSE trading day): re-prices and re-analyses EVERY NSE stock with the app's own engine,
// then publishes data/scan_in.json (all rows — the app loads them straight into its scanner lists) and data/morning.json
// (market mood, breadth, top picks per horizon, sells). Runs pre-open (≈08:30 IST, on yesterday's close) and after the open
// (≈09:50 IST, including today's first half hour). No broker credentials here: Yahoo daily data.
const fs = require('fs'), path = require('path');
const E = require('../www/engine.js'), P = require('../www/paper.js'), SC = require('../www/scancore.js');
// same learned model as the app (factor weights + re-measured setup stats), so list ratings match the stock page
try { E.setModel(JSON.parse(fs.readFileSync(path.join(__dirname, '../www/model.json'), 'utf8'))); } catch (e) { console.log('no model.json — base weights'); }
const OUT = path.join(__dirname, '../data'), CONC = +process.env.CONC || 12;
const ist = () => new Date(Date.now() + 5.5 * 3600e3), today = ist().toISOString().slice(0, 10), hm = ist().toISOString().slice(11, 16);

async function yahoo(sym, range = '2y') {
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d&includePrePost=false`;
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' } }); if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json(), x = j.chart.result[0], q = x.indicators.quote[0], D = { t: [], o: [], h: [], l: [], c: [], v: [], day: [] };
      (x.timestamp || []).forEach((t, i) => { if (q.close[i] == null || q.open[i] == null) return; D.t.push(t); D.o.push(q.open[i]); D.h.push(q.high[i]); D.l.push(q.low[i]); D.c.push(q.close[i]); D.v.push(q.volume[i] || 0); D.day.push(new Date((t + 19800) * 1000).toISOString().slice(0, 10)); });
      return { D, meta: x.meta };
    } catch (e) { if (a === 2) return null; await new Promise(r => setTimeout(r, 800 * (a + 1))); }
  }
}
async function pool(items, n, fn) { let i = 0; const out = []; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } })); return out; }

(async () => {
  if (!P.isTradingDay(today) && !process.env.FORCE) { console.log(today, 'is not an NSE trading day — skipping'); return; }
  let nse = null; try { nse = JSON.parse(fs.readFileSync(path.join(__dirname, '../www/nse.json'), 'utf8')); } catch (e) {}
  const eq = nse && nse.eq && nse.eq.length > 500 ? nse.eq : null;
  if (!eq) { console.log('NSE equity list unavailable — keeping the last morning scan'); process.exitCode = 0; return; }
  const fo = new Set(Object.keys(nse.fo || {})), cat = nse.cat || {};
  const idx = await yahoo('^NSEI'); if (!idx) throw new Error('Nifty data unavailable');
  const session = hm >= '09:15' && hm < '15:30', liveOf = D => session && D.day[D.day.length - 1] === today; // forming candle → score the last completed bar (same rule as the app)
  E.CTX.idx = idx.D; // Nifty bars: candle 'market up/down' context, same as the phone
  const iq = E.quick(idx.D, { tick: 0.05, live: liveOf(idx.D) }), regime = E.rating(iq).signal;
  const phase = hm < '09:15' ? 'pre-open' : 'after open';
  console.log(`Morning scan ${today} ${hm} IST (${phase}) · ${eq.length} NSE stocks · Nifty regime ${regime}`);

  let ok = 0, fail = 0;
  const rows = (await pool(eq, CONC, async ([sym]) => {
    const y = await yahoo(sym + '.NS'); if (!y || y.D.c.length < 60) { fail++; return null; }
    const D = y.D, n = D.c.length - 1;
    const r = SC.row(sym, D, { canShort: fo.has(sym), price: y.meta.regularMarketPrice || D.c[n], live: liveOf(D), regime, nifChg: iq.chg, frac: SC.frac(hm), idxD: idx.D, rf: 6 });
    if (!r) { fail++; return null; }
    ok++; return r;
  })).filter(Boolean);
  console.log(`analysed ${ok} · failed ${fail}`);
  if (ok < eq.length * 0.4) { console.log('Too many failures — keeping the last morning scan'); return; }

  // ---------- summary (shared with the phone: www/scancore.js) ----------
  const lastDay = idx.D.day[idx.D.day.length - 1];
  const morning = SC.summary(rows, { regime, iq, cat, fo, today, hm, lastDay, src: 'ci' }), at = morning.generatedAt, { mood, breadth, top } = morning, up = breadth.adv, dn = breadth.dec;
  morning.phase = phase; // CI keeps its two phases (pre-open / after open)
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'morning.json'), JSON.stringify(morning));
  // compact: 2-decimal numbers, no empty arrays (keeps the daily download small for phones)
  const rep = SC.rep;
  fs.writeFileSync(path.join(OUT, 'scan_in.json'), JSON.stringify({ date: today, time: hm, phase, generatedAt: at, dataDay: lastDay, regime, rows }, rep));
  console.log(`mood ${mood} · breadth ${up}↑ ${dn}↓ · above 50-DMA ${breadth.a50}% · top: ${top.slice(0, 5).map(x => x.sym + ' ' + x.rating).join(', ')}`);
  console.log(`scan_in.json ${(fs.statSync(path.join(OUT, 'scan_in.json')).size / 1024).toFixed(0)} KB`);
})().catch(e => { console.error(e); process.exitCode = 1; });
