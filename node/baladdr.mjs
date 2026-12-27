#!/usr/bin/env node
// node/baladdr.mjs — free balance (FLOP) for an SS58 address, one JSON line.
// dash.py calls this instead of shelling out to the flop CLI (which can hang a minute on a bad RPC).
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'
process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '20000'
const addr = process.argv[2]
if (!addr) { console.log(JSON.stringify({ ok: false, error: 'address required' })); process.exit(1) }
const profile = getFlopNetworkProfile('testnet')
let api
try {
  api = await connectFlopApi(profile.rpc, undefined, { expectedGenesisHash: profile.expectedGenesisHash })
  const acct = await api.query.system.account(addr)
  const free = BigInt(acct.data.free.toString())
  console.log(JSON.stringify({ ok: true, freeFlop: Number(free) / 1e18 }))
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 120) }))
  process.exitCode = 1
} finally {
  try { await api?.disconnect() } catch {}
}
process.exit(process.exitCode || 0)
