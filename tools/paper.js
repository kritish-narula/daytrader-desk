#!/usr/bin/env node
/* Paper-trading league runner (GitHub Actions, after the NSE close). No broker credentials: Yahoo daily bars + NSE public files.
   node tools/paper.js                 daily run: catch up every session since the last run (first run = backfill 120)
   node tools/paper.js --backfill 120  replay the last 120 sessions walk-forward (no look-ahead), labelled "backfilled"
   Options: --out <dir> (default data/), --limit <n> (first n stocks, for tests), --until <YYYY-MM-DD> (stop at that session, for tests)
   Writes data/paper.json (app view), data/paper_history.json (daily equity per strategy), data/paper_state.json (full state). */
'use strict';
const fs = require('fs'), path = require('path');
const E = require('../www/engine.js'), P = require('../www/paper.js');
const { TRAIN, TEST } = require('./universe.js');

const args = process.argv.slice(2), arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const BACKFILL = args.includes('--backfill') ? +arg('--backfill', 120) || 120 : 0;
const OUT = path.resolve(arg('--out', path.join(__dirname, '..', 'data')));
const LIMIT = +arg('--limit', 0) || 0;
const UNTIL = arg('--until', null); // testing: pretend the last session is this date
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124 Safari/537.36', Accept: '*/*', Referer: 'https://www.nseindia.com/' };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- data ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function yahoo(ysym, range = '2y', interval = '1d') {
  let err;
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ysym)}?range=${range}&interval=${interval}&includePrePost=false`, { headers: { 'User-Agent': UA['User-Agent'] } });
      const j = await r.json(), R = j.chart.result[0], q = R.indicators.quote[0];
      const D = { t: [], o: [], h: [], l: [], c: [], v: [], day: [] };
      R.timestamp.forEach((t, i) => {
        if ([q.open[i], q.high[i], q.low[i], q.close[i]].some(x => x == null || !(x > 0))) return;
        const day = new Date((t + 19800) * 1000).toISOString().slice(0, 10); // IST date
        if (D.day.length && D.day[D.day.length - 1] === day) { const n = D.c.length - 1; D.h[n] = Math.max(D.h[n], q.high[i]); D.l[n] = Math.min(D.l[n], q.low[i]); D.c[n] = q.close[i]; D.v[n] += q.volume[i] || 0; return; }
        D.t.push(t); D.o.push(q.open[i]); D.h.push(q.high[i]); D.l.push(q.low[i]); D.c.push(q.close[i]); D.v.push(q.volume[i] || 0); D.day.push(day);
      });
      if (D.c.length < 30) throw new Error('short series');
      return D;
    } catch (e) { err = e; await sleep(500 * (k + 1)); }
  }
  throw err;
}
async function text(u) { const r = await fetch(u, { headers: UA }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }
const csvRows = t => t.split(/\r?\n/).filter(Boolean).map(l => l.split(',').map(x => x.trim().replace(/^"|"$/g, '')));
async function universe() {
  let n200 = [], fo = {}, src = [];
  try { const R = csvRows(await text('https://nsearchives.nseindia.com/content/indices/ind_nifty200list.csv')); const h = R[0].map(x => x.toLowerCase()), k = h.indexOf('symbol'); n200 = R.slice(1).map(r => r[k]).filter(Boolean); src.push('Nifty 200 (NSE)'); } catch (e) { log('nifty200 list failed:', e.message); }
  try {
    for (const r of csvRows(await text('https://nsearchives.nseindia.com/content/fo/fo_mktlots.csv'))) {
      if (r.length < 3 || !r[1] || /symbol/i.test(r[1])) continue; const lot = r.slice(2).map(x => parseInt(x, 10)).find(x => x > 0); if (!lot) continue;
      if (P.IDX_LOT[r[1]] != null) P.IDX_LOT[r[1]] = lot; else if (!/NIFTY/.test(r[1])) fo[r[1]] = lot;
    }
    if (Object.keys(fo).length) src.push('F&O lots (NSE)');
  } catch (e) { log('fo lots failed:', e.message); }
  // fallback: the 80 large/mid caps the engine is validated on; lots approximated from the ₹15 lakh minimum contract value
  if (n200.length < 100) { n200 = [...TRAIN, ...TEST]; src.push('fallback 80-stock list'); }
  const foApprox = !Object.keys(fo).length;
  const syms = [...new Set([...n200, ...Object.keys(fo)])].filter(s => !/[^A-Z0-9&-]/.test(s));
  return { syms: LIMIT ? syms.slice(0, LIMIT) : syms, fo, foApprox, src: src.join(' + ') };
}
async function pool(items, n, fn) { let i = 0; const out = []; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } } })); return out; }

// one session + outputs + catch-up driver: shared with the phone (www/papercore.js)
const PC = require('../www/papercore.js');

// ---------- main ----------
(async () => {
  try { E.setModel(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'www', 'model.json'), 'utf8'))); } catch (e) { log('model.json not loaded:', e.message); }
  const U = await universe(); log('universe', U.syms.length, U.src);
  const idxY = { NIFTY: '^NSEI', BANKNIFTY: '^NSEBANK', SENSEX: '^BSESN' };
  const [vixD, ...idxD] = await Promise.all([yahoo('^INDIAVIX').catch(e => (log('VIX failed:', e.message), null)), ...Object.values(idxY).map(y => yahoo(y).catch(() => null))]);
  if (!idxD[0]) throw new Error('No NIFTY data from Yahoo: aborting without touching data/.');
  const X = {}; Object.keys(idxY).forEach((k, n) => { if (idxD[n]) X[k] = P.prep(k, idxD[n]); });
  let done = 0;
  await pool(U.syms, 8, async s => { const D = await yahoo(s + '.NS'); X[s] = P.prep(s, D); if (++done % 50 === 0) log('fetched', done); });
  const stocks = U.syms.filter(s => X[s] && X[s].D.c.length >= 250);
  // F&O lots: NSE file, else approximate (₹15 lakh minimum contract value, rounded to 25 shares)
  const fo = {}; for (const s of stocks) { if (U.fo[s]) fo[s] = U.fo[s]; else if (U.foApprox && [...TRAIN, ...TEST].includes(s)) { const px = X[s].D.c[X[s].D.c.length - 1]; fo[s] = Math.max(25, Math.round(1500000 / px / 25) * 25); } }
  log('stocks with data', stocks.length, '· F&O', Object.keys(fo).length);
  let state = null; if (!BACKFILL) { try { state = JSON.parse(fs.readFileSync(path.join(OUT, 'paper_state.json'), 'utf8')); } catch (e) {} }
  const R = PC.run({ X, stocks, fo, foApprox: U.foApprox, univSrc: U.src, vixD, state, backfill: BACKFILL, until: UNTIL, source: 'GitHub Actions · Yahoo daily bars (after the close)', log });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'paper.json'), JSON.stringify(R.paper));
  fs.writeFileSync(path.join(OUT, 'paper_history.json'), JSON.stringify(R.history));
  fs.writeFileSync(path.join(OUT, 'paper_state.json'), JSON.stringify(R.state));
  log('wrote', OUT, `· ${R.state.open.length} open · ${R.state.pending.length} orders · ${R.state.closed.length} closed`);
})().catch(e => { console.error('paper run failed:', e && e.stack || e); process.exit(1); });
