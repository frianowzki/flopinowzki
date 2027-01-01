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
// models.mjs — which models actually have miners with a live offer right now.
//
//   node models.mjs --config config.json
//   node models.mjs --config config.json --probe 25     (verify up to 25 endpoints per model)
//   node models.mjs --config config.json --json
//
// "Live" here means: the endpoint answers /session/info-proof with the testnet genesis, and
// /session/offer returns 200. A model that only appears in a directory listing but has no
// ready worker is reported with ready 0 and should not be chosen.
import { randomBytes } from 'node:crypto'
import { loadConfig, proxiedFetch, log, stamp } from './common.mjs'
import { verifyInfoProof } from './proof.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const AS_JSON = args.includes('--json')
const rawProbe = Number(flag('probe', '12'))
const PROBE = Number.isFinite(rawProbe) && rawProbe > 0 ? Math.floor(rawProbe) : 12
const cfg = loadConfig(flag('config', 'config.json'))
const w = (cfg.scanWallets || cfg.wallets || [])[0] || { name: 'scan' }

const DIRS = cfg.directories || [
  'https://flopmesh.com/api/miners',
  'https://flop.tensormesh.app/api/miners',
  'https://live.138-201-203-184.sslip.io/api/miners',
  'https://hayesfloptribe.com/api/miners',
  'https://m1.flop.outcrop.vc/api/miners',
]

// H-07: directory rows are untrusted; only probe public https origins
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

const byModel = new Map()

for (const url of DIRS) {
  try {
    const r = await proxiedFetch(w, url, { headers: { 'user-agent': 'flop-models/1' }, timeoutMs: 20000 })
    const d = await r.json()
    for (const row of (Array.isArray(d) ? d : d.data || [])) {
      if (!row || typeof row !== 'object') continue
      const epRaw = (row.endpoint || row.endpointAdUrl || '').replace(/\/$/, '')
      const ep = safeEndpoint(epRaw)
      const model = row.model || row.modelId
      if (!ep || !model || !row.miner) continue
      if (!byModel.has(model)) byModel.set(model, new Map())
      const floor = Number(row.minEscrowFlop || row.min_escrow_flop || 0)
      byModel.get(model).set(row.miner, { miner: row.miner, endpoint: ep, floor })
    }
  } catch (e) {
    if (process.env.FLOP_DEBUG) console.error(`directory failed: ${url} — ${e.message}`)
  }
}

async function live(m, model) {
  try {
    const challenge = randomBytes(32).toString('hex')
    const r = await proxiedFetch(w, `${m.endpoint}/session/info-proof`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge }), timeoutMs: 7000,
    })
    if (!r.ok) return false
    const v = await verifyInfoProof(await r.json(), { challenge, miner: m.miner, model })
    if (!v.ok) return false
    const off = await proxiedFetch(w, `${m.endpoint}/session/offer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 7000,
    })
    if (off.status !== 200) return false
    // C-04: the signed offer's enclave key must equal the proof's enclave key, and belong to this miner
    let oj = null
    try { oj = await off.json() } catch {}
    if (!oj || !oj.offer) return false
    if (String(oj.offer.miner || '') !== String(m.miner)) return false
    const _ek = (x) => String(x || '').toLowerCase()
    return Boolean(_ek(v.enclaveKey)) && _ek(oj.offer.enclaveKey) === _ek(v.enclaveKey)
  } catch { return false }
}

const rows = []
for (const [model, miners] of byModel) {
  const list = [...miners.values()].sort((a, b) => a.floor - b.floor)
  // probing one endpoint at a time made a 12-model scan take minutes; six at a time is polite
  // to the miners and still fast
  const batch = list.slice(0, PROBE)
  let ready = 0
  for (let i = 0; i < batch.length; i += 6) {
    const hits = await Promise.all(batch.slice(i, i + 6).map((m) => live(m, model)))
    ready += hits.filter(Boolean).length
  }
  rows.push({
    model,
    endpoints: list.length,
    probed: Math.min(PROBE, list.length),
    ready,
    floorMin: list.length ? list[0].floor : 0,
    floorMax: list.length ? list[list.length - 1].floor : 0,
  })
}
rows.sort((a, b) => b.ready - a.ready || b.endpoints - a.endpoints)

if (AS_JSON) {
  console.log(JSON.stringify(rows, null, 2))
} else {
  console.log(`${stamp()}  ${rows.length} model(s) with offers · probed up to ${PROBE} endpoint(s) each`)
  console.log(['model', 'endpoints', 'ready', 'floor min', 'floor max']
    .map((s, i) => s.padEnd([34, 11, 7, 10, 10][i])).join(''))
  for (const r of rows) {
    console.log([r.model, r.endpoints, `${r.ready}/${r.probed}`, r.floorMin, r.floorMax]
      .map((s, i) => String(s).padEnd([34, 11, 7, 10, 10][i])).join(''))
  }
  const usable = rows.filter((r) => r.ready > 0)
  console.log(`usable now: ${usable.length ? usable.map((r) => r.model).join(', ') : 'none'}`)
  if (usable.length) log(w, 'models', `pick one of: ${usable.map((r) => r.model).join(', ')}`)
}
