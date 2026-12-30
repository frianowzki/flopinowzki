#!/bin/bash
# box_drain.sh — every 3 min, batch-timeout every expired open channel of this wallet
# (computeChannel.batchTimeout via maxCleanupBatch=32 ids/tx). Keeps the box's active pile
# from growing without bound so the sniper stays under the reservation cap.
D=/data/workspace/flop
S=$D/flop_farmOS
[ -f "$D/boxsniper.env" ] && . "$D/boxsniper.env"
PASS=$(cat "${SNIPER_PASSFILE:-$S/wallets/password.txt}" 2>/dev/null)
KSF="${SNIPER_KEYSTORE:-$S/wallets/w2.json}"
cd "$S" || exit 1
mkdir -p "$D/logs" "$D/state"
exec 9>"$D/logs/box_drain.lock"
flock -n 9 || { echo "box_drain already running"; exit 0; }
echo $$ > "$D/logs/box_drain.pid"
while true; do
  # A3-H11: pass the password via --passfile (not env); batch_force exit 13 = OPEN_LOCK
  FLOP_ERA_TX=32 timeout 240 node batch_force.mjs --keystore "$KSF" --passfile "${SNIPER_PASSFILE:-$S/wallets/password.txt}" --chunk 8 --tip-flop 1.0 --wait-ms 120000 >> "$D/logs/auto_drain.log" 2>&1
  RC=$?
  if [ "$RC" = "13" ]; then
    NOW=$(date +%s); LAST=$(stat -c %Y "$D/state/drain_pause_until" 2>/dev/null || echo 0)
    if [ $((NOW-LAST)) -gt 300 ]; then echo $((NOW+300)) > "$D/state/drain_pause_until"; fi
  fi
  sleep 180
done
