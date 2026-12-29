#!/usr/bin/env python3
"""tips_push.py — copy the tip files (tip_open.txt / tip_settle.txt) to all 11 worker boxes
so their boxsniper reads the same oracle tips as the main host. Safe to run often; a box that
does not answer is skipped.
"""
import json
import os
import subprocess

FLOP = '/data/workspace/flop'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
BOXES = ['5walletb', 'walletc', 'walletd', 'wallete', 'walletf', 'walletg', 'walleth', 'walleti', 'walletj', 'boxA', 'boxB']


def main():
    keys = json.load(open(KEYS))
    to = open(FLOP + '/tip_open.txt').read().strip()
    ts = open(FLOP + '/tip_settle.txt').read().strip()
    ok = 0
    for sb in BOXES:
        env = dict(os.environ, INSTABOX_API_KEY=keys[sb]['instabox_api_key'])
        cmd = ("mkdir -p /data/workspace/flop/state; "
               "printf %s " + to + " > /data/workspace/flop/flop_farmOS/tip_open.txt; "
               "printf %s " + ts + " > /data/workspace/flop/flop_farmOS/tip_settle.txt; "
               "printf %s " + to + " > /data/workspace/flop/tip_open.txt; "
               "printf %s " + ts + " > /data/workspace/flop/tip_settle.txt; echo ok")
        try:
            r = subprocess.run(['instabox', 'exec', sb, '--timeout', '25', '--', 'bash', '-lc', cmd],
                               capture_output=True, text=True, env=env, timeout=60)
            if 'ok' in ((r.stdout or '') + (r.stderr or '')):
                ok += 1
        except Exception:
            pass
    print(json.dumps({'pushed': ok, 'total': len(BOXES), 'tip_open': to, 'tip_settle': ts}))


if __name__ == '__main__':
    main()
