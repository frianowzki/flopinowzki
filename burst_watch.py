#!/usr/bin/env python3
"""burst_watch.py — watch the MAIN wallet's chain nonce every minute.

When the head-of-line tx finally mines (nonce moves), the farm is unblocked: log the burst and
turn the emitters back on automatically (sniper, watchdog, drain timer). When the nonce has not
moved, do nothing (do not add more transactions behind a stuck head).

State: state/burst_watch.json {"nonce": last_seen, "at": epoch, "burst_at": epoch|null}
"""
import json
import os
import subprocess
import time

FLOP = '/data/workspace/flop'
STATE = FLOP + '/state/burst_watch.json'
LOG = FLOP + '/logs/burst_watch.log'
PROBE = FLOP + '/node/nonce_probe.mjs'
NODE_DIR = FLOP + '/node'


def log(msg):
    line = time.strftime('%Y-%m-%d %H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass
    print(line)


EXPLORER = 'https://testnet.flopscan.io/api/accounts/'
def _main_addr():
    a = os.environ.get('BURST_ADDR', '')
    if a:
        return a
    try:
        return json.load(open('/data/workspace/flop/wallet.json')).get('address', '')
    except Exception:
        return ''


MAIN_ADDR = _main_addr()


def probe_http():
    import urllib.request
    req = urllib.request.Request(EXPLORER + MAIN_ADDR, headers={'user-agent': 'flop-burstwatch/1.0'})
    d = json.loads(urllib.request.urlopen(req, timeout=15).read())
    return {'nonce': int(d['nonce']), 'pending': None, 'head': None, 'src': 'explorer'}


def probe():
    try:
        return probe_http()
    except Exception as e:
        err = str(e)[:80]
    r = subprocess.run(['node', PROBE], cwd=NODE_DIR, capture_output=True, text=True, timeout=45)
    lines = [l for l in (r.stdout or '').splitlines() if l.strip().startswith('{')]
    if not lines:
        raise RuntimeError('http ' + err + '; node: ' + (r.stderr or '')[-120:].replace('\n', ' '))
    return json.loads(lines[-1])


def main():
    try:
        cur = json.load(open(STATE))
    except Exception:
        cur = {'nonce': None, 'at': 0, 'burst_at': None}
    try:
        p = probe()
    except Exception as e:
        log('probe failed: ' + str(e)[:120])
        return
    n = p['nonce']
    prev = cur.get('nonce')
    moved = prev is not None and n > prev
    if prev is None:
        cur['nonce'] = n
    elif moved:
        delta = n - prev
        cur['nonce'] = n
        cur['burst_at'] = int(time.time())
        _pend = p.get('pending')
        log('NONCE MOVED %d -> %d (+%d), pending %s -> starting emitters' % (prev, n, delta, '?' if _pend is None else _pend))
        if os.environ.get('BURST_AUTOSTART') == '1':
            subprocess.run(['sudo', '-n', 'systemctl', 'start', 'flop-sniper', 'flop-watch', 'flop-autodrain.timer'],
                           capture_output=True)
        else:
            log('auto-start skipped (report-only; set BURST_AUTOSTART=1 to enable)')
    cur['at'] = int(time.time())
    cur['pending'] = p['pending']
    cur['head'] = p['head']
    tmp = STATE + '.tmp'
    json.dump(cur, open(tmp, 'w'), indent=2)
    os.replace(tmp, STATE)


if __name__ == '__main__':
    main()
