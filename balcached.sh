#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# balcached.sh — balance with a short cache and retries.
#
# Every caller used to open its own websocket and query the same number seconds apart. Under a
# flaky testnet RPC that turned into "cannot read balance" in the middle of a run and stopped the
# whole ladder. Caching for 15 s and retrying five times keeps the number available without
# hammering the endpoint.
#
#   ./balcached.sh [keystore]
set -uo pipefail
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
FRESH=0
KS=""
for a in "$@"; do
  case "$a" in
    --fresh) FRESH=1;;
    *) KS=$a;;
  esac
done
KS=${KS:-${FLOP_KEYSTORE:-wallets/my-wallet.json}}
# one cache per keystore path: basename collided for two wallets with the same file name
ABS=$(readlink -f "$KS" 2>/dev/null || echo "$KS")
KEY=$(printf '%s' "$ABS" | sha256sum | cut -c1-16)
CACHE=$FLOP_STATE/.bal-${KEY}.cache
TTL=15
MAX_STALE=300

if [ -f "$CACHE" ] && [ "$FRESH" = "0" ]; then
  mtime=$(stat -c %Y "$CACHE" 2>/dev/null || stat -f %m "$CACHE" 2>/dev/null || echo 0)
  age=$(( $(date +%s) - mtime ))
  if [ "$age" -lt "$TTL" ]; then
    v=$(cat "$CACHE" 2>/dev/null)
    case "$v" in ''|*[!0-9.]*) : ;; *) echo "$v"; exit 0;; esac
  fi
fi

for attempt in 1 2 3 4 5; do
  v=$(timeout 40 node "$FLOP_DIR/bal.mjs" "$KS" 2>/dev/null | tail -1)
  case "$v" in
    ''|*[!0-9.]*) sleep $(( attempt * 2 ));;
    *)
      # atomic: a reader must never see a half-written number
      tmp="$CACHE.$$.tmp"
      printf '%s' "$v" > "$tmp" && mv -f "$tmp" "$CACHE"
      echo "$v"; exit 0;;
  esac
done

# last resort: an older cached value is better than an empty string that stops a run - but not
# an arbitrarily old one, or a spend decision would be made on a balance from hours ago
if [ -f "$CACHE" ]; then
  mtime=$(stat -c %Y "$CACHE" 2>/dev/null || stat -f %m "$CACHE" 2>/dev/null || echo 0)
  age=$(( $(date +%s) - mtime ))
  v=$(cat "$CACHE" 2>/dev/null)
  case "$v" in
    ''|*[!0-9.]*) exit 1;;
    *) [ "$age" -le "$MAX_STALE" ] && { echo "$v"; exit 0; }; exit 1;;
  esac
fi
exit 1
