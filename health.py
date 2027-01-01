#!/usr/bin/env python3
"""keepawake-health: wake button, health endpoint, live farm status, and a token-gated job trigger.

GET  /healthz          -> 200 "ok"    plain text, for a free uptime monitor
GET  /wake             -> 200         one-tap page: loading it wakes the machine, and it shows the
                                      live farm numbers (balance, vouchers, today's spend, faucet)
GET  /api/status       -> 200         the same numbers as JSON, for the page's 15-second refresh
POST /claim            -> 202         run <state>/daily.sh, detached
GET  /claim/status     -> 200         last run: started/finished, exit code, log path
GET  /                 -> 200 "ok"

Auth: header `X-Claim-Token` or `?token=`, compared against
<state>/trigger.token. No token, no run - and the token never
appears in a response, a log line or this file.

PUBLIC BY DESIGN: /api/status (balance, vouchers, spend, grants) and /api/wake-all
(pings every box in boxes.json) answer without a token, because /wake loads them from
the browser and has nowhere to keep one. If port 3000 is published on the internet,
anyone can read those numbers and trigger a wake. Set FLOP_GATE_STATUS=1 to require
FLOP_VIEW_TOKEN on both; the wake pages then need ?t=<token> in their URL.

A request to a published port wakes a paused sandbox, which is what makes a daily
job possible on a machine that idles: something outside pings it, it wakes, the
job runs. The status page only reads files the farm already writes, so it costs
no RPC call and answers in milliseconds even on a cold start.
"""
import calendar
import hmac
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
import urllib.parse
import threading
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_SETTLED_LOCK = threading.Lock()

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
# the state directory is whatever the unit says, or the directory above this script: no machine's
# layout is baked in
WORK = os.environ.get("FLOP_STATE") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VIEW_TOKEN = os.environ.get("FLOP_VIEW_TOKEN", "")
# off: the wake page can fetch without a token. on: every JSON endpoint needs one.
GATE_STATUS = os.environ.get("FLOP_GATE_STATUS", "") not in ("", "0", "false", "no")
BOT_URL = os.environ.get("FLOP_BOT_URL", "https://t.me/")

SCRIPT = os.environ.get("FLOP_DAILY_SCRIPT") or os.path.join(WORK, "daily.sh")
TOKEN_FILE = os.environ.get("FLOP_TRIGGER_TOKEN_FILE") or os.path.join(WORK, "trigger.token")
STATE_FILE = os.path.join(WORK, "state", "last-run.json")
LOG_DIR = os.path.join(WORK, "logs")
BAL_CACHE = os.path.join(WORK, ".bal-wallet.cache")
SEEN = os.path.join(WORK, "tg", "seen.json")
BUDGET = os.path.join(WORK, "daily-budget.json")
DIR = os.path.join(WORK, "flop_farmOS")
LIMITS = "https://faucet.flop.network/limits"
BOXES = os.path.join(WORK, "boxes.json")

PAGE = """<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>FLOP farm - wake</title>
<style>
 :root{color-scheme:dark;--bg:#0b0d10;--card:#11151b;--line:#222831;--ink:#e8eaed;--dim:#9aa4b2;--ok:#22c55e;--warn:#f59e0b}
 *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
      background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,system-ui,sans-serif;
      touch-action:manipulation}
 .card{width:min(94vw,440px);padding:22px 20px;border:1px solid var(--line);border-radius:18px;background:var(--card)}
 h1{margin:0 0 2px;font-size:19px;letter-spacing:.2px}
 .sub{margin:0 0 16px;color:var(--dim);font-size:13px}
 .row{display:flex;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid #1a2029;font-size:15px}
 .row:last-of-type{border-bottom:0}
 .row b{font-variant-numeric:tabular-nums}
 .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--warn);margin-right:7px;vertical-align:middle}
 .dot.ok{background:var(--ok)}
 .bar{display:flex;gap:8px;margin-top:16px}
 a.btn,button.btn{flex:1;display:block;padding:13px 10px;border-radius:12px;text-decoration:none;text-align:center;
    font-weight:600;font-size:14px;border:0;cursor:pointer}
 .primary{background:#2563eb;color:#fff}
 .ghost{background:#1a2029;color:#cbd5e1;border:1px solid #2a3340}
 small{display:block;margin-top:14px;color:#5f6b7a;font-size:12px;text-align:center;line-height:1.45}
</style></head>
<body><div class="card">
 <h1>FLOP farm</h1>
 <p class="sub"><span class="dot" id="d"></span><span id="s">waking the machine...</span></p>
 <div class="row"><span>💰 Balance</span><b id="bal">—</b></div>
 <div class="row"><span>🎟 Vouchers</span><b id="vou">—</b></div>
 <div class="row"><span>📊 Today</span><b id="spd">—</b></div>
 <div class="row"><span>🚰 Faucet</span><b id="faq">—</b></div>
 <div class="row"><span>🕒 Last claim</span><b id="lst">—</b></div>
 <div class="row"><span>🤖 Assistant</span><b id="gw">—</b></div>
 <div class="bar">
   <a class="btn primary" href="__BOT_URL__">Open bot</a>
   <a class="btn ghost" href="/wake-all">Wake all</a>
   <button class="btn ghost" onclick="resumeAll()">Resume all</button>
   <button class="btn ghost" onclick="load()">Refresh</button>
 </div>
 <small>Loading this page wakes the machine and revives the assistant if it is down.<br>Add it to your home screen for one tap.</small>
</div>
<script>
window.__BOOT=__BOOT__;
async function resumeAll(){const b=event.target;b.disabled=true;b.textContent="Resuming...";try{const j=await (await fetch("/api/resume-all",{method:"POST",cache:"no-store",headers:{"X-Farm-Token":new URLSearchParams(location.search).get("t")||""}})).json();const ok=j.boxes.filter(x=>x.ok).length;b.textContent="Resumed "+ok+"/"+j.boxes.length;setTimeout(()=>{b.textContent="Resume all";b.disabled=false},4000)}catch(e){b.textContent="Resume all";b.disabled=false}}
const set=(id,v)=>{const e=document.getElementById(id); if(e) e.textContent=v};
async function load(){
  let j=null;
  try{
    const r = await fetch('/api/status'+location.search,{cache:'no-store'});
    j = await r.json();
  }catch(e){ j = window.__BOOT; }
  if(!j){ set('s','no answer yet, tap refresh'); return; }
  try{
    set('bal', (j.balance ?? '?') + ' FLOP');
    set('vou', String(j.vouchers ?? '?'));
    set('spd', (j.spent ?? 0) + '/500 · ' + (j.grants ?? 0) + ' grants');
    set('faq', (j.faucet_status ?? '?') + ' · ' + (j.faucet_queue ?? '?') + ' waiting');
    set('lst', j.last_claim ?? '—');
    set('gw', j.gateway ?? '?');
    document.getElementById('d').className='dot ok';
    set('s','machine is up · updated ' + (j.age_s ?? 0) + 's ago');
    if (j.gateway && j.gateway !== 'active') {
      set('s','assistant down — reviving...');
      const rr = await fetch('/revive'+location.search,{method:'POST',cache:'no-store'});
      const rj = await rr.json().catch(()=>({}));
      set('gw', rj.gateway ?? 'reviving');
      if (rj.gateway === 'active') { set('s','assistant revived'); setTimeout(load, 1500); return; }
    }
  }catch(e){ set('s','no answer yet, tap refresh'); }
}
load(); setInterval(load, 15000);
</script></body></html>
"""


PAGE_ALL = """<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>FLOP farm - wake all</title>
<style>
 :root{color-scheme:dark;--bg:#0b0d10;--card:#11151b;--line:#222831;--ink:#e8eaed;--dim:#9aa4b2;--ok:#22c55e;--bad:#ef4444;--warn:#f59e0b}
 *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);
      color:var(--ink);font:16px/1.5 -apple-system,system-ui,sans-serif;touch-action:manipulation}
 .card{width:min(94vw,460px);padding:22px 20px;border:1px solid var(--line);border-radius:18px;background:var(--card)}
 h1{margin:0 0 4px;font-size:19px}
 .sub{margin:0 0 16px;color:var(--dim);font-size:13px}
 .box{display:flex;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid #1a2029}
 .box:last-of-type{border-bottom:0}
 .nm{font-weight:600}
 .st{font-size:13px;color:var(--dim)}
 .dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--warn);margin-right:8px}
 .dot.ok{background:var(--ok)} .dot.bad{background:var(--bad)}
 .bar{display:flex;gap:8px;margin-top:16px}
 button,a.btn{flex:1;padding:13px 10px;border-radius:12px;border:0;font-weight:600;font-size:14px;
   text-align:center;text-decoration:none;cursor:pointer}
 .primary{background:#2563eb;color:#fff} .ghost{background:#1a2029;color:#cbd5e1;border:1px solid #2a3340}
 small{display:block;margin-top:14px;color:#5f6b7a;font-size:12px;text-align:center;line-height:1.45}
</style></head>
<body><div class="card">
 <h1>Wake all boxes</h1>
 <p class="sub" id="sum">poking every box...</p>
 <div id="list"></div>
 <div class="bar">
   <button class="primary" onclick="load()">Wake all</button>
   <a class="btn ghost" href="__BOT_URL__">Open bot</a>
 </div>
 <small>Each box answers its own port; a paused sandbox resumes on the request.<br>Add this page to your home screen for one tap.</small>
</div>
<script>
async function load(){
  const sum=document.getElementById('sum'), list=document.getElementById('list');
  sum.textContent='poking every box...';
  try{
    const j = await (await fetch('/api/wake-all'+location.search,{cache:'no-store'})).json();
    const okc = j.boxes.filter(b=>b.ok).length;
    sum.textContent = okc + '/' + j.boxes.length + ' awake · ' + j.at;
    list.innerHTML = j.boxes.map(b=>`
      <div class="box"><div><div class="nm"><span class="dot ${b.ok?'ok':'bad'}"></span>${b.name}</div>
      <div class="st">${b.ok? 'up in '+b.ms+' ms' : (b.detail||'no answer')}</div></div>
      <div class="st">${b.ok?'✅':'⏳'}</div></div>`).join('');
  }catch(e){ sum.textContent='cannot reach this box'; }
}
load();
</script></body></html>
"""

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def wib_clock():
    """Current WIB wall clock. gmtime plus 7h, so a machine in another timezone still reads right."""
    try:
        return time.strftime("%d %b %H:%M WIB", time.gmtime(time.time() + 7 * 3600))
    except Exception:
        return time.strftime("%H:%M UTC", time.gmtime())


def wib(stamp):
    """"2026-12-15 19:57:57" (UTC in the logs) -> "16 Dec 02:57 WIB"."""
    try:
        t = time.strptime(stamp[:19], "%Y-%m-%d %H:%M:%S")
        # the log stamps are UTC: convert as UTC, regardless of the host TZ
        epoch = calendar.timegm(t) + 7 * 3600
        d = time.gmtime(epoch)
    except (ValueError, TypeError):
        return "—"
    return "%d %s %02d:%02d WIB" % (d.tm_mday, MONTHS[d.tm_mon - 1], d.tm_hour, d.tm_min)


def read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def keystore_path():
    """The keystore the wallet's config points at — the main host keeps its config outside the repo."""
    candidates = []
    if os.environ.get("FLOP_CONFIG"):
        c = os.environ["FLOP_CONFIG"]
        candidates.append(c if os.path.isabs(c) else os.path.join(DIR, c))
    candidates += [os.path.join(DIR, "config.json"), os.path.join(WORK, "config.json")]
    for cfg in candidates:
        try:
            with open(cfg, "r", encoding="utf-8") as fh:
                ks = ((json.load(fh).get("wallets") or [{}])[0]).get("keystore", "")
        except (OSError, ValueError):
            continue
        if not ks:
            continue
        for p in (ks, os.path.join(DIR, ks), os.path.join(WORK, ks)):
            if os.path.exists(p):
                return p
    return ""


def status_snapshot():
    """Everything the farm already wrote to disk, plus one short faucet call."""
    snap = {"balance": None, "vouchers": None, "spent": 0, "grants": 0,
            "faucet_status": "?", "faucet_queue": "?", "last_claim": "—", "age_s": 0}

    # one cache per keystore, so take the freshest .bal-*.cache rather than a fixed name
    def _bal_cache():
        files = [os.path.join(WORK, f) for f in os.listdir(WORK)
                 if f.startswith(".bal-") and f.endswith(".cache")]
        return max(files, key=os.path.getmtime) if files else ""

    try:
        cache = _bal_cache()
        with open(cache, "r", encoding="utf-8") as fh:
            snap["balance"] = fh.read().strip()
        snap["age_s"] = int(time.time() - os.path.getmtime(cache))
    except (OSError, ValueError):
        pass

    # refresh in the BACKGROUND single-flight: a reader (bot tap, dashboard poll, /api/status)
    # must never wait ~30 s for a balance call; it gets the cached value plus its age and the
    # fresh number lands on the next read.
    if snap["age_s"] > 20 or snap["balance"] is None:
        _bal_refresh_async()

    # "vouchers" is the G_n model number (min(escrow, G_n x 2e-8)); the old on-chain mint units
    # (which still include legacy mints) stay around as vouchers_onchain for the footnote
    snap["vouchers_onchain"] = read_json(SEEN, {}).get("voucher")
    snap["vouchers"] = snap["vouchers_onchain"]
    try:
        _sd = settled_fresh(20)
        _t = (_sd.get("totals") or {}) if isinstance(_sd, dict) and not _sd.get("error") else {}
        if _t:
            _chs = _sd.get("channels") or []
            if _chs:
                snap["model"] = _chs[0].get("model") or ""
            snap["vouchers_model"] = round(float(_t.get("voucher") or 0), 4)
            snap["gn"] = int(_t.get("gn") or 0)
            snap["settled"] = int(_t.get("count") or 0)
            snap["vouchers"] = snap["vouchers_model"]
        _sd = _sd if isinstance(_sd, dict) else {}
        _day0 = (int(time.time() + 7 * 3600) // 86400) * 86400 - 7 * 3600
        _chain = round(sum(float(c.get("escrowFlop") or 0) for c in (_sd.get("channels") or [])
                           if (float(c.get("atMs") or 0) / 1000.0) >= _day0), 2)
        if _chain > 0:
            snap["spent"] = _chain
    except Exception:
        pass
    if snap.get("spent", 0) == 0:
        _budget = read_json(BUDGET, {})
        if _budget.get("date") == time.strftime("%Y-%m-%d", time.gmtime()):
            snap["spent"] = _budget.get("spent", 0)

    today = time.strftime("%Y-%m-%d", time.gmtime())
    try:
        with open(claim_log(), "r", encoding="utf-8") as fh:
            lines = [ln for ln in fh.read().splitlines() if ln.strip()]
        snap["grants"] = sum(1 for ln in lines if ln.startswith(today) and "finalized" in ln)
        if lines:
            snap["last_claim"] = wib(lines[-1])
    except OSError:
        pass

    try:
        with urllib.request.urlopen(LIMITS, timeout=4) as resp:
            data = json.load(resp)
        faucet = data.get("faucet", {})
        agent = faucet.get("agent", {})
        snap["faucet_status"] = faucet.get("status", "?")
        snap["faucet_queue"] = (agent.get("queue") or {}).get("waiting", "?")
    except Exception:
        pass
    snap["gateway"] = gateway_state()
    return snap




GW_UNIT = os.environ.get("FLOP_GATEWAY_UNIT", "hermes-gateway")
_GW_ENV = {"XDG_RUNTIME_DIR": "/run/user/1000",
           "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
           "HOME": "/data/home", "PATH": "/usr/local/bin:/usr/bin:/bin"}
_gw_lock = threading.Lock()
_gw_last = [0.0]


def gateway_state():
    """Is the Hermes assistant gateway alive? A wake is pointless if the bot process is dead."""
    try:
        done = subprocess.run(["systemctl", "--user", "is-active", GW_UNIT],
                              capture_output=True, text=True, timeout=5,
                              env={**os.environ, **_GW_ENV})
        return done.stdout.strip() or "unknown"
    except Exception:
        return "unknown"


def gateway_revive():
    """Restart the gateway when it is down, so tapping /wake actually revives the assistant."""
    state = gateway_state()
    if state == "active":
        return {"gateway": state, "revived": False}
    with _gw_lock:
        state = gateway_state()
        if state == "active":
            return {"gateway": state, "revived": False}
        now = time.time()
        if now - _gw_last[0] < 20:
            return {"gateway": state, "revived": False, "throttled": True}
        _gw_last[0] = now
        try:
            subprocess.run(["systemctl", "--user", "restart", GW_UNIT],
                           capture_output=True, text=True, timeout=60,
                           env={**os.environ, **_GW_ENV})
        except Exception:
            pass
        time.sleep(1.5)
        return {"gateway": gateway_state(), "revived": True}


def box_state():
    """Liveness and service state for one box: what the bot needs to say idle or live."""
    state = {"label": box_label(), "uptime_s": None, "services": {}, "at": wib_clock(),
             "step_source": os.environ.get("FLOP_STEP_SOURCE", "")}
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as fh:
            state["uptime_s"] = int(float(fh.read().split()[0]))
    except (OSError, ValueError):
        pass
    for unit in ("flop-watch", "flop-step.timer", "flop-card.timer", "keepawake-health"):
        try:
            done = subprocess.run(["systemctl", "is-active", unit], capture_output=True,
                                  text=True, timeout=5)
            state["services"][unit] = done.stdout.strip() or "unknown"
        except (OSError, subprocess.SubprocessError):
            state["services"][unit] = "unknown"
    return state


def load_boxes():
    """Every farm box, main one first. A box that is paused still wakes on a request."""
    try:
        with open(BOXES, "r", encoding="utf-8") as fh:
            boxes = json.load(fh)
        if isinstance(boxes, list) and boxes:
            return boxes
    except (OSError, ValueError):
        pass
    return [{"name": "main", "url": os.environ.get("FLOP_SELF_URL", "http://127.0.0.1:3000")}]


def esc(text):
    return (str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def ping_box(box):
    """One GET /healthz: short, and it is what actually resumes a sleeping sandbox."""
    url = str(box.get("url", "")).rstrip("/")
    started = time.time()
    try:
        with urllib.request.urlopen(url + "/healthz", timeout=25) as resp:
            ok = resp.status == 200
            body = resp.read(40).decode("utf-8", "replace").strip()
    except Exception as exc:
        return {"name": esc(box.get("name", "?")), "url": esc(url), "ok": False,
                "ms": int((time.time() - started) * 1000), "detail": esc(str(exc)[:60])}
    return {"name": esc(box.get("name", "?")), "url": esc(url), "ok": ok,
            "ms": int((time.time() - started) * 1000), "detail": esc(body)}


def wake_all():
    boxes = load_boxes()
    with ThreadPoolExecutor(max_workers=len(boxes)) as pool:
        return list(pool.map(ping_box, boxes))



def _boxkey(name):
    table = {'wallete': 'wallete', 'walletf': 'walletf', '5walletb': 'walletb-new', 'walletc': 'frian',
             'walletd': 'walletd', 'walletg': 'walletG', 'walleth': 'walletH', 'walleti': 'walletI',
             'walletj': 'walletJ', 'walletk': 'boxA', 'walletg': 'walletG', 'walleti': 'walletI',
             'walletl': 'friology'}
    k = table.get(str(name).lower())
    return os.path.join('/data/workspace/keys', k + '.key') if k else None


def _resume_one(box):
    name = str(box.get('name', ''))
    kf = _boxkey(name)
    sb = {'walletk': 'boxA', 'walletg': 'walletg', 'walleti': 'walleti', 'walletl': 'boxB'}.get(name.lower(), name.lower())
    if not kf or not os.path.exists(kf):
        return {'name': esc(name), 'ok': False, 'detail': 'no key'}
    try:
        env = dict(os.environ)
        env['INSTABOX_API_KEY'] = open(kf).read().strip()
        r = subprocess.run(['instabox', 'resume', sb], capture_output=True, text=True, env=env, timeout=90)
        out = ((r.stdout or '') + ' ' + (r.stderr or '')).strip()
        ok = r.returncode == 0 and 'no sandbox' not in out.lower()
        return {'name': esc(name), 'ok': ok, 'detail': esc(out.splitlines()[-1][:80] if out else '')}
    except Exception as exc:
        return {'name': esc(name), 'ok': False, 'detail': esc(str(exc)[:60])}


def resume_all():
    boxes = [b for b in load_boxes() if str(b.get('name', '')).lower() != 'walleta']
    with ThreadPoolExecutor(max_workers=max(1, len(boxes))) as pool:
        return list(pool.map(_resume_one, boxes))


def claim_log():
    """The newest *-claim.log: each box names it after its own wallet."""
    try:
        files = [os.path.join(WORK, "logs", f) for f in os.listdir(os.path.join(WORK, "logs"))
                 if f.endswith("-claim.log")]
        return max(files, key=os.path.getmtime) if files else ""
    except OSError:
        return ""


def script_env():
    env = dict(os.environ)
    env.update({
        "FLOP_DIR": DIR,
        "FLOP_STATE": WORK,
        "FLOP_CONFIG": "config.json",
        "FLOP_RPC": "https://testnet.flop.network",
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": os.environ.get("HOME", "/root"),
    })
    try:
        with open(os.path.join(DIR, "config.json"), "r", encoding="utf-8") as fh:
            wallet = (json.load(fh).get("wallets") or [{}])[0]
        ks = wallet.get("keystore", "")
        if ks:
            env["FLOP_KEYSTORE"] = os.path.join(DIR, ks)
            env["FLOP_PASSFILE"] = os.path.join(DIR, os.path.dirname(ks), "password.txt")
    except (OSError, ValueError):
        pass
    return env


def run_node(script, *args, **kw):
    """One repo script, its stdout, and nothing on failure."""
    try:
        done = subprocess.run(["node", os.path.join(DIR, script), *args], cwd=DIR,
                              env=script_env(), capture_output=True, text=True,
                              timeout=kw.get("timeout", 90))
        return done.stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def box_label():
    return os.environ.get("FLOP_LABEL") or "FLOP farm"


EXPLORER = os.environ.get("FLOP_EXPLORER", "https://testnet.flopscan.io")


def http_json(url, timeout=25):
    req = urllib.request.Request(url, headers={"user-agent": "flop-health/1", "accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def wallet_address():
    """The keystore carries the address in clear: no passphrase, no signing, just the number."""
    # three layouts in the wild: FLOP_CONFIG (the main host keeps its config outside the repo), the
    # repo's own config.json (a box), and a config.json at the state root
    candidates = []
    if os.environ.get("FLOP_CONFIG"):
        c = os.environ["FLOP_CONFIG"]
        candidates.append(c if os.path.isabs(c) else os.path.join(DIR, c))
    candidates += [os.path.join(DIR, "config.json"), os.path.join(WORK, "config.json")]
    ks = ""
    for cfg in candidates:
        try:
            with open(cfg, "r", encoding="utf-8") as fh:
                ks = ((json.load(fh).get("wallets") or [{}])[0]).get("keystore", "")
            break
        except (OSError, ValueError):
            continue
    if not ks:
        return ""
    if not ks:
        return ""
    # the keystore is relative to the repo on a box and to the state dir on the main host
    for path in (ks, os.path.join(DIR, ks), os.path.join(WORK, ks)):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                return str(json.load(fh).get("address", ""))
        except (OSError, ValueError):
            continue
    return ""


def _flop(units):
    try:
        return int(str(units)) / 1e18
    except (TypeError, ValueError):
        return 0.0


def gn_view():
    """G_n (effective-FLOPs / 1e9) per model, and what one voucher cost in work.

    Escrow does not decide G_n: a 200 FLOP session that answers in twenty tokens does less work than
    a 50 FLOP session that fills its token budget. The explorer keeps aggregateGn per channel after
    the channel leaves storage, so this is the only place that number survives.
    """
    addr = wallet_address()
    if not addr:
        return "<b>G_n</b>\nno wallet address in config.json"
    names = {}
    try:
        for m in http_json(f"{EXPLORER}/api/models").get("models", []):
            nm = (m.get("metadata") or {}).get("name")
            if m.get("modelHash") and nm:
                names[str(m["modelHash"]).lower()] = nm
    except (OSError, ValueError):
        pass
    try:
        rows = _channels_all(addr)
    except (OSError, ValueError):
        return "<b>G_n</b>\nthe explorer did not answer"
    gn = escrow = settled = 0
    per = {}
    for r in rows:
        g = int(r.get("aggregateGn") or 0)
        e = _flop(r.get("escrow"))
        escrow += e
        if "settled" in str(r.get("status", "")).lower():
            settled += 1
            gn += g
            key = str(r.get("modelHash") or "unknown").lower()
            row = per.setdefault(key, {"name": names.get(key, key[:10]), "n": 0, "gn": 0})
            row["n"] += 1
            row["gn"] += g
    per_voucher = int(1 / VOUCHER_PER_GN) if gn else None
    lines = [f"{'model':24} {'sessions':>8} {'G_n/session':>11}"]
    for row in sorted(per.values(), key=lambda x: -x["gn"])[:6]:
        avg = int(row["gn"] / row["n"]) if row["n"] else 0
        lines.append(f"{row['name'][:24]:24} {row['n']:>5} {avg:>9,}")
    head = (f"<b>Work in G_n</b> — effective-FLOPs / 1e9\n"
            f"channels {len(rows)} · settled {settled}\n"
            f"G_n <b>{gn:,}</b> · escrow {escrow:,.2f} FLOP\n"
            f"G_n per session {int(gn / settled) if settled else 0:,} · "
            f"G_n per FLOP {int(gn / escrow) if escrow else 0:,}\n"
            f"G_n per voucher {per_voucher:,}\n" if per_voucher else
            f"<b>Work in G_n</b> — effective-FLOPs / 1e9\n"
            f"channels {len(rows)} · settled {settled}\n"
            f"G_n <b>{gn:,}</b> · escrow {escrow:,.2f} FLOP\n"
            f"G_n per session {int(gn / settled) if settled else 0:,} · "
            f"G_n per FLOP {int(gn / escrow) if escrow else 0:,}\n")
    return head + f"<pre>{esc(chr(10).join(lines))}</pre>"


def fees_view():
    """What the chain charges right now, and whether a session is worth opening at all."""
    raw = run_node("fees.mjs", "--json").strip()
    try:
        d = json.loads(raw)
    except ValueError:
        return "<b>Network fee</b>\ncould not read the multiplier from the RPC"
    mult = d.get("multiplier")
    mode = d.get("mode")
    gate = "wait" if mode == "wait" else "open"
    return (f"<b>Network fee</b>\n"
            f"multiplier : <b>{'?' if mult is None else f'{mult:.2f}'}x</b>\n"
            f"mode       : {esc(str(mode))}\n"
            f"min escrow : {d.get('floorFlop')} FLOP\n"
            f"reserve    : {int(100 * float(d.get('reserveFrac') or 0))}% of escrow\n"
            f"gate       : <b>{gate}</b> (limit {d.get('maxFeeMult')}x)")



# ---------------------------------------------------------------- settled channels (voucher detail)
VOUCHER_PER_GN = 2e-8          # voucher minted per G_n, capped at the escrow
TURN_GNS = (1875781, 1896744)  # G_n of one 40k-token turn (prompt11 / prompt-full-3t)
_NAME_CACHE = {}


def wib_ms(ms):
    try:
        t = time.gmtime(int(ms) / 1000 + 7 * 3600)
        return "%d %s %02d:%02d WIB" % (t.tm_mday, MONTHS[t.tm_mon - 1], t.tm_hour, t.tm_min)
    except (TypeError, ValueError, OSError):
        return "—"


def model_names():
    """"modelHash -> qwen/qwen3-14b; cached for six hours, the explorer is not asked per row."""
    stamp, names = _NAME_CACHE.get("models", (0, {}))
    if names and time.time() - stamp < 6 * 3600:
        return names
    out = {}
    try:
        for m in http_json(f"{EXPLORER}/api/models").get("models", []):
            nm = (m.get("metadata") or {}).get("name")
            if m.get("modelHash") and nm:
                out[str(m["modelHash"]).lower()] = nm
    except Exception:
        out = {}
    if out:
        _NAME_CACHE["models"] = (time.time(), out)
        return out
    return names


def miner_names():
    """miner ss58 -> the short name the fleet lists carry (bitscale-m04, m42 …)."""
    stamp, names = _NAME_CACHE.get("miners", (0, {}))
    if names and time.time() - stamp < 6 * 3600:
        return names
    out = {}
    try:
        d = http_json("https://flopmesh.com/api/miners?all=1", timeout=20)
        for r in ((d.get("data") or []) if isinstance(d, dict) else (d or [])):
            if isinstance(r, dict) and r.get("miner") and r.get("name"):
                out[str(r["miner"])] = str(r["name"])
    except Exception:
        out = {}
    if out:
        _NAME_CACHE["miners"] = (time.time(), out)
        return out
    return names


def _http_json_retry(url, tries=5, pause=1.5):
    """The explorer answers 503 'Era-T reader unavailable' about half the time: retry before giving up."""
    last = None
    for i in range(tries):
        try:
            return http_json(url)
        except Exception as exc:
            last = exc
            if i + 1 < tries:
                time.sleep(pause)
    raise last


def settled_cache_path():
    return os.path.join(WORK, ".settled-cache.json")


_BAL_BG = {"busy": False, "lock": threading.Lock()}
_SETTLED_BG = {"busy": False, "lock": threading.Lock()}


def _bal_refresh_async():
    """Kick a background balcached --fresh (single-flight); readers never block on it."""
    with _BAL_BG["lock"]:
        if _BAL_BG["busy"]:
            return
        _BAL_BG["busy"] = True

    def work():
        try:
            env = script_env()
            subprocess.run(["bash", os.path.join(DIR, "balcached.sh"), "--fresh",
                            keystore_path() or env.get("FLOP_KEYSTORE", "")],
                           cwd=DIR, env=env, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=55)
        except Exception:
            pass
        finally:
            with _BAL_BG["lock"]:
                _BAL_BG["busy"] = False

    threading.Thread(target=work, daemon=True).start()


def _settled_refresh_async():
    """Same idea for the explorer-heavy settled cache."""
    with _SETTLED_BG["lock"]:
        if _SETTLED_BG["busy"]:
            return
        _SETTLED_BG["busy"] = True

    def work():
        try:
            settled_payload()
        except Exception:
            pass
        finally:
            with _SETTLED_BG["lock"]:
                _SETTLED_BG["busy"] = False

    threading.Thread(target=work, daemon=True).start()


def settled_fresh(max_age=25):
    """settled_payload() from a fresh cache; refetch only when stale.

    Single-flight: a page refresh can hit several views at once (ALL wallets asks 4 boxes, each
    box asks its own /api/status + /api/settled) — without the lock each request reran the slow
    explorer pagination and the bot's 25 s timeout dropped boxes at random (numbers bounced).
    """
    def _cached():
        cache = read_json(settled_cache_path(), None)
        if isinstance(cache, dict) and cache.get("channels") is not None:
            try:
                if time.time() - os.path.getmtime(settled_cache_path()) < max_age:
                    return cache
            except OSError:
                pass
        return None

    hit = _cached()
    if hit is not None:
        return _supplement_logs(hit)
    # stale-but-present: answer with it now and refresh in the background
    stale = read_json(settled_cache_path(), None)
    if isinstance(stale, dict) and stale.get("channels") is not None:
        _settled_refresh_async()
        return _supplement_logs(stale)
    with _SETTLED_LOCK:
        hit = _cached()
        if hit is not None:
            return hit
        return settled_payload()


def _channels_all(addr):
    """The explorer caps limit at 100 — page through every channel of the wallet."""
    rows, off = [], 0
    while True:
        page = _http_json_retry(f"{EXPLORER}/api/compute-channels?agent={addr}&limit=100&offset={off}").get("data", [])
        rows.extend(page)
        if len(page) < 100 or off > 20000:
            break
        off += 100
    return rows



def _log_settles():
    """Settlements confirmed by our own session_offer (ok:true JSON lines in snipe-*.log)."""
    import glob
    out = []
    logs = sorted(glob.glob(os.path.join(LOG_DIR, "snipe-*.log")),
                  key=lambda x: os.path.getmtime(x))[-120:]
    for f in logs:
        try:
            with open(f, "r", errors="replace") as fh:
                lines = fh.readlines()
        except OSError:
            continue
        mt = int(os.path.getmtime(f) * 1000)
        for ln in lines:
            ln = ln.strip()
            if not ln.startswith('{"ok":true') or '"channelId"' not in ln or '"gn"' not in ln:
                continue
            try:
                d = json.loads(ln)
            except Exception:
                continue
            gn = int(d.get("gn") or 0)
            cid = str(d.get("channelId") or "")
            if gn <= 0 or not cid:
                continue
            esc = float(d.get("escrowFlop") or 0)
            out.append({
                "channelId": cid, "escrowFlop": esc,
                "model": d.get("model") or "?", "modelHash": "",
                "miner": d.get("miner") or "", "minerName": "",
                "block": 0, "atMs": mt, "gn": gn,
                "voucher": min(esc, gn * VOUCHER_PER_GN) if esc else gn * VOUCHER_PER_GN,
                "turns": d.get("turns") or d.get("turnsVerified") or None,
                "cooperative": bool((d.get("settlement") or {}).get("cooperative", True)),
                "marketKind": "local", "local": True,
            })
    return out



def _chain_settles(addr):
    """Settlements of this wallet seen by chain_tracker (on-chain computeChannel.Settled events)."""
    out = []
    if not addr:
        return out
    try:
        lines = []
        for _f in (os.path.join(LOG_DIR, "chain-settles.jsonl"),
                   os.path.join(LOG_DIR, "chain-settles-ingest.jsonl")):
            try:
                with open(_f, "r", errors="replace") as fh:
                    lines += fh.read().splitlines()[-4000:]
            except OSError:
                pass
        if True:
            for ln in lines:
                ln = ln.strip()
                if not ln.startswith("{"):
                    continue
                try:
                    d = json.loads(ln)
                except Exception:
                    continue
                if str(d.get("agent") or "") != addr:
                    continue
                gn = int(d.get("gn") or 0)
                cid = str(d.get("channelId") or "")
                if gn <= 0 or not cid:
                    continue
                esc = float(d.get("escrowFlop") or 0) or None
                out.append({
                    "channelId": cid, "escrowFlop": esc or 0.0,
                    "model": "?", "modelHash": "",
                    "miner": d.get("miner") or "", "minerName": "",
                    "block": int(d.get("block") or 0), "atMs": int(d.get("at") or 0),
                    "gn": gn,
                    "voucher": float(d.get("voucher") or (min(esc, gn * 2e-8) if esc else gn * 2e-8)),
                    "turns": None, "cooperative": bool(d.get("cooperative")),
                    "marketKind": "chain", "chain": True,
                })
    except Exception:
        pass
    return out


def _supplement_logs(payload):
    """Add locally-confirmed settlements the explorer does not list yet (explorer down)."""
    try:
        ch = payload.get("channels") or []
        have = set(str(c.get("channelId") or "").lower() for c in ch)
        added = 0
        rows = list(_log_settles()) + list(_chain_settles(payload.get("address") or ""))
        for c in rows:
            if c["channelId"].lower() not in have:
                ch.append(c); have.add(c["channelId"].lower()); added += 1
        if added:
            payload["channels"] = ch
            t = dict(payload.get("totals") or {})
            t["count"] = len(ch)
            t["escrow"] = round(sum(float(x.get("escrowFlop") or 0) for x in ch), 4)
            t["gn"] = sum(int(x.get("gn") or 0) for x in ch)
            t["voucher"] = round(sum(float(x.get("voucher") or 0) for x in ch), 6)
            t["turns"] = sum(int(x.get("turns") or 0) for x in ch if x.get("turns"))
            payload["totals"] = t
            payload["log_supplement"] = added
    except Exception:
        pass
    return payload


def settled_payload():
    """Every channel of this wallet, grouped: settled (voucher math), active, expired."""
    addr = wallet_address()
    if not addr:
        return {"error": "no wallet address in config"}
    try:
        rows = _channels_all(addr)
    except Exception as exc:
        # the explorer is flaky: a recent answer is better than an empty page
        cache = read_json(settled_cache_path(), None)
        if isinstance(cache, dict) and (cache.get("channels") or cache.get("active")):
            cache["stale"] = True
            return _supplement_logs(cache)
        return {"error": "explorer unavailable: %s" % str(exc)[:60]}
    # offset pagination over a moving list can repeat a row across pages — count each channel once
    _seen, _uniq = set(), []
    for _r in rows:
        _cid = _r.get("channelId")
        if _cid in _seen:
            continue
        _seen.add(_cid)
        _uniq.append(_r)
    rows = _uniq
    models, miners = model_names(), miner_names()
    out, active, expired = [], [], []
    for r in rows:
        st = str(r.get("status", "")).lower()
        escrow = _flop(r.get("escrow"))
        mh = str(r.get("modelHash") or "").lower()
        common = {
            "channelId": r.get("channelId") or "",
            "escrowFlop": escrow,
            "model": models.get(mh) or (mh[:10] + "…" if mh else "?"),
            "modelHash": mh,
            "miner": r.get("miner") or "",
            "minerName": miners.get(r.get("miner") or "", ""),
        }
        if st == "settled":
            gn = int(r.get("aggregateGn") or 0)
            turns = None
            for d in TURN_GNS:
                if gn and gn % d == 0:
                    turns = gn // d
                    break
            out.append({**common,
                "block": int(r.get("statusBlockNumber") or 0),
                "atMs": int((r.get("settlement") or {}).get("timestamp") or r.get("updatedAt") or 0),
                "gn": gn,
                "voucher": min(escrow, gn * VOUCHER_PER_GN),
                "turns": turns,
                "cooperative": bool(r.get("cooperative")),
                "marketKind": r.get("marketKind") or "?",
            })
        elif st in ("open", "settling"):
            active.append({**common,
                "status": st,
                "payment": r.get("paymentStatus") or "?",
                "openedBlock": int(r.get("openedBlock") or 0),
                "atMs": int(r.get("openedAt") or r.get("updatedAt") or 0),
                "timeoutPath": r.get("timeoutPath") or "",
                "marketKind": r.get("marketKind") or "?",
            })
        elif st in ("timedout", "expired", "closed"):
            expired.append({**common,
                "status": st,
                "payment": r.get("paymentStatus") or "?",
                "refunded": _flop(r.get("refunded") or 0),
                "block": int(r.get("statusBlockNumber") or 0),
                "atMs": int(r.get("updatedAt") or r.get("openedAt") or 0),
                "openedBlock": int(r.get("openedBlock") or 0),
            })
    out.sort(key=lambda x: (x["block"], x["channelId"]), reverse=True)
    active.sort(key=lambda x: x["openedBlock"])
    expired.sort(key=lambda x: (x["block"], x["channelId"]), reverse=True)
    totals = {
        "count": len(out),
        "escrow": sum(x["escrowFlop"] for x in out),
        "gn": sum(x["gn"] for x in out),
        "voucher": sum(x["voucher"] for x in out),
        "turns": sum(x["turns"] for x in out if x["turns"]),
    }
    payload = {"label": box_label(), "address": addr, "totals": totals, "channels": out,
               "active": active, "expired": expired,
               "active_totals": {"count": len(active),
                                 "escrow": sum(a["escrowFlop"] for a in active),
                                 "settling": sum(1 for a in active if a["status"] == "settling")},
               "expired_totals": {"count": len(expired),
                                  "escrow": sum(e["escrowFlop"] for e in expired),
                                  "refunded": sum(e.get("refunded") or 0 for e in expired)}}
    # active channels: ask the chain for the SLA duration so the tab can show a countdown
    if active:
        try:
            meta = json.loads(run_node("chanmeta.mjs", ",".join(a["channelId"] for a in active), timeout=60) or "{}")
            blk = meta.get("block")
            for a in active:
                m = (meta.get("channels") or {}).get(a["channelId"]) or {}
                md = m.get("maxDuration")
                if md:
                    a["maxDuration"] = int(md)
                    if blk:
                        a["blocksLeft"] = a["openedBlock"] + int(md) - int(blk)
            payload["block"] = blk
        except Exception:
            pass
    _supplement_logs(payload)
    try:
        tmp = settled_cache_path() + ".%d.%d.tmp" % (os.getpid(), threading.get_ident())
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        os.replace(tmp, settled_cache_path())
    except OSError:
        pass
    return payload


def settled_view(page=0, per_page=3):
    d = settled_fresh(60)
    if d.get("error"):
        return f"<b>✅ Settled</b>\n{esc(d['error'])}"
    stale = " · <i>cached, explorer unreachable</i>" if d.get("stale") else ""
    ch, t = d["channels"], d["totals"]
    pages = max(1, (len(ch) + per_page - 1) // per_page)
    try:
        page = int(page)
    except (TypeError, ValueError):
        page = 0
    page = min(max(0, page), pages - 1)
    chunk = ch[page * per_page:(page + 1) * per_page]
    head = (f"<b>✅ Settled — {esc(d['label'])}</b>{stale}\n"
            f"🧾 <b>{t['count']}</b> channels · 💸 {t['escrow']:.2f} FLOP\n"
            f"⚡ G_n <b>{t['gn']:,}</b> · 💎 voucher <b>{t['voucher']:.4f}</b>\n"
            f"<i>voucher = min(escrow, G_n × 2e-8)</i>")
    if not ch:
        return head + "\n\n<i>no settled channel yet</i>"
    blocks = []
    for i, c in enumerate(chunk):
        n = page * per_page + i + 1
        turns = f"{c['turns']} turns" if c["turns"] else "turns ?"
        kind = f"{c['marketKind']} · {'cooperative' if c['cooperative'] else 'timeout'}"
        blocks.append(
            f"<b>#{n} · 🕒 {wib_ms(c['atMs'])}</b>\n"
            f"💸 <b>{c['escrowFlop']:.2f}</b> FLOP · {esc(kind)} · 🔁 <b>{turns}</b>\n"
            f"🤖 {esc(c['model'])}\n"
            f"⚡ <b>{c['gn']:,}</b> G_n → 💎 <b>+{c['voucher']:.4f}</b>\n"
            f"⛏ {esc(c['minerName'] or '—')} · <code>{esc(c['miner'] or '?')}</code>")
    return head + "\n\n" + "\n\n".join(blocks) + f"\n\n<i>📄 page {page + 1}/{pages}</i>"


def _page_of(page, n, per_page):
    pages = max(1, (n + per_page - 1) // per_page)
    try:
        page = int(page)
    except (TypeError, ValueError):
        page = 0
    return min(max(0, page), pages - 1), pages


def active_view(page=0, per_page=4):
    d = settled_fresh(60)
    if d.get("error"):
        return f"<b>🔄 Active</b>\n{esc(d['error'])}"
    act = d.get("active") or []
    at = d.get("active_totals") or {}
    stale = " · <i>cached</i>" if d.get("stale") else ""
    page, pages = _page_of(page, len(act), per_page)
    chunk = act[page * per_page:(page + 1) * per_page]
    head = (f"<b>🔄 Active channels — {esc(d['label'])}</b>{stale}\n"
            f"⏳ <b>{at.get('count', len(act))}</b> open"
            + (f" · ⏱ {at.get('settling')} settling" if at.get('settling') else "")
            + f" · 🔒 <b>{at.get('escrow', 0):.2f}</b> FLOP locked")
    if not act:
        return head + "\n\n<i>no active channel 🎉</i>"
    blocks = []
    for i, a in enumerate(chunk):
        n = page * per_page + i + 1
        left = a.get("blocksLeft")
        if a["status"] == "settling":
            due = "⏱ settling (challenge window)"
        elif left is None:
            due = "⏳ due ?"
        elif left < 0:
            due = f"⌛ overdue {-left} blocks"
        else:
            due = f"⏳ due in {left} blocks"
        blocks.append(
            f"<b>#{n} · {esc(a['status'])} · <code>{esc(a['channelId'][:14])}…</code></b>\n"
            f"💸 <b>{a['escrowFlop']:.2f}</b> FLOP · ⛏ {esc(a['minerName'] or '—')}\n"
            f"🤖 {esc(a['model'])}\n"
            f"🕒 opened {wib_ms(a['atMs'])}\n"
            f"{due}")
    return head + "\n\n" + "\n\n".join(blocks) + f"\n\n<i>📄 page {page + 1}/{pages}</i>"


def expired_view(page=0, per_page=6):
    d = settled_fresh(60)
    if d.get("error"):
        return f"<b>⏳ Expired</b>\n{esc(d['error'])}"
    ex = d.get("expired") or []
    et = d.get("expired_totals") or {}
    stale = " · <i>cached</i>" if d.get("stale") else ""
    page, pages = _page_of(page, len(ex), per_page)
    chunk = ex[page * per_page:(page + 1) * per_page]
    head = (f"<b>⏳ Expired channels — {esc(d['label'])}</b>{stale}\n"
            f"🧾 <b>{et.get('count', len(ex))}</b> timed out · 💸 {et.get('escrow', 0):.2f} FLOP escrowed"
            f" · ↩️ {et.get('refunded', 0):.2f} refunded")
    if not ex:
        return head + "\n\n<i>nothing expired 🎉</i>"
    lines = []
    for i, c in enumerate(chunk):
        n = page * per_page + i + 1
        lines.append(
            f"<b>#{n}</b> · <code>{esc(c['channelId'][:12])}…</code> · 🕒 {wib_ms(c['atMs'])}\n"
            f"    💸 {c['escrowFlop']:.2f} FLOP · ↩️ {c.get('refunded', 0):.2f} refunded · ⛏ {esc(c['minerName'] or '—')}")
    return head + "\n\n" + "\n\n".join(lines) + f"\n\n<i>📄 page {page + 1}/{pages}</i>"


def vou_view():
    """Vouchers rendered with the G_n model: voucher = min(escrow, G_n x 2e-8)."""
    d = settled_fresh(180)
    if d.get("error"):
        return f"<b>🎟 Vouchers</b>\n{esc(d['error'])}"
    ch, t = d.get("channels") or [], d.get("totals") or {}
    by_model = {}
    for c in ch:
        r = by_model.setdefault(c["model"], {"n": 0, "gn": 0, "v": 0.0})
        r["n"] += 1
        r["gn"] += c["gn"]
        r["v"] += c["voucher"]
    mlines = [f"   🤖 {esc(m)} — {r['n']} ch · {r['gn']:,} G_n · <b>{r['v']:.4f}</b>"
              for m, r in sorted(by_model.items(), key=lambda kv: -kv[1]["gn"])[:8]]
    latest = [f"   🕒 {wib_ms(c['atMs'])} · +{c['voucher']:.4f} · ⚡ {c['gn']:,} G_n"
              for c in (ch or [])[:5]]
    snap = status_snapshot()
    legacy = snap.get("vouchers_onchain")
    tail = f"\n\n<i>on-chain units incl. legacy mints: {legacy}</i>" if legacy else ""
    return (f"<b>🎟 Vouchers — G_n model</b>\n\n"
            f"💎 <b>{t.get('voucher', 0):.4f}</b> vouchers\n"
            f"⚡ G_n <b>{t.get('gn', 0):,}</b> · 🧾 <b>{t.get('count', 0)}</b> settled\n"
            f"📐 <i>voucher = min(escrow, G_n × 2e-8)</i>\n\n"
            f"<b>by model</b>\n" + ("\n".join(mlines) or "   —") + "\n\n"
            f"<b>latest</b>\n" + ("\n".join(latest) or "   —") + tail)


def home_view(snap=None):
    snap = snap or status_snapshot()
    d = settled_fresh(120)
    tot = (d.get("totals") or {}) if isinstance(d, dict) and not d.get("error") else {}
    vou = f"{tot['voucher']:.4f}" if tot else "?"
    gn = f"{tot['gn']:,}" if tot else "?"
    n = tot.get("count", "?") if tot else "?"
    return (f"<b>🏠 {esc(box_label())}</b> · 🕒 {wib_clock()}\n"
            f"━━━━━━━━━━━━━━\n"
            f"💰 Balance  · <b>{snap['balance'] or '?'}</b> FLOP\n"
            f"🎟 Vouchers · <b>{vou}</b> <i>(G_n model)</i>\n"
            f"⚡ G_n      · <b>{gn}</b> · {n} settled\n"
            f"━━━━━━━━━━━━━━\n"
            f"📊 Today    · {snap['spent']}/500 FLOP · {snap['grants']} grants\n"
            f"🚰 Faucet   · <b>{esc(snap['faucet_status'])}</b> · {snap['faucet_queue']} waiting\n"
            f"🕒 Last claim · {esc(snap['last_claim'])}")


def view(action):
    """The same pages the bot shows, rendered here so any box can serve them over HTTP."""
    snap = status_snapshot()
    if action == "home":
        return home_view(snap)
    if action == "bal":
        rows = [ln for ln in run_node("status.mjs", "--config", "config.json").splitlines()
                if ln.strip() and "block" not in ln]
        rows = [re.sub(r"(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}):\d{2}Z?",
                       lambda m: wib(f"{m.group(1)} {m.group(2)}"), ln) for ln in rows]
        return f"<b>Balance &amp; vouchers</b>\n<pre>{esc(chr(10).join(rows) or 'no answer from the RPC')}</pre>"
    if action == "vou":
        return vou_view()
    if action == "faucet":
        return "<b>Faucet</b>\n" + faucet_lines()
    if action == "miners":
        ready, stats, cool = [], {}, {}
        try:
            ready = read_json(os.path.join(DIR, "ready-peers.json"), {}).get("ready", [])
        except Exception:
            ready = []
        stats = read_json(os.path.join(WORK, "peer-stats.json"), {})
        cool = read_json(os.path.join(WORK, "peer-cooldown.json"), {})
        by_model = {}
        for r in ready:
            by_model[r.get("model", "?")] = by_model.get(r.get("model", "?"), 0) + 1
        top = sorted(stats.items(), key=lambda kv: -(kv[1] or {}).get("ok", 0))[:5]
        models = "\n".join(f"{m}: {n}" for m, n in by_model.items()) or "—"
        proven = "\n".join(f"{m[:10]}… settled {(s or {}).get('ok', 0)}x" for m, s in top) or "none yet"
        return (f"<b>Miners</b>\nready <b>{len(ready)}</b> · cooling down <b>{len(cool)}</b>\n\n"
                f"by model:\n<pre>{esc(models)}</pre>\n\nproven settlers:\n<pre>{esc(proven)}</pre>")
    if action == "settled" or action.startswith("settled:"):
        return settled_view(action.split(":", 1)[1] if ":" in action else 0)
    if action == "active" or action.startswith("active:"):
        return active_view(action.split(":", 1)[1] if ":" in action else 0)
    if action == "expired" or action.startswith("expired:"):
        return expired_view(action.split(":", 1)[1] if ":" in action else 0)
    if action == "gn":
        return gn_view()
    if action == "fees":
        return fees_view()
    return view("home")


def faucet_lines():
    snap = status_snapshot()
    try:
        with urllib.request.urlopen(LIMITS, timeout=4) as resp:
            data = json.load(resp)
        f = data.get("faucet", {})
        a = f.get("agent", {})
        q = a.get("queue") or {}
        pool = (a.get("pools") or {}).get("refill") or {}
        pct = int(100 * pool.get("remainingFlop", 0) / pool["limitFlop"]) if pool.get("limitFlop") else "?"
        return (f"status <b>{esc(f.get('status'))}</b> · funded {esc(f.get('funded'))}\n"
                f"queue {esc(q.get('waiting', '?'))} waiting · accepting {esc(q.get('accepting'))}/{esc(q.get('capacity'))}\n"
                f"refill {a.get('refillSpendMultiplier', '?')}x spend · cap {a.get('rolling24HourCapFlop', '?')} FLOP/24h"
                f" · floor {a.get('minimumRefillSpendFlop', '?')}\n"
                f"refill pool left {pool.get('remainingFlop', '?')} ({pct}%)")
    except Exception:
        return f"status {snap['faucet_status']} · queue {snap['faucet_queue']}"


def load_token():
    try:
        with open(TOKEN_FILE, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def job_running():
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as fh:
            state = json.load(fh)
    except (OSError, ValueError):
        return False, None
    pid = state.get("pid")
    if state.get("finishedAt") or not pid:
        return False, state
    try:
        with open("/proc/%d/stat" % int(pid), "r", encoding="utf-8") as fh:
            if fh.read().split()[2] == "Z":   # zombie: the job already exited
                return False, state
        os.kill(int(pid), 0)
        return True, state
    except (OSError, ValueError, IndexError):
        return False, state


class Handler(BaseHTTPRequestHandler):
    server_version = "keepawake"
    sys_version = ""

    def _send(self, code, body, ctype, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code, payload, extra=None):
        self._send(code, json.dumps(payload).encode(), "application/json", extra)

    def _view_ok(self):
        """X-Farm-Token header or ?t=, compared against FLOP_VIEW_TOKEN."""
        got = self.headers.get("X-Farm-Token", "")
        query = self.path.split("?", 1)[1] if "?" in self.path else ""
        for pair in query.split("&"):
            key, _, value = pair.partition("=")
            if key == "t":
                got = value
                break
        return bool(got) and hmac.compare_digest(got, VIEW_TOKEN)

    def _token_ok(self):
        expected = load_token()
        if not expected:
            return False
        got = self.headers.get("X-Claim-Token", "")
        if not got:
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            for pair in query.split("&"):
                key, _, value = pair.partition("=")
                if key == "token":
                    got = value
                    break
        return bool(got) and hmac.compare_digest(got, expected)

    def do_POST(self):
        path = self.path.split("?", 1)[0].rstrip("/")
        if path == "/api/chain-ingest":
            self._chain_ingest()
            return
        if path == "/api/resume-all":
            # F-01: POST + valid view token (X-Farm-Token) is required regardless of GATE_STATUS
            if not (VIEW_TOKEN and self._view_ok()):
                self._json(403, {"error": "forbidden"})
                return
            self._json(200, {"boxes": resume_all(), "at": wib_clock()})
            return
        if path == "/revive":
            if GATE_STATUS and not (VIEW_TOKEN and self._view_ok()):
                self._json(403, {"error": "forbidden"})
                return
            self._json(200, gateway_revive())
            return
        if path != "/claim":
            self._json(404, {"error": "not_found"})
            return
        if not self._token_ok():
            self._json(403, {"error": "forbidden"})
            return
        if not os.path.isfile(SCRIPT):
            self._json(503, {"error": "job_not_installed"})
            return
        # F-02: ThreadingHTTPServer runs do_POST concurrently — take an exclusive file lock so
        # the running-check + spawn + state write is one atomic admission step.
        import fcntl
        _claim_lock_fd = os.open(STATE_FILE + ".lock", os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(_claim_lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(_claim_lock_fd)
            self._json(409, {"error": "job_already_running"})
            return
        running, state = job_running()
        if running:
            os.close(_claim_lock_fd)
            self._json(409, {"error": "job_already_running", "pid": state.get("pid")})
            return
        os.makedirs(LOG_DIR, exist_ok=True)
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        log_path = os.path.join(LOG_DIR, "job-%s.log" % stamp)
        started = time.time()
        with open(log_path, "ab") as log:
            proc = subprocess.Popen(
                ["/bin/bash", SCRIPT],
                stdout=log, stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL, start_new_session=True,
                cwd=WORK,
            )
        with open(STATE_FILE, "w", encoding="utf-8") as fh:
            json.dump({"pid": proc.pid, "startedAt": int(started),
                       "logPath": log_path, "finishedAt": None, "exitCode": None}, fh)
        os.close(_claim_lock_fd)  # releases the admission lock
        self._json(202, {"status": "started", "logPath": log_path},
                   {"Retry-After": "30"})


    def _chain_ingest(self):
        """POST /api/chain-ingest  (header X-Ingest-Token) — rows from the local chain tracker."""
        try:
            tokf = os.path.join(WORK, "ingest.token")
            want = open(tokf).read().strip() if os.path.exists(tokf) else ""
            got = self.headers.get("X-Ingest-Token", "")
            if not want or not got or not hmac.compare_digest(got, want):
                self._json(403, {"error": "forbidden"})
                return
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > 4_000_000:
                self._json(400, {"error": "bad_size"})
                return
            body = self.rfile.read(n)
            try:
                j = json.loads(body)
            except Exception:
                # maybe jsonl
                j = [json.loads(l) for l in body.decode("utf-8", "replace").splitlines() if l.strip().startswith("{")]
            rows = j.get("rows") if isinstance(j, dict) and "rows" in j else (j if isinstance(j, list) else [j])
            out = os.path.join(LOG_DIR, "chain-settles-ingest.jsonl")
            have = set()
            try:
                with open(out, "r", errors="replace") as fh:
                    for ln in fh:
                        try:
                            have.add(str(json.loads(ln).get("channelId") or "").lower())
                        except Exception:
                            pass
            except OSError:
                pass
            added = 0
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with open(out, "a", encoding="utf-8") as fh:
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    cid = str(r.get("channelId") or "").lower()
                    if not cid or cid in have:
                        continue
                    try:
                        gn = int(r.get("gn") or 0)
                    except Exception:
                        gn = 0
                    if gn <= 0:
                        continue
                    r["ingested"] = int(time.time())
                    fh.write(json.dumps(r) + "\n")
                    have.add(cid)
                    added += 1
            self._json(200, {"ok": True, "added": added, "total": len(have)})
        except Exception as e:
            self._json(500, {"error": str(e)[:120]})

    def do_GET(self):
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/api/wake-all":
            if GATE_STATUS and not (VIEW_TOKEN and self._view_ok()):
                self._json(403, {"error": "forbidden"})
                return
            self._json(200, {"boxes": wake_all(), "at": wib_clock()})
            return
        if path == "/api/resume-all":
            # F-01: fleet-wide state change — never on GET, and always requiring the view token
            self._json(405, {"error": "method_not_allowed", "hint": "POST /api/resume-all with X-Farm-Token"})
            return
        if path == "/wake-all":
            self._send(200, PAGE_ALL.replace("__BOT_URL__", BOT_URL).encode(), "text/html; charset=utf-8")
            return
        if path == "/api/box":
            if GATE_STATUS or VIEW_TOKEN:
                got = self.headers.get("X-Farm-Token", "")
                q0 = self.path.split("?", 1)[1] if "?" in self.path else ""
                for pair in q0.split("&"):
                    k, _, v = pair.partition("=")
                    if k == "t":
                        got = v
                if not got or not hmac.compare_digest(got, VIEW_TOKEN):
                    self._json(403, {"error": "forbidden"})
                    return
            self._json(200, box_state())
            return
        if path == "/api/view":
            # read-only, but it exposes balances and ?action=expired runs a reclaim of up to 170 s:
            # gate it on the shared view token when one is configured
            if GATE_STATUS or VIEW_TOKEN:
                got = self.headers.get("X-Farm-Token", "")
                q0 = self.path.split("?", 1)[1] if "?" in self.path else ""
                for pair in q0.split("&"):
                    k, _, v = pair.partition("=")
                    if k == "t":
                        got = v
                if not got or not hmac.compare_digest(got, VIEW_TOKEN):
                    self._json(403, {"error": "forbidden"})
                    return
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            action = "home"
            for pair in query.split("&"):
                key, _, value = pair.partition("=")
                if key == "action":
                    action = urllib.parse.unquote(value) or "home"
            self._json(200, {"box": box_label(), "action": action, "text": view(action)})
            return
        if path == "/api/settled":
            if GATE_STATUS or VIEW_TOKEN:
                got = self.headers.get("X-Farm-Token", "")
                q0 = self.path.split("?", 1)[1] if "?" in self.path else ""
                for pair in q0.split("&"):
                    k, _, v = pair.partition("=")
                    if k == "t":
                        got = v
                if not got or not hmac.compare_digest(got, VIEW_TOKEN):
                    self._json(403, {"error": "forbidden"})
                    return
            self._json(200, settled_fresh(12))
            return
        if path == "/api/status":
            if GATE_STATUS and not (VIEW_TOKEN and self._view_ok()):
                self._json(403, {"error": "forbidden"})
                return
            self._json(200, status_snapshot())
            return
        if path == "/claim/status":
            if not self._token_ok():
                self._json(403, {"error": "forbidden"})
                return
            running, state = job_running()
            self._json(200, {"running": running, **(state or {})})
            return
        if path == "/wake":
            try:
                if GATE_STATUS and not (VIEW_TOKEN and self._view_ok()):
                    boot = "null"
                else:
                    boot = json.dumps(status_snapshot()).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
            except Exception:
                boot = "null"
            page = PAGE.replace("__BOT_URL__", BOT_URL).replace("__BOOT__", boot)
            self._send(200, page.encode(), "text/html; charset=utf-8")
            return
        if path == "/revive":
            if GATE_STATUS and not (VIEW_TOKEN and self._view_ok()):
                self._json(403, {"error": "forbidden"})
                return
            self._json(200, gateway_revive())
            return
        self._send(200, b"ok\n", "text/plain; charset=utf-8")

    do_HEAD = do_GET

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    # L-9: do NOT ignore SIGCHLD — with SIG_IGN subprocess.run() can lose the child's exit
    # status (ChildProcessError). Every spawn here is a blocking subprocess.run(), which reaps
    # its own child, so there are no zombies to sweep.
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
