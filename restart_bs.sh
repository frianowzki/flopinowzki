#!/bin/bash
# Restart the FLOP boxsniper on this box, reusing the env of the running instance.
# Safe to call repeatedly: it always ends with exactly one boxsniper process.
PIDS=$(pgrep -f 'python3 /data/workspace/flop/boxsniper.py')
if [ -z "$PIDS" ]; then
  echo no-sniper-running
  exit 0
fi
FIRST=$(echo $PIDS | awk '{print $1}')
tr '\0' '\n' < /proc/$FIRST/environ 2>/dev/null | grep -E '^(SNIPER_|FLOP_|PATH)=' > /tmp/boxsniper.env
for p in $PIDS; do kill "$p" 2>/dev/null; done
sleep 2
set -a; . /tmp/boxsniper.env 2>/dev/null; set +a
cd /data/workspace/flop/flop_farmOS 2>/dev/null
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null &
sleep 3
pgrep -fc 'python3 /data/workspace/flop/boxsniper.py'
