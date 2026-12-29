/* DayTrader Desk — option chain data + maths (options agent, round 4).
   window.OC in the app; in Node `require('./www/optchain.js')` gives the pure maths (tools/optchain.test.js).

   Data sources, best first:
   1. NSE option chain JSON (www.nseindia.com, phone only: native HTTP bypasses CORS; needs a cookie from the
      /option-chain page first). Current API (2025-26): /api/option-chain-contract-info?symbol=X (expiry list) +
      /api/option-chain-v3?type=Indices|Equity&symbol=X&expiry=DD-Mon-YYYY. Older API kept as fallback:
      /api/option-chain-indices?symbol=X · /api/option-chain-equities?symbol=X (all expiries in one reply).
      Gives LTP, change, OI, change in OI, volume, IV, best bid/ask. Cached 30 s.
   2. mStock (when logged in): live LTP overlaid on the NSE rows on screen; mStock-only chain when NSE fails
      (strikes from the script master, LTP + previous close from the quote API; no OI/volume/IV from mStock).
   3. Model (neither available): Black-Scholes premiums from India VIX / historical volatility, clearly labelled
      "estimated premiums".
   IV is solved from the LTP when the source has none; Greeks are Black-Scholes (r = 6.5 %, q = 0), time to expiry
   in calendar time to 15:30 IST on expiry day (the convention NSE uses for its IV column). Nothing here places orders. */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports;
  const OC = {};
  // exact listed contract (for the trade tracker): {k:'NFO:…', lot, exp, strike} from mStock's contract list, or null
  OC.contract = async function (und, exp, strike, cp) {
    if (typeof MS === 'undefined' || !MS.optContracts) return null;
    const L = await MS.optContracts(und).catch(() => null); if (!L) return null;
    const r = L.find(x => x[2] === exp && Math.abs(+x[3] - +strike) < 1e-6 && x[4] === cp); return r ? { k: r[6] + ':' + r[0], lot: r[5], exp: r[2], strike: +r[3] } : null;
  };
  const ok = x => typeof x === 'number' && isFinite(x);
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const r2 = x => Math.round(x * 100) / 100;
  const r05 = x => Math.round(x * 20) / 20; // NSE option tick = ₹0.05
  const f2 = x => (+x).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  OC.RF = 0.065;
  OC.INDICES = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50', 'SENSEX', 'BANKEX'];
  OC.BSE = ['SENSEX', 'BANKEX', 'SENSEX50']; // not on NSE's option chain: mStock or model only
  OC.isIndex = u => OC.INDICES.includes(u) || u === 'SENSEX50';

  // ======================================================================================================
  // 1. Black-Scholes, implied volatility, time to expiry
  // ======================================================================================================
  function ncdf(x) { // Abramowitz–Stegun 7.1.26 via erf, |error| < 1.5e-7
    const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2), y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
    return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
  }
  const npdf = x => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  OC.ncdf = ncdf;
  // S spot, K strike, T years, sig annual vol (0.15 = 15 %), cp 'CE'|'PE'
  // → {p, delta, gamma (per ₹1 of spot), theta (₹ per calendar day), vega (₹ per 1 vol point), pitm (risk-neutral N(d2))}
  OC.bs = function (S, K, T, sig, cp, r = OC.RF, q = 0) {
    const intr = cp === 'CE' ? Math.max(0, S - K) : Math.max(0, K - S);
    if (!(S > 0) || !(K > 0)) return { p: 0, delta: 0, gamma: 0, theta: 0, vega: 0, pitm: 0 };
    if (!(T > 0) || !(sig > 0)) return { p: intr, delta: intr > 0 ? (cp === 'CE' ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0, pitm: intr > 0 ? 1 : 0 };
    const sq = Math.sqrt(T), d1 = (Math.log(S / K) + (r - q + sig * sig / 2) * T) / (sig * sq), d2 = d1 - sig * sq;
    const dq = Math.exp(-q * T), dr = Math.exp(-r * T), pd = npdf(d1);
    const p = cp === 'CE' ? S * dq * ncdf(d1) - K * dr * ncdf(d2) : K * dr * ncdf(-d2) - S * dq * ncdf(-d1);
    const delta = cp === 'CE' ? dq * ncdf(d1) : dq * (ncdf(d1) - 1);
    const gamma = dq * pd / (S * sig * sq);
    const th = -S * dq * pd * sig / (2 * sq) + (cp === 'CE' ? q * S * dq * ncdf(d1) - r * K * dr * ncdf(d2) : -q * S * dq * ncdf(-d1) + r * K * dr * ncdf(-d2));
    return { p: Math.max(p, 0), delta, gamma, theta: th / 365, vega: S * dq * pd * sq / 100, pitm: cp === 'CE' ? ncdf(d2) : ncdf(-d2) };
  };
  // implied vol from a premium: Newton steps kept inside a shrinking bisection bracket. null when the price is
  // below intrinsic (stale / illiquid quote) or above the no-arbitrage ceiling.
  OC.iv = function (price, S, K, T, cp, r = OC.RF, q = 0) {
    if (!(price > 0) || !(S > 0) || !(K > 0) || !(T > 0)) return null;
    const dr = Math.exp(-r * T), dq = Math.exp(-q * T);
    const lower = cp === 'CE' ? Math.max(0, S * dq - K * dr) : Math.max(0, K * dr - S * dq), upper = cp === 'CE' ? S * dq : K * dr;
    if (price <= lower + 1e-9 || price >= upper) return null;
    let lo = 1e-4, hi = 5, x = 0.25;
    if (OC.bs(S, K, T, hi, cp, r, q).p < price) return null;
    for (let i = 0; i < 100; i++) {
      const b = OC.bs(S, K, T, x, cp, r, q), f = b.p - price;
      if (Math.abs(f) < 1e-6) return x;
      if (f > 0) hi = x; else lo = x;
      const vg = b.vega * 100; // ∂p/∂σ
      let nx = vg > 1e-10 ? x - f / vg : (lo + hi) / 2;
      if (!(nx > lo && nx < hi)) nx = (lo + hi) / 2;
      if (Math.abs(nx - x) < 1e-8) return nx;
      x = nx;
    }
    return x;
  };
  const expMs = exp => Date.parse(exp + 'T15:30:00+05:30');
  // years to expiry (calendar time to 15:30 IST on expiry day)
  OC.tYears = (exp, now = Date.now()) => Math.max(0, expMs(exp) - now) / (365 * 864e5);
  const istParts = (t = Date.now()) => { const d = new Date(t + 5.5 * 3600e3); return { day: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
  const addDay = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const holidays = () => (typeof NSE_HOLIDAYS !== 'undefined' ? NSE_HOLIDAYS : (root && root.NSE_HOLIDAYS) || new Set()); // eslint-disable-line no-undef
  // app list (app.js NSE_HOLIDAYS) ∪ the 2025–2027 exchange list below (OC.HOL), so 2027 is right even before app.js is updated
  OC.isTradingDay = s => { const w = new Date(s + 'T00:00:00Z').getUTCDay(); return w > 0 && w < 6 && !holidays().has(s) && !(OC.HOL && OC.HOL.has(s)); };
  // trading sessions left including today's (if it has not closed) and the expiry day itself
  OC.tradingDaysLeft = function (exp, now = Date.now()) {
    const p = istParts(now); let d = p.day, n = 0;
    if (p.mins >= 930) d = addDay(d, 1);
    for (let k = 0; d <= exp && k < 400; k++, d = addDay(d, 1)) if (OC.isTradingDay(d)) n++;
    return n;
  };
  OC.calDaysLeft = (exp, now = Date.now()) => Math.max(0, (expMs(exp) - now) / 864e5);

  // ======================================================================================================
  // 2. Chain analytics
  // ======================================================================================================
  OC.INTERP = { LB: 'Long build-up', SB: 'Short build-up', SC: 'Short covering', LU: 'Long unwinding' };
  // price change × change in OI → who is active at this strike
  OC.interpret = (chg, doi) => !(chg) || !(doi) ? '' : chg > 0 ? (doi > 0 ? 'LB' : 'SC') : (doi > 0 ? 'SB' : 'LU');
  // max pain: the expiry level at which option BUYERS collect the least (writers pay out least)
  OC.maxPain = function (rows) {
    let best = null, bestV = Infinity;
    for (const x of rows) {
      let v = 0;
      for (const r of rows) {
        if (r.ce && r.ce.oi) v += r.ce.oi * Math.max(0, x.k - r.k);
        if (r.pe && r.pe.oi) v += r.pe.oi * Math.max(0, r.k - x.k);
      }
      if (v < bestV) { bestV = v; best = x.k; }
    }
    return rows.some(r => (r.ce && r.ce.oi) || (r.pe && r.pe.oi)) ? best : null;
  };
  // fill iv (solved when missing), Greeks and OI interpretation on every side of every row
  OC.enrich = function (ch, now = Date.now()) {
    const T = OC.tYears(ch.exp, now), S = ch.spot; ch.T = T;
    for (const r of ch.rows) for (const cp of ['CE', 'PE']) {
      const x = r[cp.toLowerCase()]; if (!x) continue;
      if (!(x.ivSrc > 0)) x.iv = x.ltp > 0 ? OC.iv(x.ltp, S, r.k, T, cp) : null; else x.iv = x.ivSrc;
      x.g = x.iv ? OC.bs(S, r.k, T, x.iv, cp) : null;
      x.interp = OC.interpret(x.chg, x.doi);
      x.itm = cp === 'CE' ? r.k < S : r.k > S;
    }
    return ch;
  };
  OC.analytics = function (ch) {
    const R = ch.rows, S = ch.spot; if (!R.length) return {};
    const sum = (f) => R.reduce((a, r) => a + (f(r) || 0), 0);
    const ceOI = sum(r => r.ce && r.ce.oi), peOI = sum(r => r.pe && r.pe.oi), ceV = sum(r => r.ce && r.ce.vol), peV = sum(r => r.pe && r.pe.vol);
    const atmR = R.reduce((b, r) => !b || Math.abs(r.k - S) < Math.abs(b.k - S) ? r : b, null);
    const argmax = f => { let b = null; for (const r of R) { const v = f(r); if (v > 0 && (!b || v > f(b))) b = r; } return b ? b.k : null; };
    const step = R.length > 1 ? Math.min(...R.slice(1).map((r, i) => r.k - R[i].k).filter(d => d > 0)) : 0;
    const straddle = atmR && atmR.ce && atmR.pe && atmR.ce.ltp > 0 && atmR.pe.ltp > 0 ? atmR.ce.ltp + atmR.pe.ltp : null;
    const ivs = atmR ? [atmR.ce && atmR.ce.iv, atmR.pe && atmR.pe.iv].filter(v => v > 0) : [];
    const atmIV = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null;
    const sigMove = atmIV && ch.T ? S * atmIV * Math.sqrt(ch.T) : null;
    // skew: OTM put IV − OTM call IV about one expected move away (vol points)
    let skew = null;
    if (atmR && step) {
      const d = Math.max(step, Math.round((straddle || sigMove || step) / step) * step), pr = R.find(r => r.k === atmR.k - d), cr = R.find(r => r.k === atmR.k + d);
      if (pr && cr && pr.pe && cr.ce && pr.pe.iv && cr.ce.iv) skew = { pts: r2((pr.pe.iv - cr.ce.iv) * 100), d, put: pr.pe.iv, call: cr.ce.iv };
    }
    const hasOI = ceOI + peOI > 0;
    return {
      atm: atmR && atmR.k, step, hasOI,
      pcr: hasOI && ceOI ? peOI / ceOI : null, pcrVol: ceV ? peV / ceV : null, ceOI, peOI,
      maxPain: hasOI ? OC.maxPain(R) : null,
      straddle, expMove: straddle, sigMove, atmIV,
      res: argmax(r => r.ce && r.ce.oi), sup: argmax(r => r.pe && r.pe.oi),
      buildCE: argmax(r => r.ce && r.ce.doi), buildPE: argmax(r => r.pe && r.pe.doi),
      unwindCE: argmax(r => r.ce && -r.ce.doi), unwindPE: argmax(r => r.pe && -r.pe.doi),
      skew, maxCeOI: Math.max(0, ...R.map(r => (r.ce && r.ce.oi) || 0)), maxPeOI: Math.max(0, ...R.map(r => (r.pe && r.pe.oi) || 0)),
    };
  };
  // compact Indian number: 1.2K · 3.4L · 1.1Cr
  OC.cmp = function (n, d = 1) {
    if (n == null || !isFinite(n)) return '–';
    const a = Math.abs(n), s = n < 0 ? '-' : '';
    if (a >= 1e7) return s + (a / 1e7).toFixed(a >= 1e8 ? 0 : d) + 'Cr';
    if (a >= 1e5) return s + (a / 1e5).toFixed(a >= 1e6 ? 0 : d) + 'L';
    if (a >= 1e3) return s + (a / 1e3).toFixed(a >= 1e4 ? 0 : d) + 'K';
    return s + Math.round(a);
  };
  const MONS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  OC.toNse = iso => `${iso.slice(8, 10)}-${MONS[+iso.slice(5, 7) - 1]}-${iso.slice(0, 4)}`; // 2026-11-25 → 25-Nov-2026
  OC.fromNse = s => { const m = String(s || '').match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})/); if (!m) return null; const mo = MONS.findIndex(x => x.toLowerCase() === m[2].toLowerCase()); return mo < 0 ? null : `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`; };
  OC.expLabel = iso => { const d = new Date(iso + 'T00:00:00Z'); return `${d.getUTCDate()} ${MONS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
  OC.dayName = iso => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(iso + 'T00:00:00Z').getUTCDay()];

  // ======================================================================================================
  // 3. Professional call: contract selection + premium plan from real chain data
  // ======================================================================================================
  OC.CFG = {
    deltaLo: 0.45, deltaHi: 0.65, deltaAim: 0.55,
    minSlPct: 0.15,   // premium stop at least 15 % below entry (noise)
    maxSlPct: 0.45,   // and never more than 45 % (cap: exit on the premium even if spot hasn't hit its stop)
    maxSpreadPct: 0.03, minOIShare: 0.08, minRR: 1.2, minConf: 60,
    staleMin: 10,     // market open: quotes older than this many minutes are not used to price a call
    holdDays: { intraday: 0.2, swing: 3 },   // calendar days of theta charged to targets (half to the stop)
    minDaysLeft: { intraday: 2, swing: 4 },  // trading days to expiry; nearer → next expiry
  };
  // Premium after the underlying moves dS (to S1) and `days` calendar days pass.
  // Taylor: P0 + Δ·dS + ½Γ·dS² + Θ·days (Θ per calendar day, negative for a long option).
  // When the IV and time are known (m = {iv, T, S0}) the premium is ALSO fully re-priced with Black-Scholes at (S1, T − days)
  // plus the market-vs-model basis; for targets the lower of the two is used (the constant-gamma Taylor term overshoots
  // badly for big moves near expiry), for the stop the re-priced value (where the stop really triggers). Never below intrinsic.
  OC.project = function (P0, g, dS, days, K, S1, cp, m) {
    const intr = cp === 'CE' ? Math.max(0, S1 - K) : Math.max(0, K - S1);
    let p = P0 + g.delta * dS + 0.5 * g.gamma * dS * dS + g.theta * days;
    if (m && m.iv > 0 && m.T > 0 && m.S0 > 0) {
      const T1 = Math.max(m.T - days / 365, 1 / (365 * 1440)), basis = P0 - OC.bs(m.S0, K, m.T, m.iv, cp).p, full = OC.bs(S1, K, T1, m.iv, cp).p + basis;
      p = (cp === 'CE' ? S1 - m.S0 : m.S0 - S1) > 0 ? Math.min(p, full) : full;
    }
    return Math.max(intr, 0.05, p);
  };
  // which expiry to trade: nearest with enough sessions left
  OC.pickExpiry = function (expiries, hz, now = Date.now(), cfg) {
    const C = cfg || OC.CFG, need = C.minDaysLeft[hz] || 2, today = istParts(now).day, L = (expiries || []).filter(e => e >= today).sort(); // never an expired contract
    const i = L.findIndex(e => OC.tradingDaysLeft(e, now) >= need); if (i < 0) return L[L.length - 1] || null;
    return C.expNext && hz === 'swing' && L[i + 1] ? L[i + 1] : L[i];
  };
  // o: analysis from indexOption() {sym, side, ce, pe, L:{entry,stop,t1,t2}, hzKey:'intraday'|'swing', open, late}
  // ch: enriched chain with analytics; ctx: {hv (annual), vix (pts), now}
  OC.buildCall = function (o, ch, ctx = {}) {
    const C = ctx.cfg || OC.CFG, tune = ctx.tune || null, now = ctx.now || Date.now(), hz = o.hzKey === 'intraday' ? 'intraday' : 'swing'; // ctx.cfg / ctx.tune: tuned parameters (data/fno_params.json); absent → today's constants
    const res = { sym: o.sym, side: o.side, hz, conv: Math.max(o.ce || 0, o.pe || 0), why: [], warn: [], at: now };
    const no = t => Object.assign(res, { notrade: t });
    if (!o.side) return no(o.blockWhy || `Neither side is rated ${o.thr || 65}+ (CALL ${o.ce} · PUT ${o.pe}). Without an edge, time decay beats option buyers. Wait.`);
    if (o.banned || ctx.banned) return no(`${o.sym} is in the F&O ban period (market-wide position limit above 95%): no fresh positions allowed, only square-offs. No option call until it leaves the ban list.`);
    if (o.late) return no('Last hour of the session: theta decay is fastest and there is no time for the move. No fresh option buys today.');
    if (!o.L) return no(`The ${o.side === 'CE' ? 'bullish' : 'bearish'} rating has no valid entry/stop/target on the ${hz} chart yet.`);
    if (!ch || !ch.rows || !ch.rows.length) return no('No option prices available for this underlying right now.');
    const cp = o.side, sd = cp.toLowerCase(), dir = cp === 'CE' ? 1 : -1, S = ch.spot, L = o.L, an = ch.an || {};
    res.exp = ch.exp; res.daysLeft = OC.tradingDaysLeft(ch.exp, now); res.calDays = OC.calDaysLeft(ch.exp, now); res.lot = ch.lot; res.src = ch.src; res.est = ch.src === 'Model';
    // ---- edge cases: expired / expiry-day (0 DTE) contract, stale quotes, unknown lot
    if (ch.exp < istParts(now).day || res.daysLeft < 1) return no(`The ${ch.exp} contract has expired: reload the chain for the next expiry.`);
    if (res.daysLeft <= 1) return no(`Expiry day (0 DTE) for the ${ch.exp} contract: time value collapses intraday and the research never buys it. Next expiry only.`);
    const qAt = Math.max(ch.ts || 0, ch.liveAt || 0); // quote time from NSE's timestamp / the last mStock LTP overlay (not our fetch time)
    if (o.open && ch.src !== 'Model' && qAt > 0 && now - qAt > C.staleMin * 60e3) return no(`Option prices are stale (last quote ${new Date(qAt + 5.5 * 3600e3).toISOString().slice(11, 16)} IST, over ${C.staleMin} min old): not pricing a call off them. Refresh the chain.`);
    if (!(ch.lot > 0)) res.warn.push('Lot size unknown for this expiry (log in to mStock for the exchange contract list): check the lot before sizing.');
    else { const lw = OC.lotWarn(o.sym, ch.exp, ch.lot); if (lw) res.warn.push(lw); }
    { const cw = OC.calWarn(ch.exp); if (cw) res.warn.push(cw); }
    // ---- candidates: right side, priced, Greeks known, within ±12 strikes of ATM
    const near = ch.rows.filter(r => r[sd] && r[sd].ltp > 0 && r[sd].g && Math.abs(r.k - S) <= 12 * (an.step || S * 0.01));
    const depth = o.open !== false && ch.src !== 'Model' && ch.rows.some(q => (q.ce && q.ce.bid > 0) || (q.pe && q.pe.bid > 0));
    const maxOI = Math.max(0, ...near.map(r => r[sd].oi || 0)), ois = near.map(r => r[sd].oi || 0).filter(v => v > 0).sort((a, b) => a - b), medOI = ois.length ? ois[ois.length >> 1] : 0;
    const liq = r => {
      const x = r[sd], why = [];
      if (medOI > 0 && (x.oi || 0) < C.minOIShare * medOI * 3) why.push('low OI'); // < 25 % of the typical strike's OI
      if (x.bid > 0 && x.ask > 0 && (x.ask - x.bid) / ((x.ask + x.bid) / 2) > C.maxSpreadPct && x.ask - x.bid > 0.5) why.push('wide bid/ask');
      if (depth && !(x.bid > 0)) why.push('no bid'); // the chain has a market depth but nobody bids this strike: you could not get out
      if (ch.src !== 'Model' && ch.hasVol && !(x.vol > 0) && o.open) why.push('no volume');
      return why;
    };
    const scored = near.map(r => { const d = Math.abs(r[sd].g.delta), lw = liq(r); return { r, d, lw, inBand: d >= C.deltaLo && d <= C.deltaHi, score: -Math.abs(d - C.deltaAim) * 10 + (maxOI ? (r[sd].oi || 0) / maxOI : 0) * 0.6 - lw.length * 3 }; });
    let pick = ctx.lockK != null ? scored.find(x => x.r.k === ctx.lockK && !x.lw.length) : null; // live ticks keep the chosen strike
    if (!pick) pick = scored.filter(x => x.inBand && !x.lw.length).sort((a, b) => b.score - a.score)[0];
    if (!pick) {
      pick = scored.filter(x => !x.lw.length && x.d >= 0.35 && x.d <= 0.75).sort((a, b) => b.score - a.score)[0];
      if (pick) res.warn.push(`No liquid strike inside delta ${C.deltaLo}–${C.deltaHi}; nearest liquid one has delta ${pick.d.toFixed(2)}.`);
    }
    if (!pick) return no(`No liquid ${cp} strike near delta ${C.deltaLo}–${C.deltaHi} (low OI / wide spreads). Illiquid options cost you on entry and exit.`);
    const r = pick.r, x = r[sd], g = x.g, K = r.k, P0 = x.ltp;
    res.k = K; res.cp = cp; res.key = x.key || null; res.ltp = P0; res.g = g; res.iv = x.iv; res.oi = x.oi; res.doi = x.doi; res.vol = x.vol; res.bid = x.bid; res.ask = x.ask;
    res.strikeWhy = `Delta ${Math.abs(g.delta).toFixed(2)} (aim ${C.deltaLo}–${C.deltaHi}: moves ~${Math.round(Math.abs(g.delta) * 100)} paise per ₹1 of ${o.sym}, cheaper than ITM, decays slower than OTM)` +
      (x.oi ? ` · OI ${OC.cmp(x.oi)}${maxOI ? ` (${Math.round(x.oi / maxOI * 100)}% of the side's max)` : ''}` : '') +
      (x.bid > 0 && x.ask > 0 ? ` · spread ₹${r2(x.ask - x.bid)}` : '') + (res.daysLeft != null ? ` · ${res.daysLeft} trading day${res.daysLeft === 1 ? '' : 's'} to expiry` : '');
    // ---- entry range from live LTP ± half spread / slippage
    const half = x.bid > 0 && x.ask > x.bid ? (x.ask - x.bid) / 2 : 0, slip = Math.max(half, P0 * 0.005, 0.05);
    res.entryLo = r05(Math.max(0.05, P0 - slip)); res.entryHi = r05(P0 + slip); const E = res.entryHi;
    // ---- premium plan from the underlying plan (Δ + ½Γ·ΔS² + θ·days)
    const hd = C.holdDays[hz];
    const M = { iv: x.iv, T: OC.tYears(ch.exp, now), S0: S };
    const slRaw = OC.project(P0, g, L.stop - S, hd / 2, K, L.stop, cp, M);
    let sl = Math.min(slRaw, P0 * (1 - C.minSlPct)); res.slCapped = false;
    if (sl < P0 * (1 - C.maxSlPct)) { sl = P0 * (1 - C.maxSlPct); res.slCapped = true; }
    res.sl = r05(sl); res.t1 = r05(OC.project(P0, g, L.t1 - S, hd / 2, K, L.t1, cp, M)); res.t2 = r05(OC.project(P0, g, L.t2 - S, hd, K, L.t2, cp, M));
    res.slU = L.stop; res.t1U = L.t1; res.t2U = L.t2; res.entryU = L.entry; res.spot = S;
    if (tune) { // tuned exits (backtested by tools/fno_research.js): underlying stop in ATR, target as premium multiple / ATR, fixed premium stop already applied via C
      const atr = ctx.atr > 0 ? ctx.atr : null, mid = hd / 2;
      if (tune.stopU != null && tune.stopU !== 'lvl' && atr) { res.slU = r2(S - dir * tune.stopU * atr); const s2 = OC.project(P0, g, res.slU - S, mid, K, res.slU, cp, M); res.sl = r05(Math.min(s2, P0 * (1 - C.minSlPct))); if (res.sl < P0 * (1 - C.maxSlPct)) { res.sl = r05(P0 * (1 - C.maxSlPct)); res.slCapped = true; } }
      else if (tune.stopU === null) res.warn.push('Tuned exit: no underlying stop, only the premium stop (' + Math.round(C.maxSlPct * 100) + '%).');
      if (tune.tgt && tune.tgt.kind === 'prem') { res.t1 = r05(P0 * (1 + tune.tgt.v)); res.t2 = r05(P0 * (1 + 1.5 * tune.tgt.v)); res.warn.push(`Tuned exit: book everything at +${Math.round(tune.tgt.v * 100)}% premium (Target 1).`); }
      else if (tune.tgt && tune.tgt.kind === 'und' && atr) { res.t1U = r2(S + dir * tune.tgt.v * atr); res.t2U = r2(S + dir * tune.tgt.v * 1.6 * atr); res.t1 = r05(OC.project(P0, g, res.t1U - S, mid, K, res.t1U, cp, M)); res.t2 = r05(OC.project(P0, g, res.t2U - S, hd, K, res.t2U, cp, M)); res.warn.push(`Tuned exit: book everything at ${tune.tgt.v}×ATR move in ${o.sym} (Target 1).`); }
      else if (tune.tgt && tune.tgt.kind === 'none') res.warn.push('Tuned exit: no profit target, exit on the premium stop or the time limit.');
    }
    res.rr = E > res.sl ? (res.t1 - E) / (E - res.sl) : 0; res.rr2 = E > res.sl ? (res.t2 - E) / (E - res.sl) : 0;
    const lot = ch.lot || 0; res.perLot = P0 * lot; res.capLot = E * lot; res.maxLossLot = (E - res.sl) * lot; res.t1Lot = (res.t1 - E) * lot; res.t2Lot = (res.t2 - E) * lot;
    res.be = K + dir * P0; // at expiry
    res.pitm = g.pitm;
    // ---- confidence: engine conviction ± chain context
    let conf = res.conv; const add = (d, t, w) => { conf += d; res.why.push({ t, w: d === 0 ? w || 0 : d }); };
    add(0, `${o.hzLabel || hz} rating: ${cp === 'CE' ? 'CALL' : 'PUT'} side ${res.conv}/100 (≥65 needed)`, 1);
    if (o.why && o.why.length) for (const w of o.why.slice(0, 2)) res.why.push({ t: w.t, w: w.w });
    // Chain readings (PCR, OI walls, strike build-up) are CONTEXT ONLY: free historical OI does not exist for the 5-year walk-forward, so
    // they cannot be shown to add an edge and do not move the confidence (they used to add +3/−4 … ±5). Icons show which way they lean.
    if (an.pcr != null) {
      const p = an.pcr, sup = dir > 0 ? p >= 1.1 : p <= 0.8, agst = dir > 0 ? p <= 0.7 : p >= 1.3;
      add(0, `PCR ${p.toFixed(2)}: ${sup ? (dir > 0 ? 'put writers dominate (support below)' : 'call writers dominate (cap above)') : agst ? 'leans against the trade' : 'neutral'} (context, not scored)`, sup ? 1 : agst ? -1 : 0);
    }
    const wall = dir > 0 ? an.res : an.sup;
    if (wall && (dir > 0 ? wall > S && wall < L.t1 : wall < S && wall > L.t1)) { add(0, `Biggest ${dir > 0 ? 'call' : 'put'} OI wall at ${wall} sits before Target 1 (${f2(r2(L.t1))}): expect ${dir > 0 ? 'selling pressure' : 'support'} there (context)`, -1); res.wallBeforeT1 = wall; }
    else if (wall) add(0, `${dir > 0 ? 'Resistance (max call OI)' : 'Support (max put OI)'} at ${wall} is beyond Target 1 (context)`, 1);
    const opp = dir > 0 ? an.sup : an.res;
    if (opp && Math.abs(opp - S) <= 2 * (an.step || 1)) add(0, `${dir > 0 ? 'Put' : 'Call'} OI cushion at ${opp}, close to spot (context)`, 1);
    if (x.interp) { const good = x.interp === 'LB' || x.interp === 'SC', bad = x.interp === 'SB' || x.interp === 'LU'; add(0, `At ${K} ${cp}: ${OC.INTERP[x.interp]}${x.doi ? ` (ΔOI ${OC.cmp(x.doi)})` : ''} (context)`, good ? 1 : bad ? -1 : 0); }
    if (ctx.fut && ctx.fut.b) add(0, `${o.sym} futures: ${OC.BUILD_TXT[ctx.fut.b]} (context)`, (ctx.fut.b === 'LB' || ctx.fut.b === 'SC') === (dir > 0) ? 1 : -1);
    if (ctx.ivs && ctx.ivs.pct != null) add(0, `IV percentile ${Math.round(ctx.ivs.pct)} (rank ${Math.round(ctx.ivs.rank)}) over ${ctx.ivs.n} stored days: ${OC.ivLabel(ctx.ivs)}`, ctx.ivs.pct >= 80 ? -1 : ctx.ivs.pct <= 20 ? 1 : 0);
    // IV rich?
    const hv = ctx.hv, vix = ctx.vix, iv = x.iv || an.atmIV;
    let rich = false, richWhy = '';
    if (iv && an.atmIV && iv > an.atmIV * 1.2) { rich = true; richWhy = `strike IV ${(iv * 100).toFixed(1)}% is ${Math.round((iv / an.atmIV - 1) * 100)}% above ATM IV`; }
    if (iv && hv && iv / hv >= 1.35) { rich = true; richWhy = `IV ${(iv * 100).toFixed(1)}% vs ${(hv * 100).toFixed(1)}% realised (20-day)`; }
    if (tune && tune.ivSpread != null && ctx.vixPct != null && ctx.vixPct > tune.ivSpread && tune.ivSpread > 0) { rich = true; richWhy = `India VIX is at its ${Math.round(ctx.vixPct)}th 1-year percentile (tuned limit ${tune.ivSpread})`; }
    if (ctx.ivs && ctx.ivs.pct >= 90 && ctx.ivs.n >= 120) { rich = true; richWhy = `ATM IV at its ${Math.round(ctx.ivs.pct)}th percentile of ${ctx.ivs.n} stored days`; }
    const spreadFirst = !!(tune && tune.ivSpread === 0); // research adopted "always a debit spread" (tested out-of-sample like every other exit)
    if (an.atmIV && vix && o.sym === 'NIFTY' && an.atmIV * 100 > vix * 1.25) { rich = true; richWhy = `ATM IV ${(an.atmIV * 100).toFixed(1)}% vs India VIX ${vix.toFixed(1)}`; }
    if (rich) add(-5, `IV is rich: ${richWhy}`);
    else if (iv) add(0, `IV ${(iv * 100).toFixed(1)}%${an.atmIV ? ` (ATM ${(an.atmIV * 100).toFixed(1)}%)` : ''}${hv ? ` · realised ${(hv * 100).toFixed(1)}%` : ''}: fair`, 0);
    res.rich = rich; res.conf = Math.round(clamp(conf, 0, 100));
    // ---- debit spread (defined risk): the PRIMARY trade when IV is rich or the research adopted spreads; otherwise shown as the alternative
    {
      const cands = ch.rows.filter(q => q[sd] && q[sd].ltp > 0 && (!depth || q[sd].bid > 0) && (dir > 0 ? q.k > K && q.k >= L.t1 : q.k < K && q.k <= L.t1)).sort((a, b) => dir * (a.k - b.k));
      const sr = cands[0] || ch.rows.filter(q => q[sd] && q[sd].ltp > 0 && (!depth || q[sd].bid > 0) && dir * (q.k - K) > 0).sort((a, b) => dir * (a.k - b.k))[1];
      if (sr) {
        const sx = sr[sd], buyPx = x.ask > 0 ? x.ask : E, sellPx = sx.bid > 0 ? sx.bid : sx.ltp, debit = r05(buyPx - sellPx), width = Math.abs(sr.k - K);
        if (debit > 0 && width > debit) {
          const sp = { buyK: K, sellK: sr.k, buyPx: r05(buyPx), sellPx: r05(sellPx), sellKey: sx.key || null, sellIv: sx.iv || null, debit, width, maxProfit: r2(width - debit), maxLoss: debit, maxProfitLot: r2((width - debit) * lot), maxLossLot: r2(debit * lot), be: K + dir * debit, rr: r2((width - debit) / debit) };
          sp.pBE = OC.probBetween(S, dir > 0 ? sp.be : 0, dir > 0 ? Infinity : sp.be, an.atmIV || x.iv, M.T);
          if (rich || spreadFirst) res.spread = sp; else res.alt = sp;
          if (spreadFirst && !rich) add(0, 'Debit spread by default: the 5y backtest adopted defined-risk spreads for this index', 0);
        }
      }
    }
    // ---- breakeven at expiry and its probability; legs for the payoff / Greeks view (per unit; × lot in the UI)
    res.pBE = OC.probBetween(S, dir > 0 ? res.be : 0, dir > 0 ? Infinity : res.be, an.atmIV || x.iv, M.T);
    res.legs = res.spread ? [{ k: K, cp, q: 1, px: res.spread.buyPx, iv: x.iv }, { k: res.spread.sellK, cp, q: -1, px: res.spread.sellPx, iv: res.spread.sellIv || x.iv }] : [{ k: K, cp, q: 1, px: E, iv: x.iv }];
    res.T = M.T;
    // ---- timing
    const m = ctx.mins != null ? ctx.mins : istParts(now).mins;
    if (hz === 'intraday') {
      res.window = !o.open ? 'Next session 9:45–11:30 AM, only after the first 15-min candle closes in the trade direction' : m < 585 ? '9:45–11:30 AM, after the 9:15–9:30 candle closes in the trade direction' : m < 690 ? `Now until 11:30 AM` : m < 810 ? 'Now until 1:30 PM (smaller size: less time for the move)' : 'Window closed for today';
      res.exitBy = 'Square off by 3:10 PM. Do not hold overnight.';
      res.valid = `Valid until ${m < 690 || !o.open ? '11:30 AM' : '1:30 PM'} and only while ${o.sym} stays ${dir > 0 ? 'above' : 'below'} ${f2(r2(L.entry - dir * 0.5 * Math.abs(L.entry - L.stop)))}`;
    } else {
      res.window = !o.open ? 'Next session 9:45–11:30 AM (or 2:45–3:15 PM if the trend holds into the close)' : m < 585 ? '9:45–11:30 AM after the first 15-min candle' : m < 870 ? 'Now, or near the close 2:45–3:15 PM' : 'Near the close 2:45–3:15 PM, or next session';
      res.exitBy = `Swing: hold up to ${(tune && tune.hold) || 3} sessions; exit by 3:15 PM the session before expiry (${res.exp}).` + (tune && tune.trail ? ` Trail: after +${Math.round(tune.trail.act * 100)}% keep the stop ${Math.round(tune.trail.off * 100)}% below the peak premium.` : '');
      res.valid = `Valid next 2 sessions while ${o.sym} closes ${dir > 0 ? 'above' : 'below'} ${f2(r2(L.stop))}`;
    }
    // ---- verdict
    if (hz === 'intraday' && o.open && m >= 810) return no('Intraday window closed (after 1:30 PM): not enough time left for the move.');
    if (!res.spread && res.rr < C.minRR) return no(`Reward:risk on the premium is only 1:${res.rr.toFixed(2)} (needs ≥ 1:${C.minRR}) after decay to Target 1. Skip.`);
    if (res.conf < C.minConf) return no(`Engine says ${cp === 'CE' ? 'CALL' : 'PUT'} ${res.conv}, but the chain cuts confidence to ${res.conf} (< ${C.minConf}). Skip.`);
    if (rich && !res.spread) res.warn.push('IV is rich and no sensible spread leg found: size down.');
    if (tune && ctx.tuned) res.tuned = ctx.tuned;
    return res;
  };

  // ======================================================================================================
  // 3b. Tuned parameters (data/fno_params.json, weekly walk-forward research by tools/fno_research.js)
  //     Missing file / missing keys → today's constants. Premiums in that research are SIMULATED, so everything here is labelled "backtest".
  // ======================================================================================================
  const TUNE_META = ['enabled', 'why', 'sim', 'stats', 'ens'];
  OC.EXIT_KEYS = ['strike', 'minDays', 'expNext', 'hold', 'sl', 'stopU', 'tgt', 'trail', 'ivSpread'];
  // tuned parameters for an index. When the research ADOPTED the multi-strategy vote (P.multi.index[und].ens.adopted), the returned
  // object is the engine's entry keys + the ensemble's option-selection/exit keys + the ensemble's stats (enabled even if the single-engine
  // rule is off). P.index[und] itself is never changed, so older app builds keep the old single-engine behaviour.
  OC.tunedFor = function (und, P) {
    P = P || root.FNO_PARAMS; const t = P && P.index && P.index[und]; if (!t || typeof t !== 'object') return null;
    const m = P.multi && P.multi.index && P.multi.index[und], e = m && m.ens;
    if (!e || !e.adopted) return t;
    const o = Object.assign({}, t); for (const k of OC.EXIT_KEYS) delete o[k];
    return Object.assign(o, e.exit || {}, { enabled: true, why: null, stats: e.stats || t.stats, ens: { k: e.k, n: (e.members || []).length, members: e.members || [] } });
  };
  OC.hasTuned = t => !!t && Object.keys(t).some(k => !TUNE_META.includes(k));
  OC.needsVix = t => !!t && (t.vixMax != null || t.vixMin != null || t.vixPctMax != null || t.ivSpread != null);
  // OC.CFG with the tuned strike band / expiry / stop / hold applied (a copy; OC.CFG itself is never modified)
  OC.cfgFor = function (t) {
    const C = JSON.parse(JSON.stringify(OC.CFG)); if (!t) return C;
    if (t.strike) { const a = t.strike.mode === 'delta' ? t.strike.aim : ({ 1: 0.62, 0: 0.5, '-1': 0.4 })[t.strike.n]; if (a > 0) { C.deltaAim = a; C.deltaLo = r2(clamp(a - 0.1, 0.2, 0.9)); C.deltaHi = r2(clamp(a + 0.1, 0.3, 0.9)); } }
    if (t.minDays != null) { C.minDaysLeft.swing = t.minDays; C.minDaysLeft.intraday = Math.min(C.minDaysLeft.intraday, t.minDays); }
    if (t.expNext) C.expNext = true; // research: the expiry AFTER the first one with enough sessions
    if (t.hold != null) C.holdDays.swing = Math.max(1, Math.round(t.hold * 1.4 * 10) / 10);
    if (t.sl != null) { C.minSlPct = t.sl; C.maxSlPct = t.sl; }
    return C;
  };
  // reason string when a tuned entry filter blocks the signal, else null.
  // f: {price, e20, e50, e200, adx, vix, vixPct, gapPct (open vs previous close, % signed in price terms; null if unknown), dow (1=Mon … 5=Fri, entry day), ret1 (ln), sig20}
  OC.filterSignal = function (side, t, f) {
    if (!t || !side) return null; const dir = side === 'CE' ? 1 : -1, c = f.price, nm = side === 'CE' ? 'bullish' : 'bearish';
    switch (t.trend) {
      case 'e20': if (dir * (c - f.e20) <= 0) return `Tuned filter: price is ${dir > 0 ? 'below' : 'above'} the 20 EMA, against a ${nm} trade.`; break;
      case 'e50': if (dir * (c - f.e50) <= 0) return `Tuned filter: price is ${dir > 0 ? 'below' : 'above'} the 50 EMA, against a ${nm} trade.`; break;
      case 'e2050': if (dir * (f.e20 - f.e50) <= 0 || dir * (c - f.e20) <= 0) return 'Tuned filter: 20/50 EMA trend does not support this trade.'; break;
      case 'e200': if (dir * (c - f.e200) <= 0) return `Tuned filter: price is ${dir > 0 ? 'below' : 'above'} the 200 EMA.`; break;
      case 'adx20': if (!(f.adx > 20)) return `Tuned filter: ADX ${Math.round(f.adx || 0)} < 20 (no trend).`; break;
      case 'adx25': if (!(f.adx > 25)) return `Tuned filter: ADX ${Math.round(f.adx || 0)} < 25 (weak trend).`; break;
      case 'e50adx': if (dir * (c - f.e50) <= 0 || !(f.adx > 20)) return 'Tuned filter: needs price on the trade side of the 50 EMA and ADX > 20.'; break;
      default:
    }
    if ((t.vixMax != null || t.vixMin != null || t.vixPctMax != null) && !(f.vix > 0)) return 'Tuned filter needs India VIX, which is unavailable right now: no call until it loads.';
    if (t.vixMax != null && f.vix > t.vixMax) return `Tuned filter: India VIX ${f.vix.toFixed(1)} is above ${t.vixMax} (options too expensive).`;
    if (t.vixMin != null && f.vix < t.vixMin) return `Tuned filter: India VIX ${f.vix.toFixed(1)} is below ${t.vixMin} (too little movement).`;
    if (t.vixPctMax != null && f.vixPct > t.vixPctMax) return `Tuned filter: VIX at its ${Math.round(f.vixPct)}th 1-year percentile (limit ${t.vixPctMax}).`;
    if (f.gapPct != null) { const g = dir * f.gapPct; if (t.gapAgainst != null && g < -t.gapAgainst) return `Tuned filter: the open gapped ${Math.abs(f.gapPct).toFixed(2)}% against the trade.`; if (t.gapWith != null && g > t.gapWith) return `Tuned filter: the open already gapped ${Math.abs(f.gapPct).toFixed(2)}% with the trade (chasing).`; }
    if (t.dowSkip && t.dowSkip.length && t.dowSkip.includes(f.dow)) return `Tuned filter: backtest skips entries on ${['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'][f.dow]}s.`;
    if (t.bigSkip != null && f.sig20 > 0 && dir * f.ret1 >= t.bigSkip * f.sig20) return `Tuned filter: last session already moved ${Math.abs(f.ret1 / f.sig20).toFixed(1)}σ in the trade direction (exhaustion risk).`;
    return null;
  };
  // one line of measured backtest stats for the card; label makes clear it is simulated
  OC.tuneInfo = function (t) {
    const st = t && t.stats && t.stats.test; if (!st || !(st.n > 0)) return null;
    return { tuned: OC.hasTuned(t), why: t.why || null, n: st.n, hit: st.hit, avgR: st.avgR, expPct: st.expPct, from: t.stats.from, to: t.stats.to, ci: st.ci95R || null, enabled: t.enabled !== false, ens: t.ens || null };
  };
  OC.tuneText = function (i) {
    if (!i) return ''; if (!i.enabled) return `Calls switched off by the weekly 5y backtest: ${i.why || 'no after-cost edge out-of-sample'} (simulated premiums; re-tested weekly on this phone).`; const f = (x, d = 1) => (x >= 0 ? '+' : '') + x.toFixed(d);
    return `${i.ens ? `${i.ens.k}-of-${i.ens.n} strategy vote adopted on 5y data` : i.tuned ? 'Tuned on 5y data' : 'Defaults checked on 5y data (nothing beat them)'} · backtest out-of-sample (simulated premiums, after costs): ${f(i.expPct)}% per trade, avg ${f(i.avgR, 2)}R, hit ${Math.round(i.hit)}% over ${i.n} trades. Not a live track record.`;
  };
  // stock F&O gate from the same file: which side the research found an edge on
  OC.stockGate = function (side, P) { // side: 'long' | 'short'
    P = P || root.FNO_PARAMS; const s = P && P.stocks; if (!s) return { ok: true, tuned: false };
    if (s.enabled === false) return { ok: false, tuned: true, why: s.why || `Backtest (5y, out-of-sample ${s.stats && s.stats.test ? s.stats.test.n : '?'} trades) found no after-cost edge in stock futures signals.` };
    const sd = s.signal && s.signal.sides; if (sd && sd !== 'both' && sd !== side) return { ok: false, tuned: true, why: `Backtest found an edge only on the ${sd} side for stock futures.` };
    return { ok: true, tuned: true };
  };

  // ======================================================================================================
  // 3c. Independent index strategies + k-of-N vote (pure; the SAME code runs in tools/fno_research.js and in the app, so the
  //     card shows exactly the vote the research measured). Each strategy gives 'CE' | 'PE' | null (no trade) at the close of the
  //     last completed bar i, for an entry at the next open. Missing inputs (no VIX / no US / no FX data) → that strategy abstains.
  // ======================================================================================================
  // 'pcr' and 'oi' need daily F&O history (NSE F&O bhavcopy → LDB doc 'fno_hist'); without it they abstain, so they can only enter the vote
  // after the walk-forward has measured them on enough TRAIN days (no free historical OI before that: live context only).
  OC.STRATS = ['engine', 'trend', 'donch', 'mr', 'vol', 'gap', 'dow', 'rs', 'us', 'macro', 'pcr', 'oi'];
  OC.STRAT_LBL = { engine: 'Engine score', trend: 'EMA20/50+ADX trend', donch: 'Donchian-20 breakout', mr: 'RSI(2)/%B mean reversion', vol: 'VIX regime', gap: 'Opening gap', dow: 'Weekday/expiry seasonality', rs: 'Bank vs index strength', us: 'US overnight (S&P 500)', macro: 'USDINR + Brent', pcr: 'PCR (OI) extreme', oi: 'Futures OI build-up' };
  OC.STRAT_K = { adxTrend: 20, adxRange: 20, rsiLo: 10, rsiHi: 90, vixLoPct: 60, vixHiPct: 70, vixChg: 0.05, z: 1, pcrWin: 20, oiPx: 0.001, oiChg: 0.01 };
  // index of the last bar with day ≤ d (strict: < d) in a {day[], c[]} series, −1 if none
  OC.idxAt = function (s, d, strict) {
    if (!s || !s.day || !s.day.length) return -1; let lo = 0, hi = s.day.length - 1, r = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (strict ? s.day[m] < d : s.day[m] <= d) { r = m; lo = m + 1; } else hi = m - 1; }
    return r;
  };
  const sdOf = a => { if (a.length < 2) return NaN; const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) * (y - m), 0) / (a.length - 1)); };
  const lnr = (c, j, k) => c[j] > 0 && c[j - k] > 0 ? Math.log(c[j] / c[j - k]) : NaN;
  // z-score of the latest k-bar log return against the last `w` overlapping k-bar returns (series s at index j)
  function zRet(s, j, k, w) { if (!s || j < k + w) return NaN; const r = []; for (let q = j - w + 1; q <= j; q++) { const x = lnr(s.c, q, k); if (isFinite(x)) r.push(x); } const sd = sdOf(r), x = lnr(s.c, j, k); return sd > 0 && isFinite(x) ? x / sd : NaN; }
  // features at bar i. D daily bars {o,h,l,c,day}, I = Engine.indicators(D) (e20, e50, adx, atr), X = {entryOpen|null, entryDay, engine side,
  // isExpDay, vix, bank, base, us, fx, crude: {day[], c[]} or null}
  OC.stratFeat = function (D, I, i, X = {}) {
    const c = D.c[i], F = { c, e20: I.e20[i], e50: I.e50[i], adx: I.adx[i], atr: I.atr[i], engine: X.engine || null, entryDay: X.entryDay || null, isExpDay: !!X.isExpDay };
    F.dow = X.entryDay ? new Date(X.entryDay + 'T00:00:00Z').getUTCDay() : null;
    if (i >= 21) { let H = -Infinity, L = Infinity; for (let j = i - 20; j < i; j++) { H = Math.max(H, D.h[j]); L = Math.min(L, D.l[j]); } F.donHi = H; F.donLo = L; }
    if (i >= 50) { let ag = 0, al = 0; const a0 = i - 49; for (let j = a0; j <= i; j++) { const d = D.c[j] - D.c[j - 1], g = Math.max(d, 0), l = Math.max(-d, 0); if (j < a0 + 2) { ag += g / 2; al += l / 2; } else { ag = (ag + g) / 2; al = (al + l) / 2; } } F.rsi2 = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
    if (i >= 20) { const w = D.c.slice(i - 19, i + 1), m = w.reduce((a, b) => a + b, 0) / 20, sd = Math.sqrt(w.reduce((a, b) => a + (b - m) * (b - m), 0) / 20); F.pctB = sd > 0 ? (c - (m - 2 * sd)) / (4 * sd) : 0.5; }
    F.gapAtr = X.entryOpen > 0 && F.atr > 0 ? (X.entryOpen - c) / F.atr : null;
    const day = D.day[i];
    if (X.vix) { const j = OC.idxAt(X.vix, day); if (j >= 1 && X.vix.c[j] > 0) { F.vix = X.vix.c[j]; F.vixChg = X.vix.c[j - 1] > 0 ? F.vix / X.vix.c[j - 1] - 1 : NaN; if (j >= 60) { let k = 0, m = 0; for (let q = Math.max(0, j - 251); q <= j; q++) { m++; if (X.vix.c[q] <= F.vix) k++; } F.vixPct = k / m * 100; } } }
    if (X.bank && X.base) { const jb = OC.idxAt(X.bank, day), jw = OC.idxAt(X.base, day); if (jb >= 70 && jw >= 70) { const x = []; for (let q = 0; q < 60; q++) { const v = lnr(X.bank.c, jb - q, 5) - lnr(X.base.c, jw - q, 5); if (isFinite(v)) x.push(v); } const sd = sdOf(x); F.rsZ = sd > 0 ? x[0] / sd : NaN; } }
    if (X.us && X.entryDay) { const j = OC.idxAt(X.us, X.entryDay, true); if (j >= 22) { const r = []; for (let q = j - 20; q < j; q++) r.push(lnr(X.us.c, q, 1)); const sd = sdOf(r.filter(isFinite)); F.usZ = sd > 0 ? lnr(X.us.c, j, 1) / sd : NaN; F.usDay = X.us.day[j]; } }
    if (X.fx) F.fxZ = zRet(X.fx, OC.idxAt(X.fx, day), 5, 60);
    if (X.crude) F.crZ = zRet(X.crude, OC.idxAt(X.crude, day), 5, 60);
    // F&O history (X.foh = {day[], pcr[], futOI[]}, one row per session from the EOD bhavcopy / the post-close chain snapshot): only a row
    // dated exactly on the signal day counts (stale history must not vote)
    if (X.foh && X.foh.day) {
      const j = OC.idxAt(X.foh, day), K = OC.STRAT_K;
      if (j >= 0 && X.foh.day[j] === day) {
        const w = []; for (let q = Math.max(0, j - K.pcrWin); q < j; q++) if (X.foh.pcr[q] > 0) w.push(X.foh.pcr[q]);
        const sd = sdOf(w), m = w.length ? w.reduce((a, b) => a + b, 0) / w.length : NaN;
        if (w.length >= 15 && sd > 0 && X.foh.pcr[j] > 0) F.pcrZ = (X.foh.pcr[j] - m) / sd;
        const o1 = X.foh.futOI && X.foh.futOI[j], o0 = j >= 1 && X.foh.day[j - 1] && X.foh.futOI ? X.foh.futOI[j - 1] : null;
        if (o1 > 0 && o0 > 0 && i >= 1 && D.c[i - 1] > 0) F.oiB = OC.futBuildup(D.c[i] / D.c[i - 1] - 1, o1 / o0 - 1);
      }
    }
    return F;
  };
  // sc: per-index strategy config from the research ({gap:{mode:'cont'|'fade', thr}, dow:{d1..d5, xd: 'CE'|'PE'}}); absent → defaults / abstain
  OC.stratVotes = function (F, sc = {}) {
    const K = OC.STRAT_K, v = {}, fin = x => typeof x === 'number' && isFinite(x), sd = b => b > 0 ? 'CE' : b < 0 ? 'PE' : null;
    v.engine = F.engine || null;
    v.trend = fin(F.e20) && fin(F.e50) && fin(F.adx) && F.adx > K.adxTrend ? (F.e20 > F.e50 && F.c > F.e20 ? 'CE' : F.e20 < F.e50 && F.c < F.e20 ? 'PE' : null) : null;
    v.donch = fin(F.donHi) ? (F.c > F.donHi ? 'CE' : F.c < F.donLo ? 'PE' : null) : null;
    v.mr = fin(F.adx) && F.adx < K.adxRange && fin(F.rsi2) && fin(F.pctB) ? (F.rsi2 < K.rsiLo || F.pctB < 0 ? 'CE' : F.rsi2 > K.rsiHi || F.pctB > 1 ? 'PE' : null) : null;
    v.vol = fin(F.vixPct) && fin(F.vixChg) ? (F.vixPct <= K.vixLoPct && F.vixChg >= K.vixChg ? 'PE' : F.vixPct >= K.vixHiPct && F.vixChg <= -K.vixChg ? 'CE' : null) : null;
    const g = sc.gap || { mode: 'cont', thr: 0.25 }; v.gap = fin(F.gapAtr) && Math.abs(F.gapAtr) >= g.thr ? sd(Math.sign(F.gapAtr) * (g.mode === 'fade' ? -1 : 1)) : null;
    const t = sc.dow || {}; v.dow = (F.isExpDay && t.xd) || (F.dow != null && t['d' + F.dow]) || null;
    v.rs = fin(F.rsZ) ? (F.rsZ > K.z ? 'CE' : F.rsZ < -K.z ? 'PE' : null) : null;
    v.us = fin(F.usZ) ? (F.usZ > K.z ? 'CE' : F.usZ < -K.z ? 'PE' : null) : null;
    const m = (fin(F.fxZ) ? (F.fxZ > K.z ? -1 : F.fxZ < -K.z ? 1 : 0) : 0) + (fin(F.crZ) ? (F.crZ > K.z ? -1 : F.crZ < -K.z ? 1 : 0) : 0); v.macro = sd(m);
    // PCR extreme: direction chosen on TRAIN by the research (sc.pcr.mode); no research choice → abstain (untested = no vote)
    v.pcr = sc.pcr && fin(F.pcrZ) && Math.abs(F.pcrZ) > K.z ? sd(Math.sign(F.pcrZ) * (sc.pcr.mode === 'contra' ? -1 : 1)) : null;
    v.oi = F.oiB === 'LB' ? 'CE' : F.oiB === 'SB' ? 'PE' : null; // long build-up → calls, short build-up → puts; covering / unwinding abstain
    return v;
  };
  // k-of-N vote among the ensemble members (strategies with a positive TRAIN edge). ens = {members[], k, vixVeto}
  OC.ensSide = function (votes, ens, F = {}) {
    const mem = (ens && ens.members) || [], ce = mem.filter(s => votes[s] === 'CE'), pe = mem.filter(s => votes[s] === 'PE'), top = Math.max(ce.length, pe.length);
    const r = { n: mem.length, need: ens ? ens.k : 0, ce, pe, side: null, agree: [], k: 0, why: null };
    const maj = ce.length > pe.length ? 'CE' : pe.length > ce.length ? 'PE' : null; r.agree = maj === 'CE' ? ce : maj === 'PE' ? pe : []; r.k = r.agree.length; r.maj = maj;
    if (!mem.length) { r.why = 'No strategy had a positive edge in the 5-year training window.'; return r; }
    if (!maj) { r.why = top ? `Strategy vote split ${ce.length} CALL vs ${pe.length} PUT: no majority.` : `None of the ${mem.length} strategies with a training edge gives a signal today.`; return r; }
    if (top < ens.k) { r.why = `Only ${top} of ${mem.length} strategies agree (${maj === 'CE' ? 'CALL' : 'PUT'}); the backtest needs ${ens.k}+.`; return r; }
    if (ens.vixVeto != null && ens.vixVeto < 100) {
      if (!(typeof F.vixPct === 'number' && isFinite(F.vixPct))) { r.why = 'India VIX unavailable: the VIX veto of the strategy vote cannot be checked.'; return r; }
      if (F.vixPct > ens.vixVeto) { r.why = `India VIX at its ${Math.round(F.vixPct)}th 1-year percentile (> ${ens.vixVeto}): options too expensive to buy.`; return r; }
    }
    r.side = maj; return r;
  };
  // one card line: "k of N strategies agree"; esc = the app's HTML escaper
  OC.ensHTML = function (e, esc = s => String(s)) {
    if (!e || !(e.n >= 0)) return ''; const L = s => OC.STRAT_LBL[s] || s, side = e.side || e.maj;
    const head = !e.n ? 'Strategy vote: no strategy had a training edge' : side ? `${e.k} of ${e.n} strategies agree on ${side === 'CE' ? 'CALL' : 'PUT'}` : `0 of ${e.n} strategies agree`;
    const list = e.agree && e.agree.length ? ': ' + e.agree.map(L).join(', ') : '', opp = side && (side === 'CE' ? e.pe : e.ce) || [];
    const tail = e.adopted ? (e.side ? ` (vote adopted by the 5y backtest, needs ${e.need}+)` : ` · ${e.why || 'no trade'}`) : ' (info only: the backtest kept the single-engine rule)';
    return `<div class="note ens" style="margin-top:6px">🗳 ${esc(head + list + (opp.length ? ` · against: ${opp.map(L).join(', ')}` : '') + tail)}</div>`;
  };
  // index → exact strike grid (never an off-grid strike); stocks without a known step → caller's step
  OC.roundStrike = function (und, px, step) { const s = step || ({ NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25, SENSEX: 100, BANKEX: 100, NIFTYNXT50: 100 })[und] || 50; return Math.round(px / s) * s; };

  // ======================================================================================================
  // 3d. Exchange calendar 2025–2027 (weekday trading holidays; NSE and BSE equity derivatives use the same list) + lot sizes
  //     2027: NSE circular 179/2026 (NSE/FAOP/78112, 22-Dec-2026) and BSE's 2027 notice (same 10 weekdays). Beyond OC.CAL_KNOWN_TO the
  //     app warns that expiry dates may move (holidays not published yet).
  // ======================================================================================================
  OC.HOL = new Set([
    '2025-02-26', '2025-03-14', '2025-03-31', '2025-04-10', '2025-04-14', '2025-04-18', '2025-05-01', '2025-08-15', '2025-08-27', '2025-10-02', '2025-10-21', '2025-10-22', '2025-11-05', '2025-12-25',
    '2026-01-15', '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31', '2026-04-03', '2026-04-14', '2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02', '2026-10-20', '2026-11-10', '2026-11-24', '2026-12-25',
    '2027-01-26', '2027-03-10', '2027-03-22', '2027-03-26', '2027-04-14', '2027-04-15', '2027-04-19', '2027-05-17', '2027-06-16', '2027-10-29']); // 29-Oct-2027 Diwali: regular session closed (Muhurat session only)
  OC.CAL_KNOWN_TO = '2027-12-31';
  OC.calWarn = d => d && d > OC.CAL_KNOWN_TO ? `Exchange holidays after ${OC.CAL_KNOWN_TO.slice(0, 4)} are not published yet: the ${d} expiry date may still move. Check the exchange contract list.` : null;
  // expiry list using the app's calendar rules (www/paper.js) with the 2025–2027 holiday list applied (works even where Paper.HOLIDAYS is older)
  OC.expiries = function (und, from, n = 4, extra) {
    const PP = isNode ? require('./paper.js') : root.Paper; if (!PP || !PP.expiries) return [];
    const x = new Set(OC.HOL); if (extra) for (const d of extra) x.add(d); return PP.expiries(und, from, n, x);
  };
  // index lot sizes with their effective dates (NSE revision effective 30-Dec-2025); stocks: from the exchange contract list
  OC.LOT_HIST = { NIFTY: [['2025-12-30', 65], ['2000-01-01', 75]], BANKNIFTY: [['2025-12-30', 30], ['2000-01-01', 35]], FINNIFTY: [['2025-12-30', 60], ['2000-01-01', 65]], MIDCPNIFTY: [['2025-12-30', 120], ['2000-01-01', 140]], NIFTYNXT50: [['2000-01-01', 25]], SENSEX: [['2000-01-01', 20]], BANKEX: [['2000-01-01', 30]] };
  OC.lotOn = (und, day) => { const h = OC.LOT_HIST[und]; if (!h) return 0; const r = h.find(x => day >= x[0]); return r ? r[1] : 0; };
  // contract lot (exchange list) vs the table → a warning when they differ (lot revisions happen ~twice a year)
  OC.lotWarn = (und, day, lot) => { const t = OC.lotOn(und, day); return t && lot > 0 && lot !== t ? `Lot size ${lot} from the exchange contract list differs from the app's table (${t}): a lot-size revision applies to this expiry, sizing uses ${lot}.` : null; };

  // ======================================================================================================
  // 3e. Pro option analytics (Sensibull / Opstra style), pure. Measured history ⇒ context; nothing here changes a call's side.
  // ======================================================================================================
  // futures (or any instrument) OI build-up from the price change and the OI change (fractions); tiny moves → '' (no reading)
  OC.futBuildup = (dPx, dOI, k = OC.STRAT_K) => !isFinite(dPx) || !isFinite(dOI) || Math.abs(dPx) < k.oiPx || Math.abs(dOI) < k.oiChg ? '' : OC.interpret(dPx, dOI);
  OC.BUILD_TXT = { LB: 'Long build-up: price ↑ with OI ↑ (fresh longs)', SB: 'Short build-up: price ↓ with OI ↑ (fresh shorts)', SC: 'Short covering: price ↑ with OI ↓', LU: 'Long unwinding: price ↓ with OI ↓' };
  // top-n OI walls each side (resistance = call OI, support = put OI), strikes within ±`span` steps of spot
  OC.walls = function (ch, n = 3, span = 15) {
    const an = ch.an || {}, st = an.step || 0, R = ch.rows.filter(r => !st || Math.abs(r.k - ch.spot) <= span * st);
    const top = sd => R.filter(r => r[sd] && r[sd].oi > 0).sort((a, b) => b[sd].oi - a[sd].oi).slice(0, n).map(r => ({ k: r.k, oi: r[sd].oi, doi: r[sd].doi || 0 }));
    return { res: top('ce').sort((a, b) => a.k - b.k), sup: top('pe').sort((a, b) => b.k - a.k) };
  };
  // OI build-up summary near the money: |ΔOI|-weighted share of each reading per side (who is active today)
  OC.buildupSummary = function (ch, span = 10) {
    const an = ch.an || {}, st = an.step || 0, o = { ce: { LB: 0, SB: 0, SC: 0, LU: 0 }, pe: { LB: 0, SB: 0, SC: 0, LU: 0 } };
    let any = false;
    for (const r of ch.rows) { if (st && Math.abs(r.k - ch.spot) > span * st) continue; for (const sd of ['ce', 'pe']) { const x = r[sd]; if (x && x.interp && x.doi) { o[sd][x.interp] += Math.abs(x.doi); any = true; } } }
    if (!any) return null;
    const dom = sd => { const t = o[sd], k = Object.keys(t).sort((a, b) => t[b] - t[a])[0], tot = Object.values(t).reduce((a, b) => a + b, 0); return t[k] > 0 ? { k, share: t[k] / tot } : null; };
    const c = dom('ce'), p = dom('pe');
    // call writers (CE SB) + put writers (PE SB) read as range; CE SB alone = cap above, PE SB alone = floor below
    return { ce: o.ce, pe: o.pe, ceDom: c, peDom: p, text: `Calls: ${c ? OC.INTERP[c.k] + ' (' + Math.round(c.share * 100) + '%)' : '–'} · Puts: ${p ? OC.INTERP[p.k] + ' (' + Math.round(p.share * 100) + '%)' : '–'}` };
  };
  // IV rank / percentile of `cur` against a history of daily ATM IVs (needs ≥ 20 days; full meaning at ~250)
  OC.ivStats = function (hist, cur) {
    const h = (hist || []).filter(v => v > 0).slice(-252), n = h.length; if (!(cur > 0) || n < 20) return { n, cur: cur || null };
    const mn = Math.min(...h), mx = Math.max(...h), below = h.filter(v => v < cur).length;
    return { n, cur, min: mn, max: mx, rank: mx > mn ? clamp((cur - mn) / (mx - mn) * 100, 0, 100) : 50, pct: below / n * 100 };
  };
  OC.ivLabel = s => !s || s.pct == null ? null : s.pct >= 80 ? 'IV high: options expensive, prefer spreads' : s.pct <= 20 ? 'IV low: options cheap, buying is fairer' : 'IV normal';
  // PCR trend from the daily history (last 5 / 20 sessions) and today's z-score (context only)
  OC.pcrStats = function (hist, cur) {
    const h = (hist || []).filter(v => v > 0), avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null, w = h.slice(-20), sd = sdOf(w);
    return { n: h.length, avg5: avg(h.slice(-5)), avg20: avg(w), z: cur > 0 && w.length >= 15 && sd > 0 ? (cur - avg(w)) / sd : null };
  };
  // lognormal probability that spot ends between lo and hi at T (risk-neutral, zero drift; for display)
  OC.probBetween = function (S, lo, hi, iv, T) {
    if (!(S > 0) || !(iv > 0) || !(T > 0)) return null; const sq = iv * Math.sqrt(T), z = x => x > 0 ? (Math.log(x / S) + sq * sq / 2) / sq : -Infinity;
    return clamp(ncdf(hi === Infinity ? Infinity : z(hi)) - ncdf(z(lo)), 0, 1);
  };
  // expected move: straddle (market's expected |move| to expiry) and the 1σ range from ATM IV, with the chance of staying inside
  OC.expMove = function (ch) {
    const an = ch.an || {}, S0 = ch.spot, T = ch.T || OC.tYears(ch.exp); if (!(S0 > 0)) return null;
    const sig = an.atmIV && T > 0 ? S0 * an.atmIV * Math.sqrt(T) : null, str = an.straddle || null;
    return { straddle: str, sig, lo: sig ? S0 - sig : null, hi: sig ? S0 + sig : null, pIn: sig ? OC.probBetween(S0, S0 - sig, S0 + sig, an.atmIV, T) : null, pStr: str && an.atmIV ? OC.probBetween(S0, S0 - str, S0 + str, an.atmIV, T) : null };
  };
  // one daily snapshot of a chain (nearest expiry) for the LDB history doc 'fno_hist'
  OC.snapOf = function (ch, fut) {
    const an = ch.an || {}, r = x => x == null || !isFinite(x) ? null : Math.round(x * 1e4) / 1e4;
    return { exp: ch.exp, spot: r(ch.spot), pcr: r(an.pcr), pcrV: r(an.pcrVol), ceOI: an.ceOI || null, peOI: an.peOI || null, mp: an.maxPain, atmIV: r(an.atmIV), strd: r(an.straddle), res: an.res, sup: an.sup,
      futOI: fut && fut.oi > 0 ? fut.oi : null, futPx: fut && fut.px > 0 ? fut.px : null, futDoi: fut && isFinite(fut.doi) ? fut.doi : null, lot: ch.lot || null, src: /NSE/.test(ch.src) ? 'chain' : ch.src === 'mStock' ? 'mstock' : 'model', t: ch.ts || ch.at || null };
  };
  // merge a snapshot into the history doc {v:1, und:{NIFTY:{'YYYY-MM-DD': rec}}}; keeps ≤ maxDays per underlying; a 'bhav' row (official EOD)
  // is never overwritten by a live chain row, a live row is replaced by a later one of the same day
  OC.histPut = function (doc, und, day, rec, maxDays = 800) {
    doc = doc && doc.und ? doc : { v: 1, und: {} }; const u = doc.und[und] = doc.und[und] || {}, old = u[day];
    if (old && old.src === 'bhav' && rec.src !== 'bhav') { for (const k in rec) if (old[k] == null && rec[k] != null) old[k] = rec[k]; return doc; }
    u[day] = old && rec.src !== 'bhav' ? Object.assign({}, old, Object.fromEntries(Object.entries(rec).filter(([, v]) => v != null))) : rec;
    const days = Object.keys(u).sort(); for (let i = 0; i < days.length - maxDays; i++) delete u[days[i]];
    return doc;
  };
  // history doc → aligned arrays per underlying (research + IV percentile); before `upTo` only (exclusive) when given
  OC.histSeries = function (doc, und, upTo) {
    const u = doc && doc.und && doc.und[und]; if (!u) return null;
    const days = Object.keys(u).sort().filter(d => !upTo || d < upTo); if (!days.length) return null;
    return { day: days, pcr: days.map(d => u[d].pcr || null), futOI: days.map(d => u[d].futOI || null), atmIV: days.map(d => u[d].atmIV || null), spot: days.map(d => u[d].spot || null), src: days.map(d => u[d].src || null) };
  };
  OC.histAll = doc => { const o = {}; if (doc && doc.und) for (const u in doc.und) { const s = OC.histSeries(doc, u); if (s) o[u] = s; } return o; };

  // ---- multi-leg positions: legs = [{k, cp:'CE'|'PE', q: +1 buy / −1 sell (lots), px (entry premium), iv}], all on one expiry
  OC.legsValue = function (legs, S, T, r = OC.RF) { let v = 0; for (const L of legs) v += L.q * OC.bs(S, L.k, T, L.iv || 0.15, L.cp, r).p; return v; };
  OC.legsGreeks = function (legs, S, T) {
    const g = { delta: 0, gamma: 0, theta: 0, vega: 0 };
    for (const L of legs) { const b = OC.bs(S, L.k, T, L.iv || 0.15, L.cp); for (const k in g) g[k] += L.q * b[k]; }
    return g;
  };
  // payoff per unit (multiply by lot): at expiry and today (Black-Scholes at the legs' IVs, T years left); breakevens, max profit / loss
  OC.payoff = function (legs, S0, T, span, n = 80) {
    const cost = legs.reduce((a, L) => a + L.q * L.px, 0), lo = Math.max(0.01, S0 - span), hi = S0 + span, pts = [];
    const exp = s => legs.reduce((a, L) => a + L.q * Math.max(0, L.cp === 'CE' ? s - L.k : L.k - s), 0) - cost;
    for (let i = 0; i <= n; i++) { const s = lo + (hi - lo) * i / n; pts.push({ s, exp: exp(s), now: T > 0 ? OC.legsValue(legs, s, T) - cost : exp(s) }); }
    const be = []; for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], b = pts[i]; if ((a.exp < 0) !== (b.exp < 0) && b.exp !== a.exp) be.push(a.s + (b.s - a.s) * (0 - a.exp) / (b.exp - a.exp)); }
    const ks = [...new Set(legs.map(L => L.k))], probe = [0.01, ...ks, S0 * 10].map(exp), slopeHi = legs.reduce((a, L) => a + (L.cp === 'CE' ? L.q : 0), 0);
    return { pts, be, cost, maxProfit: slopeHi > 0 ? Infinity : Math.max(...probe), maxLoss: slopeHi < 0 ? -Infinity : Math.min(...probe) }; // spot ≥ 0: only the upside can be unbounded
  };

  // ---- NSE F&O bhavcopy (UDiFF CSV, inside BhavCopy_NSE_FO_0_0_0_YYYYMMDD_F_0000.csv.zip) → one history row per underlying.
  // Columns used (by header name): TradDt, FinInstrmTp (IDF/STF futures, IDO/STO options), TckrSymb, XpryDt, StrkPric, OptnTp, ClsPric,
  // SttlmPric, UndrlygPric, OpnIntrst, ChngInOpnIntrst, TtlTradgVol, NewBrdLotQty. PCR = all-expiry put OI / call OI; max pain, ATM IV and
  // straddle from the nearest expiry; futOI = OI summed over all futures expiries (roll-over neutral); lot from the near future.
  OC.bhavUrl = day => `https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${day.replace(/-/g, '')}_F_0000.csv.zip`;
  OC.parseFoBhav = function (csv, only) {
    const lines = String(csv).split(/\r?\n/).filter(Boolean); if (lines.length < 2) return null;
    const H = lines[0].split(',').map(h => h.trim()), ix = n => H.indexOf(n), c = { d: ix('TradDt'), tp: ix('FinInstrmTp'), sym: ix('TckrSymb'), x: ix('XpryDt'), k: ix('StrkPric'), o: ix('OptnTp'), cl: ix('ClsPric'), st: ix('SttlmPric'), u: ix('UndrlygPric'), oi: ix('OpnIntrst'), doi: ix('ChngInOpnIntrst'), v: ix('TtlTradgVol'), lot: ix('NewBrdLotQty') };
    if (c.sym < 0 || c.tp < 0 || c.oi < 0) return null;
    const want = only ? new Set(only) : null, U = new Map(); let day = null;
    for (let i = 1; i < lines.length; i++) {
      const f = lines[i].split(','), sym = (f[c.sym] || '').trim(); if (!sym || (want && !want.has(sym))) continue;
      const tp = f[c.tp], u = U.get(sym) || { fut: [], opt: new Map(), ceOI: 0, peOI: 0, ceV: 0, peV: 0, spot: 0 }; U.set(sym, u); if (!day && c.d >= 0) day = f[c.d];
      const oi = +f[c.oi] || 0, exp = (f[c.x] || '').slice(0, 10), px = +f[c.cl] > 0 ? +f[c.cl] : +f[c.st] || 0, spot = c.u >= 0 ? +f[c.u] : 0; if (spot > 0) u.spot = spot;
      if (tp === 'IDF' || tp === 'STF') u.fut.push({ exp, oi, doi: +f[c.doi] || 0, px, lot: c.lot >= 0 ? +f[c.lot] || 0 : 0 });
      else if (tp === 'IDO' || tp === 'STO') {
        const cp = f[c.o], k = +f[c.k], v = c.v >= 0 ? +f[c.v] || 0 : 0; if (!(k > 0) || (cp !== 'CE' && cp !== 'PE')) continue;
        if (cp === 'CE') { u.ceOI += oi; u.ceV += v; } else { u.peOI += oi; u.peV += v; }
        if (!u.opt.has(exp)) u.opt.set(exp, new Map()); const m = u.opt.get(exp), row = m.get(k) || { k, ce: null, pe: null }; row[cp === 'CE' ? 'ce' : 'pe'] = { oi, ltp: px }; m.set(k, row);
      }
    }
    if (!day) return null;
    const iso = /^\d{4}-\d{2}-\d{2}/.test(day) ? day.slice(0, 10) : OC.fromNse(day) || day, out = { day: iso, und: {} };
    for (const [sym, u] of U) {
      const fs = u.fut.sort((a, b) => a.exp < b.exp ? -1 : 1), near = fs[0] || null, futOI = fs.reduce((a, x) => a + x.oi, 0);
      const exps = [...u.opt.keys()].filter(e => e >= iso).sort(), e0 = exps.find(e => e > iso) || exps[0]; // nearest not expiring today
      const rec = { src: 'bhav', pcr: u.ceOI > 0 ? Math.round(u.peOI / u.ceOI * 1e4) / 1e4 : null, pcrV: u.ceV > 0 ? Math.round(u.peV / u.ceV * 1e4) / 1e4 : null, ceOI: u.ceOI || null, peOI: u.peOI || null,
        futOI: futOI || null, futPx: near ? near.px : null, futDoi: fs.reduce((a, x) => a + x.doi, 0) || null, lot: near && near.lot ? near.lot : null, spot: u.spot || null, exp: e0 || null };
      if (e0 && u.spot > 0) {
        const rows = [...u.opt.get(e0).values()].sort((a, b) => a.k - b.k), ch = { exp: e0, spot: u.spot, rows };
        const T = Math.max(OC.tYears(e0, Date.parse(iso + 'T15:30:00+05:30')), 0.5 / 365); ch.T = T;
        for (const r of rows) for (const cp of ['CE', 'PE']) { const x = r[cp.toLowerCase()]; if (x) { x.iv = x.ltp > 0 ? OC.iv(x.ltp, u.spot, r.k, T, cp) : null; x.g = null; } }
        const an = OC.analytics(ch); rec.mp = an.maxPain; rec.atmIV = an.atmIV ? Math.round(an.atmIV * 1e4) / 1e4 : null; rec.strd = an.straddle; rec.res = an.res; rec.sup = an.sup;
      }
      out.und[sym] = rec;
    }
    return out;
  };
  // first file of a ZIP (stored or deflate) → Uint8Array; uses DecompressionStream('deflate-raw') (Android WebView ≥ 103, Node ≥ 18)
  OC.unzipFirst = async function (buf) {
    const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (dv.getUint32(0, true) !== 0x04034b50) throw new Error('not a zip file');
    const method = dv.getUint16(8, true), flags = dv.getUint16(6, true), nl = dv.getUint16(26, true), xl = dv.getUint16(28, true), start = 30 + nl + xl;
    let size = dv.getUint32(18, true);
    if ((flags & 8) || !size) { // sizes in the central directory
      let e = b.length - 22; while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--; if (e < 0) throw new Error('zip: no directory');
      const cd = dv.getUint32(e + 16, true); size = dv.getUint32(cd + 20, true);
    }
    const data = b.subarray(start, start + size); if (method === 0) return data; if (method !== 8) throw new Error('zip: method ' + method);
    const ds = new DecompressionStream('deflate-raw'), out = new Response(new Blob([data]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  };

  // HV20 (annualised, close-to-close) from a daily close series
  OC.hv = function (c, n = 20) {
    if (!c || c.length < n + 2) return null; const r = [];
    for (let i = c.length - n; i < c.length; i++) if (c[i] > 0 && c[i - 1] > 0) r.push(Math.log(c[i] / c[i - 1]));
    const m = r.reduce((a, b) => a + b, 0) / r.length, v = r.reduce((a, b) => a + (b - m) * (b - m), 0) / (r.length - 1);
    return Math.sqrt(v * 252);
  };

  // NSE /api/quote-derivative?symbol=X reply → near-month future {exp, px, chg (₹), pchg, oi, doi (contracts), b (build-up)} or null
  OC.parseQuoteDerivative = function (d) {
    const L = (d && (d.stocks || d.data)) || [], num = v => { const n = typeof v === 'string' ? parseFloat(v.replace(/,/g, '')) : +v; return isFinite(n) ? n : 0; }, F = [];
    for (const x of L) {
      const m = x.metadata || x, t = x.marketDeptOrderBook && x.marketDeptOrderBook.tradeInfo || x.tradeInfo || {};
      if (!/futures/i.test(m.instrumentType || '')) continue;
      const exp = OC.fromNse(m.expiryDate); if (!exp) continue;
      F.push({ exp, px: num(m.lastPrice), chg: num(m.change), pchg: num(m.pChange), oi: num(t.openInterest), doi: num(t.changeinOpenInterest), vol: num(m.numberOfContractsTraded) });
    }
    if (!F.length) return null; F.sort((a, b) => a.exp < b.exp ? -1 : 1);
    const f = F[0], prevPx = f.px - f.chg, prevOI = f.oi - f.doi;
    f.b = prevPx > 0 && prevOI > 0 ? OC.futBuildup(f.chg / prevPx, f.doi / prevOI) : ''; f.all = F; f.oiAll = F.reduce((a, x) => a + x.oi, 0);
    return f;
  };

  if (isNode) { module.exports = OC; return; }
  // Web Worker (www/fno-worker.js): pure maths only, no DOM / storage / network
  if (typeof document === 'undefined') { root.OC = OC; return; }

  // ======================================================================================================
  // 4. Data: NSE (native HTTP + cookies), mStock overlay / fallback, model fallback
  // ======================================================================================================
  const NSE = 'https://www.nseindia.com';
  const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const nativeHttp = () => { const C = root.Capacitor; return C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.CapacitorHttp; };
  let cookie = '', warmAt = 0;
  async function httpGet(url, accept) {
    const N = nativeHttp();
    if (N) {
      const headers = { 'User-Agent': UA, Accept: accept || 'application/json, text/plain, */*', 'Accept-Language': 'en-IN,en;q=0.9', Referer: NSE + '/option-chain' };
      if (cookie) headers.Cookie = cookie;
      const r = await N.request({ url, method: 'GET', headers, connectTimeout: 10000, readTimeout: 15000 });
      return { status: r.status, data: r.data, headers: r.headers || {} };
    }
    const r = await fetch(url, { headers: { Accept: accept || 'application/json' } });
    const t = await r.text(); let d = t; try { d = JSON.parse(t); } catch (e) {}
    return { status: r.status, data: d, headers: {} };
  }
  function keepCookies(h) {
    let v = null; for (const k in h) if (k.toLowerCase() === 'set-cookie') v = h[k]; if (!v) return;
    const parts = (Array.isArray(v) ? v : String(v).split(/,(?=\s*[A-Za-z0-9_\-]+=)/)).map(s => s.split(';')[0].trim()).filter(s => s.includes('='));
    const jar = new Map(cookie ? cookie.split('; ').map(s => [s.split('=')[0], s]) : []); for (const p of parts) jar.set(p.split('=')[0], p);
    cookie = [...jar.values()].join('; ');
  }
  async function warm(force) {
    if (!nativeHttp()) return; // browser: cookies can't be set by script; the request works only where CORS allows it (tests)
    if (!force && Date.now() - warmAt < 4 * 60e3 && cookie) return;
    try { const r = await httpGet(NSE + '/option-chain', 'text/html,application/xhtml+xml'); keepCookies(r.headers); warmAt = Date.now(); } catch (e) {}
  }
  let nseDown = 0, nseWhy = ''; // circuit breaker: after a block / network failure, don't hammer NSE for 2 minutes
  async function nseJSON(path) {
    if (Date.now() < nseDown) throw new Error(nseWhy + ', retry after ' + new Date(nseDown).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }));
    try { return await nseJSON_(path); }
    catch (e) { if (!/empty reply|chain empty/.test(e.message)) { nseDown = Date.now() + 120e3; nseWhy = e.message === 'Failed to fetch' ? 'NSE not reachable' : e.message; } throw e; }
  }
  async function nseJSON_(path) {
    await warm();
    let r = await httpGet(NSE + path);
    if (r.status === 401 || r.status === 403 || (r.status === 200 && typeof r.data !== 'object')) { await warm(true); r = await httpGet(NSE + path); }
    if (r.status !== 200) throw new Error('NSE HTTP ' + r.status);
    let d = r.data; if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { throw new Error('NSE sent no JSON (blocked?)'); } }
    if (!d || typeof d !== 'object' || !Object.keys(d).length) throw new Error('NSE sent an empty reply');
    return d;
  }
  const nseSym = u => encodeURIComponent(u);
  const API = () => store_.get('ocApi', null);
  const store_ = { get: (k, d) => { try { const v = localStorage.getItem('dtd2_' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem('dtd2_' + k, JSON.stringify(v)); } catch (e) {} } };
  const cache = new Map(); // key → {at, v}
  const cached = async (k, ttl, fn) => { const c = cache.get(k); if (c && Date.now() - c.at < ttl) return c.v; const v = await fn(); cache.set(k, { at: Date.now(), v }); return v; };
  OC.clear = () => { cache.clear(); nseDown = 0; };

  const nseNum = v => { const n = typeof v === 'string' ? parseFloat(v.replace(/,/g, '')) : +v; return isFinite(n) ? n : 0; };
  function nseSide(x) {
    if (!x) return null;
    const bid = nseNum(x.buyPrice1 ?? x.bidprice ?? x.bidPrice), ask = nseNum(x.sellPrice1 ?? x.askPrice ?? x.askprice), iv = nseNum(x.impliedVolatility);
    return { ltp: nseNum(x.lastPrice), chg: nseNum(x.change), pchg: nseNum(x.pChange), oi: nseNum(x.openInterest), doi: nseNum(x.changeinOpenInterest), vol: nseNum(x.totalTradedVolume), ivSrc: iv > 0 ? iv / 100 : null, bid, ask, src: 'NSE' };
  }
  const nseTime = s => { const m = String(s || '').match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/); if (!m) return null; const iso = OC.fromNse(`${m[1]}-${m[2]}-${m[3]}`); return iso ? Date.parse(`${iso}T${m[4].padStart(2, '0')}:${m[5]}:${m[6] || '00'}+05:30`) : null; };
  // NSE reply (either API) → {spot, ts, expiries, rows (one expiry)}
  function parseNse(d, exp) {
    const rec = d.records || d, data = rec.data || (d.filtered && d.filtered.data) || [];
    const expiries = (d.expiryDates || rec.expiryDates || []).map(OC.fromNse).filter(Boolean);
    const by = new Map(); let spot = nseNum(rec.underlyingValue) || 0;
    for (const r of data) {
      const e = OC.fromNse(r.expiryDates || r.expiryDate || (r.CE || {}).expiryDate || (r.PE || {}).expiryDate || '');
      if (exp && e && e !== exp) continue;
      const k = nseNum(r.strikePrice); if (!(k > 0)) continue;
      const row = by.get(k) || { k, ce: null, pe: null }; if (r.CE) row.ce = nseSide(r.CE); if (r.PE) row.pe = nseSide(r.PE); by.set(k, row);
      if (!spot) spot = nseNum((r.CE || {}).underlyingValue) || nseNum((r.PE || {}).underlyingValue);
    }
    return { spot, ts: nseTime(rec.timestamp || d.timestamp), expiries, rows: [...by.values()].sort((a, b) => a.k - b.k), exp: exp || expiries[0] };
  }
  async function nseLegacy(und) {
    return cached('L|' + und, 30e3, () => nseJSON(`/api/option-chain-${OC.isIndex(und) ? 'indices' : 'equities'}?symbol=${nseSym(und)}`));
  }
  OC.nseExpiries = async function (und) {
    if (API() !== 'legacy') {
      try {
        const d = await cached('E|' + und, 300e3, () => nseJSON(`/api/option-chain-contract-info?symbol=${nseSym(und)}`));
        const e = (d.expiryDates || (d.records || {}).expiryDates || []).map(OC.fromNse).filter(Boolean).sort();
        if (e.length) { store_.set('ocApi', 'v3'); return e; }
      } catch (e) { if (API() === 'v3') throw e; }
    }
    const L = await nseLegacy(und), p = parseNse(L, null); if (!p.expiries.length) throw new Error('NSE gave no expiries');
    store_.set('ocApi', 'legacy'); return p.expiries.sort();
  };
  OC.nseChain = async function (und, exp) {
    if (API() !== 'legacy') {
      try {
        const d = await cached(`V|${und}|${exp}`, 30e3, () => nseJSON(`/api/option-chain-v3?type=${OC.isIndex(und) ? 'Indices' : 'Equity'}&symbol=${nseSym(und)}&expiry=${OC.toNse(exp)}`));
        const p = parseNse(d, exp); if (p.rows.length) { p.api = 'v3'; return p; }
      } catch (e) { if (API() === 'v3') throw e; }
    }
    const p = parseNse(await nseLegacy(und), exp); if (!p.rows.length) throw new Error('NSE chain empty for ' + exp);
    p.api = 'legacy'; return p;
  };

  // ---- mStock pieces
  const msOn = () => root.MS && MS.ok && MS.ok();
  OC.contracts = async function (und) { if (!msOn() || !MS.optContracts) return []; return cached('C|' + und, 600e3, () => MS.optContracts(und)); };
  async function msQuotesFor(keys) { // {key: {ltp, prev}} via the OHLC quote (one call per 50 keys)
    const out = {};
    for (let i = 0; i < keys.length; i += 50) {
      const part = keys.slice(i, i + 50).map(k => ({ k })), q = await MS.optionQuotes(part);
      for (const k in q) { const v = q[k]; if (v && v.last_price) out[k] = { ltp: +v.last_price, prev: v.ohlc && +v.ohlc.close > 0 ? +v.ohlc.close : null }; }
    }
    return out;
  }
  async function spotOf(und) {
    if (msOn()) {
      try {
        if (OC.isIndex(und)) { const q = await MS.index(und); return { price: q.price, prev: q.prev, key: q.key && q.key.k, src: 'mStock' }; }
        const Q = await MS.quotes([und]), q = Q[und]; const kk = await MS.key(und);
        if (q && q.last_price) return { price: +q.last_price, prev: q.ohlc && +q.ohlc.close || null, key: kk && kk.k, src: 'mStock' };
      } catch (e) {}
    }
    if (typeof chart === 'function' && typeof ySym === 'function') { // eslint-disable-line no-undef
      const d = await chart(ySym(und, 'IN'), '3mo', '1d'), c = d.D.c; // eslint-disable-line no-undef
      return { price: d.meta.regularMarketPrice || c[c.length - 1], prev: c.length > 1 ? c[c.length - 2] : null, D: d.D, src: 'Yahoo' };
    }
    throw new Error('No price for ' + und);
  }
  const lotOf = (und, C) => (C && C.length && C[0][5]) || (typeof foLot === 'function' ? foLot(und, 'IN') : 0) || ((root.Paper && Paper.IDX_LOT) || {})[und] || 0; // eslint-disable-line no-undef
  const stepOf = (und, px) => root.Engine && Engine.strikeStep ? Engine.strikeStep(und, px) : 50;

  // build rows from mStock contracts for one expiry, ±n strikes around spot
  function msRows(C, exp, spot, n = 20) {
    const by = new Map();
    for (const c of C) if (c[2] === exp) { const row = by.get(c[3]) || { k: c[3], ce: null, pe: null }; row[c[4] === 'CE' ? 'ceC' : 'peC'] = c; by.set(c[3], row); }
    const all = [...by.values()].sort((a, b) => a.k - b.k); if (!all.length) return [];
    let ai = 0; all.forEach((r, i) => { if (Math.abs(r.k - spot) < Math.abs(all[ai].k - spot)) ai = i; });
    return all.slice(Math.max(0, ai - n), ai + n + 1);
  }
  const keyOfC = c => c ? (c[6] || 'NFO') + ':' + c[0] : null;
  function attachKeys(ch, C) {
    if (!C || !C.length) return;
    const m = new Map(); for (const c of C) if (c[2] === ch.exp) m.set(c[3] + c[4], c);
    for (const r of ch.rows) { const ce = m.get(r.k + 'CE'), pe = m.get(r.k + 'PE'); if (r.ce && ce) r.ce.key = keyOfC(ce); if (r.pe && pe) r.pe.key = keyOfC(pe); }
  }
  // overlay mStock LTP on the strikes around ATM (and the spot); returns true when anything changed
  OC.overlay = async function (ch, n = 10) {
    if (!msOn()) return false;
    const atm = ch.an && ch.an.atm != null ? ch.an.atm : ch.spot, rows = ch.rows.slice().sort((a, b) => Math.abs(a.k - atm) - Math.abs(b.k - atm)).slice(0, 2 * n + 1);
    const keys = []; for (const r of rows) for (const s of [r.ce, r.pe]) if (s && s.key) keys.push(s.key);
    if (ch.spotKey) keys.push(ch.spotKey);
    if (!keys.length) return false;
    const q = await MS.ltp([...new Set(keys)]); let any = false;
    for (const r of rows) for (const s of [r.ce, r.pe]) if (s && s.key && q[s.key] > 0) {
      const lp = q[s.key]; if (s.prev == null && s.src === 'NSE' && s.ltp > 0) s.prev = s.ltp - (s.chg || 0); // NSE prev close
      if (s.prev > 0) { s.chg = lp - s.prev; s.pchg = (lp / s.prev - 1) * 100; }
      s.ltp = lp; s.live = 1; if (s.src === 'NSE') s.ivSrc = null; // re-solve IV from the live price
      any = true;
    }
    if (ch.spotKey && q[ch.spotKey] > 0) { ch.spot = q[ch.spotKey]; if (ch.spotPrev) ch.spotChg = (ch.spot / ch.spotPrev - 1) * 100; any = true; }
    if (any) { ch.liveAt = Date.now(); OC.enrich(ch); ch.an = OC.analytics(ch); }
    return any;
  };

  async function vixNow() {
    try { if (typeof chart !== 'function') return null; return await cached('VIX', 300e3, async () => { const d = await chart('^INDIAVIX', '1mo', '1d'); return d.meta.regularMarketPrice || d.D.c[d.D.c.length - 1]; }); } catch (e) { return null; } // eslint-disable-line no-undef
  }
  OC.vix = vixNow;
  // India VIX now / previous close / 1-year percentile (for the tuned VIX filters and the IV-rich → spread rule)
  OC.vixInfo = async function () {
    try { if (typeof chart !== 'function') return null; return await cached('VIXI', 300e3, async () => { const d = await chart('^INDIAVIX', '1y', '1d'), c = d.D.c.filter(x => x > 0), now = d.meta.regularMarketPrice || c[c.length - 1]; const w = c.slice(-252); return { now, prev: c.length > 1 ? c[c.length - 2] : null, pct: w.length ? w.filter(x => x <= now).length / w.length * 100 : 50 }; }); } catch (e) { return null; } // eslint-disable-line no-undef
  };
  OC.hvOf = async function (und) { try { if (typeof chart !== 'function') return null; return await cached('HV|' + und, 3600e3, async () => OC.hv((await chart(ySym(und, 'IN'), '3mo', '1d')).D.c)); } catch (e) { return null; } }; // eslint-disable-line no-undef

  // model chain (no NSE, no mStock): BS premiums from VIX (indices) or HV20 (stocks) with a mild put skew
  async function modelChain(und, exp, sp) {
    const S = sp.price, step = stepOf(und, S), atm = Math.round(S / step) * step, T = OC.tYears(exp);
    let base = null; if (OC.isIndex(und)) { const v = await vixNow(); if (v) base = v / 100 * ({ BANKNIFTY: 1.15, FINNIFTY: 1.05, MIDCPNIFTY: 1.25, BANKEX: 1.15 }[und] || 1); }
    if (!base) base = (sp.D ? OC.hv(sp.D.c) : null) || (await OC.hvOf(und)) || 0.25; base = clamp(base, 0.08, 1.2);
    const rows = [];
    for (let i = -20; i <= 20; i++) {
      const k = atm + i * step; if (k <= 0) continue; const z = Math.log(k / S) / (base * Math.sqrt(Math.max(T, 1 / 365))), iv = base * clamp(1 - 0.08 * z + 0.015 * z * z, 0.7, 1.8);
      const mk = cp => ({ ltp: r05(Math.max(0.05, OC.bs(S, k, T, iv, cp).p)), chg: 0, pchg: 0, oi: 0, doi: 0, vol: 0, ivSrc: iv, bid: 0, ask: 0, src: 'Model' });
      rows.push({ k, ce: mk('CE'), pe: mk('PE') });
    }
    return rows;
  }
  function modelExpiries(und) {
    const P = root.Paper; if (!P || !P.expiries) return [];
    const today = istParts().day, u = OC.isIndex(und) ? und : 'STOCK';
    return OC.expiries(u === 'STOCK' ? 'BANKNIFTY' : u, today, 3).filter(e => e > today || istParts().mins < 930); // stocks: monthly, last Tuesday (same rule as BANKNIFTY)
  }

  // MAIN: full chain for one underlying + expiry (exp null → nearest). Returns
  // {und, exp, expiries, spot, spotPrev, spotChg, spotKey, lot, rows, an, src, srcNote, ts, at, notes[], hasOI, hasVol}
  OC.get = async function (und, exp, opt = {}) {
    und = String(und).toUpperCase(); if (opt.force) OC.clear();
    const notes = [], onNse = !OC.BSE.includes(und);
    const [sp, C] = await Promise.all([spotOf(und), OC.contracts(und).catch(e => { notes.push('mStock contracts: ' + e.message); return []; })]);
    let expiries = [], ch = null;
    if (onNse && !opt.noNse) {
      try {
        expiries = await OC.nseExpiries(und);
        const e = exp && expiries.includes(exp) ? exp : expiries[0];
        const p = await OC.nseChain(und, e);
        ch = { exp: e, rows: p.rows, nseSpot: p.spot, ts: p.ts, src: 'NSE', api: p.api };
      } catch (e) { notes.push('NSE option chain unavailable (' + e.message + ')'); }
    } else if (!onNse) notes.push(und + ' trades on BSE: NSE has no chain for it');
    const msExp = [...new Set(C.map(c => c[2]))].sort();
    if (!expiries.length) expiries = msExp;
    if (!ch && C.length) {
      const e = exp && expiries.includes(exp) ? exp : expiries[0], R = msRows(C, e, sp.price, 20), keys = [];
      for (const r of R) { if (r.ceC) keys.push(keyOfC(r.ceC)); if (r.peC) keys.push(keyOfC(r.peC)); }
      try {
        const Q = await msQuotesFor(keys), side = c => { if (!c) return null; const q = Q[keyOfC(c)]; return q ? { ltp: q.ltp, prev: q.prev, chg: q.prev ? q.ltp - q.prev : 0, pchg: q.prev ? (q.ltp / q.prev - 1) * 100 : 0, oi: null, doi: null, vol: null, ivSrc: null, bid: 0, ask: 0, key: keyOfC(c), src: 'mStock', live: 1 } : { ltp: 0, key: keyOfC(c), src: 'mStock' }; };
        ch = { exp: e, rows: R.map(r => ({ k: r.k, ce: side(r.ceC), pe: side(r.peC) })), src: 'mStock', ts: Date.now() };
      } catch (err) { notes.push('mStock quotes: ' + err.message); }
    }
    if (!ch) {
      if (!expiries.length) expiries = modelExpiries(und);
      const e = exp && expiries.includes(exp) ? exp : expiries[0]; if (!e) throw new Error('No expiry found for ' + und);
      ch = { exp: e, rows: await modelChain(und, e, sp), src: 'Model', ts: Date.now() };
    }
    Object.assign(ch, { und, expiries, spot: sp.price || ch.nseSpot, spotPrev: sp.prev, spotKey: sp.key || null, spotSrc: sp.src, lot: lotOf(und, C.filter(c => c[2] === ch.exp)), notes, at: Date.now() });
    if (!(ch.spot > 0) && ch.nseSpot) ch.spot = ch.nseSpot;
    if (ch.src === 'NSE' && sp.src !== 'mStock' && ch.nseSpot) ch.spot = ch.nseSpot; // NSE's own underlying value is fresher than Yahoo
    ch.spotChg = ch.spotPrev ? (ch.spot / ch.spotPrev - 1) * 100 : null;
    ch.hasOI = ch.rows.some(r => (r.ce && r.ce.oi) || (r.pe && r.pe.oi)); ch.hasVol = ch.rows.some(r => (r.ce && r.ce.vol) || (r.pe && r.pe.vol));
    attachKeys(ch, C);
    OC.enrich(ch); ch.an = OC.analytics(ch);
    if (ch.src === 'NSE' && msOn() && !opt.noOverlay) { try { if (await OC.overlay(ch, 10)) ch.src = 'NSE + mStock LTP'; } catch (e) { notes.push('mStock LTP: ' + e.message); } }
    ch.srcNote = ch.src === 'Model' ? 'Estimated premiums (Black-Scholes model): NSE and mStock unavailable' : ch.src === 'mStock' ? 'mStock live premiums · OI/volume not available from mStock' : ch.src === 'NSE' ? 'NSE option chain' + (msOn() ? '' : ' · log in to mStock for tick-by-tick premiums') : 'NSE chain (OI, IV, volume) + mStock live LTP';
    return ch;
  };

  // professional call for an indexOption() result: chain on the right expiry → buildCall
  OC.callFor = async function (o) {
    if (!o.side) return { call: OC.buildCall(o, null), ch: null };
    if (!OC.isIndex(o.sym) && await OC.banned(o.sym)) return { call: OC.buildCall(Object.assign({}, o, { banned: true }), null), ch: null };
    const hz = o.hzKey === 'intraday' ? 'intraday' : 'swing';
    let ch = await OC.get(o.sym);
    const want = OC.pickExpiry(ch.expiries, hz, Date.now(), o.tp ? OC.cfgFor(o.tp) : null);
    if (want && want !== ch.exp) ch = await OC.get(o.sym, want);
    const [hv, vix] = await Promise.all([OC.hvOf(o.sym), o.sym === 'NIFTY' ? vixNow() : null]);
    const tp = o.tp || null, ctx = { hv, vix }, pc = await OC.proCtx(o.sym, ch).catch(() => null);
    if (pc) { ctx.ivs = pc.ivs; ctx.fut = pc.fut; }
    if (tp) { ctx.cfg = OC.cfgFor(tp); ctx.tune = tp; ctx.atr = o.atr || null; ctx.vixPct = o.vixPct != null ? o.vixPct : null; ctx.tuned = OC.tuneInfo(tp); }
    const call = OC.buildCall(o, ch, ctx);
    if (ch.exp !== ch.expiries[0]) call.expWhy = `Nearest expiry ${ch.expiries[0]} has fewer than ${(ctx.cfg || OC.CFG).minDaysLeft[hz]} trading days left: using the next one.`;
    call.ctx = { hv, vix }; call.pro = pc;
    return { call, ch };
  };

  // ---- multi-strategy vote for an index card (hook in app.js indexOption). Same features/rules as tools/fno_research.js (OC.stratFeat /
  // stratVotes / ensSide). c = {D (daily bars, today's forming bar last when open), I (indicators of the completed bars), open, side (engine side
  // after its tuned filters)}. Returns null when the research file has no vote for this index.
  async function dailySeries(ys, range, dropForming) {
    try {
      if (typeof chart !== 'function') return null; // eslint-disable-line no-undef
      const d = await cached('S|' + ys + '|' + range, 600e3, () => chart(ys, range, '1d')); // eslint-disable-line no-undef
      const s = { day: d.D.day.slice(), c: d.D.c.slice() }; if (dropForming && s.c.length > 1) { s.day.pop(); s.c.pop(); } return s.c.length > 30 ? s : null;
    } catch (e) { return null; }
  }
  OC.ensApply = async function (und, TP, c) {
    const P = root.FNO_PARAMS, m = P && P.multi && P.multi.index && P.multi.index[und]; if (!m || !m.ens || !c || !c.D || !c.I) return null;
    const D = c.D, n = D.c.length, bi = c.open ? n - 2 : n - 1, ys = u => (typeof ySym === 'function' ? ySym(u, 'IN') : { NIFTY: '^NSEI', BANKNIFTY: '^NSEBANK', SENSEX: '^BSESN' }[u]); // eslint-disable-line no-undef
    const p = istParts(); let entryDay = p.day; if (!c.open && (p.mins >= 555 || !OC.isTradingDay(entryDay))) { do entryDay = addDay(entryDay, 1); while (!OC.isTradingDay(entryDay)); }
    const usOpen = typeof marketOpen === 'function' && marketOpen('US'); // eslint-disable-line no-undef
    const [vix, bank, base, us, fx, crude] = await Promise.all([dailySeries('^INDIAVIX', '2y'), dailySeries(ys('BANKNIFTY'), '1y'), dailySeries(ys(und === 'BANKNIFTY' ? 'NIFTY' : und), '1y'), dailySeries('^GSPC', '3mo', usOpen), dailySeries('INR=X', '1y'), dailySeries('BZ=F', '1y')]);
    const X = { entryOpen: c.open ? D.o[n - 1] : null, entryDay, engine: c.side || null, vix, bank, base, us, fx, crude, isExpDay: OC.expiries(und, entryDay, 1)[0] === entryDay };
    const F = OC.stratFeat(D, c.I, bi, X), votes = OC.stratVotes(F, m.cfg || {}), r = OC.ensSide(votes, m.ens, F);
    r.adopted = !!m.ens.adopted; r.votes = votes; r.F = { vix: F.vix, vixPct: F.vixPct, gapAtr: F.gapAtr, usDay: F.usDay }; r.missing = [!vix && 'India VIX', !us && 'S&P 500', !fx && 'USDINR', !crude && 'Brent'].filter(Boolean);
    return r;
  };

  // ======================================================================================================
  // 5. Tuned parameters — phone first, never GitHub: (1) LDB doc 'fno_params' written by the on-phone weekly research (www/fno-worker.js),
  //    (2) the copy bundled in the APK (www/fno_params.json, copied from data/ at build time), (3) the last good copy in localStorage.
  //    The NEWEST by generatedAt wins, so a fresh phone run beats the bundled file and a newer APK beats a stale phone run.
  // ======================================================================================================
  root.FNO_PARAMS = store_.get('fnoParams', null);
  const ldb = () => root.LDB && typeof LDB.getDoc === 'function' ? LDB : null;
  const newer = (a, b) => !a ? b : !b ? a : String(b.generatedAt || '') > String(a.generatedAt || '') ? b : a;
  OC.loadParams = async function () {
    let best = root.FNO_PARAMS && root.FNO_PARAMS.index ? root.FNO_PARAMS : null;
    try { const L = ldb(); if (L) { if (L.ready) await L.ready(); const j = await L.getDoc('fno_params'); if (j && j.index) best = newer(best, Object.assign({ source: 'phone' }, j)); } } catch (e) {}
    try { const r = await fetch('fno_params.json', { cache: 'no-store' }); if (r.ok) { const j = await r.json(); if (j && j.index) best = newer(best, Object.assign({ source: 'bundled' }, j)); } } catch (e) {}
    if (best) { root.FNO_PARAMS = best; store_.set('fnoParams', best); }
    return root.FNO_PARAMS;
  };
  OC.paramsInfo = () => { const P = root.FNO_PARAMS; return P ? { at: P.generatedAt, source: P.source || 'bundled', ageDays: P.generatedAt ? (Date.now() - Date.parse(P.generatedAt)) / 864e5 : null } : null; };

  // ======================================================================================================
  // 6. F&O ban list (agent A: LDB doc 'fo_ban' + Local.isBanned(sym)); fallback reads the doc directly
  // ======================================================================================================
  let banSet = null;
  OC.refreshBan = async function () { try { const L = ldb(); const d = L && await L.getDoc('fo_ban'); const list = Array.isArray(d) ? d : d && (d.syms || d.list || d.symbols) || []; banSet = new Set(list.map(x => String(x).toUpperCase())); } catch (e) {} return banSet; };
  // synchronous check for list filters (Local.isBanned when it answers synchronously, else the cached 'fo_ban' doc)
  OC.bannedSync = function (sym) { try { if (root.Local && typeof Local.isBanned === 'function') { const b = Local.isBanned(sym); if (b === true || b === false) return b; } } catch (e) {} return !!(banSet && banSet.has(String(sym).toUpperCase())); };
  OC.refreshBan();
  OC.banned = async function (sym) {
    try {
      if (root.Local && typeof Local.isBanned === 'function') return !!(await Local.isBanned(sym));
      const L = ldb(); if (!L) return false; const d = await L.getDoc('fo_ban'); const list = Array.isArray(d) ? d : d && (d.syms || d.list || d.symbols) || [];
      return list.map(x => String(x).toUpperCase()).includes(String(sym).toUpperCase());
    } catch (e) { return false; }
  };

  // ======================================================================================================
  // 7. Live pro context: futures OI build-up, daily snapshot history (PCR / ATM IV / max pain / futures OI) in LDB doc 'fno_hist',
  //    IV percentile/rank and PCR trend from that history. History grows from today (chain snapshots, post-close job) and can be
  //    back-filled from the NSE F&O bhavcopy (OC.bhavSync).
  // ======================================================================================================
  OC.futures = async function (und) {
    if (OC.BSE.includes(und)) return null;
    return cached('F|' + und, 60e3, async () => OC.parseQuoteDerivative(await nseJSON(`/api/quote-derivative?symbol=${nseSym(und)}`)));
  };
  let histMem = null, histAt = 0, histBusy = Promise.resolve();
  OC.hist = async function () { const L = ldb(); if (!L) return null; if (histMem && Date.now() - histAt < 60e3) return histMem; try { histMem = (await L.getDoc('fno_hist')) || { v: 1, und: {} }; histAt = Date.now(); } catch (e) { histMem = histMem || { v: 1, und: {} }; } return histMem; };
  const lastSnap = {};
  // record today's snapshot for the NEAREST expiry chain (throttled to one write per 5 min per underlying; model chains never)
  OC.record = function (ch, fut, force) {
    const L = ldb(), p = istParts(); if (!L || !ch || ch.src === 'Model' || !ch.expiries) return Promise.resolve(false);
    if (ch.exp !== ch.expiries.find(e => e > p.day)) return Promise.resolve(false); // nearest expiry NOT expiring today (0-DTE IV is not comparable day to day; same rule as the bhavcopy rows)
    if (!OC.isTradingDay(p.day) || p.mins < 555) return Promise.resolve(false); // pre-open / holiday: the chain still shows the last session
    if (!force && Date.now() - (lastSnap[ch.und] || 0) < 300e3) return Promise.resolve(false); lastSnap[ch.und] = Date.now();
    histBusy = histBusy.then(async () => { const doc = await OC.hist(); OC.histPut(doc, ch.und, p.day, OC.snapOf(ch, fut)); histMem = doc; histAt = Date.now(); await L.putDoc('fno_hist', doc); return true; }).catch(() => false);
    return histBusy;
  };
  // context for the chain header / call card: {ivs, pcr, fut, walls, build, em, histDays}
  OC.proCtx = async function (und, ch) {
    const doc = await OC.hist(), today = istParts().day, h = doc ? OC.histSeries(doc, und, today) : null;
    let fut = null; try { fut = await OC.futures(und); } catch (e) {}
    let ivHist = h ? h.atmIV.filter(v => v > 0) : [];
    const an = ch && ch.an || {}, ivs = OC.ivStats(ivHist, an.atmIV);
    if (ch && ch.an) OC.record(ch, fut);
    return { ivs, pcr: OC.pcrStats(h ? h.pcr : [], an.pcr), fut, walls: ch ? OC.walls(ch) : null, build: ch ? OC.buildupSummary(ch) : null, em: ch ? OC.expMove(ch) : null, histDays: h ? h.day.length : 0, calWarn: ch ? OC.calWarn(ch.exp) : null };
  };

  // ---- scheduled jobs (registered with the Local scheduler of www/local.js when it is present)
  OC.SNAP_UND = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
  // post-close: one snapshot per index (chain + futures) so the IV / PCR history grows every trading day without opening the app
  OC.snapJob = async function (ctl = {}) {
    let ok = 0; const L = OC.SNAP_UND;
    for (let i = 0; i < L.length; i++) {
      if (ctl.shouldStop && ctl.shouldStop()) break; ctl.progress && ctl.progress(i / L.length, 'F&O snapshot ' + L[i]);
      try { let ch = await OC.get(L[i], null, { noOverlay: true }); const nx = ch.expiries.find(e => e > istParts().day); if (nx && nx !== ch.exp) ch = await OC.get(L[i], nx, { noOverlay: true }); let fut = null; try { fut = await OC.futures(L[i]); } catch (e) {} if (await OC.record(ch, fut, true)) ok++; } catch (e) { ctl.log && ctl.log('snapshot ' + L[i] + ': ' + e.message); }
      await new Promise(r => setTimeout(r, 1200)); // NSE: < 1 request / s
    }
    return { ok, of: L.length };
  };
  // NSE F&O bhavcopy back-fill / daily top-up: downloads the UDiFF zip per missing trading day (newest first), keeps one reduced row per
  // index (+ F&O stocks when opts.stocks) in 'fno_hist'. Native HTTP only (CORS); ~1 request / 1.5 s; resumable (skips stored days).
  OC.bhavSync = async function (ctl = {}, opts = {}) {
    const N = nativeHttp(), L = ldb(); if (!N || !L) return { ok: 0, why: 'needs the Android app (native HTTP) and LDB' };
    const cn = typeof navigator !== 'undefined' && navigator.connection; if (!opts.cellular && cn && (cn.type === 'cellular' || cn.saveData)) return { ok: 0, why: 'waiting for Wi-Fi (bhavcopy files are several MB each)' };
    const days = opts.days || 260, only = opts.stocks ? null : ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50'];
    const doc = await OC.hist(), have = d => only ? only.every(u => doc.und[u] && doc.und[u][d] && doc.und[u][d].src === 'bhav') : doc.und.NIFTY && doc.und.NIFTY[d] && doc.und.NIFTY[d].src === 'bhav';
    const p = istParts(); let d = p.mins >= 1140 ? p.day : addDay(p.day, -1), k = 0, got = 0, miss = 0; // files appear ~19:00 IST
    const want = []; for (let q = 0; want.length < days && q < days * 2; q++, d = addDay(d, -1)) if (OC.isTradingDay(d) && !have(d)) want.push(d);
    for (const day of want) {
      if (ctl.shouldStop && ctl.shouldStop()) break; ctl.progress && ctl.progress(k++ / want.length, 'F&O bhavcopy ' + day);
      try {
        const r = await N.request({ url: OC.bhavUrl(day), method: 'GET', responseType: 'arraybuffer', headers: { 'User-Agent': UA, Referer: NSE + '/' }, connectTimeout: 15000, readTimeout: 60000 });
        if (r.status === 404) { miss++; continue; } if (r.status !== 200) throw new Error('HTTP ' + r.status);
        const bin = typeof r.data === 'string' ? Uint8Array.from(atob(r.data), c => c.charCodeAt(0)) : new Uint8Array(r.data);
        const rec = OC.parseFoBhav(new TextDecoder().decode(await OC.unzipFirst(bin)), only);
        if (rec) { for (const u in rec.und) OC.histPut(doc, u, rec.day, rec.und[u]); got++; if (got % 10 === 0) await L.putDoc('fno_hist', doc); }
      } catch (e) { ctl.log && ctl.log('bhavcopy ' + day + ': ' + e.message); if (/HTTP 403|HTTP 429/.test(e.message)) break; }
      await new Promise(r => setTimeout(r, 1500));
    }
    await L.putDoc('fno_hist', doc); histMem = doc; histAt = Date.now();
    return { ok: got, missing: miss, of: want.length };
  };
  // weekly: the F&O walk-forward research in a Web Worker (www/fno-worker.js). ctl = Local job controller {progress, log, shouldStop}.
  // Makes sure the history is stored first (Local.ensureHistory, ~7 years: the research needs ≥ 262 warm-up + ~1260 test sessions).
  OC.RESEARCH_SYMS = ['^NSEI', '^NSEBANK', '^BSESN', '^INDIAVIX', '^GSPC', 'INR=X', 'BZ=F'];
  OC.RESEARCH_BUDGET_MS = 15 * 60e3;
  OC.runOnPhone = async function (ctl = {}, opts = {}) {
    if (typeof Worker === 'undefined') throw new Error('Web Workers not available');
    const prog = (f, t) => { try { ctl.progress && ctl.progress(f, t); } catch (e) {} }, logf = t => { try { ctl.log && ctl.log(t); } catch (e) {} };
    if (root.Local && Local.ensureHistory) {
      let names = []; try { const L = ldb(), u = L && await L.getDoc('universe'), f = u && u.fno; names = Array.isArray(f) ? f.map(x => typeof x === 'string' ? x : x && x.sym).filter(Boolean) : f ? Object.keys(f) : []; } catch (e) {}
      const syms = OC.RESEARCH_SYMS.concat(names.filter(s => !/[^A-Z0-9&-]/.test(s)).slice(0, opts.quick ? 60 : 260).map(s => s + '.NS'));
      prog(0, 'F&O research: syncing history'); await Local.ensureHistory(syms, { years: 7, tf: '1d', onProgress: (f, t) => prog(f * 0.2, t || 'syncing history') });
      if (ctl.shouldStop && ctl.shouldStop()) return { stopped: true };
    }
    return new Promise((resolve, reject) => {
      const w = new Worker('fno-worker.js'), t0 = Date.now();
      const end = (fn, v) => { clearInterval(iv); try { w.terminate(); } catch (e) {} fn(v); };
      const iv = setInterval(() => { if ((ctl.shouldStop && ctl.shouldStop()) || Date.now() - t0 > (opts.budgetMs || OC.RESEARCH_BUDGET_MS)) end(resolve, { stopped: true, why: 'stopped or over the time budget; resumes from the checkpoint next time' }); }, 1000);
      w.onmessage = async e => {
        const m = e.data || {};
        if (m.type === 'progress') prog(0.2 + 0.8 * m.f, m.text); else if (m.type === 'log') logf(m.text);
        else if (m.type === 'paused') end(resolve, { stopped: true, done: m.done, of: m.of });
        else if (m.type === 'error') end(reject, new Error(m.message));
        else if (m.type === 'done') { await OC.loadParams().catch(() => {}); end(resolve, { ok: true, summary: m.summary, ms: m.ms, generatedAt: m.generatedAt }); }
      };
      w.onerror = e => end(reject, new Error(e.message || 'F&O worker failed'));
      w.postMessage({ cmd: 'run', opts: { quick: !!opts.quick, limit: opts.limit, indices: opts.indices } });
    });
  };
  OC.researchReport = async () => { const L = ldb(); return L ? L.getDoc('fno_report') : null; };
  OC.registerJobs = function () {
    if (!root.Local || typeof Local.register !== 'function' || OC._jobs) return !!OC._jobs; OC._jobs = true;
    Local.register('fno-research', { when: 'weekly', run: ctl => OC.runOnPhone(ctl) });
    Local.register('fno-snapshot', { when: 'postclose', run: ctl => OC.snapJob(ctl) });
    Local.register('fno-bhav', { when: 'nightly', run: ctl => OC.bhavSync(ctl, { days: 260 }) });
    return true;
  };
  if (!OC.registerJobs() && typeof addEventListener === 'function') addEventListener('load', () => OC.registerJobs());
  OC.paramsReady = OC.loadParams();

  root.OC = OC;
})(typeof window !== 'undefined' ? window : globalThis);
