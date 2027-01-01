// gn.mjs — how much work each wallet actually did, in G_n, and what it earned per voucher.
//
// G_n is the network's own unit: floor(effective-FLOPs / 1e9). It is not escrow and it is not the fee
// paid: a 200 FLOP session that answers in 20 tokens does less work than a 50 FLOP session that fills
// its token budget. The explorer keeps aggregateGn per channel even after the channel leaves storage,
// so this reads it from there and groups by model.
//
//   node gn.mjs --address <ss58>
//   node gn.mjs --config config.json          (every wallet in the config)
//   node gn.mjs --address <ss58> --json
//
// Nothing here signs anything: the address is enough, so it runs on a monitoring host with no keystore.

import { readFileSync } from 'node:fs'
import { loadConfig, proxiedFetch } from './common.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const EXPLORER = (flag('explorer', 'https://testnet.flopscan.io')).replace(/\/$/, '')
const OFFERS = flag('offers', 'https://flopmesh.com/api/session-offers')
const JSON_OUT = args.includes('--json')
const LIMIT = Number(flag('limit', '500'))

const flat = (x) => {
  try { return Number(BigInt(String(x))) / 1e18 } catch { return 0 }
}

// a hash is unreadable in a table: the registry carries the name in metadata.name
async function modelNames() {
  const map = new Map()
  try {
    const r = await proxiedFetch({}, `${EXPLORER}/api/models`, { timeoutMs: 20000 })
    const j = await r.json()
    for (const m of j.models || []) {
      const name = m?.metadata?.name
      if (m?.modelHash && name) map.set(String(m.modelHash).toLowerCase(), name)
    }
  } catch { /* the offers list below is a fallback */ }
  try {
    const r = await proxiedFetch({}, OFFERS, { timeoutMs: 20000 })
    const j = await r.json()
    for (const row of j.data || []) {
      const h = row?.offer?.modelHash
      const slug = row?.model_slug
      if (h && slug && !map.has(String(h).toLowerCase())) map.set(String(h).toLowerCase(), slug)
    }
  } catch {}
  return map
}

async function channels(addr) {
  // H-15: one page of 500 silently truncated wallets with more channels; page until a short page
  const out = []
  const seen = new Set()
  for (let off = 0; off < 20000; off += LIMIT) {
    const url = `${EXPLORER}/api/compute-channels?agent=${addr}&limit=${LIMIT}&offset=${off}`
    const r = await proxiedFetch({}, url, { timeoutMs: 30000 })
    if (!r.ok) { if (off === 0) throw new Error(`explorer ${r.status}`); break }
    const j = await r.json()
    const page = j.data || j.items || []
    let added = 0
    for (const c of page) {
      const k = c && (c.channelId || c.channel_id || c.id || JSON.stringify(c).slice(0, 120))
      if (seen.has(k)) continue
      seen.add(k); out.push(c); added++
    }
    if (page.length < LIMIT || added === 0) break
  }
  return out
}

async function vouchers(addr) {
  try {
    const r = await proxiedFetch({}, `${EXPLORER}/api/accounts/${addr}/vouchers`, { timeoutMs: 20000 })
    const j = await r.json()
    // the explorer reports per-instrument streams, each carrying totalUnits at 18 decimals
    let sum = 0n
    for (const s of j.streams || []) { try { sum += BigInt(String(s.totalUnits || '0')) } catch {} }
    if (sum > 0n) return Number(sum) / 1e18
    const n = Number(j.total ?? j.balance ?? NaN)
    if (Number.isFinite(n)) return n
  } catch {}
  return null
}

function summarise(rows, names) {
  const byModel = new Map()
  let gn = 0, escrow = 0, paid = 0, settled = 0, dead = 0
  for (const r of rows) {
    const g = Number(r.aggregateGn || 0)
    const e = flat(r.escrow)
    const p = flat(r.minerPaid)
    const state = String(r.status || '')
    if (/settled/i.test(state)) { settled++; gn += g }
    else dead++
    escrow += e
    paid += p
    const key = String(r.modelHash || 'unknown').toLowerCase()
    const m = byModel.get(key) || { model: names.get(key) || key.slice(0, 10), sessions: 0, gn: 0, escrow: 0 }
    if (/settled/i.test(state)) { m.sessions++; m.gn += g; m.escrow += e }
    byModel.set(key, m)
  }
  const models = [...byModel.values()]
    .filter((m) => m.sessions > 0)
    .sort((a, b) => b.gn - a.gn)
    .map((m) => ({
      model: m.model,
      sessions: m.sessions,
      gn: m.gn,
      gnPerSession: m.sessions ? Math.round(m.gn / m.sessions) : 0,
      gnPerFlop: m.escrow ? Math.round(m.gn / m.escrow) : null,
    }))
  return {
    channels: rows.length,
    settled,
    unsettled: dead,
    gn,
    escrowFlop: Number(escrow.toFixed(4)),
    minerPaidFlop: Number(paid.toFixed(4)),
    gnPerFlop: escrow ? Math.round(gn / escrow) : null,
    gnPerSession: settled ? Math.round(gn / settled) : null,
    models,
  }
}

async function forAddress(addr, names) {
  const rows = await channels(addr)
  const s = summarise(rows, names)
  const v = await vouchers(addr)
  s.address = addr
  s.vouchers = v
  s.gnPerVoucher = v && v > 0 ? Math.round(s.gn / v) : null
  return s
}

const names = await modelNames()
const cfgPath = flag('config', '')
const only = flag('address', '')
const targets = []
if (only) targets.push({ label: 'wallet', address: only })
else if (cfgPath) {
  const cfg = loadConfig(cfgPath)
  for (const w of cfg.wallets || []) {
    try {
      const json = JSON.parse(readFileSync(w.keystore, 'utf8'))
      if (json.address) targets.push({ label: w.name || w.keystore, address: json.address })
    } catch (e) { console.error(`skip ${w.keystore}: ${e?.message || e}`) }
  }
}
if (!targets.length) {
  console.error('usage: node gn.mjs --address <ss58> | --config config.json [--json]')
  process.exit(2)
}

const out = []
for (const t of targets) {
  try {
    const s = await forAddress(t.address, names)
    out.push({ label: t.label, ...s })
  } catch (e) {
    out.push({ label: t.label, address: t.address, error: String(e.message).slice(0, 120) })
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(out, null, 1))
} else {
  for (const s of out) {
    if (s.error) { console.log(`${s.label}: error ${s.error}`); continue }
    console.log(`\n${s.label} — ${s.address}`)
    console.log(`  channels ${s.channels} (${s.settled} settled, ${s.unsettled} not)`)
    console.log(`  G_n ${s.gn.toLocaleString()} · escrow ${s.escrowFlop} FLOP · paid ${s.minerPaidFlop} FLOP`)
    console.log(`  per session ${s.gnPerSession ?? '?'} · per FLOP ${s.gnPerFlop ?? '?'} · per voucher ${s.gnPerVoucher ?? '?'}`)
    console.log(`  vouchers ${s.vouchers ?? '?'}`)
    if (s.models.length) {
      console.log('  model                    sessions       G_n  G_n/sesi  G_n/FLOP')
      for (const m of s.models) {
        console.log(`  ${m.model.padEnd(24)} ${String(m.sessions).padStart(8)} ${String(m.gn.toLocaleString()).padStart(9)} ${String(m.gnPerSession).padStart(9)} ${String(m.gnPerFlop ?? '?').padStart(9)}`)
      }
    }
  }
}
