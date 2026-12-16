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
// vouchers.mjs — the authoritative voucher number for one wallet, straight from the indexer.
//
//   node vouchers.mjs --address <ss58>
//   node vouchers.mjs --config config.json        (uses wallets[].keystore to derive the address)
//   node vouchers.mjs --address <ss58> --json
//
// Source: GET https://testnet.flopscan.io/api/accounts/<addr>/vouchers
//   streams[].mints        how many settlement mints have landed
//   streams[].totalUnits   the voucher balance the chain holds (1e18 per unit)
//   recent[]               the last mints with block + timestamp
//
// The chain number is what the wallet owns. A dashboard may show a *weighted* number
// (min(paid, G_n x price), sybil filter, a 24h window) so the two can differ by design;
// this script always prints the on-chain one and the last mint so there is no ambiguity.
import { readFileSync } from 'node:fs'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { loadConfig, password } from './common.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const AS_JSON = args.includes('--json')

function looksLikeAddress(a) {
  return typeof a === 'string' && a.length >= 47 && a.length <= 48 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(a)
}

async function addressFrom(addr, cfgPath) {
  if (addr) {
    if (!looksLikeAddress(addr)) {
      console.error(`not an ss58 address: ${addr}`)
      process.exit(2)
    }
    return addr
  }
  const cfg = loadConfig(cfgPath || 'config.json')
  await cryptoWaitReady()
  const w = (cfg.wallets || [])[0]
  if (!w) { console.error('no wallet in config — pass --address <ss58>'); process.exit(2) }
  // read-only: the address is stored in clear, so a monitoring host without the passphrase still works
  const json = JSON.parse(readFileSync(w.keystore, 'utf8'))
  if (json.address) return json.address
  const pair = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromJson(json)
  pair.decodePkcs8(password(w))
  return pair.address
}

async function fetchVouchers(addr, tries = 8) {
  const url = `https://testnet.flopscan.io/api/accounts/${addr}/vouchers`
  let last = ''
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'flop-vouchers/1' }, signal: AbortSignal.timeout(20000) })
      if (r.ok) {
        const j = await r.json()
        if (j && !j.error) return j
        last = j.error || 'empty'
      } else {
        last = `HTTP ${r.status}`
        // 4xx (except 429) will not improve on retry
        if (r.status >= 400 && r.status < 500 && r.status !== 429) break
      }
    } catch (e) { last = e.message }
    await new Promise((res) => setTimeout(res, 4000))
  }
  throw new Error(`indexer unavailable: ${last}`)
}

const TOTAL_ONLY = process.argv.includes('--total')
const addr = await addressFrom(flag('address', ''), flag('config', 'config.json'))
const d = await fetchVouchers(addr)

const units = (d.streams || []).map((s) => ({
  instrument: s.instrument,
  source: s.source,
  mints: s.mints,
  vouchers: Number(s.totalUnits) / 1e18,
  firstBlock: s.firstBlock,
  lastBlock: s.lastBlock,
}))
const total = units.reduce((a, b) => a + b.vouchers, 0)
const recent = (d.recent || []).slice(0, 5).map((r) => ({
  block: r.blockNumber,
  vouchers: Number(r.units) / 1e18,
  at: Number.isFinite(Number(r.timestamp))
    ? new Date(Number(r.timestamp)).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '-',
}))

if (AS_JSON) {
  if (TOTAL_ONLY) { console.log(total.toFixed(2)); process.exit(0) }
  console.log(JSON.stringify({ address: addr, finalizedBlock: d.finalizedBlock, total, units, recent }, null, 2))
} else {
  // --total: one number, for a shell that wants to know whether a settlement landed
  if (TOTAL_ONLY) { console.log(total.toFixed(2)); process.exit(0) }
  console.log(`address      ${addr}`)
  console.log(`block         ${d.finalizedBlock} (finalized)`)
  console.log(`vouchers      ${total.toFixed(2)}   from ${units.reduce((a, b) => a + b.mints, 0)} mints`)
  for (const u of units) {
    console.log(`  ${u.source.padEnd(8)} ${u.vouchers.toFixed(2).padStart(10)}  mints ${String(u.mints).padStart(4)}  blocks ${u.firstBlock}..${u.lastBlock}`)
  }
  console.log('last mints:')
  for (const r of recent) console.log(`  ${r.at}  +${r.vouchers}  block ${r.block}`)
}
