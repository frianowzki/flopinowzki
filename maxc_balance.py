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
import glob
import hashlib
import json
import os
import re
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
def _main_wallet_name():
    """H-10: safe read — bad/missing boxes.json must not crash nor fall back to a placeholder."""
    n = os.environ.get('FLOP_MAIN_NAME') or ''
    if n:
        return str(n)
    try:
        b = json.load(open('/data/workspace/flop/boxes.json'))
        if isinstance(b, list) and b and (b[0] or {}).get('name'):
            return str(b[0]['name'])
    except Exception:
        pass
    return ''


MAIN_WALLET = _main_wallet_name()

BASE_MAIN, BASE_BOX = 50, 15   # 8 GB box: 15 sessions (~336 MB each measured) leaves ~1.5 GB free
CAP_MAIN, CAP_BOX = 70, 16


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass



def main_at_cap():
    """Reservation state for the main wallet.

    2 -> jammed at the protocol per-identity reservation cap   (main=0)
    1 -> probe: cap window elapsed, board still shows no headroom -> give main 1 slot
         so the sniper tries an open and, if still capped, logs TooManyActiveReservations
         which restamps main_cap.json (cheap 8-min probe as documented)
    0 -> headroom available / free (main fires normally)

    Signals:
      * a TooManyActiveReservations open failure in a snipe log written in the last 8 min
      * within 8 min of such an error AND the board shows active escrow >= balance
    """
    now = time.time()
    sf = STATE + '/main_cap.json'
    try:
        cap_at = float(json.load(open(sf)).get('at') or 0)
    except Exception:
        cap_at = 0.0
    cutoff = now - 480
    try:
        for f in glob.glob(FLOP + '/logs/snipe-*.log'):
            try:
                if os.path.getmtime(f) < cutoff:
                    continue
                with open(f, 'r', errors='ignore') as fh:
                    if 'TooManyActiveReservations' in fh.read()[-6000:]:
                        cap_at = now
                        json.dump({'at': now}, open(sf, 'w'))
                        return 2
            except OSError:
                pass
    except Exception:
        pass
    no_headroom = False
    try:
        tok = open(FLOP + '/dash.token').read().strip()
        req = urllib.request.Request('http://127.0.0.1:3100/api/board?t=' + tok)
        d = json.loads(urllib.request.urlopen(req, timeout=6).read().decode())
        for w in d.get('wallets') or []:
            if w.get('name') == MAIN_WALLET:
                bal = float(w.get('balance') or 0)
                esc = float(w.get('act_escrow') or 0)
                no_headroom = bal > 0 and esc >= bal
    except Exception:
        no_headroom = (now - cap_at <= 5400)
    if not no_headroom:
        return 0
    if now - cap_at <= 480:
        return 2
    return 1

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


def push_box(sb_name, api_key, maxc, code_b64, restart, helper_b64):
    """Write maxc_box.txt (+ optional new boxsniper.py) and restart boxsniper."""
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    cmd = ('mkdir -p /data/workspace/flop/state /data/workspace/flop/logs; '
           'echo %d > /data/workspace/flop/state/maxc_box.txt' % maxc)
    if helper_b64:
        cmd += "; printf '%s' " + helper_b64 + " | base64 -d > /data/workspace/flop/restart_bs.sh; chmod +x /data/workspace/flop/restart_bs.sh"
    if code_b64:
        cmd += "; printf '%s' " + code_b64 + " | base64 -d > /data/workspace/flop/boxsniper.py"
    if restart:
        cmd += "; bash /data/workspace/flop/restart_bs.sh"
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
    # boxes.json names (walletG/walletI/walletK) differ from the wallet names (walletG/walletI/walletK)
    def _norm(x):
        x = re.sub(r'[^a-z0-9]', '', str(x or '').lower())
        return x[1:] if x.startswith('5') else x
    sb_by_norm = {_norm(v.get('flop_wallet')): n for n, v in keys.items()}
    def find_sb(name):
        return sb_by_wallet.get(name) or sb_by_norm.get(_norm(name))

    stat = {}
    for b in boxes:
        if b.get('name') == MAIN_WALLET:
            continue
        stat[b['name']] = probe(b)

    nlive = sum(1 for v in stat.values() if v == 'live')
    nfree = len(stat) - nlive                     # cooling or unreachable
    slack = nfree * BASE_BOX

    # only concentrate slots when the fleet is really short-handed (<=4 boxes live);
    # otherwise stay at the calm baseline: bursts of 20+16 overload the miners' close workers
    if nlive >= 6 or nfree == 0:
        t_main = BASE_MAIN
        t_box = BASE_BOX
    else:
        t_main = min(CAP_MAIN, BASE_MAIN + round(slack * 0.30))
        rest = max(0, slack - (t_main - BASE_MAIN))
        t_box = min(CAP_BOX, BASE_BOX + (rest // max(1, nlive)))

    # safety override: if state/maxc_cap_override.txt exists (e.g. TooManyActiveReservations),
    # cap both targets at that value until the file is removed
    try:
        _ov = int(float(open(STATE + '/maxc_cap_override.txt').read().strip()))
        if _ov > 0:
            t_main = min(t_main, _ov); t_box = min(t_box, _ov)
    except Exception:
        pass

    _mc = main_at_cap()
    if _mc == 2:
        try:
            prev = int(float(open(STATE + '/maxc_main.txt').read().strip()))
        except Exception:
            prev = -1
        if prev != 0:
            log('main at reservation cap (no balance headroom) -> main=0, probe open every 8m')
        t_main = 0
    elif _mc == 1:
        log('main cap probe (8m window elapsed, still no headroom) -> main=1')
        t_main = 1

    with open(STATE + '/maxc_main.txt', 'w') as fh:
        fh.write(str(t_main) + '\n')

    try:
        mem = json.load(open(MEM))
    except Exception:
        mem = {}

    code = open(FLOP + '/boxsniper.py', 'rb').read()
    sha = hashlib.md5(code).hexdigest()
    code_b64 = base64.b64encode(code).decode()
    helper_b64 = base64.b64encode(open(FLOP + '/restart_bs.sh', 'rb').read()).decode()

    changed = []
    for name, st in stat.items():
        if st != 'live':
            if name in mem:
                mem.pop(name, None)
                changed.append(name + ':off')
            continue
        sb = find_sb(name)
        rec = mem.get(name, {})
        if not sb or sb not in keys:
            continue
        need_code = rec.get('ver') != sha
        need_maxc = rec.get('maxc') != t_box
        if not (need_code or need_maxc):
            continue
        out = push_box(sb, keys[sb]['instabox_api_key'], t_box, code_b64 if need_code else '', need_code, helper_b64)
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
