// Worker path == Node path: www/research-worker.js (the phone's Web Worker, run here in a worker_threads thread with an importScripts shim
// and an in-memory LDB) must write a model byte-identical to the Node CLI (tools/research.js) on the same stub bars; it must also resume
// from its checkpoints after being stopped, and its candles / BTST parts must write their docs. Run: node tools/research_worker.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const { Worker } = require('worker_threads');
const WWW = path.join(__dirname, '../www');
let pass = 0; const t = async (name, fn) => { await fn(); pass++; console.log('ok  ', name); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rworker-test-')), cache = path.join(dir, 'cache');
const SYMS = Array.from({ length: 24 }, (_, k) => 'STK' + k), NOW = '2026-12-28T00:00:00.000Z';
const ENV = { STEP: '4', BTST_STEP: '6', VARIANTS: 'S3,FS', CONV_MIN_N: '20', ENS_METHODS: 'single,top3,eq,regime,gbt' };
const imap = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/industry_map.json'), 'utf8'));

// the worker thread: self / importScripts / postMessage shims + an in-memory LDB seeded with the same bars the CLI reads from its cache
const BOOT = `
const { parentPort, workerData } = require('worker_threads'), vm = require('vm'), fs = require('fs'), path = require('path');
globalThis.self = globalThis; globalThis.__noBundled = true;
const load = x => vm.runInThisContext('(function (module, exports, require) {' + fs.readFileSync(path.join(workerData.www, x), 'utf8') + String.fromCharCode(10) + '})', { filename: x })(undefined, undefined, undefined); // browser-like: no CommonJS
globalThis.importScripts = (...f) => { for (const x of f) { if (x === 'localdb.js') throw new Error('no IndexedDB here'); load(x); } };
globalThis.postMessage = m => parentPort.postMessage(m);
const docs = new Map(Object.entries(workerData.docs)), bars = workerData.bars, clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
globalThis.LDB = { ready: async () => true, getBars: async s => bars[s] ? clone(bars[s]) : null, getDoc: async k => docs.has(k) ? docs.get(k) : null,
  putDoc: async (k, v) => { docs.set(k, v); return true; }, delDoc: async k => { docs.delete(k); }, listDocs: async () => [...docs.keys()] };
load('research-worker.js');
let stopAfter = workerData.stopAfter || 0, n = 0;
parentPort.on('message', m => {
  if (m.cmd === 'docs') { parentPort.postMessage({ type: 'docs', docs: Object.fromEntries(docs) }); return; }
  if (m.cmd === 'run' && stopAfter) { const _p = globalThis.postMessage; globalThis.postMessage = x => { _p(x); if (x.type === 'progress' && ++n === stopAfter) globalThis.onmessage({ data: { cmd: 'stop' } }); }; }
  globalThis.onmessage({ data: m });
});`;
function runWorker(bars, docs, opts, stopAfter) {
  return new Promise((resolve, reject) => {
    const w = new Worker(BOOT, { eval: true, workerData: { www: WWW, bars, docs, stopAfter }, resourceLimits: { maxOldGenerationSizeMb: 700 } }), msgs = [];
    w.on('message', m => {
      msgs.push(m);
      if (m.type === 'done' || m.type === 'paused') w.postMessage({ cmd: 'docs' });
      else if (m.type === 'docs') { w.terminate(); resolve({ docs: m.docs, msgs, end: msgs.find(x => x.type === 'done' || x.type === 'paused') }); }
      else if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); }
    });
    w.on('error', reject);
    w.postMessage({ cmd: 'run', opts });
  });
}

(async () => {
  // ---- Node path: the CLI on the stub (fills the Yahoo cache the worker's LDB is seeded from) ----
  const mp = path.join(dir, 'model.json'), rp = path.join(dir, 'report.txt'); fs.writeFileSync(mp, JSON.stringify({ v: 1, w: {}, calib: {} }));
  let t0 = Date.now();
  const r = cp.spawnSync(process.execPath, ['-r', path.join(__dirname, 'fno_stub.js'), path.join(__dirname, 'research.js')], { encoding: 'utf8', timeout: 600e3,
    env: Object.assign({}, process.env, ENV, { YF_CACHE: cache, RESEARCH_SYMS: SYMS.join(','), MODEL_PATH: mp, REPORT_PATH: rp, RESEARCH_NOW: NOW }) });
  assert.strictEqual(r.status, 0, r.stderr);
  const nodeTxt = fs.readFileSync(mp, 'utf8'), nodeMs = Date.now() - t0;
  const bars = {}; for (const s of [...SYMS, '^NSEI']) { const D = JSON.parse(fs.readFileSync(path.join(cache, s.replace(/[^A-Z0-9]/gi, '_') + '.json'), 'utf8')); bars[s.startsWith('^') ? s : s + '.NS'] = D; }
  const seed = { model: { v: 1, w: {}, calib: {} }, industry_map: imap };
  const opts = { parts: ['research'], syms: SYMS, env: ENV, now: NOW };

  await t('worker path == Node path: the same model JSON, byte for byte (research-core in a Web-Worker-style thread on LDB bars)', async () => {
    t0 = Date.now(); const W = await runWorker(bars, seed, opts);
    assert.strictEqual(W.end.type, 'done', JSON.stringify(W.end));
    const RC = require('../www/research-core.js'), txt = RC.modelText(W.docs.model);
    assert.strictEqual(txt, nodeTxt, 'model JSON differs between the worker and the CLI');
    assert(/==================== ALGORITHMS/.test(W.docs.research_report) && !/MISMATCHES/.test(W.docs.research_report), 'report written, parity clean');
    assert(W.msgs.filter(m => m.type === 'progress').length > 10, 'progress messages');
    assert(!Object.keys(W.docs).some(k => k.startsWith('rckpt:')), 'checkpoints cleared after a finished run');
    console.log(`      Node CLI ${(nodeMs / 1e3).toFixed(1)} s · worker ${((Date.now() - t0) / 1e3).toFixed(1)} s (24 stub stocks × 1850 bars, STEP 4)`);
  });
  await t('stopped mid-run → paused with checkpoints; the next run resumes and still writes the identical model', async () => {
    const W1 = await runWorker(bars, seed, opts, 7); // stop at the 7th progress message (= the start of the medium-horizon fit)
    assert.strictEqual(W1.end.type, 'paused'); const ck = Object.keys(W1.docs).filter(k => k.startsWith('rckpt:'));
    assert(ck.includes('rckpt:meta') && ck.length >= 2, 'checkpoints saved: ' + ck.join(', ')); assert(!W1.docs.research_report, 'no report yet');
    const W2 = await runWorker(bars, W1.docs, opts);
    assert.strictEqual(W2.end.type, 'done'); assert(/Resuming from checkpoint/.test(W2.docs.research_report), 'resumed');
    assert.strictEqual(require('../www/research-core.js').modelText(W2.docs.model), nodeTxt, 'resumed model == uninterrupted model');
  });
  await t('candles + BTST parts on the phone: candles section merged into the model doc (v + 1), candles_report and btst_stats docs', async () => {
    const W = await runWorker(bars, { model: { v: 7, w: {}, calib: {} } }, { parts: ['candles', 'btst'], syms: SYMS, env: { CANDLE_MIN_N: '15', CANDLE_FORCE: '1' }, now: NOW });
    assert.strictEqual(W.end.type, 'done'); assert(W.docs.model.candles && W.docs.model.v === 8, 'candles merged, v + 1');
    assert(/candlestick research/.test(W.docs.candles_report)); assert(W.docs.btst_stats && W.docs.btst_stats.bands.length === 4 && W.docs.btst_stats.stocks === 24);
    assert.strictEqual(W.docs.research_job.done.join(), 'candles,btst');
  });
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} checks passed`);
})().catch(e => { console.error(e); process.exitCode = 1; });
