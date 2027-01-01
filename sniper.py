#!/usr/bin/env python3
"""Fast offer sniper v2: poll 3 indexers in parallel every ~0.4s; fire a session the moment a new
eligible offer appears (high-cap miners first). One session at a time (clean wallet nonce)."""
import ipaddress, json, socket, time, urllib.request, urllib.parse, subprocess, os, random

def _max_escrow_cap():
    # H-3: an env typo used to crash every candidate (float('abc')) or remove the cap (inf)
    try:
        v = float(os.environ.get('SNIPER_MAX_ESCROW_FLOP', '50'))
    except (TypeError, ValueError):
        return 50.0
    if v != v or v in (float('inf'), float('-inf')) or v <= 0:
        return 50.0
    return min(v, 1000.0)


MAX_ESCROW_FLOP = _max_escrow_cap()

def _env_fl(name, default, lo, hi):
    try:
        v = float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default
    if v != v or v in (float('inf'), float('-inf')):
        return default
    return max(lo, min(hi, v))


ESCROW_FLOOR = _env_fl('SNIPER_ESCROW_FLOOR', 1.1, 0.3, 50.0)          # minimum lock for a channel
ESCROW_SOFT_CAP = _env_fl('SNIPER_ESCROW_SOFT_CAP', 0.0, 0.0, 50.0)    # >0: skip offers asking more than this
from concurrent.futures import ThreadPoolExecutor
os.environ.pop('FLOP_KEY_PASSWORD', None)  # password goes via --passfile, never env

MH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'
DH = '0x7cc5e6b564d0c7ab77e8e0dbfe7a9ee7b1cbd70eb861e1f82bfed9ed398920f9'  # deepseek-v4.1-flash 763B
MH32 = '0x68ea6d37ba07a5725bd9ec63053ea7b3cca2a224282b816b66fd43e73696bd8e'  # qwen3-32b-fp8
HOSTS = ['https://mailbox.testnet.flop.network', 'https://hayesfloptribe.com', 'https://flopmesh.com', 'https://flop-miner-doctor.vercel.app', 'https://edge-01.f.tensormesh.app', 'https://live.138-201-203-184.sslip.io']
EP = {}
EP_TS = 0
SEEN = set()

def _bl_load():
    # persist the blacklist: a restart must not re-fire known-bad miners
    try:
        d = json.load(open('/data/workspace/flop/state/blacklist_main.json'))
        _now = time.time()
        return {k: float(v) for k, v in d.items() if float(v) > _now}
    except Exception:
        return {}

def _bl_save():
    try:
        _p = '/data/workspace/flop/state/blacklist_main.json'
        _t = _p + '.tmp'
        json.dump(BL, open(_t, 'w'))
        os.replace(_t, _p)
    except Exception:
        pass

BL = _bl_load()  # miner -> expiry ts (auth-failed miners)
# repeat-offender strikes for info-proof failures: a dead host (e.g. an unreachable
# tailscale endpoint) re-enters the pool every 30m otherwise and is re-picked forever.
_STRIKES_P = '/data/workspace/flop/state/bl_strikes.json'
try:
    _BL_STRIKES = {k: int(v) for k, v in json.load(open(_STRIKES_P)).items()}
except Exception:
    _BL_STRIKES = {}

def _bl_strikes_save():
    try:
        _t = _STRIKES_P + '.tmp'
        json.dump(_BL_STRIKES, open(_t, 'w'))
        os.replace(_t, _STRIKES_P)
    except Exception:
        pass

def _bl_strike_ttl(m, base=1800):
    """Escalating blacklist TTL: 30m, 1h, 2h, 4h, 8h, 16h, capped at 24h."""
    n = int(_BL_STRIKES.get(m, 0)) + 1
    _BL_STRIKES[m] = n
    _bl_strikes_save()
    return min(base * (2 ** (n - 1)), 86400), n

def _bl_clear_strike(m):
    if _BL_STRIKES.pop(m, None) is not None:
        _bl_strikes_save()

_CANDLOG = {}  # dedupe cand log lines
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
                r = subprocess.run(['node', LIVESNAP_JS] + ms, capture_output=True, text=True, timeout=45)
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
        d = json.load(open('/data/workspace/flop/peers_db.json')).get('miners', {})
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

FLOP_REPO = os.environ.get('FLOP_REPO', '/data/workspace/flop/flop_farmOS')
SESSION_JS = os.environ.get('SNIPER_SESSION_JS', FLOP_REPO + '/session_offer.mjs')
LIVESNAP_JS = os.path.join(os.path.dirname(SESSION_JS), 'livesnap.mjs')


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
        mdb = json.load(open('/data/workspace/flop/peers_db.json')).get('miners', {})
        for a, v in mdb.items():
            if v.get('endpoint') and a not in EP:
                EP[a] = v['endpoint']
    except Exception:
        pass
    try:
        _mwf = '/data/workspace/flop/state/peerwatch.json'
        if not os.path.exists(_mwf): _mwf = '/data/workspace/flop/state/minerwatch.json'  # H-17 rename fallback
        mw = json.load(open(_mwf)).get('miners', {})
        for a, v in mw.items():
            e = (v or {}).get('endpoint')
            if a and isinstance(e, str) and e and a not in EP:
                EP[a] = e
    except Exception:
        pass
    try:
        for _a, _e in extra_endpoints().items():
            EP[_a] = _e
    except Exception:
        pass
    # C4: drop every endpoint that is not a public https origin (SSRF / miner-mismatch guard)
    # parallel + time-bounded: sequential getaddrinfo over ~2.8k hosts blocked the fire loop for
    # 4-5 min after every restart (py-spy: MainThread in getaddrinfo at _ep_ok)
    def _chk(_a):
        try:
            return _a, _ep_ok(EP.get(_a, ''))
        except Exception:
            return _a, False
    _keys = list(EP.keys())
    _futs = [_dns_pool().submit(_chk, _a) for _a in _keys]
    _deadline = time.time() + 8.0
    for _f in _futs:
        try:
            _a, _ok = _f.result(timeout=max(0.0, _deadline - time.time()))
        except Exception:
            continue   # DNS budget spent: keep the entry, re-checked next round
        if not _ok:
            EP.pop(_a, None)
    EP_TS = time.time()
    return EP

def highcap():
    try:
        _hf = '/data/workspace/flop/highcap_peers.json'
        if not os.path.exists(_hf): _hf = '/data/workspace/flop/highcap_miners.json'  # H-17 rename fallback
        return set(json.load(open(_hf)).get('miners', {}).keys())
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



_EP_DNS = {}


_DNS_POOL = None


def _dns_pool():
    """Shared thread pool for host DNS validation (bounded wall-clock in endpoints())."""
    global _DNS_POOL
    if _DNS_POOL is None:
        from concurrent.futures import ThreadPoolExecutor as _TPE
        _DNS_POOL = _TPE(max_workers=128)
    return _DNS_POOL


def _host_public(h):
    """M-1: resolve the hostname and reject private/loopback/link-local answers (cached 600s)."""
    now = time.time()
    c = _EP_DNS.get(h)
    if c and now - c[0] < 600:
        return c[1]
    ok = True
    try:
        for _fam, _t, _p, _cn, sa in socket.getaddrinfo(h, 443, proto=socket.IPPROTO_TCP):
            _ip = ipaddress.ip_address(sa[0])
            if _ip.is_private or _ip.is_loopback or _ip.is_link_local or _ip.is_reserved or _ip.is_multicast:
                ok = False
                break
    except Exception:
        ok = False
    _EP_DNS[h] = (now, ok)
    return ok


def _ep_ok(ep):
    """H-11/M-1: https-only, public host (DNS answers checked), no creds, no custom port."""
    try:
        u = urllib.parse.urlparse(ep)
        if u.scheme != 'https' or not u.hostname or u.username or u.password or u.port not in (None, 443):
            return False
        h = u.hostname.lower()
        if h == 'localhost' or h.endswith('.local') or h.endswith('.internal'):
            return False
        try:
            ip = ipaddress.ip_address(h)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
            return True
        except ValueError:
            pass
        return _host_public(h)
    except Exception:
        return False


def extra_endpoints():
    try:
        d = json.load(open('/data/workspace/flop/state/extra_endpoints.json'))
        return {str(k): str(v) for k, v in d.items() if k and v}
    except Exception:
        return {}


def extra_direct():
    """Ask manually listed miner endpoints for a fresh signed offer (indexers don't list them)."""
    out = []
    for _a, _ep in extra_endpoints().items():
        try:
            req = urllib.request.Request(_ep.rstrip('/') + '/session/offer', data=b'{}',
                                         headers={'content-type': 'application/json', 'user-agent': 'flopsniper'})
            d = json.loads(urllib.request.urlopen(req, timeout=6).read())
            o = d.get('offer')
            if o and str(o.get('modelHash') or '').lower() not in (MH.lower(), DH.lower(), MH32.lower()):
                o = None
            # binding: https-only endpoint, offer must belong to the keyed miner, numeric fields sane
            _epok = _ep_ok(_ep)
            if o and (not _epok or str(o.get('miner') or '') != _a):
                o = None
            if o:
                for _k in ('minEscrow', 'maxDuration', 'maxTurns'):
                    try:
                        _v = int(o.get(_k) or 0)
                        if _v <= 0 or _v > 10000000:
                            o = None; break
                    except Exception:
                        o = None; break
            if o:
                out.append({'offer': o, 'minerSignature': d.get('minerSignature'),
                            '_mh': str(o.get('modelHash') or MH)})
        except Exception:
            pass
    return out

def poll_host(h):
    # paginate: the mailbox serves at most 100 rows per page and the pool holds ~1000 offers
    rows = []
    seen = set()
    for mh in (DH, MH, MH32):
        for off in range(0, 1000, 100):
            try:
                d = get(h + '/api/session-offers?model=%s&limit=100&offset=%d' % (mh, off), 6)
            except Exception:
                break
            page = d.get('data') or []
            if not page:
                break
            new = 0
            for r in page:
                o = r.get('offer') or r
                k = (str(o.get('miner')), str(o.get('nonce')), mh)
                if k in seen:
                    continue
                seen.add(k); r['_mh'] = mh; rows.append(r); new += 1
            if new == 0 or len(page) < 100:   # host ignores offset or last page
                break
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
        _own = ''
        try: _own = json.load(open('/data/workspace/flop/wallet.json')).get('address', '')
        except Exception: pass
        for d in _g.glob('/tmp/flop-openlock-*'):
            if d.endswith('.longwait'):
                continue
            if _own and not d.endswith(_own):
                continue  # A-H8: another wallet's lock must not block this wallet
            try:
                if not os.path.isdir(d):
                    continue
                pidf = os.path.join(d, 'pid')
                has_pid = os.path.exists(pidf)
                pid_ok = False
                dead = False
                if has_pid:
                    try:
                        pid = int(open(pidf).read().strip())
                        if pid > 0:
                            pid_ok = True
                            try:
                                os.kill(pid, 0)
                            except ProcessLookupError:
                                dead = True
                    except Exception:
                        pid_ok = False
                age = now - os.stat(d).st_mtime
                # A-H8: an unreadable/garbage pid file is NOT a live owner — stale after 600s
                if dead or (not pid_ok and age > 600):
                    continue
                return True
            except Exception:
                continue
    except Exception:
        pass
    return False

def fire(h, o, dur, ep, esc='1.1', turns=None):
    m = o['miner']
    e = ep.get(m)
    if not e:
        return False
    is_deep = str(o.get('modelHash') or '').lower() == DH
    _m32 = str(o.get('modelHash') or '').lower() == MH32
    model_arg = DH if is_deep else ('qwen/qwen3-32b-fp8' if _m32 else 'qwen/qwen3-14b')
    t = int(turns if turns is not None else (_haul().get('short_turns') or 6))
    _hv = _haul().get('long') or {}
    _pfx = _hv.get('prompt') or 'prompt-vyn'
    pf = '/data/workspace/flop/prompts/%s-%d.txt' % (_pfx, random.randint(1, 4)) if _pfx != 'prompt-vyn' else '/data/workspace/flop/prompts/prompt-vyn-%d.txt' % random.randint(1, 4)
    lg = '/data/workspace/flop/logs/snipe-%s.log' % time.strftime('%H%M%S')
    env = dict(os.environ,
               FLOP_MIN_TURNS=str(min(int(t), 12)), NODE_OPTIONS=((os.environ.get('NODE_OPTIONS','') + ' --max-old-space-size=%d' % int(os.environ.get('SNIPER_NODE_HEAP','448'))).strip()),
               FLOP_STATE='/data/workspace/flop', FLOP_TX_TIP=(open('/data/workspace/flop/tip_open.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_open.txt') else '60000000000000000'),
               FLOP_TIP_OPEN=(open('/data/workspace/flop/tip_open.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_open.txt') else '60000000000000000'), FLOP_TIP_SETTLE=(open('/data/workspace/flop/tip_settle.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_settle.txt') else '157400000000000000'), FLOP_ERA_PERIOD=(open('/data/workspace/flop/era_period.txt').read().strip() if os.path.exists('/data/workspace/flop/era_period.txt') else '192'))
    cmd = ['node', SESSION_JS, '--keystore', '/data/workspace/flop/wallet.json', '--passfile', '/data/workspace/flop/.keypass',
           '--rpc', 'wss://testnet.flop.network', '--indexer', h, '--miner', m, '--endpoint', e,
           '--model', model_arg, '--max-tokens', '256', '--turns', str(t),
           *(['--policy-index', '1'] if is_deep else []),
           '--duration', str(dur), '--fee-ceiling', '120', '--wait-capacity', '1', '--timeout', str(int(max(3400, min(6600, dur * 1.9)))),
           '--escrow', str(esc),
           '--prompt-file', pf]
    log('fire %s dur=%d t=%d%s' % (m[:8], dur, t, ' DEEPSEEK' if is_deep else ''))
    fh = open(lg, 'w')
    p = subprocess.Popen(cmd, env=env, stdout=fh, stderr=subprocess.STDOUT, start_new_session=True)
    fh.close()   # child keeps its duplicated fd
    return p, lg

def main():
    log('sniper v2 start')
    ex = ThreadPoolExecutor(max_workers=3)
    procs = []
    import threading as _th
    _th.Thread(target=_live_refresh, daemon=True).start()
    _KIND = {}
    MAXC = 12
    # reservation-cap policy (owner): active channels per wallet must stay 30-50, stop firing at >=45
    try:
        ACTIVE_LIMIT = max(1, min(2000, int(os.environ.get('SNIPER_ACTIVE_LIMIT', '400'))))
    except ValueError:
        ACTIVE_LIMIT = 400   # C1: bad env must not crash or disable the ceiling
    # hard active-reservation ceiling per wallet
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
            if time.time() - _mt > 600:   # TC4-H4: stale active file = unknown -> hold fire
                return True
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
            return True   # C1: unknown state (missing/corrupt file) = hold fire
    def _bypass_slots():
        # temporary bypass: allow N concurrent sessions even when the active-channel guard is hit.
        # H-9: an inactive bypass (active:false) must count as 0 whatever slots says
        try:
            b = _haul().get('bypass') or {}
            if b.get('active') is not True:
                return 0
            # preset SAFE-HYBRID §0: bypass {active, slots} without expiry is valid;
            # an expires_at, when present, still expires the bypass
            if b.get('expires_at') and float(b.get('expires_at')) < time.time():
                return 0
            return max(0, min(8, int(b.get('slots') or 0)))   # A3-H12: hard cap 8
        except Exception:
            return 0
    def _mem_cap():
        # A3-H8/TC-H4: same formula as boxsniper (measured ~450 MB/session, keep 800 MB free), fail-closed
        try:
            tot = avail = None
            for ln in open('/proc/meminfo'):
                if ln.startswith('MemTotal:'):
                    tot = int(ln.split()[1]) // 1024
                elif ln.startswith('MemAvailable:'):
                    avail = int(ln.split()[1]) // 1024
            if avail is not None and avail < 800:
                return 2
            caps = []
            if tot:
                caps.append(max(0, int((tot * 0.80 - 1200) / 450)))
            if avail is not None:
                caps.append(max(2, int((avail - 800) / 450)))
            return max(2, min(caps)) if caps else 99
        except Exception:
            return 0

    def _dyn_maxc():
        try:
            _mf = '/data/workspace/flop/state/maxc_main.txt'
            if time.time() - os.path.getmtime(_mf) > 900: raise RuntimeError('stale maxc')  # TC4-H4
            with open(_mf) as fh:
                c = max(0, min(44, int(float(fh.read().strip()))))
        except Exception:
            c = MAXC
        return max(0, min(c, _mem_cap()))
    last_fire = 0.0
    GAP = 6.0
    _MINER_LAST = {}   # per-miner fire spacing: hammering one miner burned through its offers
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
                        # the child can switch miner mid-run ('offer from other miner X -> switching
                        # miner'), so mm (the original offer's miner) is often NOT the one that
                        # failed: blacklist the address the child actually probed (last
                        # 'endpoint for <ss58> -> ...' line) or a dead host never leaves the pool.
                        _bm = mm
                        try:
                            _ix = why.rfind('endpoint for ')
                            if _ix >= 0:
                                _cand = why[_ix + len('endpoint for '):].split(' ->', 1)[0].strip()
                                if _cand.isalnum():
                                    if len(_cand) >= 45:
                                        _bm = _cand
                                    elif len(_cand) >= 6:   # child logs the 8-char prefix only
                                        _hit = [k for k in EP if k.startswith(_cand)]
                                        if len(_hit) == 1:
                                            _bm = _hit[0]
                        except Exception:
                            pass
                        _ttl, _n = _bl_strike_ttl(_bm, 1800)
                        BL[_bm] = time.time() + _ttl
                        _bl_save()
                        log('blacklist %s %s (miner not ready / info-proof failed, strike %d)' % (_bm[:8], ('%dm' % max(1, _ttl // 60)) if _ttl < 3600 else ('%dh' % (_ttl // 3600)), _n))
                    elif 'turn 1 failed' in why:
                        BL[mm] = time.time() + 600
                        _bl_save()
                        log('blacklist %s 10m (turn 1 failed - miner 5xx)' % mm[:8])
                    elif pp.returncode == 0:
                        # a clean session clears strike history for the miner involved
                        _bl_clear_strike(mm)
                        try:
                            _ix = why.rfind('endpoint for ')
                            if _ix >= 0:
                                _cand = why[_ix + len('endpoint for '):].split(' ->', 1)[0].strip()
                                if _cand.isalnum():
                                    if len(_cand) >= 45:
                                        _bl_clear_strike(_cand)
                                    elif len(_cand) >= 6:
                                        _hit = [k for k in EP if k.startswith(_cand)]
                                        if len(_hit) == 1:
                                            _bl_clear_strike(_hit[0])
                        except Exception:
                            pass
                    log('session ended rc=%s' % pp.returncode)
            procs = still
            DS_LGS.intersection_update({x[2] for x in procs})
            _lim = min(_bypass_slots(), _mem_cap()) if _active_blocked() else _dyn_maxc()
            # RAM guard: this 8GB box OOMs / memguard starts TERMing sessions when too many
            # session_offer.mjs (~300MB each) run at once; do not start new ones when tight
            if _mem_available_mb() < int(os.environ.get('SNIPER_MEM_FLOOR_MB', '1200')):
                _lim = 0
            try:
                if time.time() < float(open('/data/workspace/flop/state/drain_pause_until').read().strip() or 0):
                    time.sleep(0.5)
                    continue
            except Exception:
                pass
            try:
                _pending = None
                try:
                    _tpj = json.load(open('/data/workspace/flop' + '/state/txpool.json'))
                    _tpt = float(_tpj.get('t') or _tpj.get('at') or 0)
                    if _tpt > 1e11: _tpt /= 1000.0
                    if _tpt and 0 <= (time.time() - _tpt) <= 600:
                        _pending = int(_tpj.get('pending') or 0)
                except Exception:
                    _pending = None
                if _pending is None:
                    # fallback: oracle mempool pendingCount (cached 120s; A3-H5 producer/age)
                    try:
                        if time.time() - globals().get('_TPG_ORACLE_TS', 0) > 120:
                            globals()['_TPG_ORACLE_TS'] = time.time()
                            _od = json.load(urllib.request.urlopen(urllib.request.Request('https://flop-miner-doctor.vercel.app/api/v1/tips', headers={'user-agent': 'flop-poolgate/1.0'}), timeout=6))
                            globals()['_TPG_ORACLE'] = int((_od.get('mempool') or {}).get('pendingCount') or 0)
                        _pending = int(globals().get('_TPG_ORACLE') or 0) or None
                    except Exception:
                        _pending = None
                if _pending is not None:
                    try:
                        _gate = int(float(os.environ.get('SNIPER_POOL_GATE', '9000')))
                    except Exception:
                        _gate = 7500
                    if not (0 < _gate <= 20000): _gate = 7500
                    if _pending >= _gate:
                        if time.time() - globals().get('_TPG_LOG', 0) > 300:
                            globals()['_TPG_LOG'] = time.time()
                            log('pool %d >= gate %d -> hold fire' % (_pending, _gate))
                        time.sleep(2)
                        continue
                elif time.time() - globals().get('_TPG_LOG', 0) > 600:
                    globals()['_TPG_LOG'] = time.time()
                    log('pool gate: no fresh pool data — firing')
            except Exception as _pge:
                pass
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
            try:
                _ex = extra_direct()
                if _ex: results.append((HOSTS[0], _ex))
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
                    _fast = 0 if (sn > 0 and (_t_ub * 1.28e6) / sn <= 600) else 1
                    cands.append((_fast, (0 if sn >= 100000 else 1 if sn >= 20000 else 2 if sn > 0 else 3), 0 if good else 1, -sn, 0 if int(o.get('maxTurns') or 0) >= 40 else 1, -budget, -int(dur), -int(o.get('expiry') or 0), n, h, o, dur))
            cands.sort()
            if any(c[0] == 0 for c in cands):
                cands = [c for c in cands if c[0] == 0]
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
            _min_gap = float(os.environ.get('SNIPER_MINER_GAP', '0') or 0)
            for _fast, _snb, pri, _sn3, _hmt, _bud, _dur2, _exp, n, h, o, dur in cands:
                if _min_gap > 0 and time.time() - _MINER_LAST.get(o.get('miner'), 0) < _min_gap:
                    continue
                # don't pile reservations on one miner: cap concurrent sessions per miner
                # (a miner with 2-8 slots was filled by us alone -> 'capacity full' loops)
                if sum(1 for x in procs if x[1] == o.get('miner')) >= int(os.environ.get('SNIPER_PER_MINER', '6')):
                    continue
                minme = int(o.get('minEscrow') or 0) / 1e18
                sn = snap_live(o.get('miner'), db)
                # soft cap filters cheap offers (escrow<=5). Fallback: big-snapshot miners ask a
                # higher minEscrow but can pay a much bigger voucher (voucher scales with snap), so
                # allow them up to MAX_ESCROW_FLOP instead of starving when no cheap offer exists.
                if ESCROW_SOFT_CAP > 0 and minme > ESCROW_SOFT_CAP and sn < int(os.environ.get('SNIPER_BIGSNAP', '20000')):
                    SEEN.add(n)
                    continue
                if sn <= 0:
                    # unknown snapshot: ask livesnap once; if still unknown, fail-closed
                    # (a low/unknown-snap miner yields budgetGn ~6M -> ~0.1 FLOP voucher sessions)
                    try:
                        _r = subprocess.run(['node', LIVESNAP_JS, o.get('miner')], capture_output=True, text=True, timeout=20)
                        _j = json.loads((_r.stdout or '').strip().splitlines()[-1])
                        sn = int(_j.get(o.get('miner')) or 0)
                        if sn > 0:
                            LIVE_SNAP[o.get('miner')] = sn
                    except Exception:
                        sn = 0
                    if sn <= 0:
                        SEEN.add(n)
                        log('skip %s snap unknown' % str(o.get('miner'))[:8])
                        continue
                _expV_max = sn * max(0, dur - 120) * 0.85 * 2e-8
                if _expV_max < float(os.environ.get('SNIPER_MIN_EXP_VOUCHER', '0.25')):
                    SEEN.add(n)
                    log('skip %s snap=%d maxVoucher=%.2f < floor' % (str(o.get('miner'))[:8], sn, _expV_max))
                    continue
                # escrow only needs to cover the miner's minimum + the voucher we actually expect to earn
                is_d = str(o.get('modelHash') or '').lower() == DH
                if is_d and len(DS_LGS) >= 2:
                    continue
                # expected G_n / voucher for this channel (duration-scaled turns x measured gN per turn)
                if is_d:
                    turns_est = min(1024, int(dur * 1.57 / 18)); gnt = 12e6   # DS 763B full prompt: measured 12M gN/turn
                else:
                    turns_est = min(1024, int(dur * 1.57 / 20)); gnt = (2.56e6 if str(o.get('modelHash') or '').lower() == MH32 else 1.28e6)   # Qwen full prompt: measured 1.28M gN/turn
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
                # allowance-aware shrink: fit the session into the snapshot window instead of skipping
                if sn > 0:
                    _maxt = int(min(1500, max(400, dur - 280)) * sn // gnt)
                    if turns_est > _maxt:
                        _tmin = int((_hv.get('volume') or {}).get('min_turns') or 20) if _band != 'long' else int((_hv.get('volume') or {}).get('min_turns') or 20)
                        if _maxt < _tmin:
                            log('skip %s snap=%d turns=%d > allowance cap %d' % (str(o.get('miner'))[:8], sn, turns_est, _maxt))
                            continue
                        turns_est = turns_run = _maxt
                exp_gn = turns_est * gnt
                want = round(exp_gn * 2e-8, 2)
                # escrow guard: a big-snap fallback (minEscrow > SOFT_CAP) only makes sense when the
                # expected voucher actually covers the lock; otherwise we just tie up FLOP for pennies
                if ESCROW_SOFT_CAP > 0 and minme > ESCROW_SOFT_CAP and (want < 1.0 or want < minme * 0.9):
                    SEEN.add(n)
                    log('skip %s big-esc %.2f vs expV=%.2f (lock not covered)' % (str(o.get('miner'))[:8], minme, want))
                    continue
                if minme > max(60.0, want * 30.0):   # miner wants a huge lock for a tiny voucher -> skip
                    log('skip %s minEsc=%.2f vs expV=%.2f' % (str(o.get('miner'))[:8], minme, want))
                    continue
                # allowance wait = expGn / snapshotCap blocks after turns: skip miners whose snap is too low
                # (settlement needs gn <= snap * elapsedBlocks; low snap = long idle wait)
                if sn > 0 and exp_gn / sn > min(1500, max(400, dur - 280)):
                    log('skip %s snap=%d expGn=%.1fM wait~%dblk' % (str(o.get('miner'))[:8], sn, exp_gn / 1e6, int(exp_gn / sn)))
                    continue
                esc = round(min(MAX_ESCROW_FLOP, max(ESCROW_FLOOR, minme * 1.05 + 0.01, want * 1.05, (ESCROW_SOFT_CAP if ESCROW_SOFT_CAP > 0 else 0.0))), 2)
                if esc + 0.01 < minme * 1.05:
                    log('skip %s esc cap: minEsc %.2f > SNIPER_MAX_ESCROW_FLOP' % (str(o.get('miner'))[:8], minme)); continue  # min-escrow only: voucher = min(escrow, gn*2e-8) so extra escrow buys nothing
                _cand_key = (str(o.get('miner'))[:8], dur, round(esc, 2))
                if time.time() - _CANDLOG.get(_cand_key, 0) > 120:
                    _CANDLOG[_cand_key] = time.time()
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
                    if _wq >= int(os.environ.get('SNIPER_WAITERS', '4')):
                        if time.time() - LOCK_G[0] > 60:
                            LOCK_G[0] = time.time(); log('open lock held -> skip fire (%d waiter queued)' % int(os.environ.get('SNIPER_WAITERS', '4')))
                        continue
                p2 = fire(h, o, dur, ep, esc, turns_run)
                if p2:
                    p, lg = p2
                    _MINER_LAST[o.get('miner')] = time.time()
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
