/* IPO screens (agent D): vIpo() list with segments Open · Upcoming · Allotment · Listed · History, vIpoDetail() page,
   allotment sheet + PAN manager, research/model sheet, Home card (ipoCardHTML / bindIpoCard). Data: www/ipo.js (Ipo),
   logic: www/ipo-core.js (IpoCore), allotment: www/ipo-reg.js (IpoReg). Router keys: ipo → vIpo, ipod → vIpoDetail. */
(function () {
  'use strict';
  const C = window.IpoCore;
  const e = s => (window.esc ? esc(s) : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const $1 = s => document.querySelector(s);
  const UI = Object.assign({ seg: 'OPEN', type: 'ALL', sort: 'SCORE', q: '', year: 'ALL', hsort: 'DATE', htype: 'MAINBOARD' }, (window.store && store.get('ipo_ui', {})) || {});
  const saveUI = () => window.store && store.set('ipo_ui', UI);
  const DASH = '—';
  const num = (x, d = 2) => x == null || !isFinite(x) ? DASH : (+x).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: d });
  const inr = (x, d = 2) => x == null || !isFinite(x) ? DASH : '₹' + num(x, d);
  const cr = x => x == null || !isFinite(x) ? DASH : '₹' + num(x, x >= 100 ? 0 : 2) + ' Cr';
  const times = x => x == null || !isFinite(x) ? DASH : num(x, x >= 100 ? 0 : 2) + '×';
  const sgn = (x, d = 2) => x == null || !isFinite(x) ? DASH : `<span class="${x >= 0 ? 'up' : 'dn'}">${x >= 0 ? '+' : ''}${num(x, d)}%</span>`;
  const band = d => d.priceBandHigh == null ? DASH : d.priceBandLow != null && d.priceBandLow !== d.priceBandHigh ? `₹${num(d.priceBandLow)}–${num(d.priceBandHigh)}` : inr(d.priceBandHigh);
  const today = () => C.istDate();
  const ago = t => { if (!t) return 'never'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
  const initials = n => String(n || '?').replace(/\b(limited|ltd|india|the)\b/gi, '').trim().split(/\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase() || '?';
  const hue = n => { let h = 0; for (const c of String(n)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const logo = (d, big) => `<div class="ip-logo${big ? ' big' : ''}" style="--h:${hue(d.name)}"><span>${e(initials(d.name))}</span>${d.logoUrl ? `<img src="${e(d.logoUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}</div>`;
  const verdictCls = v => /^Apply$/.test(v) ? 'ap' : /listing/.test(v || '') ? 'lg' : v === 'Avoid' ? 'av' : 'nn';
  const badge = r => !r || r.score == null ? `<div class="ip-sc nn"><b>${DASH}</b><small>${e(r && r.verdict || 'Too early')}</small></div>` : `<div class="ip-sc ${verdictCls(r.verdict)}"><b>${r.score}</b><small>${e(r.verdict === 'Apply for listing gains' ? 'Listing gains' : r.verdict)}${r.provisional ? '*' : ''}</small></div>`;
  function countdown(d) {
    const t = today(), dd = iso => iso ? C.daysBetween(t, iso) : null;
    if (d.status === 'UPCOMING' && d.openDate) { const n = dd(d.openDate); return n <= 0 ? 'Opens today' : n === 1 ? 'Opens tomorrow' : `Opens in ${n} days`; }
    if (d.status === 'OPEN' && d.closeDate) { const n = dd(d.closeDate); return n <= 0 ? 'Closes today 5 PM' : n === 1 ? 'Closes tomorrow' : `Closes in ${n} days`; }
    if ((d.status === 'CLOSED' || d.status === 'ALLOTTED') && d.listingDate) { const n = dd(d.listingDate); if (d.allotmentDate && dd(d.allotmentDate) > 0) return `Allotment ${C.dateShort(d.allotmentDate)}`; return n <= 0 ? 'Lists today' : n === 1 ? 'Lists tomorrow' : `Lists in ${n} days`; }
    return C.keyDateLine(d, t);
  }
  const typeChip = d => `<span class="ip-chip ${d.type === 'SME' ? 'sme' : ''}">${d.type === 'SME' ? 'SME' : 'Mainboard'}</span>`;

  // ======================================================================================= list
  function tileHTML(d) {
    const r = d.rating || {}, listed = d.status === 'LISTED', cg = C.currentGainPercent(d);
    const cells = listed
      ? [['Issue', inr(d.priceBandHigh)], ['Listed at', d.listingPrice != null ? `${inr(d.listingPrice)} ${sgn(d.listingGainPercent, 1)}` : DASH], ['Now', d.currentPrice != null ? `${inr(d.currentPrice)} ${sgn(cg, 1)}` : DASH], ['Subscribed', times(d.subscriptionTotal)]]
      : [['Price band', band(d)], ['GMP', d.gmp != null ? `${inr(d.gmp)} <span class="${d.gmp >= 0 ? 'up' : 'dn'}">(${num(d.gmpPercent, 1)}%)</span>` : DASH], ['Est. listing', inr(d.estListingPrice)], ['Subscribed', times(d.subscriptionTotal)]];
    return `<div class="ip-tile" data-ipo="${e(d.id)}">
      <div class="ip-t1">${logo(d)}<div class="ip-nm"><div class="ip-n">${e(d.name)}${Ipo.watch(d.id) ? ' <span class="ip-star">★</span>' : ''}</div><div class="ip-s">${typeChip(d)}<span class="ip-when">${e(countdown(d) || C.statusLabel(d.status))}</span>${d.lotSize ? `<span class="mu">Lot ${num(d.lotSize, 0)}</span>` : ''}</div></div>${listed ? '' : badge(r)}</div>
      <div class="ip-grid">${cells.map(c => `<div><i>${c[0]}</i><b>${c[1]}</b></div>`).join('')}</div></div>`;
  }
  function rowsFor(seg) {
    let L = Ipo.list().filter(d => C.TABS[seg](d.status));
    if (seg === 'LISTED') L = L.filter(d => !d.listingDate || d.listingDate >= C.addDays(today(), -35));
    if (UI.type !== 'ALL') L = L.filter(d => d.type === UI.type);
    if (UI.q) L = L.filter(d => C.matchesQuery(d, UI.q));
    L = C.sortFor(seg, L);
    const sort = seg === 'LISTED' && UI.sort === 'SCORE' ? 'DATE' : UI.sort;
    if (sort === 'SCORE') L = C.homeSort(L, 'SCORE', today()); else if (sort === 'GMP') L = C.homeSort(L, 'GMP', today()); else if (sort === 'SUBS') L = C.homeSort(L, 'SUBS', today()); else if (sort === 'SIZE') L = C.homeSort(L, 'SIZE', today()); else if (sort === 'GAIN') L = [...L].sort((a, b) => (b.listingGainPercent == null ? -1e9 : b.listingGainPercent) - (a.listingGainPercent == null ? -1e9 : a.listingGainPercent));
    return L;
  }
  function summaryHTML() {
    const c = C.summaryCounts(Ipo.list(), today());
    return `<div class="ip-sum">${[['OPEN_NOW', 'Open now', 'OPEN'], ['CLOSING_TODAY', 'Closing today', 'OPEN'], ['ALLOTMENT_TODAY', 'Allotment today', 'ALLOTMENT'], ['LISTING_TODAY', 'Listing today', 'ALLOTMENT']].map(x => `<button data-sumseg="${x[2]}"><b>${c[x[0]]}</b><i>${x[1]}</i></button>`).join('')}</div>`;
  }
  function healthLine() {
    const H = Ipo.health(), bad = Object.entries(H).filter(([, h]) => h.err && (!h.lastOk || h.errAt > h.lastOk)).map(([k]) => k);
    return bad.length ? `<div class="ip-warn">Couldn't refresh: ${e(bad.join(', '))}. Showing the last good data.</div>` : '';
  }
  window.vIpo = function vIpo() {
    const v = $1('#view'), SEG = [['OPEN', 'Open'], ['UPCOMING', 'Upcoming'], ['ALLOTMENT', 'Allotment'], ['LISTED', 'Listed'], ['HISTORY', 'History']];
    v.innerHTML = `<div class="dh"><button class="back" id="back">←</button><div class="t"><div class="s">IPOs</div><div class="f" id="ipUpd">${Ipo.running() ? '<span class="spin"></span> Refreshing…' : 'Updated ' + ago(Ipo.updatedAt())}</div></div><button class="btn sm g" id="ipMenu" title="Model &amp; settings">⋯</button><button class="btn sm" id="ipRef">↻</button></div>
      <div id="ipSum">${summaryHTML()}</div>
      <div class="seg ip-seg" id="ipSeg">${SEG.map(x => `<button data-seg="${x[0]}" class="${UI.seg === x[0] ? 'on' : ''}">${x[1]}</button>`).join('')}</div>
      <div id="ipBody"></div>`;
    $1('#back').onclick = back;
    $1('#ipRef').onclick = () => refreshNow();
    $1('#ipMenu').onclick = openMenu;
    v.querySelectorAll('[data-seg]').forEach(b => b.onclick = () => { UI.seg = b.dataset.seg; saveUI(); v.querySelectorAll('[data-seg]').forEach(x => x.classList.toggle('on', x === b)); drawBody(); });
    bindSum(); drawBody();
    Ipo.load().then(() => { if (S.tab === 'ipo') { $1('#ipSum').innerHTML = summaryHTML(); bindSum(); drawBody(); } if (!Ipo.updatedAt() || Date.now() - Ipo.updatedAt() > 10 * 60e3) refreshNow(true); });
  };
  function bindSum() { document.querySelectorAll('[data-sumseg]').forEach(b => b.onclick = () => { UI.seg = b.dataset.sumseg; saveUI(); document.querySelectorAll('[data-seg]').forEach(x => x.classList.toggle('on', x.dataset.seg === UI.seg)); drawBody(); }); }
  function refreshNow(quiet) {
    if (Ipo.running()) return; const u = $1('#ipUpd'); if (u) u.innerHTML = '<span class="spin"></span> Refreshing…';
    Ipo.refresh({ full: !quiet, onProgress: (f, t) => { const x = $1('#ipUpd'); if (x && S.tab === 'ipo') x.innerHTML = `<span class="spin"></span> ${e(t || '')}`; } })
      .then(msg => { if (!quiet && window.toast) toast(msg); }).catch(er => window.toast && toast('IPO refresh failed: ' + er.message))
      .finally(() => { const x = $1('#ipUpd'); if (x) x.textContent = 'Updated ' + ago(Ipo.updatedAt()); });
  }
  function drawBody() {
    const b = $1('#ipBody'); if (!b) return;
    if (UI.seg === 'HISTORY') return drawHistory(b);
    const SORTS = UI.seg === 'LISTED' ? [['DATE', 'Latest'], ['GAIN', 'Listing gain'], ['SUBS', 'Subscription']] : [['SCORE', 'Score'], ['DATE', UI.seg === 'OPEN' ? 'Closing soon' : UI.seg === 'UPCOMING' ? 'Opening soon' : 'Date'], ['GMP', 'GMP %'], ['SUBS', 'Subscription'], ['SIZE', 'Size']];
    if (!SORTS.some(s => s[0] === UI.sort)) UI.sort = SORTS[0][0];
    const L = rowsFor(UI.seg), M = Ipo.model();
    b.innerHTML = `<div class="search ip-q"><input id="ipQ" placeholder="Search IPO name or symbol" value="${e(UI.q)}" autocomplete="off"></div>
      <div class="chips ip-chips">${[['ALL', 'All'], ['MAINBOARD', 'Mainboard'], ['SME', 'SME']].map(x => `<button data-ty="${x[0]}" class="${UI.type === x[0] ? 'on' : ''}">${x[1]}</button>`).join('')}<span class="ip-sep"></span>${SORTS.map(x => `<button data-so="${x[0]}" class="${UI.sort === x[0] ? 'on' : ''}">${x[1]}</button>`).join('')}</div>
      ${healthLine()}
      ${L.length ? L.map(tileHTML).join('') : `<div class="empty">${Ipo.updatedAt() ? `No ${UI.type === 'ALL' ? '' : UI.type === 'SME' ? 'SME ' : 'mainboard '}IPOs ${({ OPEN: 'open right now', UPCOMING: 'announced yet', ALLOTMENT: 'awaiting allotment or listing', LISTED: 'listed in the last 5 weeks' })[UI.seg]}.` : '<span class="spin"></span> Fetching IPOs from NSE, chittorgarh and the GMP sites…'}</div>`}
      ${UI.seg !== 'LISTED' && L.length ? `<p class="note ip-foot">Score = ${M && M.kind === 'measured' ? `walk-forward model on ${e(M.trainedOn)} (out-of-sample odds in each IPO)` : 'published odds for IPOs with the same GMP and subscription (not yet measured by this phone)'}. * provisional until day 3. GMP is unofficial grey-market talk, not a price. Tap ⋯ for the evidence.</p>` : ''}
      <h3 class="ip-h3">IPO news</h3><div id="ipNews"><div class="empty"><span class="spin"></span></div></div>`;
    const q = $1('#ipQ'); let tm; q.oninput = () => { clearTimeout(tm); tm = setTimeout(() => { UI.q = q.value; saveUI(); const pos = q.selectionStart; drawBody(); const n = $1('#ipQ'); n.focus(); try { n.setSelectionRange(pos, pos); } catch (er) {} }, 250); };
    b.querySelectorAll('[data-ty]').forEach(x => x.onclick = () => { UI.type = x.dataset.ty; saveUI(); drawBody(); });
    b.querySelectorAll('[data-so]').forEach(x => x.onclick = () => { UI.sort = x.dataset.so; saveUI(); drawBody(); });
    b.querySelectorAll('[data-ipo]').forEach(x => x.onclick = () => openIpo(x.dataset.ipo));
    Ipo.marketNews().then(items => { const n = $1('#ipNews'); if (n) n.innerHTML = newsHTMLi(items.slice(0, 8)); bindLinks(n); });
  }
  async function drawHistory(b) {
    b.innerHTML = '<div class="empty"><span class="spin"></span> Loading history…</div>';
    const H = await Ipo.history(); if (UI.seg !== 'HISTORY' || !$1('#ipBody')) return;
    let all = (H.ipos || []).filter(h => h.listingDate && h.listingDate <= today());
    const years = [...new Set(all.map(h => (h.listingDate || '').slice(0, 4)))].filter(Boolean).sort().reverse();
    let L = all.filter(h => UI.htype === 'ALL' || h.type === UI.htype); if (UI.year !== 'ALL') L = L.filter(h => (h.listingDate || '').startsWith(UI.year));
    if (UI.q) L = L.filter(h => C.matchesQuery(h, UI.q)); L = C.historySort(L, UI.hsort);
    const s = C.historyStats(L);
    b.innerHTML = `<div class="search ip-q"><input id="ipQ" placeholder="Search past IPOs" value="${e(UI.q)}" autocomplete="off"></div>
      <div class="chips ip-chips">${[['MAINBOARD', 'Mainboard'], ['SME', 'SME'], ['ALL', 'All']].map(x => `<button data-hty="${x[0]}" class="${UI.htype === x[0] ? 'on' : ''}">${x[1]}</button>`).join('')}<span class="ip-sep"></span>${['ALL', ...years.slice(0, 7)].map(y => `<button data-yr="${y}" class="${UI.year === y ? 'on' : ''}">${y === 'ALL' ? 'All years' : y}</button>`).join('')}</div>
      <div class="chips ip-chips">${[['DATE', 'Latest'], ['GAIN', 'Listing gain'], ['NOW', 'Gain now'], ['SUBS', 'Subscription'], ['SIZE', 'Size']].map(x => `<button data-hs="${x[0]}" class="${UI.hsort === x[0] ? 'on' : ''}">${x[1]}</button>`).join('')}</div>
      <div class="card ip-stats"><div><i>IPOs</i><b>${s.count}</b></div><div><i>Avg listing</i><b>${sgn(s.averageGain, 1)}</b></div><div><i>Median</i><b>${sgn(s.medianGain, 1)}</b></div><div><i>Listed up</i><b>${s.positivePercent == null ? DASH : Math.round(s.positivePercent) + '%'}</b></div></div>
      ${L.length ? `<div class="card ip-hist">${L.slice(0, 250).map(h => `<div class="ip-hr" ${Ipo.byId(h.id) ? `data-ipo="${e(h.id)}"` : ''}><div class="ip-hn"><b>${e(h.name)}</b><span class="mu">${C.dateShort(h.listingDate)} ${(h.listingDate || '').slice(0, 4)} · ${h.type === 'SME' ? 'SME' : 'Main'}${h.subscriptionTotal != null ? ' · ' + times(h.subscriptionTotal) : ''}${h.issueSizeCr != null ? ' · ' + cr(h.issueSizeCr) : ''}</span></div><div class="ip-hv"><div>${h.listingGainPercent != null ? sgn(h.listingGainPercent, 1) : '<span class="mu">' + inr(h.issuePrice) + '</span>'}</div><div class="mu">${h.currentGainPercent != null ? 'now ' + sgn(h.currentGainPercent, 0) : ''}</div></div></div>`).join('')}</div>${L.length > 250 ? `<p class="note">Showing 250 of ${L.length}. Narrow with a year or search.</p>` : ''}`
        : `<div class="empty">${all.length ? 'No past IPOs match.' : 'History builds on the phone: the NSE list of every past issue is fetched overnight (or tap ⋯ → Update history now).'}</div>`}
      <p class="note">Listing gain = listing-day open vs issue price. Sources: NSE past issues, chittorgarh performance tracker (this year), Yahoo prices. BSE-only past listings are incomplete.</p>`;
    const q = $1('#ipQ'); let tm; q.oninput = () => { clearTimeout(tm); tm = setTimeout(() => { UI.q = q.value; saveUI(); drawHistory(b).then(() => { const n = $1('#ipQ'); n && n.focus(); }); }, 300); };
    b.querySelectorAll('[data-hty]').forEach(x => x.onclick = () => { UI.htype = x.dataset.hty; saveUI(); drawHistory(b); });
    b.querySelectorAll('[data-yr]').forEach(x => x.onclick = () => { UI.year = x.dataset.yr; saveUI(); drawHistory(b); });
    b.querySelectorAll('[data-hs]').forEach(x => x.onclick = () => { UI.hsort = x.dataset.hs; saveUI(); drawHistory(b); });
    b.querySelectorAll('[data-ipo]').forEach(x => x.onclick = () => openIpo(x.dataset.ipo));
  }
  function newsHTMLi(items) {
    if (!items || !items.length) return '<div class="empty">No news found.</div>';
    return `<div class="card ip-news">${items.map(n => `<a class="ip-nw" ${n.link ? `href="${e(n.link)}" data-ext="1"` : ''}><b>${e(n.title)}</b><span class="mu">${e(n.src || '')}${n.t ? ' · ' + ago(n.t) : ''}</span></a>`).join('')}</div>`;
  }
  function bindLinks(el) { if (!el) return; el.querySelectorAll('[data-ext]').forEach(a => a.onclick = ev => { ev.preventDefault(); try { window.open(a.getAttribute('href'), '_blank'); } catch (er) { location.href = a.getAttribute('href'); } }); }

  // ======================================================================================= detail
  window.openIpo = id => { S.ipoId = id; go('ipod'); };
  window.vIpoDetail = function vIpoDetail() {
    const v = $1('#view'), d = Ipo.byId(S.ipoId);
    if (!d) { v.innerHTML = `<div class="dh"><button class="back" id="back">←</button><div class="t"><div class="s">IPO</div></div></div><div class="empty"><span class="spin"></span> Loading…</div>`; $1('#back').onclick = back; Ipo.load().then(() => { if (S.tab === 'ipod' && Ipo.byId(S.ipoId)) vIpoDetail(); else if (S.tab === 'ipod') $1('#view .empty').textContent = 'This IPO is no longer in the live list (older than 60 days). See History.'; }); return; }
    const r = d.rating || {}, s = d.subscription || {}, listed = d.status === 'LISTED', M = Ipo.model() || {};
    v.innerHTML = `<div class="dh"><button class="back" id="back">←</button><div class="t"><div class="s">${e(d.name)}</div><div class="f">${d.symbol ? e(d.symbol) + ' · ' : ''}${d.type === 'SME' ? 'SME' : 'Mainboard'} · ${e(C.statusLabel(d.status))}</div></div><button class="btn sm g" id="ipW">${Ipo.watch(d.id) ? '★' : '☆'}</button></div>
      <div class="card ip-hero">${logo(d, true)}<div class="ip-hk">
        ${listed ? `<div><i>Issue price</i><b>${inr(d.priceBandHigh)}</b></div><div><i>Listing open</i><b>${inr(d.listingPrice)} ${sgn(d.listingGainPercent, 1)}</b></div><div><i>Listing close</i><b>${inr(d.listingClose)}</b></div><div><i>Now</i><b>${inr(d.currentPrice)} ${sgn(C.currentGainPercent(d), 1)}</b></div>`
        : `<div><i>Price band</i><b>${band(d)}</b></div><div><i>GMP <span class="ip-unoff">unofficial</span></i><b>${d.gmp != null ? `${inr(d.gmp)} <span class="${d.gmp >= 0 ? 'up' : 'dn'}">${num(d.gmpPercent, 1)}%</span>` : DASH}</b></div><div><i>Est. listing</i><b>${inr(d.estListingPrice)}</b></div><div><i>Subscribed</i><b>${times(d.subscriptionTotal)}</b></div>`}
        </div><div class="ip-when big">${e(countdown(d) || '')}</div>
        ${d.gmp != null && !listed ? `<div class="note">GMP ${C.quoteRange(d) ? 'range ' + e(C.quoteRange(d)) + ' · ' : ''}${d.gmpSource ? 'from ' + e(d.gmpSource) : ''}${d.gmpUpdatedAt ? ' · ' + ago(Date.parse(d.gmpUpdatedAt)) : ''}${C.profitPerLot(d) != null ? ` · ≈ ${inr(C.profitPerLot(d), 0)} per lot if it lists at GMP` : ''}</div>` : ''}</div>
      ${listed ? '' : ratingHTML(d, r, M)}
      <div class="ip-actions"><button class="btn" id="ipAllot">🎟️ Check allotment</button><button class="btn g" id="ipApplied">${Ipo.applied(d.id) ? '✓ Applied' : 'Mark as applied'}</button></div>
      ${timelineHTML(d)}
      ${subsHTML(d, s)}
      ${gmpHTML(d)}
      ${lotsHTML(d)}
      ${issueHTML(d)}
      ${finHTML(d)}
      ${d.about ? `<h3 class="ip-h3">About</h3><div class="card"><p class="ip-about">${e(d.about).replace(/\n\n/g, '</p><p class="ip-about">')}</p>${d.objectsOfIssue && d.objectsOfIssue.length ? `<div class="ip-sub">Objects of the issue</div><ul class="ip-ul">${d.objectsOfIssue.slice(0, 8).map(x => `<li>${e(x)}</li>`).join('')}</ul>` : ''}</div>` : ''}
      ${docsHTML(d)}
      <h3 class="ip-h3">News</h3><div id="ipdNews"><div class="empty"><span class="spin"></span></div></div>
      <p class="note">Data: ${e([...new Set((d.sources || []).map(x => x.source))].join(', ') || DASH)}. Nothing here is investment advice; the app never places orders.</p>`;
    $1('#back').onclick = back;
    $1('#ipW').onclick = () => { const on = Ipo.toggleWatch(d.id); $1('#ipW').textContent = on ? '★' : '☆'; window.toast && toast(on ? 'Watching — you get open / last-day / allotment / listing alerts' : 'Removed from watch'); };
    $1('#ipApplied').onclick = () => { const on = Ipo.toggleApplied(d.id); $1('#ipApplied').textContent = on ? '✓ Applied' : 'Mark as applied'; window.toast && toast(on ? 'Marked as applied: UPI-mandate reminder on the close day + allotment alerts' : 'Unmarked'); };
    $1('#ipAllot').onclick = () => allotSheet(d);
    const calc = $1('#ipLots'); if (calc) calc.oninput = () => drawCalc(d);
    drawCalc(d); bindLinks(v);
    Ipo.newsFor(d).then(items => { const n = $1('#ipdNews'); if (n && S.tab === 'ipod' && S.ipoId === d.id) { n.innerHTML = newsHTMLi(items); bindLinks(n); } });
  };
  function ratingHTML(d, r, M) {
    const b = r.band, basis = r.basis === 'measured' ? `Measured: walk-forward model on ${e(M.trainedOn || 'phone data')}` : 'Prior: published odds (300+ IPOs since 2021) — not yet measured on this phone';
    const meaning = { 'Apply': 'Strong listing odds and the fundamentals checklist passes — OK to hold after listing.', 'Apply for listing gains': 'Strong listing odds; past IPOs like this tended to fade in the month after listing — plan to sell on listing day.', 'Avoid': 'Odds are close to a coin-flip or worse for a listing gain.', 'Too early': 'No GMP or subscription yet. The score appears once there is something measured to go on.' }[r.verdict] || '';
    return `<div class="card ip-rate ${verdictCls(r.verdict)}"><div class="ip-r1">${badge(r)}<div><div class="ip-v">${e(r.verdict || DASH)}${r.provisional ? ' <span class="ip-prov">provisional</span>' : ''}</div><div class="note">${e(meaning)}</div></div></div>
      ${b ? `<div class="ip-odds"><b>${e(b.label)} band (${b.min}${b.max != null ? '–' + (b.max - 1) : '+'})</b> · ${e(b.odds || '')}</div>` : ''}
      ${M.baseline ? `<div class="note">For comparison — ${e(M.baseline.note || '')}</div>` : ''}
      ${r.why && r.why.length ? `<div class="ip-sub">Why</div><ul class="ip-ul">${r.why.map(w => `<li>${e(w)}</li>`).join('')}</ul>` : ''}
      ${r.checks && r.checks.length ? `<div class="ip-sub">Fundamentals checklist (decides Apply vs listing gains)</div><div class="ip-checks">${r.checks.map(c => `<span class="${c.ok ? 'ok' : 'no'}">${c.ok ? '✓' : '✗'} ${e(c.t)}</span>`).join('')}</div>` : ''}
      ${d.type === 'SME' ? '<div class="ip-warn">SME risk: tiny float, big minimum application (2 lots for individuals), operator-driven grey market, thin trading after listing. Score capped.</div>' : ''}
      <div class="note ip-basis">${basis}. GMP is unofficial grey-market talk — SEBI asked regulated entities to stop publishing it (Dec 2026).</div></div>`;
  }
  function timelineHTML(d) {
    const t = today(), steps = [['Anchor', d.anchor && d.anchor.date], ['Opens', d.openDate], ['Closes', d.closeDate], ['Allotment', d.allotmentDate], ['Refunds', d.refundDate], ['Shares to demat', d.creditDate], ['Listing', d.listingDate]].filter(x => x[1] || ['Opens', 'Closes', 'Allotment', 'Listing'].includes(x[0]));
    return `<h3 class="ip-h3">Timeline</h3><div class="card ip-tl">${steps.map(x => `<div class="ip-st ${x[1] && x[1] < t ? 'done' : x[1] === t ? 'now' : ''}"><i></i><span>${x[0]}</span><b>${x[1] ? C.dateShort(x[1]) + ' ' + x[1].slice(0, 4) : DASH}</b></div>`).join('')}<div class="note">UPI mandate: approve by 5 PM IST on the close day.</div></div>`;
  }
  const CAT_LABEL = { ANCHOR: 'Anchor', QIB_EX_ANCHOR: 'QIB (ex-anchor)', QIB: 'QIB', NII: 'NII / HNI', BNII: 'bNII (> ₹10 L)', SNII: 'sNII (₹2–10 L)', RETAIL: 'Retail', EMPLOYEE: 'Employee', SHAREHOLDER: 'Shareholder', POLICYHOLDER: 'Policyholder', TOTAL: 'Total' };
  const CAT_ORDER = ['ANCHOR', 'QIB_EX_ANCHOR', 'QIB', 'NII', 'BNII', 'SNII', 'RETAIL', 'EMPLOYEE', 'SHAREHOLDER', 'POLICYHOLDER', 'TOTAL'];
  function subsHTML(d, s) {
    let cats = (s.categories || []).filter(c => c.times != null || c.sharesOffered != null || c.sharesBid != null || c.applications != null);
    if (cats.some(c => c.category === 'QIB_EX_ANCHOR')) cats = cats.filter(c => c.category !== 'QIB');
    for (const [k, code] of [['qib', 'QIB'], ['nii', 'NII'], ['retail', 'RETAIL'], ['total', 'TOTAL']]) if (s[k] != null && !cats.some(c => c.category === code || (code === 'QIB' && c.category === 'QIB_EX_ANCHOR'))) cats.push({ category: code, times: s[k] });
    if (!cats.length && d.subscriptionTotal != null) cats.push({ category: 'TOTAL', times: d.subscriptionTotal });
    cats.sort((a, b) => CAT_ORDER.indexOf(a.category) - CAT_ORDER.indexOf(b.category));
    const maxT = Math.max(1, ...cats.filter(c => c.category !== 'ANCHOR').map(c => c.times || 0));
    const days = (s.byDay || []).filter(x => x.total != null || x.qib != null);
    const er = C.allotRetail(s, d.lotSize, d.lots), eh = C.allotSHni(s, d.lotSize, d.lots);
    if (!cats.length && !days.length) return d.status === 'UPCOMING' ? '' : `<h3 class="ip-h3">Subscription</h3><div class="card"><div class="empty" style="padding:10px">No subscription figures yet.</div></div>`;
    return `<h3 class="ip-h3">Subscription <span class="mu ip-small">${s.updatedAt ? 'as of ' + new Date(s.updatedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : ''}${s.source ? ' · ' + ({ COMBINED: 'NSE+BSE', NSE: 'NSE', BSE: 'BSE', AGGREGATOR: 'chittorgarh' })[s.source] : ''}</span></h3>
      <div class="card ip-subs">${cats.map(c => `<div class="ip-sr ${c.category === 'TOTAL' ? 'tot' : ''}"><span>${CAT_LABEL[c.category] || c.category}</span><div class="ip-bar"><i style="width:${c.category === 'ANCHOR' ? 0 : Math.min(100, (Math.log1p(c.times || 0) / Math.log1p(maxT)) * 100)}%"></i></div><b>${times(c.times)}</b></div>${c.sharesOffered != null || c.applications != null ? `<div class="ip-sx">${c.sharesOffered != null ? 'offered ' + num(c.sharesOffered, 0) : ''}${c.sharesBid != null ? ' · bid ' + num(c.sharesBid, 0) : ''}${c.applications != null ? ' · ' + num(c.applications, 0) + ' applications' : ''}${c.amountCr != null ? ' · ' + cr(c.amountCr) : ''}</div>` : ''}`).join('')}
      ${days.length ? `<div class="ip-sub">Day by day</div><div class="ip-tbl"><table><tr><th>Day</th><th>QIB</th><th>NII</th><th>Retail</th><th>Total</th></tr>${days.map((x, i) => `<tr><td>${i + 1} · ${C.dateShort(x.date)}</td><td>${times(x.qib)}</td><td>${times(x.nii)}</td><td>${times(x.retail)}</td><td><b>${times(x.total)}</b></td></tr>`).join('')}</table></div>` : ''}
      ${er || eh ? `<div class="ip-sub">Allotment chance (estimate)</div><div class="note">${er ? `Retail: about ${num(er.chancePercent, 1)}% (${num(er.lotsAvailable, 0)} lots for ${num(er.applications, 0)} applications). ` : ''}${eh ? `sHNI: about ${num(eh.chancePercent, 1)}%.` : ''} Assumes everyone bids the minimum — real odds are lower.</div>` : ''}</div>`;
  }
  function gmpHTML(d) {
    const g = (d.gmpHistory || []).filter(x => x.gmp != null); if (g.length < 2 || !d.priceBandHigh) return '';
    const W = 340, H = 110, P = 22, ys = g.map(x => x.gmp / d.priceBandHigh * 100), lo = Math.min(0, ...ys), hi = Math.max(...ys, lo + 1), X = i => P + (W - 2 * P) * i / (g.length - 1), Y = y => H - P - (H - 2 * P) * (y - lo) / (hi - lo);
    const path = ys.map((y, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(y).toFixed(1)}`).join(' ');
    return `<h3 class="ip-h3">GMP trend <span class="mu ip-small">one reading per day, as seen by this phone</span></h3><div class="card"><svg viewBox="0 0 ${W} ${H}" class="ip-chart"><line x1="${P}" x2="${W - P}" y1="${Y(0)}" y2="${Y(0)}" class="z"/><path d="${path}" class="l"/>${ys.map((y, i) => `<circle cx="${X(i)}" cy="${Y(y)}" r="2.6"/>`).join('')}<text x="${P}" y="12">${num(hi, 0)}%</text><text x="${P}" y="${H - 4}">${C.dateShort(g[0].date)}</text><text x="${W - P}" y="${H - 4}" text-anchor="end">${C.dateShort(g[g.length - 1].date)} · ${inr(g[g.length - 1].gmp)}</text></svg></div>`;
  }
  function lotsHTML(d) {
    if (!(d.lots && d.lots.length) && !d.lotSize) return '';
    const rows = (d.lots || []).map(l => `<tr><td>${{ RETAIL: d.type === 'SME' ? 'Individual' : 'Retail', S_HNI: 'sHNI', B_HNI: 'bHNI' }[l.category]}</td><td>${l.minLots === l.maxLots ? l.minLots : l.minLots + '–' + l.maxLots}</td><td>${num(l.shares, 0)}</td><td>${inr(l.amount, 0)}</td></tr>`).join('');
    return `<h3 class="ip-h3">Lots &amp; listing-gain calculator</h3><div class="card">${rows ? `<div class="ip-tbl"><table><tr><th>Category</th><th>Lots</th><th>Shares</th><th>Amount (min)</th></tr>${rows}</table></div>` : `<div class="note">Lot size ${num(d.lotSize, 0)} shares${d.priceBandHigh ? ` · ${inr(d.lotSize * d.priceBandHigh, 0)} per lot at the upper band` : ''}</div>`}
      ${d.lotSize && d.priceBandHigh ? `<div class="ip-calc"><label>Lots <input id="ipLots" type="number" min="1" max="200" value="${d.type === 'SME' ? 2 : 1}" inputmode="numeric"></label><div id="ipCalc"></div></div>` : ''}</div>`;
  }
  function drawCalc(d) {
    const el = $1('#ipCalc'), inp = $1('#ipLots'); if (!el || !inp) return;
    const est = d.status === 'LISTED' ? (d.currentPrice != null ? d.currentPrice : d.listingPrice) : d.estListingPrice, r = C.listingGain(parseInt(inp.value, 10), d.lotSize, est, d.priceBandHigh);
    el.innerHTML = r ? `Invest <b>${inr(r.invested, 0)}</b> · ${d.status === 'LISTED' ? 'P&amp;L now' : 'gain at GMP'} <b class="${r.gain >= 0 ? 'up' : 'dn'}">${inr(r.gain, 0)}</b> (${sgn(r.gainPercent, 1)})` : `<span class="mu">${d.status === 'LISTED' ? 'No price yet' : 'No GMP quoted'} — invest ${inr(parseInt(inp.value, 10) * d.lotSize * d.priceBandHigh, 0)}</span>`;
  }
  function issueHTML(d) {
    const kv = [['Issue size', cr(d.issueSizeCr)], ['Fresh issue', cr(d.freshIssueCr)], ['Offer for sale', cr(d.ofsCr)], ['Face value', inr(d.faceValue)], ['Market cap', cr(d.marketCapCr)], ['Anchor book', d.anchor && d.anchor.amountCr != null ? cr(d.anchor.amountCr) : DASH], ['Exchanges', (d.exchanges || []).map(x => x.replace('_EMERGE', ' Emerge').replace('_SME', ' SME')).join(', ') || DASH], ['Registrar', d.registrar ? e(d.registrar.name) : DASH]].filter(x => x[1] !== DASH);
    const res = (d.reservation || []).slice(0, 8);
    if (!kv.length && !(d.leadManagers || []).length) return '';
    return `<h3 class="ip-h3">Issue details</h3><div class="card"><div class="ip-kv">${kv.map(x => `<div><i>${x[0]}</i><b>${x[1]}</b></div>`).join('')}</div>
      ${res.length ? `<div class="ip-sub">Reservation</div><div class="ip-checks">${res.map(x => `<span>${e(x.category)} ${num(x.percent, 2)}%</span>`).join('')}</div>` : ''}
      ${(d.leadManagers || []).length ? `<div class="ip-sub">Lead managers</div><div class="note">${d.leadManagers.map(e).join(' · ')}</div>` : ''}
      ${(d.promoters || []).length ? `<div class="ip-sub">Promoters</div><div class="note">${d.promoters.map(e).join(', ')}</div>` : ''}</div>`;
  }
  function finHTML(d) {
    const F = (d.financials || []).filter(f => f.revenueCr != null || f.patCr != null), k = d.kpis || {};
    const kp = [['P/E (post)', k.pePost != null ? num(k.pePost, 2) : DASH], ['ROE', k.roePercent != null ? num(k.roePercent, 1) + '%' : DASH], ['ROCE', k.rocePercent != null ? num(k.rocePercent, 1) + '%' : DASH], ['Debt / equity', k.debtToEquity != null ? num(k.debtToEquity, 2) : DASH], ['PAT margin', k.patMarginPercent != null ? num(k.patMarginPercent, 1) + '%' : DASH]].filter(x => x[1] !== DASH);
    if (!F.length && !kp.length) return '';
    return `<h3 class="ip-h3">Financials <span class="mu ip-small">₹ Cr</span></h3><div class="card">${kp.length ? `<div class="ip-kv">${kp.map(x => `<div><i>${x[0]}</i><b>${x[1]}</b></div>`).join('')}</div>` : ''}
      ${F.length ? `<div class="ip-tbl"><table><tr><th>Period</th><th>Revenue</th><th>PAT</th><th>Net worth</th><th>Debt</th></tr>${F.slice(0, 4).map(f => `<tr><td>${e(f.period)}</td><td>${num(f.revenueCr, 0)}</td><td class="${f.patCr != null && f.patCr < 0 ? 'dn' : ''}">${num(f.patCr, 1)}</td><td>${num(f.netWorthCr, 0)}</td><td>${num(f.borrowingCr, 0)}</td></tr>`).join('')}</table></div>` : ''}
      <div class="note">Peers: compare the P/E with listed peers in the RHP before relying on "cheap" or "expensive".</div></div>`;
  }
  function docsHTML(d) {
    const L = [[d.rhpUrl, 'RHP'], [d.drhpUrl, 'DRHP'], [d.chUrl, 'chittorgarh page'], [d.website, 'Company website'], [d.registrar && IpoReg.PAGES[d.registrar.code], 'Registrar allotment page'], [d.symbol ? `https://www.nseindia.com/get-quotes/equity?symbol=${encodeURIComponent(d.symbol)}` : null, 'NSE page']].filter(x => x[0]);
    return L.length ? `<h3 class="ip-h3">Documents &amp; links</h3><div class="card ip-links">${L.map(x => `<a href="${e(x[0])}" data-ext="1">${x[1]} ↗</a>`).join('')}</div>` : '';
  }

  // ======================================================================================= allotment sheet + PAN manager
  const STATE_UI = { ALLOTTED: ['✅', 'Allotted', 'up'], NOT_ALLOTTED: ['❌', 'Not allotted', 'dn'], NOT_APPLIED: ['➖', 'No application', 'mu'], NOT_YET_PUBLISHED: ['⏳', 'Not published yet', 'wa'], NEEDS_CAPTCHA: ['🔐', 'Check on registrar page', 'wa'], ERROR: ['⚠️', 'Error', 'dn'] };
  function sheet(html) { const old = $1('.sheet'); if (old) old.remove(); const s = document.createElement('div'); s.className = 'sheet ip-sheet'; s.innerHTML = `<div class="ip-sbg"></div><div class="ip-sbox">${html}</div>`; document.body.appendChild(s); s.querySelector('.ip-sbg').onclick = () => s.remove(); return s; }
  function allotSheet(d) {
    const R = window.IpoReg, code = d.registrar && d.registrar.code;
    if (!R.Pans.available()) { sheet(`<h3>Check allotment</h3><p class="note">Your PANs are in the encrypted vault. Unlock the app (Settings → App lock) and try again.</p>`); return; }
    const pans = R.Pans.list();
    const s = sheet(`<h3>Check allotment · ${e(d.name)}</h3><div class="note">Registrar: <b>${e(d.registrar ? d.registrar.name : 'unknown')}</b> · ${code && R.native(code) ? (R.verified(code) ? 'checked directly from your phone' : 'checked directly (endpoint not yet verified — "no record" answers are confirmed on the registrar page)') : 'no public API — opens the registrar page with your PAN copied'}</div>
      <div id="ipAR">${pans.length ? pans.map((p, i) => `<div class="ip-ar" data-i="${i}"><div><b>${e(p.nick || 'PAN ' + (i + 1))}</b><span class="mu">${e(C.panMask(p.pan))}</span></div><div class="ip-ars mu">—</div></div>`).join('') : '<div class="empty" style="padding:12px">No PANs saved yet.</div>'}</div>
      <div class="ip-actions">${pans.length ? '<button class="btn" id="ipRun">Check all</button>' : ''}<button class="btn g" id="ipPans">Manage PANs</button>${code && R.PAGES[code] ? '<button class="btn g" id="ipPage">Registrar page ↗</button>' : ''}</div>
      <div class="note">PANs stay on this phone (${R.Pans.encrypted() ? 'encrypted with your app PIN' : 'set an app PIN in Settings to encrypt them'}) and go only to the registrar. Results usually appear by the evening of the allotment date${d.allotmentDate ? ' (' + C.dateShort(d.allotmentDate) + ')' : ''}.</div>`);
    const set = (i, r) => { const row = s.querySelector(`.ip-ar[data-i="${i}"] .ip-ars`); if (!row) return; const u = STATE_UI[r.state] || ['?', r.state, 'mu']; row.className = 'ip-ars ' + u[2]; row.innerHTML = `${u[0]} ${u[1]}${r.sharesAllotted != null && r.state === 'ALLOTTED' ? ` · ${r.sharesAllotted} shares` : ''}${r.sharesApplied != null ? `<small>applied ${r.sharesApplied}</small>` : ''}${r.message && r.state !== 'ALLOTTED' && r.state !== 'NOT_ALLOTTED' ? `<small>${e(r.message)}</small>` : ''}${r.state === 'NEEDS_CAPTCHA' ? `<button class="btn sm g" data-open="${i}">Open page (PAN copied)</button>` : ''}`; const ob = row.querySelector('[data-open]'); if (ob) ob.onclick = () => R.openPage(r.registrar, pans[i].pan); };
    const run = s.querySelector('#ipRun'); if (run) run.onclick = async () => { run.disabled = true; run.textContent = 'Checking…'; s.querySelectorAll('.ip-ars').forEach(x => x.innerHTML = '<span class="spin"></span>'); const out = await R.checkAll(d, pans.map(p => p.pan), set); const ok = out.filter(r => r.state === 'ALLOTTED' || r.state === 'NOT_ALLOTTED' || r.state === 'NOT_APPLIED'); run.disabled = false; run.textContent = 'Check again'; window.toast && toast(C.allotmentSummaryLine(out.filter(r => r.state === 'ALLOTTED').length, ok.length, out.length)); };
    s.querySelector('#ipPans').onclick = () => panSheet(() => allotSheet(d));
    const pg = s.querySelector('#ipPage'); if (pg) pg.onclick = () => R.openPage(code, pans[0] && pans[0].pan);
  }
  function panSheet(after) {
    const R = window.IpoReg; let list = R.Pans.list();
    const draw = () => { const s = sheet(`<h3>My PANs</h3>${list.map((p, i) => `<div class="ip-ar"><div><b>${e(p.nick || 'PAN ' + (i + 1))}</b><span class="mu">${e(C.panMask(p.pan))}</span></div><button class="btn sm g" data-del="${i}">Delete</button></div>`).join('') || '<div class="note">None yet.</div>'}
      <div class="ip-padd"><input id="ipPan" placeholder="PAN (ABCDE1234F)" maxlength="10" autocapitalize="characters" autocomplete="off"><input id="ipNick" placeholder="Name (e.g. Mom)" maxlength="30"><button class="btn" id="ipAdd">Add</button></div>
      <div class="note">${R.Pans.encrypted() ? 'Stored encrypted with your app PIN.' : 'Tip: set an app PIN in Settings so PANs are stored encrypted.'} Never sent anywhere except the registrar.</div><div class="ip-actions"><button class="btn g" id="ipDone">Done</button></div>`);
      s.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { list.splice(+b.dataset.del, 1); R.Pans.save(list); draw(); });
      s.querySelector('#ipAdd').onclick = () => { const pan = C.panNormalize(s.querySelector('#ipPan').value); if (!C.panValid(pan)) { window.toast && toast('That is not a valid PAN (5 letters, 4 digits, 1 letter)'); return; } if (list.some(x => x.pan === pan)) { window.toast && toast('Already saved'); return; } list.push({ pan, nick: s.querySelector('#ipNick').value.trim() }); R.Pans.save(list); list = R.Pans.list(); draw(); };
      s.querySelector('#ipDone').onclick = () => { s.remove(); after && after(); }; };
    draw();
  }

  // ======================================================================================= model / research / settings sheet
  async function openMenu() {
    const M = Ipo.model() || {}, rep = await Ipo.getDoc('ipo_research_report', null), P = Ipo.prefs(), H = Ipo.health();
    const imp = (M.importance || []).slice(0, 6), corr = M.prior && M.prior.correlations;
    const s = sheet(`<h3>How IPOs are rated</h3>
      <div class="note"><b>${M.kind === 'measured' ? 'Measured model' : 'Bundled prior'}</b> — ${e(M.kind === 'measured' ? `walk-forward logistic model trained on ${M.trainedOn}; bands show out-of-sample odds.` : (M.source || ''))}</div>
      <div class="ip-tbl ip-wrap"><table><tr><th>Score</th><th>Verdict</th><th>Evidence</th></tr>${(M.bands || []).map(b => `<tr><td>${b.min}${b.max != null ? '–' + (b.max - 1) : '+'}</td><td>${e(b.verdict)}</td><td>${e(b.odds || '')}</td></tr>`).join('')}</table></div>
      ${M.baseline ? `<div class="note">${e(M.baseline.note)}</div>` : ''}
      ${imp.length ? `<div class="ip-sub">What predicts listing gains (out-of-sample AUC)</div><div class="ip-checks">${imp.map(x => `<span>${e(x.label)} ${x.auc}</span>`).join('')}</div>` : corr ? `<div class="ip-sub">Correlation with listing-day return (study)</div><div class="ip-checks"><span>GMP ${corr.gmp}</span><span>Total subs ${corr.total}</span><span>QIB ${corr.qib}</span><span>NII ${corr.nii}</span><span>Retail ${corr.retail}</span></div>` : ''}
      <div class="note">Verdicts: <b>Apply</b> = strong listing odds + fundamentals checklist passes (profitable, growing, P/E ≤ 45, OFS ≤ 50%, D/E ≤ 1) · <b>Apply for listing gains</b> = strong odds, sell on listing · <b>Avoid</b>. Decided at day 3; earlier scores are provisional. SME scores are capped.</div>
      ${rep ? `<details class="ip-det"><summary>Last research run · ${ago(rep.at)}</summary><pre class="ip-pre">${e(rep.text)}</pre></details>` : '<div class="note">The phone has not run the IPO research yet (weekly, Saturday/Sunday night on the charger).</div>'}
      <div class="ip-actions"><button class="btn" id="ipRes">Run research now</button><button class="btn g" id="ipHist">Update history now</button></div><div id="ipResP" class="note"></div>
      <div class="ip-sub">Notifications</div>
      <label class="ip-tg"><input type="checkbox" id="ipN1" ${P.notifyRated ? 'checked' : ''}> Mainboard IPOs rated Apply / Listing gains</label>
      <label class="ip-tg"><input type="checkbox" id="ipN2" ${P.notifyAll ? 'checked' : ''}> Every IPO (opens, last day, allotment, listing)</label>
      <div class="note">Watched ★ and applied IPOs always notify. Applied IPOs also get a UPI-mandate reminder after 3 PM on the close day.</div>
      <div class="ip-sub">Sources</div><div class="ip-tbl ip-wrap"><table>${Object.entries(H).map(([k, h]) => `<tr><td>${e(k)}</td><td>${h.lastOk ? ago(h.lastOk) : 'never'}</td><td class="${h.err && (!h.lastOk || h.errAt > h.lastOk) ? 'dn' : 'mu'}">${h.err && (!h.lastOk || h.errAt > h.lastOk) ? e(h.err) : (h.n != null ? h.n + ' rows' : '')}</td></tr>`).join('') || '<tr><td>Not refreshed yet</td></tr>'}</table></div>
      <div class="ip-actions"><button class="btn g" id="ipPans2">My PANs</button><button class="btn g" id="ipClose">Close</button></div>`);
    s.querySelector('#ipClose').onclick = () => s.remove();
    s.querySelector('#ipPans2').onclick = () => panSheet();
    s.querySelector('#ipN1').onchange = ev => Ipo.setPrefs({ notifyRated: ev.target.checked });
    s.querySelector('#ipN2').onchange = ev => Ipo.setPrefs({ notifyAll: ev.target.checked });
    const pr = s.querySelector('#ipResP'), ctl = { kind: 'manual', force: true, progress: (f, t) => { pr.innerHTML = `<span class="spin"></span> ${Math.round((f || 0) * 100)}% ${e(t || '')}`; }, shouldStop: () => !document.body.contains(s), log: () => {} };
    s.querySelector('#ipRes').onclick = async ev => { ev.target.disabled = true; try { const m = await IpoResearch.runOnPhone(ctl); await Ipo.loadModel(); Ipo.rescore(); pr.textContent = m; } catch (er) { pr.textContent = 'Research failed: ' + er.message; } ev.target.disabled = false; };
    s.querySelector('#ipHist').onclick = async ev => { ev.target.disabled = true; try { pr.textContent = await Ipo.refreshHistory(ctl); } catch (er) { pr.textContent = 'History failed: ' + er.message; } ev.target.disabled = false; };
  }

  // ======================================================================================= Home card
  window.ipoCardHTML = function () {
    const L = Ipo.list(); if (!L.length) return `<div class="card ip-home" id="ipHome"><div class="ip-hh"><b>🆕 IPOs</b><a>Open</a></div><div class="note">${Ipo.running() ? 'Fetching IPOs…' : 'Open · upcoming · allotment · listed IPOs with GMP and ratings.'}</div></div>`;
    const t = today(), c = C.summaryCounts(L, t), top = L.filter(d => d.status === 'OPEN' || d.status === 'UPCOMING').filter(d => d.rating && d.rating.score != null && d.rating.verdict !== 'Avoid').sort((a, b) => b.rating.score - a.rating.score).slice(0, 3);
    const tdy = L.filter(d => d.openDate === t || (d.status === 'OPEN' && d.closeDate === t) || d.allotmentDate === t || d.listingDate === t).slice(0, 4);
    const what = d => d.listingDate === t ? 'lists today' : d.allotmentDate === t ? 'allotment today' : d.openDate === t ? 'opens today' : 'closes today';
    return `<div class="card ip-home" id="ipHome"><div class="ip-hh"><b>🆕 IPOs today</b><a>All IPOs ›</a></div>
      <div class="ip-sum sm">${[['OPEN_NOW', 'Open'], ['CLOSING_TODAY', 'Closing'], ['ALLOTMENT_TODAY', 'Allotment'], ['LISTING_TODAY', 'Listing']].map(x => `<div><b>${c[x[0]]}</b><i>${x[1]}</i></div>`).join('')}</div>
      ${tdy.length ? tdy.map(d => `<div class="ip-hl" data-ipo="${e(d.id)}"><span>${e(d.name)}</span><span class="mu">${what(d)}</span></div>`).join('') : ''}
      ${top.length ? `<div class="ip-sub">Rated Apply</div>${top.map(d => `<div class="ip-hl" data-ipo="${e(d.id)}"><span>${e(d.name)} <span class="mu">${d.gmpPercent != null ? 'GMP ' + num(d.gmpPercent, 0) + '%' : ''}</span></span><span class="ip-mini ${verdictCls(d.rating.verdict)}">${d.rating.score} · ${e(d.rating.verdict === 'Apply for listing gains' ? 'Listing gains' : d.rating.verdict)}</span></div>`).join('')}` : ''}</div>`;
  };
  window.bindIpoCard = function () {
    const c = $1('#ipHome'); if (!c) return;
    c.onclick = ev => { const r = ev.target.closest('[data-ipo]'); if (r) openIpo(r.dataset.ipo); else go('ipo'); };
  };
  // keep open screens fresh when data changes (no scroll jump)
  Ipo.onChange(() => {
    if (typeof S === 'undefined') return;
    if (S.tab === 'ipo') { const sum = $1('#ipSum'); if (sum) { sum.innerHTML = summaryHTML(); bindSum(); } const u = $1('#ipUpd'); if (u && !Ipo.running()) u.textContent = 'Updated ' + ago(Ipo.updatedAt()); if (!document.activeElement || document.activeElement.id !== 'ipQ') { const y = window.scrollY; drawBody(); window.scrollTo(0, y); } }
    else if (S.tab === 'home') { const h = $1('#ipHome'); if (h) { h.outerHTML = ipoCardHTML(); bindIpoCard(); } }
  });
})();
