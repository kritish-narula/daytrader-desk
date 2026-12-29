/* DayTrader Desk — main-thread side of the on-phone stock research (www/research-worker.js).
   ResearchPhone.runOnPhone(ctl, opts) → {ok, summary, ms} | {stopped: true}. ctl = Local job controller {progress(f, text), log(text), shouldStop()}.
   Registers itself as the 'stock-research' WEEKLY job (Sat/Sun night, charging) with Local.register when www/local.js is present.
   Before the worker starts it asks Local.ensureHistory for 5 years of the research universe + Nifty (incremental; nothing re-downloaded).
   Budget: the worker is stopped after opts.budgetMs (default 30 min) or when ctl.shouldStop() turns true; it resumes from its last
   checkpoint on the next run. After 'done' the app should reload its model: E.setModel(await LDB.getDoc('model')) when doc.v > E.MODEL.v
   (www/learn.js model loading, agent A) — this file calls window.onLocalModel?.(model) as a hook. */
(function (root) {
  'use strict';
  const RP = { BUDGET_MS: 30 * 60e3, GRACE_MS: 20e3 };
  const ldb = () => root.LDB || null;
  RP.universeSyms = async function (opts = {}) {
    const L = ldb(); let u = null; try { u = L && await L.getDoc('universe'); } catch (e) {}
    let syms = (u && (opts.universe === 'n200' ? u.n200 : u.n500)) || [];
    if (!syms.length && u && u.cat) syms = Object.keys(u.cat).filter(s => ['L', 'M', 'S'].includes((u.cat[s] || [])[0]));
    return syms.map(s => String(s).replace(/\.(NS|BO)$/, ''));
  };
  RP.runOnPhone = async function (ctl = {}, opts = {}) {
    if (typeof Worker === 'undefined') throw new Error('Web Workers not available');
    const prog = (f, t) => { try { ctl.progress && ctl.progress(f, t); } catch (e) {} }, logf = t => { try { ctl.log && ctl.log(t); } catch (e) {} };
    if (root.Local && Local.ensureHistory) { // 5 y of the universe (+ Nifty) — incremental after the first time
      const syms = (await RP.universeSyms(opts)).filter(s => !/[^A-Z0-9&-]/.test(s)).map(s => s + '.NS');
      if (syms.length) { prog(0, 'research: syncing history'); await Local.ensureHistory(['^NSEI', ...syms], { years: 5, tf: '1d', onProgress: (f, t) => prog(f * 0.1, t || 'syncing history') }); }
      if (ctl.shouldStop && ctl.shouldStop()) return { stopped: true };
    }
    return new Promise((resolve, reject) => {
      const w = new Worker('research-worker.js'), t0 = Date.now(); let stopAt = 0;
      const end = (fn, v) => { clearInterval(iv); try { w.terminate(); } catch (e) {} fn(v); };
      const iv = setInterval(() => {
        const over = Date.now() - t0 > (opts.budgetMs || RP.BUDGET_MS);
        if (!stopAt && ((ctl.shouldStop && ctl.shouldStop()) || over)) { stopAt = Date.now(); w.postMessage({ cmd: 'stop' }); logf('research: stop requested — saving at the next checkpoint'); }
        if (stopAt && Date.now() - stopAt > RP.GRACE_MS) end(resolve, { stopped: true, why: 'stopped / over the time budget; resumes from the last checkpoint' });
      }, 2000);
      w.onmessage = async e => {
        const m = e.data || {};
        if (m.type === 'progress') prog(0.1 + 0.9 * m.f, m.text); else if (m.type === 'log') logf(m.text);
        else if (m.type === 'paused') end(resolve, { stopped: true, part: m.part });
        else if (m.type === 'error') end(reject, new Error(m.message));
        else if (m.type === 'done') {
          try { if (root.Learn && typeof Learn.reloadModel === 'function') { await Learn.reloadModel(); } else { const L = ldb(), M = L && await L.getDoc('model'); if (M && root.Engine && (M.v || 0) > ((Engine.MODEL || {}).v || 0)) { Engine.setModel(M); if (typeof root.onLocalModel === 'function') root.onLocalModel(M); } } } catch (err) {}
          end(resolve, { ok: true, summary: m.summary, ms: m.ms, universe: m.universe, stocks: m.stocks });
        }
      };
      w.onerror = e => end(reject, new Error(e.message || 'research worker failed'));
      w.postMessage({ cmd: 'run', opts: { parts: opts.parts, universe: opts.universe, max: opts.max } });
    });
  };
  RP.report = async (name = 'research_report') => { const L = ldb(); return L ? L.getDoc(name) : null; };
  RP.register = function () {
    if (!root.Local || typeof Local.register !== 'function' || RP._reg) return !!RP._reg; RP._reg = true;
    Local.register('stock-research', { when: 'weekly', order: 60, label: 'Stock research (models, candles, BTST)', run: ctl => RP.runOnPhone(ctl) });
    return true;
  };
  if (!RP.register() && typeof addEventListener === 'function') addEventListener('load', () => RP.register());
  root.ResearchPhone = RP;
})(typeof window !== 'undefined' ? window : globalThis);
