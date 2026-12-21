# Spender (single-wallet) — what changed

Single-wallet FLOP testnet spender: one keystore (`wallet.json` + `.keypass` in `$FLOP_STATE`),
one shooter process, one watcher/guard loop. Nothing here assumes more than one wallet.

## Shooter (`shoot_mix567.py`)

- share of turns: `--p7 0.12 --p6 0.85` → 7-turn 12%, 6-turn 85%, 5-turn 3%
- escrow policy: `--escrow 1.0` when balance > 100 FLOP, else 0.5
- `--max-shots 100000`, `--min-balance 2.0`
- concurrency: `FLOP_SHOOT_CONCURRENCY=16` (max in-flight sessions); RAM guard `FLOP_SHOOT_MIN_AVAIL_MB=1800`
  (prints `hold: ...` and waits when free RAM is below it)
- backoff after failed shot: `sleep(min(30, 2*fails) + jitter)` (resets on success)
- staggered miner start: `i = random.randrange(0, 100000)` so sessions do not line up on the same miner offer
- loop wrapper (`shoot_loop.sh`): `flock -n 9` single instance, restarts the shooter with a fresh tag

## Session open (`session_offer.mjs`)

- offer discovery retry: 14 attempts (was 8), backoff `min(12s, 1.5s + i*1s) + jitter`
- silent alerts: `disable_notification: true`

## Miner lists (fit5 / fit6 / fit7)

Loose filter: rate ≥ 8000, free ≥ 1.3× rate, reliability ≥ 0.25, need ≤ duration − 280,
operator ≠ flopmesh, live signed offer present.

## Reservation cap & closing

- `computeChannel.TooManyActiveReservations` cap scales with escrow → cap-guard trigger
  `trig = int(150 / escrow)`; when `open >= trig` close ≈50% (min 20, max 190)
- close paths: `close100.mjs` (explorer listing, timeout-expired only) and the RPC fallback
  `openlist.mjs` (filter still-open ids via `api.query.computeChannel.channels`) +
  `reclaim_extra.mjs --channel <id> --force --anyway`
- never close while the shooter runs (same-account nonce collisions)

## Watchers

- `turn_alert.py` — per-turn Telegram alert, TTL 5 s, pending queue persisted
  (`turn_alert_pending.json`) + retry delete
- `notify.mjs` — settled/faucet/escrow alerts, TTL 60 s, silent
- self-cycle script: suspend+resume the box when `maxRunMinutes − age < 30` (manual pause owes
  no cooldown; run it from an external host because a suspended box cannot resume itself)

## Files

`shoot_mix567.py` · `session_offer.mjs` · `openlist.mjs` · `close100.mjs` · `notify.mjs`
(plus `reclaim_extra.mjs` in this repo).
