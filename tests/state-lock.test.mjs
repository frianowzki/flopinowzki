// tests/state-lock.test.mjs — the state and lock layer every worker depends on, under abuse.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readState, writeState, takeLock, dropLock } from '../common.mjs'

const dir = join(tmpdir(), `flop-state-test-${process.pid}`)
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
const w = { name: 'w1', dir }
const w2 = { name: 'w2', dir }

let fails = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} | ${name}${extra ? ' — ' + extra : ''}`)
  if (!cond) fails++
}

// state files
writeFileSync(join(dir, 'state-w1-x.json'), 'null')
check('readState survives a literal null file', typeof readState(w, 'x') === 'object' && readState(w, 'x') !== null)

writeFileSync(join(dir, 'state-w1-y.json'), '{"a":')
check('readState survives truncated JSON', Object.keys(readState(w, 'y')).length === 0)

writeState(w, 'z', { a: 1 })
check('writeState writes valid JSON', JSON.parse(readFileSync(join(dir, 'state-w1-z.json'), 'utf8')).a === 1)
check('writeState leaves no temp file', !existsSync(join(dir, `state-w1-z.json.${process.pid}.tmp`)))

writeState(w, 'claim', { nonce: 'a' })
writeState(w2, 'claim', { nonce: 'b' })
check('two wallets keep separate state', readState(w, 'claim').nonce === 'a' && readState(w2, 'claim').nonce === 'b')

// locks
check('takeLock acquires', takeLock(w, 'job') === true)
check('second takeLock is refused', takeLock(w, 'job') === false)
dropLock(w, 'job')
check('dropLock releases', takeLock(w, 'job') === true)
dropLock(w, 'job')

writeFileSync(join(dir, '.job-w1.lock'), '1')            // init: alive, never ours
check('a lock owned by another live process is respected', takeLock(w, 'job') === false)

writeFileSync(join(dir, '.job-w1.lock'), '999999')       // dead pid
check('a dead pid is cleared immediately', takeLock(w, 'job') === true)
dropLock(w, 'job')

writeFileSync(join(dir, '.job-w1.lock'), JSON.stringify({ pid: 1, at: Date.now() - 3 * 3600e3 }))
check('a live pid older than any real operation is stale', takeLock(w, 'job') === true)
dropLock(w, 'job')

writeFileSync(join(dir, '.job-w1.lock'), '1')
dropLock(w, 'job')
check('a non-owner cannot delete the lock', existsSync(join(dir, '.job-w1.lock')))
rmSync(join(dir, '.job-w1.lock'), { force: true })

rmSync(dir, { recursive: true, force: true })
console.log(fails ? `\n${fails} FAILURE(S)` : '\nstate and lock behaviour is sound')
process.exit(fails ? 1 : 0)
