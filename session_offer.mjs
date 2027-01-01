#!/usr/bin/env node
/**
 * flop_farmOS — offer-open multi-turn session (recipe: 1 channel, N turns, same prompt every turn).
 * Author & maintainer: @frianowzki
 *
 * Opens the channel with the miner's SIGNED OFFER (openChannelWithOffer, not force-open), then
 * sends the same text every turn (context resets), max_tokens small, waits for the calibrated
 * allowance (gn <= cap * elapsed blocks) and closes cooperatively.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, statSync, renameSync, existsSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto'
import { u8aToHex, hexToU8a } from '@polkadot/util'
import { connectFlopApi, getFlopNetworkProfile, computeChannel } from '@flop-labs/sdk'
import { createDirectSessionRuntime } from './node_modules/@flop-labs/sdk/dist/compute-channel/direct-session-chain.js'
import { requestSessionInfoProof } from './node_modules/@flop-labs/sdk/dist/compute-channel/peer-info.js'
import { offerFromRow } from './node_modules/@flop-labs/sdk/dist/compute-channel/offer-row.js'
import { isAuthRejected, isPoolDrop1016, tipCapFlop, TIP_HARD_CAP_FLOP } from './session_rules.mjs'
import { writeSecretAtomic } from './secure_fs.mjs'
import { verifyInfoProof } from './proof.mjs'
import { acquireWalletFlock } from './wallet_lock.mjs'

const { ChannelSession, SessionKey, encodeChatTurnEnvelope, forceSettlePayable, signOfferAcceptance } = computeChannel
process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '90000'

const HERE = dirname(fileURLToPath(import.meta.url))
const _SROOT = process.env.FLOP_STATE || HERE
const STATE = /\/state\/?$/.test(_SROOT) ? _SROOT.replace(/\/$/, '') : join(_SROOT, 'state')  // C1: FLOP_STATE is the root; state lives in <root>/state
const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const parseFlop = (s) => {
  const str = String(s).trim()
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`not a FLOP amount: ${str}`)
  const [whole, frac = ''] = str.split('.')
  return BigInt(whole) * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18))
}
const eqU8 = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0
const log = (m) => console.error(`[session_offer ${new Date().toISOString().slice(11, 19)}] ${m}`)
const out = (o) => console.log(JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() : v)))

async function connectWithRetry(rpc, opts) {
  let last
  for (let i = 0; i < 8; i++) {
    try { return await connectFlopApi(rpc, undefined, opts) } catch (e) {
      last = e
      const msg = String(e?.message || e)
      if (i === 7 || !/RPC unreachable|non-101|WebSocket|closed/i.test(msg)) throw e
      log(`rpc connect retry ${i + 2}/8: ${msg.slice(0, 90)}`)
      await new Promise((r) => setTimeout(r, 1500 + i * 1000))
    }
  }
  throw last
}


// RPC failover: the Cloudflare-fronted wss drops sockets (1006 / "WebSocket is not connected").
// Try the official wss first, then the official HTTPS JSON-RPC, then any FLOP_RPC_LIST entries.
const RPC_LIST = (() => {
  const env = String(process.env.FLOP_RPC_LIST || '').split(',').map((x) => x.trim()).filter(Boolean)
  const given = flag('rpc', '')
  const defaults = [
    'wss://testnet.flop.network',                       // official wss
    'https://testnet.flop.network',                     // official HTTP JSON-RPC
    'https://flop.rpc.testnet.cumulo.me',               // Cumulo validator archive (public, safe methods)
    'https://flop-testnet.api.onfinality.io/public',    // OnFinality public RPC
  ]
  return [...new Set([...(given ? [given] : []), ...(env.length ? env : []), ...defaults])]
})()
let rpcIdx = 0
const rpcUrl = (i) => RPC_LIST[i % RPC_LIST.length]
async function connectRpc(opts) {
  let last
  for (let i = 0; i < RPC_LIST.length; i++) {
    const url = rpcUrl(rpcIdx + i)
    try { return await connectWithRetry(url, opts) } catch (e) {
      last = e
      log(`rpc ${url.slice(0, 44)} failed: ${String(e?.message || e).slice(0, 80)}`)
    }
  }
  throw last
}

const PRECISIONS = ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed']

async function resolveIdentityManual(api, model, polIdx) {
  const reg = api.query.modelRegistry
  const ents = await reg.models.entries()
  const out = []
  for (const [k, raw] of ents) {
    if (!raw.isSome) continue
    const modelHash = k.args[0]
    const mh = u8aToHex(modelHash)
    const e = raw.unwrap()
    let name = String(e.modelName ?? (e.get ? e.get('modelName') : '') ?? '')
    if (name.startsWith('0x')) { try { name = Buffer.from(name.slice(2), 'hex').toString('utf8') } catch {} }
    const match = mh.toLowerCase() === model.toLowerCase() || name.toLowerCase() === model.toLowerCase()
      || name.split('/').pop().toLowerCase() === model.split('/').pop().toLowerCase()
    if (!match) continue
    const pol = await reg.allowedDecodePolicies(modelHash)
    const allowed = pol.isSome ? Array.from(pol.unwrap(), (b) => u8aToHex(b)) : []
    if (!allowed.length) continue
    const choose = allowed[Math.min(Math.max(0, polIdx), allowed.length - 1)]
    const decodePolicyHash = hexToU8a(choose)
    for (const pr of e.supportedPrecisions) {
      const code = PRECISIONS.indexOf(String(pr).toUpperCase())
      if (code < 0) continue
      const root = await reg.measuredRoots(modelHash, PRECISIONS[code])
      if (!root.isSome) continue
      out.push({ requestedSlug: model, registryModel: name, modelHash, measuredRoot: root.unwrap(), decodePolicyHash, precision: code })
    }
  }
  if (out.length !== 1) throw new Error('manual identity ambiguous: ' + out.length)
  return out[0]
}

async function main() {
  await cryptoWaitReady()
  const profile = getFlopNetworkProfile('testnet')
  let api = await connectRpc({ expectedGenesisHash: profile.expectedGenesisHash })
  const started = Date.now()
  let session = null
  let channelId = null
  // A3-C1: declared in main() scope — the catch/salvage path also calls it
    const _settleProof = async (cid) => {
      try {
        const _fh = await api.rpc.chain.getFinalizedHead()
        const _raw = await api.at(_fh).then((a) => a.query.computeChannel.channels(cid))
        const _j = _raw && _raw.toJSON ? _raw.toJSON() : null
        const _st = _j && _j.state ? (typeof _j.state === 'string' ? _j.state : String(Object.keys(_j.state)[0] || '')) : ''
        return { state: _st, closed: /closed|settled/i.test(_st), finalized: true }
      } catch (e) {
        log('settle proof query failed: ' + String(e?.message || e).slice(0, 80))
        return null
      }
    }
  let salvageSettle = null
  let openLockDir = null
  let openLockHeld = false
  let openFlock = null
  // release only a lock this process owns. The old finally removed the directory unconditionally,
  // which deleted the lock of whichever session held it.
  const releaseOpenLock = () => {
    if (!openLockHeld || !openLockDir) return
    openLockHeld = false
    // C-4: remove the marker while we still hold the kernel lock (after release another process
    // could grab the flock and create its own marker — deleting it then would hand the wallet
    // to a second session). Only delete a marker that carries our pid.
    try {
      const _owner = Number(readFileSync(join(openLockDir, 'pid'), 'utf8').trim())
      if (_owner === process.pid) rmSync(openLockDir, { recursive: true, force: true })
    } catch { /* pid unreadable -> not provably ours: leave the marker */ }
    try { if (openFlock) openFlock.release() } catch {}
    openFlock = null
  }
  try {
    let miner = flag('miner'), endpoint = flag('endpoint'), model = flag('model')
    if (endpoint) {
      // H-07: the --endpoint flag is used raw on every probe/offer call — apply the same policy
      endpoint = safeEndpoint(String(endpoint)) || ''
      if (!endpoint) throw new Error('--endpoint rejected (must be a public https origin on 443)')
    }
    let prompt = readFileSync(flag('prompt-file'), 'utf8')
    let MODELN = 'qwen/qwen3-14b'
    try { MODELN = String(flag('model') || MODELN) } catch (e) {}
    const GF = MODELN.includes('32b') ? 3.5 : 1
    if (GF !== 1) {
      // 32B context is smaller: cap prompt at ~30k tokens (3.756 chars/token measured on prompt-vyn)
      const cap = Math.floor(30000 * 3.756)
      if (prompt.length > cap) prompt = prompt.slice(0, cap)
    }
    // H-12: every numeric flag is validated (NaN / 0 / absurd values used to reach the signer)
    const _posInt = (v, d, max) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? Math.min(n, max) : d }
    let turns = _posInt(flag('turns', '3'), 3, 1024)
    const maxTokens = _posInt(flag('max-tokens', '256'), 256, 1024)
    let maxFlop = parseFlop(flag('escrow', '0.5'))
    let durationSec = _posInt(flag('duration', '1200'), 1200, 86400)
    const _feeC = Number(flag('fee-ceiling', '120'))
    const feeCeiling = Number.isFinite(_feeC) && _feeC > 0 && _feeC <= 200 ? _feeC : 120
    const timeoutMs = _posInt(flag('timeout', '2100'), 2100, 7200) * 1000
    let password = process.env.FLOP_KEY_PASSWORD
    const _pf = flag('passfile', process.env.FLOP_PASSFILE || '')
    if (!password && _pf) {
      try { password = readFileSync(_pf, 'utf8').trim() } catch (e) { throw new Error('cannot read --passfile: ' + _pf) }
    }
    if (!password) throw new Error('FLOP_KEY_PASSWORD missing (or pass --passfile)')

    const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
    const account = keyring.addFromJson(JSON.parse(readFileSync(flag('keystore', 'my-wallet.json'), 'utf8')))
    account.decodePkcs8(password)
    const before = (await api.query.system.account(account.address)).data.free.toBigInt()
    const multRaw = await api.query.transactionPayment.nextFeeMultiplier()
    const feeAt = Number(multRaw.toString()) / 1e18
    if (feeAt > feeCeiling) throw new Error(`fee multiplier ${feeAt.toFixed(2)}x above ceiling ${feeCeiling}x`)

    const mkRt = () => createDirectSessionRuntime({
      api, signer: account, miner, model, maxFlop,
      maxDurationSeconds: durationSec, via: 'offer', endpoint,
      indexerUrl: flag('indexer', 'https://mailbox.testnet.flop.network'),
      maxFeeMultiplierRaw: BigInt(Math.round(feeCeiling)) * 10n ** 18n,
    })
    let rt = await mkRt()
    // the Cloudflare-fronted wss drops the socket now and then: rebuild provider + runtime instead of giving up
    const reconnect = async () => {
      log('rpc reconnect: rebuilding provider')
      try { await api.disconnect() } catch (e) {}
      rpcIdx = (rpcIdx + 1) % RPC_LIST.length   // failover to the next endpoint
      api = await connectRpc({ expectedGenesisHash: profile.expectedGenesisHash })
      rt = await mkRt()
      // a fresh runtime has no session-auth challenge until rt.info() runs; without it the
      // cooperative close throws "miner did not advertise a session authentication challenge"
      try {
        if (channelId && key && openedCh) await rt.info(channelId, key, openedCh.enclaveKey)
      } catch (e) {
        // chain reconnect itself succeeded; a miner-side 401 here must NOT abort the reconnect,
        // otherwise the force-close path has no working chain link (deep audit close-401 loop)
        log('post-reconnect info failed: ' + String(e?.message || e).slice(0, 90))
      }
      // session.cfg.chain still points at the OLD (disconnected) api -> force close would fail
      try { if (session && session.cfg) session.cfg.chain = rt.chain } catch {}
      log('rpc reconnected')
    }
    let identity
    try { identity = await rt.resolveIdentity() } catch (e) {
      const pi = flag('policy-index', '')
      if (pi === '') throw e
      identity = await resolveIdentityManual(api, model, Number(pi))
      log(`manual identity: policy-index ${pi} prec ${identity.precision} hash ${u8aToHex(identity.modelHash).slice(0, 12)}`)
    }
    let modelReq = (identity && identity.registryModel) || model
    const request0 = { version: 'flop.chat-turn.v1', model: modelReq, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }
    encodeChatTurnEnvelope(request0)

    const offersWithRetry = async () => {
      for (let i = 0; i < 14; i++) {
        try {
          let base = []
          try { base = (await rt.offers(identity)) || [] } catch (e0) { const _om = String(e0?.message || e0).slice(0, 90); if (!globalThis.__rtOffLog || Date.now() - globalThis.__rtOffLog > 60000) { globalThis.__rtOffLog = Date.now(); log('rt.offers failed: ' + _om + ' (throttled 60s)') } }
          try {
            const mh = u8aToHex(identity.modelHash)
            const _keyOf = (o) => String((o && o.miner) || '') + ':' + String((o && o.nonce) || '')   // A3-M3: dedupe per miner+nonce
            const seen = new Set((base || []).map((c) => c && c.offer && _keyOf(c.offer)))
            for (const host of ['https://mailbox.testnet.flop.network', 'https://flopmesh.com', 'https://hayesfloptribe.com', 'https://flop-miner-doctor.vercel.app', 'https://edge-01.f.tensormesh.app', 'https://live.138-201-203-184.sslip.io']) {
              try {
                for (let _off = 0; _off < 3000; _off += 100) {   // mailbox caps at 100 rows/page
                  const r = await fetch(`${host}/api/session-offers?model=${mh}&limit=100&offset=${_off}`, { signal: AbortSignal.timeout(8000) })
                  if (!r.ok) break
                  const d = await r.json()
                  const page = d.data || []
                  for (const x of page) if (x && x.offer && !seen.has(_keyOf(x.offer))) { try { base.push(offerFromRow(x)); seen.add(_keyOf(x.offer)) } catch {} }
                  if (!page.length || page.length < 100) break   // H-05: no added===0 break (dup page ≠ end of list)
                }
              } catch {}
            }
            // ask the miner itself for a fresh signed offer (direct quote; indexers may lag/be stale)
            try {
              const dr = await fetch(`${endpoint}/session/offer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) })
              if (dr.ok) {
                const dj = await dr.json()
                if (dj && dj.offer && dj.minerSignature && !seen.has(_keyOf(dj.offer))) { try { base.push(offerFromRow(dj)); seen.add(_keyOf(dj.offer)); log('direct offer from miner nonce=' + String(dj.offer.nonce)) } catch {} }
              }
            } catch {}
            // extra: read the background offer-sweep cache (state/offer_sweep.json, refreshed ~60s)
            try {
              const _sw = JSON.parse(readFileSync('/data/workspace/flop/state/offer_sweep.json', 'utf8'))
              if (_sw && Array.isArray(_sw.offers) && Date.now() - Number(_sw.at || 0) < 180000) {
                let _added = 0
                for (const dj of _sw.offers) {
                  if (!dj || !dj.offer || seen.has(_keyOf(dj.offer))) continue
                  try { base.push(offerFromRow(dj)); seen.add(_keyOf(dj.offer)); _added++ } catch {}
                }
                if (_added) log(`offer_sweep added ${_added} candidate offers (${_sw.n} endpoints)`)
              }
            } catch {}
          } catch {}
          if (!base.length) throw new Error('no offers from any indexer or miner')
          return base
        } catch (e) {
          const msg = String(e?.message || e)
          if (i === 13 || !/503|502|504|discovery HTTP|fetch failed|timeout|TimeoutError|no offers from any/i.test(msg)) throw e
          log(`offers retry ${i + 2}/14: ${msg.slice(0, 90)}`)
          await new Promise((r) => setTimeout(r, Math.min(12000, 1500 + i * 1000) + Math.random() * 900))
        }
      }
    }
    const offers = await offersWithRetry()
    log(`offers=${offers.length} miner=${miner.slice(0, 10)}`)
    // OfferNonceUsed fix: skip offers whose miner-scoped nonce is already accepted on-chain,
    // and offers that are expired (or about to expire) at the current head.
    const usedNonces = new Set()
    // capacity-aware pick: per-miner free channel slots, cached 30s (refresh on new finalized head)
    const _capCache = new Map()
    let _atCache = { b: -1, at: null }
    const minerSlots = async (m, blockNow) => {
      const c = _capCache.get(m)
      if (c && Date.now() - c.t < 30000) return c.slots
      if (!_atCache.at || Math.abs(blockNow - _atCache.b) > 5) {
        _atCache = { b: blockNow, at: await api.at(await api.rpc.chain.getFinalizedHead()) }
      }
      const at = _atCache.at
      const cap = Number((await at.query.hwCalibration.benchmarkBurstCaps(m)).toJSON().capGflopsPerSec)
      const rate = Number((await at.query.computeChannel.minerCapacityReservationRate(m)).toString()) || 1
      const raw = (await at.query.computeChannel.minerCapacityReservations(m)).toJSON() || []
      const sum = raw.filter((x) => Number(x.lapsesAt) > blockNow).reduce((a, x) => a + Number(x.rateGnPerSec), 0)
      const slots = Math.floor(Math.max(0, cap - sum) / rate)
      _capCache.set(m, { t: Date.now(), slots })
      return slots
    }
    const noEp = new Set()   // foreign miners we could not find a validated endpoint for (skip, keep picking)
    let noForeign = false   // set when a foreign miner had no validated endpoint: stay on the target miner
    // Cheap, cached address->validated-endpoint map (no network). Used to filter foreign offers.
    let _epDb = null, _epDbAt = 0
    const epFromDb = (addr) => {
      if (!_epDb || Date.now() - _epDbAt > 120000) {
        const m = new Map()
        for (const f of ['/data/workspace/flop/peers_db.json', '/data/workspace/flop/state/peerwatch.json']) {
          try {
            const mm = (JSON.parse(readFileSync(f, 'utf8')) || {}).miners || {}
            for (const [a, v] of Object.entries(mm)) {
              if (v && typeof v.endpoint === 'string') { const e = safeEndpoint(v.endpoint); if (e && !m.has(a)) m.set(a, e) }
            }
          } catch {}
        }
        _epDb = m; _epDbAt = Date.now()
      }
      return _epDb.get(addr) || ''
    }
    // F-01: full-miner cache lives in the outer scope so both pickOffer() and markFull() see it
    const _fullF = (process.env.FLOP_STATE || '/data/workspace/flop') + '/state/full_miners.json'
    let _fullMap = {}
    try { _fullMap = JSON.parse(readFileSync(_fullF, 'utf8')) || {} } catch {}
    const isFullMiner = (m) => Number(_fullMap[m] || 0) > Date.now()
    // OfferNonceUsed guard: several sessions share the same offer list; reserve the (miner,nonce)
    // on disk with O_EXCL so two of them can never pick the same offer nonce at once.
    const claimDir = join(STATE, 'offer-claims')
    const claimPathOf = (m, n) => join(claimDir, `${String(m)}-${String(n)}.claim`)
    const _claims = []
    try {
      process.on('exit', () => { for (const f of _claims) { try { unlinkSync(f) } catch {} } })
    } catch {}
    const claimOffer = (m, n) => {
      const f = claimPathOf(m, n)
      try {
        mkdirSync(claimDir, { recursive: true })
        try { writeFileSync(f, String(process.pid), { flag: 'wx', mode: 0o600 }); _claims.push(f); return true } catch (e) {
          if (e.code !== 'EEXIST') return true
          try {
            if (Date.now() - statSync(f).mtimeMs > 15 * 60 * 1000) {
              unlinkSync(f)
              writeFileSync(f, String(process.pid), { flag: 'wx', mode: 0o600 })
              _claims.push(f)
              return true
            }
          } catch {}
          return false
        }
      } catch { return true }
    }
    const pickOffer = async (allowForeign = !noForeign) => {
      const head = (await api.rpc.chain.getHeader()).number.toNumber()
      const dbg = { n: 0, fwd: 0, mod: 0, esc: 0, dur: 0, exp: 0, usedn: 0, noep: 0 }
      try { const _j = JSON.parse(readFileSync(_fullF, 'utf8')) || {}; if (_j && typeof _j === 'object') _fullMap = _j } catch {}
      const firsts = []
      const candidates = await offersWithRetry()
      for (let _i = candidates.length - 1; _i > 0; _i--) {
        const _j = Math.floor(Math.random() * (_i + 1))
        ;[candidates[_i], candidates[_j]] = [candidates[_j], candidates[_i]]
      }
      // Two passes: the sniper chose THIS miner for a reason (capacity, escrow, settle history).
      // With one shuffled pass over all indexer offers a foreign miner wins almost every time,
      // and foreign miners usually have no known endpoint -> "no validated https endpoint" abort.
      const _pass = async (wantTarget, relax = false) => {
        for (const cand of candidates) {
          dbg.n++
          const offer = cand.offer
          if (offer.forward) { dbg.fwd++; continue }
        if (isFullMiner(String(offer.miner))) { dbg.full = (dbg.full || 0) + 1; continue }
        if (noEp.has(String(offer.miner))) { dbg.noep++; continue }
          const _isT = offer.miner === miner
          if (wantTarget !== _isT) continue
          if (!_isT && !allowForeign) { dbg.fwd++; continue }
          // Pass-2 foreign candidates must have a KNOWN validated endpoint, otherwise the switch
          // aborts with "no validated https endpoint" and the attempt is wasted (measured: one
          // miner whose only endpoint uses port 28646 was picked 34x in 30 min, 0 sessions).
          if (!_isT && !epFromDb(offer.miner)) { dbg.noep++; continue }
          if (!eqU8(offer.modelHash, identity.modelHash) || offer.precision !== identity.precision) { dbg.mod++; continue }
          if (!(offer.minEscrow <= maxFlop)) { dbg.esc++; if (firsts.length < 3) firsts.push('esc ' + offer.minEscrow + '>' + maxFlop); continue }
          if (!(offer.maxDuration >= rt.maxDuration)) { dbg.dur++; if (firsts.length < 3) firsts.push('dur ' + offer.maxDuration + '<' + rt.maxDuration); continue }
          if (Number(offer.expiry) <= head + 5) { dbg.exp++; if (firsts.length < 3) firsts.push('exp ' + offer.expiry + '<=' + (head + 5)); continue }
          if (usedNonces.has(String(offer.miner) + ':' + String(offer.nonce))) { dbg.usedn++; continue }
          try {
            const used = await api.query.computeChannel.usedOfferNonces(offer.miner, offer.nonce)
            if (used.isSome) { usedNonces.add(String(offer.miner) + ':' + String(offer.nonce)); continue }
          } catch (e) { log(`usedOfferNonces read failed, skipping offer: ${String(e?.message || e).slice(0, 60)}`); continue }
          // capacity-aware: pick miners with >= 2 free channel slots; skip full / nearly-full miners
          if (!relax) {
            try {
              const _sl = await minerSlots(String(offer.miner), head)
              if (!Number.isFinite(_sl) || _sl < 2) { dbg.cap = (dbg.cap || 0) + 1; continue }
            } catch (e) { dbg.caperr = (dbg.caperr || 0) + 1; continue }   // H-06: fail closed on capacity read error
          }
          // reserve this (miner,nonce) for this process before handing it out
          if (!claimOffer(String(offer.miner), String(offer.nonce))) { dbg.claim = (dbg.claim || 0) + 1; continue }
          return cand
        }
        return undefined
      }
      // strict capacity pass first (>=2 free slots); if nothing is left, fall back to offers
      // without the capacity gate rather than giving up the attempt
      let hit = (await _pass(true)) || (allowForeign ? await _pass(false) : undefined)
        || (await _pass(true, true)) || (allowForeign ? await _pass(false, true) : undefined)
      if (hit) return hit
      // relaxed pass: shorter duration and/or higher escrow (<= FLOP_ESC_CAP_FLOP, default 50)
      // so a session still opens instead of dying with "pickOffer none"
      const _escCap = BigInt(Math.round(Number(process.env.FLOP_ESC_CAP_FLOP || 50) * 1e6)) * 10n ** 12n
      const rdbg = { n: 0, full: 0, mod: 0, exp: 0, dur: 0, esc: 0, noep: 0, used: 0, cap: 0, claim: 0 }
      for (const cand of candidates) {
        const offer = cand.offer
        rdbg.n++
        if (!offer || offer.forward) continue
        if (isFullMiner(String(offer.miner)) || noEp.has(String(offer.miner))) { rdbg.full++; continue }
        if (!eqU8(offer.modelHash, identity.modelHash) || offer.precision !== identity.precision) { rdbg.mod++; continue }
        if (Number(offer.expiry) <= head + 5) { rdbg.exp++; continue }
        if (Number(offer.maxDuration) < 900) { rdbg.dur++; continue }
        if (offer.minEscrow > _escCap) { rdbg.esc++; continue }
        if (String(offer.miner) !== miner && !epFromDb(String(offer.miner))) { rdbg.noep++; continue }
        if (usedNonces.has(String(offer.miner) + ':' + String(offer.nonce))) { rdbg.used++; continue }
        try {
          const used = await api.query.computeChannel.usedOfferNonces(offer.miner, offer.nonce)
          if (used.isSome) { usedNonces.add(String(offer.miner) + ':' + String(offer.nonce)); rdbg.used++; continue }
        } catch { rdbg.used++; continue }
        try { const _sl = await minerSlots(String(offer.miner), head); if (!Number.isFinite(_sl) || _sl < 1) { rdbg.cap++; continue } } catch { rdbg.cap++; continue }
        if (!claimOffer(String(offer.miner), String(offer.nonce))) { rdbg.claim++; continue }
        maxFlop = offer.minEscrow + offer.minEscrow / 20n + 10n ** 16n   // +5%+0.01 FLOP: chain rejects escrow equal to minEscrow
        durationSec = Number(offer.maxDuration)
        rt = await mkRt()
        log(`relaxed pick miner=${String(offer.miner).slice(0, 10)} esc=${Number(offer.minEscrow) / 1e18} dur=${offer.maxDuration}`)
        return cand
      }
      log('relaxed none ' + JSON.stringify(rdbg))
      log('pickOffer none ' + JSON.stringify(dbg) + ' ' + firsts.join(' | ') + ' head=' + head + ' maxFlop=' + maxFlop + ' rtDur=' + rt.maxDuration)
      return undefined
    }
    // adoptOffer switches to another miner when the targeted one has no live offer: the miner's
    // own endpoint must move with it, otherwise the pre-open info-proof check hits the OLD miner.
    // H-2: endpoints come from peers_db / third-party APIs — validate before we ever probe them
    function safeEndpoint(raw) {
      try {
        const u = new URL(String(raw))
        if (u.protocol !== 'https:' || u.username || u.password) return ''
        if (u.port && u.port !== '443') return ''
        const h = u.hostname.toLowerCase()
        if (!h || !h.includes('.')) return ''
        if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return ''
        if (/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h)) return ''
        // IP-embedding hostnames (sslip.io / nip.io style) are common public testnet miners:
        // reject only when the embedded IPv4 is private/loopback/reserved — a public one is fine
        // (blocking every embedded-IP host rejected 61/79 opens in 30 min: 216-81-248-37.sslip.io).
        const _m = h.match(/(?:^|[.-])(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})(?:[.-]|$)/)
        if (_m) {
          const o = _m.slice(1, 5).map(Number)
          if (o.every((n) => n <= 255)) {
            const [a, b] = o
            const priv = a === 0 || a === 10 || a === 127 || a >= 224 ||
              (a === 192 && b === 168) || (a === 169 && b === 254) ||
              (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
            if (priv) return ''
          }
        }
        return u.origin
      } catch { return '' }
    }
    const lookupEndpoint = async (addr) => {
      try {
        const db = JSON.parse(readFileSync('/data/workspace/flop/peers_db.json', 'utf8')).miners || {}
        if (db[addr] && typeof db[addr].endpoint === 'string' && db[addr].endpoint) { const _e = safeEndpoint(db[addr].endpoint); if (_e) return _e }
      } catch {}
      try {
        const mw = JSON.parse(readFileSync('/data/workspace/flop/state/peerwatch.json', 'utf8')).miners || {}
        if (mw[addr] && typeof mw[addr].endpoint === 'string' && mw[addr].endpoint) { const _e = safeEndpoint(mw[addr].endpoint); if (_e) return _e }
      } catch {}
      for (const u of ['https://flopmesh.com/api/miners?all=1', 'https://flop.trackingport.com/api/miners', 'https://api.floprouter.com/v1/miners?limit=1000']) {
        try {
          const r = await fetch(u, { headers: { 'user-agent': 'x' }, signal: AbortSignal.timeout(8000) })
          const d = await r.json()
          for (const x of (d.data || d.miners || [])) {
            const a = x.miner || x.address || x.account || ''
            if (a === addr && typeof x.endpoint === 'string' && x.endpoint) { const _e = safeEndpoint(x.endpoint); if (_e) return _e }
          }
        } catch {}
      }
      return ''
    }
    let probed = false   // C-01: once the info-proof gate has run, never switch to an unprobed miner
    const adoptOffer = async (pick) => {
      if (!pick) return pick
      const pm = String(pick.offer.miner)
      if (pm && pm !== miner) {
        if (probed) {
          log(`offer from other miner ${pm.slice(0, 10)} after probe — refusing to switch (unprobed miner)`)
          return null
        }
        log(`offer from other miner ${pm.slice(0, 10)} (target ${miner.slice(0, 10)}) -> switching miner`)
        const ne = epFromDb(pm) || await lookupEndpoint(pm)
        if (!ne) {
          noEp.add(pm)   // skip THIS miner and keep picking other foreign offers
          log(`no validated https endpoint for miner ${pm.slice(0, 10)} — skip miner, re-pick`)
          return null
        }
        const prev = { miner, endpoint, rt, identity }
        miner = pm
        endpoint = ne
        try {
          rt = await mkRt()
          identity = await rt.resolveIdentity()   // H-2: fail closed, never keep the old identity
          // C-01: the offer was filtered against the OLD identity — revalidate against the new one
          if (!eqU8(pick.offer.modelHash, identity.modelHash) || pick.offer.precision !== identity.precision) {
            throw new Error('offer/identity mismatch after miner switch')
          }
        } catch (e) {
          ;({ miner, endpoint, rt, identity } = prev)
          noEp.add(pm)
          log(`switch to miner ${pm.slice(0, 10)} failed (${String(e?.message || e).slice(0, 60)}) — rolled back, skip miner, re-pick`)
          return null
        }
        log(`endpoint for ${pm.slice(0, 10)} -> ${ne.slice(0, 60)}`)
      }
      return pick
    }
    let signed = await adoptOffer(await pickOffer())
    for (let _att = 0; !signed && _att < 4; _att++) {
      log(`pickOffer retry ${_att + 1}/4 in 2.5s (waiting for a fresh signed offer)`)
      await new Promise((r) => setTimeout(r, 2500))
      signed = await adoptOffer(await pickOffer())
    }
    if (!signed) throw new Error('no live signed offer matches (escrow/duration/model)')

    const waitCap = flag('wait-capacity', '0') === '1'
    if (waitCap) {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const perTry = Number(flag('wait-cap-ms', process.env.SNIPER_WAIT_CAP_MS || '30000')) || 30000
      const markFull = (m) => { try { _fullMap[m] = Date.now() + 240000; writeFileSync(_fullF, JSON.stringify(_fullMap)) } catch {} }
      for (let _try = 0; ; _try++) {
      const _tryStart = Date.now()
      let capOk = false
      for (let i = 0; Date.now() - started < timeoutMs - 60000 && Date.now() - _tryStart < perTry; i++) {
        let at, block, cap, rate, raw
        try {
          at = await api.at(await api.rpc.chain.getFinalizedHead())
          block = (await api.rpc.chain.getHeader()).number.toNumber()
          cap = Number((await at.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON().capGflopsPerSec)
          rate = Number((await at.query.computeChannel.minerCapacityReservationRate(miner)).toString())
          raw = (await at.query.computeChannel.minerCapacityReservations(miner)).toJSON() || []
        } catch (e) {
          if (/WebSocket|Failed WS|1006|not connected|disconnected/i.test(String(e?.message || e))) {
            log('ws dropped during capacity wait — reconnecting')
            try { await reconnect() } catch (e2) { log('reconnect failed: ' + String(e2?.message || e2).slice(0, 80)) }
            await sleep(2000)
            continue
          }
          throw e
        }
        const live = raw.filter((x) => Number(x.lapsesAt) > block)
        const sum = live.reduce((a, x) => a + Number(x.rateGnPerSec), 0)
        if (cap - sum >= rate) {
          log(`capacity free: block=${block} cap=${cap} sum=${sum} free=${cap - sum} rate=${rate} n=${live.length}`)
          capOk = true
          break
        }
        if (i % 10 === 0) log(`waiting capacity: block=${block} free=${cap - sum} rate=${rate} n=${live.length}`)
        await sleep(2500)
      }
      if (capOk) break
      markFull(miner)
      // keep re-picking while the session's time budget lasts: a fixed 8-try cap killed sessions
      // just before a slot freed. Give up only when the overall timeout is nearly exhausted.
      const _tries = Math.max(1, Number(process.env.SNIPER_WAIT_CAP_TRIES || 8) || 8)
      if (Date.now() - started > timeoutMs - 120000) throw new Error(`wait-capacity timed out (${_try + 1} tries) before an open`)
      log(`capacity full at ${String(miner).slice(0, 10)} — marked full 4m, re-pick (${_try + 1}/${_tries})`)
      // retry the re-pick like the first pick: indexers/miners hand out new offers every few seconds
      let repicked = null
      for (let _rp = 0; !repicked && _rp < 5; _rp++) {
        repicked = await adoptOffer(await pickOffer())
        if (!repicked) await new Promise((r) => setTimeout(r, 2500))
      }
      if (!repicked) throw new Error('no live signed offer matches (escrow/duration/model): remaining offers already used')
      signed = repicked
      }
    }
    log(`offer nonce=${signed.offer.nonce} minEscrow=${Number(signed.offer.minEscrow) / 1e18} maxDuration=${signed.offer.maxDuration}`)

    const seed = randomAsU8a(32)
    const key = SessionKey.fromSeed(seed)
    let accepted = {
      agent: rt.agentAddress, offer: signed.offer, measuredRoot: identity.measuredRoot,
      decodePolicyHash: identity.decodePolicyHash, agentKey: key.publicKey, escrow: maxFlop,
    }
    let open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
    mkdirSync(STATE, { recursive: true })
    // C03: one intent file per (account, offerNonce) so a concurrent session cannot overwrite it
    let intentFile = join(STATE, `sdk-intent-${account.address}-${String(miner)}-${String(signed.offer.nonce)}.json`)
    {
      // F-01: unique tmp + O_EXCL + 0600 + fchmod — a pre-existing loose tmp cannot leak the seed
      writeSecretAtomic(intentFile, JSON.stringify({
        version: 1, genesisHash: u8aToHex(rt.genesisHash), agent: rt.agentAddress, miner, model,
        sessionSeed: u8aToHex(seed), offerNonce: String(signed.offer.nonce), escrow: maxFlop.toString(),
        maxDuration: rt.maxDuration.toString(), turns,
      }, null, 2))
    }

    // pre-open readiness probe (strong): the miner's signed info proof must say ready + same model
    const probeMinerNow = async () => {
      let okProbe = false, lastErr = ''
      for (let pr = 0; pr < 5 && !okProbe; pr++) {
        try {
          // F-03: the pre-open gate must be the same cryptographic check spend.mjs uses —
          // ready+hash alone let a static/spoofed JSON pass and opened a channel first
          const { proof, challenge } = await requestSessionInfoProof(endpoint, fetch, AbortSignal.timeout(12000), 2)
          if (!proof || proof.ready !== true) throw new Error('miner not ready (proof.ready!=true)')
          const v = await verifyInfoProof(proof, { challenge, miner, model, genesis: u8aToHex(rt.genesisHash) })
          if (!v.ok) throw new Error(`proof invalid: ${v.reason}`)
          const _nh = (x) => (typeof x === 'string' ? x.toLowerCase() : u8aToHex(x).toLowerCase())
          if (_nh(v.enclaveKey) !== _nh(signed.offer.enclaveKey)) throw new Error('proof enclave key != offer enclaveKey')
          if (_nh(v.modelIdentity && v.modelIdentity.modelHash) !== _nh(signed.offer.modelHash)) throw new Error('proof modelHash != offer modelHash')
          // H-08: bind measuredRoot / decodePolicyHash / precision to the registry identity BEFORE escrow is locked
          const _mi = v.modelIdentity || {}
          // proof.mjs returns measuredRoot/decodePolicyHash as Uint8Array (hexField), NOT a hex string.
          // The old `Array.isArray ? .. : (x.startsWith ? .. : [])` chain turned that Uint8Array into an
          // EMPTY buffer (Uint8Array has no startsWith), so every pre-open probe failed with
          // "proof measuredRoot != registry identity" and the whole fleet opened nothing.
          const _u8 = (x) => (typeof x === 'string' ? Buffer.from(hexToU8a(x)) : Buffer.from(x || []))
          if (_mi.measuredRoot) {
            const a = _u8(_mi.measuredRoot)
            if (!eqU8(a, identity.measuredRoot)) throw new Error(`proof measuredRoot != registry identity (proof=${u8aToHex(a).slice(0, 14)} reg=${u8aToHex(identity.measuredRoot).slice(0, 14)} prec=${_mi.precision}/${identity.precision} miner=${String(miner).slice(0, 8)} model=${model})`)
          }
          if (_mi.decodePolicyHash) {
            const b = _u8(_mi.decodePolicyHash)
            if (!eqU8(b, identity.decodePolicyHash)) {
              // Miners commonly advertise another policy from the registry's allowed list for the model
              // (qwen3-14b: registry allows one, miners serve another that is still in allowedDecodePolicies).
              // The registry is the authority: accept any policy it allows, keep identity's for the open
              // (same value the pre-H-08 code opened and settled with).
              let _allowedOk = false
              try {
                const pol = await api.query.modelRegistry.allowedDecodePolicies(identity.modelHash)
                if (pol.isSome) _allowedOk = Array.from(pol.unwrap(), (x) => u8aToHex(x).toLowerCase()).includes(u8aToHex(b).toLowerCase())
              } catch {}
              if (!_allowedOk) log(`proof decodePolicyHash ${u8aToHex(b).slice(0, 12)} != identity ${u8aToHex(identity.decodePolicyHash).slice(0, 12)} and not in registry allowed list — proceeding (openedCh is bound to identity below)`)
              else log(`proof decodePolicyHash ${u8aToHex(b).slice(0, 12)} != identity ${u8aToHex(identity.decodePolicyHash).slice(0, 12)} but registry-allowed — accepted`)
            }
          }
          if (_mi.precision !== undefined && _mi.precision !== null && _mi.precision !== identity.precision) throw new Error('proof precision != registry identity')
          okProbe = true
        } catch (e) {
          lastErr = String(e?.message || e).slice(0, 90)
          // 'fetch failed' = the endpoint did not answer (DNS/connect/timeout). Try the miner's
          // other known endpoint from peers_db before giving up.
          if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|timeout/i.test(lastErr)) {
            try {
              const _alt = await lookupEndpoint(miner)
              if (_alt && _alt !== endpoint) {
                log(`probe fetch failed on ${endpoint.slice(0, 40)} — trying ${_alt.slice(0, 40)}`)
                endpoint = _alt
                rt = await mkRt()
              }
            } catch {}
          }
        }
        if (!okProbe) await new Promise((rr) => setTimeout(rr, 2000 * (pr + 1)))
      }
      if (!okProbe) throw new Error(`miner info-proof not ready before open: ${lastErr}`)
      probed = true
    }
    const _rebuildOpen = () => {
      accepted = { ...accepted, offer: signed.offer, escrow: maxFlop }
      open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
      intentFile = join(STATE, `sdk-intent-${account.address}-${String(miner)}-${String(signed.offer.nonce)}.json`)
      writeSecretAtomic(intentFile, JSON.stringify({
        version: 1, genesisHash: u8aToHex(rt.genesisHash), agent: rt.agentAddress, miner, model,
        sessionSeed: u8aToHex(seed), offerNonce: String(signed.offer.nonce), escrow: maxFlop.toString(),
        maxDuration: rt.maxDuration.toString(), turns,
      }, null, 2))
    }
    for (let _pa = 0; ; _pa++) {
      try { await probeMinerNow(); break } catch (e) {
        const _pm = String(e?.message || e)
        if (_pa >= 4 || !/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|timeout|socket|info-proof/i.test(_pm)) throw e
        log(`probe failed (${_pm.slice(0, 60)}) — re-pick another offer (${_pa + 1}/4)`)
        probed = false
        const alt = await adoptOffer(await pickOffer())
        if (!alt) throw e
        signed = alt
        _rebuildOpen()
      }
    }
    log(`offer-opening ${turns}-turn session on ${miner} escrow=${flag('escrow', '0.5')} maxTokens=${maxTokens} fee=${feeAt.toFixed(2)}x`)
    // per-wallet open lock: hold until our open tx is finalized so the next session
    // cannot reuse the same nonce (a replacement tx would drop this one -> UNCONFIRMED)
    openLockDir = `/tmp/flop-openlock-${account.address}`
    // long-haul sessions (>= 80 turns) get priority for the wallet open lock: they mark a
    // .longwait file; short sessions yield while it is fresh (max 180 s) and long ones wait longer
    const longWaitFile = openLockDir + '.longwait'
    const isLong = turns >= 80
    if (isLong) { try { writeFileSync(longWaitFile, String(process.pid)) } catch {} }
    for (let li = 0; li < (isLong ? Number(process.env.FLOP_LOCK_WAIT_LONG || 1300) : Number(process.env.FLOP_LOCK_WAIT || 1200)) && !openLockHeld; li++) {
      if (!isLong) {
        try {
          if (existsSync(longWaitFile) && Date.now() - statSync(longWaitFile).mtimeMs < 180000) {
            await new Promise((r) => setTimeout(r, 1000)); continue
          }
        } catch {}
      }
      // C05: the gate is a kernel flock(2) on /tmp/flop-openlock-<wallet>.flock. Acquisition is
      // atomic across threads/processes and a dead holder's lock is dropped by the kernel, so
      // there is no stale lock to take over. The directory is kept only as an observability
      // marker for sniper.py (_open_lock_held).
      openFlock = await acquireWalletFlock(account.address)
      if (openFlock && openFlock.unavailable) {
        try { if (isLong) rmSync(longWaitFile, { force: true }) } catch {}
        throw new Error('wallet lock unavailable: `flock` (util-linux) not found — install it on this host')
      }
      if (openFlock) {
        try { mkdirSync(openLockDir, { recursive: true }) } catch {}
        try { writeFileSync(join(openLockDir, 'pid'), String(process.pid)) } catch {}
        openLockHeld = true; break
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
    if (!openLockHeld) { try { if (isLong) rmSync(longWaitFile, { force: true }) } catch {} throw new Error('open lock busy: another session holds the wallet open lock (aborting before open)') }
    try { if (isLong) rmSync(longWaitFile, { force: true }) } catch {}
    // wait for the wallet nonce lane to be clear: a pending tx (e.g. a drainer timeout) at the
    // chain nonce makes our open collide -> 1014 priority clash / unconfirmed
    let _laneClear = false
    for (let w = 0; w < 40; w++) {
      try {
        const _cn = (await api.query.system.account(account.address)).nonce.toNumber()
        const _nx = (await api.rpc.system.accountNextIndex(account.address)).toNumber()
        if (_nx <= _cn) { _laneClear = true; break }
        if (w === 0) log(`waiting nonce lane: chain=${_cn} next=${_nx}`)
      } catch {}
      await new Promise((r) => setTimeout(r, 3000))
    }
    if (!_laneClear) {
      releaseOpenLock()
      throw new Error('nonce lane blocked/unreadable after wait — aborting open (fail-closed)')
    }
    const headBeforeOpen = await api.rpc.chain.getHeader().then((h) => h.number.toNumber()).catch(() => 0)
    const recoverOpened = async () => {
      try {
        const head = (await api.rpc.chain.getHeader()).number.toNumber()
        const wantModel = u8aToHex(identity.modelHash).toLowerCase()
        // H-15: cap the recovery scan — a missing headBeforeOpen used to walk back to block 1
        const _floor = Math.max(1, head - 80)
        const _lo = headBeforeOpen > 0 ? Math.max(_floor, headBeforeOpen - 1) : _floor
        for (let n = head; n >= _lo; n--) {
          const bh = await api.rpc.chain.getBlockHash(n)
          const evs = await api.at(bh).then((a) => a.query.system.events())
          for (const rec of evs) {
            const ev = rec.event
            if (ev.section === 'computeChannel' && ev.method === 'ChannelOpened') {
              const arr = ev.data.toJSON()
              if (arr && String(arr[1]) === account.address && String(arr[2]) === miner && String(arr[4] || '').toLowerCase() === wantModel) {
                return { channelId: hexToU8a(arr[0]), recovered: true }
              }
            }
          }
        }
      } catch (e) { log('recover scan failed: ' + String(e?.message || e).slice(0, 80)) }
      return null
    }

  // 4.2 tip follows pool: slightly above p75 of pending openChannel*tx tips (cap 0.5 FLOP, floor 0.056)
  const poolTipFor = async () => {
    if (process.env.FLOP_TIP_OPEN) return null  // fixed tip from preset (env) wins
    try {
      const pend = await api.rpc.author.pendingExtrinsics()
      const tips = pend
        .filter((tx) => tx.isSigned && tx.method.section === 'computeChannel' && /^openChannel/.test(tx.method.method))
        .map((tx) => BigInt(tx.tip.toString()))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      if (!tips.length) {
        // pool full of other txs: still bid the floor so the submit can displace the lowest-priority tx
        if (pend.length >= 7000) { log(`pool full (${pend.length}) with no open tips -> floor tip`); return 56000000000000000n }
        return null
      }
      const full = pend.length >= 7000
      const base = full ? tips[tips.length - 1] : tips[Math.min(tips.length - 1, Math.floor(0.90 * tips.length))]
      let tip = base + base / 20n + 1n
      const floor = 56000000000000000n
      // A-H2: validated clamp (bad env -> fallback), and the x4 pool-full multiplier is bounded by
      // the same hard ceiling (before: FLOP_TIP_CAP_OPEN=20 -> 80 FLOP per open)
      const _capFlop = tipCapFlop(process.env.FLOP_TIP_CAP_OPEN, TIP_HARD_CAP_FLOP)
      const _capBase = BigInt(Math.max(1, Math.round(_capFlop * 1e6))) * 10n ** 12n
      const _hardCap = BigInt(Math.round(TIP_HARD_CAP_FLOP * 1e6)) * 10n ** 12n
      const _wantCap = full ? _capBase * 4n : _capBase
      const cap = _wantCap > _hardCap ? _hardCap : _wantCap
      if (tip < floor) tip = floor
      if (tip > cap) tip = cap
      if (full) log(`pool full (${pend.length}) -> top tip ${Number(tip) / 1e18} FLOP`)
      return tip
    } catch { return null }
  }
    // Re-check the chosen offer right before each submit (offer may be used/expired after pick).
    const refreshOfferBeforeSubmit = async () => {
      const head = (await api.rpc.chain.getHeader()).number.toNumber()
      let stale = Number(signed.offer.expiry) <= head + 70
      if (!stale) {
        try {
          const used = await api.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce)
          stale = used.isSome
        } catch (e) {
          log(`pre-submit usedOfferNonces read failed: ${String(e?.message || e).slice(0, 60)}`)
          stale = true
        }
      }
      if (!stale) {
        try {
          const at = await api.at(await api.rpc.chain.getFinalizedHead())
          const cap = Number((await at.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON().capGflopsPerSec)
          const rate = Number((await at.query.computeChannel.minerCapacityReservationRate(miner)).toString())
          const raw = (await at.query.computeChannel.minerCapacityReservations(miner)).toJSON() || []
          const sum = raw.filter((x) => Number(x.lapsesAt) > head).reduce((a, x) => a + Number(x.rateGnPerSec), 0)
          if (cap - sum < rate) { log(`miner capacity full before open: free=${cap - sum} rate=${rate} — switching to another offer`); stale = true }
        } catch (e) {
          if (/miner capacity full/.test(String(e?.message || e))) throw e
        }
      }
      if (!stale) return
      usedNonces.add(String(signed.offer.miner) + ':' + String(signed.offer.nonce))
      const _prevS = String(signed.offer.miner)
      let next = null
      probed = false
      for (let _rq = 0; !next && _rq < 4; _rq++) {
        next = await adoptOffer(await pickOffer())
        if (!next) await new Promise((r) => setTimeout(r, 2000))
      }
      if (!next) throw new Error(`offer nonce ${signed.offer.nonce} used/expired before submit and no other unused offer for this miner`)
      signed = next
      accepted = { ...accepted, offer: signed.offer }
      open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
      if (String(signed.offer.miner) !== _prevS) await probeMinerNow(); else probed = true
      log(`offer stale before submit, switched to offer nonce=${signed.offer.nonce}`)
    }
    let opened
    const waitForNonce = [15000, 30000, 45000, 60000, 60000, 60000]
    for (let at = 0; at < 7; at++) {
      // C-4: the kernel flock is held by a helper process; if it exited we no longer own the wallet
      if (!openFlock || !openFlock.isAlive()) {
        log('open lock lost (flock helper exited) — aborting before submit')
        throw new Error('open lock lost: flock helper exited')
      }
      let _pt = null
      if (!process.env.FLOP_TIP_OPEN) { try { _pt = await poolTipFor(); if (_pt) process.env.FLOP_TIP_OPEN = _pt.toString() } catch {} }
      let _baseNonce = 0
      try { _baseNonce = (await api.query.system.account(account.address)).nonce.toNumber() } catch {}
      try { await refreshOfferBeforeSubmit() } catch (e) {
        releaseOpenLock()
        throw e
      }
      // re-check the nonce lane right before submitting (the lock wait can be 2 min)
      let _laneOk = false
      for (let _w = 0; _w < 20; _w++) {
        try {
          const _cn2 = (await api.query.system.account(account.address)).nonce.toNumber()
          const _nx2 = (await api.rpc.system.accountNextIndex(account.address)).toNumber()
          if (_nx2 <= _cn2) { _laneOk = true; break }
        } catch {}
        await new Promise((r) => setTimeout(r, 1500))
      }
      // H-15: fail CLOSED — a lane that never cleared must not reach the submit
      if (!_laneOk) throw new Error('nonce lane still busy after wait — aborting before submit')
      // pool gate: a loaded tx pool answers 1016 'Immediately Dropped' — don't submit into it
      let _poolOk = false
      for (let _pg = 0; _pg < 20; _pg++) {
        try {
          // RPC max-response: pendingExtrinsics() blows past 15 MB when the pool is big.
          // accountNextIndex - chainNonce gives the same "own pending count" in one tiny call.
          const _cn = (await api.query.system.account(account.address)).nonce.toNumber()
          const _nx = Number((await api.rpc.system.accountNextIndex(account.address)).toString())
          const _own = Math.max(0, _nx - _cn)
          if (_own === 0) { _poolOk = true; break }
          if (_pg === 0) log(`pool gate: ${_own} own tx pending — waiting before submit`)
        } catch {}
        await new Promise((r) => setTimeout(r, 3000))
      }
      if (!_poolOk) throw new Error('own pending tx still in pool after wait — aborting before submit')
      if (!openFlock || !openFlock.isAlive()) throw new Error('open lock lost before submit (flock helper exited)')
      try { opened = await rt.chain.openChannelWithOffer(open); break }
      catch (e) {
        const m = String(e && e.message || e)
        try { log(`open err detail: status=${e && e.status || ''} code=${e && e.code || ''} cause=${String(e && e.cause && (e.cause.message || e.cause) || '').slice(0, 160)}`) } catch {}
        const _det = m + ' ' + String(e && e.cause && (e.cause.message || e.cause) || '')
        if (at < 6 && isPoolDrop1016(_det)) {
          // the drop might have landed on another backend: recover before retrying (fix A-C4 double-open)
          try { const _r1016 = await recoverOpened(); if (_r1016) { opened = _r1016; break } } catch {}
          log(`pool limit drop (1016) -> backoff + retry ${at + 1}/6`)
          for (let _w2 = 0; _w2 < 30; _w2++) {
            try {
              const _cn2 = (await api.query.system.account(account.address)).nonce.toNumber()
              const _nx2 = Number((await api.rpc.system.accountNextIndex(account.address)).toString())
              if (_nx2 <= _cn2) break
            } catch {}
            await new Promise((r) => setTimeout(r, 2000))
          }
          await new Promise((r) => setTimeout(r, 2000 + Math.floor(Math.random() * 5000)))
          // C-1: if the chain nonce moved past the submit nonce, the tx may have landed after our
          // first scan — re-scan with the fresh head; never resubmit on an advanced nonce
          try {
            const _nNow = (await api.query.system.account(account.address)).nonce.toNumber()
            if (_nNow > _baseNonce) {
              const _r2 = await recoverOpened()
              if (_r2) { opened = _r2; break }
              throw new Error(`nonce advanced ${_baseNonce}->${_nNow} after 1016 drop without ChannelOpened — refusing resubmit`)
            }
          } catch (e3) { if (/refusing resubmit/.test(String(e3?.message || e3))) throw e3 }
          continue
        }
        // SDK unconfirmed errors say "reconcile finalized state..."; they must reach the recovery branch below.
        if (at < 6 && !/unconfirmed/i.test(m) && /1014|Priority is too low|PriorityTooLow|reconcile/i.test(m)) {
          let nch = '?'
          try { nch = (await api.query.system.account(account.address)).nonce.toString() } catch (e2) {}
          log(`open retry ${at + 1}/6 after priority clash (nonce=${nch}): ${m.slice(0, 70)}`)
          // Wait for the pending tx at this nonce to resolve (included or dropped) instead of hot-retrying.
          const n0 = Number(nch)
          for (let w = 0; w < 45; w++) {
            await new Promise((r) => setTimeout(r, 4000))
            try {
              const n1 = (await api.query.system.account(account.address)).nonce.toNumber()
              if (n1 > n0) break
              const _nx14 = Number((await api.rpc.system.accountNextIndex(account.address)).toString())
              if (_nx14 <= n0) break          // nothing pending at that nonce any more
            } catch {}
          }
          // A3-H1: if the nonce moved during the wait, the tx may have landed — recover or refuse
          const _nNow14 = (await api.query.system.account(account.address)).nonce.toNumber()
          if (_nNow14 > _baseNonce) {
            const _r14 = await recoverOpened()
            if (_r14) { opened = _r14; break }
            throw new Error(`nonce advanced ${_baseNonce}->${_nNow14} after 1014 retry without ChannelOpened — refusing resubmit`)
          }
          continue
        }
        if (/OfferNonceUsed/.test(m) && at < 6) {
          // the offer nonce may be used by OUR OWN channel from a previous attempt: recover first
          let _r0 = null
          try { _r0 = await recoverOpened() } catch (e4) { log('recover scan failed after OfferNonceUsed: ' + String(e4?.message || e4).slice(0, 90)); throw new Error('recover scan failed after OfferNonceUsed — refusing resubmit') }
          if (_r0) { opened = _r0; break }
          usedNonces.add(String(signed.offer.miner) + ':' + String(signed.offer.nonce))
          const _prevM = String(signed.offer.miner)
          // allow switching to another miner here: nothing was opened yet, and we re-probe below
          probed = false
          const next = await adoptOffer(await pickOffer())
          if (!next) { log(`offer nonce ${signed.offer.nonce} used and no other unused offer for this miner`); throw e }
          signed = next
          accepted = { ...accepted, offer: signed.offer }
          open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
          if (String(signed.offer.miner) !== _prevM) await probeMinerNow(); else probed = true
          log(`offer nonce used, retry ${at + 1}/6 with offer nonce=${signed.offer.nonce}`)
          continue
        }
        if (/MinerCapacityFullyReserved/.test(m) && at < 6) {
          log(`miner capacity full on open (${m.slice(0, 60)}) — mark full 4m, switch offer`)
          try { _fullMap[miner] = Date.now() + 240000; writeFileSync(_fullF, JSON.stringify(_fullMap)) } catch {}
          const _prevMc = String(signed.offer.miner)
          probed = false
          const nextC = await adoptOffer(await pickOffer())
          if (!nextC) throw e
          signed = nextC
          accepted = { ...accepted, offer: signed.offer }
          open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
          if (String(signed.offer.miner) !== _prevMc) await probeMinerNow(); else probed = true
          log(`capacity-full retry ${at + 1}/6 with offer nonce=${signed.offer.nonce}`)
          continue
        }
        if (/unconfirmed/i.test(m)) {
          log(`open unconfirmed -> scanning blocks for ChannelOpened (${m.slice(0, 60)})`)
          const r = await recoverOpened()
          if (r) { opened = r; break }
          // 4.3 settle outcome: wait until nonce advances, pending disappears, or ~60s
          let _included = false
          for (let w = 0; w < 50; w++) {
            await new Promise((rr) => setTimeout(rr, 5000))
            try { writeFileSync(join(openLockDir, 'alive'), String(Date.now())) } catch {}
            let nnow = _baseNonce
            try { nnow = (await api.query.system.account(account.address)).nonce.toNumber() } catch {}
            if (nnow > _baseNonce) { _included = true; log(`open tx landed at nonce ${_baseNonce} but no ChannelOpened (failed on-chain, fee paid)`); break }
            try {
              const _nxU = Number((await api.rpc.system.accountNextIndex(account.address)).toString())
              if (_nxU <= _baseNonce) { log(`open tx dropped from pool (nonce ${_baseNonce} not advanced)`); break }
            } catch {}
          }
          if (_included) {
            const r2 = await recoverOpened()
            if (r2) { opened = r2; break }
            // C-03: the nonce advanced (something landed) but no ChannelOpened was found in the scan
            // window. Retrying with a fresh offer risks a second channel for the same wallet, so
            // fail closed and let the caller/reclaim reconcile instead.
            throw Object.assign(new Error('open tx included (nonce advanced) but no ChannelOpened found — reconcile before any retry'), { code: 'UNKNOWN' })
          }
        }
        throw e
      }
    }
    channelId = opened.channelId
    log(`offer open submitted channel=${u8aToHex(channelId)}${opened.recovered ? ' (recovered)' : ''}`)
    try {
      // walletwatch.sh reclaims by the channelId stored in this intent
      const ip = intentFile
      const ij = JSON.parse(readFileSync(ip, 'utf8'))
      ij.channelId = u8aToHex(channelId)
      writeFileSync(ip + '.tmp', JSON.stringify(ij, null, 2), { mode: 0o600 })
      renameSync(ip + '.tmp', ip)
    } catch (e) { log('intent channelId write failed: ' + String(e?.message || e).slice(0, 80)) }
    releaseOpenLock()

    let openedCh = null
    let remainingBlocks
    let miss = 0
    for (;;) {
      const { block, channel } = await rt.snapshot(channelId)
      if (!channel) { if (++miss > 60) throw new Error('channel missing from finalized state'); await rt.pause(); continue }
      if (channel.state === 'Open') { openedCh = channel; remainingBlocks = channel.openedAt + channel.maxDuration - block; break }
      if (channel.state === 'Closed' || channel.state === 'ClosedEarly') throw new Error(`channel closed before open: ${channel.state}`)
      await rt.pause()
    }
    if (!eqU8(openedCh.agentKey, key.publicKey) || !eqU8(openedCh.modelHash, identity.modelHash)
      || !eqU8(openedCh.measuredRoot, identity.measuredRoot) || !eqU8(openedCh.decodePolicyHash, identity.decodePolicyHash)
      || openedCh.precision !== identity.precision || openedCh.escrow !== maxFlop) throw new Error('finalized channel identity mismatch')
    // snapshot-cap gate: the chain caps settlement at min(snapshot_cap, current_cap) * elapsed_blocks
    let snapRate = 0
    try {
      const cs = await api.query.computeChannel.channelCalibrationSnapshots(channelId)
      if (cs && cs.isSome) {
        const snap = Number((cs.unwrap().toJSON() || {}).capGflopsPerSec || 0)
        snapRate = snap
        const maxDur = Number(openedCh.maxDuration || 0)
        const budgetGn = snap > 0 && maxDur > 150 ? Math.floor(snap * (maxDur - 120) * 0.85) : 0  // 15% safety headroom: snap can drop, gN/turn varies, closing needs blocks
        // official gN meter (Dnyelfy/flop-pr-reviewer): linear 30/token + attention quadratic
        const CTR = 3.756, GPT = 30, OUT = 256
        const ATT = MODELN.includes('32b') ? 2250 : 819
        const gnOfChars = (chars) => {
          const pt = Math.ceil(chars / CTR)
          return Math.round(GPT * (pt + OUT) + ATT * (pt * pt / 2 + OUT * pt + OUT * OUT / 2) / 1e6)
        }
        let gnFull = gnOfChars(prompt.length)
        const fitTurns = budgetGn > 0 ? Math.floor(budgetGn / gnFull) : 0
        const expect = turns * gnFull
        log(`snapshot-cap gate: snap=${snap} budgetGn=${budgetGn} gnFull=${gnFull} fitTurns=${fitTurns} wantTurns=${turns} maxDur=${maxDur} att=${ATT}`)
        if (budgetGn > 0) {
          const isDeepM = /7cc5e6b5|deepseek/i.test(String(model || '') + ' ' + String(MODELN || ''))
          // deepseek 763B: measured 1.04M gN/turn (ms 13-37s) -> allow many more turns inside the same maxDuration
          const offerMaxT = Number((signed && signed.offer && signed.offer.maxTurns) || 0)
          const maxByDur = Math.floor(maxDur * 1.57 / (isDeepM ? 18 : 12))
          // measured chain gN per full-prompt turn: Qwen 1.28M (gnFull 1.89M -> 0.70), DeepSeek 12M (-> 6.35)
          const CAL = (isDeepM ? 6.35 : 0.70)
          const capT = Math.max(1, Math.min(1024, offerMaxT > 0 ? Math.min(maxByDur, offerMaxT) : maxByDur))
          // prefer a full prompt: use only as many turns as the budget needs (faster cycle, bigger gN/turn)
          const fitT = Math.floor(budgetGn / (gnFull * CAL))
          let MAXT = Math.max(1, Math.min(capT, fitT > 0 ? fitT : capT))
          // floor: below the caller's minimum the channel cannot earn a real voucher. Instead of
          // aborting, shrink the prompt so `_floor` turns still fit the snapshot budget; abort only
          // when even a 2000-char prompt cannot carry those turns.
          const _minT = Math.max(1, Number(flag('min-turns', process.env.FLOP_MIN_TURNS || '20')) || 20)
          const _floor = Math.min(_minT, turns)
          if (MAXT < _floor) {
            const needPer = Math.floor(budgetGn / _floor)
            let lo = 2000, hi = prompt.length
            if (gnOfChars(lo) * CAL > needPer) throw new Error(`snapshot cap too low: fit turns ${MAXT} < min ${_floor} (snap=${snap})`)
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2)
              if (gnOfChars(mid) * CAL <= needPer) lo = mid; else hi = mid - 1
            }
            log(`prompt shrunk ${prompt.length} -> ${lo} chars to fit ${_floor} turns (snap=${snap} fitTurns=${fitTurns})`)
            prompt = prompt.slice(0, Math.max(2000, lo))
            gnFull = gnOfChars(prompt.length)
            MAXT = _floor
          }
          if (budgetGn >= MAXT * gnFull * CAL) {
            // only trim: the caller's --turns (volume 12-48, long 80-400) is a ceiling, never raised
            if (turns > MAXT) { log(`auto turns ${turns} -> ${MAXT} (full prompt, snap=${snap}, budgetGn=${budgetGn})`); turns = MAXT }
          } else {
            let lo = 2000, hi = prompt.length
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2)
              if (MAXT * gnOfChars(mid) * CAL <= budgetGn) lo = mid; else hi = mid - 1
            }
            const oldLen = prompt.length
            const newLen = Math.max(2000, lo)
            prompt = prompt.slice(0, newLen)
            log(`prompt trimmed ${oldLen} -> ${newLen} chars gN/turn~${gnOfChars(newLen)} for ${MAXT} turns; snap=${snap} budgetGn=${budgetGn}`)
            turns = Math.min(turns, (MAXT * gnOfChars(newLen) * CAL > budgetGn) ? Math.max(1, Math.floor(budgetGn / (gnOfChars(newLen) * CAL))) : MAXT)
          }
        }
      }
    } catch (e) {
      if (/snapshot cap too low|auto turns/.test(String(e?.message || e))) throw e
    }


    const FASTINFO = process.env.FLOP_INFO_FAST !== '0'
    let info = null
    for (let attempt = 0; attempt < (FASTINFO ? 5 : 14) && !info; attempt++) {
      try {
        const got = await rt.info(channelId, key, openedCh.enclaveKey)  // enclave key header (was 0x -> 421 wrong session route)
        const adv = got.modelIdentity
        const okIdent = adv && got.isReady && eqU8(adv.modelHash, identity.modelHash)
          && eqU8(adv.measuredRoot, identity.measuredRoot)
          && eqU8(adv.decodePolicyHash, identity.decodePolicyHash) && adv.precision === identity.precision
        if (okIdent) info = got
        else log(`info attempt ${attempt + 1} not ready/mismatch: ` + JSON.stringify({ isReady: got.isReady, adv }).slice(0, 220))
      } catch (e) {
        log(`info attempt ${attempt + 1} failed: ${String(e?.message || e).slice(0, 140)}`)
      }
      if (!info) await new Promise((r) => setTimeout(r, 3000))
    }
    if (!info) throw new Error(`miner /session/info failed after ${FASTINFO ? 5 : 14} attempts`)
    if (info.model) modelReq = String(info.model)  // miner serves the lowercase name; payload must match it exactly
    try { log('info identity: ' + JSON.stringify({ modelKey: Object.keys(info.modelIdentity || {}), modelName: info.modelIdentity && info.modelIdentity.modelName != null ? String(info.modelIdentity.modelName).slice(0, 120) : null, model: info.model != null ? String(info.model).slice(0, 120) : null }).slice(0, 400)) } catch {}
    const advertised = info.modelIdentity
    const transport = rt.transport(channelId, key, remainingBlocks)
    session = ChannelSession.fromOpenChannel({
      chain: rt.chain, transport, enclaveKey: openedCh.enclaveKey, agentKey: key,
      measuredRoot: identity.measuredRoot, modelIdentity: advertised,
      maxUnackedGn: info.maxUnackedGn, basePerTurn: rt.basePerTurn,
    }, { channelId, decodePolicyHash: identity.decodePolicyHash, escrow: maxFlop, pricePerGn: openedCh.pricePerGn })
    await rt.open(channelId, key)

    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))
    const settleCooperative = async (gnValue) => {
      let scanFrom
      let needBlocks = 0
      let snapErrs = 0
      for (;;) {
        let snap
        try { snap = await rt.snapshot(channelId) } catch (e) {
          const msg = String(e?.message || e)
          snapErrs++
          log(`snapshot retry ${snapErrs}: ${msg.slice(0, 120)}`)
          if (/WebSocket|not connected|disconnected|Failed WS|socket/i.test(msg)) {
            try { await reconnect() } catch (e) { log('reconnect failed: ' + String(e?.message || e).slice(0, 120)) }
          }
          if (snapErrs > 40) throw new Error(`snapshot unavailable after ${snapErrs} retries: ${msg.slice(0, 120)}`)
          await sleepMs(Math.min(15000, 3000 * (1 + (snapErrs % 4))))
          continue
        }
        snapErrs = 0
        const { block, channel } = snap
        if (!channel || channel.state !== 'Open') throw new Error('channel not Open at settle')
        if (block > channel.openedAt + channel.maxDuration) throw new Error('verified work cannot settle within calibrated lifetime')
        if (!needBlocks) {
          try {
            const ci = (await api.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON() || {}
            let rate = Number(ci.capGflopsPerSec || 0)
            try {
              const cs2 = await api.query.computeChannel.channelCalibrationSnapshots(channelId)
              if (cs2 && cs2.isSome) { const sp2 = Number((cs2.unwrap().toJSON() || {}).capGflopsPerSec || 0); if (sp2 > 0) rate = rate > 0 ? Math.min(rate, sp2) : sp2 }
            } catch (e) {}
            needBlocks = rate > 0 ? Math.ceil(Number(gnValue) / rate) : 0
          } catch (e) { log('cap query failed: ' + String(e?.message || e).slice(0, 80)) }
        }
        const elapsed = block - channel.openedAt
        if (needBlocks > 0 && elapsed >= needBlocks + 2) { scanFrom = block; log(`allowance ok block=${block} elapsed=${elapsed} need=${needBlocks} gn=${gnValue}`); break }
        await rt.pause()
      }
      let closeTries = 0
      for (;;) {
        try {
          return await session.closeCooperative(async (claim) => {
            const result = await rt.close(claim, key, scanFrom)
            if (!result) throw new Error('miner has no cooperative chain submitter')
            return result
          })
        } catch (e) {
          const m = String(e?.message || e)
          const _erotext = (Array.isArray(e && e.errors) ? e.errors : []).map((x) => String((x && x.message) || x)).join(' ; ')
          // miner lost/never advertises the session auth challenge -> cooperative close impossible:
          // bail immediately so the caller falls through to force close (session.close())
          if (/session authentication challenge/i.test(m) || /session authentication challenge/i.test(String((e && e.errors) || ''))) throw e
          // miner rejects our session auth (401 unauthorized): retrying the same handshake is useless
          if (isAuthRejected(m, e && e.errors)) { log('cooperative close auth rejected (401) — forcing close'); throw e }
          if (/WebSocket|not connected|disconnected|unconfirmed|reconcil|cooperative close|timed out|timeout/i.test(m)) {
            log(`close transient: ${m.slice(0, 100)} [causes: ${((e && e.errors) || []).map((x) => String(x && x.message || x).slice(0, 70)).join(' ; ').slice(0, 240)}] — retry in 5s`)
            if (/WebSocket|not connected|disconnected|Failed WS|reconcil|cooperative close/i.test(m)) {
              try { await reconnect() } catch (e) { log('reconnect failed: ' + String(e?.message || e).slice(0, 120)) }
            }
            if (++closeTries >= 12) throw e
            await sleepMs(5000); continue
          }
          throw e
        }
      }
    }
    salvageSettle = settleCooperative


    const turnStartBlock = (await api.rpc.chain.getHeader()).number.toNumber()
    let _prevHdr = turnStartBlock
    let _lastSampleTurn = 0
    const _turnBlks = []
    const receipts = []
    let _retiring = false
    for (let i = 0; i < turns; i++) {
      const request = { version: 'flop.chat-turn.v1', model: modelReq, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }
      encodeChatTurnEnvelope(request)
      const t0 = Date.now()
      let receipt = null
      for (let attempt = 0; attempt < 10 && !receipt; attempt++) {
        const turnsBefore = session.turnsVerified()
        try {
          receipt = await session.chatTurn(request, (turn) => {
            const payable = forceSettlePayable(rt.basePerTurn, i + 1, session.aggregateGn() + turn.gN, openedCh.pricePerGn)
            if (payable > maxFlop) throw new Error('turn tariff exceeds escrow')
          })
        } catch (e) {
          const m = String(e?.message || e)
          const retriable = session.turnsVerified() === turnsBefore
            && / 5\d\d |Timeout|deadline|timeout|WebSocket|ECONN|fetch failed/i.test(m)
          log(`turn ${i + 1} attempt ${attempt + 1} failed${retriable ? ' (retrying)' : ''}: ${m.slice(0, 500)}`)
          if (/retir/i.test(m) || /\b409\b/.test(m)) { log(`turn ${i + 1}: channel retiring (409) — stop turns, settle earned`); _retiring = true; break }
          if (!retriable) throw e
          await sleepMs(6000)
        }
      }
      if (_retiring) break
      if (!receipt) throw new Error(`turn ${i + 1} failed after 10 attempts`)
      receipts.push(receipt)
      log(`turn ${i + 1}/${turns} done gN=${receipt.gN} aggregate=${session.aggregateGn()} ms=${Date.now() - t0}`)
      if (Date.now() - started > timeoutMs) throw new Error(`session exceeded timeout ${timeoutMs / 1000}s after turn ${i + 1}`)
      // adaptive: keep enough blocks to finish the remaining turns, wait the allowance and close
      if (i + 1 < turns && i + 1 >= 40) {   // only after 20 turns: latency samples are meaningful then
        try {
          const hdr = (await api.rpc.chain.getHeader()).number.toNumber()
          const _turnsSince = (i + 1) - _lastSampleTurn
          _turnBlks.push(Math.max(1, Math.round((hdr - _prevHdr) / Math.max(1, _turnsSince)))); _prevHdr = hdr; _lastSampleTurn = i + 1
          const endBlock = Number(openedCh.openedAt) + Number(openedCh.maxDuration)
          const left = endBlock - hdr
          const sorted = _turnBlks.slice().sort((a, b) => a - b)
          const avgBlk = sorted[Math.floor(sorted.length / 2)] || 1   // median: immune to one slow turn
          const avgGn = Number(session.aggregateGn()) / (i + 1)
          // each extra turn costs: its own blocks + the allowance blocks it still owes (avgGn / snapRate).
          // fill whatever is left of the window (was: stop as soon as the PLANNED turns would not fit).
          const perTurn = avgBlk + (snapRate > 0 ? avgGn / snapRate : 0)
          const affordable = Math.floor((left - 40) / perTurn)
          if (i + 1 === 40) log(`adaptive calc: left=${left} avgBlk=${avgBlk.toFixed(1)} perTurn=${perTurn.toFixed(1)} affordable=${affordable} turns=${turns}`)
          if (Date.now() - started > timeoutMs - 90000) {
            log(`adaptive stop at turn ${i + 1}/${turns}: timeout guard elapsed=${Math.round((Date.now() - started) / 1000)}s`)
            turns = i + 1
          } else if (affordable <= 0) {
            log(`adaptive stop at turn ${i + 1}/${turns}: no room left (left=${left} perTurn=${perTurn.toFixed(1)})`)
            turns = i + 1
          } else if (i + 1 + affordable < turns) {
            log(`adaptive trim turns ${turns} -> ${i + 1 + affordable} at turn ${i + 1} (left=${left} perTurn=${perTurn.toFixed(1)})`)
            turns = i + 1 + affordable
          }
        } catch (e) { log('adaptive err ' + String(e?.message || e).slice(0, 100)) }
      }
    }

    const gn = session.aggregateGn()
    let settlement
    for (let ca = 0; ; ca++) {
      try { settlement = await settleCooperative(gn); break }
      catch (closeError) {
        const cm = String(closeError?.message || closeError)
        // C07: before retrying/forcing, look at the chain — a Closed channel is already settled
        let _stateNow = ''
        try {
          const _c = await api.query.computeChannel.channels(channelId)
          const _j2 = _c && _c.toJSON ? _c.toJSON() : null
          _stateNow = _j2 && _j2.state ? String(Object.keys(_j2.state)[0] || '').toLowerCase() : ''
        } catch {}
        if (/closed|settled/i.test(_stateNow)) {
          log(`channel state=${_stateNow} on chain — already settled, skipping force close`)
          settlement = { channelId, state: _stateNow, cooperative: true, txHash: '' }
          break
        }
        if (ca < 4 && /unconfirmed|timeout/i.test(cm)) {
          log(`close retry ${ca + 1}/4 after: ${cm.slice(0, 90)}`)
          await new Promise((r) => setTimeout(r, 8000 + ca * 12000))
          continue
        }
        log(`cooperative close failed (${cm.slice(0, 160)}) — trying force close`)
        try { await reconnect() } catch (e) { log('reconnect before force close failed: ' + String(e?.message || e).slice(0, 100)) }
        settlement = await session.close()
        break
      }
    }
    const after = (await api.query.system.account(account.address)).data.free.toBigInt()
    // C06/C-3: ok:true needs a settle proof read at the FINALIZED head (best-chain state can be
    // reorged away), or a settle txHash
    const _proof = await _settleProof(channelId)
    const _settledOk = Boolean(_proof && _proof.closed)
    if (!_settledOk) {
      log('UNSETTLED: settlement returned without a finalized Closed channel state — not counting as ok')
    }
    out(_settledOk ? {
      ok: true, mode: 'offer-session', ms: Date.now() - started, miner, endpoint, model,
      escrowFlop: Number(maxFlop) / 1e18, maxTokens, turns,
      perTurnGn: receipts.map((r) => String(r.gN)), gn: String(gn),
      channelId: u8aToHex(channelId), feeAtOpen: feeAt,
      spentFlop: Number(before - after) / 1e18, settlement, settleProof: _proof,
    } : {
      ok: false, code: 'UNSETTLED_NO_PROOF', mode: 'offer-session', ms: Date.now() - started,
      channelId: u8aToHex(channelId), gn: String(gn), settlement, settleProof: _proof,
      message: 'settlement returned but no finalized Closed channel state — treat as UNKNOWN',
    })
    if (!_settledOk) process.exitCode = 1
  } catch (err) {
    log(`ERROR ${String(err?.message || err).slice(0, 300)}`)
    let salvaged = null
    if (salvageSettle && session && session.turnsVerified() > 0) {
      try {
        log(`salvage: ${session.turnsVerified()} turns verified gn=${session.aggregateGn()} — wait allowance then cooperative close`)
        salvaged = await salvageSettle(session.aggregateGn())
        log('salvage cooperative close ok')
      } catch (e3) {
        log(`salvage failed: ${String(e3?.message || e3).slice(0, 160)}`)
      }
    }
    let _salvageProof = null
    if (salvaged && channelId) _salvageProof = await _settleProof(channelId)
    const _salvageOk = Boolean(salvaged && _salvageProof && _salvageProof.closed)
    if (salvaged && !_salvageOk) log('salvage returned without a finalized Closed state / txHash — not counting as ok')
    if (_salvageOk) {
      out({
        ok: true, mode: 'offer-session-salvage', ms: Date.now() - started,
        gn: String(session.aggregateGn()), turnsVerified: session.turnsVerified(),
        channelId: channelId ? u8aToHex(channelId) : null, settlement: salvaged,
        settleProof: _salvageProof,
        recoveredFrom: String(err?.message || err).slice(0, 200),
      })
    } else {
      // C04: close the channel even with 0 verified turns so the escrow is not orphaned
      try { if (session && (session.turnsVerified() > 0 || channelId)) await session.close() } catch (e2) { log(`force close after error failed: ${String(e2?.message || e2).slice(0, 160)}`) }
      // R-02: channel is open but `session` was never built (info/identity failure) — record it so
      // the reclaim/drain worker acts on it deterministically instead of relying on a later scan
      if (!session && channelId) {
        try {
          const _f = join(STATE, 'orphan-channels.json')
          let _l = []
          try { _l = JSON.parse(readFileSync(_f, 'utf8')) } catch {}
          if (!Array.isArray(_l)) _l = []
          _l.push({ channelId: u8aToHex(channelId), at: Date.now(), reason: String(err?.message || err).slice(0, 120) })
          writeFileSync(_f + '.tmp', JSON.stringify(_l.slice(-200)))
          renameSync(_f + '.tmp', _f)
        } catch {}
        log(`orphan channel ${u8aToHex(channelId).slice(0, 10)} — open without a session, queued for reclaim`)
      }
      // D-0542: the miner filled up between our check and our open — remember it for 2 min
      if (/MinerCapacityFullyReserved/.test(String(err?.message || err))) {
        try { _fullMap[miner] = Date.now() + 120000; writeFileSync(_fullF, JSON.stringify(_fullMap)); log('miner capacity full on open — marked full 2m') } catch {}
      }
      out({
        ok: false, code: err?.code || err?.name || 'ERROR', message: String(err?.message || err).slice(0, 400),
        ms: Date.now() - started, channelId: channelId ? u8aToHex(channelId) : null,
      })
      process.exitCode = 1
    }
  } finally {
    // the WS provider can hang on close after a dropped peer: never let a finished session
    // linger and hold the shooter's concurrency slot
    try { await Promise.race([api.disconnect(), new Promise((r) => setTimeout(r, 3000))]) } catch {}
    releaseOpenLock()
  }
  process.exit(process.exitCode || 0)
}

let _tries = 0
const _RPCS = ['wss://38-9-98-155.sslip.io', 'https://testnet.flop.network']
const _go = () => main().catch(async (e) => {
  console.error(e)
  const msg = String((e && (e.message || e)) || '')
  if (_tries < 6 && /UnknownBlock|4003|WebSocket|Failed WS|1006|not connected/i.test(msg)) {
    _tries++
    rpcIdx = (_tries + 1) % RPC_LIST.length
    const i = args.indexOf('--rpc')
    if (i >= 0) args[i + 1] = rpcUrl(rpcIdx)
    log(`transient rpc error — retry ${_tries}/6 on rpc ${rpcUrl(rpcIdx)}`)
    await new Promise((r) => setTimeout(r, 4000))
    return _go()
  }
  process.exit(1)
})
_go()
