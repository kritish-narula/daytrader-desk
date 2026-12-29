/* Paper-trading league core (shared): one session step (runDay), the league outputs (writeOut → objects) and the catch-up driver
   (run). Used by tools/paper.js (Node CLI, optional backup) and by the phone (www/localscan.js). No I/O here: the caller fetches bars
   (P.prep'd), loads/saves the state. UMD: window.PaperCore / require('../www/papercore.js'). */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports;
  const P = isNode ? require('./paper.js') : root.Paper;
  let log = () => {};
// ---------- one session ----------
  function runDay(st, day, nextDay, M) {
    const ctxF = M.ctxF, bar = (sym, d = day) => { const X = M.X[sym]; if (!X) return null; const i = X.idx.get(d); return i == null ? null : { o: X.D.o[i], h: X.D.h[i], l: X.D.l[i], c: X.D.c[i], i }; };
    const opened = [];
    // 1) pending entry orders
    const keep = [];
    for (const o of st.pending) {
      const b = bar(o.sym); if (!b) { if (++o.age > P.ORDER_VALID) continue; keep.push(o); continue; }
      const t = P.tryFill(st, o, b, day, ctxF);
      if (t) { opened.push(t); continue; }
      const why = o.dead || (o.type === 'open' ? 'not filled' : ++o.age >= P.ORDER_VALID ? 'entry not triggered in 3 sessions' : null);
      if (why) { st.cancelled[o.s] = (st.cancelled[o.s] || 0) + 1; const W = st.why[o.s] = st.why[o.s] || {}; W[why] = (W[why] || 0) + 1; continue; }
      keep.push(o);
    }
    st.pending = keep;
    // benchmark: Nifty buy & hold from the first session
    if (!st.open.some(t => t.s === 'nifty_bh') && !st.closed.some(t => t.s === 'nifty_bh')) { const b = bar('NIFTY'); if (b) { const px = P.slip('EQ', b.o, 'B'), qty = Math.floor((P.CAPITAL.EQ - 200) / px * 1000) / 1000; st.open.push({ id: 'nifty_bh:NIFTY:' + day, s: 'nifty_bh', sym: 'NIFTY', seg: 'EQ', b: 1, sig: day, d0: day, u0: b.o, px0: px, qty, q0: qty, stop: 0, stop0: 0, t1: 1e12, t2: 2e12, hold: 1e9, held: 0, risk: P.CAPITAL.EQ, block: px * qty, costs: P.orderCost('EQ', 'B', px * qty, day), mark: px, parts: [], bf: !!st.bfMode, fillDay: true, why: 'benchmark' }); st.acc.nifty_bh.costs += st.open[st.open.length - 1].costs; } }
    // 2) manage every open trade on today's bar
    for (const t of st.open.slice()) {
      const u = t.seg === 'OPT' ? t.opt.und : t.seg === 'IC' ? t.und : t.sym, b = bar(u); if (!b) continue;
      const nextExp = t.seg === 'OPT' && nextDay >= t.opt.exp;
      P.step(st, t, b, day, ctxF, nextExp);
    }
    // 3) equity curve
    st.hist.days.push(day);
    for (const s of P.STRATS) {
      const acc = st.acc[s.id]; let eq = P.capital(s.id) + acc.realised;
      for (const t of st.open) if (t.s === s.id) eq += P.unreal(t) - (t.entryCostCharged ? 0 : t.costs);
      (st.hist.eq[s.id] = st.hist.eq[s.id] || []).push(Math.round(eq));
    }
    // 4) today's signals → orders for the next session
    const busy = sid => new Set([...st.open.filter(t => t.s === sid).map(t => t.seg === 'OPT' ? t.opt.und : t.sym), ...st.pending.filter(o => o.s === sid).map(o => o.sym)]);
    const sigs = {}; const add = o => (sigs[o.s] = sigs[o.s] || []).push(o);
    const reg = M.regime(day), ctx = { regime: reg, news: 0 };
    for (const sym of M.stocks) {
      const X = M.X[sym], i = X && X.idx.get(day); if (i == null) continue;
      try { for (const o of P.eqSignals(X, i, ctx)) add(o); if (M.fo[sym]) for (const o of P.futSignals(X, i, ctx, M.fo[sym])) add(o); } catch (e) { M.err = (M.err || 0) + 1; }
    }
    for (const und of ['NIFTY', 'BANKNIFTY', 'SENSEX']) {
      const X = M.X[und], i = X && X.idx.get(day); if (i == null || i < 210) continue;
      const g = P.idxSignal(und, X.D, i, ctxF.vix(day, 'close')); if (!g) continue;
      M.idxSig[und] = g;
      if (g.side && g.L) {
        const exp = P.pickExpiry(und, nextDay, 2, M.holidays);
        for (const s of P.STRATS.filter(s => s.kind === 'idxopt')) {
          const k = s.pick === 'app' ? g.strikes[g.appPick] : g.strikes[s.pick];
          add({ s: s.id, sym: und, seg: 'OPT', b: g.dirN, type: 'open', entry: g.price, stop: g.L.stop, t1: g.L.t1, t2: g.L.t2, hold: s.hold, q: g.conv, sig: day, why: `${g.side} side rated ${g.conv} (call ${g.ce} / put ${g.pe})`, opt: { und, k, cp: g.side, exp, lot: P.IDX_LOT[und], pick: s.pick === 'app' ? g.appPick : s.pick } });
        }
      }
      if (und === 'NIFTY' && g.swingScore > 42 && g.swingScore < 58) {
        const exp = P.pickExpiry('NIFTY', nextDay, 2, M.holidays), n = P.tradingDaysBetween(nextDay, exp, M.holidays);
        if (n <= 6) add({ s: 'ic', sym: 'NIFTY', und: 'NIFTY', seg: 'IC', b: 0, type: 'open', entry: g.price, stop: 0, t1: 0, t2: 0, hold: 99, q: 50, sig: day, exp, width: 200, lot: P.IDX_LOT.NIFTY, why: `NIFTY swing score ${g.swingScore}: no trend → sell the range` });
      }
    }
    const take = (sid, list, max) => {
      const b = busy(sid), out = [];
      for (const o of list.sort((a, c) => c.q - a.q)) { if (out.length >= max) break; if (b.has(o.sym)) continue; if (sid === 'ic' && (st.open.some(t => t.s === 'ic') || st.pending.some(x => x.s === 'ic'))) break; b.add(o.sym); out.push(Object.assign({}, o, { s: sid, age: 0, src: o.s !== sid ? o.s : o.src || null })); }
      return out;
    };
    const newOrders = [];
    for (const s of P.STRATS) if (sigs[s.id]) newOrders.push(...take(s.id, sigs[s.id], P.MAX_NEW_PER_DAY[s.seg]));
    // the self-improving "best-of league": today's signals of the strategies promoted at the latest weekly review
    for (const [mid, seg] of [['meta_eq', 'EQ'], ['meta_fno', 'FNO']]) {
      const pr = P.promoted(st, seg); if (!pr.length) continue;
      const cand = []; pr.forEach((sid, rk) => (sigs[sid] || []).forEach(o => cand.push(Object.assign({}, o, { q: 1000 - rk * 100 + o.q, src: sid, hold: o.hold }))));
      newOrders.push(...take(mid, cand, P.MAX_NEW_PER_DAY[seg]));
    }
    st.pending.push(...newOrders);
    M.todaySigs = newOrders.length;
    // 5) weekly review on the last session of each week
    if (P.isoWeek(nextDay) !== P.isoWeek(day)) { const ch = P.review(st, day); if (ch.length) log(day, 'review:', ch.map(c => `${c.id} ${c.from}→${c.to}`).join(', ')); }
    st.lastDay = day;
    return opened;
  }

  // ---------- outputs ----------
  const slimT = t => { const o = Object.assign({}, t); delete o.entryCostCharged; delete o.block; delete o.fillDay; delete o.openFill; if (o.mark != null) o.mark = Math.round(o.mark * 100) / 100; if (o.uMark != null) o.uMark = Math.round(o.uMark * 100) / 100; if (o.qty != null) o.qty = Math.round(o.qty * 1000) / 1000; return o; };
  function writeOut(st, M) {
    const day = st.lastDay, cut = P.addDays(day, -92);
    const rows = P.STRATS.map(s => {
      const tr = st.closed.filter(t => t.s === s.id), ser = st.hist.eq[s.id] || [], cap = P.capital(s.id);
      const all = P.stats(tr, ser, cap), live = P.stats(tr.filter(t => !t.bf), null, cap), bf = P.stats(tr.filter(t => t.bf), null, cap);
      const sx = st.status[s.id] || { st: s.kind === 'bench' ? 'Benchmark' : 'New', why: '' };
      const unreal = st.open.filter(t => t.s === s.id).reduce((a, t) => a + P.unreal(t), 0);
      return { id: s.id, seg: s.seg, kind: s.kind, name: s.name, short: s.short, rules: s.rules, cap, status: sx.st, statusWhy: sx.why, since: sx.since, score: all.score, stats: { all, live, bf }, eq: ser[ser.length - 1] || cap, unreal: Math.round(unreal), openN: st.open.filter(t => t.s === s.id).length, pendingN: st.pending.filter(o => o.s === s.id).length, cancelled: st.cancelled[s.id] || 0, skipped: st.why[s.id] || {} };
    });
    for (const seg of ['EQ', 'FNO']) { const rk = rows.filter(r => r.seg === seg && r.score != null && r.kind !== 'bench').sort((a, b) => b.score - a.score); rk.forEach((r, k) => r.rank = k + 1); }
    const leaders = { EQ: P.promoted(st, 'EQ'), FNO: P.promoted(st, 'FNO') };
    leaders.signals = st.pending.filter(o => leaders.EQ.includes(o.s) || leaders.FNO.includes(o.s)).map(o => ({ s: o.s, sym: o.sym, seg: o.seg, b: o.b, type: o.type, entry: o.entry, stop: o.stop, t1: o.t1, t2: o.t2, why: o.why, opt: o.opt || null }));
    leaders.setups = P.setupStats(st.closed);
    const idx = Object.fromEntries(Object.entries(M.idxSig).map(([k, g]) => [k, { day: g.day, price: Math.round(g.price * 100) / 100, ce: g.ce, pe: g.pe, side: g.side, swing: g.swingScore, vix: g.vix && Math.round(g.vix * 100) / 100 }]));
    const nowIST = new Date(Date.now() + 19800e3);
    const out = {
      v: 1, updated: new Date().toISOString(), updatedIST: nowIST.toISOString().slice(0, 16).replace('T', ' ') + ' IST', asOf: day, start: st.start, liveFrom: st.liveFrom, backfillUntil: st.bfUntil || null,
      source: (M.source || 'Yahoo daily bars (after the close)') + ' · ' + M.univSrc + (M.foApprox ? ' · F&O lot sizes approximated' : ''), universe: M.stocks.length,
      capital: P.CAPITAL, futCapital: P.FUT_CAPITAL, risk: Object.assign({}, P.RISK, { FUT: P.FUT_RISK }), minTrades: P.MIN_TRADES, idxLot: P.IDX_LOT, vix: M.vixNow,
      strategies: rows, leaders, idx,
      open: st.open.map(slimT), pending: st.pending.map(o => { const x = Object.assign({}, o); delete x.age; return x; }),
      closed: st.closed.filter(t => t.d1 >= cut).map(slimT).reverse(),
      today: { day, opened: st.open.concat(st.closed).filter(t => t.d0 === day).map(t => t.id), closed: st.closed.filter(t => t.d1 === day).map(t => t.id), orders: st.pending.length },
      reviews: st.reviews.slice(-12).reverse(),
      notes: ['Paper trades only: no real orders. Fills use daily bars: next-open entries, stop-first when a day touches both stop and target, gaps through a stop fill at the open.',
        'F&O premiums are SIMULATED with Black-Scholes using India VIX (with a per-index multiplier and put skew). Real premiums, spreads and IV can differ a lot.',
        'Backfilled trades replay past sessions walk-forward (each signal uses only data up to that day), but the strategy rules and the rating model were designed with knowledge of that period. Treat them as a rough start; only live-forward results are a fair test.',
        'Costs include brokerage, STT, exchange, SEBI, stamp duty, GST and slippage. Past results do not guarantee future returns.'],
    };
    return { paper: out, history: { v: 1, days: st.hist.days, bfUntil: st.bfUntil || null, eq: st.hist.eq }, state: st };
  }

  
  // catch up every session since the state's last day (first run: walk-forward backfill). o: { X (P.prep'd incl. NIFTY), stocks, fo,
  // foApprox, univSrc, vixD, state, backfill, until, now (ms), source, log }
  function run(o) {
    log = o.log || (() => {});
    const X = o.X, stocks = o.stocks, fo = o.fo, vixD = o.vixD || null, BACKFILL = o.backfill || 0, UNTIL = o.until || null;
    const nowMs = o.now || Date.now();
  // trading calendar = NIFTY sessions; a weekday without a NIFTY bar in the past is a holiday
    const N = X.NIFTY.D; let days = N.day.slice();
    const istNow = new Date(nowMs + 19800e3), todayIST = istNow.toISOString().slice(0, 10), minsIST = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
    if (days[days.length - 1] === todayIST && minsIST < 15 * 60 + 45) { days.pop(); log('dropping today\'s unfinished bar'); }
    if (UNTIL) days = days.filter(d => d <= UNTIL);
    const holidays = new Set(); for (let k = 1; k < days.length; k++) { let d = P.addDays(days[k - 1], 1); while (d < days[k]) { if (P.dow(d) % 6) holidays.add(d); d = P.addDays(d, 1); } }
    const vixAt = (day, mom) => { if (!vixD) return 14; const i = vixD.day.indexOf(day); if (i >= 0) return mom === 'open' ? vixD.o[i] : vixD.c[i]; let k = vixD.day.length - 1; while (k > 0 && vixD.day[k] > day) k--; return vixD.c[k]; };
    // market regime like the app: Nifty's blended signal
    const regCache = {}, regime = day => { if (regCache[day] != null) return regCache[day]; const i = X.NIFTY.idx.get(day); if (i == null || i < 210) return 50; return (regCache[day] = P.ratings(X.NIFTY, i, {}).rating.signal); };
    const M = { X, stocks, fo, foApprox: o.foApprox, univSrc: o.univSrc || '', source: o.source, holidays, idxSig: {}, regime, vixNow: vixD ? vixD.c[vixD.c.length - 1] : null,
      ctxF: { vix: vixAt, emaCrossDown: (sym, day) => { const x = X[sym], i = x && x.idx.get(day); return i > 0 && x.I.e20[i] < x.I.e50[i] && x.I.e20[i - 1] >= x.I.e50[i - 1]; } } };
    const nextOf = k => k + 1 < days.length ? days[k + 1] : P.nextTradingDay(days[k], holidays);
    let st = BACKFILL ? null : o.state || null;
    if (!st || st.v !== 1) {
      const nb = BACKFILL || 120, k0 = Math.max(260, days.length - nb);
      if (k0 >= days.length) throw new Error('not enough history for a backfill');
      st = P.newState(days[k0]); st.bfMode = true; st.cancelled = {}; st.why = {};
      log(`backfill ${days.length - k0} sessions from ${days[k0]} (walk-forward)`);
      for (let k = k0; k < days.length; k++) { runDay(st, days[k], nextOf(k), M); if ((k - k0) % 20 === 0) log('  ', days[k], 'open', st.open.length, 'closed', st.closed.length); }
      st.bfMode = false; st.bfUntil = st.lastDay; st.liveFrom = nextOf(days.length - 1);
    } else {
      st.cancelled = st.cancelled || {}; st.why = st.why || {};
      const todo = days.map((d, k) => [d, k]).filter(([d]) => d > st.lastDay);
      if (!todo.length) log('no new session since', st.lastDay);
      for (const [d, k] of todo) { log('session', d); runDay(st, d, nextOf(k), M); }
    }
    if (M.err) log('signal errors (skipped):', M.err);
    return writeOut(st, M);
  }
  const PaperCore = { runDay, writeOut, run, slimT };
  if (isNode) module.exports = PaperCore; else root.PaperCore = PaperCore;
})(typeof self !== 'undefined' ? self : this);
