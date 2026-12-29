// tests/sdk-tip-patch.test.mjs — the local SDK patch: per-method tip, mortal-era whitelist,
// and "bad tip must not drop the era" (audit D-H6 / M6). No network, pure module behaviour.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'flop-tippatch-'))
const target = join(dir, 'transaction-signer.js')
writeFileSync(target, `export function isExternalSigner(value) { return false }
export function transactionSignerAddress(value) { return "addr" }
export function signAndSend(tx, account, callback) {
    return null
}
`)

let fails = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} | ${name}${extra ? ' — ' + extra : ''}`)
  if (!cond) fails++
}

execFileSync(process.execPath, ['sdk_tip_patch.mjs', target], { cwd: join(process.cwd(), '.') })

const mod = await import(pathToFileURL(target).href + '?t=' + Date.now())

function callWith(env, method) {
  for (const k of ['FLOP_TIP_OPEN', 'FLOP_TIP_SETTLE', 'FLOP_TX_TIP', 'FLOP_ERA_OPEN', 'FLOP_ERA']) delete process.env[k]
  Object.assign(process.env, env)
  const calls = []
  const tx = { method: { method }, signAndSend: (_acc, opts) => { calls.push(opts); return () => {} } }
  mod.signAndSend(tx, { address: 'addr' }, () => {})
  return calls[0]
}

// openChannel* → FLOP_TIP_OPEN + era 16 by default
let o = callWith({ FLOP_TIP_OPEN: '60000000000000000' }, 'openChannelWithProfiledOffer')
check('open tip from FLOP_TIP_OPEN', o && o.tip === 60000000000000000n, JSON.stringify(o, (k, v) => typeof v === 'bigint' ? v.toString() : v))
check('open default era 16', o && o.era === 16, String(o && o.era))

// non-open (settle) → FLOP_TIP_SETTLE + era 32
o = callWith({ FLOP_TIP_SETTLE: '120000000000000000', FLOP_TIP_OPEN: '60000000000000000' }, 'settle')
check('settle tip from FLOP_TIP_SETTLE', o && o.tip === 120000000000000000n)
check('settle era 32', o && o.era === 32, String(o && o.era))

// era whitelist: 12 (not a power of two) falls back to 16, never leaks to chain
o = callWith({ FLOP_TIP_OPEN: '60000000000000000', FLOP_ERA_OPEN: '12' }, 'openChannel')
check('era 12 rejected -> 16', o && o.era === 16, String(o && o.era))
o = callWith({ FLOP_TIP_OPEN: '60000000000000000', FLOP_ERA: '999' }, 'timeout')
check('era 999 rejected -> 32', o && o.era === 32, String(o && o.era))

// bad tip must NOT drop era (D-H6): era stays, tip omitted
o = callWith({ FLOP_TIP_OPEN: 'abc' }, 'openChannel')
check('bad tip keeps era', o && o.era === 16 && o.tip === undefined, JSON.stringify(o))

// tip "0" -> no tip, era still there
o = callWith({ FLOP_TIP_OPEN: '0' }, 'openChannel')
check('zero tip omitted, era kept', o && o.era === 16 && o.tip === undefined)

rmSync(dir, { recursive: true, force: true })
console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)
