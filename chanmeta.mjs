// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// chanmeta.mjs — SLA maxDuration + current block for channel ids (the Active tab's countdown).
//
//   node chanmeta.mjs <id,id,...>
//
// Reads only: computeChannel.channels(id) -> sla.maxDuration, and the chain head for the block.
import { ApiPromise, WsProvider } from '@polkadot/api'

const ids = (process.argv[2] || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 80)
const api = await ApiPromise.create({
  provider: new WsProvider(process.env.FLOP_RPC_WS || 'wss://testnet.flop.network'),
  noInitWarn: true,
})
const block = (await api.rpc.chain.getHeader()).number.toNumber()
const out = { block, channels: {} }
for (const id of ids) {
  try {
    const ch = await api.query.computeChannel.channels(id)
    if (ch.isNone) { out.channels[id] = null; continue }
    const j = ch.unwrap().toJSON()
    out.channels[id] = {
      maxDuration: Number(j?.sla?.maxDuration || 0),
      state: Object.keys(j.state || {})[0] || '?',
    }
  } catch { out.channels[id] = null }
}
console.log(JSON.stringify(out))
process.exit(0)
