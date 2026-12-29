# Presets

A preset is a `config.json` plus the environment values the shell scripts read, kept in one place
so a run can be described by a name instead of a dozen numbers.

| Preset | Escrow | Daily spend target | Use when |
|---|---|---|---|
| `conservative` | 1 | 40 FLOP | first run, or a wallet under ~20 FLOP |
| `balanced` | 10, up to 80 | 500 FLOP | the default: fills the daily refill allowance |
| `aggressive` | 40, up to 120 | 500 FLOP | above ~200 FLOP, when a failed round is affordable |
| `tiny` | 3, up to 6 | 30 FLOP | a wallet under ~15 FLOP: farms the refill floor with the smallest round that can still be closed |
| `gn-max` | 10, up to 20 | 500 FLOP | when what matters is G_n (work) rather than escrow: biggest model first, 1024 output tokens |
| `offer-long-14b` | 0.5 | — | long-session offer recipe: 3 × 40,367-token turns on qwen3-14b → 5,627,343 G_n per session, cooperative settle (run `session_offer.mjs`, not a shell step) |
| `offer-4turn-parallel` | 0.5 | — | 4-turn offer session: 7,503,124 G_n (voucher 0.1501) per session, 3× settled PAID, parallel shooter across wallets — step-by-step in [`offer-4turn-parallel.md`](offer-4turn-parallel.md) |
| `offer-56turn-mixed` | 0.5 | — | random 5/6 turn offer session (~70% 6-turn): 9,378,905 / 11,254,686 G_n → voucher 0.18758 / 0.22509 per session, settled PAID, parallel multi-wallet shooter `shoot_mix.py` — step-by-step in [`offer-56turn-mixed.md`](offer-56turn-mixed.md) |
| `offer-7turn` | 0.5 | — | 7-turn offer session, gate ketat (rate ≥ 14.500 · dur **1200** · free ≥ 10× rate · in_progress ≤ 20): 13,130,467 G_n → voucher 0.26261, settled PAID — step-by-step in [`offer-7turn.md`](offer-7turn.md) |
| `claim-only` | none | 0 | after a heavy day, or while a channel is still locked |

## Why 500 FLOP of spend

A refill pays **2× the spend since the last grant**, and the account cap is **1000 FLOP per rolling
24 hours**. Spending 500 fills that allowance exactly; spending more only wastes spend. The number
of grants is not the limit — the edge forwards at most three per IP per day — so the useful lever is
how much each round spends, not how many rounds there are.

## Use one

```bash
cp presets/balanced.json /tmp/p.json
python3 -c "import json;print(json.dumps(json.load(open('/tmp/p.json'))['config'],indent=2))" > config.json

export FLOP_DAILY_SPEND_TARGET=500
export FLOP_MAX_ESCROW=80
./step.sh
```

`step.sh`, `ladder.sh` and `harvest.sh` read the targets from the environment:

| Variable | Default | Meaning |
|---|---|---|
| `FLOP_DAILY_SPEND_TARGET` | 500 | spend to aim for in one UTC day |
| `FLOP_MAX_ESCROW` | 80 | ceiling for a single round |
| `FLOP_MIN_ESCROW` | 5 | floor, so a round is never pointless |
| `FLOP_GRANTS_PER_DAY` | 3 | stop claiming after this many grants |
| `FLOP_VOUCHER_GRACE_MIN` | 10 | how long to wait for a late mint before journalling |

The presets deliberately do **not** contain a keystore path, an address or a password file: those
belong to you and stay in `config.json`.

## Seeding a new box

A fresh wallet only receives the 1 FLOP starter, and the session open fee alone is larger than
that, so a new wallet cannot spend its way to a refund on its own. Send it a little from a wallet
that already has balance:

```bash
FLOP_PASSFILE=wallet.pass \
node transfer.mjs --keystore wallet.json --to <new-address> --amount 25
```

25 FLOP is enough to open a ~12 FLOP session, which settles, which earns a 24 FLOP refill — the
loop then grows on the faucet's 2x instead of on your balance.


## Why `gn-max` asks for 32B and 1024 tokens

`G_n = effective-FLOPs / 1e9` is the network's work unit, and it follows the model and the tokens
generated, not the escrow. Measured on-chain from this wallet: 32B-FP8 returned ~72,000 G_n a session
(escrow 10, 512 tokens), 14B ~15,800, 8B ~12,300 and 1.7B ~1,900 — measured at 512, the default is
now 1024. Doubling the output token budget
doubles the generated term, which is the largest lever available to an agent. `pick.mjs` ranks miners
by `average G_n x settle rate`, and falls back to 14B when no 32B miner is usable.

## Why `tiny` spends 3 FLOP and not 1

A refill pays **the larger of 10 FLOP or twice the spend**, so below 5 FLOP the floor decides and the
ratio is the same whether the round was 1 or 3. What separates them is failure: a one-FLOP channel that
never settles cannot be closed for less than it holds — `reclaim` reports `SKIP_NOT_WORTH_FEE` and the
FLOP stays locked — while three FLOP is still worth closing. Four such one-FLOP channels were found
stranded on one wallet before this changed.

The fee is the reason not to go below three: an open costs about 1.2 FLOP whatever the escrow, so a
round has to spend enough to make that back, and the floor takes care of the rest.

## `offer-long-14b`: the long-session offer recipe

Two on-chain runs of this recipe settled cooperatively for **5,627,343 G_n** each (escrow 0.5, voucher
0.112547): channels `0x8ce69843…` (block 1583006 → 1583447) and `0x307c3def…` (block ~1584480 → 1584937)
on `bitscale-m03`, `qwen/qwen3-14b`. The preset JSON carries the full gate list and notes; the short
version:

```bash
# prompt: 464-char paragraph x 464 lines = 215,759 chars = 40,367 Qwen tokens
node prompts/make-long-prompt.mjs > prompt-long.txt

node session_offer.mjs --keystore wallet.json \
  --miner <SS58> --endpoint https://<miner-host> --model qwen/qwen3-14b \
  --escrow 0.5 --max-tokens 256 --turns 3 --duration 1200 \
  --fee-ceiling 120 --wait-capacity 1 --timeout 2100 \
  --prompt-file prompt-long.txt
```

1. **Miner must have a live signed offer** (mailbox `?miner=<SS58>`: `minEscrow ≤ 0.5`, `maxDuration ≥ 1200`,
   14b model hash, `feeProfile == 1`, `expiry > block`). Offers rotate every few minutes — if the miner's
   mailbox is empty, pick another candidate (endpoints: `flopmesh.com/api/miners?all=1`).
2. **Capacity**: `free = benchmarkBurstCaps(miner) − Σ live reservations ≥ rate` — `--wait-capacity 1`
   polls this every 2.5 s and opens when a slot frees up.
3. **Allowance**: the pallet settles at most `min(snapshot_cap, current_cap) × elapsed_blocks`, so the
   script waits `ceil(5,627,343 / rate)` blocks (382 at rate 14,740) after open before closing.
4. **Close cooperatively** (`rt.close(claim)` → `POST /session/close` → miner submits `settle`). Force
   close of a post-upgrade spot channel fails `ChannelPriceMissing D-0554` — never rely on it.
5. The SDK can log `cooperative close failed` + `ChannelPriceMissing` while the miner's settle lands
   anyway (reconciliation race). Verify on flopscan: `status=settled`, `paymentStatus=PAID`,
   `cooperative=true`.

