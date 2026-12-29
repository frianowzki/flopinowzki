#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# cycle.sh — spend half, take the refill, spend the bigger half, repeat.
#
# The faucet pays a refill of 10 FLOP per claim when you have spent since the last grant, and
# caps the day at 1000 FLOP. So the balance only grows if each round spends a large slice and
# then collects the refill on top of it. Spending half the balance is the rule: big enough to
# always qualify for the refill, small enough that a total loss still leaves a next round.
#
#   ./cycle.sh <cycles>        # default 3
# paths: everything lives next to this script unless FLOP_DIR / FLOP_STATE say otherwise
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

CYCLES=${1:-3}


balance() { node "$FLOP_DIR/bal.mjs" "$KS" 2>/dev/null | tail -1; }

for c in $(seq 1 "$CYCLES"); do
  bal=$(balance)
  escrow=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("escrow",1))' "$CFG" 2>/dev/null || echo 1)
  # an unreadable balance makes awk fail silently and the round runs blind; check it first
  case "$bal" in ''|*[!0-9.]*) echo "cannot read balance, stopping"; break;; esac
  echo "=== cycle $c/$CYCLES — balance $bal FLOP — escrow $escrow (setengah saldo) ==="

  if ! awk "BEGIN{exit !($bal >= $escrow + 2)}"; then
    echo "balance too low for escrow $escrow — taking the refill instead"
  else
    "$FLOP_DIR/push.sh" 1 "$escrow" 2>&1 | grep -vE "^refreshing" | sed 's/^/  /'
  fi

  echo "  -- refill --"
  "$FLOP_DIR/dailyclaim.sh" --quiet 2>&1 | sed 's/^/  /'

  # re-derive the escrow from the new balance before the next cycle
  "$FLOP_DIR/walletwatch.sh" --quiet 2>&1 | sed 's/^/  /'

  now=$(balance)
  echo "=== cycle $c done — balance $now FLOP ==="
done
echo "final balance: $(balance) FLOP"
