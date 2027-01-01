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
// One paid direct session through the official SDK.
//
// Why this exists: the CLI pins its fee ceiling at 50x and has no flag to raise
// it, so during a testnet fee spike nothing can open. Here the ceiling is a flag,
// and every stage has a hard timeout instead of hanging forever.
//
// The SDK refuses onPrepared (which pins the channel id before submission) unless
// via=force, so force is the default; pass --via offer to opt out and lose the
// pre-submission id.
//
//   node session.mjs --miner <ss58> --endpoint <url> --model <slug|0xhash> \
//     --escrow 2 --max-tokens 32768 --fee-ceiling 100 --timeout 300 --json
//   node session.mjs --reconcile <0xchannelId>
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { connectFlopApi, getFlopNetworkProfile, runDirectSession } from '@flop-labs/sdk'
import { writeSecretAtomic } from './secure_fs.mjs'

// 90 s: the CLI needed this much to survive slow finality, and the SDK path shares it
process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '90000'

const args = process.argv.slice(2)
const flag = (name, def = undefined) => {
  const i = args.indexOf('--' + name)
  return i >= 0 ? args[i + 1] : def
}
// state lives next to the script, never at an absolute path: a package that only works on
// one machine is not a package. Override with FLOP_STATE if you want it elsewhere.
// "1.25" -> 1250000000000000000n without ever touching a float
const parseFlop = (s) => {
  const str = String(s).trim()
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`not a FLOP amount: ${str}`)
  const [whole, frac = ''] = str.split('.')
  return BigInt(whole) * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18))
}

// The whole answer is the point of paying for a session; the JSON summary only carries the first
// 160 characters. Write it next to the state so a long review can be read back later.
const saveReply = (model, channelId, reply) => {
  if (typeof reply !== 'string' || !reply.trim()) return null
  try {
    const dir = join(STATE, 'outputs')
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const safeModel = String(model || 'model').replace(/[^a-zA-Z0-9._-]/g, '_')
    const name = `${stamp}-${safeModel}-${String(channelId || '').slice(2, 10)}.md`
    const path = join(dir, name)
    writeFileSync(path, reply)
    return path
  } catch { return null }
}
const channelIdOf = (result, channel, prepared) => result?.channelId || channel?.id || channel?.channelId || prepared?.channelId || null

const HERE = dirname(fileURLToPath(import.meta.url))
const _SROOT = process.env.FLOP_STATE || HERE
const STATE = /\/state\/?$/.test(_SROOT) ? _SROOT.replace(/\/$/, '') : join(_SROOT, 'state')  // C1: FLOP_STATE is the root; state lives in <root>/state
const keystore = flag('keystore', 'my-wallet.json')
const escrow = Number(flag('escrow', '2'))
const maxTokens = Number(flag('max-tokens', '1024'))   // 1024 is the network ceiling; more stalls the worker
const feeCeiling = Number(flag('fee-ceiling', '100'))
const via = flag('via', 'force')
const timeoutMs = Number(flag('timeout', '300')) * 1000
const durationSec = Number(flag('duration', '900'))
const indexerUrl = flag('indexer', 'https://mailbox.testnet.flop.network')
const PWFILE = flag('passfile', process.env.FLOP_PASSFILE || '')
const password = process.env.FLOP_KEY_PASSWORD || (PWFILE ? readFileSync(PWFILE, 'utf8').trim() : undefined)
const DEBUG = args.includes('--debug')

if (DEBUG) {
  // the SDK talks to miners over fetch; log every call, status and duration so a
  // stall shows which stage never answers
  const orig = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    const t0 = Date.now()
    const u = String(url)
    try {
      const res = await orig(url, opts)
      console.error(`[fetch ${res.status}] ${(opts.method || 'GET').padEnd(5)} ${u.slice(0, 110)} ${Date.now() - t0}ms`)
      return res
    } catch (err) {
      console.error(`[fetch ERR] ${(opts.method || 'GET').padEnd(5)} ${u.slice(0, 110)} ${Date.now() - t0}ms ${String(err?.message || err).slice(0, 120)}`)
      throw err
    }
  }
  console.error('[debug] fetch logging on')
}

// the SDK calls sessionSeed "private recovery material ... never log the seed". A shallow copy
// only hid it at the top level; anything nested in an intent or a result object leaked straight
// into stdout and from there into the spend log.
const SECRET_KEYS = new Set(['sessionSeed', 'seed', 'privateKey', 'secret', 'mnemonic'])
const redact = (o, depth = 0) => {
  if (o === null || typeof o !== 'object') return o
  if (depth > 6) return '[truncated]'
  if (Array.isArray(o)) return o.map((v) => redact(v, depth + 1))
  const c = {}
  for (const [k, v] of Object.entries(o)) {
    if (SECRET_KEYS.has(k)) { c[k] = '[redacted]'; continue }
    c[k] = redact(v, depth + 1)
  }
  return c
}
const out = (o) => console.log(JSON.stringify(redact(o)))

function decodeChannel(raw) {
  if (!raw || raw.isNone) return null
  const j = raw.toJSON()
  const state = j.state || j.channelState || null
  return {
    state: typeof state === 'string' ? state : (state && Object.keys(state)[0]) || 'unknown',
    escrowRaw: String(j.escrow ?? j.escrowRaw ?? ''),
    miner: j.miner || null,
    agent: j.agent || null,
  }
}

async function reconcile(api, id) {
  const [chan, price] = await Promise.all([
    api.query.computeChannel.channels(id),
    api.query.computeChannel.channelPricePerGn(id).catch(() => null),
  ])
  return { channelId: id, channel: decodeChannel(chan),
           pricePerGnRaw: price && !price.isNone ? String(price.toString()) : null }
}

async function feeMultiplier(api) {
  try {
    const m = await api.query.transactionPayment.nextFeeMultiplier()
    return Number(m.toString()) / 1e18
  } catch { return null }
}

async function main() {
  const reconId = flag('reconcile')
  await cryptoWaitReady()
  const profile = getFlopNetworkProfile('testnet')
  const rpcUrl = flag('rpc', profile.rpc)
  const api = await connectFlopApi(rpcUrl, undefined, { expectedGenesisHash: profile.expectedGenesisHash })
  try {
    if (reconId) {
      out({ ok: true, mode: 'reconcile', fee: await feeMultiplier(api), ...(await reconcile(api, reconId)) })
      return
    }
    const miner = flag('miner'), endpoint = flag('endpoint'), model = flag('model')
    const promptFile = flag('prompt-file', '')
    const prompt = promptFile
      ? readFileSync(promptFile, 'utf8')
      : flag('prompt', 'Explain idempotency keys in payment APIs, concretely, in five paragraphs.')
    if (!miner || !endpoint || !model || !password) {
      out({ ok: false, code: 'ARGS', message: 'need --miner --endpoint --model and --passfile/FLOP_KEY_PASSWORD' })
      process.exitCode = 2
      return
    }

    const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
    const account = keyring.addFromJson(JSON.parse(readFileSync(keystore, 'utf8')))
    account.decodePkcs8(password)
    const before = (await api.query.system.account(account.address)).data.free.toBigInt()
    const feeAt = await feeMultiplier(api)

    const started = Date.now()
    let prepared = null
    try {
      mkdirSync(STATE, { recursive: true })
      const run = runDirectSession({
        api,
        signer: account,
        miner,
        model,
        prompt,
        maxTokens,
        // escrow * 1e18 crosses Number.MAX_SAFE_INTEGER above 0.009, so the planck amount was
        // silently wrong by thousands of wei; parse the decimal string instead
        maxFlop: parseFlop(flag('escrow', '2')),
        maxDurationSeconds: durationSec,
        via,
        endpoint,
        indexerUrl,
        maxFeeMultiplierRaw: BigInt(Math.round(feeCeiling)) * 10n ** 18n,
        ...(via === 'force'
          ? {
              onPrepared: async (intent) => {
                prepared = intent
                // one file per account: two wallets running at once used to overwrite each
                // other's recovery intent, and 0644 left the seed readable by every user
                mkdirSync(STATE, { recursive: true })
                const _ip = join(STATE, `sdk-intent-${account.address}.json`)
                writeSecretAtomic(_ip, JSON.stringify(intent, null, 2))
              },
            }
          : {}),
      })
      // the losing side of the race keeps the event loop alive for the whole timeout, which held
      // the wallet lock far past the work; clear it explicitly
      let raceTimer = null
      const timeoutSide = new Promise((resolve) => {
        raceTimer = setTimeout(() => resolve({ __timeout: true }), timeoutMs)
      })
      // if the timeout wins, the losing run() promise may still reject after disconnect and
      // Node would raise an unhandledRejection
      run.catch(() => {})
      const result = await Promise.race([run, timeoutSide])
      if (raceTimer) clearTimeout(raceTimer)
      const after = (await api.query.system.account(account.address)).data.free.toBigInt()
      if (result && result.__timeout) {
        const id = prepared?.channelId || null
        out({
          // C01: a timed-out session is UNKNOWN, not a clean failure — the caller must reconcile
          // (scan ChannelOpened / nonce) before opening another channel with this wallet
          ok: false, code: 'UNKNOWN', state: 'UNKNOWN_TIMEOUT', ms: Date.now() - started, feeAtOpen: feeAt,
          message: `no settlement within ${timeoutMs / 1000}s — UNKNOWN: reconcile channel/nonce before retry`,
          channelId: id, prepared,
          reconcile: id ? await reconcile(api, id) : null,
          spentFlop: Number(before - after) / 1e18,
        })
        process.exitCode = 1
        // the losing SDK run still has live timers; exit after flushing stdout instead of lingering
        setTimeout(() => process.exit(1), 200).unref?.()
        return
      }
      const channel = result?.channel || {}
      // the SDK returns channelId at the top level; the old code looked for a nested object
      const settledInfo = result?.settlement || null
      out({
        ok: true, mode: 'session', ms: Date.now() - started,
        miner, endpoint, model, escrowFlop: escrow, maxTokens, feeCeiling, via, feeAtOpen: feeAt,
        channelId: channelIdOf(result, channel, prepared),
        state: channel.state || null,
        spentFlop: Number(before - after) / 1e18,
        settlement: settledInfo,
        gn: settledInfo?.aggregateGn ?? null,
        minerPaid: settledInfo?.minerPaid ?? null,
        receipts: Array.isArray(result?.receipts) ? result.receipts.length : null,
        reply: typeof result?.reply === 'string' ? result.reply.slice(0, 160) : undefined,
        replyFile: saveReply(model, channelIdOf(result, channel, prepared), result?.reply),
      })
    } catch (err) {
      let after = null
      try { after = (await api.query.system.account(account.address)).data.free.toBigInt() } catch {}
      const m = /0x[0-9a-fA-F]{64}/.exec(String(err?.message || ''))
      const id = err?.channelId || prepared?.channelId || (m ? m[0] : null)
      let recon = null
      if (id) { try { recon = await reconcile(api, id) } catch (e) { recon = { error: String(e).slice(0, 120) } } }
      out({
        ok: false, code: err?.code || err?.name || 'ERROR',
        message: String(err?.message || err).slice(0, 400),
        ms: Date.now() - started, feeAtOpen: feeAt, channelId: id || null,
        spentFlop: after === null ? null : Number(before - after) / 1e18,
        prepared, reconcile: recon,
      })
      process.exitCode = 1
    }
  } finally {
    try { await api.disconnect() } catch {}
  }
}

await main()