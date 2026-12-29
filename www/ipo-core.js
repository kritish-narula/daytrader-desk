/* IPO core — pure logic shared by the app (window.IpoCore), Web Workers and Node tests/tools (module.exports).
   Ported from the user's IPOEdge project (worker/src: util/*, sources/*, merge.ts, history.ts; android util/*Logic.kt,
   AllotmentEstimator.kt, AlertPlanner.kt, UpiReminder.kt) so the phone parses exactly what IPOEdge's tested parsers parse.
   Golden rule (IPOEdge CONTRACT): never fabricate — unknown value → null, the UI shows "—".
   No I/O here: www/ipo.js fetches, this file parses / merges / derives / scores. */
(function (root) {
  'use strict';

  // ===================================================================================================== numbers
  function parseNumber(s) {
    if (typeof s === 'number') return isFinite(s) ? s : null;
    if (typeof s !== 'string') return null;
    const t = s.replace(/,/g, '').replace(/−/g, '-');
    const m = t.match(/[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/);
    if (!m) return null;
    const n = Number(m[0]); return isFinite(n) ? n : null;
  }
  function allNumbers(s) { const out = []; for (const m of String(s).replace(/,/g, '').matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0])); return out; }
  function parsePriceBand(s) {
    if (typeof s !== 'string') return { low: null, high: null };
    const n = allNumbers(s); if (!n.length) return { low: null, high: null };
    if (n.length === 1) return { low: n[0], high: n[0] };
    return { low: Math.min(n[0], n[1]), high: Math.max(n[0], n[1]) };
  }
  function parseCrore(s) {
    if (typeof s !== 'string') return null;
    if (/shares?/i.test(s) && !/aggregating/i.test(s)) return null;
    const m = s.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(?:cr\b|crore)/i); return m ? Number(m[1]) : null;
  }
  function parseAggCrore(s) {
    if (typeof s !== 'string') return null;
    const t = s.replace(/,/g, '');
    const agg = t.match(/agg(?:regating|\.)?\s*(?:up\s*to\s*)?₹?\s*(\d+(?:\.\d+)?)\s*(?:cr\b|crore)/i); if (agg) return Number(agg[1]);
    if (/shares?/i.test(t)) return null;
    const m = t.match(/₹?\s*(\d+(?:\.\d+)?)\s*(?:cr\b|crore)/i); return m ? Number(m[1]) : null;
  }
  const round2 = n => Math.round(n * 100) / 100;

  // ===================================================================================================== dates (IST)
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const IST = 330 * 60000;
  const pad = n => String(n).padStart(2, '0');
  const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  const toDate = now => now instanceof Date ? now : new Date(now == null ? Date.now() : now);
  function valid(y, m, d) { if (m < 1 || m > 12 || d < 1 || d > 31) return false; const dt = new Date(Date.UTC(y, m - 1, d)); return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d; }
  const istDate = now => new Date(toDate(now).getTime() + IST).toISOString().slice(0, 10);
  function addDays(date, days) { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10); }
  function daysBetween(a, b) { const f = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); }; return Math.round((f(b) - f(a)) / 864e5); }
  function inferYear(m, d, now) {
    const today = istDate(now), cy = Number(today.slice(0, 4)); let best = cy, bd = Infinity;
    for (const y of [cy - 1, cy, cy + 1]) { if (!valid(y, m, d)) continue; const dist = Math.abs(daysBetween(today, ymd(y, m, d))); if (dist < bd) { best = y; bd = dist; } }
    return best;
  }
  function parseDate(input, now) {
    if (typeof input !== 'string') return null;
    const s = input.trim(); if (!s) return null;
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
    if (m) return valid(+m[1], +m[2], +m[3]) ? ymd(+m[1], +m[2], +m[3]) : null;
    m = s.match(/(\d{1,2})(?:st|nd|rd|th)?[\s\-\/,]+([A-Za-z]{3,9})\.?[\s\-\/,]+(\d{4})/);
    if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) { const mo = MONTHS[m[2].slice(0, 3).toLowerCase()]; return valid(+m[3], mo, +m[1]) ? ymd(+m[3], mo, +m[1]) : null; }
    m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
    if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) { const mo = MONTHS[m[1].slice(0, 3).toLowerCase()]; return valid(+m[3], mo, +m[2]) ? ymd(+m[3], mo, +m[2]) : null; }
    m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (m) return valid(+m[3], +m[2], +m[1]) ? ymd(+m[3], +m[2], +m[1]) : null;
    m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-\/]+([A-Za-z]{3,9})\b/);
    if (m && now != null && MONTHS[m[2].slice(0, 3).toLowerCase()]) { const mo = MONTHS[m[2].slice(0, 3).toLowerCase()]; const y = inferYear(mo, +m[1], now); return valid(y, mo, +m[1]) ? ymd(y, mo, +m[1]) : null; }
    return null;
  }
  function parseDateRange(input, now) {
    if (typeof input !== 'string') return [null, null];
    const parts = input.split(/\s+(?:to|–|—|-)\s+|\s*[–—]\s*|\s+-\s+/i).map(p => p.trim()).filter(Boolean);
    if (parts.length < 2) return [parseDate(input, now), null];
    if (/^\d{1,2}(?:st|nd|rd|th)?$/.test(parts[0])) {
      const close = parseDate(parts[1], now); if (!close) return [null, null];
      const [y, m] = close.split('-').map(Number), day = parseInt(parts[0], 10);
      let open = valid(y, m, day) ? ymd(y, m, day) : null;
      if (open && open > close) { const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1; open = valid(py, pm, day) ? ymd(py, pm, day) : null; }
      return [open, close];
    }
    const cym = parts[1].match(/\d{4}/), closeYear = cym && cym[0];
    let open = parseDate(parts[0], now), close = parseDate(parts[1], now);
    if (closeYear && !/\d{4}/.test(parts[0]) && close) { const o = parseDate(`${parts[0]} ${closeYear}`); if (o) open = o <= close ? o : parseDate(`${parts[0]} ${+closeYear - 1}`); }
    else if (!closeYear && open && close && close < open) close = parseDate(`${parts[1]} ${+open.slice(0, 4) + 1}`) || close;
    return [open, close];
  }
  function parseIstDateTime(input, now) {
    if (typeof input !== 'string') return null;
    const date = parseDate(input, now); if (!date) return null;
    const t = input.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/); const [y, mo, d] = date.split('-').map(Number);
    const h = t ? +t[1] : 0, mi = t ? +t[2] : 0, se = t && t[3] ? +t[3] : 0;
    return new Date(Date.UTC(y, mo - 1, d, h, mi, se) - IST).toISOString().replace('.000Z', 'Z');
  }
  /** IST calendar status: OPEN for the whole close date, ALLOTTED from the allotment date, LISTED from the listing date. */
  function deriveStatus(i, now) {
    const today = istDate(now);
    if (i.listingDate && today >= i.listingDate) return 'LISTED';
    if (i.hasListingPrice) return 'LISTED';
    if (i.allotmentDate && today >= i.allotmentDate && (!i.closeDate || today > i.closeDate)) return 'ALLOTTED';
    if (i.closeDate && today > i.closeDate) return 'CLOSED';
    if (i.openDate && today >= i.openDate) return 'OPEN';
    return 'UPCOMING';
  }

  // ===================================================================================================== names
  const ALIASES = { oyo: 'Oravel Stays' };
  const STOP = new Set(['limited', 'ltd', 'ipo', 'sme', 'pvt', 'private', 'the', 'nse', 'bse', 'emerge', 'mainboard', 'fpo', 'issue', 'and', 'of']);
  const tokens = name => String(name || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/&/g, ' ').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t && !STOP.has(t));
  const normalizeName = name => tokens(name).join(' ');
  function canonicalKey(name, al = ALIASES) { const n = normalizeName(name); return al[n] ? normalizeName(al[n]) : n; }
  function namesMatch(a, b, al = ALIASES) {
    const ka = canonicalKey(a, al), kb = canonicalKey(b, al); if (!ka || !kb) return false; if (ka === kb) return true;
    const ta = new Set(ka.split(' ')), tb = new Set(kb.split(' ')); let common = 0; for (const t of ta) if (tb.has(t)) common++;
    const min = Math.min(ta.size, tb.size), jac = common / (ta.size + tb.size - common);
    if (jac >= 0.66) return true; return min >= 3 && common / min >= 0.8;
  }
  const slugify = name => String(name).toLowerCase().replace(/&/g, ' and ').replace(/\([^)]*\)/g, ' ').replace(/\b(limited|ltd|ipo)\b/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  function cleanDisplayName(raw) {
    let name = String(raw || '').replace(/\s+/g, ' ').trim(), exchange = null, sme = false;
    const m = name.match(/\s+(BSE|NSE)\s+SME\s*$/i);
    if (m) { sme = true; exchange = m[1].toUpperCase() === 'BSE' ? 'BSE_SME' : 'NSE_EMERGE'; name = name.slice(0, m.index); }
    else if (/\s+SME\s*$/i.test(name)) { sme = true; name = name.replace(/\s+SME\s*$/i, ''); }
    name = name.replace(/\s*\((Upcoming|Open|Closed|Listed|Live)\)\s*$/i, '').replace(/\s+IPO\s*$/i, '').replace(/\s+(Upcoming|Open|Closed|Listed)\s*$/i, '').trim();
    return { name, sme, exchange };
  }

  // ===================================================================================================== html
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rupee: '₹', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', ndash: '–', minus: '−', mdash: '—', hellip: '…', bull: '•', middot: '·', eacute: 'é', reg: '®', copy: '©', trade: '™', deg: '°', times: '×' };
  const decodeEntities = s => String(s).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] != null ? ENT[n.toLowerCase()] : m);
  const stripTags = html => decodeEntities(String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  function parseTables(html) {
    const tables = [];
    for (const t of String(html).matchAll(/<table[\s\S]*?<\/table>/gi)) {
      const rows = [];
      for (const r of t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) { const cells = []; for (const c of r[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)) cells.push({ html: c[1], text: stripTags(c[1]) }); if (cells.length) rows.push(cells); }
      tables.push(rows);
    }
    return tables;
  }
  function tableToRecords(rows) {
    if (rows.length < 2) return { headers: [], records: [] };
    const headers = rows[0].map(c => c.text.toLowerCase());
    return { headers, records: rows.slice(1).map(r => { const rec = {}; headers.forEach((h, i) => { if (r[i]) rec[h] = r[i]; }); return rec; }) };
  }
  function attr(tag, name) { const m = tag.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')); return m ? decodeEntities(m[1] != null ? m[1] : m[2]) : null; }
  function absUrl(href, base) { if (!href) return null; try { return new URL(href, base).toString(); } catch (e) { return null; } }

  // ===================================================================================================== registrar
  const REG_RULES = [[/mufg|link\s*intime|intime/i, 'MUFG'], [/kfin|karvy|kfintech/i, 'KFINTECH'], [/bigshare/i, 'BIGSHARE'], [/cameo/i, 'CAMEO'], [/skyline/i, 'SKYLINE'], [/purva/i, 'PURVA'], [/maashitla|mashitla/i, 'MAASHITLA'], [/integrated\s+registry|integrated\s+reg/i, 'INTEGRATED'], [/beetal/i, 'BEETAL'], [/alankit/i, 'ALANKIT'], [/maheshwari/i, 'MAHESHWARI'], [/\bcil\b|central\s+depository.*services.*india|cdsl\s+ventures/i, 'CIL']];
  function normalizeRegistrar(name) {
    if (!name) return null; const n = String(name).replace(/\s+/g, ' ').trim(); if (!n) return null;
    for (const [re, code] of REG_RULES) if (re.test(n)) return { code, name: n };
    return { code: 'OTHER', name: n };
  }

  // ===================================================================================================== NSE
  const isObj = x => typeof x === 'object' && x !== null && !Array.isArray(x);
  const str = v => typeof v === 'string' ? (v.trim() || null) : typeof v === 'number' ? String(v) : null;
  function first(o, ...keys) { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; }
  function listFrom(json) { if (Array.isArray(json)) return json.filter(isObj); if (isObj(json)) for (const k of ['data', 'issues', 'records', 'result']) { const v = json[k]; if (Array.isArray(v)) return v.filter(isObj); } return []; }
  const clean = f => { const out = {}; for (const [k, v] of Object.entries(f)) { if (v === null || v === undefined) continue; if (Array.isArray(v) && !v.length) continue; if (isObj(v) && !Object.keys(v).length) continue; out[k] = v; } return out; };

  /** all-upcoming-issues + ipo-current-issue */
  function parseNseIssueList(json, now, fetchedAt) {
    const out = [];
    for (const o of listFrom(json)) {
      const rawName = str(first(o, 'companyName', 'company', 'name', 'issuerName')); if (!rawName) continue;
      const series = (str(first(o, 'series')) || '').toUpperCase();
      if (/^(DEBT|GS|TB|SG)$/.test(series) || /^debt$/i.test(str(first(o, 'segment')) || '')) continue;
      const symbol = str(first(o, 'symbol'));
      const isSme = series === 'SME' || series === 'SM' || /\bsme\b/i.test(str(first(o, 'issueType', 'category')) || '') || /\bsme\b/i.test(rawName);
      const { name } = cleanDisplayName(rawName);
      let openDate = parseDate(str(first(o, 'issueStartDate', 'startDate', 'openDate')), now), closeDate = parseDate(str(first(o, 'issueEndDate', 'endDate', 'closeDate')), now);
      if (!openDate && !closeDate) [openDate, closeDate] = parseDateRange(str(first(o, 'issuePeriod')), now);
      const band = parsePriceBand(str(first(o, 'issuePrice', 'priceBand')));
      const fields = { symbol, type: isSme ? 'SME' : 'MAINBOARD', exchanges: [isSme ? 'NSE_EMERGE' : 'NSE'], openDate, closeDate, priceBandLow: band.low, priceBandHigh: band.high, lotSize: parseNumber(first(o, 'lotSize', 'marketLot', 'minOrderQty')), issueSizeCr: parseCrore(str(first(o, 'issueSize'))) };
      const consTimes = parseNumber(first(o, 'noOfTotalMeantcons')), nseTimes = parseNumber(first(o, 'noOfTime', 'noOfTimes', 'subscriptionTimes')), times = consTimes != null ? consTimes : nseTimes;
      if (times != null) {
        const cons = consTimes != null;
        const offered = parseNumber(first(o, cons ? 'noOfShareOfferedcons' : 'noOfSharesOffered', 'noOfSharesOffered')), bid = parseNumber(first(o, cons ? 'noOfSharesBidcons' : 'noOfsharesBid', 'noOfsharesBid'));
        fields.subscription = { total: round2(times), updatedAt: fetchedAt, source: cons ? 'COMBINED' : 'NSE', categories: [{ category: 'TOTAL', times: round2(times), sharesOffered: offered, sharesBid: bid, applications: null, amountCr: null }] };
      }
      out.push({ source: 'nse', name, fetchedAt, fields, ref: Object.assign(symbol ? { symbol } : {}, { series: series || (isSme ? 'SME' : 'EQ') }) });
    }
    return out;
  }
  const LEGAL = '(?:Limited|Ltd\\.?|LLP|Pvt\\.?\\s*Ltd\\.?|Private\\s+Limited|Inc\\.?)';
  function splitCompanyList(text) {
    if (!text) return [];
    return text.replace(/\s+/g, ' ').trim().split(new RegExp(`(?<=${LEGAL})\\s*(?:,\\s*(?:and\\s+)?|\\s+and\\s+)`, 'i')).map(p => p.trim().replace(/[.,;]+$/g, '')).filter(Boolean);
  }
  function collectLabelValues(json, into = new Map()) {
    const visit = x => {
      if (Array.isArray(x)) { x.forEach(visit); return; } if (!isObj(x)) return;
      const label = str(first(x, 'title', 'label', 'heading', 'key', 'fieldName', 'name')), vv = first(x, 'value', 'data', 'val'), value = str(vv);
      if (label && value !== null && typeof vv !== 'object') into.set(label.toLowerCase(), value);
      for (const [k, v] of Object.entries(x)) { if (typeof v === 'string' || typeof v === 'number') into.set(k.toLowerCase(), String(v)); else visit(v); }
    };
    visit(json); return into;
  }
  function lv(m, ...res) { for (const re of res) for (const [k, v] of m) if (re.test(k)) return v; return null; }
  const UNIT_TO_CR = { crore: 1, cr: 1, million: 0.1, billion: 100, lakh: 0.01, lakhs: 0.01 };
  function amountCr(text, re) { const m = text.match(re); if (!m) return null; const n = parseNumber(m[1]), u = UNIT_TO_CR[m[2].toLowerCase()]; return n != null && u !== undefined ? round2(n * u) : null; }
  const sharesOf = (text, re) => { const m = text.match(re); return m ? parseNumber(m[1]) : null; };
  function parseNseIssueSize(text, priceHigh) {
    const none = { freshIssueCr: null, ofsCr: null, issueSizeCr: null, anchorShares: null }; if (!text) return none;
    const AMT = 'Rs\\.?\\s*([\\d,]+(?:\\.\\d+)?)\\s*(million|crore|cr|lakhs?|billion)';
    let fresh = amountCr(text, new RegExp(`fresh\\s+issue[^.]*?${AMT}`, 'i'));
    if (fresh === null) { const n = sharesOf(text, /fresh\s+issue\s+of\s+(?:up\s*to\s+)?([\d,]+)\s+equity\s+shares/i); if (n !== null && priceHigh) fresh = round2(n * priceHigh / 1e7); }
    let ofs = null; const os = sharesOf(text, /offer\s+for\s+sale\s+of\s+(?:up\s*to\s+)?([\d,]+)\s+equity\s+shares/i);
    if (os !== null && priceHigh) ofs = round2(os * priceHigh / 1e7);
    if (ofs === null) ofs = amountCr(text, new RegExp(`offer\\s+for\\s+sale\\s+(?:of\\s+)?(?:aggregating\\s+)?(?:up\\s*to\\s+)?${AMT}`, 'i'));
    const anchorShares = sharesOf(text, /anchor\s+investor\s+portion\s+of\s+([\d,]+)\s+equity\s+shares/i);
    return { freshIssueCr: fresh, ofsCr: ofs, issueSizeCr: fresh !== null || ofs !== null ? round2((fresh || 0) + (ofs || 0)) : null, anchorShares };
  }
  function detailLabels(json) {
    const list = isObj(json) && isObj(json.issueInfo) && Array.isArray(json.issueInfo.dataList) ? json.issueInfo.dataList : null;
    if (!list) return collectLabelValues(json);
    const m = new Map(); for (const row of list) { if (!isObj(row)) continue; const t = str(row.title), v = str(row.value); if (t && v !== null) m.set(t.toLowerCase(), v.replace(/^"|"$/g, '').trim()); }
    return m;
  }
  /** ipo-detail?symbol=X&series=Y */
  function parseNseDetail(json, now) {
    const m = detailLabels(json), f = {};
    const [pO, pC] = parseDateRange(lv(m, /^issue\s*period/), now);
    f.openDate = pO || parseDate(lv(m, /^(issue\s*)?(start|open)/), now); f.closeDate = pC || parseDate(lv(m, /^(issue\s*)?(end|close)/), now);
    const band = parsePriceBand(lv(m, /^price\s*(band|range)|^issue\s*price$/)); f.priceBandLow = band.low; f.priceBandHigh = band.high;
    f.lotSize = parseNumber(lv(m, /^bid\s*lot|^market\s*lot|^lot\s*size|^minimum\s*order\s*quantity/));
    f.faceValue = parseNumber(lv(m, /^face\s*value/));
    f.allotmentDate = parseDate(lv(m, /^(date of )?(basis of )?allotment/), now); f.refundDate = parseDate(lv(m, /^(date of )?(initiation of )?refund/), now);
    f.creditDate = parseDate(lv(m, /^(date of )?credit/), now); f.listingDate = parseDate(lv(m, /^listing\s*date|^listing$|^date\s*of\s*listing/), now);
    const size = parseNseIssueSize(lv(m, /^issue\s*size/), band.high);
    f.issueSizeCr = parseCrore(lv(m, /^issue\s*size/)) != null ? parseCrore(lv(m, /^issue\s*size/)) : size.issueSizeCr;
    f.freshIssueCr = size.freshIssueCr; f.ofsCr = size.ofsCr; if (size.anchorShares != null) f.anchorShares = size.anchorShares;
    const symbol = lv(m, /^symbol$/); if (symbol) f.symbol = symbol;
    const reg = lv(m, /^name of the registrar/); if (reg) f.registrarName = reg;
    const lms = splitCompanyList(lv(m, /^book running lead managers?|^lead managers?/)); if (lms.length) f.leadManagers = lms;
    const rhp = lv(m, /^red herring prospectus$/); if (rhp && /^https?:\/\//i.test(rhp)) f.rhpUrl = rhp;
    const drhp = lv(m, /^draft red herring prospectus$/); if (drhp && /^https?:\/\//i.test(drhp)) f.drhpUrl = drhp;
    const out = {}; for (const [k, v] of Object.entries(f)) if (v !== null && v !== undefined) out[k] = v; return out;
  }
  const CAT_SCALAR = { TOTAL: 'total', QIB: 'qib', NII: 'nii', BNII: 'bnii', SNII: 'snii', RETAIL: 'retail', EMPLOYEE: 'employee', SHAREHOLDER: 'shareholder', POLICYHOLDER: 'policyholder' };
  function nseCategory(label, srNo) {
    const sr = (srNo || '').trim(); if (sr && !/^\d+(\.\d+)?$/.test(sr)) return null;
    const l = label.toLowerCase();
    if (/^total\b/.test(l)) return 'TOTAL'; if (/anchor/.test(l)) return 'ANCHOR'; if (/qualified|\bqibs?\b/.test(l)) return 'QIB';
    if (/non[\s-]*institutional/.test(l)) { if (/more than ten lakh|above\s*(rs\.?|₹)?\s*10\s*l|>\s*10\s*l/.test(l)) return 'BNII'; if (/two lakh|2\s*lakh|upto ten lakh|up to ten lakh/.test(l)) return 'SNII'; return 'NII'; }
    if (/retail|\brii/.test(l)) return 'RETAIL'; if (/employee/.test(l)) return 'EMPLOYEE'; if (/shareholder/.test(l)) return 'SHAREHOLDER'; if (/policy\s*holder/.test(l)) return 'POLICYHOLDER';
    return null;
  }
  function rowsToSubscription(rows, fetchedAt, updatedAt, source) {
    const sub = {}, cats = [];
    for (const r of rows) {
      const label = str(first(r, 'category', 'investorCategory', 'clientCategory')); if (!label || label === 'Category') continue;
      const code = nseCategory(label, str(first(r, 'srNo'))); if (!code || cats.some(c => c.category === code)) continue;
      let offered = parseNumber(first(r, 'noOfSharesOffered', 'noOfShareOffered', 'noOfShareOfferedcons', 'sharesOffered')); if (offered !== null && offered <= 0) offered = null;
      const bid = parseNumber(first(r, 'noOfsharesBid', 'noOfSharesBid', 'noOfshareBid', 'sharesBid'));
      let times = parseNumber(first(r, 'noOfTime', 'noOfTimes', 'noOfTotalMeant', 'subscriptionTimes', 'times'));
      if (times === 0 && offered === null) times = null;
      if (times === null && offered && offered > 0 && bid !== null) times = bid / offered;
      const apps = parseNumber(first(r, 'noOfApplications', 'applications', 'noOfApplication', 'noofapplication', 'noOfapplication'));
      if (times === null && offered === null && bid === null) continue;
      const cat = { category: code, times: times === null ? null : round2(times), sharesOffered: offered, sharesBid: bid, applications: apps, amountCr: null };
      cats.push(cat); const k = CAT_SCALAR[code]; if (k && cat.times !== null) sub[k] = cat.times; if (code === 'TOTAL' && apps !== null) sub.applications = apps;
    }
    if (!cats.length) return null;
    sub.categories = cats; sub.updatedAt = updatedAt || fetchedAt; sub.source = source; return sub;
  }
  const nseUpdateTime = (v, now) => typeof v === 'string' ? parseIstDateTime(v.replace(/^updated as on\s*/i, ''), now) : null;
  function parseNseBidDetails(json, fetchedAt) {
    if (!isObj(json)) return null;
    const now = new Date(fetchedAt), rowsOf = v => Array.isArray(v) ? v.filter(isObj) : [];
    const ac = isObj(json.activeCat) ? json.activeCat : null;
    if (ac) { const s = rowsToSubscription(rowsOf(ac.dataList), fetchedAt, nseUpdateTime(ac.updateTime, now), 'COMBINED'); if (s) return s; }
    const nr = rowsOf(json.bidDetails).length ? rowsOf(json.bidDetails) : rowsOf(json.data);
    if (nr.length) { const s = rowsToSubscription(nr, fetchedAt, nseUpdateTime(json.updateTime, now), 'NSE'); if (s) return s; }
    const rows = [];
    const visit = x => { if (Array.isArray(x)) { if (x.length && x.every(isObj) && x.some(r => first(r, 'category', 'investorCategory', 'clientCategory') !== undefined)) rows.push(...x); else x.forEach(visit); } else if (isObj(x)) Object.values(x).forEach(visit); };
    visit(json);
    return rows.length ? rowsToSubscription(rows, fetchedAt, null, 'NSE') : null;
  }
  /** NSE detail targets: OPEN first, closed ≤ 3 days, opening ≤ 7 days (IPOEdge pickDetailTargets). */
  function pickDetailTargets(known, previous, now, cap) {
    const today = istDate(now), last = r => { const p = previous.find(x => x.ref && r.ref && x.ref.symbol === r.ref.symbol); return p ? p.fetchedAt : ''; }, sc = [];
    for (const r of known) {
      if (r.source !== 'nse' || !r.ref || !r.ref.symbol) continue; const o = r.fields.openDate, c = r.fields.closeDate; let g = -1;
      if (o && c && o <= today && today <= c) g = 0; else if (c && c < today && c >= addDays(today, -3)) g = 1; else if (o && o > today && o <= addDays(today, 7)) g = 2;
      if (g >= 0) sc.push({ r, g });
    }
    sc.sort((a, b) => a.g - b.g || last(a.r).localeCompare(last(b.r)));
    return sc.slice(0, cap).map(x => x.r);
  }

  // ===================================================================================================== chittorgarh (details)
  const CH_BASE = 'https://www.chittorgarh.com';
  function parseChittorgarhList(html) {
    const out = [], seen = new Set();
    for (const m of String(html).matchAll(/<a\b[^>]*href\s*=\s*["']([^"']*\/ipo\/[a-z0-9\-]+-ipo\/(\d+)\/?)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const id = m[2]; if (seen.has(id)) continue;
      const tag = m[0].slice(0, m[0].indexOf('>') + 1), name = stripTags(attr(tag, 'title') || m[3]); if (!name) continue; seen.add(id);
      const after = html.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 400), dm = after.match(/<td[^>]*>([\s\S]*?)<\/td>/i);
      out.push({ name: cleanDisplayName(name).name, url: absUrl(m[1], CH_BASE), chittorgarhId: id, dateText: dm ? stripTags(dm[1]) || null : null });
    }
    return out;
  }
  const labelMap = tables => { const map = new Map(); for (const rows of tables) for (const r of rows) if (r.length === 2 && r[0].text && r[1].text) { const k = r[0].text.toLowerCase().replace(/[:\s]+$/g, ''); if (!map.has(k)) map.set(k, r[1].text); } return map; };
  function h2Sections(html) {
    const out = [], hits = [...String(html).matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)];
    hits.forEach((m, i) => { const s = (m.index || 0) + m[0].length, e = i + 1 < hits.length ? hits[i + 1].index : html.length; out.push({ title: stripTags(m[1]), html: html.slice(s, e) }); });
    return out;
  }
  const sectionOf = (secs, re) => { const x = secs.find(s => re.test(s.title)); return x ? x.html : null; };
  function parseLots(tables) {
    const lots = [];
    for (const rows of tables) for (const r of rows) {
      if (r.length < 4) continue;
      if (!(rows[0] || []).some(c => /^lots?$/i.test(c.text)) || !/^application/i.test((rows[0][0] || {}).text || '')) continue;
      const label = r[0].text; let category = null;
      if (/^(retail|individual)/i.test(label)) category = 'RETAIL'; else if (/^s-?hni|small\s*hni/i.test(label)) category = 'S_HNI'; else if (/^b-?hni|big\s*hni/i.test(label)) category = 'B_HNI';
      if (!category) continue;
      const nums = r.slice(1).map(c => parseNumber(c.text)); if (nums.slice(0, 3).some(n => n === null)) continue;
      const [lotsN, shares, amount] = nums, ex = lots.find(l => l.category === category);
      if (ex) { ex.maxLots = lotsN; continue; }
      lots.push({ category, minLots: lotsN, maxLots: lotsN, shares, amount });
    }
    return lots;
  }
  function parseReservation(tables) {
    const out = [], pctOf = t => { const m = t && t.match(/(\d+(?:\.\d+)?)\s*%/); return m ? Number(m[1]) : null; };
    for (const rows of tables) {
      const head = (rows[0] || []).map(c => c.text.toLowerCase()); if (!/investor category/.test(head[0] || '')) continue;
      const net = head.findIndex(h => /% of net/.test(h)), tot = head.findIndex(h => /% of total/.test(h));
      for (const r of rows.slice(1)) {
        let cells = r.map(c => c.text); if (cells.length < 2) continue;
        if (tot >= 0 && cells.length === head.length - 1) { const mm = cells[0].match(/^(.*?)\s+([\d,]{4,})$/); if (mm) cells = [mm[1], mm[2], ...cells.slice(1)]; }
        const category = cells[0].replace(/^[−–—\-\s]+/, '').replace(/\s*shares\s*offered/i, '').trim();
        if (!category || /^total$/i.test(category) || /^preferential/i.test(category)) continue;
        const value = net >= 0 || tot >= 0 ? (pctOf(cells[net]) != null ? pctOf(cells[net]) : pctOf(cells[tot])) : pctOf(cells[1]);
        if (value === null) continue; out.push({ category, percent: value });
      }
    }
    return out;
  }
  function parseFinancials(tables) {
    for (const rows of tables) {
      const head = (rows[0] || []).map(c => c.text.toLowerCase()); if (!(head[0] || '').includes('period ended') || head.length < 2) continue;
      const periods = rows[0].slice(1).map(c => c.text).filter(Boolean), byLabel = re => rows.find(r => re.test(r[0].text));
      const get = (re, i) => { const row = byLabel(re); return row && row[i + 1] ? parseNumber(row[i + 1].text) : null; };
      return periods.map((period, i) => ({ period, revenueCr: get(/^(total income|revenue)/i, i), patCr: get(/^profit after tax|^pat\b/i, i), assetsCr: get(/^assets/i, i), netWorthCr: get(/^net\s*worth/i, i), borrowingCr: get(/^total borrowing|^borrowings?/i, i) }));
    }
    return [];
  }
  function firstValues(tables, head) { const m = new Map(); for (const rows of tables) { if (!rows[0] || !head.test((rows[0][0] || {}).text || '')) continue; for (const r of rows.slice(1)) if (r.length >= 2 && r[0].text) { const v = r.slice(1).map(c => c.text).find(t => /\d/.test(t)); if (v) m.set(r[0].text.toLowerCase(), v); } } return m; }
  function parseKpis(tables) {
    const k = {}, kp = firstValues(tables, /^kpi$/i), g = (m, re) => { for (const [key, v] of m) if (re.test(key)) return parseNumber(v); return null; };
    const roe = g(kp, /^roe\b/); if (roe !== null) k.roePercent = roe; const roce = g(kp, /^roce\b/); if (roce !== null) k.rocePercent = roce;
    const de = g(kp, /debt\s*\/\s*equity|debt to equity/); if (de !== null) k.debtToEquity = de; const pm = g(kp, /pat\s*margin/); if (pm !== null) k.patMarginPercent = pm;
    for (const rows of tables) {
      if (!/^valuation metric/i.test(((rows[0] || [])[0] || {}).text || '')) continue;
      const pe = rows.find(r => /^p\/e/i.test(r[0].text)); if (pe && pe.length >= 3) { const post = parseNumber(pe[pe.length - 1].text); if (post !== null) k.pePost = post; }
    }
    return k;
  }
  const listItems = html => html ? [...html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(x => stripTags(x[1])).filter(Boolean) : [];
  function parseAbout(html) {
    const i = html.search(/id="ipoSummary"/i); if (i < 0) return null;
    let seg = html.slice(i); const end = seg.search(/<div[^>]*float-end|id="anchorReadText"/i); if (end > 0) seg = seg.slice(0, end);
    seg = seg.replace(/^[^>]*>/, '').replace(/<ul[\s\S]*?<\/ul>/gi, '<hr>').replace(/<ol[\s\S]*?<\/ol>/gi, '<hr>');
    const blocks = seg.split(/<hr>|<\/div>|<\/p>/i).map(b => stripTags(b)).filter(b => b.length > 40 && !/:$/.test(b));
    const picked = []; let len = 0; for (const b of blocks) { if (len + b.length > 1500 && picked.length) break; picked.push(b); len += b.length; }
    return picked.length ? picked.join('\n\n') : null;
  }
  function parsePromoters(html) { const m = html.match(/<b>\s*Company Promoters:?\s*<\/b>([\s\S]*?)<\/p>/i); if (!m) return []; return stripTags(m[1]).replace(/\.\s*$/, '').split(/\s*,\s*|\s+and\s+/i).map(x => x.trim()).filter(Boolean); }
  function parseTimetable(sec, now) {
    const out = {}; if (!sec) return out;
    for (const li of sec.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
      const spans = [...li[1].matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)].map(x => stripTags(x[1]));
      const label = spans.find(x => x) || '', value = spans[spans.length - 1];
      if (label && value && value !== label) out[label.toLowerCase()] = parseDate(value, now);
    }
    return out;
  }
  function parseChittorgarhRefs(html) {
    const m = labelMap(parseTables(html)), cs = lv(m, /^bse script code/), codes = cs && cs.match(/^\s*(\d{5,6})?\s*\/?\s*([A-Z0-9&\-]{2,20})?\s*$/);
    const sym = codes ? codes[2] || null : null, isinS = lv(m, /^isin$/), isin = isinS && isinS.match(/\bIN[A-Z0-9]{10}\b/);
    return { bseCode: codes ? codes[1] || null : null, nseSymbol: sym && !/^\d+$/.test(sym) ? sym : null, isin: isin ? isin[0] : null };
  }
  function parseChittorgarhDetail(html, pageUrl, now) {
    const tables = parseTables(html), m = labelMap(tables), secs = h2Sections(html), f = {};
    const [open, close] = parseDateRange(lv(m, /^ipo date|^issue date|^ipo open/), now), tt = parseTimetable(sectionOf(secs, /timetable/i), now);
    f.openDate = open || tt['ipo open'] || null; f.closeDate = close || tt['ipo close'] || null;
    f.listingDate = tt['listing'] || parseDate(lv(m, /^listing date|tentative listing/), now);
    f.allotmentDate = tt['allotment'] || parseDate(lv(m, /basis of allotment|tentative allotment/), now);
    f.refundDate = tt['refund'] || parseDate(lv(m, /initiation of refunds/), now);
    f.creditDate = tt['credit of shares'] || parseDate(lv(m, /credit of shares/), now);
    f.faceValue = parseNumber(lv(m, /^face value/));
    const band = parsePriceBand(lv(m, /^price band|^issue price/)); f.priceBandLow = band.low; f.priceBandHigh = band.high;
    const lot = lv(m, /^lot size/); f.lotSize = lot ? parseNumber(lot) : null;
    const listAt = (lv(m, /^listing at/) || '').toUpperCase(), wm = html.match(/What is the [^?]*\?<\/[^>]+>[\s\S]{0,400}/i);
    const sme = /SME|EMERGE/.test(listAt) || /\bSME IPO\b/i.test(stripTags(wm ? wm[0] : ''));
    if (listAt) { const ex = []; if (/BSE/.test(listAt)) ex.push(sme ? 'BSE_SME' : 'BSE'); if (/NSE/.test(listAt)) ex.push(sme ? 'NSE_EMERGE' : 'NSE'); if (ex.length) f.exchanges = ex; f.type = sme ? 'SME' : 'MAINBOARD'; }
    f.issueSizeCr = parseAggCrore(lv(m, /^total issue size/)); if (f.issueSizeCr == null) f.issueSizeCr = parseAggCrore(lv(m, /^issue size/));
    f.freshIssueCr = parseAggCrore(lv(m, /^fresh issue/)); f.ofsCr = parseAggCrore(lv(m, /^offer for sale/));
    const mc = html.match(/Market Cap(?:<sup>\*<\/sup>|\*)?<\/p>\s*<div[^>]*>\s*<span>([^<]*)/i);
    f.marketCapCr = parseCrore(mc ? mc[1] : null); if (f.marketCapCr == null) f.marketCapCr = parseCrore(lv(m, /market cap/));
    const reg = html.match(/class="registrar-name"[^>]*>([^<]{3,120})</i) || html.match(/<a[^>]*class="[^"]*registrar-name[^"]*"[^>]*>([^<]{3,120})</i);
    if (reg) f.registrarName = stripTags(reg[1]); else { const r2 = lv(m, /^registrar/); if (r2) f.registrarName = r2; }
    const ogm = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i), og = ogm && ogm[1];
    if (og && /\/images\/ipo\/.+-logo/i.test(og)) f.logoUrl = absUrl(og, CH_BASE);
    else for (const t of html.matchAll(/<img\b[^>]*>/gi)) { const src = attr(t[0], 'src') || attr(t[0], 'data-src'); if (src && /\/images\/ipo\/[^"']+-logo\.(png|jpe?g|webp|svg)/i.test(src) && !/prostocks|small/i.test(src)) { f.logoUrl = absUrl(src, CH_BASE); break; } }
    f.lots = parseLots(tables); f.reservation = parseReservation(tables); f.financials = parseFinancials(tables); f.kpis = parseKpis(tables);
    const lm = sectionOf(secs, /lead manager/i), olm = lm && lm.match(/<ol\b[\s\S]*?<\/ol>/i); f.leadManagers = listItems(olm ? olm[0] : null);
    const obj = sectionOf(secs, /objects? of the (?:issue|offer)/i);
    if (obj) f.objectsOfIssue = parseTables(obj).flatMap(t => t.slice(1)).filter(r => r.length >= 2 && /^\d+$/.test(r[0].text)).map(r => r[1].text).filter(Boolean);
    f.promoters = parsePromoters(html); const about = parseAbout(html); if (about) f.about = about;
    const contact = sectionOf(secs, /contact details/i), web = contact && contact.match(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*class="[^"]*registrar-website|<a\b[^>]*class="[^"]*registrar-website[^"]*"[^>]*href\s*=\s*["']([^"']+)["']/i);
    if (web) f.website = absUrl(web[1] || web[2], pageUrl);
    for (const a of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) { const text = stripTags(a[2]); if (/^rhp\b/i.test(text) && !f.rhpUrl) f.rhpUrl = absUrl(a[1], pageUrl); else if (/^drhp\b/i.test(text) && !f.drhpUrl) f.drhpUrl = absUrl(a[1], pageUrl); }
    const anchorDate = parseDate(lv(m, /^bid date$/), now) || tt['anchor investors bidding'] || parseDate(lv(m, /^anchor.*(date|bidding)/), now);
    let anchorAmt = parseNumber(lv(m, /^anchor portion/)); if (anchorAmt == null) anchorAmt = parseAggCrore(lv(m, /anchor.*(size|amount|portion)/));
    if (anchorDate || anchorAmt !== null) f.anchor = { date: anchorDate || null, amountCr: anchorAmt };
    const refs = parseChittorgarhRefs(html); if (refs.nseSymbol) f.symbol = refs.nseSymbol;
    return clean(f);
  }

  // ===================================================================================================== chittorgarh (subscription page)
  function chCategory(label) {
    const l = String(label).replace(/\s+/g, ' ').trim().toLowerCase(); if (!l) return null;
    if (/^anchor/.test(l)) return 'ANCHOR'; if (/^total qib/.test(l)) return 'QIB';
    if (/qib/.test(l) && /(ex\.?\s*anchor)/.test(l)) return 'QIB_EX_ANCHOR'; if (/^ex\.?\s*anchor/.test(l)) return 'QIB_EX_ANCHOR';
    if (/^qib|qualified/.test(l)) return 'QIB';
    if (/bnii|(nii|hni).*(>|above|more than)|^above/.test(l)) return 'BNII'; if (/snii|(nii|hni).*(<|below|less than)|^below/.test(l)) return 'SNII';
    if (/^total nii|^nii|non[\s-]*inst|^hni/.test(l)) return 'NII'; if (/retail|^rii|^individual/.test(l)) return 'RETAIL';
    if (/^emp/.test(l)) return 'EMPLOYEE'; if (/share\s*holder/.test(l)) return 'SHAREHOLDER'; if (/polic/.test(l)) return 'POLICYHOLDER'; if (/^total/.test(l)) return 'TOTAL';
    return null;
  }
  const MON3 = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const dateTexts = text => [...text.matchAll(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/g)].map(m => parseDate(`${m[1]} ${m[2]}, ${m[3]}`) || '').filter(Boolean);
  function parseIstAmPm(text) {
    const m = String(text).match(/\b([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)/i); if (!m) return null;
    const mo = MON3.indexOf(m[1].slice(0, 3).toLowerCase()); if (mo < 0) return null;
    let h = Number(m[4]) % 12; if (/pm/i.test(m[7])) h += 12;
    return new Date(Date.UTC(Number(m[3]), mo, Number(m[2]), h, Number(m[5]), Number(m[6] || 0)) - IST).toISOString().replace('.000Z', 'Z');
  }
  function dayLabelDate(label, win) {
    const m = label.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})\b/i); if (!m || !win.length) return null;
    const years = [...new Set(win.map(d => d.slice(0, 4)))], lo = win[0], hi = win[win.length - 1];
    for (const y of years) { const d = parseDate(`${m[1]} ${m[2]}, ${y}`); if (d && d >= addDays(lo, -1) && d <= addDays(hi, 1)) return d; }
    return null;
  }
  const numC = t => t === undefined || t === '' || /^[-–—]+$/.test(t) ? null : parseNumber(t);
  function parseLive(rows) { const out = []; for (const r of rows.slice(1)) { const code = chCategory((r[0] || {}).text || ''); if (!code || r.length < 4 || out.some(c => c.category === code)) continue; out.push({ category: code, times: numC((r[1] || {}).text), sharesOffered: numC((r[2] || {}).text), sharesBid: numC((r[3] || {}).text), applications: null, amountCr: numC((r[4] || {}).text) }); } return out; }
  function parseDaily(rows, win) {
    const keyOf = h => { const c = chCategory(h); return c === 'QIB' || c === 'QIB_EX_ANCHOR' ? 'qib' : c === 'NII' ? 'nii' : c === 'BNII' ? 'bnii' : c === 'SNII' ? 'snii' : c === 'RETAIL' ? 'retail' : c === 'EMPLOYEE' ? 'employee' : c === 'SHAREHOLDER' ? 'shareholder' : c === 'TOTAL' ? 'total' : null; };
    const cols = rows[0].map(c => keyOf(c.text.toLowerCase())), out = [];
    for (const r of rows.slice(1)) { const date = dayLabelDate(r[0].text, win); if (!date) continue; const row = { date, total: null, qib: null, nii: null, bnii: null, snii: null, retail: null, employee: null, shareholder: null }; cols.forEach((k, i) => { if (k && i > 0) row[k] = numC((r[i] || {}).text); }); out.push(row); }
    return out;
  }
  function parseFinal(tableHtml) {
    const trs = [...tableHtml.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map(t => t[0]);
    const cellsOf = tr => [...tr.matchAll(/<t([dh])\b([^>]*)>([\s\S]*?)<\/t\1>/gi)].map(c => { const sp = c[2].match(/colspan\s*=\s*["']?(\d+)/i); return { th: c[1].toLowerCase() === 'h', span: Number(sp ? sp[1] : 1), text: stripTags(c[3]) }; });
    const heads = trs.map(cellsOf).filter(cs => (cs.length && cs.every(c => c.th)) || (cs.length && cs[0].th)), hr = heads.slice(0, 2);
    if (!hr.length) return [];
    const top = hr[0], sub = hr.length === 2 ? hr[1] : [], leaves = []; let si = 0;
    for (const c of top.slice(1)) { if (c.span > 1 && sub.length) { for (let k = 0; k < c.span; k++) leaves.push((sub[si++] || {}).text || ''); } else leaves.push(c.text); }
    const cats = leaves.map(l => chCategory(l)), byCat = new Map();
    const cell = code => { let c = byCat.get(code); if (!c) { c = { category: code, times: null, sharesOffered: null, sharesBid: null, applications: null, amountCr: null }; byCat.set(code, c); } return c; };
    for (const tr of trs) {
      const cs = cellsOf(tr); if (!cs.length || cs[0].th) continue;
      const label = cs[0].text.toLowerCase(), vals = cs.slice(1).map(c => c.text);
      const field = /^no\. of applications/.test(label) ? 'applications' : /^no\. of shares applied/.test(label) ? 'sharesBid' : /^amount collected/.test(label) ? 'amountCr' : /^no\. of times/.test(label) ? 'times' : /^allocation/.test(label) ? 'sharesOffered' : null;
      if (!field) continue; vals.forEach((v, i) => { const code = cats[i]; if (code) cell(code)[field] = numC(v); });
    }
    return [...byCat.values()];
  }
  function parseChittorgarhSubscription(html) {
    const h1 = Math.max(0, html.search(/<h1/i)), top = stripTags(html.slice(h1, h1 + 6000)), win = dateTexts(top.slice(0, 600)).slice(0, 2);
    const tables = parseTables(html), tHtml = [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map(t => t[0]);
    let live = [], daily = [];
    for (const rows of tables) { const h0 = (rows[0] || []).map(c => c.text.toLowerCase()); if (!live.length && h0[0] === 'category' && h0.some(h => /subscription \(x\)/.test(h))) live = parseLive(rows); else if (!daily.length && h0[0] === 'date' && h0.length > 3) daily = parseDaily(rows, win); }
    let fin = []; const fi = tHtml.findIndex(t => /no\. of applications/i.test(t) && /no\. of times subscribed/i.test(t)); if (fi >= 0) fin = parseFinal(tHtml[fi]);
    const empty = c => c.times === null && c.sharesOffered === null && c.sharesBid === null && c.applications === null && c.amountCr === null;
    const cats = fin.filter(c => !empty(c)); for (const c of live) if (!cats.some(x => x.category === c.category)) cats.push(c);
    if (!cats.length && !daily.length) return null;
    const sub = { categories: cats, byDay: daily, source: 'AGGREGATOR' };
    for (const c of cats) { const k = CAT_SCALAR[c.category]; if (k && c.times !== null) sub[k] = round2(c.times); }
    const qx = cats.find(c => c.category === 'QIB_EX_ANCHOR'); if (qx && qx.times != null) sub.qib = round2(qx.times);
    const tc = cats.find(c => c.category === 'TOTAL'); if (tc && tc.applications != null) sub.applications = tc.applications;
    const am = html.match(/subscribed[^<]{0,400}?by\s+([A-Z][a-z]+ \d{1,2}, \d{4} \d{1,2}:\d{2}:\d{2} [AP]M)/i);
    sub.updatedAt = parseIstAmPm(stripTags(am ? am[1] : '')) || parseIstAmPm(top);
    return sub;
  }

  // ===================================================================================================== GMP (gmpwala / ipomaster)
  function cellText(rec, ...needles) { for (const re of needles) for (const [k, v] of Object.entries(rec)) if (re.test(k) && v.text) return v.text; return null; }
  function parseGmp(s) { if (!s) return null; const t = s.replace(/−/g, '-').trim(); if (/^[-–—]+$/.test(t) || /^(na|n\/a|--|tbd)$/i.test(t)) return null; return parseNumber(t); }
  function gmpRows(html, source, fetchedAt, stamp, zeroIsUnknown) {
    const out = [];
    for (const t of parseTables(html)) {
      const { headers, records } = tableToRecords(t); if (!headers.includes('ipo') || !headers.includes('gmp')) continue;
      for (const r of records) {
        const lm = r.ipo && r.ipo.html.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
        const raw = (lm ? lm[1] : (r.ipo ? r.ipo.text : '')).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').trim(), cd = cleanDisplayName(raw), name = cd.name;
        const gmp = parseGmp((cellText(r, /^gmp$/) || '').replace(/\(.*$/, ''));
        if (!name || gmp === null || (zeroIsUnknown && gmp === 0)) continue;
        const fields = { gmp, gmpUpdatedAt: stamp };
        const ty = cellText(r, /^type$/); if (ty) fields.typeHint = /sme/i.test(ty) ? 'SME' : 'MAINBOARD'; else if (cd.sme) fields.typeHint = 'SME';
        out.push({ source, name, fetchedAt, fields });
      }
    }
    return out;
  }
  function parseGmpwala(html, now, fetchedAt) { const m = html.match(/GMP updated\s+(\d{1,2} [A-Za-z]{3}),?\s+(\d{1,2}:\d{2})\s*IST/i); return gmpRows(html, 'gmpwala', fetchedAt, m ? parseIstDateTime(`${m[1].replace(' ', '-')} ${m[2]}`, now) : null, false); }
  function parseIpomaster(html, now, fetchedAt) { return gmpRows(html, 'ipomaster', fetchedAt, null, true); }

  // ===================================================================================================== bhavcopy / past issues / perf tracker
  const SERIES_RANK = { EQ: 0, SM: 0, BE: 1, BZ: 1, ST: 1, SZ: 1 };
  const bhavUrl = date => { const [y, m, d] = date.split('-'); return `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${d}${m}${y}.csv`; };
  function parseBhavcopy(csv, symbols) {
    const out = new Map(), lines = String(csv).split(/\r?\n/), head = (lines[0] || '').split(',').map(h => h.trim().toUpperCase()), ix = n => head.indexOf(n);
    const [iS, iSer, iO, iL, iC] = [ix('SYMBOL'), ix('SERIES'), ix('OPEN_PRICE'), ix('LAST_PRICE'), ix('CLOSE_PRICE')];
    if (iS < 0 || iSer < 0 || iC < 0) return out;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]; if (!line || line.startsWith('---')) continue;
      const c = line.split(','), symbol = (c[iS] || '').trim().toUpperCase(); if (!symbol || (symbols && !symbols.has(symbol))) continue;
      const series = (c[iSer] || '').trim().toUpperCase(), rank = SERIES_RANK[series]; if (rank === undefined) continue;
      const prev = out.get(symbol); if (prev && (SERIES_RANK[prev.series] != null ? SERIES_RANK[prev.series] : 9) <= rank) continue;
      out.set(symbol, { symbol, series, open: parseNumber(c[iO]), close: parseNumber(c[iC]), last: parseNumber(c[iL]) });
    }
    return out;
  }
  const MONU = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
  function nseDate(s) { const m = typeof s === 'string' ? s.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/) : null; return m && MONU[m[2].toUpperCase()] ? `${m[3]}-${MONU[m[2].toUpperCase()]}-${m[1].padStart(2, '0')}` : null; }
  function emptyHistoryIpo(name, type, year) {
    return { id: `${slugify(name)}-${year}`, name, type, exchanges: [], symbol: null, logoUrl: null, openDate: null, closeDate: null, listingDate: null, issuePrice: null, issueSizeCr: null, lotSize: null,
      subscriptionTotal: null, qib: null, nii: null, retail: null, gmpAtListing: null, listingOpen: null, listingClose: null, listingGainPercent: null, currentPrice: null, currentGainPercent: null, registrar: null };
  }
  const gainPct = (p, base) => p !== null && p != null && base !== null && base != null && base > 0 ? round2((p - base) / base * 100) : null;
  function deriveHist(h) { const lg = gainPct(h.listingOpen, h.issuePrice); if (lg !== null) h.listingGainPercent = lg; const cg = gainPct(h.currentPrice, h.issuePrice); if (cg !== null) h.currentGainPercent = cg; return h; }
  function parsePastIssues(json) {
    const rows = Array.isArray(json) ? json : (json && Array.isArray(json.data) ? json.data : []), out = new Map();
    for (const r of rows) {
      const st = String(r.securityType || ''); if (st !== 'Equity' && st !== 'SME') continue;
      const openDate = nseDate(r.ipoStartDate), raw = String(r.companyName || r.company || '').trim(); if (!raw || !openDate) continue;
      const name = cleanDisplayName(raw).name, h = emptyHistoryIpo(name, st === 'SME' ? 'SME' : 'MAINBOARD', Number(openDate.slice(0, 4)));
      h.exchanges = [st === 'SME' ? 'NSE_EMERGE' : 'NSE']; h.symbol = typeof r.symbol === 'string' && r.symbol ? r.symbol : null;
      h.openDate = openDate; h.closeDate = nseDate(r.ipoEndDate); h.listingDate = nseDate(r.listingDate);
      let price = parseNumber(r.issuePrice); if (price == null) price = parsePriceBand(r.priceRange).high; h.issuePrice = price !== null && price > 0 ? price : null;
      out.set(h.id, h);
    }
    return [...out.values()];
  }
  const posNum = v => { const n = parseNumber(v); return n !== null && n > 0 ? n : null; };
  function parseChPerformance(json) {
    const rows = json && json.reportTableData; if (!Array.isArray(rows)) return [];
    const out = [];
    for (const r of rows) {
      const name = cleanDisplayName(String(r.Company || '').replace(/<[^>]+>/g, ' ')).name; if (!name) continue;
      out.push({ name, slug: typeof r['~URLRewrite_Folder_Name'] === 'string' ? r['~URLRewrite_Folder_Name'] : null, chId: typeof r['~id'] === 'number' ? r['~id'] : null,
        symbol: String(r['~nse_symbol'] || '').trim() || null, bseCode: String(r['~bse_script_code'] || '').trim() || null, isin: String(r['~isin'] || '').trim() || null,
        listingDate: parseDate(String(r['~IPO_listing_date'] || '').slice(0, 10)), issuePrice: posNum(r['Issue Price (Rs.)']), issueSizeCr: posNum(r['Issue Size (Rs.cr.)']),
        listingClose: posNum(r['Listing Day Close (Rs.)']), currentPrice: posNum(r['Current Price (Rs.)']), listingGainClosePct: parseNumber(r['Listing Day Gain (%)']) });
    }
    return out;
  }
  function mergeHist(base, inc) { const out = Object.assign({}, base); for (const k of Object.keys(inc)) { const v = inc[k]; if (v === null || v === undefined || (Array.isArray(v) && !v.length)) continue; out[k] = v; } out.id = base.id; return deriveHist(out); }
  /** A live (merged) IPO → history entry (IPOEdge fromDetail). */
  function fromDetail(d) {
    const year = Number((d.openDate || d.closeDate || d.listingDate || '').slice(0, 4)) || new Date().getUTCFullYear(), h = emptyHistoryIpo(d.name, d.type, year), s = d.subscription || {};
    Object.assign(h, { id: d.id, exchanges: d.exchanges, symbol: d.symbol, logoUrl: d.logoUrl, openDate: d.openDate, closeDate: d.closeDate, listingDate: d.listingDate, issuePrice: d.priceBandHigh, issueSizeCr: d.issueSizeCr, lotSize: d.lotSize,
      subscriptionTotal: s.total != null ? s.total : d.subscriptionTotal, qib: s.qib != null ? s.qib : null, nii: s.nii != null ? s.nii : null, retail: s.retail != null ? s.retail : null, listingOpen: d.listingPrice, listingClose: d.listingClose != null ? d.listingClose : null, currentPrice: d.currentPrice, listingGainPercent: d.listingGainPercent, registrar: d.registrar });
    const lg = [...(d.gmpHistory || [])].reverse().find(g => g.gmp !== null && (!d.listingDate || g.date <= d.listingDate)); h.gmpAtListing = lg ? lg.gmp : null;
    return deriveHist(h);
  }

  // ===================================================================================================== news (Google News RSS)
  function parseNewsRss(xml, max = 12) {
    const out = [];
    for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const it = m[1], g = re => { const x = it.match(re); return x ? decodeEntities(x[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim() : ''; };
      let title = g(/<title>([\s\S]*?)<\/title>/i); const src = g(/<source[^>]*>([\s\S]*?)<\/source>/i), link = g(/<link>([\s\S]*?)<\/link>/i), pub = g(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      if (src && title.endsWith(' - ' + src)) title = title.slice(0, -(src.length + 3));
      if (!title) continue; const t = Date.parse(pub);
      out.push({ title, src, link: /^https?:\/\//.test(link) ? link : null, t: isFinite(t) ? t : null });
      if (out.length >= max) break;
    }
    return out;
  }
  const newsQuery = name => `"${cleanDisplayName(name).name.replace(/\b(Limited|Ltd\.?)\b/gi, '').trim()}" IPO`;

  // ===================================================================================================== merge (IPOEdge merge.ts)
  const DEFAULT_ORDER = ['nse', 'nsedetail', 'bse', 'nsequote', 'chittorgarh', 'chsub', 'investorgain', 'ipowatch', 'gmpwala', 'ipomaster'];
  const GMP_ONLY = ['gmpwala', 'ipomaster'];
  const GMP_MAX_AGE_MS = 3 * 864e5, RETENTION_DAYS = 60;
  const FIELD_ORDER = {
    gmp: ['gmpwala', 'ipomaster', 'investorgain', 'ipowatch'], gmpUpdatedAt: ['gmpwala', 'ipomaster', 'investorgain', 'ipowatch'],
    listingPrice: ['nsequote', 'nse', 'investorgain', 'ipowatch', 'chittorgarh'], currentPrice: ['nsequote', 'nse'], listingClose: ['nsequote'],
    logoUrl: ['chittorgarh', 'ipowatch'], registrarName: ['chittorgarh', 'nse', 'nsedetail', 'bse'], type: ['nse', 'nsedetail', 'bse', 'chittorgarh', 'investorgain', 'ipowatch'],
  };
  const orderFor = key => FIELD_ORDER[key] || DEFAULT_ORDER;
  const present = v => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0) && v !== '';
  const oi = s => DEFAULT_ORDER.indexOf(s);
  function clusterRecords(records, al = ALIASES) {
    const sorted = [...records].sort((a, b) => oi(a.source) - oi(b.source)), clusters = [];
    for (const r of sorted) {
      const sym = r.fields.symbol || (r.ref && r.ref.symbol);
      let target = clusters.find(c => c.some(x => x.source === r.source && canonicalKey(x.name, al) === canonicalKey(r.name, al)));
      if (!target) target = clusters.find(c => c.some(x => (sym && (x.fields.symbol || (x.ref && x.ref.symbol)) === sym) || namesMatch(x.name, r.name, al)));
      if (target) target.push(r); else clusters.push([r]);
    }
    return clusters;
  }
  function pick(cluster, key) {
    const order = orderFor(key), cands = cluster.filter(r => present(r.fields[key]));
    cands.sort((a, b) => { const ia = order.indexOf(a.source), ib = order.indexOf(b.source); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || String(b.fetchedAt).localeCompare(String(a.fetchedAt)); });
    const c = cands.find(r => order.includes(r.source)); return c ? { value: c.fields[key], rec: c } : null;
  }
  const emptySubscription = () => ({ updatedAt: null, total: null, qib: null, nii: null, bnii: null, snii: null, retail: null, employee: null, shareholder: null, policyholder: null, categories: [], byDay: [], applications: null, source: null });
  function emptyDetail() {
    return { symbol: null, logoUrl: null, type: 'MAINBOARD', exchanges: [], openDate: null, closeDate: null, allotmentDate: null, refundDate: null, creditDate: null, listingDate: null,
      priceBandLow: null, priceBandHigh: null, lotSize: null, issueSizeCr: null, gmp: null, gmpUpdatedAt: null, gmpLow: null, gmpHigh: null, estListingPrice: null, gmpPercent: null,
      subscriptionTotal: null, subscriptionUpdatedAt: null, listingPrice: null, listingClose: null, currentPrice: null, listingGainPercent: null, registrar: null,
      about: null, faceValue: null, freshIssueCr: null, ofsCr: null, marketCapCr: null, lots: [], reservation: [], subscription: emptySubscription(), gmpHistory: [], financials: [],
      kpis: { roePercent: null, rocePercent: null, debtToEquity: null, pePost: null, patMarginPercent: null }, anchor: null, leadManagers: [], promoters: [], objectsOfIssue: [],
      website: null, rhpUrl: null, drhpUrl: null, chUrl: null, sources: [] };
  }
  const SCALARS = ['symbol', 'logoUrl', 'openDate', 'closeDate', 'allotmentDate', 'refundDate', 'creditDate', 'listingDate', 'priceBandLow', 'priceBandHigh', 'lotSize', 'issueSizeCr', 'listingPrice', 'listingClose', 'currentPrice', 'about', 'faceValue', 'freshIssueCr', 'ofsCr', 'marketCapCr', 'website', 'rhpUrl', 'drhpUrl', 'anchorShares'];
  const ARRAYS = ['lots', 'reservation', 'financials', 'leadManagers', 'promoters', 'objectsOfIssue'];
  const SUB_KEYS = ['updatedAt', 'total', 'qib', 'nii', 'bnii', 'snii', 'retail', 'employee', 'shareholder', 'policyholder', 'applications'];
  const CAT_FILL = ['times', 'sharesOffered', 'sharesBid', 'applications', 'amountCr'];
  const KPI_KEYS = ['roePercent', 'rocePercent', 'debtToEquity', 'pePost', 'patMarginPercent'];
  function mergeCluster(cluster, opts) {
    const now = opts.now, al = opts.aliases || ALIASES, d = emptyDetail(), prov = [], note = (field, rec) => prov.push({ field, source: rec.source, fetchedAt: rec.fetchedAt });
    const named = [...cluster].sort((a, b) => oi(a.source) - oi(b.source)); d.name = named[0].name;
    for (const k of SCALARS.concat(ARRAYS)) { const p = pick(cluster, k); if (p) { d[k] = p.value; note(k, p.rec); } }
    const nowMs = toDate(now).getTime(), quoted = cluster.filter(r => r.fields.gmp != null && !(nowMs - Date.parse(r.fetchedAt) > GMP_MAX_AGE_MS));
    const g = pick(quoted, 'gmp'), quotes = quoted.map(r => r.fields.gmp);
    d.gmpLow = quotes.length ? Math.min(...quotes) : null; d.gmpHigh = quotes.length ? Math.max(...quotes) : null;
    if (g) { d.gmp = g.value; d.gmpUpdatedAt = g.rec.fields.gmpUpdatedAt || null; d.gmpSource = g.rec.source; } else { d.gmp = null; d.gmpUpdatedAt = null; }
    const hi = pick(cluster, 'priceBandHigh');
    if (hi) { d.priceBandHigh = hi.value; const ls = hi.rec.fields.priceBandLow; if (ls != null) d.priceBandLow = ls; else { const lo = pick(cluster, 'priceBandLow'); d.priceBandLow = lo && lo.value <= (d.priceBandHigh != null ? d.priceBandHigh : Infinity) ? lo.value : null; } }
    const ex = []; for (const r of named) for (const e of r.fields.exchanges || []) if (!ex.includes(e)) ex.push(e); d.exchanges = ex;
    const t = pick(cluster, 'type');
    if (t) { d.type = t.value; note('type', t.rec); }
    else if (ex.length) d.type = ex.some(e => e.endsWith('SME') || e === 'NSE_EMERGE') ? 'SME' : 'MAINBOARD';
    else { const th = cluster.map(r => r.fields.typeHint).find(Boolean); d.type = th || 'MAINBOARD'; }
    const rn = pick(cluster, 'registrarName'); if (rn) { d.registrar = normalizeRegistrar(rn.value); note('registrar', rn.rec); }
    // subscription: exchange snapshots first (SME: chittorgarh's full table first), aggregators fill gaps
    const sub = emptySubscription();
    const smeTable = r => d.type === 'SME' && r.source === 'chsub' && !!(r.fields.subscription && (r.fields.subscription.categories || []).some(c => c.category === 'TOTAL' && c.times !== null));
    const grp = r => r.source === 'nse' || r.source === 'nsedetail' ? 0 : r.source === 'bse' ? 1 : 2;
    const subOrder = cluster.filter(r => r.fields.subscription).sort((a, b) => Number(smeTable(b)) - Number(smeTable(a)) || grp(a) - grp(b) || (grp(a) <= 1 ? String(b.fetchedAt).localeCompare(String(a.fetchedAt)) : 0) || oi(a.source) - oi(b.source));
    for (const key of SUB_KEYS) for (const r of subOrder) { const v = r.fields.subscription[key]; if (v !== null && v !== undefined) { sub[key] = v; break; } }
    const cats = [], anchorKnown = cluster.some(r => r.fields.anchor || (r.fields.subscription && (r.fields.subscription.categories || []).some(c => c.category === 'ANCHOR' || c.category === 'QIB_EX_ANCHOR')));
    for (const r of subOrder) for (const c0 of r.fields.subscription.categories || []) {
      const c = anchorKnown && grp(r) < 2 && c0.category === 'QIB' ? Object.assign({}, c0, { category: 'QIB_EX_ANCHOR' }) : c0;
      const have = cats.find(x => x.category === c.category); if (!have) { cats.push(Object.assign({}, c)); continue; }
      for (const k of CAT_FILL) if (have[k] === null && c[k] !== null && c[k] !== undefined) have[k] = c[k];
    }
    sub.categories = cats;
    const top = subOrder.find(r => (r.fields.subscription.categories || []).length) || subOrder[0];
    sub.source = top ? (top.fields.subscription.source || (grp(top) === 2 ? 'AGGREGATOR' : top.source === 'bse' ? 'BSE' : 'NSE')) : null;
    const days = new Map(); for (const r of [...subOrder].reverse()) for (const x of r.fields.subscription.byDay || []) days.set(x.date, Object.assign({}, days.get(x.date) || {}, x));
    sub.byDay = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
    d.subscription = sub; d.subscriptionTotal = sub.total; d.subscriptionUpdatedAt = sub.updatedAt; if (subOrder[0]) note('subscription', subOrder[0]);
    for (const key of KPI_KEYS) for (const r of named) { const v = r.fields.kpis && r.fields.kpis[key]; if (v !== null && v !== undefined) { d.kpis[key] = v; break; } }
    const an = pick(cluster, 'anchor'); if (an) { d.anchor = an.value; note('anchor', an.rec); }
    const ch = cluster.find(r => r.source === 'chittorgarh' && r.ref && r.ref.url); if (ch) d.chUrl = ch.ref.url;
    const ns = cluster.find(r => (r.source === 'nse' || r.source === 'nsedetail') && r.ref && r.ref.series); if (ns) d.nseSeries = ns.ref.series;
    d.status = deriveStatus(Object.assign({}, d, { hasListingPrice: d.listingPrice !== null }), now);
    if (d.gmp !== null && d.priceBandHigh !== null) { d.estListingPrice = round2(d.priceBandHigh + d.gmp); d.gmpPercent = d.priceBandHigh > 0 ? round2(d.gmp / d.priceBandHigh * 100) : null; }
    if (d.status === 'LISTED' && d.listingPrice !== null && d.priceBandHigh && d.priceBandHigh > 0) d.listingGainPercent = round2((d.listingPrice - d.priceBandHigh) / d.priceBandHigh * 100);
    const key = canonicalKey(d.name, al), year = (d.openDate || d.closeDate || d.listingDate || istDate(now)).slice(0, 4);
    d.id = (opts.idMap && opts.idMap[key]) || `${slugify(d.name)}-${year}`; if (opts.idMap) opts.idMap[key] = d.id;
    d.sources = prov; return d;
  }
  const referenceDate = d => d.listingDate || d.allotmentDate || d.closeDate || d.openDate;
  function withinRetention(d, now) { const ref = referenceDate(d); if (!ref) return d.status === 'UPCOMING'; return ref >= addDays(istDate(now), -RETENTION_DAYS); }
  const RANK = { OPEN: 0, UPCOMING: 1, CLOSED: 2, ALLOTTED: 3, LISTED: 4 };
  function mergeAll(records, opts) {
    const al = opts.aliases || ALIASES, used = new Set(), out = [];
    for (const c of clusterRecords(records, al)) {
      if (!c.some(r => r.source !== 'nsequote' && !GMP_ONLY.includes(r.source))) continue;
      const d = mergeCluster(c, opts);
      if (/\b(invit|reit)\b/i.test(d.name)) continue;
      if (!withinRetention(d, opts.now)) continue;
      let id = d.id, n = 2; while (used.has(id)) id = `${d.id}-${n++}`; d.id = id; used.add(id); out.push(d);
    }
    out.sort((a, b) => RANK[a.status] - RANK[b.status] || (a.openDate || '9999').localeCompare(b.openDate || '9999'));
    return out;
  }
  /** Keep the day-wise subscription snapshots and one GMP per IST day across refreshes (only observed values). */
  function carryHistory(prev, next, now) {
    const today = istDate(now), byDay = new Map();
    for (const x of (prev && prev.subscription && prev.subscription.byDay) || []) byDay.set(x.date, x);
    for (const x of next.subscription.byDay) byDay.set(x.date, Object.assign({}, byDay.get(x.date) || {}, x));
    const s = next.subscription;
    if (next.status === 'OPEN' && (s.total !== null || s.qib !== null || s.retail !== null)) byDay.set(today, Object.assign({}, byDay.get(today) || {}, { date: today, total: s.total, qib: s.qib, nii: s.nii, bnii: s.bnii, snii: s.snii, retail: s.retail, employee: s.employee, shareholder: s.shareholder }));
    const gh = [...((prev && prev.gmpHistory) || [])];
    if (next.gmp !== null && next.status !== 'LISTED') { const i = gh.findIndex(x => x.date === today); const e = { date: today, gmp: next.gmp, low: next.gmpLow, high: next.gmpHigh }; if (i >= 0) gh[i] = e; else gh.push(e); }
    gh.sort((a, b) => a.date.localeCompare(b.date));
    return Object.assign({}, next, { subscription: Object.assign({}, next.subscription, { byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-30) }), gmpHistory: gh.slice(-60) });
  }
  function carryForward(prev, next, now) {
    const cutoff = addDays(istDate(now), -RETENTION_DAYS), have = new Set(next.map(r => canonicalKey(r.name)));
    return next.concat(prev.filter(r => { if (have.has(canonicalKey(r.name))) return false; const f = r.fields, ref = f.listingDate || f.allotmentDate || f.closeDate || f.openDate; return !!ref && ref >= cutoff; }));
  }

  // ===================================================================================================== app logic (IPOEdge android util)
  const STATUS_LABEL = { UPCOMING: 'Upcoming', OPEN: 'Open', CLOSED: 'Closed', ALLOTTED: 'Allotment due', LISTED: 'Listed' };
  const statusLabel = s => STATUS_LABEL[s] || '—';
  const MSHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dateShort = iso => { if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—'; return `${+iso.slice(8, 10)} ${MSHORT[+iso.slice(5, 7) - 1]}`; };
  function keyDateLine(ipo, today) {
    const C = { UPCOMING: [['Opens', 'Opens today', ipo.openDate]], OPEN: [['Closes', 'Closes today', ipo.closeDate], ['Allotment', 'Allotment today', ipo.allotmentDate]],
      CLOSED: [['Allotment', 'Allotment today', ipo.allotmentDate], ['Lists', 'Lists today', ipo.listingDate]], ALLOTTED: [['Lists', 'Lists today', ipo.listingDate]], LISTED: [['Listed', 'Listed today', ipo.listingDate]] }[ipo.status] || [];
    for (const [label, tl, iso] of C) { if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) continue; return iso === today ? tl : `${label} ${dateShort(iso)}`; }
    return null;
  }
  const TABS = { OPEN: s => s === 'OPEN', UPCOMING: s => s === 'UPCOMING', ALLOTMENT: s => s === 'CLOSED' || s === 'ALLOTTED', LISTED: s => s === 'LISTED' };
  const matchesQuery = (ipo, q) => { q = String(q || '').trim().toLowerCase(); return !q || ipo.name.toLowerCase().includes(q) || (ipo.symbol || '').toLowerCase().includes(q); };
  function sortFor(tab, list) {
    const far = '9999-12-31', past = '1970-01-01';
    if (tab === 'OPEN') return [...list].sort((a, b) => (a.closeDate || far).localeCompare(b.closeDate || far));
    if (tab === 'UPCOMING') return [...list].sort((a, b) => (a.openDate || far).localeCompare(b.openDate || far));
    if (tab === 'ALLOTMENT') return [...list].sort((a, b) => (b.allotmentDate || b.closeDate || past).localeCompare(a.allotmentDate || a.closeDate || past));
    return [...list].sort((a, b) => (b.listingDate || past).localeCompare(a.listingDate || past));
  }
  function descNullsLast(list, key) { const have = list.filter(x => { const v = key(x); return v != null && isFinite(v); }), miss = list.filter(x => { const v = key(x); return !(v != null && isFinite(v)); }); return have.sort((a, b) => key(b) - key(a)).concat(miss); }
  function homeSort(list, sort, today) {
    if (sort === 'GMP') return descNullsLast([...list], x => x.gmpPercent);
    if (sort === 'SUBS') return descNullsLast([...list], x => x.subscriptionTotal);
    if (sort === 'SIZE') return descNullsLast([...list], x => x.issueSizeCr);
    if (sort === 'SCORE') return descNullsLast([...list], x => x.rating && x.rating.score);
    if (sort === 'CLOSING') { const b = i => !i.closeDate ? 2 : i.closeDate < today ? 1 : 0; return [...list].sort((x, y) => b(x) - b(y) || (x.closeDate || '').localeCompare(y.closeDate || '')); }
    return list;
  }
  const SUMMARY = { OPEN_NOW: (i, t) => i.status === 'OPEN', CLOSING_TODAY: (i, t) => i.status === 'OPEN' && i.closeDate === t, ALLOTMENT_TODAY: (i, t) => i.allotmentDate === t, LISTING_TODAY: (i, t) => i.listingDate === t, OPENING_TODAY: (i, t) => i.openDate === t };
  function summaryCounts(ipos, today) { const o = {}; for (const k in SUMMARY) o[k] = ipos.filter(i => SUMMARY[k](i, today)).length; return o; }
  const currentGainPercent = ipo => ipo.currentPrice == null || ipo.priceBandHigh == null || ipo.priceBandHigh <= 0 || !isFinite(ipo.currentPrice) ? null : (ipo.currentPrice - ipo.priceBandHigh) / ipo.priceBandHigh * 100;
  const isGmpLive = ipo => ipo.status !== 'LISTED';
  const profitPerLot = ipo => ipo.gmp == null || ipo.lotSize == null || !(ipo.lotSize > 0) ? null : ipo.gmp * ipo.lotSize;
  const quoteRange = ipo => ipo.gmpLow == null || ipo.gmpHigh == null || !(ipo.gmpLow < ipo.gmpHigh) ? null : `₹${fmtNum(ipo.gmpLow)} to ₹${fmtNum(ipo.gmpHigh)}`;
  function fmtNum(x) { return Number.isInteger(x) ? String(x) : String(round2(x)); }
  function gmpRows2(ipos, type, sort) {
    const live = ipos.filter(i => isGmpLive(i) && (type === 'ALL' || !type || i.type === type)), q = live.filter(i => i.gmp != null), u = live.filter(i => i.gmp == null);
    const s = sort === 'PROFIT' ? descNullsLast(q, profitPerLot) : sort === 'LISTING' ? [...q].sort((a, b) => (a.listingDate || '9999').localeCompare(b.listingDate || '9999')) : descNullsLast(q, i => i.gmpPercent);
    return s.concat(u.sort((a, b) => (a.openDate || '9999').localeCompare(b.openDate || '9999')));
  }
  function historyStats(list) {
    const gains = list.map(x => x.listingGainPercent).filter(x => x != null && isFinite(x));
    if (!gains.length) return { count: list.length, withGain: 0, averageGain: null, medianGain: null, positivePercent: null };
    const s = [...gains].sort((a, b) => a - b), n = s.length, med = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
    return { count: list.length, withGain: n, averageGain: gains.reduce((a, b) => a + b, 0) / n, medianGain: med, positivePercent: gains.filter(g => g > 0).length * 100 / n };
  }
  function historySort(list, sort) {
    if (sort === 'GAIN') return descNullsLast([...list], x => x.listingGainPercent);
    if (sort === 'SUBS') return descNullsLast([...list], x => x.subscriptionTotal);
    if (sort === 'SIZE') return descNullsLast([...list], x => x.issueSizeCr);
    if (sort === 'NOW') return descNullsLast([...list], x => x.currentGainPercent);
    return [...list].sort((a, b) => (b.listingDate || b.closeDate || '1970').localeCompare(a.listingDate || a.closeDate || '1970'));
  }
  function allotEstimate(segment, cat, lotSize, per) {
    if (!cat || lotSize == null || !(lotSize > 0) || !(per > 0)) return null;
    const off = cat.sharesOffered, apps = cat.applications; if (off == null || apps == null || !(off > 0) || !(apps > 0)) return null;
    const lots = Math.floor(off / lotSize); if (lots <= 0) return null;
    return { segment, lotsAvailable: lots, applications: apps, chancePercent: Math.min(100, lots / (apps * per) * 100) };
  }
  const catOf = (sub, name) => sub && (sub.categories || []).find(c => c.category === name);
  function allotRetail(sub, lotSize, lots) { const r = (lots || []).find(l => l.category === 'RETAIL'), per = r && r.minLots > 0 ? r.minLots : 1; return allotEstimate('Retail', catOf(sub, 'RETAIL'), lotSize, per); }
  function allotSHni(sub, lotSize, lots) { const r = (lots || []).find(l => l.category === 'S_HNI'); if (!r || !(r.minLots > 0)) return null; return allotEstimate('sHNI', catOf(sub, 'SNII'), lotSize, r.minLots); }
  function listingGain(lots, lotSize, est, issue) {
    if (lots == null || lots <= 0 || lotSize == null || lotSize <= 0 || est == null || issue == null || isNaN(est) || isNaN(issue)) return null;
    const q = lots * lotSize; return { invested: q * issue, gain: q * (est - issue), gainPercent: issue > 0 ? (est - issue) / issue * 100 : null };
  }
  function allotmentSummaryLine(allotted, confirmed, total) { if (confirmed === 0) return 'No result yet'; if (confirmed < total) return `${allotted} allotted, ${total - confirmed} not confirmed yet`; return `${allotted} of ${total} allotted`; }
  /** Background notifications (IPOEdge AlertPlanner + "last day"): one per (kind, IPO) ever. */
  function planAlerts(prevStatus, current, tracked, today, sent) {
    const out = [];
    for (const ipo of current) {
      if (!tracked.has(ipo.id)) continue;
      if (ipo.openDate === today && (ipo.status === 'OPEN' || ipo.status === 'UPCOMING')) {
        const parts = [ipo.priceBandHigh != null ? `Price band ₹${ipo.priceBandLow != null && ipo.priceBandLow !== ipo.priceBandHigh ? fmtNum(ipo.priceBandLow) + '–' : ''}${fmtNum(ipo.priceBandHigh)}` : null, ipo.closeDate ? `Closes ${dateShort(ipo.closeDate)}` : null].filter(Boolean);
        out.push({ ipoId: ipo.id, kind: 'OPENS_TODAY', title: `${ipo.name} IPO opens today`, body: parts.join(' · ') || 'Subscription opens today' });
      }
      if (ipo.status === 'OPEN' && ipo.closeDate === today && ipo.openDate !== today) out.push({ ipoId: ipo.id, kind: 'LAST_DAY', title: `${ipo.name} IPO closes today`, body: 'Last day to apply. UPI mandates must be approved by 5 PM IST.' });
      const prev = prevStatus[ipo.id];
      if (ipo.status === 'ALLOTTED' && prev && prev !== 'ALLOTTED' && prev !== 'LISTED') out.push({ ipoId: ipo.id, kind: 'ALLOTMENT_OUT', title: `${ipo.name} allotment is due`, body: 'Results usually appear by evening. Open IPOs → Check allotment.' });
      if (ipo.listingDate === today) out.push({ ipoId: ipo.id, kind: 'LISTING_DAY', title: `${ipo.name} lists today`, body: ipo.estListingPrice != null ? `Estimated listing ₹${fmtNum(ipo.estListingPrice)} (unofficial GMP)` : 'Lists on the exchange today' });
    }
    return out.filter(a => !sent.has(`${a.kind}:${a.ipoId}`));
  }
  /** UPI mandate reminder: 3 PM IST on the close day, or now if 3–5 PM, null after 5 PM / unknown date. */
  function upiFireAt(closeDate, nowMs) {
    if (!closeDate || !/^\d{4}-\d{2}-\d{2}$/.test(closeDate)) return null;
    const [y, m, d] = closeDate.split('-').map(Number), target = Date.UTC(y, m - 1, d, 15, 0) - IST, deadline = Date.UTC(y, m - 1, d, 17, 0) - IST;
    if (nowMs >= deadline) return null; return nowMs < target ? target : nowMs;
  }
  // PAN helpers (IPOEdge Pan.kt / PanUtil.kt)
  const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
  const panNormalize = raw => String(raw || '').trim().toUpperCase();
  const panValid = pan => PAN_RE.test(pan);
  const panMask = pan => pan && pan.length === 10 ? pan.slice(0, 5) + '****' + pan.slice(9) : '**********';
  const panRedact = (text, pan) => !pan ? text : String(text).split(new RegExp(pan, 'ig')).join(panMask(pan));
  // registrar issue matching (IssueMatcher.kt)
  const IM_STOP = new Set(['limited', 'ltd', 'ipo', 'sme']);
  const imTokens = n => String(n).toLowerCase().replace(/&/g, ' ').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(t => t && !IM_STOP.has(t));
  const imNormalize = n => imTokens(n).join(' ');
  function imScore(a, b) { const ta = new Set(imTokens(a)), tb = new Set(imTokens(b)); if (!ta.size || !tb.size) return 0; let c = 0; for (const t of ta) if (tb.has(t)) c++; return c / Math.max(ta.size, tb.size); }
  function imBest(name, issues) {
    const want = imNormalize(name); if (!want) return null;
    const uniq = cands => cands.length === 1 ? cands[0] : new Set(cands.map(c => c.issueId)).size === 1 ? cands[0] : null;
    const exact = issues.filter(i => imNormalize(i.issueName) === want); if (exact.length) return uniq(exact);
    const sc = issues.map(i => [i, imScore(name, i.issueName)]).filter(x => x[1] >= 0.8); if (!sc.length) return null;
    const top = Math.max(...sc.map(x => x[1])); return uniq(sc.filter(x => x[1] === top).map(x => x[0]));
  }

  // ===================================================================================================== features + rating
  /** Decision-point features of one IPO from what the phone knows now. Unknown → null (never 0). */
  function features(ipo, ctx = {}) {
    const s = ipo.subscription || {}, today = ctx.today || istDate(ctx.now), gh = (ipo.gmpHistory || []).filter(g => g.gmp != null);
    const band = ipo.priceBandHigh, gp = ipo.gmpPercent != null ? ipo.gmpPercent : (ipo.gmp != null && band > 0 ? ipo.gmp / band * 100 : null);
    let gmpTrend = null; // change of GMP% over the last ~3 observed days (pp)
    if (gh.length >= 2 && band > 0) { const last = gh[gh.length - 1], ref = gh.find(g => g.date >= addDays(last.date, -3)) || gh[0]; if (ref !== last) gmpTrend = round2((last.gmp - ref.gmp) / band * 100); }
    let day = null; if (ipo.openDate && ipo.closeDate && today >= ipo.openDate) { day = Math.min(daysBetween(ipo.openDate, today) + 1, 9); }
    const ofsPct = ipo.issueSizeCr > 0 && ipo.ofsCr != null ? round2(Math.min(100, ipo.ofsCr / ipo.issueSizeCr * 100)) : (ipo.freshIssueCr != null && ipo.ofsCr != null && ipo.freshIssueCr + ipo.ofsCr > 0 ? round2(ipo.ofsCr / (ipo.freshIssueCr + ipo.ofsCr) * 100) : null);
    const fin = (ipo.financials || []).filter(f => f.revenueCr != null || f.patCr != null);
    // growth only between two full years: same period-end (e.g. "31 Mar"), so a half-year stub is never compared with a full year
    const endOf = f => String(f.period || '').replace(/\b(19|20)\d{2}\b/, '').trim().toLowerCase(), grp = {};
    for (const f of fin) (grp[endOf(f)] = grp[endOf(f)] || []).push(f);
    const fy = Object.values(grp).filter(g => g.length >= 2).sort((a, b) => b.length - a.length)[0] || [];
    const lastF = fy[0] || fin[0] || null, prevF = fy[1] || null;
    const patGrowth = lastF && prevF && lastF.patCr != null && prevF.patCr != null && prevF.patCr > 0 ? round2((lastF.patCr - prevF.patCr) / prevF.patCr * 100) : null;
    return {
      gmpPct: gp != null ? round2(gp) : null, gmpTrend, gmpDays: gh.length,
      total: s.total != null ? s.total : ipo.subscriptionTotal != null ? ipo.subscriptionTotal : null, qib: s.qib != null ? s.qib : null, nii: s.nii != null ? s.nii : null, retail: s.retail != null ? s.retail : null,
      day, closed: ipo.status !== 'UPCOMING' && ipo.status !== 'OPEN' || (ipo.closeDate != null && ipo.closeDate < today),
      sizeCr: ipo.issueSizeCr != null ? ipo.issueSizeCr : null, ofsPct, pe: ipo.kpis && ipo.kpis.pePost != null ? ipo.kpis.pePost : null,
      sme: ipo.type === 'SME' ? 1 : 0, lender: /\b(finance|financial|fin|finserv|bank|credit|capital|microfin|housing|lending|nbfc|holdings)\b/i.test(ipo.name) ? 1 : 0, anchor: ipo.anchor && ipo.anchor.amountCr != null ? 1 : 0,
      patLatest: lastF ? lastF.patCr : null, patGrowth, roe: ipo.kpis && ipo.kpis.roePercent != null ? ipo.kpis.roePercent : null, de: ipo.kpis && ipo.kpis.debtToEquity != null ? ipo.kpis.debtToEquity : null,
      regime: ctx.regime || null,
    };
  }
  const sigmoid = z => 1 / (1 + Math.exp(-z));
  const TRANSFORM = { log1p: x => Math.log1p(Math.max(0, x)), slog: x => Math.sign(x) * Math.log1p(Math.abs(x)), lin: x => x };
  function bucketOf(buckets, x) { if (x == null || !isFinite(x)) return null; return buckets.find(b => (b.min == null || x >= b.min) && (b.max == null || x < b.max)) || null; }
  /** Fundamentals checklist that separates "Apply" (ok to hold) from "Apply for listing gains" (sell on listing). */
  function holdChecks(f) {
    const c = [];
    if (f.patLatest != null) c.push({ ok: f.patLatest > 0, t: f.patLatest > 0 ? 'Profitable in the latest year' : 'Loss-making in the latest year' });
    if (f.patGrowth != null) c.push({ ok: f.patGrowth >= 10, t: `PAT growth ${f.patGrowth >= 0 ? '+' : ''}${Math.round(f.patGrowth)}% y/y` });
    if (f.pe != null) c.push({ ok: f.pe > 0 && f.pe <= 45, t: `P/E ${round2(f.pe)} post-issue${f.pe > 45 ? ' (expensive)' : ''}` });
    if (f.ofsPct != null) c.push({ ok: f.ofsPct <= 50, t: f.ofsPct >= 99 ? 'Pure offer for sale (no money to the company)' : `${Math.round(f.ofsPct)}% offer for sale` });
    if (f.de != null && !f.lender) c.push({ ok: f.de <= 1, t: `Debt/equity ${round2(f.de)}` });
    return c;
  }
  /**
   * Score one IPO with a model (bundled www/ipo_model.json or the phone's measured LDB 'ipo_model').
   *  kind 'prior'    — published bucket odds (GMP %, total subscription), not measured by this app.
   *  kind 'measured' — logistic model fitted walk-forward on this phone's dataset; bands carry out-of-sample odds.
   * → { score 0–100, p, verdict, band, basis, provisional, why[], checks[], expGain }
   */
  function rate(ipo, model, ctx = {}) {
    const f = features(ipo, ctx), why = [], checks = holdChecks(f);
    if (!model) return { score: null, verdict: 'No model', why: ['Model not loaded'], checks, f };
    if (ipo.status === 'LISTED') return { score: null, verdict: 'Listed', why: [], checks, f, basis: model.kind };
    const provisional = !f.closed && !(f.day != null && f.day >= (model.decisionDay || 3)) && !(f.total != null && f.day != null && f.day >= 2);
    let p = null, expGain = null, band = null;
    if (model.kind === 'measured' && model.logit) {
      const L = model.logit; let z = L.b, used = 0;
      for (const ft of L.features) { const x = f[ft.key]; if (x == null || !isFinite(x)) continue; const tx = TRANSFORM[ft.tf || 'lin'](x); z += ft.w * (tx - ft.mu) / (ft.sd || 1); used++; }
      if (used) { p = sigmoid(z); why.push(`Model (walk-forward, ${model.trainedOn || 'phone data'}) uses ${used}/${L.features.length} inputs`); }
    }
    if (p == null && model.prior) {
      const P = model.prior, bg = bucketOf(P.gmp, f.gmpPct), bs = f.total != null && f.day != null && f.day >= 2 || f.closed ? bucketOf(P.subs, f.total) : null;
      const parts = []; if (bg) parts.push(bg); if (bs) parts.push(bs);
      if (parts.length) {
        p = parts.reduce((a, b) => a + b.hit, 0) / parts.length; expGain = parts.reduce((a, b) => a + b.med, 0) / parts.length * 100;
        if (bg) why.push(`GMP ${round2(f.gmpPct)}% → ${Math.round(bg.hit * 100)}% of ${bg.n} past IPOs with GMP ${bg.label} listed above issue (median ${bg.med >= 0 ? '+' : ''}${Math.round(bg.med * 100)}%)`);
        if (bs) why.push(`Subscribed ${round2(f.total)}× → ${Math.round(bs.hit * 100)}% of ${bs.n} past IPOs at ${bs.label} listed above issue (median ${bs.med >= 0 ? '+' : ''}${Math.round(bs.med * 100)}%)`);
      }
    }
    if (p == null) return { score: null, verdict: 'Too early', provisional: true, why: ['No GMP quote or subscription yet — nothing measured to rate on'], checks, f, basis: model.kind };
    let score = Math.round(p * 100);
    // documented adjustments (each named in "why")
    if (f.gmpTrend != null && f.gmpTrend <= -5) { score -= 5; why.push(`GMP falling (${f.gmpTrend} pp in 3 days): −5`); }
    if (f.qib != null && (f.closed || (f.day != null && f.day >= 3))) { if (f.qib < 1) { score -= 10; why.push(`QIB book under-subscribed (${f.qib}×): −10`); } else if (f.qib >= 50) why.push(`Strong institutional demand: QIB ${round2(f.qib)}×`); }
    if (f.sme) { score = Math.min(score, model.smeCap || 85); why.push('SME issue: thin liquidity, lot sizes are large, listing-day move capped at 90% (NSE Emerge) — capped'); }
    if (f.regime && f.regime.risk === 'off') { score -= 5; why.push('Market below its 200-day average / VIX high: −5'); }
    score = Math.max(0, Math.min(100, score));
    band = (model.bands || []).find(b => score >= b.min && (b.max == null || score < b.max)) || null;
    const strong = band ? band.verdict !== 'Avoid' : score >= 80;
    let verdict = band ? band.verdict : score >= 80 ? 'Apply for listing gains' : 'Avoid';
    if (verdict !== 'Avoid') {
      const bad = checks.filter(c => !c.ok).length, good = checks.filter(c => c.ok).length;
      if (verdict === 'Apply' && (bad > 0 || good < 2)) verdict = 'Apply for listing gains';
      if (verdict === 'Apply for listing gains' && model.allowApply && score >= (model.applyMin || 85) && bad === 0 && good >= 3 && !f.sme) verdict = 'Apply';
    }
    if (provisional && verdict !== 'Avoid') why.unshift('Provisional: decided at day 3 (subscription is still coming in)');
    return { score, p: round2(p), verdict, band, basis: model.kind, provisional, why, checks, f, expGain: expGain != null ? round2(expGain) : band && band.medListing != null ? band.medListing : null, strong };
  }

  const API = {
    parseNumber, allNumbers, parsePriceBand, parseCrore, parseAggCrore, round2,
    istDate, addDays, daysBetween, parseDate, parseDateRange, parseIstDateTime, deriveStatus,
    tokens, normalizeName, canonicalKey, namesMatch, slugify, cleanDisplayName,
    decodeEntities, stripTags, parseTables, tableToRecords, attr, absUrl, normalizeRegistrar,
    parseNseIssueList, parseNseDetail, parseNseBidDetails, parseNseIssueSize, splitCompanyList, nseCategory, pickDetailTargets,
    parseChittorgarhList, parseChittorgarhDetail, parseChittorgarhRefs, parseChittorgarhSubscription, chCategory, parseIstAmPm, dayLabelDate,
    parseGmp, parseGmpwala, parseIpomaster, bhavUrl, parseBhavcopy, parsePastIssues, parseChPerformance, emptyHistoryIpo, deriveHist, mergeHist, fromDetail,
    parseNewsRss, newsQuery,
    clusterRecords, mergeCluster, mergeAll, carryHistory, carryForward, emptyDetail, emptySubscription, withinRetention, referenceDate,
    statusLabel, dateShort, keyDateLine, TABS, matchesQuery, sortFor, homeSort, summaryCounts, currentGainPercent, profitPerLot, quoteRange, gmpRows: gmpRows2, isGmpLive,
    historyStats, historySort, allotRetail, allotSHni, allotEstimate, listingGain, allotmentSummaryLine, planAlerts, upiFireAt,
    panNormalize, panValid, panMask, panRedact, imNormalize, imScore, imBest,
    features, holdChecks, rate, sigmoid, TRANSFORM, bucketOf, CH_BASE,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.IpoCore = API;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
