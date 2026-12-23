// seed-gn.mjs — give the miner stats a G_n history, so pick.mjs can prefer machines that did real work.
// The explorer keeps aggregateGn per channel; this reads them once and writes gnSum/gnN per miner.
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadConfig } from './common.mjs'

const cfg = loadConfig(process.argv.includes('--config') ? process.argv[process.argv.indexOf('--config') + 1] : 'config.json')
const STATE = process.env.FLOP_STATE || '.'
const STATS = join(STATE, 'miner-stats.json')
const EXPLORER = 'https://testnet.flopscan.io'

let stats = {}
if (existsSync(STATS)) { try { stats = JSON.parse(readFileSync(STATS, 'utf8')) || {} } catch { stats = {} } }
// the chain is the source of truth for the work sample: drop the previous sample first, so a
// rerun (or the live samples pick.mjs already recorded) does not count the same channels twice
let channels = 0
const fetched = []
for (const w of cfg.wallets || []) {
  const addr = JSON.parse(readFileSync(w.keystore, 'utf8')).address
  const r = await fetch(`${EXPLORER}/api/compute-channels?agent=${addr}&limit=500`)
  if (!r.ok) { console.error(`explorer answered ${r.status} — stats left unchanged`); process.exit(1) }
  fetched.push((await r.json()).data || [])
}
// only now, with every wallet's history in hand, replace the old work sample
for (const k of Object.keys(stats)) { if (stats[k] && typeof stats[k] === 'object') { delete stats[k].gnSum; delete stats[k].gnN } }
for (const rows of fetched) {
  for (const row of rows) {
    if (!/settled/i.test(String(row.status))) continue
    const gn = Number(row.aggregateGn || 0)
    const miner = row.miner
    if (!miner || !gn) continue
    const cur = stats[miner] || { ok: 0, fail: 0 }
    // keep the settle counters, replace the work sample with what the chain says
    cur.gnSum = (cur.gnSum || 0) + gn
    cur.gnN = (cur.gnN || 0) + 1
    stats[miner] = cur
    channels++
  }
}
mkdirSync(dirname(STATS), { recursive: true })
const tmp = `${STATS}.${process.pid}.tmp`
writeFileSync(tmp, JSON.stringify(stats, null, 1))
renameSync(tmp, STATS)
console.log(`${channels} settled channels folded into ${Object.keys(stats).length} miners`)
