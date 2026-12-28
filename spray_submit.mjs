// spray_submit.mjs — when the chain nonce is stuck behind a max-priority head tx, try to get a
// fresh mortal tx (era 64, tip 0.15) into any RPC backend whose pool does NOT hold the head.
// Args: <channelId> <attempts>   Prints one JSON line with what happened.
import { readFileSync, existsSync } from 'node:fs'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { ApiPromise, WsProvider } from '@polkadot/api'
await cryptoWaitReady()
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
const acc = kr.addFromJson(JSON.parse(readFileSync(process.env.KS || '/data/workspace/flop/wallet.json', 'utf8')))
acc.decodePkcs8(process.env.FLOP_KEY_PASSWORD || readFileSync(process.env.PWF || '/data/workspace/flop/.keypass', 'utf8').trim())
const A = acc.address
// never collide with a session's open tx: it holds /tmp/flop-openlock-<addr> until finalised
if (existsSync(`/tmp/flop-openlock-${A}`)) { console.log(JSON.stringify({ skipped: true, code: 'OPEN_LOCK' })); process.exit(3) }
const CID = process.argv[2]
const N = Number(process.argv[3] || 8)
let submitted = 0, attempts = 0
for (let i = 0; i < N; i++) {
  let api
  try {
    api = await ApiPromise.create({ provider: new WsProvider('wss://testnet.flop.network'), noInitWarn: true })
    const cn = (await api.query.system.account(A)).nonce.toNumber()
    attempts++
    const pend = (await api.rpc.author.pendingExtrinsics()).filter((x) => String(x.signer) === A)
    if (pend.length) { await api.disconnect(); continue }
    const tx = api.tx.computeChannel.timeout(CID)
    const r = await new Promise((res) => {
      const t = setTimeout(() => res('submitted'), 8000)
      tx.signAndSend(acc, { nonce: cn, era: 64, tip: '150000000000000000' }, ({ status, dispatchError }) => {
        if (dispatchError) { clearTimeout(t); res('dispatch') }
        else if (status.isInBlock) { clearTimeout(t); res('INBLOCK') }
        else if (status.isReady) { clearTimeout(t); res('submitted') }
      }).catch(() => { clearTimeout(t); res('throw') })
    })
    if (r === 'submitted' || r === 'INBLOCK') submitted++
    await api.disconnect()
    if (r === 'INBLOCK') break
  } catch { try { await api?.disconnect() } catch {} }
}
console.log(JSON.stringify({ submitted, attempts, n: N }))
process.exit(0)
