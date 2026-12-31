#!/bin/bash
# Reclaim pass used by flop-reclaim.timer.
# 1. timeout sweep (reclaim_extra.mjs) FIRST: it is the only path that can free the
#    reservation slots (open channels past sla.maxDuration).  It now signs with a small
#    tip + explicit nonce, so it no longer stalls at the pool floor.
# 2. CLI finalize for force-settled/closed channels afterwards.  The CLI reuses
#    accountNextIndex without nonce management, so running it concurrently with the sweep
#    (or back-to-back with itself) makes the two fight over the same nonce (Usurped).
#    Keeping it last and bounded means the sweep always gets its shot.
set -uo pipefail
cd /data/workspace/flop || exit 1
[ -r .keypass ] || { echo "reclaim_all: .keypass unreadable" >&2; exit 1; }
export FLOP_KEY_PASSWORD="$(cat .keypass)"
export PYTHONUNBUFFERED=1

cd /data/workspace/flop/node || exit 1
# testnet pool floor sits at priority ~269 (thousands of 0-tip txs): a 0-tip timeout is
# rejected with 1014 forever (nothing reclaimed since 2026-12-26 15:35).  A tiny tip
# (0.05 FLOP) saturates tx priority (pool is FIFO once priority caps at u64::MAX at ~0.035);
# a sub-saturation tip sits behind the whole 4-5k backlog and blocks the account's next nonces.
TIP="${RECLAIM_TIP_FLOP:-0.05}"
SWEEP_BUDGET="${RECLAIM_SWEEP_BUDGET:-300}"
timeout --signal=TERM --kill-after=10 "$SWEEP_BUDGET" node reclaim_extra.mjs --all --tip-flop "$TIP"; rc2=$?
if [ "$rc2" = "124" ] || [ "$rc2" = "137" ]; then
  echo "reclaim_all: timeout sweep cut at ${SWEEP_BUDGET}s budget (pool congested) - continues next tick"
  rc2=0
fi

# reclaim.py (CLI `flop channel finalize`) is DISABLED here: the CLI signs with tip 0 and
# polkadot-js default era 512 -> it either gets 1014 (priority too low) or sits in the pool
# and blocks the wallet nonce lane for up to 17 minutes (all sessions then die 'open lock
# busy' / 'waiting nonce lane'). reclaim_extra above already finalizes settling channels
# with a tip + era 64 + pending-tx guard, so the CLI pass is pure risk.
exit "$rc2"
