#!/usr/bin/env python3
"""Merge live miner endpoints from the public indexers into peers_db.json (additive)."""
import json, time, urllib.request, os, sys

FILES = ['https://flopmesh.com/api/miners?all=1',
         'https://flop.trackingport.com/api/miners',
         'https://api.floprouter.com/v1/miners?limit=1000']

def fetch(u):
    r = urllib.request.Request(u, headers={'user-agent': 'Mozilla/5.0', 'accept': 'application/json'})
    return json.load(urllib.request.urlopen(r, timeout=25))

def safe_ep(e):
    if not isinstance(e, str): return ''
    e = e.strip().rstrip('/')
    if not e.startswith('https://'): return ''
    return e

def main():
    p = os.environ.get('PEERS_DB', '/data/workspace/flop/peers_db.json')
    try: db = json.load(open(p))
    except Exception: db = {}
    m = db.get('miners') or {}
    if not isinstance(m, dict): m = {}
    got = 0; added = 0; before = len(m)
    for u in FILES:
        try: d = fetch(u)
        except Exception as e:
            print('skip', u, str(e)[:60]); continue
        for x in (d.get('data') or d.get('miners') or []):
            a = x.get('miner') or x.get('address') or x.get('account') or ''
            e = safe_ep(x.get('endpoint') or '')
            if not a or not e: continue
            got += 1
            cur = m.get(a)
            if not (isinstance(cur, dict) and cur.get('endpoint')):
                m[a] = {'endpoint': e}; added += 1
            elif not cur.get('endpoint'):
                cur['endpoint'] = e; added += 1
    db['miners'] = m; db['at'] = int(time.time())
    tmp = p + '.tmp'
    json.dump(db, open(tmp, 'w'), separators=(',', ':'))
    os.replace(tmp, p)
    print('peers_db: before=%d seen=%d added=%d total=%d' % (before, got, added, len(m)))

if __name__ == '__main__': main()
