#!/bin/bash
# box_noncewatch.sh — every 60 s: nonce watch + RBF for this box's wallet (nonce_watch.mjs)
D=/data/workspace/flop
S=$D/flop_farmOS
[ -f "$D/boxsniper.env" ] && . "$D/boxsniper.env"
PASS=$(cat "${SNIPER_PASSFILE:-$S/wallets/password.txt}" 2>/dev/null)
KSF="${SNIPER_KEYSTORE:-$S/wallets/w2.json}"
cd "$S" || exit 1
echo $$ > "$D/logs/noncewatch.pid"
while true; do
  FLOP_KEY_PASSWORD="$PASS" FLOP_STATE="$S" timeout 120 node nonce_watch.mjs --keystore "$KSF" >> "$D/logs/nonce_watch.log" 2>&1
  sleep 60
done
