/**
 * flop_farmOS — autonomous FLOP Testnet wallet automation
 * Author & maintainer: @frianowzki
 *
 * CREDIT NOTICE (do not remove):
 * This file is part of flop_farmOS by @frianowzki.
 * Copying, modifying or redistributing is allowed only with this header intact
 * and clear attribution to @frianowzki. Removing this notice is not permitted.
 */
// Shared helpers for the FLOP farm scripts: config, per-wallet logs, proxy fetch, child runs.
import { readFileSync, existsSync, writeFileSync, appendFileSync, mkdirSync, statSync, renameSync, unlinkSync, linkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// operator-friendly failure output: a raw stack trace tells a user nothing.
// set FLOP_DEBUG=1 to see the full trace when something unexpected happens.
function brief(e) {
  const msg = String((e && e.message) || e)
  if (/Unable to decode using the supplied passphrase/i.test(msg)) {
    return 'wrong keystore password — the password file does not match this keystore'
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|getaddrinfo/i.test(msg)) {
    return `network problem reaching the chain or a miner: ${msg}`
  }
  return 'error: ' + msg
}
process.on('uncaughtException', (e) => {
  if (process.env.FLOP_DEBUG) { console.error(e); process.exit(1) }
  console.error(brief(e)); process.exit(1)
})
process.on('unhandledRejection', (e) => {
  if (process.env.FLOP_DEBUG) { console.error(e); process.exit(1) }
  console.error(brief(e)); process.exit(1)
})

export const HERE = dirname(fileURLToPath(import.meta.url))

// a dead RPC must fail loudly in seconds, not hang forever with no output
export async function connect(rpc, ms = 30000, opts = {}) {
  const { ApiPromise, WsProvider, HttpProvider } = await import('@polkadot/api')
  // read-only callers should prefer HTTP: the testnet websocket stalls for tens of seconds while
  // the same node answers JSON-RPC over HTTPS in a fraction of a second. Subscriptions (tx status)
  // still need the socket, so this is opt-in.
  const useHttp = opts.http === true || /^https?:\/\//i.test(rpc)
  const url = useHttp && /^wss?:/i.test(rpc) ? rpc.replace(/^ws/i, 'http') : rpc
  const provider = useHttp ? new HttpProvider(url) : new WsProvider(url)
  let timer
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => {
      // the provider keeps reconnecting in the background and holds the event loop open
      try { provider.disconnect() } catch {}
      rej(new Error(`cannot reach ${rpc} after ${Math.round(ms / 1000)}s — check "rpc" in config.json`))
    }, ms)
  })
  try {
    return await Promise.race([ApiPromise.create({ provider, noInitWarn: true }), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export function loadConfig(path) {
  const abs = resolve(path)
  if (!existsSync(abs)) {
    fail(`config not found: ${abs}`)
    fail('  copy config.example.json to config.json, then edit rpc / wallets')
    process.exit(1)
  }
  let cfg
  try {
    cfg = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (e) {
    fail(`config is not valid JSON: ${abs}`)
    fail('  ' + e.message)
    fail('  tip: a trailing comma or a smart quote breaks it; validate with: node -e "JSON.parse(require(\'fs\').readFileSync(\'config.json\'))"')
    process.exit(1)
  }
  const base = dirname(abs)
  cfg.wallets = (cfg.wallets || []).map((w) => ({
    ...w,
    keystore: resolve(base, w.keystore),
    passfile: resolve(base, w.passfile),
    dir: dirname(resolve(base, w.keystore)),
  }))
  // an empty string in config means "use the default", not "empty URL"
  for (const k of ['faucet', 'rpc', 'model', 'genesis', 'voucherAsset', 'prompt']) {
    if (typeof cfg[k] === 'string' && !cfg[k].trim()) delete cfg[k]
  }
  if (cfg.faucet && !/^https?:\/\//i.test(cfg.faucet)) cfg.faucet = 'https://' + cfg.faucet
  // an operator may put an http(s) endpoint in the config: connect() accepts it, so do not prefix it
  if (cfg.rpc && !/^(wss?|https?):\/\//i.test(cfg.rpc)) cfg.rpc = 'wss://' + cfg.rpc
  cfg.wallets = cfg.wallets.map((w) => ({ ...w, proxy: (w.proxy || '').trim() }))
  cfg.base = base
  return cfg
}

export function password(w) {
  if (!existsSync(w.passfile)) {
    fail(`password file missing for ${w.name}: ${w.passfile}`)
    fail('  create it with just the keystore password inside, one line')
    process.exit(1)
  }
  const pass = readFileSync(w.passfile, 'utf8').replace(/\r?\n+$/, '')
  if (!pass) {
    fail(`password file is empty for ${w.name}: ${w.passfile}`)
    process.exit(1)
  }
  return pass
}

// one-line error, no stack trace: stack traces only help the author, not the operator
function fail(msg) {
  console.error(msg)
}

// H-1: one signing policy for every tx. Bare signAndSend/signAsync defaults to era 0 (immortal)
// and tip 0 — under congestion that sits at the back of the pool and can pin the wallet nonce.
export function txOptions(env = process.env) {
  const eraRaw = Number(env.FLOP_ERA || 64)
  const era = [4, 8, 16, 32, 64, 128].includes(eraRaw) ? eraRaw : 64
  const tipFlop = Number(env.FLOP_TX_TIP_FLOP || 0.05)
  const flop = Number.isFinite(tipFlop) && tipFlop > 0 ? tipFlop : 0.05
  const tip = BigInt(Math.round(flop * 1e6)) * 10n ** 12n
  return { era, tip }
}

export function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19)
}

const MAX_LOG = 3 * 1024 * 1024

function rotate(file) {
  try {
    const { statSync, renameSync } = fsExtra()
    if (statSync(file).size > MAX_LOG) renameSync(file, file + '.1')
  } catch { /* no file yet, or a rotation failed: keep appending */ }
}

function fsExtra() { return { statSync, renameSync } }

export function log(w, tag, msg) {
  const line = `${stamp()} [${w.name}] ${msg}`
  console.log(line)
  try {
    const dir = join(w.dir, 'logs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${w.name}-${tag}.log`)
    rotate(file)
    appendFileSync(file, line + '\n')
  } catch { /* a log that cannot be written must not stop the work */ }
}

// one instance per wallet folder: a second farm started by hand must not fight the first
const LOCK_STALE_MS = 2 * 3600e3   // no single operation legitimately holds a lock this long

function readLock(file) {
  try {
    const raw = readFileSync(file, 'utf8').trim()
    if (raw.startsWith('{')) {
      const j = JSON.parse(raw)
      return { pid: Number(j.pid) || 0, at: Number(j.at) || 0 }
    }
    return { pid: Number(raw) || 0, at: 0 }   // legacy plain-pid lock
  } catch { return { pid: 0, at: 0 } }
}

const HELD_TOKENS = new Map()   // lock file -> owner token (F-01: token, not just pid)

// H-5: key the lock on the wallet's KEYSTORE, not the config label — two configs naming the same
// keystore differently (or one config with a renamed label) must share one lock
function lockKey(w) {
  const ks = String(w.keystore || w.keystorePath || '')
  const base = ks ? ks.split(/[\\/]/).pop() : ''
  return base || w.name
}

export function takeLock(w, name) {
  const file = join(w.dir, `.${name}-${lockKey(w)}.lock`)
  const token = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`
  const create = () => { writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: 'wx' }); HELD_TOKENS.set(file, token) }

  // 'wx' is the only atomic step: two processes starting at the same instant cannot both win.
  // Reading the lock first and deleting it afterwards is what allowed one of them to unlink the
  // other's brand-new lock between the read and the existsSync check.
  try { create(); return true } catch (e) { if (e.code !== 'EEXIST') return false }

  let pid = 0
  let at = 0
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    // older locks were a bare pid, and a truncated one can parse to a number or a string
    if (raw && typeof raw === 'object') { pid = Number(raw.pid) || 0; at = Number(raw.at) || 0 }
    else { pid = Number(raw) || 0 }
    if (!at) at = statSync(file).mtimeMs      // the file can vanish between read and stat
  } catch { /* vanished or damaged: treat as stale below */ }

  if (pid) {
    let alive = true
    try { process.kill(pid, 0) } catch (e) { alive = e.code === 'EPERM' }
    // a dead pid is a crashed owner: clear it at once, otherwise a crash locks the wallet for
    // hours. A live pid is respected, unless the lock is older than any real operation — then it
    // is a recycled pid and the lock is stale.
    if (alive && Date.now() - at < LOCK_STALE_MS) return false
  }
  // F-01: stale takeover must be atomic. rename() is the single atomic winner: only the process
  // that moved the stale path away may create the new lock; every other contender gets ENOENT.
  const q = `${file}.stale.${process.pid}.${Date.now()}`
  // A3-H2: capture the exact stale lock we inspected; after the rename verify we moved THAT file.
  // If the old owner released and someone else created a fresh lock in between, put it back and lose.
  let before = ''
  try { before = readFileSync(file, 'utf8') } catch { return false }
  try { renameSync(file, q) } catch { return false }
  let after = ''
  try { after = readFileSync(q, 'utf8') } catch {}
  if (after !== before) {
    try { linkSync(q, file) } catch {}
    try { unlinkSync(q) } catch {}
    return false
  }
  try { unlinkSync(q) } catch {}
  try { create(); return true } catch { return false }
}

export function dropLock(w, name) {
  // only the owner may delete the lock: a non-owner dropping it would hand the wallet to a
  // second process while the first is still working. F-01: match the owner token when the lock
  // carries one (a recycled pid cannot pass the token check).
  const file = join(w.dir, `.${name}-${lockKey(w)}.lock`)
  try {
    const token = HELD_TOKENS.get(file)
    if (token) {
      const raw = readFileSync(file, 'utf8').trim()
      let ok = false
      try { ok = JSON.parse(raw).token === token } catch {}
      if (ok) { unlinkSync(file); HELD_TOKENS.delete(file) }
      return
    }
    if (readLock(file).pid === process.pid) unlinkSync(file)
  } catch {}
}

// undici ships with Node 20+; a ProxyAgent lets one wallet sit on another connection.
let ProxyAgent = null
let proxyLoad = null          // a promise, so concurrent callers wait for the same import
const agentCache = new Map()  // one dispatcher per proxy URL, closed when the process exits
async function ensureProxy() {
  if (ProxyAgent) return true
  if (!proxyLoad) {
    proxyLoad = import('undici')
      .then((m) => { ProxyAgent = m.ProxyAgent; return true })
      .catch(() => false)
  }
  const ok = await proxyLoad
  if (!ok && !process.env.FLOP_PROXY_WARNED) {
    process.env.FLOP_PROXY_WARNED = '1'
    console.error('warning: undici is unavailable, wallet proxies are disabled for this run')
  }
  return ok
}
function agentFor(url) {
  if (!agentCache.has(url)) agentCache.set(url, new ProxyAgent(url))
  return agentCache.get(url)
}

export async function proxiedFetch(w, url, opts = {}) {
  const merged = { ...opts, signal: opts.signal || AbortSignal.timeout(opts.timeoutMs || 15000) }
  delete merged.timeoutMs
  if (w.proxy) {
    // await the import first: setting a "tried" flag before awaiting let a concurrent request
    // slip out without a proxy and expose the real IP
    if (!(await ensureProxy())) {
      // a wallet that asked for a proxy must never fall back to the real IP silently
      throw new Error('proxy requested but undici is unavailable — refusing to send without it')
    }
    merged.dispatcher = agentFor(w.proxy)
  }
  return fetch(url, merged)
}

const MAX_BUFFER = 8 * 1024 * 1024   // a runaway worker must not be able to grow this without limit

export function run(cmd, cmdArgs, env, timeoutMs = 1800000, onLine) {
  return new Promise((done) => {
    const p = spawn(cmd, cmdArgs, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    // a line can be split across chunks; reassemble before reporting. One buffer per stream,
    // because stderr arriving mid-line would otherwise glue itself onto a stdout JSON line and
    // break parsing.
    const pending = { out: '', err: '' }
    const eat = (d, isErr) => {
      const s = String(d)
      if (!isErr && out.length < MAX_BUFFER) out += s
      if (!onLine) { (isErr ? process.stderr : process.stdout).write(s); return }
      const k = isErr ? 'err' : 'out'
      pending[k] += s
      const parts = pending[k].split('\n')
      pending[k] = parts.pop()
      for (const line of parts) if (line.trim()) onLine(line)
    }
    // a spawn failure (ENOENT, EMFILE) emits 'error' and never 'exit': without this listener the
    // whole supervisor dies instead of skipping one wallet
    p.on('error', (e) => { clearTimeout(t); done({ code: -1, out: out + String(e.message) }) })
    p.stdout.on('data', (d) => eat(d, false))
    p.stderr.on('data', (d) => eat(d, true))
    // a session that ignores SIGTERM (stuck on a slow RPC) must not block the wallet forever
    let killTimer = null
    const t = setTimeout(() => {
      try { p.kill('SIGTERM') } catch {}
      killTimer = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 15000)
    }, timeoutMs)
    p.on('close', (code) => {
      clearTimeout(t)
      if (killTimer) clearTimeout(killTimer)
      if (onLine) for (const k of ['out', 'err']) if (pending[k].trim()) onLine(pending[k])
      done({ code, out })
    })
  })
}

export function stateFile(w, name) { return join(w.dir, `state-${w.name}-${name}.json`) }

export function readState(w, name) {
  try {
    const v = JSON.parse(readFileSync(stateFile(w, name), 'utf8'))
    return v && typeof v === 'object' ? v : {}   // a file containing null used to crash callers
  } catch { return {} }
}

export function writeState(w, name, obj) {
  const file = stateFile(w, name)
  try { mkdirSync(dirname(file), { recursive: true }) } catch {}
  // write then rename: a crash mid-write must not leave truncated JSON that resets the nonce
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 1))
    renameSync(tmp, file)
  } catch {
    try { writeFileSync(file, JSON.stringify(obj, null, 1)) } catch {}
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export { existsSync }
