#!/usr/bin/env python3
"""auto_drain.py — keep every wallet's active-channel count at or below the cap.

Every tick (default 120 s):
  * read the wallet's active channels from its own /api/settled endpoint
  * if active > TARGET (default 45), pick the OLDEST open channels above the target
    and submit computeChannel.timeout for them (permissionless, refunds the escrow)
    through the batch submitter (tbatch.mjs, SDK signer, explicit nonces)
  * log what was submitted; never touches channels younger than MIN_AGE_MIN (default 30)
    so an in-flight session is not killed before it can settle

Runs on the main host for the main wallet; the same script can be pushed to worker
hosts (AUTO_DRAIN_KS / AUTO_DRAIN_PW / AUTO_DRAIN_API override the paths and URL).
"""
import json
import os
import subprocess
import time
import urllib.request

FLOP = '/data/workspace/flop'
BOXES = FLOP + '/boxes.json'
LOG = FLOP + '/logs/auto_drain.log'
STATE = FLOP + '/state/auto_drain.json'
TARGET = int(os.environ.get('AUTO_DRAIN_TARGET', '45'))
BATCH = int(os.environ.get('AUTO_DRAIN_BATCH', '12'))
MIN_AGE_MIN = int(os.environ.get('AUTO_DRAIN_MIN_AGE_MIN', '30'))
KS = os.environ.get('AUTO_DRAIN_KS', FLOP + '/wallet.json')
PW = os.environ.get('AUTO_DRAIN_PW', FLOP + '/.keypass')
NODE_DIR = os.environ.get('AUTO_DRAIN_NODE_DIR', '/tmp/v4')
TBATCH = os.environ.get('AUTO_DRAIN_TBATCH', NODE_DIR + '/tbatch.mjs')
BASE = os.environ.get('AUTO_DRAIN_BASE', 'http://127.0.0.1:3000')
TOKEN = os.environ.get('AUTO_DRAIN_TOKEN', '')


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass
    print(line)


def load_token():
    global TOKEN
    if TOKEN:
        return TOKEN
    try:
        b = json.load(open(BOXES))[0]
        TOKEN = b.get('token') or ''
    except Exception:
        TOKEN = ''
    return TOKEN


def active_list():
    url = BASE.rstrip('/') + '/api/settled?t=' + load_token()
    d = json.load(urllib.request.urlopen(url, timeout=60))
    return d.get('active') or [], d.get('active_totals') or {}


def main():
    try:
        act, tot = active_list()
    except Exception as e:
        log('active fetch failed: ' + str(e)[:80])
        return
    n = len(act)
    if n <= TARGET:
        return
    now_ms = time.time() * 1000
    opens = [a for a in act if (a.get('status') or '') == 'open']
    opens.sort(key=lambda a: int(a.get('atMs') or 0))
    cand = [a for a in opens if (now_ms - int(a.get('atMs') or 0)) > MIN_AGE_MIN * 60000]
    need = n - TARGET
    pick = cand[:min(BATCH, need)]
    if not pick:
        log('active %d > target %d but no eligible (old) open channel' % (n, TARGET))
        return
    idf = STATE + '.ids'
    open(idf, 'w').write('\n'.join(a['channelId'] for a in pick))
    env = dict(os.environ, KS=KS, PW=PW, TIP=os.environ.get('AUTO_DRAIN_TIP', '18446744073709551615'))
    try:
        r = subprocess.run(['node', TBATCH, idf, str(len(pick))], cwd=NODE_DIR, env=env,
                           capture_output=True, text=True, timeout=180)
        out = (r.stdout or '').strip().splitlines()[-1] if (r.stdout or '').strip() else ''
        log('active=%d target=%d picked=%d -> %s' % (n, TARGET, len(pick), out[:200]))
    except Exception as e:
        log('batch submit failed: ' + str(e)[:100])


if __name__ == '__main__':
    main()
