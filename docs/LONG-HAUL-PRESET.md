# FLOP Long-Haul Preset — Complete Reference

**Scope:** one wallet, one host (main sniper) plus optional identical worker hosts (box sniper).

**What this preset does:** instead of firing fixed 6-turn sessions, it fires *long-haul* sessions whose turn
count comes from the offer (`maxTurns`), clamped by a config file — 80…400 turns (up to 1024 if you raise the cap).
With ~1.28M G_n per Qwen3-14B turn (12M per DeepSeek turn) a 150–400 turn session accumulates
150M–500M G_n; since `voucher = min(escrow, G_n x 2e-8)`, a correctly sized escrow (`G_n x 2e-8 x 1.05`)
returns 3–10 voucher per session instead of ~0.2.

Nothing is hardcoded in the scripts: the turn count, prompt prefix, parallelism and the temporary
active-channel bypass all live in `state/haul.json` and are re-read every loop.

## 1. Formulas you must respect

- `voucher = min(escrow, G_n x 2e-8)`. Escrow only needs to cover the expected voucher (+5%); extra escrow is refunded but locks balance.
- **Allowance gate:** a settlement needs `G_n <= snapshotCap x elapsedBlocks`. A low-snapshot miner forces fewer turns: `budgetGn = snap x (dur - 280)`; the session trims turns again (`auto turns N -> M`) when the snap gate is tighter than planned.
- **Per-identity escrow cap:** the chain refuses opens with `TooManyActiveReservations` when the sum of the wallet's *active* channel escrows exceeds its free balance. Keep active channels small and few.
- **gN per turn (measured):** Qwen3-14B ~1.28M, Qwen3-32B ~2.7M, DeepSeek-v4.1-flash 763B ~12M.

## 2. Configuration — `state/haul.json`

```json
{
  "mode": "long",
  "long": {
    "min_turns": 80,
    "max_turns": 400,
    "prompt": "prompt-vyn",
    "max_parallel": 4
  },
  "short_turns": 6,
  "bypass": {
    "active": true,
    "slots": 1,
    "note": "temporary: allow N sessions per wallet even when active-channel guard is hit"
  }
}
```

Knobs:

| key | meaning |
|---|---|
| `mode` | `long` = config-driven long-haul, `short` = legacy short sessions |
| `long.min_turns` | offers whose usable turns are below this are skipped (default 80) |
| `long.max_turns` | hard ceiling on turns per session (default 400; offers can go to 1024) |
| `long.max_parallel` | max concurrent sessions per miner (default 4) |
| `long.prompt` | prompt file prefix under `prompts/` (`prompt-vyn` -> `prompt-vyn-1..4.txt`) |
| `short_turns` | turns used when `mode == "short"` |
| `bypass.active` / `bypass.slots` | temporary: when the active-channel guard is hit, still allow N concurrent sessions per wallet (1 = one probe session) |

## 3. Files

```
state/haul.json            # the preset (above)
sniper.py                  # main-wallet sniper   (reads state/maxc_main.txt, state/active_main.txt)
boxsniper.py               # worker sniper       (reads state/maxc_box.txt,  state/active_box.txt)
maxc_balance.py            # dynamic MAXC balancer + per-box push (every 2 min)
farm_watchdog.py           # self-healing watchdog + publishes active counts (every 3 min)
restart_bs.sh              # idempotent box sniper restart (env from boxsniper.env)
start_bs.sh                # start box sniper if it is not running
node/reclaim_extra.mjs     # timeout / finalize sweep for open channels (SDK signer)
```

## 4. `sniper.py` (main wallet)

Loop summary: poll indexers for offers -> filter (min escrow, duration, expiry, model) -> score by
`snap x (dur - 280)` -> in long mode require `min(turns_est, offer.maxTurns, max_turns) >= min_turns` ->
size escrow `max(1.1, minEscrow x 1.05, G_n x 2e-8 x 1.05)` -> pass `--turns` and `--timeout = max(3400, dur x 1.9)`.
Guard: if `state/active_main.txt >= 45` (default `SNIPER_ACTIVE_LIMIT`), the limit becomes `bypass.slots` instead of `maxc`.

```python
#!/usr/bin/env python3
"""Fast offer sniper v2: poll 3 indexers in parallel every ~0.4s; fire a session the moment a new
eligible offer appears (high-cap miners first). One session at a time (clean wallet nonce)."""
import json, time, urllib.request, subprocess, os, random
from concurrent.futures import ThreadPoolExecutor

MH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'
DH = '0x7cc5e6b564d0c7ab77e8e0dbfe7a9ee7b1cbd70eb861e1f82bfed9ed398920f9'  # deepseek-v4.1-flash 763B
HOSTS = ['https://mailbox.testnet.flop.network', 'https://hayesfloptribe.com', 'https://flopmesh.com']
EP = {}
EP_TS = 0
SEEN = set()
BL = {}  # miner -> expiry ts (auth-failed miners)
STL = {'ts': 0.0, 'set': set()}
MDB = {'ts': 0.0, 'db': {}}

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
    for u in ['https://flopmesh.com/api/miners?all=1', 'https://flop.trackingport.com/api/miners']:
        try:
            d = get(u, 20)
            for x in d.get('data') or d.get('miners') or []:
                a = x.get('miner') or x.get('address') or ''
                e = x.get('endpoint')
                if a and isinstance(e, str) and e:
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
    lg = '/data/workspace/flop/logs/snipe-%s.log' % time.strftime('%H%M%S')
    env = dict(os.environ, FLOP_KEY_PASSWORD=open('/data/workspace/flop/.keypass').read().strip(),
               FLOP_STATE='/data/workspace/flop', FLOP_TX_TIP=(open('/data/workspace/flop/tip_open.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_open.txt') else '250000000000000000'),
               FLOP_TIP_OPEN=(open('/data/workspace/flop/tip_open.txt').read().strip() if os.path.exists('/data/workspace/flop/tip_open.txt') else '250000000000000000'), FLOP_TIP_SETTLE='120000000000000000', FLOP_ERA_PERIOD=(open('/data/workspace/flop/era_period.txt').read().strip() if os.path.exists('/data/workspace/flop/era_period.txt') else '192'))
    cmd = ['node', '/tmp/v4/session_offer.mjs', '--keystore', '/data/workspace/flop/wallet.json',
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
    MAXC = 12
    ACTIVE_LIMIT = int(os.environ.get('SNIPER_ACTIVE_LIMIT', '45'))
    def _active_blocked():
        try:
            with open('/data/workspace/flop/state/active_main.txt') as fh:
                return int(float(fh.read().strip())) >= ACTIVE_LIMIT
        except Exception:
            return False
    def _bypass_slots():
        # temporary bypass: allow N concurrent sessions even when the active-channel guard is hit
        try:
            return int(((_haul().get('bypass') or {}).get('slots')) or 0)
        except Exception:
            return 0
    def _dyn_maxc():
        try:
            with open('/data/workspace/flop/state/maxc_main.txt') as fh:
                return max(0, min(30, int(float(fh.read().strip()))))
        except Exception:
            return MAXC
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
                    if 'session/info failed' in why:
                        BL[mm] = time.time() + 1800
                        log('blacklist %s 30m (session/info failed)' % mm[:8])
                    log('session ended rc=%s' % pp.returncode)
            procs = still
            DS_LGS.intersection_update({x[2] for x in procs})
            _lim = _bypass_slots() if _active_blocked() else _dyn_maxc()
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
                    me = int(o.get('minEscrow') or 0) / 1e18
                    dur = int(o.get('maxDuration') or 0)
                    exp = int(o.get('expiry') or 0)
                    hd = head()
                    if DS_ONLY and str(o.get('modelHash') or '').lower() != DH:
                        continue
                    if me > 500.0 or dur < 900 or (hd and exp and exp < hd + 10):
                        SEEN.add(n)
                        continue
                    sn = int((db.get(m) or {}).get('snap_max') or 0)
                    good = 1 if (m in st or m in hc or sn >= 7900) else 0
                    budget = sn * max(0, int(dur) - 280)
                    cands.append((0 if good else 1, -budget, -sn, -int(dur), -int(o.get('expiry') or 0), n, h, o, dur))
            cands.sort()
            fired = False
            for pri, _bud, _sn2, _dur2, _exp, n, h, o, dur in cands:
                # don't pile reservations on one miner: cap concurrent sessions per miner
                if sum(1 for x in procs if x[1] == o.get('miner')) >= 6:
                    continue
                minme = int(o.get('minEscrow') or 0) / 1e18
                sn = int((db.get(o.get('miner')) or {}).get('snap_max') or 0)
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
                if _hv.get('mode') == 'long':
                    _l = _hv.get('long') or {}
                    tmin = int(_l.get('min_turns', 80)); tmax = int(_l.get('max_turns', 400))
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
                exp_gn = turns_est * gnt
                want = round(exp_gn * 2e-8, 2)
                if minme > max(60.0, want * 30.0):   # miner wants a huge lock for a tiny voucher -> skip
                    log('skip %s minEsc=%.2f vs expV=%.2f' % (str(o.get('miner'))[:8], minme, want))
                    continue
                # allowance wait = expGn / snapshotCap blocks after turns: skip miners whose snap is too low
                # (settlement needs gn <= snap * elapsedBlocks; low snap = long idle wait)
                if sn > 0 and exp_gn / sn > max(400, (dur - 280) * 2.5):
                    log('skip %s snap=%d expGn=%.1fM wait~%dblk' % (str(o.get('miner'))[:8], sn, exp_gn / 1e6, int(exp_gn / sn)))
                    continue
                esc = round(min(500.0, max(1.1, minme * 1.05 + 0.01, want * 1.05)), 2)  # cover the expected voucher (+5%)
                log('cand %s dur=%d turns~%d expGn=%.1fM expV=%.2f minEsc=%.2f esc=%.2f%s' % (str(o.get('miner'))[:8], dur, turns_est, exp_gn / 1e6, want, minme, esc, ' DS' if is_d else ''))
                p2 = fire(h, o, dur, ep, esc, turns_run)
                if p2:
                    p, lg = p2
                    SEEN.add(n)
                    procs.append((p, o['miner'], lg))
                    if is_d: DS_LGS.add(lg)
                    last_fire = time.time()
                    GAP = 3.0 + random.random() * 3.0  # stagger: never fire every box at once
                    fired = True
                    break
            if not fired:
                time.sleep(0.06)
        except Exception as e:
            log('err ' + str(e)[:90])
            time.sleep(1)

main()
```

## 5. `boxsniper.py` (worker host, same wallet logic)

Same as `sniper.py` but paths from `SNIPER_*` env, DeepSeek disabled (Qwen only), per-miner concurrency 1,
and MAXC read from `state/maxc_box.txt` / active count from `state/active_box.txt`.

```python
#!/usr/bin/env python3
"""Box sniper: poll 3 indexers fast, fire a session on the first eligible offer.

Config via env (defaults are for the main wallet):
  SNIPER_KEYSTORE, SNIPER_PASSFILE, FLOP_STATE, SNIPER_PROMPTDIR, SNIPER_LOGDIR,
  SNIPER_LOG, SNIPER_CWD (node cwd), SNIPER_MAXC (default 3), SNIPER_MINESCROW
  (default 10), SNIPER_MINDUR (default 900), SNIPER_ERA (default 64),
  SNIPER_MODEL (default qwen/qwen3-14b), SNIPER_RPC.
"""
import json, time, urllib.request, subprocess, os, random
from concurrent.futures import ThreadPoolExecutor

MH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'
DH = '0x7cc5e6b564d0c7ab77e8e0dbfe7a9ee7b1cbd70eb861e1f82bfed9ed398920f9'  # deepseek v4.1 flash 763B
HOSTS = ['https://mailbox.testnet.flop.network', 'https://hayesfloptribe.com', 'https://flopmesh.com']

KEYSTORE = os.environ.get('SNIPER_KEYSTORE', '/data/workspace/flop/wallet.json')
PASSFILE = os.environ.get('SNIPER_PASSFILE', '/data/workspace/flop/.keypass')
STATE = os.environ.get('FLOP_STATE', '/data/workspace/flop')
PROMPTDIR = os.environ.get('SNIPER_PROMPTDIR', '/data/workspace/flop/prompts')
LOGDIR = os.environ.get('SNIPER_LOGDIR', '/data/workspace/flop/logs')
SNPLOG = os.environ.get('SNIPER_LOG', LOGDIR + '/sniper.log')
CWD = os.environ.get('SNIPER_CWD', '/tmp/v4')
SESSION_JS = os.environ.get('SNIPER_SESSION_JS', '/tmp/v4/session_offer.mjs')
MAXC = int(os.environ.get('SNIPER_MAXC', '3'))
def dyn_maxc():
    try:
        with open('/data/workspace/flop/state/maxc_box.txt') as fh:
            return max(0, min(30, int(float(fh.read().strip()))))
    except Exception:
        return MAXC
ACTIVE_LIMIT = int(os.environ.get('SNIPER_ACTIVE_LIMIT', '45'))
def active_blocked():
    # protocol reservation cap: never let active channels pile up past ACTIVE_LIMIT
    try:
        with open('/data/workspace/flop/state/active_box.txt') as fh:
            return int(float(fh.read().strip())) >= ACTIVE_LIMIT
    except Exception:
        return False
def bypass_slots():
    # temporary bypass: allow N concurrent sessions even when the active-channel guard is hit
    try:
        return int(((_haul().get('bypass') or {}).get('slots')) or 0)
    except Exception:
        return 0
MINESCROW = float(os.environ.get('SNIPER_MINESCROW', '500'))
MINDUR = int(os.environ.get('SNIPER_MINDUR', '900'))
ERA = os.environ.get('SNIPER_ERA', '64')
RPC = os.environ.get('SNIPER_RPC', 'wss://testnet.flop.network')
MINERS_DB = os.environ.get('SNIPER_MINERS_DB', '/data/workspace/flop/miners_db.json')

EP = {}
EP_TS = 0
SEEN = set()
BL = {}
STL = {'ts': 0.0, 'set': set()}
DB = {'ts': 0.0, 'db': {}}


def log(m):
    try:
        with open(SNPLOG, 'a') as fh:
            fh.write(time.strftime('%H:%M:%S ') + m + '\n')
    except Exception:
        pass


def get(u, t=6):
    return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'x'}), timeout=t))


def endpoints():
    global EP, EP_TS
    if EP and time.time() - EP_TS < 300:
        return EP
    for u in ['https://flopmesh.com/api/miners?all=1', 'https://flop.trackingport.com/api/miners']:
        try:
            d = get(u, 20)
            for x in d.get('data') or d.get('miners') or []:
                a = x.get('miner') or x.get('address') or ''
                e = x.get('endpoint')
                if a and isinstance(e, str) and e:
                    EP[a] = e
        except Exception:
            pass
    EP_TS = time.time()
    return EP


def miners_db():
    if time.time() - DB['ts'] < 600 and DB['db']:
        return DB['db']
    try:
        d = json.load(open(MINERS_DB))
        if isinstance(d, dict):
            DB['db'] = d
            DB['ts'] = time.time()
    except Exception:
        pass
    return DB['db']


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


def ds_direct():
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

def fire(h, o, dur, ep, esc, turns=None):
    m = o['miner']
    e = ep.get(m)
    if not e:
        return None
    is_deep = str(o.get('modelHash') or '').lower() == DH
    model_arg = DH if is_deep else os.environ.get('SNIPER_MODEL', 'qwen/qwen3-14b')
    pf = os.path.join(PROMPTDIR, 'prompt-vyn-%d.txt' % random.randint(1, 4))
    lg = os.path.join(LOGDIR, 'snipe-%s.log' % time.strftime('%H%M%S'))
    try:
        pw = open(PASSFILE).read().strip()
    except Exception:
        pw = ''
    try:
        tiptxt = open(os.path.join(STATE, 'tip_open.txt')).read().strip()
    except Exception:
        tiptxt = '250000000000000000'
    env = dict(os.environ, FLOP_KEY_PASSWORD=pw, FLOP_STATE=STATE,
               FLOP_TX_TIP=tiptxt, FLOP_TIP_OPEN=tiptxt, FLOP_TIP_SETTLE='120000000000000000',
               FLOP_ERA_PERIOD=ERA)
    cmd = ['node', SESSION_JS, '--keystore', KEYSTORE,
           '--rpc', RPC, '--indexer', h, '--miner', m, '--endpoint', e,
           '--model', model_arg, '--max-tokens', '256',
           '--turns', str(int(turns if turns is not None else (_haul().get('short_turns') or 6))), *(['--policy-index', '1'] if is_deep else []),
           '--duration', str(dur), '--fee-ceiling', '120', '--wait-capacity', '1',
           '--timeout', str(int(max(3400, min(6600, dur * 1.9)))), '--escrow', str(esc), '--prompt-file', pf]
    log('fire %s dur=%d esc=%.2f%s' % (m[:8], dur, esc, ' DEEPSEEK' if is_deep else ''))
    return subprocess.Popen(cmd, cwd=CWD, env=env, stdout=open(lg, 'w'),
                            stderr=subprocess.STDOUT, start_new_session=True), lg


def main():
    log('boxsniper start keystore=%s maxc=%d' % (os.path.basename(KEYSTORE), MAXC))
    ex = ThreadPoolExecutor(max_workers=3)
    procs = []
    last_fire = 0.0
    GAP = 25.0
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
                    if 'session/info failed' in why:
                        BL[mm] = time.time() + 1800
                        log('blacklist %s 30m (session/info)' % mm[:8])
                    elif 'used/expired before submit' in why or 'no live signed offer' in why:
                        BL[mm] = time.time() + 600
                        log('cooldown %s 10m (%s)' % (mm[:8], 'offer-gone'))
                    log('session ended rc=%s' % pp.returncode)
                    GAP = 8.0 if time.time() - last_fire < 90 else 25.0
            procs = still
            DS_LGS.intersection_update({x[2] for x in procs})
            _lim = bypass_slots() if active_blocked() else dyn_maxc()
            if len(procs) >= _lim or (procs and time.time() - last_fire < GAP):
                time.sleep(0.5)
                continue
            results = list(ex.map(poll_host, HOSTS))
            try:
                _dd = ds_direct()
                if _dd:
                    results.append((HOSTS[0], _dd))
            except Exception:
                pass
            ep = endpoints()
            st = settlers()
            db = miners_db()
            cands = []
            for h, rows in results:
                for r in rows:
                    o = r.get('offer') or {}
                    m = o.get('miner')
                    n = str(o.get('nonce'))
                    if not m or m not in ep or n in SEEN or (BL.get(m, 0) > time.time()):
                        continue
                    me = int(o.get('minEscrow') or 0) / 1e18
                    dur = int(o.get('maxDuration') or 0)
                    exp = int(o.get('expiry') or 0)
                    hd = head()
                    if me > MINESCROW or dur < MINDUR or (hd and exp and exp < hd + 10):
                        SEEN.add(n)
                        continue
                    dbi = db.get(m) or {}
                    snap = int(dbi.get('snap_max') or 0)
                    good = 1 if (m in st or snap >= 7900) else 0
                    cands.append((0 if good else 1, -snap, -int(dur), -exp, n, h, o, dur))
            cands.sort()
            fired = False
            for pri, _, _, _, n, h, o, dur in cands:
                if sum(1 for x in procs if x[1] == o.get('miner')) >= 1:
                    continue
                minme = int(o.get('minEscrow') or 0) / 1e18
                sn = int((db.get(o.get('miner')) or {}).get('snap_max') or 0)
                # escrow only needs to cover the miner's minimum + the voucher we actually expect to earn
                is_d = str(o.get('modelHash') or '').lower() == DH
                if is_d:
                    continue   # DeepSeek trial runs on main only (escrow ~100 FLOP)
                # expected G_n / voucher for this channel (duration-scaled turns x measured gN per turn)
                if is_d:
                    turns_est = min(1024, int(dur * 1.57 / 18)); gnt = 12e6   # DS 763B full prompt: measured 12M gN/turn
                else:
                    turns_est = min(1024, int(dur * 1.57 / 20)); gnt = 1.28e6   # Qwen full prompt: measured 1.28M gN/turn
                mt = int(o.get('maxTurns') or 0)
                _hv = _haul()
                if _hv.get('mode') == 'long':
                    _l = _hv.get('long') or {}
                    tmin = int(_l.get('min_turns', 80)); tmax = int(_l.get('max_turns', 400))
                    turns_run = min(turns_est, mt if mt else turns_est, tmax)
                    if turns_run < tmin:
                        SEEN.add(n)
                        continue
                    if _l.get('max_parallel') and sum(1 for x in procs if x[1] == o.get('miner')) >= int(_l['max_parallel']):
                        continue
                    turns_est = turns_run
                else:
                    turns_run = int(_hv.get('short_turns') or 6)
                    if mt and mt < 30:
                        log('skip %s maxTurns=%d' % (str(o.get('miner'))[:8], mt))
                        continue
                    if mt: turns_est = min(turns_est, mt)
                exp_gn = turns_est * gnt
                want = round(exp_gn * 2e-8, 2)
                if minme > max(20.0, want * 15.0):   # miner wants a huge lock for a tiny voucher -> skip
                    log('skip %s minEsc=%.2f vs expV=%.2f' % (str(o.get('miner'))[:8], minme, want))
                    continue
                # allowance wait = expGn / snapshotCap blocks after turns: skip miners whose snap is too low
                # (settlement needs gn <= snap * elapsedBlocks; low snap = long idle wait)
                if sn > 0 and exp_gn / sn > max(200, (dur - 280) * 0.6):
                    log('skip %s snap=%d expGn=%.1fM wait~%dblk' % (str(o.get('miner'))[:8], sn, exp_gn / 1e6, int(exp_gn / sn)))
                    continue
                esc = round(min(500.0, max(1.1, minme * 1.05 + 0.01, want * 1.05)), 2)  # cover the expected voucher (+5%)
                log('cand %s dur=%d turns~%d expGn=%.1fM expV=%.2f minEsc=%.2f esc=%.2f%s' % (str(o.get('miner'))[:8], dur, turns_est, exp_gn / 1e6, want, minme, esc, ' DS' if is_d else ''))
                p2 = fire(h, o, dur, ep, esc, turns_run)
                if p2:
                    p, lg = p2
                    SEEN.add(n)
                    procs.append((p, o['miner'], lg))
                    if is_d: DS_LGS.add(lg)
                    last_fire = time.time()
                    GAP = GAP + random.random() * 15.0  # stagger box fires
                    fired = True
                    break
            if not fired:
                time.sleep(0.12)
        except Exception as e:
            log('err ' + str(e)[:90])
            time.sleep(1)


main()
```

## 6. `maxc_balance.py` — dynamic MAXC + pushing config to workers

> Set `MAIN_WALLET` to the label of your own wallet in `boxes.json` (placeholder `MAIN` in the listing below).

```python
#!/usr/bin/env python3
"""Dynamic MAXC balancer for the FLOP farm.

Every 2 minutes it probes each box (boxes.json /api/status?t=...):
  * 200  -> live wallet
  * 409 machine_cooldown -> cooling down (instabox free-plan pause)
Then it redistributes concurrency: when boxes are cooling, the wallets that are
still alive (main + live boxes) get extra slots so the farm keeps producing
instead of idling until the cooled boxes come back.

State files consumed by the snipers (re-read every loop):
  /data/workspace/flop/state/maxc_main.txt   -> main sniper (sniper.py)     (local)
  /data/workspace/flop/state/maxc_box.txt    -> box sniper  (boxsniper.py)  (per box, pushed)
"""
import base64
import glob
import hashlib
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request

FLOP = '/data/workspace/flop'
STATE = FLOP + '/state'
BOXES = FLOP + '/boxes.json'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
LOG = FLOP + '/logs/maxc_balance.log'
MEM = STATE + '/maxc_boxes.json'
MAIN_WALLET = 'MAIN'

BASE_MAIN, BASE_BOX = 12, 10
CAP_MAIN, CAP_BOX = 18, 22


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass



def main_at_cap():
    """Reservation state for the main wallet.

    2 -> jammed at the protocol per-identity reservation cap   (main=0)
    1 -> probe: cap window elapsed, board still shows no headroom -> give main 1 slot
         so the sniper tries an open and, if still capped, logs TooManyActiveReservations
         which restamps main_cap.json (cheap 8-min probe as documented)
    0 -> headroom available / free (main fires normally)

    Signals:
      * a TooManyActiveReservations open failure in a snipe log written in the last 8 min
      * within 8 min of such an error AND the board shows active escrow >= balance
    """
    now = time.time()
    sf = STATE + '/main_cap.json'
    try:
        cap_at = float(json.load(open(sf)).get('at') or 0)
    except Exception:
        cap_at = 0.0
    cutoff = now - 480
    try:
        for f in glob.glob(FLOP + '/logs/snipe-*.log'):
            try:
                if os.path.getmtime(f) < cutoff:
                    continue
                with open(f, 'r', errors='ignore') as fh:
                    if 'TooManyActiveReservations' in fh.read()[-6000:]:
                        cap_at = now
                        json.dump({'at': now}, open(sf, 'w'))
                        return 2
            except OSError:
                pass
    except Exception:
        pass
    no_headroom = False
    try:
        tok = open(FLOP + '/dash.token').read().strip()
        req = urllib.request.Request('http://127.0.0.1:3100/api/board?t=' + tok)
        d = json.loads(urllib.request.urlopen(req, timeout=6).read().decode())
        for w in d.get('wallets') or []:
            if w.get('name') == MAIN_WALLET:
                bal = float(w.get('balance') or 0)
                esc = float(w.get('act_escrow') or 0)
                no_headroom = bal > 0 and esc >= bal
    except Exception:
        no_headroom = (now - cap_at <= 5400)
    if not no_headroom:
        return 0
    if now - cap_at <= 480:
        return 2
    return 1

def probe(b):
    url = (b.get('url') or '').rstrip('/') + '/api/status?t=' + (b.get('token') or '')
    try:
        urllib.request.urlopen(url, timeout=5).read(64)
        return 'live'
    except urllib.error.HTTPError as e:
        if e.code == 409:
            try:
                body = e.read(200).decode('utf-8', 'ignore')
            except Exception:
                body = ''
            if 'machine_cooldown' in body:
                return 'cool'
        return 'down'
    except Exception:
        return 'down'


def push_box(sb_name, api_key, maxc, code_b64, restart, helper_b64):
    """Write maxc_box.txt (+ optional new boxsniper.py) and restart boxsniper."""
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    cmd = ('mkdir -p /data/workspace/flop/state /data/workspace/flop/logs; '
           'echo %d > /data/workspace/flop/state/maxc_box.txt' % maxc)
    if helper_b64:
        cmd += "; printf '%s' " + helper_b64 + " | base64 -d > /data/workspace/flop/restart_bs.sh; chmod +x /data/workspace/flop/restart_bs.sh"
    if code_b64:
        cmd += "; printf '%s' " + code_b64 + " | base64 -d > /data/workspace/flop/boxsniper.py"
    if restart:
        cmd += "; bash /data/workspace/flop/restart_bs.sh"
    else:
        cmd += '; echo ok'
    try:
        r = subprocess.run(['instabox', 'exec', sb_name, '--timeout', '90', '--', 'bash', '-lc', cmd],
                           capture_output=True, text=True, env=env, timeout=150)
        return (r.stdout or r.stderr or '').strip().replace('\n', ' | ')[-120:]
    except Exception as e:
        return 'ERR ' + str(e)[:90]


def main():
    os.makedirs(STATE, exist_ok=True)
    boxes = json.load(open(BOXES))
    keys = json.load(open(KEYS))
    sb_by_wallet = {v.get('flop_wallet'): n for n, v in keys.items()}
    # boxes.json labels may omit the leading "5" of the wallet name: match both forms
    def _norm(x):
        x = re.sub(r'[^a-z0-9]', '', str(x or '').lower())
        return x[1:] if x.startswith('5') else x
    sb_by_norm = {_norm(v.get('flop_wallet')): n for n, v in keys.items()}
    def find_sb(name):
        return sb_by_wallet.get(name) or sb_by_norm.get(_norm(name))

    stat = {}
    for b in boxes:
        if b.get('name') == MAIN_WALLET:
            continue
        stat[b['name']] = probe(b)

    nlive = sum(1 for v in stat.values() if v == 'live')
    nfree = len(stat) - nlive                     # cooling or unreachable
    slack = nfree * BASE_BOX

    # only concentrate slots when the fleet is really short-handed (<=4 boxes live);
    # otherwise stay at the calm baseline: bursts of 20+16 overload the miners' close workers
    if nlive >= 6 or nfree == 0:
        t_main = BASE_MAIN
        t_box = BASE_BOX
    else:
        t_main = min(CAP_MAIN, BASE_MAIN + round(slack * 0.30))
        rest = max(0, slack - (t_main - BASE_MAIN))
        t_box = min(CAP_BOX, BASE_BOX + (rest // max(1, nlive)))

    _mc = main_at_cap()
    if _mc == 2:
        try:
            prev = int(float(open(STATE + '/maxc_main.txt').read().strip()))
        except Exception:
            prev = -1
        if prev != 0:
            log('main at reservation cap (no balance headroom) -> main=0, probe open every 8m')
        t_main = 0
    elif _mc == 1:
        log('main cap probe (8m window elapsed, still no headroom) -> main=1')
        t_main = 1

    with open(STATE + '/maxc_main.txt', 'w') as fh:
        fh.write(str(t_main) + '\n')

    try:
        mem = json.load(open(MEM))
    except Exception:
        mem = {}

    code = open(FLOP + '/boxsniper.py', 'rb').read()
    sha = hashlib.md5(code).hexdigest()
    code_b64 = base64.b64encode(code).decode()
    helper_b64 = base64.b64encode(open(FLOP + '/restart_bs.sh', 'rb').read()).decode()

    changed = []
    for name, st in stat.items():
        if st != 'live':
            if name in mem:
                mem.pop(name, None)
                changed.append(name + ':off')
            continue
        sb = find_sb(name)
        rec = mem.get(name, {})
        if not sb or sb not in keys:
            continue
        need_code = rec.get('ver') != sha
        need_maxc = rec.get('maxc') != t_box
        if not (need_code or need_maxc):
            continue
        out = push_box(sb, keys[sb]['instabox_api_key'], t_box, code_b64 if need_code else '', need_code, helper_b64)
        failed = out.startswith('ERR') or ('no-sniper-running' in out and need_code)
        if not failed:
            mem[name] = {'maxc': t_box, 'ver': sha, 'at': int(time.time()), 'out': out[-60:]}
            changed.append('%s:maxc=%d%s out=%s' % (name, t_box, ' +code' if need_code else '', out[-60:]))
        else:
            changed.append('%s:FAILED %s' % (name, out[-60:]))

    if changed:
        json.dump(mem, open(MEM, 'w'), indent=1)
        log('live=%d free=%d -> main=%d box=%d | %s' % (nlive, nfree, t_main, t_box, ' ; '.join(changed)))
    print('live=%d free=%d main=%d box=%d changed=%d' % (nlive, nfree, t_main, t_box, len(changed)))


if __name__ == '__main__':
    main()
```

## 7. `farm_watchdog.py` — self-healing + active-count publisher

> Same placeholder: `MAIN` is the label of your main wallet in `boxes.json`; worker labels are matched by
their `flop_wallet` field in the instabox keys file.

```python
#!/usr/bin/env python3
"""FLOP farm watchdog (main host) — mechanical self-healing, every 3 minutes.

Checks and fixes:
  * flop-sniper / flop-dash / keepawake-health services up
  * stale /tmp/flop-openlock-* (owner dead or very old) removed
  * main sessions stuck in a non-progressing state >12 min -> killed (slot recycled)
  * box wallets: /api/status probe; if LIVE -> boxsniper alive? log fresh? -> restart via
    /data/workspace/flop/restart_bs.sh (env from boxsniper.env)
  * settlement stall tracking (board settled count) -> WARN in log + state for review
  * dashboard /api/board healthy (restart flop-dash if not)
"""
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request

FLOP = '/data/workspace/flop'
STATE = FLOP + '/state/watchdog.json'
LOG = FLOP + '/logs/watchdog.log'
BOXES = FLOP + '/boxes.json'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
TOKEN = open(FLOP + '/dash.token').read().strip()


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass


def sh(cmd, timeout=30):
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return (r.stdout or '') + (r.stderr or '')
    except Exception as e:
        return 'ERR ' + str(e)[:120]


def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {}


def save_state(st):
    try:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        json.dump(st, open(STATE, 'w'), indent=1)
    except OSError:
        pass


def board():
    try:
        with urllib.request.urlopen('http://127.0.0.1:3100/api/board?t=' + TOKEN, timeout=15) as r:
            return json.load(r)
    except Exception as e:
        return None


def probe_box(b):
    url = (b.get('url') or '').rstrip('/') + '/api/status?t=' + (b.get('token') or '')
    try:
        urllib.request.urlopen(url, timeout=6).read(32)
        return 'live'
    except urllib.error.HTTPError as e:
        if e.code == 409:
            try:
                if 'machine_cooldown' in e.read(200).decode('utf-8', 'ignore'):
                    return 'cool'
            except Exception:
                pass
        return 'down'
    except Exception:
        return 'down'


def box_sniper_state(sb, api_key):
    """Return (alive_count, log_age_s) on the box or (None, None) if exec fails."""
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    cmd = ("pgrep -fc 'boxsniper[.]py'; "
           "echo T; tail -1 /data/workspace/flop/logs/boxsniper.log 2>/dev/null | cut -c1-60; "
           "echo A; echo $(( $(date +%s) - $(stat -c %Y /data/workspace/flop/logs/boxsniper.log 2>/dev/null || echo 0) ))")
    try:
        r = subprocess.run(['instabox', 'exec', sb, '--timeout', '45', '--', 'bash', '-lc', cmd],
                           capture_output=True, text=True, env=env, timeout=90)
        out = (r.stdout or '') + (r.stderr or '')
        m = re.match(r'\s*(\d+)', out)
        alive = int(m.group(1)) if m else None
        age = None
        if '\nA\n' in out:
            try:
                age = int(out.split('\nA\n', 1)[1].strip().split()[0])
            except Exception:
                pass
        return alive, age
    except Exception:
        return None, None


def box_restart(sb, api_key, why):
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    try:
        r = subprocess.run(['instabox', 'exec', sb, '--timeout', '60', '--', 'bash', '-lc',
                            'bash /data/workspace/flop/restart_bs.sh'],
                           capture_output=True, text=True, env=env, timeout=120)
        out = ((r.stdout or '') + (r.stderr or '')).strip().replace('\n', ' ')[-80:]
        log('BOX-FIX %s (%s) -> restart_bs: %s' % (sb, why, out))
        return out
    except Exception as e:
        log('BOX-FIX %s (%s) -> ERR %s' % (sb, why, str(e)[:80]))
        return 'ERR'


def main():
    st = load_state()
    now = time.time()
    acts = []

    # --- 1) services -------------------------------------------------------
    for unit in ('flop-sniper.service', 'flop-dash.service', 'keepawake-health.service',
                 'flop-maxc.timer', 'flop-boxresume.timer', 'flop-memguard.timer'):
        act = sh('systemctl is-active ' + unit).strip()
        if act != 'active':
            sh('sudo systemctl start ' + unit)
            log('SERVICE %s was %s -> started' % (unit, act))
            acts.append('svc:' + unit)

    # --- 2) stale open locks ----------------------------------------------
    for d in sorted(os.listdir('/tmp')) if True else []:
        if not d.startswith('flop-openlock-'):
            continue
        p = '/tmp/' + d
        try:
            pidf = os.path.join(p, 'pid')
            age = now - os.stat(p).st_mtime
            dead = False
            if os.path.exists(pidf):
                try:
                    pid = int(open(pidf).read().strip())
                    if pid > 0:
                        try:
                            os.kill(pid, 0)
                        except ProcessLookupError:
                            dead = True
                except Exception:
                    pass
            if dead or (not os.path.exists(pidf) and age > 300) or age > 1800:
                sh('rm -rf ' + p)
                log('LOCK stale removed %s (dead=%s age=%ds)' % (d, dead, age))
                acts.append('lock')
        except FileNotFoundError:
            pass

    # --- 3) stuck session processes ---------------------------------------
    out = sh("pgrep -f 'session_offer.mjs'").split()
    killed = 0
    for pid in out:
        try:
            logf = os.readlink('/proc/%s/fd/1' % pid)
            mt = os.stat(logf).st_mtime
            age = now - mt
            tail = sh('tail -1 ' + logf).strip()
            # post-turn phases (turn N/N done, allowance ok, close transient) are SILENT by design
            # while waiting for the allowance window (~1500 blocks, up to ~1h). Killing them there
            # burns a mined session and leaves its channel open, locking escrow against the A1 cap.
            post_turn = ('allowance ok' in tail or 'close transient' in tail
                         or ('turn ' in tail and ' done' in tail))
            grace = 5400 if post_turn else 780
            if age < grace:                    # 90 min post-turn, 13 min otherwise: leave it alone
                continue
            if ('allowance ok' in tail or 'close transient' in tail or 'waiting capacity' in tail
                    or 'offer-opening' in tail or 'wait allowance' in tail or 'capacity' in tail
                    or 'turn ' in tail or 'RECONCILE' in tail):
                try:
                    os.kill(int(pid), 15)
                except Exception:
                    pass
                killed += 1
                log('STUCK-SESSION killed pid=%s age=%ds tail=%s' % (pid, age, tail[:100]))
        except Exception:
            continue
    if killed:
        acts.append('killed:%d' % killed)

    # --- 4) dashboard health ------------------------------------------------
    b = board()
    if b is None:
        sh('sudo systemctl restart flop-dash.service')
        log('DASH not answering -> restarted flop-dash')
        acts.append('dash')
    else:
        settled = int((b.get('totals') or {}).get('settled') or 0)
        prev = st.get('settled')
        if prev is None or settled > prev:
            st['settled'] = settled
            st['settled_at'] = int(now)
        else:
            stall = int(now - st.get('settled_at', now))
            if stall > 1500 and not st.get('stall_logged_at', 0) + 1500 > now:
                log('WARN no settled increment for %d min (total %.2f v)' % (stall // 60, (b.get('totals') or {}).get('vouchers') or 0))
                st['stall_logged_at'] = int(now)
                acts.append('stall')
        st['total_v'] = (b.get('totals') or {}).get('vouchers')
        st['block'] = b.get('block')
        # active channels per wallet -> sniper reservation guard (state/active_main.txt etc.)
        try:
            _w = {x.get('name'): x for x in (b.get('wallets') or [])}
            _ma = _w.get('MAIN', {}).get('active')
            if _ma is not None:
                with open(FLOP + '/state/active_main.txt', 'w') as fh:
                    fh.write(str(int(_ma)) + '\n')
            st['active_by_wallet'] = {k: int(v.get('active') or 0) for k, v in _w.items()}
        except Exception:
            pass

    # --- 5) boxes -----------------------------------------------------------
    try:
        boxes = json.load(open(BOXES))
        keys = json.load(open(KEYS))
    except Exception:
        boxes, keys = [], {}
    sb_by_wallet = {}
    for _n, _v in keys.items():
        _w = str(_v.get('flop_wallet') or '')
        _k = re.sub(r'[^a-z0-9]', '', _w.lower())
        sb_by_wallet[_w] = _n
        sb_by_wallet['5' + _k if not _k.startswith('5') else _k] = _n
        if _k.startswith('5'):
            sb_by_wallet[_k[1:]] = _n
    box_states = st.get('boxes') or {}
    for bx in boxes:
        name = bx.get('name')
        if name == 'MAIN':
            continue
        _nm = re.sub(r'[^a-z0-9]', '', str(name).lower())
        sb = sb_by_wallet.get(name) or sb_by_wallet.get(_nm) or sb_by_wallet.get(_nm[1:] if _nm.startswith('5') else _nm)
        if not sb or sb not in keys:
            continue
        stt = probe_box(bx)
        prev = box_states.get(name) or {}
        box_states[name] = {'state': stt, 'at': int(now)}
        if stt == 'live':
            alive, age = box_sniper_state(sb, keys[sb]['instabox_api_key'])
            box_states[name].update({'sniper': alive, 'log_age': age})
            if alive is None:
                continue                     # exec failed; try next round
            if alive == 0:
                box_restart(sb, keys[sb]['instabox_api_key'], 'no sniper process')
                acts.append('box:' + name)
            elif age is not None and age > 600:
                # a boxsniper paused at the reservation cap writes nothing to its log, so a
                # stale log there is expected: restarting it every tick is pure churn
                _abw = st.get('active_by_wallet') or {}
                _act_now = _abw.get(name)
                if _act_now is None and str(name)[:1] != '5':
                    _act_now = _abw.get('5' + str(name))
                _cap = int(os.environ.get('SNIPER_ACTIVE_LIMIT', '45'))
                if _act_now is not None and int(_act_now) >= _cap:
                    box_states[name]['capped_idle'] = True
                else:
                    box_restart(sb, keys[sb]['instabox_api_key'], 'log stale %ds' % age)
                    acts.append('box:' + name)
            elif alive > 1:
                box_restart(sb, keys[sb]['instabox_api_key'], 'duplicate snipers %d' % alive)
                acts.append('box:' + name)
            # push active-channel count so boxsniper stops firing at the reservation cap
            try:
                _act = (st.get('active_by_wallet') or {}).get(name)
                if _act is None:
                    _act = st.get('active_by_wallet', {}).get('5' + str(name)) if str(name)[:1] != '5' else None
                if _act is not None:
                    _pushed = st.setdefault('active_pushed', {})
                    if _pushed.get(name) is None or abs(int(_act) - int(_pushed[name])) >= 5:
                        env2 = dict(os.environ, INSTABOX_API_KEY=keys[sb]['instabox_api_key'])
                        subprocess.run(['instabox', 'exec', sb, '--timeout', '30', '--', 'bash', '-lc',
                                        'mkdir -p /data/workspace/flop/state; echo %d > /data/workspace/flop/state/active_box.txt' % int(_act)],
                                       capture_output=True, text=True, env=env2, timeout=60)
                        _pushed[name] = int(_act)
            except Exception:
                pass
    st['boxes'] = box_states
    st['ts'] = int(now)
    st['acts'] = acts
    save_state(st)
    print('watchdog acts=%s' % (','.join(acts) or 'none'))


if __name__ == '__main__':
    main()
```

## 8. Shell helpers

### `restart_bs.sh`
```bash
#!/bin/bash
# Restart the FLOP boxsniper on this box. Idempotent: always ends with exactly one boxsniper.
# Env comes from /data/workspace/flop/boxsniper.env; if missing we capture it from a running
# instance. If no instance is running and the env file exists, we simply start one.
ENVF=/data/workspace/flop/boxsniper.env
PIDS=$(pgrep -f 'python3 /data/workspace/flop/boxsniper.py')
if [ ! -s "$ENVF" ] && [ -n "$PIDS" ]; then
  FIRST=$(echo $PIDS | awk '{print $1}')
  tr '\0' '\n' < /proc/$FIRST/environ 2>/dev/null | grep -E '^(SNIPER_|FLOP_|PATH)=' > "$ENVF"
fi
for p in $PIDS; do kill "$p" 2>/dev/null; done
[ -n "$PIDS" ] && sleep 2
if [ ! -s "$ENVF" ]; then echo "no-env-file"; exit 1; fi
set -a; . "$ENVF" 2>/dev/null; set +a
cd /data/workspace/flop/flop_farmOS 2>/dev/null
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null &
sleep 3
pgrep -fc 'python3 /data/workspace/flop/boxsniper.py'
```
### `start_bs.sh`
```bash
#!/bin/bash
# Start the FLOP boxsniper on this box (env from boxsniper.env, written once from the
# running process so we can relaunch even after a crash). Idempotent.
ENVF=/data/workspace/flop/boxsniper.env
if pgrep -f 'python3 /data/workspace/flop/boxsniper.py' >/dev/null 2>&1 && [ "$1" != "--force" ]; then
  echo "already-running $(pgrep -fc 'python3 /data/workspace/flop/boxsniper.py')"
  exit 0
fi
if [ ! -s "$ENVF" ]; then
  PID=$(pgrep -f '[b]oxsniper.py' | head -1)
  if [ -n "$PID" ]; then
    tr '\0' '\n' < /proc/$PID/environ | grep -E '^(SNIPER_|FLOP_|PATH)=' > "$ENVF"
  fi
fi
if [ ! -s "$ENVF" ]; then echo "no-env-file"; exit 1; fi
set -a; . "$ENVF"; set +a
cd /data/workspace/flop/flop_farmOS 2>/dev/null
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null &
sleep 3
echo "started $(pgrep -fc 'python3 /data/workspace/flop/boxsniper.py')"
```

## 9. `node/reclaim_extra.mjs` — reclaim / timeout sweep (SDK signer)

Key fix: the runtime rejects the bare `tx.signAndSend(account, {nonce}, cb)` form (`1010 Invalid Transaction:
bad signature`). Each timeout/finalize must go through the SDK signer; the tip comes from the SDK's env
(`FLOP_TX_TIP` for `timeout`), the era defaults to `FLOP_ERA_PERIOD`.

```javascript
#!/usr/bin/env node
// Reclaim escrow from channels the CLI cannot finalize.
//
// `flop channel finalize` only covers a force-settled channel. An escrow also comes
// back from a channel that was opened and never used: `computeChannel.timeout` once
// it is past its maxDuration, and `computeChannel.expireForceOpen` once a pending
// force-open is past its ack deadline. Both are permissionless for the agent.
//
//   node reclaim_extra.mjs --channel 0x...        (auto-picks the right call)
//   node reclaim_extra.mjs --all                  (every open channel of this wallet)
//   node reclaim_extra.mjs --channel 0x... --dry-run
import { readFileSync } from 'node:fs'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'
// The bare tx.signAndSend(pair) form is rejected by this runtime as a bad signature;
// the SDK's own signer is what the chain accepts.
import { signAndSend as sdkSignAndSend } from './node_modules/@flop-labs/sdk/dist/transaction-signer.js'

process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '60000'
const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const CHANNEL = flag('channel')
const ALL = args.includes('--all')
const DRY = args.includes('--dry-run')
const FORCE = args.includes('--force')
// Congested testnet pool: a 0-tip tx sits at priority ~50 while the pool is full of
// ~269-priority txs, so the timeout never lands.  A small tip buys priority.
const TIP_FLOP = Number(flag('tip-flop', process.env.RECLAIM_TIP_FLOP || '0')) || 0
const tipPlanck = (m) => BigInt(Math.round(m * 1e6)) * 10n ** 12n
const BASE_OPEN_FLOP = 0.0121   // measured at 1x; fee = base x nextFeeMultiplier
// the agent address is derived from the keystore that is passed in: no wallet identity
// is baked into this file, so the same script runs for any wallet
let _agent = null
function agent() {
  if (_agent) return _agent
  const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
  const acc = kr.addFromJson(JSON.parse(readFileSync(KEYSTORE, 'utf8')))
  // address is known from the keystore JSON; only signing needs the password
  if (process.env.FLOP_KEY_PASSWORD && !DRY) acc.decodePkcs8(process.env.FLOP_KEY_PASSWORD)
  _agent = acc.address
  return _agent
}
const KEYSTORE = flag('keystore', '/data/workspace/flop/wallet.json')
const EXPLORER = 'https://testnet.flopscan.io/api/compute-channels'

const out = (o) => console.log(JSON.stringify(o))
const stateOf = (j) => {
  if (!j) return 'none'
  const s = j.state
  if (typeof s === 'string') return s
  if (s && typeof s === 'object') return Object.keys(s)[0]
  return 'unknown'
}

async function explorerGet(u) {
  // the explorer answers 503 on roughly a third of reads; retry before giving up
  let last
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': 'flop-reclaim2' } })
      if (!r.ok) throw new Error(`explorer ${r.status}`)
      return await r.json()
    } catch (e) { last = e; await new Promise((res) => setTimeout(res, 2000 * (i + 1))) }
  }
  throw new Error(`explorer unavailable: ${last?.message || last}`)
}

async function openChannels() {
  // open (timeout due), settling (finalize due) and anything the explorer still tags pendingAck
  const seen = new Set()
  for (const status of ['open', 'settling', 'pendingAck']) {
    let offset = 0
    for (let page = 0; page < 40; page++) {
      const d = await explorerGet(`${EXPLORER}?agent=${encodeURIComponent(agent())}&status=${status}&limit=100&offset=${offset}`)
      const rows = d.data || []
      for (const c of rows) if (c && c.channelId) seen.add(c.channelId)
      const pg = d.pagination || {}
      if (!pg.hasMore || rows.length === 0) break
      offset += rows.length
    }
  }
  return [...seen].map((channelId) => ({ channelId }))
}

async function main() {
  await cryptoWaitReady()
  const profile = getFlopNetworkProfile('testnet')
  const rpcUrl = flag('rpc') || process.env.FLOP_RPC || profile.rpc
  const api = await connectFlopApi(rpcUrl, undefined, { expectedGenesisHash: profile.expectedGenesisHash })
  const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
  const account = keyring.addFromJson(JSON.parse(readFileSync(KEYSTORE, 'utf8')))
  if (!DRY || process.env.FLOP_KEY_PASSWORD) {
    try { account.decodePkcs8(process.env.FLOP_KEY_PASSWORD) } catch (e) { if (!DRY) throw e }
  }

  let mult = 0
  try { mult = Number((await api.query.transactionPayment.nextFeeMultiplier()).toString()) / 1e18 } catch {}
  const baseFeeEst = BASE_OPEN_FLOP * (mult || 1)

  const ids = CHANNEL ? [CHANNEL] : (ALL ? (await openChannels()).map(c => c.channelId) : [])
  if (!ids.length) { out({ ok: false, code: 'ARGS', message: 'need --channel or --all' }); process.exit(2) }

  for (const id of ids) {
    try {
      const raw = await api.query.computeChannel.channels(id)
      if (!raw || raw.isNone) { out({ ok: false, channel: id, code: 'NOT_FOUND' }); continue }
      const j = raw.toJSON()
      const state = stateOf(j)
      const call = state === 'settling' ? 'finalize' : state === 'open' ? 'timeout' : null
      if (!call || typeof api.tx.computeChannel[call] !== 'function') {
        out({ ok: false, channel: id, state, code: 'NOT_TIMEOUTABLE' }); continue
      }
      const head = (await api.rpc.chain.getHeader()).number.toNumber()
      const openedAt = Number(j.openedAt ?? j.opened_at ?? 0)
      const maxDuration = Number((j.sla && j.sla.maxDuration) ?? j.maxDuration ?? j.max_duration ?? 0)
      const blocksLeft = openedAt ? openedAt + maxDuration - head : null
      const escrowFlop = Number(BigInt(j.escrow ?? 0) / 10n ** 12n) / 1e6
      // the openChannel base fee under-estimates finalize by ~6x at high multipliers:
      // ask the runtime for the real fee whenever a surge is on, so a 4.6 FLOP escrow is
      // never chased with a 7.4 FLOP finalize (net-negative).
      let feeEst = baseFeeEst
      if (mult > 5) {
        try {
          const pi = await api.tx.computeChannel[call](id).paymentInfo(agent())
          feeEst = Number(pi.partialFee.toString()) / 1e12 / 1e6
        } catch {}
      }
      // never send a timeout before the channel deadline (SessionNotExpired burns fee for nothing)
      const due = call !== 'timeout' || (blocksLeft !== null && blocksLeft < 0)
      if (!FORCE && escrowFlop < feeEst * 1.05) {   // close if it returns anything positive; skipping returns 0
        out({ ok: false, channel: id, state, call, code: 'SKIP_NOT_WORTH_FEE',
              escrowFlop, feeEstFlop: Number(feeEst.toFixed(4)), multiplier: Number(mult.toFixed(1)) })
        continue
      }
      if (!DRY && !due && !FORCE) {
        out({ ok: false, channel: id, state, call, code: 'NOT_DUE', escrowFlop,
              blocksLeft })
        continue
      }
      if (DRY) { out({ ok: true, dryRun: true, channel: id, state, call, escrowFlop,
                       feeEstFlop: Number(feeEst.toFixed(4)), multiplier: Number(mult.toFixed(1)),
                       openedAt, maxDuration, head, blocksLeft }); continue }

      // avoid replacing a pending tx from the same wallet: use the nonce after the highest pending one
      let nonceUse = null
      try {
        const addr = account.address
        const nx = Number((await api.rpc.system.accountNextIndex(addr)).toString())
        const pend = (await api.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer || '') === addr)
        const maxPend = pend.reduce((m, p) => Math.max(m, Number(p.nonce)), -1)
        nonceUse = Math.max(nx, maxPend + 1)
      } catch {}
      let res
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const addr = account.address
          const nx = Number((await api.rpc.system.accountNextIndex(addr)).toString())
          const pend = (await api.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer || '') === addr)
          const maxPend = pend.reduce((m, p) => Math.max(m, Number(p.nonce)), -1)
          nonceUse = Math.max(nx, maxPend + 1)
        } catch {}
        const tx = api.tx.computeChannel[call](id)
        const tipNow = TIP_FLOP > 0 ? tipPlanck(TIP_FLOP * attempt) : 0n
        res = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ code: 'WAIT_TIMEOUT' }), 30000)
          const onEvent = ({ status, dispatchError, txHash }) => {
            if (dispatchError) {
              let msg = dispatchError.toString()
              if (dispatchError.isModule) {
                const d = api.registry.findMetaError(dispatchError.asModule)
                msg = `${d.section}.${d.name}`
              }
              clearTimeout(timer)
              resolve({ code: msg.includes('SessionNotExpired') ? 'NOT_EXPIRED' : 'DISPATCH_ERROR', message: msg, txHash: txHash.toHex() })
            } else if (status.isInBlock || status.isFinalized) {
              clearTimeout(timer)
              resolve({ ok: true, txHash: txHash.toHex(), block: status.isInBlock ? status.asInBlock.toHex() : status.asFinalized.toHex() })
            }
          }
          // always the SDK signer (no tip juggling: a same-nonce priority war only makes the pool worse)
          if (TIP_FLOP > 0) process.env.FLOP_TX_TIP = String(tipNow)
          const send = sdkSignAndSend(tx, account, onEvent)
          Promise.resolve(send).catch((err) => { clearTimeout(timer); resolve({ code: 'TX_FAILED', message: String(err?.message || err).slice(0, 200) }) })
        })
        if (res.ok || !/outdated|Stale|Priority is too low|1014/i.test(String(res.message || ''))) {
          if (!res.ok && res.code === 'WAIT_TIMEOUT' && TIP_FLOP > 0) { await new Promise((r) => setTimeout(r, 3000)); continue }
          break
        }
        if (attempt === 2) break
        await new Promise((r) => setTimeout(r, 4000))
        res.retried = true
      }
      out({ channel: id, state, call, escrowFlop, ...res })
    } catch (e) {
      out({ ok: false, channel: id, code: 'ERR', message: String(e?.message || e).slice(0, 180) })
    }
  }
  try { await api.disconnect() } catch {}
}

try { await main() } catch (e) {
  out({ ok: false, code: 'RECLAIM_ERROR', message: String(e?.message || e).slice(0, 200) })
}
```

## 10. systemd units

```ini
# flop-sniper.service  (KillMode=process keeps in-flight sessions alive on restart)
[Service]
Type=simple
User=<user>
WorkingDirectory=<flop_dir>
ExecStart=/usr/bin/python3 <flop_dir>/sniper.py
Restart=always
RestartSec=5
KillMode=process
```

```ini
# flop-maxc.timer     -> OnUnitActiveSec=120  (maxc_balance.py, oneshot)
# flop-watchdog.timer -> OnUnitActiveSec=180  (farm_watchdog.py, oneshot)
# flop-reclaim.timer  -> OnUnitActiveSec=300  (reclaim_all.sh -> reclaim_extra --all + finalize)
```

## 11. Operator runbook

1. **Check turns in flight**
   `tail -3 logs/sniper.log` -> look for `cand <miner> dur=... turns~... expGn=...M expV=... esc=...` and `fire <miner> dur=... t=<turns>`.
2. **Check a session**
   `tail -f logs/snipe-HHMMSS.log` -> `turn i/N done gN~1.33M aggregate=...` then `allowance ok block=... elapsed=... need=... gn=...` then close.
3. **Tune** — edit `state/haul.json` and wait one loop (~10 s):
   - want bigger vouchers -> raise `long.min_turns` / `long.max_turns` (offers cap at `maxTurns`; allowance gate trims if the miner snapshot is low);
   - stalling on closes -> lower `long.max_parallel` or `maxc`;
   - back to legacy -> `"mode": "short"`.
4. **Active-channel guard** — `state/active_main.txt` / `state/active_box.txt` hold the active channel count
   (written every 3 min by the watchdog). At >=45 the sniper only fires `bypass.slots` sessions
   (0 = fully stop). Drain with `node reclaim_extra.mjs --all` (or per channel `--channel 0x...`);
   a timeout frees the escrow as soon as it is included.
5. **If `TooManyActiveReservations` appears** — the wallet's active escrow exceeds its free balance: drain the
   oldest/largest open channels (`--channel`), wait for inclusion, or top up FLOP from a faucet claim.
6. **Sanity numbers** — Qwen3-14B 1.28M G_n/turn, Qwen3-32B 2.7M, DeepSeek 12M; voucher = G_n x 2e-8;
   escrow = 1.05 x that (min 1.1 FLOP, max 500).


## 12. What was changed vs. the previous code (diff summary)

- `--turns 6` hardcoded -> `--turns <computed>`; turns = `min(turns_est, offer.maxTurns, max_turns)` in long mode.
- `sniper.py` / `boxsniper.py`: added `_haul()` (reads `state/haul.json` each loop), `_bypass_slots()`,
  `ACTIVE_LIMIT` guard reading `state/active_*.txt`, per-duration `--timeout`.
- `boxsniper.py` gets the same guard + reads `state/active_box.txt`.
- `state/haul.json` is the single source of tuning (no constants in code paths).
- `reclaim_extra.mjs`: always `sdkSignAndSend(tx, account, onEvent)`; `TIP_FLOP > 0` sets `FLOP_TX_TIP`.

