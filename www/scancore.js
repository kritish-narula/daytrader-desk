/* Scan core shared by the phone (www/localscan.js) and the Node CLI (tools/morning.js): one implementation of the scan row,
   the morning summary and the compact scan_in encoding, so the phone and the optional CI backup produce the same files.
   UMD: window.ScanCore / self.ScanCore / require('../www/scancore.js'). Needs Engine (www/engine.js) and Paper (calendar). */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports;
  const E = () => (isNode ? require('./engine.js') : root.Engine);
  const IST = 19800e3;
  const istNow = (now = Date.now()) => new Date(now + IST);
  const istDay = (now) => istNow(now).toISOString().slice(0, 10);
  const istHM = (now) => istNow(now).toISOString().slice(11, 16);
  // share of today's session elapsed (volume projection for the Tomorrow score); same formula as the CI scan
  const frac = hm => hm < '09:15' || hm >= '15:30' ? 1 : Math.max(0.05, ((+hm.slice(0, 2)) * 60 + (+hm.slice(3)) - 555) / 375);
  const inSession = hm => hm >= '09:15' && hm < '15:30';

  // remove per-horizon bulk the app rebuilds itself (fv = factor vector, calib) — keeps rows small
  function slim(q) {
    for (const h of ['swing', 'short', 'medium', 'long']) { delete q[h]; const x = q.horizons && q.horizons[h]; if (x) { delete x.fv; delete x.calib; } }
    if (q.intraday) { delete q.intraday.fv; delete q.intraday.calib; }
    return q;
  }
  // CI row (tools/morning.js): Yahoo daily bars only, no broker basis. ctx: { canShort, price, live, regime, nifChg, frac, idxD, rf }
  function row(sym, D, ctx = {}) {
    const En = E(); if (!D || !D.c || D.c.length < 60) return null;
    const n = D.c.length - 1;
    const q = En.quick(D, { tick: 0.05, canShort: !!ctx.canShort, price: ctx.price || D.c[n], live: !!ctx.live });
    if (q.err) return null;
    try { q.btst = En.btst(D, null, { regime: ctx.regime, nifChg: ctx.nifChg, frac: ctx.frac == null ? 1 : ctx.frac }); } catch (e) {}
    let risk = null; try { const k = En.risk(D, ctx.idxD, ctx.rf == null ? 6 : ctx.rf); if (k && !k.na) risk = k; } catch (e) {}
    slim(q);
    return Object.assign({ sym }, q, { risk, src: 'yf', prev: n > 0 ? +D.c[n - 1].toFixed(2) : null, lastDay: D.day[n] });
  }

  // morning.json summary from scored rows. o: { regime, iq (Nifty quick), cat, fo:Set, today, hm, lastDay, now }
  function summary(rows, o) {
    const En = E(), regime = o.regime, cat = o.cat || {}, fo = o.fo || new Set(), hm = o.hm, today = o.today, iq = o.iq || {};
    const R = rows.map(r => ({ r, R: En.rating(r, { regime, beta: r.risk ? r.risk.beta : undefined }) })).filter(x => x.R && !x.R.na);
    const liquid = x => (x.r.turnover || 0) >= 5e7; // ≥ ₹5 Cr average daily turnover
    const hzOf = (r, hz) => r.horizons && r.horizons[hz] ? r.horizons[hz] : r[hz];
    const hzTop = hz => rows.filter(r => hzOf(r, hz) && !hzOf(r, hz).na && (r.turnover || 0) >= 5e7).map(r => ({ r, h: En.hzRating(hzOf(r, hz), hz, { regime, canShort: fo.has(r.sym) }) })).filter(x => x.h && x.h.rating >= 58).sort((a, b) => b.h.rating - a.h.rating).slice(0, 10)
      .map(x => ({ sym: x.r.sym, rating: x.h.rating, action: x.h.action, price: +x.r.price.toFixed(2), chg: +(x.r.chg || 0).toFixed(2), sector: (cat[x.r.sym] || [])[1] || '' }));
    const pick = x => ({ sym: x.r.sym, rating: x.R.rating, action: x.R.action, price: +x.r.price.toFixed(2), chg: +(x.r.chg || 0).toFixed(2), sector: (cat[x.r.sym] || [])[1] || '', setups: (x.r.setups || []).filter(s => s.b > 0 && s.q >= 70).map(s => s.n).slice(0, 2) });
    const top = R.filter(liquid).filter(x => x.R.rating >= 58).sort((a, b) => b.R.rating - a.R.rating).slice(0, 15).map(pick);
    const sells = R.filter(liquid).filter(x => x.R.rating <= 35).sort((a, b) => a.R.rating - b.R.rating).slice(0, 10).map(pick);
    const edge = new Set(Object.entries(En.SETUP_STATS).filter(([, a]) => a[3]).map(([k]) => k));
    const setups = R.filter(liquid).filter(x => (x.r.setups || []).some(s => s.b > 0 && s.q >= 70 && edge.has(s.n))).sort((a, b) => b.R.rating - a.R.rating).slice(0, 12).map(pick);
    const tomorrow = hm >= '14:30' || hm < '09:15' ? rows.filter(r => r.btst && r.btst.score >= 70 && (r.turnover || 0) >= 5e7 && (r.overall == null || r.overall >= 50) && !(r.horizons && r.horizons.swing && r.horizons.swing.score <= 42) && !(r.e50 && r.price < r.e50)).sort((a, b) => b.btst.score - a.btst.score).slice(0, 15)
      .map(r => ({ sym: r.sym, score: r.btst.score, price: +r.price.toFixed(2), chg: +(r.chg || 0).toFixed(2), stop: r.btst.stop, t1: r.btst.t1, why: r.btst.why.slice(0, 3) })) : null;
    const lastDay = o.lastDay;
    const fresh = rows.filter(r => r.lastDay === lastDay || r.closeDay === lastDay), up = fresh.filter(r => r.chg > 0).length, dn = fresh.filter(r => r.chg < 0).length;
    const N = Math.max(1, rows.length);
    const breadth = { n: rows.length, adv: up, dec: dn, a50: Math.round(100 * rows.filter(r => r.e50 && r.price > r.e50).length / N), a200: Math.round(100 * rows.filter(r => r.e200 && r.price > r.e200).length / N),
      hi52: rows.filter(r => r.hi52 && r.price >= r.hi52 * 0.995).length, lo52: rows.filter(r => r.lo52 && r.price <= r.lo52 * 1.005).length, buys: R.filter(x => x.R.rating >= 58).length, sells: R.filter(x => x.R.rating <= 42).length };
    const secAgg = {}; for (const x of R) { const s = (cat[x.r.sym] || [])[1]; if (!s) continue; const a = secAgg[s] = secAgg[s] || { n: 0, sum: 0, up: 0 }; a.n++; a.sum += x.R.rating; a.up += x.r.chg > 0; }
    const sectors = Object.entries(secAgg).filter(([, a]) => a.n >= 5).map(([k, a]) => ({ sector: k, avg: Math.round(a.sum / a.n), adv: Math.round(100 * a.up / a.n), n: a.n })).sort((a, b) => b.avg - a.avg);
    const mood = regime >= 62 ? 'Bullish' : regime >= 52 ? 'Mildly bullish' : regime >= 45 ? 'Neutral' : regime >= 38 ? 'Mildly bearish' : 'Bearish';
    const phase = hm < '09:15' ? 'pre-open' : hm >= '15:30' ? 'after close' : 'after open';
    return { date: today, time: hm, phase, generatedAt: new Date(o.now || Date.now()).toISOString(), dataDay: lastDay, regime, mood, nifty: { price: +(+iq.price || 0).toFixed(2), chg: +(iq.chg || 0).toFixed(2) }, breadth, top, tomorrow, swing: hzTop('swing'), short: hzTop('short'), medium: hzTop('medium'), long: hzTop('long'), setups, sells, sectors, src: o.src || 'phone' };
  }
  // compact JSON replacer: 2-decimal numbers, no empty arrays
  const rep = (k, v) => typeof v === 'number' ? (Number.isInteger(v) ? v : Math.abs(v) >= 1 ? Math.round(v * 100) / 100 : +v.toPrecision(3)) : Array.isArray(v) && !v.length ? undefined : v;
  const compact = obj => JSON.parse(JSON.stringify(obj, rep));
  // canonical scoring window: the same bars Yahoo's range=2y returns (list rows and the stock page must score identical history)
  const WINDOW_SEC = 730 * 86400;
  function window2y(D, nowSec) {
    if (!D || !D.t || !D.t.length) return D;
    const since = (nowSec || Math.floor(Date.now() / 1000)) - WINDOW_SEC; let s = 0; while (s < D.t.length && D.t[s] < since) s++;
    if (!s) return D; const o = {}; for (const k of Object.keys(D)) o[k] = Array.isArray(D[k]) || (D[k] && D[k].subarray) ? D[k].slice(s) : D[k]; return o;
  }
  const ScanCore = { row, slim, summary, rep, compact, frac, inSession, istDay, istHM, window2y, WINDOW_SEC };
  if (isNode) module.exports = ScanCore; else root.ScanCore = ScanCore;
})(typeof self !== 'undefined' ? self : this);
