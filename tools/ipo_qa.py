#!/usr/bin/env python3
"""Playwright check of the IPO screens on a scratch copy of www/ with the integration hooks applied.
   Offline: NSE / chittorgarh / GMP pages are the real captures in tools/ipo_fixtures; Yahoo + news from the QA mocks (qa/v3.py).
   Clock fixed at 2026-12-11 12:00 IST (the day the NSE/chittorgarh captures were taken).
   python3 tools/ipo_qa.py   → screenshots in /tmp/ipo_shots, prints page errors (must be none)."""
import os, sys, shutil, subprocess, time, json
HERE = os.path.dirname(os.path.abspath(__file__)); WWW = os.path.join(HERE, '..', 'www'); FX = os.path.join(HERE, 'ipo_fixtures')
SRV, PORT, SHOTS = '/tmp/srv_ipo', 8797, '/tmp/ipo_shots'
sys.path.insert(0, '/home/claude/qa')
os.environ.setdefault('QA_NOW', '2026-12-11T12:00:00+05:30')
exec(open('/home/claude/v3.py').read().split('with sync_playwright()')[0])  # handle, gnews, mock, set_now, sync_playwright, CORS

def fx(n): return open(os.path.join(FX, n), encoding='utf-8').read()
def setup():
    subprocess.run(['pkill', '-f', f'http.server {PORT}'], check=False); time.sleep(0.3)
    shutil.rmtree(SRV, ignore_errors=True); shutil.copytree(WWW, SRV)
    for f in ('nse.json', 'us.json'):
        if os.path.exists('/tmp/srv/' + f): shutil.copy('/tmp/srv/' + f, SRV)
    subprocess.run([sys.executable, os.path.join(HERE, 'ipo_integrate.py'), SRV], check=True)
    subprocess.Popen([sys.executable, '-m', 'http.server', str(PORT)], cwd=SRV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(0.8)

CORS = {'Access-Control-Allow-Origin': '*'}
def ipo_route(route):
    u = route.request.url
    m = [('all-upcoming-issues', 'nse-upcoming.json'), ('ipo-current-issue', 'nse-current.json'), ('ipo-detail?symbol=INCRDFIN', 'nse-detail.json'), ('ipo-detail?symbol=ACOL', 'nse-detail-3.json'),
         ('gmpwala.in', 'gmp-gmpwala.html'), ('ipomaster.net', 'gmp-ipomaster.html'), ('ipo_dashboard', 'chittorgarh-dashboard.html'), ('incred-holdings-ipo', 'chittorgarh-detail4-incred.html'),
         ('ipo_subscription/incred', 'chittorgarh-sub-incred.html'), ('appl-containers-ipo', 'chittorgarh-detail3.html'), ('public-past-issues', 'nse-past-issues-trimmed.json')]
    for k, f in m:
        if k in u: return route.fulfill(body=fx(f), content_type='application/json' if f.endswith('.json') else 'text/html', headers=CORS)
    if 'nseindia.com/' in u and u.rstrip('/').endswith('nseindia.com'): return route.fulfill(body='<html></html>', content_type='text/html', headers=CORS)
    return route.fulfill(status=404, body='', headers=CORS)

def main():
    setup(); os.makedirs(SHOTS, exist_ok=True); errs = []
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
        ctx = b.new_context(viewport={'width': 400, 'height': 860}, device_scale_factor=2)
        mock(ctx)
        for pat in ('**/*nseindia.com/**', '**/*chittorgarh.com/**', '**/gmpwala.in/**', '**/ipomaster.net/**', '**/*chittorgarh.net/**'):
            ctx.route(pat, ipo_route)
        pg = ctx.new_page(); pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.on('console', lambda m: errs.append('console: ' + m.text) if m.type == 'error' and 'Failed to load resource' not in m.text else None)
        pg.goto(f'http://localhost:{PORT}/index.html'); pg.wait_for_timeout(2500)
        pg.evaluate("go('ipo')"); pg.wait_for_selector('.ip-tile', timeout=60000); pg.wait_for_timeout(1500)
        n_tiles = pg.eval_on_selector_all('.ip-tile', 'e => e.length'); pg.screenshot(path=f'{SHOTS}/1_open.png', full_page=False)
        info = pg.evaluate("Ipo.list().map(d => [d.name, d.status, d.rating && d.rating.score, d.rating && d.rating.verdict, d.gmp])")
        pg.click('[data-seg="UPCOMING"]'); pg.wait_for_timeout(400); pg.screenshot(path=f'{SHOTS}/2_upcoming.png')
        pg.click('[data-seg="OPEN"]'); pg.wait_for_timeout(300)
        inc = pg.evaluate("(Ipo.list().find(d => d.symbol === 'INCRDFIN') || {}).id")
        pg.evaluate(f"openIpo('{inc}')"); pg.wait_for_selector('.ip-hero'); pg.wait_for_timeout(800)
        pg.screenshot(path=f'{SHOTS}/3_detail_top.png'); pg.screenshot(path=f'{SHOTS}/4_detail_full.png', full_page=True)
        pg.evaluate("IpoReg.Pans.save([{pan:'ABCDE1234F', nick:'Me'}])"); pg.click('#ipAllot'); pg.wait_for_timeout(400); pg.screenshot(path=f'{SHOTS}/5_allot.png')
        pg.evaluate("document.querySelector('.sheet').remove(); back()"); pg.wait_for_timeout(400)
        pg.click('#ipMenu'); pg.wait_for_timeout(600); pg.screenshot(path=f'{SHOTS}/6_menu.png'); pg.evaluate("document.querySelector('.sheet').remove()")
        pg.click('[data-seg="HISTORY"]'); pg.wait_for_timeout(800); pg.screenshot(path=f'{SHOTS}/7_history.png')
        pg.evaluate("S.tab='home'; render()"); pg.wait_for_timeout(1200)
        home = pg.eval_on_selector_all('#ipHome', 'e => e.length')
        if home: pg.eval_on_selector('#ipHome', 'e => e.scrollIntoView()'); pg.screenshot(path=f'{SHOTS}/8_home_card.png')
        pg.evaluate("document.documentElement.dataset.theme='light'; go('ipo')"); pg.wait_for_timeout(600); pg.screenshot(path=f'{SHOTS}/9_light.png')
        b.close()
    print(json.dumps({'tiles_open': n_tiles, 'home_card': home, 'ipos': info}, ensure_ascii=False, indent=0)[:3000])
    errs = [e for e in errs if 'net::' not in e]
    print('PAGE ERRORS:', len(errs)); [print(' ', e[:300]) for e in errs[:20]]

if __name__ == '__main__': main()
