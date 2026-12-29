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
// reclaim.mjs — closes every session that can still be closed, for every wallet, on a loop.
//
// "Automatic" in FLOP means: as soon as a channel is past its deadline, somebody sends the
// timeout tx and the escrow comes back. Nobody can make that happen without a transaction, so
// this script is the automation: it checks every wallet every --every seconds and fires the
// call the moment each channel becomes eligible.
//
//   node reclaim.mjs --config config.json              (loop, default every 300 s)
//   node reclaim.mjs --config config.json --once
//   node reclaim.mjs --config config.json --wallet w1
import { join } from 'node:path'
import { loadConfig, password, log, run, sleep, HERE, takeLock, dropLock } from './common.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const ONCE = args.includes('--once')
const only = flag('wallet', '')
const cfg = loadConfig(flag('config', 'config.json'))
const everyRaw = Number(flag('every', ''))
// --every garbage used to become NaN, and setTimeout(NaN) spawns a child every millisecond.
// cfg is read here, after loadConfig, not before it.
const EVERY = Number.isFinite(everyRaw) && everyRaw >= 10
  ? everyRaw
  : Number(cfg.reclaimSeconds || 300)
const wallets = cfg.wallets.filter((w) => !only || w.name === only)
if (!wallets.length) { console.error(only ? `no wallet named "${only}" in config` : 'no wallets in config'); process.exit(1) }

async function pass(w) {
  const r = await run(process.execPath, [join(HERE, 'reclaim_extra.mjs'), '--all', '--keystore', w.keystore,
    '--rpc', cfg.rpc || 'wss://testnet.flop.network'],
  { FLOP_KEY_PASSWORD: password(w) }, 600000)
  if (r.code !== 0) log(w, 'reclaim', `reclaim_extra exited ${r.code} — ${(r.out || '').trim().split('\n').pop().slice(0, 140)}`)
  const lines = (r.out || '').split('\n').filter((l) => l.trim().startsWith('{'))
  let back = 0
  let closed = 0
  let pendingFinal = 0
  for (const l of lines) {
    let j
    try { j = JSON.parse(l) } catch { continue }
    if (j.ok && j.call === 'timeout') { back += Number(j.escrowFlop || 0); closed++ }
    else if (j.ok && /finalize/i.test(j.call || '')) closed++
    // NOT_DUE is the normal state of a channel waiting for its deadline: logging it every sweep
    // buried the real errors
    else if (j.code === 'IN_BLOCK_UNFINALIZED') { pendingFinal++ }
    else if (j.code && !['NOT_EXPIRED', 'SKIP_NOT_WORTH_FEE', 'NOT_DUE', 'NOT_TIMEOUTABLE'].includes(j.code)) {
      log(w, 'reclaim', `${(j.channel || '').slice(0, 12)} ${j.call || ''} ${j.code} ${j.message || ''}`.trim())
    }
  }
  if (closed) log(w, 'reclaim', `${closed} channel(s) closed, ~${back.toFixed(2)} FLOP returning`)
  if (pendingFinal) log(w, 'reclaim', `${pendingFinal} channel(s) in block, awaiting finality — reconcile next sweep`)
}

do {
  for (const w of wallets) {
    if (!takeLock(w, 'reclaim')) { log(w, 'reclaim', 'another reclaim is running for this wallet — skip'); continue }
    try { await pass(w) } finally { dropLock(w, 'reclaim') }
  }
  if (ONCE) break
  await sleep(EVERY * 1000)
} while (true)
