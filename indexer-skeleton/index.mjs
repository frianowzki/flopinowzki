#!/usr/bin/env node
// flop-indexer — minimal signed-offer indexer for FLOP testnet (hardened skeleton).
// Node >= 20, zero npm dependencies (global fetch).
// Env: PORT (8787) · BIND (127.0.0.1) · REFRESH_MS (20000) · TIMEOUT_MS (8000)
//      PRUNE_MS (30 min) · MAX_MINERS (200) · MAX_OFFERS (20000) · MAX_BODY_BYTES (2MB)
//      SEED_SOURCES (comma list) · MINERS_FILE (./peers.json) · SNAPSHOT_FILE ('' = off)
//      ALLOWED_HOSTS (comma list of extra hostnames allowed as miner endpoints)

import http from 'node:http'
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'

function intEnv(name, def, lo, hi) {
  const n = Number(process.env[name])
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < lo || n > hi) return def
  return n
}
const PORT = intEnv('PORT', 8787, 1, 65535)
const BIND = process.env.BIND || '127.0.0.1'      // TC-L3: loopback by default; put Caddy/nginx in front
const REFRESH_MS = intEnv('REFRESH_MS', 20000, 2000, 600000)
const TIMEOUT_MS = intEnv('TIMEOUT_MS', 8000, 500, 60000)
const PRUNE_MS = intEnv('PRUNE_MS', 30 * 60 * 1000, 60000, 86400000)
const MAX_MINERS = intEnv('MAX_MINERS', 200, 1, 1000)
const MAX_OFFERS = intEnv('MAX_OFFERS', 20000, 100, 200000)
const MAX_BODY_BYTES = intEnv('MAX_BODY_BYTES', 2 * 1024 * 1024, 1024, 32 * 1024 * 1024)
const SEED_SOURCES = (process.env.SEED_SOURCES ??
  'https://mailbox.testnet.flop.network,https://flopmesh.com,https://hayesfloptribe.com')
  .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
  .filter((u) => safeEndpoint(u))
const MINERS_FILE = process.env.MINERS_FILE || './peers.json'
const SNAPSHOT_FILE = process.env.SNAPSHOT_FILE || ''
const ALLOWED_HOSTS = new Set((process.env.ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))

// ---- state ---------------------------------------------------------------
// M-2: verify minerSignature on ingest when the SDK is importable (flop_farmOS/node_modules);
// without it every row is served with verified:false instead of pretending it was checked.
const GENESIS = process.env.GENESIS_HASH || '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800'
let _vfy = null
try {
  const base = new URL('../node_modules/@flop-labs/sdk/dist/compute-channel/', import.meta.url)
  const [{ offerFromRow }, { sessionOfferMessage }, { verify }] = await Promise.all([
    import(new URL('offer-row.js', base).href),
    import(new URL('offers.js', base).href),
    import(new URL('crypto.js', base).href),
  ])
  const { decodeAddress } = await import(new URL('../node_modules/@polkadot/util-crypto/index.js', new URL('../', import.meta.url)).href)
  const gbytes = Uint8Array.from(Buffer.from(GENESIS.replace(/^0x/, ''), 'hex'))
  _vfy = (row) => {
    try {
      const signed = offerFromRow(row)
      const minerKey = decodeAddress(signed.offer.miner)
      return verify(minerKey, sessionOfferMessage(gbytes, signed.offer), signed.minerSignature) === true
    } catch { return false }
  }
  console.log('[verify] offer signature verification enabled')
} catch (e) { console.log('[verify] SDK not importable — offers marked verified:false:', String(e?.message || e).slice(0, 400)) }

const miners = new Map()   // miner ss58 -> endpoint
const offers = new Map()   // `${miner}:${nonce}` -> { row, endpoint, src, lastSeen }
let updatedAt = 0
let ticking = false
const stats = { ticks: 0, seedOk: 0, seedErr: 0, quoteOk: 0, quoteErr: 0, lastError: null }

// ---- endpoint policy (A3-C2/TC-H1) --------------------------------------
function safeEndpoint(raw) {
  try {
    const u = new URL(String(raw))
    if (u.protocol !== 'https:' || u.username || u.password) return null
    if (u.port && u.port !== '443') return null
    const h = u.hostname.toLowerCase()
    if (!h || !h.includes('.')) return null
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return null
    if (isIP(h)) return ALLOWED_HOSTS.has(h) ? u.origin : null   // IP-literal endpoints denied unless allow-listed
    if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h)) return null
    // IP-embedded hostnames (127-0-0-1.sslip.io, 10.0.0.1.nip.io, ...) resolve to internal addresses
    if (/(^|[.-])(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})([.-]|$)/.test(h)) return null
    return u.origin
  } catch { return null }
}

function isPrivateIp(ip) {
  if (isIP(ip) === 6) {
    const x = ip.toLowerCase()
    if (x === '::1' || x === '::') return true
    if (x.startsWith('fe80') || x.startsWith('fc') || x.startsWith('fd')) return true
    const m = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    return m ? isPrivateIp(m[1]) : false
  }
  const [a, b] = ip.split('.').map(Number)
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return a >= 224
}

// F-01: resolve the hostname and reject any private/loopback/link-local address before connecting
// (DNS rebinding / nip.io style tricks). Re-checked per request.
async function assertPublicHost(rawUrl) {
  const u = new URL(rawUrl)
  const h = u.hostname
  const addrs = isIP(h) ? [{ address: h }] : await lookup(h, { all: true, verbatim: true })
  if (!addrs.length) throw new Error('dns: no address for ' + h)
  for (const a of addrs) if (isPrivateIp(a.address)) throw new Error('dns: private address ' + a.address + ' for ' + h)
}

async function readJsonCapped(url, opts) {
  // F-01/F-06: never follow redirects; count bytes while streaming so a chunked body cannot bypass the cap
  await assertPublicHost(url)
  const r = await fetch(url, { ...opts, redirect: 'error' })
  if (!r.ok) throw new Error(`http ${r.status}`)
  const len = Number(r.headers.get('content-length') || 0)
  if (len > MAX_BODY_BYTES) { try { if (r.body) await r.body.cancel() } catch {} ; throw new Error('body too large') }
  const reader = r.body.getReader()
  const chunks = []; let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_BODY_BYTES) { try { await reader.cancel() } catch {} ; throw new Error('body too large') }
    chunks.push(Buffer.from(value))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function addRow(row, endpoint, src) {
  if (!row || !row.offer || !row.minerSignature) return false
  const o = row.offer
  if (!o.miner || !o.nonce || !o.modelHash) return false
  const ep = safeEndpoint(row.endpoint) || safeEndpoint(endpoint)
  if (!ep) return false
  const key = `${o.miner}:${o.nonce}`
  if (offers.size >= MAX_OFFERS && !offers.has(key)) return false
  offers.set(key, { row, endpoint: ep, src, lastSeen: Date.now() })
  if (miners.size < MAX_MINERS || miners.has(String(o.miner))) miners.set(String(o.miner), ep)
  return true
}

try {
  if (existsSync(MINERS_FILE)) {
    for (const m of JSON.parse(readFileSync(MINERS_FILE, 'utf8'))) {
      const ep = m && safeEndpoint(m.endpoint)
      if (m && m.miner && ep) miners.set(String(m.miner), ep)
    }
  }
} catch (e) { console.error('[peers.json]', e.message) }

try {
  if (SNAPSHOT_FILE && existsSync(SNAPSHOT_FILE)) {
    const snap = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'))
    for (const row of (snap.rows || [])) addRow(row, row && row.endpoint, 'snapshot')
    if (snap.updatedAt) updatedAt = snap.updatedAt
  }
} catch (e) { console.error('[snapshot load]', e.message) }

async function pollSeed(host) {
  try {
    const j = await readJsonCapped(`${host}/api/session-offers?limit=100`, {
      headers: { 'user-agent': 'flop-indexer/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    for (const x of (j.data || [])) addRow(x, x && x.endpoint, host)
    stats.seedOk++
  } catch (e) {
    stats.seedErr++
    stats.lastError = `seed ${host}: ${String(e?.message || e).slice(0, 120)}`
  }
}

async function quoteMiner(miner, endpoint) {
  try {
    const j = await readJsonCapped(`${endpoint}/session/offer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!addRow(j, endpoint, 'quote')) throw new Error('bad offer row or endpoint rejected')
    stats.quoteOk++
  } catch (e) {
    stats.quoteErr++
    stats.lastError = `quote ${endpoint}: ${String(e?.message || e).slice(0, 120)}`
  }
}

async function tick() {
  if (ticking) return            // TC-M2: never overlap ticks
  ticking = true
  try {
    await Promise.allSettled(SEED_SOURCES.map(pollSeed))
    const targets = [...miners.entries()].slice(0, MAX_MINERS)
    await Promise.allSettled(targets.map(([m, e]) => quoteMiner(m, e)))
    let verifiedCount = 0
    for (const v of offers.values()) {
      v.verified = _vfy ? _vfy(v.row) : false
      if (v.verified) verifiedCount++
    }
    stats.verified = verifiedCount
    const cutoff = Date.now() - PRUNE_MS
    for (const [k, v] of offers) if (v.lastSeen < cutoff) offers.delete(k)
    if (miners.size > MAX_MINERS) {
      const keep = new Set([...offers.values()].map((v) => String(v.row.offer.miner)))
      for (const m of [...miners.keys()]) if (miners.size > MAX_MINERS && !keep.has(m)) miners.delete(m)
    }
    updatedAt = Date.now()
    stats.ticks++
    if (SNAPSHOT_FILE) {
      try {
        const tmp = `${SNAPSHOT_FILE}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify({ updatedAt, rows: [...offers.values()].map((v) => ({ ...v.row, endpoint: v.endpoint })) }))
        renameSync(tmp, SNAPSHOT_FILE)   // F-03: atomic publish to the configured path
      } catch (e) { console.error('[snapshot write]', e.message) }
    }
  } finally { ticking = false }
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
    // TC-L3: no endpoints / lastError in the public health payload
    return send(res, 200, { ok: true, offers: offers.size, miners: miners.size, updatedAt, ticks: stats.ticks })
  }
  if (u.pathname !== '/api/session-offers') return send(res, 404, { error: 'not found' })

  const model = (u.searchParams.get('model') || '').toLowerCase()
  const miner = u.searchParams.get('miner') || ''
  const minExpiryN = Number(u.searchParams.get('minExpiry') || 0)
  const minExpiry = Number.isFinite(minExpiryN) && minExpiryN > 0 ? Math.floor(minExpiryN) : 0
  const limN = Number(u.searchParams.get('limit') || 100)
  const limit = Number.isFinite(limN) ? Math.max(1, Math.min(500, Math.floor(limN))) : 100
  const offN = Number(u.searchParams.get('offset') || 0)
  const offset = Number.isFinite(offN) && offN > 0 ? Math.floor(offN) : 0

  const rows = []
  for (const v of offers.values()) {
    const o = v.row.offer
    if (model && String(o.modelHash).toLowerCase() !== model) continue
    if (miner && String(o.miner) !== miner) continue
    if (minExpiry && Number(o.expiry) < minExpiry) continue
    rows.push(v)
  }
  rows.sort((a, b) =>
    Number(Boolean(b.verified)) - Number(Boolean(a.verified)) ||
    Number(a.row.offer.minEscrow) - Number(b.row.offer.minEscrow) ||
    Number(b.row.offer.maxTurns) - Number(a.row.offer.maxTurns))

  const page = rows.slice(offset, offset + limit)
    .map((v) => ({ ...v.row, endpoint: v.endpoint, verified: v.verified === true })) // only the validated endpoint leaves the API
  send(res, 200, {
    data: page,
    pagination: { total: rows.length, limit, offset, hasMore: offset + page.length < rows.length },
    updatedAt,
  })
})

server.listen(PORT, BIND, () => console.log(`flop-indexer listening on http://${BIND}:${PORT}`))
tick().catch((e) => console.error('tick', e))
setInterval(() => tick().catch((e) => console.error('tick', e)), REFRESH_MS)
