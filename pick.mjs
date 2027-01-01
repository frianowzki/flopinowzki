// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// pick.mjs — choose the next miner to try: cheapest floor first, skipping anyone in cooldown.
//
// A miner that opens a channel but never settles burns the open fee and locks the escrow until
// the deadline. Retrying it immediately just burns another fee, so a failure parks it for 30
// minutes. State lives in peer-cooldown.json next to this script (override with FLOP_STATE).
//
//   node pick.mjs                 -> miner|endpoint|model|floor   (exit 1 when none available)
//   node pick.mjs --failed <addr> -> park <addr> for 30 minutes
//   node pick.mjs --ok <addr>     -> clear <addr> from the cooldown
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync, openSync, closeSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const FILE = join(STATE, 'peer-cooldown.json')
const STATS = join(STATE, 'peer-stats.json')
const READY = join(HERE, 'ready-peers.json')
const PARK_MS = 30 * 60 * 1000
const now = Date.now()

// a half-written cooldown file used to throw here and take the whole round down with it
const load = () => {
  if (!existsSync(FILE)) return {}
  try { const o = JSON.parse(readFileSync(FILE, 'utf8')); return o && typeof o === 'object' ? o : {} }
  catch { return {} }
}
// write through a temp file so a crash mid-write cannot leave a truncated JSON behind
const save = (o) => {
  mkdirSync(dirname(FILE), { recursive: true })
  const tmp = `${FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(o, null, 1))
  renameSync(tmp, FILE)
}

const loadStats = () => {
  if (!existsSync(STATS)) return {}
  try { const o = JSON.parse(readFileSync(STATS, 'utf8')); return o && typeof o === 'object' ? o : {} }
  catch { return {} }
}
const saveStats = (o) => {
  mkdirSync(dirname(STATS), { recursive: true })
  const tmp = `${STATS}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(o, null, 1))
  renameSync(tmp, STATS)
}

// H-14: read-modify-write on cooldown/stats needs a lock — concurrent --failed/--ok lost updates
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {} }
const withLock = (fn) => {
  const LK = FILE + '.lock'
  let fd = null
  for (let i = 0; i < 100; i++) {
    try { fd = openSync(LK, 'wx'); break } catch {
      try { if (Date.now() - statSync(LK).mtimeMs > 5000) { unlinkSync(LK); continue } } catch {}
      sleepSync(30)
    }
  }
  try { return fn() } finally { try { closeSync(fd) } catch {} ; try { unlinkSync(LK) } catch {} }
}

const args = process.argv.slice(2)
if (args[0] === '--failed' && args[1]) {
  withLock(() => {
  const o = load(); o[args[1]] = String(now + PARK_MS); save(o)
  // a miner that timed out has to lose standing, or a single lucky session keeps it at the top
  const s0 = loadStats()
  const cur = s0[args[1]] || {}
  s0[args[1]] = { ...cur, ok: cur.ok || 0, fail: (cur.fail || 0) + 1 }
  const tmp = `${STATS}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(s0, null, 1))
  renameSync(tmp, STATS)
  })
  console.log(`parked ${args[1].slice(0, 12)}... for 30 min`); process.exit(0)
}
if (args[0] === '--ok' && args[1]) {
  withLock(() => {
  const o = load(); if (o[args[1]]) { delete o[args[1]]; save(o) }
  // a miner that settles is worth remembering: the same machines tend to keep settling, while a
  // rotation that forgets this keeps walking back into the ones that never answer. The G_n of the
  // session is recorded too: settling often is not the same as settling usefully, and a 1.7B machine
  // that settles nine times still did less work than one 32B session.
  const s = loadStats()
  const prev = s[args[1]] || {}
  const gn = Number(args[2] || 0)
  const rec = { ok: (prev.ok || 0) + 1, fail: prev.fail || 0 }
  if (prev.gnSum || prev.gnN) { rec.gnSum = prev.gnSum || 0; rec.gnN = prev.gnN || 0 }
  if (Number.isFinite(gn) && gn > 0) { rec.gnSum = (rec.gnSum || 0) + gn; rec.gnN = (rec.gnN || 0) + 1 }
  s[args[1]] = rec
  saveStats(s)
  })
  process.exit(0)
}

const cooldown = load()
let pruned = false
for (const k of Object.keys(cooldown)) if (Number(cooldown[k]) < now) { delete cooldown[k]; pruned = true }
if (pruned) {
  // re-read and keep any park someone else wrote meanwhile (was: lost update on every pick)
  const fresh = load()
  for (const k of Object.keys(fresh)) if (Number(fresh[k]) >= now && !(k in cooldown)) cooldown[k] = fresh[k]
  save(cooldown)
}

let ready = []
try {
  const snap = JSON.parse(readFileSync(READY, 'utf8'))
  ready = (snap.ready || []).filter((r) => r.ready !== false)
} catch { /* no scan yet */ }

if (!ready.length) { console.error('no ready miners - run scan.mjs first'); process.exit(1) }

const stats = loadStats()
// work and reliability together: G_n per session, discounted by how often the machine actually settles.
// Laplace smoothing keeps a miner with no history in the running instead of writing it off unseen.
const scoreOf = (m) => {
  const s = stats[m] || {}
  const ok = s.ok || 0
  const fail = s.fail || 0
  const rate = (ok + 1) / (ok + fail + 2)
  const gn = s.gnN ? s.gnSum / s.gnN : 0
  return gn * rate
}
const open = ready.filter((r) => !cooldown[r.miner]).sort((a, b) => {
    // work first: a miner that produced more G_n per session beats one that merely settles often.
    // Then proven settlers, then the cheapest floor.
    const sa2 = scoreOf(a.miner)
    const sb2 = scoreOf(b.miner)
    if (sa2 !== sb2) return sb2 - sa2
    const sa = (stats[a.miner] || {}).ok || 0
    const sb = (stats[b.miner] || {}).ok || 0
    if (sa !== sb) return sb - sa
    const fa = Number.isFinite(a.floor) ? a.floor : 9
    const fb = Number.isFinite(b.floor) ? b.floor : 9
    return fa - fb
  })
if (!open.length) { console.error('every ready miner is in cooldown'); process.exit(1) }

// A model preference chain: pick from the most productive model first and fall back only when it has
// nothing usable (no ready miner, every one cooled down, or a floor above the escrow we want to spend).
// FLOP_MODEL_ORDER="32b-fp8,14b" asks for the big model and accepts the smaller one as a fallback.
const order = String(process.env.FLOP_MODEL_ORDER || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
const escrow = Number(process.env.FLOP_ESCROW || 0)
let pool = open
if (order.length) {
  for (const want of order) {
    const inModel = open.filter((r) => String(r.model || '').toLowerCase().includes(want))
    const affordable = escrow > 0
      ? inModel.filter((r) => !Number.isFinite(r.floor) || r.floor <= escrow)
      : inModel
    if (affordable.length) { pool = affordable; break }
  }
}

const best = pool[0]
// H-14: fields come from untrusted ready-peers.json — strip separators so the pipe record parses
const clean = (x) => String(x ?? '').replace(/[|\r\n]/g, '')
console.log([best.miner, best.endpoint, best.model, best.floor ?? ''].map(clean).join('|'))
