// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// transfer.mjs — move FLOP between your own wallets, one line of output.
//
// A fresh wallet gets a 1 FLOP starter from the faucet and nothing else: that is less than the fee
// buffer a session needs, so a new box cannot spend its way to a refill on its own. Seeding it from
// a wallet that already has balance is the way past that first step.
//
//   node transfer.mjs --keystore wallet.json --to <address> --amount 25 [--dry-run]
//
// The password comes from FLOP_KEY_PASSWORD or the keystore's passfile, never from an argument.
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { readFileSync } from 'node:fs'
import { connect, txOptions } from './common.mjs'

const flag = (name, fallback = '') => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const DRY = process.argv.includes('--dry-run')
const keystorePath = flag('keystore', 'wallets/my-wallet.json')
const to = flag('to')
const amountRaw = flag('amount', '0')
const rpc = process.env.FLOP_RPC || 'wss://testnet.flop.network'
// H-13: a bad env (abc / 0 / negative) must not create a 0ms race timer
const _tts = Number(process.env.FLOP_TX_TIMEOUT_SECONDS || 180)
const TX_TIMEOUT_MS = (Number.isFinite(_tts) && _tts > 0 ? Math.min(3600, Math.max(10, _tts)) : 180) * 1000

if (!to || !(Number(amountRaw) > 0)) {
  console.error('usage: node transfer.mjs --keystore K --to ADDRESS --amount FLOP [--dry-run]')
  process.exit(2)
}

// 18 decimals from the decimal string: multiplying a float by 1e18 loses the last digits
function toPlanck(decimal) {
  const m = String(decimal).trim().match(/^(\d+)(?:\.(\d{1,18}))?$/)
  if (!m) throw new Error(`not a decimal amount: ${decimal}`)
  return BigInt(m[1] + (m[2] || '').padEnd(18, '0'))
}

const json = JSON.parse(readFileSync(keystorePath, 'utf8'))
const pass = process.env.FLOP_KEY_PASSWORD
  || (process.env.FLOP_PASSFILE ? readFileSync(process.env.FLOP_PASSFILE, 'utf8').trim() : '')
  || ''

await cryptoWaitReady()
const pair = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromJson(json)
try { pair.decodePkcs8(pass) } catch { console.error('transfer: cannot unlock the keystore'); process.exit(1) }

let api
let code = 0
try {
  api = await connect(rpc, 30000)
  const account = await api.query.system.account(pair.address)
  const free = Number(account.data.free.toString()) / 1e18
  const value = toPlanck(amountRaw)
  const amount = Number(amountRaw)
  const plan = `from ${pair.address} to ${to} amount ${amountRaw} FLOP (free now ${free.toFixed(4)})`

  if (DRY) {
    console.log(`dry-run: ${plan}`)
  } else if (amount + 0.5 > free) {
    console.error(`transfer: ${plan} — not enough balance for the fee buffer`)
    code = 1
  } else {
    // a send can hang forever on a half-open socket: race it against a timer, and always unsubscribe
    let unsub = null
    let sentHash = null, sentNonce = null
    const hash = await new Promise((resolve, reject) => {
      // C7: on timeout report the SIGNED hash+nonce and call it UNKNOWN — never silently retry
      const timer = setTimeout(() => reject(new Error(`UNKNOWN: no finalisation within ${TX_TIMEOUT_MS / 1000}s — tx=${sentHash || '?'} nonce=${sentNonce ?? '?'}; reconcile before retrying`)), TX_TIMEOUT_MS)
      // sign explicitly, then broadcast: signing and sending in one call is rejected by some
      // runtimes as a bad signature (see reclaim_extra.mjs)
      ;(async () => {
        const tx = api.tx.balances.transferKeepAlive(to, value)
        await tx.signAsync(pair, txOptions())
        sentHash = tx.hash?.toHex?.() || null
        sentNonce = tx.nonce ? Number(tx.nonce.toString()) : null
        return await tx.send((result) => {
          if (result.dispatchError) {
            clearTimeout(timer)
            reject(new Error(result.dispatchError.toString()))
            return
          }
          if (result.status.isFinalized) {
            clearTimeout(timer)
            resolve(result.txHash.toHex())
          }
        })
      })().then((u) => { unsub = u }).catch((e) => { clearTimeout(timer); reject(e) })
    })
    if (typeof unsub === 'function') unsub()
    console.log(`finalized tx=${hash}`)
  }
} catch (e) {
  // a throw inside try used to skip the disconnect; now the socket is closed after the report
  console.error(`transfer: ${String(e.message).slice(0, 300)}`)
  code = 1
} finally {
  try { await api?.disconnect() } catch {}
}
process.exit(code)
