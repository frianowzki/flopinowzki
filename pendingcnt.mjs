// pendingcnt.mjs — print how many extrinsics of the wallet are sitting in the pool
import { ApiPromise, WsProvider } from '@polkadot/api'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { readFileSync } from 'node:fs'
const KS = process.env.KS || '/data/workspace/flop/wallet.json'
await cryptoWaitReady()
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
const acc = kr.addFromJson(JSON.parse(readFileSync(KS, 'utf8')))
const api = await ApiPromise.create({ provider: new WsProvider('wss://testnet.flop.network'), noInitWarn: true })
// pendingExtrinsics() can exceed the RPC max response size (15 MB) on a busy pool:
// own pending count = nextIndex - chain nonce (one small call each)
const nonce = (await api.query.system.account(acc.address)).nonce.toNumber()
const next = Number((await api.rpc.system.accountNextIndex(acc.address)).toString())
console.log(JSON.stringify({ pending: Math.max(0, next - nonce), nonce }))
process.exit(0)
