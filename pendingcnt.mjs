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
const p = await api.rpc.author.pendingExtrinsics()
const mine = p.filter((x) => String(x.signer) === acc.address)
const nonce = (await api.query.system.account(acc.address)).nonce.toNumber()
console.log(JSON.stringify({ pending: mine.length, nonce }))
process.exit(0)
