// chain_tracker.mjs — live on-chain settlement tracker for our wallets.
// Subscribes to new blocks, reads computeChannel.Settled events, maps channel -> agent/escrow
// from chain storage, and appends one JSON line per settlement of OUR wallets to
// /data/workspace/flop/logs/chain-settles.jsonl
//
// state: /data/workspace/flop/chain_tracker_state.json { "last": <block> }
import { ApiPromise, WsProvider } from '@polkadot/api'
import fs from 'node:fs'

const OUT = '/data/workspace/flop/logs/chain-settles.jsonl'
const STATE_FILE = '/data/workspace/flop/chain_tracker_state.json'
const BOARD_LAST = '/data/workspace/flop/board_last.json'
const LOG = '/data/workspace/flop/logs/chain-tracker.log'
const RPCS = ['wss://testnet.flop.network', 'wss://38-9-98-155.sslip.io']
const BACKFILL_BLOCKS = Number(process.env.CHAIN_BACKFILL || 300)

const log = (...a) => {
  const line = `${new Date().toISOString()} ${a.join(' ')}`
  console.log(line)
  try { fs.appendFileSync(LOG, line + '\n') } catch {}
}

function loadOurs() {
  try {
    const b = JSON.parse(fs.readFileSync(BOARD_LAST, 'utf8'))
    const m = {}
    for (const [name, w] of Object.entries(b.wallets || {})) {
      if (w && w.addr) m[w.addr] = name
    }
    return m
  } catch { return {} }
}

const ours = loadOurs()
log('tracker start; our wallets:', Object.keys(ours).length)

let state = { last: 0 }
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch {}

function saveState() {
  try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE) } catch {}
}

let api = null
let head = 0
let processing = false

async function connect() {
  for (let i = 0; i < 20; i++) {
    const url = RPCS[i % RPCS.length]
    try {
      api = await ApiPromise.create({ provider: new WsProvider(url, 2500), noInitWarn: true })
      log('connected', url)
      return true
    } catch (e) {
      log('connect fail', url, String(e.message || e).slice(0, 80))
      await new Promise((r) => setTimeout(r, 5000))
    }
  }
  return false
}

async function processBlock(bn) {
  const hash = await api.rpc.chain.getBlockHash(bn)
  const at = await api.at(hash)
  const evs = await at.query.system.events()
  const ts = (await at.query.timestamp.now()).toNumber()
  for (const rec of evs) {
    const ev = rec.event
    if (ev.section !== 'computeChannel' || ev.method !== 'Settled') continue
    const [chId, minerPaid, burned, aggregateGn, cooperative] = ev.data
    let info = {}
    try {
      const q = await at.query.computeChannel.channels(chId)
      if (q && q.isSome) info = q.unwrap().toJSON() || {}
    } catch {}
    const agent = info.agent || ''
    const gn = Number(aggregateGn.toString())
    const escrow = info.escrow ? Number(BigInt(info.escrow)) / 1e18 : null
    const voucher = escrow != null ? Math.min(escrow, gn * 2e-8) : gn * 2e-8
    const row = {
      block: bn, at: ts, channelId: chId.toString(),
      agent, label: ours[agent] || '', miner: info.miner || '',
      gn, escrowFlop: escrow, voucher: Number(voucher.toFixed(6)),
      minerPaidFlop: Number(minerPaid.toString()) / 1e18,
      burnedFlop: Number(burned.toString()) / 1e18,
      cooperative: Boolean(cooperative.toString() === 'true' || cooperative === true),
      ts: Date.now(),
    }
    if (ours[agent]) {
      try { fs.appendFileSync(OUT, JSON.stringify(row) + '\n') } catch (e) { log('append fail', String(e)) }
      log('settle', ours[agent], 'gn', gn, 'voucher', voucher.toFixed(4), 'blk', bn)
    }
  }
}

async function main() {
  if (!(await connect())) { log('could not connect'); process.exit(1) }
  head = (await api.rpc.chain.getHeader()).number.toNumber()
  if (!state.last) state.last = Math.max(0, head - BACKFILL_BLOCKS)
  log('head', head, 'last', state.last)

  // catch up first
  for (let bn = state.last + 1; bn <= head; bn++) {
    // stop at the first failed block: continuing would move state.last past it and lose its settlements
    try { await processBlock(bn); state.last = bn; if (bn % 50 === 0) saveState() } catch (e) { log('block error', bn, String(e.message || e).slice(0, 80)); break }
  }
  saveState()
  log('caught up to', head)

  // live subscription — H-15: re-subscribe on every reconnect and attach the disconnect
  // handler to the new api (before: the first reconnect left the tracker alive but deaf)
  const subscribe = async () => {
    await api.rpc.chain.subscribeNewHeads(async (h) => {
      const n = h.number.toNumber()
      if (n <= state.last) return
      if (processing) return
      processing = true
      try {
        for (let bn = state.last + 1; bn <= n; bn++) {
          await processBlock(bn)
          state.last = bn
        }
        saveState()
      } catch (e) {
        log('live error', String(e.message || e).slice(0, 120))
      } finally {
        processing = false
      }
    })
    api.on('disconnected', async () => {
      log('RPC disconnected — reconnecting')
      try {
        if (await connect()) {
          const h = (await api.rpc.chain.getHeader()).number.toNumber()
          if (h > state.last) {
            for (let bn = state.last + 1; bn <= h; bn++) { await processBlock(bn); state.last = bn }
            saveState()
          }
          await subscribe()
          log('re-subscribed')
        }
      } catch (e) { log('reconnect failed', String(e.message || e).slice(0, 120)) }
    })
  }
  await subscribe()
  log('subscribed')
}

main().catch((e) => { log('fatal', String(e.stack || e).slice(0, 300)); process.exit(1) })
