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
            'openChannel': min(0.5, float(rec.get('openChannel') or FALLBACK_OPEN) * 4),  # 4x oracle: open tx must confirm fast, lock is the bottleneck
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
    _cap = float(os.environ.get('FLOP_TIP_CAP_OPEN', '0.06'))
    _rec = out['recommended']['openChannel']
    # pool-median floor with a margin: a tip AT the median ties with half the pool and loses
    # ties, so aim at p50 * FLOP_TIP_FLOOR_MULT (default 1.5); the cap still bounds it
    _mult = float(os.environ.get('FLOP_TIP_FLOOR_MULT', '1.5'))
    _want = max(_rec, round(gp50 * _mult, 4)) if gp50 > 0 else _rec
    if _want > _cap:
        out['floorWonCap'] = True
    out['recommended']['openChannel'] = round(min(_cap, _want), 4)  # cap (env) after floor — 0.15 keeps priority below u64::MAX saturation at 100x
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + '.tmp'
    json.dump(out, open(tmp, 'w'), indent=2)
    os.replace(tmp, STATE)
    for _fn, _v in (('tip_open.txt', out['recommended']['openChannel']), ('tip_settle.txt', out['recommended']['settle'])):
        _tmp = FLOP + '/' + _fn + '.tmp'
        open(_tmp, 'w').write(planck(_v))
        os.replace(_tmp, FLOP + '/' + _fn)
    try:
        sync_rosie()
        try:
            sync_minerwatch()
        except Exception:
            pass
    except Exception:
        pass
    print(json.dumps(out))



ROSIE = FLOP + '/state/rosie.json'


def sync_rosie():
    """RosieLabs fee clock + miner reliability (best effort, never fails tips sync)."""
    out = {'at': int(time.time())}
    try:
        d = json.loads(urllib.request.urlopen(urllib.request.Request(
            'https://rosielabs.xyz/tools/api/fees', headers={'user-agent': 'flop-tipsync/1.0'}), timeout=20).read())
        out['fees'] = d.get('now') or {}
    except Exception as e:
        out['fees_error'] = str(e)[:80]
    try:
        d = json.loads(urllib.request.urlopen(urllib.request.Request(
            'https://rosielabs.xyz/tools/api/miners', headers={'user-agent': 'flop-tipsync/1.0'}), timeout=25).read())
        rows = d.get('rows') or []
        m = {}
        for r in rows:
            a = r.get('miner')
            rec = r.get('record') or {}
            if a:
                m[a] = {'rate': rec.get('rate'), 'settled': rec.get('settled'), 'timeouts': rec.get('timeouts'),
                        'free': r.get('free'), 'busy': r.get('busy'), 'latency': r.get('latency_ms')}
        out['miners'] = m
        out['count'] = len(m)
    except Exception as e:
        out['miners_error'] = str(e)[:80]
    try:
        tmp = ROSIE + '.tmp'
        json.dump(out, open(tmp, 'w'))
        os.replace(tmp, ROSIE)
    except Exception:
        pass
    return out


MINERWATCH = FLOP + '/state/minerwatch.json'


def sync_minerwatch():
    """QuyTu9868/flop-miner-watch miners.csv (333 endpoints + completion rate). Best effort."""
    try:
        raw = urllib.request.urlopen(urllib.request.Request(
            'https://raw.githubusercontent.com/QuyTu9868/flop-miner-watch/main/miners.csv',
            headers={'user-agent': 'flop-tipsync/1.0'}), timeout=25).read().decode('utf-8', 'replace')
        rows = raw.strip().splitlines()
        hdr = rows[0].split(',')
        out = {}
        for ln in rows[1:]:
            parts = ln.split(',')
            if len(parts) < len(hdr):
                continue
            d = dict(zip(hdr, parts))
            a = d.get('miner_address')
            if a:
                out[a] = {'endpoint': d.get('endpoint'), 'rate': d.get('completion_rate_percent'),
                          'sessions': d.get('sessions')}
        tmp = MINERWATCH + '.tmp'
        json.dump({'at': int(time.time()), 'miners': out}, open(tmp, 'w'))
        os.replace(tmp, MINERWATCH)
        return len(out)
    except Exception:
        return 0

if __name__ == '__main__':
    main()
