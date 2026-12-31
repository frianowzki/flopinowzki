#!/usr/bin/env node
// batch_force.mjs — drain expired Open channels using utility.forceBatch([computeChannel.timeout(cid), ...]).
// Why: block producers on this chain fill blocks with utility.forceBatch from other bots; our plain
// timeout/batchTimeout txs sit at max priority and wait in FIFO. Packing the timeouts into the same
// extrinsic type as the winners gives one nonce for many channel timeouts.
//   node batch_force.mjs --keystore KS --chunk 20 --tip-flop 0.5 [--agent ADDR] [--wait-ms 25000] [--dry-run]
import { ApiPromise, WsProvider } from '@polkadot/api'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { readFileSync, existsSync } from 'node:fs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const DRY = args.includes('--dry-run')
const KS = flag('keystore', '/data/workspace/flop/wallet.json')
const PASSFILE = flag('passfile', '')
const _chunkRaw = Number(flag('chunk', '20'))
const CHUNK = Number.isInteger(_chunkRaw) && _chunkRaw >= 1 ? Math.min(32, _chunkRaw) : 20   // A3-H7: validated 1..32
const _waitRaw = Number(flag('wait-ms', '25000'))
const WAIT_MS = Number.isFinite(_waitRaw) && _waitRaw >= 1000 ? Math.min(300000, _waitRaw) : 25000
const _tipRaw = Number(flag('tip-flop', '0.15'))
// drain cap 0.5 FLOP (documented exception: a forceBatch tx covers up to 32 timeouts)
const _capRaw = Number(process.env.DRAIN_TIP_CAP || 1.5)
const TIP_CAP = Number.isFinite(_capRaw) ? Math.min(1.5, Math.max(0.05, _capRaw)) : 1.5
const TIP_FLOP = Math.min(TIP_CAP, Math.max(0, Number.isFinite(_tipRaw) ? _tipRaw : 0.15))
const RPC = flag('rpc', process.env.FLOP_RPC || 'wss://testnet.flop.network')
const EXPLORER = 'https://testnet.flopscan.io/api/compute-channels'
const out = (o) => console.log(JSON.stringify(o))
const stateOf = (j) => { const s = j?.state; return typeof s === 'string' ? s : (s && typeof s === 'object' ? Object.keys(s)[0] : 'unknown') }

await cryptoWaitReady()
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
const acc = kr.addFromJson(JSON.parse(readFileSync(KS, 'utf8')))
const AGENT = flag('agent', acc.address)
if (existsSync(`/tmp/flop-openlock-${AGENT}`)) { console.log(JSON.stringify({ skipped: true, code: 'OPEN_LOCK' })); process.exit(13) }   // 13 = OPEN_LOCK (distinct from other exits)
if (!DRY) {
  // A3-H11: prefer a passfile over the password in the process environment
  const _pw = PASSFILE ? readFileSync(PASSFILE, 'utf8').trim() : process.env.FLOP_KEY_PASSWORD
  acc.decodePkcs8(_pw)
}

const api = await ApiPromise.create({ provider: new WsProvider(RPC), noInitWarn: true })

async function explorerOpen(agent) {
  const rows = []
  for (let off = 0, page = 0; page < 40; page++) {
    let got = null
    for (let i = 0; i < 5 && !got; i++) {
      try {
        const r = await fetch(`${EXPLORER}?agent=${encodeURIComponent(agent)}&status=open&limit=100&offset=${off}`, { headers: { 'user-agent': 'flop-batchforce/1.0' } })
        if (!r.ok) throw new Error('explorer ' + r.status)
        got = await r.json()
      } catch { await new Promise((r) => setTimeout(r, 2000 * (i + 1))) }
    }
    if (!got) break
    const batch = got.data || []
    rows.push(...batch.map((c) => c.channelId))
    if (!(got.pagination || {}).hasMore || !batch.length) break
    off += batch.length
  }
  return rows
}

const open = await explorerOpen(AGENT)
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
      return { id, st, left }
    } catch { return null }
  }))
  for (const r of res) if (r && r.st === 'open' && r.left < 0) due.push(r)
}
// A3-M5: also drain channels recorded as orphans (open without a session)
try {
  const _orph = JSON.parse(readFileSync('/data/workspace/flop/state/orphan-channels.json', 'utf8'))
  const known = new Set(due.map((d) => String(d.id)))
  for (const o of (Array.isArray(_orph) ? _orph : [])) {
    const id = o && (o.channelId || o.id)
    if (!id || known.has(String(id))) continue
    try {
      const raw = await api.query.computeChannel.channels(id)
      const j = raw?.toJSON?.()
      if (!j || stateOf(j) !== 'open') continue
      const openedAt = Number(j.openedAt ?? 0)
      const maxDuration = Number((j.sla && j.sla.maxDuration) ?? j.maxDuration ?? 0)
      const left = openedAt + maxDuration - head
      if (left < 0) { due.push({ id: String(id), st: 'open', left }); known.add(String(id)) }
    } catch {}
  }
} catch {}
due.sort((a, b) => a.left - b.left)
out({ head, open: open.length, due: due.length, mode: 'forceBatch', chunk: CHUNK, tipFlop: TIP_FLOP, agent: AGENT })
if (DRY || !due.length) { await api.disconnect(); process.exit(0) }

let maxBatch = CHUNK
try { const m = Number(api.consts.computeChannel.maxCleanupBatch?.toString?.() || 0); if (m > 0) maxBatch = Math.min(CHUNK, m) } catch {}
const ids = due.map((d) => d.id)
const ERA_TX = Number(process.env.FLOP_ERA_TX || 32)
if (![32, 64, 128, 256, 512].includes(ERA_TX)) { out({ skipped: true, code: 'BAD_ERA', era: ERA_TX }); process.exit(3) }   // 64..512 blocks: a tx that waits in a busy pool needs to stay valid longer
const chainN = (await api.query.system.account(acc.address)).nonce.toNumber()
let nonce = Number((await api.rpc.system.accountNextIndex(acc.address)).toString())
// pendingExtrinsics() exceeds the RPC max response size when the pool is large: use nextIndex instead
const ownPending = Math.max(0, nonce - chainN)
// H-3: accountNextIndex only counts a contiguous nonce prefix — a tx sitting in a nonce gap
// (chainN+5 while chainN is free) is invisible to it. Ask the pool directly before assuming empty.
let gapPending = 0
if (ownPending === 0) {
  try {
    const pe = await Promise.race([
      api.rpc.author.pendingExtrinsics(),
      new Promise((_, rj) => setTimeout(() => rj(new Error('timeout')), 8000)),
    ])
    for (const t of (pe || [])) {
      const sg = String((t.signer && t.signer.toString && t.signer.toString()) || t.signer || '')
      if (sg === String(acc.address)) gapPending++
    }
  } catch (e) { console.error('pendingExtrinsics check unavailable: ' + String((e && e.message) || e).slice(0, 60)) }
}
if (ownPending > 0 || gapPending > 0 || nonce > chainN) {
  out({ skipped: true, code: 'PENDING', pending: ownPending + gapPending, gapPending, chainN, next: nonce }); process.exit(3)
}
const tip = BigInt(Math.round(TIP_FLOP * 1e6)) * 10n ** 12n

let ok = 0
let exitCode = 3
for (let i = 0; i < ids.length; i += maxBatch) {
  const chunk = ids.slice(i, i + maxBatch)
  const calls = chunk.map((id) => api.tx.computeChannel.timeout(id))
  const tx = api.tx.utility.forceBatch(calls)
  const r = await new Promise((resolve) => {
    let lastHash = null
    const t = setTimeout(() => resolve({ code: 'WAIT_TIMEOUT', txHash: lastHash }), WAIT_MS)
    tx.signAndSend(acc, { nonce, era: ERA_TX, tip }, ({ status, dispatchError, txHash, events }) => {
      if (txHash && !lastHash) lastHash = txHash.toHex()
      if (dispatchError) { clearTimeout(t); resolve({ code: 'DISPATCH_ERROR', message: dispatchError.toString().slice(0, 120), txHash: lastHash }) }
      else if (status.isInBlock) {
        clearTimeout(t)
        let evs = []
        let itemFailed = 0
        let extrinsicFailed = false
        try {
          for (const e of (events || [])) {
            const sec = e.event.section, met = e.event.method
            if (sec === 'system' && met === 'ExtrinsicFailed') extrinsicFailed = true
            if (sec === 'utility' && met === 'ItemFailed') {
              itemFailed++          // A3-H7/L3: count ALL ItemFailed events, not only the first 12
              if (evs.length < 12) { try { evs.push('ItemFailed:' + JSON.stringify(e.event.data.toJSON()).slice(0, 110)) } catch { evs.push('ItemFailed') } }
              continue
            }
            const sName = sec + '.' + met
            if (/ItemCompleted|ExtrinsicFailed|ExtrinsicSuccess|Timeout/.test(met) && evs.length < 12) evs.push(sName)
          }
        } catch (e) { evs = ['ev-err:' + String(e.message || e).slice(0, 60)] }
        // A3-H13: a rejected extrinsic is not success — count every item as failed
        resolve({ ok: !extrinsicFailed, block: status.asInBlock.toHex().slice(0, 14), txHash: lastHash, itemFailed: extrinsicFailed ? chunk.length : itemFailed, events: evs })
      }
    }).catch((e) => { clearTimeout(t); resolve({ code: 'TX_FAILED', message: String(e?.message || e).slice(0, 160) }) })
  })
  out({ batch: chunk.length, nonce, ...r })
  if (r.ok) {
    ok += chunk.length - (r.itemFailed || 0)   // A3-H7: failed items are not counted as drained
    exitCode = (r.itemFailed || 0) > 0 ? 4 : 0
  }
  break  // one tx per invocation: never append a second nonce behind a pending waiver
}
out({ done: true, okChannels: ok, attempted: ids.length })
await api.disconnect()
process.exit(exitCode)   // A3-H7: non-zero when the timeout tx did not land cleanly
