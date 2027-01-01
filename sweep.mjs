// sweep.mjs — THE MULTI-WALLET SWEEP ENGINE
//
// Given a directory of keystores, a destination and a total amount, work out for every wallet how
// much it can send after the transfer fee (and the existential deposit) is taken out, then — only
// when --execute is passed — send it, one wallet at a time, and report every tx hash.
//
//   node sweep.mjs --dir wallets --to <addr> --amount 25 --quote
//   node sweep.mjs --dir wallets --to <addr> --amount 25 --execute
//
// The amount is a TOTAL across the selected wallets. With --amount all, every wallet is drained to
// the last planck it can spare. The password is read from FLOP_KEY_PASSWORD.
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { connect, txOptions } from './common.mjs'

const flag = (name, fallback = '') => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)

const dir = flag('dir', '/data/workspace/flop/sweep/wallets')
const to = flag('to')
const amountRaw = flag('amount', 'all')
const EXEC = has('execute')
const JSONOUT = has('json') || has('quote')
const RPC = process.env.FLOP_RPC || 'https://testnet.flop.network'
const TX_TIMEOUT_MS = Number(process.env.FLOP_TX_TIMEOUT_SECONDS || 180) * 1000

const dec = (v) => Number(v.toString()) / 1e18
const fmt = (n) => n.toFixed(4)
const planck = (s) => {
  const m = String(s).trim().match(/^(\d+)(?:\.(\d{1,18}))?$/)
  if (!m) throw new Error(`not a decimal amount: ${s}`)
  return BigInt(m[1] + (m[2] || '').padEnd(18, '0'))
}

function okAddress(a) {
  try { decodeAddress(a); return true } catch { return false }
}

const files = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => join(dir, f))
const only = flag('only') ? new Set(flag('only').split(',').map((s) => s.trim()).filter(Boolean)) : null
const wallets = []
for (const f of files) {
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    if (only && !only.has(j.address)) continue
    if (j.address && okAddress(j.address)) wallets.push({ file: f, address: j.address })
  } catch { /* skip unreadable */ }
}
if (!wallets.length) { console.error('sweep: no keystore in ' + dir); process.exit(1) }
if (!okAddress(to || '')) { console.error('sweep: destination is not an ss58 address'); process.exit(2) }

await cryptoWaitReady()
const api = await connect(RPC, 30000)
let out
try {
  const ed = dec(api.consts.balances.existentialDeposit)
  // one fee estimate is enough: a transfer is the same shape for every wallet, the fee goes with
  // the multiplier, not with the sender
  const probe = api.tx.balances.transferKeepAlive(to, 1_000_000_000_000_000n)
  let fee = 0
  try { fee = dec((await probe.paymentInfo(wallets[0].address)).partialFee) } catch { fee = 0.05 }

  const rows = []
  for (const w of wallets) {
    const acc = await api.query.system.account(w.address)
    const free = dec(acc.data.free)
    const spendable = Math.max(0, free - fee - ed)
    rows.push({ address: w.address, file: w.file, balance: free, fee, spendable })
  }
  rows.sort((a, b) => b.spendable - a.spendable)
  const totalBalance = rows.reduce((s, r) => s + r.balance, 0)
  const totalSpendable = rows.reduce((s, r) => s + r.spendable, 0)

  const requestedAll = amountRaw === 'all'
  let requested = requestedAll ? totalSpendable : Number(amountRaw)
  if (!requestedAll && (!Number.isFinite(requested) || requested <= 0)) { console.error('sweep: bad amount ' + amountRaw); process.exit(2) }
  if (requested > totalSpendable + 1e-9) requested = totalSpendable

  // greedy: biggest wallet first, each one sends what is left until the total is met
  let left = requested
  const plan = []
  for (const r of rows) {
    if (left <= 1e-9) break
    if (r.spendable <= 0) continue
    const send = Math.min(r.spendable, left)
    plan.push({ address: r.address, file: r.file, balance: r.balance, send, fee: r.fee, left: r.balance - send - r.fee })
    left -= send
  }
  const totalFee = plan.reduce((s, p) => s + p.fee, 0)
  const totalSend = plan.reduce((s, p) => s + p.send, 0)

  out = {
    to, requested: requestedAll ? 'all' : requested, totalBalance, totalSpendable, totalSend, totalFee,
    wallets: rows.length, used: plan.length, existentialDeposit: ed,
    plan: plan.map((p) => ({ address: p.address, balance: fmt(p.balance), send: fmt(p.send), fee: fmt(p.fee), left: fmt(p.left) })),
    feasible: !requestedAll ? requested <= totalSpendable + 1e-9 : true,
    shortfall: requestedAll ? 0 : Math.max(0, Number(amountRaw) - totalSpendable),
    executed: [],
  }

  if (EXEC) {
    const password = process.env.FLOP_KEY_PASSWORD || ''
    const pairOf = (file) => {
      const pair = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(file, 'utf8')))
      try { pair.decodePkcs8(password) } catch { throw new Error('cannot unlock ' + file) }
      return pair
    }
    for (const p of plan) {
      try {
        const pair = pairOf(p.file)
        if (pair.address !== p.address) throw new Error('keystore address mismatch: ' + p.file)
        let unsub = null
        const hash = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('no finalisation within ' + TX_TIMEOUT_MS / 1000 + 's')), TX_TIMEOUT_MS)
          api.tx.balances.transferKeepAlive(to, planck(p.send.toFixed(4))).signAndSend(pair, txOptions(), (res) => {
            if (res.dispatchError) { clearTimeout(timer); reject(new Error(res.dispatchError.toString())); return }
            if (res.status.isFinalized) { clearTimeout(timer); resolve(res.txHash.toHex()) }
          }).then((u) => { unsub = u }).catch((e) => { clearTimeout(timer); reject(e) })
        })
        if (typeof unsub === 'function') unsub()
        out.executed.push({ ok: true, address: p.address, amount: p.send.toFixed(4), tx: hash })
      } catch (e) {
        out.executed.push({ ok: false, address: p.address, amount: p.send.toFixed(4), error: String(e.message).slice(0, 140) })
      }
    }
  }
} catch (e) {
  console.error('sweep: ' + String(e.message).slice(0, 160))
  process.exit(1)
} finally {
  try { await api?.disconnect() } catch {}
}

if (JSONOUT) console.log(JSON.stringify(out))
else {
  console.log(`sweep plan: ${out.used}/${out.wallets} wallets -> ${to}`)
  for (const p of out.plan) console.log(`  ${p.address}  bal ${p.balance}  send ${p.send}  fee ${p.fee}  left ${p.left}`)
  console.log(`total send ${fmt(out.totalSend)} FLOP · fees ${fmt(out.totalFee)} FLOP · spendable ${fmt(out.totalSpendable)} FLOP`)
  for (const e of out.executed) console.log(e.ok ? `  sent ${e.amount} from ${e.address} tx=${e.tx}` : `  FAILED ${e.address}: ${e.error}`)
}
// a failed transfer must not look like success to the caller
process.exit(out.executed.some((e) => !e.ok) ? 1 : 0)
