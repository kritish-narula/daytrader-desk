// Test helper: a deterministic fake network (no internet in tests). `node -r ./tools/fakenet.js tools/x.js` or require() it.
// Serves Yahoo v8 chart JSON (synthetic but realistic random-walk bars, float32-rounded like Yahoo, seeded per symbol), NSE CSV files
// (equity list, F&O lots, index constituents, sec_bhavdata_full, fo_secban) and Google News RSS. FAKENET_NOW (ISO) pins "now".
'use strict';
const NOW = process.env.FAKENET_NOW ? Date.parse(process.env.FAKENET_NOW) : Date.now();
const N_EQ = +process.env.FAKENET_EQ || 520;
const hash = s => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const SYMS = Array.from({ length: N_EQ }, (_, i) => 'STK' + String(i).padStart(3, '0'));
const IND = ['Financial Services', 'Information Technology', 'Healthcare', 'Capital Goods', 'Automobile and Auto Components', 'Metals & Mining', 'Fast Moving Consumer Goods', 'Power'];
const f32 = x => Math.fround(Math.round(x * 20) / 20);
const istDay = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
function bars(sym, nowMs, days) {
  let x = hash(sym) || 1; const rnd = () => (x = Math.imul(x ^ (x >>> 15), 2246822507) >>> 0, (x >>> 0) / 4294967296);
  let p = 50 + (hash(sym + 'p') % 3000), drift = ((hash(sym + 'd') % 200) - 90) / 1e5;
  const out = { t: [], o: [], h: [], l: [], c: [], v: [] };
  const end = new Date(nowMs + 19800e3); end.setUTCHours(0, 0, 0, 0);
  const startMs = end.getTime() - days * 864e5, ORIGIN = Date.UTC(2015, 0, 1); // one fixed random walk per symbol; ranges are slices of it
  for (let d = ORIGIN; d <= end.getTime(); d += 864e5) {
    const wd = new Date(d).getUTCDay(); if (wd === 0 || wd === 6) continue;
    const t = Math.round((d - 19800e3) / 1000) + 9 * 3600 + 15 * 60; // 09:15 IST
    if (t * 1000 > nowMs) continue;
    const o = p * (1 + (rnd() - 0.5) * 0.01), c = o * (1 + drift + (rnd() - 0.5) * 0.04), h = Math.max(o, c) * (1 + rnd() * 0.01), l = Math.min(o, c) * (1 - rnd() * 0.01);
    p = c; if (d < startMs) continue;
    out.t.push(t); out.o.push(f32(o)); out.h.push(f32(h)); out.l.push(f32(l)); out.c.push(f32(c)); out.v.push(Math.round(1e5 + (hash(sym + t) % 5e6)));
  }
  return out;
}
const RANGE = { '1d': 1, '5d': 7, '1mo': 31, '3mo': 92, '6mo': 183, '1y': 366, '2y': 731, '5y': 1827 };
function chartJSON(sym, range) {
  if (/^NOPE/.test(sym)) return null;
  const B = bars(sym, NOW, RANGE[range] || 731);
  return { chart: { result: [{ meta: { currency: 'INR', symbol: sym, exchangeTimezoneName: 'Asia/Kolkata', regularMarketPrice: B.c[B.c.length - 1], regularMarketTime: B.t[B.t.length - 1] + 6 * 3600, chartPreviousClose: B.c[0] }, timestamp: B.t, indicators: { quote: [{ open: B.o, high: B.h, low: B.l, close: B.c, volume: B.v }] } }], error: null } };
}
function csvFor(url) {
  const base = url.split('?')[0], f = base.split('/').pop();
  if (f === 'EQUITY_L.csv') return 'SYMBOL,NAME OF COMPANY, SERIES, DATE OF LISTING, PAID UP VALUE, MARKET LOT, ISIN NUMBER, FACE VALUE\n' + SYMS.map(s => `${s},${s} Ltd,EQ,01-JAN-2000,10,1,INE${String(hash(s)).slice(0, 7)}01,10`).join('\n');
  if (f === 'fo_mktlots.csv') return 'UNDERLYING,SYMBOL,JAN-27,FEB-27\nDerivatives on Individual Securities,,,\n' + SYMS.slice(0, 120).map(s => `${s} Ltd,${s},${100 + hash(s) % 900},${100 + hash(s) % 900}`).join('\n') + '\nDerivatives on Indices,,,\nNIFTY 50,NIFTY,75,75\nNIFTY BANK,BANKNIFTY,35,35';
  if (f === 'fo_secban.csv') return 'Securities in Ban For Trade Date 30-DEC-2026:\n1,STK007\n2,STK011\n';
  let m = f.match(/^sec_bhavdata_full_(\d\d)(\d\d)(\d{4})\.csv$/);
  if (m) { const d = `${m[3]}-${m[2]}-${m[1]}`, wd = new Date(d + 'T00:00:00Z').getUTCDay(); if (wd === 0 || wd === 6) return null;
    return 'SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, LAST_PRICE, CLOSE_PRICE, AVG_PRICE, TTL_TRD_QNTY, TURNOVER_LACS, NO_OF_TRADES, DELIV_QTY, DELIV_PER\n' +
      SYMS.slice(0, 60).map(s => { const q = 1e5 + hash(s + d) % 9e5, dq = Math.round(q * ((hash(d + s) % 80) + 10) / 100); return `${s}, EQ, ${d}, 1, 1, 1, 1, 1, 1, 1, ${q}, 1, 1, ${dq}, ${(100 * dq / q).toFixed(2)}`; }).join('\n'); }
  const lists = { 'ind_nifty100list.csv': [0, 100], 'ind_niftymidcap150list.csv': [100, 250], 'ind_niftysmallcap250list.csv': [250, 500], 'ind_niftymicrocap250_list.csv': [500, 520], 'ind_nifty500list.csv': [0, 500], 'ind_nifty200list.csv': [0, 200],
    'ind_nifty50list.csv': [0, 50], 'ind_niftynext50list.csv': [50, 100], 'ind_niftybanklist.csv': [0, 12], 'ind_niftyitlist.csv': [12, 22], 'ind_niftytotalmarket_list.csv': [0, 520] };
  if (lists[f]) { const [a, b] = lists[f]; return 'Company Name,Industry,Symbol,Series,ISIN Code\n' + SYMS.slice(a, b).map((s, i) => `${s} Ltd,${IND[(a + i) % IND.length]},${s},EQ,INE000`).join('\n'); }
  return null;
}
function rss(q) { const items = ['Shares surge on strong results', 'Stock falls after weak guidance', 'Analysts upgrade sector outlook', 'Regulator probe hits shares'].map((t, i) => `<item><title>${q.slice(0, 20)} ${t} - Src${i}</title><link>https://x/${i}</link><pubDate>${new Date(NOW - i * 3600e3).toUTCString()}</pubDate><source>Src${i}</source></item>`); return `<rss><channel>${items.join('')}</channel></rss>`; }
const calls = [];
async function fakeFetch(url, opts) {
  url = String(url); calls.push(url);
  const res = (status, body, type = 'application/json') => ({ ok: status >= 200 && status < 300, status, headers: { get: () => type }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => (typeof body === 'string' ? JSON.parse(body) : body) });
  let m = url.match(/\/v8\/finance\/chart\/([^?]+)\?range=([^&]+)/);
  if (m) { const j = chartJSON(decodeURIComponent(m[1]), m[2]); return j ? res(200, j) : res(404, { chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }); }
  if (/news\.google\.com\/rss/.test(url)) return res(200, rss(decodeURIComponent((url.match(/q=([^&]+)/) || [])[1] || '')), 'application/rss+xml');
  if (/nseindia\.com\/?$/.test(url.split('?')[0])) return res(200, '<html></html>', 'text/html');
  const c = csvFor(url); if (c != null) return res(200, c, 'text/csv');
  return res(404, 'not found', 'text/plain');
}
module.exports = { fakeFetch, bars, chartJSON, csvFor, SYMS, calls, NOW, hash };
if (require.main !== module && process.env.FAKENET_GLOBAL !== '0') globalThis.fetch = fakeFetch;
