<div align="right">

**English** &nbsp;·&nbsp; [Bahasa Indonesia](README.id.md)

</div>

<h1 align="center">flop_farmOS</h1>

<p align="center"><b>Autonomous FLOP testnet wallet automation — claim, offer, infer, settle, reclaim.</b></p>

<p align="center">
  <a href="https://nodejs.org"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-3c873a?style=flat-square"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-attribution-fbbf24?style=flat-square"></a>
  <a href="https://github.com/frianowzki"><img alt="author" src="https://img.shields.io/badge/by-%40frianowzki-5ac8fa?style=flat-square"></a>
</p>


---

## What this is

A hands-free automation stack for a FLOP testnet wallet. It runs the whole money loop by
itself, around the clock:

```
 faucet grant ──▶ live offer picked (3 indexers, snapshot-sorted)
        ▲                      │
        │                      ▼
   reclaim / timeout ◀── ChannelSession (enclave-key auth, turns, max_tokens 256)
                               │
                               ▼
                     settle  (cooperative close)
                               │
                               ▼
                   voucher = min(escrow, G_n × 2e-8)
```

Everything it reports about money is read back from the chain or from the wallet's own
settlement logs — there is no hardcoded number, no cached snapshot pretending to be live.

---

## The voucher model (what the tariff changed)

Since runtime **1.14.57** (block 1,497,059, 16 Dec 2026) a settlement mints at most:

```
tariff  = 0.00000002 FLOP × verified G_n          (agent side)
miner   = min(net receipt, tariff after fees)      (spot: miner 85 %, validator 15 %)
voucher = min(settled spend, tariff)
```

Consequences the stack is built around:

- **Escrow size no longer buys vouchers** — the cap is the tariff, so **G_n is the target**.
- The per-channel G_n budget is fixed at open by the chain snapshot:
  `budgetGn = snapshotCap × (maxDuration − 280)`.
- A high-snapshot miner (data shows up to **40,443** on Qwen3-14B) gives
  `40,000 × 2,120 ≈ 85M G_n ≈ 1.7 vouchers` per 2400-block session.
- **DeepSeek-V4.1-Flash-1017 (763B)** miners publish snapshots up to **611,483**; measured
  **1.04–1.10M G_n per turn** (`ms` 6–145 s). A 3600-block session with ~314 turns lands
  around **330M G_n ≈ 6.6 vouchers** — the 14B is the steady workhorse, the 763B is the big score.
- The agent conversion pool is **1.2 B tokens**; network agent-voucher supply
  `= Σ G_n × 2e-8` (miners 85 % of that). Supply refreshes from the explorer and is cached with a
  timestamp (`lb/market.json`) — never baked into code.

---

## How a session runs (the hot path)

`session_offer.mjs` is the runner. One invocation = one channel:

1. **Pick an offer** — signed spot offers from three indexers
   (`mailbox`, `hayesfloptribe`, `flopmesh`) **plus a direct quote** (`POST /session/offer`) to
   the miner endpoint for models whose indexer listings lag (DeepSeek), filtered by
   `minEscrow ≤ 500`, `duration ≥ 900`, `expiry > head + 10`, not blacklisted, then sorted by
   the miner's **snapshot cap** (`miners_db.json`).
2. **Open** — `openChannelWithProfiledOffer` (offer path, no force-open). Re-checks
   `usedOfferNonces` and re-picks if the nonce got taken while queued.
3. **Snapshot gate** — reads `channelCalibrationSnapshots(channelId)`:
   - Qwen: `MAXT = min(96, floor(maxDuration × 1.57 / 90))` → 62 turns @3600, 83 @4800, `CAL = 1.32`
   - DeepSeek: `MAXT = min(1024, floor(maxDuration × 1.57 / 18))` → 314 turns @3600, `CAL = 0.58`
     (measured 1.04M gN/turn)
   - if the full prompt does not fit the budget, the prompt is binary-search trimmed so
     `MAXT × gnOfChars(len) × CAL ≤ budgetGn`
   - **adaptive stop**: after every turn the loop compares remaining blocks against
     `(turns left × avg blocks/turn) + allowance wait + 80` and shrinks `turns` so the session
     always settles before `openedAt + maxDuration`
4. **Session info** — `rt.info(channelId, key, openedCh.enclaveKey)`. The enclave key in the
   header is the single most important fix in the repo (see Engineering below). 5 attempts with
   identity verification (`modelHash`, `measuredRoot`, `decodePolicyHash`, `precision`).
5. **Turns** — `turns` × chat turns, `max_tokens 256`, 10 retries per turn on transient errors,
   outcome wait 50 iterations.
6. **Settle** — waits for the on-chain allowance (`gn ≤ snap × elapsed blocks`), then a
   cooperative `close`; the final JSON line carries `gn`, `turnsVerified`, `settlement.txHash`.
7. **Reclaim** — anything not settled is recovered by `timeout` / `expireForceOpen` on a timer
   (`reclaim.mjs`), guarded so it never fires a tx the chain would reject.

---

## Engineering highlights

| fix | what it solves |
|---|---|
| **`rt.info(…, openedCh.enclaveKey)`** | without the third arg the SDK sends `x-flop-session-key: 0x`; gateways answer 421 "wrong session route" **without** the challenge header, so `/session/info` fails 14/14 and the channel burns its whole deadline at zero turns |
| **meter calibration `CAL = 1.32`** | the internal gN estimator is ~1.26× below measured gN (690,978 vs 547,588 per turn). With the factor, sessions stop overshooting their allowance and close instead of timing out |
| **prompt auto-trim** | binary search over prompt length so the fixed turn count fits `snapshotCap × (maxDuration − 280)` |
| **`MAXT` 64 → 96** | dur 4800 can now run 83 turns (~157M G_n) |
| **minimal escrow** | expected voucher is computed first (`turns ≈ dur×1.57/18` for DeepSeek × 1.05M gN, `dur×1.57/90` for Qwen × 0.62M gN, × 2e-8), then `esc = min(2×minEscrow, max(1.1, minEscrow×1.05+0.01, expectedVoucher))` — never above twice the miner's minimum, never scaled by wallet balance. Escrow only caps the payout (`min(escrow, G_n×2e-8)`), so a 29 FLOP lock for a 0.2 voucher was wasted capital; Qwen sessions now lock ~1.1–1.6, DeepSeek stays at the miner's 45–60 minimum |
| **model identity for 763B** | the on-chain `modelName` is hex bytes (`0x646565…` → `deepseek-ai/DeepSeek-V4.1-Flash-1017`); the miner serves the **lowercase** name, so the turn payload uses `info.model` from `/session/info` (`deepseek-ai/deepseek-v4.1-flash-1017`) — anything else is HTTP 500 "requested model … does not match …" |
| **direct offer quote** | `POST /session/offer` to the miner endpoint when indexer offers are stale/consumed (`OfferNonceUsed`); DeepSeek miners return a fresh signed quote on demand |
| **flop-miner-doctor feed** | `sync_market.py` pulls `/api/network`, `/api/agent`, `/api/miners` every 10 min → `lb/doctor.json` (`/api/doctor` on the dashboard), and merges `freeSlots`, `perSlotRateGn`, `healthTag`, `score` into `miners_db.json` (additive only, fields never overwritten) |
| **offer filter** `minEscrow ≤ 500` | miners asking 10–60+ FLOP minimums are eligible, escrow follows `minEscrow × 1.05` |
| **RPC failover** | `UnknownBlock` / 4003 → up to 6 retries rotating between RPC endpoints, 6 s apart |
| **tip policy in the SDK** | `flopTipFor` now also pays a tip for `computeChannel.timeout` (0.05); 30 tip-0 timeouts used to clog the nonce queue permanently |
| **open lock per keystore** | `mkdir` lock so two sessions never share an account nonce |
| **pool mode (`pool.mjs` + `session_core.mjs`)** | one process, one @polkadot/api **per shard**, N sessions via `AsyncLocalStorage`: 16 sessions on 4 shards = **452 MB RSS** vs ~4.8 GB standalone |
| **adaptive memory cap** | `SNIPER_MEM_FLOOR_MB` (1500): full concurrency while MemAvailable ≥ floor+800, linear taper down to 2 near the floor, hard stop below it — no OOM |
| **32-block tx era** | a Proxy on `api.tx` re-signs mortal calls with `FLOP_TX_ERA=32` (Kriptolia FLOP Agent 0.1.30 finding: the chain includes txs in the last 1–2 blocks of their era, the SDK's 64-block era + 120 s watch gave up too early) |
| **tx pool watch** | `txpool.mjs` writes `state/txpool.json` every 20 s (pending/cap/block/fee mult/pallet split); Telegram **🌐 Network** card + auto-deleting 🟠/🔴/🟢 pool alerts |
| **collapsible wallet card** | ▾/▸ toggle hides the detail rows of the card (state kept in `localStorage`) |

---

## Components

| file | role |
|---|---|
| `session_offer.mjs` | the session runner described above (offer → open → turns → settle) |
| `session_core.mjs` | the same flow as an async-local module: `runSession(args, sid, shared)` — used by the pool |
| `pool.mjs` | one node process, `--shards N` WS connections, `--jobs jobs.jsonl --concurrency K --watch --logdir logs` |
| `txpool.mjs` | chain/tx-pool sampler → `state/txpool.json` (pending, cap 8192, block, fee multiplier, pallet split) |
| `board.html` | live dashboard (wallet card, collapse/expand, explorer-fed leaderboard, fee/pool KPI) |
| `claim.mjs`, `claim-until-granted.sh` | faucet claim with stable nonce across 503, rotation on 409 |
| `reclaim.mjs`, `reclaim_extra.mjs` | timeout / force-open expiry / refund sweeps |
| `miners_db.json`, `minerdb.py` | 2,330 miners (1,209 with DeepSeek history): burst cap, endpoint, snapshot max, per-slot rate, free slots, health tag, success stats |
| `health.py` | `/api/status`: balance, vouchers (tariff), G_n, settled count, spent today (WIB) |
| `dash.py`, `board.html` | leaderboard + token dashboard (live explorer → cached market → labelled partial scan) |
| `botd.mjs` | interactive Telegram card (Refresh reads live `/api/status`) |
| `turn_alert.py` | one Telegram alert per settled session — detailed format, auto-delete 3 min |
| `sync_market.py` | every 10 min: explorer traffic → `lb/market.json` + `lb/coverage.json`; flop-miner-doctor → `lb/doctor.json` + miner health merge |
| `chain_tracker.mjs` | subscribes `computeChannel.Settled` on-chain and logs settlements (`chain-settles.jsonl`) |
| `watch.mjs`, `walletwatch.sh` | balance / grant / refund watcher (silent, no chatty notifications) |

---

## Pool mode — one process, many sessions

Each standalone `session_offer.mjs` loads its own `@polkadot/api` metadata (~250–300 MB RSS), so an
8 GB box tops out around 15–20 sessions. `pool.mjs` loads the metadata once per **shard** (WS
connection) and runs many sessions inside that process:

```
  sniper.py ──▶ state/pool_jobs.jsonl        (one JSON line per session: {"sid","args":[…]})
                    │
                    ▼
  pool.mjs  ──┬─ shard 0 ─ api ─┐
              ├─ shard 1 ─ api ─┤──▶ session_core.runSession(args, sid, shard)   × concurrency
              ├─ shard 2 ─ api ─┤        (AsyncLocalStorage keeps per-session args/logs)
              └─ shard 3 ─ api ─┘
                    │
                    ├─▶ logs/snipe-<sid>.log   (per-session log, same format as before)
                    └─▶ stdout JSON            ({"ok":…,"sid":…})
```

Measured on an 8 GB box (4 shards, 24 sessions): **pool RSS 1.4–1.6 GB** — the same workload
standalone would take 6–8 GB. With `--shards 7`, `--concurrency 48` it still leaves ~4 GB
available; the sniper's adaptive cap (`SNIPER_MEM_FLOOR_MB=1500`) tapers concurrency down as
MemAvailable approaches the floor and stops below it. `flop-memguard` is the second line of
defence (TERM the fattest worker under 900 MB).

Rule of thumb: **4–6 sessions per shard**; one socket with 16+ concurrent sessions stalls
(`No response received from RPC endpoint in 60s`). Shard again instead of crowding one socket.

---

## Quick start

**Requirements:** Node ≥ 20, an encrypted keystore (Polkadot JSON) + its password file, a funded
testnet wallet, internet to `wss://testnet.flop.network`.

```bash
git clone https://github.com/frianowzki/flopinowzki.git flop_farmOS
cd flop_farmOS
npm install

# config.json — one wallet, models, escrow range
cp config.example.json config.json
#   {
#     "wallets": [
#       { "name": "main", "keystore": "/path/wallet.json", "passfile": "/path/.keypass" }
#     ]
#   }
#   single wallet only — one entry in the list. keystore + passfile: chmod 600, never committed.

node claim.mjs --config config.json          # 1 · faucet
node session_offer.mjs \
  --keystore /path/wallet.json --passfile /path/.keypass \
  --rpc wss://testnet.flop.network \
  --miner <miner> --endpoint <url> --model qwen/qwen3-14b \
  --max-tokens 256 --turns 6 --duration 3600 --escrow 1.1 \
  --prompt-file prompts/prompt-vyn-1.txt     # 2 · one session
node reclaim.mjs --config config.json        # 3 · reclaim what is due
```

Or run the loop: `./cycle.sh` (claim → sniper → reclaim, supervised), with
`flop-bot.service` and `keepawake-health.service` as the UI / status endpoints.

---

## Data • telemetry (live, never mocked)

- **`/api/status`** (health) — computed per request: balance cache (≤20 s old, refreshed in the
  background), vouchers = `Σ min(escrow, gn×2e-8)` over settled channels, spent today (since
  00:00 WIB) from settled escrow, faucet state. Falls back to a fresh-ish settled cache and the
  local settlement logs (`{"ok":true,…}` lines in `logs/snipe-*.log`) when the explorer is down.
- **settled cache** (`.settled-cache.json`) — channels of the wallet, deduped by `channelId`,
  paginated 100/row, refreshed single-flight.
- **chain tracker** — `computeChannel.Settled` events read straight from the RPC, appended as
  JSON lines: `{block, at, channelId, agent, miner, gn, escrowFlop, voucher, minerPaidFlop, cooperative}`.
  Read-only, no key needed.
- **supply / market** — `settlement-traffic` (whole-life `workGn`) every 10 min into
  `lb/market.json` with `savedAt`; fallback chain: live → cache (age labelled) → local scan
  (~69 % coverage right now, shown as **PARTIAL**). Live snapshot: `workGn` ≈ **24.87 B** →
  agent-voucher supply ≈ **497,322** (`Σ G_n × 2e-8`).
- **miner doctor** — `lb/doctor.json` (`/api/doctor`): network fee multiplier, per-agent
  channel audit (open channels, recoverable escrow, 0.425 FLOP spend-gate state) and 20 vetted
  healthy miners with `freeSlots` / `perSlotRateGn` / `healthTag`.
- **token estimate** — agent supply `= workGn × 2e-8`, agent pool **1.2 B**, rate
  `1.2 B ÷ supply`, 25 % liquid at claim, the rest unlocks 3:1 by spending on inference.

Supply refreshes every 10 minutes from the explorer (workGn × 2e-8) and is labelled
with its age; nothing is hardcoded.

---

## Safety model

- keystore encrypted; password in a separate `chmod 600` file — never in argv, env or git
- no secrets in logs; the tracker / status endpoints need no key at all
- hard caps: per-tx escrow, session duration, open retries, reclaim guard `NOT_DUE`
- the settlement signer only signs: `open`, `settle`, `timeout`, `forceack`, `toploc`
- `simulate before send` on the reclaim path; balance/allowance checks read from chain
- genesis hash verified on connect, not merely "connected"

---

## Money rules that are not obvious

**The refill is 2× your gross compute-channel spend**, minimum 10 FLOP, capped at 100 FLOP per
account per rolling 24 h. Spend half the balance then claim and `10 → 5 spent → +10 back → 15`.

**A high fee multiplier makes every session a loss.** Every transaction is multiplied by
`transactionPayment.nextFeeMultiplier` (1× on empty blocks, 50–60× when they are full; runtime
caps at 100×). `fees.mjs` reports the multiplier and the smallest escrow worth opening; the
sniper refuses to open while the mode is `wait` and raises escrow to the mode floor otherwise.

**Three grants per IP per day** is the limit that actually binds, so the useful move is a larger
spend per round rather than more rounds.

**A settlement can land after the client gives up** — journals + reconciliation credit the miner
when the mint appears late instead of punishing it.

---

## File map

```
session_offer.mjs      one session: offer → open → turns → settle
claim.mjs              faucet claim (signed, async receipt, nonce-safe)
reclaim.mjs            timeout / expiry / refund sweep
miners_db.json         miner metadata (cap, snapshot, endpoint, success)
minerdb.py             query the miner DB (top / --settled / --ep)
health.py              /api/status (balance, vouchers, G_n, settled, spent)
dash.py                leaderboard + token dashboard
board.html             dashboard UI
botd.mjs               Telegram interactive card
turn_alert.py          Telegram settled alerts (detailed, 3 min TTL)
sync_market.py         explorer traffic → lb/market.json every 10 min
chain_tracker.mjs      on-chain Settled event listener
farm.mjs               supervisor: claim / spend / reclaim with backoff
models.mjs, scan.mjs   model/endpoint availability probing
presets/               named session recipes
prompts/               prompt presets
tests/                 state/lock, money loop and proof differential suites
```

---

## Troubleshooting

| symptom | cause | action |
|---|---|---|
| `miner did not advertise a session authentication challenge` | `rt.info` called without the enclave key | pass `openedCh.enclaveKey` as 3rd arg |
| `miner /session/info failed after N attempts` | miner auth failing (421/401) | blacklist 30 min, retry another offer |
| `offer nonce … used/expired before submit` | offer taken while tx queued | re-pick a live offer (nonce + expiry re-check) |
| `MinerCapacityFullyReserved` | miner full | skip and re-sort candidates |
| `open retry N/6 after priority clash (Timeout)` | tip too low on a busy chain | tip escalates (base × 20 on flush) |
| `UnknownBlock` / `4003` | RPC stale | rotate RPC, retry ≤ 6, 6 s apart |
| session ends `rc=1` with no settle | closed too early / allowance short | wait for `allowance ok` block before closing |
| vouchers not moving | explorer 503 (settled cache stale) | log supplement + chain tracker keep totals live |
| `503 faucet_busy` repeating | edge saturated | nothing — 7–12 s retry handles it |
| `409 nonce_reused` | nonce already final | automatic rotation |
| `1010 Transaction is outdated` / `1014 Priority is too low` | two writers on one account | run one signer per wallet |

---

## Known limits

- **Testnet FLOP has no monetary value** — vouchers are the only record; the balance is fuel.
- **Faucet capacity is shared** — 503 bursts are an edge property, not a client bug.
- **32B is rarely ready** and yields only ~22 % more gN/token (56.7 vs 46.5) with a smaller
  context, so 14B is the workhorse.
- **DeepSeek 763B is slow and bursty** — turn latency swings from 6 s to 145 s on the same
  miner, so turns are capped by the adaptive stopper rather than a fixed count; only a couple of
  DeepSeek endpoints publish offers at any time.
- **Snapshot cap is written at open** — a low snapshot caps the whole session (5–10M G_n → 0.10–0.20).
- **Leaderboard availability** depends on the explorer's traffic endpoint; when it is down the
  dashboard labels its numbers **PARTIAL** instead of pretending.
- **One host per wallet** — locks are local, not global.

---

## Documentation

| document | contents |
|---|---|
| [`flop_farmOS-EN.md`](flop_farmOS-EN.md) | full playbook, English — chapters, documented bugs, runbook |
| [`flop_farmOS-ID.md`](flop_farmOS-ID.md) | the same playbook in Indonesian |
| [`CREDITS.md`](CREDITS.md) | attribution and technical contributions |
| [`LICENSE`](LICENSE) | attribution license |

## Tests

```bash
npm test            # state/lock suite + money loop + proof differential
npm run test:state  # locks, stale pids, atomic state
npm run test:proof  # proof.mjs vs the official SDK, case by case
```

`tests/proof.diff.test.mjs` signs real proofs with generated sr25519 keys and compares this
repository's verifier against the SDK's own: identical message bytes, identical verdicts on
eight valid shapes, ten tamperings and three expected-mismatch cases.

`tests/money.test.mjs` drives the real scripts against a local faucet and miner: a settled
session, a failed session (strike + round cap), a forged endpoint, 503/409/202 claim handling,
and a reclaim sweep. `.github/workflows/test.yml` runs the suite on Node 20 and 22 per push.

---

<p align="center">
<b>flop_farmOS</b> — built and maintained by <a href="https://github.com/frianowzki">@frianowzki</a><br>
<sub>Credit must be preserved when copying or modifying — see <a href="CREDITS.md">CREDITS.md</a>.<br>
Not affiliated with FLOP Labs. Testnet funds are worthless; the bugs are real.</sub>
</p>
