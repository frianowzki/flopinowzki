#!/usr/bin/env node
// Reclaim escrow from channels the CLI cannot finalize.
//
// `flop channel finalize` only covers a force-settled channel. An escrow also comes
// back from a channel that was opened and never used: `computeChannel.timeout` once
// it is past its maxDuration, and `computeChannel.expireForceOpen` once a pending
// force-open is past its ack deadline. Both are permissionless for the agent.
//
//   node reclaim_extra.mjs --channel 0x...        (auto-picks the right call)
//   node reclaim_extra.mjs --all                  (every open channel of this wallet)
//   node reclaim_extra.mjs --channel 0x... --dry-run
import { readFileSync } from 'node:fs'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { connectFlopApi, getFlopNetworkProfile } from '@flop-labs/sdk'
// The bare tx.signAndSend(pair) form is rejected by this runtime as a bad signature;
// the SDK's own signer is what the chain accepts.
import { signAndSend as sdkSignAndSend } from './node_modules/@flop-labs/sdk/dist/transaction-signer.js'

process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '60000'
const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const CHANNEL = flag('channel')
const ALL = args.includes('--all')
const DRY = args.includes('--dry-run')
const FORCE = args.includes('--force')
// Congested testnet pool: a 0-tip tx sits at priority ~50 while the pool is full of
// ~269-priority txs, so the timeout never lands.  A small tip buys priority.
const TIP_FLOP = Number(flag('tip-flop', process.env.RECLAIM_TIP_FLOP || '0')) || 0
const tipPlanck = (m) => BigInt(Math.round(m * 1e6)) * 10n ** 12n
const BASE_OPEN_FLOP = 0.0121   // measured at 1x; fee = base x nextFeeMultiplier
// the agent address is derived from the keystore that is passed in: no wallet identity
// is baked into this file, so the same script runs for any wallet
let _agent = null
function agent() {
  if (_agent) return _agent
  const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
  const acc = kr.addFromJson(JSON.parse(readFileSync(KEYSTORE, 'utf8')))
  // address is known from the keystore JSON; only signing needs the password
  if (PASS && !DRY) acc.decodePkcs8(PASS)
  _agent = acc.address
  return _agent
}
const KEYSTORE = flag('keystore', '/data/workspace/flop/wallet.json')
const PWFILE = flag('passfile', process.env.FLOP_PASSFILE || '')
const PASS = process.env.FLOP_KEY_PASSWORD || (PWFILE ? readFileSync(PWFILE, 'utf8').trim() : '')
const EXPLORER = 'https://testnet.flopscan.io/api/compute-channels'

const out = (o) => console.log(JSON.stringify(o))
const stateOf = (j) => {
  if (!j) return 'none'
  const s = j.state
  if (typeof s === 'string') return s
  if (s && typeof s === 'object') return Object.keys(s)[0]
  return 'unknown'
}

async function explorerGet(u) {
  // the explorer answers 503 on roughly a third of reads; retry before giving up
  let last
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': 'flop-reclaim2' } })
      if (!r.ok) throw new Error(`explorer ${r.status}`)
      return await r.json()
    } catch (e) { last = e; await new Promise((res) => setTimeout(res, 2000 * (i + 1))) }
  }
  throw new Error(`explorer unavailable: ${last?.message || last}`)
}

async function openChannels() {
  // open (timeout due), settling (finalize due) and anything the explorer still tags pendingAck
  const seen = new Set()
  for (const status of ['open', 'settling', 'pendingAck']) {
    let offset = 0
    for (let page = 0; page < 40; page++) {
      const d = await explorerGet(`${EXPLORER}?agent=${encodeURIComponent(agent())}&status=${status}&limit=100&offset=${offset}`)
      const rows = d.data || []
      for (const c of rows) if (c && c.channelId) seen.add(c.channelId)
      const pg = d.pagination || {}
      if (!pg.hasMore || rows.length === 0) break
      offset += rows.length
    }
  }
  return [...seen].map((channelId) => ({ channelId }))
}

async function main() {
  await cryptoWaitReady()
  const profile = getFlopNetworkProfile('testnet')
  const rpcUrl = flag('rpc') || process.env.FLOP_RPC || profile.rpc
  const api = await connectFlopApi(rpcUrl, undefined, { expectedGenesisHash: profile.expectedGenesisHash })
  const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
  const account = keyring.addFromJson(JSON.parse(readFileSync(KEYSTORE, 'utf8')))
  if (!DRY || PASS) {
    try { account.decodePkcs8(PASS) } catch (e) { if (!DRY) throw e }
  }

  let mult = 0
  try { mult = Number((await api.query.transactionPayment.nextFeeMultiplier()).toString()) / 1e18 } catch {}
  // C3: fail-closed — an unreadable multiplier must NOT default to 1 (would skip/lose fees blindly)
  if (!Number.isFinite(mult) || mult <= 0) {
    out({ ok: false, code: 'FEE_MULT_UNKNOWN', message: 'nextFeeMultiplier unreadable — refusing to reclaim' })
    process.exit(3)
  }
  let feeEst = BASE_OPEN_FLOP * mult

  const ids = CHANNEL ? [CHANNEL] : (ALL ? (await openChannels()).map(c => c.channelId) : [])
  if (!ids.length) { out({ ok: false, code: 'ARGS', message: 'need --channel or --all' }); process.exit(2) }

  for (const id of ids) {
    try {
      // refresh the multiplier per channel (it moves with congestion)
      // H-12: a failed multiplier refresh must not silently keep the stale value
      try {
        const _m = Number((await api.query.transactionPayment.nextFeeMultiplier()).toString()) / 1e18
        if (!Number.isFinite(_m) || _m <= 0) throw new Error('bad mult')
        mult = _m; feeEst = BASE_OPEN_FLOP * _m
      } catch { out({ ok: false, channel: id, code: 'FEE_MULT_STALE', message: 'multiplier refresh failed — skipping channel' }); continue }
      const raw = await api.query.computeChannel.channels(id)
      if (!raw || raw.isNone) { out({ ok: false, channel: id, code: 'NOT_FOUND' }); continue }
      const j = raw.toJSON()
      const state = stateOf(j)
      const call = state === 'settling' ? 'finalize' : state === 'open' ? 'timeout' : null
      if (!call || typeof api.tx.computeChannel[call] !== 'function') {
        out({ ok: false, channel: id, state, code: 'NOT_TIMEOUTABLE' }); continue
      }
      const head = (await api.rpc.chain.getHeader()).number.toNumber()
      const openedAt = Number(j.openedAt ?? j.opened_at ?? 0)
      const maxDuration = Number((j.sla && j.sla.maxDuration) ?? j.maxDuration ?? j.max_duration ?? 0)
      const blocksLeft = openedAt ? openedAt + maxDuration - head : null
      const escrowFlop = Number(BigInt(j.escrow ?? 0) / 10n ** 12n) / 1e6
      // never send a timeout before the channel deadline (SessionNotExpired burns fee for nothing)
      // settling/finalize: only after the challenge window (state.settling.challengeEnd) —
      // sending finalize earlier pays the fee and aborts with computeChannel.WindowNotElapsed
      const chEnd = Number((j.state && j.state.settling && j.state.settling.challengeEnd) || 0)
      const due = call === 'timeout' ? (blocksLeft !== null && blocksLeft < 0) : (chEnd > 0 && head >= chEnd)
      if (!FORCE && escrowFlop < feeEst * 1.05) {   // close if it returns anything positive; skipping returns 0
        out({ ok: false, channel: id, state, call, code: 'SKIP_NOT_WORTH_FEE',
              escrowFlop, feeEstFlop: Number(feeEst.toFixed(4)), multiplier: Number(mult.toFixed(1)) })
        continue
      }
      if (!DRY && !due && !FORCE) {
        out({ ok: false, channel: id, state, call, code: 'NOT_DUE', escrowFlop,
              blocksLeft })
        continue
      }
      if (DRY) { out({ ok: true, dryRun: true, channel: id, state, call, escrowFlop,
                       feeEstFlop: Number(feeEst.toFixed(4)), multiplier: Number(mult.toFixed(1)),
                       openedAt, maxDuration, head, blocksLeft }); continue }

      // If this wallet already has a pending tx, do not append another one behind it.
      let nonceUse = null
      try {
        const addr = account.address
        const chainNonce = (await api.query.system.account(addr)).nonce.toNumber()
        const pend = (await api.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer || '') === addr)
        if (pend.length) {
          out({ ok: false, channel: id, code: 'PENDING_STUCK', chainNonce, pending: pend.length })
          break
        }
        nonceUse = chainNonce
      } catch {}
      let res
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const addr = account.address
          nonceUse = (await api.query.system.account(addr)).nonce.toNumber()
        } catch {}
        const tx = api.tx.computeChannel[call](id)
        const tipNow = TIP_FLOP > 0 ? tipPlanck(TIP_FLOP * attempt) : 0n
        res = await new Promise((resolve) => {
          let inBlock = null
          const timer = setTimeout(() => resolve(inBlock ? { code: 'IN_BLOCK_UNFINALIZED', txHash: inBlock.hash, block: inBlock.block } : { code: 'WAIT_TIMEOUT' }), 30000)
          const onEvent = ({ status, dispatchError, txHash }) => {
            if (dispatchError) {
              let msg = dispatchError.toString()
              if (dispatchError.isModule) {
                const d = api.registry.findMetaError(dispatchError.asModule)
                msg = `${d.section}.${d.name}`
              }
              clearTimeout(timer)
              resolve({ code: msg.includes('SessionNotExpired') ? 'NOT_EXPIRED' : 'DISPATCH_ERROR', message: msg, txHash: txHash.toHex() })
            } else if (status.isInBlock) {
              inBlock = { hash: txHash.toHex(), block: status.asInBlock.toHex() }
            } else if (status.isFinalized) {
              clearTimeout(timer)
              resolve({ ok: true, txHash: txHash.toHex(), block: status.asFinalized.toHex() })
            }
          }
          // always the SDK signer (no tip juggling: a same-nonce priority war only makes the pool worse)
          // SDK 0.18.0 never reads FLOP_TX_TIP, so setting it did not tip the tx.
          // signAsync + send is the pattern transfer.mjs uses, and it can carry tip/nonce.
          const send = (async () => {
            if (TIP_FLOP > 0 || nonceUse != null) {
              const opts = {}
              if (TIP_FLOP > 0) opts.tip = tipNow
              if (nonceUse != null) opts.nonce = nonceUse
              opts.era = 64 // mortal; never era 0
              await tx.signAsync(account, opts)
              return tx.send(onEvent)
            }
            return sdkSignAndSend(tx, account, onEvent)
          })()
          Promise.resolve(send).catch((err) => { clearTimeout(timer); resolve({ code: 'TX_FAILED', message: String(err?.message || err).slice(0, 200) }) })
        })
        if (res.ok || !/outdated|Stale|Priority is too low|1014/i.test(String(res.message || ''))) {
          if (!res.ok && res.code === 'WAIT_TIMEOUT') {
            out({ channel: id, state, call, escrowFlop, ...res, stopped: 'not included; not submitting another nonce' })
            await api.disconnect()
            process.exit(3)
          }
          break
        }
        if (attempt === 2) break
        await new Promise((r) => setTimeout(r, 4000))
        res.retried = true
      }
      out({ channel: id, state, call, escrowFlop, ...res })
      if (res && res.code === 'IN_BLOCK_UNFINALIZED') process.exitCode = 3
    } catch (e) {
      out({ ok: false, channel: id, code: 'ERR', message: String(e?.message || e).slice(0, 180) })
    }
  }
  try { await api.disconnect() } catch {}
}

try { await main() } catch (e) {
  out({ ok: false, code: 'RECLAIM_ERROR', message: String(e?.message || e).slice(0, 200) })
}
