#!/usr/bin/env node
// IPO research in Node — the same code the phone runs weekly (www/ipo-research.js), for a desktop run or a check.
//   node tools/ipo_research.js                 live: NSE past issues + NSE ipo-detail per symbol + Yahoo bars (needs internet;
//                                              NSE may refuse datacenter IPs — run it from a home connection / the phone)
//   node tools/ipo_research.js --synthetic     pipeline demo on synthetic data (labelled; never a result)
//   options: --years 5  --max 900 (fetch budget per run; resumable)  --sme  --cache <file>  --write (update www/ipo_model.json
//            only if the out-of-sample gate passes; the published prior is kept inside it as `prior`)
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
require('../www/ipo-core.js'); const C = globalThis.IpoCore; const RS = require('../www/ipo-research.js');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const MODEL_FILE = path.join(__dirname, '../www/ipo_model.json');
const bundled = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));

async function main() {
  if (arg('synthetic')) {
    const res = RS.walkForward(RS.synthetic(+arg('n', 400)), { prior: bundled.prior });
    console.log(RS.report(res, 'SYNTHETIC DATA (pipeline check only — not a market result)'));
    return;
  }
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  let cookie = '', warm = 0;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function nseWarm() { if (cookie && Date.now() - warm < 240e3) return; try { const r = await fetch('https://www.nseindia.com/', { headers: { 'User-Agent': UA, Accept: 'text/html' } }); const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : []; if (sc.length) cookie = sc.map(s => s.split(';')[0]).join('; '); warm = Date.now(); } catch (e) {} }
  let last = 0;
  async function getJson(url) {
    const wait = last + 1100 - Date.now(); if (wait > 0) await sleep(wait); last = Date.now();
    const isNse = /nseindia/.test(url); if (isNse) await nseWarm();
    for (let a = 0; a < 3; a++) {
      const r = await fetch(url, { headers: Object.assign({ 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9' }, isNse ? { Referer: 'https://www.nseindia.com/', Cookie: cookie } : {}) });
      if (r.status === 401 || r.status === 403) { cookie = ''; await nseWarm(); await sleep(1500); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
      return r.json();
    }
    throw new Error('refused: ' + url);
  }
  async function yahooBars(sym, range) {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`);
    const R = j.chart && j.chart.result && j.chart.result[0]; if (!R || !R.timestamp) return null; const q = R.indicators.quote[0], D = { t: [], o: [], h: [], l: [], c: [], v: [] };
    R.timestamp.forEach((t, i) => { if (q.open[i] == null || q.close[i] == null) return; D.t.push(t); D.o.push(q.open[i]); D.h.push(q.high[i]); D.l.push(q.low[i]); D.c.push(q.close[i]); D.v.push(q.volume[i] || 0); });
    return D;
  }
  const cacheFile = arg('cache', path.join(os.tmpdir(), 'dtd-ipo-research-cache.json'));
  const store = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const cache = { get: async (n, d) => (n in store ? store[n] : d), put: async (n, v) => { store[n] = v; fs.writeFileSync(cacheFile, JSON.stringify(store)); } };
  const col = await RS.collect({ getJson, yahooBars }, cache, { years: +arg('years', 5), maxFetch: +arg('max', 900), sme: !!arg('sme'), progress: (f, t) => process.stderr.write(`\r${Math.round(f * 100)}% ${t}            `) });
  process.stderr.write('\n');
  const res = RS.walkForward(col.rows, { prior: bundled.prior });
  console.log(RS.report(res, 'IPO research (Node, live data)'));
  console.log(`\nData: ${col.rows.length} rows · NSE category data for ${col.covered}/${col.wanted} symbols${col.done ? '' : ' (run again to continue)'} · cache ${cacheFile}`);
  if (arg('write')) {
    if (res.ok && res.gate.pass) { fs.writeFileSync(MODEL_FILE, JSON.stringify(Object.assign({}, res.model, { prior: bundled.prior, source: 'Walk-forward on live data (tools/ipo_research.js)' }), null, 1)); console.log('Wrote ' + MODEL_FILE); }
    else console.log('Gate not passed — www/ipo_model.json left unchanged.');
  }
}
main().catch(e => { console.error('IPO research failed:', e.message); process.exit(1); });
