#!/usr/bin/env node
/**
 * flop_farmOS — autonomous FLOP Testnet wallet automation
 * Author & maintainer: @frianowzki
 *
 * CREDIT NOTICE (do not remove):
 * This file is part of flop_farmOS by @frianowzki.
 * Copying, modifying or redistributing is allowed only with this header intact
 * and clear attribution to @frianowzki. Removing this notice is not permitted.
 */
// scan.mjs — probe EVERY endpoint in the directories and list the ones that are ready right now.
//
//   node scan.mjs --config config.json                 (full scan, 24 in parallel)
//   node scan.mjs --config config.json --concurrency 40
//   node scan.mjs --config config.json --model qwen/qwen3-14b
//   node scan.mjs --config config.json --json > ready.json
//
// "ready" = /session/info-proof answers with the testnet genesis, ready:true and the model slug
// it advertises, AND /session/offer returns 200 (a free slot). Anything less is not usable.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { loadConfig, proxiedFetch, stamp } from './common.mjs'
import { verifyInfoProof } from './proof.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const AS_JSON = args.includes('--json')
const rawConc = Number(flag('concurrency', '24'))
const CONC = Number.isFinite(rawConc) && rawConc > 0 ? Math.floor(rawConc) : 24
const ONLY = flag('model', '')
const cfg = loadConfig(flag('config', 'config.json'))
// scanning is useful before a wallet exists: fall back to a proxy-less stub
const w = (cfg.scanWallets || cfg.wallets || [])[0] || { name: 'scan' }

const DIRS = cfg.directories || [
  'https://flopmesh.com/api/miners',
  'https://flop.tensormesh.app/api/miners',
  'https://live.138-201-203-184.sslip.io/api/miners',
  'https://hayesfloptribe.com/api/miners',
  'https://m1.flop.outcrop.vc/api/miners',
]

const cat = new Map()
for (const url of DIRS) {
  try {
    // a directory that answers 5xx must be retried: the playbook documents 503 bursts
    let d = null
    for (let attempt = 0; attempt < 3 && d === null; attempt++) {
      try {
        const r = await proxiedFetch(w, url, { headers: { 'user-agent': 'flop-scan/1' }, timeoutMs: 25000 })
        if (r.ok) d = await r.json()
      } catch { /* retry */ }
      if (d === null) await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)))
    }
    if (d === null) { if (process.env.FLOP_DEBUG) console.error(`${url}: unavailable`); continue }
    const rows0 = d
    const rows = Array.isArray(rows0) ? rows0 : (rows0.data || [])
    let n = 0
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue      // one null row used to drop the rest of the file
      const ep = (row.endpoint || row.endpointAdUrl || '').replace(/\/$/, '')
      const model = row.model || row.modelId
      if (!ep || !model || !row.miner) continue
      if (!safeEndpoint(ep)) continue
      if (ONLY && model !== ONLY) continue
      // key by miner AND model: one miner can advertise several models, and collapsing on the
      // miner alone silently hid every model after the first
      const key = `${row.miner}:${model}`
      if (!cat.has(key)) {
        cat.set(key, {
          miner: row.miner, endpoint: ep, model,
          floor: Number(row.minEscrowFlop || row.min_escrow_flop || 0),
          source: url,
        })
        n++
      }
    }
    if (process.env.FLOP_DEBUG) console.error(`${url}: ${n} new`)
  } catch (e) {
    if (process.env.FLOP_DEBUG) console.error(`${url}: FAILED ${e.message}`)
  }
}

const all = [...cat.values()]
console.error(`${stamp()} probing ${all.length} unique endpoint(s)${ONLY ? ' for ' + ONLY : ''}, ${CONC} at a time`)

// G2-H16: directory rows are untrusted — only probe public https origins (SSRF guard)
function safeEndpoint(raw) {
  try {
    const u = new URL(String(raw))
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return ''
    const h = u.hostname.toLowerCase()
    if (!h.includes('.') || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return ''
    if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h)) return ''
    return u.origin
  } catch { return '' }
}

async function probe(m) {
  const out = { ...m, ready: false, reason: '' }
  try {
    const _ep = safeEndpoint(m.endpoint)
    if (!_ep) { out.reason = 'endpoint rejected'; return out }
    m = { ...m, endpoint: _ep }
    const challenge = randomBytes(32).toString('hex')
    const r = await proxiedFetch(w, `${m.endpoint}/session/info-proof`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge }), timeoutMs: 8000,
    })
    if (!r.ok) { out.reason = `info-proof ${r.status}`; return out }
    const v = await verifyInfoProof(await r.json(), { challenge, miner: m.miner, model: m.model })
    if (!v.ok) { out.reason = v.reason; return out }
    const off = await proxiedFetch(w, `${m.endpoint}/session/offer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 8000,
    })
    if (off.status !== 200) { out.reason = `offer ${off.status}`; return out }
    out.ready = true
    out.reason = 'ok'
    out.model = v.modelIdentity.requestedSlug
    return out
  } catch (e) {
    out.reason = e.name === 'TimeoutError' ? 'timeout' : String(e.message || e).slice(0, 40)
    return out
  }
}

const results = []
let idx = 0
async function worker() {
  while (idx < all.length) {
    const m = all[idx++]
    results.push(await probe(m))
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, all.length) }, worker))

const ready = results.filter((r) => r.ready).sort((a, b) => a.floor - b.floor)
const byModel = {}
for (const r of ready) byModel[r.model] = (byModel[r.model] || 0) + 1
const reasons = {}
for (const r of results.filter((x) => !x.ready)) reasons[r.reason] = (reasons[r.reason] || 0) + 1

if (AS_JSON) {
  console.log(JSON.stringify({ scanned: results.length, ready, byModel, reasons }, null, 2))
} else {
  console.log(`${stamp()}  ready ${ready.length} / ${results.length}`)
  console.log(['model', 'floor', 'miner', 'endpoint'].map((s, i) => s.padEnd([24, 8, 14, 44][i])).join(''))
  for (const r of ready) {
    console.log([r.model, r.floor, r.miner.slice(0, 12), r.endpoint]
      .map((s, i) => String(s).padEnd([24, 8, 14, 44][i])).join(''))
  }
  console.log(`\nper model: ${Object.entries(byModel).map(([k, v]) => `${k} ${v}`).join(' · ')}`)
  console.log(`not ready: ${Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ')}`)
  if (results.length) {
    try {
      writeFileSync(join(cfg.base || '.', 'ready-peers.json'), JSON.stringify({ at: new Date().toISOString(), ready, byModel }, null, 1))
      console.log(`saved ${join(cfg.base || '.', 'ready-peers.json')}`)
    } catch { console.log('could not write ready-peers.json (read-only cwd?)') }
  } else {
    console.log('nothing probed — keeping the previous ready-peers.json untouched')
  }
}
