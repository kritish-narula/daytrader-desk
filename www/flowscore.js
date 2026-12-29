/* Money-flow core (shared by the phone www/localscan.js and the Node CLI tools/flows.js): CSV parsing, index/industry groups,
   per-stock + per-group flow stats, Google News RSS parsing and the flows.json document. No I/O here.
   Flow definition: flow = close x volume x sign(close - previous close), in Rs crore. A market-activity PROXY, not FII/DII data. */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports;
  const BASES = ['https://nsearchives.nseindia.com/content/indices/', 'https://www.niftyindices.com/IndexConstituent/', 'https://archives.nseindia.com/content/indices/'];
  function parseCSV(t) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < t.length; i++) { const c = t[i];
      if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (c !== '\r') cur += c; }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    if (!rows.length) return [];
    const h = rows[0].map(x => x.trim().toLowerCase());
    return rows.slice(1).filter(r => r.length > 1).map(r => Object.fromEntries(h.map((k, i) => [k, (r[i] || '').trim()])));
  }
  const IDX = [ // id, name, [csv names]
    ['nifty50', 'NIFTY 50', ['ind_nifty50list.csv']], ['niftynext50', 'NIFTY NEXT 50', ['ind_niftynext50list.csv']],
    ['niftybank', 'NIFTY BANK', ['ind_niftybanklist.csv']], ['niftyit', 'NIFTY IT', ['ind_niftyitlist.csv']],
    ['niftyauto', 'NIFTY AUTO', ['ind_niftyautolist.csv']], ['niftypharma', 'NIFTY PHARMA', ['ind_niftypharmalist.csv']],
    ['niftyfmcg', 'NIFTY FMCG', ['ind_niftyfmcglist.csv']], ['niftymetal', 'NIFTY METAL', ['ind_niftymetallist.csv']],
    ['niftyrealty', 'NIFTY REALTY', ['ind_niftyrealtylist.csv']], ['niftyenergy', 'NIFTY ENERGY', ['ind_niftyenergylist.csv']],
    ['niftypsubank', 'NIFTY PSU BANK', ['ind_niftypsubanklist.csv']], ['niftyfinserv', 'NIFTY FIN SERVICE', ['ind_niftyfinancelist.csv', 'ind_niftyfinancialserviceslist.csv']],
    ['niftymedia', 'NIFTY MEDIA', ['ind_niftymedialist.csv']], ['niftymid100', 'NIFTY MIDCAP 100', ['ind_niftymidcap100list.csv']],
    ['niftysmall100', 'NIFTY SMALLCAP 100', ['ind_niftysmallcap100list.csv']]];
  
  const slug = s => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const CR = 1e7;
  function stockStats(B, asOf) {
    if (!B || B.length < 11 || B[B.length - 1].d !== asOf) return null;
    const L = B.length - 1, tv = k => B[L - k].c * B[L - k].v / CR, fl = k => tv(k) * Math.sign(B[L - k].c - B[L - k - 1].c);
    let a9 = 0, t9 = 0; for (let k = 1; k <= 9; k++) { a9 += fl(k); t9 += tv(k); }
    return { today: fl(0), yday: fl(1), avg9: a9 / 9, tv: tv(0), tvAvg9: t9 / 9, chg: (B[L].c / B[L - 1].c - 1) * 100 };
  }
  const r2 = x => Math.round(x * 100) / 100;
  function groupStats(g, S) {
    const xs = g.syms.map(s => [s, S[s]]).filter(x => x[1]); if (xs.length < 3) return null;
    const sum = f => xs.reduce((a, x) => a + f(x[1]), 0), n = xs.length;
    const tvT = sum(s => s.tv), tvA = sum(s => s.tvAvg9);
    const byFlow = xs.slice().sort((a, b) => b[1].today - a[1].today);
    return { id: g.id, name: g.name, type: g.type, n, today: r2(sum(s => s.today)), yday: r2(sum(s => s.yday)), avg9: r2(sum(s => s.avg9)),
      tvToday: r2(tvT), tvAvg9: r2(tvA), ratio: tvA ? r2(tvT / tvA) : null, adv: Math.round(100 * xs.filter(x => x[1].chg > 0).length / n), chg: r2(sum(s => s.chg) / n),
      top_in: byFlow.filter(x => x[1].today > 0).slice(0, 5).map(x => x[0]), top_in_v: byFlow.filter(x => x[1].today > 0).slice(0, 5).map(x => r2(x[1].today)),
      top_out: byFlow.slice().reverse().filter(x => x[1].today < 0).slice(0, 5).map(x => x[0]), top_out_v: byFlow.slice().reverse().filter(x => x[1].today < 0).slice(0, 5).map(x => r2(x[1].today)),
      chgs: Object.fromEntries(byFlow.slice(0, 5).concat(byFlow.slice(-5)).map(x => [x[0], r2(x[1].chg)])), syms: g.syms };
  }
  
  const unesc = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
  function parseNews(x, score, NOW) {
    if (!x) return null;
    const items = [...x.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 20).map(m => {
      const g = t => { const r = m[1].match(new RegExp('<' + t + '[^>]*>([\\s\\S]*?)</' + t + '>')); return r ? unesc(r[1]).trim() : ''; };
      let title = g('title'); const src = g('source'); if (src && title.endsWith(' - ' + src)) title = title.slice(0, -(src.length + 3));
      return { title, link: g('link'), date: Date.parse(g('pubDate')) ? new Date(Date.parse(g('pubDate'))).toISOString() : '', score: score(title) };
    }).filter(i => i.title);
    const seen = new Set(), out = []; for (const i of items) { const k = i.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60); if (!seen.has(k)) { seen.add(k); out.push(i); } }
    let s = 0, w = 0, ns = 0, neg24 = 0;
    for (const i of out) { if (!i.score) continue; ns++; const age = Math.max(0, NOW - Date.parse(i.date)) / 864e5, wt = Math.pow(0.5, (isFinite(age) ? age : 3) / 1.5); s += i.score * wt; w += wt; if (i.score < 0 && age < 1) neg24++; }
    const sc = w ? Math.max(-1, Math.min(1, s / Math.max(w, 1))) : 0;
    out.sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || Date.parse(b.date) - Date.parse(a.date));
    return { score: r2(sc), n: ns, total: out.length, neg24, flag: ns >= 3 && (sc <= -0.35 || neg24 >= 3) ? 'negative' : ns >= 3 && sc >= 0.5 ? 'positive' : null, top: out.slice(0, 5) };
  }
  const newsQuery = g => g.q || (g.type === 'index' ? (/^NIFTY \d+$/.test(g.name) ? 'Nifty 50 stocks market' : g.name.replace(/^NIFTY /, 'Nifty ').replace('FIN SERVICE', 'Financial Services') + ' stocks') : `Indian ${g.name.replace(/&/g, 'and')} industry stocks`);
  // groups from constituent lists. csv(files) → rows|null (async). old = previous flows_universe doc; map = industry_map.json
  async function universe(csv, old, map, onMissing) {
    old = old || {}; const groups = [], ind = {}; let ok = 0;
    for (const [id, name, files] of IDX) {
      const r = await csv(files);
      if (r) { groups.push({ id, name, type: 'index', syms: r.map(x => x.symbol) }); ok++; }
      else if ((old.groups || []).find(g => g.id === id)) groups.push(old.groups.find(g => g.id === id));
      else if (onMissing) onMissing(name);
    }
    const tm = await csv(['ind_niftytotalmarket_list.csv', 'ind_niftytotalmarketlist.csv', 'ind_nifty500list.csv']);
    if (tm) { ok++; for (const x of tm) if (x.industry) (ind[x.industry] = ind[x.industry] || []).push(x.symbol); }
    const oldInd = (old.groups || []).filter(g => g.type === 'industry' && g.src === 'nse');
    if (tm) for (const [name, syms] of Object.entries(ind)) groups.push({ id: 'ind-' + slug(name), name, type: 'industry', src: 'nse', syms });
    else groups.push(...oldInd);
    for (const [k, v] of Object.entries(map || {})) if (k[0] !== '_' && v && v.symbols) groups.push({ id: 'fine-' + k, name: v.name, type: 'industry', src: 'curated', q: v.q, syms: [...new Set(v.symbols)] });
    const out = groups.filter(g => g.syms.length >= 3);
    return { groups: out, ok, cache: ok ? { at: new Date().toISOString(), groups: out.filter(g => g.src !== 'curated') } : null };
  }
  // flows.json from bars Bs = { SYM: [{d, c, v}] } (oldest → newest). Returns null when there is too little data.
  function build(U, Bs, NOW) {
    NOW = NOW || new Date();
    const syms = [...new Set(U.flatMap(g => g.syms))];
    const days = {}; for (const s of syms) { const B = Bs[s]; if (B && B.length) days[B[B.length - 1].d] = (days[B[B.length - 1].d] || 0) + 1; }
    const asOf = Object.keys(days).sort((a, b) => days[b] - days[a] || (a < b ? 1 : -1))[0];
    const fetched = syms.filter(s => Bs[s]).length;
    if (!asOf || fetched < Math.min(60, syms.length * 0.3)) return null;
    const S = {}; for (const s of syms) S[s] = stockStats(Bs[s], asOf);
    const ist = new Date(NOW.getTime() + 19800e3), today = ist.toISOString().slice(0, 10), mins = ist.getUTCHours() * 60 + ist.getUTCMinutes(), wd = ist.getUTCDay();
    const live = asOf === today && wd >= 1 && wd <= 5 && mins >= 555 && mins < 935;
    const frac = live ? Math.max(0.05, Math.min(1, (mins - 555) / 375)) : 1;
    const groups = U.map(g => groupStats(g, S)).filter(Boolean);
    const defs = {
      flow: 'Net money flow (Rs crore) = sum over a group\'s stocks of close x volume x sign(close - previous close). A market-activity proxy for money moving into or out of a group: it is not FII/DII data. True FII/DII sector flows are published only fortnightly by NSDL.',
      yday: 'The previous trading session, same formula.', avg9: 'Average daily net flow over the 9 sessions before today (today excluded, so it is not diluted by itself).',
      turnover: 'Traded value (close x volume) today divided by the 9-session average traded value; above 1.0x = busier than usual.',
      adv: '% of the group\'s stocks that closed above the previous close.', chg: 'Equal-weighted average % change of the group\'s stocks (not market-cap weighted).',
      delivery: 'Delivery % is not shown: NSE delivery (bhavcopy) files cannot be fetched reliably from CI.', source: 'Daily bars from Yahoo Finance (delayed); constituents from NSE index lists.' };
    return { asOf, generatedAt: NOW.toISOString(), intraday: live, frac: r2(frac), stocks: fetched, groups, definitions: defs };
  }
  const newsURL = q => `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:3d')}&hl=en-IN&gl=IN&ceid=IN:en`;
  const FlowsCore = { BASES, IDX, parseCSV, slug, stockStats, groupStats, parseNews, newsQuery, newsURL, universe, build, r2 };
  if (isNode) module.exports = FlowsCore; else root.FlowsCore = FlowsCore;
})(typeof self !== 'undefined' ? self : this);
