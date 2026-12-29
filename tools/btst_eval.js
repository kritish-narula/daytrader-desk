// Tomorrow (BTST) filter — track record (Node CLI; the code lives in www/research-btst.js, shared with the phone's research worker).
// For 80 NSE stocks × ~5 years: score every day's close with E.btstAt (no look-ahead), then measure the NEXT session. Writes data/btst_stats.json.
const fs = require('fs'), path = require('path');
const E = require('../www/engine.js'), BT = require('../www/research-btst.js');
const { TRAIN, TEST, daily } = require('./universe.js');
try { E.setModel(JSON.parse(fs.readFileSync(path.join(__dirname, '../www/model.json'), 'utf8'))); } catch (e) {}
(async () => {
  const out = await BT.run({ syms: [...TRAIN, ...TEST], getBars: async s => { try { return await daily(s); } catch (e) { return null; } } });
  fs.mkdirSync(path.join(__dirname, '../data'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '../data/btst_stats.json'), JSON.stringify(out, null, 1));
  console.log(`BTST track record · ${out.stocks} stocks`); for (const b of out.bands) console.log(`  ${b.band.padEnd(9)} n=${String(b.n).padStart(6)}  next day up ${b.upPct}%  avg ${b.avgRet}%  gap ${b.avgGap}%  T1 first ${b.t1Pct}%  stop ${b.stopPct}%`);
})().catch(e => { console.error(e); process.exitCode = 1; });
