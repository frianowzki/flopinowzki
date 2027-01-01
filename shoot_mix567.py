#!/usr/bin/env python3
"""5/6/7-turn mixed shooter.

  r = random();  turns = 7 if r < p7 else 6 if r < p7+p6 else 5
  * 7-turn draws ONLY from the strict gate list (fit7_strict_out.json — preset offer-7turn):
    dur 1200, rate >= 14500, free >= 10x rate, need <= 920, in_progress <= 20, rel >= 0.60.
  * 5/6-turn use the usual fit5_out.json / fit6_out.json lists.

usage: shoot_mix567.py --keystore PATH --password-file PATH --max-shots N --tag TAG
       [--list5 PATH] [--list6 PATH] [--list7 PATH] [--p7 0.15] [--p6 0.60] [--cwd DIR]
"""
import fcntl
import argparse, json, subprocess, os, time, random
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument('--keystore', required=True)
ap.add_argument('--password-file', required=True)
ap.add_argument('--max-shots', type=int, default=40)
ap.add_argument('--tag', required=True)
ap.add_argument('--list5', default='/tmp/fit5_out.json')
ap.add_argument('--list6', default='/tmp/fit6_out.json')
ap.add_argument('--list7', default='/tmp/fit7_strict_out.json')
ap.add_argument('--p7', type=float, default=0.15)
ap.add_argument('--p15', type=float, default=0.0)
ap.add_argument('--list15', default='')
ap.add_argument('--p6', type=float, default=0.60)
ap.add_argument('--gate', type=int, default=25)
ap.add_argument('--cwd', default='/data/workspace/flop/flop_farmOS')
ap.add_argument('--logdir', default=os.environ.get('FLOP_LOGDIR') or os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'logs'))
ap.add_argument('--promptdir', default=os.environ.get('FLOP_PROMPTDIR') or os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'prompts'))
ap.add_argument('--min-balance', type=float, default=0)
ap.add_argument('--escrow', type=float, default=0.5)
a = ap.parse_args()


def load(path):
    try:
        fits = [x for x in json.load(open(path)) if x.get('fits') and x.get('endpoint')]
    except Exception:
        fits = []
    seen = set(); out = []
    for c in fits:
        if c['miner'] in seen:
            continue
        seen.add(c['miner']); out.append(c)
    return out


L = {5: load(a.list5), 6: load(a.list6), 7: load(a.list7)}
L[15] = load(a.list15) if a.list15 else L[7]
print(f"[{a.tag}] candidates 5t={len(L[5])} 6t={len(L[6])} 7t={len(L[7])} max {a.max_shots} p7={a.p7} p6={a.p6}", flush=True)

env = dict(os.environ)
env['FLOP_KEY_PASSWORD'] = open(a.password_file).read().strip()
env.setdefault('FLOP_STATE', os.environ.get('FLOP_STATE', '/data/workspace/flop'))
env['FLOP_RPC'] = 'https://testnet.flop.network'
env['FLOP_RPC_TIMEOUT_MS'] = '90000'

cnt = {5: 0, 6: 0, 7: 0, 15: 0}


MAX_CONCURRENT = int(os.environ.get('FLOP_SHOOT_CONCURRENCY', '10'))
MIN_AVAIL_MB = int(os.environ.get('FLOP_SHOOT_MIN_AVAIL_MB', '1800'))


def _mem_avail_mb():
    try:
        for line in open('/proc/meminfo'):
            if line.startswith('MemAvailable:'):
                return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 99999


def _alive_sessions():
    n = 0
    for ent in os.listdir('/proc'):
        if not ent.isdigit():
            continue
        try:
            if b'session_offer.mjs' in open(f'/proc/{ent}/cmdline', 'rb').read():
                n += 1
        except OSError:
            pass
    return n


def _wait_for_room():
    """Never let shooters stack past MAX_CONCURRENT or starve the box of RAM (OOM kills Hermes)."""
    waited = 0
    while True:
        alive = _alive_sessions()
        avail = _mem_avail_mb()
        if alive < MAX_CONCURRENT and avail >= MIN_AVAIL_MB:
            return True
        if waited == 0:
            print(f"{time.strftime('%H:%M:%S')} hold: {alive} sessions alive, {avail}MB free "
                  f"(cap {MAX_CONCURRENT} / >= {MIN_AVAIL_MB}MB)", flush=True)
        time.sleep(5)
        waited += 5
        if waited >= 600:
            print(f"{time.strftime('%H:%M:%S')} hold gave up after 600s", flush=True)
            return False


IDXS = [x for x in os.environ.get('SHOOT_INDEXERS','https://hayesfloptribe.com,https://mailbox.testnet.flop.network,https://flopmesh.com').split(',') if x] or ['https://hayesfloptribe.com', 'https://mailbox.testnet.flop.network', 'https://flopmesh.com']
_idx = [0]


def shoot(turns, c):
    if not _wait_for_room():
        return False, 'room-timeout'
    cnt[turns] += 1
    n = cnt[turns]
    tag = f"{a.tag}-{turns}t-{n}-{c['miner'][:6]}-{c['dur']}"
    log = Path(a.logdir) / f"long-session-{tag}.log"
    cmd = ['node', 'session_offer.mjs', '--keystore', a.keystore,
           '--rpc', 'https://testnet.flop.network', '--indexer', c.get('indexer') or IDXS[_idx[0] % len(IDXS)], '--miner', c['miner'], '--endpoint', c['endpoint'], '--model', c.get('model') or MODEL_NAME,
           '--escrow', str(min(4.5, max(a.escrow, round(float(c.get('minEscrow') or 0) * 1.05 + 0.01, 2)))),
           '--duration', str(int(c['dur'])), '--fee-ceiling', '120', '--wait-capacity', '1',
           '--turns', str(int(turns)),  # the 5/6/7/15 choice only reached the log tag before
           '--prompt-file', f"{a.promptdir}/prompt-vyn-{(n - 1) % 4 + 1}.txt"]
    f = open(log, 'a')
    # per-wallet open lock: serialize tx submission so two sessions of the same
    # wallet never submit with the same nonce (1014 Priority is too low).
    lk = open('/tmp/flop-open-%s.lock' % (os.path.basename(a.keystore).replace('.json', '')), 'w')
    fcntl.flock(lk, fcntl.LOCK_EX)
    p = subprocess.Popen(cmd, cwd=a.cwd, stdout=f, stderr=f, stdin=subprocess.DEVNULL,
                         env=env, start_new_session=True)
    t0 = time.time()
    while time.time() - t0 < 200:
        time.sleep(1)
        txt = ''
        try:
            txt = log.read_text(errors='ignore')[-3000:]
        except Exception:
            pass
        if ('turn 1/' in txt) or ('offer open submitted' in txt) or ('"ok":' in txt) or p.poll() is not None:
            break
    try:
        fcntl.flock(lk, fcntl.LOCK_UN); lk.close()
    except Exception:
        pass
    for _ in range(max(0, a.gate - int(time.time() - t0))):
        time.sleep(1)
        if p.poll() is not None:
            try:
                tail = log.read_text(errors='replace')[-600:]
                if 'no live signed offer' in tail or 'HTTP 503' in tail:
                    _idx[0] += 1
                if 'miner_busy' in tail:
                    _BUSY[c['miner']] = time.time() + 300
                if 'OfferNonceUsed' in tail:
                    _LIVE['at'] = 0
                    _LIVE['rows'] = [r for r in _LIVE.get('rows', []) if r.get('miner') != c['miner']]
            except Exception:
                pass
            return False, tag
    return True, tag


def balance():
    try:
        r = subprocess.run(['node', 'bal.mjs', a.keystore], cwd=a.cwd, capture_output=True, text=True, timeout=40,
                           env={**os.environ, 'FLOP_RPC': 'https://testnet.flop.network'})
        return float(r.stdout.strip().splitlines()[-1])
    except Exception:
        return None




_BADF = os.environ.get('FLOP_BAD_MINERS') or os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'bad_peers.json')
_QUAL = {'at': 0, 'blocked': set()}


def _load_bad():
    try:
        with open(_BADF) as fh:
            d = json.load(fh)
        now = time.time()
        return {k: v for k, v in d.items() if v > now}
    except Exception:
        return {}


def _mark_bad(m, hours=6):
    # shooters share bad_peers.json: lock around the read-modify-write and replace atomically
    try:
        import fcntl
        lockf = _BADF + '.lock'
        with open(lockf, 'a+') as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                d = {}
                try:
                    with open(_BADF) as fh:
                        d = json.load(fh)
                except Exception:
                    d = {}
                d[m] = time.time() + hours * 3600
                tmp = '%s.%d.tmp' % (_BADF, os.getpid())
                with open(tmp, 'w') as fh:
                    json.dump(d, fh)
                os.replace(tmp, _BADF)
            finally:
                fcntl.flock(lk, fcntl.LOCK_UN)
    except Exception:
        pass


def _quality_blocked():
    """miners whose recent FLOPScan channels show refunds >= payments."""
    import urllib.request
    now = time.time()
    if now - _QUAL['at'] < 300:
        return _QUAL['blocked']
    try:
        req = urllib.request.Request('https://testnet.flopscan.io/api/compute-channels?limit=200', headers={'user-agent': 'flop/1'})
        d = json.loads(urllib.request.urlopen(req, timeout=15).read())
        pa, rf = {}, {}
        for c in (d.get('data') or []):
            m = c.get('miner'); st = str(c.get('status') or '').lower(); ps = str(c.get('paymentStatus') or '').upper()
            if not m: continue
            if 'settle' in st or ps == 'PAID': pa[m] = pa.get(m, 0) + 1
            if 'refund' in st or ps == 'REFUNDED' or 'timedout' in st: rf[m] = rf.get(m, 0) + 1
        blocked = {m for m in rf if rf.get(m, 0) > 0 and rf.get(m, 0) >= pa.get(m, 0)}
        _QUAL.update(at=now, blocked=blocked)
    except Exception:
        pass
    return _QUAL['blocked']


_TP = {'at': 0, 'ep': {}, 'bad': set()}


def _tp():
    """TrackingPort directory: endpoint + 24h success stats (cache 300s)."""
    import urllib.request
    now = time.time()
    if now - _TP['at'] < 300 and (_TP['ep'] or _TP['bad']):
        return _TP
    try:
        req = urllib.request.Request('https://flop.trackingport.com/api/miners', headers={'user-agent': 'flop/1'})
        d = json.loads(urllib.request.urlopen(req, timeout=20).read())
        ep, bad = {}, set()
        for m in (d.get('miners') or []):
            a = m.get('address')
            if not a:
                continue
            if m.get('endpoint'):
                ep[a] = m['endpoint']
            sr = m.get('successRate24h')
            to = ((m.get('outcomes24h') or {}).get('timeout') or 0)
            st = (m.get('outcomes24h') or {}).get('settled') or 0
            st24 = m.get('settled24h')
            if sr is not None and (float(sr) < 0.7 or (to > st and st > 0) or (st24 is not None and int(st24) < 8)):
                bad.add(a)
        _TP.update(at=now, ep=ep, bad=bad)
    except Exception:
        pass
    return _TP


_KY = {'at': 0, 'rank': {}}


def _ky():
    """kiyo flop-index ranking (expected G_n per channel incl failures), cache 300s."""
    import urllib.request
    now = time.time()
    if now - _KY['at'] < 300 and _KY['rank']:
        return _KY['rank']
    out = {}
    for mdl in (m[0] for m in MODELS):
        try:
            req = urllib.request.Request('https://flop.kiyo-tech.com/v1/route/best/' + mdl, headers={'user-agent': 'flop/1'})
            d = json.loads(urllib.request.urlopen(req, timeout=15).read())
            for i, c in enumerate(d.get('candidates') or []):
                a = c.get('account')
                if a:
                    out[a] = {'score': float(c.get('score') or 0), 'success': float(c.get('success') or 0), 'endpoint': c.get('endpoint'), 'rank': i + 1, 'gn': float(c.get('gn_per_settle') or 0)}
        except Exception:
            pass
    if out:
        _KY['at'] = now; _KY['rank'] = out
    return out


_FB = {'at': 0, 'busy': set()}


def _fb():
    """flopscan miner busy/gateway flags (cache 300s). Empty set while API is down."""
    import urllib.request
    now = time.time()
    if now - _FB['at'] < 300:
        return _FB['busy']
    try:
        req = urllib.request.Request('https://testnet.flopscan.io/api/miners', headers={'user-agent': 'flop/1'})
        d = json.loads(urllib.request.urlopen(req, timeout=15).read())
        arows = d.get('data') or []
        b = set()
        for m in arows:
            a = m.get('address')
            if not a:
                continue
            busy = any(m.get(k) for k in ('busy', 'minerBusy', 'miner_busy'))
            st = m.get('status')
            if isinstance(st, str) and 'busy' in st.lower():
                busy = True
            gw = m.get('gateway')
            if isinstance(gw, dict) and (gw.get('busy') or gw.get('online') is False or str(gw.get('state') or '').lower() in ('busy', 'offline')):
                busy = True
            if busy:
                b.add(a)
        if arows:
            _FB.update(at=now, busy=b)
    except Exception:
        pass
    return _FB['busy']


_SR = {}
_BUSY = {}


def _sr_ok(m):
    """FLOPScan gate (Kriptolia 0.1.27 + settlesReliably):
    - recent channels at paying escrow must not be mostly refunded/dropped (2h)
    - miner must not be stalled (openNow>=10 & last paid >15 min) or swamped
    - closed>=5, settled ratio>=0.9, last paid <=6h
    """
    import urllib.request
    now = time.time()
    e = _SR.get(m)
    if e and now - e[0] < 600:
        return e[1]
    try:
        req = urllib.request.Request('https://testnet.flopscan.io/api/miners/' + m, headers={'user-agent': 'flop/1'})
        d = json.loads(urllib.request.urlopen(req, timeout=10).read())
        if d.get('isActive') is False or d.get('blacklisted'):
            _SR[m] = (now, False); return False
        lease = ((d.get('calibration') or {}).get('leaseState'))
        if lease is not None and lease != 'active':
            _SR[m] = (now, False); return False
        if d.get('availability') == 'unavailable':
            _SR[m] = (now, False); return False
        work = d.get('work') or {}
        sess = work.get('recentSessions') or []
        now_ms = now * 1000
        paid = [x for x in sess if x.get('paymentStatus') == 'PAID' and now_ms - int(x.get('updatedAt') or 0) < 2*3600e3]
        min_paid = min([int(x.get('escrow') or 0) for x in paid], default=None)
        def paying(x):
            return min_paid is None or int(x.get('escrow') or 0) >= min_paid
        refunded = [x for x in sess if x.get('paymentStatus') == 'REFUNDED' and now_ms - int(x.get('updatedAt') or 0) < 2*3600e3 and paying(x)]
        stucklong = [x for x in sess if x.get('status') == 'open' and int(x.get('capGflopsPerSec') or 0) > 0
                     and 50*60e3 < now_ms - int(x.get('openedAt') or 0) < 2*3600e3 and paying(x)]
        opennow = sum(1 for x in sess if x.get('status') == 'open')
        lastpaid = max([int(x.get('updatedAt') or 0) for x in paid], default=None)
        lastpaidmin = None if lastpaid is None else max(0, round((now_ms - lastpaid)/60000))
        failed = len(refunded) + len(stucklong)
        if failed > 0 and failed * 2 >= len(paid):
            _SR[m] = (now, False); return False
        if opennow >= 10 and lastpaidmin is not None and lastpaidmin > 15:
            _SR[m] = (now, False); return False
        if len(paid) == 0:
            _SR[m] = (now, False); return False
        # settle record (Dnyelfy): closed>=5, ratio>=0.9, last paid <=6h
        st = sum(1 for r in sess if r.get('status') == 'settled')
        to = sum(1 for r in sess if r.get('status') in ('timedout', 'refunded'))
        closed = st + to
        lj = d.get('lastJob') or {}
        lph = ((now*1000 - lj.get('at'))/3600e3) if lj.get('kind') == 'paid' and lj.get('at') else 9e9
        ok = True if closed == 0 else (closed >= 5 and (st/closed) >= 0.9 and lph <= 6)
        _SR[m] = (now, ok)
        return ok
    except Exception:
        return True


def _caps():
    """on-chain benchmark cap snapshot (cap_scan.json), refreshed if older than 10 min."""
    import os
    p = os.environ.get('FLOP_CAP_SCAN') or os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'cap_scan.json')
    try:
        if time.time() - os.path.getmtime(p) < 600:
            d = json.load(open(p))
            return {r['addr']: r.get('cap') or 0 for r in (d.get('rows') or [])}
    except Exception:
        pass
    return {}


def _snapmap():
    import os
    p = os.environ.get('FLOP_SNAP_STATS') or os.path.join(os.environ.get('FLOP_STATE', '/data/workspace/flop'), 'snap_stats.json')
    try:
        if time.time() - os.path.getmtime(p) < 1800:
            return {a: int(e.get('max') or 0) for a, e in (json.load(open(p)).get('miners') or {}).items()}
    except Exception:
        pass
    return {}


MODEL_HASH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'
MODEL_NAME = 'qwen/qwen3-14b'
MODELS = [('qwen/qwen3-14b', '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'),
          ('qwen/qwen3-32b-fp8', '0x68ea6d37ba07a5725bd9ec63053ea7b3cca2a224282b816b66fd43e73696bd8e')]
_LIVE = {'at': 0, 'rows': []}
_EP = {'at': 0, 'm': {}}


def live_offers():
    """Fetch currently live signed offers straight from the indexers (cached 20s)."""
    import urllib.request
    now = time.time()
    if now - _LIVE['at'] < 5 and _LIVE['rows']:
        return _LIVE['rows']
    if not _EP['m'] or now - _EP['at'] > 120:
        try:
            u = 'https://flopmesh.com/api/miners?all=1'
            dd = json.loads(urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'flop/1'}), timeout=15).read())
            m = {x['miner']: x.get('endpoint') for x in (dd.get('data') or []) if x.get('endpoint') and x.get('ready') and not x.get('gasPaused')}
            for t in L.values():
                for c in t:
                    if c.get('endpoint'):
                        m.setdefault(c['miner'], c['endpoint'])
            if m:
                _EP.update(at=now, m=m)
        except Exception:
            pass
    try:
        req = urllib.request.Request('https://testnet.flop.network/', data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "chain_getHeader", "params": []}).encode(), headers={'Content-Type': 'application/json'})
        _HEAD = int(json.loads(urllib.request.urlopen(req, timeout=10).read())['result']['number'], 16)
    except Exception:
        _HEAD = 0
    rows = []
    for mdl_name, mdl_hash in MODELS:
        for base in ('https://mailbox.testnet.flop.network', 'https://flopmesh.com', 'https://hayesfloptribe.com'):
            try:
                u = '%s/api/session-offers?model=%s&limit=100' % (base, mdl_hash)
                req = urllib.request.Request(u, headers={'user-agent': 'flop/1'})
                d = json.loads(urllib.request.urlopen(req, timeout=12).read())
                head = int(d.get('head') or 0) or _HEAD
                for x in (d.get('data') or []):
                    o = x.get('offer') or {}
                    m = o.get('miner')
                    ep = x.get('venue') or _EP['m'].get(m) or _tp()['ep'].get(m) or (_ky().get(m) or {}).get('endpoint')
                    if not m or not ep or m not in _EP['m']:
                        continue
                    try:
                        me = int(o.get('minEscrow') or 0); md = int(o.get('maxDuration') or 0); ex = int(o.get('expiry') or 0)
                    except Exception:
                        continue
                    remain = ex - head if head else 0
                    if remain < 200:
                        continue          # offer expires before a 5/6-turn session can finish (~330 blk)
                    if me <= 35 * 10 ** 17 and md >= 300 and m not in _load_bad() and m not in _quality_blocked() and m not in _tp()['bad'] and m not in _fb() and not (_BUSY.get(m, 0) > time.time()):
                        rows.append({'miner': m, 'endpoint': ep, 'dur': min(md, remain - 25), 'indexer': base, 'minEscrow': me / 1e18, 'kg': float((_ky().get(m) or {}).get('gn') or 0), 'fp': o.get('feeProfile') is not None, 'exp': int(o.get('expiry') or 0), 'smax': _snapmap().get(m, 0), 'model': mdl_name, 'modelHash': mdl_hash})
            except Exception:
                continue
        if rows:
            break
    if rows:
        kk = _ky()
        cap_map = _caps()
        rows.sort(key=lambda r: (int(r.get('smax') or 0) >= 20000, r.get('dur', 0) >= 1200, bool(r.get('fp')), r.get('exp', 0), kk.get(r['miner'], {}).get('score', 0), cap_map.get(r['miner'], 0)), reverse=True)
        try:
            top = rows[:25]
            good = [r for r in top if _sr_ok(r['miner'])]
            if good:
                rows = good + rows[25:]
        except Exception:
            pass
        _LIVE.update(at=now, rows=rows)
    return rows


shots = 0
i = random.randrange(0, 100000)  # stagger per process: wallets do not line up on the same miner offer
DEADLINE = time.time() + max(2400, a.max_shots * 150)
fails = 0
while shots < a.max_shots and time.time() < DEADLINE:
    if a.min_balance > 0:
        b = balance()
        if b is not None and b <= a.min_balance + 2.0:
            print(f"{time.strftime('%H:%M:%S')} balance {b:.2f} <= {a.min_balance:.2f} FLOP — stop (reserve)", flush=True)
            break
    import os as _os
    _ft = int(_os.environ.get('FLOP_FIXED_TURNS') or 0)
    r = random.random()
    if _ft in (5, 6, 7, 15) and L[_ft]:
        turns = _ft
    elif r < a.p15 and L[15]:
        turns = 15
    elif r < a.p15 + a.p7 and L[7]:
        turns = 7
    elif r < a.p15 + a.p7 + a.p6 and L[6]:
        turns = 6
    elif L[5]:
        turns = 5
    elif L[6]:
        turns = 6
    else:
        turns = 7
    lst = L[turns] or live_offers()
    if not lst:
        print('no candidates for turns=%d; retrying' % turns, flush=True)
        fails += 1
        time.sleep(8)
        continue
    c = lst[i % len(lst)]
    i += 1
    ok, tag = shoot(turns, c)
    if ok:
        shots += 1
        fails = 0
        print(f"{time.strftime('%H:%M:%S')} shot {shots}/{a.max_shots} -> {tag} running", flush=True)
        time.sleep(random.uniform(2, 4))
    else:
        print(f"{time.strftime('%H:%M:%S')} skip {tag}", flush=True)
        try:
            _t = (Path(a.logdir) / ('long-session-' + tag + '.log')).read_text(errors='replace')[-800:]
            if ('/session/info failed' in _t) or (' 502 ' in _t) or ('snapshot cap too low' in _t):
                _mark_bad(c['miner'], 12)
        except Exception:
            pass
        fails += 1
        time.sleep(min(30.0, 2.0 * fails) + random.uniform(0, 2.0))
print(f"[{a.tag}] shooter done: {shots} alive shots", flush=True)
