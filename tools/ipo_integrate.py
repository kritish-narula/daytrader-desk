#!/usr/bin/env python3
"""IPO integration hooks (agent D) for files owned by others: index.html, app.js, ui-home.js, security.js.
   python3 tools/ipo_integrate.py <www-dir>   applies them in place (idempotent; the lead runs it on www/ once,
   the QA script runs it on a scratch copy). Prints each hook it applied or found already present."""
import re, sys, os

def sub_once(path, old, new, tag):
    s = open(path, encoding='utf-8').read()
    if new in s:
        print(f'  = {tag} (already)'); return
    if old not in s:
        raise SystemExit(f'  ! {tag}: anchor not found in {os.path.basename(path)}')
    open(path, 'w', encoding='utf-8').write(s.replace(old, new, 1)); print(f'  + {tag}')

def main(www):
    idx, app, home, sec = (os.path.join(www, f) for f in ('index.html', 'app.js', 'ui-home.js', 'security.js'))
    # index.html — CSP hosts (connect for the browser/dev path; native CapacitorHttp ignores CSP) + logo images
    s = open(idx, encoding='utf-8').read()
    hosts = ['https://www.chittorgarh.com', 'https://webnodejs.chittorgarh.com', 'https://gmpwala.in', 'https://ipomaster.net',
             'https://in.mpms.mufg.com', 'https://ipostatus.kfintech.com', 'https://0uz601ms56.execute-api.ap-south-1.amazonaws.com',
             'https://ipo.bigshareonline.com', 'https://ipo1.bigshareonline.com', 'https://ipo2.bigshareonline.com', 'https://api.maashitla.com']
    m = re.search(r'connect-src ([^;]*);', s)
    missing = [h for h in hosts if h not in m.group(1)]
    if missing:
        s = s.replace(m.group(0), 'connect-src ' + m.group(1) + ' ' + ' '.join(missing) + ';', 1); print('  + CSP connect-src IPO hosts')
    if 'img-src \'self\' data: https://www.chittorgarh.net' not in s:
        s = s.replace("img-src 'self' data:;", "img-src 'self' data: https://www.chittorgarh.net https://www.chittorgarh.com https://cdn.ipowatch.in;", 1); print('  + CSP img-src IPO logos')
    if 'ipo.css' not in s:
        s = s.replace('<link rel="stylesheet" href="options.css">', '<link rel="stylesheet" href="options.css"><link rel="stylesheet" href="ipo.css">', 1); print('  + ipo.css')
    if 'ipo-core.js' not in s:
        s = s.replace('<script src="local.js"></script><script src="localscan.js"></script>',
                      '<script src="local.js"></script><script src="localscan.js"></script><script src="ipo-core.js"></script><script src="ipo.js"></script><script src="ipo-reg.js"></script><script src="ipo-research.js"></script><script src="ui-ipo.js"></script>', 1); print('  + IPO scripts (after local.js/localscan.js, before boot.js)')
    open(idx, 'w', encoding='utf-8').write(s)
    # app.js — router keys
    sub_once(app, "chain: () => window.vChain ? vChain() :",
             "ipo: () => window.vIpo ? vIpo() : $('#view').innerHTML = '<div class=\"empty\"><span class=\"spin\"></span> IPOs loading…</div>', ipod: () => window.vIpoDetail ? vIpoDetail() : go('ipo'), chain: () => window.vChain ? vChain() :", 'router ipo / ipod')
    # app.js — an IPO alert opens the IPO page, not a stock page
    sub_once(app, "document.querySelectorAll('[data-asym]').forEach(r => r.onclick = () => { S.mkt = r.dataset.amkt;",
             "document.querySelectorAll('[data-asym]').forEach(r => r.onclick = () => { if (/^IPO:/.test(r.dataset.asym)) { if (window.openIpo) openIpo(r.dataset.asym.slice(4)); return; } S.mkt = r.dataset.amkt;", 'alerts → IPO page')
    # ui-home.js — Home card (India only)
    sub_once(home, "  ${window.morningCardHTML ? morningCardHTML() : ''}",
             "  ${mkt === 'IN' && window.ipoCardHTML ? ipoCardHTML() : ''}\n  ${window.morningCardHTML ? morningCardHTML() : ''}", 'home card HTML')
    sub_once(home, "window.bindMorningCard && bindMorningCard();", "window.bindIpoCard && bindIpoCard(); window.bindMorningCard && bindMorningCard();", 'home card bind')
    # security.js — PANs encrypted in the vault when the app PIN is on
    sub_once(sec, "SECRET_KEYS = ['cfg', 'session', 'pf', 'trades'];", "SECRET_KEYS = ['cfg', 'session', 'pf', 'trades', 'pans'];", "Sec vault key 'pans'")

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), '..', 'www'))
