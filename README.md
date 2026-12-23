<div align="right">

**English** &nbsp;·&nbsp; [Bahasa Indonesia](README.id.md)

</div>

<h1 align="center">flop_farmOS</h1>

<p align="center"><b>Autonomous FLOP Testnet wallet automation — claim, spend, settle, reclaim.</b></p>

<p align="center">
  <a href="https://nodejs.org"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-3c873a?style=flat-square"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-attribution-fbbf24?style=flat-square"></a>
  <a href="https://github.com/frianowzki"><img alt="author" src="https://img.shields.io/badge/by-%40frianowzki-5ac8fa?style=flat-square"></a>
</p>

---

## What this is

A single-wallet automation stack for the FLOP testnet. It does four things in a loop, without a human:

1. **Claims the faucet** — signed ed25519 claim, async receipt polling, stable nonce across `503`s, automatic rotation on `409`.
2. **Spends on a miner that proves it is alive** — two live probes (`info-proof` → `offer 200`), escrow 6–10 FLOP, 1024 tokens per session.
3. **Waits for real settlement** — the result is read back from chain state (`aggregateGn`, `minerPaid`), not from the client's own report.
4. **Takes the escrow back** — `timeout` / `expireForceOpen` / `finalize` on a schedule, with a `NOT_DUE` guard so it never fires a transaction the chain would reject.

Everything it says about money comes from the chain. Nothing is hardcoded, nothing is a snapshot.

**Measured, not assumed:** 775.8 FLOP of escrow got stuck across a week of running; 775.8 FLOP came back through `timeout`; 0 was lost. The only real cost was network fees.

---

## Table of contents

- [Requirements](#requirements)
- [Install](#install)
- [Configuration](#configuration)
- [Commands](#commands)
- [How it works](#how-it-works)
  - [1 · Faucet](#1--faucet)
  - [2 · Miner selection](#2--miner-selection)
  - [3 · Session and settlement](#3--session-and-settlement)
  - [4 · Reclaim](#4--reclaim)
- [Measured numbers](#measured-numbers)
- [Design decisions and why](#design-decisions-and-why)
- [Safety model](#safety-model)
- [File map](#file-map)
- [Troubleshooting](#troubleshooting)
- [Known limits](#known-limits)
- [Documentation](#documentation)

---

## Requirements

| Item | Value |
|---|---|
| Node | **≥ 20** (`AbortSignal.timeout`, `undici`, native `fetch`) |
| OS | Linux, macOS, Windows |
| Chain | FLOP Testnet — genesis `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` |
| Address format | ss58, prefix `42` |
| RPC | `wss://testnet.flop.network` (the only endpoint that follows the real chain) |
| Wallet | encrypted keystore JSON + a password file (one line) |

---

## Install

```bash
git clone https://github.com/frianowzki/flopinowzki.git
cd flopinowzki
npm install
```

Then:

```bash
cp config.example.json config.json      # Windows: copy config.example.json config.json
mkdir -p wallets

# wallets/my-wallet.json  -> the encrypted keystore (never leaves your machine)
# wallets/password.txt    -> just the password, one line, chmod 600
```

Verify before letting it spend anything:

```bash
node status.mjs  --config config.json             # balance + vouchers, read from chain
node scan.mjs    --config config.json             # which miners are genuinely ready now
node spend.mjs   --config config.json --dry-run   # would it open a session? no money moves
node reclaim.mjs --config config.json --once      # closes only what is eligible
```

Start it:

```bash
node farm.mjs --config config.json
```

`farm.mjs` supervises three workers — `claim`, `spend`, `reclaim` — and restarts a dead one with backoff (60 s → 300 s). Every worker writes its own log next to the wallet.

---

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `rpc` | `wss://testnet.flop.network` | chain endpoint. Anything else risks a forked view of the chain |
| `faucet` | `https://faucet.flop.network` | faucet base URL |
| `models` | `["auto"]` | `"auto"` = rank by live availability; or a fixed list tried in order |
| `modelRank` | `["32b","14b","8b","4b"]` | preference order used by `"auto"` |
| `escrow` | `10` | FLOP locked per session |
| `escrowMax` | `10` | hard ceiling — a miner with a weird floor can never open a huge channel |
| `tokens` | `1024` | output tokens per session; 1024 is the network ceiling |
| `sessionTimeout` | `1800` | seconds to wait for settlement before giving up |
| `pauseSeconds` | `30` | delay between rounds |
| `maxTriesPerRound` | `3` | sessions a single round may open before it stops — every attempt pays a fee |
| `reclaimSeconds` | `300` | how often `reclaim.mjs` sweeps |
| `claimMinHours` | `0` | local cooldown. **0 = leave it to the server**, the only authority |
| `requireBalance` | `true` | refuse to open a session the wallet cannot cover; set `false` only when something outside this script funds the wallet |
| `shards` / `shard` | `1` / `0` | split miner candidates between workers so they stop chasing the same cheapest miner |
| `directories` | 5 built-in | miner directory endpoints |
| `prompt` | random of 5 | fixed prompt instead of a random one |
| `wallets[].name` | — | label used in logs |
| `wallets[].keystore` | — | path to the encrypted keystore JSON |
| `wallets[].passfile` | — | path to a file holding the password |
| `wallets[].proxy` | `""` | optional `http://user:pass@host:port` used for faucet and miner calls |

An empty string means "use the default". `rpc` and `faucet` get their scheme added when omitted.

---

## Commands

| Command | What it does | Useful flags |
|---|---|---|
| `node farm.mjs` | runs claim + spend + reclaim, restarts dead workers with backoff | `--config` |
| `node claim.mjs` | faucet loop: async `202`, receipt polling, nonce rotation | `--once`, `--wallet` |
| `node spend.mjs` | one paid session per wallet per round | `--rounds N`, `--dry-run`, `--wallet` |
| `node reclaim.mjs` | sweep that closes every eligible channel | `--once`, `--every 300`, `--wallet` |
| `node status.mjs` | balance, vouchers, session counters, last claim | `--json` |
| `node vouchers.mjs` | on-chain vouchers: mints, total units, last 5 mints | `--address`, `--json` |
| `node scan.mjs` | probes **every** directory endpoint and lists what is ready | `--concurrency 30`, `--model`, `--json` |
| `node models.mjs` | per-model availability, not per endpoint | `--probe 12`, `--json` |
| `node session.mjs` | opens exactly one session, or audits one | `--reconcile 0x…`, `--debug` |
| `node reclaim_extra.mjs` | the transaction sender behind `reclaim.mjs` | `--all`, `--channel 0x…`, `--dry-run`, `--force` |
| `./push.sh N [escrow]` | N settlement rounds, cheapest ready miner first, 30 min cooldown per failure | `FLOP_CONFIG` |
| `./cycle.sh N` | spend half the balance, take the refill, repeat N times | — |
| `./reconcile.sh` | credit miners whose settlement landed after the round was written off | — |
| `node journal.mjs` | list or add pending rounds by hand | `add`, `list`, `drop` |
| `./dailyclaim.sh` | burst-claim the whole faucet allowance in one window | `--quiet` |
| `./walletwatch.sh` | refill when low, re-derive escrow, close due channels | `--quiet` |
| `./fundwatch.sh` | check the faucet's own health before claiming | `--claim`, `--quiet` |
| `node pick.mjs` | next miner to try, skipping anyone in cooldown | `--ok`, `--failed` |
| `node bal.mjs` | free balance in FLOP, one line | `<keystore>` |

Every command accepts `--config <file>`.

---

---

## Money rules that are not obvious

These three numbers decide whether a run grows or drains, and none of them is in the CLI help.

**The refill is 2x your gross compute-channel spend**, minimum 10 FLOP, capped at 1000 FLOP per
account per rolling 24 hours. Straight from the faucet's own description:

> Refills scale at 2x finalized gross compute-channel spend, with a 10 FLOP minimum and a 1000
> FLOP per-account rolling 24h cap. Near the cap, refills use the remaining whole-FLOP allowance
> down to 2 FLOP. Qualifying refills have no address cooldown.

So spending half the balance and then claiming turns `10 -> 5 spent -> +10 back -> 15`, and the
next cycle starts from a bigger number. `refillFlop: 10` in `/limits` is a floor, not a ceiling.

**A high fee multiplier makes every session a loss, so `push.sh` checks it first.** Every
transaction is multiplied by `transactionPayment.nextFeeMultiplier` (1x on empty blocks, 50-60x when
they are full; the runtime caps at 100x and the SDK refuses to open above 50x). At 58x a small channel
costs almost its escrow to open, miners stop serving escrows below roughly 3.3 FLOP because the
evidence fee eats the payment, and one failed session costs about one successful one. `fees.mjs`
reports the multiplier, the mode and the smallest escrow worth opening:

```bash
node fees.mjs            # 36.17 wait 3.3 0.4
node fees.mjs --gate     # exit 3 = do not open anything now
```

`push.sh` refuses to open a session while the mode is `wait` (default limit 30x, `FLOP_MAX_FEE_MULT`)
and raises the escrow to the mode floor otherwise, so a round at 38x does not quietly burn 0.5 FLOP on
a channel no miner wants. The bot shows the same numbers behind the `⛽ Fee` button.

**Three grants per IP per day is the limit that actually binds.**

```
"perClient": { "ipGrantsPerDay": 3, "ipRangeGrantsPerDay": 20 }
```

The 1000 FLOP daily cap is a ceiling, not an allowance: it can only be reached by spending a few
hundred FLOP, and you only get three chances to claim per day from one address. So the useful move
is not more rounds but a larger spend per round - which is what `step.sh` with
`FLOP_ESCROW_DIV=2` does.

**A settlement can land after the client gives up.** Mints have been observed five to thirty
minutes after a round reported `outcome unknown`. `push.sh` waits a configurable grace window
(`FLOP_VOUCHER_GRACE_MIN`, default 10) and then journals the round, so `reconcile.sh` can credit
the miner when the mint finally appears instead of punishing it.

**Reads belong on HTTP, transactions on the socket.** The testnet websocket has been measured at
20-40 s per query while the same node answers JSON-RPC over HTTPS in about 0.3 s. `bal.mjs` and
`status.mjs` take the HTTP path; anything that needs a subscription keeps the websocket.

**The channel deadline must outlast the inference.** `session.mjs --duration 300` aborts every
session before the miner can settle; the error (`no settlement within 300s`) is identical to a
miner that never answers, so it is easy to blame the wrong side. `--duration 900` settles.

**A failed session costs the open fee, not the escrow.** The escrow returns when the deadline
passes and the channel is force-closed, so a failure is expensive in time, not in capital. That
is why a miner that fails is parked for 30 minutes instead of being retried immediately: the fee
is the only thing you lose, and retrying burns it again.

---

## Automation that runs by itself

| Script | Cadence | What it protects you from |
|---|---|---|
| `dailyclaim.sh` | once a day, e.g. 08:00 local | dribbling claims that waste the per-IP budget |
| `walletwatch.sh` | every 5 minutes | escrow drifting away from the balance, channels expiring unnoticed |
| `push.sh` | on demand or from `cycle.sh` | burning fees on miners that never settle |
| `fundwatch.sh` | every 15 minutes | claiming while the faucet's own wallet is empty |

`walletwatch.sh` keeps the escrow at **half the balance** (floor 1, cap 25). Half is the size that
always qualifies for a refill and still leaves a next round if the session is a total loss.

## How it works

```
 ┌─────────┐   202 + receipt   ┌──────────┐   escrow   ┌───────────┐
 │ faucet  │ ────────────────► │  wallet  │ ─────────► │  channel  │
 └─────────┘                   └──────────┘            └─────┬─────┘
      ▲                             ▲                        │ compute
      │ refill = 2 × spend          │ escrow returns         │ 1024 tok
      │                             │                        ▼
      │                       ┌─────┴─────┐            ┌───────────┐
      └───────────────────────│  reclaim  │◄───────────│  settle?  │
                              └───────────┘  timeout   └───────────┘
```

### 1 · Faucet

The claim is a signed message, not a session:

```
flop-faucet-agent/v1|<genesis>|<ss58 address>|<nonce>
```

ed25519, sent as hex, posted to `/v1/testnet/agent-claims` with `async: true`.

| Answer | Meaning | What the script does |
|---|---|---|
| `200` | paid synchronously | done |
| `202` + receipt | accepted, queued | polls `/status` with `Authorization: Bearer <receipt>` until `finalized` |
| `503 faucet_busy` | edge full, **nothing paid** | retries the **same payload** after 7–12 s |
| `409 nonce_reused` | that nonce is final | rotates to a fresh nonce |
| `403 agent_spend_missing` | needs ≥ 0.425 FLOP settled | pauses 30 minutes |
| `403 agent_daily_cap` | 24 h allowance used | pauses 30 minutes |
| `502 transfer_failed` | faucet side failed, unpaid | new nonce later |

Why retry fast with the same nonce: an identical payload is an identical transaction, so it cannot be paid twice. A 60-second cadence never caught a grant in 105 attempts; 7–12 seconds caught one on the eighth.

The claim path is tested against a mock faucet that **independently verifies the signature**:

```
503 → 503 → 409 (rotate) → 202 → finalized
{"attempts":4,"distinctNonces":2,"signaturesAllValid":true}
```

`distinctNonces: 2` proves the nonce survived two `503`s unchanged and changed only on `409`.

### 2 · Miner selection

Two live probes. A miner must pass both or the session is not opened:

```
1. PROOF        /session/info-proof is live (genesis, ready, model)
2. SLOT         /session/offer returns 200
```

Opening a session pays a fee whether or not the worker produces compute, so a miner that fails a probe is skipped rather than tried.

Candidates come from five directories, deduplicated per **(miner, model)** pair, filtered by:

- `floor <= escrowMax` — a miner asking more than you will ever pay is dropped
- model matches the current target
- fewer than **2 strikes** recorded for that `model:miner` pair

Workers split the candidate list with `crc32(miner) % shards`. A slice with fewer than three candidates falls back to the full pool — otherwise a thin pool leaves workers idle for hours.

A failed session records a strike; a settle resets it. Two strikes remove the miner from that model's pool.

### 3 · Session and settlement

```
escrow = max(config.escrow, miner.floor)      capped by escrowMax
tokens = 1024                                 network ceiling, not a model limit
via    = force                                pins the channel id before submission
fee    = base 0.0121 × nextFeeMultiplier      ceiling 1000×
RPC    = 90 s                                 short timeouts produce "outcome unknown"
```

A session ends `cooperative`, `force`, or `timeout`. Only a settled session pays the miner and mints vouchers. The client's own report is never trusted — after every attempt the script reads the account balance and, when there is a channel id, reconciles it on chain.

Balance guard: a wallet needs `escrow + 2` FLOP free before a session starts, so a session can never open on a balance that cannot cover its own fee.

### 4 · Reclaim

There is no passive refund. Escrow comes back only when a transaction is sent:

| Channel state | Call | Result |
|---|---|---|
| `open`, deadline passed | `computeChannel.timeout` | full escrow returns |
| `pendingAck` | `computeChannel.expireForceOpen` | escrow returns |
| `forcePending` | `computeChannel.finalize` | funds split |
| `open`, deadline **not** passed | — | reported `NOT_DUE`, nothing sent |
| fee > escrow | — | reported `SKIP_NOT_WORTH_FEE`, skipped on purpose |

The deadline is read from the channel's own storage (`sla.maxDuration` + `openedAt`), not guessed. When the chain rejects the nonce as stale — usually because another process signed for the same wallet — the script waits four seconds and retries once.

---

## Session reliability & throughput (2026-12-23)

What changed after the fee market pinned at 100× and most opens died before turn 1:

| Area | Behaviour |
|---|---|
| Pre-open gate | signed `/session/info-proof` must say `ready: true` and the proof model must match the offer; 3 retries then abort **before** opening the channel |
| Open lock | per-wallet `/tmp/flop-openlock-<addr>` mkdir lock held until the open tx is finalized; a lock older than 180 s is taken over (stale) |
| Unconfirmed open | scan blocks from `headBeforeOpen` for `computeChannel.ChannelOpened` (agent + miner + model match) → continue the session with the recovered channel id |
| 1014 / nonce stuck | open retries 7× with 15/30/45/60/60/60 s waits; `nonce_guard.mjs` flushes a stuck nonce with a tipped self-transfer; `FLOP_TX_TIP` (e.g. `500000000000000000` = 0.5 FLOP) adds a tip to SDK submissions (`transaction-signer.js` / `flop-submitter.js`) |
| gN meter | per-turn gN computed from prompt chars: `30·(tokens+out) + 819·(tokens²/2 + …)/1e6` (14B); 32B-FP8 uses `ATT=2250`. Prompt is truncated by binary search so `MAXT` turns fill the snapshot budget (`snap·(maxDur−280)`), `MAXT = min(64, max(12, maxDur·1.57/90))` |
| Turns | min 3 (1–2 turn sessions removed), escrow floor 1.10, duration honours the offer (`maxDuration`), `dur >= 1800` offers preferred |
| Miner selection | kiyo `score` ranking (14B primary, 32B fallback per shot), TrackingPort `successRate24h >= 0.7 & settled24h >= 8`, FLOPScan `settlesReliably` (`closed >= 5, ratio >= 0.9, lastPaid <= 6h`) |
| Busy / failures | `miner_busy` → 5 min cooldown (not a 12 h blacklist); `/session/info` retried 14×; snapshot read capped at 15 retries with backoff |

Environment: `FLOP_SHOOT_CONCURRENCY` (sessions in parallel), `FLOP_TX_TIP` (plancks, tip per submission), `FLOP_SHOOT_MIN_AVAIL_MB`.

---

## Measured numbers

Every figure below came from chain reads and run logs.

| Metric | Value |
|---|---|
| Open fee at 50–60× multiplier | 0.60–0.73 FLOP (fee = 0.0121 × multiplier) |
| Open fee at 85–99× multiplier | 1.03–1.20 FLOP |
| Settle fee | ~0.44 FLOP |
| Settlement rate, `sessionTimeout 600` | 52% |
| Settlement rate, `sessionTimeout 1200` | **74%** |
| Settlement rate, 15 Dec live run (`--duration 900`, escrow 1-10) | ~30-40% of attempts |
| Voucher growth, 15 Dec live run | +5 to +6 every 25-30 minutes while the loop runs |
| Escrow per settle (mixed models) | 8.45 FLOP |
| `G_n` per settle | 23,939 |
| `G_n` per 1 FLOP of escrow | 2,833 |
| Vouchers | **1:1** with settled escrow |
| Escrow stuck, cumulative | 775.8 FLOP |
| Escrow returned via `timeout` | 775.8 FLOP |
| Escrow permanently lost | **0** |
| Read over websocket (measured) | 24,000 ms, then timeouts at 40,000 ms |
| Read over HTTP (measured) | ~280 ms for the same query |
| Grants per IP per day | **3** (`ipGrantsPerDay`) |
| Grants per IP range per day | 20 (`ipRangeGrantsPerDay`) |

**`G_n` by model** (1024 tokens; matches `2 × params × tokens`):

| Model | `G_n` per session | `G_n` per FLOP |
|---|---|---|
| 4b | 9,036 | 904 |
| 8b | 18,035 | 1,804 |
| 14b | 32,406 | 3,241 |
| 32b | 71,988 | 7,199 |

**Token ceiling, tested:**

| Tokens | Result |
|---|---|
| 1024 | settles normally |
| 2048 | worker goes silent, compute 0 |
| 4096 | same |
| 8192 | same |

**Faucet rules, read from `/limits` and `/chain`:**

```
first grant       1 FLOP
refill            2 × spend since the last grant
minimum refill    10 FLOP
spend requirement 0.425 FLOP settled
rolling cap       1000 FLOP / 24 h
cooldown          none — spend and the cap are what bind
```

---

## Design decisions and why

| Decision | Reason |
|---|---|
| Nonce stays fixed across `503` | the payload is unchanged, so the transaction is unchanged; rotating throws away a valid attempt |
| Retry 7–12 s, not 60 s | measured: 105 attempts at 60 s produced zero grants |
| `claimMinHours: 0` | a local cooldown was blocking refills the faucet would have allowed; the server is the only authority |
| 1024 tokens | 2048+ reliably produces zero compute — the worker stops responding |
| `sessionTimeout` 1200–1800 | 600 s cut slow miners short: 41% timeouts |
| escrow 6–10 | the open fee is fixed per transaction, so a larger escrow cuts overhead from ~20% to ~8% |
| three gates before opening | the fee is spent even when compute is zero |
| 2 strikes per `model:miner` | one dropped RPC must not permanently remove a good miner |
| sharding with full-pool fallback | without it five workers pick the same cheapest miner; with a hard slice they starve on thin pools |
| `NOT_DUE` before sending | a rejected `timeout` is a wasted round trip and a misleading log line |
| one writer per wallet | two signers on one account produce `1010 Transaction is outdated` / `1014 Priority is too low` |
| `escrowMax` always enforced | a miner advertising a 50 FLOP floor must not be able to lock 50 FLOP |

---

## Safety model

- **Password never travels.** Read from a file, never from argv, never printed, never logged.
- **Per-wallet lock.** Created with `wx` so two processes cannot both win; a lock whose PID is dead is cleared automatically.
- **Hard escrow ceiling.** `escrowMax` caps every channel regardless of what a miner asks.
- **Chain identity checked.** The genesis hash is verified, not just "connected".
- **Dry runs.** `spend --dry-run` and `reclaim_extra --dry-run` exercise every decision without moving money.
- **Bounded logs.** Rotated at 3 MB per tag.
- **Friendly failure.** A missing config, broken JSON or wrong password prints one actionable line; `FLOP_DEBUG=1` gives the full trace.

---

## File map

| File | Responsibility |
|---|---|
| `farm.mjs` | supervisor: spawns claim/spend/reclaim, restarts with backoff |
| `claim.mjs` | faucet: signing, async receipt, nonce policy, backoff |
| `spend.mjs` | miner discovery, three gates, sharding, strikes, one session per round |
| `session.mjs` | one direct session through the official SDK; channel reconciliation |
| `reclaim.mjs` | sweep loop over wallets, per-wallet lock |
| `reclaim_extra.mjs` | picks `timeout` / `expireForceOpen` / `finalize` and sends it |
| `status.mjs` | chain snapshot: free balance, vouchers, counters |
| `vouchers.mjs` | on-chain voucher stream: mints, total units, recent mints |
| `scan.mjs` | full directory scan with two-gate probing |
| `models.mjs` | per-model availability with parallel probing |
| `balcached.sh` | balance with a 15 s cache and retries, for the shell scripts |
| `deploy.sh` | copies release files beside the target and renames them in, so a running script is never truncated |
| `harvest.sh` | small-escrow loop: spend the minimum, take the 10 FLOP floor, repeat |
| `ladder.sh` | staged climb: cross the 5 FLOP threshold, then grow the spend until the cap |
| `presets/` | named configurations: conservative, balanced, aggressive, tiny, gn-max, claim-only, offer-long-14b |
| `claim-until-granted.sh` | keep asking the faucet with one nonce until a grant finalises |
| `settle-then-claim.sh` | wait for the session to close, then claim the refill |
| `earn-loop.sh` | claim → spend 80% → settle → repeat |
| `spend-until-dry.sh` | halve the balance into back-to-back sessions when no refill is possible |
| `step.sh` | one rung per invocation, so a scheduler drives it and a failure costs one tick |
| `cycle.sh` | spend half the balance, take the refill, repeat |
| `journal.mjs` | records a round whose settlement could not be confirmed, for later reconciliation |
| `reconcile.sh` | asks the chain whether that late mint arrived, then credits the miner |
| `push.sh` | settlement rounds, cheapest ready miner, 30 min cooldown on failure |
| `dailyclaim.sh` | one burst a day takes the whole faucet allowance |
| `walletwatch.sh` | escrow from balance, due channels closed, refill when low |
| `fundwatch.sh` | checks the faucet can actually pay before asking |
| `pick.mjs` | next miner to try, skipping anyone in cooldown |
| `bal.mjs` | free balance in FLOP on one line |
| `session_offer.mjs` | offer-open long session: N turns of one prompt, signed `/session/info-proof` pre-open check, prompt trimmed by the official gN meter (`30/token + 819·attention`), MAXT 12–64 time-capped, snapshot-cap gate, per-wallet open lock w/ stale takeover, block-scan recovery for unconfirmed opens, waits the calibration allowance, closes cooperatively (the `offer-long-14b` preset) |
| `shoot_mix567.py` | Python shooter: live offers (expiry-aware, mailbox → flopmesh → hayes), miner quality gates (TrackingPort success/settled, FLOPScan settle record `closed>=5, ratio>=0.9, lastPaid<=6h`, kiyo expected-gN ranking), 14B primary → 32B-FP8 fallback, dur>=1800 priority, escrow floor 1.10, busy cooldown 5 min, `OfferNonceUsed` cache invalidation |
| `nonce_guard.mjs` | every 2 min: if our wallet has a tx pending at the on-chain nonce (stuck), flush it with a tipped self-transfer at that nonce (tip 10×, 50× when stuck ≥4 streaks; min 8 min between flushes) |
| `flush_nonce.mjs` | manual tool: tipped self-transfer at the stuck nonce (`node flush_nonce.mjs <keystore> <password-file> [tipMult]`) to advance the nonce |
| `autobump.py` | measure one hour of logs, then raise `FLOP_SHOOT_CONCURRENCY` if the settle-rate gates pass |
| `proof.mjs` | verifies a miner's `info-proof`: sr25519 signature over the challenge, the miner account, the model identity |
> The `info-proof` is verified cryptographically: the session key signs the fresh challenge,
> the miner account in the proof must equal the address the directory advertised, and the model
> identity is hashed into the signed bytes. A static JSON body cannot pass. The enclave key is
> not cross-checked against on-chain registration — that is the remaining trust boundary.

| `common.mjs` | config loading, per-wallet state (`state-<wallet>-<kind>.json`), logs (`<wallet>-<tag>.log`), locks, proxy fetch, child processes, friendly errors |

---

## Troubleshooting

| Symptom | Meaning | Action |
|---|---|---|
| `503 faucet_busy` repeating | edge saturated | nothing — the 7–12 s retry handles it |
| `409 nonce_reused` | nonce already final | automatic rotation |
| `403 agent_spend_missing` | no 0.425 FLOP settled yet | settle one session |
| `403 agent_daily_cap` | 1000 FLOP / 24 h used | wait for the next window |
| `NOT_DUE` | channel deadline not reached | wait; the sweep retries |
| `SKIP_NOT_WORTH_FEE` | reclaim fee exceeds escrow | intentionally skipped |
| `1010 Transaction is outdated` | stale nonce — another process signs for this wallet | run reclaim on **one** host |
| `1014 Priority is too low` | a same-nonce transaction is still in the pool | stop the second writer, retry |
| `cannot reach … after 30s` | wrong or dead RPC | check `rpc` in config |
| `no live signed offer` | offer expired | pick another miner with `scan.mjs` |
| `outcome unknown` at open | RPC too slow, transaction may have landed | reconcile the channel id before retrying |
| config not found / invalid JSON | no `config.json` | copy `config.example.json` |
| `Invalid package config …package.json` or a 0-byte file in `node_modules` | a truncated install, usually a full disk (`npm error nospc`) | free space, `rm -rf node_modules`, `npm install` again |

---

## Known limits

**Testnet FLOP has no monetary value.** The network's own documentation states that a faucet grant
earns no airdrop credit; what records activity is the Agent voucher, which mints 1:1 with settled
escrow. Treat the balance as fuel for testing, not as a reward.


- **Faucet capacity is shared.** `503` bursts are an edge-capacity property, not a client bug.
- **32b is rarely ready.** Across repeated scans, `qwen/qwen3-32b-fp8` usually has 0–1 ready endpoints while 14b carries the load. `models: ["auto"]` exists for that reason.
- **Leaderboard value is not the 1:1 asset.** The on-chain voucher mints 1:1 with settled escrow, but the leaderboard score is `min(paid, G_n × 2e-8)`, where `G_n` binds. Higher models raise `G_n` per voucher without raising escrow.
- **The enclave key is not bound on chain.** `flopSessionKeys.sessions(miner, enclave)` returned
  `null` and `sessionCount` `0` for a miner that was serving traffic during this audit, so a
  registered-key comparison cannot be used as a gate. What the verifier proves is possession of
  the enclave key, freshness of the challenge, and that the proof names the advertised miner
  account; a host that copies the account id and signs with its own key can still pass. The real
  backstop is the chain: the channel opens against the miner's account, so a spoofed endpoint
  cannot take the escrow — it can only waste one session's fee.
- **One host per wallet.** Locks are per machine, not global.

---

## Documentation

| Document | Contents |
|---|---|
| [`flop_farmOS-EN.md`](flop_farmOS-EN.md) | full playbook, English — 17 chapters, 33 documented bugs, runbook |
| [`flop_farmOS-ID.md`](flop_farmOS-ID.md) | the same playbook in Indonesian |
| [`CREDITS.md`](CREDITS.md) | attribution and technical contributions |
| [`docs/CHANGES-2026-12-23.md`](docs/CHANGES-2026-12-23.md) | changelog part 1: TrackingPort, kiyo ranking, quality gates, pre-open probe, min-3 turns, adaptive prompt trim, MAXT 12–40, escrow kg, OfferNonceUsed retry, farm_ops loop, claim tick, turn alert |
| [`docs/CHANGES-2026-12-23-PART2.md`](docs/CHANGES-2026-12-23-PART2.md) | changelog part 2: snapshot retry cap, miner_busy filters, escrow 1.0/0.8, 32B model switch + GF calibration, prompt cap |
| [`docs/CHANGES-2026-12-23-PART3.md`](docs/CHANGES-2026-12-23-PART3.md) | changelog part 3: 14B priority with per-shot 32B fallback, diagnostics of thin voucher gains |
| [`LICENSE`](LICENSE) | attribution license |

## Tests

```bash
npm test            # state/lock suite + differential proof suite
npm run test:state  # locks, stale pids, atomic state, per-wallet isolation
npm run test:proof  # proof.mjs compared against the official SDK, case by case
```

`tests/proof.diff.test.mjs` signs real proofs with generated sr25519 keys and compares this
repository's verifier against the SDK's own: identical message bytes, identical verdicts on
eight valid shapes, ten tamperings and three expected-mismatch cases.

`tests/money.test.mjs` drives the real scripts against a local faucet and miner, with the
session and reclaim children stubbed: a settled session, a failed session (strike + round cap),
a forged endpoint, 503/409/202 claim handling, and a reclaim sweep. `.github/workflows/test.yml`
runs the whole suite on Node 20 and 22 for every push.

---

<p align="center">
<b>flop_farmOS</b> — built and maintained by <a href="https://github.com/frianowzki">@frianowzki</a><br>
<sub>Credit must be preserved when copying or modifying — see <a href="CREDITS.md">CREDITS.md</a>.<br>
Not affiliated with FLOP Labs. Testnet funds are worthless; the bugs are real.</sub>
</p>
