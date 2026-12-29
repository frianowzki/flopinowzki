#!/usr/bin/env python3
"""Sample the board totals into logs/rate.jsonl every 15 min (silent; no chat spam)."""
import json
import os
import time
import urllib.request

FLOP = '/data/workspace/flop'


def _main_name():
    n = os.environ.get('FLOP_MAIN_NAME')
    if n:
        return n
    try:
        b = json.load(open('/data/workspace/flop/boxes.json'))
        return (b[0] or {}).get('name') or ''
    except Exception:
        return ''

OUT = os.path.join(FLOP, 'logs', 'rate.jsonl')


def board():
    try:
        tok = open(os.path.join(FLOP, 'dash.token')).read().strip()
        r = urllib.request.urlopen('http://127.0.0.1:3100/api/board?t=' + tok, timeout=25)
        return json.loads(r.read())
    except Exception as e:
        print('board fail', str(e)[:80], flush=True)
        return None


def main():
    d = board()
    if not d:
        return
    ws = d.get('wallets') or []
    main = next((w for w in ws if w.get('name') == _main_name()), {})
    tot = d.get('totals') or {}
    row = {
        't': int(time.time()),
        'main_v': round(float(main.get('vouchers') or 0), 4),
        'main_gn': int(main.get('gn') or 0),
        'main_settled': int(main.get('settled') or 0),
        'main_active': int(main.get('active') or 0),
        'total_v': round(float(tot.get('vouchers') or 0), 4),
        'total_gn': int(tot.get('gn') or 0),
        'total_settled': int(tot.get('settled') or 0),
    }
    with open(OUT, 'a') as fh:
        fh.write(json.dumps(row) + '\n')


if __name__ == '__main__':
    main()
