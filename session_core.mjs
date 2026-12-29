#!/usr/bin/env node
/**
 * flop_farmOS — offer-open multi-turn session (recipe: 1 channel, N turns, same prompt every turn).
 * Author & maintainer: @frianowzki
 *
 * Opens the channel with the miner's SIGNED OFFER (openChannelWithOffer, not force-open), then
 * sends the same text every turn (context resets), max_tokens small, waits for the calibrated
 * allowance (gn <= cap * elapsed blocks) and closes cooperatively.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, statSync, renameSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto'
import { u8aToHex, hexToU8a } from '@polkadot/util'
import { connectFlopApi, getFlopNetworkProfile, computeChannel } from '@flop-labs/sdk'
import { createDirectSessionRuntime } from './node_modules/@flop-labs/sdk/dist/compute-channel/direct-session-chain.js'
import { requestSessionInfoProof } from './node_modules/@flop-labs/sdk/dist/compute-channel/peer-info.js'
import { offerFromRow } from './node_modules/@flop-labs/sdk/dist/compute-channel/offer-row.js'

const { ChannelSession, SessionKey, encodeChatTurnEnvelope, forceSettlePayable, signOfferAcceptance } = computeChannel
process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '90000'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || join(HERE, 'state')
import { AsyncLocalStorage } from 'node:async_hooks'
const _als = new AsyncLocalStorage()
let _openQueue = Promise.resolve()   // pool mode: in-process FIFO gate for channel opens (replaces the fs lock)
let args = process.argv.slice(2)
const flag = (n, d) => { const a = _als.getStore() || args; const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d }
const parseFlop = (s) => {
  const str = String(s).trim()
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`not a FLOP amount: ${str}`)
  const [whole, frac = ''] = str.split('.')
  return BigInt(whole) * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18))
}
const eqU8 = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0
const log = (m) => { const _s = _als.getStore(); console.error(`[session_offer ${new Date().toISOString().slice(11, 19)}${_s && _s._sid ? ' #' + _s._sid : ''}] ${m}`) }
const out = (o) => { const _s = _als.getStore(); console.log(JSON.stringify({ ...o, ...(_s && _s._sid ? { sid: _s._sid } : {}) }, (k, v) => (typeof v === 'bigint' ? v.toString() : v))) }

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

// --- short tx lifetime (KFA 0.1.29 idea): the chain includes a tx in the last 1-2 blocks of its era
// whatever the tip; the SDK signs a 64-block open and watches only 120 s, so on a slow chain it gives up
// before the channel lands. Re-sign mortal txs with a 32-block era (~1 min) via a tx Proxy.
async function __shortEra(api, options, blocks) {
  try {
    const era = options && options.era
    if (!(blocks > 0) || era === null || typeof era !== 'object' || era.isMortalEra !== true) return null
    if (options.blockHash === undefined || options.blockHash === null) return null
    const period = Number(era.asMortalEra.period.toString())
    const phase = Number(era.asMortalEra.phase.toString())
    if (!Number.isSafeInteger(period) || !Number.isSafeInteger(phase) || period <= blocks || period % blocks !== 0) return null
    const [born, best] = await Promise.all([api.rpc.chain.getHeader(options.blockHash), api.rpc.chain.getHeader()])
    const birth = Number(born.number.toString()), head = Number(best.number.toString())
    if (!Number.isSafeInteger(birth) || !Number.isSafeInteger(head) || birth % period !== phase) return null
    if (head < birth || head - birth >= blocks / 4) return null
    return blocks  // number era: polkadot-js builds ExtrinsicEra + blockHash itself (an ExtrinsicEra object without blockHash throws)
  } catch { return null }
}

function __tightApi(api) {
  const blocks = Number(process.env.FLOP_TX_ERA || 32)
  if (!(blocks > 0) || !api || !api.tx) return api
  const wrapTx = (tx) => {
    if (tx === null || typeof tx !== 'object' || typeof tx.signAsync !== 'function') return tx
    const signAsync = tx.signAsync.bind(tx)
    tx.signAsync = async (account, options) => {
      const short = await __shortEra(api, options, blocks)
      return signAsync(account, { ...(options || {}), ...(short === null ? {} : { era: short }) })
    }
    if (typeof tx.signAndSend === 'function') {
      const signAndSend = tx.signAndSend.bind(tx)
      tx.signAndSend = async (account, first, second) => {
        let opts = {}, cb
        if (typeof first === 'function' || first === undefined || first === null) cb = (typeof first === 'function' ? first : second)
        else { opts = { ...first }; cb = second }
        if (opts.era === undefined) opts.era = blocks  // mortal era (number): polkadot-js derives header/hash
        return signAndSend(account, opts, cb)
      }
    }
    return tx
  }
  const section = (calls) => new Proxy(calls, {
    get(target, method) {
      const make = Reflect.get(target, method)
      if (typeof make !== 'function') return make
      return new Proxy(make, { apply: (fn, _self, a) => wrapTx(Reflect.apply(fn, target, a)) })
    },
  })
  const calls = new Proxy(api.tx, {
    get(target, pallet) {
      const own = Reflect.get(target, pallet)
      return own !== null && typeof own === 'object' ? section(own) : own
    },
    apply: (fn, _self, a) => Reflect.apply(fn, api, a),
  })
  return new Proxy(api, {
    get(target, prop) {
      const value = Reflect.get(target, prop)
      if (prop === 'tx') return calls
      return typeof value === 'function' ? new Proxy(value, { apply: (fn, _self, a) => Reflect.apply(fn, target, a) }) : value
    },
  })
}

async function main(shared) {
  await cryptoWaitReady()
  const profile = getFlopNetworkProfile('testnet')
  let api = shared ? shared.api : await connectWithRetry(flag('rpc', profile.rpc), { expectedGenesisHash: profile.expectedGenesisHash })
  api = __tightApi(api)
  const started = Date.now()
  let session = null
  let channelId = null
  let salvageSettle = null
  let openLockDir = null
  let openLockHeld = false
  let openQueueRelease = null
  // release only a lock this process owns. The old finally removed the directory unconditionally,
  // which deleted the lock of whichever session held it.
  const releaseOpenLock = () => {
    if (openQueueRelease) { const r = openQueueRelease; openQueueRelease = null; try { r() } catch {} }
    if (!openLockHeld || !openLockDir) return
    openLockHeld = false
    try {
      const owner = Number(readFileSync(join(openLockDir, 'pid'), 'utf8').trim())
      if (owner > 0 && owner !== process.pid) return
    } catch {}
    try { rmSync(openLockDir, { recursive: true, force: true }) } catch {}
  }
  try {
    const miner = flag('miner'), endpoint = flag('endpoint'), model = flag('model')
    let prompt = readFileSync(flag('prompt-file'), 'utf8')
    let MODELN = 'qwen/qwen3-14b'
    try { MODELN = String(flag('model') || MODELN) } catch (e) {}
    const GF = MODELN.includes('32b') ? 3.5 : 1
    if (GF !== 1) {
      // 32B context is smaller: cap prompt at ~30k tokens (3.756 chars/token measured on prompt-vyn)
      const cap = Math.floor(30000 * 3.756)
      if (prompt.length > cap) prompt = prompt.slice(0, cap)
    }
    let turns = Number(flag('turns', '3'))
    const maxTokens = Number(flag('max-tokens', '256'))
    const maxFlop = parseFlop(flag('escrow', '0.5'))
    const durationSec = Number(flag('duration', '1200'))
    const feeCeiling = Number(flag('fee-ceiling', '120'))
    const timeoutMs = Number(flag('timeout', '2100')) * 1000
    const password = process.env.FLOP_KEY_PASSWORD
    if (!password) throw new Error('FLOP_KEY_PASSWORD missing')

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
      if (shared) { api = await shared.reconnect() } else { try { await api.disconnect() } catch (e) {} ; api = await connectWithRetry(flag('rpc', profile.rpc), { expectedGenesisHash: profile.expectedGenesisHash }) }
      api = __tightApi(api)
      rt = await mkRt()
      // a fresh runtime has no session-auth challenge until rt.info() runs; without it the
      // cooperative close throws "miner did not advertise a session authentication challenge"
      try {
        if (channelId && key && openedCh) await rt.info(channelId, key, openedCh.enclaveKey)
      } catch (e) {
        log('post-reconnect info failed: ' + String(e?.message || e).slice(0, 90))
        throw e
      }
      // session.cfg.chain still points at the OLD (disconnected) api -> force close would fail
      try { if (session && session.cfg) session.cfg.chain = rt.chain } catch {}
      log('rpc reconnected')
    }
    // every chain submission of this wallet (open / settle / force close) takes the same in-process
    // FIFO gate, so two txs never read the same accountNextIndex and replace each other
    const withNonceGate = async (fn) => {
      const prev = _openQueue
      let _rel
      _openQueue = new Promise((r) => { _rel = r })
      try { await prev.catch(() => {}); return await fn() } finally { try { _rel() } catch {} }
    }
    let identity
    const _idKey = shared && shared.cache ? `id:${model}:${flag('policy-index', '')}` : null
    if (_idKey && shared.cache.has(_idKey)) identity = shared.cache.get(_idKey)
    if (!identity) {
      try { identity = await rt.resolveIdentity() } catch (e) {
        const pi = flag('policy-index', '')
        if (pi === '') throw e
        identity = await resolveIdentityManual(api, model, Number(pi))
        log(`manual identity: policy-index ${pi} prec ${identity.precision} hash ${u8aToHex(identity.modelHash).slice(0, 12)}`)
      }
      if (_idKey) shared.cache.set(_idKey, identity)
    }
    let modelReq = (identity && identity.registryModel) || model
    const request0 = { version: 'flop.chat-turn.v1', model: modelReq, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }
    encodeChatTurnEnvelope(request0)

    const offersWithRetry = async () => {
      for (let i = 0; i < 14; i++) {
        try {
          const base = await rt.offers(identity)
          try {
            const mh = u8aToHex(identity.modelHash)
            const seen = new Set((base || []).map((c) => c && c.offer && String(c.offer.nonce)))
            for (const host of ['https://mailbox.testnet.flop.network', 'https://flopmesh.com', 'https://hayesfloptribe.com', 'https://flop-miner-doctor.vercel.app', 'https://edge-01.f.tensormesh.app']) {
              try {
                const r = await fetch(`${host}/api/session-offers?model=${mh}&limit=100`, { signal: AbortSignal.timeout(8000) })
                if (!r.ok) continue
                const d = await r.json()
                for (const x of (d.data || [])) if (x && x.offer && !seen.has(String(x.offer.nonce))) { try { base.push(offerFromRow(x)); seen.add(String(x.offer.nonce)) } catch {} }
              } catch {}
            }
            // ask the miner itself for a fresh signed offer (direct quote; indexers may lag/be stale)
            try {
              const dr = await fetch(`${endpoint}/session/offer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) })
              if (dr.ok) {
                const dj = await dr.json()
                if (dj && dj.offer && dj.minerSignature && !seen.has(String(dj.offer.nonce))) { try { base.push(offerFromRow(dj)); seen.add(String(dj.offer.nonce)); log('direct offer from miner nonce=' + String(dj.offer.nonce)) } catch {} }
              }
            } catch {}
          } catch {}
          return base
        } catch (e) {
          const msg = String(e?.message || e)
          if (i === 13 || !/503|502|504|discovery HTTP|fetch failed|timeout|TimeoutError/i.test(msg)) throw e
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
    const pickOffer = async () => {
      const head = (await api.rpc.chain.getHeader()).number.toNumber()
      const dbg = { n: 0, fwd: 0, mod: 0, esc: 0, dur: 0, exp: 0, usedn: 0 }
      const firsts = []
      const candidates = await offersWithRetry()
      for (let _i = candidates.length - 1; _i > 0; _i--) {
        const _j = Math.floor(Math.random() * (_i + 1))
        ;[candidates[_i], candidates[_j]] = [candidates[_j], candidates[_i]]
      }
      for (const cand of candidates) {
        dbg.n++
        const offer = cand.offer
        if (offer.forward || offer.miner !== miner) { dbg.fwd++; continue }
        if (!eqU8(offer.modelHash, identity.modelHash) || offer.precision !== identity.precision) { dbg.mod++; continue }
        if (!(offer.minEscrow <= maxFlop)) { dbg.esc++; if (firsts.length < 3) firsts.push('esc ' + offer.minEscrow + '>' + maxFlop); continue }
        if (!(offer.maxDuration >= rt.maxDuration)) { dbg.dur++; if (firsts.length < 3) firsts.push('dur ' + offer.maxDuration + '<' + rt.maxDuration); continue }
        if (Number(offer.expiry) <= head + 5) { dbg.exp++; if (firsts.length < 3) firsts.push('exp ' + offer.expiry + '<=' + (head + 5)); continue }
        if (usedNonces.has(String(offer.nonce))) { dbg.usedn++; continue }
        try {
          const used = await api.query.computeChannel.usedOfferNonces(miner, offer.nonce)
          if (used.isSome) { usedNonces.add(String(offer.nonce)); continue }
        } catch (e) { log(`usedOfferNonces read failed, skipping offer: ${String(e?.message || e).slice(0, 60)}`); continue }
        return cand
      }
      log('pickOffer none ' + JSON.stringify(dbg) + ' ' + firsts.join(' | ') + ' head=' + head + ' maxFlop=' + maxFlop + ' rtDur=' + rt.maxDuration)
      return undefined
    }
    let signed = await pickOffer()
    for (let _att = 0; !signed && _att < 4; _att++) {
      log(`pickOffer retry ${_att + 1}/4 in 2.5s (waiting for a fresh signed offer)`)
      await new Promise((r) => setTimeout(r, 2500))
      signed = await pickOffer()
    }
    if (!signed) throw new Error('no live signed offer matches (escrow/duration/model)')

    const waitCap = flag('wait-capacity', '0') === '1'
    if (waitCap) {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      let capOk = false
      for (let i = 0; Date.now() - started < timeoutMs - 60000; i++) {
        const at = await api.at(await api.rpc.chain.getFinalizedHead())
        const block = (await api.rpc.chain.getHeader()).number.toNumber()
        const cap = Number((await at.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON().capGflopsPerSec)
        const rate = Number((await at.query.computeChannel.minerCapacityReservationRate(miner)).toString())
        const raw = (await at.query.computeChannel.minerCapacityReservations(miner)).toJSON() || []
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
      if (!capOk) throw new Error('wait-capacity timed out before an open')
      const repicked = await pickOffer()
      if (!repicked) throw new Error('no live signed offer matches (escrow/duration/model): remaining offers already used')
      signed = repicked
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
    {
      // tmp + rename: writeFileSync mode is ignored when the file already exists
      const _ip = join(STATE, `sdk-intent-${account.address}.json`)
      writeFileSync(_ip + '.tmp', JSON.stringify({
        version: 1, genesisHash: u8aToHex(rt.genesisHash), agent: rt.agentAddress, miner, model,
        sessionSeed: u8aToHex(seed), offerNonce: String(signed.offer.nonce), escrow: maxFlop.toString(),
        maxDuration: rt.maxDuration.toString(), turns,
      }, null, 2), { mode: 0o600 })
      renameSync(_ip + '.tmp', _ip)
    }

    // pre-open readiness probe (strong): the miner's signed info proof must say ready + same model
    {
      let okProbe = false, lastErr = ''
      for (let pr = 0; pr < 3 && !okProbe; pr++) {
        try {
          const { proof } = await requestSessionInfoProof(endpoint, fetch, AbortSignal.timeout(12000), 2)
          if (!proof || proof.ready !== true) throw new Error('miner not ready (proof.ready!=true)')
          const md = proof.model_identity && (proof.model_identity.modelHash || proof.model_identity.model_hash)
          if (identity && identity.modelHash && md) {
            const hx = (v) => (typeof v === 'string' ? v : Buffer.from(v).toString('hex')).replace(/^0x/, '').toLowerCase()
            if (hx(md) !== hx(identity.modelHash)) throw new Error(`proof model mismatch ${hx(md).slice(0,8)} vs ${hx(identity.modelHash).slice(0,8)}`)
          }
          okProbe = true
        } catch (e) { lastErr = String(e?.message || e).slice(0, 90) }
        if (!okProbe) await new Promise((rr) => setTimeout(rr, 2000 * (pr + 1)))
      }
      if (!okProbe) throw new Error(`miner info-proof not ready before open: ${lastErr}`)
    }
    log(`offer-opening ${turns}-turn session on ${miner} escrow=${flag('escrow', '0.5')} maxTokens=${maxTokens} fee=${feeAt.toFixed(2)}x`)
    // per-wallet open lock: hold until our open tx is finalized so the next session
    // cannot reuse the same nonce (a replacement tx would drop this one -> UNCONFIRMED)
    // wait for the wallet nonce lane BEFORE taking the open lock: a pending tx at the chain nonce
    // (drainer timeout / CLI finalize) used to be waited out while HOLDING the lock -> every other
    // session timed out with 'open lock busy' after 300 s
    for (let wp = 0; wp < 40; wp++) {
      try {
        const _cn = (await api.query.system.account(account.address)).nonce.toNumber()
        const _nx = (await api.rpc.system.accountNextIndex(account.address)).toNumber()
        if (_nx <= _cn) break
        if (wp === 0) log(`waiting nonce lane (pre-lock): chain=${_cn} next=${_nx}`)
      } catch {}
      await new Promise((r) => setTimeout(r, 3000))
    }
    openLockDir = `/tmp/flop-openlock-${account.address}`
    const beatLock = () => { try { writeFileSync(join(openLockDir, 'beat'), String(Date.now())) } catch {} }
    // long-haul sessions (>= 80 turns) get priority for the wallet open lock: they mark a
    // .longwait file; short sessions yield while it is fresh (max 180 s) and long ones wait longer
    const longWaitFile = openLockDir + '.longwait'
    const isLong = turns >= 80
    if (isLong) { try { writeFileSync(longWaitFile, String(process.pid)) } catch {} }
    if (shared) {
      // pool mode: in-process FIFO gate instead of the filesystem lock — no 'open lock busy':
      // every session waits its turn in order, and a hung holder is cut by the 150 s submit
      // timeout + releaseOpenLock() (which wakes the next waiter)
      const prev = _openQueue
      let _rel
      _openQueue = new Promise((r) => { _rel = r })
      openQueueRelease = _rel
      await prev.catch(() => {})
      openLockHeld = true
    } else {
      for (let li = 0; li < (isLong ? 420 : 300) && !openLockHeld; li++) {
        if (!isLong) {
          try {
            if (existsSync(longWaitFile) && Date.now() - statSync(longWaitFile).mtimeMs < 180000) {
              await new Promise((r) => setTimeout(r, 1000)); continue
            }
          } catch {}
        }
        try {
          mkdirSync(openLockDir)
          try { writeFileSync(join(openLockDir, 'pid'), String(process.pid)) } catch {}
          openLockHeld = true; break
        } catch (e) {
          // stale lock: owner process is gone (killed / crashed) -> take over at once;
          // otherwise only after the long safety window
          try {
            let ownerDead = false
            let hasPid = false
            try {
              const _p = Number(readFileSync(join(openLockDir, 'pid'), 'utf8').trim())
              if (_p > 0) {
                hasPid = true
                try { process.kill(_p, 0) } catch (ke) { if (ke && ke.code === 'ESRCH') ownerDead = true }
              }
            } catch {}
            // never steal from a LIVE owner just because the dir mtime is old (a live session may
            // hold it >15 min legitimately); only a dead or pid-less-old lock is stale
            let beatStale = false
            try {
              const _b = Number(readFileSync(join(openLockDir, 'beat'), 'utf8').trim())
              if (_b > 0 && Date.now() - _b > 240000) beatStale = true
            } catch {}
            if (ownerDead || beatStale || (!hasPid && Date.now() - statSync(openLockDir).mtimeMs > 600000)) {
              log(`open lock stale (ownerDead=${ownerDead} hasPid=${hasPid} beatStale=${beatStale}) — taking over`)
              // atomic stale reclaim: rename the old dir away; only the winner of the rename proceeds
              const _q = openLockDir + '.stale.' + process.pid + '.' + Date.now()
              try { renameSync(openLockDir, _q) } catch { await new Promise((r) => setTimeout(r, 500)); continue }
              try { rmSync(_q, { recursive: true, force: true }) } catch {}
              continue
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 1000))
        }
      }
      if (!openLockHeld) { try { if (isLong) rmSync(longWaitFile, { force: true }) } catch {} throw new Error('open lock busy: another session holds the wallet open lock (aborting before open)') }
    }
    try { if (isLong) rmSync(longWaitFile, { force: true }) } catch {}
    beatLock()
    // wait for the wallet nonce lane to be clear: a pending tx (e.g. a drainer timeout) at the
    // chain nonce makes our open collide -> 1014 priority clash / unconfirmed
    for (let w = 0; w < 15; w++) {
      try {
        const _cn = (await api.query.system.account(account.address)).nonce.toNumber()
        const _nx = (await api.rpc.system.accountNextIndex(account.address)).toNumber()
        if (_nx <= _cn) break
        if (w === 0) log(`waiting nonce lane (locked): chain=${_cn} next=${_nx}`)
      } catch {}
      await new Promise((r) => setTimeout(r, 2000))
    }
    const headBeforeOpen = await api.rpc.chain.getHeader().then((h) => h.number.toNumber()).catch(() => 0)
    const recoverOpened = async () => {
      try {
        const head = (await api.rpc.chain.getHeader()).number.toNumber()
        const wantModel = u8aToHex(identity.modelHash).toLowerCase()
        for (let n = head; n >= Math.max(1, headBeforeOpen - 1, head - 120); n--) {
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
      const cap = full ? 2000000000000000000n : 500000000000000000n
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
          if (cap - sum < rate) throw new Error(`miner capacity full before open: free=${cap - sum} rate=${rate}`)
        } catch (e) {
          if (/miner capacity full/.test(String(e?.message || e))) throw e
        }
      }
      if (!stale) return
      usedNonces.add(String(signed.offer.nonce))
      const next = await pickOffer()
      if (!next) throw new Error(`offer nonce ${signed.offer.nonce} used/expired before submit and no other unused offer for this miner`)
      signed = next
      accepted = { ...accepted, offer: signed.offer }
      open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
      log(`offer stale before submit, switched to offer nonce=${signed.offer.nonce}`)
    }
    let opened
    const waitForNonce = [15000, 30000, 45000, 60000, 60000, 60000]
    for (let at = 0; at < 7; at++) {
      let _pt = null
      { const _keep = process.env.FLOP_TIP_OPEN; delete process.env.FLOP_TIP_OPEN; try { _pt = await poolTipFor() } finally { if (_keep !== undefined) process.env.FLOP_TIP_OPEN = _keep } }
      if (_pt) process.env.FLOP_TIP_OPEN = _pt.toString()
      let _baseNonce = 0
      try { _baseNonce = (await api.query.system.account(account.address)).nonce.toNumber() } catch {}
      try { await refreshOfferBeforeSubmit() } catch (e) {
        releaseOpenLock()
        throw e
      }
      // re-check the nonce lane right before submitting (the lock wait can be 2 min)
      for (let _w = 0; _w < 20; _w++) {
        try {
          const _cn2 = (await api.query.system.account(account.address)).nonce.toNumber()
          const _nx2 = (await api.rpc.system.accountNextIndex(account.address)).toNumber()
          if (_nx2 <= _cn2) break
        } catch {}
        await new Promise((r) => setTimeout(r, 1500))
      }
      // pool gate: a loaded tx pool answers 1016 'Immediately Dropped' — don't submit into it
      for (let _pg = 0; _pg < 20; _pg++) {
        try {
          const _pend = await api.rpc.author.pendingExtrinsics()
          const _own = _pend.filter((t) => t.isSigned && t.signer.toString() === account.address).length
          if (_own === 0) break
          if (_pg === 0) log(`pool gate: ${_own} own tx pending — waiting before submit`)
        } catch {}
        await new Promise((r) => setTimeout(r, 3000))
      }
      beatLock()
      try {
        let _to
        opened = await Promise.race([
          rt.chain.openChannelWithOffer(open),
          new Promise((_, rej) => { _to = setTimeout(() => rej(new Error('open submit hung >150s (subscription died)')), 150000) }),
        ])
        clearTimeout(_to)
        break
      }
      catch (e) {
        const m = String(e && e.message || e)
        try { log(`open err detail: status=${e && e.status || ''} code=${e && e.code || ''} cause=${String(e && e.cause && (e.cause.message || e.cause) || '').slice(0, 160)}`) } catch {}
        const _det = m + ' ' + String(e && e.cause && (e.cause.message || e.cause) || '')
        if (at < 6 && /1016|Immediately Dropped|couldn't enter the pool|could not enter the pool/i.test(_det)) {
          log(`pool limit drop (1016) -> backoff + retry ${at + 1}/6`)
          for (let _w2 = 0; _w2 < 30; _w2++) {
            try {
              const _pend = await api.rpc.author.pendingExtrinsics()
              const _own = _pend.filter((t) => t.isSigned && t.signer.toString() === account.address).length
              if (_own === 0) break
            } catch {}
            await new Promise((r) => setTimeout(r, 2000))
          }
          await new Promise((r) => setTimeout(r, 2000 + Math.floor(Math.random() * 5000)))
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
              const pend = await api.rpc.author.pendingExtrinsics()
              const still = pend.some((t) => t.isSigned && t.signer.toString() === account.address && t.nonce.toNumber() === n0)
              if (!still) break
            } catch {}
          }
          continue
        }
        if (/OfferNonceUsed/.test(m) && at < 6) {
          usedNonces.add(String(signed.offer.nonce))
          const next = await pickOffer()
          if (!next) { log(`offer nonce ${signed.offer.nonce} used and no other unused offer for this miner`); throw e }
          signed = next
          accepted = { ...accepted, offer: signed.offer }
          open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
          log(`offer nonce used, retry ${at + 1}/6 with offer nonce=${signed.offer.nonce}`)
          continue
        }
        if (/unconfirmed/i.test(m)) {
          log(`open unconfirmed -> scanning blocks for ChannelOpened (${m.slice(0, 60)})`)
          beatLock()
          const r = await recoverOpened()
          if (r) { opened = r; break }
          // 4.3 settle outcome: wait until nonce advances, pending disappears, or ~60s
          let _included = false
          for (let w = 0; w < 50; w++) {
            await new Promise((rr) => setTimeout(rr, 5000))
            try { writeFileSync(join(openLockDir, 'alive'), String(Date.now())) } catch {}
            beatLock()
            let nnow = _baseNonce
            try { nnow = (await api.query.system.account(account.address)).nonce.toNumber() } catch {}
            if (nnow > _baseNonce) { _included = true; log(`open tx landed at nonce ${_baseNonce} but no ChannelOpened (failed on-chain, fee paid)`); break }
            try {
              const pend = await api.rpc.author.pendingExtrinsics()
              const still = pend.some((tx) => tx.isSigned && tx.signer.toString() === account.address && tx.nonce.toNumber() === _baseNonce)
              if (!still) { log(`open tx dropped from pool (nonce ${_baseNonce} not advanced)`); break }
            } catch {}
          }
          if (_included) {
            const r2 = await recoverOpened()
            if (r2) { opened = r2; break }
            // nonce was consumed by an older/stale tx that landed but dispatched-failed
            // (e.g. leftover immortal-era open, offer expired). Lane is clear now -> fresh offer + retry
            if (at < 6) {
              const next = await pickOffer().catch(() => null)
              if (next) {
                signed = next
                accepted = { ...accepted, offer: signed.offer }
                open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
                log(`nonce consumed by failed tx -> retry ${at + 1}/6 with fresh offer nonce=${signed.offer.nonce}`)
                continue
              }
            }
          }
        }
        throw e
      }
    }
    channelId = opened.channelId
    log(`offer open submitted channel=${u8aToHex(channelId)}${opened.recovered ? ' (recovered)' : ''}`)
    try {
      // walletwatch.sh reclaims by the channelId stored in this intent
      const ip = join(STATE, `sdk-intent-${account.address}.json`)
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
        const gnFull = gnOfChars(prompt.length)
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
          const MAXT = Math.max(1, Math.min(capT, fitT > 0 ? fitT : capT))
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
        let _cto
        try {
          const _res = await Promise.race([
            session.closeCooperative(async (claim) => {
              const result = await withNonceGate(() => rt.close(claim, key, scanFrom))
              if (!result) throw new Error('miner has no cooperative chain submitter')
              return result
            }),
            new Promise((_, rej) => { _cto = setTimeout(() => rej(new Error('cooperative close timed out after 150s')), 150000) }),
          ])
          clearTimeout(_cto)
          return _res
        } catch (e) {
          clearTimeout(_cto)
          const m = String(e?.message || e)
          // WS dropped while waiting for the close tx: the settle may have LANDED (SubmissionError
          // just means we lost the subscription). Reconcile with on-chain channel state before
          // retrying, otherwise the session dies even though the voucher is already minted.
          if (/unconfirmed/i.test(m)) {
            try {
              const sj = (await api.query.computeChannel.channels(channelId)).toJSON() || {}
              const stt = sj.state
              const sname = typeof stt === 'string' ? stt : (stt && typeof stt === 'object' ? Object.keys(stt)[0] : '')
              if (sname && sname.toLowerCase() !== 'open') {
                log(`close reconciled on-chain: channel state=${sname} -> settled (tx landed during the WS drop)`)
                return { reconciled: true, state: sname }
              }
            } catch (e2) {}
          }
          // miner lost/never advertises the session auth challenge -> cooperative close impossible:
          // bail immediately so the caller falls through to force close (session.close())
          if (/session authentication challenge/i.test(m) || /session authentication challenge/i.test(String((e && e.errors) || ''))) throw e
          // miner answers 401 for /session/close when its session state is gone (miner restart / WS drop):
          // cooperative close is impossible — bail now so the caller does the on-chain force close
          if (/→\s*401|session\/close[^\n]{0,80}401/i.test(m)) throw e
          if (/WebSocket|not connected|disconnected|unconfirmed|reconcil|cooperative close|timed out|timeout|fetch failed|ECONN/i.test(m)) {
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
          if (!retriable) throw e
          if (/WebSocket|not connected|disconnected|Failed WS|socket/i.test(m)) {
            try { await reconnect() } catch (e2) { log('turn-reconnect failed: ' + String(e2?.message || e2).slice(0, 120)) }
          }
          await sleepMs(6000)
        }
      }
      if (!receipt) throw new Error(`turn ${i + 1} failed after 10 attempts`)
      receipts.push(receipt)
      log(`turn ${i + 1}/${turns} done gN=${receipt.gN} aggregate=${session.aggregateGn()} ms=${Date.now() - t0}`)
      if (Date.now() - started > timeoutMs) {
        if (session.turnsVerified() >= 2) {
          log(`session timeout ${timeoutMs / 1000}s after turn ${i + 1} — stopping early, settling ${session.turnsVerified()} verified turns`)
          break
        }
        throw new Error(`session exceeded timeout ${timeoutMs / 1000}s after turn ${i + 1}`)
      }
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
        if (ca < 4 && /unconfirmed|timeout/i.test(cm)) {
          log(`close retry ${ca + 1}/4 after: ${cm.slice(0, 90)}`)
          await new Promise((r) => setTimeout(r, 8000 + ca * 12000))
          continue
        }
        log(`cooperative close failed (${cm.slice(0, 160)}) — trying force close`)
        try { await reconnect() } catch (e) { log('reconnect before force close failed: ' + String(e?.message || e).slice(0, 100)) }
        settlement = await withNonceGate(() => session.close())
        break
      }
    }
    const after = (await api.query.system.account(account.address)).data.free.toBigInt()
    out({
      ok: true, mode: 'offer-session', ms: Date.now() - started, miner, endpoint, model,
      escrowFlop: Number(maxFlop) / 1e18, maxTokens, turns,
      perTurnGn: receipts.map((r) => String(r.gN)), gn: String(gn),
      channelId: u8aToHex(channelId), feeAtOpen: feeAt,
      spentFlop: Number(before - after) / 1e18, settlement,
    })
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
    if (salvaged) {
      out({
        ok: true, mode: 'offer-session-salvage', ms: Date.now() - started,
        gn: String(session.aggregateGn()), turnsVerified: session.turnsVerified(),
        channelId: channelId ? u8aToHex(channelId) : null, settlement: salvaged,
        recoveredFrom: String(err?.message || err).slice(0, 200),
      })
    } else {
      try { if (session && session.turnsVerified() > 0) await withNonceGate(() => session.close()) } catch (e2) { log(`force close after error failed: ${String(e2?.message || e2).slice(0, 160)}`) }
      out({
        ok: false, code: err?.code || err?.name || 'ERROR', message: String(err?.message || err).slice(0, 400),
        ms: Date.now() - started, channelId: channelId ? u8aToHex(channelId) : null,
      })
      process.exitCode = 1
    }
  } finally {
    // the WS provider can hang on close after a dropped peer: never let a finished session
    // linger and hold the shooter's concurrency slot
    if (!shared) { try { await Promise.race([api.disconnect(), new Promise((r) => setTimeout(r, 3000))]) } catch {} }
    releaseOpenLock()
  }
  if (!shared) process.exit(process.exitCode || 0)
}

let _shared = null
export function setShared(s) { _shared = s }
export async function runSession(argArr, sid, shardShared) { if (sid !== undefined) argArr._sid = sid; return _als.run(argArr, () => main(shardShared !== undefined ? shardShared : _shared)) }

if (!globalThis.__FLOP_POOL__) {
let _tries = 0
const _RPCS = ['wss://38-9-98-155.sslip.io', 'https://testnet.flop.network']
const _go = () => main().catch(async (e) => {
  console.error(e)
  const msg = String((e && (e.message || e)) || '')
  if (_tries < 6 && /UnknownBlock|4003/.test(msg)) {
    _tries++
    const i = args.indexOf('--rpc')
    const url = _RPCS[_tries % 2]
    if (i >= 0) args[i + 1] = url
    log(`UnknownBlock — retry ${_tries}/6 on rpc ${url}`)
    await new Promise((r) => setTimeout(r, 6000))
    return _go()
  }
  process.exit(1)
})
_go()
}
