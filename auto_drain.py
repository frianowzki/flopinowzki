#!/usr/bin/env python3
"""auto_drain.py — keep the wallet's active-channel count at or below the cap.

Every tick (systemd timer, 120 s):
  1. read the active-channel count from the local /api/settled endpoint
  2. if active > TARGET (default 45) run node/batch_timeout_self.mjs, which batches
     computeChannel.batchTimeout (up to maxCleanupBatch=32 ids per tx) across every
     expired Open channel of this wallet — ~10 txs for the whole pile.
  3. log the last JSON result lines.

Env overrides (used when deployed on a box):
  AUTO_DRAIN_KS / AUTO_DRAIN_PW / AUTO_DRAIN_BASE / AUTO_DRAIN_TOKEN
"""
import json
import os
import subprocess
import time
import urllib.request

FLOP = '/data/workspace/flop'
BOXES = FLOP + '/boxes.json'
LOG = FLOP + '/logs/auto_drain.log'
TARGET = int(os.environ.get('AUTO_DRAIN_TARGET', '45'))
KS = os.environ.get('AUTO_DRAIN_KS', FLOP + '/wallet.json')
PW = os.environ.get('AUTO_DRAIN_PW', FLOP + '/.keypass')
HERE = os.path.dirname(os.path.abspath(__file__))
NODE_DIR = os.environ.get('AUTO_DRAIN_NODE_DIR', FLOP + '/node')
def _pick(name):
    for d in (NODE_DIR, HERE, FLOP, FLOP + '/flop_farmOS'):
        p = os.path.join(d, name)
        if os.path.exists(p):
            return p
    return os.path.join(NODE_DIR, name)
BATCHER = os.environ.get('AUTO_DRAIN_BATCHER') or _pick('batch_force.mjs') or _pick('batch_timeout_self.mjs')
PENDING = os.environ.get('AUTO_DRAIN_PENDING') or _pick('pendingcnt.mjs')
BASE = os.environ.get('AUTO_DRAIN_BASE', 'http://127.0.0.1:3000')
TOKEN = os.environ.get('AUTO_DRAIN_TOKEN', '')
_tip_cap = float(os.environ.get('DRAIN_TIP_CAP', '2.0') or 2.0)
_tip_req = float(os.environ.get('AUTO_DRAIN_TIP_FLOP', '0.15') or 0.15)
TIP = str(min(max(0.0, _tip_cap), max(0.0, _tip_req)))  # honour DRAIN_TIP_CAP (drop-in raises this past 0.5)
CHUNK = os.environ.get('AUTO_DRAIN_CHUNK', '32')
WAIT_MS = os.environ.get('AUTO_DRAIN_WAIT_MS', '120000')
ERA = '32'  # short mortal era: same priority as the pack but the smallest valid_till -> queue front
MODE = 'single'  # hard-pinned: one timeout per nonce
PENDING_MAX = int(os.environ.get('AUTO_DRAIN_PENDING_MAX', '1'))
PAUSE_S = int(os.environ.get('AUTO_DRAIN_PAUSE_S', '900'))  # how long the sniper stays quiet so a running session can finish and free the open lock


def pending_count():
    r = subprocess.run(['node', PENDING], cwd=os.path.dirname(PENDING),
                       env=dict(os.environ, KS=KS), capture_output=True, text=True, timeout=90)
    if r.returncode != 0:
        raise RuntimeError('pendingcnt rc=%s' % r.returncode)
    lines = [l for l in (r.stdout or '').strip().splitlines() if l.strip()]
    if not lines:
        raise RuntimeError('pendingcnt empty output')
    j = json.loads(lines[-1])
    if 'pending' not in j:
        raise RuntimeError('pendingcnt no pending field')
    return int(j['pending'])


def open_lock_held():
    import glob
    return any(os.path.isdir(d) for d in glob.glob('/tmp/flop-openlock-*') if not d.endswith('.longwait'))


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


def active_count():
    url = BASE.rstrip('/') + '/api/settled?t=' + load_token()
    d = json.load(urllib.request.urlopen(url, timeout=60))
    return len(d.get('active') or [])


def main():
    try:
        n = active_count()
    except Exception as e:
        log('active fetch failed: ' + str(e)[:80])
        return
    if n <= TARGET:
        return
    try:
        if os.path.exists(FLOP + '/state/drain_cooldown.txt') and time.time() - os.path.getmtime(FLOP + '/state/drain_cooldown.txt') < 60:
            return
    except OSError:
        pass
    if open_lock_held():
        try:
            pf = FLOP + '/state/drain_pause_until'
            last = os.path.getmtime(pf) if os.path.exists(pf) else 0
            if time.time() - last > max(120, PAUSE_S - 60):
                open(pf, 'w').write(str(int(time.time() + PAUSE_S)))
                log('drain pause window requested: sniper paused %ds' % PAUSE_S)
        except Exception:
            pass
        log('active=%d target=%d -> open lock held (session opening) -> skip tick' % (n, TARGET))
        return
    try:
        pc = pending_count()
        if pc >= PENDING_MAX:
            log('active=%d target=%d pending=%d -> wait (queue full)' % (n, TARGET, pc))
            return
    except Exception as e:
        log('pending check failed: ' + str(e)[:80] + ' -> skip tick')
        return
    try:
        pw = open(PW).read().strip()
    except OSError as e:
        log('passfile unreadable: ' + str(e)[:80])
        return
    if not pw:
        log('passfile empty -> skip tick')
        return
    env = dict(os.environ)
    env['FLOP_ERA_TX'] = ERA
    env.pop('FLOP_KEY_PASSWORD', None)   # A3-H11: password via --passfile, not env
    cmd = ['node', BATCHER, '--keystore', KS, '--passfile', PW, '--tip-flop', TIP, '--chunk', CHUNK, '--wait-ms', WAIT_MS, '--era', ERA, '--mode', MODE, '--max-tx', '1']
    try:
        r = subprocess.run(cmd, cwd=os.path.dirname(BATCHER) or '.', env=env, capture_output=True, text=True, timeout=420)
        lines = [l for l in (r.stdout or '').strip().splitlines() if l.strip()]
        tail = ' | '.join(lines[-2:])[:300] if lines else (r.stderr or '')[-200:].replace('\n', ' ')
        log('active=%d target=%d -> %s' % (n, TARGET, tail))
        if 'WAIT_TIMEOUT' in tail:
            try:
                open(FLOP + '/state/drain_cooldown.txt', 'w').write(str(int(time.time())))
            except OSError:
                pass
    except Exception as e:
        log('batch_timeout run failed: ' + str(e)[:120])


if __name__ == '__main__':
    main()
