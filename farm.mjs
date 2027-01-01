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
// farm.mjs — all-in-one: starts the three workers side by side, each in its own log.
//
//   node farm.mjs --config config.json
//
// It runs, per wallet:
//   claim.mjs   faucet claim loop      (logs -> <wallet folder>/logs/claim.log)
//   spend.mjs   paid session loop      (logs -> <wallet folder>/logs/spend.log)
//   reclaim.mjs auto close + refund    (logs -> <wallet folder>/logs/reclaim.log)
import { join } from 'node:path'
import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { loadConfig, stamp, HERE } from './common.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const CONFIG = flag('config', 'config.json')
const cfg = loadConfig(CONFIG)

const jobs = [
  { name: 'claim', file: 'claim.mjs', extra: [] },
  { name: 'spend', file: 'spend.mjs', extra: [] },
  { name: 'reclaim', file: 'reclaim.mjs', extra: ['--every', String(cfg.reclaimSeconds || 300)] },
]

const _models = Array.isArray(cfg.models) ? cfg.models : (typeof cfg.models === 'string' && cfg.models.trim() ? [cfg.models.trim()] : [])
const modelLabel = (_models.length ? _models.join(' | ') : cfg.model) || 'qwen/qwen3-32b-fp8'
console.log(`${stamp()} farm: ${cfg.wallets.length} wallet(s), model ${modelLabel}, ` +
  `escrow ${cfg.escrow} (max ${cfg.escrowMax}), tokens ${cfg.tokens}`)
console.log(`${stamp()} farm: ${jobs.map((j) => j.name).join(' + ')} starting`)

// H-16: one supervisor per repo dir — two farms mean double claim/spend/reclaim per wallet
const LOCK = join(HERE, '.farm.lock')
try {
  const fd = openSync(LOCK, 'wx')
  writeSync(fd, String(process.pid))
  closeSync(fd)
} catch {
  let old = 0
  try { old = Number(readFileSync(LOCK, 'utf8').trim() || 0) } catch {}
  let alive = false
  if (old > 0) { try { process.kill(old, 0); alive = true } catch (e) { alive = e && e.code === 'EPERM' } }
  if (alive) { console.error(`${stamp()} farm: another supervisor is running (pid ${old}) — refusing to start`); process.exit(1) }
  try { const fd = openSync(LOCK, 'w'); writeSync(fd, String(process.pid)); closeSync(fd) } catch {}
}
const _releaseLock = () => { try { if (Number(readFileSync(LOCK, 'utf8').trim()) === process.pid) unlinkSync(LOCK) } catch {} }
process.on('exit', _releaseLock)

const children = new Set()
let stopping = false
const strikes = {}

function start(j) {
  // detached puts each worker in its own process group so a kill -9 of the supervisor can still
  // take the children down instead of leaving orphans to claim and spend on their own
  const p = spawn(process.execPath, [join(HERE, j.file), '--config', CONFIG, ...j.extra],
    { stdio: 'inherit', detached: process.platform !== 'win32' })
  p.on('error', (e) => console.log(`${stamp()} farm: ${j.name} failed to spawn — ${e.message}`))
  children.add(p)
  p.on('exit', (code) => {
    children.delete(p)
    if (stopping) return
    // a worker that keeps dying (bad config, missing keystore) must slow down, not spin
    strikes[j.name] = code === 0 ? 0 : (strikes[j.name] || 0) + 1
    if (strikes[j.name] > 12) {
      // a worker that cannot start at all (bad config, missing keystore) must not be hidden by
      // an eternal restart loop: the supervisor exits so systemd and the operator can see it
      console.log(`${stamp()} farm: ${j.name} failed ${strikes[j.name]} times — giving up, fix config.json`)
      killAll('SIGTERM')
      setTimeout(() => { killAll('SIGKILL'); process.exit(1) }, 3000)
      return
    }
    const delay = Math.min(60 * Math.max(strikes[j.name], 1), 300)
    console.log(`${stamp()} farm: ${j.name} exited (${code}) — restarting in ${delay}s`)
    setTimeout(() => start(j), delay * 1000)
  })
  return p
}

for (const j of jobs) start(j)

function killAll(signal) {
  for (const c of children) {
    try { if (process.platform === 'win32') c.kill(signal); else process.kill(-c.pid, signal) } catch {}
  }
}
const stop = () => {
  stopping = true
  killAll('SIGTERM')
  setTimeout(() => { killAll('SIGKILL'); process.exit(0) }, 3000)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
