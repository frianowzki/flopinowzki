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
import math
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
# A-C1: the one hard ceiling every path respects. Env/file values cannot exceed it.
HARD_CAP = 0.25
RATCHET_MAX = 1.25   # A-H3: max +25% open tip per sync


def planck(flop):
    return str(int(round(float(flop) * 10**18)))


def env_float(name, default, lo, hi):
    """A-H4: a bad env (abc / '' / nan / inf / huge) falls back to default and is clamped."""
    try:
        v = float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default
    if not math.isfinite(v):
        return default
    return min(hi, max(lo, v))


def num(v, default, hi):
    """finite, non-negative, capped. Oracle values go through this before any arithmetic."""
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(x) or x < 0:
        return default
    return min(hi, x)


def compute_open_tip(oracle_open, gp50, cap, mult, prev):
    """Pure open-tip policy (A-C1/A-H1/A-H3/A-M1). Returns (final, want, cap_bound)."""
    g = gp50 if (isinstance(gp50, (int, float)) and math.isfinite(gp50) and gp50 > 0) else 0.0
    want = max(oracle_open, round(g * mult, 4)) if g else oracle_open
    if prev and prev > 0:
        want = min(want, round(prev * RATCHET_MAX, 4))   # no runaway ratchet
    _lim = min(HARD_CAP, cap)
    final = min(round(min(_lim, want), 4), _lim)   # rounding must never exceed the cap
    return final, round(want, 4), bool(want > _lim)


def num_pos(v, default, hi):
    """A3-M2: oracle 0 (or negative/non-finite) is treated as missing -> default."""
    x = num(v, 0.0, hi)
    return x if x > 0 else default


def clean_nums(d):
    """Drop non-finite / non-numeric leaves so json.dump(allow_nan=False) can never crash mid-write."""
    if isinstance(d, dict):
        return {k: clean_nums(v) for k, v in d.items()}
    if isinstance(d, list):
        return [clean_nums(v) for v in d]
    if isinstance(d, float):
        return d if math.isfinite(d) else None
    return d


def main():
    oracle = None
    try:
        req = urllib.request.Request(URL, headers={'user-agent': 'flop-tipsync/1.0'})
        d = json.loads(urllib.request.urlopen(req, timeout=30).read())
        r = d.get('recommendedTipsFlop')
        if isinstance(r, dict) and r:
            oracle = r
        # A-M2: prefer the per-call openChannel percentiles; global p50 mixes in transfers/settles
        _bc = d.get('byCall') or []
        _op50 = _ocnt = None
        if isinstance(_bc, list):
            for it in _bc:
                if isinstance(it, dict) and str(it.get('call') or '').startswith('computeChannel.openChannel'):
                    _op50 = it.get('p50TipFlop'); _ocnt = it.get('count')
        extra = {'global': d.get('globalTipsFlop'), 'untippedInclusionPct': d.get('untippedInclusionPct'),
                 'openChannelP50': _op50, 'openChannelCount': _ocnt}
    except Exception as e:
        extra = {'error': str(e)[:120]}
    cur = {}
    try:
        cur = json.load(open(STATE))
    except Exception:
        pass
    cur_rec = cur.get('recommended') if isinstance(cur.get('recommended'), dict) else {}
    stale = oracle is None
    if stale:
        # A-H5: oracle failed -> keep the last published tip AS-IS (no x4 compounding, no fresh
        # "at" pretending it is new). Mark stale and exit without rewriting the tip files.
        out = dict(cur) if isinstance(cur, dict) else {}
        out.update({'stale': True, 'staleAt': int(time.time()), 'error': extra.get('error')})
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        tmp = STATE + '.tmp'
        json.dump(clean_nums(out), open(tmp, 'w'), indent=2, allow_nan=False)
        os.replace(tmp, STATE)
        print(json.dumps({'stale': True, 'error': extra.get('error')}))
        return
    out = {
        'at': int(time.time()),
        'stale': False,
        'recommended': {
            # 4x oracle rec for open (lock is the bottleneck), capped
            'openChannel': min(0.5, num_pos(oracle.get('openChannel'), FALLBACK_OPEN, 0.5) * 4),
            'settle': num_pos(oracle.get('settle'), FALLBACK_SETTLE, HARD_CAP),
            'timeout': num_pos(oracle.get('timeout'), FALLBACK_TIMEOUT, HARD_CAP),
            'registerEvidence': num_pos(oracle.get('registerEvidence'), FALLBACK_EVIDENCE, HARD_CAP),
        },
    }
    out.update(clean_nums(extra))
    gp50 = 0.0
    out['gp50Source'] = 'none'
    try:
        _op = float(out.get('openChannelP50') or 0)
        if math.isfinite(_op) and _op > 0 and (out.get('openChannelCount') or 0) >= 20:
            gp50 = _op
            out['gp50Source'] = 'byCall.openChannel'
    except Exception:
        gp50 = 0.0
    # F-05: when the per-call openChannel sample is missing/small do NOT fall back to the
    # global p50 (it mixes transfers/settles) — use the oracle's own openChannel value only.
    if gp50 <= 0:
        out['gp50Source'] = 'oracle-only'
    if not math.isfinite(gp50) or gp50 < 0:
        gp50 = 0.0
    out['oracle_openChannel'] = out['recommended']['openChannel']
    _cap = env_float('FLOP_TIP_CAP_OPEN', HARD_CAP, 0.001, HARD_CAP)
    _mult = env_float('FLOP_TIP_FLOOR_MULT', 1.5, 1.0, 2.0)
    _prev = num(cur_rec.get('openChannel'), 0, HARD_CAP)
    _final, _want, _capBound = compute_open_tip(out['recommended']['openChannel'], gp50, _cap, _mult, _prev)
    out['gp50'] = round(gp50, 4)
    out['wantOpenChannel'] = _want
    out['capBound'] = _capBound
    out['recommended']['openChannel'] = _final
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    # A-H4: validate both planck strings BEFORE replacing anything, and refuse NaN/inf in the JSON
    _pl = [planck(out['recommended']['openChannel']), planck(out['recommended']['settle'])]
    # F-04: publish the consumed text files first and the JSON (commit marker) last, so a crash
    # in between leaves the JSON pointing at the previous generation, never a torn read.
    for _fn, _p in (('tip_open.txt', _pl[0]), ('tip_settle.txt', _pl[1])):
        _tmp = FLOP + '/' + _fn + '.tmp'
        open(_tmp, 'w').write(_p)
        os.replace(_tmp, FLOP + '/' + _fn)
    tmp = STATE + '.tmp'
    json.dump(clean_nums(out), open(tmp, 'w'), indent=2, allow_nan=False)
    os.replace(tmp, STATE)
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
