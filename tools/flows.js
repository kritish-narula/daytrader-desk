// Money-flow proxy per index / industry + sector news pulse. Runs in GitHub Actions (no credentials).
// Sources: NSE/niftyindices constituent CSVs, Yahoo Finance daily bars, Google News RSS. Writes data/flows.json + data/news_sectors.json.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.resolve(__dirname, '..'), DATA = path.join(ROOT, 'data');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124 Safari/537.36', Accept: '*/*', Referer: 'https://www.nseindia.com/' };
const NOW = process.env.FLOWS_NOW ? new Date(process.env.FLOWS_NOW) : new Date();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- headline scorer: reuse www/news.js word lists (it is a browser IIFE, so run it in a sandbox) ----
function loadScorer() {
  const sb = { window: {}, DOMParser: function () {}, fetch: () => { throw new Error('no net'); } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'www', 'news.js'), 'utf8'), sb);
  return sb.window.News.score;
}
const score = loadScorer();

async function text(u, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(u, { headers: UA }); if (r.ok) return await r.text(); if (r.status === 404) return null; } catch (e) {}
    await sleep(400 * (i + 1));
  }
  return null;
}
const F = require('../www/flowscore.js');
const { parseCSV, newsQuery, r2 } = F;
async function csv(files) {
  for (const f of files) for (const b of F.BASES) { const t = await text(b + f, 1); if (t) { const r = parseCSV(t).filter(x => x.symbol); if (r.length) return r; } }
  return null;
}
// ---- universe (cached to data/flows_universe.json so a blocked NSE does not break the job) ----
async function universe() {
  const UF = path.join(DATA, 'flows_universe.json');
  let old = {}; try { old = JSON.parse(fs.readFileSync(UF, 'utf8')); } catch (e) {}
  let map = {}; try { map = JSON.parse(fs.readFileSync(path.join(DATA, 'industry_map.json'), 'utf8')); } catch (e) { console.log('industry_map.json unreadable', e.message); }
  const R = await F.universe(csv, old, map, name => console.log('index list missing:', name));
  if (R.cache) { try { fs.writeFileSync(UF, JSON.stringify(R.cache)); } catch (e) {} }
  else console.log('WARNING: no NSE list reachable; using cached universe');
  return R.groups;
}
// ---- Yahoo daily bars ----
const istDay = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
async function bars(sym) {
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}.NS?range=1mo&interval=1d&includePrePost=false`;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA['User-Agent'], Accept: 'application/json' } });
      if (r.status === 404) return null;
      if (!r.ok) { await sleep(600 * (i + 1)); continue; }
      const R = (await r.json()).chart.result[0], q = R.indicators.quote[0], B = [];
      R.timestamp.forEach((t, k) => { if (q.close[k] != null) B.push({ d: istDay(t), c: q.close[k], v: q.volume[k] || 0 }); });
      return B;
    } catch (e) { await sleep(600 * (i + 1)); }
  }
  return null;
}
async function poolRun(items, n, fn) { let i = 0; const out = {}; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[items[k]] = await fn(items[k]); } })); return out; }

async function news(q) { return F.parseNews(await text(F.newsURL(q)), score, NOW); }

(async () => {
  const t0 = Date.now(); fs.mkdirSync(DATA, { recursive: true });
  const U = await universe(); const syms = [...new Set(U.flatMap(g => g.syms))];
  console.log('groups', U.length, 'stocks', syms.length);
  const Bs = await poolRun(syms, 14, bars);
  const out = F.build(U, Bs, NOW);
  console.log('bars ok', syms.filter(s => Bs[s]).length, '/', syms.length, 'asOf', out && out.asOf, Date.now() - t0, 'ms');
  if (!out) { console.log('Too little data; keeping existing files.'); process.exit(0); }
  fs.writeFileSync(path.join(DATA, 'flows.json'), JSON.stringify(out));
  console.log('wrote flows.json', out.groups.length, 'groups; intraday', out.intraday);
  // sector news pulse
  const N = {}; const gs = U.filter(g => out.groups.find(x => x.id === g.id));
  await poolRun(gs.map(g => g.id), 4, async id => { const g = gs.find(x => x.id === id); const r = await news(newsQuery(g)); if (r) N[id] = r; await sleep(150); });
  if (Object.keys(N).length) { fs.writeFileSync(path.join(DATA, 'news_sectors.json'), JSON.stringify({ generatedAt: NOW.toISOString(), groups: N })); console.log('wrote news_sectors.json', Object.keys(N).length, 'flagged', Object.values(N).filter(x => x.flag === 'negative').length); }
  else console.log('news: nothing fetched; keeping existing file');
  console.log('done in', Math.round((Date.now() - t0) / 1000), 's');
})().catch(e => { console.error(e); process.exit(1); });
