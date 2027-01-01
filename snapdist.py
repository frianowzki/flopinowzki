#!/usr/bin/env python3
"""Report snapshot distribution of miners and of offers passing our filters."""
import json, urllib.request
from collections import Counter

BASE = '/data/workspace/flop'


def snap(v):
    return int(v.get('perSlotRateGn') or v.get('snap_max') or 0)


def bucket(s):
    if s <= 0: return '0'
    if s < 5000: return '1-5k'
    if s < 20000: return '5-20k'
    if s < 100000: return '20-100k'
    if s < 500000: return '100-500k'
    return '500k+'


def main():
    db = json.load(open(BASE + '/peers_db.json'))['miners']
    print('miners total', len(db))
    print('snap buckets (all)', dict(Counter(bucket(snap(v)) for v in db.values())))
    ready = [v for v in db.values() if v.get('endpoint') and (v.get('freeSlots') or 0) > 0]
    print('ready freeSlots>0', len(ready), dict(Counter(bucket(snap(v)) for v in ready)))
    # live offers from mailbox
    offers = []
    for off in range(0, 600, 100):
        try:
            u = 'https://mailbox.testnet.flop.network/api/session-offers?limit=100&offset=%d' % off
            d = json.loads(urllib.request.urlopen(u, timeout=15).read())
        except Exception as e:
            print('mailbox err', off, str(e)[:60]); break
        rows = d.get('data') or d.get('offers') or d.get('rows') or []
        if not rows:
            break
        for r in rows:
            offers.append(r.get('offer') if isinstance(r.get('offer'), dict) else r)
    print('offers fetched', len(offers))
    c3 = Counter(); ok = 0; big = 0
    for o in offers:
        m = o.get('miner')
        me = float(o.get('minEscrow') or 0) / 1e18
        dur = int(o.get('maxDuration') or 0)
        if not m or me > 5.0 or dur < 900:
            continue
        ok += 1
        s = snap(db.get(m) or {})
        c3[bucket(s)] += 1
        if s >= 20000:
            big += 1
    print('offers pass esc<=5 dur>=900:', ok, dict(c3), 'snap>=20k:', big)


if __name__ == '__main__':
    main()
