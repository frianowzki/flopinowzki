#!/usr/bin/env python3
"""Resume FLOP boxes that were auto-suspended by the free-plan cooldown.

For each box key: list sandboxes, and if a box is suspended and its cooldownUntil
has passed, run `instabox resume <name>`.  Silent unless something happens.
"""
import datetime
import json
import os
import subprocess
import sys
import time

KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
LOG = '/data/workspace/flop/logs/box_resume.log'
NAMES = ['5walletb', 'walletc', 'walletd', 'wallete', 'walletf', 'walletg', 'walleth', 'walleti', 'walletj', 'boxA', 'boxB', 'boxC']


def log(msg):
    with open(LOG, 'a') as fh:
        fh.write(time.strftime('%H:%M:%S ') + msg + '\n')
    print(msg, flush=True)


def parse(ts):
    if not ts:
        return None
    try:
        return datetime.datetime.fromisoformat(ts.replace('Z', '+00:00'))
    except Exception:
        return None


MAX_PER_RUN = 11  # resume every box whose cooldownUntil has passed in the same pass (no 2-per-run stall)


def main():
    keys = json.load(open(KEYS))
    now = datetime.datetime.now(datetime.timezone.utc)
    resumed = 0
    for name in NAMES:
        k = keys.get(name)
        if not k:
            continue
        env = dict(os.environ, INSTABOX_API_KEY=k['instabox_api_key'])
        try:
            r = subprocess.run(['instabox', 'ls', '--json'], capture_output=True, text=True, env=env, timeout=120)
            boxes = json.loads(r.stdout)
            if r.returncode != 0 or not isinstance(boxes, list):
                log('%s ls rc=%s %s' % (name, r.returncode, (r.stderr or r.stdout).strip()[:120]))
                continue
        except Exception as e:
            log('%s ls failed: %s' % (name, str(e)[:80]))
            continue
        for b in boxes:
            if not isinstance(b, dict) or b.get('name') != name:
                continue
            if b.get('state') == 'suspended':
                cd = parse(b.get('cooldownUntil'))
                if cd and cd > now:
                    continue  # still cooling down
                try:
                    rr = subprocess.run(['instabox', 'resume', name], capture_output=True, text=True, env=env, timeout=180)
                    if rr.returncode == 0:
                        resumed += 1
                        log('%s resumed' % name)
                    else:
                        log('%s resume rc=%s %s' % (name, rr.returncode, (rr.stdout + rr.stderr).strip()[:120]))
                except Exception as e:
                    log('%s resume failed: %s' % (name, str(e)[:80]))
        if resumed >= MAX_PER_RUN:
            break


if __name__ == '__main__':
    main()
