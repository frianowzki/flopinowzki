#!/bin/bash
# Start the FLOP boxsniper on this box (env from boxsniper.env, written once from the
# running process so we can relaunch even after a crash). Idempotent.
ENVF=/data/workspace/flop/boxsniper.env
if pgrep -f 'python3 /data/workspace/flop/boxsniper.py' >/dev/null 2>&1 && [ "$1" != "--force" ]; then
  echo "already-running $(pgrep -fc 'python3 /data/workspace/flop/boxsniper.py')"
  exit 0
fi
if [ ! -s "$ENVF" ]; then
  PID=$(pgrep -f '[b]oxsniper.py' | head -1)
  if [ -n "$PID" ]; then
    tr '\0' '\n' < /proc/$PID/environ | grep -E '^(SNIPER_|FLOP_|PATH)=' > "$ENVF"
  fi
fi
if [ ! -s "$ENVF" ]; then echo "no-env-file"; exit 1; fi
set -a
# shellcheck source=/dev/null
. "$ENVF" 2>/dev/null
set +a
cd /data/workspace/flop/flop_farmOS 2>/dev/null || exit 1
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null &
sleep 3
echo "started $(pgrep -fc 'python3 /data/workspace/flop/boxsniper.py')"
