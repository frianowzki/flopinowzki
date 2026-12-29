// tests/lock-reclaim.test.mjs — F-01: concurrent stale-lock reclaim must have exactly ONE winner.
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { takeLock, dropLock } from '../common.mjs'

const dir = join(tmpdir(), `flop-lock-reclaim-${process.pid}`)
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
const w = { name: 'w1', dir }
const lockFile = join(dir, '.claim-w1.lock')
let fails = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} | ${name}${extra ? ' — ' + extra : ''}`)
  if (!cond) fails++
}

const moduleUrl = new URL('../common.mjs', import.meta.url).href
const childCode = `
  const { takeLock } = await import(${JSON.stringify(moduleUrl)})
  const ok = takeLock({ name: 'w1', dir: ${JSON.stringify(dir)} }, 'claim')
  console.log(ok ? 'WIN' : 'LOSE')
  if (ok) setTimeout(() => process.exit(0), 1200)
  else process.exit(0)
`
const N = 6
// one stale lock; all contenders start at the same wall-clock instant (shared start timestamp)
writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: Date.now() - 3 * 3600 * 1000 }))
const startAt = Date.now() + 700
const raceCode = `
  const { takeLock } = await import(${JSON.stringify(moduleUrl)})
  const d = ${JSON.stringify(dir)}, wait = ${startAt} - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  const ok = takeLock({ name: 'w1', dir: d }, 'claim')
  console.log(ok ? 'WIN' : 'LOSE')
  if (ok) setTimeout(() => process.exit(0), 1500)
  else process.exit(0)
`
const wins = await Promise.all(Array.from({ length: N }, () => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--input-type=module', '-e', raceCode], { stdio: ['ignore', 'pipe', 'inherit'] })
  let s = ''
  c.stdout.on('data', (d) => { s += d })
  c.on('exit', () => resolve(s.trim()))
})))
check('stale lock taken over by exactly one contender', wins.filter((x) => x === 'WIN').length === 1, wins.join(','))
check('the other contenders reported LOSE', wins.filter((x) => x === 'LOSE').length === N - 1)

// owner release: token check prevents a foreign process from dropping a live lock
rmSync(lockFile, { force: true })
const got = takeLock(w, 'claim')
check('fresh acquire succeeds', got === true)
const droppedByOther = spawn(process.execPath, ['--input-type=module', '-e', `
  const { dropLock } = await import(${JSON.stringify(moduleUrl)})
  dropLock({ name: 'w1', dir: ${JSON.stringify(dir)} }, 'claim')
`], { stdio: 'ignore' })
await new Promise((r) => droppedByOther.on('exit', r))
check('a non-owner dropLock does not remove the live lock', takeLock(w, 'claim') === false)
dropLock(w, 'claim')
check('owner dropLock releases the lock', takeLock(w, 'claim') === true)
dropLock(w, 'claim')
rmSync(dir, { recursive: true, force: true })
process.exit(fails ? 1 : 0)
