#!/usr/bin/env python3
"""Dynamic MAXC balancer for the FLOP farm.

Every 2 minutes it probes each box (boxes.json /api/status?t=...):
  * 200  -> live wallet
  * 409 machine_cooldown -> cooling down (instabox free-plan pause)
Then it redistributes concurrency: when boxes are cooling, the wallets that are
still alive (main + live boxes) get extra slots so the farm keeps producing
instead of idling until the cooled boxes come back.

State files consumed by the snipers (re-read every loop):
  /data/workspace/flop/state/maxc_main.txt   -> main sniper (sniper.py)     (local)
  /data/workspace/flop/state/maxc_box.txt    -> box sniper  (boxsniper.py)  (per box, pushed)
"""
import base64
import hashlib
import json
import os
import subprocess
import time
import urllib.error
import urllib.request

FLOP = '/data/workspace/flop'
STATE = FLOP + '/state'
BOXES = FLOP + '/boxes.json'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
LOG = FLOP + '/logs/maxc_balance.log'
MEM = STATE + '/maxc_boxes.json'
MAIN_WALLET = 'walletA'

BASE_MAIN, BASE_BOX = 12, 14
CAP_MAIN, CAP_BOX = 20, 26


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass


def probe(b):
    url = (b.get('url') or '').rstrip('/') + '/api/status?t=' + (b.get('token') or '')
    try:
        urllib.request.urlopen(url, timeout=5).read(64)
        return 'live'
    except urllib.error.HTTPError as e:
        if e.code == 409:
            try:
                body = e.read(200).decode('utf-8', 'ignore')
            except Exception:
                body = ''
            if 'machine_cooldown' in body:
                return 'cool'
        return 'down'
    except Exception:
        return 'down'


def push_box(sb_name, api_key, maxc, code_b64, restart):
    """Write maxc_box.txt (+ optional new boxsniper.py) and restart boxsniper."""
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    cmd = 'mkdir -p /data/workspace/flop/state /data/workspace/flop/logs; echo %d > /data/workspace/flop/state/maxc_box.txt' % maxc
    if code_b64:
        cmd += "; printf '%s' " + code_b64 + " | base64 -d > /data/workspace/flop/boxsniper.py"
    if restart:
        # restart only the sniper process (session children are detached and keep running)
        cmd += (
            "; PID=$(pgrep -f '[b]oxsniper.py' | head -1); "
            "if [ -n \"$PID\" ]; then "
            "tr '\\0' '\\n' < /proc/$PID/environ | grep -E '^(SNIPER_|FLOP_|PATH)=' > /tmp/boxsniper.env 2>/dev/null; "
            "kill $PID 2>/dev/null; sleep 2; "
            "set -a; . /tmp/boxsniper.env 2>/dev/null; set +a; "
            "cd /data/workspace/flop/flop_farmOS 2>/dev/null; "
            "setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null & "
            "sleep 3; pgrep -fc '[b]oxsniper.py'; "
            "else echo no-sniper-running; fi"
        )
    else:
        cmd += '; echo ok'
    try:
        r = subprocess.run(['instabox', 'exec', sb_name, '--timeout', '90', '--', 'bash', '-lc', cmd],
                           capture_output=True, text=True, env=env, timeout=150)
        return (r.stdout or r.stderr or '').strip().replace('\n', ' | ')[-120:]
    except Exception as e:
        return 'ERR ' + str(e)[:90]


def main():
    os.makedirs(STATE, exist_ok=True)
    boxes = json.load(open(BOXES))
    keys = json.load(open(KEYS))
    sb_by_wallet = {v.get('flop_wallet'): n for n, v in keys.items()}

    stat = {}
    for b in boxes:
        if b.get('name') == MAIN_WALLET:
            continue
        stat[b['name']] = probe(b)

    nlive = sum(1 for v in stat.values() if v == 'live')
    nfree = len(stat) - nlive                     # cooling or unreachable
    slack = nfree * BASE_BOX

    if nfree == 0:
        t_main = BASE_MAIN
        t_box = BASE_BOX
    else:
        t_main = min(CAP_MAIN, BASE_MAIN + round(slack * 0.30))
        rest = max(0, slack - (t_main - BASE_MAIN))
        t_box = min(CAP_BOX, BASE_BOX + (rest // max(1, nlive)))

    with open(STATE + '/maxc_main.txt', 'w') as fh:
        fh.write(str(t_main) + '\n')

    try:
        mem = json.load(open(MEM))
    except Exception:
        mem = {}

    code = open(FLOP + '/boxsniper.py', 'rb').read()
    sha = hashlib.md5(code).hexdigest()
    code_b64 = base64.b64encode(code).decode()

    changed = []
    for name, st in stat.items():
        if st != 'live':
            if name in mem:
                mem.pop(name, None)
                changed.append(name + ':off')
            continue
        sb = sb_by_wallet.get(name)
        rec = mem.get(name, {})
        if not sb or sb not in keys:
            continue
        need_code = rec.get('ver') != sha
        need_maxc = rec.get('maxc') != t_box
        if not (need_code or need_maxc):
            continue
        out = push_box(sb, keys[sb]['instabox_api_key'], t_box, code_b64 if need_code else '', need_code)
        failed = out.startswith('ERR') or ('no-sniper-running' in out and need_code)
        if not failed:
            mem[name] = {'maxc': t_box, 'ver': sha, 'at': int(time.time()), 'out': out[-60:]}
            changed.append('%s:maxc=%d%s out=%s' % (name, t_box, ' +code' if need_code else '', out[-60:]))
        else:
            changed.append('%s:FAILED %s' % (name, out[-60:]))

    if changed:
        json.dump(mem, open(MEM, 'w'), indent=1)
        log('live=%d free=%d -> main=%d box=%d | %s' % (nlive, nfree, t_main, t_box, ' ; '.join(changed)))
    print('live=%d free=%d main=%d box=%d changed=%d' % (nlive, nfree, t_main, t_box, len(changed)))


if __name__ == '__main__':
    main()
