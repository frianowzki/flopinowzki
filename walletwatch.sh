#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# walletwatch.sh — keep the wallet working without being asked.
#
# Three jobs, in order of urgency:
#   1. balance under 2 FLOP  -> ask the faucet for a refill (it may refuse; that is fine)
#   2. balance healthy       -> re-derive the escrow from the balance and write it into the configs
#   3. every run             -> try to close any channel whose deadline has passed
#
# Escrow rule: half the balance, floored at 1, capped at 25. The floor keeps a session
# possible on a nearly empty wallet; the cap keeps one slow miner from eating the whole pile.
#
#   ./walletwatch.sh            act
#   ./walletwatch.sh --quiet    act, print only when something was done or changed
# paths: everything lives next to this script unless FLOP_DIR / FLOP_STATE say otherwise
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
# exported so every child (journal, pick, bal, vouchers) agrees on one state directory
export FLOP_STATE
export FLOP_DIR
set -uo pipefail
cd "$FLOP_DIR" || exit 1

QUIET=0; [ "${1:-}" = "--quiet" ] && QUIET=1
CFG=${FLOP_CONFIG:-config.json}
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
PF_CFG=$(_cfg_wallet "$CFG" passfile)
LOW=2
say() { [ "$QUIET" = "1" ] && return 0; echo "$@"; }
CHANGED=0

BAL=$(node "$FLOP_DIR/bal.mjs" "$KS" 2>/dev/null | tail -1)
case "$BAL" in ''|*[!0-9.]*) echo "walletwatch: cannot read balance"; exit 1;; esac

# 1. low balance -> faucet
if awk -v a="$BAL" -v b="$LOW" 'BEGIN{exit !(a+0 < b+0)}'; then
  # the refill is a once-a-day burst (dailyclaim.sh); a dribble of one claim every five
  # minutes only burns the faucet's per-IP budget and the edge rate limit
  echo "balance $BAL FLOP < $LOW — waiting for the daily claim burst (dailyclaim.sh)"
  CHANGED=1
fi

# 2. escrow from balance
NEW=$(awk -v b="$BAL" 'BEGIN{e=int(b*0.50); if(e<1)e=1; if(e>25)e=25; print e}')
f="${FLOP_CONFIG:-config.json}"
if [ -f "$f" ]; then
  CUR=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("escrow",0))' "$f" 2>/dev/null || echo 0)
  if [ "$CUR" != "$NEW" ]; then
    python3 - "$f" "$NEW" <<'PY'
import json, os, sys, tempfile
p, e = sys.argv[1], int(sys.argv[2])
c = json.load(open(p)); c['escrow'] = e; c['escrowMax'] = max(e, int(c.get('escrowMax', e)))
# write through a temp file: a crash mid-write used to leave a truncated config.json behind
d = os.path.dirname(os.path.abspath(p)) or '.'
fd, tmp = tempfile.mkstemp(dir=d, prefix='.cfg-', suffix='.json')
with os.fdopen(fd, 'w') as fh: json.dump(c, fh, indent=1)
os.replace(tmp, p)
PY
    echo "escrow $CUR -> $NEW in $f (balance $BAL)"
    CHANGED=1
  fi
fi

# 3. close channels whose deadline passed. session.mjs writes one intent per account, so the old
# single sdk-intent.json never existed and this step silently did nothing.
shopt -s nullglob
for intent in "$FLOP_STATE"/state/sdk-intent*.json; do
  CID=$(python3 -c "import json,sys;print((json.load(open(sys.argv[1])) or {}).get('channelId',''))" "$intent" 2>/dev/null)
  [ -n "$CID" ] || continue
  R=$(timeout 240 node reclaim_extra.mjs \
      --channel "$CID" --keystore "$KS" --passfile "${FLOP_PASSFILE:-${PF_CFG:-wallets/password.txt}}" --rpc "${FLOP_RPC:-wss://testnet.flop.network}" 2>&1 | tail -1)
  case "$R" in
    *'"ok":true'*) echo "reclaimed $CID"; CHANGED=1;;
    *NOT_DUE*) : ;;   # deadline not reached yet, nothing to report
    *) say "reclaim: $R";;
  esac
done

[ "$CHANGED" = "0" ] && say "balance $BAL FLOP - nothing to do"
exit 0
