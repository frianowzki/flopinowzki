#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# step.sh — one budgeted step: spend toward the day's target, then claim.
#
# The three numbers that shape this script:
#   * a refill pays 2x the spend since the last grant;
#   * the account cap is 1000 FLOP per rolling 24 h - a total, not per grant;
#   * the edge forwards at most three grants per IP per day.
#
# So a day worth 1000 FLOP of refill is a day that spent 500. Spending more than that wastes
# spend (no extra refill), spending less leaves allowance on the table. The budget below targets
# the 500, splits it across at most three claims, and stops when either limit is reached.
#
# A long-running ladder dies with the RPC, so this does ONE step and exits: a scheduler drives it
# and a failure costs one tick instead of an afternoon.
#
#   ./step.sh            take one budgeted step
#   ./step.sh 40         force an escrow of 40 FLOP
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
FLOP_STATE=${FLOP_STATE:-$FLOP_DIR}
# exported so every child (journal, pick, bal, vouchers) agrees on one state directory
export FLOP_STATE
export FLOP_DIR
CFG=${FLOP_CONFIG:-config.json}
KS=${FLOP_KEYSTORE:-}
# the keystore follows the config, so a run that only names FLOP_CONFIG still works
if [ -z "$KS" ]; then
  KS=$(python3 -c '
import json, sys
try: print(json.load(open(sys.argv[1]))["wallets"][0]["keystore"])
except Exception: print("wallets/my-wallet.json")' "$CFG" 2>/dev/null || echo 'wallets/my-wallet.json')
fi
set -uo pipefail
cd "$FLOP_DIR" || exit 1

CLAIM_MIN=${FLOP_CLAIM_MINUTES:-4}
case "$CLAIM_MIN" in ''|*[!0-9]*) CLAIM_MIN=4;; esac
[ "$CLAIM_MIN" -ge 1 ] || CLAIM_MIN=4
TARGET_SPEND=${FLOP_DAILY_SPEND_TARGET:-500}
MAX_GRANTS=${FLOP_GRANTS_PER_DAY:-3}
MIN_ESCROW=${FLOP_MIN_ESCROW:-5}
MAX_ESCROW=${FLOP_MAX_ESCROW:-80}
# a ladder stage, when one has been written: the daily script drops it here so raising the escrow is
# an ordinary file write instead of a systemd edit
STAGE_FILE=$FLOP_STATE/stage.json
if [ -f "$STAGE_FILE" ]; then
  read -r s_min s_max s_target <<<"$(node -e '
const fs = require("fs")
try {
  const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  console.log(`${s.min || ""} ${s.max || ""} ${s.target || ""}`)
} catch { console.log("") }
' "$STAGE_FILE" 2>/dev/null)"
  # C-M3: a stage file can only move the numbers inside the hard bounds (it used to accept any
  # integer, so one state file could raise MAX_ESCROW without limit)
  case "$s_min" in ''|*[!0-9.]*) : ;; *) MIN_ESCROW=$(awk -v v="$s_min" 'BEGIN{v=v+0; if(v<0.5)v=0.5; if(v>100)v=100; printf "%.2f", v}');; esac
  case "$s_max" in ''|*[!0-9.]*) : ;; *) MAX_ESCROW=$(awk -v v="$s_max" 'BEGIN{v=v+0; if(v<0.5)v=0.5; if(v>100)v=100; printf "%.2f", v}');; esac
  case "$s_target" in ''|*[!0-9.]*) : ;; *) TARGET_SPEND=$(awk -v v="$s_target" 'BEGIN{v=v+0; if(v<0)v=0; if(v>1000)v=1000; printf "%.0f", v}');; esac
  awk -v a="$MIN_ESCROW" -v b="$MAX_ESCROW" 'BEGIN{exit !(a>b)}' && MAX_ESCROW=$MIN_ESCROW
fi
BUDGET=$FLOP_STATE/daily-budget.json
TODAY=$(date -u +%Y-%m-%d)

fresh() { "$FLOP_DIR/balcached.sh" --fresh "$KS" 2>/dev/null | tail -1; }

# The claim log is the nicest evidence of a grant, but it is not the only one: a run can be pointed at
# a log that does not exist yet, and then only the budget remembers. Take whichever is higher.
LOG=${FLOP_CLAIM_LOG:-}
if [ -z "$LOG" ]; then
  # claim.mjs writes <keystore folder>/logs/<name>-claim.log: look there too when the keystore
  # lives outside the repo/state dir, otherwise the grant count stays 0
  LOG=$(ls -t "$FLOP_STATE"/logs/*-claim.log "$(dirname "$KS")"/logs/*-claim.log 2>/dev/null | head -1)
  LOG=${LOG:-$FLOP_STATE/logs/claim.log}
fi
log_grants=0
if [ -f "$LOG" ]; then
  log_grants=$(grep -c "^$TODAY .*GRANT ok" "$LOG" 2>/dev/null || echo 0)
fi
case "$log_grants" in ''|*[!0-9]*) log_grants=0;; esac

# budget: reset on a new UTC day, otherwise carry today's spend forward
read -r spent budget_grants <<<"$(node -e '
const fs = require("fs")
const f = process.argv[1], today = process.argv[2]
let b = { date: today, spent: 0, grants: 0 }
try { const j = JSON.parse(fs.readFileSync(f, "utf8")); if (j && j.date === today) b = j } catch {}
console.log(`${b.spent || 0} ${b.grants || 0}`)
' "$BUDGET" "$TODAY" 2>/dev/null || echo "0 0")"
case "$spent" in ''|*[!0-9.]*) spent=0;; esac
case "$budget_grants" in ''|*[!0-9]*) budget_grants=0;; esac
grants=$log_grants
[ "$budget_grants" -gt "$grants" ] && grants=$budget_grants

save_budget() {
  node -e '
const fs = require("fs")
const [f, today, spent, grants] = process.argv.slice(1)
fs.writeFileSync(f + ".tmp", JSON.stringify({ date: today, spent: Number(spent), grants: Number(grants) }, null, 1))
fs.renameSync(f + ".tmp", f)
' "$BUDGET" "$TODAY" "$spent" "$grants" 2>/dev/null || true
}

# spend whose voucher mint had not landed yet when the round read the voucher total:
# a small ledger {date, v0, escrow, at} re-checked on every later step
# F-05: confirmed only against a settlement-log line with the SAME escrow and a channel id
# written after the entry was parked — never from "voucher total > baseline".
PEND=$FLOP_STATE/step-pending.json
SETTLE_LOG=$FLOP_STATE/logs/settlements.log
reconcile_pending() {
  # $1 = current voucher total, $2 = settlements log
  node -e '
const fs = require("fs")
const [pf, logf, cur] = process.argv.slice(1)
let list = []
try { list = JSON.parse(fs.readFileSync(pf, "utf8")) } catch {}
let lines = []
try { lines = fs.readFileSync(logf, "utf8").split("\n").filter(Boolean) } catch {}
let add = 0
const keep = []
for (const e of list || []) {
  if (!e || typeof e !== "object") continue
  const want = "escrow=" + String(e.escrow)
  const hit = lines.some((l) => l.includes(want) && /channel=0x[0-9a-f]{8,}/i.test(l) &&
    (Date.parse(l.slice(0, 26)) || 0) >= Number(e.at || 0) - 5000)
  if (e.escrow && hit) add += Number(e.escrow || 0)
  else keep.push(e)
}
try { fs.writeFileSync(pf + ".tmp", JSON.stringify(keep)); fs.renameSync(pf + ".tmp", pf) } catch {}
console.log(add.toFixed(2))
' "$PEND" "$2" "$1" 2>/dev/null || echo "0"
}
add_pending() {
  # $1 = voucher total before the spend, $2 = escrow
  node -e '
const fs = require("fs")
const [pf, today, v0, esc] = process.argv.slice(1)
if (!Number.isFinite(Number(v0))) process.exit(0)
let list = []
try { list = JSON.parse(fs.readFileSync(pf, "utf8")) } catch {}
list.push({ date: today, v0: Number(v0), escrow: Number(esc), at: Date.now() })
try { fs.writeFileSync(pf + ".tmp", JSON.stringify(list)); fs.renameSync(pf + ".tmp", pf) } catch {}
' "$PEND" "$TODAY" "$1" "$2" 2>/dev/null || true
}

bal=$(fresh)
case "$bal" in ''|*[!0-9.]*) echo "step: balance unavailable (RPC) - skipping this tick"; exit 0;; esac

CAN_CLAIM=1
if [ "$grants" -ge "$MAX_GRANTS" ]; then
  # the faucet allowance is spent, but a session is not a grant: it still earns vouchers and builds
  # the spend the next grant pays out on, so keep working and skip only the claim
  echo "step: $grants/$MAX_GRANTS grants used in this window - sessions only, no claim"
  CAN_CLAIM=0
fi
if [ -f "$PEND" ]; then
  vcur=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
  case "$vcur" in
    ''|*[!0-9.]*) : ;;
    *) p_add=$(reconcile_pending "$vcur" "$SETTLE_LOG")
       case "$p_add" in ''|*[!0-9.]*) : ;; *) spent=$(awk -v s="$spent" -v e="$p_add" 'BEGIN{printf "%.2f", s+e}'); save_budget;; esac ;;
  esac
fi
remaining=$(awk -v t="$TARGET_SPEND" -v s="$spent" 'BEGIN{r=t-s; if(r<0)r=0; printf "%.0f", r}')
if [ "$remaining" -le 0 ]; then
  echo "step: daily spend target ${TARGET_SPEND} FLOP reached (spent $spent) - claiming only"
else
  echo "step: spent $spent/$TARGET_SPEND today, $remaining left, balance $bal FLOP"
fi

if [ "$remaining" -gt 0 ] || [ "${1:-}" != "" ]; then
if [ "${1:-}" != "" ]; then
  escrow=$1
else
  # half the balance per round, so 500 FLOP takes hours rather than days - but never more than
  # what is left of the daily target, or the refill allowance is wasted
  escrow=$(awk -v b="$bal" -v lo="$MIN_ESCROW" -v hi="$MAX_ESCROW" -v rem="$remaining" \
    'BEGIN{e=int(b/2); if(e<lo)e=lo; if(e>hi)e=hi; if(rem>0 && e>rem)e=rem; if(e<1)e=1; print e}')
fi

case "$escrow" in ''|*[!0-9.]*) echo "  bad escrow amount: $escrow" >&2; exit 1;; esac
if awk -v b="$bal" -v e="$escrow" 'BEGIN{exit !(b >= e + 2)}'; then
  v0=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
  "$FLOP_DIR/push.sh" 1 "$escrow" 2>&1 | grep -vE "^refreshing" | sed 's/^/  /' || true
  v1=$(node "$FLOP_DIR/vouchers.mjs" --config "$CFG" --total 2>/dev/null | tail -1)
  if [ -n "$v0" ] && [ -n "$v1" ] && awk -v a="$v0" -v b="$v1" 'BEGIN{exit !(b > a)}'; then
    spent=$(awk -v s="$spent" -v e="$escrow" 'BEGIN{printf "%.2f", s+e}')
    echo "  voucher $v0 -> $v1 - spend counted: $spent/$TARGET_SPEND"
  else
    # mint finalises late: remember this escrow and count it on a later step once vouchers rise
    add_pending "$v0" "$escrow"
    echo "  voucher $v0 -> $v1 - escrow $escrow parked until the mint lands"
  fi
  # write the budget every round: a round can settle after the voucher read above (the mint
  # finalises late), and an unwritten budget means the day's target is never tracked
  save_budget
else
  echo "step: balance $bal cannot fund escrow $escrow - claiming only"
fi
else
  # the target is met (or the preset asks for 0): opening a session now would spend FLOP that the
  # faucet cannot pay back, because the 24h allowance is already full
  echo "  skipping the session: no room left under today's spend target"
fi

if [ "$CAN_CLAIM" = "1" ]; then
  before=$(fresh)
  case "$before" in ''|*[!0-9.]*) before=$bal;; esac
  timeout $(( CLAIM_MIN * 60 )) node claim.mjs --config "$CFG" 2>&1 \
    | grep -E "finalized|granted|daily cap|low_balance|rate limited|1015" | tail -2 | sed 's/^/  /' || true
  after=$(fresh)
  case "$after" in ''|*[!0-9.]*) after="?";; esac
  # any rise in the balance during the claim window is a grant
  if [ -n "$before" ] && [ "$after" != "?" ] && awk -v a="$before" -v b="$after" 'BEGIN{exit !(b > a)}'; then
    grants=$((grants + 1))
    save_budget
    echo "  grant $grants/$MAX_GRANTS today"
  fi
else
  before=$bal
  after=$bal
fi
echo "step: balance $before -> $after FLOP, spent $spent/$TARGET_SPEND, grants $grants/$MAX_GRANTS"
exit 0
