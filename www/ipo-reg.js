/* IPO allotment check — phone → registrar directly (IPOEdge CONTRACT rule 2: PANs never leave the phone except to the registrar,
   never logged, never in error text). Global `IpoReg`. Ported from IPOEdge data/allotment (Parsers.kt, MufgClient, KfintechClient,
   BigshareClient, MaashitlaClient, IssueMatcher, BaseClient degrade rules).
   Native (no captcha): MUFG Intime (verified live by IPOEdge 28-Dec-2026), KFintech, Bigshare (3 mirrors), Maashitla — the last three
   are not yet verified, so a "no record" or unreadable answer from them is shown as "confirm on the registrar's page" (never as final).
   Everything else (Cameo, Skyline, Purva, Integrated, Alankit, Beetal, Maheshwari, CIL, unknown): the registrar page opens in the
   phone's browser with the PAN copied to the clipboard — this app has no in-app browser that could pre-fill the form, and it never
   solves or reads captchas. PANs live in the Sec vault (encrypted when the app PIN is on) under the 'pans' key. */
(function (root) {
  'use strict';
  const C = root.IpoCore;
  const UA = 'Mozilla/5.0 (Linux; Android 14; CPH2581) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const S = { ALLOTTED: 'ALLOTTED', NOT_ALLOTTED: 'NOT_ALLOTTED', NOT_APPLIED: 'NOT_APPLIED', NOT_YET: 'NOT_YET_PUBLISHED', CAPTCHA: 'NEEDS_CAPTCHA', ERROR: 'ERROR' };
  const PAGES = {
    MUFG: 'https://in.mpms.mufg.com/Initial_Offer/public-issues.html', KFINTECH: 'https://ipostatus.kfintech.com/', BIGSHARE: 'https://ipo.bigshareonline.com/ipo_status.html',
    MAASHITLA: 'https://www.maashitla.com/allotment-status/public-issues', CAMEO: 'https://ipostatus1.cameoindia.com/', SKYLINE: 'https://www.skylinerta.com/ipo.php',
    PURVA: 'https://www.purvashare.com/investor-service/ipo-query', INTEGRATED: 'https://ipostatus.integratedregistry.in/', ALANKIT: 'https://ipo.alankit.com/',
    BEETAL: 'https://beetal.in/investor-services/', MAHESHWARI: 'https://www.mdpl.in/', CIL: 'https://www.cilsecurities.com/',
  };
  const NAMES = { MUFG: 'MUFG Intime', KFINTECH: 'KFin Technologies', BIGSHARE: 'Bigshare', MAASHITLA: 'Maashitla', CAMEO: 'Cameo', SKYLINE: 'Skyline', PURVA: 'Purva Sharegistry', INTEGRATED: 'Integrated Registry', ALANKIT: 'Alankit', BEETAL: 'Beetal', MAHESHWARI: 'Maheshwari Datamatics', CIL: 'CIL Securities' };

  // ---------------------------------------------------------------------------------------- result helpers (Parse object)
  const NO_RECORD = /no\s+records?\s+(found|available)|records?\s+not\s+found|could\s+not\s+find\s+any\s+application|no\s+data\s+found|no\s+application\s+found|no\s+bids?\s+found|not\s+applied/i;
  const snippet = (t, n = 80) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const res = (reg, pan, state, o = {}) => ({ pan, state, sharesApplied: o.applied != null ? o.applied : null, sharesAllotted: o.allotted != null ? o.allotted : null, applicantName: o.name && String(o.name).trim() ? String(o.name).trim() : null, category: o.category || null, message: o.message ? C.panRedact(o.message, pan) : null, registrar: reg });
  const err = (reg, pan, m) => res(reg, pan, S.ERROR, { message: m });
  const notApplied = (reg, pan, m) => res(reg, pan, S.NOT_APPLIED, { message: m || 'No application found for this PAN' });
  function quantity(raw) { if (raw == null) return null; const s = String(raw).trim().toUpperCase(); if (!s) return null; if (s === '-' || s === 'NIL' || s.startsWith('NON') || s.startsWith('NOT ')) return 0; const d = s.replace(/,/g, ''); return /^\d+(\.0+)?$/.test(d) ? parseInt(d, 10) : null; }
  function qty(v) { if (v == null) return null; if (typeof v === 'number') return v >= 0 && Math.floor(v) === v ? v : null; return quantity(String(v)); }
  function aggregate(reg, pan, rows, name, category) {
    if (!rows.length) return notApplied(reg, pan);
    if (rows.some(r => r[1] == null)) return err(reg, pan, 'Allotted quantity missing in response');
    const allotted = rows.reduce((a, r) => a + r[1], 0), applied = rows.every(r => r[0] != null) ? rows.reduce((a, r) => a + r[0], 0) : null;
    return res(reg, pan, allotted > 0 ? S.ALLOTTED : S.NOT_ALLOTTED, { applied, allotted, name, category });
  }
  const decode = s => String(s).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
  const stripComments = s => String(s).replace(/<!--[\s\S]*?-->/g, '');
  function options(html, selRe) {
    const clean = stripComments(html), m = selRe.exec(clean); if (!m) return [];
    const rest = clean.slice(m.index + m[0].length), end = rest.search(/<\/select>/i), body = end >= 0 ? rest.slice(0, end) : rest, out = [];
    for (const o of body.matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)) { const v = o[1].match(/value\s*=\s*["']?([^"'\s>]*)["']?/i); if (!v) continue; const t = decode(o[2].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')); if (t) out.push([v[1].trim(), t]); }
    return out;
  }
  const parseJson = t => { try { return JSON.parse(t); } catch (e) { return null; } };
  const get = (o, ...ks) => { if (!o || typeof o !== 'object') return undefined; for (const k of ks) if (o[k] !== undefined) return o[k]; return undefined; };
  const strv = v => v == null ? null : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;

  // ---------------------------------------------------------------------------------------- parsers
  const Kfin = {
    parse(pan, body, issueName, status = 200) {
      const json = parseJson(body), root0 = json && typeof json === 'object' && !Array.isArray(json) ? json : null;
      if (root0) { const e = strv(get(root0, 'error')); if (e != null) return /record\s*not\s*found|not\s*found|no\s*record|bad\s*req/i.test(e) ? notApplied('KFINTECH', pan) : err('KFINTECH', pan, 'KFintech: ' + snippet(e)); }
      if (json == null) return status === 404 ? notApplied('KFINTECH', pan) : err('KFINTECH', pan, 'Unreadable KFintech response');
      const data = root0 ? get(root0, 'data', 'records') : json;
      let list = Array.isArray(data) ? data.filter(x => x && typeof x === 'object') : data && typeof data === 'object' ? [data] : null;
      if (!list) return err('KFINTECH', pan, 'KFintech payload has no records'); if (!list.length) return notApplied('KFINTECH', pan);
      let real = list.filter(r => { const n = strv(get(r, 'Name')) || ''; return !(NO_RECORD.test(n) || /no\s*record/i.test(n)); }); if (!real.length) return notApplied('KFINTECH', pan);
      const comps = real.map(r => strv(get(r, 'Company', 'company'))).filter(Boolean);
      if (issueName && new Set(comps.map(C.imNormalize)).size > 1) { real = real.filter(r => { const c = strv(get(r, 'Company', 'company')); return c && C.imScore(c, issueName) >= 0.8; }); if (!real.length) return notApplied('KFINTECH', pan); }
      const rows = real.map(r => [qty(get(r, 'App_Shares', 'Applied_Shares')), qty(get(r, 'All_Shares', 'Alloted_Shares', 'Allotted_Shares'))]);
      const name = real.map(r => strv(get(r, 'Name'))).find(x => x && x.trim()), cat = real.map(r => strv(get(r, 'Consumer', 'Category'))).find(x => x && x.trim());
      return aggregate('KFINTECH', pan, rows, name, cat);
    },
    bundlePath: html => { const m = String(html).match(/src=["']([^"']*main[^"']*\.js)["']/i); return m ? m[1] : null; },
    issuesFromBundle(js) { const d = scanBundle(js); if (d.length || !js.includes('\\"')) return d; return scanBundle(js.replace(/\\"/g, '"')); },
  };
  function balancedArray(s, start) { let depth = 0, inStr = false, esc = false; for (let i = start; i < s.length; i++) { const c = s[i]; if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; } else if (c === '"') inStr = true; else if (c === '[') depth++; else if (c === ']') { depth--; if (!depth) return s.slice(start, i + 1); } } return null; }
  function scanBundle(js) {
    let idx = js.indexOf('clientId');
    while (idx !== -1) {
      const start = js.lastIndexOf('[', idx);
      if (start !== -1) { const raw = balancedArray(js, start); if (raw) { const arr = parseJson(raw) || parseJson(raw.replace(/\\"/g, '"').replace(/\\'/g, "'")); const iss = Array.isArray(arr) ? arr.filter(o => o && typeof o === 'object').map(o => ({ registrarCode: 'KFINTECH', issueId: String(strv(o.clientId) || '').trim(), issueName: String(strv(o.name) || '').trim() })).filter(x => x.issueId && x.issueName) : []; if (iss.length) return iss; } }
      idx = js.indexOf('clientId', idx + 1);
    }
    return [];
  }
  const Mufg = {
    rows: xml => [...String(xml).matchAll(/<Table>([\s\S]*?)<\/Table>/gi)].map(m => { const o = {}; for (const f of m[1].matchAll(/<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g)) o[f[1].toUpperCase()] = decode(f[2]); return o; }),
    payload: json => { const o = parseJson(json); return o && typeof o === 'object' ? strv(o.d) : null; },
    isTokenRejected(json) { const p = Mufg.payload(json); return !!p && /<Table1>/i.test(p); },
    parseIssues(json) { const x = Mufg.payload(json); if (x == null) throw new Error('Unreadable MUFG issue list'); return Mufg.rows(x).map(r => ({ registrarCode: 'MUFG', issueId: (r.COMPANY_ID || '').trim(), issueName: (r.COMPANYNAME || '').trim() })).filter(i => i.issueId && i.issueName); },
    parseSearch(pan, json) {
      const xml = Mufg.payload(json); if (xml == null) return err('MUFG', pan, 'Unreadable MUFG response'); if (!xml.trim()) return err('MUFG', pan, 'Empty MUFG response');
      if (/<Table1>/i.test(xml)) { const m = xml.match(/<Msg>([\s\S]*?)<\/Msg>/i); return err('MUFG', pan, 'MUFG rejected the request: ' + snippet(decode(m ? m[1] : ''))); }
      if (!/NewDataSet/i.test(xml)) return err('MUFG', pan, 'Unexpected MUFG response');
      const rows = []; let name = null;
      for (const r of Mufg.rows(xml)) {
        const msg = r.MSG || r.MESSAGE || ''; if (msg.trim()) { if (NO_RECORD.test(msg)) continue; return err('MUFG', pan, 'MUFG: ' + snippet(msg)); }
        if (!('ALLOT' in r) && !('SHARES' in r)) return err('MUFG', pan, `Unrecognised MUFG row (fields: ${Object.keys(r).join(',')})`);
        rows.push([quantity(r.SHARES), quantity(r.ALLOT)]); if (name == null) name = r.NAME1 || null;
      }
      return aggregate('MUFG', pan, rows, name);
    },
  };
  const Bigshare = {
    parseIssues: html => options(html, /<select[^>]*(?:id|name)\s*=\s*["']ddlCompany["'][^>]*>/i).filter(([v]) => v && /^\d+$/.test(v) && v !== '0').map(([v, t]) => ({ registrarCode: 'BIGSHARE', issueId: v, issueName: t })),
    parse(pan, json) {
      const r0 = parseJson(json); if (!r0 || typeof r0 !== 'object') return err('BIGSHARE', pan, 'Unreadable Bigshare response');
      const d = r0.d; if (!d || typeof d !== 'object') return err('BIGSHARE', pan, 'Bigshare response missing data');
      const status = String(strv(d.Status) || '').trim().toUpperCase(), message = strv(d.Message) || '';
      if (status === 'CAPTCHA') return res('BIGSHARE', pan, S.CAPTCHA, { message: 'Bigshare requires a captcha' });
      if (status === 'RATELIMIT') return err('BIGSHARE', pan, 'Bigshare is rate-limiting requests, retry shortly');
      if (status === 'WARMING') return res('BIGSHARE', pan, S.NOT_YET, { message: message || 'Allotment data is still loading on Bigshare' });
      if (['NOTFOUND', 'NO_RECORD', 'NO_DATA', 'NODATA'].includes(status)) return notApplied('BIGSHARE', pan);
      if (status && status !== 'OK') return err('BIGSHARE', pan, 'Bigshare: ' + snippet(message || status));
      const dpid = String(strv(d.DPID) || '').trim();
      if (/^please\s+enter\s+valid/i.test(dpid)) return err('BIGSHARE', pan, 'Bigshare rejected the details: ' + snippet(dpid));
      if (NO_RECORD.test(dpid)) return notApplied('BIGSHARE', pan);
      const recs = Array.isArray(d.Records) ? d.Records.filter(x => x && typeof x === 'object') : [], flat = !!dpid || !!String(strv(d.APPLICATION_NO) || '').trim();
      const rows = recs.length && !flat ? recs : [d];
      if (!rows.some(r => ['DPID', 'ALLOTED', 'APPLIED', 'APPLICATION_NO'].some(k => k in r))) return err('BIGSHARE', pan, 'Unrecognised Bigshare response');
      if (rows.every(r => ['DPID', 'ALLOTED', 'APPLIED', 'APPLICATION_NO', 'Name'].every(k => !String(strv(r[k]) || '').trim()))) return notApplied('BIGSHARE', pan);
      const bq = v => { const s = String(strv(v) || '').trim().toUpperCase(); if (!s) return null; if (s.includes('NON')) return 0; return quantity(s); };
      return aggregate('BIGSHARE', pan, rows.map(r => [bq(r.APPLIED), bq(r.ALLOTED)]), (strv(rows[0].Name) || '').trim() || null);
    },
  };
  const Maashitla = {
    parseIssues(json) { const v = parseJson(json); if (v == null) throw new Error('Unreadable Maashitla issue list'); const arr = Array.isArray(v) ? v : Array.isArray(get(v, 'companies', 'data')) ? get(v, 'companies', 'data') : null; if (!arr) throw new Error('Unexpected Maashitla issue list'); return arr.filter(o => o && typeof o === 'object').map(o => ({ registrarCode: 'MAASHITLA', issueId: String(strv(get(o, 'company_id', 'company_slug', 'id')) || '').trim(), issueName: String(strv(get(o, 'company_name', 'name')) || '').trim() })).filter(i => i.issueId && i.issueName); },
    parse(pan, body, status = 200) {
      if (status === 404) return notApplied('MAASHITLA', pan); if (status < 200 || status > 299) return err('MAASHITLA', pan, 'Maashitla HTTP ' + status);
      const v = parseJson(body); if (v == null) return err('MAASHITLA', pan, 'Unreadable Maashitla response');
      const rows = Array.isArray(v) ? v.filter(o => o && typeof o === 'object') : typeof v === 'object' ? (Array.isArray(get(v, 'data', 'records')) ? get(v, 'data', 'records') : [v]) : null;
      if (!rows) return err('MAASHITLA', pan, 'Unexpected Maashitla response'); if (!rows.length) return notApplied('MAASHITLA', pan);
      if (!rows.some(r => ['shares_alloted', 'shares_allotted', 'shares_applied', 'application_no'].some(k => k in r))) return err('MAASHITLA', pan, 'Unrecognised Maashitla response');
      return aggregate('MAASHITLA', pan, rows.map(r => [qty(get(r, 'shares_applied')), qty(get(r, 'shares_alloted', 'shares_allotted'))]), strv(get(rows[0], 'name')));
    },
  };

  // ---------------------------------------------------------------------------------------- HTTP (native; cookies kept per host)
  const jar = {};
  function keep(host, headers) { let v = null; for (const k in headers || {}) if (k.toLowerCase() === 'set-cookie') v = headers[k]; if (!v) return; const parts = (Array.isArray(v) ? v : String(v).split(/,(?=\s*[A-Za-z0-9_\-.]+=)/)).map(s => s.split(';')[0].trim()).filter(s => s.includes('=')); const m = new Map((jar[host] || '').split('; ').filter(Boolean).map(s => [s.split('=')[0], s])); for (const p of parts) m.set(p.split('=')[0], p); jar[host] = [...m.values()].join('; '); }
  async function http(url, o = {}) {
    const N = root.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform() && Capacitor.Plugins && Capacitor.Plugins.CapacitorHttp, host = new URL(url).host;
    const headers = Object.assign({ 'User-Agent': UA, Accept: o.accept || '*/*', 'Accept-Language': 'en-IN,en;q=0.9' }, o.origin ? { Origin: o.origin } : {}, o.referer ? { Referer: o.referer } : {}, o.ajax ? { 'X-Requested-With': 'XMLHttpRequest' } : {}, o.headers || {});
    if (jar[host]) headers.Cookie = jar[host];
    let data; if (o.json !== undefined) { headers['Content-Type'] = 'application/json; charset=UTF-8'; data = o.json; }
    for (let a = 0; a < 3; a++) {
      try {
        if (N) { const r = await N.request({ url, method: o.method || 'GET', headers, data, responseType: 'text', connectTimeout: 10000, readTimeout: 20000 }); keep(host, r.headers); const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data); if ((r.status === 429 || r.status >= 500) && a < 2) { await new Promise(z => setTimeout(z, 800 * (a + 1))); continue; } return { code: r.status, body }; }
        const r = await fetch(url, { method: o.method || 'GET', headers: o.json !== undefined ? { 'Content-Type': 'application/json' } : {}, body: o.json !== undefined ? JSON.stringify(o.json) : undefined }); return { code: r.status, body: await r.text() };
      } catch (e) { if (a === 2) throw new Error('Network error reaching ' + host); await new Promise(z => setTimeout(z, 800 * (a + 1))); }
    }
  }
  function gate(reg, pan, h) {
    if (h.code === 401 || h.code === 403) return res(reg, pan, S.CAPTCHA, { message: `${NAMES[reg] || reg} refused the request (HTTP ${h.code}); use the registrar page` });
    if (h.code === 429) return err(reg, pan, `${NAMES[reg] || reg} is rate-limiting requests, retry shortly`);
    if (h.code >= 500) return err(reg, pan, `${NAMES[reg] || reg} is unavailable (HTTP ${h.code}), retry later`);
    return null;
  }
  async function aesB64(text, keyStr) {
    const k = new TextEncoder().encode(keyStr), key = await crypto.subtle.importKey('raw', k, { name: 'AES-CBC' }, false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: k }, key, new TextEncoder().encode(text))); let s = ''; for (const b of ct) s += String.fromCharCode(b); return btoa(s);
  }

  // ---------------------------------------------------------------------------------------- clients
  const MUFG_BASE = 'https://in.mpms.mufg.com/Initial_Offer', MUFG_O = 'https://in.mpms.mufg.com';
  const mufgPost = (m, json) => http(`${MUFG_BASE}/IPO.aspx/${m}`, { method: 'POST', json, origin: MUFG_O, referer: PAGES.MUFG, ajax: true, accept: 'application/json, text/javascript, */*; q=0.01' });
  const BS = ['https://ipo.bigshareonline.com', 'https://ipo1.bigshareonline.com', 'https://ipo2.bigshareonline.com'];
  const MA = 'https://api.maashitla.com/api/public-issue';
  const CLIENTS = {
    MUFG: { verified: true,
      async list() { let last; for (const body of [{}, { MODE: '1' }]) { try { const h = await mufgPost('GetDetails', body); if (h.code < 200 || h.code > 299) { last = new Error('MUFG list HTTP ' + h.code); continue; } const i = Mufg.parseIssues(h.body); if (i.length) return i; } catch (e) { last = e; } } throw last || new Error('MUFG issue list empty'); },
      async check(issue, pan) {
        try { await http(PAGES.MUFG, { accept: 'text/html,*/*' }); } catch (e) {}
        let lastR = null;
        for (const encrypt of [true, false]) {
          const t = await mufgPost('generateToken', {}); const g = gate('MUFG', pan, t); if (g) return g;
          const o = parseJson(t.body), raw = String((o && strv(o.d)) || '').trim(); if (!raw) return err('MUFG', pan, 'MUFG token missing');
          const token = encrypt ? await aesB64(raw, '8080808080808080') : raw;
          const h = await mufgPost('SearchOnPan', { clientid: issue.issueId, PAN: pan, IFSC: '', CHKVAL: '1', token }); const g2 = gate('MUFG', pan, h); if (g2) return g2;
          if (Mufg.isTokenRejected(h.body)) { lastR = Mufg.parseSearch(pan, h.body); continue; }
          return Mufg.parseSearch(pan, h.body);
        }
        return lastR || err('MUFG', pan, 'MUFG rejected the request');
      } },
    KFINTECH: { verified: false,
      async list() {
        const getT = async (u, ref, must) => { for (let a = 0; a < 3; a++) { const h = await http(a ? `${u}${u.includes('?') ? '&' : '?'}cb=${Date.now()}${a}` : u, { referer: ref, headers: { 'Cache-Control': 'no-cache' } }); if (h.code >= 200 && h.code < 300 && (!must || h.body.includes(must))) return h.body; } throw new Error('KFintech returned an unexpected page'); };
        const idx = await getT(PAGES.KFINTECH, null, '<script'), p = Kfin.bundlePath(idx); if (!p) throw new Error('KFintech bundle not found');
        const iss = Kfin.issuesFromBundle(await getT(new URL(p, PAGES.KFINTECH).toString(), PAGES.KFINTECH, 'clientId')); if (!iss.length) throw new Error('KFintech issue list not found'); return iss;
      },
      async check(issue, pan) { const h = await http('https://0uz601ms56.execute-api.ap-south-1.amazonaws.com/prod/api/query?type=pan', { origin: 'https://ipostatus.kfintech.com', referer: PAGES.KFINTECH, accept: 'application/json, text/plain, */*', headers: { reqparam: pan, client_id: issue.issueId } }); return gate('KFINTECH', pan, h) || Kfin.parse(pan, h.body, issue.issueName, h.code); } },
    BIGSHARE: { verified: false,
      async list() { const m = new Map(); let last; for (const b of BS) { try { const h = await http(b + '/ipo_status.html', { accept: 'text/html,*/*' }); if (h.code < 200 || h.code > 299) { last = new Error('Bigshare list HTTP ' + h.code); continue; } for (const i of Bigshare.parseIssues(h.body)) if (!m.has(i.issueId)) m.set(i.issueId, i); if (m.size) break; } catch (e) { last = e; } } if (!m.size) throw last || new Error('Bigshare issue list empty'); return [...m.values()]; },
      async check(issue, pan) {
        const answers = []; let unreachable = 0;
        for (const b of BS) {
          let r = null; try { const h = await http(b + '/Data.aspx/FetchIpodetails', { method: 'POST', origin: b, referer: b + '/ipo_status.html', ajax: true, accept: 'application/json, text/javascript, */*; q=0.01', json: { Applicationno: '', Company: issue.issueId, SelectionType: 'PN', PanNo: pan, txtcsdl: '', txtDPID: '', txtClId: '', ddlType: '0', lang: 'en', CaptchaToken: '', CaptchaAnswer: '', ResultToken: '' } }); r = gate('BIGSHARE', pan, h) || Bigshare.parse(pan, h.body); } catch (e) { r = null; }
          if (!r) { unreachable++; continue; } if ([S.ALLOTTED, S.NOT_ALLOTTED, S.CAPTCHA].includes(r.state)) return r; answers.push(r);
        }
        if (!answers.length) return err('BIGSHARE', pan, 'All Bigshare servers unreachable, retry later');
        const ny = answers.find(a => a.state === S.NOT_YET); if (ny) return ny;
        if (answers.every(a => a.state === S.NOT_APPLIED)) return unreachable ? Object.assign({}, answers[0], { message: `No record on ${answers.length} of ${BS.length} Bigshare servers` }) : answers[0];
        return answers.find(a => a.state === S.ERROR);
      } },
    MAASHITLA: { verified: false,
      async list() { const h = await http(MA + '/companies', { origin: 'https://www.maashitla.com', referer: 'https://www.maashitla.com/', accept: 'application/json' }); if (h.code < 200 || h.code > 299) throw new Error('Maashitla list HTTP ' + h.code); return Maashitla.parseIssues(h.body); },
      async check(issue, pan) { const h = await http(`${MA}/search?company_name=${encodeURIComponent(issue.issueName)}&pan=${encodeURIComponent(pan)}`, { origin: 'https://www.maashitla.com', referer: 'https://www.maashitla.com/', accept: 'application/json' }); return gate('MAASHITLA', pan, h) || Maashitla.parse(pan, h.body, h.code); } },
  };
  /** BaseClient rules: invalid PAN → error; unverified endpoint → "no record"/unreadable becomes NEEDS_CAPTCHA (confirm on the page). */
  async function checkOne(code, issue, pan) {
    if (!C.panValid(pan)) return err(code, pan, 'Invalid PAN format');
    const cl = CLIENTS[code]; if (!cl) return res(code, pan, S.CAPTCHA, { message: `${NAMES[code] || 'This registrar'} needs its own page (captcha or no public API)` });
    try {
      const r = await cl.check(issue, pan);
      if (!cl.verified && r.state === S.ERROR && !/retry/i.test(r.message || '')) return Object.assign({}, r, { state: S.CAPTCHA, message: `Couldn't read ${NAMES[code]} automatically (${r.message || 'unknown'}). Complete the check on the registrar page.` });
      if (!cl.verified && r.state === S.NOT_APPLIED) return Object.assign({}, r, { state: S.CAPTCHA, message: `${NAMES[code]} returned no record, but this endpoint isn't verified yet. Confirm on the registrar page.` });
      return r;
    } catch (e) { return err(code, pan, String(e && e.message || 'Network error').replace(pan, C.panMask(pan))); }
  }
  const listCache = {};
  async function issuesOf(code) { const c = listCache[code]; if (c && Date.now() - c.at < 10 * 60e3) return c.list; const list = await CLIENTS[code].list(); listCache[code] = { at: Date.now(), list }; return list; }
  /** Check every saved PAN for one IPO (concurrency 3; never throws). */
  async function checkAll(ipo, pans, onEach) {
    const code = ipo.registrar && ipo.registrar.code, out = new Array(pans.length);
    if (!code || !CLIENTS[code]) { pans.forEach((p, i) => { out[i] = res(code || 'OTHER', p, S.CAPTCHA, { message: `${(ipo.registrar && ipo.registrar.name) || 'The registrar'} has no public API this app can use — open its page (PAN copied).` }); onEach && onEach(i, out[i]); }); return out; }
    let issue = null, listErr = null;
    try { issue = C.imBest(ipo.name, await issuesOf(code)); } catch (e) { listErr = e.message; }
    if (!issue) { pans.forEach((p, i) => { out[i] = listErr ? res(code, p, S.CAPTCHA, { message: `${NAMES[code]}'s IPO list couldn't be loaded (${listErr}). Check on their page.` }) : res(code, p, S.NOT_YET, { message: `${NAMES[code]} hasn't published ${ipo.name} yet (or has already removed it after listing).` }); onEach && onEach(i, out[i]); }); return out; }
    let k = 0; await Promise.all(Array.from({ length: Math.min(3, pans.length) }, async () => { while (k < pans.length) { const i = k++; out[i] = await checkOne(code, issue, pans[i]); onEach && onEach(i, out[i]); } }));
    return out;
  }
  async function openPage(code, pan) {
    try { if (pan && navigator.clipboard) await navigator.clipboard.writeText(pan); } catch (e) {}
    const url = PAGES[code] || null; if (!url) return false;
    try { const w = window.open(url, '_blank'); if (!w) location.href = url; } catch (e) { location.href = url; }
    return true;
  }
  // ---------------------------------------------------------------------------------------- PAN store (Sec vault)
  const Pans = {
    available: () => !(root.Sec && Sec.hasPin && Sec.hasPin() && !Sec.isUnlocked()),
    encrypted: () => !!(root.Sec && Sec.hasPin && Sec.hasPin()),
    list: () => { try { const v = root.Sec ? Sec.get('pans') : null; return Array.isArray(v) ? v : []; } catch (e) { return []; } },
    save: list => { if (root.Sec) Sec.set('pans', list.map(x => ({ pan: C.panNormalize(x.pan), nick: String(x.nick || '').slice(0, 30) })).filter(x => C.panValid(x.pan))); },
  };
  root.IpoReg = { S, PAGES, NAMES, CLIENTS, Kfin, Mufg, Bigshare, Maashitla, checkOne, checkAll, openPage, Pans, native: code => !!CLIENTS[code], verified: code => !!(CLIENTS[code] && CLIENTS[code].verified), aesB64, _http: http };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.IpoReg;
})(typeof window !== 'undefined' ? window : globalThis);
