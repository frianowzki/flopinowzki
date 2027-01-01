#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# claim-until-granted.sh — keep asking the faucet with ONE nonce until a grant finalises.
#
# The faucet's answer is the only authority: 503 "capacity full" means the request never reached the
# queue, so retrying costs nothing and the nonce must not change. claim.mjs keeps its nonce in
# <keystore dir>/state-<name>-claim.json, so that is the file this re-seeds before every attempt.
#
# Exit codes: 0 a grant finalised, 1 nothing after the last round.
#
#   ./claim-until-granted.sh [rounds] [minutes-per-round]
set -uo pipefail
DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
STATE=${FLOP_STATE:-$DIR}
CFG=${FLOP_CONFIG:-config.json}
# one claim loop per wallet/config: a second instance only doubles the faucet requests
LOCKID=$(printf '%s|%s' "$STATE" "$CFG" | md5sum | cut -c1-12)
if command -v flock >/dev/null 2>&1; then exec 8>"/tmp/claim-until-granted-$LOCKID.lock"; flock -n 8 || exit 0; fi
ROUNDS=${1:-12}
PER_ROUND=${2:-3}
case "$PER_ROUND" in ''|*[!0-9]*) PER_ROUND=3;; esac
case "$ROUNDS" in ''|*[!0-9]*) ROUNDS=12;; esac
[ "$ROUNDS" -ge 1 ] && [ "$ROUNDS" -le 1000 ] || ROUNDS=12
[ "$PER_ROUND" -ge 1 ] && [ "$PER_ROUND" -le 60 ] || PER_ROUND=3
LOG=$STATE/logs/claim-until-granted.log
mkdir -p "$STATE/logs" "$STATE/state"

export FLOP_DIR="$DIR" FLOP_STATE="$STATE" FLOP_CONFIG="$CFG"
export FLOP_RPC=${FLOP_RPC:-https://testnet.flop.network}
export CLAIM_FAST=${CLAIM_FAST:-1}
cd "$DIR" || exit 1

# the wallet's name and keystore directory decide where claim.mjs keeps its nonce
if ! read -r WNAME WKSDIR < <(python3 -c '
import json, os, sys
w = json.load(open(sys.argv[1]))["wallets"][0]
ks = w["keystore"]
print(w.get("name", "wallet"), os.path.dirname(ks) or ".")
' "$DIR/$CFG" 2>/dev/null); then
  echo "claim-until-granted: cannot read the wallet from $DIR/$CFG — nothing to claim" >&2
  exit 1
fi
# the keystore may be named absolutely (a machine config) or relatively (a repository config)
case "$WKSDIR" in
  /*) KSDIR=$WKSDIR ;;
  *)  KSDIR=$DIR/$WKSDIR ;;
esac
STATE_FILE=$KSDIR/state-$WNAME-claim.json
NONCE_FILE=$STATE/state/claim-nonce

if [ ! -s "$NONCE_FILE" ]; then
  date +%s%3N | tr -d '\n' > "$NONCE_FILE"
fi
NONCE=$(cat "$NONCE_FILE")

say() { echo "$(date -u +%H:%M:%SZ) $*" | tee -a "$LOG"; }
say "claim-until-granted: nonce $NONCE, up to $ROUNDS x ${PER_ROUND}m, state $STATE_FILE"

seed() {
  # keep a receipt pending: claim.mjs re-polls it instead of POSTing a second claim.
  # the nonce is only seeded when the state file has none: claim.mjs rotates it on
  # nonce_reused / transfer_failed and that rotation must survive the next round.
  node -e '
const fs = require("fs"), path = require("path")
const [file, nonce] = process.argv.slice(1)
let st = {}
try { st = JSON.parse(fs.readFileSync(file, "utf8")) } catch {}
if (st.nonce === undefined || st.nonce === null || st.nonce === "") st.nonce = nonce
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file + ".tmp", JSON.stringify(st))
fs.renameSync(file + ".tmp", file)
process.stdout.write(String(st.nonce))
' "$STATE_FILE" "$NONCE"
}

for i in $(seq 1 "$ROUNDS"); do
  CUR=$(seed)
  if [ -n "$CUR" ] && [ "$CUR" != "$NONCE" ]; then
    NONCE=$CUR
    printf '%s' "$NONCE" > "$NONCE_FILE"
    say "nonce rotated by claim.mjs -> $NONCE"
  fi
  out=$(timeout $((PER_ROUND * 60)) node claim.mjs --config "$CFG" --wallet "$WNAME" 2>&1)
  echo "$out" | grep -E "finalized|granted|daily cap|low_balance|rate limited|refused" | tail -3 | sed 's/^/  /' | tee -a "$LOG"
  # "accepted but not finalized yet" also contains "finalized": only a real grant counts
  if echo "$out" | grep -q "GRANT ok"; then
    say "claim-until-granted: GRANTED on round $i"
    rm -f "$NONCE_FILE"
    exit 0
  fi
  sleep 10
done
say "claim-until-granted: no grant after $ROUNDS rounds"
exit 1
