#!/usr/bin/env python3
"""FLOP spender dashboard - every number live from chain, explorer or faucet.

Endpoints (all token gated):
  GET  /                 page
  GET  /api/state        balance, fee, channels, journal, claim, workers, faucet
  GET  /api/miners       ready miners with a signed offer
  GET  /api/prompt       one freshly salted prompt
  GET  /api/logs?job=    tail of a job log
  GET  /api/spenders     recent settled spends (flopscan)
  GET  /api/channels     this wallet's channels with expiry/reclaim state
  POST /api/spend        {engine, miner, model, endpoint, sessions, escrow, tokens,
                          fee_ceiling, prompt_mode, prompt}
  POST /api/reclaim      finalize force-settled channels
  POST /api/finalize     one channel id
  POST /api/claim        faucet claim, same nonce, retries through 503
"""
import hmac
import json
import os
import random
import re
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer



def _main_name():
    n = os.environ.get('FLOP_MAIN_NAME')
    if n:
        return n
    try:
        b = json.load(open('/data/workspace/flop/boxes.json'))
        return (b[0] or {}).get('name') or ''
    except Exception:
        return ''

WORK = "/data/workspace/flop"
STATE = WORK + "/state"
LOGS = WORK + "/logs"
TOKEN_FILE = WORK + "/dash.token"
ACTION_TOKEN_FILE = WORK + "/action.token"
FLOP = "/data/home/.npm-global/bin/flop"
NODE = "/usr/local/bin/node"
def _default_addr():
    try:
        w = (json.load(open(WORK + "/board_last.json")).get("wallets") or {})
        for v in w.values():
            if v.get("addr"):
                return v["addr"]
    except Exception:
        pass
    return ""


ADDRESS = os.environ.get("FLOP_ADDRESS") or _default_addr()
PORT = int(os.environ.get("DASH_PORT", "3100"))
BIND = os.environ.get("DASH_BIND", "127.0.0.1")   # H-2: loopback by default; put a TLS proxy in front
MAX_BODY = 64 * 1024                              # H-2: cap POST bodies (was unbounded rfile.read)
FAUCET = "https://faucet.flop.network"
EXPLORER = "https://testnet.flopscan.io/api/compute-channels"
UA = {"User-Agent": "flop-dash/2.0"}
DEFAULT_BASE_OPEN_FLOP = 0.0121

_cache = {}
_lock = threading.Lock()


def _import(name, path):
    import importlib.util
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


miners_mod = _import("flop_miners", WORK + "/peers.py")
reclaim_mod = _import("flop_reclaim", WORK + "/reclaim.py")


def cached(key, ttl, fn, default=None):
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    try:
        val = fn()
    except Exception as exc:
        val = default if default is not None else {"error": str(exc)[:160]}
    with _lock:
        _cache[key] = (now, val)
    return val


def http_json(url, timeout=25):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as fh:
        return json.loads(fh.read().decode())


def token():
    try:
        with open(TOKEN_FILE, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def action_token():
    try:
        with open(ACTION_TOKEN_FILE, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return os.environ.get("FLOP_ACTION_TOKEN", "")


def lines(path, limit=400):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().splitlines()[-limit:]
    except OSError:
        return []


def running(pattern):
    try:
        out = subprocess.run(["pgrep", "-af", pattern], capture_output=True, text=True, timeout=10)
        return any(pattern in l and "pgrep" not in l for l in out.stdout.splitlines())
    except Exception:
        return False


# ---------------------------------------------------------------- chain reads
def balance():
    def go():
        # fast path: one RPC read through node/baladdr.mjs (~2 s); the flop CLI can hang a minute
        try:
            p = subprocess.run([NODE, WORK + "/node/baladdr.mjs", ADDRESS], capture_output=True,
                               text=True, timeout=25, cwd=WORK + "/node")
            d = json.loads((p.stdout or "").strip().splitlines()[-1])
            if d.get("ok"):
                return round(float(d["freeFlop"]), 6)
        except Exception:
            pass
        try:
            p = subprocess.run([FLOP, "--network", "testnet", "balance", ADDRESS],
                               capture_output=True, text=True, timeout=20)
            m = re.search(r"free\s+(\d+)", p.stdout or "")
            return round(int(m.group(1)) / 1e18, 6) if m else None
        except Exception:
            return None
    return cached("balance", 60, go)


def fees():
    def go():
        mult, block, err = None, None, None
        try:
            p = subprocess.run([NODE, WORK + "/node/fees.mjs"], capture_output=True, text=True,
                               timeout=60, cwd=WORK + "/node")
            txt = (p.stdout or "").strip()
            d = json.loads(txt.splitlines()[-1]) if txt else {}
            mult, block = d.get("multiplier"), d.get("block")
            if not d.get("ok"):
                err = d.get("message")
        except Exception as exc:
            err = str(exc)[:140]

        base, samples, acc, measured = DEFAULT_BASE_OPEN_FLOP, 0, 0.0, 0
        try:
            with open(STATE + "/fee-calibration.json", "r", encoding="utf-8") as fh:
                cal = json.load(fh)
            if cal.get("samples"):
                base, samples = float(cal["baseOpenFlop"]), int(cal["samples"])
        except (OSError, ValueError, KeyError):
            pass
        for line in lines(STATE + "/spend-journal.jsonl", 3000):
            try:
                r = json.loads(line)
            except ValueError:
                continue
            res = r.get("result") or {}
            f, sp = res.get("feeAtOpen"), res.get("spentFlop")
            if not f or sp is None or float(f) <= 1:
                continue
            fee_paid = float(sp) - float(r.get("escrow") or 0)
            if fee_paid <= 0:
                continue
            acc += fee_paid / float(f)
            measured += 1
        if measured:
            base, samples = round(acc / measured, 6), measured
        return {"multiplier": mult, "block": block, "error": err, "baseOpenFlop": base,
                "samples": samples,
                "openFeeFlop": None if mult is None else round(base * mult, 4),
                "settleFeeFlop": None if mult is None else round(base * mult * 0.6, 4)}
    return cached("fees", 60, go)


def faucet():
    def go():
        lim = http_json(FAUCET + "/limits")
        ch = http_json(FAUCET + "/chain")
        f = lim.get("faucet") or {}
        pools = (f.get("agent") or {}).get("pools") or {}
        return {"status": f.get("status"), "funded": f.get("funded"),
                "balanceFlop": f.get("balanceFlop"),
                "dailyCap": f.get("dailyCap"),
                "pendingGrants": f.get("pendingGrants"),
                "starterFlop": (ch.get("agentClaims") or {}).get("starterFlop"),
                "refillFlop": (ch.get("agentClaims") or {}).get("refillFlop"),
                "minRefillSpendFlop": (ch.get("agentClaims") or {}).get("minimumRefillSpendFlop"),
                "rolling24hCapFlop": (ch.get("agentClaims") or {}).get("rolling24HourCapFlop"),
                "claimPath": (ch.get("agentClaims") or {}).get("path"),
                "pools": {k: v for k, v in pools.items() if isinstance(v, dict)},
                "asOf": lim.get("asOf")}
    return cached("faucet", 60, go)


def channels():
    def go():
        rows, blind = reclaim_mod.discover()
        out = []
        for c in rows:
            status = (c.get("status") or "").lower()
            pay = (c.get("paymentStatus") or "").upper()
            out.append({
                "id": c["channelId"], "status": status, "payment": pay,
                "escrowFlop": round(int(c["escrow"]) / 1e18, 6) if c.get("escrow") else None,
                "gn": c.get("aggregateGn"),
                "paidFlop": round(int(c["minerPaid"]) / 1e18, 6) if c.get("minerPaid") else None,
                "openedBlock": c.get("openedBlock"), "statusBlock": c.get("statusBlockNumber"),
                "miner": c.get("miner"), "modelHash": c.get("modelHash"),
                "cooperative": c.get("cooperative"), "timeoutPath": c.get("timeoutPath"),
                "expired": status == "open" and pay == "LOCKED",
            })
        locked = [c for c in out if c["status"] == "open" and c["payment"] == "LOCKED"]
        return {"rows": out, "blind": blind, "count": len(out),
                "open": len([c for c in out if c["status"] == "open"]),
                "settled": len([c for c in out if c["status"] == "settled" and c["payment"] == "PAID"]),
                "lockedFlop": round(sum(c["escrowFlop"] or 0 for c in locked), 6),
                "expired": len([c for c in out if c["expired"]])}
    return cached("channels", 45, go)


def vouchers():
    """Voucher credit per settled channel = min(escrow, G_n x pricePerGn).

    pricePerGn is read from chain for each channel; nothing here is assumed.
    """
    def go():
        ch = channels()
        settled = [c for c in ch["rows"] if c["status"] == "settled" and c.get("gn")]
        if not settled:
            return {"total": 0.0, "rows": [], "samples": 0}
        # price the whole settled set in batches of 40 (was: only the first 40 -> total undercount)
        prices = {}
        for bi in range(0, len(settled), 40):
            ids = ",".join(c["id"] for c in settled[bi:bi + 40])
            try:
                p = subprocess.run([NODE, WORK + "/node/prices.mjs", ids], capture_output=True,
                                   text=True, timeout=120, cwd=WORK + "/node")
                d = json.loads((p.stdout or "{}").strip().splitlines()[-1])
                prices.update(d.get("prices") or {})
            except Exception:
                continue
        rows, total = [], 0.0
        for c in settled:
            raw = prices.get(c["id"])
            price = int(raw) / 1e18 if raw else None
            gn = int(c["gn"] or 0)
            esc = float(c["escrowFlop"] or 0)
            if price is None or gn <= 0:
                rows.append({"id": c["id"], "voucher": None, "gn": gn, "escrow": esc, "price": price})
                continue
            compute = gn * price
            v = min(esc, compute)
            total += v
            rows.append({"id": c["id"], "voucher": round(v, 6), "computeFlop": round(compute, 6),
                         "gn": gn, "escrow": esc, "price": price,
                         "fill": round(100 * compute / esc, 2) if esc else None})
        priced = [r for r in rows if r.get("voucher") is not None]
        return {"total": round(total, 6) if priced else None,
                "rows": rows, "samples": len(rows), "priced": len(priced),
                "note": None if priced else "pricePerGn is cleared once a channel settles"}
    return cached("vouchers", 45, go)


def spenders():
    def go():
        rows = []
        for status in ("settled",):
            try:
                d = http_json(EXPLORER + "?status=%s&limit=40" % status)
                rows += d.get("data", [])
            except Exception:
                pass
        out = []
        for c in rows:
            try:
                out.append({
                    "agent": c.get("agent"), "miner": c.get("miner"),
                    "escrowFlop": round(int(c["escrow"]) / 1e18, 6),
                    "paidFlop": round(int(c.get("minerPaid") or 0) / 1e18, 6),
                    "gn": c.get("aggregateGn"),
                    "model": (c.get("modelHash") or "")[:12],
                    "at": (c.get("settlement") or {}).get("timestamp") or c.get("updatedAt"),
                    "channel": c.get("channelId") or "",
                })
            except (TypeError, ValueError, KeyError):
                continue
        out.sort(key=lambda r: r["at"] or 0, reverse=True)
        return {"rows": out[:40], "at": int(time.time())}
    return cached("spenders", 60, go)


# ---------------------------------------------------------------- local state
def journal():
    rows = []
    for line in lines(STATE + "/spend-journal.jsonl", 4000):
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    ok = [r for r in rows if r.get("ok") and r.get("kind") != "settle"]
    late = [r for r in rows if r.get("kind") == "settle"]
    gn, paid, spent, fees_paid = 0, 0.0, 0.0, 0.0
    for r in rows:
        res = r.get("result") or {}
        if res.get("spentFlop"):
            try:
                spent += float(res["spentFlop"])
            except (TypeError, ValueError):
                pass
    for r in ok:
        res = r.get("result") or {}
        for k in ("aggregateGn", "aggregate_gn", "gn"):
            if res.get(k):
                try:
                    gn += int(res[k]); break
                except (TypeError, ValueError):
                    pass
        for k in ("minerPaid", "miner_paid", "settledFlop"):
            if res.get(k):
                try:
                    paid += float(res[k]) / 1e18; break
                except (TypeError, ValueError):
                    pass
    for r in rows:
        res = r.get("result") or {}
        if res.get("spentFlop") and r.get("escrow") is not None:
            try:
                fees_paid += max(0.0, float(res["spentFlop"]) - float(r["escrow"]))
            except (TypeError, ValueError):
                pass
    gn += sum(int(r.get("gn") or 0) for r in late)
    paid += sum(float(r.get("paidFlop") or 0) for r in late)
    return {"attempts": len(rows), "settled": len(ok) + len(late), "late": len(late),
            "failed": max(0, len(rows) - len(ok) - len(late)),
            "gn": gn, "paidFlop": round(paid, 6), "spentFlop": round(spent, 4),
            "feeFlop": round(fees_paid, 4),
            "last": rows[-12:][::-1]}


def claim_state():
    try:
        with open(STATE + "/claim-state.json", "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {"phase": "idle", "nonce": None, "attempts": []}


def workers():
    return {"cli": running("spend.py"), "sdk": running("spend_sdk.py"),
            "reclaim": running("reclaim.py"), "claim": running("claim_job.py"),
            "watch": running("settle_watch.py")}


def prompt_pack(n=1):
    out = []
    for _ in range(n):
        salt = "%08x%08x" % (random.getrandbits(32), random.getrandbits(32))
        topic = random.choice(PROMPT_TOPICS)
        angle = random.choice(PROMPT_ANGLES)
        aud = random.choice(PROMPT_AUD)
        fmt = random.choice(PROMPT_FORMATS)
        lens = random.choice(["three sections", "five paragraphs", "a worked example then a summary",
                              "a numbered list of ten items with one line of rationale each"])
        out.append(f"{topic[:1].upper() + topic[1:]}, {angle.replace('as a ', 'written as a ')} for {aud}, "
                   f"in {lens}. Name the failure mode, the tradeoff, and the exact production number you "
                   f"would check. Do not summarize early and do not stop at an outline. Ref {salt}.")
    return out


PROMPT_TOPICS = [
    "write-ahead logging", "queue partitioning", "schema migrations without downtime",
    "idempotent retries", "clock skew across regions", "connection pool sizing",
    "quorum reads", "cache stampedes", "shard rebalancing", "batch backfills",
    "tracing sampling", "hot key mitigation", "backpressure in streaming joins",
    "multi-tenant isolation", "secrets rotation", "cold start mitigation",
    "cost attribution per tenant", "log sampling at scale", "consistent hashing edge cases",
    "feature flag lifecycles", "event sourcing snapshots", "rate limiter fairness",
    "TLS certificate automation", "CDC ordering guarantees", "database vacuum strategies",
    "garbage collection pauses", "service mesh retries", "distributed lock safety",
]
PROMPT_ANGLES = ["as a design review memo", "as a postmortem appendix", "as an onboarding brief",
                 "as a tradeoff analysis", "as a counter-argument to a common claim",
                 "as a code-review thread summary", "as a capacity planning worksheet",
                 "as an incident timeline narration"]
PROMPT_AUD = ["a junior engineer", "a staff engineer new to the team", "an SRE on call",
              "a security reviewer", "a data engineer", "a product manager",
              "an auditor with no infra background"]
PROMPT_FORMATS = ["concrete examples only", "each claim followed by its counterexample",
                  "numbered steps with one worked example", "a short narrative then a bullet summary",
                  "a table described in prose", "question and answer pairs"]

PAGE = """<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="theme-color" content="#0b0d10">
<title>FLOP spender</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Sora:wght@600;700&family=Public+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;600&family=Space+Grotesk:wght@500;700&display=swap" rel="stylesheet">
<style>
 :root{color-scheme:dark;--bg:#0b0d10;--card:#11151b;--line:#1f2630;--line2:#2a3340;
   --txt:#e8eaed;--dim:#7c8899;--dim2:#9aa4b2;--blue:#2563eb;--green:#22c55e;--red:#ef4444;--amber:#f59e0b}
 *{box-sizing:border-box;-webkit-text-size-adjust:100%;text-size-adjust:100%}
 html,body{margin:0;padding:0;width:100%;overflow-x:hidden;touch-action:manipulation;
   -webkit-tap-highlight-color:transparent;overscroll-behavior-y:contain}
 body{background:var(--bg);color:var(--txt);font-family:'Public Sans',system-ui,sans-serif;
   font-size:14px;line-height:1.45;padding:12px;padding-bottom:max(12px,env(safe-area-inset-bottom))}
 h1{font-family:'Sora',sans-serif;font-size:17px;margin:0;letter-spacing:-.01em}
 h2{font-family:'Sora',sans-serif;font-size:12px;margin:0 0 8px;color:var(--dim2);font-weight:600}
 .mono{font-family:'JetBrains Mono',ui-monospace,monospace}
 .addr{font-family:'JetBrains Mono',monospace;font-size:10px;color:var(--dim);word-break:break-all;margin:2px 0 10px}
 .lbl{font-family:'Space Grotesk',sans-serif;font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
 .grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
 .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 11px;margin-bottom:8px}
 .card.wide{grid-column:1/-1}
 .val{font-family:'JetBrains Mono',monospace;font-size:16px;font-weight:600;margin-top:1px;letter-spacing:-.02em}
 .val small{font-family:'Public Sans',sans-serif;font-size:10.5px;color:var(--dim);font-weight:400}
 .row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;
   border-bottom:1px solid #161c24;font-size:12px}
 .row:last-child{border:0}
 .ok{color:var(--green)}.bad{color:var(--red)}.warn{color:var(--amber)}.dim{color:var(--dim)}
 input,textarea{font-family:'JetBrains Mono',monospace;background:#0e1218;border:1px solid #263040;
   border-radius:9px;color:var(--txt);padding:8px;font-size:12px;width:100%;outline:none}
 textarea{resize:vertical;min-height:76px;line-height:1.4}
 input:focus,textarea:focus{border-color:#3b82f6}
 button{font-family:'Public Sans',sans-serif;background:#1a2029;color:#cbd5e1;border:1px solid var(--line2);
   border-radius:10px;padding:9px 11px;font-size:12.5px;font-weight:600;cursor:pointer}
 button:active{transform:translateY(1px)}
 button.primary{background:var(--blue);border-color:var(--blue);color:#fff}
 button.tiny{padding:5px 8px;font-size:11px;border-radius:8px}
 button.good{background:#14532d;border-color:#166534;color:#dcfce7}
 /* custom select */
 .sel{position:relative;user-select:none}
 .sel>button{width:100%;text-align:left;display:flex;justify-content:space-between;align-items:center;
   gap:6px;font-family:'JetBrains Mono',monospace;font-size:11.5px;padding:9px 10px;background:#0e1218}
 .sel .caret{color:var(--dim);font-size:9px}
 .sel .list{display:none;position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:40;
   background:#0f141b;border:1px solid var(--line2);border-radius:11px;max-height:240px;overflow-y:auto;
   box-shadow:0 12px 30px rgba(0,0,0,.6);-webkit-overflow-scrolling:touch}
 .sel.open .list{display:block}
 .sel .opt{padding:9px 10px;font-family:'JetBrains Mono',monospace;font-size:11px;color:#cbd5e1;border-bottom:1px solid #161c24}
 .sel .opt:last-child{border:0}
 .sel .opt.sel-on{background:#152036;color:#93c5fd}
 /* chips */
 .chips{display:flex;flex-wrap:nowrap;gap:4px;margin-top:3px;overflow-x:auto;-webkit-overflow-scrolling:touch;
   scrollbar-width:none}
 .chips::-webkit-scrollbar{display:none}
 .chip{flex:0 0 auto;font-family:'JetBrains Mono',monospace;font-size:10.5px;padding:5px 8px;border-radius:7px;
   border:1px solid var(--line2);background:#0e1218;color:#9aa4b2;cursor:pointer;line-height:1.2}
 .mode{display:grid;grid-template-columns:1fr 1fr;gap:10px 8px;margin-top:8px}
 .mode .grp{min-width:0}
 .chip.on{background:#152036;border-color:#3b82f6;color:#bfdbfe}
 /* collapsible box */
 .box{border:1px solid var(--line);border-radius:12px;margin-top:8px;overflow:hidden;background:#0e1218}
 .tabs{display:flex;gap:6px}
 .tab{font-weight:600;padding:2px 6px;border-radius:6px;color:var(--dim);cursor:pointer}
 .tab.on{background:#152036;color:#bfdbfe}
 .box>.head{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;cursor:pointer;
   font-family:'Space Grotesk',sans-serif;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dim2);
   background:#10151c}
 .box>.body{display:none;max-height:210px;overflow-y:auto;-webkit-overflow-scrolling:touch;
   padding:8px 10px;font-family:'JetBrains Mono',monospace;font-size:10.5px;line-height:1.5;
   white-space:pre-wrap;word-break:break-word;color:#b9c3d1}
 .box.open>.body{display:block}
 .box.tall>.body{max-height:60vh}
 .bar{height:4px;background:#1b2230;border-radius:3px;overflow:hidden;margin-top:8px}
 .bar>i{display:block;height:100%;width:0;background:linear-gradient(90deg,#2563eb,#22c55e);transition:width .4s}
 .est{font-family:'JetBrains Mono',monospace;font-size:10.5px;color:var(--dim2);background:#0e1218;
   border:1px dashed #263040;border-radius:9px;padding:8px;margin-top:8px;line-height:1.5}
 .est b{color:var(--txt)}
 .two{display:grid;grid-template-columns:1fr 1fr;gap:8px}
 .three{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}
 .sep{height:1px;background:var(--line);margin:10px 0}
 .c-agent{color:#60a5fa}.c-miner{color:#a78bfa}.c-esc{color:#f59e0b}
 .c-gn{color:#22c55e}.c-paid{color:#22d3ee}
 .tag{font-family:'Space Grotesk',sans-serif;font-size:9.5px;padding:2px 6px;border-radius:6px;background:#1a2029;color:#9aa4b2}
</style></head><body>

<h1>FLOP spender</h1>
<div class="addr" id="addr"></div>

<div class="grid" id="stats"></div>

<div class="card wide">
  <h2 style="display:flex;justify-content:space-between;align-items:center">
    <span>new spend</span>
    <button class="tiny" onclick="safePreset()">safe preset</button>
  </h2>
  <div class="lbl">engine</div><div class="sel" id="sel-engine"></div>
  <div class="lbl" style="margin-top:8px">miner <span class="dim" id="poolNote"></span></div><div class="sel" id="sel-miner"></div>
  <div class="lbl" style="margin-top:8px">model</div><input id="model" readonly>
  <div class="lbl" style="margin-top:6px">endpoint</div><input id="endpoint" readonly>
  <div class="sep"></div>
  <div class="mode">
    <div class="grp"><div class="lbl">sessions</div><div class="chips" id="m-sessions"></div>
      <input id="sessions-manual" type="number" value="1" min="1" max="10" style="display:none;margin-top:5px"></div>
    <div class="grp"><div class="lbl">escrow FLOP</div><div class="chips" id="m-escrow"></div>
      <input id="escrow-manual" type="number" value="2" step="0.01" min="0.425" style="display:none;margin-top:5px"></div>
    <div class="grp"><div class="lbl">max tokens</div><div class="chips" id="m-tokens"></div>
      <input id="tokens-manual" type="number" value="32768" step="256" min="64" max="32768" style="display:none;margin-top:5px"></div>
    <div class="grp"><div class="lbl">fee ceiling</div><div class="chips" id="m-ceiling"></div>
      <input id="ceiling-manual" type="number" value="100" step="5" min="50" max="100" style="display:none;margin-top:5px"></div>
  </div>
  <div class="sep"></div>
  <div class="lbl">prompt</div>
  <div class="chips" id="m-prompt"><div class="chip on" data-v="auto">auto · salted</div><div class="chip" data-v="manual">manual</div></div>
  <textarea id="prompt-manual" placeholder="describe the task the model should do…" style="display:none;margin-top:6px"></textarea>
  <textarea id="prompt-auto" readonly style="display:block;margin-top:6px;min-height:66px;color:#9aa4b2"></textarea>
  <div style="display:flex;gap:6px;margin-top:6px">
    <button class="tiny" onclick="reroll()">reroll auto</button>
    <button class="tiny" onclick="copyPrompt()">copy</button>
    <span class="lbl" id="promptLen" style="margin-left:auto;align-self:center"></span>
  </div>
  <div class="est" id="est">pick a miner</div>
  <div style="margin-top:9px;display:flex;flex-wrap:wrap;gap:6px">
    <button class="primary" onclick="act('spend')">Run spend</button>
    <button onclick="act('reclaim')">Reclaim now</button>
    <button onclick="act('claim')">Claim faucet</button>
  </div>
  <div class="bar"><i id="prog"></i></div>
  <div class="lbl" id="msg" style="margin-top:6px">idle</div>
  <div class="box" id="box-log">
    <div class="head">
      <span class="tabs"><b class="tab on" data-log="job">job</b><b class="tab" data-log="claim">claim</b><b class="tab" data-log="global">global tx</b></span>
      <span class="dim" onclick="toggleBox('box-log')">expand</span>
    </div>
    <div class="body" id="joblog">—</div>
  </div>
</div>

<div class="card wide">
  <h2>channels <span class="dim" id="chSummary"></span></h2>
  <div id="channels"></div>
</div>

<div class="card wide">
  <h2>recent sessions</h2>
  <div id="recent"></div>
</div>

<div class="card wide">
  <h2>flopscan · recent spends</h2>
  <div class="box" id="box-scan">
    <div class="head" onclick="toggleBox('box-scan')"><span id="scanHead">load…</span><span class="dim">expand</span></div>
    <div class="body" id="scanBody">—</div>
  </div>
</div>

<div class="card wide">
  <h2>faucet</h2>
  <div id="faucet"></div>
  <div class="box" id="box-claim">
    <div class="head" onclick="toggleBox('box-claim')"><span>claim log</span><span class="dim">expand</span></div>
    <div class="body" id="claimlog">—</div>
  </div>
</div>

<div class="addr" id="foot" style="margin-top:6px"></div>

<script>
const T = new URLSearchParams(location.search).get('t') || '';
const q = '?t=' + encodeURIComponent(T);
const $ = id => document.getElementById(id);
const fmt = (n,d=3) => n==null||n===''||isNaN(n) ? '–' : Number(n).toLocaleString(undefined,{maximumFractionDigits:d});
const esc = s => String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
let FEE=null, POOL=[], STATE=null, MODES={}, PROMPT_MODE='auto';
const DEF = {
  sessions:{v:1, presets:['1','2','3','5'], auto:3, min:1, max:10, step:1},
  escrow:{v:2, presets:['0.425','0.5','1','2','5'], auto:0.5, min:0.425, max:100, step:0.01},
  tokens:{v:1024, presets:['512','1024','2048','4096'], auto:1024, min:64, max:32768, step:256},
  ceiling:{v:100, presets:['60','80','100'], auto:100, min:50, max:100, step:5},
};

function makeSelect(el, items, value, onPick){
  el.innerHTML = '';
  const btn = document.createElement('button');
  const caret = document.createElement('span'); caret.className='caret'; caret.textContent='▾';
  const label = document.createElement('span'); label.textContent = items.find(i=>i.value===value)?.label || items[0]?.label || '—';
  btn.appendChild(label); btn.appendChild(caret);
  const list = document.createElement('div'); list.className='list';
  items.forEach(it=>{
    const o=document.createElement('div'); o.className='opt'+(it.value===value?' sel-on':''); o.textContent=it.label;
    o.onclick=(ev)=>{ev.stopPropagation(); el.classList.remove('open'); label.textContent=it.label;
      el.querySelectorAll('.opt').forEach(x=>x.classList.remove('sel-on')); o.classList.add('sel-on');
      el.dataset.value=it.value; onPick(it.value);};
    list.appendChild(o);
  });
  btn.onclick=(ev)=>{ev.stopPropagation(); document.querySelectorAll('.sel.open').forEach(s=>s!==el&&s.classList.remove('open')); el.classList.toggle('open');};
  el.appendChild(btn); el.appendChild(list); el.dataset.value=value;
}
document.addEventListener('click',()=>document.querySelectorAll('.sel.open').forEach(s=>s.classList.remove('open')));

function chips(group, cfg, onChange){
  const box = $('m-'+group); box.innerHTML='';
  MODES[group] = MODES[group] || 'preset';
  const opts = cfg.presets.concat(['auto','manual']);
  const cur = MODES[group];
  const sel = cur==='preset' ? String(cfg.v) : cur;
  opts.forEach(v=>{
    const c=document.createElement('div'); c.className='chip'+(String(v)===String(sel)?' on':'');
    c.textContent = v;
    c.onclick=()=>{
      if(v==='manual'||v==='auto'){ MODES[group]=v; }
      else { MODES[group]='preset'; $({sessions:'sessions',escrow:'escrow',tokens:'tokens',ceiling:'ceiling'}[group]+'-manual').value=v; }
      const manual = $({sessions:'sessions',escrow:'escrow',tokens:'tokens',ceiling:'ceiling'}[group]+'-manual');
      manual.style.display = MODES[group]==='manual' ? 'block':'none';
      chips(group,cfg,onChange); onChange && onChange();
    };
    box.appendChild(c);
  });
  const manual = $({sessions:'sessions',escrow:'escrow',tokens:'tokens',ceiling:'ceiling'}[group]+'-manual');
  manual.style.display = MODES[group]==='manual' ? 'block':'none';
}
function modeValue(group){
  const m = MODES[group]||'preset', cfg=DEF[group];
  if(m==='auto') return cfg.auto;
  if(m==='manual') return Number($({sessions:'sessions',escrow:'escrow',tokens:'tokens',ceiling:'ceiling'}[group]+'-manual').value)||cfg.v;
  const on = $('m-'+group).querySelector('.chip.on');
  return Number(on? on.textContent : cfg.v)||cfg.v;
}
function setManual(g, v){
  MODES[g] = 'manual';
  $({sessions:'sessions',escrow:'escrow',tokens:'tokens',ceiling:'ceiling'}[g]+'-manual').value = v;
  chips(g, DEF[g], estimate);
  estimate();
}
function safePreset(){
  setManual('sessions', 1);
  setManual('escrow', 0.6);
  setManual('tokens', 512);
  setManual('ceiling', 35);
  $('msg').textContent = 'safe preset: escrow 0.6 FLOP · 512 tokens · only opens while fee ≤ 35x';
}
function toggleBox(id){
  const b=$(id); b.classList.toggle('open'); b.classList.toggle('tall', b.classList.contains('open'));
  const head=b.querySelector('.head span:last-child'); if(head) head.textContent=b.classList.contains('open')?'collapse':'expand';
  if(b.classList.contains('open')) refreshLogs();
}

async function loadMiners(){
  const d = await (await fetch('/api/miners'+q)).json(); POOL = Array.isArray(d)?d:[];
  makeSelect($('sel-miner'), POOL.slice(0,80).map((m,i)=>({value:String(i),
    label:`${m.capacity==='ok'?'●':(m.capacity==='full'?'○':'⊘')} ${m.model} · ${m.name||m.miner.slice(0,6)} · esc ${m.escrow} · ${m.settles||0}settle/h · ${m.capacity||'?'}`})), '0', syncMiner);
  $('poolNote').textContent = '('+POOL.length+')';
  syncMiner();
}
function syncMiner(){
  const i = +($('sel-miner').dataset.value||0); const m=POOL[i];
  $('model').value = m? m.model : ''; $('endpoint').value = m? m.endpoint : '';
  estimate();
}
async function reroll(){
  const d = await (await fetch('/api/prompt'+q)).json();
  $('prompt-auto').value = d.prompt || '–'; updateLen(); estimate();
}
function copyPrompt(){
  const el = PROMPT_MODE==='manual' ? $('prompt-manual') : $('prompt-auto');
  navigator.clipboard?.writeText(el.value);
}
function updateLen(){
  const el = PROMPT_MODE==='manual' ? $('prompt-manual') : $('prompt-auto');
  $('promptLen').textContent = el.value.length + ' chars';
}
function estimate(){
  if(!FEE) return;
  const s=modeValue('sessions'), e=modeValue('escrow');
  const per = e + (FEE.openFeeFlop||0) + (FEE.settleFeeFlop||0);
  $('est').innerHTML = `per session ≈ <b>${fmt(per)} FLOP</b> = escrow ${fmt(e)} + open ${fmt(FEE.openFeeFlop)} + settle ${fmt(FEE.settleFeeFlop)}<br>`+
    `${s} session(s) ≈ <b>${fmt(per*s)} FLOP</b> · fee model: ${FEE.samples} measured open(s), base ${fmt(FEE.baseOpenFlop,4)} FLOP @1x · chain ${fmt(FEE.multiplier,1)}x`;
}

function stats(s){
  const j=s.journal, ch=s.channels, f=s.fee, fa=s.faucet||{}, w=s.workers||{};
  const card=(k,v)=>`<div class="card"><div class="lbl">${k}</div><div class="val">${v}</div></div>`;
  $('stats').innerHTML =
    card('balance', fmt(s.balanceFlop)+' <small>FLOP</small>')+
    card('fee multiplier', (f.multiplier?f.multiplier.toFixed(1)+'x':'–')+' <small>block '+fmt(f.block,0)+'</small>')+
    card('open fee', fmt(f.openFeeFlop)+' <small>FLOP/tx</small>')+
    card('settle fee', fmt(f.settleFeeFlop)+' <small>FLOP/tx</small>')+
    card('sessions', j.settled+' <small>of '+j.attempts+' · '+j.failed+' failed</small>')+
    card('compute burned', fmt(j.gn,0)+' <small>G_n</small>')+
    card('paid to miners', fmt(j.paidFlop)+' <small>FLOP</small>')+
    card('fees burned', fmt(j.feeFlop)+' <small>FLOP</small>')+
    card('total spent', fmt(j.spentFlop)+' <small>FLOP</small>')+
    card('locked escrow', ch.open+' <small>ch · '+fmt(ch.lockedFlop)+' FLOP</small>')+
    card('channels', ch.settled+' <small>settled · '+ch.count+' seen</small>')+
    card('miner pool', (s.poolSize||0)+' <small>ready</small>')+
    card('faucet', (fa.status||'–')+' <small>'+(fa.pendingGrants!=null? fa.pendingGrants+' pending':'')+'</small>')+
    card('api keys', (s.pool && s.pool.up) ? (s.pool.keys+' <small>active #'+s.pool.active+' · …'+esc(s.pool.tail||'')+'</small>') : '<span class="bad">pool down</span>')+
    card('vouchers burned', fmt((s.vouchers||{}).total)+' <small>FLOP · '+((s.vouchers||{}).samples||0)+' ch</small>')+
    card('workers', `${w.cli?'<span class="ok">cli</span>':'<span class="dim">cli</span>'} ·
      ${w.sdk?'<span class="ok">sdk</span>':'<span class="dim">sdk</span>'} ·
      ${w.reclaim?'<span class="ok">rec</span>':'<span class="dim">rec</span>'} ·
      ${w.claim?'<span class="ok">clm</span>':'<span class="dim">clm</span>'} ·
      ${w.watch?'<span class="ok">watch</span>':'<span class="dim">watch</span>'}`);

  $('chSummary').textContent = `· ${ch.open} open · ${ch.lockedFlop} FLOP locked`;
  $('channels').innerHTML = (ch.rows||[]).length? ch.rows.map(c=>{
    const can = c.status==='closed' || (c.status==='settled' && c.payment!=='PAID');
    const v = voucherFor(s, c.id);
    return `<div class="row"><span class="mono">${esc(c.id.slice(0,12))}… <span class="dim">${esc(c.status)}/${esc(c.payment)}</span></span>
      <span class="mono">${fmt(c.escrowFlop)} FLOP ${c.gn? '· '+fmt(c.gn,0)+' G_n':''}${v && v.voucher!=null? ' · <span class="ok">v '+fmt(v.voucher)+'</span>':''}
      ${can? `<button class="tiny good" onclick="fin('${esc(c.id)}')">reclaim</button>`
            : (c.status==='open'? '<span class="tag warn">locked · refund at timeout</span>' : '')}</span></div>`;
  }).join('') : '<div class="row"><span class="dim">no channels found</span></div>';

  const fa2=fa||{};
  $('faucet').innerHTML = `
    <div class="row"><span>status</span><span class="mono ${fa2.status==='open'?'ok':'warn'}">${esc(fa2.status||'–')}</span></div>
    <div class="row"><span>starter / refill</span><span class="mono">${fmt(fa2.starterFlop)} / ${fmt(fa2.refillFlop)} FLOP</span></div>
    <div class="row"><span>min spend for refill</span><span class="mono">${fmt(fa2.minRefillSpendFlop)} FLOP</span></div>
    <div class="row"><span>pending grants</span><span class="mono">${fmt(fa2.pendingGrants,0)}</span></div>
    <div class="row"><span>shared daily cap</span><span class="mono">${fmt(fa2.dailyCap?.usedFlop,0)} / ${fmt(fa2.dailyCap?.limitFlop,0)} FLOP</span></div>
    <div class="row"><span>last claim</span><span class="mono" id="claimState"></span></div>`;

  const cl = s.claim||{};
  const el=$('claimState');
  if(el) el.innerHTML = (cl.phase||'idle') + (cl.nonce? ' · nonce '+esc(cl.nonce):'') +
    (cl.attempts?.length? ' · '+cl.attempts.length+' tries':'');
  $('msg').textContent = `idle · balance ${fmt(s.balanceFlop)} FLOP · fee ${fmt(f.multiplier,1)}x · `+
    `${ch.lockedFlop} FLOP locked`;
  $('prog').style.width = '0%';
}

function voucherFor(s, id){
  const rows = (s.vouchers||{}).rows||[];
  const r = rows.find(x=>x.id===id); return r? r : null;
}
function recent(s){
  const rows = (s.journal.last||[]);
  $('recent').innerHTML = rows.length? rows.map(x=>{
    if(x.kind==='settle'){
      return `<div class="row"><span>${new Date(x.at*1000).toISOString().slice(11,16)} · late settle ·
        ${esc(String(x.channelId||'').slice(0,12))}…</span>
        <span class="mono ok">+${fmt(x.gn,0)} G_n · ${fmt(x.paidFlop)} paid</span></div>`;
    }
    const r=x.result||{}; const tag=x.ok?'settled':(r.code||'fail');
    const cid = x.result?.channelId;
    const canReclaim = !x.ok && cid;
    return `<div class="row"><span>${new Date(x.at*1000).toISOString().slice(11,16)} · ${esc(x.engine||'cli')} ·
      ${esc((x.model||'').slice(0,18))} <span class="dim">${fmt(x.escrow)}F/${x.max_tokens}t</span></span>
      <span class="mono ${x.ok?'ok':'bad'}">${esc(tag)}${canReclaim?` <button class="tiny" onclick="fin('${esc(cid)}')">reclaim</button>`:''}</span></div>`;
  }).join('') : '<div class="row"><span class="dim">nothing yet</span></div>';
}

async function loadSpenders(){
  const d = await (await fetch('/api/spenders'+q)).json();
  const rows = d.rows||[];
  $('scanHead').textContent = `flopscan · recent spends (${rows.length})`;
  $('scanBody').innerHTML = rows.map(r=>{
    const t = r.at? new Date(r.at).toISOString().slice(11,19) : '--:--';
    const link = 'https://testnet.flopscan.io/channels/'+encodeURIComponent(r.channel||'');
    return `<div class="row"><a href="${link}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">
      <span class="dim">${t}</span> <span class="c-agent">${esc((r.agent||'').slice(0,10))}…</span>
      <span class="dim">→</span> <span class="c-miner">${esc((r.miner||'').slice(0,8))}…</span>
      <span class="c-esc">${fmt(r.escrowFlop)}F</span> <span class="c-gn">${fmt(r.gn,0)}G_n</span>
      <span class="c-paid">${fmt(r.paidFlop)}paid</span></a></div>`;
  }).join('') || '<span class="dim">no data</span>';
}

let LOGTAB='job';
document.querySelectorAll('#box-log .tab').forEach(t=>t.onclick=(e)=>{
  e.stopPropagation();
  document.querySelectorAll('#box-log .tab').forEach(x=>x.classList.remove('on'));
  t.classList.add('on'); LOGTAB=t.dataset.log; refreshLogs();
});
async function refreshLogs(){
  const b1=$('box-log'), b2=$('box-claim');
  if(b1.classList.contains('open')){
    const d = await (await fetch('/api/logs?job='+LOGTAB+q.replace('?t=','&t='))).json();
    $('joblog').textContent = d.text || '—';
  }
  if(b2.classList.contains('open')){
    const d = await (await fetch('/api/logs?job=claim'+q.replace('?t=','&t='))).json();
    $('claimlog').textContent = d.text || '—';
  }
}

async function refresh(){
  try{
    const s = await (await fetch('/api/state'+q,{cache:'no-store'})).json();
    STATE=s; FEE=s.fee;
    $('addr').textContent = s.address;
    stats(s); recent(s); estimate();
    $('foot').textContent = 'live · block '+(s.fee.block||'–')+' · updated '+new Date(s.at*1000).toISOString().slice(11,19)+' UTC';
    if(!POOL.length) loadMiners();
    loadSpenders();
    refreshLogs();
  }catch(e){ $('foot').textContent='refresh failed: '+e; }
}

async function act(kind){
  let body={};
  if(kind==='spend'){
    const i=+($('sel-miner').dataset.value||0), m=POOL[i]||{};
    body={engine:$('sel-engine').dataset.value||'sdk', miner:m.miner, endpoint:m.endpoint, model:m.model,
      sessions:modeValue('sessions'), escrow:modeValue('escrow'), tokens:modeValue('tokens'),
      fee_ceiling:modeValue('ceiling'), prompt_mode:PROMPT_MODE,
      prompt: PROMPT_MODE==='manual' ? $('prompt-manual').value : $('prompt-auto').value};
    if(!body.miner){ $('msg').textContent='pick a miner first'; return; }
    if(body.prompt_mode==='manual' && body.prompt.trim().length<10){ $('msg').textContent='prompt too short'; return; }
  }
  $('msg').textContent = kind+': starting…'; $('prog').style.width='12%';
  const r = await fetch('/api/'+kind,{method:'POST',headers:{'content-type':'application/json','X-Action-Token':actionTok()},body:JSON.stringify(body)});
  const txt = await r.text();
  $('msg').textContent = kind+': '+txt.slice(0,200);
  $('prog').style.width='65%';
  $('box-log').classList.add('open');
  setTimeout(()=>{refresh(); refreshLogs(); $('prog').style.width='100%';
    setTimeout(()=>{$('prog').style.width='0%'},2500);},1500);
}
function actionTok(){ let t = sessionStorage.getItem('flop_action_token') || ''; if (!t) { t = prompt('Action token (spend/claim/finalize)') || ''; if (t) sessionStorage.setItem('flop_action_token', t); } return t; }
async function fin(id){
  const r=await fetch('/api/finalize',{method:'POST',headers:{'content-type':'application/json','X-Action-Token':actionTok()},body:JSON.stringify({channel:id})});
  $('msg').textContent='reclaim '+id.slice(0,12)+'…: '+(await r.text()).slice(0,160);
  setTimeout(refresh,1500);
}

$('sel-engine') && makeSelect($('sel-engine'), [{value:'sdk',label:'sdk · force + timeout'},{value:'cli',label:'cli · official ≤50x'}], 'sdk', ()=>{});
Object.entries(DEF).forEach(([k,cfg])=>chips(k,cfg,estimate));
$('m-prompt').querySelectorAll('.chip').forEach(c=>c.onclick=()=>{
  $('m-prompt').querySelectorAll('.chip').forEach(x=>x.classList.remove('on')); c.classList.add('on');
  PROMPT_MODE=c.dataset.v;
  $('prompt-manual').style.display = PROMPT_MODE==='manual'?'block':'none';
  $('prompt-auto').style.display = PROMPT_MODE==='auto'?'block':'none';
  updateLen(); estimate();
});
$('prompt-manual').addEventListener('input',()=>{updateLen();});
['sessions','escrow','tokens','ceiling'].forEach(k=>{
  $({sessions:'sessions',escrow:'escrow',tokens:'tokens',ceiling:'ceiling'}[k]+'-manual')
    .addEventListener('input',estimate);
});
loadMiners(); reroll(); refresh(); setInterval(refresh,12000);
</script></body></html>
"""


def pool_state():
    """Deploy key-pool health, read from the local proxy; no key material."""
    def go():
        try:
            import urllib.request
            req = urllib.request.Request("http://127.0.0.1:8899/pool/status",
                                         headers={"User-Agent": "flop-dash"})
            with urllib.request.urlopen(req, timeout=4) as fh:
                d = json.loads(fh.read().decode())
            last = (d.get("rotations") or [])[-1] if d.get("rotations") else None
            return {"up": True, "keys": len(d.get("keys") or []), "active": d.get("active"),
                    "tail": d.get("activeTail"), "rotations": len(d.get("rotations") or []),
                    "lastRotation": None if not last else
                    {"at": last.get("at"), "status": last.get("status"),
                     "body": (last.get("body") or "")[:90]}}
        except Exception as exc:
            return {"up": False, "error": str(exc)[:80]}
    return cached("poolhealth", 60, go)


def snapshot():
    ch = channels()
    return {"at": int(time.time()), "address": ADDRESS, "balanceFlop": balance(), "fee": fees(),
            "channels": ch, "journal": journal(), "claim": claim_state(),
            "workers": workers(), "poolSize": len(miner_pool()), "faucet": faucet(),
            "vouchers": vouchers(), "pool": pool_state()}


def miner_pool():
    def go():
        try:
            return miners_mod.candidates(999)
        except Exception:
            return []
    return cached("pool", 60, go)


def offer_counts(pool, limit=80):
    import concurrent.futures as cf
    now = time.time()
    key = "offercounts"
    with _lock:
        store = _cache.get(key, (0, {}))[1]
    todo = [m for m in pool[:limit] if now - store.get(m["miner"], (0, 0))[0] > 120]

    def one(m):
        raw = (m.get("modelHash") or "").lower().replace("0x", "")
        try:
            n, _ = miners_mod.offer_count(m["miner"], raw, None)
        except Exception:
            n = 0
        return m["miner"], (now, n)

    if todo:
        with cf.ThreadPoolExecutor(max_workers=8) as ex:
            for miner, val in ex.map(one, todo):
                store[miner] = val
        with _lock:
            _cache[key] = (now, store)
    return [dict(m, offers=store.get(m["miner"], (0, 0))[1]) for m in pool[:limit]]


_cap_cache = {}


def capacity_map(pool, limit=80):
    import concurrent.futures as cf
    now = time.time()
    head = pool[:limit]
    todo = [m for m in head if now - _cap_cache.get(m["endpoint"], (0, ""))[0] > 90]

    def one(m):
        try:
            return m["endpoint"], (now, miners_mod.capacity(m["endpoint"]))
        except Exception:
            return m["endpoint"], (now, "down")

    if todo:
        with cf.ThreadPoolExecutor(max_workers=8) as ex:
            for ep, val in ex.map(one, todo):
                _cap_cache[ep] = val
    return [dict(m, capacity=_cap_cache.get(m["endpoint"], (0, "?"))[1]) for m in head]


def settles_map():
    def go():
        try:
            return miners_mod.recent_settles()
        except Exception:
            return {}
    return cached("settles", 45, go)


def slim_miners():
    pool = capacity_map(offer_counts(miner_pool()))
    sm = settles_map()
    out = [{"miner": m["miner"], "name": m.get("name"), "model": m["slug"],
             "escrow": round(m["min_escrow"], 4), "offers": m.get("offers"),
             "free_slots": m.get("capacity_free_slots"), "latency_ms": m.get("latencyMs"),
             "endpoint": m["endpoint"], "max_turns": m.get("maxTurns"),
             "capacity": m.get("capacity"), "settles": sm.get(m["miner"], 0)} for m in pool]
    out.sort(key=lambda x: (-(x.get("settles") or 0), x.get("capacity") != "ok", x.get("escrow") or 9))
    return out


JOB_LOG = {"job": LOGS + "/spend-sdk.log", "cli": LOGS + "/spend-run.log",
           "sdk": LOGS + "/spend-sdk.log", "reclaim": LOGS + "/reclaim.log",
           "claim": LOGS + "/claim.log", "session": LOGS + "/sdk-session.log"}

# ---------------------------------------------------------------- voucher board (G_n model)

BOARD_HTML = WORK + "/board.html"
LEADERBOARD_FILE = WORK + "/leaderboard.json"
BOXES_FILE = WORK + "/boxes.json"


def _board_boxes():
    try:
        with open(BOXES_FILE, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return []


def _board_name(box):
    nm = str(box.get("name", "?"))
    if "(" in nm and ")" in nm:
        return nm.split("(", 1)[1].split(")", 1)[0].strip()
    return nm.strip()


def _board_get(url, timeout=60):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.load(r)
    except Exception:
        return None


BOARD_LAST_FILE = WORK + "/board_last.json"
try:
    BOARD_LAST = json.load(open(BOARD_LAST_FILE, "r", encoding="utf-8"))
except Exception:
    BOARD_LAST = {"wallets": {}, "block": None}
_BOARD = {"data": None, "at": 0.0, "busy": False}
_BOARD_LOCK = threading.Lock()


INGEST_FILE = WORK + "/logs/chain-settles-ingest.jsonl"


def _ingest_rows():
    """Settlements pushed by the local PC chain tracker (POST /api/chain-ingest) — deduped by channelId."""
    out = {}
    try:
        with open(INGEST_FILE, "r", errors="replace") as fh:
            lines = fh.read().splitlines()[-6000:]
        for ln in lines:
            try:
                r = json.loads(ln)
            except Exception:
                continue
            a = r.get("agent"); cid = r.get("channelId")
            if not a or not cid:
                continue
            out.setdefault(a, {})[cid] = r
    except Exception:
        pass
    return out


def _board_collect():
    """One round-trip to the 4 boxes (parallel): /api/status + /api/settled (they cache internally)."""
    boxes = _board_boxes()
    ing = _ingest_rows()
    now_ms = int(time.time() * 1000)
    buckets = [now_ms - (24 - k) * 3600 * 1000 for k in range(24)] + [now_ms]

    def one(b):
        base = str(b.get("url", "")).rstrip("/")
        tok = urllib.parse.quote(str(b.get("token", "")))
        st = _board_get(base + "/api/status?t=" + tok, timeout=12)
        sd = _board_get(base + "/api/settled?t=" + tok, timeout=25)
        return b, st, sd

    import concurrent.futures as cf
    with cf.ThreadPoolExecutor(max_workers=8) as ex:
        got = list(ex.map(one, boxes))

    out = {"wallets": [], "history": {"buckets": buckets, "series": {}}, "totals": {}, "our": {}}
    for bi, (b, st, sd) in enumerate(got):
        name = _board_name(b)
        if not st:
            prev = BOARD_LAST["wallets"].get(name)
            if prev:
                p = dict(prev)
                p["stale"] = True
                p["idx"] = bi
                out["wallets"].append(p)
                if p.get("addr"):
                    out["our"][p["addr"]] = name
            continue
        if not sd or sd.get("error"):
            # st answered but /api/settled did not: keep last good wallet snapshot instead of
            # recomputing 24h series/tiers from an empty channel list (which would zero the sparkline)
            prev = BOARD_LAST["wallets"].get(name)
            if prev:
                p = dict(prev)
                p["stale"] = True
                p["idx"] = bi
                out["wallets"].append(p)
                if p.get("addr"):
                    out["our"][p["addr"]] = name
            continue
        chs = list((sd or {}).get("channels") or [])
        _addr0 = (sd or {}).get("address") or ""
        _ing = ing.get(_addr0) or {}
        _have = set(c.get("channelId") for c in chs if c.get("channelId"))
        _extra = [r for cid, r in _ing.items() if cid not in _have]
        for r in _extra:
            chs.append({"channelId": r.get("channelId"), "atMs": int(r.get("at") or 0),
                        "voucher": float(r.get("voucher") or 0), "gn": int(r.get("gn") or 0),
                        "turns": None, "model": r.get("model")})
        _xv = sum(float(r.get("voucher") or 0) for r in _extra)
        _xg = sum(int(r.get("gn") or 0) for r in _extra)
        act = (sd or {}).get("active") or []
        vl = sorted((int(c.get("atMs") or 0), float(c.get("voucher") or 0), int(c.get("gn") or 0)) for c in chs)
        series = []
        cser = []
        gser = []
        j = 0
        acc = 0.0
        accg = 0
        for bkt in buckets:
            while j < len(vl) and vl[j][0] <= bkt:
                acc += vl[j][1]
                accg += vl[j][2]
                j += 1
            series.append(round(acc, 4))
            cser.append(j)
            gser.append(accg)
        tiers = {}
        vhist = [0, 0, 0, 0, 0, 0]
        for c in chs:
            tt = c.get("turns")
            key = str(int(tt)) if tt else "?"
            ent = tiers.setdefault(key, {"n": 0, "v": 0.0})
            ent["n"] += 1
            ent["v"] = round(ent["v"] + float(c.get("voucher") or 0), 4)
            vv = float(c.get("voucher") or 0)
            if vv < 0.05: vhist[0] += 1
            elif vv < 0.12: vhist[1] += 1
            elif vv < 0.17: vhist[2] += 1
            elif vv < 0.21: vhist[3] += 1
            elif vv < 0.24: vhist[4] += 1
            else: vhist[5] += 1
        addr = (sd or {}).get("address") or ""
        if addr:
            out["our"][addr] = name
        w = {"name": name, "idx": bi, "addr": addr, "balance": float(st.get("balance") or 0),
             "vouchers": round(float(st.get("vouchers") or 0) + _xv, 4), "gn": int(st.get("gn") or 0) + _xg,
             "settled": int(st.get("settled") or 0) + len(_extra), "active": len(act),
             "act_escrow": round(sum(float(a.get("escrowFlop") or 0) for a in act), 2),
             "spark": series, "cspark": cser, "gspark": gser, "tiers": tiers, "vhist": vhist, "stale": False}
        BOARD_LAST["wallets"][name] = w
        out["wallets"].append(w)
        out["history"]["series"][name] = series
        if sd and sd.get("block"):
            BOARD_LAST["block"] = max(BOARD_LAST["block"] or 0, int(sd["block"]))
    tv = sum(w["vouchers"] for w in out["wallets"])
    tg = sum(w["gn"] for w in out["wallets"])
    ts = sum(w["settled"] for w in out["wallets"])
    tb = sum(w["balance"] for w in out["wallets"])
    ta = sum(w["active"] for w in out["wallets"])
    try:
        fb = float(journal().get("feeFlop") or 0)
    except Exception:
        fb = 0.0
    out["totals"] = {"vouchers": round(tv, 4), "gn": tg, "settled": ts, "balance": round(tb, 2), "active": ta, "fee_burnt": round(fb, 2)}
    try:
        out["fx"] = json.load(open(WORK + "/lb/fx.json"))
    except Exception:
        pass
    out["block"] = BOARD_LAST["block"]
    try:
        with open(BOARD_LAST_FILE, "w", encoding="utf-8") as fh:
            json.dump(BOARD_LAST, fh)
    except Exception:
        pass
    return out


def _board_scan_progress():
    """Live scan progress from the newest lbscan log tail, for the % bar."""
    import re as _re
    for name in ("lbscan6.log", "lbscan5.log", "lbscan2.log"):
        try:
            with open(LOGS + "/" + name, "r", encoding="utf-8", errors="ignore") as fh:
                tail = fh.read()[-6000:]
        except OSError:
            continue
        m = None
        for m in _re.finditer(r"\[(pass \d+ )?(\d+) s\] (\d+)/(\d+) pages.*?db \d+ \(([0-9.]+)%\).*?([0-9.]+) p/s", tail):
            pass
        if m:
            ps, secs, done, total = m.group(1) or "", int(m.group(2)), int(m.group(3)), int(m.group(4))
            pct, rate = float(m.group(5)), float(m.group(6))
            return {"progress": min(99.9, pct), "pages": done, "pages_total": total,
                    "rate": rate, "elapsedS": secs, "pass": ps.strip() or "pass 1",
                    "etaMin": round((total - done) / rate / 60) if rate else None}
    return None


def _cov_ratio():
    try:
        return float(json.load(open("/data/workspace/flop/lb/coverage.json")).get("gn_ratio") or 0)
    except Exception:
        return 0



def _cov_supply():
    """Agent/miner voucher supply from the live coverage target (G_n x 2e-8; miners 85% after fee)."""
    try:
        cov = json.load(open("/data/workspace/flop/lb/coverage.json"))
        tgt = float(cov.get("target") or 0)
        if tgt > 0:
            return {"agents": tgt * 2e-8, "miners": tgt * 2e-8 * 0.85,
                    "source": "coverage target G_n x 2e-8", "at": int(cov.get("at") or 0)}
    except Exception:
        pass
    return None



def _traffic_json():
    """Live explorer traffic payload; falls back to lb/market.json (refreshed by sync_market.timer)."""
    try:
        req = urllib.request.Request("https://testnet.flopscan.io/api/settlement-traffic?window=30d",
                                     headers={"user-agent": "flopdash/1"})
        j = json.loads(urllib.request.urlopen(req, timeout=12).read())
        if float(j.get("workGn") or 0) > 0:
            j["_src"] = "live"
            return j
    except Exception:
        pass
    try:
        m = json.load(open("/data/workspace/flop/lb/market.json"))
        if float(m.get("workGn") or 0) > 0:
            age = max(0, int(time.time() - float(m.get("savedAt") or 0)))
            m["_src"] = "cache %dm" % (age // 60)
            return m
    except Exception:
        pass
    return None


def _traffic_leaderboard(our):
    """Live whole-life leaders from the explorer traffic endpoint (same source as the bot)."""
    try:
        j = _traffic_json() or {}
        tot = float(j.get("workGn") or 0)
        agl = (j.get("agent") or {}).get("leaders")
        if tot <= 0 or not isinstance(agl, list) or not agl:
            return None
        def conv(rows):
            rows = sorted(rows, key=lambda x: -float(x.get("workGn") or 0))
            out = []
            for i, r in enumerate(rows, 1):
                g = float(r.get("workGn") or 0)
                a = r.get("address")
                row = {"rank": i, "addr": a, "gn": int(g), "voucher": g * 2e-8, "sessions": 0,
                       "share": (g / tot) * 100}
                if our.get(a):
                    row["ours"] = our[a]
                out.append(row)
            return out
        def merge(rows, key, tot):
            seen = {r["addr"] for r in rows}
            out = list(rows)
            try:
                tl = json.load(open("/data/workspace/flop/lb/top100.json"))
            except Exception:
                tl = {}
            for a, g, n in (tl.get(key) or []):
                if not a or a in seen:
                    continue
                row = {"rank": 0, "addr": a, "gn": int(g), "voucher": float(g) * 2e-8,
                       "sessions": int(n), "share": (float(g) / tot) * 100}
                if our.get(a):
                    row["ours"] = our[a]
                out.append(row)
                seen.add(a)
            # our live overlay
            try:
                bx = json.load(open(WORK + "/boxes.json"))
            except Exception:
                bx = []
            _ov = {}
            def _grab(item):
                a2, n2 = item
                b2 = next((x for x in bx if x.get("name") == n2), None)
                if not b2:
                    return
                try:
                    u2 = str(b2["url"]).rstrip("/") + "/api/status" + ("?t=" + str(b2.get("token") or "") if b2.get("token") else "")
                    s2 = json.loads(urllib.request.urlopen(u2, timeout=12).read())
                    _ov[a2] = float(s2.get("vouchers") or 0)
                except Exception:
                    pass
            try:
                import concurrent.futures as cf
                with cf.ThreadPoolExecutor(max_workers=8) as ex:
                    list(ex.map(_grab, list((our or {}).items())))
            except Exception:
                pass
            for addr, name in (our or {}).items():
                v = _ov.get(addr, 0)
                if v <= 0:
                    continue
                row = next((r for r in out if r["addr"] == addr), None)
                if row is None:
                    row = {"rank": 0, "addr": addr, "gn": int(v / 2e-8), "voucher": v, "sessions": 0,
                           "share": (int(v / 2e-8) / tot) * 100 if tot else 0}
                    out.append(row)
                else:
                    row["voucher"] = v
                    row["gn"] = int(v / 2e-8)
                    row["share"] = (int(v / 2e-8) / tot) * 100 if tot else 0
                row["ours"] = name
            out.sort(key=lambda r: -float(r.get("gn") or 0))
            for i, r in enumerate(out, 1):
                r["rank"] = i
            return out[:100]
        return {
            "progress": 100, "at": int(time.time() * 1000),
            "supply": {"agents": tot * 2e-8, "miners": tot * 2e-8 * 0.85},
            "count": {"agents": int((j.get("agent") or {}).get("count") or 0),
                      "miners": int((j.get("miner") or {}).get("count") or 0)},
            "agents": merge(conv(agl), "agents", tot),
            "miners": merge(conv((j.get("miner") or {}).get("leaders") or []), "miners", tot),
            "source": "explorer traffic 30d" + ("" if j.get("_src") == "live" else " (%s)" % j.get("_src")) + " + local scan" + ((" (%d%% gn)" % int(round(100 * _cov_ratio()))) if _cov_ratio() else ""), "scan": False,
        }
    except Exception:
        return None



def _top100_leaderboard(our):
    """Leaderboard from our own scan (lb/top100.json) while the explorer traffic endpoint is down."""
    try:
        tl = json.load(open("/data/workspace/flop/lb/top100.json"))
    except Exception:
        return None
    ag = tl.get("agents") or []
    mn = tl.get("miners") or []
    if not ag:
        return None
    cs = _cov_supply() or {}
    tot = (cs.get("agents") or 0) / 2e-8
    if tot <= 0:
        tot = sum(float(x[1]) for x in ag) + sum(float(x[1]) for x in mn)

    def conv(rows):
        out = []
        for i, r in enumerate(rows, 1):
            a = r[0]
            g = float(r[1] or 0)
            n = int(r[2]) if len(r) > 2 else 0
            row = {"rank": i, "addr": a, "gn": int(g), "voucher": g * 2e-8, "sessions": n,
                   "share": (g / tot) * 100 if tot else 0}
            if our and our.get(a):
                row["ours"] = our[a]
            out.append(row)
        return out

    agents = conv(ag)
    miners = conv(mn)
    # live overlay for our wallets (the scan db lags behind settled log numbers)
    try:
        bx = json.load(open(WORK + "/boxes.json"))
        live = {}
        for b2 in bx:
            try:
                q = ("?t=" + str(b2.get("token") or "")) if b2.get("token") else ""
                st2 = json.loads(urllib.request.urlopen(str(b2["url"]).rstrip("/") + "/api/status" + q, timeout=8).read())
                live[str(b2.get("name"))] = float(st2.get("vouchers") or 0)
            except Exception:
                pass
        for row in agents:
            nm = row.get("ours")
            if nm and live.get(nm, 0) > 0:
                v = live[nm]
                row["voucher"] = v
                row["gn"] = int(v / 2e-8)
                row["share"] = (row["gn"] / tot) * 100 if tot else 0
        agents.sort(key=lambda r: -float(r.get("gn") or 0))
        for i, r in enumerate(agents, 1):
            r["rank"] = i
    except Exception:
        pass
    _r = _cov_ratio()
    return {"progress": 100, "at": int(tl.get("at") or 0) * 1000,
            "supply": {"agents": tot * 2e-8, "miners": tot * 2e-8 * 0.85},
            "count": {"agents": len(ag), "miners": len(mn)},
            "agents": agents, "miners": miners,
            "partial": True,
            "note": "PARTIAL — local scan only (%.0f%% coverage, explorer traffic is down): other agents' vouchers are a lower bound, the real top-10 bar is higher" % (_r * 100 if _r else 0),
            "source": "local lb scan top100 + live overlay (explorer traffic down)", "scan": False}

def _board_leaderboard(our):
    tl = _traffic_leaderboard(our)
    if tl:
        return tl
    t100 = _top100_leaderboard(our)
    if t100:
        return t100
    try:
        with open(LEADERBOARD_FILE, "r", encoding="utf-8") as fh:
            lb = json.load(fh)
    except Exception:
        lb = {"progress": 0, "agents": [], "miners": []}
        sp = _board_scan_progress()
        if sp:
            lb.update(sp)
            lb["scan"] = True
        return lb
    for key in ("agents", "miners"):
        for r in lb.get(key) or []:
            nm = our.get(r.get("addr"))
            if nm:
                r["ours"] = nm
    _cs = _cov_supply()
    if _cs:
        lb["supply"] = {"agents": _cs["agents"], "miners": _cs["miners"]}
        lb["supply_source"] = _cs["source"]
        lb["supply_at"] = _cs["at"]
    lb["progress"] = int(lb.get("progress", 100))
    try:
        if True:
            _tk = ""
            try:
                _tk = json.load(open(BOXES_FILE))[0].get("token", "") or ""
            except Exception:
                pass
            st = json.load(urllib.request.urlopen("http://127.0.0.1:3000/api/status" + ("?t=" + urllib.parse.quote(_tk) if _tk else ""), timeout=8))
            lv = float(st.get("vouchers") or 0)
            if lv > 0:
                for r in lb.get("agents") or []:
                    if r.get("ours") == _main_name():
                        r["voucher_scan"] = r.get("voucher")
                        r["voucher"] = round(lv, 2)
                lb["note"] = "scan partial — main live %.2f vouchers" % lv
    except Exception:
        pass
    sp = _board_scan_progress()
    if sp and sp.get("progress", 100) < 99.9:
        lb.update(sp)          # a full-chain scan is still running: show live progress, not a stale 100%
        lb["scan"] = True
    return lb


def _board_refresh():
    try:
        d = _board_collect()
        our = d.pop("our", {})
        d["atWib"] = time.strftime("%H:%M:%S", time.gmtime(time.time() + 7 * 3600)) + " WIB"
        with _BOARD_LOCK:
            prev = _BOARD["data"] or {}
            if prev.get("leaderboard"):
                d["leaderboard"] = prev["leaderboard"]
            elif not d.get("leaderboard"):
                d["leaderboard"] = {"agents": [], "miners": []}
            _BOARD["data"] = d
            _BOARD["at"] = time.time()   # publish wallet numbers first; leaderboard follows
        try:
            lb = _board_leaderboard(our)
            with _BOARD_LOCK:
                if _BOARD["data"] is d:
                    d["leaderboard"] = lb
        except Exception:
            pass
    except Exception:
        pass
    finally:
        with _BOARD_LOCK:
            _BOARD["busy"] = False


def board_payload():
    """Stale-while-revalidate: answer instantly from the last payload, refresh in background."""
    now = time.time()
    with _BOARD_LOCK:
        cur = _BOARD["data"]
        age = now - _BOARD["at"]
        if cur is not None and age < 1:
            return cur
        if not _BOARD["busy"]:
            _BOARD["busy"] = True
            threading.Thread(target=_board_refresh, daemon=True).start()
    if cur is not None:
        out = dict(cur)
        out["ageS"] = int(age)
        return out
    t0 = time.time()
    while time.time() - t0 < 2:
        time.sleep(0.5)
        with _BOARD_LOCK:
            if _BOARD["data"] is not None:
                return _BOARD["data"]
    return {"wallets": [], "leaderboard": {"agents": [], "miners": []}, "history": {"buckets": []}, "totals": {}, "warming": True}

class Handler(BaseHTTPRequestHandler):
    server_version = "flopdash"
    sys_version = ""

    def _action_auth(self):
        """Money/state actions need the ACTION token, sent only as a header (never in a URL)."""
        want = action_token()
        if not want:
            return False
        got = self.headers.get("X-Action-Token", "") or self.headers.get("X-Flop-Action", "")
        return bool(got) and hmac.compare_digest(got, want)

    def _auth(self):
        want = token()
        if not want:
            return False
        got = self.headers.get("X-Dash-Token", "")
        if not got:
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            for pair in query.split("&"):
                k, _, v = pair.partition("=")
                if k == "t":
                    got = urllib.parse.unquote(v)
                    break
        return bool(got) and hmac.compare_digest(got, want)

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Robots-Tag", "noindex")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _j(self, obj, code=200):
        self._send(code, json.dumps(obj).encode(), "application/json")

    def do_GET(self):
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if not self._auth():
            self._send(403, b"forbidden", "text/plain")
            return
        if path == "/api/state":
            self._j(snapshot())
            return
        if path == "/api/miners":
            self._j(slim_miners())
            return
        if path == "/api/doctor":
            try:
                self._j(json.load(open("/data/workspace/flop/lb/doctor.json")))
            except Exception as e:
                self._j({"error": str(e)[:80]})
            return
        if path == "/api/prompt":
            self._j({"prompt": prompt_pack(1)[0], "at": int(time.time())})
            return
        if path == "/api/spenders":
            self._j(spenders())
            return
        if path == "/api/channels":
            self._j(channels())
            return
        if path == "/api/logs":
            query = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            job = (query.get("job", ["job"])[0] or "job").lower()
            try:
                n = max(1, min(500, int(query.get("lines", ["160"])[0])))
            except (TypeError, ValueError):
                self._send(400, b"lines must be an integer", "text/plain")
                return
            if job == "global":
                rows = (spenders().get("rows") or [])[:40]
                txt = "\n".join(
                    "%s  %s…→ %s…  escrow %s  gn %s  paid %s  ch %s" % (
                        time.strftime("%H:%M:%S", time.gmtime((r.get("at") or 0) / 1000)) if r.get("at") else "--:--:--",
                        (r.get("agent") or "")[:10], (r.get("miner") or "")[:8],
                        r.get("escrowFlop"), r.get("gn"), r.get("paidFlop"), r.get("channel")) for r in rows)
                self._j({"job": "global", "text": txt or "no recent settlements"})
                return
            path_log = JOB_LOG.get(job, JOB_LOG["job"])
            self._j({"job": job, "path": path_log, "text": "\n".join(lines(path_log, n)) or "—"})
            return
        if path == "/board":
            try:
                with open(BOARD_HTML, "rb") as fh:
                    html = fh.read()
            except OSError:
                html = b"<h1>board.html missing</h1>"
            self._send(200, html, "text/html; charset=utf-8")
            return
        if path == "/api/board":
            self._j(board_payload())
            return
        if path == "/board-banner.jpg":
            try:
                with open(WORK + "/banner.jpg", "rb") as fh:
                    data = fh.read()
            except OSError:
                self._send(404, b"not found", "text/plain")
                return
            self._send(200, data, "image/jpeg")
            return
        self._send(200, PAGE.encode(), "text/html; charset=utf-8")

    def do_POST(self):
        path = self.path.split("?", 1)[0].rstrip("/")
        if not self._action_auth():
            self._send(403, b"forbidden", "text/plain")
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n < 0 or n > MAX_BODY:
                self._send(413, b"payload too large", "text/plain")
                return
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        except ValueError:
            body = {}
        env = dict(os.environ)
        try:
            with open(WORK + "/.keypass", "r", encoding="utf-8") as fh:
                env["FLOP_KEY_PASSWORD"] = fh.read().strip()
        except OSError:
            pass
        env["PATH"] = "/data/home/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"

        if path == "/api/spend":
            engine = (body.get("engine") or "sdk").lower()
            try:
                sessions = max(1, min(10, int(body.get("sessions") or 1)))
                escrow = max(0.425, min(100.0, float(body.get("escrow") or 2)))
                tokens = max(64, min(1024, int(body.get("tokens") or 1024)))  # C-H3: 1024 is the network ceiling
                ceiling = max(20.0, min(100.0, float(body.get("fee_ceiling") or 100)))
            except (TypeError, ValueError):
                self._send(400, b"numeric fields must be numbers", "text/plain")
                return
            if not all(isinstance(v, (int, float)) and v == v for v in (sessions, escrow, tokens, ceiling)):
                self._send(400, b"numeric fields must be finite numbers", "text/plain")
                return
            prompt = (body.get("prompt") or "").strip()
            mode = (body.get("prompt_mode") or "auto").lower()
            if mode == "manual" and len(prompt) < 10:
                self._send(400, b"manual prompt too short", "text/plain")
                return
            cap = round(sessions * (escrow + 2), 2)
            # C-H3: the helper scripts live outside the repo — refuse clearly instead of failing per click
            _helper = WORK + ("/spend.py" if engine == "cli" else "/spend_sdk.py")
            if not os.path.exists(_helper):
                self._send(503, ("spend helper missing: %s" % _helper).encode(), "text/plain")
                return
            if engine == "cli":
                cmd = [sys.executable, WORK + "/spend.py", "--sessions", str(sessions),
                       "--escrow", str(escrow), "--max-tokens", str(tokens),
                       "--cap-flop", str(cap), "--minutes", "180"]
                if mode == "manual":
                    cmd += ["--prompt", prompt]
                log, target = LOGS + "/spend-run.log", "spend-run.log"
            else:
                cmd = [sys.executable, WORK + "/spend_sdk.py", "--sessions", str(sessions),
                       "--escrow", str(escrow), "--max-tokens", str(tokens),
                       "--fee-ceiling", str(ceiling),                       "--timeout", "600", "--cap-flop", str(cap),
                       "--max-multiplier", str(ceiling),
                       "--escrow-cap", str(max(escrow, min(100.0, float(body.get("escrow_cap") or max(escrow, 1.5))))),
                       "--wait-minutes", str(max(25, int(body.get("wait_minutes") or 25)))]
                if mode == "manual":
                    cmd += ["--prompt", prompt]
                if body.get("miner") and body.get("endpoint") and body.get("model"):
                    cmd += ["--miner", str(body["miner"]), "--endpoint", str(body["endpoint"]),
                            "--model", str(body["model"])]
                log, target = LOGS + "/spend-sdk.log", "spend-sdk.log"
            with open(log, "ab") as fh:
                fh.write(("\n=== %s %s engine=%s sessions=%s escrow=%s tokens=%s ceiling=%s mode=%s\n"
                          % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), ADDRESS[:8],
                             engine, sessions, escrow, tokens, ceiling, mode)).encode())
                subprocess.Popen(cmd, stdout=fh, stderr=subprocess.STDOUT, env=env, cwd=WORK,
                                 start_new_session=True)
            self._send(200, ("%s: %d session(s) · escrow %s · tokens %d · %s prompt"
                             % (engine, sessions, escrow, tokens, mode)).encode(), "text/plain")
            return

        if path == "/api/reclaim":
            with open(LOGS + "/reclaim.log", "ab") as fh:
                subprocess.Popen([sys.executable, WORK + "/reclaim.py"], stdout=fh,
                                 stderr=subprocess.STDOUT, env=env, cwd=WORK, start_new_session=True)
            self._send(200, b"reclaim pass queued", "text/plain")
            return

        if path == "/api/finalize":
            cid = (body.get("channel") or "").strip()
            if not re.fullmatch(r"0x[0-9a-fA-F]{64}", cid):
                self._send(400, b"bad channel id", "text/plain")
                return
            def run_finalize():
                try:
                    p = subprocess.run([FLOP, "--network", "testnet", "--keystore", WORK + "/wallet.json",
                                        "--password-env", "FLOP_KEY_PASSWORD", "--output", "agent",
                                        "channel", "finalize", cid, "--json"],
                                       capture_output=True, text=True, env=env, timeout=900)
                    out = ((p.stdout or "") + (p.stderr or "")).strip()
                except Exception as exc:
                    out = "finalize error: %s" % exc
                with open(LOGS + "/reclaim.log", "a", encoding="utf-8") as fh:
                    fh.write("\n[%s] finalize %s -> %s\n"
                             % (time.strftime("%H:%M:%SZ", time.gmtime()), cid, out[:500]))
            threading.Thread(target=run_finalize, daemon=True).start()
            self._send(200, ("finalize queued for " + cid[:14] + "… (watch the reclaim log)").encode(), "text/plain")
            return

        if path == "/api/claim":
            with open(LOGS + "/claim.log", "ab") as fh:
                fh.write(("\n=== claim job start %s\n" % time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())).encode())
                subprocess.Popen([sys.executable, WORK + "/claim_job.py", "--minutes", "30"],
                                 stdout=fh, stderr=subprocess.STDOUT, env=env, cwd=WORK,
                                 start_new_session=True)
            st = claim_state()
            self._send(200, ("claim job started · nonce %s · %d earlier attempts"
                             % (st.get("nonce") or "new", len(st.get("attempts") or []))).encode(), "text/plain")
            return

        self._send(404, b"not_found", "text/plain")

    def log_message(self, fmt, *args):
        pass


def _warmer():
    """keep the snapshot caches hot: a cold /api/state walks the chain for ~60-80 s"""
    while True:
        try:
            snapshot()
        except Exception:
            pass
        time.sleep(45)


if __name__ == "__main__":
    threading.Thread(target=_warmer, daemon=True).start()
    threading.Thread(target=_board_refresh, daemon=True).start()
    ThreadingHTTPServer((BIND, PORT), Handler).serve_forever()
