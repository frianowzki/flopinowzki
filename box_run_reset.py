#!/usr/bin/env python3
"""box_run_reset.py — keep every farm box out of the free-plan max-run cooldown.

Free-plan runtime (instabox docs): a run starts at 120 min, grows +120 with use up to 480.
At the cap the box pauses and enters a cooldown (5-20 / 60-75 / 120-135 min, escalating).
A *manual* pause/resume starts a fresh run and resets the cooldown counter (the run ends
with no cooldown owed). So: once a box has been running > RESET_AFTER minutes, pause and
resume it (memory is preserved) — the run clock restarts, no cooldown is ever owed.
"""
import datetime
import json
import os
import subprocess
import sys
import time

FLOP = '/data/workspace/flop'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
LOG = FLOP + '/logs/box_run_reset.log'
RESET_AFTER_MIN = int(os.environ.get('RESET_AFTER_MIN', '180'))
NAMES = ['5walletb', 'walletc', 'walletd', 'wallete', 'walletf', 'walletg', 'walleth', 'walleti', 'walletj', 'boxA', 'boxB', 'boxC']


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass
    print(line)


def main():
    keys = json.load(open(KEYS))
    now = datetime.datetime.now(datetime.timezone.utc)
    for name in NAMES:
        k = keys.get(name)
        if not k:
            continue
        env = dict(os.environ, INSTABOX_API_KEY=k['instabox_api_key'])
        try:
            r = subprocess.run(['instabox', 'ls', '--json'], capture_output=True, text=True, env=env, timeout=90)
            j = json.loads(r.stdout)
            b = (j if isinstance(j, list) else [j])[0]
        except Exception as e:
            log('%s ls failed: %s' % (name, str(e)[:80]))
            continue
        if b.get('state') != 'running':
            continue
        rs = b.get('runStartedAt')
        if not rs:
            continue
        try:
            started = datetime.datetime.fromisoformat(rs.replace('Z', '+00:00'))
        except Exception:
            continue
        age = (now - started).total_seconds() / 60.0
        if age < RESET_AFTER_MIN:
            continue
        try:
            subprocess.run(['instabox', 'pause', name], capture_output=True, text=True, env=env, timeout=120)
            time.sleep(3)
            rr = subprocess.run(['instabox', 'resume', name], capture_output=True, text=True, env=env, timeout=180)
            ok = rr.returncode == 0
            log('%s run age %.0f min -> pause+resume %s' % (name, age, 'ok' if ok else 'FAILED rc=%s' % rr.returncode))
        except Exception as e:
            log('%s reset failed: %s' % (name, str(e)[:80]))


if __name__ == '__main__':
    main()
