#!/bin/bash
# Reclaim pass used by flop-reclaim.timer.
# 1. settle/finalize anything the miner already force-settled (CLI path)
# 2. time out channels past their sla.maxDuration, finalize settling channels
set -uo pipefail
cd /data/workspace/flop || exit 1
[ -r .keypass ] || { echo "reclaim_all: .keypass unreadable" >&2; exit 1; }
FLOP_KEY_PASSWORD="$(cat .keypass)"
export FLOP_KEY_PASSWORD
python3 reclaim.py; rc1=$?
cd node || exit 1
node reclaim_extra.mjs --all; rc2=$?
# reclaim.py: 0 ok, 2 explorer blind (retry next tick), other non-zero = failure
if [ "$rc1" != "0" ] && [ "$rc1" != "2" ]; then exit "$rc1"; fi
exit "$rc2"
