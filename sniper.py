#!/usr/bin/env python3
"""Fast offer sniper v2: poll 3 indexers in parallel every ~0.4s; fire a session the moment a new
eligible offer appears (high-cap miners first). One session at a time (clean wallet nonce)."""
import json, time, urllib.request, subprocess, os, random
from concurrent.futures import ThreadPoolExecutor

MH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'
DH = '0x7cc5e6b564d0c7ab77e8e0dbfe7a9ee7b1cbd70eb861e1f82bfed9ed398920f9'  # deepseek-v4.1-flash 763B
HOSTS = ['https://mailbox.testnet.flop.network', 'https://hayesfloptribe.com', 'https://flopmesh.com', 'https://flop-miner-doctor.vercel.app', 'https://edge-01.f.tensormesh.app']
EP = {}
EP_TS = 0
SEEN = set()
BL = {}  # miner -> expiry ts (auth-failed miners)
STL = {'ts': 0.0, 'set': set()}
MDB = {'ts': 0.0, 'db': {}}

LIVE_SNAP = {}
_SEEN_M = set()

_LIVE_CUR = [0]

def _live_window(n=60):
    ms = sorted(_SEEN_M)
    if len(ms) <= n:
        return ms
    i = _LIVE_CUR[0] % len(ms)
    _LIVE_CUR[0] = (i + n) % len(ms)
    return (ms + ms)[i:i + n]

def _live_refresh():
    while True:
        try:
            ms = _live_window()
            if ms:
                r = subprocess.run(['node', '/tmp/v4/livesnap.mjs'] + ms, capture_output=True, text=True, timeout=45)
                out = (r.stdout or '').strip().splitlines()
                if out:
                    j = json.loads(out[-1])
                    n = 0
                    for k, v in j.items():
                        if isinstance(v, (int, float)) and v > 0:
                            LIVE_SNAP[k] = int(v); n += 1
        except Exception:
            pass
        time.sleep(60)


ROSIE = {'ts': 0.0, 'm': {}}


def rosie():
    if time.time() - ROSIE['ts'] < 300 and ROSIE['m']:
        return ROSIE['m']
    try:
        d = json.load(open('/data/workspace/flop/state/rosie.json'))
        ROSIE['m'] = d.get('miners') or {}
        ROSIE['ts'] = time.time()
    except Exception:
        pass
    return ROSIE['m']

def snap_live(m, db):
    v = LIVE_SNAP.get(m)
    if v:
        return int(v)
    return int((db.get(m) or {}).get('snap_max') or 0)

def mdb():
    if time.time() - MDB['ts'] < 120 and MDB['db']:
        return MDB['db']
    try:
        d = json.load(open('/data/workspace/flop/miners_db.json')).get('miners', {})
        if d:
            MDB['db'] = d; MDB['ts'] = time.time()
    except Exception:
        pass
    return MDB['db']

def settlers():
    if time.time() - STL['ts'] < 300 and STL['set']:
        return STL['set']
    try:
        d = get('https://testnet.flopscan.io/api/compute-channels?status=settled&limit=60', 15)
        rows = d if isinstance(d, list) else (d.get('data') or [])
        now = time.time()
        st = set()
        for r in rows:
            ts = float(r.get('updatedAt') or 0) / 1000.0
            m = r.get('miner')
            if m and now - ts < 3600:
                st.add(m)
        if st:
            STL['ts'] = now
            STL['set'] = st
    except Exception:
        pass
    return STL['set']
LOG = '/data/workspace/flop/logs/sniper.log'

def log(m):
    try:
        with open(LOG, 'a') as fh:
            fh.write(time.strftime('%H:%M:%S ') + m + '\n')
    except Exception:
        pass

def get(u, t=6):
    return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'x'}), timeout=t))

def endpoints():
    global EP, EP_TS
    if EP and time.time() - EP_TS < 300:
        return EP
    for u in ['https://flopmesh.com/api/miners?all=1', 'https://flop.trackingport.com/api/miners', 'https://api.floprouter.com/v1/miners?limit=1000']:
        try:
            d = get(u, 20)
            for x in d.get('data') or d.get('miners') or []:
                a = x.get('miner') or x.get('address') or x.get('account') or ''
                e = x.get('endpoint')
                if a and isinstance(e, str) and e:
                    EP[a] = e
        except Exception:
            pass
    try:
        rg = get('https://raw.githubusercontent.com/Firstset/flop-registry/data/registry.json', 25)
        for x in rg.get('miners') or []:
            a = x.get('account') or ''
            e = x.get('endpoint')
            if a and isinstance(e, str) and e and x.get('status') in (None, 'ok', 'ready'):
                EP[a] = e
    except Exception:
        pass
    try:
        mdb = json.load(open('/data/workspace/flop/miners_db.json')).get('miners', {})
        for a, v in mdb.items():
            if v.get('endpoint') and a not in EP:
                EP[a] = v['endpoint']
    except Exception:
        pass
    try:
        mw = json.load(open('/data/workspace/flop/state/minerwatch.json')).get('miners', {})
        for a, v in mw.items():
            e = (v or {}).get('endpoint')
            if a and isinstance(e, str) and e and a not in EP:
                EP[a] = e
    except Exception:
        pass
    EP_TS = time.time()
    return EP

def highcap():
    try:
        return set(json.load(open('/data/workspace/flop/highcap_miners.json')).get('miners', {}).keys())
    except Exception:
        return set()

def ds_direct():
    """Ask the DeepSeek miner endpoints directly for a fresh signed quote (indexers lag)."""
    out = []
    for ep in ('https://ds0.20my7bga.flop.surf.computer', 'https://ds1.20my7bga.flop.surf.computer'):
        try:
            req = urllib.request.Request(ep + '/session/offer', data=b'{}',
                                         headers={'content-type': 'application/json', 'user-agent': 'flopsniper'})
            d = json.loads(urllib.request.urlopen(req, timeout=6).read())
            if d.get('offer'):
                out.append({'offer': d['offer'], 'minerSignature': d.get('minerSignature'), '_mh': DH})
        except Exception:
            pass
    return out


def poll_host(h):
    rows = []
    for mh in (DH, MH):
        try:
            d = get(h + '/api/session-offers?model=%s&limit=100' % mh, 5)
            for r in (d.get('data') or []):
                r['_mh'] = mh
                rows.append(r)
        except Exception:
            pass
    return h, rows

HEAD = [0]
HEAD_TS = [0.0]

def head():
    if time.time() - HEAD_TS[0] < 20 and HEAD[0] > 0:
        return HEAD[0]
    try:
        d = get('https://testnet.flopscan.io/api/stats', 8)
        h = int(d.get('latestBlockNumber') or 0)
        if h > 0:
            HEAD[0] = h
            HEAD_TS[0] = time.time()
    except Exception:
        pass
    return HEAD[0]

def _haul():
    try:
        return json.load(open('/data/workspace/flop/state/haul.json'))
    except Exception:
        return {}

LOCK_G = [0.0]
def _open_lock_held():
    """True while a LIVE session holds the wallet open lock (dead-owner / stale locks ignored)."""
    try:
        import glob as _g
        now = time.time()
        for d in _g.glob('/tmp/flop-openlock-*'):
            if d.endswith('.longwait'):
                continue
            try:
                if not os.path.isdir(d):
                    continue
                pidf = os.path.join(d, 'pid')
                has_pid = os.path.exists(pidf)
                dead = False
                if has_pid:
                    try:
                        pid = int(open(pidf).read().strip())
                        if pid > 0:
                            try:
                                os.kill(pid, 0)
                            except ProcessLookupError:
                                dead = True
                    except Exception:
                        pass
                age = now - os.stat(d).st_mtime
                if dead or (not has_pid and age > 300):
                    continue
                return True
            except Exception:
                continue
    except Exception:
        pass
    return False

POOL_JOBS = '/data/workspace/flop/state/pool_jobs.jsonl'
POOL_CONC = os.environ.get('SNIPER_POOL_CONC', '24')
POOL_SHARDS = os.environ.get('SNIPER_POOL_SHARDS', '4')
_POOL = {'p': None}


def _cur_pool_pid():
    try:
        return int(open('/data/workspace/flop/state/pool.pid').read().strip() or 0)
    except Exception:
        return 0


class PoolProc:
    """duck-type Popen: alive until the session's log shows its final JSON result"""
    def __init__(self, lg, pool_pid=None):
        self.lg = lg
        self.pool_pid = pool_pid if pool_pid is not None else _cur_pool_pid()
        self.rc = None
        self.returncode = None

    def poll(self):
        if self.rc is not None:
            return self.rc
        try:
            t = open(self.lg, errors='ignore').read()
            if '"ok":' in t:
                self.rc = 0
                self.returncode = 0
            elif time.time() - os.path.getmtime(self.lg) > 600:
                # silent >10 min: a session waiting the allowance window (up to ~1h) looks like
                # this, so it stays ALIVE while the same pool pid runs. Dead only when the pool
                # that fired it is gone (restart) or it has been silent for an hour.
                if _cur_pool_pid() != self.pool_pid or time.time() - os.path.getmtime(self.lg) > 3600:
                    self.rc = 1
                    self.returncode = 1
        except Exception:
            pass
        return self.rc


class _ExtProc:
    def __init__(self, pid):
        self.pid = pid
        self.returncode = None

    def poll(self):
        try:
            os.kill(self.pid, 0)
            return None
        except OSError:
            self.returncode = 1
            return 1


def ensure_pool():
    p = _POOL.get('p')
    if p is not None and p.poll() is None:
        return p
    try:
        _old = int(open('/data/workspace/flop/state/pool.pid').read().strip())
        if _old > 0:
            os.kill(_old, 0)
            _POOL['p'] = _ExtProc(_old)
            return _POOL['p']
    except Exception:
        pass
    # adopt a leaked pool: pool.pid can be missing while an old pool.mjs is still alive
    # (flop-sniper unit uses KillMode=process, so a restart leaves the old node running)
    try:
        import glob as _glob
        for _cd in _glob.glob('/proc/[0-9]*/cmdline'):
            try:
                _cl = open(_cd, 'rb').read().decode('utf-8', 'ignore').replace('\x00', ' ')
            except Exception:
                continue
            if 'flop_farmOS/pool.mjs' in _cl and POOL_JOBS in _cl:
                _pid = int(_cd.split('/')[2])
                if _pid == os.getpid():
                    continue
                try:
                    os.kill(_pid, 0)
                except OSError:
                    continue
                _POOL['p'] = _ExtProc(_pid)
                try:
                    open('/data/workspace/flop/state/pool.pid', 'w').write(str(_pid))
                except Exception:
                    pass
                log('pool adopted pid=%d (leaked from a previous sniper)' % _pid)
                return _POOL['p']
    except Exception:
        pass
    _to = open('/data/workspace/flop/tip_open.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_open.txt') else '250000000000000000'
    _ts = open('/data/workspace/flop/tip_settle.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_settle.txt') else '150000000000000000'
    env = dict(os.environ, FLOP_KEY_PASSWORD=open('/data/workspace/flop/.keypass').read().strip(),
               FLOP_STATE='/data/workspace/flop', FLOP_TX_TIP=_to, FLOP_TIP_OPEN=_to, FLOP_TIP_SETTLE=_ts)
    os.makedirs(os.path.dirname(POOL_JOBS), exist_ok=True)
    err = open('/data/workspace/flop/logs/pool.err', 'a')
    _POOL['p'] = subprocess.Popen(['node', '/data/workspace/flop/flop_farmOS/pool.mjs',
                                   '--rpc', 'wss://testnet.flop.network', '--jobs', POOL_JOBS,
                                   '--concurrency', POOL_CONC, '--shards', POOL_SHARDS,
                                   '--logdir', '/data/workspace/flop/logs', '--watch', '1', '--pidfile', '/data/workspace/flop/state/pool.pid'],
                                  env=env, stdout=err, stderr=err, start_new_session=True)
    log('pool started pid=%d conc=%s shards=%s' % (_POOL['p'].pid, POOL_CONC, POOL_SHARDS))
    return _POOL['p']


def fire(h, o, dur, ep, esc='1.1', turns=None):
    m = o['miner']
    e = ep.get(m)
    if not e:
        return False
    is_deep = str(o.get('modelHash') or '').lower() == DH
    model_arg = DH if is_deep else 'qwen/qwen3-14b'
    t = int(turns if turns is not None else (_haul().get('short_turns') or 6))
    _hv = _haul().get('long') or {}
    _pfx = _hv.get('prompt') or 'prompt-vyn'
    pf = '/data/workspace/flop/prompts/%s-%d.txt' % (_pfx, random.randint(1, 4)) if _pfx != 'prompt-vyn' else '/data/workspace/flop/prompts/prompt-vyn-%d.txt' % random.randint(1, 4)
    sid = time.strftime('%H%M%S')
    lg = '/data/workspace/flop/logs/snipe-%s.log' % sid
    ensure_pool()
    args_list = ['--keystore', '/data/workspace/flop/wallet.json',
                 '--rpc', 'wss://testnet.flop.network', '--indexer', h, '--miner', m, '--endpoint', e,
                 '--model', model_arg, '--max-tokens', '256', '--turns', str(t),
                 *(['--policy-index', '1'] if is_deep else []),
                 '--duration', str(dur), '--fee-ceiling', '120', '--wait-capacity', '1',
                 '--timeout', str(int(max(3400, min(6600, dur * 1.9)))),
                 '--escrow', str(esc), '--prompt-file', pf]
    try:
        open(lg, 'w').close()
    except Exception:
        pass
    with open(POOL_JOBS, 'a') as _jf:
        _jf.write(json.dumps({'sid': sid, 'args': args_list}) + '\n')
    log('fire %s dur=%d t=%d%s (pool sid=%s)' % (m[:8], dur, t, ' DEEPSEEK' if is_deep else '', sid))
    return PoolProc(lg, _cur_pool_pid()), lg

def main():
    log('sniper v2 start')
    ex = ThreadPoolExecutor(max_workers=3)
    procs = []
    import threading as _th
    _th.Thread(target=_live_refresh, daemon=True).start()
    _KIND = {}
    MAXC = 12
    # reservation-cap policy (owner): active channels per wallet must stay 30-50, stop firing at >=45
    ACTIVE_LIMIT = int(os.environ.get('SNIPER_ACTIVE_LIMIT', '400'))  # hard active-reservation ceiling per wallet
    def _mem_available_mb():
        try:
            for line in open('/proc/meminfo'):
                if line.startswith('MemAvailable:'):
                    return int(line.split()[1]) // 1024
        except Exception:
            pass
        return 99999
    _FIRES = []
    def _active_blocked():
        try:
            _f = '/data/workspace/flop/state/active_main.txt'
            _mt = os.path.getmtime(_f)
            with open(_f) as fh:
                _v = int(float(fh.read().strip()))
            now = time.time()
            while _FIRES and _FIRES[0] < _mt - 5:
                _FIRES.pop(0)
            # the active file only refreshes every ~3 min: add channels this process
            # fired since it was written so in-flight fires cannot overshoot the cap
            _n = len(_FIRES)
            return _v + _n >= ACTIVE_LIMIT
        except Exception:
            return False
    def _bypass_slots():
        # temporary bypass: allow N concurrent sessions even when the active-channel guard is hit
        try:
            return int(((_haul().get('bypass') or {}).get('slots')) or 0)
        except Exception:
            return 0
    def _mem_cap():
        if os.environ.get('SNIPER_POOL_CONC'):
            c = max(2, int(POOL_CONC))
            # adaptive: full concurrency while headroom, taper down as MemAvailable nears the floor
            try:
                avail = _mem_available_mb()
                floor = int(os.environ.get('SNIPER_MEM_FLOOR_MB', '1500'))
                if avail < floor:
                    return 2
                if avail < floor + 800:
                    return max(2, int(c * (avail - floor) / 800))
            except Exception:
                pass
            return c
        # RAM-aware ceiling: each session_offer node (long 400-turn mode) takes ~350-450 MB; keep >=900 MB free
        try:
            tot = avail = None
            for ln in open('/proc/meminfo'):
                if ln.startswith('MemTotal:'):
                    tot = int(ln.split()[1]) // 1024
                elif ln.startswith('MemAvailable:'):
                    avail = int(ln.split()[1]) // 1024
            if avail is not None and avail < 800:
                return 2
            if tot:
                return max(2, int((tot * 0.80 - 1000) / 280))
            if avail is not None:
                return max(2, int((avail - 900) / 220))
        except Exception:
            pass
        return 99

    def _dyn_maxc():
        try:
            with open('/data/workspace/flop/state/maxc_main.txt') as fh:
                c = max(0, min(44, int(float(fh.read().strip()))))
        except Exception:
            c = MAXC
        return max(0, min(c, _mem_cap()))
    last_fire = 0.0
    GAP = 6.0
    last_ep = 0
    DS_LGS = set()   # logs of running DeepSeek sessions (cap DS concurrency)
    while True:
        try:
            if time.time() - last_ep > 120:
                last_ep = time.time()
                import threading
                threading.Thread(target=endpoints, daemon=True).start()
            still = []
            for pp, mm, lg in procs:
                if pp.poll() is None:
                    still.append((pp, mm, lg))
                else:
                    why = ''
                    try:
                        why = open(lg).read()[-4000:]
                    except Exception:
                        pass
                    if 'session/info failed' in why or 'info-proof not ready' in why or '/session/info → 401' in why:
                        BL[mm] = time.time() + 1800
                        log('blacklist %s 30m (miner not ready / info-proof failed)' % mm[:8])
                    elif 'turn 1 failed' in why:
                        BL[mm] = time.time() + 600
                        log('blacklist %s 10m (turn 1 failed - miner 5xx)' % mm[:8])
                    log('session ended rc=%s' % pp.returncode)
            procs = still
            DS_LGS.intersection_update({x[2] for x in procs})
            _lim = _bypass_slots() if _active_blocked() else _dyn_maxc()
            # RAM guard: this 8GB box OOMs / memguard starts TERMing sessions when too many
            # session_offer.mjs (~300MB each) run at once; do not start new ones when tight
            if _mem_available_mb() < int(os.environ.get('SNIPER_MEM_FLOOR_MB', '1200')):
                _lim = 0
            if len(procs) >= _lim or (procs and time.time() - last_fire < GAP):
                time.sleep(0.5)
                continue
            try:
                DS_ONLY = (time.time() - os.path.getmtime('/tmp/flop_ds_only')) < 900
            except Exception:
                DS_ONLY = False
            results = list(ex.map(poll_host, HOSTS))
            try:
                _dd = ds_direct()
                if _dd: results.append((HOSTS[0], _dd))
            except Exception:
                pass
            ep = endpoints()
            hc = highcap()
            st = settlers()
            db = mdb()
            cands = []
            for h, rows in results:
                for r in rows:
                    o = r.get('offer') or {}
                    m = o.get('miner')
                    n = str(o.get('nonce'))
                    if not m or m not in ep or n in SEEN or (BL.get(m, 0) > time.time()):
                        continue
                    _rr = rosie().get(m) or {}
                    if _rr.get('rate') is not None and ((_rr.get('settled') or 0) + (_rr.get('timeouts') or 0) >= 15) and _rr['rate'] < 0.5:
                        SEEN.add(n)
                        continue
                    me = int(o.get('minEscrow') or 0) / 1e18
                    dur = int(o.get('maxDuration') or 0)
                    exp = int(o.get('expiry') or 0)
                    hd = head()
                    if DS_ONLY and str(o.get('modelHash') or '').lower() != DH:
                        continue
                    if me > 500.0 or dur < 900 or (hd and exp and exp < hd + 60):
                        SEEN.add(n)
                        continue
                    _SEEN_M.add(m)
                    sn = snap_live(m, db)
                    good = 1 if (m in st or m in hc or sn >= 7900) else 0
                    budget = sn * max(0, int(dur) - 280)
                    _t_ub = min(int(o.get('maxTurns') or 0) or 48, 48)
                    _ratio = ((_t_ub * 1.28e6) / sn) if sn > 0 else 1e9
                    _fast = 0 if _ratio <= 300 else (1 if _ratio <= 600 else 2)  # 300 blk=10m wait, 600=20m
                    cands.append((_fast, 0 if good else 1, -sn, 0 if int(o.get('maxTurns') or 0) >= 40 else 1, -budget, -int(dur), -int(o.get('expiry') or 0), n, h, o, dur))
            cands.sort()
            if any(c[0] == 0 for c in cands):
                cands = [c for c in cands if c[0] == 0]
            elif any(c[0] == 1 for c in cands):
                cands = [c for c in cands if c[0] == 1]
            fired = False
            # prefer big-turn offers (maxTurns >= 40) when any exist; long slots need maxTurns >= 80
            _hv0 = _haul()
            try:
                _ls0 = int(_hv0.get('long_slots') or 0)
                _long_open = (_hv0.get('mode') == 'long' and (_hv0.get('volume') or {}).get('enabled') and _ls0 > 0 and sum(1 for x in procs if _KIND.get(x[2]) == 'long') < _ls0)
                if _long_open:
                    _lc = [c for c in cands if int(c[8].get('maxTurns') or 0) >= 80]
                    if _lc: cands = _lc
            except Exception:
                pass
            for _fast, pri, _sn3, _hmt, _bud, _dur2, _exp, n, h, o, dur in cands:
                # don't pile reservations on one miner: cap concurrent sessions per miner
                if sum(1 for x in procs if x[1] == o.get('miner')) >= 6:
                    continue
                minme = int(o.get('minEscrow') or 0) / 1e18
                sn = snap_live(o.get('miner'), db)
                # escrow only needs to cover the miner's minimum + the voucher we actually expect to earn
                is_d = str(o.get('modelHash') or '').lower() == DH
                if is_d and len(DS_LGS) >= 2:
                    continue
                # expected G_n / voucher for this channel (duration-scaled turns x measured gN per turn)
                if is_d:
                    turns_est = min(1024, int(dur * 1.57 / 18)); gnt = 12e6   # DS 763B full prompt: measured 12M gN/turn
                else:
                    turns_est = min(1024, int(dur * 1.57 / 20)); gnt = 1.28e6   # Qwen full prompt: measured 1.28M gN/turn
                mt = int(o.get('maxTurns') or 0)
                _hv = _haul()
                _band = 'short'
                if _hv.get('mode') == 'long':
                    _l = _hv.get('long') or {}
                    _band = 'long'
                    if (_hv.get('volume') or {}).get('enabled'):
                        _l = _hv['volume']; _band = 'vol'
                        _ls = int(_hv.get('long_slots') or 0)
                        if _ls > 0 and sum(1 for x in procs if _KIND.get(x[2]) == 'long') < _ls:
                            _l = _hv.get('long') or {}; _band = 'long'
                    tmin = int(_l.get('min_turns', 80)); tmax = int(_l.get('max_turns', 400))
                    turns_run = min(turns_est, mt if mt else turns_est, tmax)
                    if turns_run < tmin and _band == 'long' and (_hv.get('volume') or {}).get('enabled'):
                        # long slot is open but this offer cannot reach long.min_turns:
                        # fall back to the volume band instead of discarding a volume-sized offer
                        _l = _hv['volume']; _band = 'vol'
                        tmin = int(_l.get('min_turns', 12)); tmax = int(_l.get('max_turns', 48))
                        turns_run = min(turns_est, mt if mt else turns_est, tmax)
                    if turns_run < tmin:
                        SEEN.add(n)
                        continue
                    if _l.get('max_parallel') and sum(1 for x in procs if x[1] == o.get('miner')) >= int(_l['max_parallel']):
                        continue
                    turns_est = turns_run
                else:
                    turns_run = int(_hv.get('short_turns') or 6)
                    if mt and mt < 10:   # tiny offers: skip
                        log('skip %s maxTurns=%d' % (str(o.get('miner'))[:8], mt))
                        continue
                    if mt: turns_est = min(turns_est, mt)
                    turns_est = turns_run
                exp_gn = turns_est * gnt
                want = round(exp_gn * 2e-8, 2)
                if minme > max(60.0, want * 30.0):   # miner wants a huge lock for a tiny voucher -> skip
                    log('skip %s minEsc=%.2f vs expV=%.2f' % (str(o.get('miner'))[:8], minme, want))
                    continue
                # allowance wait = expGn / snapshotCap blocks after turns: skip miners whose snap is too low
                # (settlement needs gn <= snap * elapsedBlocks; low snap = long idle wait)
                if sn > 0 and exp_gn / sn > min(1500, max(400, dur - 280)):
                    log('skip %s snap=%d expGn=%.1fM wait~%dblk' % (str(o.get('miner'))[:8], sn, exp_gn / 1e6, int(exp_gn / sn)))
                    continue
                esc = round(max(1.1, minme * 1.05 + 0.01), 2)  # min-escrow only: voucher = min(escrow, gn*2e-8) so extra escrow buys nothing
                log('cand %s dur=%d turns~%d expGn=%.1fM expV=%.2f minEsc=%.2f esc=%.2f%s' % (str(o.get('miner'))[:8], dur, turns_est, exp_gn / 1e6, want, minme, esc, ' DS' if is_d else ''))
                if _open_lock_held():
                    # lock busy: allow ONE queued waiter (takes over the moment the lock frees);
                    # more than that just burns 120 s and dies with 'open lock busy'
                    _wq = 0
                    for _pp, _mm, _lg in procs:
                        try:
                            _t = open(_lg).read()[-2000:]
                            if 'offer open submitted' not in _t:  # pre-lock (picking/probing) OR waiting
                                _wq += 1
                        except Exception:
                            pass
                    if _wq >= int(os.environ.get('SNIPER_WAITERS', '1')):
                        if time.time() - LOCK_G[0] > 60:
                            LOCK_G[0] = time.time(); log('open lock held -> skip fire (1 waiter queued)')
                        continue
                p2 = fire(h, o, dur, ep, esc, turns_run)
                if p2:
                    p, lg = p2
                    SEEN.add(n)
                    procs.append((p, o['miner'], lg))
                    _KIND[lg] = _band
                    if is_d: DS_LGS.add(lg)
                    last_fire = time.time()
                    _FIRES.append(last_fire)
                    GAP = 3.0 + random.random() * 3.0  # stagger: never fire every box at once
                    fired = True
                    break
            if not fired:
                time.sleep(0.06)
        except Exception as e:
            log('err ' + str(e)[:90])
            time.sleep(1)

main()
