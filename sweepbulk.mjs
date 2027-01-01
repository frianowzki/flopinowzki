// sweepbulk.mjs — a one-file wallet list, many wallets, no per-wallet process.
//
// The per-wallet dashboard path (sweep.mjs) opens a node process per wallet and is fine for tens.
// A 60,000-wallet JSON cannot work that way: this reads the whole list, asks the chain for every
// balance in one multi query per batch, and only touches the wallets that actually hold FLOP.
//
//   node sweepbulk.mjs --file /path/list.json --mode preview
//   node sweepbulk.mjs --file /path/list.json --mode balances [--json] [--min 0.05]
//   node sweepbulk.mjs --file /path/list.json --mode sweep --to <addr> [--min 0.05] [--execute]
//
// The password for --execute comes from FLOP_KEY_PASSWORD (one password for the whole file).
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto'
import { readFileSync } from 'node:fs'
import { connect, txOptions } from './common.mjs'

const flag = (name, fallback = '') => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)
const file = flag('file')
const mode = flag('mode', 'preview')
const MIN = Number(flag('min', '0.05'))
const EXEC = has('execute')
const HTTPMODE = process.env.FLOP_BULK_HTTP === '1'
const RPC = process.env.FLOP_RPC || 'https://testnet.flop.network'
const BATCH = Number(process.env.FLOP_BULK_BATCH || 1000)

const out = (o) => console.log(JSON.stringify(o))
const dec = (v) => Number(v.toString()) / 1e18
const validAddr = (a) => { try { decodeAddress(a); return true } catch { return false } }

function loadList(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  let arr = Array.isArray(raw) ? raw : (raw.wallets || raw.keystores || raw.accounts || null)
  if (!Array.isArray(arr)) throw new Error('file is not an array of wallets')
  return arr
}

function entryAddr(e) {
  if (typeof e === 'string') return e
  return e.address || e.flop_ss58_address || e.ss58 || (e.wallet && e.wallet.address) ||
    (e.account && e.account.address) || ''
}

const list = loadList(file)
const entries = list.map((e) => ({ addr: entryAddr(e), raw: e })).filter((x) => x.addr)
const addrs = [...new Set(entries.map((x) => x.addr).filter(validAddr))]

if (mode === 'preview') {
  const seeds = list.filter((e) => e && (e.ed25519_seed_hex || e.seed_hex || e.ed25519_seed)).length
  out({
    file, total: list.length, withAddress: entries.length, unique: addrs.length,
    sample: addrs.slice(0, 3), missingAddress: list.length - entries.length,
    invalid: entries.length - addrs.length === 0 ? 0 : entries.length - addrs.length,
    seeds, // entries that carry a raw ed25519 seed -> can sign without a keystore password
  })
  process.exit(0)
}

await cryptoWaitReady()
const api = await connect(HTTPMODE ? RPC.replace(/^ws/i, 'http') : RPC, 30000)
try {
  // one multi query per batch: 60k addresses is 60 round trips, not 60k
  const holdings = []
  for (let i = 0; i < addrs.length; i += BATCH) {
    const batch = addrs.slice(i, i + BATCH)
    const res = await api.query.system.account.multi(batch)
    for (let k = 0; k < batch.length; k++) {
      const free = dec(res[k].data.free)
      if (free > 0) holdings.push({ addr: batch[k], free })
    }
  }
  holdings.sort((a, b) => b.free - a.free)
  const sum = holdings.reduce((s, h) => s + h.free, 0)

  if (mode === 'balances') {
    out({
      file, total: addrs.length, funded: holdings.length, sum,
      min: MIN, candidates: holdings.filter((h) => h.free >= MIN).length,
      top: holdings.slice(0, 10).map((h) => ({ address: h.addr, balance: Number(h.free.toFixed(4)) })),
    })
    process.exit(0)
  }

  if (mode === 'sweep') {
    const to = flag('to')
    if (!validAddr(to)) { out({ error: 'destination is not an ss58 address' }); process.exit(2) }
    const ed = dec(api.consts.balances.existentialDeposit)
    let fee = 0
    try {
      const probe = api.tx.balances.transferKeepAlive(to, 1_000_000_000_000_000n)
      fee = dec((await probe.paymentInfo(addrs[0] || to)).partialFee)
    } catch { fee = 0.05 }
    const todo = holdings.filter((h) => h.free - fee - ed >= Math.min(MIN, 0.05))
    const plan = todo.map((h) => ({ address: h.addr, balance: h.free, send: Math.max(0, h.free - fee - ed), fee }))
    const totalSend = plan.reduce((s, p) => s + p.send, 0)
    out({ file, total: addrs.length, funded: holdings.length, used: plan.length, totalSend, totalFee: fee * plan.length, fee, ed,
      sample: plan.slice(0, 5).map((p) => ({ address: p.address, send: Number(p.send.toFixed(4)) })) })
    if (!EXEC) process.exit(0)

    // many wallets, one account each: no nonce conflict between them, so they can go in parallel.
    // The fee multiplier moves with block fullness, so the fee is re-probed every 30s and each
    // wallet sends balance - feeNow - ed at the moment it is signed.
    const byAddr = new Map(entries.map((e) => [e.addr, e.raw]))
    const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
    const CONC = Number(process.env.FLOP_BULK_CONC || 25)
    const probe = api.tx.balances.transferKeepAlive(to, 1_000_000_000_000_000n)
    let feeNow = fee
    let lastFeeCheck = Date.now()
    const refreshFee = async () => {
      try {
        const f = dec((await probe.paymentInfo(plan[0].address)).partialFee)
        if (f > 0) feeNow = f
      } catch {}
      lastFeeCheck = Date.now()
    }
    let executed = 0
    let submitted = 0
    let unknowns = 0
    const fails = []
    let queue = plan.slice()

    const sendOne = async (p) => {
      try {
        const rawEntry = byAddr.get(p.address)
        let pair
        if (rawEntry && typeof rawEntry === 'object' && (rawEntry.ed25519_seed_hex || rawEntry.seed_hex || rawEntry.ed25519_seed)) {
          const hex = rawEntry.ed25519_seed_hex || rawEntry.seed_hex || rawEntry.ed25519_seed
          pair = keyring.addFromSeed(Uint8Array.from(Buffer.from(hex, 'hex')))
        } else {
          const json = typeof rawEntry === 'string' ? JSON.parse(rawEntry) : rawEntry
          pair = keyring.addFromJson(json)
          pair.decodePkcs8(process.env.FLOP_KEY_PASSWORD || '')
        }
        if (pair.address !== p.address) throw new Error('seed does not match the address')
        // C5: refresh the balance for this wallet — p.balance is stale on retry passes
        let _bal = p.balance
        try { const _acc = await api.query.system.account(p.address); _bal = Number(_acc.data.free.toString()) / 1e18 } catch {}
        const send = Math.max(0, _bal - feeNow - ed)
        if (send < 1e-6) throw new Error('below fee after refresh')
        const tx = api.tx.balances.transferKeepAlive(to, BigInt(Math.round(send * 1e6)) * 1000000000000n)
        if (HTTPMODE) {
          // no subscriptions over HTTP: submitExtrinsic returns the hash and we move on — this is a
          // SUBMISSION, not a confirmed transfer (C5): count it separately
          await tx.signAndSend(pair, txOptions())
          submitted++
          return true
        } else {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout')), 240000)
            tx.signAndSend(pair, txOptions(), (res) => {
              if (res.dispatchError) { clearTimeout(timer); reject(new Error(res.dispatchError.toString())); return }
              if (res.status.isFinalized) { clearTimeout(timer); resolve(res.txHash.toHex()) }
            }).catch((e) => { clearTimeout(timer); reject(e) })
          })
        }
        executed++
        return true
      } catch (e) {
        const _m = String(e && e.message || e)
        fails.push({ address: p && p.address ? p.address : '?', error: _m.slice(0, 90) })
        // H-13: a TIMEOUT means the tx may still be in flight — never retry it (double send)
        if (/_?timeout/i.test(_m)) return 'unknown'
        return false
      }
    }

    for (let pass = 1; pass <= 3 && queue.length; pass++) {
      const retry = []
      let idx = 0
      const lanes = HTTPMODE ? 4 : (pass === 1 ? CONC : Math.max(5, Math.floor(CONC / 5)))
      await Promise.all(Array.from({ length: lanes }, async () => {
        while (true) {
          if (idx >= queue.length) break
          const p = queue[idx++]
          if (Date.now() - lastFeeCheck > 30000) await refreshFee()
          const ok = await sendOne(p)
          if (HTTPMODE) await new Promise((r) => setTimeout(r, 1000)) // ~4 tx/s: a burst gets evicted from the pool
          if (ok === 'unknown') unknowns++
          else if (!ok) retry.push(p)
          const done = executed + submitted + unknowns + retry.length
          if (done % 500 === 0) console.error(`pass ${pass}: ${done}/${plan.length} ok=${executed} retry=${retry.length} fee=${feeNow.toFixed(4)}`)
        }
      }))
      console.error(`pass ${pass}: ok=${executed} remaining=${retry.length} fee=${feeNow.toFixed(4)}`)
      queue = retry
      if (queue.length && pass < 3) {
        console.error(`waiting 120s before retry pass ${pass + 1}`)
        await new Promise((r) => setTimeout(r, 120000))
      }
    }
    const why = {}
    for (const f of fails) why[f.error] = (why[f.error] || 0) + 1
    out({ executed, submittedHttp: submitted, unknown: unknowns, failed: queue.length, total: plan.length, feeNow, reasons: why, failedSample: fails.slice(0, 10) })
    if (unknowns > 0 || queue.length > 0) process.exitCode = 1   // H-10: failed/unknown must be visible to the caller

  }
} catch (e) {
  out({ error: String(e.message).slice(0, 200) })
  process.exitCode = 1
} finally {
  try { await api.disconnect() } catch {}
}
process.exit(process.exitCode || 0)
