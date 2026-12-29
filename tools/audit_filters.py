#!/usr/bin/env python3
"""Every scanner filter vs the stock page: a bullish list must never contain a stock the page calls SELL; the Sell list must
never contain a BUY; horizon lists must show the same number the page shows for that horizon. Run: python3 /home/claude/qa/audit_filters.py
(QA_NOW=2026-12-29T15:10:00+05:30 to test in-session / 3 PM)."""
import sys, json
sys.path.insert(0, '/home/claude/qa'); import qa
from playwright.sync_api import sync_playwright

BULL = ['top', 'conv', 'btst', 'candle', 'leaders', 'breakout', 'near', 'patterns', 'setups', 'cross', 'intraday', 'swing', 'short', 'medium', 'long']
qa.start_server()
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True)
    c = b.new_context(viewport={'width': 400, 'height': 860}); qa.mock(c)
    pg = c.new_page(); errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.goto(qa.URL, wait_until='load'); pg.wait_for_timeout(2000)
    pg.click('.nav button[data-t=scan]'); pg.wait_for_timeout(500); pg.click('#run'); pg.wait_for_timeout(15000)
    res = pg.evaluate("""() => {
      const out = {}, F = FILTERS.map(f => f[0]), rows = S.scan[S.mkt].rows;
      for (const f of F) {
        const L0 = rated(rows, f), L = f === 'top' ? L0.slice(0, 20) : L0, bad = [];
        for (const x of L) {
          const R = rateRow(x.r), Sw = hzRate(x.r, 'swing');
          const sellish = a => /SELL|AVOID|EXIT/.test(a || '');
          if (f === 'sell') { if (R && R.rating > 42) bad.push(x.r.sym + ' rating ' + R.rating); continue; }
          if (HZ.includes(f)) { const H = hzRate(x.r, f); if (!H || H.rating !== x.rating || sellish(H.action)) bad.push(x.r.sym + ' ' + f + ' list ' + x.rating + ' page ' + (H && H.rating) + ' ' + (H && H.action)); continue; }
          if (f === 'news') continue;   // both directions by design
          if (!R || sellish(R.action) || R.rating < 50) bad.push(x.r.sym + ' overall ' + (R && R.rating) + ' ' + (R && R.action));
          else if (Sw && Sw.rating <= 42) bad.push(x.r.sym + ' swing ' + Sw.rating + ' ' + Sw.action);
        }
        out[f] = { n: L.length, bad: bad.slice(0, 6), nbad: bad.length };
      }
      return out;
    }""")
    worst = 0
    for f, o in res.items():
        flag = 'ok ' if not o['nbad'] else 'BAD'
        worst += o['nbad']
        print(f"{flag} {f:10s} rows={o['n']:4d} contradictions={o['nbad']} {o['bad'] if o['nbad'] else ''}")
    # open the top 3 of each bullish list and read the verdict pill on the stock page
    page_bad = []
    for f in BULL:
        pg.evaluate(f"S.scanFilters=['{f}']; S.scanFilter='{f}'; S.scanMode='all'; S.frozen={{}}; go('scan')"); pg.wait_for_timeout(500)
        rows = pg.locator('#sl .row.gf'); n = min(3, rows.count())
        for k in range(n):
            rows = pg.locator('#sl .row.gf'); sym = rows.nth(k).get_attribute('data-sym'); rows.nth(k).click(); pg.wait_for_timeout(2200)
            pill = pg.evaluate("(document.querySelector('.top2 .pill')||{}).textContent||''")
            if any(w in pill.upper() for w in ('SELL', 'AVOID', 'EXIT')): page_bad.append(f'{f}:{sym}:{pill.strip()}')
            pg.evaluate('back()'); pg.wait_for_timeout(500)
    print('stock-page verdict contradictions:', page_bad or 'none')
    print('errors', [e for e in errs][:3])
    print('AUDIT', 'PASS' if worst == 0 and not page_bad and not errs else 'FAIL')
    b.close()
