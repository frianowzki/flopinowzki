#!/usr/bin/env python3
"""Reclaim escrow stuck in compute channels.

Finds this wallet's channels that are force-settled/closed (payment LOCKED, escrow
not released) and runs the permissionless `flop channel finalize` on each. A
challenge window that has not passed yet is not an error: it is recorded and the
next run tries again.

Discovery uses the public explorer (fast, no signature). The finalize itself is a
signed transaction, so the keystore password is required.

Usage: reclaim.py [--dry-run] [--json]
Exit: 0 nothing to do or everything handled, 1 something failed and should be retried.
"""
import argparse
import json
import os
import subprocess
import sys
import time

WORK = "/data/workspace/flop"
FLOP_BIN = "/data/home/.npm-global/bin/flop"
KEYPASS = os.path.join(WORK, ".keypass")
KS = os.path.join(WORK, "wallet.json")
STATE = os.path.join(WORK, "state")
def _ks_address(path=KS):
    """Read the address from the keystore so discover and finalize always use the same wallet."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            j = json.load(fh)
        for k in ("address", "SS58", "ss58"):
            if isinstance(j.get(k), str) and j.get(k):
                return j[k]
        acct = (j.get("accounts") or [{}])[0]
        return acct.get("address") or ""
    except Exception:
        return ""


ADDRESS = _ks_address()
EXPLORER = "https://testnet.flopscan.io/api/compute-channels"
UA = "flop-reclaim/1.0"

# curator wants a finalize when the channel is settled by timeout/claim and the
# escrow has not been returned; "paymentStatus: LOCKED" is the signal that money
# is still sitting in the channel.
NEEDS_FINALIZE = {"closed", "force_settled", "force-settled", "settling"}


def fetch(status, attempts=6):
    """Explorer 503s are common; a blind read must not look like "nothing stuck".
    Follows pagination (hasMore) so rows past page 1 are not skipped."""
    import urllib.parse
    import urllib.request
    out, offset = [], 0
    for page in range(40):
        q = urllib.parse.urlencode({"agent": ADDRESS, "status": status, "limit": 100, "offset": offset})
        last = None
        got = None
        for i in range(attempts):
            try:
                req = urllib.request.Request(EXPLORER + "?" + q, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=25) as fh:
                    got = json.loads(fh.read().decode())
                break
            except Exception as exc:
                last = exc
                time.sleep(4 * (i + 1))
        if got is None:
            print(f"  discovery {status}: {last}", file=sys.stderr)
            return out, False
        rows = got.get("data", [])
        out.extend(rows)
        pg = got.get("pagination") or {}
        if not pg.get("hasMore") or not rows:
            break
        offset += len(rows)
    return out, True


def discover():
    """Returns (rows, blind). blind=True means a status query never answered, so
    'nothing to reclaim' cannot be claimed truthfully."""
    rows, seen, blind = [], set(), []
    for status in ("closed", "settled", "settling", "open"):
        batch, ok = fetch(status)
        if not ok:
            blind.append(status)
        for c in batch:
            if c["channelId"] in seen:
                continue
            seen.add(c["channelId"])
            rows.append(c)
    return rows, blind


def wants(row):
    status = (row.get("status") or "").lower()
    pay = (row.get("paymentStatus") or "").upper()
    if pay == "PAID":
        return False                      # money already went out, nothing stuck
    if status in NEEDS_FINALIZE:
        return True
    if status == "settled" and pay != "PAID":
        return True
    return False




# finalize fee scales with the runtime fee multiplier: measured 0.0742 FLOP at 1x,
# 7.4244 FLOP at 100x. At a surge a 1-4 FLOP escrow channel costs more to finalize
# than it returns, so skip it until the multiplier comes back down.
FINALIZE_BASE_FLOP = 0.07425
def fee_multiplier():
    try:
        p = subprocess.run(["node", os.path.join(WORK, "node", "fees.mjs")],
                           capture_output=True, text=True, timeout=60)
        return float(json.loads((p.stdout or "{}").strip().splitlines()[-1]).get("multiplier") or 0)
    except Exception:
        return 0.0

def pending_count():
    """own pending txs in the node pool - a pending tx blocks the wallet nonce lane
    (sessions waiting for the lane stall and the CLI finalize just stacks more)."""
    try:
        p = subprocess.run(["node", os.path.join(WORK, "node", "pendingcnt.mjs")],
                           capture_output=True, text=True, timeout=60)
        return int(json.loads((p.stdout or "{}").strip().splitlines()[-1]).get("pending") or 0)
    except Exception:
        return -1


def finalize(channel_id, dry_run):
    if dry_run:
        return {"dryRun": True, "channel": channel_id}
    cmd = [FLOP_BIN, "--network", "testnet", "--keystore", KS,
           "--password-env", "FLOP_KEY_PASSWORD", "--output", "agent",
           "channel", "finalize", channel_id, "--json"]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        return {"exitCode": 124, "timeout": True, "channel": channel_id}
    out = (p.stdout or "").strip()
    try:
        data = json.loads(out)
    except ValueError:
        data = {"raw": (out + (p.stderr or ""))[:600]}
    data["exitCode"] = p.returncode
    return data


def finalization_window(c):
    """Skip early finalization. Return None when this channel may proceed."""
    status = (c.get("status") or "").lower()
    if status != "settling":
        return None
    import urllib.request
    try:
        # The public voucher endpoint returns the explorer's finalized block.
        url = ("https://testnet.flopscan.io/api/accounts/" + ADDRESS + "/vouchers")
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=25) as fh:
            head = json.loads(fh.read().decode()).get("finalizedBlock")
        req = urllib.request.Request(
            EXPLORER + "/" + c["channelId"], headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=25) as fh:
            live = json.loads(fh.read().decode())
        end = live.get("challengeEnd")
        if (type(head) is not int or type(end) is not int
                or head < 0 or end < 0 or live.get("status") != "settling"):
            raise ValueError("missing or inconsistent finalized settlement data")
        if head < end:
            return {"skipped": True, "code": "NOT_DUE", "channel": c["channelId"],
                    "head": head, "challengeEnd": end, "blocksLeft": end - head}
        return None
    except Exception as exc:
        return {"skipped": True, "code": "FINALIZE_STATE_UNCONFIRMED",
                "channel": c["channelId"], "error": str(exc)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    os.makedirs(STATE, exist_ok=True)
    if not a.dry_run and not os.environ.get("FLOP_KEY_PASSWORD"):
        with open(KEYPASS, "r", encoding="utf-8") as fh:
            os.environ["FLOP_KEY_PASSWORD"] = fh.read().strip()

    rows, blind = discover()
    todo = [c for c in rows if wants(c)]
    results = []
    failed = 0
    skipped_fee = 0
    mult = fee_multiplier()
    timeouts_in_row = 0
    started = time.time()
    deadline = float(os.environ.get("RECLAIM_DEADLINE_S", "420"))
    for c in todo:
        if time.time() - started > deadline:
            print("  deadline %ds reached - %d of %d channels left for next pass"
                  % (int(deadline), len(todo) - len(results), len(todo)))
            break
        cid = c["channelId"]
        try:
            esc_flop = float(c.get("escrow") or 0) / 1e18
        except Exception:
            esc_flop = 0.0
        window = finalization_window(c)
        if window is not None:
            print(f"finalize {cid[:18]} skip: {json.dumps(window)}")
            skipped = window["code"] == "NOT_DUE"
            if not skipped:
                failed += 1
            results.append({"channel": cid, "status": c.get("status"), "ok": skipped, "result": window})
            continue
        if mult > 5 and esc_flop > 0 and esc_flop < FINALIZE_BASE_FLOP * mult * 1.05:
            print(f"finalize {cid[:18]}… skip: escrow {esc_flop:.2f} FLOP < fee {FINALIZE_BASE_FLOP*mult:.2f} FLOP (mult {mult:.0f}x)")
            skipped_fee += 1
            continue
        if not a.dry_run:
            pc = pending_count()
            if pc > 0:
                print(f"pending tx on wallet ({pc}) - stop this pass (nonce lane busy)")
                break
        print(f"finalize {cid[:18]}… status={c.get('status')} payment={c.get('paymentStatus')}")
        r = finalize(cid, a.dry_run)
        ok = r.get("exitCode", 1) == 0 or r.get("dryRun")
        if r.get("timeout"):
            timeouts_in_row += 1
            if timeouts_in_row >= 3:
                print("  3 finalize CLI timeouts in a row (pool congested / window pending) - stopping this pass so the timeout sweep can run")
                break
        else:
            timeouts_in_row = 0
        if not ok:
            failed += 1
        results.append({"channel": cid, "status": c.get("status"), "ok": ok, "result": r})
        print(f"  -> {'ok' if ok else 'retry later'} {json.dumps(r)[:200]}")

    extra = []
    rec = {"at": int(time.time()), "seen": len(rows), "needed": len(todo),
           "failed": failed, "blind": blind, "results": results, "extra": extra}
    with open(os.path.join(STATE, "reclaim.jsonl"), "a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec) + "\n")

    if a.json:
        print(json.dumps(rec, indent=2))
    else:
        note = f" (BLIND on: {','.join(blind)})" if blind else ""
        print(f"channels seen: {len(rows)}, needed finalize: {len(todo)}, failed: {failed}, skipped_fee: {skipped_fee}, mult: {mult:.0f}x{note}")
    if failed:
        return 1
    return 2 if blind else 0


if __name__ == "__main__":
    sys.exit(main())