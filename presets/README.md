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

