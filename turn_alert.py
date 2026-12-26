#!/usr/bin/env python3
"""Telegram alerts for FLOP sessions: only the LAST turn, and settlement.

Watches /data/workspace/flop/logs/{long-session,snipe}-*.log

  [session_offer 19:09:54] turn 6/6 done gN=1875781 aggregate=11254686 ms=60190
      -> only when cur == tot (full turns), deleted after TURN_TTL_S (default 10s)

  {"ok":true,"mode":"offer-session",...,"gn":"16983970","escrowFlop":63.01,"turns":31,...}
      -> settlement notice, deleted after SETTLE_TTL_S (default 60s)

Env: FLOP_LABEL (wallet name), ALERT_TTL_S (turn ttl, default 10),
     SETTLE_TTL_S (settle ttl, default 60).
State: /data/workspace/flop/turn_alert_state.json (byte offsets per log file).
"""
import fcntl
import glob
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

STATE = "/data/workspace/flop"
LOGDIR = os.path.join(STATE, "logs")
TG = os.path.join(STATE, "tg")
STATE_FILE = os.path.join(STATE, "turn_alert_state.json")
LABEL = os.environ.get("FLOP_LABEL", "wallet")
TURN_TTL = float(os.environ.get("ALERT_TTL_S", "10"))
SETTLE_TTL = float(os.environ.get("SETTLE_TTL_S", "180"))
TURN_ALERTS = os.environ.get("FLOP_TURN_ALERTS", "0") == "1"

LINE = re.compile(r"\[session_offer (\d\d):(\d\d):(\d\d)\] turn (\d+)/(\d+) done gN=(\d+) aggregate=(\d+) ms=(\d+)")


def api(method, payload):
    token = open(os.path.join(TG, "token")).read().strip()
    req = urllib.request.Request(
        "https://api.telegram.org/bot%s/%s" % (token, method),
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


def chat_id():
    return open(os.path.join(TG, "chat")).read().strip()


def send_retry(text, silent=True):
    """sendMessage with 3 attempts (Telegram occasionally drops TLS in the sandbox)."""
    last = None
    for i in range(3):
        try:
            r = api("sendMessage", {
                "chat_id": chat_id(), "text": text,
                "parse_mode": "HTML", "disable_notification": bool(silent),
            })
            if r.get("ok"):
                return int(r["result"]["message_id"])
            last = r.get("description")
        except Exception as e:
            last = e
        time.sleep(2)
    raise RuntimeError("send failed: %s" % last)



def log_escrow(path):
    """escrow= value from the opening line of that session log (salvage JSON omits it)."""
    try:
        with open(path, "r", errors="replace") as fh:
            for i, ln in enumerate(fh):
                if i > 200:
                    break
                m = re.search(r"escrow=([0-9.]+)", ln)
                if m:
                    return float(m.group(1))
    except Exception:
        pass
    return None


def human(n):
    return "%.2fM" % (n / 1e6)


def wib(hh, mm, ss):
    h = (int(hh) + 7) % 24
    return "%02d:%02d:%02d" % (h, int(mm), int(ss))


def tag_of(path):
    b = os.path.basename(path)
    if b.startswith("long-session-"):
        return b[len("long-session-"):-4]
    if b.startswith("snipe-"):
        return b[len("snipe-"):-4]
    return b


def load_offsets():
    try:
        return json.load(open(STATE_FILE))
    except Exception:
        return {}


def save_offsets(o):
    tmp = STATE_FILE + ".tmp"
    json.dump(o, open(tmp, "w"))
    os.replace(tmp, STATE_FILE)


def main():
    lock = open(os.path.join(STATE, "turn_alert.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return  # another instance already running
    offsets = load_offsets()
    PEND_FILE = os.path.join(STATE, "turn_alert_pending.json")

    def load_pending():
        try:
            with open(PEND_FILE) as fh:
                return [tuple(x) for x in json.load(fh)]
        except Exception:
            return []

    def save_pending():
        try:
            tmp = PEND_FILE + ".tmp"
            with open(tmp, "w") as fh:
                json.dump(pending, fh)
            os.replace(tmp, PEND_FILE)
        except Exception:
            pass

    pending = load_pending()  # restore after restart
    first = True
    while True:
        # 1) scan logs for new lines (full-turn and settlement)
        try:
            files = glob.glob(os.path.join(LOGDIR, "long-session-*.log")) + glob.glob(os.path.join(LOGDIR, "snipe-*.log"))
            for f in files:
                try:
                    size = os.path.getsize(f)
                except OSError:
                    continue
                off = offsets.get(f)
                if off is None:
                    off = size if first else 0
                    offsets[f] = off
                if size < off:  # truncated / rotated
                    off = 0
                if size <= off:
                    continue
                with open(f, "rb") as fh:
                    fh.seek(off)
                    chunk = fh.read(size - off)
                # process only complete lines; keep the partial tail for the next pass
                nl = chunk.rfind(b"\n")
                if nl < 0:
                    continue
                body, consumed = chunk[:nl + 1], nl + 1
                new_off = off + consumed
                send_failed = False
                for raw in body.decode("utf8", "replace").splitlines():
                    raw = raw.strip()
                    if not raw:
                        continue
                    # --- settlement line (final JSON) ---
                    if raw.startswith('{"ok":true') and '"channelId"' in raw and '"gn"' in raw:
                        try:
                            d = json.loads(raw)
                            gn = int(d.get("gn") or d.get("aggregateGn") or 0)
                            if gn <= 0:
                                continue
                            st = d.get("settlement") or {}
                            vou = gn * 2e-8
                            escv = d.get("escrowFlop")
                            if escv is not None:
                                try: vou = min(float(escv), vou)
                                except Exception: pass
                            turns = d.get("turns") or d.get("turnsVerified") or "?"
                            mins = float(d.get("ms") or 0) / 60000.0
                            miner = str(d.get("miner") or "")
                            ep = str(d.get("endpoint") or "")
                            try:
                                from urllib.parse import urlparse
                                ep = urlparse(ep).netloc or ep
                            except Exception:
                                pass
                            esc = d.get("escrowFlop")
                            if esc is None:
                                esc = log_escrow(f)
                                if esc is not None:
                                    try: vou = min(float(esc), vou)
                                    except Exception: pass
                            mp = float(st.get("minerPaid") or 0) / 1e18
                            tx = str(st.get("txHash") or "")
                            ch = str(d.get("channelId") or "")
                            now_wib = time.strftime("%H:%M WIB", time.gmtime(time.time() + 7 * 3600))
                            lines = [
                                "<b>✅ SETTLED · %s</b> · %s" % (LABEL, now_wib),
                                "<b>%s</b> turn · %.1f min · %s" % (turns, mins, d.get("mode") or "?"),
                                "G_n <b>%s</b> → voucher <b>%.4f</b> (min escrow, tariff)" % ("{:,}".format(gn), vou),
                                "🤖 %s" % (d.get("model") or "?"),
                            ]
                            parts = []
                            if esc is not None:
                                parts.append("escrow %s FLOP" % esc)
                            if mp > 0:
                                parts.append("miner paid %.2f FLOP" % mp)
                            if parts:
                                lines.append(" · ".join(parts))
                            if miner:
                                lines.append("miner <code>%s…</code>%s" % (miner[:9], ("  ·  " + ep) if ep else ""))
                            if tx:
                                lines.append("tx <code>%s…%s</code>" % (tx[:10], tx[-4:]))
                            if ch:
                                lines.append("channel <code>%s…%s</code>" % (ch[:10], ch[-4:]))
                            text = "\n".join(lines)
                            mid = send_retry(text, False)
                            print("%s settle mid=%s %s" % (time.strftime("%H:%M:%S"), mid, tag_of(f)), flush=True)
                            pending.append((time.time() + SETTLE_TTL, chat_id(), mid))
                            save_pending()
                        except Exception as e:
                            print("settle parse/send fail:", e, flush=True)
                            send_failed = True
                        continue
                    # --- turn line: only alert when that was the last turn ---
                    m = LINE.search(raw)
                    if not m or not TURN_ALERTS:
                        continue
                    hh, mm, ss, cur, tot, gn, agg, ms = m.groups()
                    if cur != tot:
                        continue
                    text = (
                        "<b>%s</b> · turn %s/%s ✓ FULL\n"
                        "agg %s → est voucher <b>%.4f</b>\n"
                        "gN %s · %s WIB · %s"
                    ) % (LABEL, cur, tot, human(int(agg)), int(agg) * 2e-8,
                         human(int(gn)), wib(hh, mm, ss), tag_of(f))
                    try:
                        mid = send_retry(text, True)
                        print("%s full mid=%s %s" % (time.strftime("%H:%M:%S"), mid, tag_of(f)), flush=True)
                        pending.append((time.time() + TURN_TTL, chat_id(), mid))
                        save_pending()
                    except Exception as e:
                        print("send fail:", e, flush=True)
                        send_failed = True
                # only commit the read offset when every alert in this chunk was delivered:
                # a transient Telegram failure must not swallow the settlement/turn alert
                if not send_failed:
                    offsets[f] = new_off
            save_offsets(offsets)
        except Exception as e:
            print("scan error:", e, flush=True)
        first = False

        # 2) delete expired alerts
        now = time.time()
        keep = []
        for due, ch, mid in pending:
            if now >= due:
                try:
                    d = api("deleteMessage", {"chat_id": ch, "message_id": mid})
                    if not d.get("ok"):
                        desc = str(d.get("description") or "")
                        print("delete not ok:", desc, flush=True)
                        if 'not found' not in desc.lower():
                            keep.append((now + 5, ch, mid))
                except Exception as e:
                    print("delete fail:", e, flush=True)
                    keep.append((now + 5, ch, mid))
            else:
                keep.append((due, ch, mid))
        pending = keep
        save_pending()
        time.sleep(1.0)


if __name__ == "__main__":
    main()
