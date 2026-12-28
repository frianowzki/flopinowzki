#!/usr/bin/env node
/** txpool.mjs — live tx-pool / chain gauges writer: /data/workspace/flop/state/txpool.json */
import { writeFileSync, renameSync } from 'node:fs'
import { ApiPromise, WsProvider } from '@polkadot/api'

const OUT = '/data/workspace/flop/state/txpool.json'
const RPC = process.env.FLOP_RPC_WS || 'wss://testnet.flop.network'
const CAP = 8192

let api = null

async function connect() {
  api = await ApiPromise.create({ provider: new WsProvider(RPC) })
}

async function tick() {
  try {
    if (!api) await connect()
    const [pend, head, mult, total] = await Promise.all([
      api.rpc.author.pendingExtrinsics(),
      api.rpc.chain.getHeader(),
      api.query.transactionPayment.nextFeeMultiplier(),
      api.rpc.system.chain().catch(() => null),
    ])
    const sections = {}
    for (const tx of pend) {
      const s = tx.method.section || '?'
      sections[s] = (sections[s] || 0) + 1
    }
    const out = {
      t: Date.now(),
      pending: pend.length,
      cap: CAP,
      block: head.number.toNumber(),
      mult: Number(mult.toString()) / 1e18,
      sections,
    }
    writeFileSync(OUT + '.tmp', JSON.stringify(out))
    renameSync(OUT + '.tmp', OUT)
  } catch (e) {
    try { if (api) await api.disconnect() } catch {}
    api = null
  }
}

await tick()
setInterval(tick, 20000)
