#!/bin/bash
# Start the FLOP boxsniper on this box (env from boxsniper.env, written once from the
# running process so we can relaunch even after a crash). Idempotent.
# C2: singleton via flock — check-then-start raced and left two snipers on one wallet.
# C3: env file written 0600 and parsed without `source`.
ENVF=/data/workspace/flop/boxsniper.env
PAT='python3 /data/workspace/flop/[b]oxsniper.py'
LOCK=/tmp/flop-boxsniper-restart.lock

exec 9>"$LOCK" || { echo "lock-failed"; exit 1; }
flock -n 9 || { echo "busy: another start/restart is running"; exit 0; }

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

if pgrep -f "$PAT" >/dev/null 2>&1 && [ "$1" != "--force" ]; then
  echo "already-running $(pgrep -f "$PAT" | wc -l)"
  exit 0
fi
if [ ! -s "$ENVF" ]; then
  PID=$(pgrep -f "$PAT" | head -1)
  if [ -n "$PID" ]; then
    (
      umask 077
      tr '\0' '\n' < "/proc/$PID/environ" 2>/dev/null \
        | grep -E '^(SNIPER_|FLOP_|PATH)=' \
        | grep -vE '(PASSWORD|TOKEN|SECRET|KEY)=' > "$ENVF.tmp" || exit 1
      chmod 600 "$ENVF.tmp"
      mv -f "$ENVF.tmp" "$ENVF"
    )
  fi
fi
if [ ! -s "$ENVF" ]; then echo "no-env-file"; exit 1; fi
load_env
cd /data/workspace/flop/flop_farmOS 2>/dev/null || exit 1
setsid nohup python3 /data/workspace/flop/boxsniper.py >> /data/workspace/flop/logs/boxsniper.log 2>&1 < /dev/null 9>&- &
sleep 3
N=$(pgrep -f "$PAT" | wc -l)
echo "started $N"
[ "$N" = "1" ]
