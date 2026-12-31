#!/usr/bin/env bash
# bootstrap a fresh sandbox for the FLOP farm: config, systemd units, wake page.
# Runs on the target box (installed by the caller), reads nothing secret from the command line.
set -euo pipefail
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
STATE=${FLOP_STATE:-$(dirname "$DIR")}
AGENT_HOME=${HOME:-/root}
RUN_USER=${FLOP_USER:-$(id -un)}
LABEL=${1:?usage: bootstrap-box.sh <LABEL> <keystore>}
KS=${2:?keystore}
case "$KS" in /*) KS_PATH="$KS"; KS_CFG="$KS";; *) KS_PATH="$DIR/wallets/$KS"; KS_CFG="wallets/$KS";; esac

cd "$DIR"

# config.json: the repo ships an example, the box only changes the wallet entry
python3 - "$DIR" "$LABEL" "$KS_CFG" <<'PY'
import json, sys
dir_, label, ks = sys.argv[1:4]
cfg = json.load(open(f"{dir_}/config.example.json"))
cfg["wallets"] = [{"name": label.lower(), "keystore": ks,
                   "passfile": "wallets/password.txt", "proxy": ""}]
cfg["escrow"] = 10
cfg["escrowMax"] = 80
cfg["tokens"] = 1024
cfg["sessionTimeout"] = 1200
json.dump(cfg, open(f"{dir_}/config.json", "w"), indent=2)
print("config.json ->", cfg["wallets"][0]["keystore"])
PY

mkdir -p "$STATE/logs" "$STATE/tg" "$STATE/state"
# the bot token and chat are the same bot the main box talks to; the label keeps the lines apart
if [ -n "${BOT_TOKEN:-}" ] && [ ! -f "$STATE/tg/token" ]; then
  printf '%s\n' "$BOT_TOKEN" > "$STATE/tg/token"; chmod 600 "$STATE/tg/token"
  printf '%s\n' "${BOT_CHAT:-}" > "$STATE/tg/chat"; chmod 600 "$STATE/tg/chat"
fi

# ---- one step every ten minutes: the same cadence as the main box ----
sudo tee /etc/systemd/system/flop-step.service >/dev/null <<EOF
[Unit]
Description=FLOP farm step ($LABEL)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$RUN_USER
WorkingDirectory=$DIR
Environment=HOME=$AGENT_HOME
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=FLOP_DIR=$DIR
Environment=FLOP_STATE=$STATE
Environment=FLOP_CONFIG=config.json
Environment=FLOP_KEYSTORE=$KS_PATH
Environment=FLOP_PASSFILE=$DIR/wallets/password.txt
Environment=FLOP_RPC=https://testnet.flop.network
Environment=FLOP_DAILY_SPEND_TARGET=500
Environment=FLOP_MAX_ESCROW=80
Environment=FLOP_LABEL=$LABEL
ExecStart=/bin/bash $DIR/step.sh
TimeoutStartSec=1500
EOF

sudo tee /etc/systemd/system/flop-step.timer >/dev/null <<EOF
[Unit]
Description=FLOP farm step every 10 minutes ($LABEL)

[Timer]
OnBootSec=2min
OnUnitActiveSec=10min
AccuracySec=30s
Persistent=true

[Install]
WantedBy=timers.target
EOF

# ---- the real-time watcher ----
sudo tee /etc/systemd/system/flop-watch.service >/dev/null <<EOF
[Unit]
Description=FLOP farm watcher ($LABEL)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$DIR
Environment=HOME=$AGENT_HOME
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=FLOP_DIR=$DIR
Environment=FLOP_STATE=$STATE
Environment=FLOP_CONFIG=config.json
Environment=FLOP_KEYSTORE=$KS_PATH
Environment=FLOP_RPC=https://testnet.flop.network
Environment=FLOP_WATCH_SECONDS=20
Environment=FLOP_LABEL=$LABEL
ExecStart=/usr/bin/env node $DIR/watch.mjs
Restart=always
RestartSec=10
StandardOutput=append:$STATE/logs/watch.log
StandardError=append:$STATE/logs/watch.log
EOF

# step.sh runs from the state dir so the same script serves every box
# the unit runs the repository copy, so a git pull is enough to deploy a fix

# ---- the wake page: the only act that wakes a paused box ----
sudo install -d -m 755 /usr/local/lib/keepawake
sudo install -m 755 -o root -g root "$DIR/health.py" /usr/local/lib/keepawake/health.py
sudo tee /etc/systemd/system/keepawake-health.service >/dev/null <<EOF
[Unit]
Description=FLOP farm health + wake page ($LABEL)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=$RUN_USER
Group=$RUN_USER
Environment=HOME=$AGENT_HOME
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=FLOP_STATE=$STATE
Environment=FLOP_CONFIG=$DIR/config.json
Type=simple
ExecStart=/usr/bin/python3 /usr/local/lib/keepawake/health.py 3000
Restart=always
RestartSec=3
Nice=10
MemoryMax=64M
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now flop-step.timer flop-watch.service keepawake-health.service
echo "units: $(systemctl is-active flop-watch.service) / timer $(systemctl is-active flop-step.timer)"
