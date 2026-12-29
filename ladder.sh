#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# ladder.sh — climb the refill in steps: small spends first, bigger spends once the balance allows.
#
# The faucet pays max(10, 2x spend since the last grant), capped at 1000 FLOP per account per
# rolling 24 hours. Two consequences drive this script:
#
#   * below 5 FLOP of spend the 10 FLOP minimum wins, so a 2 FLOP session that settles turns into
#     +10 back - that is the cheapest way to build the first stake;
#   * once the stake is big, one large spend collects far more per claim, which is how the 1000
#     cap is reached without a hundred round trips.
#
# So: stage 1 spends the step size, claims after every session, and each stage roughly doubles.
# When the daily cap is hit (or the balance target is reached) it stops.
#
#   ./ladder.sh                    default ladder 2 4 8 16 32, 10 sessions per stage
#   ./ladder.sh "1 2 4 8" 6 800    custom ladder, sessions per stage, balance target
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
# exported so every child (journal, pick, bal, vouchers) agrees on one state directory
export FLOP_STATE
export FLOP_DIR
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
set -uo pipefail
cd "$FLOP_DIR" || exit 1

LADDER=${1:-"2 4 8 16 32"}
PER_STAGE=${2:-10}
TARGET=${3:-1000}
CLAIM_MIN=${FLOP_CLAIM_MINUTES:-6}
case "$CLAIM_MIN" in ''|*[!0-9]*) CLAIM_MIN=6;; esac

fresh() { "$FLOP_DIR/balcached.sh" --fresh "$KS" 2>/dev/null | tail -1; }
balance() { "$FLOP_DIR/balcached.sh" "$KS" 2>/dev/null | tail -1; }
vouchers() { node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1; }

# claim the refill for the window, in the claimer's own loop so pacing and nonce stay in one place
claim() {
  local before after out
  before=$(balance)
  out=$(timeout $(( CLAIM_MIN * 60 )) node claim.mjs --config "$CFG" 2>&1 | tail -40)
  after=$(fresh)
  case "$out" in
    *"daily cap"*) echo "  claim: DAILY CAP reached"; return 2;;
    *1015*|*"rate limited"*) echo "  claim: edge rate limit"; return 2;;
    *low_balance*) echo "  claim: faucet drained"; return 3;;
  esac
  if [ -n "$before" ] && [ -n "$after" ] && awk "BEGIN{exit !($after > $before)}"; then
    echo "  claim: +$(awk -v a="$after" -v b="$before" 'BEGIN{printf "%.2f", a-b}') FLOP ($before -> $after)"
    return 0
  fi
  echo "  claim: nothing granted in ${CLAIM_MIN} min (queue)"
  return 1
}

stake_start=$(balance)
echo "ladder start - balance ${stake_start} FLOP, ladder [$LADDER], ${PER_STAGE} sessions per stage"

for escrow in $LADDER; do
  bal=$(balance)
  case "$bal" in ''|*[!0-9.]*) : ;; esac
  for _ in 1 2 3; do
    case "$bal" in ''|*[!0-9.]*) bal=$(balance); sleep 3;; *) break;; esac
  done
  case "$bal" in ''|*[!0-9.]*) echo "cannot read balance after retries, stopping"; break;; esac
  if awk "BEGIN{exit !($bal >= $TARGET)}"; then
    echo "target ${TARGET} FLOP reached at stage ${escrow} - stopping"; break
  fi

  echo "=== stage escrow ${escrow} - balance ${bal} FLOP ==="
  for _ in $(seq 1 "$PER_STAGE"); do
    bal=$(balance)
    case "$bal" in ''|*[!0-9.]*) echo "  cannot read balance, leaving the stage"; break;; esac
    if ! awk "BEGIN{exit !($bal >= $escrow + 2)}"; then
      echo "  balance ${bal} cannot fund escrow ${escrow} - claiming instead"
    else
      v0=$(vouchers)
      "$FLOP_DIR/push.sh" 1 "$escrow" 2>&1 | grep -vE "^refreshing" | sed 's/^/  /'
      v1=$(vouchers)
      if [ -n "$v0" ] && [ -n "$v1" ] && [ "$v1" != "$v0" ]; then
        echo "  voucher $v0 -> $v1"
      else
        echo "  session did not settle - no qualifying spend for a refill"
      fi
    fi
    claim; rc=$?
    [ "$rc" = "2" ] && { echo "stopping: daily cap"; exit 0; }
    [ "$rc" = "3" ] && { echo "stopping: faucet drained"; exit 0; }
    bal=$(balance)
    case "$bal" in ''|*[!0-9.]*) continue;; esac
    if awk "BEGIN{exit !($bal >= $TARGET)}"; then echo "  target ${TARGET} reached"; break; fi
  done
done

final=$(balance)
echo "ladder done - balance ${final} FLOP, voucher $(vouchers)"
echo "keeping 20% for tomorrow: $(awk -v f="$final" 'BEGIN{printf "%.2f", f*0.2}') FLOP"
