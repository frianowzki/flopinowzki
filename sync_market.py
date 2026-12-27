#!/usr/bin/env python3
"""Fetch the official network totals (explorer settlement-traffic) and cache them.

Writes:
  /data/workspace/flop/lb/market.json  -> raw traffic payload + savedAt (used by dash fallback)
  /data/workspace/flop/lb/coverage.json -> refreshed target/at using the local scan gn sum
  /data/workspace/flop/lb/doctor.json  -> flop-miner-doctor snapshots (network / agent / miners)
  miners_db.json -> freeSlots + perSlotRateGn merged from the doctor miners feed

Run periodically (systemd timer, every 10 min).
"""
import json
import os
import sqlite3
import time
import urllib.request

FLOP = '/data/workspace/flop'
TRAFFIC = 'https://testnet.flopscan.io/api/settlement-traffic?window=30d'
DOCTOR = 'https://flop-miner-doctor.vercel.app'
WALLET = os.environ.get('FLOP_WALLET', '')
if not WALLET:
    try:
        WALLET = json.load(open(FLOP + '/boxes.json'))[0].get('address', '')
    except Exception:
        pass
UA = {'user-agent': 'flopsync/1.0'}


def fetch(url, tries=3, check=None):
    for _ in range(tries):
        try:
            r = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30)
            j = json.loads(r.read())
            if check is None or check(j):
                return j
        except Exception as e:
            print('fetch fail', url[:60], str(e)[:80])
        time.sleep(3)
    return None


def write_json(name, obj):
    p = os.path.join(FLOP, 'lb', name)
    tmp = p + '.tmp'
    with open(tmp, 'w') as fh:
        json.dump(obj, fh)
    os.replace(tmp, p)


def db_gn():
    try:
        c = sqlite3.connect(os.path.join(FLOP, 'lb', 'channels.db'), timeout=20)
        return int(c.execute('select coalesce(sum(gn),0) from ch').fetchone()[0])
    except Exception as e:
        print('db fail', str(e)[:80])
        return 0


def doctor():
    """flop-miner-doctor (read-only JSON APIs): network, agent audit, vetted miners."""
    net = fetch(DOCTOR + '/api/network', check=lambda j: isinstance(j, dict) and j)
    agent = fetch(DOCTOR + '/api/agent?agent=' + WALLET, check=lambda j: isinstance(j, dict) and 'agent' in j)
    mins = fetch(DOCTOR + '/api/miners', check=lambda j: isinstance(j, dict) and j.get('miners'))
    miners = (mins or {}).get('miners') or []
    if isinstance(miners, list) and not miners:
        miners = None
    doc = {'savedAt': int(time.time())}
    if net:
        doc['network'] = net
    if agent:
        doc['agent'] = agent
    if miners:
        doc['miners'] = miners
    if len(doc) == 1:
        print('doctor unavailable — cache kept')
        return
    write_json('doctor.json', doc)

    # merge miner health (freeSlots, perSlotRateGn) into miners_db for the sniper
    if miners:
        p = os.path.join(FLOP, 'miners_db.json')
        try:
            db = json.load(open(p))
            if not os.path.exists(p + '.bak'):
                open(p + '.bak', 'wb').write(open(p, 'rb').read())
            m = db.setdefault('miners', {})
            n = 0
            for x in miners:
                a = x.get('address')
                if not a:
                    continue
                cur = m.setdefault(a, {})
                for k in ('perSlotRateGn', 'freeSlots', 'liveSlots', 'healthTag', 'score',
                          'capGflopsPerSec', 'latencyMs', 'maxTurns', 'maxDurationBlocks'):
                    if x.get(k) is not None:
                        cur[k] = x[k]
                if x.get('minEscrowFlop') is not None:
                    cur['min_escrow'] = x['minEscrowFlop']
                n += 1
            db['n'] = len(m)
            tmp = p + '.tmp'
            with open(tmp, 'w') as fh:
                json.dump(db, fh)
            os.replace(tmp, p)
            print('doctor ok: net=%s agent=%s miners=%d merged=%d' % (bool(net), bool(agent), len(miners), n))
        except Exception as e:
            print('doctor merge fail', str(e)[:100])
    else:
        print('doctor ok: net=%s agent=%s miners=0' % (bool(net), bool(agent)))


def fx():
    """USD→IDR reference rate (open.er-api.com), refreshed with the market sync."""
    j = fetch('https://open.er-api.com/v6/latest/USD', check=lambda x: isinstance(x, dict) and (x.get('rates') or {}).get('IDR'))
    if not j:
        print('fx unavailable — cache kept')
        return
    idr = float(j['rates']['IDR'])
    write_json('fx.json', {'idr': idr, 'at': int(time.time()), 'src': 'open.er-api.com'})
    print('fx ok idr', round(idr, 2))


def main():
    fx()
    doctor()
    j = fetch(TRAFFIC, check=lambda x: float(x.get('workGn') or 0) > 0)
    if not j:
        print('traffic unavailable — cache kept')
        return
    j['savedAt'] = int(time.time())
    write_json('market.json', j)
    gn = db_gn()
    tgt = float(j.get('workGn') or 0)
    if gn and tgt:
        cov = {'at': int(time.time()), 'gn_ratio': round(gn / tgt, 4), 'gn': int(gn), 'target': int(tgt)}
        write_json('coverage.json', cov)
        print('ok target', int(tgt), 'ratio', cov['gn_ratio'])
    else:
        print('ok target', int(tgt))


if __name__ == '__main__':
    main()
