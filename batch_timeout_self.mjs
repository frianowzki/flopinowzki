#!/usr/bin/env node
// Batch-timeout every expired Open channel of this wallet in a few transactions.
// One `computeChannel.batchTimeout` call covers up to maxCleanupBatch (32) ids, so the
// sweep needs ~10 txs instead of 315 — the only way through a congested pool.
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'
import { readFileSync, existsSync } from 'node:fs'

process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '60000'
const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const DRY = args.includes('--dry-run')
const CHUNK = Number(flag('chunk','32'))||32
const WAIT_MS = Number(flag('wait-ms','180000'))||180000
const TIP_FLOP = Number(flag('tip-flop', process.env.RECLAIM_TIP_FLOP || '0.15')) || 0
// Tip cap: 20 FLOP = 2e19 planck, above u64::MAX (1.8446744e19), so pool priority saturates and
// the tx can no longer be replaced (1014 max vs max). Stay in the range that landed before the stall.
const TIP_CAP_FLOP = Math.min(0.5, Math.max(0, Number(process.env.FLOP_DRAIN_TIP_CAP_FLOP || '0.15')) || 0.15)   // TC-M6: hard ceiling on the env cap
// Mortal era only. era: 0 (immortal) never expires, so a stuck immortal tx stays in the pool forever.
const ERA_PERIOD = Number(flag('era', process.env.FLOP_DRAIN_ERA || '64'))
const MODE = flag('mode', process.env.FLOP_DRAIN_MODE || 'single') // single = computeChannel.timeout, batch = batchTimeout
const MAX_TX = Number(flag('max-tx', process.env.FLOP_DRAIN_MAX_TX || '1')) || 1
const STATE_DIR = process.env.FLOP_STATE || '/data/workspace/flop/state'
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
if (!DRY) acc.decodePkcs8(process.env.FLOP_KEY_PASSWORD || readFileSync(flag('passfile', process.env.FLOP_PASSFILE || ''), 'utf8').trim())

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
// Never append behind a queue and never reuse a nonce that is already pending.
// accountNextIndex includes this node's pool, and the public RPC is load-balanced across
// backends whose pools differ, so also refuse when the chain nonce has not passed the last
// nonce this script submitted (recorded locally).
const chainNonce = (await api.query.system.account(AGENT)).nonce.toNumber()
const nextIdx = Number((await api.rpc.system.accountNextIndex(AGENT)).toString())
const pend = (await api.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer) === AGENT)
const stateFile = `${STATE_DIR}/drain_nonce_${AGENT}.json`
let lastSubmitted = null
try { lastSubmitted = JSON.parse(readFileSync(stateFile, 'utf8')).nonce } catch {}
// The public endpoint load-balances across nodes with different pools, so sample several
// fresh connections and treat the wallet as blocked if ANY sample shows a pending tx.
let pendingAnywhere = pend.length
let samples = 1
try {
  const { WsProvider, ApiPromise } = await import('@polkadot/api')
  for (let k = 0; k < 6; k++) {
    let extra = null
    try {
      extra = await ApiPromise.create({ provider: new WsProvider('wss://testnet.flop.network'), noInitWarn: true })
      const ps = (await extra.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer) === AGENT)
      const nx = Number((await extra.rpc.system.accountNextIndex(AGENT)).toString())
      pendingAnywhere = Math.max(pendingAnywhere, ps.length, nx > chainNonce ? 1 : 0)
      samples++
    } catch {}
    finally { try { await extra?.disconnect() } catch {} }
  }
} catch {}
const pendingHere = pendingAnywhere > 0 || nextIdx > chainNonce
const lastStillOpen = lastSubmitted != null && chainNonce <= Number(lastSubmitted) && pendingHere
if (existsSync(`/tmp/flop-openlock-${AGENT}`)) { out({ skipped: true, code: 'OPEN_LOCK', why: 'session_offer holds the wallet open lock' }); await api.disconnect(); process.exit(3) }
if (pendingHere || lastStillOpen) {
  out({ skipped: true, code: 'PENDING_STUCK', chainNonce, nextIdx, pendingHere: pend.length, pendingAnywhere, samples, lastSubmitted })
  await api.disconnect()
  process.exit(3)
}
if (!Number.isInteger(ERA_PERIOD) || ![4, 8, 16, 32, 64, 128].includes(ERA_PERIOD)) {   // TC-M6: mortal power-of-two era only
  out({ skipped: true, code: 'BAD_ERA', era: ERA_PERIOD })
  await api.disconnect()
  process.exit(2)
}
const tipFlop = Math.min(0.5, Math.max(0, TIP_FLOP), TIP_CAP_FLOP)
const tip = tipFlop > 0 ? BigInt(Math.round(tipFlop * 1e6)) * 10n ** 12n : 0n
const nonce = chainNonce
let okCount = 0
const step = MODE === 'batch' ? maxBatch : 1
const limit = Math.min(ids.length, step * MAX_TX)
for (let i = 0; i < limit; i += step) {
  const chunk = ids.slice(i, i + step)
  const tx = MODE === 'batch' ? api.tx.computeChannel.batchTimeout(chunk) : api.tx.computeChannel.timeout(chunk[0])
  const r = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: 'WAIT_TIMEOUT' }), WAIT_MS)
    tx.signAndSend(acc, { nonce, era: ERA_PERIOD, ...(tip > 0n ? { tip } : {}) }, ({ status, dispatchError, txHash }) => {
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
  out({ batch: chunk.length, nonce, tipFlop, era: ERA_PERIOD, mode: MODE, ...r })
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(stateFile, JSON.stringify({ nonce, at: Date.now(), hash: r.txHash || null, result: r.ok ? 'included' : r.code }))
  } catch {}
  // One nonce at a time. If it was not included, stop: do not submit the next nonce behind it,
  // and do not resubmit the same nonce on the next tick while the chain nonce has not passed it.
  if (r.ok) okCount += chunk.length
  break
}
out({ done: true, okChannels: okCount, attempted: ids.length })
await api.disconnect()
