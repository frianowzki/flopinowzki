// tests/session-rules.test.mjs — pure decision helpers used by session_offer.mjs
// (close-401 classification, 1016 pool-drop detection, allowance turn cap, tip cap, era whitelist).
import { isAuthRejected, isPoolDrop1016, allowanceTurnCap, tipCapFlop, eraAllowed } from '../session_rules.mjs'

let fails = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} | ${name}${extra ? ' — ' + extra : ''}`)
  if (!cond) fails++
}

// --- isAuthRejected: 401 only as a whole token, never inside a number/hash ---
check('401 message', isAuthRejected('miner /session/info → 401'))
check('unauthorized message', isAuthRejected('cooperative close failed', ['unauthorized']))
check('401 inside a block number is NOT auth', !isAuthRejected('block 2140193 failed'))
check('401 inside an amount is NOT auth', !isAuthRejected('gn=140123401 aggregate'))
check('unrelated error is NOT auth', !isAuthRejected('cooperative settlement deadline exceeded'))
check('errs may be a string', isAuthRejected('x', 'http 401 unauthorized'))
check('errs may be undefined', !isAuthRejected('timeout', undefined))

// --- isPoolDrop1016 ---
check('1016 drop', isPoolDrop1016('1016: Immediately Dropped'))
check("couldn't enter the pool", isPoolDrop1016("Transaction couldn't enter the pool"))
check('priority too low is NOT a 1016 drop', !isPoolDrop1016('1014: Priority is too low'))
check('plain timeout is NOT a 1016 drop', !isPoolDrop1016('Transaction outcome unconfirmed (Timeout)'))

// --- allowanceTurnCap: gn <= snapCap * window ---
check('snap 130872 dur 3600 gnt 2.56M -> 76', allowanceTurnCap(130872, 3600, 2.56e6) === 76, String(allowanceTurnCap(130872, 3600, 2.56e6)))
check('snap 0 -> Infinity (no cap)', allowanceTurnCap(0, 3600, 1.28e6) === Infinity)
check('small dur -> min window 400', allowanceTurnCap(1000, 500, 1000) === Math.floor(400 * 1000 / 1000))
check('dur shortens the window below 1500', allowanceTurnCap(1000, 1200, 1000) === Math.floor(Math.min(1500, Math.max(400, 920)) * 1000 / 1000))

// --- tipCapFlop: clamp env ---
check('default on NaN', tipCapFlop('abc') === 0.06)
check('default on missing', tipCapFlop(undefined) === 0.06)
check('clamp above 0.25 (hard cap)', tipCapFlop('20') === 0.25)
check('0.25 kept', tipCapFlop('0.25') === 0.25)
check('clamp below 0.001', tipCapFlop('-1') === 0.06)
check('valid 0.06 kept', tipCapFlop('0.06') === 0.06)

// --- eraAllowed: only power-of-two eras ---
check('open 12 -> 16', eraAllowed(12, true) === 16)
check('open undefined -> 16', eraAllowed(undefined, true) === 16)
check('settle 999 -> 32', eraAllowed(999, false) === 32)
check('32 kept', eraAllowed('32', false) === 32)
check('64 kept', eraAllowed(64, true) === 64)

console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)
