// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// journal.mjs — remember a round whose settlement we could not confirm, so a late mint can still
// be credited to the right miner.
//
// The client gives up long before the chain does: mints have been observed 5-30 minutes after the
// round was written off. Parking the miner immediately throws away a good one, and never parking
// it keeps sending work to a bad one. So each unsettled round is journalled with the voucher total
// it started from; reconcile.sh later asks the chain whether that total moved and settles the debt.
//
//   node journal.mjs add <miner> <endpoint> <voucherBefore>
//   node journal.mjs list
//   node journal.mjs drop <index>
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const FILE = join(STATE, 'miner-pending.json')
const KEEP_MS = 6 * 60 * 60 * 1000   // a settlement older than this is not coming

const load = () => {
  if (!existsSync(FILE)) return []
  try { const a = JSON.parse(readFileSync(FILE, 'utf8')); return Array.isArray(a) ? a : [] }
  catch { return [] }
}
const save = (a) => {
  mkdirSync(dirname(FILE), { recursive: true })   // FLOP_STATE may not exist yet
  const tmp = `${FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(a, null, 1))
  renameSync(tmp, FILE)
}

const [cmd, ...rest] = process.argv.slice(2)
const now = Date.now()
let list = load().filter((e) => now - Number(e.at || 0) < KEEP_MS)

if (cmd === 'add') {
  const [miner, endpoint, before] = rest
  if (!miner) { console.error('usage: journal.mjs add <miner> <endpoint> <voucherBefore>'); process.exit(2) }
  list.push({ miner, endpoint, before: Number(before || 0), at: now })
  save(list)
  process.exit(0)
}
if (cmd === 'drop' && rest[0] !== undefined) {
  // NaN or a negative index used to splice whatever happened to be at 0 or the tail
  const idx = Number(rest[0])
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
    console.error(`drop: index ${rest[0]} is not an entry (0..${list.length - 1})`)
    process.exit(2)
  }
  list.splice(idx, 1)
  save(list)
  process.exit(0)
}
if (cmd === 'list') {
  save(list)
  for (const e of list) console.log(`${e.miner}|${e.endpoint}|${e.before}|${e.at}`)
  process.exit(0)
}
console.error('usage: journal.mjs add|list|drop')
process.exit(2)
