#!/usr/bin/env node
// livesnap.mjs — live per-miner snapshot cap (GFLOP/s) straight from chain storage.
// usage: node livesnap.mjs <miner1> <miner2> ...   ->  {"<miner>": 610303, ...}
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'
process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '15000'
const profile = getFlopNetworkProfile('testnet')
const miners = process.argv.slice(2).filter(Boolean)
let api
try {
  api = await connectFlopApi('https://testnet.flop.network', undefined, { expectedGenesisHash: profile.expectedGenesisHash })
  const out = {}
  for (const m of miners) {
    try {
      const raw = await api.query.hwCalibration.benchmarkBurstCaps(m)
      const j = raw && raw.toJSON ? raw.toJSON() : raw
      const cap = Number((j && j.capGflopsPerSec) || 0)
      out[m] = cap
    } catch (e) {
      out[m] = null
    }
  }
  console.log(JSON.stringify(out))
} catch (e) {
  console.log(JSON.stringify({ error: String(e?.message || e).slice(0, 120) }))
} finally {
  try { await api?.disconnect() } catch {}
}
process.exit(0)
