#!/usr/bin/env python3
"""unstick_loop.py — every few minutes: (a) if the chain nonce moved, log it and start the
emitters (same as burst_watch); (b) if it is stuck, try to slip a fresh mortal timeout into a
pool backend that no longer holds the stuck head (node/spray_submit.mjs)."""
import json, os, subprocess, time, urllib.request

FLOP = '/data/workspace/flop'
STATE = FLOP + '/state/burst_watch.json'
LOG = FLOP + '/logs/burst_watch.log'
def _main_addr():
    a = os.environ.get('BURST_ADDR', '')
    if a:
        return a
    try:
        return json.load(open('/data/workspace/flop/wallet.json')).get('address', '')
    except Exception:
        return ''


ADDR = _main_addr()
NODE = FLOP + '/node'


def log(m):
    line = time.strftime('%Y-%m-%d %H:%M:%S ', time.localtime()) + m
    try:
        open(LOG, 'a').write(line + '\n')
    except OSError:
        pass
    print(line)


def open_lock_held():
    import glob
    return any(os.path.isdir(d) for d in glob.glob('/tmp/flop-openlock-*') if not d.endswith('.longwait'))


def pending_count():
    try:
        r = subprocess.run(['node', NODE + '/pendingcnt.mjs'], cwd=NODE, capture_output=True, text=True, timeout=90)
        lines = [l for l in (r.stdout or '').strip().splitlines() if l.strip()]
        if r.returncode == 0 and lines:
            return int(json.loads(lines[-1]).get('pending', 0))
    except Exception:
        pass
    return None  # unknown -> caller must fail closed (skip spray)


def chain_nonce():
    req = urllib.request.Request('https://testnet.flopscan.io/api/accounts/' + ADDR,
                                 headers={'user-agent': 'flop-unstick/1.0'})
    return int(json.loads(urllib.request.urlopen(req, timeout=15).read())['nonce'])


def pick_cid():
    b = json.load(open(FLOP + '/boxes.json'))[0]
    d = json.loads(urllib.request.urlopen(b['url'] + '/api/settled?t=' + b['token'], timeout=40).read())
    op = [a for a in (d.get('active') or []) if (a.get('status') or '') == 'open']
    return op[0]['channelId'] if op else None


def main():
    try:
        cur = json.load(open(STATE))
    except Exception:
        cur = {'nonce': None}
    try:
        n = chain_nonce()
    except Exception as e:
        log('unstick: nonce fetch failed ' + str(e)[:80]); return
    if cur.get('nonce') is not None and n > cur['nonce']:
        log('UNSTICK: NONCE MOVED %s -> %d (+%d) — starting emitters' % (cur['nonce'], n, n - cur['nonce']))
        cur['nonce'] = n
        json.dump(cur, open(STATE, 'w'), indent=2)
        if os.environ.get('UNSTICK_AUTOSTART') == '1':
            subprocess.run(['sudo', '-n', 'systemctl', 'start', 'flop-sniper', 'flop-watch', 'flop-autodrain.timer'],
                           capture_output=True)
        else:
            log('unstick: auto-start skipped (report-only)')
        return
    cid = pick_cid()
    if not cid:
        return
    try:
        if open_lock_held():
            log('unstick: open lock held by a session -> skip timeout spray')
            return
        _pc = pending_count()
        if _pc is None:
            log('unstick: pending count unavailable -> skip timeout spray (fail-closed)')
            return
        if _pc > 0:
            log('unstick: pending tx in pool -> skip timeout spray')
            return
        if os.environ.get('UNSTICK_SPRAY') != '1':
            log('unstick: spray disabled (report-only; set UNSTICK_SPRAY=1 to enable) cid=%s' % str(cid)[:14])
            return
        r = subprocess.run(['node', NODE + '/spray_submit.mjs', cid, os.environ.get('UNSTICK_N', '8')],
                           cwd=NODE, capture_output=True, text=True, timeout=300)
        line = [l for l in (r.stdout or '').splitlines() if l.strip().startswith('{')]
        log('unstick round: ' + (line[-1][:120] if line else 'no output'))
    except Exception as e:
        log('unstick spray failed: ' + str(e)[:100])


if __name__ == '__main__':
    main()
