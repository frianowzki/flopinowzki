#!/usr/bin/env node
// batch_finalize.mjs — finalize due settling channels via utility.forceBatch([computeChannel.finalize(cid), ...]).
// A settling channel is finalizable after its challenge window (challengeEnd block). We only pick
// channels whose challengeEnd <= current head, put them in ONE forceBatch tx (small chunk) and tip it.
//   node batch_finalize.mjs --keystore KS --passfile PF --chunk 8 --tip-flop 1.0 [--dry-run] [--agent ADDR]
import { ApiPromise, WsProvider } from '@polkadot/api'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { readFileSync, existsSync } from 'node:fs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const DRY = args.includes('--dry-run')
const KS = flag('keystore', '/data/workspace/flop/wallet.json')
const PASSFILE = flag('passfile', '')
const CHUNK = Math.min(32, Math.max(1, Number(flag('chunk', '8')) || 8))
const WAIT_MS = Math.min(300000, Math.max(1000, Number(flag('wait-ms', '120000')) || 120000))
const TIP_FLOP = Math.max(0, Number(flag('tip-flop', '1.0')) || 0)
const RPC = flag('rpc', process.env.FLOP_RPC || 'wss://testnet.flop.network')
const EXPLORER = 'https://testnet.flopscan.io/api/compute-channels'
const out = (o) => console.log(JSON.stringify(o))

await cryptoWaitReady()
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
const acc = kr.addFromJson(JSON.parse(readFileSync(KS, 'utf8')))
const AGENT = flag('agent', acc.address)
if (!DRY) {
  const pw = PASSFILE ? readFileSync(PASSFILE, 'utf8').trim() : process.env.FLOP_KEY_PASSWORD
  acc.decodePkcs8(pw)
}

const api = await ApiPromise.create({ provider: new WsProvider(RPC), noInitWarn: true })
const head = (await api.rpc.chain.getHeader()).number.toNumber()

async function expl(status) {
  const rows = []
  for (let off = 0, page = 0; page < 40; page++) {
    let got = null
    for (let i = 0; i < 5 && !got; i++) {
      try {
        const r = await fetch(`${EXPLORER}?agent=${encodeURIComponent(AGENT)}&status=${status}&limit=100&offset=${off}`, { headers: { 'user-agent': 'flop-batchfinalize/1.0' } })
        if (!r.ok) throw new Error('explorer ' + r.status)
        got = await r.json()
      } catch { await new Promise((res) => setTimeout(res, 2000 * (i + 1))) }
    }
    if (!got) break
    const batch = got.data || []
    rows.push(...batch)
    if (!(got.pagination || {}).hasMore || !batch.length) break
    off += batch.length
  }
  return rows
}

const settling = await expl('settling')
const due = []
for (const c of settling) {
  // authoritative check on-chain: state.settling.challengeEnd <= head (explorer can be stale)
  try {
    const raw = await api.query.computeChannel.channels(c.channelId)
    const j = raw?.toJSON?.()
    const st = j && j.state ? Object.keys(j.state)[0] : ''
    if (st !== 'settling') continue
    const ce = Number((j.state.settling && j.state.settling.challengeEnd) || 0)
    if (ce > 0 && ce <= head) due.push({ id: c.channelId, challengeEnd: ce, escrowFlop: Number(BigInt(j.escrow || 0) / 10n ** 12n) / 1e6 })
  } catch {}
}
due.sort((a, b) => a.challengeEnd - b.challengeEnd)
out({ head, settling: settling.length, due: due.length, tipFlop: TIP_FLOP, agent: AGENT })
if (DRY || !due.length) { await api.disconnect(); process.exit(0) }

const ids = due.map((d) => d.id)
const ERA_TX = 32
const chainN = (await api.query.system.account(acc.address)).nonce.toNumber()
let nonce = Number((await api.rpc.system.accountNextIndex(acc.address)).toString())
if (nonce > chainN) { out({ skipped: true, code: 'PENDING', chainN, next: nonce }); await api.disconnect(); process.exit(3) }

const tip = BigInt(Math.round(TIP_FLOP * 1e6)) * 10n ** 12n
let ok = 0
for (let i = 0; i < ids.length; i += CHUNK) {
  const chunk = ids.slice(i, i + CHUNK)
  const calls = chunk.map((id) => api.tx.computeChannel.finalize(id))
  const tx = api.tx.utility.forceBatch(calls)
  const r = await new Promise((resolve) => {
    let lastHash = null
    const t = setTimeout(() => resolve({ code: 'WAIT_TIMEOUT', txHash: lastHash }), WAIT_MS)
    tx.signAndSend(acc, { nonce, era: ERA_TX, tip }, ({ status, dispatchError, txHash, events }) => {
      if (txHash && !lastHash) lastHash = txHash.toHex()
      if (dispatchError) { clearTimeout(t); resolve({ code: 'DISPATCH_ERROR', message: dispatchError.toString().slice(0, 160), txHash: lastHash }) }
      else if (status.isInBlock) {
        clearTimeout(t)
        let itemFailed = 0
        const evs = []
        try {
          for (const e of (events || [])) {
            const sec = e.event.section, met = e.event.method
            if (sec === 'utility' && met === 'ItemFailed') { itemFailed++; if (evs.length < 6) evs.push('ItemFailed') }
          }
        } catch {}
        resolve({ ok: true, block: status.asInBlock.toHex().slice(0, 14), txHash: lastHash, itemFailed, evs })
      }
    }).catch((e) => { clearTimeout(t); resolve({ code: 'TX_FAILED', message: String(e?.message || e).slice(0, 160) }) })
  })
  out({ batch: chunk.length, nonce, ...r })
  if (r.ok) { ok += chunk.length - (r.itemFailed || 0); nonce++ }
  else break
}
out({ done: true, okChannels: ok, attempted: ids.length })
await api.disconnect()
process.exit(ok > 0 ? 0 : 3)
