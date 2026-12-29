#!/bin/bash
# refresh on-chain miner registry every 5 min and ship cap_scan.json to the worker boxes
cd /tmp/v4 || exit 1
while true; do
  timeout 180 node capscan.mjs >> /data/workspace/flop/logs/capscan.log 2>&1
  if [ -s /data/workspace/flop/cap_scan.json ]; then
    B=$(base64 -w0 /data/workspace/flop/cap_scan.json)
    for pair in "walletb-new 5walletb" "frian walletc" "walletd walletd" "wallete wallete" "walletf walletf" "walletG walletg" "walletH walleth" "walletI walleti" "walletJ walletj" "boxA boxA"; do
      set -- $pair
      printf '%s' "$B" | INSTABOX_API_KEY="$(cat /data/workspace/keys/$1.key)" instabox exec $2 --timeout 40 --stdin -- bash -lc 'base64 -d > /data/workspace/flop/cap_scan.json' >/dev/null 2>&1
    done
    echo "$(date -u +%FT%TZ) registry shipped" >> /data/workspace/flop/logs/capscan.log
  fi
  sleep 300
done
