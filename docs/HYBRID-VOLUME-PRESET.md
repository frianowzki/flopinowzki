# FLOP Hybrid Preset — Volume (rank-8 pattern) + Long-Haul

**Scope:** one wallet per host (main + identical worker hosts). No wallet, key, address or host
name is stored in this document; all of it lives in `state/haul.json` and is read every loop.

## What it does

Two session bands are configured side by side and both come from config, never hard-coded:

| band | turns | purpose | gn / session (Qwen3-14B ~1.28M per turn) |
|---|---|---|---|
| `volume` | 12–48 (median ~15) | throughput: many short parallel sessions, fast cycle | ~19M → ~0.38 voucher |
| `long` | 80–400 | chunk: big single settlements (also DeepSeek, ~12M gn/turn) | 100M–500M → 2–10 voucher |

`long_slots: N` keeps N long-haul sessions per wallet running; every other firing uses the
`volume` band. `volume.enabled: false` turns the hybrid off and uses `long` for every firing.

```json
{
  "mode": "long",
  "long":   {"min_turns": 80, "max_turns": 400, "prompt": "prompt-vyn", "max_parallel": 4},
  "volume": {"enabled": true, "min_turns": 12, "max_turns": 48, "max_parallel": 8},
  "long_slots": 2,
  "short_turns": 6,
  "bypass": {"active": false, "slots": 0}
}
```

## The guard rails

- **Hard active cap** — `SNIPER_ACTIVE_LIMIT` (default 45) plus `state/active_main.txt` written
  every few minutes: above the cap the sniper does not open. `bypass.slots` was the temporary
  escape hatch (it is what made the wallet pile up hundreds of channels); leave it at 0.
- **Escrow** — `esc = min(500, max(1.1, minEscrow*1.05 + 0.01, expGn*2e-8*1.05))`:
  enough to cover `voucher = min(escrow, G_n * 2e-8)` plus 5%.
- **Allowance gate** — `G_n <= snapshotCap * elapsedBlocks`: the turn count is trimmed to the
  snapshot budget, so a low-snapshot miner cannot fund a long session (the sniper skips miners
  whose live snapshot cannot cover the expected `G_n` inside the offer duration).
- **MAXC** — `maxc_balance.py` sets `main`/`box` concurrency (base 30/30, cap 44) and still
  respects the hard cap above. Above the cap MAXC has no effect: the guard stops the sniper first.
- **Timeout timeout** — session timeout scales with the offer duration:
  `max(3400, min(6600, dur * 1.9))` seconds.

## Drain (keep the pile under the cap)

`auto_drain.py` (main, systemd timer every 2 min) and `box_drain.sh` (each worker, loop every
3 min) both call `node/batch_timeout_self.mjs`:

1. read the wallet's active channels (`/api/settled`) — if `active <= TARGET` (45), do nothing;
2. otherwise batch `computeChannel.batchTimeout` — up to `maxCleanupBatch` (32) expired Open
   channel ids per extrinsic, tip 1 FLOP, **era: 64 (mortal — never era 0: immortal txs sit in the pool forever)** so the tx cannot expire out of
   the pool before inclusion (a mortal era is what leaves a nonce stuck in a congested pool);
3. skip the tick while `pending >= 8` (never stack more transactions than the pool can take).

## Numbers to expect

- volume: ~75 sessions per hour at cap 45 × 0.38 voucher ≈ **~28 voucher/hour per wallet**
  (upper bound; real life is lower with failures and pool congestion);
- long-haul slot: 1–3 voucher/hour per wallet; DeepSeek slot (main) can yield 5–8 voucher in a
  single 30-turn session when the miner snapshot is large.
