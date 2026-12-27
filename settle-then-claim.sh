#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# settle-then-claim.sh — wait for this wallet's session to finish, then ask the faucet for the refill.
#
# Order matters: a claim made while a session is still open reads a balance the session has already
# spent, and the refill it computes is for the spend that was there before.
#
#   ./settle-then-claim.sh [claim-rounds] [minutes-per-round] [max-wait-seconds]
set -uo pipefail
DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
STATE=${FLOP_STATE:-$DIR}
CFG=${FLOP_CONFIG:-config.json}
ROUNDS=${1:-12}
PER_ROUND=${2:-3}
WAIT_MAX=${3:-1800}
LOG=$STATE/logs/settle-then-claim.log
mkdir -p "$STATE/logs" "$STATE/state"

export FLOP_DIR="$DIR" FLOP_STATE="$STATE" FLOP_CONFIG="$CFG"
export FLOP_RPC=${FLOP_RPC:-https://testnet.flop.network}
cd "$DIR" || exit 1

say() { echo "$(date -u +%H:%M:%SZ) $*" | tee -a "$LOG"; }

say "waiting for the session on $CFG to finish (max ${WAIT_MAX}s)"
waited=0
while pgrep -f "session(_offer)?\.mjs .*$CFG|push\.sh 1" >/dev/null 2>&1; do
  sleep 20
  waited=$((waited + 20))
  if [ "$waited" -ge "$WAIT_MAX" ]; then
    say "still running after ${WAIT_MAX}s — claiming anyway"
    break
  fi
done
say "sessions clear after ${waited}s"

bash "$DIR/claim-until-granted.sh" "$ROUNDS" "$PER_ROUND" 2>&1 | tee -a "$LOG"
