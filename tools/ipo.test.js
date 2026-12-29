// IPO tests: parsers / merge / status / GMP / history / allotment estimator / alerts (ported from IPOEdge's vitest + JUnit
// suites, same expectations, real captures in tools/ipo_fixtures/), registrar parsers, rating and the research walk-forward.
// Run: node tools/ipo.test.js
'use strict';
const assert = require('assert');
const fs = require('fs'), path = require('path');
const C = require('../www/ipo-core.js');
const FX = path.join(__dirname, 'ipo_fixtures');
const real = n => fs.readFileSync(path.join(FX, n), 'utf8'), realJson = n => JSON.parse(real(n));
let pass = 0, fail = 0; const Q = [];
const t = (name, fn) => Q.push([name, fn]);
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b} ± ${eps}, got ${a}`);
const match = (obj, exp, msg) => { for (const k of Object.keys(exp)) assert.deepStrictEqual(obj[k], exp[k], `${msg || ''}.${k}: got ${JSON.stringify(obj[k])}, want ${JSON.stringify(exp[k])}`); };
const NOW = new Date('2026-12-11T06:30:00Z'), T = NOW.toISOString(); // 12:00 IST

// ------------------------------------------------------------------ util (IPOEdge util.test.ts)
t('numbers: price band, crore vs share counts, aggregating amounts', () => {
  assert.deepStrictEqual(C.parsePriceBand('Rs.140 to Rs.147'), { low: 140, high: 147 });
  assert.deepStrictEqual(C.parsePriceBand('₹127'), { low: 127, high: 127 });
  assert.strictEqual(C.parseCrore('₹1,234.50 Cr'), 1234.5);
  assert.strictEqual(C.parseCrore('14.22 Cr Shares'), null);
  assert.strictEqual(C.parseAggCrore('37,45,000 shares\n(agg. up to ₹306.72 Cr)'), 306.72);
  assert.strictEqual(C.parseAggCrore('₹[.] Cr'), null);
  assert.strictEqual(C.parseNumber('-5 (3%)'), -5);
});
t('dates: tolerant parser, year inference, ranges crossing months', () => {
  assert.strictEqual(C.parseDate('11-Dec-2026'), '2026-12-11');
  assert.strictEqual(C.parseDate('Dec 11, 2026'), '2026-12-11');
  assert.strictEqual(C.parseDate('11/12/2026'), '2026-12-11');
  assert.strictEqual(C.parseDate('8-Jan', NOW), '2027-01-08');            // nearest to 11 Dec 2026
  assert.deepStrictEqual(C.parseDateRange('11 Dec - 15 Dec 2026', NOW), ['2026-12-11', '2026-12-15']);
  assert.deepStrictEqual(C.parseDateRange('29 to 2 Jan, 2027', NOW), ['2026-12-29', '2027-01-02']);
  assert.strictEqual(C.parseIstDateTime('11 Dec 2026 09:30', NOW), '2026-12-11T04:00:00Z');
});
t('status from IST dates: OPEN for the whole close day, ALLOTTED, LISTED', () => {
  const d = { openDate: '2026-12-09', closeDate: '2026-12-11', allotmentDate: '2026-12-14', listingDate: '2026-12-16' };
  assert.strictEqual(C.deriveStatus(d, new Date('2026-12-11T18:00:00Z')), 'OPEN');       // 23:30 IST on close day
  assert.strictEqual(C.deriveStatus(d, new Date('2026-12-11T18:31:00Z')), 'CLOSED');     // 00:01 IST next day
  assert.strictEqual(C.deriveStatus(d, new Date('2026-12-14T06:00:00Z')), 'ALLOTTED');
  assert.strictEqual(C.deriveStatus(d, new Date('2026-12-16T03:00:00Z')), 'LISTED');
  assert.strictEqual(C.deriveStatus({ openDate: '2026-12-20' }, NOW), 'UPCOMING');
  assert.strictEqual(C.deriveStatus({ hasListingPrice: true }, NOW), 'LISTED');
});
t('names: match across sources, aliases, slugs, display-name cleanup', () => {
  assert.ok(C.namesMatch('InCred Holdings Limited', 'InCred Holdings Ltd IPO'));
  assert.ok(C.namesMatch('OYO', 'Oravel Stays Limited'));
  assert.ok(!C.namesMatch('Acme', 'Acme Industries Global'));
  assert.strictEqual(C.slugify('Gujarat Kidney & Super Speciality Ltd.'), 'gujarat-kidney-and-super-speciality');
  assert.deepStrictEqual(C.cleanDisplayName('Foo Ltd IPO BSE SME'), { name: 'Foo Ltd', sme: true, exchange: 'BSE_SME' });
});
t('registrar normalisation', () => {
  assert.strictEqual(C.normalizeRegistrar('Link Intime India Private Ltd').code, 'MUFG');
  assert.strictEqual(C.normalizeRegistrar('KFin Technologies Limited').code, 'KFINTECH');
  assert.strictEqual(C.normalizeRegistrar('Some New RTA').code, 'OTHER');
  assert.strictEqual(C.normalizeRegistrar(''), null);
});

// ------------------------------------------------------------------ NSE (IPOEdge parsers.test.ts, real captures 2026-12-11)
t('NSE upcoming (SME only that day): share-count issue size is never turned into crore', () => {
  const recs = C.parseNseIssueList(realJson('nse-upcoming.json'), NOW, T);
  assert.deepStrictEqual(recs.map(r => r.name), ['Alps Digital Devices Limited', 'Dasra Healthcare Limited']);
  assert.deepStrictEqual(recs[0].ref, { symbol: 'ADD', series: 'SME' });
  match(recs[0].fields, { type: 'SME', exchanges: ['NSE_EMERGE'], openDate: '2026-12-15', priceBandHigh: 118, issueSizeCr: null });
});
t('NSE current: debt rows skipped, consolidated NSE+BSE subscription preferred', () => {
  const recs = C.parseNseIssueList(realJson('nse-current.json'), NOW, T);
  assert.deepStrictEqual(recs.map(r => r.ref.symbol), ['INCRDFIN', 'VERITASFIN', 'ACOL', 'FIBE', 'LALBABA', 'ATOMBERG', 'PRISMOYO']);
  match(recs[0].fields, { openDate: '2026-12-09', closeDate: '2026-12-11', priceBandLow: 123, priceBandHigh: 130, type: 'MAINBOARD' });
  match(recs[0].fields.subscription, { total: 2.66, source: 'COMBINED' });
  match(recs[2].fields, { type: 'SME', exchanges: ['NSE_EMERGE'] });
  match(recs[2].fields.subscription, { total: 1.23, source: 'NSE' });
  assert.strictEqual(recs[6].name, 'Oravel Stays Limited');
});
t('NSE ipo-detail: every label NSE publishes', () => {
  const f = C.parseNseDetail(realJson('nse-detail.json'), NOW);
  match(f, { openDate: '2026-12-09', closeDate: '2026-12-11', priceBandLow: 123, priceBandHigh: 130, lotSize: 115, faceValue: 10, issueSizeCr: 1494.05, freshIssueCr: 750, ofsCr: 744.05, symbol: 'INCRDFIN', registrarName: 'MUFG Intime India Private Limited', rhpUrl: 'https://nsearchives.nseindia.com/content/ipo/RHP_INCRDFIN.zip' });
  assert.deepStrictEqual(f.leadManagers, ['IIFL Capital Services Limited', 'InCred Capital Financial Services Limited', 'Kotak Mahindra Capital Company Limited', 'Nomura Financial Advisory and Securities (India) Private Limited', 'UBS Securities India Private Limited']);
  match(C.parseNseDetail(realJson('nse-detail-3.json'), NOW), { symbol: 'ACOL', lotSize: 1200, issueSizeCr: 55.08, freshIssueCr: 55.08, registrarName: 'Integrated Registry Management Services Private Limited' });
  match(C.parseNseDetail(realJson('nse-detail-2.json'), NOW), { issueSizeCr: 1183.57, ofsCr: 283.57, lotSize: 42 });
});
t('NSE subscription by category (ipo-detail activeCat = consolidated, bid-details = NSE only)', () => {
  const s = C.parseNseBidDetails(realJson('nse-detail.json'), T);
  assert.strictEqual(s.source, 'COMBINED');
  for (const k of ['QIB', 'NII', 'BNII', 'SNII', 'RETAIL', 'TOTAL']) assert.ok(s.categories.some(c => c.category === k), k);
  assert.ok(s.total > 0 && s.qib > 0);
  const b = C.parseNseBidDetails(realJson('nse-bid-details.json'), T);
  assert.strictEqual(b.source, 'NSE'); assert.ok(b.categories.length >= 4);
  assert.strictEqual(C.nseCategory('Non Institutional Investors (More than Ten Lakh)', '2.1'), 'BNII');
  assert.strictEqual(C.nseCategory('Foreign Institutional Investors', '1(a)'), null);
});
t('NSE detail targets: OPEN first, then closed ≤3 days, then opening ≤7 days', () => {
  const r = (sym, o, c) => ({ source: 'nse', name: sym, fetchedAt: T, fields: { openDate: o, closeDate: c }, ref: { symbol: sym } });
  const known = [r('FUT', '2026-12-15', '2026-12-17'), r('OLD', '2026-12-01', '2026-12-03'), r('CLS', '2026-12-05', '2026-12-09'), r('OPN', '2026-12-10', '2026-12-12')];
  assert.deepStrictEqual(C.pickDetailTargets(known, [], NOW, 8).map(x => x.ref.symbol), ['OPN', 'CLS', 'FUT']);
});

// ------------------------------------------------------------------ chittorgarh
t('chittorgarh older listed issue (Gujarat Kidney): dates, band, symbol, size, anchor, refs', () => {
  const U = 'https://www.chittorgarh.com/ipo/x/1/', f = C.parseChittorgarhDetail(real('chittorgarh-detail-old-gksl.html'), U, NOW);
  match(f, { listingDate: '2025-12-30', priceBandHigh: 114, symbol: 'GKSL', issueSizeCr: 250.8 });
  match(f.anchor, { date: '2025-12-19', amountCr: 100.01 });
  match(C.parseChittorgarhRefs(real('chittorgarh-detail-old-gksl.html')), { nseSymbol: 'GKSL', bseCode: '544666', isin: 'INE0V0W01025' });
});
t('chittorgarh SME page: "Individual investors" lot row is retail; Market Maker reservation', () => {
  const f = C.parseChittorgarhDetail(real('chittorgarh-detail6-sme.html'), 'https://www.chittorgarh.com/ipo/x/1/', NOW);
  match(f, { type: 'SME', exchanges: ['NSE_EMERGE'], lotSize: 1200 });
  assert.deepStrictEqual(f.lots[0], { category: 'RETAIL', minLots: 2, maxLots: 2, shares: 2400, amount: 254400 });
  assert.ok(f.reservation.map(r => r.category).includes('Market Maker'));
});
t('chittorgarh DRHP-stage page keeps unknowns null; priced page has lots + market cap', () => {
  const f1 = C.parseChittorgarhDetail(real('chittorgarh-detail1.html'), 'https://www.chittorgarh.com/ipo/x/1/', NOW);
  assert.strictEqual(f1.priceBandHigh, undefined); assert.strictEqual(f1.lotSize, undefined); assert.ok(f1.drhpUrl);
  const f3 = C.parseChittorgarhDetail(real('chittorgarh-detail3.html'), 'https://www.chittorgarh.com/ipo/x/1/', NOW);
  match(f3, { priceBandLow: 774, priceBandHigh: 819, lotSize: 18 }); assert.ok(typeof f3.marketCapCr === 'number');
  match(f3.lots[0], { category: 'RETAIL', minLots: 1, shares: 18 });
  assert.deepStrictEqual(C.parseChittorgarhDetail('<html></html>', 'https://x/', NOW), {});
});
t('chittorgarh subscription: live + day-wise (InCred, day 3)', () => {
  const s = C.parseChittorgarhSubscription(real('chittorgarh-sub-incred.html'));
  match(s, { source: 'AGGREGATOR', total: 1.15, qib: 3.4, nii: 0.34, bnii: 0.35, snii: 0.33, retail: 0.24, employee: 0.61, updatedAt: '2026-12-11T07:24:08Z' });
  const by = Object.fromEntries(s.categories.map(c => [c.category, c]));
  match(by.ANCHOR, { times: 1, sharesOffered: 34247291, amountCr: 445.215 });
  match(by.QIB_EX_ANCHOR, { times: 3.4, sharesOffered: 22502257, sharesBid: 76576085, amountCr: 995.489 });
  assert.deepStrictEqual(s.byDay.map(d => d.date), ['2026-12-09', '2026-12-10', '2026-12-11']);
  match(s.byDay[0], { total: 0.36, qib: 1.71, employee: 0.14 });
});
t('chittorgarh subscription: final basis-of-allotment table (TMC); gated old page reads totals only', () => {
  const s = C.parseChittorgarhSubscription(real('chittorgarh-sub-tmc-listed.html')), by = Object.fromEntries(s.categories.map(c => [c.category, c]));
  match(by.TOTAL, { times: 2.37, applications: 167892, amountCr: 1306.15 }); match(by.RETAIL, { times: 5.18, applications: 158735 });
  match(by.QIB_EX_ANCHOR, { times: 1.97, applications: 26 }); assert.strictEqual(s.applications, 167892);
  const g = C.parseChittorgarhSubscription(real('chittorgarh-sub-gated-old.html'));
  assert.strictEqual(g.total, 3.42); assert.strictEqual(g.applications, 249303); assert.deepStrictEqual(g.categories.map(c => c.category), ['TOTAL']); assert.ok(g.qib == null);
  assert.strictEqual(C.parseChittorgarhSubscription('<html></html>'), null);
});
t('chittorgarh SME subscription page: all category ratios', () => {
  const s = C.parseChittorgarhSubscription(real('chittorgarh-sub-sme-2026-12-28.html'));
  for (const c of ['QIB_EX_ANCHOR', 'NII', 'BNII', 'SNII', 'RETAIL', 'TOTAL']) assert.ok((s.categories.find(x => x.category === c) || {}).times > 0, c);
});
t('chittorgarh discovery links', () => {
  const L = C.parseChittorgarhList(real('chittorgarh-dashboard.html'));
  assert.ok(L.length > 5); assert.ok(L.every(x => /\/ipo\/[a-z0-9-]+-ipo\/\d+\/?$/.test(x.url) && x.name && !/ IPO$/.test(x.name)));
});

// ------------------------------------------------------------------ GMP (IPOEdge gmpOpen.test.ts, captured 2026-12-28)
t('open GMP sources: values, time, unquoted issues left out', () => {
  const N = new Date('2026-12-28T13:10:00Z'), TT = N.toISOString(), of = (r, n) => (r.find(x => x.name === n) || { fields: {} }).fields.gmp;
  const wala = C.parseGmpwala(real('gmp-gmpwala.html'), N, TT), master = C.parseIpomaster(real('gmp-ipomaster.html'), N, TT);
  assert.strictEqual(of(wala, 'Conceptia Technologies'), 45); assert.strictEqual(of(wala, 'Transline Technologies'), 6); assert.strictEqual(of(wala, 'Neptune Holidays'), undefined);
  assert.strictEqual(wala[0].fields.gmpUpdatedAt, '2026-12-28T12:32:00Z');
  assert.strictEqual(of(master, 'Conceptia Technologies'), 50); assert.strictEqual(of(master, 'Transline Technologies'), 14.25); assert.strictEqual(of(master, 'Shriram Food Industry'), undefined);
  const base = { source: 'nse', name: 'Conceptia Technologies Limited', fetchedAt: TT, fields: { openDate: '2026-12-28', closeDate: '2026-12-30', priceBandHigh: 81 } };
  const out = C.mergeAll([base, ...wala, ...master], { now: N });
  assert.strictEqual(out.length, 1); match(out[0], { gmp: 45, gmpLow: 45, gmpHigh: 50, estListingPrice: 126, gmpPercent: 55.56 });
  const later = C.mergeAll([Object.assign({}, base, { fetchedAt: '2027-01-05T00:00:00Z' }), ...wala], { now: new Date('2027-01-05T00:00:00Z') });
  assert.strictEqual(later[0].gmp, null);                                   // quotes older than 3 days are dropped
  assert.strictEqual(C.parseGmp('-'), null); assert.strictEqual(C.parseGmp('+₹40'), 40); assert.strictEqual(C.parseGmp('-5'), -5);
});

// ------------------------------------------------------------------ merge (IPOEdge merge.test.ts semantics)
const rec = (source, name, fields, ref, at) => ({ source, name, fetchedAt: at || T, fields, ref });
t('merge: official data beats aggregators; GMP only from GMP sources; derived est. listing + GMP %', () => {
  const recs = [
    rec('nse', 'Acme Industries Limited', { openDate: '2026-12-10', closeDate: '2026-12-12', priceBandLow: 95, priceBandHigh: 100, lotSize: 150, type: 'MAINBOARD', exchanges: ['NSE'] }, { symbol: 'ACME', series: 'EQ' }),
    rec('chittorgarh', 'Acme Industries', { priceBandHigh: 999, lotSize: 1, registrarName: 'Bigshare Services Pvt Ltd', logoUrl: 'https://x/acme-logo.png', exchanges: ['BSE'] }, { url: 'https://www.chittorgarh.com/ipo/acme-ipo/1/' }),
    rec('gmpwala', 'Acme Industries', { gmp: 12, gmpUpdatedAt: '2026-12-11T05:00:00Z' }), rec('ipomaster', 'Acme Industries', { gmp: 15 }),
  ];
  const [d] = C.mergeAll(recs, { now: NOW });
  match(d, { status: 'OPEN', priceBandHigh: 100, priceBandLow: 95, lotSize: 150, gmp: 12, gmpLow: 12, gmpHigh: 15, estListingPrice: 112, gmpPercent: 12, logoUrl: 'https://x/acme-logo.png', chUrl: 'https://www.chittorgarh.com/ipo/acme-ipo/1/' });
  assert.deepStrictEqual(d.exchanges, ['NSE', 'BSE']); assert.strictEqual(d.registrar.code, 'BIGSHARE');
  const p = Object.fromEntries(d.sources.map(s => [s.field, s.source])); match(p, { priceBandHigh: 'nse', logoUrl: 'chittorgarh', lotSize: 'nse' });
});
t('merge: never invents; negative GMP; listed gain from listing price', () => {
  const [d] = C.mergeAll([rec('nse', 'Zeta Ltd', { openDate: '2026-12-20' })], { now: NOW });
  match(d, { gmp: null, estListingPrice: null, gmpPercent: null, subscriptionTotal: null, registrar: null, logoUrl: null, status: 'UPCOMING' }); assert.deepStrictEqual(d.lots, []);
  const [n] = C.mergeAll([rec('nse', 'Neg Ltd', { openDate: '2026-12-10', priceBandHigh: 100 }), rec('gmpwala', 'Neg', { gmp: -5 })], { now: NOW });
  match(n, { estListingPrice: 95, gmpPercent: -5 });
  const [l] = C.mergeAll([rec('nse', 'List Co', { openDate: '2026-12-01', closeDate: '2026-12-03', listingDate: '2026-12-08', priceBandHigh: 380 }), rec('nsequote', 'List Co', { listingPrice: 395.5, currentPrice: 412.35 })], { now: NOW });
  match(l, { status: 'LISTED', listingPrice: 395.5, currentPrice: 412.35, listingGainPercent: 4.08 });
});
t('merge: GMP/quote-only records never create an IPO; retention keeps recent + upcoming', () => {
  const out = C.mergeAll([rec('gmpwala', 'Ghost', { gmp: 10 }), rec('nsequote', 'Ghost2', { listingPrice: 10 }), rec('nse', 'Old Co', { openDate: '2026-08-01', closeDate: '2026-08-03', listingDate: '2026-08-08' }), rec('nse', 'Edge Co', { openDate: '2026-10-10', closeDate: '2026-10-12', listingDate: '2026-10-15' }), rec('nse', 'Undated Co', {}), rec('nse', 'Some InvIT', { openDate: '2026-12-10' })], { now: NOW });
  assert.deepStrictEqual(out.map(d => d.name).sort(), ['Edge Co', 'Undated Co']);
});
t('merge: subscription — exchange rows first, aggregator fills anchor + day-wise; QIB → QIB_EX_ANCHOR', () => {
  const nseSub = C.parseNseBidDetails(realJson('nse-detail.json'), T), ch = C.parseChittorgarhSubscription(real('chittorgarh-sub-incred.html'));
  const [d] = C.mergeAll([rec('nse', 'InCred Holdings Limited', { openDate: '2026-12-09', closeDate: '2026-12-11', priceBandHigh: 130 }, { symbol: 'INCRDFIN' }), rec('nsedetail', 'InCred Holdings Limited', { subscription: nseSub }, { symbol: 'INCRDFIN', series: 'EQ' }), rec('chsub', 'InCred Holdings', { subscription: ch })], { now: NOW });
  const by = Object.fromEntries(d.subscription.categories.map(c => [c.category, c]));
  assert.ok(by.QIB_EX_ANCHOR && by.ANCHOR && !by.QIB); assert.strictEqual(d.subscription.source, 'COMBINED');
  assert.deepStrictEqual(d.subscription.byDay.map(x => x.date), ['2026-12-09', '2026-12-10', '2026-12-11']);
  assert.strictEqual(d.subscriptionTotal, nseSub.total);
});
t('merge: ids stable via idMap, unique on collision', () => {
  const idMap = { 'atomberg technologies': 'atomberg-legacy' };
  const [d] = C.mergeAll([rec('nse', 'Atomberg Technologies Limited', { openDate: '2026-12-10' })], { now: NOW, idMap });
  assert.strictEqual(d.id, 'atomberg-legacy');
  const two = C.mergeAll([rec('nse', 'Same Name', { openDate: '2026-12-10' }, { symbol: 'A' }), rec('bse', 'Totally Different', { openDate: '2026-12-10' })], { now: NOW });
  assert.strictEqual(new Set(two.map(x => x.id)).size, two.length);
});
t('carryHistory: one entry per IST day, snapshots categories while OPEN; carryForward keeps recent only', () => {
  const [d] = C.mergeAll([rec('nse', 'Acme', { openDate: '2026-12-10', closeDate: '2026-12-12', priceBandHigh: 100, subscription: { total: 2, qib: 3, retail: 1, categories: [] } }), rec('gmpwala', 'Acme', { gmp: 9 })], { now: NOW });
  const prev = { gmpHistory: [{ date: '2026-12-10', gmp: 7 }], subscription: { byDay: [{ date: '2026-12-10', total: 1 }] } };
  const out = C.carryHistory(prev, d, NOW);
  assert.deepStrictEqual(out.gmpHistory.map(g => g.date), ['2026-12-10', '2026-12-11']); assert.strictEqual(out.gmpHistory[1].gmp, 9);
  assert.deepStrictEqual(out.subscription.byDay.map(x => x.date), ['2026-12-10', '2026-12-11']); assert.strictEqual(out.subscription.byDay[1].total, 2);
  const again = C.carryHistory(out, Object.assign({}, d, { gmp: 11 }), NOW); assert.strictEqual(again.gmpHistory.length, 2); assert.strictEqual(again.gmpHistory[1].gmp, 11);
  const kept = C.carryForward([rec('nse', 'Gone Recent', { closeDate: '2026-12-01' }), rec('nse', 'Gone Old', { closeDate: '2026-09-01' }), rec('nse', 'Still Here', {})], [rec('nse', 'Still Here Ltd', {})], NOW);
  assert.deepStrictEqual(kept.map(r => r.name).sort(), ['Gone Recent', 'Still Here Ltd']);
});

// ------------------------------------------------------------------ history (IPOEdge history.test.ts)
t('NSE past issues: equity + SME only, ids, dates, issue price', () => {
  const h = C.parsePastIssues(realJson('nse-past-issues-trimmed.json'));
  assert.strictEqual(h.length, 7);
  const by = Object.fromEntries(h.map(x => [x.symbol, x]));
  match(by.INDOFARM, { name: 'Indo Farm Equipment Limited', type: 'MAINBOARD', openDate: '2024-12-31', listingDate: '2025-01-07', issuePrice: 215, id: 'indo-farm-equipment-2024', listingOpen: null });
  match(by.ANYA, { type: 'SME', listingDate: '2025-01-02', issuePrice: 14 }); match(by.SFABTECH, { listingDate: null, issuePrice: 70 });
  assert.strictEqual(by.TRAVELPLUS.openDate, '2026-12-04');
});
t('chittorgarh performance tracker rows', () => {
  const rows = C.parseChPerformance(realJson('ch-rep236-cur-main-trimmed.json'));
  match(rows[1], { name: 'Monomark Engineering (India) Ltd.', symbol: 'MONOMARK', issuePrice: 65, listingClose: 84.62, currentPrice: 77.59, listingDate: '2026-12-09' });
  assert.strictEqual(rows[0].symbol, null); match(rows[4], { issuePrice: null, listingClose: null, currentPrice: null });
});
t('fromDetail keeps subscription totals, GMP at listing and prices', () => {
  const d = Object.assign(C.emptyDetail(), { id: 'tmc-transformers-india-2026', name: 'TMC Transformers India', status: 'LISTED', type: 'MAINBOARD', exchanges: ['NSE', 'BSE'], openDate: '2026-12-04', closeDate: '2026-12-08', listingDate: '2026-12-11', priceBandLow: 611, priceBandHigh: 642, lotSize: 23, issueSizeCr: 550, listingPrice: 700, listingGainPercent: 9.03, currentPrice: 705, registrar: { code: 'MUFG', name: 'MUFG Intime' }, gmpHistory: [{ date: '2026-12-10', gmp: 12 }, { date: '2026-12-11', gmp: 14 }] });
  d.subscription = Object.assign(C.emptySubscription(), { total: 2.37, qib: 1.97, nii: 5.27, retail: 5.18 });
  match(C.fromDetail(d), { subscriptionTotal: 2.37, qib: 1.97, nii: 5.27, retail: 5.18, gmpAtListing: 14, listingOpen: 700, listingGainPercent: 9.03, currentGainPercent: 9.81, lotSize: 23, issuePrice: 642 });
});
t('bhavcopy: open/close/last of EQ and SM series, symbol filter, garbage → empty', () => {
  const all = C.parseBhavcopy(real('nse-bhavcopy.csv'));
  match(all.get('RELIANCE'), { series: 'EQ', open: 1320.6, close: 1278.8, last: 1278.8 }); match(all.get('ABH'), { series: 'SM', open: 30.7, close: 29.85, last: 29.75 });
  assert.deepStrictEqual([...C.parseBhavcopy(real('nse-bhavcopy.csv'), new Set(['AATMAJ'])).keys()], ['AATMAJ']);
  assert.strictEqual(C.parseBhavcopy('<html>Access Denied</html>').size, 0);
  assert.strictEqual(C.bhavUrl('2026-12-24'), 'https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_24122026.csv');
});
t('history stats + sort (V2LogicTest)', () => {
  const h = (id, g, sub, size, date) => ({ id, listingGainPercent: g, subscriptionTotal: sub, issueSizeCr: size, listingDate: date });
  const s = C.historyStats([h('a', 10), h('b', -20), h('c', 40), h('d', null), h('e', 0)]);
  match(s, { count: 5, withGain: 4 }); near(s.averageGain, 7.5, 1e-9); near(s.medianGain, 5, 1e-9); near(s.positivePercent, 50, 1e-9);
  near(C.historyStats([h('a', 1), h('b', 10), h('c', 99)]).medianGain, 10, 1e-9);
  const none = C.historyStats([h('a', null)]); match(none, { count: 1, averageGain: null, medianGain: null, positivePercent: null });
  const L = [h('n', null, null, null, '2026-01-01'), h('lo', 5, null, null, '2026-03-01'), h('hi', 50, null, null, '2026-02-01')];
  assert.deepStrictEqual(C.historySort(L, 'GAIN').map(x => x.id), ['hi', 'lo', 'n']); assert.deepStrictEqual(C.historySort(L, 'DATE').map(x => x.id), ['lo', 'hi', 'n']);
});

// ------------------------------------------------------------------ app logic (IpoLogicTest / V2LogicTest / GmpAndDataTest)
const TODAY = '2026-12-11';
const ipo = (status, o = {}) => Object.assign({ id: 'x', name: 'Acme Industries Limited', status, type: 'MAINBOARD', openDate: null, closeDate: null, allotmentDate: null, listingDate: null }, o);
t('key date lines', () => {
  assert.strictEqual(C.keyDateLine(ipo('UPCOMING', { openDate: '2026-12-14' }), TODAY), 'Opens 14 Dec');
  assert.strictEqual(C.keyDateLine(ipo('OPEN', { closeDate: '2026-12-12' }), TODAY), 'Closes 12 Dec');
  assert.strictEqual(C.keyDateLine(ipo('CLOSED', { allotmentDate: '2026-12-15', listingDate: '2026-12-17' }), TODAY), 'Allotment 15 Dec');
  assert.strictEqual(C.keyDateLine(ipo('ALLOTTED', { listingDate: '2026-12-17' }), TODAY), 'Lists 17 Dec');
  assert.strictEqual(C.keyDateLine(ipo('LISTED', { listingDate: '2026-12-05' }), TODAY), 'Listed 5 Dec');
  assert.strictEqual(C.keyDateLine(ipo('OPEN', { closeDate: '2026-12-11' }), TODAY), 'Closes today');
  assert.strictEqual(C.keyDateLine(ipo('ALLOTTED', { listingDate: '2026-12-11' }), TODAY), 'Lists today');
  assert.strictEqual(C.keyDateLine(ipo('OPEN', { allotmentDate: '2026-12-15' }), TODAY), 'Allotment 15 Dec');
  assert.strictEqual(C.keyDateLine(ipo('UPCOMING'), TODAY), null);
});
t('tabs, labels, search, open sort', () => {
  assert.ok(C.TABS.ALLOTMENT('CLOSED') && C.TABS.ALLOTMENT('ALLOTTED') && !C.TABS.OPEN('CLOSED') && C.TABS.LISTED('LISTED'));
  assert.strictEqual(C.statusLabel('ALLOTTED'), 'Allotment due');
  const a = ipo('OPEN'); assert.ok(C.matchesQuery(a, 'acme') && C.matchesQuery(a, '  ') && !C.matchesQuery(a, 'zeta'));
  const L = [ipo('OPEN', { id: 'late', closeDate: '2026-12-20' }), ipo('OPEN', { id: 'none' }), ipo('OPEN', { id: 'soon', closeDate: '2026-12-12' })];
  assert.deepStrictEqual(C.sortFor('OPEN', L).map(x => x.id), ['soon', 'late', 'none']);
});
t('home summary counts + sorts (GMP %, subscription, size, closing soon)', () => {
  const L = [ipo('OPEN', { id: 'open1', openDate: '2026-12-09', closeDate: '2026-12-11' }), ipo('OPEN', { id: 'open2', closeDate: '2026-12-12' }), ipo('CLOSED', { id: 'allot', allotmentDate: '2026-12-11' }), ipo('ALLOTTED', { id: 'list', listingDate: '2026-12-11' })];
  match(C.summaryCounts(L, TODAY), { OPEN_NOW: 2, CLOSING_TODAY: 1, ALLOTMENT_TODAY: 1, LISTING_TODAY: 1 });
  const a = ipo('OPEN', { id: 'a', closeDate: '2026-12-20', gmpPercent: 5, subscriptionTotal: 1, issueSizeCr: 300 }), b = ipo('OPEN', { id: 'b', closeDate: '2026-12-12', gmpPercent: 30, subscriptionTotal: null, issueSizeCr: 100 }), c = ipo('OPEN', { id: 'c', closeDate: '2026-12-01', gmpPercent: null, subscriptionTotal: 9, issueSizeCr: null });
  const l = [a, b, c];
  assert.deepStrictEqual(C.homeSort(l, 'GMP', TODAY).map(x => x.id), ['b', 'a', 'c']); assert.deepStrictEqual(C.homeSort(l, 'SUBS', TODAY).map(x => x.id), ['c', 'a', 'b']);
  assert.deepStrictEqual(C.homeSort(l, 'SIZE', TODAY).map(x => x.id), ['a', 'b', 'c']); assert.deepStrictEqual(C.homeSort(l, 'CLOSING', TODAY).map(x => x.id), ['b', 'a', 'c']);
  near(C.currentGainPercent({ priceBandHigh: 100, currentPrice: 125 }), 25, 1e-9); assert.strictEqual(C.currentGainPercent({ priceBandHigh: 100, currentPrice: null }), null);
});
t('GMP logic: profit per lot, quote range, live rows with unquoted last', () => {
  const g = (id, gmp, pct, lot, status = 'OPEN') => ({ id, name: id, type: 'MAINBOARD', status, gmp, gmpPercent: pct, lotSize: lot });
  assert.strictEqual(C.profitPerLot(g('a', 15, 10, 100)), 1500); assert.strictEqual(C.profitPerLot(g('a', null, null, 100)), null); assert.strictEqual(C.profitPerLot(g('a', 15, 10, null)), null);
  const L = [g('none', null, null, 10), g('low', 5, 5, 1000), g('high', 20, 40, 10), g('old', 9, 90, 1, 'LISTED')];
  assert.deepStrictEqual(C.gmpRows(L, 'ALL', 'PERCENT').map(x => x.id), ['high', 'low', 'none']); assert.deepStrictEqual(C.gmpRows(L, 'ALL', 'PROFIT').map(x => x.id), ['low', 'high', 'none']);
  assert.strictEqual(C.gmpRows(L, 'SME', 'PERCENT').length, 0);
  assert.strictEqual(C.quoteRange({ gmpLow: 45, gmpHigh: 50 }), '₹45 to ₹50'); assert.strictEqual(C.quoteRange({ gmpLow: 45, gmpHigh: 45 }), null);
});
t('allotment estimator (retail 25 %, cap 100 %, hidden without data, sHNI needs min lots)', () => {
  const sub = (off, apps, key = 'RETAIL') => ({ categories: [{ category: key, sharesOffered: off, applications: apps }] });
  const e = C.allotRetail(sub(100000, 4000), 100, []); near(e.lotsAvailable, 1000, 0); near(e.chancePercent, 25, 1e-9);
  near(C.allotRetail(sub(100000, 10), 100, []).chancePercent, 100, 0);
  assert.strictEqual(C.allotRetail(sub(null, 4000), 100, []), null); assert.strictEqual(C.allotRetail(sub(100000, null), 100, []), null); assert.strictEqual(C.allotRetail(sub(100000, 0), 100, []), null); assert.strictEqual(C.allotRetail(sub(100000, 4000), null, []), null); assert.strictEqual(C.allotRetail(null, 100, []), null);
  const s = sub(200000, 1000, 'SNII'); assert.strictEqual(C.allotSHni(s, 100, []), null); near(C.allotSHni(s, 100, [{ category: 'S_HNI', minLots: 14, maxLots: 66 }]).chancePercent, 2000 / 14000 * 100, 1e-9);
});
t('listing-gain calculator + allotment summary line', () => {
  const r = C.listingGain(2, 150, 123, 100); near(r.invested, 30000, 1e-9); near(r.gain, 6900, 1e-9); near(r.gainPercent, 23, 1e-9);
  near(C.listingGain(1, 100, 90, 100).gain, -1000, 1e-9); for (const a of [[null, 100, 90, 100], [0, 100, 90, 100], [1, null, 90, 100], [1, 100, null, 100], [1, 100, 90, null]]) assert.strictEqual(C.listingGain(...a), null);
  assert.strictEqual(C.allotmentSummaryLine(2, 5, 5), '2 of 5 allotted'); assert.strictEqual(C.allotmentSummaryLine(1, 3, 5), '1 allotted, 2 not confirmed yet'); assert.strictEqual(C.allotmentSummaryLine(0, 0, 1), 'No result yet');
});
t('alerts: tracked only, allotment on transition, listing day, last day, de-dup', () => {
  const opening = ipo('OPEN', { id: 'a', name: 'A Ltd', openDate: TODAY, closeDate: '2026-12-15' }), untracked = ipo('OPEN', { id: 'b', name: 'B Ltd', openDate: TODAY });
  const al = C.planAlerts({}, [opening, untracked], new Set(['a']), TODAY, new Set()); assert.deepStrictEqual(al.map(x => [x.kind, x.ipoId]), [['OPENS_TODAY', 'a']]);
  const now = ipo('ALLOTTED', { id: 'a', name: 'A Ltd' });
  assert.deepStrictEqual(C.planAlerts({ a: 'CLOSED' }, [now], new Set(['a']), TODAY, new Set()).map(x => x.kind), ['ALLOTMENT_OUT']);
  assert.strictEqual(C.planAlerts({ a: 'ALLOTTED' }, [now], new Set(['a']), TODAY, new Set()).length, 0); assert.strictEqual(C.planAlerts({}, [now], new Set(['a']), TODAY, new Set()).length, 0);
  const listing = ipo('ALLOTTED', { id: 'a', name: 'A Ltd', listingDate: TODAY }), first = C.planAlerts({ a: 'ALLOTTED' }, [listing], new Set(['a']), TODAY, new Set());
  assert.deepStrictEqual(first.map(x => x.kind), ['LISTING_DAY']);
  assert.strictEqual(C.planAlerts({ a: 'ALLOTTED' }, [listing], new Set(['a']), TODAY, new Set(first.map(x => `${x.kind}:${x.ipoId}`))).length, 0);
  assert.deepStrictEqual(C.planAlerts({}, [ipo('OPEN', { id: 'c', openDate: '2026-12-09', closeDate: TODAY })], new Set(['c']), TODAY, new Set()).map(x => x.kind), ['LAST_DAY']);
});
t('UPI mandate reminder timing (3 PM IST on close day, now if 3–5 PM, none after 5 PM)', () => {
  const at = (s) => Date.parse(s);
  assert.strictEqual(C.upiFireAt('2026-12-11', at('2026-12-10T03:30:00Z')), at('2026-12-11T09:30:00Z'));
  assert.strictEqual(C.upiFireAt('2026-12-11', at('2026-12-11T10:00:00Z')), at('2026-12-11T10:00:00Z'));
  assert.strictEqual(C.upiFireAt('2026-12-11', at('2026-12-11T11:30:00Z')), null); assert.strictEqual(C.upiFireAt(null, Date.now()), null);
});
t('PAN validation, masking, redaction; registrar issue matching refuses ambiguity', () => {
  assert.ok(C.panValid('ABCDE1234F')); assert.ok(!C.panValid('abcde1234f')); assert.ok(!C.panValid('ABCD1234F'));
  assert.strictEqual(C.panMask('ABCDE1234F'), 'ABCDE****F'); assert.strictEqual(C.panRedact('PAN ABCDE1234F not found', 'ABCDE1234F'), 'PAN ABCDE****F not found');
  const I = (id, n) => ({ registrarCode: 'X', issueId: id, issueName: n });
  assert.strictEqual(C.imBest('Acme Industries Limited', [I('1', 'ACME INDUSTRIES LTD - IPO'), I('2', 'Beta Ltd')]).issueId, '1');
  assert.strictEqual(C.imBest('Acme', [I('1', 'Acme Industries')]), null);
  assert.strictEqual(C.imBest('Acme Industries', [I('1', 'Acme Industries'), I('2', 'Acme Industries')]), null);
});
t('news RSS parser strips the source suffix', () => {
  const xml = '<rss><channel><item><title>Acme IPO subscribed 50 times - Mint</title><link>https://news.google.com/a</link><pubDate>Thu, 10 Dec 2026 10:00:00 GMT</pubDate><source url="https://livemint.com">Mint</source></item></channel></rss>';
  const n = C.parseNewsRss(xml); assert.strictEqual(n.length, 1); match(n[0], { title: 'Acme IPO subscribed 50 times', src: 'Mint', link: 'https://news.google.com/a' });
  assert.strictEqual(C.newsQuery('Acme Industries Limited'), '"Acme Industries" IPO');
});


// ------------------------------------------------------------------ registrar parsers (IPOEdge MufgParserTest / KfintechParserTest / Bigshare / Maashitla)
global.window = global.window || globalThis; global.IpoCore = C;
const R = require('../www/ipo-reg.js'), PAN = 'ABCDE1234F';
const wrap = x => JSON.stringify({ d: x }), mrow = (sh, al, app = '11223344', nm = 'RAHUL SHARMA') => `<Table><SHARES>${sh}</SHARES><ALLOT>${al}</ALLOT><PEMNDG>${app}</PEMNDG><NAME1>${nm}</NAME1></Table>`;
t('MUFG: allotted / not allotted / unreadable quantity is ERROR / summed / empty = not applied', () => {
  const a = R.Mufg.parseSearch(PAN, wrap(`<NewDataSet>${mrow('150', '150')}</NewDataSet>`)); match(a, { state: 'ALLOTTED', sharesApplied: 150, sharesAllotted: 150, applicantName: 'RAHUL SHARMA', registrar: 'MUFG' });
  assert.strictEqual(R.Mufg.parseSearch(PAN, wrap(`<NewDataSet>${mrow('150', '0')}</NewDataSet>`)).state, 'NOT_ALLOTTED');
  assert.strictEqual(R.Mufg.parseSearch(PAN, wrap(`<NewDataSet>${mrow('100', '1,2x0')}</NewDataSet>`)).state, 'ERROR');
  match(R.Mufg.parseSearch(PAN, wrap(`<NewDataSet>${mrow('300', '0', '1')}${mrow('150', '150', '2')}</NewDataSet>`)), { state: 'ALLOTTED', sharesApplied: 450, sharesAllotted: 150 });
  assert.strictEqual(R.Mufg.parseSearch(PAN, wrap('<NewDataSet />')).state, 'NOT_APPLIED'); assert.strictEqual(R.Mufg.parseSearch(PAN, wrap('<NewDataSet></NewDataSet>')).state, 'NOT_APPLIED');
});
t('MUFG: live answers (28-Dec-2026), record-not-found row, token error channel, garbage', () => {
  const list = '{"d":"\\u003cNewDataSet\\u003e\\r\\n  \\u003cTable\\u003e\\r\\n    \\u003ccompany_id\\u003e11991\\u003c/company_id\\u003e\\r\\n    \\u003ccompanyname\\u003eAnjali Labtech Limited - IPO\\u003c/companyname\\u003e\\r\\n  \\u003c/Table\\u003e\\r\\n\\u003c/NewDataSet\\u003e"}';
  const iss = R.Mufg.parseIssues(list); assert.deepStrictEqual(iss.map(i => i.issueId), ['11991']); assert.ok(C.imScore('Anjali Labtech', iss[0].issueName) >= 0.8); assert.ok(C.imScore('Sagar Defence Engineering', iss[0].issueName) < 0.8);
  assert.strictEqual(R.Mufg.parseSearch(PAN, '{"d":"\\u003cNewDataSet /\\u003e"}').state, 'NOT_APPLIED');
  assert.strictEqual(R.Mufg.parseSearch(PAN, wrap('<NewDataSet><Table><company_id>123</company_id><msg>Record Not Found</msg></Table></NewDataSet>')).state, 'NOT_APPLIED');
  const tok = wrap('<NewDataSet><Table1><Msg>Invalid token</Msg></Table1></NewDataSet>'); assert.ok(R.Mufg.isTokenRejected(tok)); assert.strictEqual(R.Mufg.parseSearch(PAN, tok).state, 'ERROR'); assert.ok(!R.Mufg.isTokenRejected(wrap('<NewDataSet />')));
  assert.strictEqual(R.Mufg.parseSearch(PAN, wrap('<NewDataSet><Table><SHARES>10</SHARES><PEMNDG>1</PEMNDG></Table></NewDataSet>')).state, 'ERROR');
  for (const g of ['<html>502</html>', '{"d":""}', '{"d":"hello"}']) assert.strictEqual(R.Mufg.parseSearch(PAN, g).state, 'ERROR');
  const two = R.Mufg.parseIssues(wrap('<NewDataSet><Table><company_id>1001</company_id><companyname>MANIKA PLASTECH LIMITED - IPO</companyname></Table><Table><company_id>1002</company_id><companyname>R &amp; B LTD</companyname></Table></NewDataSet>'));
  assert.strictEqual(two.length, 2); assert.strictEqual(two[1].issueName, 'R & B LTD');
});
t('MUFG token encryption = AES-128-CBC, key = IV = "8080808080808080" (site encVal)', async () => {
  if (!globalThis.crypto) global.crypto = require('crypto').webcrypto; global.btoa = global.btoa || (s => Buffer.from(s, 'binary').toString('base64'));
  const out = await R.aesB64('abc123', '8080808080808080'), k = Buffer.from('8080808080808080');
  const c = require('crypto').createCipheriv('aes-128-cbc', k, k); assert.strictEqual(out, Buffer.concat([c.update('abc123'), c.final()]).toString('base64'));
});
t('KFintech: allotted, explicit zero, summed, not found, sentinel, company filter, missing qty = ERROR, bundle list', () => {
  const kr = (co, ap, al) => ({ Company: co, Name: 'RAHUL SHARMA', Appln_No: '1', App_Shares: ap, All_Shares: al, Pan_No: PAN, Consumer: 'RETAIL' }), body = (...r) => JSON.stringify({ data: r });
  match(R.Kfin.parse(PAN, body(kr('ACME', '150', '150'))), { state: 'ALLOTTED', sharesApplied: 150, sharesAllotted: 150, applicantName: 'RAHUL SHARMA', category: 'RETAIL', registrar: 'KFINTECH' });
  match(R.Kfin.parse(PAN, body(kr('ACME', '150', '0'))), { state: 'NOT_ALLOTTED', sharesAllotted: 0 });
  match(R.Kfin.parse(PAN, body(kr('ACME', '300', '0'), kr('ACME', '150', '150'))), { state: 'ALLOTTED', sharesApplied: 450, sharesAllotted: 150 });
  assert.strictEqual(R.Kfin.parse(PAN, '{"error":"Record Not Found"}').state, 'NOT_APPLIED'); assert.strictEqual(R.Kfin.parse(PAN, '{"error":"Bad Reqeust"}', null, 400).state, 'NOT_APPLIED');
  assert.strictEqual(R.Kfin.parse(PAN, '{"data":[]}').state, 'NOT_APPLIED'); assert.strictEqual(R.Kfin.parse(PAN, '{"data":[{"Name":"NO RECORD FOUND","App_Shares":"","All_Shares":""}]}').state, 'NOT_APPLIED');
  match(R.Kfin.parse(PAN, body(kr('ACME LIMITED', '150', '0'), kr('ZETA LIMITED', '99', '99')), 'Acme Limited'), { state: 'NOT_ALLOTTED', sharesApplied: 150 });
  assert.strictEqual(R.Kfin.parse(PAN, body(kr('BETA LIMITED', '1', '1'), kr('ZETA LIMITED', '9', '9')), 'Acme Limited').state, 'NOT_APPLIED');
  assert.strictEqual(R.Kfin.parse(PAN, '{"data":[{"Name":"X","App_Shares":"10"}]}').state, 'ERROR'); assert.strictEqual(R.Kfin.parse(PAN, '{"data":[{"Name":"X","App_Shares":"10","All_Shares":""}]}').state, 'ERROR');
  for (const g of ['<html>Access Denied</html>', '', '{"error":"Internal failure"}', '{"foo":1}']) assert.strictEqual(R.Kfin.parse(PAN, g).state, 'ERROR', g);
  assert.strictEqual(R.Kfin.parse(PAN, '{"data":[{"Name":"X","App_Shares":150,"All_Shares":150}]}').state, 'ALLOTTED');
  const js = `var a=1;n.exports=JSON.parse('[{\\"clientId\\":\\"4821\\",\\"name\\":\\"ACME INDUSTRIES LIMITED\\"},{\\"clientId\\":\\"4822\\",\\"name\\":\\"BETA [SME] LTD\\"}]')`;
  const iss = R.Kfin.issuesFromBundle(js); assert.strictEqual(iss.length, 2); assert.strictEqual(iss[0].issueId, '4821'); assert.strictEqual(iss[1].issueName, 'BETA [SME] LTD');
  assert.strictEqual(R.Kfin.bundlePath('<script defer src="/static/js/main.0a2196b1.js"></script>'), '/static/js/main.0a2196b1.js');
});
t('Bigshare: statuses (CAPTCHA, WARMING, NOTFOUND), allotted, NON = 0, dropdown with commented-out retired issues', () => {
  const bs = d => JSON.stringify({ d });
  assert.strictEqual(R.Bigshare.parse(PAN, bs({ Status: 'CAPTCHA' })).state, 'NEEDS_CAPTCHA'); assert.strictEqual(R.Bigshare.parse(PAN, bs({ Status: 'WARMING' })).state, 'NOT_YET_PUBLISHED');
  assert.strictEqual(R.Bigshare.parse(PAN, bs({ Status: 'NOTFOUND' })).state, 'NOT_APPLIED'); assert.strictEqual(R.Bigshare.parse(PAN, bs({ Status: 'RATELIMIT' })).state, 'ERROR');
  match(R.Bigshare.parse(PAN, bs({ Status: 'OK', APPLICATION_NO: '9', DPID: 'IN300', Name: 'A B', APPLIED: '100', ALLOTED: '100' })), { state: 'ALLOTTED', sharesAllotted: 100, applicantName: 'A B' });
  assert.strictEqual(R.Bigshare.parse(PAN, bs({ Status: 'OK', APPLICATION_NO: '9', DPID: 'IN300', APPLIED: '100', ALLOTED: 'NON ALLOTTE' })).state, 'NOT_ALLOTTED');
  assert.strictEqual(R.Bigshare.parse(PAN, bs({ Status: 'OK', DPID: 'Please Enter Valid PAN', APPLIED: '', ALLOTED: '' })).state, 'ERROR');
  assert.strictEqual(R.Bigshare.parse(PAN, '<html>').state, 'ERROR');
  const html = '<select id="ddlCompany"><option value="0">--Select--</option><option value="1234">ACME LTD</option><!-- <option value="999">OLD CO</option> --><option value="1235">BETA &amp; CO</option></select>';
  assert.deepStrictEqual(R.Bigshare.parseIssues(html).map(i => [i.issueId, i.issueName]), [['1234', 'ACME LTD'], ['1235', 'BETA & CO']]);
});
t('Maashitla: 404 = not applied, object result, unknown shape = ERROR', () => {
  assert.strictEqual(R.Maashitla.parse(PAN, '', 404).state, 'NOT_APPLIED');
  match(R.Maashitla.parse(PAN, JSON.stringify({ company_name: 'X', pan: PAN, application_no: '1', name: 'A', shares_applied: 1200, shares_alloted: 1200 })), { state: 'ALLOTTED', sharesAllotted: 1200 });
  assert.strictEqual(R.Maashitla.parse(PAN, '{"x":1}').state, 'ERROR'); assert.strictEqual(R.Maashitla.parse(PAN, '[]').state, 'NOT_APPLIED');
  assert.deepStrictEqual(R.Maashitla.parseIssues('[{"company_id":"u1","company_name":"Acme"}]').map(i => i.issueId), ['u1']);
});
t('allotment engine: unverified endpoint never shows "no record" as final; invalid PAN; no client → registrar page', async () => {
  const save = R.CLIENTS.KFINTECH.check; R.CLIENTS.KFINTECH.check = async (i, p) => ({ pan: p, state: 'NOT_APPLIED', registrar: 'KFINTECH' });
  assert.strictEqual((await R.checkOne('KFINTECH', { issueId: '1', issueName: 'A' }, PAN)).state, 'NEEDS_CAPTCHA'); R.CLIENTS.KFINTECH.check = save;
  assert.strictEqual((await R.checkOne('MUFG', { issueId: '1', issueName: 'A' }, 'BAD')).state, 'ERROR');
  assert.strictEqual((await R.checkOne('CAMEO', { issueId: '1', issueName: 'A' }, PAN)).state, 'NEEDS_CAPTCHA');
  const out = await R.checkAll({ name: 'X', registrar: { code: 'SKYLINE', name: 'Skyline' } }, [PAN]); assert.strictEqual(out[0].state, 'NEEDS_CAPTCHA'); assert.ok(!JSON.stringify(out).includes(PAN.slice(5, 9) + 'F') || out[0].pan === PAN);
  const sm = R.CLIENTS.MUFG.list; R.CLIENTS.MUFG.list = async () => [{ registrarCode: 'MUFG', issueId: '7', issueName: 'Other Co Ltd - IPO' }];
  const nf = await R.checkAll({ name: 'Acme Industries', registrar: { code: 'MUFG', name: 'MUFG' } }, [PAN]); assert.strictEqual(nf[0].state, 'NOT_YET_PUBLISHED'); R.CLIENTS.MUFG.list = sm;
});

// ------------------------------------------------------------------ rating
const MODEL = JSON.parse(fs.readFileSync(path.join(__dirname, '../www/ipo_model.json'), 'utf8'));
const live = o => Object.assign(C.emptyDetail(), { id: 'x', name: 'X Ltd', status: 'OPEN', type: 'MAINBOARD', openDate: '2026-12-09', closeDate: '2026-12-11', priceBandHigh: 100 }, o);
t('rating (prior): GMP + day-3 subscription → score = published odds; verdict bands; why lists the evidence', () => {
  const hot = live({ gmp: 45, gmpPercent: 45, subscriptionTotal: 80, subscription: Object.assign(C.emptySubscription(), { total: 80, qib: 150, nii: 90, retail: 20 }) });
  const r = C.rate(hot, MODEL, { today: '2026-12-11' });
  assert.strictEqual(r.score, Math.round((0.98 + 0.95) / 2 * 100)); assert.strictEqual(r.verdict, 'Apply for listing gains'); assert.ok(!r.provisional); assert.ok(r.why.some(w => /GMP 45%/.test(w)) && r.why.some(w => /80×/.test(w)));
  const cold = live({ gmp: 2, gmpPercent: 2, subscriptionTotal: 3, subscription: Object.assign(C.emptySubscription(), { total: 3, qib: 0.6 }) });
  const c = C.rate(cold, MODEL, { today: '2026-12-11' }); assert.strictEqual(c.verdict, 'Avoid'); assert.ok(c.score < 50); assert.ok(c.why.some(w => /QIB book under-subscribed/.test(w)));
});
t('rating: Apply only when fundamentals pass; SME capped; nothing measured → "Too early"; listed → no score', () => {
  const good = live({ gmp: 70, gmpPercent: 70, subscriptionTotal: 120, subscription: Object.assign(C.emptySubscription(), { total: 120, qib: 200 }), ofsCr: 100, issueSizeCr: 500, kpis: { pePost: 28, debtToEquity: 0.3 }, financials: [{ period: 'FY26', revenueCr: 900, patCr: 90 }, { period: 'FY25', revenueCr: 700, patCr: 60 }] });
  assert.strictEqual(C.rate(good, MODEL, { today: '2026-12-11' }).verdict, 'Apply');
  const pureOfs = Object.assign({}, good, { ofsCr: 500 }); assert.strictEqual(C.rate(pureOfs, MODEL, { today: '2026-12-11' }).verdict, 'Apply for listing gains');
  const sme = Object.assign({}, good, { type: 'SME' }); const rs = C.rate(sme, MODEL, { today: '2026-12-11' }); assert.ok(rs.score <= 85); assert.notStrictEqual(rs.verdict, 'Apply');
  const up = live({ status: 'UPCOMING', openDate: '2026-12-20', closeDate: '2026-12-22' }); match(C.rate(up, MODEL, { today: '2026-12-11' }), { score: null, verdict: 'Too early' });
  const early = live({ status: 'UPCOMING', openDate: '2026-12-20', closeDate: '2026-12-22', gmp: 30, gmpPercent: 30 }); const re = C.rate(early, MODEL, { today: '2026-12-11' });
  assert.ok(re.provisional && re.score === 98); assert.ok(re.why[0].startsWith('Provisional'));
  assert.strictEqual(C.rate(live({ status: 'LISTED' }), MODEL).score, null);
});
t('rating (measured model): logistic scoring uses the stored weights; missing inputs are skipped, not zero', () => {
  const m = { kind: 'measured', trainedOn: 'test', logit: { b: 0, features: [{ key: 'qib', tf: 'log1p', w: 1, mu: Math.log1p(10), sd: 1 }] }, bands: [{ min: 80, max: null, label: 'Strong', verdict: 'Apply for listing gains' }, { min: 0, max: 80, label: 'Other', verdict: 'Avoid' }] };
  const hi = C.rate(live({ subscription: Object.assign(C.emptySubscription(), { qib: 200 }), subscriptionTotal: 50 }), m, { today: '2026-12-11' });
  assert.strictEqual(hi.score, Math.round(100 / (1 + Math.exp(-(Math.log1p(200) - Math.log1p(10)))))); assert.strictEqual(hi.verdict, 'Apply for listing gains');
  assert.strictEqual(C.rate(live({}), m, { today: '2026-12-11' }).verdict, 'Too early');
});

t('fundamentals: half-year stub never compared with a full year; lenders skip the D/E check (InCred capture)', () => {
  const f = C.parseChittorgarhDetail(real('chittorgarh-detail4-incred.html'), 'https://x/', NOW), d = Object.assign(C.emptyDetail(), f, { name: 'InCred Holdings Limited', status: 'OPEN' });
  const ch = C.holdChecks(C.features(d, { today: '2026-12-11' })).map(c => c.t);
  assert.ok(ch.includes('PAT growth +11% y/y'), ch.join(' | ')); assert.ok(!ch.some(t => /Debt\/equity/.test(t)));
});
// ------------------------------------------------------------------ research (walk-forward) — synthetic data only, never shown as results
const RS = require('../www/ipo-research.js');
t('research: walk-forward recovers the driver (QIB/GMP), bands monotonic, gate + verdicts only from out-of-sample evidence', () => {
  const res = RS.walkForward(RS.synthetic(400, 11));
  assert.ok(res.ok); assert.strictEqual(res.folds.length, 2); assert.ok(res.folds.every(f => f.train < 400 && f.test === 80));
  assert.ok(res.folds[0].to < res.folds[1].from, 'test folds are later in time than their training data');
  assert.ok(['qib', 'gmpPct', 'total'].includes(res.importance[0].key), 'top single input: ' + res.importance[0].key);
  const [s, m, w] = res.bands; assert.ok(s.hit > m.hit || m.n === 0); assert.ok(m.hit > w.hit || m.n === 0); assert.ok(s.avgListing > res.baseline.avgListing);
  assert.strictEqual(s.verdict, 'Apply for listing gains'); assert.strictEqual(w.verdict, 'Avoid'); assert.ok(res.gate.pass);
  assert.ok(!res.model.allowApply, 'synthetic 1-month returns fade → no hold verdict');
  const txt = RS.report(res); assert.ok(/Walk-forward folds/.test(txt) && /Gate: PASS/.test(txt));
});
t('research: noise-only data fails the gate (no "Apply" without evidence); too few rows → no model', () => {
  const rows = RS.synthetic(300, 5).map((r, i) => Object.assign({}, r, { gain: ((i * 7919) % 41) - 18 }));
  const res = RS.walkForward(rows); assert.ok(res.ok); assert.ok(!res.gate.pass); assert.ok(res.bands.every(b => b.verdict === 'Avoid' || b.n < 12 || b.hit >= 0.8));
  const small = RS.walkForward(RS.synthetic(30)); assert.ok(!small.ok && /need/.test(small.msg));
});
t('research: makeRow builds decision-point inputs from history + NSE detail + Yahoo bars + phone GMP log', () => {
  const t0 = Date.UTC(2025, 0, 7, 3, 45) / 1000, bars = { t: Array.from({ length: 23 }, (_, i) => t0 + i * 86400), o: Array(23).fill(250), c: Array.from({ length: 23 }, (_, i) => 260 + i) };
  const h = { id: 'indo', name: 'Indo Farm', type: 'MAINBOARD', issuePrice: 215, openDate: '2024-12-31', closeDate: '2025-01-02', listingDate: '2025-01-07', subscriptionTotal: null };
  const snap = { close: '2025-01-02', days: [{ d: '2024-12-30', gmpPct: 20 }, { d: '2025-01-01', gmpPct: 28 }, { d: '2025-01-02', gmpPct: 30, total: 200 }] };
  const row = RS.makeRow(h, { sub: { qib: 242, nii: 500, retail: 104, total: 227 }, issueSizeCr: 260, ofsCr: 76 }, bars, snap, null, null);
  match(row, { qib: 242, total: 227, gmpPct: 30, gmpTrend: 10, sizeCr: 260, ofsPct: 29.23, gain: 16.28, closeGain: 20.93, ret1m: 30.7 });
  assert.strictEqual(RS.makeRow(Object.assign({}, h, { issuePrice: null }), null, null, null), null);
});
t('research collect(): resumable, cached, rows from stub NSE + Yahoo (no network)', async () => {
  const docs = {}, cache = { get: async (n, d) => n in docs ? JSON.parse(JSON.stringify(docs[n])) : d, put: async (n, v) => { docs[n] = JSON.parse(JSON.stringify(v)); } };
  const past = [{ symbol: 'AAA', companyName: 'Aaa Ltd', securityType: 'Equity', ipoStartDate: '01-Mar-2024', ipoEndDate: '05-Mar-2024', listingDate: '08-Mar-2024', issuePrice: '100' }, { symbol: 'BBB', companyName: 'Bbb Ltd', securityType: 'Equity', ipoStartDate: '01-Apr-2024', ipoEndDate: '03-Apr-2024', listingDate: '08-Apr-2024', issuePrice: '50' }];
  let calls = 0; const net = { getJson: async u => { calls++; if (/public-past-issues/.test(u)) return past; if (/ipo-detail/.test(u)) return { activeCat: { dataList: [{ srNo: '1', category: 'Qualified Institutional Buyers (QIBs)', noOfShareOffered: '100', noOfsharesBid: '5000', noOfTotalMeant: '50' }, { srNo: '', category: 'Total', noOfShareOffered: '300', noOfsharesBid: '6000', noOfTotalMeant: '20' }] } }; throw new Error('404'); },
    yahooBars: async sym => { if (/^\^/.test(sym)) return null; const ld = sym.startsWith('AAA') ? '2024-03-08' : '2024-04-08', t0 = Date.parse(ld + 'T03:45:00Z') / 1000; return { t: Array.from({ length: 30 }, (_, i) => t0 + i * 86400), o: Array(30).fill(sym.startsWith('AAA') ? 130 : 45), h: [], l: [], c: Array(30).fill(sym.startsWith('AAA') ? 140 : 44), v: [] }; } };
  const col = await RS.collect(net, cache, {}); assert.strictEqual(col.rows.length, 2); match(col.rows[0], { qib: 50, total: 20, gain: 30 }); match(col.rows[1], { gain: -10 });
  const n0 = calls; await RS.collect(net, cache, {}); assert.strictEqual(calls - n0, 0, 'second run uses the cache');
});

// ------------------------------------------------------------------ data layer end-to-end on captured pages (stub network, no LDB)
t('Ipo.refresh(): NSE + GMP + chittorgarh + subscription → merged, rated, snapshot, alerts; one failing source keeps the rest', async () => {
  const mem = {}; global.store = { get: (k, d) => k in mem ? JSON.parse(mem[k]) : d, set: (k, v) => { mem[k] = JSON.stringify(v); } };
  const added = []; global.Alerts = { add: a => added.push(a), flush: () => {} };
  global.fetch = async u => ({ ok: true, json: async () => MODEL, text: async () => JSON.stringify(MODEL) });
  const urls = []; const page = { 'all-upcoming-issues': real('nse-upcoming.json'), 'ipo-current-issue': real('nse-current.json'), 'ipo-detail?symbol=INCRDFIN': real('nse-detail.json'), 'gmpwala.in': real('gmp-gmpwala.html'), 'ipomaster.net': real('gmp-ipomaster.html'), 'ipo_dashboard': real('chittorgarh-dashboard.html') };
  global.Local = { net: { nseFile: async u => { urls.push(u); const k = Object.keys(page).find(k => u.includes(k)); if (!k) return null; return page[k]; }, get: async u => { urls.push(u); const k = Object.keys(page).find(k => u.includes(k)); return k ? { status: 200, text: page[k] } : { status: 404, text: '' }; }, yahoo: async () => null } };
  const RealDate = Date, FIXED = NOW.getTime(); global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [FIXED])); } static now() { return FIXED; } };
  let msg; try { delete require.cache[require.resolve('../www/ipo.js')]; require('../www/ipo.js'); global.Ipo._test.noThrottle(); msg = await global.Ipo.refresh({ full: true }); } finally { global.Date = RealDate; }
  const I = global.Ipo; assert.ok(/IPOs/.test(msg), msg);
  const L = I.list(); assert.ok(L.length >= 7, 'merged ' + L.length);
  const inc = L.find(d => d.symbol === 'INCRDFIN'); assert.ok(inc, 'InCred present'); assert.strictEqual(inc.registrar.code, 'MUFG'); assert.ok(inc.subscription.categories.length >= 4); assert.ok(inc.rating && inc.rating.verdict);
  assert.ok(L.every(d => d.rating), 'every IPO rated'); assert.ok(I.health().nse.lastOk && I.health().gmpwala.lastOk);
  const snap = JSON.parse(mem['ipo_doc_ipo_gmp_history']); assert.ok(Object.keys(snap.ipos).length >= 1);
  assert.ok(urls.every(u => !/github/.test(u)), 'no GitHub at runtime');
});

module.exports = { t, Q, C, NOW, T, real, realJson, match, near };
if (require.main === module) {
  (async () => {
    for (const [name, fn] of Q) { try { await fn(); pass++; console.log('ok   ', name); } catch (e) { fail++; console.log('FAIL ', name, '\n     ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e); } }
    console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
  })();
}
