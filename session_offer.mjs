#!/usr/bin/env node
/**
 * flop_farmOS — offer-open multi-turn session (recipe: 1 channel, N turns, same prompt every turn).
 * Author & maintainer: @frianowzki
 *
 * Opens the channel with the miner's SIGNED OFFER (openChannelWithOffer, not force-open), then
 * sends the same text every turn (context resets), max_tokens small, waits for the calibrated
 * allowance (gn <= cap * elapsed blocks) and closes cooperatively.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto'
import { u8aToHex } from '@polkadot/util'
import { connectFlopApi, getFlopNetworkProfile, computeChannel } from '@flop-labs/sdk'
import { createDirectSessionRuntime } from './node_modules/@flop-labs/sdk/dist/compute-channel/direct-session-chain.js'

const { ChannelSession, SessionKey, encodeChatTurnEnvelope, forceSettlePayable, signOfferAcceptance } = computeChannel
process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '90000'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || join(HERE, 'state')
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

async function main() {
  await cryptoWaitReady()
  const profile = getFlopNetworkProfile('testnet')
  const api = await connectWithRetry(flag('rpc', profile.rpc), { expectedGenesisHash: profile.expectedGenesisHash })
  const started = Date.now()
  let session = null
  let channelId = null
  let salvageSettle = null
  try {
    const miner = flag('miner'), endpoint = flag('endpoint'), model = flag('model')
    const prompt = readFileSync(flag('prompt-file'), 'utf8')
    const turns = Number(flag('turns', '3'))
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

    const rt = await createDirectSessionRuntime({
      api, signer: account, miner, model, maxFlop,
      maxDurationSeconds: durationSec, via: 'offer', endpoint,
      indexerUrl: flag('indexer', 'https://mailbox.testnet.flop.network'),
      maxFeeMultiplierRaw: BigInt(Math.round(feeCeiling)) * 10n ** 18n,
    })
    const identity = await rt.resolveIdentity()
    const request0 = { version: 'flop.chat-turn.v1', model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }
    encodeChatTurnEnvelope(request0)

    const offersWithRetry = async () => {
      for (let i = 0; i < 14; i++) {
        try { return await rt.offers(identity) } catch (e) {
          const msg = String(e?.message || e)
          if (i === 13 || !/503|502|504|fetch failed|timeout|TimeoutError/i.test(msg)) throw e
          log(`offers retry ${i + 2}/14: ${msg.slice(0, 90)}`)
          await new Promise((r) => setTimeout(r, Math.min(12000, 1500 + i * 1000) + Math.random() * 900))
        }
      }
    }
    const offers = await offersWithRetry()
    log(`offers=${offers.length} miner=${miner.slice(0, 10)}`)
    const pickOffer = async () => (await offersWithRetry()).find(({ offer }) => !offer.forward
      && offer.miner === miner
      && eqU8(offer.modelHash, identity.modelHash)
      && offer.precision === identity.precision
      && offer.minEscrow <= maxFlop
      && offer.maxDuration >= rt.maxDuration)
    let signed = offers.find(({ offer }) => !offer.forward
      && offer.miner === miner
      && eqU8(offer.modelHash, identity.modelHash)
      && offer.precision === identity.precision
      && offer.minEscrow <= maxFlop
      && offer.maxDuration >= rt.maxDuration)
    if (!signed) throw new Error('no live signed offer matches (escrow/duration/model)')

    const waitCap = flag('wait-capacity', '0') === '1'
    if (waitCap) {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      for (let i = 0; ; i++) {
        const at = await api.at(await api.rpc.chain.getFinalizedHead())
        const block = (await api.rpc.chain.getHeader()).number.toNumber()
        const cap = Number((await at.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON().capGflopsPerSec)
        const rate = Number((await at.query.computeChannel.minerCapacityReservationRate(miner)).toString())
        const raw = (await at.query.computeChannel.minerCapacityReservations(miner)).toJSON() || []
        const live = raw.filter((x) => Number(x.lapsesAt) > block)
        const sum = live.reduce((a, x) => a + Number(x.rateGnPerSec), 0)
        if (cap - sum >= rate) {
          log(`capacity free: block=${block} cap=${cap} sum=${sum} free=${cap - sum} rate=${rate} n=${live.length}`)
          break
        }
        if (i % 10 === 0) log(`waiting capacity: block=${block} free=${cap - sum} rate=${rate} n=${live.length}`)
        await sleep(2500)
      }
      signed = (await pickOffer()) ?? signed
    }
    log(`offer nonce=${signed.offer.nonce} minEscrow=${Number(signed.offer.minEscrow) / 1e18} maxDuration=${signed.offer.maxDuration}`)

    const seed = randomAsU8a(32)
    const key = SessionKey.fromSeed(seed)
    const accepted = {
      agent: rt.agentAddress, offer: signed.offer, measuredRoot: identity.measuredRoot,
      decodePolicyHash: identity.decodePolicyHash, agentKey: key.publicKey, escrow: maxFlop,
    }
    const open = { ...accepted, minerSignature: signed.minerSignature, agentSignature: signOfferAcceptance(rt.genesisHash, accepted, key) }
    mkdirSync(STATE, { recursive: true })
    writeFileSync(join(STATE, `sdk-intent-${account.address}.json`), JSON.stringify({
      version: 1, genesisHash: u8aToHex(rt.genesisHash), agent: rt.agentAddress, miner, model,
      sessionSeed: u8aToHex(seed), offerNonce: String(signed.offer.nonce), escrow: maxFlop.toString(),
      maxDuration: rt.maxDuration.toString(), turns,
    }, null, 2), { mode: 0o600 })

    log(`offer-opening ${turns}-turn session on ${miner} escrow=${flag('escrow', '0.5')} maxTokens=${maxTokens} fee=${feeAt.toFixed(2)}x`)
    const opened = await rt.chain.openChannelWithOffer(open)
    channelId = opened.channelId
    log(`offer open submitted channel=${u8aToHex(channelId)}`)

    let openedCh = null
    let remainingBlocks
    for (;;) {
      const { block, channel } = await rt.snapshot(channelId)
      if (!channel) throw new Error('channel missing from finalized state')
      if (channel.state === 'Open') { openedCh = channel; remainingBlocks = channel.openedAt + channel.maxDuration - block; break }
      if (channel.state === 'Closed' || channel.state === 'ClosedEarly') throw new Error(`channel closed before open: ${channel.state}`)
      await rt.pause()
    }
    if (!eqU8(openedCh.agentKey, key.publicKey) || !eqU8(openedCh.modelHash, identity.modelHash)
      || !eqU8(openedCh.measuredRoot, identity.measuredRoot) || !eqU8(openedCh.decodePolicyHash, identity.decodePolicyHash)
      || openedCh.precision !== identity.precision || openedCh.escrow !== maxFlop) throw new Error('finalized channel identity mismatch')

    let info = null
    for (let attempt = 0; attempt < 6 && !info; attempt++) {
      try {
        const got = await rt.info(channelId, key)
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
    if (!info) throw new Error('miner /session/info failed after 6 attempts')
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
      for (;;) {
        let snap
        try { snap = await rt.snapshot(channelId) } catch (e) {
          log(`snapshot retry: ${String(e?.message || e).slice(0, 120)}`)
          await sleepMs(3000); continue
        }
        const { block, channel } = snap
        if (!channel || channel.state !== 'Open') throw new Error('channel not Open at settle')
        const cap = channel.snapshotCap === null || channel.currentCap === null ? 0n : (channel.snapshotCap < channel.currentCap ? channel.snapshotCap : channel.currentCap)
        if (block > channel.openedAt + channel.maxDuration || (gnValue > 0n && (cap <= 0n || gnValue > cap * channel.maxDuration))) throw new Error('verified work cannot settle within calibrated lifetime')
        const elapsed = block > channel.authoredOpenedAt ? block - channel.authoredOpenedAt : 1n
        const dur = elapsed < channel.maxDuration ? elapsed : channel.maxDuration
        if (gnValue <= cap * dur) { scanFrom = block; log(`allowance ok block=${block} elapsed=${dur} gn=${gnValue} cap=${cap}`); break }
        await rt.pause()
      }
      for (;;) {
        try {
          return await session.closeCooperative(async (claim) => {
            const result = await rt.close(claim, key, scanFrom)
            if (!result) throw new Error('miner has no cooperative chain submitter')
            return result
          })
        } catch (e) {
          const m = String(e?.message || e)
          if (/WebSocket|not connected|disconnected|unconfirmed|reconcile|timed out|timeout/i.test(m)) {
            log(`close transient: ${m.slice(0, 140)} — retry in 5s`)
            await sleepMs(5000); continue
          }
          throw e
        }
      }
    }
    salvageSettle = settleCooperative


    const receipts = []
    for (let i = 0; i < turns; i++) {
      const request = { version: 'flop.chat-turn.v1', model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }
      encodeChatTurnEnvelope(request)
      const t0 = Date.now()
      let receipt = null
      for (let attempt = 0; attempt < 4 && !receipt; attempt++) {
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
          log(`turn ${i + 1} attempt ${attempt + 1} failed${retriable ? ' (retrying)' : ''}: ${m.slice(0, 140)}`)
          if (!retriable) throw e
          await sleepMs(6000)
        }
      }
      if (!receipt) throw new Error(`turn ${i + 1} failed after 4 attempts`)
      receipts.push(receipt)
      log(`turn ${i + 1}/${turns} done gN=${receipt.gN} aggregate=${session.aggregateGn()} ms=${Date.now() - t0}`)
      if (Date.now() - started > timeoutMs) throw new Error(`session exceeded timeout ${timeoutMs / 1000}s after turn ${i + 1}`)
    }

    const gn = session.aggregateGn()
    let settlement
    try {
      settlement = await settleCooperative(gn)
    } catch (closeError) {
      log(`cooperative close failed (${String(closeError?.message || closeError).slice(0, 160)}) — trying force close`)
      settlement = await session.close()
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
      try { if (session && session.turnsVerified() > 0) await session.close() } catch (e2) { log(`force close after error failed: ${String(e2?.message || e2).slice(0, 160)}`) }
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
  }
  process.exit(process.exitCode || 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
