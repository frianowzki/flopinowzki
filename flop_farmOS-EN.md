# 🧭 flop_farmOS

### The complete FLOP Testnet playbook — from zero to unattended automation

> **Version:** 15 December 2026 · 04:30 WIB (UTC+7)
> **For:** anyone who wants to run a FLOP testnet wallet automatically, safely, and with real measurements.
> **This document contains no** personal wallet addresses, credentials, or proxy provider names.

---

## 📑 Table of Contents

1. [Summary & working principles](#1-summary--working-principles)
2. [Network facts](#2-network-facts)
3. [RPC & API sources (complete)](#3-rpc--api-sources-complete)
4. [Faucet: protocol, lanes, rules](#4-faucet-protocol-lanes-rules)
5. [Choosing a miner (the core skill)](#5-choosing-a-miner-the-core-skill)
6. [Opening a session & reaching settlement](#6-opening-a-session--reaching-settlement)
7. [Reclaim: closing channels and getting escrow back](#7-reclaim-closing-channels-and-getting-escrow-back)
8. [G_n & vouchers: the actual math](#8-g_n--vouchers-the-actual-math)
9. [Presets](#9-presets)
10. [System architecture](#10-system-architecture)
11. [Economics & measured numbers](#11-economics--measured-numbers)
12. [Bug log: 20 problems and their fixes](#12-bug-log-20-problems-and-their-fixes)
13. [Daily runbook](#13-daily-runbook)
14. [Troubleshooting](#14-troubleshooting)
15. [Sybil posture](#15-sybil-posture)
16. [Appendix](#16-appendix)
17. [Audit & changelog](#17-audit--changelog)

---

## 1. Summary & working principles

The end state is simple: **a wallet that works on its own**. Every day it claims the faucet, spends FLOP on miners that prove they are alive, waits until the payment actually settles, and pulls back escrow that gets stuck — with nobody watching.

Three principles ran through the whole build:

| Principle | What it means in practice |
|---|---|
| **Capital is never lost to our own bug** | Every failure must end with escrow returned. The only acceptable loss is the network fee. |
| **Verify, never trust** | "The endpoint answered 200" is not proof. You need proof + offer + slot. |
| **Measure, never guess** | Every choice (escrow, tokens, timeout, model) has a number behind it from chain data. |

> 💡 **The biggest lesson:** most "failures" were not bad miners. They were misread signals — a forked RPC, an expired offer, a timeout too short, a dead nonce, or a guard built on a wrong rule.

---

## 2. Network facts

| Item | Value |
|---|---|
| Chain | **FLOP Testnet** |
| Genesis | `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` |
| Address format | ss58, prefix `42` |
| Decimals | 18 |
| Voucher asset | `pallet_assets`, instrument `0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee`, decimals 0 |
| First eligible block | 448,897 (30 Nov 2026) |
| Block time | ~6 s |

**Absolute rule:** before trusting any RPC, check the **genesis hash** *and* the **head height**. A matching genesis does not prove the same chain (§3.1).

---

## 3. RPC & API sources (complete)

### 3.1 Chain RPC (WebSocket)

| Endpoint | Status | Why |
|---|---|---|
| `wss://testnet.flop.network` | ✅ **IN USE** | official; ~900 ms; occasional `chain recovery failed` under load |
| `wss://38-9-98-155.sslip.io` | ❌ **AVOID** | 195 ms (tempting) but a **stale node**: head 248,870 vs 1,372,343. Balance reads 0, channels never settle on the real chain |
| `wss://flop-testnet-rpc.publicnode.com` | ❌ dead | `getaddrinfo ENOTFOUND` |

> ⚠️ **Detect a fork in ten seconds:**
> ```bash
> curl -s https://faucet.flop.network/chain | jq '.genesisHash'
> # then compare against the candidate RPC's head:
> node -e "const{ApiPromise,WsProvider}=require('@polkadot/api');(async()=>{const a=await ApiPromise.create({provider:new WsProvider('wss://…')});const h=await a.rpc.chain.getHeader();const g=await a.rpc.chain.getBlockHash(0);console.log('head',h.number.toNumber(),'genesis',g.toHex().slice(0,12));await a.disconnect()})()"
> ```
> If the head is far behind the real chain, drop it even when the genesis matches.

### 3.2 REST & indexers

| Source | Purpose | Notes |
|---|---|---|
| `GET faucet.flop.network/chain` | faucet identity: network, genesis, `asyncClaims` | always check before claiming |
| `GET faucet.flop.network/limits` | faucet status, queue, daily cap, grant rules | the authoritative rule source |
| `POST faucet.flop.network/v1/testnet/agent-claims` | claim | §4 |
| `GET faucet.flop.network/v1/testnet/agent-claims/status` | receipt polling | header `Authorization: Bearer <receipt>` |
| `GET testnet.flopscan.io/api/accounts/<addr>/vouchers` | on-chain vouchers: `mints`, `totalUnits`, block range | the official voucher number |
| `GET testnet.flopscan.io/api/accounts/<addr>/inference-spend` | total spend, channel count, settled count | for ratios |
| `GET testnet.flopscan.io/api/compute-channels?agent=<addr>` | channel list: status, escrow, block, modelHash | 100 per page |
| `GET testnet.flopscan.io/api/compute-channels/<id>` | channel detail: **`aggregateGn`**, `minerPaid`, `evidenceStatus` | the only place with per-session G_n |
| `GET gateway.testnet.flop.network/v1/models` | model catalog: `model_hash` → slug | slug validation |
| `GET mailbox.testnet.flop.network/api/offers` | signed-offer indexer | required for the offer path |
| `GET flopmesh.com/api/leaderboard` | voucher score, sybil clusters, official formula | `formula.expression` |
| `GET flop.network/llms.txt` | faucet spec and network rules | official text |
| `GET technocore.chat/r/flop-testnet-faucet` | faucet chat lane | bot accepts `!faucet request <ss58> <nonce>` |

> ⚠️ **FLOPScan frequently returns 503** (`Era-T reader unavailable`). Every client must retry **4–6×** with 3–4 s spacing before concluding there is no data. See `scan.mjs` and `vouchers.mjs` for the pattern.

### 3.3 Miner directory sources

```
flopmesh.com/api/miners
flop.tensormesh.app/api/miners
live.138-201-203-184.sslip.io/api/miners
hayesfloptribe.com/api/miners
m1.flop.outcrop.vc/api/miners
```

Out of ~250 unique endpoints, a typical scan returns **40–50 ready**. The rest fail with `offer 503` (full), `fetch failed` (dead), `not ready`, or `429` (rate-limited).

---

## 4. Faucet: protocol, lanes, rules

### 4.1 The signed message

```
flop-faucet-agent/v1|<genesis>|<ss58 address>|<nonce>
```

- Signed with **ed25519** by the key that owns the address
- Sent as hex `0x…` (64 bytes)
- `nonce` is a decimal ≤19 digits (a millisecond clock works)

### 4.2 Request

```http
POST https://faucet.flop.network/v1/testnet/agent-claims
content-type: application/json

{"address":"<ss58>","nonce":"<decimal>","signature":"0x<hex>","async":true}
```

Node example:

```js
const msg = `flop-faucet-agent/v1|${GENESIS}|${address}|${nonce}`
const signature = '0x' + Buffer.from(pair.sign(Buffer.from(msg))).toString('hex')
await fetch('https://faucet.flop.network/v1/testnet/agent-claims', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ address, nonce, signature, async: true }),
})
```

### 4.3 Every possible answer

| Status | Body | Meaning | Action |
|---|---|---|---|
| `200` | grant | paid synchronously | done |
| `202` | `{status:"pending", receipt}` | **accepted**, queued | poll `/status` with Bearer |
| `503` | `{reason:"faucet_busy", queue:"busy"}` | edge capacity full; not forwarded | repeat the **same** payload shortly |
| `409` | `nonce_reused` | that nonce already produced a final result | **rotate to a new nonce** |
| `403` | `agent_spend_missing` | needs ≥0.425 FLOP settled since the last grant | settle a session first |
| `403` | `agent_daily_cap` | wallet 24 h allowance exhausted | wait for `details.nextEligibleAt` |
| `502` | `transfer_failed` | faucet-side failure, unpaid | new nonce, retry |

### 4.4 Receipt polling

```http
GET https://faucet.flop.network/v1/testnet/agent-claims/status
Authorization: Bearer <receipt>
```

Terminal states: `included` / `finalized` (success) or `transfer_failed` (failure, unpaid).

### 4.5 Grant rules — the real ones

From `GET /limits` and `GET /chain`:

```
first grant           : 1 FLOP
refill                : 2 × spend since the last grant
minimum refill        : 10 FLOP
spend requirement     : ≥ 0.425 FLOP settled
rolling 24 h cap      : 1000 FLOP
cooldown              : NONE (spend + cap are what bind)
per-IP limit          : 3 grants/day
```

> 🔑 **The most expensive lesson of the day.** The original assumption "one grant per 24 hours" was **wrong**. The truth: as soon as 0.425 FLOP has settled, the next refill may be requested — as long as the rolling 1000 FLOP window has room.

### 4.6 Retry speed — the measured numbers

| Strategy | Result |
|---|---|
| Retry every 60 s | 105 attempts, zero grants |
| Backoff 90→420 s | failed for hours |
| **Retry 7–12 s** | **grant caught on the 8th attempt** |

Why it is safe: identical payload = identical transaction. The same nonce **cannot** be paid twice. `503 queue:"busy"` means nothing was paid, so the nonce stays valid.

> 🧩 **In the `flop_farmOS` package this is the default:** `claimMinHours: 0` (no local cooldown),
> 7/9/12 second backoff with jitter, automatic nonce rotation on `409`, and a 30 minute pause on `403`.

> ⚠️ One exception: `409 nonce_reused` means that nonce is already final — at that point you **must** rotate.

### 4.7 Alternative lanes

| Lane | How | Notes |
|---|---|---|
| HTTP async | §4.2 | the main path, most practical |
| Official CLI | `flop faucet request --nonce <n>` (CLI ≥0.11.2) | async built in plus one `queue: busy` retry |
| Technocore chat | `!faucet request <ss58> <nonce>` signed with a `did:key` | room `flop-testnet-faucet`; extremely busy, the bot does not answer publicly |

---

## 5. Choosing a miner (the core skill)

This single decision determines most of the outcome. Picking a miner carelessly burns fees on workers that will never send compute.

### 5.1 Three mandatory gates (all must pass)

```
1. LIVE OFFER     an unexpired signed offer exists in the indexer
2. PROOF          /session/info-proof: genesis + model slug + ready
3. SLOT           /session/offer → 200
```

Fail any one and you must not open. The fee is spent even when compute is zero.

### 5.2 Checking one miner by hand

```bash
# 1. proof: is the worker alive and serving the model we want?
curl -s -X POST https://<endpoint>/session/info-proof \
  -H 'content-type: application/json' \
  -d '{"challenge":"'$(openssl rand -hex 32)'"}' \
  | jq '{genesis_hash, ready, requested: .model_identity.requested_slug}'

# 2. slot: can it still take a session?
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<endpoint>/session/offer \
  -H 'content-type: application/json' -d '{}'
```

What you must see:

| Field | Correct value |
|---|---|
| `genesis_hash` | `0x918abd58…` |
| `ready` | not `false` |
| `model_identity.requested_slug` | **exactly** the slug you asked for |
| HTTP `/session/offer` | `200` |

### 5.3 Reading the numbers a directory gives you

| Field | How to use it |
|---|---|
| `minEscrowFlop` / `floor` | miner minimum. Above your cap → skip |
| `settles/h` | settle history. `0` = unproven; `>1` = has a track record |
| `endpoint` | must be reachable and answer proof correctly |
| `model` / `modelId` | must match the model you are targeting |

### 5.4 The decision tree (as implemented in `spend_sdk.py`)

```
collect the catalog from 5 directories
        │
        ├─ drop: model ≠ target
        ├─ drop: floor > escrow_max
        ├─ drop: miner is blacklisted (accepted an open, then went silent)
        │
        ├─ shard: this worker takes slice (crc32(miner_id) % shards)
        │   └─ if the slice has < 3 candidates → use the full pool (never idle)
        │
        ├─ sort by cheapest, take 24 candidates
        │
        ├─ probe in parallel (24 threads): /session/offer → 200 ?
        │
        ├─ take the first candidate that passes
        │
        └─ open the channel → wait for settlement → record the outcome
              ├─ settled → miner marked good
              └─ failed  → miner blacklisted
```

### 5.5 Practical rules that held up

| Situation | Action |
|---|---|
| `settles/h 0` but cheap floor | worth a try, expect a timeout |
| floor 0.01–0.10 | **avoid** — a ~0.5 FLOP fee makes efficiency 2% |
| floor 2.8–6 | ideal: fee is small relative to escrow |
| Miner advertises `settles/h 9` then goes silent at escrow 10 | blacklist; the "friendly when small, silent when large" pattern |

> 🎯 **Strikes, not a permanent ban.** In the PC package failures are tracked per `model:miner` and a
> miner leaves the pool only after **2 strikes**. One settle resets the counter. A single dropped RPC
> must not remove a good miner forever.
| Every endpoint for one model returns `offer 503` | that model is saturated → switch models, do not wait |

### 5.6 Sharding: why it is needed

Without sharding, five workers all pick the **same** cheapest miner and fight over one slot (observed: four workers → one endpoint).

```bash
--shard <idx> --shards <worker_count>
# filter: crc32(miner_id) % shards == shard
```

Safe variant: when a worker's slice holds fewer than 3 candidates, **fall back to the full pool**. Without that fallback a thin pool starves workers for hours (observed: 1,324 `no free capacity` lines in six hours).

**In the PC package:** set `shard` and `shards` in `config.json`. `spend.mjs` uses the
`crc32(miner) % shards` slice and falls back to the full pool when a slice holds fewer than 3 candidates.

### 5.7 Tooling

```bash
# every endpoint, which are actually ready right now
node scan.mjs --config config.json --concurrency 30

# which models have ready workers (per model, not per endpoint)
node models.mjs --config config.json --probe 6
```

Sample `scan.mjs` output:

```
ready 48 / 249
model                     floor   miner          endpoint
qwen/qwen3-14b            0.45    5F1AxVtb…     m40.flop.outcrop.vc
qwen/qwen3-8b             0.01    5CXKxVea…     m63.mn.brilliantnodes.com
qwen/qwen3-32b-fp8        0.80    5HEcct9a…     m9.…sslip.io
not ready: offer 503 108 · fetch failed 79 · not ready 2
```

---

## 6. Opening a session & reaching settlement

### 6.1 Opening

```
escrow = max(configured_escrow, miner_floor)     ← always capped by escrow_max
tokens = 1024 (the network ceiling)
via    = force (no standing offer needed) or offer (needs a live signed offer)
```

### 6.2 The correct timing

| RPC timeout | Consequence |
|---|---|
| 10 s (default) | `outcome unknown` — the client gives up while the tx lands |
| **90 s** | enough for a normal open + settle |

If `outcome unknown` still happens: extract the channel id from the error, check the chain, and **resubmit only if it truly did not land**.

### 6.3 Tokens: the proven ceiling

| Tokens | Result |
|---|---|
| 1024 | ✅ settles normally |
| 2048 | ❌ worker goes silent (compute 0) |
| 4096 | ❌ |
| 8192 | ❌ (tested on 32b as well) |

Conclusion: **1024 is the network ceiling**, not a model limit.

### 6.4 Settlement

A session ends `cooperative`, `force`, or `timeout`. Only a **settled** session pays the miner and mints vouchers.

After settling, check the chain rather than trusting the client:

```bash
curl -s "https://testnet.flopscan.io/api/compute-channels/<channelId>" \
  | jq '{status, paymentStatus, aggregateGn, minerPaid}'
```

> 💡 Seen in practice: the client reported `cooperative settlement outcome unknown` while the chain said **settled**. Always verify on chain before declaring a session lost.

---

## 7. Reclaim: closing channels and getting escrow back

### 7.1 The basic fact

**There is no passive refund on FLOP.** Escrow returns only when a transaction is sent.

| Channel state | Call | Result |
|---|---|---|
| `closed` | — | finished; funds already moved |
| `open` past deadline | `computeChannel.timeout` | full escrow returns |
| `open`, never acknowledged | `expireForceOpen` | escrow returns |
| `open`, served but not finalised | `finalize` | funds split |
| `open`, fee > escrow | `SKIP_NOT_WORTH_FEE` | deliberately skipped |

### 7.2 When a channel becomes reclaimable

Two different clocks:

```
session timeout (script) : 600–1800 s  → when we stop waiting
channel maxDuration      : set at open  → when the chain allows a timeout
```

So a channel can stay `open` for 40–60 minutes even after our script gave up. Reclaim must **retry periodically**, not once.

### 7.3 How to run it

```bash
# VM: automatic every 30 minutes
systemctl list-timers flop-reclaim.timer

# manual, all channels
./reclaim_all.sh

# manual, one wallet through the SDK
FLOP_KEY_PASSWORD="$(cat password.txt)" node node/reclaim_extra.mjs --all --keystore my-wallet.json
```

Sample output:

```json
{"channel":"0xaba1…","state":"open","call":"timeout","escrowFlop":10,"ok":true,"txHash":"0x9f2c…"}
{"channel":"0x3d11…","state":"open","call":"timeout","code":"NOT_EXPIRED","message":"computeChannel.SessionNotExpired"}
{"channel":"0x7712…","state":"open","call":"timeout","code":"SKIP_NOT_WORTH_FEE","escrowFlop":0.8,"feeEstFlop":0.71}
```

### 7.4 Reading the outcome

| Code | Meaning | What to do |
|---|---|---|
| `ok: true` | tx sent, escrow returning | nothing |
| `NOT_EXPIRED` | chain does not allow it yet | wait, retry later |
| `SKIP_NOT_WORTH_FEE` | reclaim fee > escrow | leave it (not economic) |
| `WAIT_TIMEOUT` | SDK ran out of waiting time | retry next pass |

### 7.5 After a crash or machine stop

Channels opened before the process died **still exist on chain**. Recovery:

1. Start the service (`systemctl start flop-supervisor`)
2. Run `./reclaim_all.sh` once
3. Inspect the channel list: `curl -s "…/compute-channels?agent=<addr>&limit=20" | jq '.[] | {channelId, status, escrow}'`

Escrow that "disappeared" from the balance comes back as `timeout`.

### 7.7 One writer per wallet (important)

Two processes signing transactions for the **same wallet** collide on the nonce:

```
1010 Invalid Transaction: Transaction is outdated
1014 Priority is too low
```

The symptom: the channel stays `open`, escrow does not return, even though the command "ran fine". This is **not** a reclaim bug — it is two writers.

Rules:
- run reclaim from **one host only** (VM or PC, pick one)
- when moving hosts, stop the timer/scripts on the old one first
- `spend.mjs` and `reclaim.mjs` take a per-wallet lock on the same machine, but locks do not cross machines

### 7.6 Real numbers

```
escrow stuck at some point : 775.8 FLOP (cumulative)
returned via timeout       : 775.8 FLOP
lost                       : 0
actual cost                : the fee, ~0.45–0.90 per attempt
```

That is the proof that "escrow returns, so it is safe" is not a theory.

---

## 8. G_n & vouchers: the actual math

### 8.1 Two different formulas

| Lens | Formula | Source |
|---|---|---|
| **On-chain asset** (what the wallet holds) | `mint = escrow paid` | `pallet_assets` |
| **Leaderboard score** | `min(paid_flop, G_n × 2e-8)` | `flopmesh.com/api/leaderboard` |

### 8.2 Measured G_n (from chain, `aggregateGn`)

| Model | G_n per session (1024 tokens) | G_n per FLOP escrow |
|---|---|---|
| 4b | 9,036 | 904 |
| 8b | 18,035 | 1,804 |
| 14b | 32,406 | 3,241 |
| 32b | 71,988 | 7,199 |

Matches the rule of thumb **`G_n ≈ 2 × params(B) × tokens`**:

```
2 × 4  × 1024 =  8,192   → measured  9,036
2 × 8  × 1024 = 16,384   → measured 18,035
2 × 14 × 1024 = 28,672   → measured 32,406
2 × 32 × 1024 = 65,536   → measured 71,988
```

### 8.3 A full worked example (last 62 settlements)

```
total escrow        524.00 FLOP
total minerPaid     445.40 FLOP   (85% of escrow; the rest is fee)
total G_n           1,484,241
G_n per settle      23,939
G_n per 1 FLOP      2,833
```

Against the official formula:

```
G_n × 2e-8 = 23,939 × 0.00000002 = 0.000479 FLOP per settle
escrow     = 8.45 FLOP per settle
→ G_n is the binding term
```

### 8.4 Practical conclusion

- **Wallet vouchers stay 1:1** with settled escrow — unchanged
- **G_n per voucher** ≈ 2,833 (per 1 FLOP of escrow)
- To raise G_n per voucher: **raise the model**, not the escrow

```
14b: 32,406 G_n per settle → 3,836 G_n per voucher
32b: 71,988 G_n per settle → 8,521 G_n per voucher   (2.2× better)
```

---

## 9. Presets

| Preset | Escrow | Tokens | Workers | Model | Character |
|---|---|---|---|---|---|
| **preset-1** | 6 | 1024 | 10 | auto | sharding, refill-ready |
| **preset-2** | 10 | 1024 | 6 | auto | timeout 1200 s → success **74%** |
| **preset-3** | 10 | 1024 | 5 | auto (32b first) | timeout 1800 s |
| **preset-4** | 10 | 1024 | 3 | 32b only | highest realistic G_n |

### 9.1 Parameters and why

| Parameter | Value | Reason |
|---|---|---|
| `--escrow` | 6–10 | the open fee is fixed; larger escrow cuts overhead from 20% to ~8% |
| `--escrow-max` | same | prevents a runaway channel |
| `--tokens` | 1024 | the network ceiling |
| `--session-timeout` | 1200–1800 | 600 s cut slow miners short → 41 timeouts out of 100 |
| `--parallel` | 3–10 | 10 is too aggressive on a thin pool |
| `--min-balance` | 5–100 | drain floor |
| `--shard` | automatic | stops workers fighting over one miner |
| `--model` | auto / slug | auto = fallback order |

### 9.2 Applying a preset

```bash
python3 presets/apply.py --list
python3 presets/apply.py preset-3 --dry-run
python3 presets/apply.py preset-3
```

`apply.py` will:
1. rewrite the `ExecStart=` line of the systemd unit
2. copy it to `/etc/systemd/system` and `daemon-reload`
3. restart `flop-supervisor`
4. sync the PC package config
5. record the active preset in `presets/active.json`

Presets **never touch** keystores, passwords, or balances.

---

## 10. System architecture

### 10.1 VM (systemd)

| Unit | Function | Restart |
|---|---|---|
| `flop-supervisor` | N session workers, budget cap, model auto, sharding, periodic reclaim | `always` |
| `flop-claim` | faucet claim: async 202, receipt, stable nonce, 7–12 s retry, rotation on 409 | `always` |
| `flop-reclaim.timer` | timeout/expireForceOpen/finalize every 30 min + 3 min after boot | timer |
| `flop-refill.timer` | scheduled claim inside the 24 h window (`Persistent=true`) | timer |
| `flop-keepawake` | light idle guard: 0.35 core, CPUQuota 60%, Nice 19 | `always` |
| `flop-dash` | dashboard on :3100 (token-gated, live chain) | `always` |

Everything is `enabled`: when the machine wakes, all of it rises and resumes from on-disk state (`state/*.json`).

### 10.2 PC package `flop_farmOS`

```
farm.mjs            orchestrator: claim + spend + reclaim
claim.mjs           faucet (async, receipt, backoff, nonce rotation)
spend.mjs           sessions: model auto / fallback list, per-model blacklist
reclaim.mjs         channel-closing loop + refund
status.mjs          live balance & vouchers from chain
vouchers.mjs        on-chain vouchers: mints, totalUnits, last 5 mints
scan.mjs            probe EVERY endpoint → ready list
models.mjs          which models have ready workers
common.mjs          config, per-wallet logs, locks, proxy fetch
session.mjs         channel opener
reclaim_extra.mjs   timeout/expireForceOpen/finalize executor
```

### 10.3 Drain → refill flow

```
poll balance every 5 minutes
   └─ balance < floor?
        ├─ stop flop-supervisor          (no new sessions while critical)
        ├─ clear the local guard
        ├─ run a 45–50 minute claim window (7–12 s retry)
        └─ grant received? → start the supervisor again
```

---

## 11. Economics & measured numbers

| Item | Value |
|---|---|
| Open fee @50–60× | 0.45–0.70 FLOP |
| Open fee @85–99× | 0.73–0.90 FLOP |
| Settle fee | ~0.44 FLOP |
| Success rate @600 s | 52% |
| Success rate @1200 s | **74%** |
| Escrow per settle (mixed) | 8.45 FLOP |
| G_n per settle | 23,939 |
| Vouchers | 1:1 with settled escrow |

**One full day (real example):**

```
faucet grants in      : 950 FLOP (7 grants)
paid to miners        : 749 FLOP
vouchers gained       : +787  (93.7 → 881.2)
balance left          : ~200 FLOP
```

**Efficiency:** `vouchers : spend ≈ 1.05 : 1`.

---

## 12. Bug log: 20 problems and their fixes

| # | Symptom | Root cause | Fix |
|---|---|---|---|
| 1 | 50 FLOP channel from a 2 FLOP config | `max(escrow, floor)` without a cap | explicit cap + printed skip reason |
| 2 | `outcome unknown` on open | 10 s RPC timeout | 90 s + three-way reconciliation |
| 3 | `no live signed offer matches` | expired offer | require a live offer in the indexer |
| 4 | Mass open failures under parallelism | nonce collisions | 30 s stagger + sharding |
| 5 | Sessions never settle, balance reads 0 | **RPC fork** (head 248k vs 1,372k) | pin the official RPC + assert head and genesis |
| 6 | Wallet locked for 20+ minutes | process ignored SIGTERM | TERM → 15 s → KILL (verified at 17.0 s) |
| 7 | `Invalid URL protocol` | config contained `""` | empty means default |
| 8 | `ReferenceError: free` | leftover refactor | replaced with `dropLock()` |
| 9 | Budget showed 190 while real settle was 115 | measured from balance delta | count per session: escrow or fee |
| 10 | Four workers → one miner | no sharding | `--shard` + full-pool fallback |
| 11 | 105 wasted claim attempts | 60 s retry too slow | **7–12 s** |
| 12 | Refill locked for a day | a 22-hour guard based on a wrong rule | real rule: spend + cap |
| 13 | Claiming continued after a grant | guard lost on state reset | `lastClaim` preserved |
| 14 | `409 nonce_reused` loop | dead nonce replayed forever | automatic nonce rotation |
| 15 | Whole run died | `miners.py` crashed on a directory timeout | retry 3× → empty page |
| 16 | Supervisor crash loop | `UnboundLocalError: settled` | computation order fixed |
| 17 | Wasted CPU | keepawake burned 1.2 cores | 0.35 core (threshold is 0.25 vCPU) |
| 18 | Machine never idled | `--on-active` timer re-armed on every reload | wall-clock timer |
| 19 | Six hours with zero settles | sharding sliced a small pool into empty slices | fall back to the full pool |
| 20 | `0 endpoints` | directories unreachable | `FLOP_DEBUG=1` + retry |
| 21 | `ReferenceError: freeFlop` when `spend.mjs` runs | the balance-guard block lost its `freeFlop`/`addressOf` definitions during a refactor | definitions restored + `node --check` on every script |
| 22 | missing config / bad JSON / wrong password → raw stack trace | no error handling in the config layer | one-line actionable message; `FLOP_DEBUG=1` for the full trace |
| 23 | `1010 Transaction is outdated` / `1014 Priority is too low` during reclaim | two processes signing for the same wallet (VM timer + local test) | one writer per wallet + one retry on a stale nonce |
| 24 | `claim.mjs` refused to claim for 22 hours | `claimMinHours` defaulted to 22, but refill = 2× spend | default 0; the only real limits are server answers (403 spend_missing / daily_cap) |
| 25 | Claim only tried every 60 seconds | contradicted the 7–12 s evidence | 7/9/12 s backoff + jitter |
| 26 | `409 nonce_reused` never handled | a dead nonce was reused forever | automatic nonce rotation + state written |
| 27 | One failure blacklisted a miner forever and across models | `fails[miner]` truthiness | 2 strikes per `model:miner`, reset on settle |
| 28 | `shard`/`shards` documented but missing from the script | the feature only existed on the VM | implemented + full-pool fallback |
| 29 | Two processes could both take the lock, and it never recovered after a crash | lock written without `wx`, `dropLock` wrote an empty file | exclusive create + stale-lock cleanup |
| 30 | A dying worker restarted every 60 s with no ceiling | fixed backoff | backoff 60→300 s, SIGKILL after 3 s |
| 31 | `session.mjs` wrote state to an absolute developer path | an absolute developer path; on any other machine `mkdirSync` fails and the session aborts | state lives beside the script, overridable with `FLOP_STATE` |
| 32 | `scan.mjs` / `models.mjs` failed entirely with no wallet in config | `wallets[0]` undefined → every probe threw | proxy-less stub; scanning works before a wallet exists |
| 33 | `finalize` was never called although it is documented | call map only `pendingAck`→`expireForceOpen`, everything else `timeout` | `forcePending`→`finalize`, `pendingAck`→`expireForceOpen` |
| 34 | `spend.mjs` died with `ReferenceError: st` after every session | `st` was declared in `spendOne` and used in `tryModel` | state is read inside the function that writes it |
| 35 | Every session counted as a failure even when it settled | detection looked for `/"channel"/` while the child prints `channelId` | the child's JSON is parsed; `ok` + `settlement`/`state` are checked |
| 36 | One round opened up to 12 sessions | the cap was counted per model, not per round | `maxTriesPerRound` (default 3) enforced at round level |
| 37 | After `transfer_failed` claiming stalled forever | the dead receipt was stored and re-polled | receipt cleared + nonce rotated |
| 38 | An accepted `202` claim was lost on restart | the stored receipt was never resumed | the saved receipt is polled first |
| 39 | Claim had no lock: two claimers collided on the same nonce | `takeLock` was never called in `claim.mjs` | per-wallet lock, released only by its owner |
| 40 | Multi-wallet configs in one folder shared state, logs and locks | wallet identity was the keystore's directory | file names carry the wallet name |
| 41 | A body-read timeout killed the whole process | `r.text()` sat outside the `try` | wrapped |
| 42 | `Retry-After` as an HTTP date → `NaN` → a poll every 1 ms | `Number(header)` | parser for seconds and dates, 5 s floor |
| 43 | The proxy could be skipped when two requests raced | "tried" flag set before `await import` | shared promise + one agent per URL |
| 44 | `run()` had no `error` listener → the farm died | a failed spawn emits `error`, never `exit` | `p.on('error')` settles the promise |
| 45 | A live owner's lock could be stolen (EPERM) and no lock ever expired | `kill(pid,0)` EPERM treated as dead | EPERM means alive; only >6 h counts as stale |
| 46 | `settling` was never finalised | the state map used a `forcePending` state that does not exist | `settling` → `finalize` after `challengeEnd` |
| 47 | The `pendingAck` deadline came from the wrong field | `openedAt + maxDuration` | `state.pendingAck.ackDeadline` |
| 48 | `status.mjs` printed 0 vouchers for a wallet that has them | only one instrument id was read | two ids + indexer fallback |
| 49 | `--concurrency abc` / `--probe abc` produced an empty scan and overwrote a good result | `Number()` without validation | fall back to the default, keep the old file |
| 50 | A mistyped address read as "0 vouchers" | no ss58 validation | validate before the request |
| 51 | `--all` only asked for `status=open` | `pendingAck` and `settling` could never be swept | three statuses, ids deduped |
| 52 | Only the first 60 channels were swept | `limit=60` without pagination | 100 per page + `hasMore` |
| 53 | A subscription leaked per attempt | the signer's unsubscribe was dropped | unsubscribe called on resolve |
| 54 | A sweep was cut in half | 90 s ×2 per channel exceeded the parent's 600 s | 45 s, `WAIT_TIMEOUT` carries a message |
| 55 | `--force` bypassed the deadline guard too | one flag for two guards | `--force` (fee) and `--anyway` (deadline) split |
| 56 | `--every` garbage spawned a child every 1 ms | `setTimeout(NaN)`; `reclaimSeconds` ignored | validation + config fallback |
| 57 | One wallet blocked the others during a poll | wallets processed serially | `Promise.all` per wallet |
| 58 | A failing worker restarted forever | no ceiling | 12 attempts, then `exit 1` |
| 59 | `sessionSeed` printed to stdout | intent printed as-is | sensitive fields removed |
| 60 | Child reclaim failures were invisible | `r.code` never read | exit code reported |
| 61 | A fake miner could pass the `info-proof` gate | the JSON was trusted as-is, with no signature check | `proof.mjs`: sr25519 over the challenge + account + model identity |
| 62 | `spend --dry-run` failed without a wallet | the "no wallets" guard also fired on dry runs | a stub wallet for dry runs |
| 63 | Local counters looked like chain data in `status` | header `settled/all` | now `local settle/all` |
| 64 | `ready-miners.json` was written to the working directory | a cwd-relative path | written next to the config |
| 65 | `vouchers` retried a 4xx eight times | retries without looking at the status | 4xx (except 429) stops |
| 66 | After a crash the wallet stayed locked for up to 6 hours | a dead pid was treated as "possibly recycled" for 6 h | a dead pid is cleared at once; only a live pid expires after 2 h |
| 67 | The verifier accepted a `0x`-prefixed signature | looser than the SDK | strict hex, same as the official verifier |
| 68 | `claimMinHours: "2h"` silently became 0 | `Number("2h")` is NaN | a warning is printed |
| 69 | `shard` defaulted to -1 while the docs say 0 | slicing needs `>= 0` | defaults aligned |
| 70 | The enclave key cannot be verified against registration | `flopSessionKeys.sessions(miner, enclave)` is `null` and `sessionCount` is 0 for a live miner | recorded as a boundary; the chain refuses a channel on a spoofed account |

---

## 13. Daily runbook

```bash
# 1. quick status (also delivered automatically every 30 minutes)
flop_status.sh

# 2. on-chain vouchers
node vouchers.mjs --address <ss58>

# 3. which miners are ready
node scan.mjs --config config.json

# 4. which models have workers
node models.mjs --config config.json --probe 6

# 5. switch strategy
python3 presets/apply.py preset-3

# 6. change the drain floor
sudo sed -i 's/--min-balance [0-9]*/--min-balance 5/' /etc/systemd/system/flop-supervisor.service
sudo systemctl daemon-reload && sudo systemctl restart flop-supervisor

# 7. manual claim
node claim_async.mjs --minutes 20 --keystore my-wallet.json --passfile password.txt \
  --state state/claim-async.json --workdir "$PWD"

# 8. pull escrow back
./reclaim_all.sh

# 9. per-channel G_n
curl -s "https://testnet.flopscan.io/api/compute-channels/<id>" | jq '.aggregateGn'
```

---

## 14. Troubleshooting

| Symptom | Meaning | Action |
|---|---|---|
| `503 queue:"busy"` repeatedly | edge saturated | retry 7–12 s, same nonce |
| `409 nonce_reused` | nonce already final | rotate the nonce |
| `403 agent_spend_missing` | no 0.425 FLOP settled yet | settle a session |
| `403 agent_daily_cap` | 1000/24 h allowance used | wait for `nextEligibleAt` |
| `no live signed offer` | offer expired | pick another miner |
| `chain recovery failed` | RPC dropped during open | escrow returns via timeout |
| `0 endpoint(s)` | directories unreachable | `FLOP_DEBUG=1` |
| Balance 0 on one RPC | forked node | use the official RPC |
| Worker silent past timeout | miner holding escrow | blacklist + reclaim |
| `SKIP_NOT_WORTH_FEE` | fee > escrow | deliberately skipped |
| `NOT_EXPIRED` on reclaim | chain not ready | retry later |
| Supervisor keeps dying | check `journalctl -u flop-supervisor` | fix the traceback |
| `1010 Transaction is outdated` | stale nonce — another process is using this wallet | run reclaim from one host, retry once |
| `1014 Priority is too low` | another tx with the same nonce is still in the pool | stop the second writer, wait 1–2 min, retry |
| Raw stack trace on start | missing config / bad JSON / wrong password | messages are friendly now; `FLOP_DEBUG=1` for detail |

---

## 15. Sybil posture

Published sybil criteria target closed loops where **≥92%** of a wallet's sessions go to a single unlisted miner, or wallets under one person's control.

A healthy profile (real example):

```
settled channels   : 59
distinct miners    : 52
top miner share    : 3.4%
self-dealing       : 0
wallets involved   : 1
sybil clusters     : none
```

**What to avoid:**
- self-mining (buying compute from your own miner)
- transferring FLOP or vouchers between your own wallets
- consolidating vouchers into one wallet
- running many wallets from a single IP

---

## 16. Appendix

### 16.1 File inventory (VM)

```
supervisor.py       parallel workers, cap, model auto, sharding, periodic reclaim
spend_sdk.py        SDK path: miner selection, cap, outcome-unknown retry
cli_session.py      official CLI path
miners.py           endpoint catalog + live_offers + capacity + model_map
claim_job.py        Python claimer
claim_async.mjs     production claimer (async, receipt, nonce rotation)
reclaim.py          channel discovery
reclaim_all.sh      close everything that can be closed
drain_and_refill.sh drain → stop → claim
lightkeep.py        0.35-core idle guard
dash.py             dashboard on :3100
presets/            preset-1..4 + apply.py
state/              budget, blacklist, nonce, grants
logs/               claim, supervisor, session, reclaim
```

### 16.2 Glossary

| Term | Meaning |
|---|---|
| **Escrow** | funds locked when a channel opens |
| **Channel** | the on-chain object per session; has its own deadline |
| **Settle** | final payment to the miner; mints vouchers |
| **Timeout** | forced close after the deadline; escrow returns |
| **Offer** | a miner's signed terms; must be live |
| **Info-proof** | liveness proof: genesis + model + ready |
| **G_n** | amount of compute processed (≈ 2 × params × tokens) |
| **Mint** | voucher recorded to the wallet (1:1 with escrow) |
| **Refill** | faucet grant = 2× spend since the last grant |
| **Shard** | per-worker slice of the miner candidates |
| **Stall blacklist** | miners that accepted an open then went silent |

### 16.3 Daily checklist

- [ ] `flop_status.sh` — vouchers rising, balance safe
- [ ] `scan.mjs` — a sane number of ready miners (>20)
- [ ] Claim: any grant today?
- [ ] Open channels: anything older than 60 minutes? → reclaim
- [ ] Blacklist: any new miners to avoid?
- [ ] G_n: which model did the last session use?

---

> **Closing note.** What makes this system run is not one trick but six supports: a **correct RPC**, **three-gate miner selection**, a **timeout long enough to finish**, **escrow that returns automatically**, a **claim loop that retries fast without changing the nonce**, and **measurement from chain**. Remove one and the rest wobble.


---

## 17. Audit & changelog

### 17.1 Package audit (latest)

| Check | Method | Result |
|---|---|---|
| Syntax of every script | `node --check` per file | 11/11 pass |
| Dependencies vs imports | compare `package.json` with `from '…'` | match (5 packages, all used) |
| Script flags vs documentation | extract `flag('…')` + `args.includes('…')` | match |
| Stale references | grep `farm-single`, `.keypass`, `wallet.pass` | none |
| Personal data | grep wallet address, proxy credentials, seeds | none |
| Credits | grep `@frianowzki` in every file | 16/16 |
| Smoke tests | `status`, `scan`, `models`, `spend --dry-run`, `claim --once`, `farm` | all run |
| Per-wallet lock | start two instances | second refuses, lock cleaned up |

### 17.2 Audit findings that were fixed

1. **Credit header above the shebang** → every script failed with `SyntaxError`. Shebang moved back to line 1.
2. **Wallet address baked into `reclaim_extra.mjs`** → replaced; the address is derived from the keystore.
3. **Missing `freeFlop`** in `spend.mjs` → the balance guard crashed; definitions restored.

### 17.3 Package naming changes

| Before | After |
|---|---|
| `flop-farm-single.zip` | **`flop_farmOS.zip`** |
| `wallet.json` | **`my-wallet.json`** |
| `wallet.pass` / `.keypass` | **`password.txt`** |
| no attribution | **credit header in every script + `CREDITS.md` + `LICENSE`** |

### 17.5 End-to-end test against a mock faucet

Claim behaviour was tested against a stub server that **verifies the ed25519 signature independently** (`signatureVerify`), then answers in a sequence that forces every branch:

| Attempt | Mock answer | What the client must do |
|---|---|---|
| 1 | `503 faucet_busy` + `retry-after: 32` | repeat the same payload |
| 2 | `503 faucet_busy` | repeat the same payload |
| 3 | `409 nonce_reused` | rotate to a new nonce |
| 4 | `202 pending` + receipt | poll the status endpoint |

Real output:

```
21:39:39  503 faucet_busy queue=busy — same nonce, retry fast
21:39:48  503 faucet_busy queue=busy — same nonce, retry fast      (9 s)
21:40:00  409 nonce_reused — rotated to a fresh nonce              (12 s)
21:40:12  202 pending receipt=rcpt-1
21:40:16  finalized tx=0xfeed
```

Server report:

```json
{"attempts":4,"distinctNonces":2,"polls":2,"signaturesAllValid":true}
```

`distinctNonces: 2` proves the nonce is **kept** across two `503`s and rotated only on `409`.
`signaturesAllValid: true` proves the signature over
`flop-faucet-agent/v1|<genesis>|<address>|<nonce>` is accepted by an independent verifier — not merely "no error was thrown".

### 17.6 Lock test

| Scenario | Result |
|---|---|
| take the lock | `true` |
| take it again while held | `false` |
| after `dropLock` | `true` |
| lock holding a dead PID | `true` (stale lock cleared) |
| empty/damaged lock file | `true` |

### 17.4 Attribution

**flop_farmOS — built and maintained by @frianowzki.**
Free to use, but the credit must be preserved in every file and derivative.

---

**flop_farmOS** · built and maintained by **@frianowzki**
Credit must be preserved when copying or modifying — see `CREDITS.md`.

---

## Appendix: the three numbers that decide profit and loss

1. **Refill = 2x gross compute-channel spend, minimum 10 FLOP, cap 1000 FLOP per account per
   rolling 24 h.** `refillFlop: 10` in `/limits` is the floor. Spending half the balance then
   claiming grows the wallet (`10 -> spend 5 -> +10 -> 15`); claiming without spending qualifies
   for nothing after the first starter.
2. **`--duration` must outlast the inference.** At 300 s every session died with
   `no settlement within 300s` - indistinguishable from a lazy miner, but it was our own clock.
   900 s settles.
3. **A failed session loses the open fee, not the escrow.** The escrow comes back when the
   deadline passes; the fee does not. Hence the 30-minute miner cooldown instead of an instant
   retry.

---

## Appendix B: what the first full day on the live network taught

Four things only showed up once the loop ran against the real testnet for hours.

1. **Three grants per IP per day is the binding limit**, not the 1000 FLOP cap. `perClient` reports
   `ipGrantsPerDay: 3` and `ipRangeGrantsPerDay: 20`, so the number of rounds is irrelevant; what
   matters is how much each round spends, because a grant pays twice the spend since the last one.
2. **The websocket is not the transport for reads.** The same node answered a balance query in
   ~0.3 s over HTTP and 20-40 s over `wss://`, with timeouts. Every read-only helper goes through
   HTTP now; only transaction paths keep the socket, because they need subscriptions.
3. **A settlement can land after the client gives up.** Mints appeared five to thirty minutes after
   a round reported `outcome unknown`. Waiting 90 seconds and then parking the miner threw away good
   miners; the grace window is now 10 minutes and anything later is journalled and reconciled.
4. **Never overwrite a running script.** `cp` truncates the destination in place and bash reads a
   script incrementally, so a redeploy during a round makes bash parse half a file and die with a
   syntax error that has nothing to do with the code. `deploy.sh` copies beside the target and
   renames, which swaps the inode instead.
