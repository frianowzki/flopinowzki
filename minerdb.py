#!/usr/bin/env python3
"""Search the miner database (cap, snap, highcap, endpoint).

  python3 minerdb.py              # top 20 by snap_max then cap
  python3 minerdb.py 5Example        # substring match on address
  python3 minerdb.py --settled    # only miners with snap_max >= 7900
"""
import json, sys

DB = '/data/workspace/flop/miners_db.json'


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    flags = {a for a in sys.argv[1:] if a.startswith('--')}
    q = args[0] if args else ''
    limit = 20
    for a in sys.argv[1:]:
        if a.startswith('--limit='):
            limit = int(a.split('=', 1)[1])
    d = json.load(open(DB)).get('miners', {})
    rows = []
    for addr, v in d.items():
        if q and q.lower() not in addr.lower():
            continue
        if '--settled' in flags and (v.get('snap_max') or 0) < 7900:
            continue
        if '--ep' in flags and not v.get('endpoint'):
            continue
        rows.append((addr, v))
    rows.sort(key=lambda r: (-(r[1].get('snap_max') or 0), -(r[1].get('cap') or 0)))
    print('miners_db:', len(d), 'matched:', len(rows))
    for addr, v in rows[:limit]:
        print(f"{addr}  cap={v.get('cap')}  snap_max={v.get('snap_max')}  snap_n={v.get('snap_n')}  "
              f"highcap={bool(v.get('highcap'))}  ep={v.get('endpoint')}")


if __name__ == '__main__':
    main()
