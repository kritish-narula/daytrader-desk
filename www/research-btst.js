// Tomorrow (BTST) filter — track record (phone weekly job + Node CLI tools/btst_eval.js). For each stock × ~5 years: score every day's close
// with E.btstAt (no look-ahead), then measure what the NEXT session actually did: gap at the open, close-to-close return, whether Target 1
// was reached before the stop (stop checked first; a gap below the stop exits at the open). Output = the btst_stats doc / data/btst_stats.json.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'));
  else root.ResearchBtst = root.BtstCore = factory(root.Engine);
})(typeof self !== 'undefined' ? self : this, function (E) {
'use strict';
const BANDS = [[80, 101, '80+'], [70, 80, '70–79'], [60, 70, '60–69'], [0, 60, 'below 60']];
// io = {getBars(sym), syms: [...], now?, shouldStop?, yield?, progress?} → the btst_stats object
async function run(io) {
  let nifty = null; try { nifty = await io.getBars('^NSEI'); } catch (e) {}
  const nchg = {}; if (nifty) for (let i = 1; i < nifty.c.length; i++) nchg[nifty.day ? nifty.day[i] : nifty.t[i]] = (nifty.c[i] / nifty.c[i - 1] - 1) * 100;
  const B = BANDS.map(b => ({ label: b[2], lo: b[0], hi: b[1], n: 0, up: 0, sum: 0, gap: 0, t1: 0, sl: 0 })); let stocks = 0, k = 0;
  for (const s of io.syms) {
    if (io.shouldStop && io.shouldStop()) return null;
    if (++k % 20 === 0) { if (io.progress) io.progress(k / io.syms.length, `btst ${k}/${io.syms.length}`); if (io.yield) await io.yield(); }
    let D; try { D = await io.getBars(s); } catch (e) { continue; } if (!D || !D.c || D.c.length < 300) continue; stocks++;
    D = { t: Array.from(D.t), o: Array.from(D.o), h: Array.from(D.h), l: Array.from(D.l), c: Array.from(D.c), v: Array.from(D.v || [], x => x == null ? 0 : x), day: D.day ? Array.from(D.day) : undefined };
    const I = E.indicators(D);
    for (let i = 210; i < D.c.length - 1; i++) {
      const key = D.day ? D.day[i] : D.t[i], x = E.btstAt(D, I, i, null, { frac: 1, nifChg: nchg[key] }); if (!x) continue;
      const b = B.find(z => x.score >= z.lo && x.score < z.hi), c = D.c[i], o1 = D.o[i + 1], h1 = D.h[i + 1], l1 = D.l[i + 1], c1 = D.c[i + 1];
      const ret = (c1 / c - 1) * 100; b.n++; b.sum += ret; b.up += ret > 0; b.gap += (o1 / c - 1) * 100;
      if (o1 <= x.stop || l1 <= x.stop) b.sl++; else if (h1 >= x.t1) b.t1++;
    }
  }
  const bands = B.map(b => ({ band: b.label, n: b.n, upPct: b.n ? +(100 * b.up / b.n).toFixed(1) : null, avgRet: b.n ? +(b.sum / b.n).toFixed(3) : null, avgGap: b.n ? +(b.gap / b.n).toFixed(3) : null, t1Pct: b.n ? +(100 * b.t1 / b.n).toFixed(1) : null, stopPct: b.n ? +(100 * b.sl / b.n).toFixed(1) : null }));
  return { generatedAt: (io.now ? new Date(io.now) : new Date()).toISOString(), stocks, costNote: 'Returns are before costs; a BTST round trip costs roughly 0.25% (delivery STT both sides + charges).', bands };
}
// hook used by www/localscan.js (agent A, postclose job): BtstCore.evaluate({getBars (Yahoo symbols), syms, nifty, onProgress, shouldStop})
async function evaluate(o) {
  return run({ syms: o.syms, getBars: s => s === '^NSEI' && o.nifty ? o.nifty : o.getBars(s), progress: o.onProgress, shouldStop: o.shouldStop, yield: () => new Promise(r => setTimeout(r, 0)) });
}
return { run, evaluate, BANDS };
});
