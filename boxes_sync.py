#!/usr/bin/env python3
"""boxes_sync.py — probe every box and sync the farm files to the LIVE (non-cooling) ones only.

State source of truth (same probe the watchdog uses):
  GET <box url>/api/status?t=<token>
    200                      -> LIVE
    409 + machine_cooldown   -> COOLING (message carries "until <ISO>")
    anything else / timeout  -> UNKNOWN

Usage:
  python3 boxes_sync.py --status          # table: label  state  since  sniper  md5-mismatch
  python3 boxes_sync.py --sync            # push changed files to LIVE boxes + restart boxsniper
  python3 boxes_sync.py --sync --force    # push + restart every LIVE box even if md5 matches

Never use a hand-written list of box names: the list is ALWAYS derived from the live probe.
"""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

FLOP = '/data/workspace/flop'
BOXES = FLOP + '/boxes.json'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
LOG = FLOP + '/logs/boxes_sync.log'
STATE = FLOP + '/state/boxes_sync.json'
MAIN_LABEL = 'MAIN'
# remote path -> local source (canonical copy in the repo/state)
FILES = {
    '/data/workspace/flop/flop_farmOS/session_offer.mjs': FLOP + '/flop_farmOS/session_offer.mjs',
    '/data/workspace/flop/flop_farmOS/session_rules.mjs': FLOP + '/flop_farmOS/session_rules.mjs',
    '/data/workspace/flop/flop_farmOS/wallet_lock.mjs': FLOP + '/flop_farmOS/wallet_lock.mjs',
    '/data/workspace/flop/flop_farmOS/secure_fs.mjs': FLOP + '/flop_farmOS/secure_fs.mjs',
    '/data/workspace/flop/flop_farmOS/proof.mjs': FLOP + '/flop_farmOS/proof.mjs',
    '/data/workspace/flop/flop_farmOS/livesnap.mjs': FLOP + '/flop_farmOS/livesnap.mjs',
    '/data/workspace/flop/boxsniper.py': FLOP + '/boxsniper.py',
    '/data/workspace/flop/state/haul.json': FLOP + '/state/haul.json',
    # TC-H3: the drain/pool surface that the box actually runs must be synced too
    '/data/workspace/flop/state/txpool.json': FLOP + '/state/txpool.json',
    '/data/workspace/flop/flop_farmOS/batch_force.mjs': FLOP + '/flop_farmOS/batch_force.mjs',
    '/data/workspace/flop/flop_farmOS/batch_timeout_self.mjs': FLOP + '/flop_farmOS/batch_timeout_self.mjs',
    '/data/workspace/flop/flop_farmOS/nonce_watch.mjs': FLOP + '/flop_farmOS/nonce_watch.mjs',
    '/data/workspace/flop/auto_drain.py': FLOP + '/auto_drain.py',
    '/data/workspace/flop/box_drain.sh': FLOP + '/box_drain.sh',
    '/data/workspace/flop/box_noncewatch.sh': FLOP + '/box_noncewatch.sh',
    # claim surface: flap/faucet retry logic must reach the boxes too
    '/data/workspace/flop/highcap_peers.json': FLOP + '/highcap_peers.json',
    '/data/workspace/flop/flop_farmOS/claim.mjs': FLOP + '/flop_farmOS/claim.mjs',
    # the box claim loop runs `node claim.mjs` from /data/workspace/flop (root), so the root copy is the live one
    '/data/workspace/flop/claim.mjs': FLOP + '/claim.mjs',
    '/data/workspace/flop/flop_farmOS/claim-until-granted.sh': FLOP + '/flop_farmOS/claim-until-granted.sh',
    '/data/workspace/flop/claim-until-granted.sh': FLOP + '/claim-until-granted.sh',
}


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass
    print(line)


def probe(b):
    url = (b.get('url') or '').rstrip('/') + '/api/status?t=' + (b.get('token') or '')
    try:
        urllib.request.urlopen(url, timeout=6).read(32)
        return 'live', ''
    except urllib.error.HTTPError as e:
        try:
            body = e.read(200).decode('utf-8', 'ignore')
        except Exception:
            body = ''
        if e.code == 409 and 'machine_cooldown' in body:
            m = re.search(r'until ([0-9T:\-Z]+)', body)
            return 'cool', (m.group(1) if m else '')
        return 'unknown', 'http %s' % e.code
    except Exception as ex:
        return 'unknown', str(ex)[:40]


def sb_map(keys):
    """label as it appears in boxes.json -> instabox sandbox name."""
    out = {}
    for n, v in keys.items():
        w = str(v.get('flop_wallet') or '')
        k = re.sub(r'[^a-z0-9]', '', w.lower())
        for key in {w, k, ('5' + k) if not k.startswith('5') else k, k[1:] if k.startswith('5') else k}:
            if key:
                out[key] = n
    return out


def sh(sb, api_key, cmd, timeout=90):
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    try:
        r = subprocess.run(['instabox', 'exec', sb, '--timeout', str(timeout), '--', 'bash', '-lc', cmd],
                           capture_output=True, text=True, env=env, timeout=timeout + 30)
        return (r.stdout or '') + (r.stderr or '')
    except Exception as e:
        return 'ERR ' + str(e)[:80]


def local_md5s():
    out = {}
    for dst, src in FILES.items():
        try:
            out[dst] = hashlib.md5(open(src, 'rb').read()).hexdigest()
        except FileNotFoundError:
            # A-H11: a fresh clone has no state/haul.json — skip that file instead of crashing
            print('WARN: local source missing, skipped: %s' % src, file=sys.stderr)
    return out


def inspect(sb, api_key):
    """remote md5 per file + boxsniper count + boxsniper md5 (single round trip)."""
    parts = []
    for i, dst in enumerate(FILES):
        parts.append("md5sum %s 2>/dev/null | cut -d' ' -f1" % dst)
    cmd = '; echo ---; '.join(parts) + "; echo ---; pgrep -fc 'boxsniper[.]py'"
    out = sh(sb, api_key, cmd)
    vals = [x.strip() for x in out.split('---')]
    mds = {dst: (vals[i] if i < len(vals) else '') for i, dst in enumerate(FILES)}
    snipers = 0
    if len(vals) > len(FILES):
        try:
            snipers = int((vals[len(FILES)].strip().splitlines() or ['0'])[-1])
        except Exception:
            snipers = 0
    return mds, snipers


def main():
    args = sys.argv[1:]
    sync = '--sync' in args
    force = '--force' in args
    status = '--status' in args or not sync

    boxes = json.load(open(BOXES))
    keys = json.load(open(KEYS))
    mp = sb_map(keys)
    lmd5 = local_md5s()
    rows = []
    for b in boxes:
        name = b.get('name')
        st, detail = probe(b)
        sb = mp.get(name) or mp.get(re.sub(r'[^a-z0-9]', '', str(name).lower()))
        row = {'name': name, 'state': st, 'detail': detail, 'sb': sb, 'pushed': [], 'sniper': None}
        if sb == 'main' or not sb or sb not in keys:
            row['note'] = 'main/local' if sb == 'main' else 'no key'
            rows.append(row)
            continue
        if st == 'live':
            api_key = keys[sb]['instabox_api_key']
            mds, snipers = inspect(sb, api_key)
            row['sniper'] = snipers
            diff = [d for d in FILES if d in lmd5 and mds.get(d) != lmd5[d]]
            row['diff'] = diff
            if sync:
                for dst in diff:
                    _raw = open(FILES[dst], 'rb').read()
                    _want = hashlib.md5(_raw).hexdigest()   # hash at push time: txpool.json changes every minute
                    b64 = base64.b64encode(_raw).decode()
                    # chunk the payload: instabox exec rejects commands > 65536 bytes (session_offer.mjs is 48 KB -> 65 KB b64)
                    _tmp = '%s.b64.%d' % (dst, os.getpid())
                    _new = dst + '.new'
                    sh(sb, api_key, 'rm -f ' + _tmp + ' ' + _new)
                    for _i in range(0, len(b64), 30000):
                        sh(sb, api_key, "printf '%s' " + b64[_i:_i + 30000] + " >> " + _tmp)
                    # H-1: decode to a NEW file, verify its md5 before touching dst, then atomic mv.
                    # (the old code wrote `> dst` in place: a partial/truncated b64 left a broken file)
                    out = sh(sb, api_key, 'base64 -d ' + _tmp + ' > ' + _new + ' ; md5sum ' + _new + " 2>/dev/null | cut -d' ' -f1")
                    got = out.strip().splitlines()[-1].strip() if out.strip() else ''
                    if got == _want and sh(sb, api_key, 'mv -f ' + _new + ' ' + dst + ' && rm -f ' + _tmp + ' && echo ok').strip().splitlines()[-1:] == ['ok']:
                        row['pushed'].append(os.path.basename(dst))
                    else:
                        sh(sb, api_key, 'rm -f ' + _tmp + ' ' + _new)
                        row.setdefault('push_failed', []).append(os.path.basename(dst))
                if row.get('push_failed'):
                    # A-H11: never restart a box on a partial/failed push
                    row['restart'] = 'skipped-push-failed'
                elif any(os.path.basename(p) != 'txpool.json' for p in row['pushed']) or force or snipers != 1:
                    out = sh(sb, api_key, "bash /data/workspace/flop/restart_bs.sh")
                    row['restart'] = out.strip().splitlines()[-1][:40] if out.strip() else '?'
        rows.append(row)

    if sync:
        changed = [r for r in rows if r.get('pushed') or r.get('restart')]
        if changed:
            for r in changed:
                log('SYNC %s live: pushed=%s sniper=%s' % (r['name'], ','.join(r.get('pushed') or []) or '-', r.get('restart', '?')))
        else:
            log('SYNC: all live boxes already at current md5')

    # table
    print('\n%-9s %-8s %-22s %-7s %s' % ('box', 'state', 'until/note', 'sniper', 'files'))
    for r in rows:
        files = ''
        if r['state'] == 'live':
            files = ('need: ' + ','.join(os.path.basename(x) for x in r['diff']) if r.get('diff')
                     else 'up-to-date') + (' | pushed: ' + ','.join(r['pushed']) if r.get('pushed') else '')
        print('%-9s %-8s %-22s %-7s %s' % (r['name'], r['state'], r['detail'][:22], r.get('sniper') if r.get('sniper') is not None else '-', files))

    try:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        json.dump({'at': int(time.time()), 'rows': rows}, open(STATE, 'w'), indent=1, default=str)
    except OSError:
        pass


if __name__ == '__main__':
    main()
