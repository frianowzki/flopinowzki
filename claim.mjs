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
// claim.mjs — faucet claim for every wallet in config.json (async lane, same nonce on retry).
//   node claim.mjs --config config.json              (loop, one attempt per minute, all wallets)
//   node claim.mjs --config config.json --once       (one attempt per wallet, then exit)
//   node claim.mjs --config config.json --wallet w1  (just one wallet)
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { loadConfig, password, log, proxiedFetch, readState, writeState, sleep, takeLock, dropLock } from './common.mjs'

// Every grant that succeeds writes exactly one "GRANT ok" line, whichever path it took, so a day's
// count is `grep -c "GRANT ok"` instead of reading daily-budget.json and guessing which of the other
// two wordings ("200 granted", "finalized") counts as a grant.
const grantOk = (w, tx, via) => log(w, 'claim', `GRANT ok via=${via} tx=${tx || '?'}`)

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
// F-03: explorer override for tests / mirrors (--explorer or FLOP_EXPLORER)
const EXPLORER = String(flag('explorer', process.env.FLOP_EXPLORER || 'https://testnet.flopscan.io')).replace(/\/$/, '')
const RPC_URL = String(flag('rpc', process.env.FLOP_RPC || 'https://testnet.flop.network'))
const ONCE = args.includes('--once')
const only = flag('wallet', '')
const cfg = loadConfig(flag('config', 'config.json'))
const FAUCET = (cfg.faucet || 'https://faucet.flop.network').replace(/\/$/, '')
// fast mode: retry the busy edge every 5-10 s instead of honouring the 30 s Retry-After
const FAST_MODE = ['1', 'true', 'yes', 'on'].includes(String(process.env.CLAIM_FAST || '').toLowerCase())
// the faucet sits behind a WAF that answers a bare undici request with an HTML block page; a
// normal browser-shaped request is served JSON. These headers do not change what is sent, only
// what the edge thinks is asking.
const CLIENT_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
}
const GENESIS = cfg.genesis || '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800'
// no local cooldown by default: the faucet itself rejects with agent_spend_missing or
// agent_daily_cap, and those are the only real limits (refill = 2x spend; exact caps move — see /limits).
// a burst of parallel claims from one IP is what triggered Cloudflare 1015; sequential by default
const _numOr = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
const CLAIM_CONC = Math.max(1, _numOr(cfg.claimConcurrency, 1))
// and a floor between requests, because 503s count against the edge budget too
const MIN_GAP_MS = Math.max(5, _numOr(cfg.claimGapSeconds, 20)) * 1000  // F-04: NaN gap used to disable spacing
let lastRequestAt = 0

const MIN_HOURS = Number.isFinite(Number(cfg.claimMinHours)) ? Math.max(0, Number(cfg.claimMinHours)) : 0
if (cfg.claimMinHours !== undefined && !Number.isFinite(Number(cfg.claimMinHours))) {
  console.error(`warning: claimMinHours="${cfg.claimMinHours}" is not a number — using 0 (the faucet enforces the real limits)`)
}

const wallets = cfg.wallets.filter((w) => !only || w.name === only)
if (!wallets.length) { console.error('no matching wallet in config'); process.exit(1) }

await cryptoWaitReady()
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
for (const w of wallets) {
  // one unreadable keystore must not stop the other wallets
  try {
    const pair = kr.addFromJson(JSON.parse(readFileSync(w.keystore, 'utf8')))
    pair.decodePkcs8(password(w))
    w.address = pair.address
    w.sign = (msg) => '0x' + Buffer.from(pair.sign(Buffer.from(msg, 'utf8'))).toString('hex')
  } catch (e) {
    log(w, 'claim', `keystore unusable: ${String(e && e.message || e).slice(0, 100)}`)
  }
}
const usable = wallets.filter((w) => w.address)

function sign(address, nonce) {
  const w = wallets.find((x) => x.address === address)
  return w.sign(`flop-faucet-agent/v1|${GENESIS}|${address}|${nonce}`)
}

function retryAfter(res, fallback) {
  const raw = res && res.headers ? res.headers.get('retry-after') : null
  if (!raw) return fallback
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0) return Math.min(n, 120)
  const at = Date.parse(raw)                     // "Wed, 21 Oct 2015 07:28:00 GMT"
  if (Number.isFinite(at)) return Math.max(1, Math.min((at - Date.now()) / 1000, 120))
  return fallback
}

// A replayed grant hash is NOT a grant: the faucet sometimes answers 200 "granted" (or a
// receipt finalized) with the wallet's PREVIOUS grant tx. Verify the tx is a fresh block and
// actually pays this wallet before treating it as a grant.
const _grantSeenFile = join(process.env.FLOP_STATE || process.cwd(), 'grant-seen.json')
let _grantSeen = new Set()
try { if (existsSync(_grantSeenFile)) for (const h of JSON.parse(readFileSync(_grantSeenFile, 'utf8'))) _grantSeen.add(h) } catch {}

async function verifyGrantTx(w, txHash) {
  try {
    const r = await fetch(`${EXPLORER}/api/transactions/${txHash}`,
      { headers: { 'user-agent': 'flop-claim/2' }, signal: AbortSignal.timeout(20000) })
    if (!r.ok) return { ok: false, inconclusive: true, why: `explorer ${r.status}` }
    const d = await r.json()
    const bn = Number(d.blockNumber || 0)
    if (!bn) return { ok: false, inconclusive: true, why: 'no blockNumber' }
    if (d.success !== true) return { ok: false, why: 'tx success not confirmed' }
    // F-01: prove the tx actually pays THIS wallet (dest == address, positive value) and succeeded.
    // Fail closed: no substring fallback — a wallet address appearing elsewhere in the JSON proves nothing.
    let paid = 0
    try {
      const pstr = JSON.stringify(d.params || {})
      // explorer prints planck values with thousands separators ("15,000,000,000,000,000,000"):
      // capture the whole comma-grouped number and strip the separators — a [0-9]+ capture read
      // "15,000..." as 15 and every real grant was rejected as dust (measured 12:24Z, a 15 FLOP
      // grant to this wallet logged "tx pays only 1.5e-17 FLOP — NOT a fresh grant").
      const re = new RegExp('"dest"\\s*:\\s*\\{[^}]*"Id"\\s*:\\s*"' + w.address + '"\\s*\\}[^}]*"value"\\s*:\\s*"?([0-9][0-9,_]*)', 'g')
      let mm
      while ((mm = re.exec(pstr))) paid += Number(String(mm[1]).replace(/[,_]/g, '')) / 1e18
    } catch {}
    if (!(paid > 0)) return { ok: false, why: 'tx does not pay this wallet' }
    if (paid < 1) return { ok: false, why: `tx pays only ${paid} FLOP` }
    // replay guard: a txHash that already counted as a grant is never a fresh grant
    if (_grantSeen.has(txHash)) return { ok: false, why: 'grant tx already counted (replay)' }
    let head = NaN
    try {
      const hr = await fetch(RPC_URL, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'chain_getHeader', params: [] }),
        signal: AbortSignal.timeout(12000) })
      const hj = await hr.json()
      head = parseInt(hj && hj.result && hj.result.number, 16)
    } catch { return { ok: false, inconclusive: true, why: 'head fetch failed' } }
    if (!Number.isFinite(head)) return { ok: false, inconclusive: true, why: 'head unknown' }
    if (bn > head) return { ok: false, why: `future block ${bn} (head ${head})` }
    if (head - bn > 1200) return { ok: false, why: `old block ${bn} (head ${head})` }
    _grantSeen.add(txHash)
    try { writeFileSync(_grantSeenFile, JSON.stringify([..._grantSeen].slice(-500))) } catch {}
    return { ok: true, block: bn, flop: paid }
  } catch (e) { return { ok: false, inconclusive: true, why: 'verify error ' + String((e && e.message) || e).slice(0, 60) } }
}

// queue-aware pacing: read the faucet's claim-queue depth (cached 30 s) so a nearly full queue
// backs off longer instead of hammering the edge into a Cloudflare 429.
let _qCache = { t: 0, v: null, f: null }
async function queueInfo() {
  if (Date.now() - _qCache.t < 30000) return _qCache.v
  try {
    const r = await fetch(`${FAUCET}/limits`, { headers: { 'user-agent': 'flop-claim/2' }, signal: AbortSignal.timeout(8000) })
    const j = await r.json()
    const _fa = (j || {}).faucet || {}
    _qCache = { t: Date.now(), v: (_fa.agent || {}).queue || null,
                f: { status: _fa.status || '', funded: _fa.funded, balanceFlop: _fa.balanceFlop } }
  } catch { _qCache = { t: Date.now(), v: _qCache.v, f: _qCache.f } }
  return _qCache.v
}

// Claim-run gate: when the faucet's own wallet is at/below its floor the faucet answers every
// claim with low_balance (or the edge with faucet_busy) — a 5 s burst can never succeed and only
// burns the per-IP budget the next real grant needs. Read /limits (same 30 s cache) and back off
// instead of hammering, keeping the nonce so the claim is still the same one when the pool refills.
async function faucetPoolGate() {
  await queueInfo()
  const f = _qCache.f
  if (f && (f.funded === false || /low_balance|paused|maintenance/i.test(String(f.status || '')))) return f
  return null
}

async function pollReceipt(w, st) {
  // a receipt is the only handle on an accepted claim: poll it until it resolves, and if the
  // faucet side failed, drop it so the next cycle is not stuck re-polling a dead receipt
  for (let i = 0; i < 40 && st.receipt; i++) {
    let pr
    try {
      pr = await proxiedFetch(w, `${FAUCET}/v1/testnet/agent-claims/status?receipt=${encodeURIComponent(st.receipt)}`,
        { headers: { ...CLIENT_HEADERS, authorization: `Bearer ${st.receipt}` }, timeoutMs: 25000 })
    } catch { await sleep(15000); continue }
    const pj = await pr.json().catch(() => ({}))
    const status = String(pj.status || '')
    const waitSeconds = Math.max(5, retryAfter(pr, 20))
    if (/included|finalized/i.test(status)) {
      const _rtx = pj.txHash || pj.tx_hash
      if (!/^0x[0-9a-f]{64}$/i.test(String(_rtx || ''))) {   // A3-H10: no grant without a well-formed txHash
        log(w, 'claim', `receipt status=${status} without a valid txHash — waiting`)
        await sleep(waitSeconds * 1000)
        continue
      }
      const _vg = await verifyGrantTx(w, _rtx)
      if (!_vg.ok && _vg.inconclusive) {
        log(w, 'claim', `finalized tx=${_rtx} unverified (${_vg.why}) — receipt kept, will re-check`)
        await sleep(waitSeconds * 1000)
        continue
      }
      if (!_vg.ok) {
        log(w, 'claim', `finalized tx=${_rtx} rejected: ${_vg.why} — NOT a fresh grant; receipt cleared, fresh nonce`)
        st.receipt = null
        st.receiptAt = null
        st.nonce = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100)
        writeState(w, 'claim', st)
        return 'failed'
      }
      log(w, 'claim', `finalized tx=${_rtx}`)
      grantOk(w, _rtx, 'receipt')
      st.lastClaim = Date.now()
      st.nonce = null
      st.receipt = null
      st.receiptAt = null
      writeState(w, 'claim', st)
      return 'granted'
    }
    if (/transfer_failed/i.test(status)) {
      log(w, 'claim', 'transfer_failed — dead receipt cleared, fresh nonce for the next cycle')
      st.receipt = null
      st.receiptAt = null
      st.nonce = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100)
      writeState(w, 'claim', st)
      return 'failed'
    }
    // a receipt whose status read answers 5xx for >90 min is a dead entry in the faucet's
    // store (unknown receipts answer 404, live ones 200): keeping it blocks the wallet forever.
    if (pr.status >= 500) {
      const _age = Date.now() - Number(st.receiptAt || 0)
      if (st.receiptAt && _age > 90 * 60e3) {
        log(w, 'claim', `receipt ${String(st.receipt).slice(0, 18)} status ${pr.status} for ${Math.round(_age / 60e3)}min — dead receipt cleared, fresh nonce`)
        st.receipt = null
        st.receiptAt = null
        st.nonce = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100)
        writeState(w, 'claim', st)
        return 'failed'
      }
    }
    await sleep(waitSeconds * 1000)
  }
  return 'pending'
}

async function claimOnce(w) {
  const st = readState(w, 'claim')
  const last = Number(st.lastClaim || 0)
  if (Date.now() - last < MIN_HOURS * 3600e3) {
    log(w, 'claim', `skip: granted ${Math.round((Date.now() - last) / 3600e3)}h ago`)
    return { r: 'skip' }
  }
  if (!st.nonce) {
    st.nonce = String(Date.now())
    writeState(w, 'claim', st)
  }

  // a receipt from a previous run may still be pending: check it before asking for a new grant,
  // otherwise a restart orphans an accepted claim forever
  if (st.receipt) {
    const done = await pollReceipt(w, st)
    // callers read out.r, so a bare string fell through to the wrong branch; and a receipt that
    // is still pending must NOT trigger a second POST for the same address
    if (done === 'granted') return { r: 'granted' }
    if (done === 'failed') return { r: 'error' }
    return { r: 'pending' }
  }
  // pool gate: an unfunded faucet refuses every claim, so do not spend a claim window on it
  const _pg = await faucetPoolGate()
  if (_pg) {
    log(w, 'claim', `faucet ${_pg.status} funded=${_pg.funded} balance=${_pg.balanceFlop ?? '?'} — pool below floor, back off (nonce kept)`)
    return { r: 'pause', wait: 300e3 + Math.random() * 60000 }
  }
  // reserve the slot before awaiting: two concurrent wallets used to read the same
  // lastRequestAt, sleep together and hit the faucet in the same millisecond
  const slot = Math.max(Date.now(), lastRequestAt + MIN_GAP_MS)
  lastRequestAt = slot
  if (slot > Date.now()) await sleep(slot - Date.now())
  const body = JSON.stringify({ address: w.address, nonce: st.nonce, signature: sign(w.address, st.nonce), async: true })
  let r
  try {
    r = await proxiedFetch(w, `${FAUCET}/v1/testnet/agent-claims`, {
      method: 'POST', headers: { ...CLIENT_HEADERS, 'content-type': 'application/json' }, body, timeoutMs: 30000,
    })
  } catch (e) {
    log(w, 'claim', `network error: ${e.message} — same nonce, retry next minute`)
    return { r: 'retry' }
  }
  let text = ''
  let j = {}
  const ctype = String(r.headers.get('content-type') || '').toLowerCase()
  try {
    text = await r.text()
    if (ctype.includes('json') || /^\s*[[{]/.test(text)) j = JSON.parse(text)
  } catch { /* a body that times out mid-read is not a claim result */ }

  // Cloudflare 1015 arrives as an HTML page too, so it has to be recognised before the generic
  // WAF branch or its 600 s backoff never runs
  if (/error-1015|rate limited/i.test(text)) {
    const wait = 600e3
    log(w, 'claim', `${r.status} rate limited by the edge (Cloudflare 1015) — waiting ${wait / 1000}s`)
    return { r: 'pause', wait }
  }
  // a WAF in front of the faucet answers with an HTML page, not JSON: that is a block, not a
  // refusal to parse, and hammering it makes the block longer
  if (!ctype.includes('json') && /<html|<!doctype|cloudflare/i.test(text.slice(0, 200))) {
    const wait = 300e3
    log(w, 'claim', `${r.status} blocked by an edge/WAF (HTML response) — waiting ${wait / 1000}s`)
    return { r: 'pause', wait }
  }
  if (r.status === 200 || r.status === 202) {
    if (r.status === 200 && !j.receipt && !j.receiptId) {
      // F-03: a plain-text / unexpected 200 is NOT proof of a grant — keep the nonce and retry
      const _tx = j.txHash || j.tx_hash
      // H-6: exact word match — /grant|ok/ matched "not_ok"/"unclaimed"; and a flag alone is not
      // a grant: without a txHash the faucet has not moved funds, so keep the nonce and retry
      const _okFlag = j.success === true || j.granted === true || j.ok === true
        || (typeof j.status === 'string' && /^(granted?|success|ok|claimed)$/i.test(j.status.trim()))
      if (!/^0x[0-9a-f]{64}$/i.test(String(_tx || ''))) {   // A3-H10: reject garbage txHash
        log(w, 'claim', `200 without a valid txHash (okFlag=${_okFlag} ctype=${ctype || '?'} body=${text.slice(0, 40).replace(/\s+/g, ' ')}) — UNKNOWN, nonce kept`)
        return { r: 'retry' }
      }
      const _vg = await verifyGrantTx(w, _tx)
      if (!_vg.ok && _vg.inconclusive) {
        log(w, 'claim', `200 granted tx=${_tx} unverified (${_vg.why}) — nonce kept, retry`)
        return { r: 'retry' }
      }
      if (!_vg.ok) {
        log(w, 'claim', `200 granted tx=${_tx} rejected: ${_vg.why} — NOT a fresh grant; fresh nonce, retry`)
        st.nonce = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100)
        writeState(w, 'claim', st)
        return { r: 'retry' }
      }
      st.lastClaim = Date.now(); st.nonce = null; st.receipt = null; st.receiptAt = null
      writeState(w, 'claim', st)
      log(w, 'claim', `200 granted tx=${_tx || '?'} block=${_vg.block}`)
      grantOk(w, _tx, 'accepted')
      return { r: 'granted' }
    }
    const receipt = j.receipt || j.receiptId || st.receipt
    log(w, 'claim', `${r.status} ${j.status || 'accepted'} receipt=${(receipt || '').slice(0, 18)}`)
    if (!receipt) { log(w, 'claim', 'accepted without a receipt — will retry'); return { r: 'retry' } }
    st.receipt = receipt
    if (!st.receiptAt) st.receiptAt = Date.now()
    writeState(w, 'claim', st)
    const res = await pollReceipt(w, st)
    if (res === 'granted') return { r: 'granted' }
    if (res === 'failed') return { r: 'error' }
    log(w, 'claim', 'accepted but not finalized yet — will re-poll next cycle')
    return { r: 'pending' }
  }
  if (r.status === 503 || j.reason === 'faucet_busy') {
    if (FAST_MODE) {
      const wait = 3.5 + Math.random() * 3
      log(w, 'claim', `503 ${j.reason || 'busy'} queue=${j.queue || '?'} — fast retry in ${wait.toFixed(1)}s`)
      return { r: 'retry', wait: wait * 1000 }
    }
    // the faucet tells us when to come back; retrying on our own fast cadence instead only burns
    // requests and walks into the edge rate limit
    const ra = Number(j.retryAfterSeconds)
    let wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) : retryAfter(r, 30)
    try {
      const q = await queueInfo()
      if (q) {
        const _waiting = Number(q.waiting || 0), cap = Number(q.capacity || 0)
        if (q.accepting === false) wait = Math.max(wait, 90)
        else if (cap > 0 && _waiting / cap > 0.85) wait = Math.max(wait, 60)
      }
    } catch {}
    wait += Math.floor(Math.random() * 15)   // de-sync the 13 wallets
    log(w, 'claim', `503 ${j.reason || 'busy'} queue=${j.queue || '?'} — same nonce, retry in ${wait}s`)
    return { r: 'retry', wait: wait * 1000 }
  }
  // a nonce that already produced a final result is dead: rotating is the only way forward
  if (r.status === 409 || /nonce_reused/i.test(text)) {
    // C9: before burning the nonce, see whether the 409 carries the receipt of the earlier claim
    const _rc = j.receipt || j.receiptId
    if (_rc) {
      st.receipt = _rc
      writeState(w, 'claim', st)
      log(w, 'claim', '409 carried a receipt — polling it before rotating the nonce')
      const res = await pollReceipt(w, st)
      if (res === 'granted') return { r: 'granted' }
      if (res === 'pending') return { r: 'pending' }
    }
    st.nonce = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100)
    writeState(w, 'claim', st)
    log(w, 'claim', '409 nonce_reused — rotated to a fresh nonce')
    return { r: 'retry' }
  }
  // refusals that need a settle or a new day, not a faster retry. The faucet reports the rolling
  // cap as 403 or as 429 depending on the edge in front of it; both mean "come back later".
  const capText = `${j.reason || ''} ${j.error || ''} ${text}`.toLowerCase()
  // ip_daily_budget is the per-IP sibling of the per-account cap: retrying cannot clear it
  // the edge in front of the faucet answers `429 {"reason":"daily_cap"}` (without the agent_ prefix)
  // and `429 ip_range_daily_budget`: both are caps that a 60 s retry can never clear
  const capped = /agent_daily_cap|daily_cap|grant limit|per rolling 24 hours|ip_daily_budget|ip_range_daily_budget/.test(capText)
  const needsSpend = /agent_spend_missing/.test(capText)
  if (capped || needsSpend) {
    const next = (j.details && j.details.nextEligibleAt) || j.nextEligibleAt
      || (String(j.error || '').match(/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/) || [])[0] || ''
    const why = capped ? 'daily cap' : 'spend required'
    // the faucet usually names the exact second the window reopens: waiting a flat 30 minutes
    // missed a window that was 14 seconds away
    let waitMs = 1800e3
    if (next) {
      const t = Date.parse(next)
      if (Number.isFinite(t)) waitMs = Math.min(1800e3, Math.max(10e3, t - Date.now() + 2000))
    }
    log(w, 'claim', `${r.status} ${why}${next ? ' — next ' + next : ''} — waiting ${Math.round(waitMs / 1000)}s`)
    return { r: 'pause', wait: waitMs }
  }
  // any other 403/429 is a refusal we do not recognise: retry soon, not in half an hour, and show
  // the body so the reason is visible instead of a generic "refused"
  if (r.status === 403 || r.status === 429) {
    const body = (j.reason || j.error || j.title || text || '').toString()
      .replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 90)
    log(w, 'claim', `${r.status} refused (${body}) — retrying in 60s`)
    return { r: 'pause', wait: 60e3 }
  }
  log(w, 'claim', `${r.status} ${text.slice(0, 160)}`)
  return { r: 'error' }
}

// measured: a 60 s retry never caught a grant in 105 attempts; 7-12 s with jitter caught it
// on the 8th. The payload is identical, so retrying fast cannot double-pay.
const FAST = [7, 9, 12]
const state = new Map(usable.map((w) => [w.name, { streak: 0, until: 0 }]))

do {
  let next = 20
  // wallets are independent: one long receipt poll must not hold the others hostage
  const runWallet = async (w) => {
    const st = state.get(w.name)
    if (Date.now() < st.until) { next = Math.min(next, Math.max(1, (st.until - Date.now()) / 1000)); return }
    let out
    try {
      if (!takeLock(w, 'wallet')) { log(w, 'claim', 'another claim is running for this wallet — skip'); return }
      try { out = await claimOnce(w) } finally { dropLock(w, 'wallet') }
    } catch (e) {
      log(w, 'claim', `unexpected: ${String(e && e.message || e).slice(0, 120)}`)
      out = { r: 'error' }
    }
    const r = out && out.r
    if (r === 'granted') { st.streak = 0; st.until = Date.now() + 180e3 }
    else if (r === 'pause') { st.streak = 0; st.until = Date.now() + (out.wait || 1800e3); next = Math.min(next, (out.wait || 1800e3) / 1000) }
    else if (r === 'retry') {
      st.streak++
      // honour the server's retry-after when it gave one; only fall back to the fast ladder when
      // the answer carried no timing at all
      const wait = out.wait ? out.wait / 1000 : FAST[Math.min(st.streak - 1, FAST.length - 1)] + Math.random() * 3
      st.until = Date.now() + wait * 1000
      next = Math.min(next, wait)
    } else {
      st.streak = 0
      st.until = Date.now() + 20e3
    }
  }
  if (CLAIM_CONC > 1) {
    const queue = [...usable]
    await Promise.all(Array.from({ length: Math.min(CLAIM_CONC, queue.length) }, async () => {
      while (queue.length) await runWallet(queue.shift())
    }))
  } else {
    for (const w of usable) await runWallet(w)
  }
  if (ONCE) break
  await sleep(Math.max(1, next) * 1000)
} while (true)
