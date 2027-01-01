#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# harvest.sh — the small-escrow loop: spend 1, take the 10 FLOP minimum, repeat.
#
# The refill pays max(10, 2x finalized gross spend) with a 1000 FLOP per-account rolling 24 h
# cap. Below 5 FLOP of spend the minimum wins, so a 1 FLOP session that settles turns into
# +10 back: the cheapest qualifying spend is the most profitable one. This loop does exactly
# that, and pays for one session only when the balance can cover it.
#
#   ./harvest.sh <cycles> [escrow] [claim_wait_minutes]
#
# It stops on: the daily cap, a drained faucet, an edge rate limit, a balance that cannot fund
# the next session, or the cycle count.
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
# exported so every child (journal, pick, bal, vouchers) agrees on one state directory
export FLOP_STATE
export FLOP_DIR
set -uo pipefail
cd "$FLOP_DIR" || exit 1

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
CYCLES=${1:-5}
ESCROW=${2:-1}
CLAIM_MIN=${3:-5}
case "$CLAIM_MIN" in ''|*[!0-9]*) CLAIM_MIN=5;; esac

fresh() { "$FLOP_DIR/balcached.sh" --fresh "$KS" 2>/dev/null | tail -1; }
balance() { node "$FLOP_DIR/bal.mjs" "$KS" 2>/dev/null | tail -1; }
vouchers() { node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1; }

# one qualifying claim, waiting out the faucet queue instead of giving up on the first 503
# one qualifying claim. Run the claimer's own loop for the window instead of spawning a fresh
# node every attempt: it keeps the nonce warm and follows the faucet's retry-after.
claim_once() {
  local before after out
  before=$(balance)
  out=$(timeout $(( CLAIM_MIN * 60 )) node claim.mjs --config "$CFG" 2>&1 \
    | grep -E "finalized|granted|daily cap|low_balance|rate limited|1015" | tail -3)
  [ -n "$out" ] && printf '%s\n' "$out" | sed 's/^/  /'
  after=$(fresh)
  # a grant raises the balance; anything else (a session's fee, another writer) is not a grant
  if [ -n "$before" ] && [ -n "$after" ] && awk -v a="$after" -v b="$before" 'BEGIN{exit !(a+0 > b+0)}'; then
    echo "  claim: granted ($before -> $after FLOP)"
    return 0
  fi
  case "$out" in
    *"daily cap"*|*low_balance*|*"rate limited"*|*1015*) return 2;;
  esac
  echo "  claim: still queued after ${CLAIM_MIN} min"
  return 1
}

for c in $(seq 1 "$CYCLES"); do
  bal=$(balance)
  case "$bal" in ''|*[!0-9.]*) echo "cannot read balance, stopping"; break;; esac
  if ! awk -v b="$bal" -v e="$ESCROW" 'BEGIN{exit !(b+0 >= e+0 + 2)}'; then
    echo "=== cycle $c: balance $bal FLOP cannot fund escrow $ESCROW — claiming only ==="
    claim_once; rc=$?
    [ "$rc" = "2" ] || [ "$rc" = "3" ] && break
    continue
  fi

  echo "=== cycle $c: balance $bal FLOP, escrow $ESCROW ==="
  v0=$(vouchers)
  "$FLOP_DIR/push.sh" 1 "$ESCROW" 2>&1 | grep -vE "^refreshing" | sed 's/^/  /'
  v1=$(vouchers)
  if [ -n "$v0" ] && [ -n "$v1" ] && [ "$v1" != "$v0" ]; then
    echo "  voucher $v0 -> $v1 (settled)"
    claim_once; rc=$?
    [ "$rc" = "2" ] || [ "$rc" = "3" ] && break
  else
    echo "  no settlement — no qualifying spend, so the faucet would not pay either"
  fi
  echo "  balance now $(fresh) FLOP"
done
echo "harvest done — balance $(balance) FLOP, voucher $(vouchers)"
