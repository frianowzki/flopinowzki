#!/bin/bash
# start_ka.sh — ensure the keepawake CPU burner runs on this box (keeps instabox "in use").
if pgrep -f 'keepawake[.]py' > /dev/null 2>&1; then
  echo "already $(pgrep -fc 'keepawake[.]py')"
  exit 0
fi
cd /data/workspace/flop 2>/dev/null || exit 1
(setsid nohup python3 keepawake.py >> /tmp/ka.log 2>&1 < /dev/null &)
sleep 2
echo "started $(pgrep -fc 'keepawake[.]py')"
