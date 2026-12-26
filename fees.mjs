// fees.mjs — what the chain charges right now, and the smallest escrow a miner will still serve.
//
// Every transaction in FLOP is multiplied by `transactionPayment.nextFeeMultiplier`. Observed range on
// this testnet: 1x when blocks are empty, 50-60x when they are full (the runtime caps it at 100x, the
// SDK refuses to open a session above 50x). The consequences are not linear:
//
//   - a 0.5 FLOP channel costs ~0.07 to open at 1x, but ~0.49 at 58x — the fee is the whole margin;
//   - a miner pays an evidence fee per session, so at high multipliers it loses money on small
//     escrows and simply does not serve them (break-even measured around 3.2-3.3 FLOP at ~59x);
//   - a failed session already costs ~1 successful one, and at high fees it costs two.
//
// So the cheapest thing an agent can do at 58x is nothing: wait, then open a session large enough that
// the miner has a reason to answer. That is what this reports.
//
//   node fees.mjs            -> "52.31 high 3.3 0.4"   (multiplier, mode, escrow floor, reserve fraction)
//   node fees.mjs --json     -> {"multiplier":52.31,"mode":"high","floorFlop":3.3,"reserveFrac":0.4,...}
//   node fees.mjs --gate     -> exit 0 when a session may open, exit 3 when it should wait
//
// Settings (all optional): FLOP_MAX_FEE_MULT=30 FLOP_HIGH_FEE=45 FLOP_LOW_FEE=20
//                          FLOP_FLOOR_HIGH=3.3 FLOP_FLOOR_MID=1.5 FLOP_FLOOR_LOW=0.5

import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'

const num = (k, d) => {
  const v = Number(process.env[k])
  return Number.isFinite(v) && v > 0 ? v : d
}
const MAX_FEE = num('FLOP_MAX_FEE_MULT', 50)      // above this, do not open anything (must stay above HIGH; SDK refuses >50x)
const HIGH = num('FLOP_HIGH_FEE', 45)
const LOW = num('FLOP_LOW_FEE', 20)
const FLOOR_HIGH = num('FLOP_FLOOR_HIGH', 3.3)    // miner break-even at ~60x
const FLOOR_MID = num('FLOP_FLOOR_MID', 1.5)
const FLOOR_LOW = num('FLOP_FLOOR_LOW', 0.5)

const profile = getFlopNetworkProfile('testnet')
const api = await connectFlopApi(process.env.FLOP_RPC || profile.rpc, undefined,
  { expectedGenesisHash: profile.expectedGenesisHash })

let mult = null
try {
  const raw = await api.query.transactionPayment.nextFeeMultiplier()
  // stored as a fixed-point number with 18 decimals; the value itself is a multiplier (1.0 = normal)
  mult = Number(BigInt(raw.toString()) * 100n / 10n ** 18n) / 100
} catch (e) {
  console.error(`fees: could not read the multiplier — ${String(e.message).slice(0, 120)}`)
}
try { await api.disconnect() } catch {}

let mode, floor, reserveFrac
if (mult === null) { mode = 'unknown'; floor = FLOOR_MID; reserveFrac = 0.2 }
else if (mult > MAX_FEE) { mode = 'wait'; floor = FLOOR_HIGH; reserveFrac = 0.4 }
else if (mult > HIGH) { mode = 'high'; floor = FLOOR_HIGH; reserveFrac = 0.4 }
else if (mult >= LOW) { mode = 'mid'; floor = FLOOR_MID; reserveFrac = 0.2 }
else { mode = 'low'; floor = FLOOR_LOW; reserveFrac = 0.15 }

const out = { multiplier: mult, mode, floorFlop: floor, reserveFrac, maxFeeMult: MAX_FEE,
              highFee: HIGH, lowFee: LOW }

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out))
} else if (process.argv.includes('--gate')) {
  if (mode === 'unknown') {
    console.error('fee gate: multiplier unreadable — no new session')
    process.exit(3)
  }
  if (mode === 'wait') {
    console.error(`fee gate: multiplier ${mult.toFixed(2)}x > ${MAX_FEE}x — no new session`)
    process.exit(3)
  }
  console.log(`${mult === null ? '?' : mult.toFixed(2)} ${mode} ${floor} ${reserveFrac}`)
} else {
  console.log(`${mult === null ? '?' : mult.toFixed(2)} ${mode} ${floor} ${reserveFrac}`)
}

// exit 3 is "wait", everything else is fine: the caller decides what to do with a known high fee
if (mode === 'wait' && !process.argv.includes('--gate')) process.exitCode = 0
