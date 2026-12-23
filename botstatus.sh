#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# botstatus.sh — the card the bot shows by default: balance, vouchers, today's budget,
# channels, faucet, last claim. It goes out with the inline keyboard, so the card itself is the
# dashboard: every line is a live read, and every button re-reads the chain.
#
#   ./botstatus.sh            send the card
#   ./botstatus.sh --dry-run  print it instead (no bot needed)
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
export FLOP_STATE
CFG=${FLOP_CONFIG:-config.json}
KS=${FLOP_KEYSTORE:-}
TARGET_SPEND=${FLOP_DAILY_SPEND_TARGET:-500}
MAX_GRANTS=${FLOP_GRANTS_PER_DAY:-3}
set -uo pipefail
cd "$FLOP_DIR" || exit 1

# paths reach python as arguments, never pasted into its source: a directory with a quote in it
# used to break the card (or worse, run whatever the quote let through)
if [ -z "$KS" ] || [ ! -f "$KS" ]; then
  KS=$(python3 -c '
import json, sys
try: print(json.load(open(sys.argv[1]))["wallets"][0]["keystore"])
except Exception: print("wallets/my-wallet.json")' "$CFG" 2>/dev/null || echo 'wallets/my-wallet.json')
fi

bal=$("$FLOP_DIR/balcached.sh" --fresh "$KS" 2>/dev/null | tail -1)
vou=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
case "$bal" in ''|*[!0-9.]*) bal="?";; esac
# the voucher number comes from the explorer, not the chain: when it hiccups the card showed "?"
# even though the balance was fine. Keep the last good value and prefer it over a blank card.
VO_CACHE=$FLOP_STATE/.vou-cache
case "$vou" in
  ''|*[!0-9.]*)
    vou=$(cat "$VO_CACHE" 2>/dev/null | tail -1)
    case "$vou" in ''|*[!0-9.]*) vou="?";; esac
    ;;
  *) printf '%s\n' "$vou" > "$VO_CACHE" 2>/dev/null || true ;;
esac

# each wallet writes its own <name>-claim.log; FLOP_CLAIM_LOG overrides, otherwise take the newest
LOG=${FLOP_CLAIM_LOG:-}
if [ -z "$LOG" ]; then
  # claim.mjs writes <keystore folder>/logs/<name>-claim.log: look there too when the keystore
  # lives outside the repo/state dir, otherwise the grant count stays 0
  LOG=$(ls -t "$FLOP_STATE"/logs/*-claim.log "$(dirname "$KS")"/logs/*-claim.log 2>/dev/null | head -1)
  LOG=${LOG:-$FLOP_STATE/logs/claim.log}
fi
TODAY=$(date -u +%Y-%m-%d)
grants=0
[ -f "$LOG" ] && grants=$(grep -c "^$TODAY .*GRANT ok" "$LOG" 2>/dev/null || echo 0)
case "$grants" in ''|*[!0-9]*) grants=0;; esac

# the budget file only counts if it belongs to today (UTC), otherwise it is yesterday's number
spent=$(node -e '
const fs = require("fs")
const [f, today] = process.argv.slice(1)
try {
  const b = JSON.parse(fs.readFileSync(f, "utf8"))
  console.log(b.date === today ? b.spent || 0 : 0)
} catch { console.log(0) }
' "$FLOP_STATE/daily-budget.json" "$TODAY" 2>/dev/null || echo 0)

pending=$(node "$FLOP_DIR/journal.mjs" list 2>/dev/null | wc -l | tr -d ' ')
cool=$(python3 -c '
import json, sys
try: print(len(json.load(open(sys.argv[1]))))
except Exception: print(0)' "$FLOP_STATE/miner-cooldown.json" 2>/dev/null || echo 0)

# the log writes UTC; the operator reads WIB
last="—"
if [ -f "$LOG" ]; then
  raw=$(tail -1 "$LOG" | cut -c1-19)
  [ -n "$raw" ] && last=$(TZ=Asia/Jakarta date -d "$raw UTC" '+%d %b %H:%M WIB' 2>/dev/null || echo "$raw")
fi

faucet=$(curl -s --max-time 10 https://faucet.flop.network/limits 2>/dev/null | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin); f=d['faucet']; q=(f.get('agent') or {}).get('queue') or {}
  print(f\"{f.get('status')} · {q.get('waiting','?')} waiting\")
except Exception: print('unreadable')" 2>/dev/null || echo "unreadable")

card=$(printf '<b>%s</b>\n\n💰 Balance   : <b>%s</b> FLOP\n🎟 Vouchers  : <b>%s</b>\n📊 Today     : %s/%s FLOP spent · %s grants (max %s/24h)\n⏳ Orders    : %s pending · %s miners cooling\n🚰 Faucet    : %s\n🕒 Last claim: %s' \
  "${FLOP_LABEL:-FLOP farm}" "$bal" "$vou" "$spent" "$TARGET_SPEND" "$grants" "$MAX_GRANTS" "$pending" "$cool" "$faucet" "$last")

if [ "${1:-}" = "--dry-run" ]; then
  printf '%s\n' "$card" | sed 's/<[^>]*>//g'
  exit 0
fi
"$FLOP_DIR/bot.sh" --html --buttons "$card"
