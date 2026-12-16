// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// pick.mjs — choose the next miner to try: cheapest floor first, skipping anyone in cooldown.
//
// A miner that opens a channel but never settles burns the open fee and locks the escrow until
// the deadline. Retrying it immediately just burns another fee, so a failure parks it for 30
// minutes. State lives in miner-cooldown.json next to this script (override with FLOP_STATE).
//
//   node pick.mjs                 -> miner|endpoint|model|floor   (exit 1 when none available)
//   node pick.mjs --failed <addr> -> park <addr> for 30 minutes
//   node pick.mjs --ok <addr>     -> clear <addr> from the cooldown
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const FILE = join(STATE, 'miner-cooldown.json')
const STATS = join(STATE, 'miner-stats.json')
const READY = join(HERE, 'ready-miners.json')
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

const args = process.argv.slice(2)
if (args[0] === '--failed' && args[1]) {
  const o = load(); o[args[1]] = String(now + PARK_MS); save(o)
  console.log(`parked ${args[1].slice(0, 12)}... for 30 min`); process.exit(0)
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

if (args[0] === '--ok' && args[1]) {
  const o = load(); if (o[args[1]]) { delete o[args[1]]; save(o) }
  // a miner that settles is worth remembering: the same machines tend to keep settling, while a
  // rotation that forgets this keeps walking back into the ones that never answer
  const s = loadStats()
  s[args[1]] = { ok: ((s[args[1]] || {}).ok || 0) + 1, fail: (s[args[1]] || {}).fail || 0 }
  saveStats(s)
  process.exit(0)
}

const cooldown = load()
for (const k of Object.keys(cooldown)) if (Number(cooldown[k]) < now) delete cooldown[k]
save(cooldown)

let ready = []
try {
  const snap = JSON.parse(readFileSync(READY, 'utf8'))
  ready = (snap.ready || []).filter((r) => r.ready !== false)
} catch { /* no scan yet */ }

if (!ready.length) { console.error('no ready miners - run scan.mjs first'); process.exit(1) }

const stats = loadStats()
const open = ready.filter((r) => !cooldown[r.miner]).sort((a, b) => {
    // proven settlers first, then the cheapest floor
    const sa = (stats[a.miner] || {}).ok || 0
    const sb = (stats[b.miner] || {}).ok || 0
    if (sa !== sb) return sb - sa
    const fa = Number.isFinite(a.floor) ? a.floor : 9
    const fb = Number.isFinite(b.floor) ? b.floor : 9
    return fa - fb
  })
if (!open.length) { console.error('every ready miner is in cooldown'); process.exit(1) }

const best = open[0]
console.log([best.miner, best.endpoint, best.model, best.floor ?? ''].join('|'))
