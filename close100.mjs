#!/usr/bin/env node
// Close N stale open channels of the configured wallet via computeChannel.timeout.
// Stale = past its maxDuration (the chain refuses a premature timeout with SessionNotExpired and we skip).
import { readFileSync } from 'node:fs'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { connectFlopApi, getFlopNetworkProfile, signAndSend as sdkSignAndSend } from '@flop-labs/sdk'

process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '60000'
const KEYSTORE = process.env.CLOSE_KEYSTORE || '/data/workspace/flop/wallet.json'
const LIMIT = Number(process.argv[2] || 100)
const EXPLORER = 'https://testnet.flopscan.io/api/compute-channels'
const AGENT = process.env.CLOSE_AGENT || ''

const log = (m) => console.log(`[close100 ${new Date().toISOString().slice(11, 19)}] ${m}`)

async function getJson(u) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': 'flop-close100' }, signal: AbortSignal.timeout(25000) })
      if (!r.ok) throw new Error('http ' + r.status)
      return await r.json()
    } catch (e) { await new Promise((res) => setTimeout(res, 1200 * (i + 1))) }
  }
  throw new Error('explorer unavailable')
}

async function fetchOpen(agent) {
  const seen = new Map()
  for (let off = 0; off < 1200; off += 100) {
    const j = await getJson(`${EXPLORER}?agent=${encodeURIComponent(agent)}&status=open&limit=100&offset=${off}`)
    const rows = j.data || []
    // empty agent= makes the explorer list every agent's channels; keep only this wallet
    for (const r of rows) if (r.channelId && (!r.agent || r.agent === agent) && !seen.has(r.channelId)) seen.set(r.channelId, r)
    if (rows.length < 100) break
  }
  return [...seen.values()].sort((a, b) => (a.openedAt || 0) - (b.openedAt || 0))
}

async function connectRetry() {
  const profile = getFlopNetworkProfile('testnet')
  for (let i = 0; i < 8; i++) {
    try { return await connectFlopApi(profile.rpc, undefined, { expectedGenesisHash: profile.expectedGenesisHash }) }
    catch (e) { log(`connect retry ${i + 1}/8: ${String(e.message || e).slice(0, 90)}`); await new Promise((r) => setTimeout(r, 1500 + i * 800)) }
  }
  throw new Error('rpc unreachable')
}

function sendTx(api, account, id) {
  const tx = api.tx.computeChannel.timeout(id)
  return new Promise((resolve) => {
    let settled = false
    let unsub = null
    const timer = setTimeout(() => finish({ code: 'WAIT_TIMEOUT' }), 45000)
    const finish = (v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (typeof unsub === 'function') { try { unsub() } catch {} }
      resolve(v)
    }
    const send = sdkSignAndSend(tx, account, ({ status, dispatchError, txHash }) => {
      if (dispatchError) {
        let msg = dispatchError.toString()
        if (dispatchError.isModule) {
          const d = api.registry.findMetaError(dispatchError.asModule)
          msg = `${d.section}.${d.name}`
        }
        finish({ ok: false, code: msg, txHash: txHash?.toHex?.() })
      } else if (status.isInBlock || status.isFinalized) {
        finish({ ok: true, txHash: txHash?.toHex?.() })
      } else if (status.isInvalid || status.isDropped || status.isUsurped || status.isFinalityTimeout) {
        finish({ ok: false, code: 'TX_REJECTED_' + status.type })
      }
    })
    if (send && typeof send.then === 'function') {
      send.then((u) => { if (typeof u !== 'function') return; if (settled) { try { u() } catch {} } else unsub = u })
        .catch((err) => finish({ ok: false, code: 'TX_FAILED', message: String(err?.message || err).slice(0, 160) }))
    }
  })
}

async function main() {
  await cryptoWaitReady()
  const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
  const account = keyring.addFromJson(JSON.parse(readFileSync(KEYSTORE, 'utf8')))
  const own = account.address
  if (AGENT && AGENT !== own) throw new Error(`CLOSE_AGENT ${AGENT} is not the keystore address ${own}`)
  const rows = await fetchOpen(own)
  log(`open channels found: ${rows.length}; trying oldest ${Math.min(LIMIT, rows.length)}`)
  let api = await connectRetry()
  account.decodePkcs8(process.env.FLOP_KEY_PASSWORD)

  let closed = 0, tried = 0, skipped = 0, failed = 0
  for (const r of rows) {
    if (closed >= LIMIT) break
    tried++
    try {
      const raw = await api.query.computeChannel.channels(r.channelId)
      const j = raw?.toJSON?.()
      if (!j) { skipped++; continue }
      if (j.agent && String(j.agent) !== own) { skipped++; continue }
      const state = typeof j.state === 'string' ? j.state : Object.keys(j.state || {})[0] || 'unknown'
      if (state.toLowerCase() !== 'open') { skipped++; continue }
      const head = (await api.rpc.chain.getHeader()).number.toNumber()
      const openedAt = Number(j.openedAt ?? 0)
      const maxDuration = Number(j.sla?.maxDuration ?? j.maxDuration ?? 0)
      if (openedAt && maxDuration && head < openedAt + maxDuration) { skipped++; continue }
      const res = await sendTx(api, account, r.channelId)
      if (res.ok) {
        closed++
        log(`closed ${closed}/${LIMIT} ${r.channelId.slice(0, 14)}… tx=${String(res.txHash).slice(0, 14)}… ${(j.escrow ? Number(BigInt(j.escrow) / 10n ** 14n) / 10000 : '?')} FLOP`)
      } else if (/SessionNotExpired/.test(String(res.code))) { skipped++ }
      else {
        failed++
        log(`fail ${r.channelId.slice(0, 14)}… ${res.code} ${res.message || ''}`)
      }
    } catch (e) {
      log(`err ${r.channelId.slice(0, 14)}: ${String(e?.message || e).slice(0, 100)} — reconnecting`)
      try { api = await connectRetry() } catch (e2) { log('reconnect failed: ' + String(e2.message).slice(0, 80)) }
    }
  }
  log(`DONE closed=${closed} tried=${tried} skipped=${skipped} failed=${failed}`)
  try { await api.disconnect() } catch {}
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
