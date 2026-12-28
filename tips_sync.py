#!/usr/bin/env python3
"""tips_sync.py — pull the live tip oracle (flop-miner-doctor /api/v1/tips) and store the
per-call recommended tips in FLOP units for the sniper / drainer to use.

Writes:
  state/tips.json       {"at": epoch, "recommended": {"openChannel":..,"settle":..,"timeout":..}, ...}
  tip_open.txt          openChannel tip in planck (integer string, FLOP * 1e18)   ← sniper reads this
  tip_settle.txt        settle tip in planck
The oracle is a read-only public endpoint; on failure the last stored values are kept.
"""
import json
import os
import time
import urllib.request

FLOP = '/data/workspace/flop'
URL = 'https://flop-miner-doctor.vercel.app/api/v1/tips'
STATE = FLOP + '/state/tips.json'
FALLBACK_OPEN = 0.0625
FALLBACK_SETTLE = 0.1574
FALLBACK_TIMEOUT = 0.0774
FALLBACK_EVIDENCE = 0.0586


def planck(flop):
    return str(int(round(float(flop) * 10**18)))


def main():
    rec = None
    try:
        req = urllib.request.Request(URL, headers={'user-agent': 'flop-tipsync/1.0'})
        d = json.loads(urllib.request.urlopen(req, timeout=30).read())
        rec = d.get('recommendedTipsFlop') or {}
        extra = {'global': d.get('globalTipsFlop'), 'untippedInclusionPct': d.get('untippedInclusionPct')}
    except Exception as e:
        extra = {'error': str(e)[:120]}
    cur = {}
    try:
        cur = json.load(open(STATE))
    except Exception:
        pass
    rec = rec or (cur.get('recommended') if isinstance(cur.get('recommended'), dict) else None) or {}
    out = {
        'at': int(time.time()),
        'recommended': {
            'openChannel': min(0.25, float(rec.get('openChannel') or FALLBACK_OPEN) * 2),  # 2x oracle: open tx confirms faster -> shorter open lock
            'settle': float(rec.get('settle') or FALLBACK_SETTLE),
            'timeout': float(rec.get('timeout') or FALLBACK_TIMEOUT),
            'registerEvidence': float(rec.get('registerEvidence') or FALLBACK_EVIDENCE),
        },
    }
    out.update(extra)
    # pool floor: never tip below the pool median (oracle global p50). A tip under the
    # median gets outbid/evicted when the pool is deep (2026-12-27 22:00 UTC: 0.0625
    # rejected 1014 in a 4.5k-deep pool at 100x; pending openChannel p50 0.077 p75 0.15)
    try:
        gp50 = float((out.get('global') or {}).get('p50') or 0)
    except Exception:
        gp50 = 0.0
    if gp50 > 0 and out['recommended']['openChannel'] < gp50:
        out['oracle_openChannel'] = out['recommended']['openChannel']
        out['recommended']['openChannel'] = round(gp50, 4)
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + '.tmp'
    json.dump(out, open(tmp, 'w'), indent=2)
    os.replace(tmp, STATE)
    open(FLOP + '/tip_open.txt', 'w').write(planck(out['recommended']['openChannel']))
    open(FLOP + '/tip_settle.txt', 'w').write(planck(out['recommended']['settle']))
    print(json.dumps(out))


if __name__ == '__main__':
    main()
