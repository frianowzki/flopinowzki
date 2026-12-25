#!/usr/bin/env python3
"""Fetch the official network totals (explorer settlement-traffic) and cache them.

Writes:
  /data/workspace/flop/lb/market.json  -> raw traffic payload + savedAt (used by dash fallback)
  /data/workspace/flop/lb/coverage.json -> refreshed target/at using the local scan gn sum

Run periodically (systemd timer, every 10 min).
"""
import json
import os
import sqlite3
import time
import urllib.request

FLOP = '/data/workspace/flop'
TRAFFIC = 'https://testnet.flopscan.io/api/settlement-traffic?window=30d'
UA = {'user-agent': 'flopsync/1.0'}


def fetch():
    for _ in range(3):
        try:
            r = urllib.request.urlopen(urllib.request.Request(TRAFFIC, headers=UA), timeout=25)
            j = json.loads(r.read())
            if float(j.get('workGn') or 0) > 0:
                return j
        except Exception as e:
            print('fetch fail', str(e)[:80])
        time.sleep(3)
    return None


def db_gn():
    try:
        c = sqlite3.connect(os.path.join(FLOP, 'lb', 'channels.db'), timeout=20)
        return int(c.execute('select coalesce(sum(gn),0) from ch').fetchone()[0])
    except Exception as e:
        print('db fail', str(e)[:80])
        return 0


def main():
    j = fetch()
    if not j:
        print('traffic unavailable — cache kept')
        return
    j['savedAt'] = int(time.time())
    tmp = os.path.join(FLOP, 'lb', 'market.json.tmp')
    with open(tmp, 'w') as fh:
        json.dump(j, fh)
    os.replace(tmp, os.path.join(FLOP, 'lb', 'market.json'))
    gn = db_gn()
    tgt = float(j.get('workGn') or 0)
    if gn and tgt:
        cov = {'at': int(time.time()), 'gn_ratio': round(gn / tgt, 4), 'gn': int(gn), 'target': int(tgt)}
        tmp2 = os.path.join(FLOP, 'lb', 'coverage.json.tmp')
        with open(tmp2, 'w') as fh:
            json.dump(cov, fh)
        os.replace(tmp2, os.path.join(FLOP, 'lb', 'coverage.json'))
        print('ok target', int(tgt), 'ratio', cov['gn_ratio'])
    else:
        print('ok target', int(tgt))


if __name__ == '__main__':
    main()
