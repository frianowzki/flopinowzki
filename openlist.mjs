import { readFileSync } from 'node:fs'
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'

const f = process.argv[2]
const ids = readFileSync(f, 'utf8').split(/\s+/).filter((x) => /^0x[0-9a-f]{64}$/.test(x))
const profile = getFlopNetworkProfile('testnet')
const api = await connectFlopApi(profile.rpc, undefined, { expectedGenesisHash: profile.expectedGenesisHash })
const stateOf = (j) => {
  if (!j) return 'none'
  const s = j.state
  if (typeof s === 'string') return s
  if (s && typeof s === 'object') return Object.keys(s)[0]
  return 'unknown'
}
const open = []
const other = []
for (const id of ids) {
  try {
    const raw = await api.query.computeChannel.channels(id)
    const j = raw.isSome ? raw.unwrap().toJSON() : null
    const s = stateOf(j)
    if (s === 'open') open.push(id)
    else if (s === 'pendingAck' || s === 'settling') other.push(id)
  } catch (e) {}
}
console.error(JSON.stringify({ checked: ids.length, open: open.length, pendingSettling: other.length }))
console.log(open.join('\n'))
try { await api.disconnect() } catch (e) {}
process.exit(0)
