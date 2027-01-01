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
// spend.mjs — one paid session per wallet per round, on a miner that proves it is alive.
//   node spend.mjs --config config.json            (loop forever)
//   node spend.mjs --config config.json --rounds 1 (one round, then exit)
//   node spend.mjs --config config.json --wallet w1
import { randomBytes } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { join } from 'node:path'
import { verifyInfoProof } from './proof.mjs'
import { loadConfig, connect, password, log, proxiedFetch, readState, writeState, run, sleep, HERE, takeLock, dropLock } from './common.mjs'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const cfg = loadConfig(flag('config', 'config.json'))
const rounds = Number(flag('rounds', '0'))
const DRY = args.includes('--dry-run')
const only = flag('wallet', '')
// a string in "models" is a single choice, not a crash: models.join used to throw
const MODEL_CFG = Array.isArray(cfg.models) && cfg.models.length
  ? cfg.models
  : [cfg.models || cfg.model || 'auto']
// "auto" = ask the directories which models have a live worker right now, best score first
const AUTO = MODEL_CFG.length === 1 && /^auto$/i.test(String(MODEL_CFG[0]))
const MODEL_RANK = cfg.modelRank || ['32b', '14b', '8b', '4b']
// C8 (audit 26-P1B): a non-numeric config value must fall back to the safe default, never NaN
const numOr = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d }
const ESCROW = numOr(cfg.escrow, 10)
const FEE_CEILING = numOr(cfg.feeCeiling, 100)
const ESCROW_MAX = numOr(cfg.escrowMax, 10)
const TOKENS = numOr(cfg.tokens, 1024)
const TIMEOUT = numOr(cfg.sessionTimeout, 1800)
const RPC = cfg.rpc || 'wss://testnet.flop.network'
const PAUSE = numOr(cfg.pauseSeconds, 30)
// one round must NOT keep opening sessions until the pool is exhausted: every attempt pays a fee
// even when the miner never produces compute, so a round is capped (default 3 tries)
// F-02: Number('three') = NaN and Math.max(1, NaN) = NaN — the cap would vanish silently
const _mtRaw = Number(cfg.maxTriesPerRound)
const MAX_TRIES = Number.isFinite(_mtRaw) && _mtRaw >= 1 ? Math.min(50, Math.floor(_mtRaw)) : 3
// sharding: several workers must not chase the same cheapest miner. Worker i takes the slice
// where crc32(miner) % shards == i; a slice thinner than 3 candidates falls back to the full pool
// so a small pool never leaves a worker idle.
const SHARD = cfg.shard === undefined || cfg.shard === null ? 0 : Number(cfg.shard)
const SHARDS = Number(cfg.shards || 1)

function crc32(str) {
  let c = -1
  for (let i = 0; i < str.length; i++) {
    let x = (c ^ str.charCodeAt(i)) & 0xff
    for (let k = 0; k < 8; k++) x = x & 1 ? (x >>> 1) ^ 0xedb88320 : x >>> 1
    c = (c >>> 8) ^ x
  }
  return (c ^ -1) >>> 0
}
const wallets = cfg.wallets.filter((w) => !only || w.name === only)
// --dry-run only probes miners, so it must work before a wallet exists: a proxy-less stub
// stands in for the wallet in that case
if (!wallets.length && DRY) wallets.push({ name: 'scan', dir: HERE, proxy: '' })
if (!wallets.length) {
  console.error(only ? `no wallet named "${only}" in config` : 'no wallets in config')
  process.exit(1)
}

const DIRS = cfg.directories || [
  'https://flopmesh.com/api/miners',
  'https://flop.tensormesh.app/api/miners',
  'https://live.138-201-203-184.sslip.io/api/miners',
  'https://hayesfloptribe.com/api/miners',
  'https://m1.flop.outcrop.vc/api/miners',
]

// H-2: directory rows are untrusted input. Only https on 443, no creds, public address (checked
// against DNS answers, not just IP literals), so a poisoned directory cannot make us POST to
// 127.0.0.1 / link-local metadata.
function isPrivateIp(ip) {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase()
    return v === '::1' || v === '::' || v.startsWith('fe80') || /^f[cd]/.test(v) || v.startsWith('::ffff:127.') || /^::ffff:(10|127|169\.254|192\.168)\./.test(v)
  }
  return /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
}

async function publicHttpsOrigin(raw) {
  try {
    const u = new URL(String(raw))
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null
    const h = u.hostname.toLowerCase()
    if (!h.includes('.') || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return null
    const addrs = isIP(h) ? [{ address: h }] : await lookup(h, { all: true, verbatim: true })
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return null
    return (u.origin + u.pathname.replace(/\/$/, '')).replace(/\/$/, '')
  } catch { return null }
}

async function catalog(w, model) {
  const seen = new Map()
  for (const url of DIRS) {
    try {
      const r = await proxiedFetch(w, url, { headers: { 'user-agent': 'flop-farm/2' }, timeoutMs: 20000 })
      const d = await r.json()
      for (const row of (Array.isArray(d) ? d : d.data || [])) {
        const epRaw = (row.endpoint || row.endpointAdUrl || '').replace(/\/$/, '')
        const rowModel = row.model || row.modelId
        if (!epRaw || !row.miner || !rowModel) continue
        if (model && rowModel !== model) continue
        const ep = await publicHttpsOrigin(epRaw)
        if (!ep) { if (process.env.FLOP_DEBUG) console.error(`endpoint rejected: ${epRaw}`); continue }
        const floor = Number(row.minEscrowFlop || row.min_escrow_flop || 0)
        if (floor > ESCROW_MAX) continue
        seen.set(row.miner, { miner: row.miner, endpoint: ep, model: rowModel, floor })
      }
    } catch (e) {
      if (process.env.FLOP_DEBUG) console.error(`directory failed: ${url} — ${e.message}`)
    }
  }
  return [...seen.values()]
}

async function ready(w, m) {
  try {
    const challenge = randomBytes(32).toString('hex')
    const r = await proxiedFetch(w, `${m.endpoint}/session/info-proof`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge }), timeoutMs: 8000, redirect: 'error',
    })
    if (!r.ok) return false
    const proof = await r.json()
    // a static JSON body used to pass the gates; the signature over the fresh challenge cannot
    const v = await verifyInfoProof(proof, { challenge, miner: m.miner, model: m.model || undefined })
    if (!v.ok) { if (process.env.FLOP_DEBUG) console.error(`${m.endpoint}: ${v.reason}`); return false }
    const off = await proxiedFetch(w, `${m.endpoint}/session/offer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 8000, redirect: 'error',
    })
    if (off.status !== 200) return false
    // C-04: bind the proof's enclave key to the endpoint's own signed offer (a poisoned directory
    // could point at an attacker endpoint that signs with its own enclave key)
    let oj = null
    try { oj = await off.json() } catch {}
    if (!oj || !oj.offer) return false
    if (String(oj.offer.miner || '') !== String(m.miner)) return false
    const _ek = (x) => String(x || '').toLowerCase()
    if (!_ek(v.enclaveKey) || _ek(oj.offer.enclaveKey) !== _ek(v.enclaveKey)) return false
    return true
  } catch { return false }
}

const PROMPTS = [
  'Explain how a write-ahead log survives a crash between fsync and checkpoint commit, with the recovery steps in order.',
  'Compare optimistic and pessimistic concurrency control for a ledger that must stay consistent across three regions.',
  'Walk through debugging a p99 latency regression in a service that only appears under 40k requests per second.',
  'Describe a rollback plan for a schema migration that has already run on half the shards.',
  'Design an idempotency layer for a payments API that must tolerate client retries and network partitions.',
]

async function spendOne(w) {
  roundTries = 0
  const st = readState(w, 'spend')
  const fails = st.fails || {}
  const models = AUTO ? await discoverModels(w) : MODEL_CFG
  if (!models.length) { log(w, 'spend', 'no model currently has a live worker'); return false }
  log(w, 'spend', `model order: ${models.join(' -> ')}`)
  for (const model of models) {
    if (roundTries >= MAX_TRIES) { log(w, 'spend', `round cap reached (${MAX_TRIES} tries) — stopping here`); break }
    const cat = await catalog(w, model)
    const usable = cat.filter((m) => (fails[`${model}:${m.miner}`] || 0) < 2)
    let pool = usable
    if (SHARDS > 1 && SHARD >= 0) {
      const slice = usable.filter((m) => crc32(m.miner) % SHARDS === SHARD)
      pool = slice.length >= 3 ? slice : usable
    }
    log(w, 'spend', `${model}: ${cat.length} endpoint(s), ${usable.length} usable, ${pool.length} in this worker's slice`)
    const _tm = await tryModel(w, model, pool, fails)
    if (_tm === true) return true
    if (_tm === 'unknown') { log(w, 'spend', 'UNKNOWN — round stopped for reconciliation (no further spend this round)'); return false }
  }
  log(w, 'spend', 'no verified miner with a free slot this round')
  return false
}

async function discoverModels(w) {
  const found = new Map()
  for (const url of DIRS) {
    try {
      const r = await proxiedFetch(w, url, { headers: { 'user-agent': 'flop-farm/2' }, timeoutMs: 20000 })
      const d = await r.json()
      for (const row of (Array.isArray(d) ? d : d.data || [])) {
        const model = row.model || row.modelId
        const ep = row.endpoint || row.endpointAdUrl
        if (!model || !ep || !row.miner) continue
        if (!found.has(model)) found.set(model, new Map())
        found.get(model).set(row.miner, 1)
      }
    } catch { /* try the next directory */ }
  }
  const scored = [...found.entries()].map(([model, miners]) => {
    const rank = MODEL_RANK.findIndex((r) => model.includes(r))
    return { model, count: miners.size, rank: rank < 0 ? MODEL_RANK.length : rank }
  })
  scored.sort((a, b) => a.rank - b.rank || b.count - a.count)
  return scored.slice(0, 4).map((s) => s.model)
}

let roundTries = 0   // attempts made in this round, across all models

async function tryModel(w, model, usable, fails) {
  // the counters live in this function's own state read: reading it in spendOne and using it here
  // threw ReferenceError after every session, which killed the worker before it could record a
  // strike or a settle
  const st = readState(w, 'spend')
  for (const m of usable.slice(0, 12)) {
    if (roundTries >= MAX_TRIES) break   // the cap is reported once, by spendOne
    if (!(await ready(w, m))) { log(w, 'spend', `skip ${m.endpoint} — no live proof/offer`); continue }
    // the documented ceiling must be enforced here too, not only as a candidate filter
    const escrow = Math.min(ESCROW_MAX, Math.max(ESCROW, Number.isFinite(m.floor) ? m.floor : ESCROW))
    log(w, 'spend', `session on ${m.endpoint} escrow ${escrow} (floor ${m.floor}) tokens ${TOKENS}`)
    const prompt = cfg.prompt || PROMPTS[Math.floor(Math.random() * PROMPTS.length)]
    // C2: persist the intent BEFORE paying, so a crash mid-session is reconcilable
    const _intent = { at: Date.now(), miner: m.miner, endpoint: m.endpoint, model: m.model || model, escrow, state: 'INTENT' }
    writeState(w, 'intent', _intent)
    const r = await run(process.execPath, [join(HERE, 'session.mjs'),
      '--keystore', w.keystore, '--miner', m.miner, '--endpoint', m.endpoint,
      '--model', m.model || model, '--escrow', String(escrow), '--max-tokens', String(TOKENS),
      '--fee-ceiling', String(FEE_CEILING), '--duration', String(Math.max(1200, TIMEOUT + 120)), '--timeout', String(TIMEOUT),
      '--via', 'force', '--rpc', RPC, '--prompt', prompt,
    ], { FLOP_KEY_PASSWORD: password(w) }, (TIMEOUT + 300) * 1000, (line) => {
      if (/settle|channel|error|timeout/i.test(line)) log(w, 'spend', '  ' + line.trim().slice(0, 200))
    })
    roundTries++
    // session.mjs prints one JSON object per outcome. The old check looked for a literal "channel"
    // key, which the child never emits (it prints channelId), so every session counted as a failure
    // and every miner was struck out for succeeding.
    let result = null
    for (const line of r.out.split('\n').reverse()) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      try { result = JSON.parse(t); break } catch { /* keep looking */ }
    }
    const _sh = result && result.settlement && result.settlement.txHash
    const settled = Boolean(result && result.ok && typeof _sh === 'string' && /^0x[0-9a-f]{64}$/i.test(_sh))
    writeState(w, 'intent', { ..._intent, state: settled ? 'SETTLED' : 'UNKNOWN', txHash: settled ? _sh : null,
      channelId: (result && result.channelId) || null, at: Date.now() })
    if (result && result.ok && !settled) log(w, 'spend', 'ok:true without a settle txHash — counted as NOT settled (C1)')
    const key = `${model}:${m.miner}`
    fails[key] = settled ? 0 : (fails[key] || 0) + 1
    st.fails = fails
    st.sessions = (st.sessions || 0) + 1
    st.settled = (st.settled || 0) + (settled ? 1 : 0)
    writeState(w, 'spend', st)
    log(w, 'spend', settled
      ? `SETTLED (${st.settled}/${st.sessions})`
      : `no settle (${st.settled}/${st.sessions}) — strike ${fails[key]}/2 for ${m.miner.slice(0, 8)}`)
    if (settled) return true
    // F-02/A3-C3: anything that might have submitted a tx is ambiguous; stop the whole round
    // (not just this miner/model) until reconciled. Only a clean, parsed failure with no channel
    // (`result && !result.channelId` and exit code 0/1) may continue to another miner.
    const _cid = result && (result.channelId || (result.prepared && result.prepared.channelId) || (result.reconcile && result.reconcile.channelId))
    const _ambiguous = !result || r.code === null ||
      result.code === 'UNKNOWN' || result.state === 'UNKNOWN_TIMEOUT' ||
      result.code === 'UNSETTLED_NO_PROOF' || (result.ok === true && !settled) ||
      Boolean(_cid && !settled)
    if (_ambiguous) {
      log(w, 'spend', 'ambiguous/UNKNOWN outcome — stopping the round to reconcile before spending again')
      return 'unknown'
    }
  }
  return false
}

if (DRY) {
  for (const w of wallets) {
    const models = AUTO ? await discoverModels(w) : MODEL_CFG
    log(w, 'spend', `model order: ${models.join(' -> ')}`)
    for (const model of models) {
      const cat = await catalog(w, model)
      let readyNow = 0
      for (const m of cat.slice(0, 6)) {
        const live = await ready(w, m)
        if (live) readyNow++
        log(w, 'spend', `  ${live ? 'READY' : 'skip '} ${model} @ ${m.endpoint} floor ${m.floor}`)
      }
      log(w, 'spend', `${model}: ${cat.length} endpoint(s), ${readyNow} ready in sample`)
    }
  }
  process.exit(0)
}

// balance guard: never open a session a wallet cannot cover plus one more fee
let api = null
let apiPromise = null
const addresses = new Map()

async function freeFlop(addr) {
  // two wallets asking at the same time used to open two connections, one of them leaked
  if (!api) {
    if (!apiPromise) apiPromise = connect(RPC).catch((e) => { apiPromise = null; throw e })
    api = await apiPromise
  }
  const a = await api.query.system.account(addr)
  return Number(a.data.free.toString()) / 1e18
}

async function addressOf(w) {
  if (addresses.has(w.name)) return addresses.get(w.name)
  await cryptoWaitReady()
  const json = JSON.parse(readFileSync(w.keystore, 'utf8'))
  if (json.address) {            // clear in the keystore: no need to unlock just for the address
    addresses.set(w.name, json.address)
    return json.address
  }
  const pair = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromJson(json)
  pair.decodePkcs8(password(w))
  addresses.set(w.name, pair.address)
  return pair.address
}

let n = 0
do {
  n++
  for (const w of wallets) {
    if (!existsSync(w.keystore)) { log(w, 'spend', `keystore missing: ${w.keystore}`); continue }
    if (!takeLock(w, 'wallet')) { log(w, 'spend', 'another instance is running for this wallet — skip'); continue }
    try {
      // the pre-flight balance check protects a wallet from opening a session it cannot pay for;
      // set "requireBalance": false only when something outside this script funds the wallet
      if (cfg.requireBalance !== false) {
        const free = await freeFlop(await addressOf(w))
        if (free < ESCROW_MAX + 2) { log(w, 'spend', `skip: only ${free.toFixed(2)} FLOP free, need ${(ESCROW_MAX + 2).toFixed(2)}`); continue }
      }
      await spendOne(w)
    } finally {
      dropLock(w, 'wallet')
    }
  }
  if (rounds && n >= rounds) break
  await sleep(PAUSE * 1000)
} while (true)

// freeFlop() opened a long-lived ApiPromise; without this the socket keeps Node alive and
// `spend.mjs --rounds N` hangs forever after finishing its work
if (apiPromise) { try { const api = await apiPromise; await api.disconnect() } catch {} }
