#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# push.sh — settlement rounds against miners that are actually finishing.
#
# Two rules learned the hard way, both from the network's own behaviour:
#   * never two sessions at once from one wallet - the account nonce collides (1010/1014),
#     which is why spend.mjs locks per wallet. Throughput comes from escrow size and from
#     picking miners that settle inside the window, not from stacking processes.
#   * a miner that opens a channel and never settles burns the open fee and locks the escrow
#     until the deadline, so it is parked for 30 minutes instead of being retried at once.
#
# The channel deadline (--duration, in blocks) must stay well above the time a miner needs to finish,
# but every block past that is escrow sitting idle when a miner walks away. 900 blocks was ~90 minutes;
# 240 (~24 min) still covers the 600 s session timeout with room, and a failed session is reclaimable
# four times sooner. A
# 300 s deadline aborted every session before settlement, which looks exactly like a lazy miner
# but is our own clock: 900 s is the value that settles.
#
#   ./push.sh <rounds> [escrow]
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
# exported so every child (journal, pick, bal, vouchers) agrees on one state directory
export FLOP_STATE
export FLOP_DIR
set -uo pipefail
cd "$FLOP_DIR" || exit 1

ROUNDS=${1:-3}
CFG=${FLOP_CONFIG:-config.json}
ESCROW=${2:-$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("escrow",1))' "$CFG" 2>/dev/null || echo 1)}
# output tokens per session: G_n counts generated work, so this is the main lever on it
MAX_TOKENS=${FLOP_MAX_TOKENS:-1024}
# the keystore and password follow config.json unless named explicitly: a config that points at
# another keystore used to leave this script reading wallets/my-wallet.json
_cfg_wallet() { python3 -c '
import json, os, sys
try:
    w = json.load(open(sys.argv[1]))["wallets"][0]
    v = w.get(sys.argv[2], "")
    print(v if os.path.isabs(v) or not v else os.path.join(os.path.dirname(sys.argv[1]) or ".", v))
except Exception: print("")' "$1" "$2" 2>/dev/null; }
KS=${FLOP_KEYSTORE:-$(_cfg_wallet "$CFG" keystore)}
KS=${KS:-wallets/my-wallet.json}
PASSFILE=${FLOP_PASSFILE:-$(_cfg_wallet "$CFG" passfile)}
PASSFILE=${PASSFILE:-wallets/password.txt}
COOLDOWN=$FLOP_STATE/peer-cooldown.json
FEE_CEILING=${FLOP_FEE_CEILING:-120}

balance() {
  local v
  for _ in 1 2 3 4; do
    v=$("$FLOP_DIR/balcached.sh" "$KS" 2>/dev/null | tail -1)
    case "$v" in ''|*[!0-9.]*) sleep 2;; *) echo "$v"; return 0;; esac
  done
  return 1
}

# refresh the ready list if it is older than ten minutes
if [ ! -f ready-peers.json ] || [ "$(find ready-peers.json -mmin +10 2>/dev/null)" ]; then
  echo "refreshing the ready-miner list"
  node scan.mjs --config "$CFG" >/dev/null 2>&1 || echo "  scan failed, using the old list"
fi

# C-H2: the fee floor used to overwrite ESCROW permanently and ignore the cap. Keep the caller's
# escrow as the base, reset every round, and let the floor only lift it up to ESCROW_CAP.
ESCROW0=$ESCROW
ESCROW_CAP=${FLOP_MAX_ESCROW:-$ESCROW0}
for i in $(seq 1 "$ROUNDS"); do
  ESCROW=$ESCROW0
  # The chain multiplies every fee by transactionPayment.nextFeeMultiplier. At 58x a small channel
  # costs almost its escrow to open and miners stop serving small escrows at all, so the cheapest
  # move is to wait: a failed session costs about one successful one. fees.mjs also reports the
  # smallest escrow a miner has a reason to serve at the current multiplier.
  feeinfo=$(node "$FLOP_DIR/fees.mjs" 2>/dev/null || true)
  feemult=$(printf '%s' "$feeinfo" | awk '{print $1}')
  feemode=$(printf '%s' "$feeinfo" | awk '{print $2}')
  feefloor=$(printf '%s' "$feeinfo" | awk '{print $3}')
  case "${feemode:-unknown}" in
    wait)
      echo "fee gate: multiplier ${feemult}x is above the fee limit - no new session this round"
      break;;
    ok|low|mid|high)
      : ;;   # A3-H13: explicit allowlist of known fee modes
    *)
      # C-H2 + A3-H13: any unrecognised mode is fail-CLOSED
      echo "fee gate: mode '${feemode:-unknown}' is not a known fee mode - no new session this round"
      break;;
  esac
  if [ -n "${feefloor:-}" ] && awk -v f="$feefloor" -v e="$ESCROW" 'BEGIN{exit !(f+0 > e+0)}'; then
    if awk -v f="$feefloor" -v c="$ESCROW_CAP" 'BEGIN{exit !(f+0 > c+0)}'; then
      echo "fee floor $feefloor is above the escrow cap $ESCROW_CAP - no new session this round"
      break
    fi
    echo "escrow $ESCROW is below the ${feemode} fee floor - raising to $feefloor"
    ESCROW=$feefloor
  fi

  bal=$(balance)
  case "$bal" in ''|*[!0-9.]*) echo "cannot read balance after retries, stopping"; break;; esac
  if awk -v b="$bal" -v e="$ESCROW" 'BEGIN{exit !(b+0 < e+0 + 2)}'; then
    echo "balance $bal too low for escrow $ESCROW, stopping"; break
  fi

  # pick.mjs reads FLOP_MODEL_ORDER and FLOP_ESCROW: the operator can ask for a model, and a floor
  # above the escrow we are willing to spend is not a candidate
  pick=$(FLOP_ESCROW="$ESCROW" node "$FLOP_DIR/pick.mjs" 2>&1)
  case "$pick" in
    *"|"*) : ;;
    *) echo "$pick"; break;;
  esac
  miner=${pick%%|*}; rest=${pick#*|}; ep=${rest%%|*}; rest=${rest#*|}; model=${rest%%|*}; floor=${rest##*|}

  echo "round $i/$ROUNDS - $ep (floor $floor) - balance $bal FLOP - escrow $ESCROW"
  v0=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
  out=$(timeout 640 node session.mjs --keystore "$KS" --passfile "$PASSFILE" \
        --miner "$miner" --endpoint "$ep" --model "$model" \
        --escrow "$ESCROW" --max-tokens "$MAX_TOKENS" --timeout 600 --duration "${FLOP_SESSION_DURATION:-240}" \
        --fee-ceiling "$FEE_CEILING" 2>&1 \
        | grep -oE '\{"ok":[^\n]*' | tail -1)

  settled=0
  case "$out" in *'"ok":true'*) settled=1;; esac
  # C-2: an UNKNOWN outcome may still have opened a channel — stop the rounds and reconcile
  case "$out" in *'"code":"UNKNOWN"'*|*'"code":"UNSETTLED_NO_PROOF"'*|*'"state":"UNKNOWN_TIMEOUT"'*) echo "  UNKNOWN outcome — stopping rounds to reconcile"; break;; esac

  # "cooperative settlement outcome unknown" describes the client's confirmation, not the chain:
  # the payment and the voucher mint have been observed to land anyway. Ask the chain before
  # punishing a miner for a client-side timeout.
  v1=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
  if [ "$settled" = "0" ] && [ -n "$v1" ] && [ -n "$v0" ] && [ "$v1" != "$v0" ]; then
    echo "  settled on chain (voucher $v0 -> $v1) - the client error was about confirmation"
    settled=1
  fi
  # the mint finalises a little after the client gives up, so give the chain a short grace
  # period before writing the miner off: a voucher seen here means it settled after all
  if [ "$settled" = "0" ] && [ -n "$v0" ]; then
    # observed latency between the client giving up and the mint landing has been minutes, not
    # seconds: +8 at 13:08 and +7 at 14:11 both arrived well after the round had been written off
    _g=${FLOP_VOUCHER_GRACE_MIN:-10}
    case "$_g" in ''|*[!0-9]*) _g=10;; esac
    grace_checks=$(( _g * 2 ))
    for _ in $(seq 1 "$grace_checks"); do
      sleep 30
      v1=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
      if [ -n "$v1" ] && [ "$v1" != "$v0" ]; then
        echo "  settled on chain after a grace period (voucher $v0 -> $v1)"
        settled=1
        break
      fi
    done
  fi

  # G_n is the network's own work unit (effective-FLOPs / 1e9) and it only appears in the settlement
  # object the client prints; the old 160-char cut discarded it. Recorded here because a closed channel
  # is pruned from storage and the settlement event goes with it.
  if [ "$settled" = "1" ]; then
    gn=$(printf '%s' "$out" | python3 -c 'import sys,json
try:
    d = json.load(sys.stdin)
except Exception:
    print("")
    raise SystemExit
print(d.get("gn") if d.get("gn") is not None else "")' 2>/dev/null)
    mkdir -p "${FLOP_STATE:-.}/logs" 2>/dev/null || true
    chid=$(printf '%s' "$out" | python3 -c 'import sys,json
try:
    d = json.load(sys.stdin)
    print(d.get("channelId") or "")
except Exception:
    print("")' 2>/dev/null)
    printf '%s gn=%s escrow=%s miner=%s model=%s voucher=%s channel=%s\n' \
      "$(date -u +%FT%TZ)" "${gn:-?}" "$ESCROW" "$miner" "$model" "${v0:-?}->${v1:-?}" "${chid:-?}" \
      >> "${FLOP_STATE:-.}/logs/settlements.log" 2>/dev/null || true
  fi
  if [ "$settled" = "1" ]; then
    node "$FLOP_DIR/pick.mjs" --ok "$miner" "${gn:-0}" >/dev/null 2>&1
    echo "  settled"
  else
    echo "  no settlement and no voucher mint - parking this miner for 30 min, journalled for a late mint"
    node "$FLOP_DIR/pick.mjs" --failed "$miner" >/dev/null 2>&1
    # the mint can land minutes later; reconcile.sh credits the miner when it does
    node "$FLOP_DIR/journal.mjs" add "$miner" "$ep" "${v0:-}" '' 2>/dev/null || true
  fi
done

echo "done - balance now $(balance) FLOP"
[ -f "$COOLDOWN" ] && echo "cooling down: $(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1]))))' "$COOLDOWN" 2>/dev/null) miner(s)"
