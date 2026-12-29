/* DayTrader Desk analysis engine — pure JS, runs in the browser and in Node. */
(function (root) {
  'use strict';
  const E = {};
  const clamp = (x, a = -1, b = 1) => Math.max(a, Math.min(b, x));
  const ok = x => typeof x === 'number' && isFinite(x);

  // ---------- self-learning hooks ----------
  // MODEL: trained in CI every week on 80 NSE stocks × 5 years (tools/learn.js) — factor weight multipliers,
  // score-band calibration (how often each score band actually hit Target 1 before the stop) and setup stats.
  // LOCAL: what this phone learned from its own resolved predictions (www/learn.js), layered on top.
  E.MODEL = { v: 0, w: {}, calib: {} };
  E.LOCAL = { w: {}, calib: {} };
  E.W0 = {}; E.LBL = {}; // base weight and a readable label of every factor key seen
  E.label = k => String(E.LBL[k] || (E.MODEL.labels || {})[k] || k.replace(/^\w+: /, '')).replace(/^\w+: /, '').replace(/[+-]?\d+(\.\d+)?×/g, 'N×').replace(/[+-]?\d+(\.\d+)?%/g, 'N%').replace(/(RSI|ADX) \d+/g, '$1');
  const fkey = t => String(t).replace(/[-+]?\d+(\.\d+)?×?%?/g, '#');
  E.mult = k => { const a = E.MODEL.w[k], b = E.LOCAL.w[k]; return clamp((ok(a) ? a : 1) * (ok(b) ? b : 1), 0, 2.5); };
  E.setModel = function (m) {
    if (!m || typeof m !== 'object' || !m.v) return false;
    const w = {}; for (const [k, x] of Object.entries(m.w || {})) if (ok(x)) w[k] = clamp(x, 0, 2.5);
    const calib = {};
    for (const [hz, bins] of Object.entries(m.calib || {})) if (Array.isArray(bins)) calib[hz] = bins.filter(b => b && ok(b.lo) && ok(b.hi) && ok(b.p) && ok(b.n)).map(b => ({ lo: b.lo, hi: b.hi, n: b.n, p: clamp(b.p, 0, 1), ret: ok(b.ret) ? b.ret : 0, up: ok(b.up) ? b.up : null }));
    if (m.setups && typeof m.setups === 'object') for (const [k, a] of Object.entries(m.setups)) if (Array.isArray(a) && a.length === 4 && a.every(ok)) E.SETUP_STATS[k] = a;
    // research model sections (tools/research.js) — each only if well-formed; absent = today's behaviour
    const lin = {}, thresholds = {};
    for (const [hz, L] of Object.entries(m.lin || {})) if (E.linOk(L)) lin[hz] = L;
    for (const [hz, T] of Object.entries(m.thresholds || {})) if (lin[hz] && T && ok(T.buy) && ok(T.sell) && T.buy > T.sell + 4 && T.buy <= 100 && T.sell >= 0) thresholds[hz] = T;
    const btst = E.linOk(m.btst) ? m.btst : undefined;
    const candles = E.candlesOk ? E.candlesOk(m.candles) : undefined; // tools/candles_research.js: measured candle edges (absent = none proven)
    const ens = {}; for (const [hz, S] of Object.entries(m.ens || {})) if (E.ensOk(S)) ens[hz] = S; // tools/ensemble.js: multi-algorithm section (malformed horizon → dropped)
    E.MODEL = Object.assign({}, m, { w, calib, lin, thresholds, btst, candles, ens });
    return true;
  };
  E.calibBins = [0, 30, 42, 50, 58, 64, 70, 80, 101];
  E.binOf = s => { const B = E.calibBins; for (let k = 0; k < B.length - 1; k++) if (s >= B[k] && s < B[k + 1]) return k; return B.length - 2; };
  // Track record of a score (raw horizon signal) on a horizon: training prior + this phone's live results (Beta-Binomial).
  E.calib = function (hz, score) {
    const Sm = E.ensAdopted(hz) ? E.MODEL.ens[hz] : null, Lm = (E.MODEL.lin || {})[hz]; // adopted ensemble / learned model → its own score bands
    const bins = Sm && Array.isArray(Sm.calib) && Sm.calib.length ? Sm.calib : Lm && Array.isArray(Lm.calib) && Lm.calib.length ? Lm.calib : E.MODEL.calib[hz]; if (!bins || !ok(score)) return null;
    const b = bins.find(x => score >= x.lo && score < x.hi); if (!b) return null;
    const L = ((E.LOCAL.calib[hz] || [])[E.binOf(score)]) || { w: 0, l: 0, r: 0, n: 0 };
    const n0 = Math.min(b.n, 150), live = L.w + L.l;
    const p = (b.p * n0 + L.w) / (n0 + live), ret = (b.ret * n0 + L.r) / (n0 + (L.n || 0));
    return { p: Math.round(p * 100), ret: Math.round(ret * 100) / 100, n: b.n, live, liveHit: live ? Math.round(100 * L.w / live) : null, lo: b.lo, hi: b.hi, be: H[hz] ? Math.round(100 / (1 + H[hz].t1)) : 40 };
  };

  // ---------- indicators ----------
  function ema(a, n) {
    const o = new Array(a.length).fill(NaN), k = 2 / (n + 1);
    let p = NaN, s = 0, c = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      if (!ok(x)) { o[i] = p; continue; }
      if (!ok(p)) { s += x; c++; if (c === n) { p = s / n; o[i] = p; } }
      else { p = x * k + p * (1 - k); o[i] = p; }
    }
    return o;
  }
  function sma(a, n) {
    const o = new Array(a.length).fill(NaN); let s = 0;
    for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; }
    return o;
  }
  function wilder(a, n) { // Wilder smoothing (RMA)
    const o = new Array(a.length).fill(NaN); let p = NaN, s = 0, c = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i]; if (!ok(x)) continue;
      if (!ok(p)) { s += x; c++; if (c === n) { p = s / n; o[i] = p; } }
      else { p = (p * (n - 1) + x) / n; o[i] = p; }
    }
    return o;
  }
  function rsi(c, n = 14) {
    const g = [NaN], l = [NaN];
    for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g.push(Math.max(d, 0)); l.push(Math.max(-d, 0)); }
    const ag = wilder(g, n), al = wilder(l, n);
    return ag.map((x, i) => ok(x) ? (al[i] === 0 ? (x === 0 ? 50 : 100) : 100 - 100 / (1 + x / al[i])) : NaN); // flat series = neutral 50, not "overbought" 100
  }
  function trueRange(h, l, c) { return h.map((x, i) => i ? Math.max(x - l[i], Math.abs(x - c[i - 1]), Math.abs(l[i] - c[i - 1])) : x - l[i]); }
  function atr(h, l, c, n = 14) { return wilder(trueRange(h, l, c), n); }
  function macd(c) {
    const a = ema(c, 12), b = ema(c, 26), line = a.map((x, i) => x - b[i]);
    const sig = ema(line, 9); return { line, sig, hist: line.map((x, i) => x - sig[i]) };
  }
  function adx(h, l, c, n = 14) {
    const pdm = [NaN], mdm = [NaN];
    for (let i = 1; i < h.length; i++) {
      const up = h[i] - h[i - 1], dn = l[i - 1] - l[i];
      pdm.push(up > dn && up > 0 ? up : 0); mdm.push(dn > up && dn > 0 ? dn : 0);
    }
    const tr = trueRange(h, l, c); tr[0] = NaN;
    const str = wilder(tr, n), sp = wilder(pdm, n), sm = wilder(mdm, n);
    const pdi = sp.map((x, i) => 100 * x / str[i]), mdi = sm.map((x, i) => 100 * x / str[i]);
    const dx = pdi.map((x, i) => ok(x) && x + mdi[i] > 0 ? 100 * Math.abs(x - mdi[i]) / (x + mdi[i]) : NaN);
    return { adx: wilder(dx, n), pdi, mdi };
  }
  function supertrend(h, l, c, at, m = 3) {
    const dir = new Array(c.length).fill(0), line = new Array(c.length).fill(NaN);
    let ub = NaN, lb = NaN, d = 1;
    for (let i = 0; i < c.length; i++) {
      if (!ok(at[i])) continue;
      const mid = (h[i] + l[i]) / 2, bu = mid + m * at[i], bl = mid - m * at[i];
      ub = ok(ub) && (bu > ub && c[i - 1] <= ub) ? ub : bu;
      lb = ok(lb) && (bl < lb && c[i - 1] >= lb) ? lb : bl;
      if (d === 1 && c[i] < lb) d = -1; else if (d === -1 && c[i] > ub) d = 1;
      dir[i] = d; line[i] = d === 1 ? lb : ub;
    }
    return { dir, line };
  }
  function bbWidth(c, n = 20) {
    const m = sma(c, n);
    return c.map((_, i) => {
      if (i < n - 1) return NaN; let s = 0;
      for (let j = i - n + 1; j <= i; j++) s += (c[j] - m[i]) ** 2;
      return 4 * Math.sqrt(s / n) / m[i];
    });
  }
  const maxIn = (a, s, e) => { let m = -Infinity; for (let i = Math.max(0, s); i <= e; i++) m = Math.max(m, a[i]); return m; };
  const minIn = (a, s, e) => { let m = Infinity; for (let i = Math.max(0, s); i <= e; i++) m = Math.min(m, a[i]); return m; };

  E.indicators = function (D) {
    const { h, l, c, v } = D;
    const at = atr(h, l, c), m = macd(c), ad = adx(h, l, c);
    return {
      D, n: c.length, atr: at, rsi: rsi(c), macd: m, adx: ad.adx, pdi: ad.pdi, mdi: ad.mdi,
      st: supertrend(h, l, c, wilder(trueRange(h, l, c), 10), 3), bbw: bbWidth(c),
      e9: ema(c, 9), e21: ema(c, 21), e20: ema(c, 20), e50: ema(c, 50), e150: ema(c, 150), e200: ema(c, 200),
      v20: sma(v.map(x => x || 0), 20),
    };
  };


  // ---------- setups (use bars up to index i only) ----------
  function pivotsUpTo(D, i0, i1, k) { // confirmed pivots need k bars after them, all <= i1
    const hi = [], lo = [];
    for (let j = Math.max(i0, k); j <= i1 - k; j++) {
      let H1 = true, L1 = true;
      for (let m = j - k; m <= j + k; m++) { if (m < j ? D.h[m] >= D.h[j] : D.h[m] > D.h[j]) H1 = false; if (m < j ? D.l[m] <= D.l[j] : D.l[m] < D.l[j]) L1 = false; }
      if (H1) hi.push(j); if (L1) lo.push(j);
    }
    return { hi, lo };
  }
  // ATR with a floor so flat / illiquid series (ATR ≈ 0) can't produce zero-width stops or divide-by-zero
  const atrAt = (I, i, px) => { const a = I.atr[i], f = Math.abs(px) * 0.002; return ok(a) && a > f ? a : f || 1e-6; };
  const HOLD = { intraday: 'Intraday · today only', swing: 'Swing · 3–10 trading days', short: 'Short term · 2–6 weeks', medium: 'Medium term · 2–6 months' };
  // Make a trade idea internally consistent: stop and target on the right side of the entry, reward:risk within [1, 6].
  // R:R > 6: the stop is inside normal noise → widen it (to at most 1 ATR), then cap an over-ambitious target at 6R.
  // R:R < 1: setups are dropped (not worth taking); chart patterns (tighten=true) keep a textbook stop down to 0.75R, below that
  // the stop is trailed to 1R if that still leaves ≥ 0.5 ATR of room, else the pattern is treated as played out.
  // Returns false when the idea is not tradable any more (stop already hit, target already reached, nothing left to gain).
  function tradeSanity(x, px, at, R, tighten, tick) {
    if (!x.b || !ok(x.stop) || !ok(x.target)) return !x.b || (x.stop == null && x.target == null);
    const b = x.b, e = ok(x.entry) ? x.entry : px;
    let risk = b * (e - x.stop), rew = b * (x.target - e), moved = false;
    if (!(risk > 0) || !(rew > 0)) return false;
    if (rew / risk > 6) {
      if (risk < at) { risk = Math.min(at, Math.max(risk, rew / 6)); moved = true; }
      if (rew / risk > 6) { rew = 6 * risk; moved = true; }
    } else if (rew / risk < 1) {
      if (!tighten || rew < 0.5 * at) return false;
      // chart patterns: a textbook stop at 0.75–1R is kept (a double bottom bought at the neckline is ~0.9R by construction and
      // tightening would put the stop inside the pattern's own lows); below 0.75R price has run toward the target → trail to 1R
      if (rew / risk < 0.75) { risk = rew; moved = true; }
    }
    if (moved) { x.stop = R(e - b * risk); x.target = R(e + b * rew); }
    const rk = b * (e - x.stop); let rw = b * (x.target - e);
    if (rk > 0 && rw / rk > 6.001) { x.target = +(e + b * Math.floor(6 * rk / tick) * tick).toFixed(2); rw = b * (x.target - e); } // tick rounding pushed it past 6R
    if (!(rk > 0) || !(rw > 0)) return false;
    x.rr = Math.round(rw / rk * 100) / 100;
    return true;
  }
  const b2rr = (x, s0, t0) => { const e = x.entry; const r = Math.abs(t0 - e) / Math.max(1e-9, Math.abs(e - s0)); return r < 1 ? 'below 1' : r.toFixed(1); };
  // Execution hint for a daily-chart idea: a pending trigger confirmed on a 15-min close, a limit on a pullback, or a market entry with a no-chase rule.
  function triggerText(x, px, R) {
    if (!x.b || !ok(x.stop)) return undefined;
    const e = ok(x.entry) ? x.entry : px, b = x.b, risk = Math.abs(e - x.stop), buy = b > 0 ? 'Buy' : 'Sell', gap = Math.max(risk * 0.15, Math.abs(px) * 0.001);
    if (b * (e - px) > gap) return `${buy} ${b > 0 ? 'above' : 'below'} ${R(e)} on a 15-min close`;
    if (b * (px - e) > gap) return `${buy} on a ${b > 0 ? 'dip' : 'bounce'} to ${R(e)} (limit order); cancel if ${R(x.stop)} trades first`;
    return `${buy} near ${R(e)}; skip if it opens ${b > 0 ? 'above' : 'below'} ${R(e + b * 0.5 * risk)} (don't chase)`;
  }
  E.setups = function (I, i, tick = 0.05) {
    i = i == null ? I.n - 1 : i;
    const D = I.D, c = D.c, h = D.h, l = D.l, o = D.o, v = D.v, out = [];
    if (i < 60 || !ok(I.atr[i]) || !ok(c[i])) return out;
    const R = x => roundTick(x, tick), px = c[i], at = atrAt(I, i, px), rngPos = h[i] > l[i] ? (c[i] - l[i]) / (h[i] - l[i]) : 0.5; // close location in today's bar, 0..1
    const SHORT_TF = { TREND: 1, VCP: 1, PRE: 1 };
    const add = (s) => {
      s.q = Math.round(clamp(s.q, 0, 100));
      if (s.entry != null || s.stop != null || s.target != null) {
        if ([s.entry, s.stop, s.target].some(x => x != null && !ok(x))) return; // NaN guard
        if (!tradeSanity(s, px, at, R, false, tick)) return;
        const tg = triggerText(s, px, R); if (tg) s.trigger = tg;
      }
      const tf = SHORT_TF[s.k] && s.n !== 'Pullback to 20 EMA in uptrend' && s.n !== 'Rally into 20 EMA in downtrend' ? 'short' : 'swing';
      s.hz = tf; s.timeframe = HOLD[tf];
      out.push(s);
    };
    const pv = pivotsUpTo(D, i - 120, i, 3);
    const lastH = pv.hi.slice(-3), lastL = pv.lo.slice(-3);
    // --- SMC: structure, BOS / CHoCH ---
    if (lastH.length >= 2 && lastL.length >= 2) {
      const [h1, h2] = lastH.slice(-2), [l1, l2] = lastL.slice(-2);
      const upStruct = h[h2] > h[h1] && l[l2] > l[l1], dnStruct = h[h2] < h[h1] && l[l2] < l[l1];
      const brokeUp = c[i] > h[h2] && c[i - 1] <= h[h2], brokeDn = c[i] < l[l2] && c[i - 1] >= l[l2];
      const chochUp = dnStruct || (!upStruct && h[h2] < h[h1]);
      // a bullish BOS is a trend-continuation signal: only meaningful above the 200 EMA (it showed no edge overall)
      if (brokeUp && (chochUp || c[i] > I.e200[i])) {
        const choch = chochUp;
        // order block = last red candle before the impulse that broke structure
        let ob = -1; for (let j = i - 1; j > Math.max(l2, i - 15) - 1; j--) if (c[j] < o[j]) { ob = j; break; }
        const stop = ob >= 0 ? l[ob] - 0.1 * at : l[l2] - 0.1 * at;
        add({ n: choch ? 'SMC: Change of character (bullish)' : 'SMC: Break of structure (bullish)', k: 'SMC', b: 1, q: (choch ? 62 : 70) + (I.v20[i - 1] && v[i] > 1.3 * I.v20[i - 1] ? 12 : 0) + (c[i] > I.e50[i] ? 8 : -8),
          note: `Closed above swing high ${R(h[h2])}.${ob >= 0 ? ` Order block ${R(l[ob])}–${R(h[ob])}: best entry on a retest.` : ''}`, entry: R(ob >= 0 ? Math.min(h[ob], px) : px), stop: R(stop), target: R(px + 2 * (px - stop)) });
      }
      if (brokeDn) {
        const choch = upStruct || (!dnStruct && l[l2] > l[l1]);
        let ob = -1; for (let j = i - 1; j > Math.max(h2, i - 15) - 1; j--) if (c[j] > o[j]) { ob = j; break; }
        const stop = ob >= 0 ? h[ob] + 0.1 * at : h[h2] + 0.1 * at;
        add({ n: choch ? 'SMC: Change of character (bearish)' : 'SMC: Break of structure (bearish)', k: 'SMC', b: -1, q: (choch ? 62 : 70) + (I.v20[i - 1] && v[i] > 1.3 * I.v20[i - 1] ? 12 : 0) + (c[i] < I.e50[i] ? 8 : -8),
          note: `Closed below swing low ${R(l[l2])}.${ob >= 0 ? ` Supply order block ${R(l[ob])}–${R(h[ob])}.` : ''}`, entry: R(ob >= 0 ? Math.max(l[ob], px) : px), stop: R(stop), target: R(px - 2 * (stop - px)) });
      }
      // --- liquidity sweep (stop hunt) ---
      const swL = Math.min(...lastL.map(j => l[j])), swH = Math.max(...lastH.map(j => h[j]));
      // sweep must close back with a rejection wick (close in the upper/lower half of the bar)
      // target = most recent swing high/low beyond price that pays at least 1R (next liquidity pool)
      const pool = (lst, b, e, risk) => { const xs = lst.slice().reverse().map(j => (b > 0 ? h : l)[j]).filter(x => b * (x - e) > 0); const f = xs.find(x => b * (x - e) >= risk); return f !== undefined ? f : xs[0]; };
      if (l[i] < l[l2] && c[i] > l[l2] && c[i] > o[i] && rngPos >= 0.5) {
        const st = l[i] - 0.1 * at, tg = pool(pv.hi, 1, px, px - st);
        if (tg != null) add({ n: 'SMC: Liquidity sweep below lows', k: 'SMC', b: 1, q: 60 + (c[i] > I.e200[i] ? 12 : 0) + (l[i] <= swL ? 6 : 0), note: `Took stops under ${R(l[l2])} and closed back above. Classic reversal trigger.`, entry: R(px), stop: R(st), target: R(tg) });
      }
      if (h[i] > h[h2] && c[i] < h[h2] && c[i] < o[i] && rngPos <= 0.5) {
        const st = h[i] + 0.1 * at, tg = pool(pv.lo, -1, px, st - px);
        if (tg != null) add({ n: 'SMC: Liquidity sweep above highs', k: 'SMC', b: -1, q: 60 + (c[i] < I.e200[i] ? 12 : 0) + (h[i] >= swH ? 6 : 0), note: `Ran stops above ${R(h[h2])} and closed back below.`, entry: R(px), stop: R(st), target: R(tg) });
      }
    }
    // --- SMC: unfilled fair value gaps near price ---
    for (let j = i; j >= Math.max(2, i - 25); j--) {
      if (l[j] > h[j - 2]) { // bullish FVG between h[j-2] and l[j]
        const top = l[j], bot = h[j - 2]; let filled = false; for (let m = j + 1; m <= i; m++) if (l[m] <= bot) { filled = true; break; }
        if (!filled && l[i] <= top && c[i] >= bot && j < i - 1) { add({ n: 'SMC: Retest of bullish fair value gap', k: 'SMC', b: 1, q: 58 + (c[i] > I.e50[i] ? 12 : 0) + (c[i] > o[i] ? 6 : 0), note: `Price is inside the imbalance ${R(bot)}–${R(top)}. Buyers often defend it.`, entry: R(px), stop: R(bot - 0.3 * at), target: R(Math.max(...h.slice(j, i + 1))) }); break; }
      }
      if (h[j] < l[j - 2]) {
        const top = l[j - 2], bot = h[j]; let filled = false; for (let m = j + 1; m <= i; m++) if (h[m] >= top) { filled = true; break; }
        if (!filled && h[i] >= bot && c[i] <= top && j < i - 1) { add({ n: 'SMC: Retest of bearish fair value gap', k: 'SMC', b: -1, q: 58 + (c[i] < I.e50[i] ? 12 : 0) + (c[i] < o[i] ? 6 : 0), note: `Price is inside the imbalance ${R(bot)}–${R(top)}. Sellers often defend it.`, entry: R(px), stop: R(top + 0.3 * at), target: R(Math.min(...l.slice(j, i + 1))) }); break; }
      }
    }
    // --- Minervini trend template ---
    const hi52 = maxIn(h, i - 251, i), lo52 = minIn(l, i - 251, i);
    const tt = [c[i] > I.e150[i] && c[i] > I.e200[i], I.e150[i] > I.e200[i], i >= 20 && I.e200[i] > I.e200[i - 20], I.e50[i] > I.e150[i], c[i] > I.e50[i], c[i] >= 1.25 * lo52, c[i] >= 0.75 * hi52];
    const ttN = tt.filter(Boolean).length;
    if (I.n > 210 && ttN === 7) add({ n: 'Stage 2 uptrend (Minervini template)', k: 'TREND', b: 1, q: 66 + Math.min(14, (c[i] / hi52 - 0.75) * 56), note: 'All 7 trend-template rules pass: the stock is in a leadership uptrend.' });
    // --- VCP ---
    if (ttN >= 6) {
      const base = pivotsUpTo(D, i - 65, i, 2);
      const seq = [...base.hi.map(j => [j, 'H']), ...base.lo.map(j => [j, 'L'])].sort((a, b) => a[0] - b[0]);
      const depths = []; let lastHi = null;
      for (const [j, k] of seq) { if (k === 'H') lastHi = j; else if (lastHi != null) { depths.push({ d: (h[lastHi] - l[j]) / h[lastHi], hi: lastHi, lo: j }); lastHi = null; } }
      const dd = depths.slice(-4);
      let contracting = dd.length >= 2; for (let k = 1; k < dd.length; k++) if (dd[k].d > dd[k - 1].d * 0.95) contracting = false;
      if (contracting && dd[dd.length - 1].d < 0.12) {
        const pivot = maxIn(h, dd[dd.length - 1].hi, i), lastLow = l[dd[dd.length - 1].lo];
        const v10 = v.slice(i - 9, i + 1).reduce((a, b) => a + b, 0) / 10, v50 = v.slice(i - 49, i + 1).reduce((a, b) => a + b, 0) / 50;
        const dry = v50 > 0 && v10 < 0.85 * v50, near = c[i] >= pivot * 0.92, brk = c[i] > pivot * 0.999 && I.v20[i - 1] && v[i] > 1.4 * I.v20[i - 1];
        if (near && c[i] > lastLow) add({ n: brk ? 'VCP breakout' : 'VCP (volatility contraction) forming', k: 'VCP', b: 1,
          q: 62 + dd.length * 4 + (dry ? 8 : 0) + (brk ? 10 : 0) + (ttN === 7 ? 4 : 0),
          note: `${dd.length} contractions: ${dd.map(x => (x.d * 100).toFixed(0) + '%').join(' → ')}${dry ? ', volume drying up' : ''}. ${brk ? 'Broke the pivot on volume.' : `Buy above pivot ${R(pivot)}.`}`,
          entry: R(pivot * 1.001), stop: R(lastLow * 0.995), target: R(pivot * 1.001 + 2 * (pivot * 1.001 - lastLow * 0.995)) });
      }
    }
    // --- pullback to 20 EMA in a trend ---
    if (I.e20[i] > I.e50[i] && I.e50[i] > I.e200[i] && Math.min(l[i], l[i - 1]) <= I.e20[i] * 1.01 && c[i] > I.e20[i] && I.rsi[i] > 40 && I.rsi[i] < 62)
      add({ n: 'Pullback to 20 EMA in uptrend', k: 'TREND', b: 1, q: 64 + (c[i] > o[i] ? 8 : 0) + (I.adx[i] > 25 ? 8 : 0), note: 'Trend intact; price dipped to the 20 EMA and held. Low-risk continuation entry.', entry: R(h[i]), stop: R(Math.min(l[i], l[i - 1]) - 0.2 * at), target: R(h[i] + 2 * (h[i] - Math.min(l[i], l[i - 1]) + 0.2 * at)) });
    if (I.e20[i] < I.e50[i] && I.e50[i] < I.e200[i] && Math.max(h[i], h[i - 1]) >= I.e20[i] * 0.99 && c[i] < I.e20[i] && I.rsi[i] < 60)
      add({ n: 'Rally into 20 EMA in downtrend', k: 'TREND', b: -1, q: 62 + (c[i] < o[i] ? 8 : 0) + (I.adx[i] > 25 ? 8 : 0), note: 'Downtrend intact; bounce failed at the 20 EMA.', entry: R(l[i]), stop: R(Math.max(h[i], h[i - 1]) + 0.2 * at), target: R(l[i] - 2 * (Math.max(h[i], h[i - 1]) + 0.2 * at - l[i])) });
    // --- breakout family ---
    const v20 = I.v20[i - 1], volx = v20 ? v[i] / v20 : 0;
    const lvl50 = maxIn(h, i - 50, i - 1), uptrend = c[i] > I.e50[i] && I.e50[i] > I.e200[i];
    // clean breakout: close through a 50-day high on volume, strong close, not already stretched
    // trend filter: breakouts below a falling/under 200 EMA were break-even on real data → require price above the 200 EMA
    if (c[i] > lvl50 && c[i - 1] <= lvl50 * 1.005 && volx >= 1.5 && rngPos >= 0.65 && (c[i] - lvl50) / at < 1.5 && c[i] > I.e200[i])
      add({ n: 'Clean volume breakout', k: 'BRK', b: 1, q: 64 + Math.min(10, (volx - 1.5) * 8) + (c[i] >= hi52 * 0.995 ? 8 : 0) + (uptrend ? 6 : -6), note: `Closed above the 50-day high ${R(lvl50)} on ${volx.toFixed(1)}× volume, near the day's high.`, entry: R(px), stop: R(Math.max(lvl50 - at, l[i] - 0.2 * at)), target: R(px + 2 * (px - Math.max(lvl50 - at, l[i] - 0.2 * at))) });
    // near breakout: coiling just under a base high with shrinking range and quiet volume
    const base = maxIn(h, i - 60, i - 3), dist = (base - c[i]) / c[i];
    if (I.n > 80 && uptrend && dist >= 0 && dist <= 0.03) {
      let a10 = 0, a50 = 0; for (let j = i - 9; j <= i; j++) a10 += (h[j] - l[j]) / c[j]; for (let j = i - 49; j <= i; j++) a50 += (h[j] - l[j]) / c[j]; a10 /= 10; a50 /= 50;
      const vq = v.slice(i - 9, i + 1).reduce((x, y) => x + y, 0) / 10 < 0.9 * (I.v20[i] || 1e18), tight = a10 < 0.8 * a50;
      if (tight || vq) add({ n: 'Near breakout (coiling under resistance)', k: 'PRE', b: 1, q: 58 + (tight ? 9 : 0) + (vq ? 7 : 0) + (base >= hi52 * 0.99 ? 6 : 0) + (dist < 0.015 ? 4 : 0),
        note: `${(dist * 100).toFixed(1)}% below resistance ${R(base)}${tight ? ', ranges tightening' : ''}${vq ? ', volume drying up' : ''}. Buy only on a close above ${R(base)}.`, entry: R(base * 1.002), stop: R(minIn(l, i - 9, i) - 0.1 * at), target: R(base * 1.002 + 2 * (base * 1.002 - minIn(l, i - 9, i) + 0.1 * at)) });
    }
    // pocket pivot: up-day volume beats every down-day volume of the last 10 sessions, in an uptrend
    let maxDn = 0; for (let j = i - 10; j < i; j++) if (c[j] < c[j - 1]) maxDn = Math.max(maxDn, v[j]);
    if (uptrend && c[i] > c[i - 1] && rngPos >= 0.5 && maxDn > 0 && v[i] > maxDn && Math.abs(c[i] - I.e20[i]) / I.e20[i] < 0.05) // close in the upper half (Morales/Kacher)
      add({ n: 'Pocket pivot', k: 'BRK', b: 1, q: 62 + (rngPos > 0.7 ? 6 : 0) + (volx > 1.5 ? 6 : 0), note: `Up-day volume beat every down-day volume of the last 10 sessions: institutional buying near the 20 EMA.`, entry: R(px), stop: R(Math.min(l[i], I.e20[i]) - 0.3 * at), target: R(px + 2 * (px - Math.min(l[i], I.e20[i]) + 0.3 * at)) });
    // gap and go / gap down
    if (o[i] > h[i - 1] * 1.01 && c[i] > o[i] && volx > 1.5) add({ n: 'Gap-up and go', k: 'GAP', b: 1, q: 60 + (rngPos > 0.75 ? 8 : 0) + (uptrend ? 6 : 0), note: `Gapped above yesterday's high and kept rising on ${volx.toFixed(1)}× volume. Gap low ${R(h[i - 1])} should hold.`, entry: R(px), stop: R(h[i - 1] - 0.2 * at), target: R(px + 2 * (px - h[i - 1] + 0.2 * at)) });
    if (o[i] < l[i - 1] * 0.99 && c[i] < o[i] && volx > 1.5) add({ n: 'Gap-down and go', k: 'GAP', b: -1, q: 60 + (rngPos < 0.25 ? 8 : 0) + (!uptrend ? 6 : 0), note: `Gapped below yesterday's low and kept falling on ${volx.toFixed(1)}× volume.`, entry: R(px), stop: R(l[i - 1] + 0.2 * at), target: R(px - 2 * (l[i - 1] + 0.2 * at - px)) });
    // --- oversold in uptrend ---
    if (I.rsi[i] < 32 && c[i] > I.e200[i] && I.e50[i] > I.e200[i]) add({ n: 'Oversold dip in long-term uptrend', k: 'MR', b: 1, q: 58 + (c[i] > o[i] ? 8 : 0), note: `RSI ${I.rsi[i] | 0} while above the 200 EMA: mean-reversion bounce setup.`, entry: R(h[i]), stop: R(l[i] - 0.5 * at), target: R(I.e20[i]) });
    for (const s of out) { const e = E.setupEdge(s.n); if (e) s.ev = e; }
    return out.sort((a, b) => (b.ev && b.ev.edge ? 1 : 0) - (a.ev && a.ev.edge ? 1 : 0) || b.q - a.q);
  };
  // Re-measured 2026-11-24 after stale-pattern fix (tools/validate.js: 40 NSE large caps, 5 years daily, walk-forward, target vs stop within 30 days).
  // [signals, target-first %, avg reward:risk]. Expectancy = p·RR − (1 − p) in R units.
  // [signals, target-first %, avg reward:risk, edge in BOTH train (40 large caps) and out-of-sample test (40 other stocks)]
  E.SETUP_STATS = {
    'Pullback to 20 EMA in uptrend': [2609, 27, 4.23, 1],
    'SMC: Retest of bullish fair value gap': [1891, 39, 2.19, 1],
    'SMC: Retest of bearish fair value gap': [1589, 29, 2.28, 0],
    'Rally into 20 EMA in downtrend': [1326, 19, 3.71, 0],
    'Pocket pivot': [1148, 34, 2.0, 0],
    'SMC: Liquidity sweep above highs': [1124, 27, 2.79, 0],
    'SMC: Liquidity sweep below lows': [1023, 34, 2.65, 1],
    'Bull flag': [813, 23, 4.17, 1],
    'SMC: Change of character (bullish)': [732, 39, 1.86, 1],
    'SMC: Break of structure (bullish)': [712, 35, 1.84, 0],
    'SMC: Change of character (bearish)': [705, 25, 1.85, 0],
    'SMC: Break of structure (bearish)': [669, 22, 1.87, 0],
    'Bear flag': [653, 8, 4.41, 0],
    'Clean volume breakout': [505, 37, 2.0, 0],
    'Double top': [428, 42, 1.02, 0],
    'Double bottom': [426, 57, 1.04, 1],
    'VCP (volatility contraction) forming': [197, 21, 4.23, 0],
    'Gap-up and go': [153, 42, 2.0, 1],
    'Gap-down and go': [148, 26, 2.0, 0],
    'Oversold dip in long-term uptrend': [76, 30, 3.2, 1],
    'Head & shoulders': [70, 30, 2.22, 0],
    'Inverse head & shoulders': [58, 64, 2.25, 1],
    'Ascending triangle': [57, 40, 2.29, 1],
    'Descending triangle': [53, 31, 1.92, 0],
    'Symmetrical triangle': [40, 0, 3.47, 0],
  };
  E.setupEdge = function (name) {
    const s = E.SETUP_STATS[name]; if (!s || s[0] < 60) return null;
    const p = s[1] / 100, ev = p * Math.min(s[2], 3) - (1 - p); // cap RR so rare huge targets don't dominate
    return { n: s[0], hit: s[1], rr: s[2], ev: Math.round(ev * 100) / 100, edge: !!s[3] && ev > 0.05, be: Math.round(100 / (1 + s[2])) };
  };
  function setupScore(I, i) { // memo per indicator set + bar: swing, short and medium all ask for the same bar (identical result)
    if (I._ssi === i) return I._ssv;
    const v = setupScore0(I, i); I._ssi = i; I._ssv = v; return v;
  }
  function setupScore0(I, i) {
    const s = E.setups(I, i, 1e-9); if (!s.length) return NaN;
    const w = x => { const e = E.setupEdge(x.n); return e ? (e.edge ? Math.min(1, 0.5 + e.ev / 2) : 0) : 0.5; }; // untested setups count half, no-edge ones count zero
    const bull = Math.max(0, ...s.filter(x => x.b > 0).map(x => x.q * w(x))), bear = Math.max(0, ...s.filter(x => x.b < 0).map(x => x.q * w(x)));
    return (bull - bear) / 85;
  }

  // ---------- horizons ----------
  const H = {
    intraday: { label: 'Intraday', dur: 'Today only — square off by close', riskAtr: 0.35, t1: 1.5, t2: 2.5, hold: 1 },
    swing:    { label: 'Swing', dur: '3–10 trading days', riskAtr: 1.5, t1: 1.5, t2: 3, hold: 10, swingLook: 5 },
    short:    { label: 'Short term', dur: '2–6 weeks', riskAtr: 2.5, t1: 1.5, t2: 3, hold: 30, swingLook: 20 },
    medium:   { label: 'Medium term', dur: '2–6 months', riskAtr: 4, t1: 1.5, t2: 3, hold: 120, swingLook: 60 },
    long:     { label: 'Long term', dur: '1 year +', riskAtr: 6, t1: 2, t2: 4, hold: 250, swingLook: 120 },
  };
  E.HORIZONS = H;

  // factor = [weight, value -1..1, bullish text, bearish text]
  function factors(I, i, hz, ex) {
    ex = ex || {};
    const D = I.D, C = D.c, c = C[i], f = [];
    const add = (w, x, up, dn) => { if (!ok(x)) return; const key = hz + ': ' + fkey(up); E.W0[key] = w; E.LBL[key] = up; f.push([ex.raw ? w : w * E.mult(key), clamp(x), up, dn, key, w]); };
    const sgn = x => x > 0 ? 1 : x < 0 ? -1 : 0;
    const roc = n => i >= n ? (c / C[i - n] - 1) * 100 : NaN;
    const r = I.rsi[i], mh = I.macd.hist[i], mp = I.macd.hist[i - 1];
    const hi20 = maxIn(D.h, i - 20, i - 1), lo20 = minIn(D.l, i - 20, i - 1);
    const hi52 = maxIn(D.h, i - 251, i), lo52 = minIn(D.l, i - 251, i);
    const volx = I.v20[i - 1] > 0 ? D.v[i] / I.v20[i - 1] : NaN;
    const trendStrong = I.adx[i] > 20;
    // graded instead of ±1: same sign, but the size of the gap (in ATRs) sets the strength, so agreeing trend
    // factors don't all slam to ±1 together (that is what saturated the rating at 70+)
    const A = atrAt(I, i, c), gr = (x, k) => clamp(x / (k * A));
    const dmi = trendStrong ? sgn(I.pdi[i] - I.mdi[i]) * clamp((I.adx[i] - 15) / 15, 0, 1) : 0;
    if (hz === 'swing') {
      add(2, gr(I.e9[i] - I.e21[i], 1), 'EMA 9 above EMA 21', 'EMA 9 below EMA 21');
      add(0.75, gr(c - I.e20[i], 2), 'Price above 20 EMA', 'Price below 20 EMA');
      add(0.25, mh > 0 ? (mh > mp ? 1 : 0.3) : (mh > mp ? -0.3 : -1), 'MACD momentum rising', 'MACD momentum falling'); // IC < 0 in both test sets: near-zero weight
      add(1.5, r > 78 ? -0.5 : r > 68 ? 0.3 : r >= 50 ? 1 : r >= 40 ? -0.3 : r >= 30 ? -0.7 : 0.2, `RSI ${r | 0} in bullish zone`, r > 78 ? `RSI ${r | 0} overbought` : `RSI ${r | 0} weak`);
      add(1.5, I.st.dir[i] * (0.5 + 0.5 * clamp(Math.abs(c - I.st.line[i]) / (3 * A), 0, 1)), 'Supertrend bullish', 'Supertrend bearish');
      add(1, volx > 1.5 ? sgn(c - C[i - 1]) : 0, `Volume ${volx.toFixed(1)}× average on an up day`, `Volume ${volx.toFixed(1)}× average on a down day`);
      add(1, c > hi20 ? 1 : c < lo20 ? -1 : 0, 'Closed above 20-day high', 'Closed below 20-day low');
      add(1, gr(c - I.e50[i], 4), 'Above 50 EMA (trend support)', 'Below 50 EMA');
      // (a "chasing" penalty for stretched stocks was removed: on real data stretched stocks kept going — IC −0.04 in both test sets)
    } else if (hz === 'short') {
      add(2, gr(I.e20[i] - I.e50[i], 2.5), '20 EMA above 50 EMA', '20 EMA below 50 EMA');
      add(1.5, gr(c - I.e50[i], 4), 'Price above 50 EMA', 'Price below 50 EMA');
      add(1.5, dmi, `ADX ${I.adx[i] | 0}: strong uptrend`, `ADX ${I.adx[i] | 0}: strong downtrend`);
      add(1.5, roc(20) / 10, `+${roc(20).toFixed(1)}% in 1 month`, `${roc(20).toFixed(1)}% in 1 month`);
      add(0.5, gr(mh, 0.4), 'MACD above signal', 'MACD below signal');
      add(1, c > hi20 ? 1 : c < lo20 ? -1 : 0, '20-day breakout', '20-day breakdown');
      add(1, r > 72 ? 0 : clamp((r - 50) / 12), 'RSI supports trend', 'RSI below 50');

    } else if (hz === 'medium') {
      add(2, gr(I.e50[i] - I.e150[i], 4), '50 EMA above 150 EMA', '50 EMA below 150 EMA');
      add(1.5, gr(c - I.e150[i], 7), 'Above 30-week average', 'Below 30-week average');
      add(1.5, i >= 20 ? gr(I.e150[i] - I.e150[i - 20], 2) : NaN, '30-week average rising', '30-week average falling');
      add(1.5, roc(126) / 25, `+${roc(126).toFixed(0)}% in 6 months`, `${roc(126).toFixed(0)}% in 6 months`);
      add(1.5, hi52 > lo52 ? 2 * (c - lo52) / (hi52 - lo52) - 1 : NaN, 'Upper part of 52-week range', 'Lower part of 52-week range');
      add(1, dmi, 'Trend strength confirmed', 'Downtrend strength confirmed');
    } else if (hz === 'long') {
      add(2, gr(c - I.e200[i], 9), 'Above 200 EMA', 'Below 200 EMA');
      add(2, gr(I.e50[i] - I.e200[i], 6), 'Golden-cross structure (50 > 200)', 'Death-cross structure (50 < 200)');
      add(1.5, i >= 40 ? gr(I.e200[i] - I.e200[i - 40], 3) : NaN, '200 EMA rising', '200 EMA falling');
      add(1.5, roc(250) / 40, `+${roc(250).toFixed(0)}% over 1 year`, `${roc(250).toFixed(0)}% over 1 year`);
      add(1, (c / hi52 - 0.725) / 0.125, 'Near 52-week high', 'Far below 52-week high');
    }
    if (hz !== 'long' && hz !== 'intraday') { const ss = ex.noSetup ? NaN : setupScore(I, i); if (ok(ss) && ss !== 0) add(hz === 'medium' ? 1 : 1.75, ss, 'Active bullish setup (SMC / VCP / trend)', 'Active bearish setup (SMC / trend)'); }

    return f;
  }
  function combine(f) {
    let s = 0, w = 0; for (const x of f) { s += x[0] * x[1]; w += x[0]; }
    return w ? s / w : 0;
  }
  function intradayFactors(I, i, intra, ex) {
    const f = [], add = (w, x, up, dn) => { if (ok(x)) f.push([w, clamp(x), up, dn]); };
    add(1, combine(factors(I, i, 'swing', { noSetup: true })), 'Daily trend supportive', 'Daily trend against');

    if (!intra || !intra.c.length) { // no 5-min bars (scanner): use today's daily bar
      const D = I.D, rg = D.h[i] - D.l[i], chg = (D.c[i] / D.c[i - 1] - 1) * 100, vx = I.v20[i - 1] ? D.v[i] / I.v20[i - 1] : NaN;
      add(2, rg > 0 ? 2 * (D.c[i] - D.l[i]) / rg - 1 : NaN, 'Closing near the day high', 'Closing near the day low');
      add(1.5, chg / 2, `Up ${chg.toFixed(2)}% today`, `Down ${Math.abs(chg).toFixed(2)}% today`);
      add(1, ok(vx) ? clamp((vx - 1) * Math.sign(chg)) : NaN, `Volume ${ok(vx) ? vx.toFixed(1) : ''}× normal behind the move`, `Volume ${ok(vx) ? vx.toFixed(1) : ''}× normal behind the drop`);
      return f;
    }
    const T = intra, n = T.c.length, last = T.c[n - 1];
    // today's bars
    const day = T.day[n - 1]; let s0 = n - 1; while (s0 > 0 && T.day[s0 - 1] === day) s0--;
    let pv = 0, vv = 0; for (let j = s0; j < n; j++) { const tp = (T.h[j] + T.l[j] + T.c[j]) / 3; pv += tp * (T.v[j] || 0); vv += T.v[j] || 0; }
    const vwap = vv ? pv / vv : NaN;
    const e9 = ema(T.c, 9), e21 = ema(T.c, 21), r = rsi(T.c)[n - 1];
    const orEnd = Math.min(n - 1, s0 + 2);
    const orH = maxIn(T.h, s0, orEnd), orL = minIn(T.l, s0, orEnd);
    const prevClose = s0 > 0 ? T.c[s0 - 1] : NaN, chg = (last / prevClose - 1) * 100;
    add(2, Math.sign(last - vwap), 'Trading above VWAP', 'Trading below VWAP');
    add(1.5, Math.sign(e9[n - 1] - e21[n - 1]), '5-min EMA 9 > 21', '5-min EMA 9 < 21');
    add(1, r >= 55 && r <= 75 ? 1 : r > 75 ? 0 : r < 45 ? -1 : 0, `5-min RSI ${r | 0} strong`, `5-min RSI ${r | 0} weak`);
    if (n - 1 > orEnd) add(1.5, last > orH ? 1 : last < orL ? -1 : 0, 'Above opening range (ORB long)', 'Below opening range (ORB short)');
    add(1, chg / 2, `Up ${chg.toFixed(2)}% today`, `Down ${Math.abs(chg).toFixed(2)}% today`);
    f.vwap = vwap; f.orH = orH; f.orL = orL;
    return f;
  }

  // ---------- levels ----------
  function roundTick(x, tick) { return +(Math.round(x / tick) * tick).toFixed(2); }
  function levels(I, i, hz, dir, tick, price) {
    const P = H[hz], D = I.D, at = atrAt(I, i, price);
    let risk = Math.max(P.riskAtr * at, tick);
    if (P.swingLook) { // structure stop: recent swing low/high if within 1–2.5× the ATR risk band
      const s = dir > 0 ? minIn(D.l, i - P.swingLook, i) : maxIn(D.h, i - P.swingLook, i);
      const r2 = Math.abs(price - s) * 1.005;
      if (r2 > 0.6 * risk && r2 < 1.6 * risk) risk = r2;
    }
    const e = price, sl = e - dir * risk;
    return {
      entry: roundTick(e, tick), stop: roundTick(sl, tick),
      t1: roundTick(e + dir * P.t1 * risk, tick), t2: roundTick(e + dir * P.t2 * risk, tick),
      riskPct: risk / e * 100, rr1: P.t1, rr2: P.t2,
    };
  }

  // ---------- research features + learned linear model (single source of truth for tools/research.js and the app) ----------
  // Registry: {k, scope, lbl, f(X)}. scope 'stock' = from the stock's own daily bars (works on the phone for any stock);
  // 'mkt' = needs Nifty bars aligned to the stock (opts.idx / E.CTX.idx); 'xs' = cross-sectional value attached by a scan
  // (opts.xs / ctx.xs, e.g. a rank across the universe that day). X = {D, I, i, c, A (ATR), m: {c, e200} | null, xs}.
  // Engine factor values enter as 'f.<factor key>' (0 when the factor did not fire, exactly like combine() sees it).
  // To add a feature: one feat(...) line here; research.js picks it up automatically (and the app can use it once adopted).
  E.CTX = {};
  E.FEATS = [];
  const feat = (k, scope, lbl, f) => E.FEATS.push({ k, scope, lbl, f });
  const cAgo = (X, n) => X.i >= n ? X.D.c[X.i - n] : NaN;
  const avgOf = (X, n, fn) => { if (X.i < n) return NaN; let s = 0; for (let j = X.i - n + 1; j <= X.i; j++) s += fn(j); return s / n; };
  const mAgo = (X, n) => X.m && X.i >= n ? X.m.c[X.i - n] : NaN;
  feat('mom1', 'stock', '1-month return', X => X.c / cAgo(X, 21) - 1);
  feat('mom3', 'stock', '3-month momentum (skip last month)', X => cAgo(X, 21) / cAgo(X, 84) - 1);
  feat('mom6', 'stock', '6-month momentum (skip last month)', X => cAgo(X, 21) / cAgo(X, 147) - 1);
  feat('mom12', 'stock', '12-month momentum (skip last month)', X => cAgo(X, 21) / cAgo(X, 252) - 1);
  feat('hi52', 'stock', 'Distance from 52-week high', X => X.i >= 120 ? X.c / maxIn(X.D.h, X.i - 251, X.i) - 1 : NaN);
  feat('dd52', 'stock', 'Drawdown from 52-week closing high', X => X.i >= 120 ? X.c / maxIn(X.D.c, X.i - 251, X.i) - 1 : NaN);
  feat('lo52', 'stock', 'Distance above 52-week low', X => X.i >= 120 ? X.c / minIn(X.D.l, X.i - 251, X.i) - 1 : NaN);
  feat('atrp', 'stock', 'Volatility (ATR % of price)', X => X.A / X.c * 100);
  feat('vcr', 'stock', 'Volatility contraction (10d / 60d range)', X => { const r = j => (X.D.h[j] - X.D.l[j]) / X.D.c[j]; const a = avgOf(X, 10, r), b = avgOf(X, 60, r); return b > 0 ? a / b : NaN; });
  feat('volTr', 'stock', 'Volume trend (20d / 60d)', X => { const v = j => X.D.v[j] || 0; const a = avgOf(X, 20, v), b = avgOf(X, 60, v); return b > 0 ? Math.log(a / b) : NaN; });
  feat('volx', 'stock', "Today's volume vs 20d average", X => X.I.v20[X.i - 1] > 0 ? Math.log(Math.max(0.05, X.D.v[X.i] / X.I.v20[X.i - 1])) : NaN);
  feat('volx5', 'stock', 'Volume vs 20d average, 5-day mean', X => X.i >= 25 && X.I.v20[X.i - 5] > 0 ? Math.log(Math.max(0.05, avgOf(X, 5, j => X.D.v[j] || 0) / X.I.v20[X.i - 5])) : NaN);
  feat('d20', 'stock', 'Distance from 20 EMA (ATRs)', X => (X.c - X.I.e20[X.i]) / X.A);
  feat('d50', 'stock', 'Distance from 50 EMA (ATRs)', X => (X.c - X.I.e50[X.i]) / X.A);
  feat('d200', 'stock', 'Distance from 200 EMA (ATRs)', X => (X.c - X.I.e200[X.i]) / X.A);
  feat('e50slope', 'stock', '50 EMA slope over 20d (ATRs)', X => X.i >= 20 ? (X.I.e50[X.i] - X.I.e50[X.i - 20]) / X.A : NaN);
  feat('clv', 'stock', 'Close location in the day range', X => { const r = X.D.h[X.i] - X.D.l[X.i]; return r > 0 ? (X.c - X.D.l[X.i]) / r : 0.5; });
  feat('clv5', 'stock', 'Close location, 5-day average', X => avgOf(X, 5, j => { const r = X.D.h[j] - X.D.l[j]; return r > 0 ? (X.D.c[j] - X.D.l[j]) / r : 0.5; }));
  feat('gap1', 'stock', "Today's opening gap", X => X.i >= 1 ? (X.D.o[X.i] / X.D.c[X.i - 1] - 1) * 100 : NaN);
  feat('gapAvg20', 'stock', 'Average opening gap, 20d', X => X.i >= 21 ? avgOf(X, 20, j => (X.D.o[j] / X.D.c[j - 1] - 1) * 100) : NaN);
  feat('gapAbs20', 'stock', 'Average absolute gap, 20d', X => X.i >= 21 ? avgOf(X, 20, j => Math.abs(X.D.o[j] / X.D.c[j - 1] - 1) * 100) : NaN);
  feat('ret1', 'stock', "Today's return", X => (X.c / cAgo(X, 1) - 1) * 100);
  feat('ret5', 'stock', '5-day return', X => (X.c / cAgo(X, 5) - 1) * 100);
  feat('turn', 'stock', 'Liquidity (log10 ₹ turnover, 20d)', X => { const t = avgOf(X, 20, j => X.D.c[j] * (X.D.v[j] || 0)); return t > 0 ? Math.log10(t) : NaN; });
  feat('rsi', 'stock', 'RSI 14', X => X.I.rsi[X.i]);
  feat('adx', 'stock', 'ADX 14', X => X.I.adx[X.i]);
  feat('bbw', 'stock', 'Bollinger band width', X => X.I.bbw[X.i]);
  feat('max20', 'stock', 'Largest daily gain in 20d (lottery)', X => { if (X.i < 21) return NaN; let m = -Infinity; for (let j = X.i - 19; j <= X.i; j++) m = Math.max(m, X.D.c[j] / X.D.c[j - 1] - 1); return m * 100; });
  feat('upr20', 'stock', 'Share of up days, 20d', X => X.i >= 21 ? avgOf(X, 20, j => X.D.c[j] > X.D.c[j - 1] ? 1 : 0) : NaN);
  feat('pos20', 'stock', 'Position in the 20-day range', X => { const a = maxIn(X.D.h, X.i - 19, X.i), b = minIn(X.D.l, X.i - 19, X.i); return a > b ? (X.c - b) / (a - b) : 0.5; });
  feat('rs1', 'mkt', 'Relative strength vs Nifty, 1m', X => (X.c / cAgo(X, 21)) / (X.m ? X.m.c[X.i] / mAgo(X, 21) : NaN) - 1);
  feat('rs3', 'mkt', 'Relative strength vs Nifty, 3m', X => (X.c / cAgo(X, 63)) / (X.m ? X.m.c[X.i] / mAgo(X, 63) : NaN) - 1);
  feat('rs6', 'mkt', 'Relative strength vs Nifty, 6m', X => (X.c / cAgo(X, 126)) / (X.m ? X.m.c[X.i] / mAgo(X, 126) : NaN) - 1);
  feat('mkt200', 'mkt', 'Nifty above its 200 EMA (regime)', X => X.m && ok(X.m.c[X.i]) && ok(X.m.e200[X.i]) ? (X.m.c[X.i] > X.m.e200[X.i] ? 1 : 0) : NaN);
  feat('mktRet20', 'mkt', 'Nifty 1-month return (regime)', X => X.m ? (X.m.c[X.i] / mAgo(X, 20) - 1) * 100 : NaN);
  for (const [k, lbl] of [['xs.mom3R', '3m momentum rank in the universe'], ['xs.mom6R', '6m momentum rank in the universe'], ['xs.rs3R', 'RS vs Nifty 3m rank in the universe'],
    ['xs.secMom3', 'Sector 3m momentum (average)'], ['xs.secMom3R', 'Sector 3m momentum rank'], ['xs.breadth50', 'Breadth: % of universe above 50 EMA']])
    feat(k, 'xs', lbl, X => X.xs && ok(X.xs[k]) ? X.xs[k] : NaN);
  // delivery % (NSE sec_bhavdata_full DELIV_PER; LDB series 'DELIV:<SYM>' with c = delivery %) — scope 'dlv': research only offers these
  // to the models once enough history has accumulated (tools/research.js DLV_MIN_MONTHS); X.dv = E.alignSeries(D, DELIV) (NaN = no data that day)
  feat('dlvP', 'dlv', 'Delivery % (today)', X => X.dv ? X.dv[X.i] : NaN);
  feat('dlvR', 'dlv', 'Delivery % vs its 20-day average', X => { if (!X.dv || X.i < 20 || !ok(X.dv[X.i])) return NaN; let s = 0, n = 0; for (let j = X.i - 20; j < X.i; j++) if (ok(X.dv[j])) { s += X.dv[j]; n++; } return n >= 10 && s > 0 ? X.dv[X.i] / (s / n) : NaN; });
  feat('dlv5', 'dlv', 'Delivery %, 5-day average', X => { if (!X.dv || X.i < 5) return NaN; let s = 0, n = 0; for (let j = X.i - 4; j <= X.i; j++) if (ok(X.dv[j])) { s += X.dv[j]; n++; } return n >= 3 ? s / n : NaN; });
  // any daily series S {t, c} aligned to D by IST date, no carry-forward (missing day → NaN)
  E.alignSeries = function (D, S) {
    if (!S || !S.c || !S.t) return null;
    const mp = new Map(); for (let j = 0; j < S.c.length; j++) mp.set(String(dayKey(S, j)), S.c[j]);
    return Array.from(D.t, (_, j) => { const x = mp.get(String(dayKey(D, j))); return ok(x) ? x : NaN; });
  };
  // Nifty (or any index) daily bars aligned to D's bars by IST date; e200 for the regime feature
  const dayKey = (D, j) => D.day && D.day[j] ? D.day[j] : Math.floor((D.t[j] + 19800) / 86400);
  E.alignMarket = function (D, M) {
    if (!M || !M.c || !M.t) return null;
    const mp = new Map(); for (let j = 0; j < M.c.length; j++) mp.set(String(dayKey(M, j)), M.c[j]);
    const c = D.t.map((_, j) => { const x = mp.get(String(dayKey(D, j))); return ok(x) ? x : NaN; });
    for (let j = 1; j < c.length; j++) if (!ok(c[j])) c[j] = c[j - 1]; // holiday mismatch: carry the last index close
    return { c, e200: ema(c, 200) };
  };
  // feature vector at bar i. ctx: {fv: {factorKey: value}, m: alignMarket(...) | null, xs: {...} | null}
  E.features = function (I, i, ctx = {}) {
    const c = I.D.c[i], X = { D: I.D, I, i, c, A: atrAt(I, i, c), m: ctx.m || null, xs: ctx.xs || null, dv: ctx.dv || null }, F = {};
    for (const q of E.FEATS) { let x; try { x = q.f(X); } catch (e) { x = NaN; } F[q.k] = ok(x) ? x : NaN; }
    for (const [k, x] of Object.entries(ctx.fv || {})) F['f.' + k] = ok(x) ? x : 0;
    return F;
  };
  // feature vector at an earlier bar j (no news, no cross-sectional values — research.js records exactly this for every lag), plus the
  // rule score of every horizon at that bar. ctx: {m: alignMarket(...) | null, hz: horizons whose factors enter fv (default all four)}
  const LIN_HZ = ['swing', 'short', 'medium', 'long'];
  E.featuresAt = function (I, j, ctx = {}) {
    const fv = {}, rule = {};
    for (const hz of ctx.hz || LIN_HZ) { const f = factors(I, j, hz, {}); for (const x of f) if (x[4]) fv[x[4]] = x[1]; rule[hz] = toScore(combine(f)); }
    return { F: E.features(I, j, { fv, m: ctx.m || null, dv: ctx.dv || null }), rule };
  };
  // score smoothing (model.json lin[hz].smooth = k): the learned score averages the model's raw output over the last k completed
  // bars. Absent / 1 = single bar (the original behaviour). F may be one feature object or frames [F(i), F(i-1), …].
  E.linK = L => (L && L.smooth != null ? L.smooth | 0 : 1) || 1;
  E.featScope = k => k.startsWith('f.') ? 'stock' : ((E.FEATS.find(q => q.k === k) || {}).scope || 'stock');
  // standardisation shared with research.js: winsorise to [lo, hi], z-score, cap ±5; missing → 0 for engine factors (didn't fire),
  // neutral (z = 0) for everything else
  E.zFeat = function (k, x, lo, hi, mu, sd) {
    if (!ok(x)) { if (k.startsWith('f.')) x = 0; else return 0; }
    return clamp((clamp(x, lo, hi) - mu) / (sd > 1e-12 ? sd : 1), -5, 5);
  };
  // piecewise-linear map of a raw model value onto 0–100 (research stores quantiles of the raw value → the same quantiles of the
  // current rule score, so BUY/SELL lists keep roughly their size; only the ordering changes)
  E.calMap = function (cal, x) {
    const xs = cal.x, ys = cal.y, n = xs.length; if (x <= xs[0]) return ys[0]; if (x >= xs[n - 1]) return ys[n - 1];
    let a = 0, b = n - 1; while (b - a > 1) { const m = (a + b) >> 1; if (xs[m] <= x) a = m; else b = m; }
    return xs[b] > xs[a] ? ys[a] + (ys[b] - ys[a]) * (x - xs[a]) / (xs[b] - xs[a]) : ys[a];
  };
  E.linOk = function (L) {
    if (!L || typeof L !== 'object' || !Array.isArray(L.features) || !L.features.length) return false;
    const n = L.features.length, arr = k => Array.isArray(L[k]) && L[k].length === n && L[k].every(ok);
    if (!['weights', 'mu', 'sd', 'lo', 'hi'].every(arr) || !L.cal || !Array.isArray(L.cal.x) || !Array.isArray(L.cal.y) || L.cal.x.length < 2 || L.cal.x.length !== L.cal.y.length) return false;
    if (!L.cal.x.every(ok) || !L.cal.y.every(ok) || L.cal.x.some((x, j) => j && x < L.cal.x[j - 1])) return false;
    if (L.smooth != null && !(Number.isInteger(L.smooth) && L.smooth >= 1 && L.smooth <= 10)) return false;
    return [L.intercept || 0, L.mmu, L.msd, L.rmu, L.rsd, L.blend].every(ok) && L.msd > 0 && L.rsd > 0 && L.blend >= 0 && L.blend <= 1;
  };
  // raw linear model output (before blending) for a feature object F
  E.linRaw = function (L, F) {
    let s = L.intercept || 0;
    for (let j = 0; j < L.features.length; j++) s += L.weights[j] * E.zFeat(L.features[j], F[L.features[j]], L.lo[j], L.hi[j], L.mu[j], L.sd[j]);
    return s;
  };
  // blended + calibrated 0–100 score: blend × model (z) + (1 − blend) × rule score (z), mapped by L.cal
  // (smoothed: mean of E.linRaw over the first k frames, k = L.smooth, fewer if fewer frames; research.js mirrors this exactly)
  E.linScore = function (L, F, rule) {
    const Fs = Array.isArray(F) ? F : [F], k = Math.max(1, Math.min(E.linK(L), Fs.length));
    let acc = 0; for (let t = 0; t < k; t++) acc += E.linRaw(L, Fs[t]);
    const m = (acc / k - L.mmu) / L.msd, r = (rule - L.rmu) / L.rsd, raw = L.blend * m + (1 - L.blend) * r;
    return Math.round(clamp(E.calMap(L.cal, raw), 0, 100));
  };
  // top contributions of a learned model, for the "why" list: [{k, lbl, c}] (c = weight × z, averaged over the smoothing frames);
  // features sharing a label (e.g. the same setup factor of several horizons) are merged into one entry
  E.linWhy = function (L, F, n = 3, names) {
    const Fs = Array.isArray(F) ? F : [F], K = Math.max(1, Math.min(E.linK(L), Fs.length)), by = new Map();
    L.features.forEach((k, j) => {
      const lbl = (names && names[k]) || (E.FEATS.find(q => q.k === k) || {}).lbl || (k.startsWith('f.') ? E.label(k.slice(2)) : k);
      let c = 0; for (let t = 0; t < K; t++) c += L.weights[j] * E.zFeat(k, Fs[t][k], L.lo[j], L.hi[j], L.mu[j], L.sd[j]);
      const e = by.get(lbl); if (e) e.c += c / K; else by.set(lbl, { k, lbl, c: c / K });
    });
    return [...by.values()].filter(x => Math.abs(x.c) > 1e-6).sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, n);
  };

  // ---------- multi-algorithm scorers (A–H) + ensemble (model.json `ens`, written by tools/ensemble.js via tools/research.js) ----------
  // Every algorithm scores ONE stock from its own daily bars (no cross-sectional ranks), so the stock page recomputes exactly what a
  // list row shows. Per daily horizon: A = rule engine (toScore(combine(factors))), B = learned ridge (lin[hz], else ens[hz].lin),
  // C = gradient-boosted shallow trees (ens[hz].gbt), D–H = the transparent formulas below. D–H give a NATIVE 0–100 value per bar
  // (horizon-independent); the shown score is the mean of the native value over the last k completed bars (ens[hz].k, default 5 —
  // stability), mapped by ens[hz].cal[a] (research: quantiles of the native mean → the same quantiles of the current app score, so
  // "≥ BUY cut" selects the same share of stocks for every algorithm). Without a research model the native mean is shown and the BUY
  // cut is 58. Missing history → the algorithm is left out (agree.of counts only the algorithms that could score).
  // Round 5 (29 Dec 2026) adds I–Q. Per-stock natives (smoothed over k bars like D–H): J residual momentum vs Nifty, L volatility squeeze →
  // breakout, M short-term reversal in liquid uptrends, N frog-in-the-pan momentum, O lottery / illiquidity filter (J and M need Nifty bars;
  // without them they are not scored). CROSS-SECTIONAL (E.ALGO_XS): I 52-week-high nearness rank, K industry-group momentum rank,
  // P RS rating 1–99 (MarketSmith style), Q volatility-adjusted 6m/12m momentum (NSE Momentum-index style) — computed by E.xsSnapshot from
  // the per-stock raw inputs E.XS_RAW of the whole universe at the last k bars; the local scan stores the snapshot per symbol in its row
  // (row.xs = {I, K, P, Q}) and the stock page passes THAT saved snapshot (opts.xs), so list = page by construction.
  // Order of E.ALGOS is append-only (list rows pack scores by index; old app versions read the first 8).
  E.ALGOS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q'];
  E.ALGO_NAT = ['D', 'E', 'F', 'G', 'H', 'J', 'L', 'M', 'N', 'O'];
  E.ALGO_XS = ['I', 'K', 'P', 'Q'];
  E.XS_RAW = ['hi52r', 'r6', 'rsw', 'mr6', 'mr12']; // per-stock raw inputs of the cross-sectional algorithms (also returned by E.algoNative)
  E.ALGO_REC = E.ALGO_NAT.concat(E.XS_RAW); // what research records per bar (natives + raw cross-sectional inputs)
  E.ALGO_LBL = { A: 'Rule engine', B: 'Ridge model', C: 'Boosted trees', D: 'Time-series momentum', E: 'Pullback in uptrend', F: 'Trend template', G: 'Low-vol quality trend', H: 'Accumulation',
    I: '52-week-high nearness', J: 'Residual momentum', K: 'Industry group rank', L: 'Squeeze breakout', M: 'Liquid-uptrend reversal', N: 'Frog-in-the-pan momentum', O: 'Lottery / illiquidity filter', P: 'RS rating', Q: 'Vol-adjusted momentum' };
  E.ALGO_K = 5; // default smoothing (bars) of the native scores when model.json has no ens section
  const lret = (C, j) => { const a = C[j - 1], b = C[j]; return ok(a) && ok(b) && a > 0 && b > 0 ? clamp(Math.log(b / a), -0.2, 0.2) : 0; }; // clipped log return (splits / bad ticks)
  const tanh = x => { const e = Math.exp(2 * clamp(x, -20, 20)); return (e - 1) / (e + 1); };
  // native values of D–H at bar i (only bars ≤ i). NaN = not enough history.
  E.algoNative = function (I, i, ctx) {
    const D = I.D, C = D.c, c = C[i], out = { D: NaN, E: NaN, F: NaN, G: NaN, H: NaN, J: NaN, L: NaN, M: NaN, N: NaN, O: NaN, hi52r: NaN, r6: NaN, rsw: NaN, mr6: NaN, mr12: NaN };
    const MK = ctx && ctx.m && ctx.m.c ? ctx.m.c : null; // Nifty closes aligned to D (E.alignMarket), or null
    if (!ok(c) || c <= 0 || i < 60) return out;
    const A = atrAt(I, i, c), e20 = I.e20[i], e50 = I.e50[i], e150 = I.e150[i], e200 = I.e200[i], V = j => { const v = D.v[j]; return ok(v) && v > 0 ? v : 0; };
    // D · time-series momentum: annualised 12-1 and 6-1 month log returns (clipped daily returns) ÷ annualised 6-month volatility
    //     (floor 8%), averaged → a Sharpe-like number x; trend filter: close < 200 EMA and 50 < 200 EMA → min(x, 0) − 0.3; mixed → x/2.
    //     score = 50 + 50·tanh(x / 1.2).
    if (i >= 147) {
      let m6 = 0, s = 0, s2 = 0; for (let j = i - 125; j <= i - 21; j++) m6 += lret(C, j);
      for (let j = i - 125; j <= i; j++) { const r = lret(C, j); s += r; s2 += r * r; }
      const vol = Math.max(0.08, Math.sqrt(Math.max(0, (s2 - s * s / 126) / 125)) * Math.sqrt(252));
      let mom = m6 * 252 / 105;
      if (i >= 252) { let m12 = 0; for (let j = i - 251; j <= i - 21; j++) m12 += lret(C, j); mom = (mom + m12 * 252 / 231) / 2; }
      let x = mom / vol; const up = c > e200 && e50 > e200, dn = c < e200 && e50 < e200;
      if (dn) x = Math.min(x, 0) - 0.3; else if (!up) x /= 2;
      out.D = 50 + 50 * tanh(x / 1.2);
    }
    // E · short-term mean reversion inside an uptrend (Connors-style): RSI(2) (Wilder, seeded on the last 20 closes — independent of
    //     history length) and the 3-day drop in ATRs. Uptrend = close > 200 EMA and 200 EMA rising over 20 bars:
    //     s = 0.15 + 0.55·clamp((50 − RSI2)/40) + 0.3·clamp(drop3 / 2); outside an uptrend s = −0.3 + 0.2·clamp((50 − RSI2)/40).
    if (i >= 200) {
      let ag = 0, al = 0;
      for (let j = i - 19; j <= i; j++) { const d = C[j] - C[j - 1], u = d > 0 ? d : 0, w = d < 0 ? -d : 0; if (j <= i - 18) { ag += u / 2; al += w / 2; } else { ag = (ag + u) / 2; al = (al + w) / 2; } }
      const r2 = al > 0 ? 100 - 100 / (1 + ag / al) : ag > 0 ? 100 : 50, o = clamp((50 - r2) / 40), drop = (C[i - 3] - c) / A;
      const up = c > e200 && e200 > I.e200[i - 20];
      out.E = 50 + 50 * clamp(up ? 0.15 + 0.55 * o + 0.3 * clamp(drop / 2) : -0.3 + 0.2 * o);
    }
    // F · trend template (Minervini): 8 checks — close > 150 & 200 EMA; 150 > 200 EMA; 200 EMA rising (21 bars); 50 > 150 & 200 EMA;
    //     close > 50 EMA; close ≥ 1.3 × 52-week closing low; close ≥ 0.75 × 52-week closing high; 6-month return > 0 (RS needs the
    //     index, so absolute strength stands in). + volatility contraction (10d / 60d average range: tight = clamp((1 − ratio)/0.5)) +
    //     breakout (close > prior 20-day high: 1 with volume ≥ 1.5× average, else 0.5; below it: 0.3·closeness within 3 ATR).
    //     score = 100·(0.7·checks/8 + 0.15·(tight + 1)/2 + 0.15·breakout).
    if (i >= 200) {
      const hi = maxIn(C, i - 251, i), lo = minIn(C, i - 251, i), chk = [c > e150 && c > e200, e150 > e200, e200 > I.e200[i - 21], e50 > e150 && e50 > e200, c > e50, c >= 1.3 * lo, c >= 0.75 * hi, c > C[i - 126]];
      let a10 = 0, a60 = 0; for (let j = i - 59; j <= i; j++) { const r = C[j] > 0 ? (D.h[j] - D.l[j]) / C[j] : 0; a60 += r; if (j > i - 10) a10 += r; }
      const tight = a60 > 0 ? clamp((1 - (a10 / 10) / (a60 / 60)) / 0.5) : 0, h20 = maxIn(D.h, i - 20, i - 1), vx = I.v20[i - 1] > 0 ? V(i) / I.v20[i - 1] : 1;
      const brk = c > h20 ? (vx >= 1.5 ? 1 : 0.5) : 0.3 * clamp(1 - (h20 - c) / (3 * A), 0, 1);
      out.F = 100 * (0.7 * chk.filter(Boolean).length / 8 + 0.15 * (tight + 1) / 2 + 0.15 * brk);
    }
    // G · low-volatility quality trend: least-squares line through log closes of the last 126 bars → q = sign(slope)·R²·clamp(|annual
    //     slope| / 0.3, 0, 1); low volatility lv = clamp((3.5 − ATR%) / 2.5); gap-downs gp = clamp(1 − (# opens < −2% vs prior close) / 4).
    //     s = 0.55·q + (0.25·lv + 0.2·gp)·(q > 0 ? 1 : 0.5); score = 50 + 50·clamp(s).
    if (i >= 130) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0, n = 0, gd = 0;
      for (let j = i - 125, x = 0; j <= i; j++, x++) { if (!(C[j] > 0)) continue; const y = Math.log(C[j]); sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y; n++; if (C[j - 1] > 0 && D.o[j] / C[j - 1] - 1 < -0.02) gd++; }
      const vx = sxx - sx * sx / n, vy = syy - sy * sy / n, cxy = sxy - sx * sy / n;
      if (n >= 100 && vx > 0) {
        const b = cxy / vx, r2 = vy > 0 ? cxy * cxy / (vx * vy) : 0, q = Math.sign(b) * r2 * clamp(Math.abs(b * 252) / 0.3, 0, 1);
        const lv = clamp((3.5 - A / c * 100) / 2.5), gp = clamp(1 - gd / 4);
        out.G = 50 + 50 * clamp(0.55 * q + (0.25 * lv + 0.2 * gp) * (q > 0 ? 1 : 0.5));
      }
    }
    // H · volume / accumulation: Chaikin money flow 20d (cmf; flat bars count 0), up-volume minus down-volume share 50d (udv), IBD-style
    //     accumulation − distribution days in 25d (±0.2% close on volume above the prior day). s = 0.4·clamp(cmf/0.25) + 0.35·clamp(udv/0.3)
    //     + 0.25·clamp((acc − dist)/6); score = 50 + 50·s. No volume in the window → not scored.
    {
      let mv = 0, v20 = 0, ud = 0, v50 = 0, acc = 0, dis = 0;
      for (let j = i - 49; j <= i; j++) {
        const v = V(j), d = C[j] - C[j - 1]; v50 += v; ud += d > 0 ? v : d < 0 ? -v : 0;
        if (j > i - 20) { const rg = D.h[j] - D.l[j]; v20 += v; if (rg > 0) mv += v * ((C[j] - D.l[j]) - (D.h[j] - C[j])) / rg; }
        if (j > i - 25 && C[j - 1] > 0 && v > V(j - 1)) { const r = C[j] / C[j - 1] - 1; if (r >= 0.002) acc++; else if (r <= -0.002) dis++; }
      }
      if (v20 > 0 && v50 > 0) out.H = 50 + 50 * (0.4 * clamp(mv / v20 / 0.25) + 0.35 * clamp(ud / v50 / 0.3) + 0.25 * clamp((acc - dis) / 6));
    }
    algoNative2(I, i, c, A, MK, out);
    return out;
  };
  // ---- I–Q natives + raw cross-sectional inputs (only bars ≤ i) ----
  function algoNative2(I, i, c, A, MK, out) {
    const D = I.D, C = D.c, V = j => { const v = D.v[j]; return ok(v) && v > 0 ? v : 0; };
    const mret = j => { const a = MK[j - 1], b = MK[j]; return ok(a) && ok(b) && a > 0 && b > 0 ? clamp(Math.log(b / a), -0.2, 0.2) : 0; };
    algoNative2Raw(I, i, c, out); // raw inputs of the cross-sectional algorithms (I: close / 52w high · K: 6m return · P: IBD weighted 12m · Q: NSE vol-adjusted 6m/12m)
    // J · residual momentum (Blitz–Huij–Martens): OLS of the stock's daily log returns on Nifty's over the last 252 bars; residuals summed over
    //     bars i−251 … i−21 (12-1 months) ÷ (sd of those residuals · √n) → t-like z; score = 50 + 50·tanh(z / 2). Needs Nifty bars.
    if (MK && i >= 252) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0; for (let j = i - 251; j <= i; j++) { const x = mret(j), y = lret(C, j); sx += x; sy += y; sxx += x * x; sxy += x * y; n++; }
      const vx = sxx - sx * sx / n, b = vx > 1e-12 ? (sxy - sx * sy / n) / vx : 1, a = (sy - b * sx) / n;
      let es = 0, e2 = 0, m = 0; for (let j = i - 251; j <= i - 21; j++) { const e = lret(C, j) - a - b * mret(j); es += e; e2 += e * e; m++; }
      const sd = Math.sqrt(Math.max(0, (e2 - es * es / m) / (m - 1)));
      if (sd > 1e-9) out.J = 50 + 50 * tanh(es / (sd * Math.sqrt(m)) / 2);
    }
    // L · volatility squeeze → breakout (Bollinger 20/2 inside Keltner 20/1.5 ATR = squeeze). sqN = share of the last 20 bars in a squeeze,
    //     rel = squeeze on one of the 5 previous bars but not today (released), mom = clamp((close − SMA20)/(1.5 ATR)), brk = close above the
    //     prior 20-day high → 1, else 0.5·closeness within 2 ATR. Up (mom ≥ 0): s = 0.3·min(1, 2·sqN) + 0.2·rel + 0.3·brk + 0.2·mom;
    //     down: s = 0.6·mom. Close below the 50 EMA halves a positive s. score = 50 + 50·clamp(s).
    if (i >= 60) {
      const sq = j => { let m = 0; for (let q = j - 19; q <= j; q++) m += C[q]; m /= 20; let v = 0; for (let q = j - 19; q <= j; q++) v += (C[q] - m) * (C[q] - m); const at = I.atr[j]; return ok(at) && at > 0 && 4 * Math.sqrt(v / 20) < 3 * at ? 1 : 0; };
      let nS = 0, prevS = 0; for (let j = i - 19; j <= i; j++) { const z = sq(j); nS += z; if (j >= i - 5 && j < i && z) prevS = 1; }
      let m20 = 0; for (let q = i - 19; q <= i; q++) m20 += C[q]; m20 /= 20;
      const rel = prevS && !sq(i) ? 1 : 0, mom = clamp((c - m20) / (1.5 * A)), h20 = maxIn(D.h, i - 20, i - 1), brk = c > h20 ? 1 : 0.5 * clamp(1 - (h20 - c) / (2 * A), 0, 1);
      let s = mom >= 0 ? 0.3 * Math.min(1, 2 * nS / 20) + 0.2 * rel + 0.3 * brk + 0.2 * mom : 0.6 * mom; if (s > 0 && c < I.e50[i]) s /= 2;
      out.L = 50 + 50 * clamp(s);
    }
    // M · short-term reversal in liquid uptrends: x = (5-day log return − Nifty's) ÷ (ATR% · √5) (market-adjusted weekly move in daily
    //     ATR units); uptrend = close > 200 EMA and 50 > 200 EMA; liquidity lq = clamp((log10 ₹ turnover 20d − 7.5)/1.5, 0, 1).
    //     s = up ? (0.2 + 0.8·clamp(−x/2))·(0.5 + 0.5·lq) : −0.4 + 0.2·clamp(−x/2); score = 50 + 50·clamp(s). Needs Nifty bars and volume.
    if (MK && i >= 200 && ok(MK[i]) && ok(MK[i - 5]) && MK[i - 5] > 0) {
      let tv = 0; for (let j = i - 19; j <= i; j++) tv += C[j] * V(j); tv /= 20;
      if (tv > 0) {
        const x = (Math.log(c / C[i - 5]) - Math.log(MK[i] / MK[i - 5])) / (A / c * Math.sqrt(5)), up = c > I.e200[i] && I.e50[i] > I.e200[i], lq = clamp((Math.log10(tv) - 7.5) / 1.5, 0, 1);
        if (ok(x)) out.M = 50 + 50 * clamp(up ? (0.2 + 0.8 * clamp(-x / 2)) * (0.5 + 0.5 * lq) : -0.4 + 0.2 * clamp(-x / 2));
      }
    }
    // N · frog-in-the-pan (Da–Gurun–Warachka): PRET = Σ clipped daily log returns over bars i−251 … i−21; ID = sign(PRET)·(%neg − %pos days)
    //     in that window; continuous moves (low ID) persist. s = tanh(PRET / 0.35)·(1 − 3·ID); score = 50 + 50·clamp(s).
    if (i >= 252) {
      let pr = 0, np = 0, nn = 0, m = 0; for (let j = i - 251; j <= i - 21; j++) { const r = lret(C, j); pr += r; if (r > 0) np++; else if (r < 0) nn++; m++; }
      const id = Math.sign(pr) * (nn - np) / m; out.N = 50 + 50 * clamp(tanh(pr / 0.35) * (1 - 3 * id));
    }
    // O · lottery / illiquidity filter (Bali–Cakici–Whitelaw MAX + Amihud): max5 = mean of the 5 largest daily % gains in 21 bars;
    //     Amihud = mean |daily return| ÷ ₹ turnover over 63 bars, lq = clamp((−log10 Amihud − 7)/4, 0, 1).
    //     s = 0.6·(−clamp((max5 − 2.5)/2.5)) + 0.4·(2·lq − 1); score = 50 + 50·clamp(s). No volume → not scored.
    if (i >= 64) {
      const g = []; for (let j = i - 20; j <= i; j++) if (C[j - 1] > 0) g.push((C[j] / C[j - 1] - 1) * 100); g.sort((a, b) => b - a);
      let am = 0, na = 0; for (let j = i - 62; j <= i; j++) { const tv = C[j] * V(j); if (tv > 0 && C[j - 1] > 0) { am += Math.abs(C[j] / C[j - 1] - 1) / tv; na++; } }
      if (g.length >= 5 && na >= 40) {
        const mx = (g[0] + g[1] + g[2] + g[3] + g[4]) / 5, lq = am > 0 ? clamp((-Math.log10(am / na) - 7) / 4, 0, 1) : 1;
        out.O = 50 + 50 * clamp(0.6 * -clamp((mx - 2.5) / 2.5) + 0.4 * (2 * lq - 1));
      }
    }
  }
  // per-stock raw inputs of the cross-sectional algorithms at the last k COMPLETED bars (live: today's forming bar dropped, like E.analyze):
  // [{hi52r, r6, rsw, mr6, mr12} at bar n, n−1, …]. Pass 1 of a scan: collect these for every stock, then E.xsSnapshot.
  E.xsRaws = function (D, k = E.ALGO_K, live) {
    if (!D || !D.c || D.c.length < 61) return [];
    if (live && D.c.length > 61) D = Object.fromEntries(Object.entries(D).map(([q, v]) => [q, Array.isArray(v) ? v.slice(0, -1) : v]));
    const I = { D, atr: atr(D.h, D.l, D.c), e50: ema(D.c, 50), e200: ema(D.c, 200) }, n = D.c.length - 1, out = [];
    for (let t = 0; t < k && n - t >= 60; t++) { const o = xsRawAt(I, n - t); out.push(o); }
    return out;
  };
  function xsRawAt(I, i) { const o = { hi52r: NaN, r6: NaN, rsw: NaN, mr6: NaN, mr12: NaN }; const c = I.D.c[i]; if (!ok(c) || c <= 0) return o; algoNative2Raw(I, i, c, o); return o; }
  function algoNative2Raw(I, i, c, o) { // the raw-input part of algoNative2 only (same expressions)
    const D = I.D, C = D.c;
    if (i >= 251) { const hh = maxIn(D.h, i - 251, i); if (hh > 0) o.hi52r = c / hh; }
    if (i >= 126 && C[i - 126] > 0) o.r6 = c / C[i - 126] - 1;
    if (i >= 252) {
      const q = k => C[i - 63 * (k + 1)] > 0 ? C[i - 63 * k] / C[i - 63 * (k + 1)] - 1 : NaN, v = 0.4 * q(0) + 0.2 * q(1) + 0.2 * q(2) + 0.2 * q(3); if (ok(v)) o.rsw = v;
      let s = 0, s2 = 0, l6 = 0; for (let j = i - 251; j <= i; j++) { const r = lret(C, j); s += r; s2 += r * r; if (j > i - 126) l6 += r; }
      const sg = Math.max(0.08, Math.sqrt(Math.max(0, (s2 - s * s / 252) / 251)) * Math.sqrt(252)); o.mr6 = l6 / sg; o.mr12 = s / sg;
    }
  }
  // industry group of a symbol: first group of data/industry_map.json (LDB doc 'industry_map') listing it, else 'sec:' + sector, else ''
  E.industryIndex = function (imap) { const m = new Map(); for (const [k, g] of Object.entries(imap || {})) if (g && Array.isArray(g.symbols)) for (const s of g.symbols) if (!m.has(s)) m.set(s, k); return m; };
  E.industryOf = (sym, idxMap, sector) => { const s = String(sym).replace(/\.(NS|BO)$/, ''); return (idxMap && idxMap.get(s)) || (sector ? 'sec:' + sector : ''); };
  // percentile of x among sorted reference values R: 100·(#below + ½·#equal)/n
  function pctOf(R, x) { let a = 0, b = R.length; while (a < b) { const m = (a + b) >> 1; if (R[m] < x) a = m + 1; else b = m; } let e = a; while (e < R.length && R[e] === x) e++; return 100 * (a + 0.5 * (e - a)) / R.length; }
  E.XS_MIN_REF = 10; E.XS_MIN_GRP = 3;
  // cross-sectional snapshot. items = [{sym, grp (E.industryOf), ref (true = member of the reference universe, Nifty 500), raws: E.xsRaws(...)}];
  // k = bars averaged (ens.k). Per lag t: I = percentile of hi52r among the reference stocks; P = percentile of rsw (RS rating, 0–100 → the
  // app shows max(1, min(99, round(P)))); Q = mean of the winsorised (±3) cross-sectional z-scores of mr6 and mr12, as a percentile; K = the
  // stock's group mean r6 (groups with ≥ 3 reference members) as a percentile among the reference stocks' group values. Output per sym:
  // {I, K, P, Q} = mean over lags where the value exists (lag 0 must exist), rounded to 0.01. Same function in research and on the phone.
  E.xsSnapshot = function (items, k = E.ALGO_K) {
    const out = {}; for (const it of items) out[it.sym] = { acc: { I: [0, 0], K: [0, 0], P: [0, 0], Q: [0, 0] }, l0: {} };
    for (let t = 0; t < k; t++) {
      const at = items.filter(it => it.raws && it.raws[t]), refs = at.filter(it => it.ref);
      if (refs.length < E.XS_MIN_REF) continue;
      const srt = (key, f) => refs.map(it => f ? f(it) : it.raws[t][key]).filter(ok).sort((a, b) => a - b);
      const zs = key => { const v = refs.map(it => it.raws[t][key]).filter(ok); const n = v.length; if (n < E.XS_MIN_REF) return null; let m = 0; for (const x of v) m += x; m /= n; let s = 0; for (const x of v) s += (x - m) * (x - m); s = Math.sqrt(s / (n - 1)); return s > 1e-12 ? x => clamp((x - m) / s, -3, 3) : null; };
      const z6 = zs('mr6'), z12 = zs('mr12'), qz = it => { const r = it.raws[t], a = z6 && ok(r.mr6) ? z6(r.mr6) : NaN, b = z12 && ok(r.mr12) ? z12(r.mr12) : NaN; return ok(a) && ok(b) ? (a + b) / 2 : ok(a) ? a : ok(b) ? b : NaN; };
      const G = new Map(); for (const it of refs) { const v = it.raws[t].r6; if (!it.grp || !ok(v)) continue; const g = G.get(it.grp) || [0, 0]; g[0] += v; g[1]++; G.set(it.grp, g); }
      const gv = it => { const g = G.get(it.grp); return g && g[1] >= E.XS_MIN_GRP ? g[0] / g[1] : NaN; };
      const R = { I: srt('hi52r'), P: srt('rsw'), Q: srt(null, qz), K: srt(null, gv) };
      for (const it of at) {
        const r = it.raws[t], v = { I: r.hi52r, P: r.rsw, Q: qz(it), K: gv(it) }, o = out[it.sym];
        for (const a of E.ALGO_XS) { if (!ok(v[a]) || R[a].length < E.XS_MIN_REF) continue; if (t === 0) o.l0[a] = 1; if (!o.l0[a]) continue; o.acc[a][0] += pctOf(R[a], v[a]); o.acc[a][1]++; }
      }
    }
    const res = {}; for (const [s, o] of Object.entries(out)) { const x = {}; for (const a of E.ALGO_XS) if (o.acc[a][1]) x[a] = Math.round(o.acc[a][0] / o.acc[a][1] * 100) / 100; res[s] = x; }
    return res;
  };
  // MarketSmith-style rating panel (display only, PRO_SURVEY B1): RS rating 1–99 (= snapshot P), Group rank 1–99 (= snapshot K, higher =
  // stronger industry), 52-week-high rank 1–99 (= I), Momentum rank (= Q) and an Accumulation/Distribution grade A–E from algorithm H's
  // native value (CMF + up/down volume + acc/dist days, 5-bar mean): A ≥ 75 · B ≥ 60 · C ≥ 40 · D ≥ 25 · E below. Missing → null.
  E.panel = function (xs, hNative) {
    const r99 = v => ok(v) ? Math.max(1, Math.min(99, Math.round(v))) : null, x = xs || {};
    const ad = ok(hNative) ? (hNative >= 75 ? 'A' : hNative >= 60 ? 'B' : hNative >= 40 ? 'C' : hNative >= 25 ? 'D' : 'E') : null;
    return { rs: r99(x.P), grp: r99(x.K), hi52: r99(x.I), mom: r99(x.Q), ad };
  };
  // Nifty regime over the last k bars: mean of (Nifty close > its 200 EMA) over bars i … i−k+1 where both exist (NaN if none) — the
  // ensemble's regime-conditional weights read it (research mirrors it from the mkt200 feature at the recorded lags)
  E.regAt = function (MA, i, k) { if (!MA) return NaN; let s = 0, n = 0; for (let t = 0; t < k && i - t >= 0; t++) { const c = MA.c[i - t], e = MA.e200[i - t]; if (ok(c) && ok(e)) { s += c > e ? 1 : 0; n++; } } return n ? s / n : NaN; };
  // ---- C: gradient-boosted trees. G = {f: feature keys, imp: imputation per feature (missing non-f.* value), b: base, t: flat trees
  // (22 numbers each: 7 internal nodes [feature index, threshold] in level order, then 8 leaf values; feature −1 = always left),
  // smooth: k, cal: {x, y}}. Rule at a node: x > threshold → right child.
  const GBT_W = 22;
  E.gbtOk = function (G) {
    if (!G || !Array.isArray(G.f) || !G.f.length || !Array.isArray(G.imp) || G.imp.length !== G.f.length || !G.imp.every(ok) || !ok(G.b)) return false;
    if (!Array.isArray(G.t) || !G.t.length || G.t.length % GBT_W || G.t.length / GBT_W > 150 || !G.t.every(ok)) return false;
    for (let o = 0; o < G.t.length; o += GBT_W) for (let q = 0; q < 7; q++) { const f = G.t[o + 2 * q]; if (!(Number.isInteger(f) && f >= -1 && f < G.f.length)) return false; }
    if (G.smooth != null && !(Number.isInteger(G.smooth) && G.smooth >= 1 && G.smooth <= 10)) return false;
    return calOk(G.cal);
  };
  const calOk = cal => !!(cal && Array.isArray(cal.x) && Array.isArray(cal.y) && cal.x.length >= 2 && cal.x.length === cal.y.length && cal.x.every(ok) && cal.y.every(ok) && cal.x.every((x, j) => !j || x >= cal.x[j - 1]));
  E.gbtRaw = function (G, F) {
    const T = G.t, x = new Array(G.f.length);
    for (let j = 0; j < G.f.length; j++) { const k = G.f[j], v = F[k]; x[j] = ok(v) ? v : k.charCodeAt(0) === 102 && k.charCodeAt(1) === 46 ? 0 : G.imp[j]; } // 'f.' → 0 (factor did not fire)
    let s = G.b;
    for (let o = 0; o < T.length; o += GBT_W) { let nd = 0; for (let d = 0; d < 3; d++) { const f = T[o + 2 * nd]; nd = 2 * nd + (f >= 0 && x[f] > T[o + 2 * nd + 1] ? 2 : 1); } s += T[o + 14 + nd - 7]; }
    return s;
  };
  E.gbtScore = function (G, F) {
    const Fs = Array.isArray(F) ? F : [F], k = Math.max(1, Math.min(G.smooth || 1, Fs.length));
    let acc = 0; for (let t = 0; t < k; t++) acc += E.gbtRaw(G, Fs[t]);
    return Math.round(clamp(E.calMap(G.cal, acc / k), 0, 100));
  };
  // ---- ensemble section of one horizon: {k, cal: {D..H: {x,y}}, gbt?, lin? (ridge used as B when lin[hz] is absent), q: {a: 41 quantiles
  // of the algorithm's shown score} (score → pooled percentile = the phone's stand-in for a cross-sectional rank), w: {a: weight ≥ 0},
  // method: 'eq' | 'stack', ecal: {x, y} (weighted mean percentile → current app score distribution), cut: {a: BUY cut}, adopted, calib}
  E.ENS_Q = Array.from({ length: 41 }, (_, j) => j / 40);
  E.ensOk = function (S) {
    if (!S || typeof S !== 'object' || !(Number.isInteger(S.k) && S.k >= 1 && S.k <= 10)) return false;
    if (S.cal && (typeof S.cal !== 'object' || !Object.entries(S.cal).every(([a, c]) => (E.ALGO_NAT.includes(a) || E.ALGO_XS.includes(a)) && calOk(c)))) return false;
    if (S.gbt != null && !E.gbtOk(S.gbt)) return false;
    if (S.lin != null && !E.linOk(S.lin)) return false;
    if (S.cut != null && (typeof S.cut !== 'object' || !Object.values(S.cut).every(ok))) return false;
    if (S.w != null) {
      if (typeof S.w !== 'object' || !Object.entries(S.w).every(([a, w]) => E.ALGOS.includes(a) && ok(w) && w >= 0)) return false;
      if (!S.q || !Object.keys(S.w).every(a => !(S.w[a] > 0) || (Array.isArray(S.q[a]) && S.q[a].length === 41 && calOk({ x: S.q[a], y: E.ENS_Q })))) return false;
      if (!calOk(S.ecal)) return false;
      if (S.wr != null && !(S.wr && ['up', 'dn'].every(r => S.wr[r] && typeof S.wr[r] === 'object' && Object.entries(S.wr[r]).every(([a, w]) => E.ALGOS.includes(a) && ok(w) && w >= 0 && (!(w > 0) || (Array.isArray(S.q[a]) && S.q[a].length === 41)))))) return false;
      if (S.sg != null && !(E.gbtOk(Object.assign({}, S.sg, { cal: { x: [0, 1], y: [0, 1] } })) && S.sg.f.every(k => k === 'reg' || (k[0] === 'p' && Array.isArray(S.q[k.slice(1)]) && S.q[k.slice(1)].length === 41)))) return false;
    }
    if (S.adopted && !S.w) return false;
    return true;
  };
  // shown score of every algorithm for one horizon. o = {rule (A), FV (feature frames [F(i), F(i−1), …] or one object), NA (native frames
  // [algoNative(i), algoNative(i−1), …])}; S = ens[hz] (may be undefined), Lb = ridge used as B (lin[hz] or S.lin). Integers only.
  E.algoEval = function (o, S, Lb) { // o.XS = cross-sectional snapshot {I, K, P, Q} of this stock (row.xs), mapped by S.cal like the natives
    const out = {};
    if (ok(o.rule)) out.A = o.rule;
    if (Lb && o.FV && ok(o.rule)) out.B = E.linScore(Lb, o.FV, o.rule);
    if (S && S.gbt && o.FV) out.C = E.gbtScore(S.gbt, o.FV);
    const NA = o.NA || [], k = Math.max(1, Math.min(S ? S.k : E.ALGO_K, NA.length));
    for (const a of E.ALGO_NAT) {
      if (!NA.length || !ok(NA[0][a])) continue;
      let s = 0, n = 0; for (let t = 0; t < k; t++) { const v = NA[t][a]; if (ok(v)) { s += v; n++; } }
      const cal = S && S.cal && S.cal[a], m = s / n;
      out[a] = Math.round(clamp(cal ? E.calMap(cal, m) : m, 0, 100));
    }
    if (o.XS) for (const a of E.ALGO_XS) { const v = o.XS[a]; if (!ok(v)) continue; const cal = S && S.cal && S.cal[a]; out[a] = Math.round(clamp(cal ? E.calMap(cal, v) : v, 0, 100)); }
    return out;
  };
  // how many algorithms are at or above their own BUY cut (S.cut[a], default 58)
  E.agreeOf = function (S, al) {
    // with a research section, only the algorithms it has a BUY cut for count (a model.json from before round 5 keeps its A–H meaning)
    let n = 0, of = 0; for (const a of E.ALGOS) { const s = al[a]; if (!ok(s)) continue; if (S && S.cut && !ok(S.cut[a])) continue; of++; const c = S && S.cut && ok(S.cut[a]) ? S.cut[a] : 58; if (s >= c) n++; }
    return { n, of };
  };
  // ensemble score: Σ w·percentile / Σ w over the algorithms that scored, mapped by S.ecal; NaN if nothing to combine
  // combination before ecal (shared with research = parity by construction). method 'gbt': boosted trees S.sg over the algorithms' pooled
  // percentiles ('pA' …, missing → S.sg.imp) + 'reg'; regime weights S.wr {up, dn}: w = reg·up + (1 − reg)·dn with reg = E.regAt (Nifty
  // above its 200 EMA share over the last k bars; unknown → S.w); else Σ w·percentile / Σ w over the algorithms that scored.
  E.ensRawOf = function (S, al, ctx) {
    if (!S || !S.w) return NaN;
    const pc = a => E.calMap({ x: S.q[a], y: E.ENS_Q }, al[a]), reg = ctx && ok(ctx.reg) ? ctx.reg : NaN;
    if (S.sg) { const F = {}; for (const k of S.sg.f) F[k] = k === 'reg' ? reg : (ok(al[k.slice(1)]) ? pc(k.slice(1)) : NaN); return E.gbtRaw(S.sg, F); }
    const R = S.wr && ok(reg) ? S.wr : null;
    let s = 0, w = 0; for (const a of E.ALGOS) { const wa = R ? reg * (R.up[a] || 0) + (1 - reg) * (R.dn[a] || 0) : S.w[a]; if (!(wa > 0) || !ok(al[a])) continue; s += wa * pc(a); w += wa; }
    return w > 0 ? s / w : NaN;
  };
  E.ensOf = function (S, al, ctx) {
    if (!S || !S.w || !S.ecal) return NaN;
    const r = E.ensRawOf(S, al, ctx); return ok(r) ? Math.round(clamp(E.calMap(S.ecal, r), 0, 100)) : NaN;
  };
  // compact form for list rows (E.quick / scan_in.json): al = [A, B, C, D, E, F, G, H] (null = not scored), ag = [n, of]. Readers take either form.
  E.packAlgos = h => h && h.algos ? { al: E.ALGOS.map(a => ok(h.algos[a]) ? h.algos[a] : null), ag: [h.agree.n, h.agree.of] } : {};
  E.rowAlgos = h => { if (!h) return null; if (h.algos) return h.algos; if (!Array.isArray(h.al)) return null; const o = {}; E.ALGOS.forEach((a, k) => { if (ok(h.al[k])) o[a] = h.al[k]; }); return o; };
  E.rowAgree = h => !h ? null : h.agree && ok(h.agree.n) ? h.agree : Array.isArray(h.ag) && ok(h.ag[0]) ? { n: h.ag[0], of: h.ag[1] } : null; // → {n, of}: "n/of algos agree"
  E.ensAdopted = hz => { const S = ((E.MODEL && E.MODEL.ens) || {})[hz]; return !!(S && S.adopted && S.w); };

  // ---------- verdicts ----------
  // BUY / SELL cut-offs: research-calibrated per horizon (model.json `thresholds`, only with an adopted `lin` model) else 58/42
  E.cuts = function (hz) {
    const T = ((E.MODEL && E.MODEL.thresholds) || {})[hz];
    if (!T) return { buy: 58, sell: 42, sbuy: 68, ssell: 32 };
    return { buy: T.buy, sell: T.sell, sbuy: ok(T.sbuy) && T.sbuy > T.buy ? T.sbuy : T.buy + 10, ssell: ok(T.ssell) && T.ssell < T.sell ? T.ssell : T.sell - 10 };
  };
  function action(score, hz, canShort) {
    const K = E.cuts(hz);
    if (score >= K.sbuy) return { a: 'STRONG BUY', d: 1 };
    if (score >= K.buy) return { a: 'BUY', d: 1 };
    if (score > K.sell) return { a: 'HOLD / WAIT', d: 0 };
    const strong = score <= K.ssell;
    if (hz === 'intraday' || canShort) return { a: strong ? 'STRONG SELL' : 'SELL', d: -1 };
    return { a: hz === 'long' || hz === 'medium' ? 'AVOID' : 'SELL / EXIT', d: -1, noShort: true };
  }
  // Calibration: score = 50 ± 50·|s|^1.6. Same sign as the factor blend, but middling agreement maps closer to 50 so 70+ is
  // reserved for broad, strong agreement (~13% of readings on random walks, was ~37% on real NSE data with the linear map).
  const SCORE_POW = 1.6;
  const toScore = s => Math.round(50 + 50 * Math.sign(s) * Math.pow(Math.min(1, Math.abs(s)), SCORE_POW));

  function backtest(I, hz) {
    const P = H[hz], n = I.n, C = I.D.c; let wins = 0, losses = 0;
    const start = Math.max(210, n - 750);
    for (let i = start; i < n - 2;) {
      const sc = toScore(combine(factors(I, i, hz)));
      const d = sc >= 58 ? 1 : sc <= 42 ? -1 : 0;
      if (!d || !ok(I.atr[i])) { i++; continue; }
      const L = levels(I, i, hz, d, 1e-9, C[i]); let res = 0, j = i + 1;
      for (; j < Math.min(n, i + 1 + P.hold); j++) {
        if (d > 0 ? I.D.l[j] <= L.stop : I.D.h[j] >= L.stop) { res = -1; break; }
        if (d > 0 ? I.D.h[j] >= L.t1 : I.D.l[j] <= L.t1) { res = 1; break; }
      }
      if (j >= n) break; // still open
      if (res > 0) wins++; else losses++; // timed out counts as a loss
      i = j + 1;
    }
    const tot = wins + losses;
    return { n: tot, wins, odds: tot >= 4 ? Math.round(100 * (wins + 1) / (tot + 2)) : null };
  }

  // ---------- candlestick patterns: 38 detectors on daily OHLC (E.candles) + context (E.candleCtx) + measured edge → trade (E.candleCall) ----------
  // Pattern list = the 38 of the Groww "38 Candlestick Patterns" article; definitions made precise and scale-free:
  //  · candle parts are measured against the bar's own range and against A = ATR(14) of the bar BEFORE the signal bar (a huge signal
  //    candle doesn't inflate its own yardstick); ticks only set minimum tolerances.
  //  · "long" body ≥ 0.6·A and ≥ 50% of its range · "small" body ≤ 0.35·A · doji body ≤ 10% of range (or ≤ 0.03·A) · a coloured candle
  //    (green/red) is not a doji.
  //  · "equal" prices (tweezers) within max(1 tick, 0.05·A); "same level" (meeting/separating lines, opens inside a body) max(1 tick, 0.1·A);
  //    a "gap" must clear max(1 tick, 0.03·A) — opening gaps are common on Indian stocks, so a body/shadow gap is measured against the
  //    prior body / range, never just "open ≠ previous close".
  //  · trend context is CHECKED, not assumed, on the bars BEFORE the pattern (its own first candle never counts as the trend):
  //    down = the 10-bar close change up to the bar before the pattern ≤ −1·A AND that close < EMA20 (up mirrored);
  //    "at the bottom/top" (single-candle shapes, tweezers) = pattern low/high within 0.25·A of the prior 10-bar low/high or beyond;
  //    continuation patterns need the trend they continue (close above an EMA20 that rose ≥ 0.1·A in 5 bars / below a falling one).
  //  · edge cases: missing/NaN/≤0 prices or a zero-range bar (no trade, circuit-locked, holiday filler) anywhere in the pattern → no
  //    signal; a calendar hole > 7 days inside the pattern (suspension, missing data) → no signal (the "gap" would be fake); illiquid /
  //    frozen names (ATR < 4 ticks or < 0.15% of price) → no signals at all; inconsistent bars (high below close etc.) are normalised.
  E.CANDLE_CFG = { long: 0.6, longRng: 0.5, small: 0.35, doji: 0.1, dojiA: 0.03, shapeRng: 0.7, eq: 0.05, eqWide: 0.1, gap: 0.03,
    trendN: 10, trendAtr: 1, extN: 10, extTol: 0.25, minAtrTicks: 4, minAtrPct: 0.15, holeDays: 7, tick: 0.05 };
  // k, name, direction, bars, type, trend requirement ('dn' / 'up' = prior trend checked; 'upC' / 'dnC' = continuation context), note
  const CD = (k, n, b, len, type, tr, note) => ({ k, n, b, len, type, tr, note });
  E.CANDLE_DEFS = [
    CD('bull_engulfing', 'Bullish engulfing', 1, 2, 'reversal', 'dn', 'A larger green body swallowed the prior red body after a decline.'),
    CD('hammer', 'Hammer', 1, 1, 'reversal', 'dn', 'Small body on top, lower wick ≥ 2× the body, at the bottom of a decline: dip was bought.'),
    CD('morning_star', 'Morning star', 1, 3, 'reversal', 'dn', 'Long red, small-bodied star below it, then a green close above the middle of the red body.'),
    CD('piercing', 'Piercing line', 1, 2, 'reversal', 'dn', 'Opened below the prior red close and closed above the middle of its body.'),
    CD('bull_harami', 'Bullish harami', 1, 2, 'reversal', 'dn', 'Small green body inside a long red body: selling pressure easing.'),
    CD('three_white_soldiers', 'Three white soldiers', 1, 3, 'reversal', null, 'Three long green candles with small wicks, each opening inside the prior body and closing higher.'),
    CD('inverted_hammer', 'Inverted hammer', 1, 1, 'reversal', 'dn', 'Small body, long upper wick, little lower wick, at the bottom of a decline.'),
    CD('dragonfly_doji', 'Dragonfly doji', 1, 1, 'reversal', 'dn', 'Open, high and close together with a long lower wick, at the bottom of a decline.'),
    CD('bull_abandoned_baby', 'Bullish abandoned baby', 1, 3, 'reversal', 'dn', 'Long red, a doji gapped fully below it, then a green candle gapped fully above the doji.'),
    CD('three_inside_up', 'Three inside up', 1, 3, 'reversal', 'dn', 'Long red, a green inside it closing above its middle, then a close above the red open.'),
    CD('three_outside_up', 'Three outside up', 1, 3, 'reversal', 'dn', 'Bullish engulfing confirmed by a higher close the next day.'),
    CD('bull_kicker', 'Bullish kicker', 1, 2, 'reversal', null, 'Long red, then a longer green that opened at/above the red open: sudden sentiment flip.'),
    CD('tweezer_bottom', 'Tweezer bottom', 1, 2, 'reversal', 'dn', 'Red then green candle of similar size with matching lows at the recent low: support.'),
    CD('rising_three', 'Rising three methods', 1, 5, 'continuation', 'upC', 'Long green, three small mostly-red candles inside its range, then a green close above its high.'),
    CD('concealing_baby_swallow', 'Concealing baby swallow', 1, 4, 'reversal', 'dn', 'Two red marubozu-like candles, a small gap-down candle, then a red candle engulfing it: selling exhausting.'),
    CD('mat_hold', 'Mat hold', 1, 5, 'continuation', 'upC', 'Long green, a small candle holding above its close, a shallow drift lower in its upper half, then a green breakout.'),
    CD('bull_separating_lines', 'Bullish separating lines', 1, 2, 'continuation', 'upC', 'In an uptrend: a red candle, then a long green opening at the same level and never looking back.'),
    CD('bull_belt_hold', 'Bullish belt hold', 1, 1, 'reversal', 'dn', 'Opened at the low (no lower wick) and closed near the high, at the bottom of a decline.'),
    CD('bull_three_line_strike', 'Three-line strike (bullish)', 1, 4, 'continuation', null, 'Three rising green candles, then one red candle erasing them: often resumes upward.'),
    CD('ladder_bottom', 'Ladder bottom', 1, 5, 'reversal', 'dn', 'Three falling red candles, a small pause, then a long green close above the pause high.'),
    CD('meeting_lines', 'Meeting lines (bullish)', 1, 2, 'reversal', 'dn', 'Long red, then a long green that opened lower but closed at the same level.'),
    CD('bear_engulfing', 'Bearish engulfing', -1, 2, 'reversal', 'up', 'A larger red body swallowed the prior green body after a rise.'),
    CD('bear_belt_hold', 'Bearish belt hold', -1, 1, 'reversal', 'up', 'Opened at the high (no upper wick) and closed near the low, at the top of a rise.'),
    CD('three_black_crows', 'Three black crows', -1, 3, 'continuation', null, 'Three long red candles with small wicks, each opening inside the prior body and closing lower.'),
    CD('bear_three_line_strike', 'Three-line strike (bearish)', -1, 4, 'continuation', null, 'Three falling red candles, then one green candle erasing them: often resumes downward.'),
    CD('hanging_man', 'Hanging man', -1, 1, 'reversal', 'up', 'Hammer shape (long lower wick) at the top of a rise.'),
    CD('upside_gap_two_crows', 'Upside gap two crows', -1, 3, 'reversal', 'up', 'Long green, a small red gapped above it, then a red engulfing that one but still above the green close.'),
    CD('evening_star', 'Evening star', -1, 3, 'reversal', 'up', 'Long green, small-bodied star above it, then a red close below the middle of the green body.'),
    CD('shooting_star', 'Shooting star', -1, 1, 'reversal', 'up', 'Small body, long upper wick, little lower wick, at the top of a rise.'),
    CD('bear_harami', 'Bearish harami', -1, 2, 'reversal', 'up', 'Small red body inside a long green body: buying pressure easing.'),
    CD('bear_doji_star', 'Bearish doji star', -1, 2, 'reversal', 'up', 'Long green, then a doji opening above its close: indecision at the top.'),
    CD('bear_abandoned_baby', 'Bearish abandoned baby', -1, 3, 'reversal', 'up', 'Long green, a doji gapped fully above it, then a red candle gapped fully below the doji.'),
    CD('tweezer_top', 'Tweezer top', -1, 2, 'reversal', 'up', 'Green then red candle of similar size with matching highs at the recent high: resistance.'),
    CD('bear_kicker', 'Bearish kicker', -1, 2, 'reversal', null, 'Long green, then a longer red that opened at/below the green open: sudden sentiment flip.'),
    CD('three_inside_down', 'Three inside down', -1, 3, 'reversal', 'up', 'Long green, a red inside it closing below its middle, then a close below the green open.'),
    CD('three_outside_down', 'Three outside down', -1, 3, 'reversal', 'up', 'Bearish engulfing confirmed by a lower close the next day.'),
    CD('bear_mat_hold', 'Bearish mat hold', -1, 5, 'continuation', 'dnC', 'Long red, three small mostly-green candles inside its range, then a red close below its low.'),
    CD('dark_cloud', 'Dark cloud cover', -1, 2, 'reversal', 'up', 'Opened above the prior green high and closed below the middle of its body.'),
  ];
  E.CANDLE_BY = Object.fromEntries(E.CANDLE_DEFS.map(d => [d.k, d]));
  // detectors: x[0] = signal bar (i), x[1] = i−1, …; h = helpers (A, tolerances, trend/extreme checks, s = first pattern bar)
  const CT = {
    bull_engulfing: (x, h) => h.cR(x[1]) && h.cG(x[0]) && x[0].o <= x[1].c && x[0].c >= x[1].o && x[0].body > x[1].body && x[0].body >= 0.4 * h.A && h.DN(h.s - 1),
    hammer: (x, h) => h.hammerShape(x[0]) && h.DN(h.s - 1) && h.atLow(),
    morning_star: (x, h) => { const [c, b, a] = x; return h.cR(a) && h.long(a) && h.small(b) && b.body <= 0.5 * a.body && b.bot < a.c && b.top <= a.c + h.eqW && h.cG(c) && c.body >= 0.5 * h.A && c.c > a.mid && h.DN(h.s - 1); },
    piercing: (x, h) => { const [c, p] = x; return h.cR(p) && h.long(p) && h.cG(c) && c.o <= p.c - h.tick + 1e-9 && c.c > p.mid && c.c < p.o && h.DN(h.s - 1); },
    bull_harami: (x, h) => { const [c, p] = x; return h.cR(p) && h.long(p) && h.cG(c) && c.o >= p.c && c.c <= p.o && c.body <= 0.5 * p.body && h.DN(h.s - 1); },
    three_white_soldiers: (x, h) => { const s = k => h.cG(k) && k.body >= 0.5 * h.A && k.body >= 0.6 * k.rng && k.up <= 0.25 * k.rng; const [c, b, a] = x;
      return s(a) && s(b) && s(c) && b.c > a.c && c.c > b.c && b.o >= a.o && b.o <= a.c + h.eqW && c.o >= b.o && c.o <= b.c + h.eqW; },
    inverted_hammer: (x, h) => h.invShape(x[0]) && h.DN(h.s - 1) && h.atLow(),
    dragonfly_doji: (x, h) => { const k = x[0]; return h.doji(k) && k.rng >= h.K.shapeRng * h.A && k.up <= 0.1 * k.rng && k.lw >= 0.7 * k.rng && h.DN(h.s - 1) && h.atLow(); },
    bull_abandoned_baby: (x, h) => { const [c, b, a] = x; return h.cR(a) && h.long(a) && h.doji(b) && b.h <= a.l - h.gT && h.cG(c) && c.body >= 0.5 * h.A && c.l >= b.h + h.gT && h.DN(h.s - 1); },
    three_inside_up: (x, h) => { const [c, b, a] = x; return h.cR(a) && h.long(a) && h.cG(b) && b.o >= a.c && b.c <= a.o && b.c >= a.mid && h.cG(c) && c.c > a.o && h.DN(h.s - 1); },
    three_outside_up: (x, h) => { const [c, b, a] = x; return h.cR(a) && h.cG(b) && b.o <= a.c && b.c >= a.o && b.body > a.body && h.cG(c) && c.c > b.c && h.DN(h.s - 1); },
    bull_kicker: (x, h) => { const [c, p] = x; return h.cR(p) && h.long(p) && h.cG(c) && h.long(c) && c.o >= p.o && c.body >= p.body; },
    tweezer_bottom: (x, h) => { const [c, p] = x; return h.cR(p) && h.cG(c) && Math.abs(c.l - p.l) <= h.eq && p.body >= 0.25 * h.A && c.body >= 0.25 * h.A && c.body <= 2 * p.body && p.body <= 2 * c.body && h.DN(h.s - 1) && h.atLow(); },
    rising_three: (x, h) => { const [e, m3, m2, m1, a] = x, M = [m1, m2, m3];
      return h.cG(a) && h.long(a) && M.every(k => k.body <= 0.5 * a.body && k.h <= a.h + h.eq && k.l >= a.l - h.eq) && M.filter(h.cR).length >= 2 && h.cG(e) && h.long(e) && e.c > a.h && h.upC(h.s - 1); },
    concealing_baby_swallow: (x, h) => { const [d, c, b, a] = x, mz = k => h.cR(k) && h.long(k) && k.body >= 0.8 * k.rng;
      return mz(a) && mz(b) && h.small(c) && c.o <= b.c - h.gT && h.cR(d) && h.long(d) && d.o >= c.h - h.eq && d.c <= c.l && h.DN(h.s - 1); },
    mat_hold: (x, h) => { const [e, m3, m2, m1, a] = x, M = [m1, m2, m3];
      return h.cG(a) && h.long(a) && m1.bot >= a.c - h.eq && m1.top > a.c && M.every(k => k.body <= 0.5 * a.body && k.l >= a.mid) && m2.c <= m1.c && m3.c <= m2.c &&
        M.filter(h.cR).length >= 2 && h.cG(e) && h.long(e) && e.c > Math.max(m1.h, m2.h, m3.h, a.h) && h.upC(h.s - 1); },
    bull_separating_lines: (x, h) => { const [c, p] = x; return h.cR(p) && p.body >= 0.4 * h.A && h.cG(c) && h.long(c) && Math.abs(c.o - p.o) <= h.eqW && c.lw <= Math.max(h.tick, 0.1 * c.rng) && h.upC(h.s - 1); },
    bull_belt_hold: (x, h) => { const k = x[0], p = h.bar(h.i - 1); return !!p && h.cG(k) && h.long(k) && k.lw <= Math.max(h.tick, 0.05 * k.rng) && k.up <= 0.25 * k.rng && k.o <= p.c && h.DN(h.s - 1) && h.atLow(); },
    bull_three_line_strike: (x, h) => { const [d, c, b, a] = x, g = k => h.cG(k) && k.body >= 0.3 * h.A; return g(a) && g(b) && g(c) && b.c > a.c && c.c > b.c && h.cR(d) && d.o >= c.c - h.eqW && d.c < a.o; },
    ladder_bottom: (x, h) => { const [e, d, c, b, a] = x, r = k => h.cR(k) && k.body >= 0.5 * h.A;
      return r(a) && r(b) && r(c) && b.o < a.o && b.c < a.c && c.o < b.o && c.c < b.c && h.small(d) && h.cG(e) && h.long(e) && e.o >= d.bot && e.c > d.h && h.DN(h.s - 1); },
    meeting_lines: (x, h) => { const [c, p] = x; return h.cR(p) && h.long(p) && h.cG(c) && h.long(c) && c.o <= p.c - h.tick + 1e-9 && Math.abs(c.c - p.c) <= h.eqW && h.DN(h.s - 1); },
    bear_engulfing: (x, h) => h.cG(x[1]) && h.cR(x[0]) && x[0].o >= x[1].c && x[0].c <= x[1].o && x[0].body > x[1].body && x[0].body >= 0.4 * h.A && h.UP(h.s - 1),
    bear_belt_hold: (x, h) => { const k = x[0], p = h.bar(h.i - 1); return !!p && h.cR(k) && h.long(k) && k.up <= Math.max(h.tick, 0.05 * k.rng) && k.lw <= 0.25 * k.rng && k.o >= p.c && h.UP(h.s - 1) && h.atHigh(); },
    three_black_crows: (x, h) => { const s = k => h.cR(k) && k.body >= 0.5 * h.A && k.body >= 0.6 * k.rng && k.lw <= 0.25 * k.rng; const [c, b, a] = x;
      return s(a) && s(b) && s(c) && b.c < a.c && c.c < b.c && b.o <= a.o && b.o >= a.c - h.eqW && c.o <= b.o && c.o >= b.c - h.eqW; },
    bear_three_line_strike: (x, h) => { const [d, c, b, a] = x, r = k => h.cR(k) && k.body >= 0.3 * h.A; return r(a) && r(b) && r(c) && b.c < a.c && c.c < b.c && h.cG(d) && d.o <= c.c + h.eqW && d.c > a.o; },
    hanging_man: (x, h) => h.hammerShape(x[0]) && h.UP(h.s - 1) && h.atHigh(),
    upside_gap_two_crows: (x, h) => { const [c, b, a] = x; return h.cG(a) && h.long(a) && h.cR(b) && h.small(b) && b.bot >= a.c + h.tick - 1e-9 && h.cR(c) && c.o >= b.o && c.c < b.c && c.c > a.c && h.UP(h.s - 1); },
    evening_star: (x, h) => { const [c, b, a] = x; return h.cG(a) && h.long(a) && h.small(b) && b.body <= 0.5 * a.body && b.top > a.c && b.bot >= a.c - h.eqW && h.cR(c) && c.body >= 0.5 * h.A && c.c < a.mid && h.UP(h.s - 1); },
    shooting_star: (x, h) => h.invShape(x[0]) && h.UP(h.s - 1) && h.atHigh(),
    bear_harami: (x, h) => { const [c, p] = x; return h.cG(p) && h.long(p) && h.cR(c) && c.o <= p.c && c.c >= p.o && c.body <= 0.5 * p.body && h.UP(h.s - 1); },
    bear_doji_star: (x, h) => { const [c, p] = x; return h.cG(p) && h.long(p) && h.doji(c) && c.bot >= p.c + h.tick - 1e-9 && h.UP(h.s - 1); },
    bear_abandoned_baby: (x, h) => { const [c, b, a] = x; return h.cG(a) && h.long(a) && h.doji(b) && b.l >= a.h + h.gT && h.cR(c) && c.body >= 0.5 * h.A && c.h <= b.l - h.gT && h.UP(h.s - 1); },
    tweezer_top: (x, h) => { const [c, p] = x; return h.cG(p) && h.cR(c) && Math.abs(c.h - p.h) <= h.eq && p.body >= 0.25 * h.A && c.body >= 0.25 * h.A && c.body <= 2 * p.body && p.body <= 2 * c.body && h.UP(h.s - 1) && h.atHigh(); },
    bear_kicker: (x, h) => { const [c, p] = x; return h.cG(p) && h.long(p) && h.cR(c) && h.long(c) && c.o <= p.o && c.body >= p.body; },
    three_inside_down: (x, h) => { const [c, b, a] = x; return h.cG(a) && h.long(a) && h.cR(b) && b.o <= a.c && b.c >= a.o && b.c <= a.mid && h.cR(c) && c.c < a.o && h.UP(h.s - 1); },
    three_outside_down: (x, h) => { const [c, b, a] = x; return h.cG(a) && h.cR(b) && b.o >= a.c && b.c <= a.o && b.body > a.body && h.cR(c) && c.c < b.c && h.UP(h.s - 1); },
    bear_mat_hold: (x, h) => { const [e, m3, m2, m1, a] = x, M = [m1, m2, m3];
      return h.cR(a) && h.long(a) && M.every(k => k.body <= 0.5 * a.body && k.h <= a.h + h.eq && k.l >= a.l - h.eq) && M.filter(h.cG).length >= 2 && h.cR(e) && h.long(e) && e.c < a.l && h.dnC(h.s - 1); },
    dark_cloud: (x, h) => { const [c, p] = x; return h.cG(p) && h.long(p) && h.cR(c) && c.o >= p.h + h.tick - 1e-9 && c.c < p.mid && c.c > p.o && h.UP(h.s - 1); },
  };
  // minimal indicator set the detectors / context need (when the caller has no E.indicators output)
  function candleInd(D) { return { atr: atr(D.h, D.l, D.c), e20: ema(D.c, 20), e50: ema(D.c, 50), e200: ema(D.c, 200) }; }
  E._candleInd = candleInd;
  // E.candles(D, i, I?, opts?) → [{k, n, b, len, type, tr, note, s, lo, hi}] for the pattern(s) COMPLETED at bar i (uses bars ≤ i only).
  // opts.tick (default 0.05). The returned array carries .skip = 'illiquid' | 'bad bar' | 'no atr' when nothing could be evaluated.
  E.candles = function (D, i, I, opts) {
    opts = opts || {}; const out = [];
    if (!D || !D.c || !D.o || !D.h || !D.l) return out;
    const n = D.c.length; if (i == null) i = n - 1; if (!(i >= 1 && i < n)) return out;
    if (!(I && I.atr && I.e20)) I = candleInd(D);
    const K = E.CANDLE_CFG, tick = ok(opts.tick) && opts.tick > 0 ? opts.tick : K.tick, T = D.t, memo = {};
    const bar = k => {
      if (k < 0 || k > i) return null; if (k in memo) return memo[k];
      let o = D.o[k], h = D.h[k], l = D.l[k], c = D.c[k], r = null;
      if (ok(o) && ok(h) && ok(l) && ok(c) && o > 0 && h > 0 && l > 0 && c > 0) {
        h = Math.max(h, o, c); l = Math.min(l, o, c); // normalise inconsistent bars (high below close etc.)
        const rng = h - l;
        if (rng >= tick - 1e-9) { const top = Math.max(o, c), bot = Math.min(o, c); r = { o, h, l, c, rng, body: top - bot, top, bot, up: h - top, lw: bot - l, mid: (o + c) / 2 }; }
      }
      return (memo[k] = r);
    };
    // A = ATR before the signal bar; fallback = mean range of the last ≤ 14 valid bars (≥ 5 needed)
    let A = I.atr[i - 1];
    if (!ok(A) || A <= 0) { let s = 0, m = 0; for (let k = i - 1; k >= Math.max(0, i - 14); k--) { const b = bar(k); if (b) { s += b.rng; m++; } } A = m >= 5 ? s / m : NaN; }
    const x0 = bar(i), pv = bar(i - 1);
    if (!ok(A) || A <= 0) { out.skip = 'no atr'; return out; }
    if (!x0) { out.skip = 'bad bar'; return out; }
    const ref = pv ? pv.c : x0.c;
    if (A < K.minAtrTicks * tick || A / ref * 100 < K.minAtrPct) { out.skip = 'illiquid'; return out; }
    const e20 = I.e20, tv = e => { const a = bar(e), b = bar(e - K.trendN); return a && b ? (a.c - b.c) / A : NaN; };
    const H = {
      A, K, tick, i, bar,
      eq: Math.max(tick, K.eq * A), eqW: Math.max(tick, K.eqWide * A), gT: Math.max(tick, K.gap * A),
      doji: x => x.body <= K.doji * x.rng || x.body <= K.dojiA * A,
      long: x => x.body >= K.long * A && x.body >= K.longRng * x.rng,
      small: x => x.body <= K.small * A,
      DN: e => { const v = tv(e); return v <= -K.trendAtr && (!ok(e20[e]) || bar(e).c < e20[e]); },
      UP: e => { const v = tv(e); return v >= K.trendAtr && (!ok(e20[e]) || bar(e).c > e20[e]); },
      // continuation context: close on the trend side of an EMA20 that moved ≥ 0.1·A over 5 bars (a flat, wobbling EMA is no trend)
      upC: e => { const b = bar(e); if (!b) return false; return ok(e20[e]) && ok(e20[e - 5]) ? b.c > e20[e] && e20[e] - e20[e - 5] >= 0.1 * A : tv(e) >= 0.5 * K.trendAtr; },
      dnC: e => { const b = bar(e); if (!b) return false; return ok(e20[e]) && ok(e20[e - 5]) ? b.c < e20[e] && e20[e - 5] - e20[e] >= 0.1 * A : tv(e) <= -0.5 * K.trendAtr; },
    };
    H.cG = x => x.c > x.o && !H.doji(x); H.cR = x => x.c < x.o && !H.doji(x);
    H.hammerShape = x => !H.doji(x) && x.rng >= K.shapeRng * A && x.lw >= 2 * x.body && x.lw >= 0.6 * x.rng && x.up <= 0.15 * x.rng;
    H.invShape = x => !H.doji(x) && x.rng >= K.shapeRng * A && x.up >= 2 * x.body && x.up >= 0.6 * x.rng && x.lw <= 0.15 * x.rng;
    const prior = (s, f) => { let v = f > 0 ? -Infinity : Infinity, m = 0; for (let k = s - K.extN; k < s; k++) { const b = bar(k); if (b) { v = f > 0 ? Math.max(v, b.h) : Math.min(v, b.l); m++; } } return m >= K.extN / 2 ? v : NaN; };
    for (const d of E.CANDLE_DEFS) {
      const s = i - d.len + 1; if (s < 1) continue;
      const x = []; let good = true, lo = Infinity, hi = -Infinity;
      for (let k = i; k >= s; k--) { const b = bar(k); if (!b) { good = false; break; } x.push(b); lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); }
      if (!good) continue;
      if (T) { for (let k = s + 1; k <= i; k++) if (ok(T[k]) && ok(T[k - 1]) && T[k] - T[k - 1] > K.holeDays * 86400) { good = false; break; } if (!good) continue; }
      H.s = s; H.atLow = () => { const v = prior(s, -1); return ok(v) && lo <= v + K.extTol * A; }; H.atHigh = () => { const v = prior(s, 1); return ok(v) && hi >= v - K.extTol * A; };
      let hit = false; try { hit = !!CT[d.k](x, H); } catch (e) { hit = false; }
      if (hit) out.push({ k: d.k, n: d.n, b: d.b, len: d.len, type: d.type, tr: d.tr, note: d.note, s, lo, hi });
    }
    return out;
  };
  // context of a detected pattern at bar i (same in research and on the phone). mktAbove = Nifty above its 200 EMA (bool) or undefined.
  E.CANDLE_CTX = ['all', 'up', 'dn', 'a200', 'b200', 'lo20', 'hi20', 'vol', 'mktUp', 'mktDn'];
  E.CANDLE_CTX_LBL = { all: 'any context', up: 'uptrend (close > 50 EMA > 200 EMA)', dn: 'downtrend (close < 50 EMA < 200 EMA)', a200: 'above the 200 EMA', b200: 'below the 200 EMA',
    lo20: 'at a 20-day low', hi20: 'at a 20-day high', vol: 'volume ≥ 1.5× 20-day average', mktUp: 'Nifty above its 200 EMA', mktDn: 'Nifty below its 200 EMA' };
  E.candleCtx = function (D, I, i, p, mktAbove) {
    const c = D.c[i], e50 = I.e50 ? I.e50[i] : NaN, e200 = I.e200 ? I.e200[i] : NaN, s = p && p.s != null ? p.s : i, plo = p ? p.lo : D.l[i], phi = p ? p.hi : D.h[i];
    let lo = Infinity, hi = -Infinity, m = 0; for (let k = Math.max(0, s - 20); k < s; k++) if (ok(D.l[k]) && ok(D.h[k]) && D.l[k] > 0) { lo = Math.min(lo, D.l[k]); hi = Math.max(hi, D.h[k]); m++; }
    let vs = 0, vn = 0; if (D.v) for (let k = Math.max(0, i - 20); k < i; k++) if (ok(D.v[k])) { vs += D.v[k]; vn++; }
    const vol = !!D.v && vn >= 10 && vs > 0 && ok(D.v[i]) && D.v[i] >= 1.5 * vs / vn;
    const e = ok(e50) && ok(e200) && ok(c);
    return { all: true, up: e && c > e50 && e50 > e200, dn: e && c < e50 && e50 < e200, a200: ok(e200) && c > e200, b200: ok(e200) && c < e200,
      lo20: m >= 15 && plo <= lo, hi20: m >= 15 && phi >= hi, vol, mktUp: mktAbove === true, mktDn: mktAbove === false };
  };
  E.candleCtxBits = cx => E.CANDLE_CTX.reduce((a, k, j) => a | (cx[k] ? 1 << j : 0), 0);
  // stop / target of a measured rule (shared by tools/candles_research.js simulation and the phone).
  // spec.stop {type: 'pat' (pattern low/high ∓ k·A) | 'atr' (entry ∓ k·A) | 'none'}; spec.target {type: 'R' (k × risk) | 'atr' (k·A, k = a train
  // percentile of the move reached) | 'none'}. b = direction, entry = entry price, p = {lo, hi}, A = ATR at the signal bar (atrAt).
  E.candleLevels = function (spec, b, entry, p, A) {
    const st = (spec && spec.stop) || {}, tg = (spec && spec.target) || {}; let stop = null, target = null;
    if (st.type === 'pat') stop = b > 0 ? p.lo - st.k * A : p.hi + st.k * A; else if (st.type === 'atr') stop = entry - b * st.k * A;
    const risk = stop != null ? b * (entry - stop) : NaN;
    if (tg.type === 'R') target = risk > 0 ? entry + b * tg.k * risk : null; else if (tg.type === 'atr') target = entry + b * tg.k * A;
    return { stop, target, risk };
  };
  const CANDLE_ST = ['none', 'pat', 'atr'], CANDLE_TG = ['none', 'R', 'atr'], CANDLE_EX = ['close', 'open'];
  // model.json `candles` (tools/candles_research.js) — keep only well-formed entries
  E.candlesOk = function (C) {
    if (!C || typeof C !== 'object' || !C.pats || typeof C.pats !== 'object') return undefined;
    const pats = {}, num = x => x == null || ok(x);
    for (const [k, P] of Object.entries(C.pats)) {
      if (!E.CANDLE_BY[k] || !P || typeof P !== 'object') continue;
      const edges = (Array.isArray(P.edges) ? P.edges : []).filter(e => e && E.CANDLE_CTX.includes(e.ctx) && e.trade && typeof e.trade === 'object' && (() => {
        const t = e.trade; return ['close', 'nextOpen'].includes(t.entry) && (t.hold === 1 || t.hold === 5) && CANDLE_EX.includes(t.exit || 'close') &&
          t.stop && CANDLE_ST.includes(t.stop.type) && num(t.stop.k) && (t.stop.type === 'none' || ok(t.stop.k)) && t.target && CANDLE_TG.includes(t.target.type) && (t.target.type === 'none' || ok(t.target.k)) &&
          ok(t.avgTest) && ok(t.winTest) && ok(t.n) && num(t.avgF1);
      })());
      pats[k] = Object.assign({}, P, { edges, edge: edges.some(e => e.trade.avgTest > 0 && (e.trade.avgF1 == null || e.trade.avgF1 > 0)) }); // = what E.candleCall trades
    }
    return Object.assign({}, C, { pats });
  };
  // E.candleCall(D, i?, I?, ctx?) — the candle(s) completed at bar i (default: the latest COMPLETED bar: last bar, or the one before it with
  // ctx.live) with their measured stats and, only for patterns whose measured rule (model.json candles, edge in BOTH test folds) matches
  // today's context, a concrete trade. ctx: {live, tick, niftyAbove200}. Returns {i, t, items: [...], skip}; items sorted: trade first.
  E.candleCall = function (D, i, I, ctx) {
    ctx = ctx || {}; if (!D || !D.c || !D.c.length) return { i: -1, t: null, items: [] };
    const n = D.c.length; if (i == null) i = ctx.live && n > 2 ? n - 2 : n - 1;
    if (!(I && I.atr && I.e20 && I.e50 && I.e200)) I = candleInd(D);
    const tick = ok(ctx.tick) && ctx.tick > 0 ? ctx.tick : E.CANDLE_CFG.tick, R = x => roundTick(x, tick);
    const pats = E.candles(D, i, I, { tick }), M = E.MODEL && E.MODEL.candles, P = (M && M.pats) || {};
    const mk = typeof ctx.niftyAbove200 === 'boolean' ? ctx.niftyAbove200 : undefined, px = D.c[i], A = atrAt(I, i, px), f2 = x => (x >= 0 ? '+' : '') + x.toFixed(2);
    const items = pats.map(p => {
      const cx = E.candleCtx(D, I, i, p, mk), m = P[p.k];
      const it = { k: p.k, n: p.n, b: p.b, len: p.len, type: p.type, note: p.note, lo: R(p.lo), hi: R(p.hi), ctx: E.CANDLE_CTX.filter(c => c !== 'all' && cx[c]),
        measured: !!m, edge: false, seen: m && m.seen ? m.seen : null, rule: null, trade: null };
      const r = m && (m.edges || []).find(e => cx[e.ctx] && e.trade.avgTest > 0 && (e.trade.avgF1 == null || e.trade.avgF1 > 0));
      if (r) {
        const t = r.trade, e0 = px, lv = E.candleLevels(t, p.b, e0, p, A);
        if (!(lv.stop != null && !(p.b * (e0 - lv.stop) > 0)) && !(lv.target != null && !(p.b * (lv.target - e0) > 0))) {
          const side = p.b > 0 ? 'Buy' : 'Short', when = t.entry === 'close' ? 'at the close' : "at tomorrow's open", exit = t.exit === 'open' ? 'next open' : t.hold === 1 ? 'next close' : `close of day ${t.hold}`;
          it.edge = true; it.rule = { ctx: r.ctx, ctxLbl: E.CANDLE_CTX_LBL[r.ctx], m: r.m };
          it.trade = { side: p.b > 0 ? 'long' : 'short', entryAt: t.entry, entry: R(e0), stop: lv.stop != null ? R(lv.stop) : null, target: lv.target != null ? R(lv.target) : null, hold: t.hold, exit: t.exit || 'close',
            winTest: t.winTest, avgTest: t.avgTest, n: t.n, avgF1: t.avgF1 == null ? null : t.avgF1, shortOnly: p.b < 0 || undefined,
            text: `${side} ${when}${t.entry === 'close' ? ' ~' + R(e0) : ' (~' + R(e0) + ' est.)'}${lv.stop != null ? ', stop ' + R(lv.stop) : ''}${lv.target != null ? ', target ' + R(lv.target) : ''}, exit by ${exit}` +
              `${p.b < 0 ? ' (short: F&O / intraday only)' : ''}. Tested out of sample: avg ${f2(t.avgTest)}% per trade after costs, win ${Math.round(t.winTest * 100)}% (n ${t.n}) when ${E.CANDLE_CTX_LBL[r.ctx]}.` };
        }
      }
      it.label = it.trade ? 'proven edge' : m ? 'seen, no proven edge' : 'not measured yet';
      return it;
    }).sort((a, b) => (b.trade ? 1 : 0) - (a.trade ? 1 : 0) || (b.trade && a.trade ? b.trade.avgTest - a.trade.avgTest : 0) || b.len - a.len);
    return { i, t: D.t ? D.t[i] : null, items, skip: pats.skip };
  };
  // compact form for scan rows / Tomorrow (≤ 3 items)
  E.candleSlim = c => Object.assign({ k: c.k, n: c.n, b: c.b, edge: c.edge, label: c.label },
    c.trade ? { win: c.trade.winTest, avg: c.trade.avgTest, nT: c.trade.n, entry: c.trade.entry, entryAt: c.trade.entryAt, stop: c.trade.stop, target: c.trade.target, hold: c.trade.hold, exit: c.trade.exit, ctx: c.rule.ctx }
      : c.seen ? { win: c.seen.win, avg: c.seen.avg, nT: c.seen.n } : {});

  // ---------- patterns ----------
  function pivots(D, i0, i1, k = 3) {
    const hi = [], lo = [];
    for (let i = i0 + k; i <= i1 - k; i++) {
      let H1 = true, L1 = true;
      for (let j = i - k; j <= i + k; j++) { if (j < i ? D.h[j] >= D.h[i] : D.h[j] > D.h[i]) H1 = false; if (j < i ? D.l[j] <= D.l[i] : D.l[j] < D.l[i]) L1 = false; }
      if (H1) hi.push(i); if (L1) lo.push(i);
    }
    return { hi, lo };
  }
  E.patterns = function (I, tick = 0.05) {
    const D = I.D, i = I.n - 1, o = D.o, h = D.h, l = D.l, c = D.c, P = [];
    const R = x => roundTick(x, tick);
    const body = k => Math.abs(c[k] - o[k]), rng = k => h[k] - l[k];
    // candles: the four classic ones, now from the precise detectors in E.candles (trend checked, scale-free, edge cases handled);
    // same names / notes / stops as before. All 38 patterns + measured stats are in analyze().candles (E.candleCall).
    const CK = new Set(E.candles(D, i, I, { tick }).map(p => p.k));
    if (CK.has('bull_engulfing')) P.push({ n: 'Bullish engulfing', b: 1, note: 'Buyers overwhelmed the prior red candle.', stop: R(Math.min(l[i], l[i - 1])) });
    if (CK.has('bear_engulfing')) P.push({ n: 'Bearish engulfing', b: -1, note: 'Sellers overwhelmed the prior green candle.', stop: R(Math.max(h[i], h[i - 1])) });
    if (CK.has('hammer')) P.push({ n: 'Hammer', b: 1, note: 'Long lower wick after a pullback — dip buying.', stop: R(l[i]) });
    if (CK.has('shooting_star')) P.push({ n: 'Shooting star', b: -1, note: 'Long upper wick after a rally — rejection.', stop: R(h[i]) });
    if (h[i] < h[i - 1] && l[i] > l[i - 1]) P.push({ n: 'Inside bar', b: 0, note: `Coiling. Buy above ${R(h[i - 1])}, sell below ${R(l[i - 1])}.` });
    let nr7 = true; for (let k = 1; k < 7; k++) if (rng(i - k) <= rng(i)) nr7 = false;
    if (nr7) P.push({ n: 'NR7 (narrowest range in 7 days)', b: 0, note: 'Volatility contraction — a sharp move often follows.' });
    // range breakout / breakdown
    const hi20 = maxIn(h, i - 20, i - 1), lo20 = minIn(l, i - 20, i - 1), ht = hi20 - lo20;
    if (c[i] > hi20) P.push({ n: '20-day range breakout', b: 1, note: `Measured move from a ${ht.toFixed(2)} range.`, target: R(hi20 + ht), stop: R((hi20 + lo20) / 2) });
    if (c[i] < lo20) P.push({ n: '20-day range breakdown', b: -1, note: `Measured move from a ${ht.toFixed(2)} range.`, target: R(lo20 - ht), stop: R((hi20 + lo20) / 2) });
    const hi52 = maxIn(h, i - 252, i - 1);
    if (c[i] > hi52 && I.n > 200) P.push({ n: '52-week high breakout', b: 1, note: 'No overhead supply — strongest momentum signal.', stop: R(c[i] - 2 * I.atr[i]) });
    // bull / bear flag
    for (let fl = 3; fl <= 10; fl++) {
      const pe = i - fl, ps = pe - 10; if (ps < 0) break;
      const pole = c[pe] - c[ps], fh = maxIn(h, pe + 1, i), flo = minIn(l, pe + 1, i);
      if (pole / c[ps] > 0.08 && fh - flo < 0.5 * pole && c[pe] - flo < 0.5 * pole && fh <= h[pe] * 1.01) {
        P.push({ n: 'Bull flag', b: 1, note: `Pole +${(pole / c[ps] * 100).toFixed(1)}%, tight ${fl}-day flag. Trigger above ${R(fh)}.`, target: R(fh + pole), stop: R(flo) }); break;
      }
      if (-pole / c[ps] > 0.08 && fh - flo < 0.5 * -pole && fh - c[pe] < 0.5 * -pole && flo >= l[pe] * 0.99) {
        P.push({ n: 'Bear flag', b: -1, note: `Pole ${(pole / c[ps] * 100).toFixed(1)}%, ${fl}-day flag. Trigger below ${R(flo)}.`, target: R(flo + pole), stop: R(fh) }); break;
      }
    }
    // double bottom / top from pivots over last 120 bars
    const pv = pivots(D, Math.max(0, i - 120), i);
    const lo = pv.lo.slice(-2), hi = pv.hi.slice(-2);
    if (lo.length === 2 && lo[1] - lo[0] >= 10 && Math.abs(l[lo[1]] / l[lo[0]] - 1) < 0.03) {
      const neck = maxIn(h, lo[0], lo[1]), depth = neck - Math.min(l[lo[0]], l[lo[1]]);
      if (c[i] > neck) P.push({ n: 'Double bottom (confirmed)', b: 1, note: `Closed above neckline ${R(neck)}.`, target: R(neck + depth), stop: R(Math.min(l[lo[0]], l[lo[1]])) });
      else if (c[i] > l[lo[1]] && i - lo[1] <= 25) P.push({ n: 'Double bottom (forming)', b: 1, note: `Needs a close above ${R(neck)} to confirm.`, target: R(neck + depth), stop: R(Math.min(l[lo[0]], l[lo[1]])) });
    }
    if (hi.length === 2 && hi[1] - hi[0] >= 10 && Math.abs(h[hi[1]] / h[hi[0]] - 1) < 0.03) {
      const neck = minIn(l, hi[0], hi[1]), depth = Math.max(h[hi[0]], h[hi[1]]) - neck;
      if (c[i] < neck) P.push({ n: 'Double top (confirmed)', b: -1, note: `Closed below neckline ${R(neck)}.`, target: R(neck - depth), stop: R(Math.max(h[hi[0]], h[hi[1]])) });
      else if (c[i] < h[hi[1]] && i - hi[1] <= 25) P.push({ n: 'Double top (forming)', b: -1, note: `A close below ${R(neck)} confirms.`, target: R(neck - depth), stop: R(Math.max(h[hi[0]], h[hi[1]])) });
    }
    // structure
    const ph = pv.hi.slice(-3), pl = pv.lo.slice(-3);
    if (ph.length === 3 && pl.length === 3) {
      if (h[ph[2]] > h[ph[1]] && h[ph[1]] > h[ph[0]] && l[pl[2]] > l[pl[1]] && l[pl[1]] > l[pl[0]]) P.push({ n: 'Higher highs & higher lows', b: 1, note: 'Clean uptrend structure.', stop: R(l[pl[2]]) });
      if (h[ph[2]] < h[ph[1]] && h[ph[1]] < h[ph[0]] && l[pl[2]] < l[pl[1]] && l[pl[1]] < l[pl[0]]) P.push({ n: 'Lower highs & lower lows', b: -1, note: 'Clean downtrend structure.', stop: R(h[ph[2]]) });
    }
    // squeeze & supertrend flip
    if (I.n > 140 && ok(I.bbw[i]) && I.bbw[i] <= minIn(I.bbw, i - 120, i) * 1.05) P.push({ n: 'Bollinger squeeze', b: 0, note: 'Tightest bands in 6 months — breakout pending, direction unknown.' });
    for (let k = 0; k < 3; k++) if (I.st.dir[i - k] !== I.st.dir[i - k - 1] && I.st.dir[i - k - 1]) {
      P.push({ n: `Supertrend flipped ${I.st.dir[i] > 0 ? 'bullish' : 'bearish'}`, b: I.st.dir[i], note: `${k ? k + ' day(s) ago' : 'Today'}.`, stop: R(I.st.line[i]) }); break;
    }
    // drop items whose invalidation level is already broken or whose target is already reached (stale structure / played-out patterns)
    return P.filter(p => !p.b || ((p.stop == null || p.b * (c[i] - p.stop) >= 0) && (p.target == null || p.b * (p.target - c[i]) > 0)));
  };

  // ---------- geometric chart patterns with drawable lines ----------
  // Returns [{id, n, b, q, status, note, target, stop, lines:[{pts:[[i,p],[i,p]...], color, dash}], marks:[{i, p, t, pos}]}]
  // Strict rules: only well-formed, recent patterns are returned.
  function fitLine(xs, ys) { const n = xs.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n; let sxy = 0, sxx = 0; for (let k = 0; k < n; k++) { sxy += (xs[k] - mx) * (ys[k] - my); sxx += (xs[k] - mx) ** 2; } const m = sxx ? sxy / sxx : 0; return { m, b: my - m * mx, at: x => my + m * (x - mx) }; }
  E.chartPatterns = function (I, tick = 0.05) {
    const D = I.D, n = I.n, i = n - 1, h = D.h, l = D.l, c = D.c, out = [];
    if (n < 60) return out;
    const R = x => roundTick(x, tick), at = atrAt(I, i, c[i]);
    // stable ids (bar timestamp, not window index) so the same pattern keeps its id as new bars arrive
    const T = j => (D.t && D.t[j] != null ? D.t[j] : j);
    // after the trigger bar `from`, did price close through the stop (failed) or touch the target (played out)? b = trade direction
    const resolved = (b, from, stop, tgt) => { for (let j = Math.max(0, from); j <= i; j++) if (b * (c[j] - stop) < 0 || b * ((b > 0 ? h[j] : l[j]) - tgt) >= 0) return true; return false; };
    const GREEN = '#22c55e', RED = '#ef4444', BLUE = '#4c9aff', GOLD = '#f5b301';
    const pv = pivotsUpTo(D, Math.max(0, n - 160), i, 4), PH = pv.hi, PL = pv.lo;
    // ---- head & shoulders (top) and inverse ----
    const hs = (P, V, top) => {
      const val = top ? h : l, opp = top ? l : h, sg = top ? 1 : -1;
      for (let k = P.length - 1; k >= 2; k--) {
        const ls = P[k - 2], hd = P[k - 1], rs = P[k];
        if (i - rs > 40) break;
        const H = val[hd], LS = val[ls], RS = val[rs];
        if (sg * (H - LS) < 1.5 * at || sg * (H - RS) < 1.5 * at) continue;            // head clearly beyond both shoulders
        if (Math.abs(LS - RS) / H > 0.05) continue;                                      // shoulders roughly level
        const w1 = hd - ls, w2 = rs - hd; if (w1 < 5 || w2 < 5 || w2 / w1 > 2.2 || w1 / w2 > 2.2) continue; // time symmetry
        const t1 = V.filter(j => j > ls && j < hd), t2 = V.filter(j => j > hd && j < rs); if (!t1.length || !t2.length) continue;
        const n1 = t1.reduce((a, j) => (sg * opp[j] < sg * opp[a] ? j : a), t1[0]), n2 = t2.reduce((a, j) => (sg * opp[j] < sg * opp[a] ? j : a), t2[0]);
        const neck = fitLine([n1, n2], [opp[n1], opp[n2]]);
        if (Math.abs(neck.m) * (n2 - n1) > 0.6 * Math.abs(H - neck.at(hd))) continue;   // neckline not too steep
        // prior trend into the pattern
        const pre = Math.max(0, ls - 20); if (sg * (val[ls] - c[pre]) < 0) continue;
        const depth = Math.abs(H - neck.at(hd)), nk = neck.at(i);
        let broke = -1; for (let j = rs + 1; j <= i; j++) if (sg * (c[j] - neck.at(j)) < 0) { broke = j; break; }
        if (broke < 0 && sg * (c[i] - val[rs]) > 0) continue;                             // price back above right shoulder: invalid
        const status = broke >= 0 ? 'confirmed' : 'forming', tgt = nk - sg * depth, stopLv = val[rs] + sg * 0.2 * at;
        if (broke >= 0 && resolved(-sg, broke, stopLv, tgt)) continue;                    // already failed or already hit its target
        const q = 64 + (broke >= 0 ? 12 : 0) + (Math.abs(LS - RS) / H < 0.025 ? 6 : 0) + (I.v20[rs] && D.v[rs] < I.v20[rs] ? 4 : 0);
        out.push({ id: (top ? 'hs' : 'ihs') + T(hd), n: top ? 'Head & shoulders' : 'Inverse head & shoulders', b: -sg, q, status,
          note: `${status === 'confirmed' ? 'Neckline broken' : 'Neckline ' + R(nk) + ': a close ' + (top ? 'below' : 'above') + ' confirms'}. Pattern target ${R(tgt)}.`,
          target: R(tgt), stop: R(stopLv), entry: R(broke >= 0 ? c[i] : nk),
          lines: [{ pts: [[ls, LS], [n1, opp[n1]], [hd, H], [n2, opp[n2]], [rs, RS]], color: top ? RED : GREEN, w: 2 },
                  { pts: [[Math.max(0, n1 - 5), neck.at(Math.max(0, n1 - 5))], [i, nk]], color: GOLD, dash: 1, label: 'Neckline' }],
          marks: [{ i: ls, p: LS, t: 'LS', pos: top ? 'above' : 'below' }, { i: hd, p: H, t: 'H', pos: top ? 'above' : 'below' }, { i: rs, p: RS, t: 'RS', pos: top ? 'above' : 'below' }] });
        return;
      }
    };
    hs(PH, PL, true); hs(PL, PH, false);
    // ---- double top / bottom ----
    const dbl = (P, V, top) => {
      const val = top ? h : l, opp = top ? l : h, sg = top ? 1 : -1;
      if (P.length < 2) return; const a = P[P.length - 2], b2 = P[P.length - 1];
      if (b2 - a < 10 || i - b2 > 30 || Math.abs(val[a] - val[b2]) / val[a] > 0.03) return;
      const mid = V.filter(j => j > a && j < b2); if (!mid.length) return;
      const nkI = mid.reduce((x, j) => (sg * opp[j] < sg * opp[x] ? j : x), mid[0]), nk = opp[nkI], depth = Math.abs((val[a] + val[b2]) / 2 - nk);
      if (depth < 2 * at) return;
      let bk = -1; for (let j = b2 + 1; j <= i; j++) if (sg * (c[j] - nk) < 0) { bk = j; break; }
      const broke = bk >= 0, tgtD = nk - sg * depth, stopD = (top ? Math.max : Math.min)(val[a], val[b2]) + sg * 0.2 * at;
      if (!broke && sg * (c[i] - Math.max(sg * val[a], sg * val[b2]) * sg) > 0) return;
      if (broke && resolved(-sg, bk, stopD, tgtD)) return;                                 // failed or played out
      out.push({ id: (top ? 'dt' : 'db') + T(a), n: top ? 'Double top' : 'Double bottom', b: -sg, q: 60 + (broke ? 12 : 0) + (b2 - a >= 20 ? 4 : 0), status: broke ? 'confirmed' : 'forming',
        note: `Two ${top ? 'peaks' : 'troughs'} near ${R((val[a] + val[b2]) / 2)}; neckline ${R(nk)}. Target ${R(nk - sg * depth)}.`, target: R(tgtD), stop: R(stopD), entry: R(broke ? c[i] : nk),
        lines: [{ pts: [[a, val[a]], [nkI, nk], [b2, val[b2]]], color: top ? RED : GREEN, w: 2 }, { pts: [[a, nk], [i, nk]], color: GOLD, dash: 1, label: 'Neckline' }],
        marks: [{ i: a, p: val[a], t: '1', pos: top ? 'above' : 'below' }, { i: b2, p: val[b2], t: '2', pos: top ? 'above' : 'below' }] });
    };
    dbl(PH, PL, true); dbl(PL, PH, false);
    // ---- flag with pole (bull and bear) ----
    for (let fl = 4; fl <= 15; fl++) {
      const pe = i - fl, ps = pe - 12; if (ps < 0) break;
      let lo = ps; for (let j = ps; j <= pe; j++) if (l[j] < l[lo]) lo = j;
      let hi = lo; for (let j = lo; j <= pe; j++) if (h[j] > h[hi]) hi = j;
      const poleUp = h[hi] - l[lo];
      if (hi >= lo + 3 && hi >= pe - 2 && poleUp / l[lo] > 0.08 && poleUp > 4 * at) {
        const xs = [], hs2 = [], ls2 = []; for (let j = hi; j <= i; j++) { xs.push(j); hs2.push(h[j]); ls2.push(l[j]); }
        if (xs.length < 4) continue;
        const up = fitLine(xs, hs2), dn = fitLine(xs, ls2), flagH = Math.max(...hs2) - Math.min(...ls2);
        const parallel = Math.abs(up.m - dn.m) * xs.length < 0.6 * flagH, retr = (h[hi] - Math.min(...ls2)) / poleUp;
        if (up.m <= at * 0.15 && parallel && retr < 0.5 && flagH < 0.6 * poleUp) {
          const brk = c[i] > up.at(i), tgt = (brk ? up.at(i) : h[hi]) + poleUp;
          if (c[i] < dn.at(i) - 0.2 * at) continue;                                        // closed under the flag: failed
          out.push({ id: 'bf' + T(hi), n: 'Bull flag', b: 1, q: 64 + (brk ? 12 : 0) + (retr < 0.35 ? 6 : 0) + (I.v20[i] && D.v.slice(hi, i + 1).reduce((a2, b3) => a2 + b3, 0) / xs.length < I.v20[i] ? 4 : 0), status: brk ? 'breaking out' : 'forming',
            note: `Pole +${(poleUp / l[lo] * 100).toFixed(1)}%, ${xs.length}-bar flag retracing ${(retr * 100).toFixed(0)}%. ${brk ? 'Broke the flag top.' : 'Buy on a close above ' + R(up.at(i)) + '.'} Target ${R(tgt)}.`,
            target: R(tgt), stop: R(dn.at(i) - 0.2 * at), entry: R(brk ? c[i] : up.at(i)),
            lines: [{ pts: [[lo, l[lo]], [hi, h[hi]]], color: GREEN, w: 3, label: 'Pole' }, { pts: [[hi, up.at(hi)], [i, up.at(i)]], color: BLUE }, { pts: [[hi, dn.at(hi)], [i, dn.at(i)]], color: BLUE }],
            marks: [{ i: hi, p: h[hi], t: 'Flag', pos: 'above' }] });
          break;
        }
      }
      let hiB = ps; for (let j = ps; j <= pe; j++) if (h[j] > h[hiB]) hiB = j;
      let loB = hiB; for (let j = hiB; j <= pe; j++) if (l[j] < l[loB]) loB = j;
      const poleDn = h[hiB] - l[loB];
      if (loB >= hiB + 3 && loB >= pe - 2 && poleDn / h[hiB] > 0.08 && poleDn > 4 * at) {
        const xs = [], hs2 = [], ls2 = []; for (let j = loB; j <= i; j++) { xs.push(j); hs2.push(h[j]); ls2.push(l[j]); }
        if (xs.length < 4) continue;
        const up = fitLine(xs, hs2), dn = fitLine(xs, ls2), flagH = Math.max(...hs2) - Math.min(...ls2);
        const parallel = Math.abs(up.m - dn.m) * xs.length < 0.6 * flagH, retr = (Math.max(...hs2) - l[loB]) / poleDn;
        if (dn.m >= -at * 0.15 && parallel && retr < 0.5 && flagH < 0.6 * poleDn) {
          const brk = c[i] < dn.at(i), tgt = (brk ? dn.at(i) : l[loB]) - poleDn;
          if (c[i] > up.at(i) + 0.2 * at) continue;                                        // closed above the flag: failed
          out.push({ id: 'brf' + T(loB), n: 'Bear flag', b: -1, q: 64 + (brk ? 12 : 0) + (retr < 0.35 ? 6 : 0), status: brk ? 'breaking down' : 'forming',
            note: `Pole −${(poleDn / h[hiB] * 100).toFixed(1)}%, ${xs.length}-bar flag. ${brk ? 'Broke the flag bottom.' : 'Sell on a close below ' + R(dn.at(i)) + '.'} Target ${R(tgt)}.`,
            target: R(tgt), stop: R(up.at(i) + 0.2 * at), entry: R(brk ? c[i] : dn.at(i)),
            lines: [{ pts: [[hiB, h[hiB]], [loB, l[loB]]], color: RED, w: 3, label: 'Pole' }, { pts: [[loB, up.at(loB)], [i, up.at(i)]], color: BLUE }, { pts: [[loB, dn.at(loB)], [i, dn.at(i)]], color: BLUE }],
            marks: [{ i: loB, p: l[loB], t: 'Flag', pos: 'below' }] });
          break;
        }
      }
    }
    // ---- triangles (ascending / descending / symmetrical) ----
    const rH = PH.filter(j => j >= i - 90), rL = PL.filter(j => j >= i - 90);
    if (rH.length >= 2 && rL.length >= 2) {
      const tH = rH.slice(-3), tL = rL.slice(-3), up = fitLine(tH, tH.map(j => h[j])), dn = fitLine(tL, tL.map(j => l[j]));
      const x0 = Math.min(tH[0], tL[0]), span = i - x0, w0 = up.at(x0) - dn.at(x0), wi = up.at(i) - dn.at(i);
      const flat = m => Math.abs(m) * span < 0.8 * at, rising = m => m * span > 1.2 * at, falling = m => m * span < -1.2 * at;
      let viol = 0; for (let j = x0; j <= i - 1; j++) if (c[j] > up.at(j) + 0.3 * at || c[j] < dn.at(j) - 0.3 * at) viol++;
      const touchesOk = tH.every(j => Math.abs(h[j] - up.at(j)) < 0.6 * at) && tL.every(j => Math.abs(l[j] - dn.at(j)) < 0.6 * at);
      const mono = (xs, v, s) => xs.every((x, k) => !k || s * (v[x] - v[xs[k - 1]]) > 0);
      let kind = null; if (!(flat(up.m) || mono(tH, h, -1)) || !(flat(dn.m) || mono(tL, l, 1))) kind = null; else if (flat(up.m) && rising(dn.m)) kind = ['Ascending triangle', 1]; else if (falling(up.m) && flat(dn.m)) kind = ['Descending triangle', -1]; else if (falling(up.m) && rising(dn.m)) kind = ['Symmetrical triangle', 0];
      if (kind && span >= 15 && w0 > 3 * at && wi > 0 && wi < 0.75 * w0 && viol <= 2 && touchesOk) {
        const bu = c[i] > up.at(i), bd = c[i] < dn.at(i), dir = bu ? 1 : bd ? -1 : kind[1];
        const tgt = dir >= 0 ? up.at(i) + w0 : dn.at(i) - w0;
        out.push({ id: 'tri' + T(x0), n: kind[0], b: dir, q: 60 + (bu || bd ? 14 : 0) + (tH.length + tL.length >= 5 ? 6 : 0), status: bu ? 'breaking out' : bd ? 'breaking down' : 'forming',
          note: `${tH.length} touches on top, ${tL.length} on the bottom. ${bu ? 'Broke out above ' + R(up.at(i)) : bd ? 'Broke down below ' + R(dn.at(i)) : 'Watch ' + R(up.at(i)) + ' (up) / ' + R(dn.at(i)) + ' (down)'}. Target ${R(tgt)}.`,
          target: R(tgt), stop: R(dir >= 0 ? dn.at(i) - 0.2 * at : up.at(i) + 0.2 * at), entry: dir ? R(bu || bd ? c[i] : dir > 0 ? up.at(i) : dn.at(i)) : undefined,
          lines: [{ pts: [[x0, up.at(x0)], [i, up.at(i)]], color: RED, label: 'Resistance' }, { pts: [[x0, dn.at(x0)], [i, dn.at(i)]], color: GREEN, label: 'Support' }],
          marks: [] });
      }
    }
    // one pattern per stretch of chart: drop weaker patterns that mostly overlap a stronger one
    const span = p => { const xs = p.lines.flatMap(L => L.pts.map(q => q[0])); return [Math.min(...xs), Math.max(...xs)]; };
    const kept = [];
    for (const p of out) {
      const e = E.setupEdge && E.setupEdge(p.n); if (e) p.ev = e;
      if (p.entry === undefined) delete p.entry;
      const t0 = p.target, s0 = p.stop;
      if (p.b && !tradeSanity(p, c[i], at, R, true, tick)) { p.q = 0; continue; }          // dropped below: not tradable any more
      if (p.target !== t0) p.note = p.note.split(String(t0)).join(String(p.target)) + ' Target capped at 6× risk.';
      if (p.stop !== s0) p.note += ` Stop set at ${p.stop} (structure stop ${s0} gave a reward:risk ${b2rr(p, s0, t0)}).`;
      const tg = triggerText(p, c[i], R); if (tg) p.trigger = tg;
      const w = span(p), len = w[1] - w[0]; p.hz = len <= 30 ? 'swing' : len <= 90 ? 'short' : 'medium'; p.timeframe = HOLD[p.hz];
    }
    for (const p of out.filter(p => p.q >= 60).sort((a, b) => b.q - a.q)) {
      const [a1, a2] = span(p);
      if (kept.some(k => { const [b1, b2] = span(k), ov = Math.min(a2, b2) - Math.max(a1, b1); return ov > 0.6 * Math.min(a2 - a1, b2 - b1); })) continue;
      kept.push(p);
    }
    return kept;
  };
  // horizontal support / resistance: price zones touched 3+ times (pivot clusters), nearest above and below
  E.levels = function (I) {
    const D = I.D, i = I.n - 1, at = atrAt(I, i, I.D.c[i]), pv = pivotsUpTo(D, Math.max(0, i - 250), i, 3);
    const pts = [...pv.hi.map(j => D.h[j]), ...pv.lo.map(j => D.l[j])].sort((a, b) => a - b), Z = [];
    for (const p of pts) { const z = Z.find(z => Math.abs(z.p - p) < 0.5 * at); if (z) { z.p = (z.p * z.n + p) / (z.n + 1); z.n++; } else Z.push({ p, n: 1 }); }
    const c = D.c[i], strong = Z.filter(z => z.n >= 3);
    const above = strong.filter(z => z.p > c).sort((a, b) => a.p - b.p).slice(0, 2), below = strong.filter(z => z.p < c).sort((a, b) => b.p - a.p).slice(0, 2);
    return [...above.map(z => ({ p: z.p, n: z.n, kind: 'R' })), ...below.map(z => ({ p: z.p, n: z.n, kind: 'S' }))];
  };

  // ---------- EMA cross forecast ----------
  E.emaCross = function (I) {
    const i = I.n - 1, out = [];
    const pairs = [['e9', 'e21', '9/21 EMA', 6, 'swing'], ['e20', 'e50', '20/50 EMA', 12, 'short'], ['e50', 'e200', '50/200 EMA (golden/death cross)', 25, 'long']];
    for (const [a, b, name, maxD, hz] of pairs) {
      const g = k => (I[a][k] - I[b][k]) / I[b][k];
      if (!ok(g(i)) || !ok(g(i - 5))) continue;
      let crossed = 0;
      for (let k = 0; k < 5; k++) if (Math.sign(g(i - k)) !== Math.sign(g(i - k - 1))) { crossed = k + 1; break; }
      if (crossed) { out.push({ name, dir: Math.sign(g(i)), status: `Crossed ${crossed === 1 ? 'today' : crossed - 1 + ' day(s) ago'}`, days: 0, hz }); continue; }
      const slope = (g(i) - g(i - 5)) / 5;
      if (g(i) < 0 && slope > 0) { const d = -g(i) / slope; if (d <= maxD) out.push({ name, dir: 1, status: `Bullish cross in ~${Math.max(1, Math.round(d))} day(s)`, days: d, gap: g(i) * 100, hz }); }
      if (g(i) > 0 && slope < 0) { const d = g(i) / -slope; if (d <= maxD) out.push({ name, dir: -1, status: `Bearish cross in ~${Math.max(1, Math.round(d))} day(s)`, days: d, gap: g(i) * 100, hz }); }
    }
    return out;
  };

  // ---------- options idea (F&O) ----------
  E.strikeStep = function (sym, price) {
    const idx = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25, SENSEX: 100, BANKEX: 100, NIFTYNXT50: 100, SPY: 1, QQQ: 1, IWM: 1, DIA: 1, SPX: 5 };
    if (idx[sym]) return idx[sym];
    return price < 100 ? 2.5 : price < 250 ? 5 : price < 500 ? 10 : price < 1000 ? 20 : price < 2500 ? 50 : price < 5000 ? 100 : 250;
  };

  // ---------- full analysis ----------
  // D: {t,o,h,l,c,v} daily bars (oldest first); opts: {intra, tick, canShort, backtest, fnoSym, lot}
  E.analyze = function (D, opts = {}) {
    if (!D || D.c.length < 60) return { err: 'Not enough price history (need 60+ days).' };
    // opts.live: the last daily bar is today's still-forming candle (market open). Daily horizons, patterns and setups are then
    // scored on the last COMPLETED bar — the models were trained on full-day bars, and a forming candle (half a day's volume,
    // a close that is not a close) made the score jump every few minutes. The live price still sets levels and the day change.
    const D0 = D; let live = false;
    if (opts.live && D.c.length > 61) { D = Object.fromEntries(Object.entries(D).map(([k, v]) => [k, Array.isArray(v) ? v.slice(0, -1) : v])); live = true; }
    const tick = opts.tick || 0.05, I = E.indicators(D), i = I.n - 1;
    const price = opts.price || D0.c[D0.c.length - 1], prevC = live ? D0.c[D0.c.length - 2] : D.c[i - 1];
    const hz = {}, FS = {};
    for (const k of Object.keys(H)) {
      if ((k === 'medium' && I.n < 160) || (k === 'long' && I.n < 210)) continue;
      const ex = { news: opts.news };
      FS[k] = k === 'intraday' ? intradayFactors(I, i, opts.intra, ex) : factors(I, i, k, ex);
    }
    // learned linear models (model.json `lin`, tools/research.js): only for horizons that passed the out-of-sample gate
    const LIN = E.MODEL.lin || {}, ENS = E.MODEL.ens || {}; let FV = null;
    const DV = opts.deliv ? E.alignSeries(D, opts.deliv) : null; // delivery % series (LDB 'DELIV:<SYM>'), optional
    const M = opts.idx || E.CTX.idx, MA = M ? E.alignMarket(D, M) : null; // Nifty aligned to D: mkt features, algorithms J/M, ensemble regime
    const linB = k => LIN[k] || (ENS[k] && ENS[k].lin) || null; // ridge used as algorithm B (adopted lin, else the ensemble's own copy)
    if (Object.keys(FS).some(k => k !== 'intraday' && (linB(k) || (ENS[k] && ENS[k].gbt)))) {
      const fv = {}; for (const k in FS) if (k !== 'intraday') for (const x of FS[k]) if (x[4]) fv[x[4]] = x[1];
      FV = E.features(I, i, { fv, m: MA, xs: opts.xs || null, dv: DV });
      // smoothed models (lin[hz].smooth = k): feature frames of the k−1 previous bars, computed once for every horizon
      const kMax = Math.max(1, ...Object.keys(FS).filter(k => k !== 'intraday').map(k => Math.max(E.linK(linB(k)), ENS[k] && ENS[k].gbt ? ENS[k].gbt.smooth || 1 : 1)));
      if (kMax > 1) { const hzs = Object.keys(FS).filter(k => k !== 'intraday'); FV = [FV]; for (let t = 1; t < kMax && i - t >= 30; t++) FV.push(E.featuresAt(I, i - t, { m: MA, hz: hzs, dv: DV }).F); }
    }
    // native scores of algorithms D–H at the last k completed bars (horizon-independent; each horizon smooths + maps them)
    const kN = Math.max(1, ...Object.keys(FS).filter(k => k !== 'intraday').map(k => ENS[k] ? ENS[k].k : E.ALGO_K)), NA = [];
    for (let t = 0; t < kN && i - t >= 60; t++) NA.push(E.algoNative(I, i - t, { m: MA }));
    const XS = opts.xs && typeof opts.xs === 'object' ? opts.xs : null; // cross-sectional snapshot saved by the scan (row.xs) — never recomputed here
    for (const k of Object.keys(H)) {
      if (!FS[k]) { hz[k] = { na: true, label: H[k].label, dur: H[k].dur }; continue; }
      const f = FS[k], rule = toScore(combine(f)), L = FV && k !== 'intraday' ? LIN[k] : null;
      // algorithms A–H (+ ensemble): B equals the learned score when lin[hz] exists, so it is computed once
      const al = k === 'intraday' ? null : E.algoEval({ rule, FV, NA, XS }, ENS[k], FV ? linB(k) : null), ag = al ? E.agreeOf(ENS[k], al) : null;
      const en = al && E.ensAdopted(k) ? E.ensOf(ENS[k], al, { reg: E.regAt(MA, i, ENS[k].k) }) : NaN;
      const score = ok(en) ? en : L ? al.B : rule, act = action(score, k, opts.canShort);
      const why = f.map(x => ({ w: x[0] * x[1], t: x[1] >= 0 ? x[2] : x[3] })).filter(x => Math.abs(x.w) > 0.2).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).slice(0, 4);
      const lv = act.d ? levels(I, i, k, act.d, tick, price) : null;
      if (lv && k === 'intraday' && ok(f.vwap)) lv.vwap = roundTick(f.vwap, tick);
      const bt = opts.backtest && k !== 'intraday' && k !== 'long' && (opts.backtest !== 'swing' || k === 'swing') ? backtest(I, k) : null;
      const fv = k === 'intraday' ? null : Object.fromEntries(f.filter(x => x[4]).map(x => [x[4], Math.round(x[1] * 1000) / 1000]));
      const lvL = fv ? levels(I, i, k, 1, tick, price) : null; // long-side levels: what the learner scores the call against
      hz[k] = { label: H[k].label, dur: H[k].dur, score, action: act.a, dir: act.d, noShort: act.noShort, levels: lv, why, bt, fv, calib: E.calib(k, score), lvL: lvL && { sl: lvL.stop, t1: lvL.t1, t2: lvL.t2 } };
      if (L) { hz[k].rule = rule; hz[k].ml = E.linWhy(L, FV).map(x => ({ t: x.lbl, w: +(x.c / L.msd).toFixed(2) })); } // ml = top model drivers, in model sd
      if (al) { hz[k].algos = al; hz[k].agree = ag; if (ok(en)) { hz[k].ens = en; hz[k].rule = rule; } }
    }
    const wts = { intraday: 0.15, swing: 0.3, short: 0.25, medium: 0.2, long: 0.1 };
    let s = 0, w = 0; for (const k in wts) if (!hz[k].na) { s += wts[k] * hz[k].score; w += wts[k]; }
    const overall = Math.round(s / w);
    const pats = E.patterns(I, tick), cross = E.emaCross(I), sets = E.setups(I, i, tick);
    // candlestick patterns of the last COMPLETED bar with their measured stats; a trade only for proven (model.json candles) ones.
    // Informational: no horizon score reads it.
    let n200 = typeof opts.niftyAbove200 === 'boolean' ? opts.niftyAbove200 : undefined; if (n200 === undefined && E.CTX.idx) try { n200 = E.above200(E.CTX.idx, live); } catch (e) {}
    let cdl = []; try { cdl = E.candleCall(D, i, I, { tick, niftyAbove200: n200 }).items; } catch (e) {}
    const hi52 = maxIn(D.h, i - 251, i), lo52 = minIn(D.l, i - 251, i);
    const res = {
      price, prev: prevC, chg: (price / prevC - 1) * 100, live, barT: D.t[i], overall, overallAction: action(overall, 'overall', opts.canShort).a,
      horizons: hz, patterns: pats, cross, setups: sets, panel: E.panel(XS, (() => { let q = 0, n = 0; for (const o of NA.slice(0, E.ALGO_K)) if (ok(o.H)) { q += o.H; n++; } return n && NA.length && ok(NA[0].H) ? q / n : NaN; })()), chartPats: E.chartPatterns(I, tick), srLevels: E.levels(I), candles: cdl,
      stats: { ret63: I.n > 63 ? (D.c[i] / D.c[i - 63] - 1) * 100 : NaN, ret126: I.n > 126 ? (D.c[i] / D.c[i - 126] - 1) * 100 : NaN, turnover: (() => { let s = 0, m = 0; for (let j = Math.max(0, i - 19); j <= i; j++) { s += D.c[j] * (D.v[j] || 0); m++; } return s / m; })(), rsi: I.rsi[i], adx: I.adx[i], atr: I.atr[i], atrPct: I.atr[i] / price * 100, volx: I.v20[i - 1] ? D.v[i] / I.v20[i - 1] : NaN, max20: E.max20At(D.c, i), deliv: DV ? DV[i] : NaN, hi52, lo52, e20: I.e20[i], e50: I.e50[i], e200: I.e200[i], st: I.st.dir[i] },
      I,
    };
    if (opts.fnoSym) {
      const step = E.strikeStep(opts.fnoSym, price), atm = Math.round(price / step) * step;
      const pick = hz.intraday.dir || hz.swing.dir, src = hz.intraday.dir ? 'Intraday view' : 'Swing view';
      res.fno = {
        step, atm, lot: opts.lot || null,
        moveDay: I.atr[i], moveWeek: I.atr[i] * Math.sqrt(5),
        idea: (pick ? src + ' — ' : '') + (pick > 0 ? `Bullish: buy ${atm} CE or a ${atm}/${atm + 2 * step} bull call spread`
          : pick < 0 ? `Bearish: buy ${atm} PE or a ${atm}/${atm - 2 * step} bear put spread`
          : `Range-bound: avoid buying options; sellers may prefer a range outside ${Math.round((price - I.atr[i] * 2.2) / step) * step}–${Math.round((price + I.atr[i] * 2.2) / step) * step}`),
      };
    }
    return res;
  };

  // ---------- risk vs the index: beta, alpha, volatility, Sharpe, Sortino, drawdown ----------
  // D, M: daily bars with .day (YYYY-MM-DD). rf: risk-free rate % per year. Uses the last ~250 common sessions.
  E.risk = function (D, M, rf = 6) {
    if (!D || !M || !D.day || !M.day) return null;
    const mi = new Map(M.day.map((d, i) => [d, i])), rs = [], rm = [];
    for (let i = 1; i < D.c.length; i++) { const j = mi.get(D.day[i]), j0 = mi.get(D.day[i - 1]); if (j == null || j0 == null || j !== j0 + 1) continue; rs.push(D.c[i] / D.c[i - 1] - 1); rm.push(M.c[j] / M.c[j0] - 1); }
    const n0 = Math.max(0, rs.length - 250), S = rs.slice(n0), Mk = rm.slice(n0), n = S.length;
    if (n < 120) return { na: true, n };
    const mean = a => a.reduce((x, y) => x + y, 0) / a.length, ms = mean(S), mm = mean(Mk);
    let cov = 0, vm = 0, vs = 0; for (let k = 0; k < n; k++) { cov += (S[k] - ms) * (Mk[k] - mm); vm += (Mk[k] - mm) ** 2; vs += (S[k] - ms) ** 2; }
    const beta = cov / vm, corr = cov / Math.sqrt(vm * vs);
    const sub = sgn => { const a = [], b = []; for (let k = 0; k < n; k++) if (sgn * Mk[k] > 0) { a.push(S[k]); b.push(Mk[k]); } const x = mean(a), y = mean(b); let c2 = 0, v2 = 0; for (let k = 0; k < a.length; k++) { c2 += (a[k] - x) * (b[k] - y); v2 += (b[k] - y) ** 2; } return c2 / v2; };
    const annS = ms * 250 * 100, annM = mm * 250 * 100, vol = Math.sqrt(vs / (n - 1)) * Math.sqrt(250) * 100;
    const down = S.filter(x => x < 0), dvol = Math.sqrt(down.reduce((x, y) => x + y * y, 0) / Math.max(1, n)) * Math.sqrt(250) * 100;
    let peak = -Infinity, mdd = 0, eq = 1; for (const x of S) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
    const alpha = (annS - rf) - beta * (annM - rf);
    const r = v => Math.round(v * 100) / 100;
    return { beta: r(beta), alpha: r(alpha), corr: r(corr), r2: r(corr * corr), upBeta: r(sub(1)), downBeta: r(sub(-1)), vol: r(vol), sharpe: r((annS - rf) / vol), sortino: r((annS - rf) / (dvol || 1e-9)), mdd: r(mdd * 100), ret: r(annS), mret: r(annM), n };
  };
  E.riskLabel = function (k) {
    if (!k || k.na) return null;
    const style = k.r2 < 0.12 ? 'Moves independently' : k.beta >= 1.25 ? 'Aggressive' : k.beta <= 0.8 ? 'Defensive' : 'Market-like';
    const leader = k.alpha > 0 && k.sortino > 1 && k.upBeta > k.downBeta;
    return { style, leader, text: `${style} · beta ${k.beta.toFixed(2)}${leader ? ' · Leader' : ''}` };
  };

  // ---------- unified rating (identical in scanner and stock page) ----------
  // signal = trend/momentum/setup score across swing..long; edge = how this signal actually performed on this stock;
  // + market regime and news nudges. intraday is excluded so the number doesn't change with 5-min noise.
  E.rating = function (res, ctx = {}) {
    const H2 = res.horizons, W = { swing: 0.35, short: 0.3, medium: 0.2, long: 0.15 };
    let s = 0, w = 0; for (const k in W) if (H2[k] && !H2[k].na) { s += W[k] * H2[k].score; w += W[k]; }
    const signal = w ? s / w : 50;
    const bt = H2.swing && H2.swing.bt; let edge = null, ew = 0;
    if (bt && bt.n >= 6) { const p = (bt.wins + 1) / (bt.n + 2), ev = p * 1.5 - (1 - p); edge = clamp(50 + 40 * ev, 0, 100); ew = Math.min(0.45, bt.n / 60); }
    let r = edge == null ? 50 + (signal - 50) * 0.85 : (1 - ew) * signal + ew * edge;
    const reg = ok(ctx.regime) ? ctx.regime : 50, nw = ok(ctx.news) ? ctx.news : 0;
    const bt0 = ok(ctx.beta) ? clamp(ctx.beta, 0.3, 2) : 1, regAdj = Math.round(clamp((reg - 50) / 10 * bt0, -7, 7)), newsAdj = Math.round(8 * clamp(nw));
    r = Math.round(clamp(r + regAdj + newsAdj, 0, 100));
    const a = r >= 70 ? 'STRONG BUY' : r >= 58 ? 'BUY' : r > 42 ? 'HOLD / WAIT' : r > 30 ? 'SELL / AVOID' : 'STRONG SELL';
    return { rating: r, action: a, signal: Math.round(signal), edge: edge == null ? null : Math.round(edge), regAdj, newsAdj, bt };
  };

  // per-horizon rating: that horizon's signal blended with how that signal performed on this stock (its own backtest)
  E.hzRating = function (h, hz, ctx = {}) {
    if (!h || h.na) return null;
    const P = H[hz], bt = h.bt; let edge = null, ew = 0;
    if (bt && bt.n >= 6) { const p = (bt.wins + 1) / (bt.n + 2), ev = p * P.t1 - (1 - p); edge = clamp(50 + 40 * ev, 0, 100); ew = Math.min(0.45, bt.n / 60); }
    // learned model adopted for this horizon: its score is already calibrated out of sample → no shrink, no per-stock backtest blend
    const lin = hz !== 'intraday' && ((E.MODEL.lin || {})[hz] || E.ensAdopted(hz)); // (an adopted ensemble is calibrated out of sample the same way)
    if (lin) { edge = null; ew = 0; }
    let r = lin ? h.score : edge == null ? 50 + (h.score - 50) * (hz === 'intraday' ? 1 : 0.85) : (1 - ew) * h.score + ew * edge;
    const regAdj = hz === 'long' ? 0 : Math.round(clamp(((ok(ctx.regime) ? ctx.regime : 50) - 50) / 10 * (ok(ctx.beta) ? clamp(ctx.beta, 0.3, 2) : 1), -7, 7));
    const newsAdj = hz === 'long' ? 0 : Math.round((hz === 'intraday' ? 10 : 8) * clamp(ok(ctx.news) ? ctx.news : 0));
    r = Math.round(clamp(r + regAdj + newsAdj, 0, 100));
    const a = action(r, hz, ctx.canShort);
    return { rating: r, action: a.a, dir: a.d, noShort: a.noShort, signal: h.score, edge: edge == null ? null : Math.round(edge), regAdj, newsAdj, bt };
  };
  // ---------- 🎯 High conviction (model.json research.conviction, written by tools/research.js — CONVICTION section) ----------
  // Per daily horizon a selection rule that was picked on the TRAIN years and beat the plain BUY ≥ 58 list on hit rate AND after-cost
  // return in BOTH walk-forward test folds; horizons that failed carry {off: true, why}. The rule reads the RAW horizon score
  // (row.horizons[hz].score — exactly what research measured), not E.hzRating's nudged rating (its news / regime / per-stock backtest
  // parts can't be replayed on history), so a CI scan row (E.quick) and the stock page (rowFromA) give the same answer.
  // Row fields read: horizons{hz:{score}}, price, e20, e50, e200, atr, rsi, turnover. ctx.niftyAbove200 (bool) is needed only by
  // rules with `regime` — compute it with E.above200(niftyDailyBars, live); missing → falls back to E.CTX.idx, else no signal.
  E.above200 = function (D, live) {
    const c = D && D.c; if (!c) return undefined; const a = live && c.length > 201 ? c.slice(0, -1) : c; if (a.length < 201) return undefined;
    const e = ema(a, 200), n = a.length - 1; return ok(a[n]) && ok(e[n]) ? a[n] > e[n] : undefined;
  };
  E.convOk = c => !!(c && !c.off && c.rule && ok(c.rule.score) && c.test && ok(c.test.hit));
  // c = one horizon's conviction entry; returns null or the measured odds + short reasons
  E.convEval = function (c, row, hz, ctx = {}) {
    if (!E.convOk(c) || !row || !H[hz]) return null;
    const R = c.rule, H2 = row.horizons || {}, sc = k => { const h = H2[k] || row[k]; return h && !h.na && ok(h.score) ? h.score : NaN; };
    const s = sc(hz); if (!(s >= R.score)) return null;
    const why = [`${H[hz].label} score ${s} ≥ ${R.score}${R.pct ? ` (top ${R.pct}%)` : ''}`];
    if (Array.isArray(R.agree) && R.agree.length) {
      const m = ok(R.agreeMin) ? R.agreeMin : 58, v = R.agree.map(k => [k, sc(k)]);
      if (!v.every(([, x]) => x >= m)) return null;
      why.push(v.map(([k, x]) => `${(H[k] || { label: k }).label} ${x}`).join(', ') + ` agree (≥ ${m})`);
    }
    if (ok(R.minAgreeFrac)) { // share of the algorithms that scored which are at or above their own BUY cut
      const ag = E.rowAgree(H2[hz] || row[hz]); if (!(ag && ag.of > 0 && ag.n / ag.of >= R.minAgreeFrac - 1e-9)) return null;
      why.push(`${ag.n}/${ag.of} algorithms agree (≥ ${Math.round(R.minAgreeFrac * 100)}%)`);
    }
    if (R.noVeto) { if (E.vetoes(row, hz, ctx).length) return null; why.push('No disqualifier (trend, liquidity, volatility, lottery spike, stretch)'); }
    if (ok(R.minRs)) { const P = row.xs && ok(row.xs.P) ? row.xs.P : NaN; if (!(P >= R.minRs)) return null; why.push(`RS rating ${Math.max(1, Math.min(99, Math.round(P)))} ≥ ${R.minRs}`); }
    if (ok(R.nearHi)) { if (!(ok(row.price) && ok(row.hi52) && row.price >= R.nearHi * row.hi52)) return null; why.push(`Within ${Math.round((1 - R.nearHi) * 100)}% of the 52-week high`); }
    if (ok(R.minAgree)) { // multi-algorithm agreement (row.horizons[hz].agree {n, of} or the list row's ag [n, of]; E.agreeOf)
      const ag = E.rowAgree(H2[hz] || row[hz]); if (!(ag && ag.n >= R.minAgree)) return null;
      why.push(`${ag.n}/${ag.of} algorithms agree (≥ ${R.minAgree})`);
    }
    const px = row.price, e20 = row.e20, e50 = row.e50, e200 = row.e200, atr = row.atr, rsi = row.rsi;
    if (R.trend) {
      if (!(ok(px) && ok(e50) && ok(e200) && px > e50 && e50 > e200)) return null;
      if (R.trend === 'stack20' && !(ok(e20) && e20 > e50)) return null;
      why.push(R.trend === 'stack20' ? 'Uptrend: price > 50 EMA > 200 EMA, 20 EMA > 50 EMA' : 'Uptrend: price > 50 EMA > 200 EMA');
    }
    if (R.regime) {
      let up = ctx.niftyAbove200; if (typeof up !== 'boolean' && E.CTX.idx) up = E.above200(E.CTX.idx);
      if (up !== true) return null; why.push('Nifty above its 200 EMA');
    }
    if (ok(R.minTurnover)) { if (!(ok(row.turnover) && row.turnover >= R.minTurnover)) return null; why.push(`Liquid: ₹${Math.round(row.turnover / 1e7)} Cr/day traded`); }
    if (ok(R.maxAtrE20)) { if (!(ok(px) && ok(e20) && ok(atr) && Math.abs(px - e20) <= R.maxAtrE20 * atr)) return null; }
    if (ok(R.maxRsi)) { if (!(ok(rsi) && rsi < R.maxRsi)) return null; }
    if (ok(R.maxAtrE20) || ok(R.maxRsi)) why.push(`Not stretched${ok(R.maxAtrE20) ? `: ${(Math.abs(px - e20) / atr).toFixed(1)} ATR from 20 EMA` : ''}${ok(R.maxRsi) ? `, RSI ${Math.round(rsi)}` : ''}`);
    const T = c.test;
    return { hz, measured: true, tier: c.tier || 'confirmed', hit: T.hit, hitLo: T.hitLo, up: T.up, avg: T.avg, med: T.med, p5: T.p5, n: T.n, perMonth: T.perMonth, baseHit: T.baseHit, baseAvg: T.baseAvg, fold: T.fold, days: c.days, why };
  };
  // ---------- disqualifiers (vetoes): a very weak factor caps the rating at HOLD however good the average ----------
  // v = {c, e20, e50, e200, atr, turn (₹ 20d avg), max20 (largest 1-day % gain in 20 bars), chg (today %), volx, deliv (delivery %)}.
  // Price-based vetoes are tested by tools/research.js (VETOES section: removing them must improve the top decile after cost in BOTH folds);
  // only the adopted ones (model.json research.vetoes[hz].on) cap a rating. Live-only ones (pump, ban, results) cannot be replayed on history:
  // measured:false, they always cap (common-sense safety, labelled as such).
  E.VETO_DEFS = {
    down: { lbl: 'Downtrend: price and 50 EMA below the 200 EMA', f: v => ok(v.c) && ok(v.e50) && ok(v.e200) && v.c < v.e200 && v.e50 < v.e200 },
    illiq: { lbl: 'Illiquid: under ₹2 Cr traded a day', f: v => ok(v.turn) && v.turn < 2e7 },
    vol: { lbl: 'Extreme volatility: daily range (ATR) above 6% of price', f: v => ok(v.atr) && ok(v.c) && v.c > 0 && v.atr / v.c * 100 > 6 },
    lottery: { lbl: 'Lottery spike: a one-day jump above 12% in the last 20 days', f: v => ok(v.max20) && v.max20 > 12 },
    stretch: { lbl: 'Overextended: more than 4 ATR above the 20 EMA', f: v => ok(v.c) && ok(v.e20) && ok(v.atr) && v.atr > 0 && (v.c - v.e20) / v.atr > 4 },
  };
  E.VETO_LIVE = {
    pump: { lbl: 'Low-delivery pump: +8–15% on >10× volume with delivery under 10%', f: v => ok(v.chg) && ok(v.volx) && ok(v.deliv) && v.chg >= 8 && v.chg <= 15 && v.volx > 10 && v.deliv < 10 && ok(v.turn) && v.turn > 2e7 },
    ban: { lbl: 'In the F&O ban list today', f: (v, ctx) => !!(ctx && ctx.ban) },
    results: { lbl: 'Results due within 2 days', f: (v, ctx) => !!(ctx && ctx.resultsDue) },
  };
  E.max20At = (C, i) => { if (i < 21) return NaN; let m = -Infinity; for (let j = i - 19; j <= i; j++) m = Math.max(m, C[j] / C[j - 1] - 1); return m * 100; }; // = feature max20
  E.vetoVals = row => ({ c: row.price, e20: row.e20, e50: row.e50, e200: row.e200, atr: row.atr, turn: row.turnover, max20: row.max20, chg: row.chg, volx: row.volx, deliv: row.deliv });
  // → [{k, lbl, cap, measured}] for one horizon of a list row / stock-page row (same fields as the 🎯 rows)
  E.vetoes = function (row, hz, ctx = {}) {
    if (!row) return []; const v = E.vetoVals(row), on = ((((E.MODEL || {}).research || {}).vetoes || {})[hz] || {}).on || [], out = [];
    for (const [k, d] of Object.entries(E.VETO_DEFS)) if (d.f(v)) out.push({ k, lbl: d.lbl, cap: on.includes(k), measured: true });
    for (const [k, d] of Object.entries(E.VETO_LIVE)) if (d.f(v, ctx)) out.push({ k, lbl: d.lbl, cap: true, measured: false });
    return out;
  };
  E.vetoCap = (row, hz, ctx) => E.vetoes(row, hz, ctx).some(x => x.cap); // true → show at most HOLD for this horizon
  E.anyVeto = (row, ctx) => E.vetoes(row, 'swing', ctx).length > 0; // 🎯 needs ALL vetoes to pass (adopted or not)
  // E.conviction(row, hz, ctx, rating) — hz: swing | short | medium | long | intraday. rating (optional) is only used for 'intraday':
  // the list's intraday E.hzRating rating (computed from row.intraday + ctx when omitted). Intraday has no historical intraday data, so
  // it is never measured: it returns an agreement flag {measured: false} when the swing rule fires AND the intraday rating ≥ 75.
  E.conviction = function (row, hz, ctx = {}, rating) {
    const C = ((E.MODEL && E.MODEL.research) || {}).conviction || {};
    if (hz !== 'intraday') return E.convEval(C[hz], row, hz, ctx);
    const sw = E.convEval(C.swing, row, 'swing', ctx); if (!sw) return null;
    let r = ok(rating) ? rating : NaN; if (!ok(r) && row && row.intraday) { const q = E.hzRating(row.intraday, 'intraday', ctx); r = q ? q.rating : NaN; }
    if (!(r >= 75)) return null;
    return { hz: 'intraday', measured: false, hit: null, hitLo: null, up: null, avg: null, n: 0, basis: sw,
      why: [`Intraday rating ${Math.round(r)} ≥ 75`, `Swing 🎯 high conviction (measured: ${Math.round(sw.hit * 100)}% hit T1 first)`, 'Not measured for intraday — no historical intraday data'] };
  };
  // Scan: same history + same backtests as the stock page, no intraday bars
  // ---------- Tomorrow (BTST): how well a stock is set up for a gain NEXT session, judged on today's candle near/after the close ----------
  // D: daily bars with today's (possibly still forming) candle last; intra: today's 5-min bars (optional); ctx: {nifChg, regime, frac}
  // frac = share of today's session elapsed (volume is projected to a full day). Returns {score 0-100, why[], entry, stop, t1, t2}.
  E.btst = function (D, intra, ctx = {}) { return D && D.c && D.c.length > 60 ? E.btstAt(D, E.indicators(D), D.c.length - 1, intra, ctx) : null; };
  E.btstAt = function (D, I, n, intra, ctx = {}) { // I = indicators over D; scores bar n using only bars ≤ n
    if (n < 60) return null;
    const c = D.c[n], o = D.o[n], h = D.h[n], l = D.l[n], pc = D.c[n - 1], at = atrAt(I, n, c);
    const rng = Math.max(h - l, c * 0.002), clv = (c - l) / rng, chg = (c / pc - 1) * 100;
    const v20 = D.v.slice(n - 20, n).reduce((a, b) => a + b, 0) / 20, frac = Math.max(0.2, Math.min(1, ctx.frac || 1)), vr = v20 ? D.v[n] / frac / v20 : 1;
    const hi20 = Math.max(...D.h.slice(n - 20, n)), rsiN = I.rsi[n], why = [], add = (p, t) => { sc += p; if (t) why.push((p > 0 ? '+' : '') + p + ' ' + t); };
    let sc = 40;
    if (clv >= 0.8) add(20, 'closing near the day\'s high'); else if (clv >= 0.65) add(12, 'closing in the upper part of the range'); else if (clv < 0.4) add(-15, 'closing weak, near the low');
    if (chg >= 0.5 && chg <= 5) add(12, `up ${chg.toFixed(1)}% today`); else if (chg > 5 && chg <= 8) add(4, `up ${chg.toFixed(1)}% (stretched)`); else if (chg > 8) add(-8, `up ${chg.toFixed(1)}% — exhaustion risk`); else if (chg < -1) add(-12, `down ${chg.toFixed(1)}% today`); else if (chg < 0) add(-4, 'red day');
    if (vr >= 2) add(15, `volume ${vr.toFixed(1)}× normal`); else if (vr >= 1.4) add(9, `volume ${vr.toFixed(1)}× normal`); else if (vr < 0.8) add(-5, 'light volume');
    if (c > hi20) add(15, 'closing above the 20-day high (breakout)'); else if (c >= hi20 * 0.985) add(6, 'just under the 20-day high');
    if (c > I.e20[n] && I.e20[n] > I.e50[n]) add(10, 'above rising 20 & 50 EMAs'); else if (c < I.e50[n]) add(-10, 'below the 50 EMA');
    if (rsiN >= 55 && rsiN <= 72) add(6, `RSI ${rsiN.toFixed(0)} (strong, not overbought)`); else if (rsiN > 78) add(-8, `RSI ${rsiN.toFixed(0)} overbought`);
    if (intra && intra.c && intra.c.length > 12) {
      const k = intra.c.length - 1, back = Math.max(0, k - 12), lh = (intra.c[k] / intra.c[back] - 1) * 100;
      if (lh > 0.2 && clv >= 0.75) add(10, `last hour +${lh.toFixed(1)}%, buyers into the close`); else if (lh < -0.7) add(-10, `last hour ${lh.toFixed(1)}% (selling into the close)`);
    }
    if (ctx.nifChg != null && chg - ctx.nifChg > 1) add(6, `beat Nifty by ${(chg - ctx.nifChg).toFixed(1)}%`);
    if (ctx.regime != null) { if (ctx.regime >= 55) add(4, 'market trend supportive'); else if (ctx.regime < 45) add(-6, 'weak market'); }
    if (o > pc * 1.03 && c < o) add(-8, 'gap-up that faded');
    let score = Math.max(0, Math.min(100, Math.round(40 + 0.6 * (sc - 40)))); // points scaled so only near-perfect closes reach 90+
    const tick = 0.05, rt = x => +(Math.round(x / tick) * tick).toFixed(2);
    const stop = rt(Math.max(l - 0.1 * at, c - 1.2 * at)), risk = Math.max(c - stop, c * 0.004);
    const out = { score, why, entry: rt(c), stop, t1: rt(c + Math.max(risk, c * 0.015)), t2: rt(c + Math.max(2 * risk, c * 0.03)), clv: +clv.toFixed(2), vr: +vr.toFixed(2), chg: +chg.toFixed(2) };
    // proven bullish candle patterns on today's candle (model.json candles; only once the candle is ~complete): explanation only —
    // the Tomorrow score is NOT changed. out.candles = ≤ 3 compact items with the measured next-day stats and trade levels.
    if (E.MODEL.candles && (ctx.frac == null || ctx.frac >= 0.85)) {
      try {
        const pr = E.candleCall(D, n, I, { niftyAbove200: ctx.niftyAbove200 }).items.filter(x => x.trade && x.b > 0);
        if (pr.length) { out.candles = pr.slice(0, 3).map(E.candleSlim); pr.slice(0, 2).forEach(x => why.push(`candle: ${x.n} — ${x.trade.text}`)); }
      } catch (e) {}
    }
    const L = E.MODEL.btst; // learned next-day model (tools/research.js), only when it beat the rule score out of sample
    if (L) {
      const F = E.btstFeatures(D, I, n, intra, ctx), rule = score;
      out.score = E.linScore(L, F, rule); out.rule = rule;
      const top = E.linWhy(L, F, 2, E.BTST_LBL).filter(x => x.c > 0).map(x => x.lbl.toLowerCase());
      why.unshift(`learned model ${out.score}${top.length ? ': ' + top.join(', ') : ''} (rules alone ${rule})`);
      if (L.exit && L.exit.rule) out.exit = { rule: L.exit.rule, text: L.exit.text || '', edge: L.exit.edge !== false }; // edge false = no after-cost profit in backtests
    }
    return out;
  };
  // Next-day (BTST) feature vector at bar n — same inputs E.btstAt sees (no look-ahead) + candidates. Used by research.js and the app.
  E.btstFeatures = function (D, I, n, intra, ctx = {}) {
    const c = D.c[n], o = D.o[n], h = D.h[n], l = D.l[n], pc = D.c[n - 1], at = atrAt(I, n, c);
    const rng = Math.max(h - l, c * 0.002), clv = (c - l) / rng, chg = (c / pc - 1) * 100;
    const v20 = D.v.slice(n - 20, n).reduce((a, b) => a + b, 0) / 20, frac = Math.max(0.2, Math.min(1, ctx.frac || 1)), vr = v20 ? D.v[n] / frac / v20 : 1;
    const hi20 = Math.max(...D.h.slice(n - 20, n)), pr = n >= 2 ? Math.max(D.h[n - 1] - D.l[n - 1], pc * 0.002) : NaN;
    let lastHr = NaN; if (intra && intra.c && intra.c.length > 12) { const k = intra.c.length - 1; lastHr = (intra.c[k] / intra.c[Math.max(0, k - 12)] - 1) * 100; }
    let nr7 = 1; for (let k = 1; k < 7; k++) if (D.h[n - k] - D.l[n - k] <= h - l) nr7 = 0;
    const F = {
      clv, chg, vr: Math.log(Math.max(0.05, vr)), brk20: c > hi20 ? 1 : 0, nearHi20: c / hi20 - 1, trend: c > I.e20[n] && I.e20[n] > I.e50[n] ? 1 : 0, below50: c < I.e50[n] ? 1 : 0,
      rsi: I.rsi[n], lastHr, beat: ok(ctx.nifChg) ? chg - ctx.nifChg : NaN, gapFade: o > pc * 1.03 && c < o ? 1 : 0, gap: (o / pc - 1) * 100,
      uwick: (h - Math.max(o, c)) / rng, lwick: (Math.min(o, c) - l) / rng, body: (c - o) / rng, ret5: n >= 5 ? (c / D.c[n - 5] - 1) * 100 : NaN, atrp: at / c * 100, d20: (c - I.e20[n]) / at,
      mom3: n >= 84 ? D.c[n - 21] / D.c[n - 84] - 1 : NaN, hi52: c / maxIn(D.h, n - 251, n) - 1, prevClv: n >= 2 ? (pc - D.l[n - 1]) / pr : NaN, nr7, inside: h < D.h[n - 1] && l > D.l[n - 1] ? 1 : 0,
      rangeX: (h - l) / at,
    };
    for (const k in F) if (!ok(F[k])) F[k] = NaN;
    return F;
  };
  E.BTST_LBL = { clv: 'close near the high', chg: "today's change", vr: 'volume vs normal', brk20: '20-day breakout', nearHi20: 'distance to 20-day high', trend: 'above rising 20/50 EMAs', below50: 'below the 50 EMA',
    rsi: 'RSI', lastHr: 'last-hour move', beat: 'beat Nifty today', gapFade: 'faded gap-up', gap: "today's opening gap", uwick: 'upper wick', lwick: 'lower wick', body: 'candle body', ret5: '5-day return',
    atrp: 'volatility', d20: 'stretch above the 20 EMA', mom3: '3-month momentum', hi52: 'distance to 52-week high', prevClv: "yesterday's close location", nr7: 'narrow-range day', inside: 'inside day', rangeX: 'day range vs ATR' };
  E.quick = function (D, opts = {}) {
    const r = E.analyze(D, Object.assign({}, opts, { backtest: true }));
    if (r.err) return r;
    const H2 = r.horizons; delete r.I;
    const slim = h => h && !h.na ? Object.assign({ score: h.score, action: h.action, dir: h.dir, bt: h.bt, fv: h.fv, calib: h.calib, lvL: h.lvL }, h.rule != null ? { rule: h.rule } : {},
      E.packAlgos(h), h.ens != null ? { ens: h.ens } : {}) : h;
    return { t: D.t[D.t.length - 1], barT: r.barT, live: r.live, mv: E.MODEL.v || 0, price: r.price, chg: r.chg, overall: r.overall, act: r.overallAction, swing: slim(H2.swing), short: slim(H2.short), intraday: slim(H2.intraday), long: slim(H2.long), medium: slim(H2.medium), horizons: { swing: slim(H2.swing), short: slim(H2.short), medium: slim(H2.medium), long: slim(H2.long) }, turnover: r.stats.turnover, ret63: r.stats.ret63, patterns: r.patterns.map(p => ({ n: p.n, b: p.b })), setups: r.setups.map(s => ({ n: s.n, k: s.k, b: s.b, q: s.q })), chartPats: (r.chartPats || []).map(p => ({ n: p.n, b: p.b, q: p.q, status: p.status, target: p.target })), cross: r.cross, candles: (r.candles || []).slice(0, 3).map(E.candleSlim), volx: r.stats.volx, rsi: r.stats.rsi, e20: r.stats.e20, e50: r.stats.e50, e200: r.stats.e200, atr: r.stats.atr, hi52: r.stats.hi52, lo52: r.stats.lo52, max20: r.stats.max20, deliv: ok(r.stats.deliv) ? r.stats.deliv : undefined, xs: opts.xs || undefined, panel: r.panel };
  };

  E._factors = (I, i, hz) => factors(I, i, hz, {});
  E._rawFactors = (I, i, hz) => factors(I, i, hz, { raw: 1 });
  E._combine = combine; E._toScore = toScore; E._fkey = fkey; E._atrAt = (I, i, px) => atrAt(I, i, px);
  E._levels = (I, i, hz, dir, tick, price) => levels(I, i, hz, dir, tick, price);
  if (typeof module !== 'undefined' && module.exports) module.exports = E; else root.Engine = E;
})(typeof self !== 'undefined' ? self : this);
