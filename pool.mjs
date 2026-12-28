#!/usr/bin/env node
/**
 * flop_pool — ONE node process + ONE polkadot api, N concurrent offer sessions.
 *
 * Why: every standalone session_offer.mjs loads its own @polkadot/api metadata (~250-300 MB RSS),
 * so an 8 GB box tops out at ~15-20 sessions. Here the api/metadata is loaded once and the
 * sessions share it (AsyncLocalStorage keeps per-session args): memory per extra session is
 * a few MB instead of ~300 MB.
 *
 * Usage:
 *   FLOP_KEY_PASSWORD=... node pool.mjs --rpc wss://testnet.flop.network \
 *        --jobs jobs.jsonl --concurrency 16
 * jobs.jsonl: one JSON object per line  {"sid":"a1","args":["--keystore",...,"--miner",...,"--endpoint",...,"--model",...,
 *             "--turns","20","--duration","2400","--escrow","6.31","--max-tokens","256","--prompt-file",...,"--timeout","4560",
 *             "--fee-ceiling","120","--wait-capacity","1","--indexer","https://mailbox.testnet.flop.network"]}
 */
import { readFileSync, existsSync, watchFile } from 'node:fs'
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'

globalThis.__FLOP_POOL__ = true
const core = await import('./session_core.mjs')

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }

const rpc = flag('rpc', 'wss://testnet.flop.network')
const jobsFile = flag('jobs', '')
const conc = Math.max(1, Number(flag('concurrency', '8')))

const profile = getFlopNetworkProfile('testnet')

// a shared api means an RPC timeout must never take the whole pool down:
// swallow the ws 'No response received from RPC endpoint in 60s' class of errors and reconnect once
process.on('uncaughtException', (e) => {
  console.error(`[pool ${new Date().toISOString().slice(11, 19)}] uncaught: ${String((e && e.message) || e).slice(0, 140)}`)
})
process.on('unhandledRejection', (e) => {
  console.error(`[pool ${new Date().toISOString().slice(11, 19)}] unhandledRejection: ${String((e && e.message) || e).slice(0, 140)}`)
})

async function connectOnce() {
  for (let i = 0; ; i++) {
    try {
      const p = connectFlopApi(rpc, undefined, { expectedGenesisHash: profile.expectedGenesisHash })
      return await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout 25s')), 25000))])
    } catch (e) {
      console.error(`[pool] connect failed (${i + 1}): ${String((e && e.message) || e).slice(0, 110)}`)
      if (i >= 30) throw e
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
}

let api = await connectOnce()
let reconnecting = null
const shared = {
  get api() { return api },
  cache: new Map(),
  async reconnect() {
    if (!reconnecting) {
      reconnecting = (async () => {
        try { await api.disconnect() } catch {}
        api = await connectOnce()
        return api
      })().finally(() => { reconnecting = null })
    }
    return reconnecting
  },
}
core.setShared(shared)

const started = Date.now()
let done = 0
let running = 0
let queue = []
let seenLines = 0

function loadJobs() {
  if (!jobsFile || !existsSync(jobsFile)) return
  const lines = readFileSync(jobsFile, 'utf8').split('\n').filter((l) => l.trim())
  for (let i = seenLines; i < lines.length; i++) {
    try {
      const j = JSON.parse(lines[i])
      if (j && Array.isArray(j.args)) queue.push(j)
    } catch {}
  }
  seenLines = lines.length
}

function pump() {
  if (running >= conc || !queue.length) return
  const job = queue.shift()
  running++
  core.runSession(job.args, job.sid || String(done + 1))
    .then((r) => { if (r) console.log(JSON.stringify({ ...r, sid: job.sid })) })
    .catch((e) => console.log(JSON.stringify({ ok: false, sid: job.sid, error: String(e && e.message || e).slice(0, 200) })))
    .finally(() => {
      running--; done++
      console.error(`[pool ${new Date().toISOString().slice(11, 19)}] done=${done} running=${running} queue=${queue.length} rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`)
      pump()
      maybeExit()
    })
  // stagger starts: 32 sessions all doing heavy metadata queries at once choke the single WS
  if (running < conc && queue.length) setTimeout(pump, 400)
}

function maybeExit() {
  if (flag('watch', '0') === '1') return
  if (running === 0 && queue.length === 0) {
    console.error(`[pool] all done: ${done} sessions in ${((Date.now() - started) / 1000).toFixed(0)}s rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`)
    setTimeout(() => process.exit(0), 500)
  }
}

if (!jobsFile) { console.error('pool: --jobs <file.jsonl> required'); process.exit(2) }
loadJobs()
pump()
maybeExit()
if (flag('watch', '0') === '1') {
  watchFile(jobsFile, { interval: 2000 }, () => { loadJobs(); pump() })
  setInterval(() => { loadJobs(); pump() }, 5000).unref()
}
