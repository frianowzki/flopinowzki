#!/usr/bin/env node
/**
 * flop_pool — ONE node process, SHARDED polkadot api, N concurrent offer sessions.
 *
 * Every standalone session_offer.mjs loads its own @polkadot/api metadata (~250-300 MB RSS);
 * here the metadata is loaded once per SHARD (a WS connection) and sessions share it
 * (AsyncLocalStorage carries per-session args): memory per extra session is a few MB.
 * Sharding spreads sessions over several WS sockets so one socket is not flooded
 * (a single socket stalls around 16+ concurrent sessions).
 *
 * Usage:
 *   FLOP_KEY_PASSWORD=... node pool.mjs --rpc wss://testnet.flop.network \
 *        --jobs jobs.jsonl --concurrency 32 --shards 4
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
const nShards = Math.max(1, Number(flag('shards', '1')))

const profile = getFlopNetworkProfile('testnet')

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

function makeShard() {
  const st = {
    api: null,
    cache: new Map(),
    reconnecting: null,
    async connect() { st.api = await connectOnce() },
    async reconnect() {
      if (!st.reconnecting) {
        st.reconnecting = (async () => {
          try { await st.api.disconnect() } catch {}
          st.api = await connectOnce()
          return st.api
        })().finally(() => { st.reconnecting = null })
      }
      return st.reconnecting
    },
  }
  return st
}

const shards = []
for (let i = 0; i < nShards; i++) shards.push(makeShard())
for (let i = 0; i < shards.length; i++) {
  await shards[i].connect()
  if (i + 1 < shards.length) await new Promise((r) => setTimeout(r, 1500))
}
console.error(`[pool] ${shards.length} shard(s) connected, concurrency=${conc}`)

const started = Date.now()
let done = 0
let running = 0
let queue = []
let seenLines = 0
let rr = 0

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
  const shard = shards[rr++ % shards.length]
  running++
  core.runSession(job.args, job.sid || String(done + 1), shard)
    .then((r) => { if (r) console.log(JSON.stringify({ ...r, sid: job.sid })) })
    .catch((e) => console.log(JSON.stringify({ ok: false, sid: job.sid, error: String(e && e.message || e).slice(0, 200) })))
    .finally(() => {
      running--; done++
      console.error(`[pool ${new Date().toISOString().slice(11, 19)}] done=${done} running=${running} queue=${queue.length} rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`)
      pump()
      maybeExit()
    })
  // stagger starts a bit: a burst of 32 sessions all firing metadata queries at once
  if (running < conc && queue.length) setTimeout(pump, 300)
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
