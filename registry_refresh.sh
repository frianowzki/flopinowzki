#!/bin/bash
# refresh on-chain miner registry every 5 min and ship cap_scan.json to the worker boxes
cd /tmp/v4 || exit 1
while true; do
  timeout 180 node capscan.mjs >> /data/workspace/flop/logs/capscan.log 2>&1
  if [ -s /data/workspace/flop/cap_scan.json ]; then
    B=$(base64 -w0 /data/workspace/flop/cap_scan.json)
    for pair in "gyuka-new 5gyuka" "frian 5frian" "drzk 5drzk" "crot 5crot" "f29r 5f29r" "GGWP 5ggwp" "5E244 5e244" "Hnbp 5hnbp" "5DooD 5dood" "ujang ujang"; do
      set -- $pair
      printf '%s' "$B" | INSTABOX_API_KEY="$(cat /data/workspace/keys/$1.key)" instabox exec $2 --timeout 40 --stdin -- bash -lc 'base64 -d > /data/workspace/flop/cap_scan.json' >/dev/null 2>&1
    done
    echo "$(date -u +%FT%TZ) registry shipped" >> /data/workspace/flop/logs/capscan.log
  fi
  sleep 300
done
