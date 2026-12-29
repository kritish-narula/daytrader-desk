#!/usr/bin/env node
/* F&O research (GitHub Actions, weekly): walk-forward tuning of every F&O parameter of the app, on 5 years of Yahoo daily data.
     node tools/fno_research.js [--out data/] [--limit 150] [--quick] [--indices NIFTY,BANKNIFTY,SENSEX]
   Method: the last ~5 years of daily bars are split TRAIN (first 60%, ≈ years 1-3) / TEST (last 40%, ≈ years 4-5). Parameters are searched on
   TRAIN only (coordinate ascent on the t-statistic of the net R multiple per trade), then each changed parameter is adopted only if it
   ALSO improves the net expectancy on TEST versus today's default (forward selection, n ≥ 20 trades and ≥ 35% of the default's trade count).
   Everything about option prices is SIMULATED (Black-Scholes on India VIX, real expiry calendar, real cost schedule incl. STT 0.15% from
   1-Apr-2026, slippage): it ranks rules, it is NOT live P&L. Writes data/fno_params.json (bundled into the app as www/fno_params.json) and data/fno_report.txt.
   The research itself lives in www/fno-core.js (UMD) so the phone runs the SAME code in a Web Worker (www/fno-worker.js); this file only
   fetches Yahoo bars, calls FnoCore.run and writes the files.
     --fohist file.json   optional F&O history (LDB doc 'fno_hist' format) for the PCR / futures-OI strategies */
'use strict';
'use strict';
const fs = require('fs'), path = require('path');
const P = require('../www/paper.js'), S = require('../www/fno-sim.js'), OC = require('../www/optchain.js'), C = require('../www/fno-core.js');
const { TRAIN: U1, TEST: U2 } = require('./universe.js');

const args = process.argv.slice(2), arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(__dirname, '..', 'data')));
const QUICK = args.includes('--quick'), LIMIT = +arg('--limit', 0) || (QUICK ? 40 : 150);
const WANT = (arg('--indices', 'NIFTY,BANKNIFTY,SENSEX')).split(',').filter(Boolean);
const CACHE = process.env.FNO_CACHE || '/tmp/fnocache';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124 Safari/537.36';
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------- data
async function yahoo(ysym) {
  const f = `${CACHE}/${ysym.replace(/[^A-Za-z0-9]/g, '_')}.json`;
  try { const c = JSON.parse(fs.readFileSync(f, 'utf8')); if (Date.now() - c.at < 12 * 3600e3) return c.D; } catch (e) {}
  let err;
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ysym)}?range=7y&interval=1d&includePrePost=false`, { headers: { 'User-Agent': UA } });
      const R = (await r.json()).chart.result[0], q = R.indicators.quote[0], D = { t: [], o: [], h: [], l: [], c: [], v: [], day: [] };
      R.timestamp.forEach((t, i) => {
        if ([q.open[i], q.high[i], q.low[i], q.close[i]].some(x => x == null || !(x > 0))) return;
        const day = new Date((t + 19800) * 1000).toISOString().slice(0, 10);
        if (D.day.length && D.day[D.day.length - 1] === day) { const n = D.c.length - 1; D.h[n] = Math.max(D.h[n], q.high[i]); D.l[n] = Math.min(D.l[n], q.low[i]); D.c[n] = q.close[i]; D.v[n] += q.volume[i] || 0; return; }
        D.t.push(t); D.o.push(q.open[i]); D.h.push(q.high[i]); D.l.push(q.low[i]); D.c.push(q.close[i]); D.v.push(q.volume[i] || 0); D.day.push(day);
      });
      if (D.c.length < 300) throw new Error('short series ' + D.c.length);
      try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(f, JSON.stringify({ at: Date.now(), D })); } catch (e) {}
      return D;
    } catch (e) { err = e; await sleep(600 * (k + 1)); }
  }
  throw err;
}
async function pool(items, n, fn) { let i = 0; const out = []; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } } })); return out; }

function stockLots() { try { const j = JSON.parse(fs.readFileSync(path.join(__dirname, '../www/nse.json'), 'utf8')); return j.fo || {}; } catch (e) { return {}; } }
// everything the research reads, as {bars: {yahooSym: D}, lots, names, foHist} (the phone builds the same object from LDB)
async function loadData() {
  const bars = {}, opts = { quick: QUICK, indices: WANT };
  for (const y of C.symbolsFor(opts)) { try { bars[y] = await yahoo(y); } catch (e) { log('no', y, e.message); } }
  const lots = stockLots(), names = Object.keys(lots).length >= 50 ? Object.keys(lots) : [...U1, ...U2];
  log('stocks:', names.length, 'candidates', Object.keys(lots).length ? '(NSE F&O list)' : '(fallback list)');
  await pool(C.stockCandidates(names, opts), 6, async s => { bars[s + '.NS'] = await yahoo(s + '.NS'); });
  let foHist = null; const fh = arg('--fohist', null); if (fh) { try { foHist = OC.histAll(JSON.parse(fs.readFileSync(fh, 'utf8'))); } catch (e) { log('fohist:', e.message); } }
  return { bars, lots, names, foHist };
}
async function main() {
  const data = await loadData();
  const r = await C.run(data, { quick: QUICK, limit: LIMIT, indices: WANT }, { log });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'fno_params.json'), JSON.stringify(r.params, null, 1));
  fs.writeFileSync(path.join(OUT, 'fno_report.txt'), r.report);
  console.log(r.report.replace(/\n$/, ''));
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
// re-exported for tests / old callers
module.exports = Object.assign({ loadData }, C);
