/* IPO research — measures (does not guess) which decision-point inputs predict listing gains, walk-forward.
   Shared by the phone (Local weekly job 'ipo_research' → IpoResearch.runOnPhone(ctl)) and Node (tools/ipo_research.js).
   Dataset (one row per past IPO, inputs as known at the decision point = issue close / day 3, plus day 2 for an early call):
     NSE public-past-issues (symbol, dates, issue price) → NSE ipo-detail per symbol (final category subscription, issue size,
     fresh/OFS) → Yahoo daily bars (listing-day open/close, close 21 sessions later) → Nifty vs 200-EMA and India VIX at close.
     The phone's own daily log ('ipo_gmp_history') adds GMP %, GMP trend and day-2 subscription for IPOs it watched live.
   Targets: listing-day open gain (hit = open > issue), listing-day close gain, 1-month (21 sessions) return, all vs issue price.
   Method: L2 logistic regression on transformed inputs (missing → training mean), expanding-window walk-forward with two test
   folds (train oldest 60 % → test next 20 %, train 80 % → test last 20 %). Score bands are judged ONLY on out-of-sample
   predictions against "apply to every IPO". "Apply…" verdicts are written into the model only where that evidence supports them;
   the app keeps the bundled prior until the gate passes. */
(function (root) {
  'use strict';
  const C = root.IpoCore || (typeof require !== 'undefined' ? require('./ipo-core.js') : null);
  const r2 = x => x == null || !isFinite(x) ? null : Math.round(x * 100) / 100;
  const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
  const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };

  // ------------------------------------------------------------------------------------------------ features
  const FEATURES = [
    { key: 'qib', tf: 'log1p', label: 'QIB subscription ×' }, { key: 'nii', tf: 'log1p', label: 'NII (HNI) ×' }, { key: 'retail', tf: 'log1p', label: 'Retail ×' },
    { key: 'total', tf: 'log1p', label: 'Total subscription ×' }, { key: 'gmpPct', tf: 'slog', label: 'GMP %' }, { key: 'gmpTrend', tf: 'lin', label: 'GMP trend (pp, 3 days)' },
    { key: 'sizeCr', tf: 'log1p', label: 'Issue size ₹ Cr' }, { key: 'ofsPct', tf: 'lin', label: 'OFS share of issue %' }, { key: 'pe', tf: 'log1p', label: 'P/E post-issue' },
    { key: 'sme', tf: 'lin', label: 'SME' }, { key: 'above200', tf: 'lin', label: 'Nifty above 200-EMA' }, { key: 'vix', tf: 'lin', label: 'India VIX' },
  ];
  const tfx = (ft, x) => C.TRANSFORM[ft.tf](x);

  // ------------------------------------------------------------------------------------------------ logistic regression (IRLS-free gradient + L2)
  function fitLogit(rows, feats, o = {}) {
    const l2 = o.l2 != null ? o.l2 : 1, iters = o.iters || 600, lr = o.lr || 0.3;
    const st = feats.map(ft => { const v = rows.map(r => r[ft.key]).filter(x => x != null && isFinite(x)).map(x => tfx(ft, x)); const mu = mean(v) || 0, sd = Math.sqrt(mean(v.map(x => (x - mu) ** 2)) || 1) || 1; return { mu, sd }; });
    const X = rows.map(r => feats.map((ft, j) => { const x = r[ft.key]; return x == null || !isFinite(x) ? 0 : (tfx(ft, x) - st[j].mu) / st[j].sd; })), y = rows.map(r => r.hit ? 1 : 0), n = X.length;
    let w = feats.map(() => 0), b = Math.log((mean(y) + 1e-3) / (1 - mean(y) + 1e-3));
    for (let it = 0; it < iters; it++) {
      const gw = w.map(() => 0); let gb = 0;
      for (let i = 0; i < n; i++) { let z = b; for (let j = 0; j < w.length; j++) z += w[j] * X[i][j]; const e = C.sigmoid(z) - y[i]; gb += e; for (let j = 0; j < w.length; j++) gw[j] += e * X[i][j]; }
      b -= lr * gb / n; for (let j = 0; j < w.length; j++) w[j] -= lr * (gw[j] / n + l2 * w[j] / n);
    }
    return { b, features: feats.map((ft, j) => ({ key: ft.key, tf: ft.tf, label: ft.label, w: Math.round(w[j] * 1000) / 1000, mu: st[j].mu, sd: st[j].sd })) };
  }
  function predict(L, r) { let z = L.b; for (const ft of L.features) { const x = r[ft.key]; if (x == null || !isFinite(x)) continue; z += ft.w * (tfx(ft, x) - ft.mu) / (ft.sd || 1); } return C.sigmoid(z); }
  function auc(ps, ys) {
    const pos = [], neg = []; ps.forEach((p, i) => (ys[i] ? pos : neg).push(p)); if (!pos.length || !neg.length) return null;
    let s = 0; for (const a of pos) for (const b of neg) s += a > b ? 1 : a === b ? 0.5 : 0; return s / (pos.length * neg.length);
  }
  const BANDS = [{ min: 80, max: null, label: 'Strong' }, { min: 60, max: 80, label: 'Mixed' }, { min: 0, max: 60, label: 'Weak' }];
  function bandStats(items) {
    const n = items.length; if (!n) return { n: 0 };
    const lg = items.map(x => x.gain).filter(x => x != null), cg = items.map(x => x.closeGain).filter(x => x != null), m1 = items.map(x => x.ret1m).filter(x => x != null);
    return { n, hit: r2(items.filter(x => x.hit).length / n), avgListing: r2(mean(lg)), medListing: r2(median(lg)), avgClose: r2(mean(cg)), avg1m: r2(mean(m1)), med1m: r2(median(m1)), worst: r2(Math.min(...lg)) };
  }

  /** Walk-forward on rows sorted by close date. Needs y (hit) + gain; returns the model + evidence. */
  function walkForward(rowsIn, o = {}) {
    const rows = rowsIn.filter(r => r.date && r.gain != null && isFinite(r.gain)).map(r => Object.assign({}, r, { hit: r.gain > 0 })).sort((a, b) => a.date.localeCompare(b.date));
    const n = rows.length, minCov = o.minCoverage != null ? o.minCoverage : 0.6;
    if (n < (o.minRows || 60)) return { ok: false, n, msg: `only ${n} past IPOs with listing prices — need ${o.minRows || 60}` };
    const cuts = [[0, Math.floor(n * 0.6), Math.floor(n * 0.8)], [0, Math.floor(n * 0.8), n]], folds = [], oos = [];
    const pickFeats = train => FEATURES.filter(ft => train.filter(r => r[ft.key] != null && isFinite(r[ft.key])).length / train.length >= minCov && new Set(train.map(r => r[ft.key]).filter(x => x != null)).size > 1);
    for (const [a, b, c] of cuts) {
      const train = rows.slice(a, b), test = rows.slice(b, c), feats = pickFeats(train), L = fitLogit(train, feats, o);
      const ps = test.map(r => predict(L, r)), A = auc(ps, test.map(r => r.hit));
      test.forEach((r, i) => oos.push({ id: r.id, date: r.date, p: ps[i], score: Math.round(ps[i] * 100), hit: r.hit, gain: r.gain, closeGain: r.closeGain, ret1m: r.ret1m, sme: r.sme }));
      folds.push({ train: train.length, test: test.length, from: test[0] && test[0].date, to: test[test.length - 1] && test[test.length - 1].date, auc: r2(A), feats: feats.map(f => f.key), baseHit: r2(test.filter(r => r.hit).length / (test.length || 1)) });
    }
    const baseline = bandStats(oos), bands = BANDS.map(B => Object.assign({}, B, bandStats(oos.filter(x => x.score >= B.min && (B.max == null || x.score < B.max)))));
    // single-input out-of-sample AUC (importance that does not depend on the other inputs)
    const importance = FEATURES.map(ft => {
      const ps = [], ys = [];
      for (const [a, b, c] of cuts) { const train = rows.slice(a, b).filter(r => r[ft.key] != null), test = rows.slice(b, c).filter(r => r[ft.key] != null); if (train.length < 20 || test.length < 8 || new Set(train.map(r => r[ft.key])).size < 2) continue; const L = fitLogit(train, [ft], o); test.forEach(r => { ps.push(predict(L, r)); ys.push(r.hit); }); }
      const A = auc(ps, ys); return { key: ft.key, label: ft.label, n: ps.length, auc: r2(A) };
    }).filter(x => x.auc != null).sort((a, b) => b.auc - a.auc);
    const featsAll = pickFeats(rows), final = fitLogit(rows, featsAll, o);
    const minBand = o.minBand || 12;
    for (const B of bands) {
      B.verdict = 'Avoid';
      if (B.n >= minBand && B.hit >= 0.8 && B.avgListing >= 8 && B.hit >= baseline.hit + 0.05) B.verdict = 'Apply for listing gains';
      B.odds = B.n ? `${Math.round(B.hit * 100)}% of ${B.n} out-of-sample IPOs listed above issue, avg ${B.avgListing >= 0 ? '+' : ''}${B.avgListing}% at open` : 'no out-of-sample IPOs in this band';
    }
    const top = bands[0], allowApply = !!(top.verdict !== 'Avoid' && top.avg1m != null && top.avg1m >= 10 && top.avg1m >= top.avgListing * 0.8);
    const gate = { pass: folds.every(f => f.auc != null && f.auc >= 0.65 && f.test >= 20) && top.verdict !== 'Avoid', rule: 'both test folds AUC ≥ 0.65 with ≥ 20 IPOs each, and the top band beats apply-to-all by ≥ 5 pp with ≥ 80% hit and ≥ +8% average listing gain' };
    const model = { v: Date.now(), kind: 'measured', name: 'Walk-forward logistic (phone)', trainedOn: `${n} IPOs ${rows[0].date.slice(0, 7)}…${rows[n - 1].date.slice(0, 7)}`, decisionDay: 3, smeCap: 85, allowApply, applyMin: 85,
      logit: final, bands: bands.map(B => ({ min: B.min, max: B.max, label: B.label, verdict: B.verdict, n: B.n, hit: B.hit, medListing: B.medListing, avgListing: B.avgListing, avg1m: B.avg1m, odds: B.odds })),
      baseline: { n: baseline.n, hit: baseline.hit, avgListing: baseline.avgListing, avg1m: baseline.avg1m, note: `Applying to every out-of-sample IPO: ${Math.round(baseline.hit * 100)}% listed above issue, avg ${baseline.avgListing}%` },
      folds, importance, gate, prior: o.prior || null };
    return { ok: true, n, folds, bands, baseline, importance, gate, model, oos };
  }
  function report(res, title) {
    if (!res.ok) return `${title || 'IPO research'}\n${res.msg}`;
    const L = [`${title || 'IPO research'} — ${res.model.trainedOn}`, ''];
    L.push('Walk-forward folds (train older → test newer):');
    for (const f of res.folds) L.push(`  train ${f.train} → test ${f.test} (${f.from} … ${f.to})  AUC ${f.auc}  base hit ${Math.round(f.baseHit * 100)}%  inputs ${f.feats.join(', ')}`);
    L.push('', 'Out-of-sample score bands vs apply-to-all:', `  ALL      n ${res.baseline.n}  hit ${Math.round(res.baseline.hit * 100)}%  avg open ${res.baseline.avgListing}%  avg close ${res.baseline.avgClose}%  avg 1-month ${res.baseline.avg1m}%`);
    for (const B of res.bands) L.push(`  ${B.label.padEnd(7)}  n ${String(B.n).padEnd(3)} ${B.n ? `hit ${Math.round(B.hit * 100)}%  avg open ${B.avgListing}%  median ${B.medListing}%  avg close ${B.avgClose}%  avg 1-month ${B.avg1m}%  worst ${B.worst}%` : ''}  → ${B.verdict}`);
    L.push('', 'Single-input out-of-sample AUC (0.5 = useless):'); for (const x of res.importance) L.push(`  ${x.label.padEnd(26)} ${x.auc}  (n ${x.n})`);
    L.push('', 'Final model weights (standardised inputs):'); for (const f of res.model.logit.features) L.push(`  ${f.label.padEnd(26)} ${f.w >= 0 ? '+' : ''}${f.w}`);
    L.push('', `Gate: ${res.gate.pass ? 'PASS — the app uses this model' : 'FAIL — the app keeps the bundled prior'} (${res.gate.rule})`, `'Apply' (hold after listing) allowed: ${res.model.allowApply ? 'yes' : 'no — top band fades after listing or 1-month data missing'}`);
    return L.join('\n');
  }

  // ------------------------------------------------------------------------------------------------ dataset
  const dayOf = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
  function ema200At(N, date) { if (!N || !N.t || N.t.length < 210) return null; const k = 2 / 201; let e = N.c[0], last = null; for (let i = 0; i < N.t.length; i++) { e = N.c[i] * k + e * (1 - k); if (dayOf(N.t[i]) <= date) last = { e, c: N.c[i] }; else break; } return last ? (last.c >= last.e ? 1 : 0) : null; }
  function lastAt(S, date) { if (!S || !S.t) return null; let v = null; for (let i = 0; i < S.t.length; i++) { if (dayOf(S.t[i]) <= date) v = S.c[i]; else break; } return v; }
  /** One row from the pieces we hold for an IPO (any can be missing → null inputs). */
  function makeRow(h, det, bars, snap, N, V) {
    const issue = h.issuePrice; if (!issue || !h.listingDate) return null;
    const row = { id: h.id, name: h.name, date: h.closeDate || h.openDate, listingDate: h.listingDate, type: h.type, sme: h.type === 'SME' ? 1 : 0, issue,
      qib: null, nii: null, retail: null, total: h.subscriptionTotal != null ? h.subscriptionTotal : null, sizeCr: h.issueSizeCr, ofsPct: null, pe: null, gmpPct: null, gmpTrend: null, above200: null, vix: null,
      gain: h.listingGainPercent != null ? h.listingGainPercent : null, closeGain: null, ret1m: null };
    if (h.qib != null) row.qib = h.qib; if (h.nii != null) row.nii = h.nii; if (h.retail != null) row.retail = h.retail;
    if (det) {
      const s = det.sub || {}; for (const k of ['qib', 'nii', 'retail', 'total']) if (s[k] != null) row[k] = s[k];
      if (det.issueSizeCr != null) row.sizeCr = det.issueSizeCr; if (det.ofsCr != null && (det.issueSizeCr || 0) > 0) row.ofsPct = r2(Math.min(100, det.ofsCr / det.issueSizeCr * 100));
    }
    if (bars && bars.t && bars.t.length) {
      const i = bars.t.findIndex(t => dayOf(t) === h.listingDate);
      if (i >= 0) { row.gain = r2((bars.o[i] - issue) / issue * 100); row.closeGain = r2((bars.c[i] - issue) / issue * 100); if (i + 21 < bars.c.length) row.ret1m = r2((bars.c[i + 21] - issue) / issue * 100); }
    } else if (h.listingClose != null) row.closeGain = r2((h.listingClose - issue) / issue * 100);
    if (snap && snap.days && snap.days.length) {
      const pre = snap.days.filter(d => !snap.close || d.d <= snap.close), last = pre[pre.length - 1];
      if (last) { if (last.gmpPct != null) row.gmpPct = last.gmpPct; for (const k of ['qib', 'nii', 'retail', 'total']) if (row[k] == null && last[k] != null) row[k] = last[k]; }
      const g = pre.filter(d => d.gmpPct != null); if (g.length >= 2) { const a = g.find(d => d.d >= C.addDays(g[g.length - 1].d, -3)) || g[0]; if (a !== g[g.length - 1]) row.gmpTrend = r2(g[g.length - 1].gmpPct - a.gmpPct); }
      if (snap.pe != null) row.pe = snap.pe;
    }
    if (row.date) { row.above200 = ema200At(N, row.date); row.vix = lastAt(V, row.date); }
    return row;
  }

  /** Phone / Node data collection. net = { getJson(url), yahooBars(sym, range) }, cache = {get(name), put(name, v)} (LDB docs). */
  async function collect(net, cache, o = {}) {
    const prog = o.progress || (() => {}), stop = o.shouldStop || (() => false), today = C.istDate(), since = C.addDays(today, -(o.years || 5) * 365);
    let H = await cache.get('ipo_history', null);
    if (!H || !H.ipos || !H.ipos.length || !H.baseAt) { prog(0.02, 'NSE past issues'); const base = C.parsePastIssues(await net.getJson('https://www.nseindia.com/api/public-past-issues?index=equities')); H = Object.assign(H || { v: 1 }, { ipos: base.map(C.deriveHist), baseAt: Date.now() }); await cache.put('ipo_history', H); }
    const R = Object.assign({ v: 1, det: {}, bars: {}, miss: {} }, await cache.get('ipo_research_cache', null) || {});
    const want = H.ipos.filter(h => h.symbol && h.listingDate && h.listingDate >= since && h.listingDate <= C.addDays(today, -35) && (o.sme || h.type === 'MAINBOARD'));
    let N = null, V = null; try { N = await net.yahooBars('^NSEI', '10y'); V = await net.yahooBars('^INDIAVIX', '10y'); } catch (e) {}
    const budget = o.maxFetch || 200; let fetched = 0, k = 0;
    for (const h of want) {
      if (stop() || fetched >= budget) break; k++;
      if (!R.det[h.symbol] && !(R.miss[h.symbol] >= 2)) {
        try { const j = await net.getJson(`https://www.nseindia.com/api/ipo-detail?symbol=${encodeURIComponent(h.symbol)}&series=${h.type === 'SME' ? 'SME' : 'EQ'}`); const f = C.parseNseDetail(j, new Date()), s = C.parseNseBidDetails(j, new Date().toISOString());
          R.det[h.symbol] = { sub: s ? { qib: s.qib != null ? s.qib : null, nii: s.nii != null ? s.nii : null, retail: s.retail != null ? s.retail : null, total: s.total != null ? s.total : null } : null, issueSizeCr: f.issueSizeCr != null ? f.issueSizeCr : null, ofsCr: f.ofsCr != null ? f.ofsCr : null }; }
        catch (e) { R.miss[h.symbol] = (R.miss[h.symbol] || 0) + 1; }
        fetched++;
      }
      if (!R.bars[h.symbol]) {
        try { const D = await net.yahooBars(h.symbol + '.NS', h.listingDate < C.addDays(today, -1640) ? '10y' : '5y'); if (D && D.t.length) { const i = D.t.findIndex(t => dayOf(t) === h.listingDate); if (i >= 0) R.bars[h.symbol] = { t: D.t.slice(i, i + 23), o: D.o.slice(i, i + 23), c: D.c.slice(i, i + 23) }; else R.bars[h.symbol] = { t: [], o: [], c: [] }; } } catch (e) {}
        fetched++;
      }
      if (k % 10 === 0) { prog(0.05 + 0.85 * k / want.length, `IPO ${k}/${want.length} (${h.symbol})`); await cache.put('ipo_research_cache', R); }
    }
    await cache.put('ipo_research_cache', R);
    const G = await cache.get('ipo_gmp_history', { ipos: {} }) || { ipos: {} }, snaps = Object.values(G.ipos || {});
    const snapOf = h => snaps.find(s => (h.symbol && s.symbol === h.symbol) || C.namesMatch(s.name, h.name));
    const rows = want.map(h => makeRow(h, R.det[h.symbol], R.bars[h.symbol], snapOf(h), N, V)).filter(Boolean);
    return { rows, covered: Object.keys(R.det).filter(s => R.det[s] && R.det[s].sub).length, wanted: want.length, done: k >= want.length };
  }

  /** Local weekly job: collect (resumable), walk-forward, store model + report. */
  async function runOnPhone(ctl) {
    const I = root.Ipo; if (!I) throw new Error('Ipo module missing');
    const cache = { get: (n, d) => I.getDoc(n, d), put: (n, v) => I.putDoc(n, v) };
    const net = { getJson: I.getJson, yahooBars: I.yahooBars };
    const col = await collect(net, cache, { progress: ctl.progress, shouldStop: ctl.shouldStop, maxFetch: ctl.force ? 900 : 240 });
    ctl.progress(0.93, `walk-forward on ${col.rows.length} IPOs`);
    const res = walkForward(col.rows, { prior: (I.bundledModel() || {}).prior });
    const txt = report(res, 'IPO research (phone)') + `\n\nData: ${col.rows.length} rows · NSE category data for ${col.covered}/${col.wanted} symbols${col.done ? '' : ' (collection continues next run)'}`;
    await I.putDoc('ipo_research_report', { at: Date.now(), text: txt });
    if (res.ok) await I.putDoc('ipo_model', res.model);
    return res.ok ? `${res.n} IPOs · gate ${res.gate.pass ? 'PASS' : 'fail'} · top-band hit ${Math.round((res.bands[0].hit || 0) * 100)}% vs ${Math.round(res.baseline.hit * 100)}%` : res.msg;
  }

  // ------------------------------------------------------------------------------------------------ synthetic data (tests only — never shown as results)
  function synthetic(n = 400, seed = 7) {
    let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647, gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const rows = [], d0 = Date.UTC(2021, 0, 4);
    for (let i = 0; i < n; i++) {
      const q = gauss(), noise = gauss(), date = new Date(d0 + i * 4.5 * 864e5).toISOString().slice(0, 10);
      const qib = Math.exp(1.6 + 1.5 * q + 0.5 * gauss()), nii = Math.exp(1.2 + 1.1 * q + 0.9 * gauss()), retail = Math.exp(0.8 + 0.6 * q + 0.9 * gauss());
      const gmp = 18 * q + 12 + 8 * gauss(), gain = 14 * q + 6 + 9 * noise, size = Math.exp(6 + gauss());
      rows.push({ id: 's' + i, name: 'S' + i, date, sme: 0, qib, nii, retail, total: (qib + nii + retail) / 3, gmpPct: i > n * 0.3 ? gmp : null, gmpTrend: null, sizeCr: size, ofsPct: Math.max(0, Math.min(100, 50 + 30 * gauss())), pe: null, above200: rnd() > 0.3 ? 1 : 0, vix: 12 + 4 * rnd(), gain, closeGain: gain + 3 * gauss(), ret1m: gain * 0.6 + 8 * gauss() });
    }
    return rows;
  }

  const API = { FEATURES, fitLogit, predict, auc, walkForward, report, makeRow, collect, runOnPhone, synthetic, bandStats };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.IpoResearch = API;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
