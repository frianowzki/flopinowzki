#!/usr/bin/env python3
"""Aggregate real snapshot-cap values per miner from session logs -> snap_stats.json"""
import glob, json, re, os, time
logdir = os.environ.get('FLOP_LOGDIR') or os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'logs')
st = {}
for f in glob.glob(os.path.join(logdir, 'long-session-*.log')):
    t = open(f, errors='ignore').read()
    m = re.search(r'offer-opening .* on (\w+)|snapshot-cap gate: snap=(\d+).*', t)
    mm = re.search(r'offer-opening .* on ([A-Za-z0-9]{40,})', t)
    mg = re.search(r'snapshot-cap gate: snap=(\d+)', t)
    if mm and mg:
        a, s = mm.group(1), int(mg.group(1))
        e = st.setdefault(a, {'n': 0, 'max': 0, 'sum': 0})
        e['n'] += 1; e['max'] = max(e['max'], s); e['sum'] += s
for a, e in st.items():
    e['avg'] = round(e['sum'] / e['n'], 0); del e['sum']
out = os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'snap_stats.json')
json.dump({'at': time.strftime('%FT%TZ', time.gmtime()), 'miners': st}, open(out, 'w'))
print('miners with snap data:', len(st), '| snap>=12400:', sum(1 for e in st.values() if e['max'] >= 12400), '| snap>=7900:', sum(1 for e in st.values() if e['max'] >= 7900))
