// tests/money.test.mjs — the paths that spend and recover money, driven end to end against
// local stubs: a faucet, a miner, a channel claimer and a session runner. No chain, no network.
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, copyFileSync, readdirSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'
import { u8aToHex, hexToU8a } from '@polkadot/util'
import { sessionInfoMessage } from '../proof.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const REPO = join(ROOT, '..')
await cryptoWaitReady()

let fails = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} | ${name}${extra ? ' — ' + extra : ''}`)
  if (!cond) fails++
}

const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  p.stdout.on('data', (d) => { out += d })
  p.stderr.on('data', (d) => { out += d })
  const t = setTimeout(() => p.kill('SIGKILL'), opts.timeout || 60000)
  p.on('close', (code) => { clearTimeout(t); resolve({ code, out }) })
})

// ---------- a scratch copy of the scripts, with the two child programs stubbed ----------
const dir = mkdtempSync(join(tmpdir(), 'flop-money-'))
for (const f of readdirSync(REPO)) if (f.endsWith('.mjs')) copyFileSync(join(REPO, f), join(dir, f))
mkdirSync(join(dir, 'wallets'), { recursive: true })
// node_modules is needed by the scripts: point at the repo's
const nm = join(dir, 'node_modules')
try { rmSync(nm, { recursive: true, force: true }) } catch {}
// symlinkSync works on every platform (Windows uses a junction) and cannot race the first write
try { symlinkSync(join(REPO, 'node_modules'), nm, 'junction') } catch {}

const kr = new Keyring({ type: 'sr25519' })
const miner = kr.addFromUri('//miner-under-test')
const enclave = kr.addFromUri('//enclave-under-test')
const wallet = new Keyring({ type: 'ed25519' }).addFromUri('//test-wallet')
writeFileSync(join(dir, 'wallets', 'my-wallet.json'), JSON.stringify(wallet.toJson('pw')))
writeFileSync(join(dir, 'wallets', 'password.txt'), 'pw\n')
chmodSync(join(dir, 'wallets', 'password.txt'), 0o600)

const GENESIS = '918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800'
const identity = {
  requestedSlug: 'qwen/qwen3-14b', registryModel: 'Qwen/Qwen3-14B', registryVersion: '1',
  modelHash: hexToU8a('0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'),
  precision: 2,
  decodePolicyHash: hexToU8a('0x8fa45b84c476af71bf13884ee695be58b822ae06dd2ab62a34fcab5809570c05'),
  measuredRoot: hexToU8a('0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'),
  backendModelName: 'Qwen/Qwen3-14B',
}

let base = ''
const proofFor = (challengeHex) => {
  const info = {
    genesisHash: hexToU8a('0x' + GENESIS), account: miner.publicKey, enclaveKey: enclave.publicKey,
    modelIdentity: identity, ready: true,
    image: { version: '0.1.0', revision: 'test' },
  }
  const sig = enclave.sign(sessionInfoMessage(hexToU8a('0x' + challengeHex), info))
  return {
    genesis_hash: GENESIS, account_id: u8aToHex(miner.publicKey).slice(2),
    enclave_key: u8aToHex(enclave.publicKey).slice(2),
    model_identity: {
      requested_slug: identity.requestedSlug, registry_model: identity.registryModel,
      registry_version: identity.registryVersion, model_hash: u8aToHex(identity.modelHash).slice(2),
      precision: 2, decode_policy_hash: u8aToHex(identity.decodePolicyHash).slice(2),
      measured_root: u8aToHex(identity.measuredRoot).slice(2), backend_model_name: identity.backendModelName,
    },
    ready: true, image: info.image, signature: u8aToHex(sig).slice(2),
  }
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, base || 'http://127.0.0.1')
  const json = (code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  if (u.pathname === '/api/miners') {
    return json(200, [{ miner: miner.address, endpoint: base, model: 'qwen/qwen3-14b', minEscrowFlop: 0.5 }])
  }
  if (u.pathname === '/session/info-proof') {
    let body = ''
    for await (const c of req) body += c
    const ch = JSON.parse(body || '{}').challenge
    return json(200, proofFor(ch))
  }
  if (u.pathname === '/session/offer') return json(200, {})
  res.writeHead(404).end('{}')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
base = `http://127.0.0.1:${server.address().port}`

// ---------- 1. spend: a settled session ----------
writeFileSync(join(dir, 'session.mjs'), `console.log(JSON.stringify({ok:true,channelId:'0x'+'ab'.repeat(32),state:'cooperative',settlement:{aggregateGn:'1000',txHash:'0x'+'cd'.repeat(32)}}))\n`)
const cfg = {
  rpc: 'wss://testnet.flop.network', models: ['qwen/qwen3-14b'], escrow: 1, escrowMax: 1,
  tokens: 32, sessionTimeout: 30, pauseSeconds: 1, maxTriesPerRound: 1, requireBalance: false,
  directories: [`${base}/api/miners`],
  wallets: [{ name: 'w', keystore: 'wallets/my-wallet.json', passfile: 'wallets/password.txt' }],
}
writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 1))
const spendState = join(dir, 'wallets', 'state-w-spend.json')
const s1 = await run(process.execPath, [join(dir, 'spend.mjs'), '--config', join(dir, 'config.json'), '--rounds', '1'], { cwd: dir })
const st1 = existsSync(spendState) ? JSON.parse(readFileSync(spendState, 'utf8')) : {}
check('spend: a settled session is counted as settled', st1.settled === 1 && st1.sessions === 1, JSON.stringify(st1))
check('spend: the settle log line says SETTLED', /SETTLED \(1\/1\)/.test(s1.out), s1.out.split('\n').filter(Boolean).pop())

// ---------- 2. spend: a failed session, twice, must strike then stop ----------
writeFileSync(join(dir, 'session.mjs'), `console.log(JSON.stringify({ok:false,code:'TIMEOUT',message:'no settlement'}))\n`)
rmSync(spendState, { force: true })
const s2 = await run(process.execPath, [join(dir, 'spend.mjs'), '--config', join(dir, 'config.json'), '--rounds', '1'], { cwd: dir })
const st2 = existsSync(spendState) ? JSON.parse(readFileSync(spendState, 'utf8')) : {}
check('spend: a failed session records one strike', st2.sessions === 1 && st2.settled === 0
  && Object.values(st2.fails || {}).includes(1), JSON.stringify(st2))
check('spend: the round cap stops after maxTriesPerRound', (s2.out.match(/session on/g) || []).length === 1,
  `${(s2.out.match(/session on/g) || []).length} session(s)`)

// ---------- 3. spend: a proof with a broken signature must not open a session ----------
writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...cfg, directories: [`${base}/api/miners`] }, null, 1))
const forged = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const json = (c, b) => res.writeHead(c, { 'content-type': 'application/json' }).end(JSON.stringify(b))
  if (u.pathname === '/api/miners') return json(200, [{ miner: miner.address, endpoint: base2, model: 'qwen/qwen3-14b', minEscrowFlop: 0.5 }])
  res.writeHead(404).end('{}')
})
let base2 = ''
await new Promise((r) => forged.listen(0, '127.0.0.1', r))
base2 = `http://127.0.0.1:${forged.address().port}`
writeFileSync(join(dir, 'config.forged.json'), JSON.stringify({
  ...cfg, directories: [`${base2}/api/miners`], wallets: cfg.wallets,
}, null, 1))
rmSync(spendState, { force: true })
const s3 = await run(process.execPath, [join(dir, 'spend.mjs'), '--config', join(dir, 'config.forged.json'), '--rounds', '1'], { cwd: dir })
check('spend: an endpoint with no proof is skipped, no session opened', !/session on/.test(s3.out), s3.out.split('\n').filter(Boolean).slice(-1)[0])

// ---------- 4. claim: 503 keeps the nonce, 409 rotates, 202 finalises ----------
let mode = 'busy'
let faucetSoon = ''
let lastUa = ''
let nonces = []
const faucet = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const json = (c, b, h = {}) => res.writeHead(c, { 'content-type': 'application/json', ...h }).end(JSON.stringify(b))
  if (req.method === 'POST' && u.pathname === '/v1/testnet/agent-claims') {
    lastUa = String(req.headers['user-agent'] || '')
    let body = ''
    for await (const c of req) body += c
    nonces.push(JSON.parse(body).nonce)
    if (mode === 'busy') return json(503, { reason: 'faucet_busy', queue: 'busy' }, { 'retry-after': '1' })
    if (mode === 'nonce') return json(409, { reason: 'nonce_reused' })
    if (mode === 'cap429') return json(429, { success: false, error: 'Agent grant limit is 1000 FLOP per account per rolling 24 hours' })
    if (mode === 'capSoon') return json(429, { success: false, reason: 'agent_daily_cap', error: `Agent grant limit is 1000 FLOP per account per rolling 24 hours; this account can claim again at ${faucetSoon}` })
    if (mode === 'spend403') return json(403, { reason: 'agent_spend_missing' })
    if (mode === 'html429') {
      return res.writeHead(429, { 'content-type': 'text/html' })
        .end('<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>blocked</body></html>')
    }
    if (mode === 'ipbudget') return json(429, { success: false, reason: 'ip_daily_budget', error: 'per-IP daily budget exhausted' })
    if (mode === 'refuse429') return json(429, { success: false, reason: 'edge_refused', error: 'this edge refuses the request' })
    if (mode === 'ok') return json(202, { status: 'pending', receipt: 'r1' })
    return json(500, {})
  }
  if (u.pathname === '/v1/testnet/agent-claims/status') return json(200, { status: 'finalized', txHash: '0x' + 'feed'.repeat(16) })   // A3-H10: a real 32-byte txHash
  res.writeHead(404).end('{}')
})
// F-02: local explorer + rpc stubs so the claim tests never touch the network
const explorer = createServer((req, res) => {
  const json = (c, b) => res.writeHead(c, { 'content-type': 'application/json' }).end(JSON.stringify(b))
  const u = new URL(req.url, 'http://x')
  if (u.pathname.startsWith('/api/transactions/')) {
    return json(200, {
      blockNumber: 1000000, success: true,
      params: { dest: { Id: wallet.address }, value: '10000000000000000000' },
    })
  }
  if (req.method === 'POST') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => json(200, { jsonrpc: '2.0', id: 1, result: { number: '0xf4240' } }))
    return
  }
  res.writeHead(404).end('{}')
})
let faucetBase = ''
await new Promise((r) => faucet.listen(0, '127.0.0.1', r))
faucetBase = `http://127.0.0.1:${faucet.address().port}`
await new Promise((r) => explorer.listen(0, '127.0.0.1', r))
const explorerBase = `http://127.0.0.1:${explorer.address().port}`
process.env.FLOP_EXPLORER = explorerBase
process.env.FLOP_RPC = explorerBase
const claimCfg = { ...cfg, faucet: faucetBase, claimMinHours: 0 }
writeFileSync(join(dir, 'config.claim.json'), JSON.stringify(claimCfg, null, 1))
const claimState = join(dir, 'wallets', 'state-w-claim.json')
rmSync(claimState, { force: true })

mode = 'busy'
await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
const afterBusy = existsSync(claimState) ? JSON.parse(readFileSync(claimState, 'utf8')) : {}
mode = 'busy'
await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
const afterBusy2 = existsSync(claimState) ? JSON.parse(readFileSync(claimState, 'utf8')) : {}
check('claim: 503 keeps the same nonce', Boolean(afterBusy.nonce) && afterBusy.nonce === afterBusy2.nonce, `${afterBusy.nonce} / ${afterBusy2.nonce}`)

mode = 'nonce'
await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
const after409 = existsSync(claimState) ? JSON.parse(readFileSync(claimState, 'utf8')) : {}
check('claim: 409 rotates the nonce', after409.nonce && after409.nonce !== afterBusy2.nonce, `${afterBusy2.nonce} -> ${after409.nonce}`)

mode = 'ok'
await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
const afterOk = existsSync(claimState) ? JSON.parse(readFileSync(claimState, 'utf8')) : {}
check('claim: 202 -> finalized clears the nonce and records the grant',
  !afterOk.nonce && !afterOk.receipt && Number(afterOk.lastClaim) > 0, JSON.stringify(afterOk))

// ---------- 4a2. the request must look like a browser to the WAF ----------
writeFileSync(join(dir, 'config.ua.json'), JSON.stringify({ ...cfg, faucet: faucetBase, claimMinHours: 0 }, null, 1))
mode = 'ok'
await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.ua.json'), '--once'], { cwd: dir })
check('claim: the faucet request carries a browser user-agent', lastUa.includes('Mozilla/5.0'), lastUa.slice(0, 40))

// ---------- 4b. the rolling cap arrives as 429 on the live edge, not as 403 ----------
mode = 'cap429'
const c4 = await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
check('claim: a 429 daily cap pauses instead of hammering',
  /daily cap/.test(c4.out) && /waiting|pausing/.test(c4.out), c4.out.split('\n').filter(Boolean).slice(-1)[0])

mode = 'spend403'
const c5 = await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
check('claim: a 403 spend requirement pauses too',
  /spend required/.test(c5.out) && /waiting|pausing/.test(c5.out), c5.out.split('\n').filter(Boolean).slice(-1)[0])

// ---------- 4b2. an unrecognised 403/429 must not cost 30 minutes ----------
mode = 'refuse429'
const c7 = await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
check('claim: an unrecognised 429 retries in a minute and shows the body',
  /refused/.test(c7.out) && /retrying in 60s/.test(c7.out), c7.out.split('\n').filter(Boolean).slice(-1)[0])

// ---------- 4c. a cap answer that names a nearby time must not wait half an hour ----------
const soon = new Date(Date.now() + 3000).toISOString()
faucetSoon = soon
mode = 'capSoon'
const c6 = await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
check('claim: a cap answer that names a time waits for that time, not 30 minutes',
  /waiting ([0-9]|[1-9][0-9])s/.test(c6.out), c6.out.split('\n').filter(Boolean).slice(-1)[0])

mode = 'ipbudget'
const c8 = await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
check('claim: the per-IP daily budget is a cap, not a busy edge',
  /daily cap/.test(c8.out) && /waiting 1800s/.test(c8.out), c8.out.split('\n').filter(Boolean).slice(-1)[0])

mode = 'html429'
const c9 = await run(process.execPath, [join(dir, 'claim.mjs'), '--config', join(dir, 'config.claim.json'), '--once'], { cwd: dir })
check('claim: an HTML block page is a 5-minute backoff, not a parse error',
  /blocked by an edge\/WAF/.test(c9.out) && /waiting 300s/.test(c9.out), c9.out.split('\n').filter(Boolean).slice(-1)[0])

// ---------- 5. reclaim: a closed channel is reported, rpc is forwarded ----------
writeFileSync(join(dir, 'reclaim_extra.mjs'),
  `import { writeFileSync } from 'node:fs'\nconst a=process.argv\nwriteFileSync('rpc-seen.txt', a[a.indexOf('--rpc')+1] || 'none')\nconsole.log(JSON.stringify({ok:true,channel:'0x'+'cd'.repeat(32),state:'open',call:'timeout',escrowFlop:1}))\n`)
const r1 = await run(process.execPath, [join(dir, 'reclaim.mjs'), '--config', join(dir, 'config.json'), '--once'], { cwd: dir })
check('reclaim: a closed channel is counted', /1 channel\(s\) closed/.test(r1.out), r1.out.split('\n').filter(Boolean).slice(-1)[0])
check('reclaim: --rpc is forwarded to the child',
  readFileSync(join(dir, 'rpc-seen.txt'), 'utf8').trim() === 'wss://testnet.flop.network',
  readFileSync(join(dir, 'rpc-seen.txt'), 'utf8').trim())

server.close(); forged.close(); faucet.close()
rmSync(dir, { recursive: true, force: true })
console.log(fails ? `\n${fails} FAILURE(S)` : '\nmoney paths behave')
process.exit(fails ? 1 : 0)
