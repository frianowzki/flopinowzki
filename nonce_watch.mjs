#!/usr/bin/env node
// nonce_watch.mjs — per-wallet "nonce watch + RBF otomatis".
//
// What it does, once per run:
//   1. reads the wallet's chain nonce + pending extrinsics
//   2. pending == 0            -> prints {"state":"clear"} (nothing to do; the sniper/drainer can send)
//   3. pending > 0, head tx at the chain nonce:
//        - head tip already at/above the cap (default 0.5 FLOP) -> prints {"state":"blocked","rbf":"skip"}
//          (a saturated-priority head cannot be replaced — do NOT spam)
//        - otherwise re-submits the SAME call at the SAME nonce with a higher tip
//          (max(head*1.5, oracle recommended for that call), capped) — i.e. RBF, at most once
//          per 60 s and max 4 attempts for that nonce (state file prevents retry storms)
//   4. never appends a tx behind the queue
//
// Usage: node nonce_watch.mjs --keystore /path.json [--tip-cap 0.5] [--dry-run]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { ApiPromise, WsProvider } from '@polkadot/api'

const args = process.argv.slice(2)
const flag = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d }
const KS = flag('keystore', process.env.SNIPER_KEYSTORE || '/data/workspace/flop/wallet.json')
const PWF = flag('passfile', process.env.SNIPER_PASSFILE || '/data/workspace/flop/.keypass')
const _rawCap = Number(flag('tip-cap', process.env.NONCE_WATCH_TIP_CAP_FLOP || '0.15'))
// A-H9: hard cap — a bad/negative/NaN env must not raise the cap or crash BigInt()
const TIP_CAP = Number.isFinite(_rawCap) && _rawCap > 0 ? Math.min(0.15, Math.max(0.001, _rawCap)) : 0.15
const DRY = args.includes('--dry-run')
const STATE_DIR = process.env.FLOP_STATE || '/data/workspace/flop'
const RPC = process.env.FLOP_RPC || 'wss://testnet.flop.network'
const ORACLE = 'https://flop-miner-doctor.vercel.app/api/v1/tips'

await cryptoWaitReady()
const kr = new Keyring({ type: 'ed25519', ss58Format: 42 })
const acc = kr.addFromJson(JSON.parse(readFileSync(KS, 'utf8')))
try { acc.decodePkcs8(process.env.FLOP_KEY_PASSWORD || readFileSync(PWF, 'utf8').trim()) } catch (e) { console.log(JSON.stringify({ state: 'error', error: 'passfile/keystore: ' + String(e?.message || e).slice(0, 80) })); process.exit(1) }
const A = acc.address
const stateFile = `${STATE_DIR}/state/nonce_watch_${A.slice(0, 8)}.json`
let st = {}
try { st = JSON.parse(readFileSync(stateFile, 'utf8')) } catch {}

const api = await ApiPromise.create({ provider: new WsProvider(RPC), noInitWarn: true })
if (existsSync(`/tmp/flop-openlock-${A}`)) { console.log(JSON.stringify({ state: 'open-lock', why: 'session_offer holds the wallet open lock — skip RBF' })); process.exit(0) }
const cn = (await api.query.system.account(A)).nonce.toNumber()
let nextIdx = cn
 try { nextIdx = Number((await api.rpc.system.accountNextIndex(A)).toString()) } catch {}
const gap = nextIdx - cn
const pend = (await api.rpc.author.pendingExtrinsics()).filter((p) => String(p.signer) === A).sort((a, b) => a.nonce.toNumber() - b.nonce.toNumber())

if (!pend.length) {
  console.log(JSON.stringify({ state: 'clear', nonce: cn, gap }))
  await api.disconnect(); process.exit(0)
}

const head = pend.find((p) => p.nonce.toNumber() === cn)
if (!head) { console.log(JSON.stringify({ state: 'gap', nonce: cn, next: pend[0].nonce.toNumber(), rbf: 'skip', why: 'head nonce > chain nonce (gap): do not re-sign' })); await api.disconnect(); process.exit(0) }
const headTip = BigInt(head.tip.toString())
const tipCap = BigInt(Math.round(TIP_CAP * 1e6)) * 10n ** 12n
const dec = Number(headTip / 10n ** 12n) / 1e6
const m = head.method
// RBF allowlist: only idempotent/terminal calls may be re-signed; re-signing openChannel/transfer can
// double-execute across a nonce gap (deep audit A-C1)
if (m.section !== 'computeChannel' || !['timeout', 'batchTimeout', 'finalize'].includes(m.method)) {
  console.log(JSON.stringify({ state: 'blocked', nonce: cn, pending: pend.length, head: m.method, rbf: 'skip', why: 'method not in RBF allowlist' }))
  await api.disconnect(); process.exit(0)
}

if (headTip >= tipCap) {
  console.log(JSON.stringify({ state: 'blocked', nonce: cn, pending: pend.length, head: m.method, headTipFlop: dec, rbf: 'skip', why: 'head tip >= cap (priority saturated, replacement impossible)' }))
  await api.disconnect(); process.exit(0)
}
// rate limit: 1 RBF per 60 s, max 4 per nonce
const now = Date.now()
const same = st.nonce === cn
const attempts = same ? (st.attempts || 0) : 0
if (same && attempts >= 4) { console.log(JSON.stringify({ state: 'blocked', nonce: cn, rbf: 'skip', why: 'max attempts for this nonce' })); await api.disconnect(); process.exit(0) }
if (same && now - (st.at || 0) < 60000) { console.log(JSON.stringify({ state: 'blocked', nonce: cn, rbf: 'wait', why: 'last attempt < 60s ago' })); await api.disconnect(); process.exit(0) }

// oracle tip for this call (fallback: head*1.5)
let oracleTip = 0
try {
  const j = await (await fetch(ORACLE, { signal: AbortSignal.timeout(8000) })).json()
  const map = { timeout: 'timeout', batchTimeout: 'timeout', openChannel: 'openChannel', openChannelWithProfiledOffer: 'openChannel', settle: 'settle', registerSessionEvidence: 'registerEvidence' }
  const k = map[m.method]
  if (k && j.recommendedTipsFlop && j.recommendedTipsFlop[k]) oracleTip = Number(j.recommendedTipsFlop[k])
} catch {}
const wantFlop = Math.max(Number(oracleTip) * 1.2, dec * 1.5, 0.02)
const tipFlop = Math.min(wantFlop, TIP_CAP)
const tip = BigInt(Math.round(tipFlop * 1e6)) * 10n ** 12n

console.log(JSON.stringify({ state: 'blocked', nonce: cn, pending: pend.length, head: m.method, headTipFlop: dec, rbf: DRY ? 'dry-run' : 'submit', tipFlop, attempts: attempts + 1 }))
if (DRY) { await api.disconnect(); process.exit(0) }

let res = 'no-result'
try {
  const tx = api.tx[m.section][m.method](...m.args)
  res = await new Promise((resolve) => {
    const t = setTimeout(() => resolve('WAIT_TIMEOUT'), 25000)
    tx.signAndSend(acc, { nonce: cn, era: 64, tip }, ({ status, dispatchError }) => {
      if (dispatchError) { clearTimeout(t); resolve('dispatch:' + String(dispatchError).slice(0, 60)) }
      else if (status.isInBlock) { clearTimeout(t); resolve('INBLOCK') }
    }).catch((e) => { clearTimeout(t); resolve('throw:' + String(e?.message || e).slice(0, 90)) })
  })
} catch (e) { res = 'build-error:' + String(e?.message || e).slice(0, 90) }
console.log(JSON.stringify({ rbfResult: res, nonce: cn }))
try { mkdirSync(STATE_DIR + '/state', { recursive: true }); writeFileSync(stateFile, JSON.stringify({ nonce: cn, attempts: attempts + 1, at: Date.now(), tipFlop, res })) } catch {}
await api.disconnect()
process.exit(0)
