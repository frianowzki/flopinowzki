#!/bin/bash
# Restart the FLOP boxsniper on this box. Idempotent: always ends with exactly one boxsniper.
# Env comes from /data/workspace/flop/boxsniper.env; if missing we capture it from a running
# instance. If no instance is running and the env file exists, we simply start one.
ENVF=/data/workspace/flop/boxsniper.env
PIDS=$(pgrep -f 'python3 /data/workspace/flop/boxsniper.py')
if [ ! -s "$ENVF" ] && [ -n "$PIDS" ]; then
  FIRST=$(echo $PIDS | awk '{print $1}')
  tr '\0' '\n' < /proc/$FIRST/environ 2>/dev/null | grep -E '^(SNIPER_|FLOP_|PATH)=' | grep -v PASSWORD > "$ENVF"
fi
for p in $PIDS; do kill "$p" 2>/dev/null; done
[ -n "$PIDS" ] && sleep 2
if [ ! -s "$ENVF" ]; then echo "no-env-file"; exit 1; fi
set -a; . "$ENVF" 2>/dev/null; set +a
cd /data/workspace/flop/flop_farmOS 2>/dev/null
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null &
sleep 3
pgrep -fc 'python3 /data/workspace/flop/boxsniper.py'

# ensure the expired-channel drain loop (box_drain.sh) is alive — it dies on box restarts
DRPID=$(cat /data/workspace/flop/logs/box_drain.pid 2>/dev/null)
if ! kill -0 "$DRPID" 2>/dev/null; then
  setsid nohup bash /data/workspace/flop/box_drain.sh >> /data/workspace/flop/logs/auto_drain.log 2>&1 < /dev/null &
  sleep 1
fi
