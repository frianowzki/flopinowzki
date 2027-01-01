#!/bin/bash
# Restart the FLOP boxsniper on this box. Idempotent: always ends with exactly one boxsniper.
# Env comes from /data/workspace/flop/boxsniper.env; if missing we capture it from a running
# instance. If no instance is running and the env file exists, we simply start one.
# C2: singleton via flock (two concurrent restart/start calls used to leave two snipers).
# C3: env capture is written 0600 and parsed without `source` (no code execution from env text).
ENVF=/data/workspace/flop/boxsniper.env
PAT='python3 /data/workspace/flop/[b]oxsniper.py'
LOCK=/tmp/flop-boxsniper-restart.lock

exec 9>"$LOCK" || { echo "lock-failed"; exit 1; }
flock -n 9 || { echo "busy: another restart/start is running"; exit 0; }

load_env() {
  while IFS= read -r line; do
    case "$line" in
      SNIPER_*|FLOP_*|PATH=*) ;;
      *) continue ;;
    esac
    k=${line%%=*}
    v=${line#*=}
    case "$k" in ''|*[!A-Za-z0-9_]*) continue ;; esac
    export "$k=$v"
  done < "$ENVF"
}

PIDS=$(pgrep -f "$PAT")
if [ ! -s "$ENVF" ] && [ -n "$PIDS" ]; then
  FIRST=$(echo "$PIDS" | awk '{print $1}')
  (
    umask 077
    tr '\0' '\n' < "/proc/$FIRST/environ" 2>/dev/null \
      | grep -E '^(SNIPER_|FLOP_|PATH)=' \
      | grep -vE '(PASSWORD|TOKEN|SECRET|KEY)=' > "$ENVF.tmp" || exit 1
    chmod 600 "$ENVF.tmp"
    mv -f "$ENVF.tmp" "$ENVF"
  )
fi
for p in $PIDS; do kill "$p" 2>/dev/null; done
if [ -n "$PIDS" ]; then
  for i in $(seq 1 30); do
    pgrep -f "$PAT" >/dev/null 2>&1 || break
    sleep 1
  done
  if pgrep -f "$PAT" >/dev/null 2>&1; then
    echo "kill-failed $(pgrep -f "$PAT" | wc -l)"
    exit 1
  fi
fi
if [ ! -s "$ENVF" ]; then echo "no-env-file"; exit 1; fi
load_env
cd /data/workspace/flop/flop_farmOS 2>/dev/null || exit 1
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null 9>&- &
sleep 3
N=$(pgrep -f "$PAT" | wc -l)
echo "$N"
[ "$N" = "1" ]
