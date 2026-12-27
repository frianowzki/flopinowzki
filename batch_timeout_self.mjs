#!/usr/bin/env node
// Batch-timeout every expired Open channel of this wallet in a few transactions.
// One `computeChannel.batchTimeout` call covers up to maxCleanupBatch (32) ids, so the
// sweep needs ~10 txs instead of 315 — the only way through a congested pool.
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'
import { readFileSync } from 'node:fs'

process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '60000'
const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const DRY = args.includes('--dry-run')
const CHUNK = Number(flag('chunk','32'))||32
const WAIT_MS = Number(flag('wait-ms','180000'))||180000
const TIP_FLOP = Number(flag('tip-flop', process.env.RECLAIM_TIP_FLOP || '1')) || 0
const KEYSTORE = flag('keystore', '/data/workspace/flop/wallet.json')
const EXPLORER = 'https://testnet.flopscan.io/api/compute-channels'
const out = (o) => console.log(JSON.stringify(o))
const stateOf = (j) => { const s = j?.state; return typeof s === 'string' ? s : (s && typeof s === 'object' ? Object.keys(s)[0] : 'unknown') }

async function explorerAll(status) {
  const rows = []
  for (let offset = 0, page = 0; page < 40; page++) {
    let got = null
    for (let i = 0; i < 5 && !got; i++) {
      try {
        const r = await fetch(`${EXPLORER}?agent=${encodeURIComponent(AGENT)}&status=${status}&limit=100&offset=${offset}`, { headers: { 'user-agent': 'flop-batch-timeout' } })
        if (!r.ok) throw new Error('explorer ' + r.status)
        got = await r.json()
      } catch (e) { await new Promise((r) => setTimeout(r, 2000 * (i + 1))) }
    }
    if (!got) throw new Error('explorer blind on ' + status)
    const batch = got.data || []
    rows.push(...batch.map((c) => c.channelId))
    if (!(got.pagination || {}).hasMore || !batch.length) break
    offset += batch.length
  }
  return rows
}

await cryptoWaitReady()
const prof = getFlopNetworkProfile('testnet')
const api = await connectFlopApi(prof.rpc, undefined, { expectedGenesisHash: prof.expectedGenesisHash })
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
const acc = kr.addFromJson(JSON.parse(readFileSync(KEYSTORE, 'utf8')))
const AGENT = acc.address
if (!DRY) acc.decodePkcs8(process.env.FLOP_KEY_PASSWORD)

const open = await explorerAll('open')
const head = (await api.rpc.chain.getHeader()).number.toNumber()
const due = []
for (let i = 0; i < open.length; i += 32) {
  const chunk = open.slice(i, i + 32)
  const res = await Promise.all(chunk.map(async (id) => {
    try {
      const raw = await api.query.computeChannel.channels(id)
      const j = raw?.toJSON?.()
      if (!j) return null
      const st = stateOf(j)
      const openedAt = Number(j.openedAt ?? 0)
      const maxDuration = Number((j.sla && j.sla.maxDuration) ?? j.maxDuration ?? 0)
      const left = openedAt + maxDuration - head
      return { id, st, left, esc: Number(BigInt(j.escrow ?? 0) / 10n ** 12n) / 1e6 }
    } catch { return null }
  }))
  for (const r of res) if (r && r.st === 'open' && r.left < 0 && r.esc > 0) due.push(r)  // sniper escrow can be 1.1; those still count toward the active cap
}
due.sort((a, b) => a.left - b.left)
const totalEsc = due.reduce((s, x) => s + x.esc, 0)
out({ head, openChannels: open.length, due: due.length, dueEscrowFlop: Number(totalEsc.toFixed(2)) })
if (DRY || !due.length) { await api.disconnect(); process.exit(0) }

let maxBatch = CHUNK
try { maxBatch = Math.min(CHUNK, Number(api.consts.computeChannel.maxCleanupBatch.toString()) || 32) } catch {}
const ids = due.map((d) => d.id)
let nonce = Number((await api.rpc.system.accountNextIndex(AGENT)).toString())
const pend = (await api.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer) === AGENT)
if (pend.length) nonce = Math.max(nonce, ...pend.map((p) => Number(p.nonce) + 1))
const tip = TIP_FLOP > 0 ? BigInt(Math.round(TIP_FLOP * 1e6)) * 10n ** 12n : 0n
let okCount = 0
for (let i = 0; i < ids.length; i += maxBatch) {
  const chunk = ids.slice(i, i + maxBatch)
  const tx = api.tx.computeChannel.batchTimeout(chunk)
  const r = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: 'WAIT_TIMEOUT' }), WAIT_MS)
    tx.signAndSend(acc, { nonce, era: 0, ...(tip > 0n ? { tip } : {}) }, ({ status, dispatchError, txHash }) => {
      if (dispatchError) {
        clearTimeout(timer)
        let msg = dispatchError.toString()
        if (dispatchError.isModule) { const d = api.registry.findMetaError(dispatchError.asModule); msg = `${d.section}.${d.name}` }
        resolve({ code: 'DISPATCH_ERROR', message: msg, txHash: txHash.toHex() })
      } else if (status.isInBlock) {
        clearTimeout(timer)
        resolve({ ok: true, txHash: txHash.toHex(), block: status.asInBlock.toHex() })
      }
    }).catch((e) => { clearTimeout(timer); resolve({ code: 'TX_FAILED', message: String(e?.message || e).slice(0, 200) }) })
  })
  out({ batch: chunk.length, nonce, tipFlop: TIP_FLOP, ...r })
  if (r.ok) { okCount += chunk.length; nonce += 1 } else if (r.code === 'WAIT_TIMEOUT') { nonce += 1 } else { break }
}
out({ done: true, okChannels: okCount, attempted: ids.length })
await api.disconnect()
