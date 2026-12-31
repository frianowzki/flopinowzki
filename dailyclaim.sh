#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# dailyclaim.sh — take the whole faucet allowance in one burst instead of dribbling.
#
# What actually happens on a busy day: /limits reports queue.waiting in the hundreds, and every
# claim is answered 503 "capacity full, this attempt was not forwarded" until a slot frees. That
# is a queue, not a refusal - so the loop waits it out instead of giving up after a few tries.
# It stops only on the daily cap, a drained faucet, an edge rate limit, or its own wall clock.
#
# Refills are 2x finalized gross compute-channel spend, minimum 10 FLOP, capped at 1000 FLOP per
# account per rolling 24 h, so the burst is worth running only after the day's spend is done.
#
#   ./dailyclaim.sh            burst until capped, drained, or out of time
#   ./dailyclaim.sh --quiet    same, print only the summary line
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
# exported so every child (journal, pick, bal, vouchers) agrees on one state directory
export FLOP_STATE
export FLOP_DIR
set -uo pipefail
cd "$FLOP_DIR" || exit 1

QUIET=0; [ "${1:-}" = "--quiet" ] && QUIET=1
CFG=${FLOP_CONFIG:-config.json}
# the keystore follows config.json unless named explicitly
_cfg_ks() { python3 -c '
import json, os, sys
try:
    v = json.load(open(sys.argv[1]))["wallets"][0].get("keystore", "")
    print(v if os.path.isabs(v) or not v else os.path.join(os.path.dirname(sys.argv[1]) or ".", v))
except Exception: print("")' "$1" 2>/dev/null; }
KS=${FLOP_KEYSTORE:-$(_cfg_ks "$CFG")}
KS=${KS:-wallets/my-wallet.json}
LOG=$FLOP_STATE/logs/daily-claim.log
mkdir -p "$FLOP_STATE/logs"
GAP=35            # the faucet's own retry-after; faster provokes Cloudflare 1015
MAX_TRIES=200
MAX_MIN=60        # a queue of hundreds needs patience, but not forever
END=$(( $(date +%s) + MAX_MIN * 60 ))

BEFORE=$(node "$FLOP_DIR/bal.mjs" "$KS" 2>/dev/null | tail -1)
granted=0; tries=0; stop=""

while [ "$tries" -lt "$MAX_TRIES" ] && [ "$(date +%s)" -lt "$END" ]; do
  tries=$((tries + 1))
  out=$(node claim.mjs --config "$CFG" --once 2>&1 | tail -1)
  case "$out" in
    *"GRANT ok"*) granted=$((granted + 1));;
    *"not finalized yet"*) : ;;   # accepted, still pending: not a grant yet
    *finalized*|*granted*) granted=$((granted + 1));;
    *"daily cap"*|*"cap reached"*) stop="cap reached"; break;;
    *low_balance*) stop="faucet drained"; break;;
    *1015*|*"rate limited"*) stop="edge rate limit"; break;;
    *) : ;;   # 503 busy / network wobble: stay in the queue
  esac
  [ $((tries % 10)) = 0 ] && echo "  ... $tries attempts, $granted grant(s)" >&2
  sleep "$GAP"
done
[ -z "$stop" ] && stop="time horizon reached"

AFTER=$(node "$FLOP_DIR/bal.mjs" "$KS" 2>/dev/null | tail -1)
LINE="daily claim: $tries attempt(s), $granted grant(s), balance $BEFORE -> $AFTER FLOP - $stop"
echo "$LINE" >> "$LOG"
# --quiet keeps the line in the log only, so a cron tick with nothing to say says nothing
[ "$QUIET" = "1" ] || echo "$LINE"
exit 0
