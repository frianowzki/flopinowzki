#!/usr/bin/env node
// flush_nonce.mjs — submit a tipped self-transfer at the account's current nonce to
// replace a stuck pending tx (same nonce) and advance the nonce.
// usage: node flush_nonce.mjs <keystore.json> <password-file> [tipMultiplier=10]
import { readFileSync } from 'node:fs'
import { ApiPromise } from '@polkadot/api'
import { HttpProvider } from '@polkadot/rpc-provider'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'

const ks = process.argv[2], pwFile = process.argv[3]
// A-M7: mult is operator input — finite and bounded; the tip itself is clamped to the hard cap
const _multRaw = Number(process.argv[4] || '10')
const mult = BigInt(Number.isFinite(_multRaw) && _multRaw >= 1 ? Math.min(50, Math.floor(_multRaw)) : 10)
const pw = readFileSync(pwFile, 'utf8').trim()
await cryptoWaitReady()
const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
const account = keyring.addFromJson(JSON.parse(readFileSync(ks, 'utf8')))
account.decodePkcs8(pw)
const api = await ApiPromise.create({ provider: new HttpProvider('https://testnet.flop.network'), noInitWarn: true })
const nonce = (await api.query.system.account(account.address)).nonce.toNumber()
console.log('address', account.address, 'nonce', nonce)
const tx = api.tx.balances.transferKeepAlive(account.address, 1000000)
const info = await tx.paymentInfo(account.address)
const base = BigInt(info.partialFee.toString())
let tip = base * mult            // higher priority -> replaces the stuck tx at this nonce
const HARD_CAP_TIP = 250000000000000000n   // 0.25 FLOP
if (tip > HARD_CAP_TIP) tip = HARD_CAP_TIP
console.log('baseFee', base.toString(), 'tip', tip.toString(), 'mult', mult.toString())
const pending = (await api.rpc.author.pendingExtrinsics()).filter((t) => t.isSigned && t.signer.toString() === account.address && t.nonce.toNumber() === nonce)
if (pending.length) {
  const headTip = BigInt(pending[0].tip ? pending[0].tip.toString() : 0)
  if (tip <= headTip) {
    console.log('tip', tip.toString(), '<= pending tip', headTip.toString(), '- cannot replace at this nonce')
    await api.disconnect(); process.exit(3)
  }
}
if (pending.length && !process.argv.includes('--replace')) {
  console.log('pending tx already at nonce', nonce, pending[0].method.section + '.' + pending[0].method.method, 'tip', pending[0].tip.toString(), 'era', pending[0].era.toHex(), '- not submitting; replacement fails once priority is saturated')
  await api.disconnect()
  process.exit(3)
}
const ERA = 64 // mortal; era 0 is immortal and never expires out of the pool
const unsub = await tx.signAndSend(account, { nonce, tip, era: ERA }, (r) => {
  if (r.status) console.log('status', r.status.type, r.status.isInBlock ? 'in ' + r.status.asInBlock.toHex() : '')
  if (r.isInBlock || r.status?.isFinalized) {
    console.log('INCLUDED tx', r.txHash.toHex())
    unsub(); api.disconnect().then(() => process.exit(0))
  }
  if (r.dispatchError) { console.log('dispatchError', r.dispatchError.toString()); unsub(); api.disconnect().then(() => process.exit(1)) }
})
setTimeout(() => { console.log('TIMEOUT waiting inclusion'); process.exit(2) }, 180000)
