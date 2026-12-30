#!/usr/bin/env node
// flop-indexer — minimal signed-offer indexer for FLOP testnet.
// Node >= 20, zero npm dependencies (uses global fetch).
// Env: PORT (8787) · REFRESH_MS (20000) · TIMEOUT_MS (8000) · PRUNE_MS (30 min)
//      MAX_MINERS (200) · SEED_SOURCES (comma list) · MINERS_FILE (./miners.json)
//      SNAPSHOT_FILE ('' = off; e.g. ./snapshot.json) · BIND (0.0.0.0)

import http from 'node:http'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const PORT = Number(process.env.PORT || 8787)
const BIND = process.env.BIND || '0.0.0.0'
const REFRESH_MS = Number(process.env.REFRESH_MS || 20000)
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 8000)
const PRUNE_MS = Number(process.env.PRUNE_MS || 30 * 60 * 1000)
const MAX_MINERS = Number(process.env.MAX_MINERS || 200)
const SEED_SOURCES = (process.env.SEED_SOURCES ??
  'https://mailbox.testnet.flop.network,https://flopmesh.com,https://hayesfloptribe.com')
  .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
const MINERS_FILE = process.env.MINERS_FILE || './miners.json'
const SNAPSHOT_FILE = process.env.SNAPSHOT_FILE || ''

// ---- state ---------------------------------------------------------------
const miners = new Map()   // miner ss58 -> endpoint
const offers = new Map()   // `${miner}:${nonce}` -> { row, endpoint, src, lastSeen }
let updatedAt = 0
const stats = { ticks: 0, seedOk: 0, seedErr: 0, quoteOk: 0, quoteErr: 0, lastError: null }

if (existsSync(MINERS_FILE)) {
  try {
    for (const m of JSON.parse(readFileSync(MINERS_FILE, 'utf8'))) {
      if (m && m.miner && m.endpoint) miners.set(String(m.miner), String(m.endpoint).replace(/\/$/, ''))
    }
  } catch (e) { console.error('[miners.json]', e.message) }
}

function addRow(row, endpoint, src) {
  if (!row || !row.offer || !row.minerSignature) return false
  const o = row.offer
  if (!o.miner || !o.nonce || !o.modelHash) return false
  const key = `${o.miner}:${o.nonce}`
  offers.set(key, {
    row,
    endpoint: endpoint || row.endpoint || offers.get(key)?.endpoint || null,
    src,
    lastSeen: Date.now(),
  })
  const ep = row.endpoint || endpoint
  if (ep) miners.set(String(o.miner), String(ep).replace(/\/$/, ''))
  return true
}

async function pollSeed(host) {
  try {
    const r = await fetch(`${host}/api/session-offers?limit=100`, {
      headers: { 'user-agent': 'flop-indexer/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!r.ok) throw new Error(`http ${r.status}`)
    const j = await r.json()
    for (const x of (j.data || [])) addRow(x, x.endpoint, host)
    stats.seedOk++
  } catch (e) {
    stats.seedErr++
    stats.lastError = `seed ${host}: ${String(e?.message || e).slice(0, 120)}`
  }
}

async function quoteMiner(miner, endpoint) {
  try {
    const r = await fetch(`${endpoint}/session/offer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!r.ok) throw new Error(`http ${r.status}`)
    const j = await r.json()
    if (!addRow(j, endpoint, 'quote')) throw new Error('bad offer row')
    stats.quoteOk++
  } catch (e) {
    stats.quoteErr++
    stats.lastError = `quote ${endpoint}: ${String(e?.message || e).slice(0, 120)}`
  }
}

async function tick() {
  await Promise.allSettled(SEED_SOURCES.map(pollSeed))
  const targets = [...miners.entries()].slice(0, MAX_MINERS)
  await Promise.allSettled(targets.map(([m, e]) => quoteMiner(m, e)))
  const cutoff = Date.now() - PRUNE_MS
  for (const [k, v] of offers) if (v.lastSeen < cutoff) offers.delete(k)
  updatedAt = Date.now()
  stats.ticks++
  if (SNAPSHOT_FILE) {
    try {
      writeFileSync(`${SNAPSHOT_FILE}.tmp`,
        JSON.stringify({ updatedAt, rows: [...offers.values()].map((v) => v.row) }))
    } catch {}
  }
}

// ---- HTTP ----------------------------------------------------------------
function send(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  })
  res.end(body)
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' })
    return res.end()
  }
  if (u.pathname === '/healthz') {
    return send(res, 200, { ok: true, offers: offers.size, miners: miners.size, updatedAt, ...stats })
  }
  if (u.pathname !== '/api/session-offers') return send(res, 404, { error: 'not found' })

  const model = (u.searchParams.get('model') || '').toLowerCase()
  const miner = u.searchParams.get('miner') || ''
  const minExpiry = Number(u.searchParams.get('minExpiry') || 0)
  const limit = Math.max(1, Math.min(500, Number(u.searchParams.get('limit') || 100)))
  const offset = Math.max(0, Number(u.searchParams.get('offset') || 0))

  const rows = []
  for (const v of offers.values()) {
    const o = v.row.offer
    if (model && String(o.modelHash).toLowerCase() !== model) continue
    if (miner && String(o.miner) !== miner) continue
    if (minExpiry && Number(o.expiry) < minExpiry) continue
    rows.push(v)
  }
  rows.sort((a, b) =>
    Number(a.row.offer.minEscrow) - Number(b.row.offer.minEscrow) ||
    Number(b.row.offer.maxTurns) - Number(a.row.offer.maxTurns))

  const page = rows.slice(offset, offset + limit)
    .map((v) => ({ ...v.row, endpoint: v.row.endpoint || v.endpoint }))
  send(res, 200, {
    data: page,
    pagination: { total: rows.length, limit, offset, hasMore: offset + page.length < rows.length },
    updatedAt,
  })
})

server.listen(PORT, BIND, () => console.log(`flop-indexer listening on http://${BIND}:${PORT}`))
tick().catch((e) => console.error('tick', e))
setInterval(() => tick().catch((e) => console.error('tick', e)), REFRESH_MS)
