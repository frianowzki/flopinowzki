// sweep_seq.mjs — submit over plain HTTP and confirm each wallet by its nonce.
//
// The websocket endpoint drops under load (1006) and a submitted-but-unconfirmed HTTP burst just
// gets evicted from the small tx pool. This path does one thing: submit, then poll the account's
// nonce until it moves, so "done" means "really on chain".
//
//   node sweep_seq.mjs --file list.json --to <addr> [--lanes 8]
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto'
import { readFileSync } from 'node:fs'
import { connect, txOptions } from './common.mjs'

const flag = (n, d = '') => { const i = process.argv.indexOf(`--${n}`); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d }
const file = flag('file')
const to = flag('to')
const RPC = process.env.FLOP_RPC || 'https://testnet.flop.network'
const LANES = Number(flag('lanes', process.env.FLOP_SEQ_LANES || '8'))
const BATCH = 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dec = (v) => Number(v.toString()) / 1e18
const valid = (a) => { try { decodeAddress(a); return true } catch { return false } }

const EXEC = process.argv.includes('--execute')
if (!EXEC) {
  console.log('sweep_seq signs and sends transfers from plaintext seeds — pass --execute after reviewing the list (dry run prints the plan only)')
  console.log(JSON.stringify({ dryRun: true, file, to, count: (Array.isArray(JSON.parse(readFileSync(file, 'utf8'))) ? JSON.parse(readFileSync(file, 'utf8')) : (JSON.parse(readFileSync(file, 'utf8')).wallets || [])).length }))
  process.exit(0)
}
const list = JSON.parse(readFileSync(file, 'utf8'))
const entries = (Array.isArray(list) ? list : list.wallets || []).map((e) => ({ addr: e.flop_ss58_address || e.address, raw: e })).filter((x) => x.addr && valid(x.addr))
if (!valid(to || '')) { console.log(JSON.stringify({ error: 'bad destination' })); process.exit(2) }

let fatal = false
let fail = 0
await cryptoWaitReady()
const api = await connect(RPC, 30000)
try {
  const ed = dec(api.consts.balances.existentialDeposit)
  const probe = api.tx.balances.transferKeepAlive(to, 1_000_000_000_000_000n)
  const fee = dec((await probe.paymentInfo(entries[0].addr)).partialFee)

  const todo = []
  for (let i = 0; i < entries.length; i += BATCH) {
    const batch = entries.slice(i, i + BATCH)
    const res = await api.query.system.account.multi(batch.map((e) => e.addr))
    for (let k = 0; k < batch.length; k++) {
      const free = dec(res[k].data.free)
      if (free - fee - ed > 1e-6) todo.push({ addr: batch[k].addr, raw: batch[k].raw, free })
    }
  }
  console.log(JSON.stringify({ todo: todo.length, fee, ed }))

  const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
  let idx = 0, ok = 0
  const lanes = Array.from({ length: LANES }, async () => {
    while (idx < todo.length) {
      const w = todo[idx++]
      try {
        const pair = keyring.addFromSeed(Uint8Array.from(Buffer.from(w.raw.ed25519_seed_hex, 'hex')))
        if (pair.address !== w.addr) throw new Error('seed mismatch')
        const before = (await api.query.system.account(w.addr)).nonce.toNumber()
        // the fee multiplier moves: keep a wide margin or the transfer fails with FundsUnavailable
        // even though the nonce still advances (a failed dispatch bumps the nonce too)
        const send = w.free - fee * 2.5 - ed
        if (send < 1e-6) { fail++; continue }
        await api.tx.balances.transferKeepAlive(to, BigInt(Math.round(send * 1e6)) * 1000000000000n).signAndSend(pair, { ...txOptions(), era: 64 }) // mortal: a long-lived HTTP api keeps signing with a stale birth block
        let confirmed = false
        for (let i = 0; i < 25; i++) {
          await sleep(1500)
          const a = await api.query.system.account(w.addr)
          if (a.nonce.toNumber() > before) {
            // nonce moved -> the tx was included; the question is whether it succeeded
            const left = Number(a.data.free.toString()) / 1e18
            confirmed = left < w.free - send * 0.5
            if (!confirmed) console.error('dispatch-fail', w.addr.slice(0, 12), 'left', left.toFixed(4))
            break
          }
        }
        if (confirmed) ok++; else { fail++; if (fail < 15) console.error('no-confirm', w.addr.slice(0, 12)) }
      } catch (e) {
        fail++
        if (fail < 15) console.error('err', String(e.message).slice(0, 80))
      }
      if ((ok + fail) % 25 === 0) console.error(`done ${ok + fail}/${todo.length} ok=${ok} fail=${fail}`)
    }
  })
  await Promise.all(lanes)
  console.log(JSON.stringify({ ok, fail, total: todo.length }))
} catch (e) {
  fatal = true
  console.log(JSON.stringify({ error: String(e.message).slice(0, 200) }))
} finally {
  try { await api.disconnect() } catch {}
}
process.exit(fatal || fail > 0 ? 1 : 0)
