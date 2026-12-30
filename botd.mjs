// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// botd.mjs — the interactive side of the farm bot: one card with buttons, long-polled updates.
//
// The token is read from a file (never an argument, which would show up in ps) and only the
// configured chat is answered, so a leaked token still does not let a stranger read the farm.
// Every button re-reads the chain. Times are rendered in WIB (UTC+7): the operator reads this from
// Jakarta, and a UTC timestamp is one more conversion to do at a glance.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const DIR = process.env.FLOP_DIR || HERE
const CFG = process.env.FLOP_CONFIG || 'config.json'
// the keystore follows the config unless one is named: no machine's filename belongs in the code
const KS = process.env.FLOP_KEYSTORE || (() => {
  try {
    const w = JSON.parse(readFileSync(join(DIR, CFG), 'utf8')).wallets?.[0] || {}
    return w.keystore ? resolve(DIR, w.keystore) : join(DIR, 'wallets', 'my-wallet.json')
  } catch { return join(DIR, 'wallets', 'my-wallet.json') }
})()
const RPC = process.env.FLOP_RPC_WS || 'wss://testnet.flop.network'
const OFFSET_FILE = join(STATE, 'tg', 'offset')
const WIB_MS = 7 * 3600 * 1000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// each wallet writes logs/<name>-claim.log; take the freshest unless one is named explicitly
function claimLog() {
  if (process.env.FLOP_CLAIM_LOG) return process.env.FLOP_CLAIM_LOG
  try {
    // claim.mjs writes <keystore folder>/logs/<name>-claim.log, which is not STATE/logs when the
    // keystore lives outside the repo: look there too
    const dirs = [join(STATE, 'logs'), join(dirname(KS), 'logs')]
    const files = dirs.flatMap((dir) => { try { return readdirSync(dir).filter((x) => x.endsWith('-claim.log')).map((x) => join(dir, x)) } catch { return [] } })
    if (!files.length) return join(STATE, 'logs', 'claim.log')
    return files.map((f) => [f, statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1])[0][0]
  } catch { return join(STATE, 'logs', 'claim.log') }
}

// a missing token is a configuration state, not a crash: say so once and exit 0 so a supervisor
// does not restart-loop a daemon that has nothing to poll with
const readOr = (path, what) => {
  try { return readFileSync(path, 'utf8').trim() } catch {
    console.error(`botd: ${what} missing at ${path} — see presets/README.md, then restart`)
    process.exit(0)
  }
}
const token = readOr(join(STATE, 'tg', 'token'), 'bot token')
const owner = readOr(join(STATE, 'tg', 'chat'), 'chat id')

// "2026-12-15 19:02:41" (UTC) -> "15 Dec 02:02 WIB"
export function toWib(raw) {
  const m = String(raw).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/)
  if (!m) return String(raw)
  const [, y, mo, d, h, mi] = m
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi) + WIB_MS
  const dt = new Date(t)
  const p = (n) => String(n).padStart(2, '0')
  return `${dt.getUTCDate()} ${MONTHS[dt.getUTCMonth()]} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())} WIB`
}

const api = async (method, body) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      })
      return await r.json()
    } catch (e) {
      if (attempt === 2) return { ok: false, description: String(e.message) }
      await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)))
    }
  }
}

const node = (args, ms = 60000) => new Promise((resolve) => {
  execFile('node', args, { cwd: DIR, timeout: ms, maxBuffer: 4 * 1024 * 1024, env: process.env },
    (err, stdout) => resolve(err ? '' : String(stdout)))
})

// shell scripts need bash, not node - passing a .sh to node is what left the balance blank
const sh = (args, ms = 90000) => new Promise((resolve) => {
  execFile('bash', args, { cwd: DIR, timeout: ms, maxBuffer: 4 * 1024 * 1024, env: process.env },
    (err, stdout) => resolve(err ? '' : String(stdout)))
})

// Every box serves the same pages over its own port, so this daemon is only a router: it asks the
// box the operator picked and edits one message. That keeps three wallets in one chat without
// three bots and three polling loops fighting over the same token.
const WAKE_URL = process.env.FLOP_WAKE_URL || ''
const BOXES_FILE = join(STATE, 'boxes.json')
const BOXES = (() => {
  try {
    const list = JSON.parse(readFileSync(BOXES_FILE, 'utf8'))
    if (Array.isArray(list) && list.length) return list
  } catch {}
  return [{ name: 'main', url: 'http://127.0.0.1:3000' }]
})()

// last-known data per box so a sandbox in free-plan cooldown keeps its numbers in every view
const CACHE_FILE = join(STATE, 'tg', 'boxcache.json')
let CACHE = {}
try { CACHE = JSON.parse(readFileSync(CACHE_FILE, 'utf8')) || {} } catch {}
let _cacheTimer = null
function saveCache () {
  if (_cacheTimer) return
  _cacheTimer = setTimeout(() => { _cacheTimer = null; try { writeFileSync(CACHE_FILE, JSON.stringify(CACHE)) } catch {} }, 1200)
}
function cachePut (k, j) { CACHE[k] = { at: Date.now(), j }; saveCache() }
function staleNote (at) { return `⏸ cooldown · last known ${wibMs(at)}` }
// live per-wallet numbers from the main dashboard (chain-derived) — used when a sandbox is in cooldown
let _bw = { at: 0, m: null }
async function boardWallets () {
  if (_bw.m && Date.now() - _bw.at < 20000) return _bw.m
  try {
    const json = await boardApi()
    const m = {}
    for (const w of (json.wallets || [])) m[String(w.name)] = w
    _bw = { at: Date.now(), m }
    return m
  } catch { return _bw.m || {} }
}
async function fromBoard (box, path) {
  const w = (await boardWallets())[box.name]
  if (!w) return null
  if (path === '/api/status') {
    return { vouchers: Number(w.vouchers || 0), gn: Number(w.gn || 0), settled: Number(w.settled || 0), balance: Number(w.balance || 0), active: Number(w.active || 0), __staleAt: Date.now(), __board: true }
  }
  if (path === '/api/settled') {
    return { totals: { count: Number(w.settled || 0), gn: Number(w.gn || 0), voucher: Number(w.vouchers || 0), escrow: Number(w.act_escrow || 0) }, channels: [], expired: [], active: [], __staleAt: Date.now(), __board: true }
  }
  return null
}
async function boxFetch (box, path, ms = 20000, tries = 2) {
  const base = String(box.url).replace(/\/$/, '')
  const q = box.token ? `${path.includes('?') ? '&' : '?'}t=${encodeURIComponent(box.token)}` : ''
  const k = `${box.name}|${path}`
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(`${base}${path}${q}`, { signal: AbortSignal.timeout(ms) })
      const j = await r.json()
      if (j && !j.error) { cachePut(k, j); return j }
    } catch {}
  }
  const c = CACHE[k]
  if (c) return { ...c.j, __staleAt: c.at }
  return fromBoard(box, path)
}

const shortName = (name) => String(name).replace(/\(.*\)/, '').trim().slice(0, 12)
const ALL_IDX = BOXES.length   // pseudo-box: every wallet summed into one card

const selector = () => []   // wallet selector removed: one ALL view

const KEYBOARD = (idx = ALL_IDX) => ({
  inline_keyboard: [
    ...selector(idx),
    [{ text: '🎟 Vouchers', callback_data: `a:vou:${idx}` }, { text: '✅ Settled', callback_data: `a:settled:${idx}` }],
    [{ text: '🔄 Active', callback_data: `a:active:${idx}` }, { text: '⏳ Expired', callback_data: `a:expired:${idx}` }],
    [{ text: '🌐 Network', callback_data: `a:net:${idx}` }, { text: '🧮 Tokens', callback_data: `a:calc:${idx}` }],
    [{ text: '🏆 Leaderboard', callback_data: `a:top:${idx}` }, { text: '🔁 Refresh', callback_data: `a:home:${idx}` }],
    ...(WAKE_URL ? [[{ text: '⚡ Wake / status page', url: WAKE_URL }]] : []),
  ],
})

// A detail page is the same message, redrawn: the selector stays on top so switching wallet is one
// tap from anywhere, and the way back is one row below.
const detailBar = (action, idx, page = 0) => {
  const rows = [...selector(idx)]
  if (['settled', 'active', 'expired'].includes(action)) {
    rows.push([
      { text: '⏪ Prev', callback_data: `a:${action}:${idx}:${Math.max(0, page - 1)}` },
      { text: `📄 ${page + 1}`, callback_data: `a:${action}:${idx}:${page}` },
      { text: 'Next ⏩', callback_data: `a:${action}:${idx}:${page + 1}` },
    ])
  }
  rows.push([{ text: '⬅️ Back to dashboard', callback_data: `a:home:${idx}` }])
  rows.push([{ text: '🔁 Refresh', callback_data: ['settled', 'active', 'expired'].includes(action) ? `a:${action}:${idx}:${page}` : `a:${action}:${idx}` }])
  return { inline_keyboard: rows }
}
const SUBKB = (action, idx) => ({ inline_keyboard: [[
  { text: '⬅️ Back', callback_data: `a:home:${idx}` },
  { text: '🔁 Refresh', callback_data: `a:${action}:${idx}` },
]] })
const kbFor = (action, idx, page = 0) => (action === 'home' ? KEYBOARD(idx)
  : ['settled', 'active', 'expired'].includes(action) ? detailBar(action, idx, page) : SUBKB(action, idx))

// ---------- leaderboard on the on-chain mint: voucher = work G_n x 2e-8 (explorer settlement-traffic, 30d = whole life) ----------
async function traffic30() {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch('https://testnet.flopscan.io/api/settlement-traffic?window=30d', { signal: AbortSignal.timeout(25000) })
      const j = await r.json()
      if (j && j.agent && Array.isArray(j.agent.leaders)) return j
    } catch {}
    await new Promise((r) => setTimeout(r, 2000))
  }
  return null
}

async function boardApi() {
  let tok = ''
  try { tok = readFileSync(join(STATE, 'dash.token'), 'utf8').trim() } catch {}
  try {
    const r = await fetch(`http://127.0.0.1:3100/api/board?t=${encodeURIComponent(tok)}`, { signal: AbortSignal.timeout(30000) })
    if (r.ok) return await r.json()
  } catch {}
  return null
}

// leaderboard: on-chain mint, best available source — explorer traffic (whole life) when it has a
// bigger supply than the local scan (the scan is still catching up)
const OUR_ADDR = {
  'YOUR_WALLET_ADDRESS_HERE': 'wallet',
}
async function leaderboard() {
  const [b, t30] = await Promise.all([boardApi(), traffic30()])
  const lb = b && b.leaderboard
  const scanSupply = Number((lb && lb.supply && lb.supply.agents) || 0)
  const tSupply = t30 ? Number(t30.workGn || 0) * 2e-8 : 0
  let agents = [], miners = [], supply = 0, count = '', src = '', extra = ''
  if (t30 && tSupply > scanSupply) {
    const tot = Number(t30.workGn || 0)
    const conv = (rows) => [...(rows || [])].sort((x, y) => Number(y.workGn) - Number(x.workGn)).slice(0, 10)
      .map((r) => ({ addr: r.address, voucher: Number(r.workGn || 0) * 2e-8, share: (Number(r.workGn || 0) / tot) * 100 }))
    agents = conv(t30.agent && t30.agent.leaders)
    miners = conv(t30.miner && t30.miner.leaders)
    if (lb && Array.isArray(lb.agents) && lb.agents.length) {
      const have = new Set(agents.map((a) => a.addr))
      for (const r of lb.agents) {
        if (r && r.addr && !have.has(r.addr)) {
          agents.push({ addr: r.addr, voucher: Number(r.voucher || 0), share: Number(r.share || 0), ours: r.ours })
          have.add(r.addr)
        }
      }
      agents.sort((a, b2) => Number(b2.voucher || 0) - Number(a.voucher || 0))
    }
    supply = tSupply
    count = `${Number(((t30.agent || {}).count) || 0).toLocaleString('en-US')} agents · ${Number(((t30.miner || {}).count) || 0).toLocaleString('en-US')} miners`
    src = 'explorer traffic 30d'
  } else if (lb && Array.isArray(lb.agents) && lb.agents.length) {
    agents = lb.agents; miners = lb.miners || []; supply = scanSupply
    count = `${Number((lb.count || {}).agents || 0).toLocaleString('en-US')} agents · ${Number((lb.count || {}).miners || 0).toLocaleString('en-US')} miners`
    src = 'full-chain scan (partial)'
    // overlay our live vouchers (scan is partial; explorer traffic is down)
    try {
      const bx = JSON.parse(readFileSync(join(STATE, 'boxes.json'), 'utf8'))
      const sup = supply || scanSupply || 1
      for (const [addr, label] of Object.entries(OUR_ADDR)) {
        const b = bx.find((x) => x.name === label)
        if (!b) continue
        try {
          const u = String(b.url).replace(/\/$/, '') + '/api/status' + (b.token ? '?t=' + encodeURIComponent(b.token) : '')
          const st2 = await (await fetch(u, { signal: AbortSignal.timeout(8000) })).json()
          const v = Number(st2.vouchers || 0)
          if (!(v > 0)) continue
          let row = agents.find((r) => r.addr === addr)
          if (!row) { row = { addr, ours: label }; agents.push(row) }
          row.voucher = v; row.share = (v / sup) * 100
        } catch {}
      }
      agents.sort((a, b2) => Number(b2.voucher || 0) - Number(a.voucher || 0))
      agents = agents.slice(0, 10)
    } catch {}
    try { const _r0 = JSON.parse(readFileSync(join(STATE, 'boxes.json'), 'utf8'))[0] || {}; const _u0 = String(_r0.url || 'http://127.0.0.1:3000').replace(/\/$/, ''); const st = await (await fetch(_u0 + '/api/status' + (_r0.token ? '?t=' + encodeURIComponent(_r0.token) : ''), { signal: AbortSignal.timeout(8000) })).json(); extra = `\n<i>${_r0.name || 'main'} live: ${Number(st.vouchers || 0).toFixed(2)} vouchers (explorer traffic down, scan partial)</i>` } catch {}
  } else {
    return leaderboardTraffic()
  }
  const f2 = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })
  const sh = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`
  const head = ' # ' + 'wallet'.padEnd(12) + ' ' + 'vouchers'.padStart(8) + ' ' + 'share'.padStart(6)
  const block = (label, rows) => {
    const list = [...(rows || [])].slice(0, 25)
    if (!list.length) return ''
    const body = list.map((t, i) => {
      const you = t.ours || OUR_ADDR[t.addr] || ''
      return String(i + 1).padStart(2) + ' ' + sh(t.addr).padEnd(12) + ' ' +
        Number(t.voucher || 0).toFixed(2).padStart(8) + ' ' +
        ((Number(t.share) || 0).toFixed(2) + '%').padStart(6) + (you ? `  ◀ ${esc(you)}` : '')
    }).join('\n')
    return `<b>${label}</b>\n<pre>${head}\n${body}</pre>`
  }
  return `<b>🏆 Leaderboard · agents</b> <i>· on-chain voucher</i>\n` +
    `supply <b>${f2(supply)}</b> vouchers\n\n` +
    block('Agents · top 25', agents) + '\n' +
    `<i>${src} · voucher = G_n × 2e-8</i>${extra}`
}

async function leaderboardTraffic() {
  const j = await traffic30()
  if (!j) return '<b>🏆 Top voucher holders — on-chain mint</b>\n\n<i>explorer traffic endpoint did not answer — try Refresh.</i>'
  const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })
  const short = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`
  const medal = (r) => (r === 1 ? '🥇' : r === 2 ? '🥈' : r === 3 ? '🥉' : `${r}.`)
  const totalGn = Number(j.workGn || 0)
  const supply = totalGn * 2e-8
  const sec = (label, rows) => {
    const list = [...(rows || [])].sort((a, b) => Number(b.workGn) - Number(a.workGn)).slice(0, 25)
    if (!list.length) return `<b>${label}</b>\n<i>no data</i>`
    return `<b>${label}</b>\n` + list.map((t, i) => {
      const gn = Number(t.workGn || 0)
      const v = gn * 2e-8
      return `${medal(i + 1)} <code>${esc(short(t.address))}</code> — <b>${fmt(v)}</b> vouchers <i>(${((gn / totalGn) * 100).toFixed(2)}% supply)</i>\n     <i>${fmt(gn)} G_n</i>`
    }).join('\n')
  }
  // our boxes' own G_n-model numbers from their settled channels
  const ourLines = []
  await Promise.all(BOXES.map(async (b) => {
    const s = await boxFetch(b, '/api/status', 30000, 2)
    if (!s) return
    ourLines.push(`   ${esc(String(b.name).match(/\(([^)]+)\)/)?.[1] || shortName(b.name))}: <b>${fmt(s.vouchers)}</b> vouchers · ${fmt(s.gn)} G_n${s.__staleAt ? ' ⏸' : ''}`)
  }))
  return `<b>🏆 Top voucher holders — on-chain mint</b>\n` +
    `💰 supply <b>${fmt(supply)}</b> vouchers (Σ G_n ${fmt(totalGn)} × 2e-8)\n` +
    `📦 block ${j.head?.number ?? '?'} · 🕒 ${wibMs(j.head?.timestamp ?? Date.now())}\n\n` +
    sec('🧑‍💼 Agents — top 25 by work G_n', j.agent.leaders) +
    (ourLines.length ? `\n\n<b>our wallets</b>\n${ourLines.join('\n')}` : '') +
    `\n\n<i>All voucher numbers = work G_n × 2e-8 (current G_n rule). Not the legacy on-chain balance (113.5M).</i>`
}

// ask the selected box for the page; fall back to this machine's own renderer for the main box
async function remoteView(idx, action, page = 0) {
  // these read every box at once (or all holders), so proxying them to one box would answer with that box's home
  if (action === 'top') return leaderboard()
  if (action === 'boxes' || action === 'calc') return view(action)
  if (idx === ALL_IDX) return allView(action, page)

  const box = BOXES[idx] || BOXES[0]
  const base = String(box.url).replace(/\/$/, '')
  const token = box.token ? `&t=${encodeURIComponent(box.token)}` : ''
  const act = ['settled', 'active', 'expired'].includes(action) ? `${action}:${page}` : action
  const url = `${base}/api/view?action=${encodeURIComponent(act)}${token}`
  const ck = `${box.name}|view|${act}`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) })
      const j = await r.json()
      if (j && typeof j.text === 'string' && j.text.trim()) { cachePut(ck, j.text); return j.text }
    } catch {}
  }
  if (idx === 0) return view(action)
  const c = CACHE[ck]
  if (c) return `${c.j}\n\n<i>⏸ box in cooldown — last known ${wibMs(c.at)}</i>`
  const bst = await fromBoard(box, '/api/status')
  if (bst) {
    return `<b>${esc(box.name)}</b> · ⏸ box in cooldown\n\n` +
      `🎟 vouchers: <b>${_f2(bst.vouchers)}</b>\n💰 balance: ${_f2(bst.balance)} FLOP\n` +
      `✅ settled: ${_n(bst.settled)} · G_n ${(_n(bst.gn) / 1e9).toFixed(2)}B\n` +
      `<i>numbers are live from chain (dashboard) — the box is asleep, its logs are not reachable</i>`
  }
  return `<b>${esc(box.name)}</b>\nbox did not answer — try Refresh`
}

const fx = (n) => Number(n || 0).toFixed(2)
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const wibAll = (lines) => lines.map((l) => l.replace(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}):\d{2}Z?/, (_, d, t) => toWib(`${d} ${t}`)))

// The endpoint nests everything that matters under faucet.agent, and perClient does not exist at
// all - reading the top level is what printed "cap ?/24h".
async function limits() {
  const d = await (await fetch('https://faucet.flop.network/limits', { signal: AbortSignal.timeout(12000) })).json()
  const f = d.faucet || {}
  const a = f.agent || {}
  const q = a.queue || {}
  const pool = (a.pools || {}).refill || {}
  return { f, a, q, pool }
}

async function faucetInfo() {
  try {
    const { f, a, q, pool } = await limits()
    const pct = pool.limitFlop ? Math.round((pool.remainingFlop / pool.limitFlop) * 100) : null
    return [
      `status <b>${esc(f.status)}</b> · funded ${esc(f.funded)}`,
      `queue ${esc(q.waiting ?? '?')} waiting · accepting ${esc(q.accepting ?? '?')}/${esc(q.capacity ?? '?')}`,
      `refill ${a.refillSpendMultiplier ?? '?'}x spend · cap ${a.rolling24HourCapFlop ?? '?'} FLOP/24h · floor ${a.minimumRefillSpendFlop ?? '?'}`,
      `refill pool left ${pool.remainingFlop ?? '?'}${pct === null ? '' : ` (${pct}%)`}`,
    ].join('\n')
  } catch { return 'faucet: unreadable right now' }
}

// The dashboard is the card, not the table status.mjs prints: one aligned line per number, the same
// shape the hourly card uses, so Back always returns to something that looks like a dashboard.
async function dashboard() {
  // fast path: the box's own /api/status (cached values; the box refreshes them in the background).
  // No synchronous on-chain calls here: vouchers.mjs alone takes ~18 s on this RPC.
  let st = null
  try {
    const b0 = BOXES[0] || { url: 'http://127.0.0.1:3000' }
    const base = String(b0.url).replace(/\/$/, '')
    const q = b0.token ? `?t=${encodeURIComponent(b0.token)}` : ''
    st = await fetch(`${base}/api/status${q}`, { signal: AbortSignal.timeout(15000) }).then((r) => r.json())
  } catch {}
  const ok = (v) => (v !== null && v !== undefined && /^-?[0-9.]+$/.test(String(v)) ? String(v) : '?')
  if (!st || st.error) return `<b>${esc(process.env.FLOP_LABEL || 'FLOP farm')}</b>\n\n<i>status unavailable — try Refresh</i>`
  const pending = (await node([join(DIR, 'journal.mjs'), 'list'], 30000)).split('\n').filter((l) => l.trim()).length
  let cool = 0
  try { cool = Object.keys(JSON.parse(readFileSync(join(STATE, 'miner-cooldown.json'), 'utf8'))).length } catch {}
  return `<b>${esc(process.env.FLOP_LABEL || 'FLOP farm')}</b> · 🕒 ${wibMs(Date.now())}

💰 Balance   : <b>${ok(st.balance)}</b> FLOP
🎟 Vouchers  : <b>${ok(st.vouchers)}</b>${st.vouchers_onchain != null ? `\n💠 On-chain : <b>${ok(st.vouchers_onchain)}</b> <i>(legacy mint, pra-rule)</i>` : ''}
⚡ G_n       : <b>${st.gn != null ? Number(st.gn).toLocaleString('en-US') : '?'}</b> · ${st.settled ?? '?'} settled
🤖 Model     : ${esc(st.model || '—')}
📊 Today     : ${fx(st.spent)}/500 FLOP spent · ${st.grants ?? 0} grants (max 3/24h)
⏳ Orders    : ${pending} pending · ${cool} miners cooling
🚰 Faucet    : ${esc(st.faucet_status ?? '?')} · ${esc(st.faucet_queue ?? '?')} waiting
🕒 Last claim: ${esc(st.last_claim ?? '—')}`
}

// Per-box liveness. A paused sandbox answers nothing, and a request that takes seconds means the
// box had to resume first - which is worth showing rather than hiding.
async function boxesView() {
  const rows = await Promise.all(BOXES.map(async (box) => {
    const name = shortName(box.name)
    const started = Date.now()
    const st = await boxFetch(box, '/api/status', 12000, 1)
    const box2 = await boxFetch(box, '/api/box', 12000, 1)
    const ms = Date.now() - started
    if (!st) return `🔴 <b>${esc(name)}</b> · asleep`
    if (st.__staleAt) return `🔴 <b>${esc(name)}</b> · ⏸ cooldown\n     last known ${wibMs(st.__staleAt)} · ${_f2(st.vouchers)} vouchers · ${Math.round(_n(st.gn) / 1e9 * 100) / 100}B G_n`
    const up = box2 && box2.uptime_s ? `${Math.floor(box2.uptime_s / 3600)}h${String(Math.floor((box2.uptime_s % 3600) / 60)).padStart(2, '0')}m` : '?'
    const watch = box2?.services?.['flop-watch'] || '—'
    const dot = ms < 3000 ? '🟢' : '🟡'
    const how = ms < 3000 ? 'live' : `woke ${(ms / 1000).toFixed(1)}s`
    return `${dot} <b>${esc(name)}</b> · ${how} · up ${esc(up)} · data ${esc(st?.age_s ?? '?')}s · watch ${esc(watch)}`
  }))
  const live = rows.filter((r) => !r.startsWith('🔴')).length
  const asleep = rows.filter((r) => r.startsWith('🔴')).length
  return `<b>🖥 Boxes</b> · ${live}/${BOXES.length} live${asleep ? ` · ${asleep} cooldown/asleep` : ''}\n\n${rows.join('\n')}`
}

// Tokens = your vouchers / every voucher in existence x 1.2 billion. The denominator is the G_n
// model supply: total network G_n (explorer model-usage, whole lifetime) x 2e-8, fetched live.
const CAMPAIGN_TOKENS = Number(process.env.FLOP_CAMPAIGN_TOKENS || 1_200_000_000)
const GN_SUPPLY_CACHE = { at: 0, val: 0 }

async function gnSupply() {
  if (GN_SUPPLY_CACHE.val && Date.now() - GN_SUPPLY_CACHE.at < 300000) return GN_SUPPLY_CACHE.val
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch('https://testnet.flopscan.io/api/settlement-traffic?window=30d', { signal: AbortSignal.timeout(20000) })
      const j = await r.json()
      const gn = Number(j.workGn || 0)
      if (gn > 0) { GN_SUPPLY_CACHE.at = Date.now(); GN_SUPPLY_CACHE.val = gn * 2e-8; return GN_SUPPLY_CACHE.val }
    } catch {}
    await new Promise((r) => setTimeout(r, 1500))
  }
  return 0
}

async function calculator() {
  // fast path: one board call (was 11 box requests, 45 s timeout each + retry -> ~6 s when all
  // boxes answer, minutes when one is asleep)
  const bfast = await boardApi()
  let parts
  let supply = 0
  if (bfast && Array.isArray(bfast.wallets) && bfast.wallets.length) {
    parts = bfast.wallets.map((w) => ({ name: String(w.name || '?'), vouchers: Number(w.vouchers || 0), stale: !!w.stale }))
    supply = Number((((bfast.leaderboard || {}).supply || {}).agents) || 0)
  } else {
    parts = await Promise.all(BOXES.map(async (box) => {
      const st = await boxFetch(box, '/api/status', 45000, 2)
      if (!st) return { name: shortName(box.name), vouchers: 0, down: true }
      return { name: shortName(box.name), vouchers: Number(st.vouchers || 0), stale: !!st.__staleAt }
    }))
  }
  const mine = parts.reduce((a, p2) => a + p2.vouchers, 0)

  if (!supply) try { const cov = JSON.parse(readFileSync(join(STATE, 'lb', 'coverage.json'), 'utf8')); supply = Number(cov.target || 0) * 2e-8 } catch {}
  if (!supply) try { const bb = await boardApi(); supply = Number((((bb || {}).leaderboard || {}).supply || {}).agents || 0) } catch {}
  if (!supply) supply = await gnSupply()
  if (!supply) return '<b>Tokens</b>\nnetwork supply unreadable right now — try Refresh'

  const AGENT_POOL = Number(process.env.FLOP_AGENT_POOL || 1_200_000_000)
  const MINER_POOL = Number(process.env.FLOP_MINER_POOL || 1_200_000_000)
  const minerSupply = supply * 0.85          // spot: miner keeps 85%, validator 15%
  const rate = AGENT_POOL / supply
  const estAll = mine * rate
  const fmt = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const at = (v) => fmt(v * rate)
  return `<b>🧮 Tokens · agents only</b>\n\n` +
    `<b>Vouchers (rule: min(spend, G_n × 2e-8))</b>\n` +
    `   your agent vouchers  <b>${fmt(mine)}</b>\n` +
    `   network G_n (all)    ${fmt(supply / 2e-8 / 1e9)}B\n` +
    `   agent supply         <b>${fmt(supply)}</b>  <i>= G_n × 2e-8</i>\n` +
    `   miner supply         ${fmt(minerSupply)}  <i>= 85% of that (after 15% validator fee)</i>\n` +
    `   (MinerBlockReward has no tariff — not counted here)\n\n` +
    `<b>Conversion — agent pool</b>\n` +
    `   agent pool           ${fmt(AGENT_POOL)} tokens  <i>(official allocation)</i>\n` +
    `   rate                 1 voucher = <b>${rate.toFixed(4)}</b> tokens\n` +
    `   your share           ${((mine / supply) * 100).toFixed(4)}% of agent supply\n` +
    `   → <b>${at(mine)} tokens</b> if testnet ended now\n` +
    `   <i>(miner pool ${fmt(MINER_POOL)} tokens · rate 1 miner voucher = ${(MINER_POOL / minerSupply).toFixed(4)})</i>\n\n` +
    `<b>Unlock after claim (mainnet)</b>\n` +
    `   locked, spend-only · spend 3 FLOP on AI → unlock 1 FLOP\n` +
    `   max 25% liquid on claim <b>${fmt(estAll * 0.25)}</b>\n` +
    `   rest <b>${fmt(estAll * 0.75)}</b> needs <b>${fmt(estAll * 2.25)}</b> spent on AI (3:1)\n\n` +
    `<b>Milestones</b>\n` +
    `   +100 vouchers    → ${at(mine + 100)}\n` +
    `   +1,000 vouchers  → ${at(mine + 1000)}\n` +
    `   +10,000 vouchers → ${at(mine + 10000)}\n\n` +
    `<i>agent supply = network G_n × 2e-8 (coverage snapshot) · G_n×2e-8 = 20 FLOP per billion G_n</i>`
}

// ---------- ALL wallets: every box summed into one card ----------
const wibMs = (ms) => {
  try {
    const t = new Date(Number(ms) + WIB_MS)
    const p = (n) => String(n).padStart(2, '0')
    return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())} WIB`
  } catch { return '—' }
}
const _n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const _f2 = (x) => Number(x || 0).toFixed(2)

async function boxJson(box, path) {
  // the explorer pagination behind /api/settled can take ~30 s on a busy wallet: give it room
  // and one retry, otherwise the box drops out of the sum and the ALL-wallet totals bounce.
  // when the box is in cooldown the cached last-known payload is used instead (marked __staleAt)
  // SPEED: a fresh cache hit answers instantly — repeated Refresh clicks no longer wait 30 s/box
  const k = `${box.name}|${path}`
  const ttl = path === '/api/settled' ? 180000 : 20000
  const c = CACHE[k]
  if (c && c.j && Date.now() - c.at < ttl && !c.j.__staleAt) return c.j
  return boxFetch(box, path, 60000, 2)
}

async function allBoxes() {
  const [sts, sds] = await Promise.all([
    Promise.all(BOXES.map((b) => boxJson(b, '/api/status'))),
    Promise.all(BOXES.map((b) => boxJson(b, '/api/settled'))),
  ])
  return BOXES.map((b, i) => ({ name: shortName(b.name), st: sts[i], sd: sds[i] }))
}

// boardHome: the ALL-wallets “home” card straight from the main dash /api/board (single request,
// ~1 s). The old path asked 11 boxes x 2 endpoints with a 60 s timeout + retry — on a box that was
// asleep that meant minutes before the Refresh button answered.
async function boardHome() {
  const b = await boardApi()
  if (!b || !Array.isArray(b.wallets) || !b.wallets.length) return null
  const ws = b.wallets
  const bal = ws.reduce((a, w) => a + _n(w.balance), 0)
  const vou = ws.reduce((a, w) => a + _n(w.vouchers), 0)
  const cnt = ws.reduce((a, w) => a + _n(w.settled), 0)
  const gn = ws.reduce((a, w) => a + _n(w.gn), 0)
  const esc = ws.reduce((a, w) => a + _n(w.act_escrow), 0)
  const bwHead = 'wallet'.padEnd(8) + 'balance'.padStart(9) + 'vouch'.padStart(8) + 'settled'.padStart(9) + '   G_n'.padStart(10)
  const per = ws.map((w) => {
    const nm = String(w.name || '?').slice(0, 7).padEnd(7) + (w.stale ? '*' : ' ')
    return nm + _f2(w.balance).padStart(9) + _n(w.vouchers).toFixed(2).padStart(8) + String(_n(w.settled)).padStart(9) + ((_n(w.gn) / 1e9).toFixed(2) + 'B').padStart(10)
  })
  let estTok = null
  try {
    let sup = Number((((b || {}).leaderboard || {}).supply || {}).agents || 0)
    if (!sup) try { const cov = JSON.parse(readFileSync(join(STATE,'lb','coverage.json'),'utf8')); sup = Number(cov.target||0)*2e-8 } catch {}
    if (!sup) try { sup = await gnSupply() } catch {}
    if (sup > 0 && vou > 0) estTok = vou * (CAMPAIGN_TOKENS / sup) * 0.25
  } catch {}
  return `<b>🌐 ALL WALLETS</b> · ${ws.length}/${ws.length} online\n` +
    `<i>${wibMs(Date.now())}</i>\n\n` +
    `<pre>💰 balance   ${_f2(bal).padStart(10)} FLOP\n` +
    `🎟 vouchers  ${vou.toFixed(2).padStart(10)}\n` +
    `✅ settled   ${String(cnt).padStart(10)}   G_n ${(gn / 1e9).toFixed(2)}B\n` +
    `💸 escrow    ${_f2(esc).padStart(10)} FLOP\n` +
    (estTok !== null ? `🧮 est. ${Number(estTok).toLocaleString('en-US', { maximumFractionDigits: 2 }).padStart(10)} FLOP` : '') +
    `</pre>\n\n` +
    `<b>By wallet</b>\n<pre>${bwHead}\n${per.join('\n')}</pre>\n`
}

async function allView(action, page = 0) {
  if (action === 'net' || action === 'boxes') return netView()
  // home card: fast path from the main dash board
  if (!['settled', 'active', 'expired', 'vou', 'bal', 'gn', 'faucet', 'miners'].includes(action)) {
    const fast = await boardHome()
    if (fast) return fast
  }
  const parts = await allBoxes()
  const online = parts.filter((p) => p.st && !p.st.__staleAt)
  const staleNames = parts.filter((p) => p.st && p.st.__staleAt).map((p) => p.name)
  const sumField = (k) => parts.reduce((a, p) => a + (p.st ? _n(p.st[k]) : 0), 0)
  const sds = parts.map((p) => (p.sd && !p.sd.error ? p.sd : { totals: {}, channels: [] }))
  const t = { count: 0, escrow: 0, gn: 0, voucher: 0 }
  for (const s of sds) for (const k of Object.keys(t)) t[k] += _n(s.totals?.[k])
  const bal = sumField('balance'), vou = sumField('vouchers'), spent = sumField('spent'), grants = sumField('grants')

  if (action === 'settled') {
    const rows = []
    sds.forEach((s, i) => (s.channels || []).forEach((c) => rows.push({ ...c, wallet: parts[i].name })))
    rows.sort((a, b) => _n(b.block) - _n(a.block))
    if (!rows.length) return '<b>✅ Settled</b>\n\n<i>no settled channel yet</i>'
    const per = 6
    const blocks = rows.slice(page * per, (page + 1) * per).map((c, i) =>
      `<b>#${page * per + i + 1}</b> ${esc(c.wallet)} · ${wibMs(c.atMs)}\n` +
      `   +<b>${_n(c.voucher).toFixed(4)}</b> voucher · ${_f2(c.escrowFlop)} FLOP · ${c.turns ? c.turns + ' turns' : '?'} · ${esc(c.model || '?')}\n` +
      `   ⛏ ${esc(c.minerName || '—')} <code>${esc(String(c.miner || '').slice(0, 8))}…</code>`)
    return `<b>✅ Settled</b> · ${rows.length} channels · latest ${Math.min(per, rows.length)}\n\n` + blocks.join('\n\n')
  }

  if (action === 'active') {
    const rows = []
    sds.forEach((s, i) => (s.active || []).forEach((c) => rows.push({ ...c, wallet: parts[i].name })))
    rows.sort((a, b) => _n(a.blocksLeft === undefined ? 9e9 : a.blocksLeft) - _n(b.blocksLeft === undefined ? 9e9 : b.blocksLeft))
    const lock = rows.reduce((a, c) => a + _n(c.escrowFlop), 0)
    const head = `<b>🔄 Active channels</b> · ${rows.length} open · ${_f2(lock)} FLOP locked`
    if (!rows.length) return head + '\n\n<i>no active channel</i>'
    const per = 6
    const blocks = rows.slice(page * per, (page + 1) * per).map((c, i) => {
      const due = c.status === 'settling' ? ''
        : (c.blocksLeft === undefined || c.blocksLeft === null) ? ' · due ?'
        : _n(c.blocksLeft) < 0 ? ` · overdue ${-_n(c.blocksLeft)} blocks`
        : ` · due in ${_n(c.blocksLeft)} blocks`
      return `<b>#${page * per + i + 1}</b> ${esc(c.wallet)} · ${esc(c.status)}${due}\n` +
        `   ${_f2(c.escrowFlop)} FLOP · ⛏ ${esc(c.minerName || '—')} · ${esc(c.model || '?')}\n` +
        `   <code>${esc(String(c.channelId || '').slice(0, 14))}…</code> · ${wibMs(c.atMs)}`
    })
    return head + '\n\n' + blocks.join('\n\n') + (rows.length > per ? `\n\n<i>showing ${per} of ${rows.length}</i>` : '')
  }

  if (action === 'expired') {
    const rows = []
    sds.forEach((s, i) => (s.expired || []).forEach((c) => rows.push({ ...c, wallet: parts[i].name })))
    rows.sort((a, b) => _n(b.block) - _n(a.block))
    const refunded = rows.reduce((a, c) => a + _n(c.refunded || c.escrowFlop), 0)
    const head = `<b>⏳ Expired channels</b> · ${rows.length} timed out · ${_f2(refunded)} FLOP refunded`
    if (!rows.length) return head + '\n\n<i>nothing expired</i>'
    const per = 6
    const blocks = rows.slice(page * per, (page + 1) * per).map((c, i) =>
      `<b>#${page * per + i + 1}</b> ${esc(c.wallet)} · ${wibMs(c.atMs)}\n` +
      `   ${_f2(c.escrowFlop)} FLOP → refunded ${_f2(c.refunded)} · ⛏ ${esc(c.minerName || '—')}\n` +
      `   <code>${esc(String(c.channelId || '').slice(0, 12))}…</code>`)
    return head + '\n\n' + blocks.join('\n\n') + (rows.length > per ? `\n\n<i>showing ${per} of ${rows.length}</i>` : '')
  }

  if (action === 'vou') {
    const chs = []
    sds.forEach((s) => (s.channels || []).forEach((c) => chs.push(c)))
    const byTurns = {}, byModel = {}
    for (const c of chs) {
      const tk = c.turns ? `${c.turns} turns` : 'unknown'
      const b1 = byTurns[tk] || (byTurns[tk] = { n: 0, v: 0 })
      b1.n++; b1.v += _n(c.voucher)
      const mk = c.model || '?'
      const b2 = byModel[mk] || (byModel[mk] = { n: 0, v: 0 })
      b2.n++; b2.v += _n(c.voucher)
    }
    const tbl = (obj, kl, hdr) => hdr + '\n' + Object.entries(obj).sort((x, y) => y[1].v - x[1].v).slice(0, 6)
      .map(([k, v]) => String(k).slice(0, kl).padEnd(kl) + String(v.n).padStart(5) + v.v.toFixed(4).padStart(10)).join('\n')
    const avg = chs.length ? (t.voucher / chs.length) : 0
    return `<b>🎟 Vouchers</b>\n\n` +
      `total <b>${t.voucher.toFixed(4)}</b> · ${chs.length} settled · avg ${avg.toFixed(4)}/ch\n\n` +
      `<b>By turns</b>\n<pre>${tbl(byTurns, 12, 'turns'.padEnd(12) + 'ch'.padStart(5) + 'voucher'.padStart(10))}</pre>\n\n` +
      `<b>By model</b>\n<pre>${tbl(byModel, 18, 'model'.padEnd(18) + 'ch'.padStart(5) + 'voucher'.padStart(10))}</pre>\n\n` +
      ''
  }

  if (action === 'bal') {
    const lines = parts.map((p) => `   ${esc(p.name)}: ${p.st ? _f2(p.st.balance) : 'down'} FLOP`)
    return `<b>💰 Balance — ALL wallets</b>\n\n<b>${_f2(bal)}</b> FLOP total\n\n${lines.join('\n')}`
  }

  if (action === 'gn') {
    const bym = {}
    for (const s of sds) for (const c of (s.channels || [])) {
      const k = c.modelHash || c.model || '?'
      const r = bym[k] || (bym[k] = { name: c.model || k, n: 0, gn: 0 })
      r.n++; r.gn += _n(c.gn)
    }
    const lines = Object.values(bym).sort((a, b) => b.gn - a.gn).slice(0, 8)
      .map((r) => `   ${esc(r.name)}: ${r.n} ch · ${r.gn.toLocaleString('en-US')} G_n`)
    return `<b>⚙️ G_n — ALL wallets</b>\n\n<b>${t.gn.toLocaleString('en-US')}</b> across <b>${t.count}</b> settled channels\n` +
      `avg ${Math.round(t.gn / Math.max(1, t.count)).toLocaleString('en-US')} G_n/session\n\n<b>by model</b>\n${lines.join('\n') || '—'}`
  }

  if (action === 'faucet') return `<b>Faucet</b>\n${await faucetInfo()}`

  if (action === 'miners' || action === 'expired')
    return '<b>ALL wallets</b>\nthis view is per wallet — pick a wallet above.'

  const bwHead = 'wallet'.padEnd(8) + 'balance'.padStart(9) + 'vouch'.padStart(8) + 'settled'.padStart(9) + '   G_n'.padStart(10)
  const per = parts.map((p) => {
    const st = p.st || {}
    const sdm = p.sd && !p.sd.error ? p.sd.totals : null
    const nm = String(p.name).slice(0, 7).padEnd(7) + (p.st && p.st.__staleAt ? '*' : ' ')
    const bl = (p.st ? _f2(st.balance) : '—').padStart(9)
    const vo = (p.st ? _n(st.vouchers).toFixed(2) : '—').padStart(8)
    const se = (sdm ? String(_n(sdm.count)) : '—').padStart(9)
    const gn = (sdm ? (_n(sdm.gn) / 1e9).toFixed(2) + 'B' : '—').padStart(10)
    return nm + bl + vo + se + gn
  })
  let estTok = null
  try { let sup = 0; try { sup = await gnSupply() } catch {} ; if (!sup) try { const cov = JSON.parse(readFileSync(join(STATE,'lb','coverage.json'),'utf8')); sup = Number(cov.target||0)*2e-8 } catch {} ; if (!sup) try { const bb = await boardApi(); sup = Number((((bb || {}).leaderboard || {}).supply || {}).agents || 0) } catch {} ; if (sup > 0 && vou > 0) estTok = vou * (CAMPAIGN_TOKENS / sup) * 0.25 } catch {}
  const fstat = online[0]?.st?.faucet_status || '?'
  const fqueue = online[0]?.st?.faucet_queue ?? '?'
  const fl = 'balance   '.length
  return `<b>🌐 ALL WALLETS</b> · ${online.length}/${parts.length} online\n` +
    `<i>${wibMs(Date.now())}</i>\n\n` +
    `<pre>💰 balance   ${_f2(bal).padStart(10)} FLOP\n` +
    `🎟 vouchers  ${vou.toFixed(2).padStart(10)}\n` +
    `✅ settled   ${String(t.count).padStart(10)}   G_n ${(t.gn / 1e9).toFixed(2)}B\n` +
    `💸 escrow    ${_f2(t.escrow).padStart(10)} FLOP\n` +
    (estTok !== null ? `🧮 est. ${Number(estTok).toLocaleString('en-US', { maximumFractionDigits: 2 }).padStart(10)} FLOP` : '') +
    `</pre>\n\n` +
    `<b>By wallet</b>\n<pre>${bwHead}\n${per.join('\n')}</pre>\n\n` +
    (staleNames.length ? `\n<i>⏸ cooldown (last known data): ${staleNames.map(esc).join(', ')}</i>` : '') + `\n`
}

async function view(action) {
  switch (action) {
    case 'bal': {
      const s = await node([join(DIR, 'status.mjs'), '--config', CFG])
      // the table carries UTC timestamps straight from the scripts; the card never shows UTC
      const rows = wibAll(s.split('\n').filter((l) => l.trim() && !l.includes('block')))
      return `<b>Balance &amp; vouchers</b>\n<pre>${esc(rows.join('\n'))}</pre>`
    }
    case 'vou': {
      const total = (await node([join(DIR, 'vouchers.mjs'), '--config', CFG, '--total'])).trim()
      const detail = await node([join(DIR, 'vouchers.mjs'), '--config', CFG])
      const mints = wibAll(detail.split('\n').filter((l) => /^\d{4}-\d{2}-\d{2}/.test(l.trim())).slice(0, 5))
      return `<b>Vouchers</b>\ntotal <b>${esc(total || '?')}</b>\n\nlatest mints:\n<pre>${esc(mints.join('\n') || '—')}</pre>`
    }
    case 'faucet':
      return `<b>Faucet</b>\n${await faucetInfo()}`
    case 'miners': {
      let ready = []
      try { ready = JSON.parse(readFileSync(join(DIR, 'ready-miners.json'), 'utf8')).ready || [] } catch {}
      let stats = {}
      try { stats = JSON.parse(readFileSync(join(STATE, 'miner-stats.json'), 'utf8')) } catch {}
      let cool = {}
      try { cool = JSON.parse(readFileSync(join(STATE, 'miner-cooldown.json'), 'utf8')) } catch {}
      const byModel = {}
      for (const r of ready) byModel[r.model] = (byModel[r.model] || 0) + 1
      const top = Object.entries(stats).sort((a, b) => (b[1].ok || 0) - (a[1].ok || 0)).slice(0, 5)
      const models = Object.entries(byModel).map(([m, n]) => `${m}: ${n}`).join('\n') || '—'
      const proven = top.map(([m, s]) => `${m.slice(0, 10)}… settled ${s.ok || 0}x`).join('\n') || 'none yet'
      return `<b>Miners</b>\nready <b>${ready.length}</b> · cooling down <b>${Object.keys(cool).length}</b>\n\nby model:\n<pre>${esc(models)}</pre>\n\nproven settlers:\n<pre>${esc(proven)}</pre>`
    }
    case 'settled': {
      const d = await node([join(DIR, 'vouchers.mjs'), '--config', CFG])
      const mints = wibAll(d.split('\n').filter((l) => /^\d{4}-\d{2}-\d{2}/.test(l.trim())).slice(0, 8))
      return `<b>Recent settlements</b>\n<pre>${esc(mints.join('\n') || 'none yet')}</pre>`
    }
    case 'expired': {
      const out = await node([join(DIR, 'node', 'reclaim_extra.mjs'), '--all', '--dry-run',
        '--keystore', KS, '--rpc', RPC], 180000)
      const rows = out.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => {
        try { return JSON.parse(l) } catch { return null }
      }).filter(Boolean)
      if (!rows.length) return '<b>Channels</b>\nno open channel (or the RPC did not answer)'
      const lines = rows.slice(0, 10).map((r) => {
        const when = r.blocksLeft === undefined ? (r.code || '')
          : (r.blocksLeft >= 0 ? `due in ${r.blocksLeft} blocks` : 'DUE now')
        return `${String(r.channel).slice(0, 10)}… ${r.state} ${r.escrowFlop ?? '?'} FLOP · ${when}`
      })
      return `<b>Open channels</b> (${rows.length})\n<pre>${esc(lines.join('\n'))}</pre>`
    }
    case 'calc':
      return calculator()
    case 'net':
    case 'boxes':
      return netView()
    case 'status':
      return `${await dashboard()}\n\n<b>Faucet detail</b>\n${await faucetInfo()}`
    case 'home':
    default:
      return dashboard()
  }
}

async function netView() {
  let tp = {}
  try { tp = JSON.parse(readFileSync(join(STATE, 'state', 'txpool.json'), 'utf8')) } catch {}
  const pend = Number(tp.pending ?? -1)
  const cap = Number(tp.cap || 8192)
  const pct = pend >= 0 ? Math.round((pend / cap) * 100) : -1
  const label = pend < 0 ? '—' : pend >= 7000 ? '🔴 FULL' : pend >= 4000 ? '🟠 BUSY' : '🟢 CLEAR'
  const bars = pend >= 0 ? Math.round(pct / 10) : 0
  const bar = '█'.repeat(bars) + '░'.repeat(10 - bars)
  const secs = Object.entries(tp.sections || {}).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([k, v]) => `${k}: ${v}`).join(' · ')
  const age = tp.t ? Math.round((Date.now() - tp.t) / 1000) : null
  let rateLine = ''
  try {
    const rows = readFileSync(join(STATE, 'logs', 'rate.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const b = rows[rows.length - 1]
    const a = rows.find((r) => r.t >= b.t - 3600) || rows[0]
    const h = Math.max(0.05, (b.t - a.t) / 3600)
    const dv = b.total_v - a.total_v
    rateLine = `📈 Last hour: <b>${dv.toFixed(1)}</b> v · ${b.total_settled - a.total_settled} settled · <b>${(dv / h).toFixed(1)} v/h</b>`
  } catch {}
  return `<b>🌐 Network</b> · 🕒 ${wibMs(Date.now())}\n\n` +
    `<b>📦 TX pool</b>  ${label}\n` +
    (pend >= 0 ? `<code>${bar}</code> ${pend}/${cap} (${pct}%)\n` : '') +
    (tp.block ? `⛓ block <b>${tp.block}</b> · fee mult <b>${tp.mult}x</b>\n` : '') +
    (secs ? `<i>${esc(secs)}</i>\n` : '') +
    (age !== null ? `<i>updated ${age}s ago</i>\n` : '') +
    `\n${rateLine}`
}

const POOL_ALERT_FILE = join(STATE, 'tg', 'pool_alert.json')
let _poolState = null
try { _poolState = JSON.parse(readFileSync(POOL_ALERT_FILE, 'utf8')).state } catch {}
async function poolAlertTick() {
  let tp
  try { tp = JSON.parse(readFileSync(join(STATE, 'state', 'txpool.json'), 'utf8')) } catch { return }
  const pend = Number(tp.pending ?? -1)
  if (pend < 0) return
  const st = pend >= 7000 ? 'full' : pend < 3000 ? 'clear' : 'busy'
  if (st !== _poolState) {
    let _sent = null
    if (st === 'full') _sent = await api('sendMessage', { chat_id: owner, text: `🔴 <b>TX POOL FULL</b> — ${pend}/${tp.cap || 8192} pending. New opens will be dropped (1016).`, parse_mode: 'HTML', disable_web_page_preview: true })
    else if (st === 'clear' && _poolState === 'full') _sent = await api('sendMessage', { chat_id: owner, text: `🟢 <b>TX POOL CLEAR</b> — ${pend}/${tp.cap || 8192} pending. Opens can go through again.`, parse_mode: 'HTML', disable_web_page_preview: true })
    const _mid = _sent && _sent.result && _sent.result.message_id
    if (_mid) setTimeout(() => { api('deleteMessage', { chat_id: owner, message_id: _mid }).catch(() => {}) }, 60 * 1000)  // auto-delete after 1 minute
    _poolState = st
    try { writeFileSync(POOL_ALERT_FILE, JSON.stringify({ state: st, t: Date.now() })) } catch {}
  }
}
setInterval(poolAlertTick, 60000)

async function sendHome(chatId, editId) {
  const text = await remoteView(ALL_IDX, 'home')
  if (editId) {
    const r = await api('editMessageText', { chat_id: chatId, message_id: editId, text, parse_mode: 'HTML', reply_markup: KEYBOARD(ALL_IDX), disable_web_page_preview: true })
    if (r.ok || /not modified/i.test(String(r.description || ''))) return
  }
  await api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: KEYBOARD(ALL_IDX), disable_web_page_preview: true })
}

const readOffset = () => { try { return Number(readFileSync(OFFSET_FILE, 'utf8').trim()) || 0 } catch { return 0 } }
const saveOffset = (n) => { try { writeFileSync(OFFSET_FILE, String(n)) } catch {} }

// `node botd.mjs --print <view>` renders a page to stdout and exits: the only way to check a card
// without poking the bot, and what CI and a human both use before shipping a layout change.
if (process.argv.includes('--print')) {
  const which = process.argv[process.argv.indexOf('--print') + 1] || 'home'
  const raw = which === 'top' ? await leaderboard() : which.startsWith('all') ? await remoteView(ALL_IDX, which.split(':')[1] || 'home') : await view(which)
  console.log(String(raw).replace(/<[^>]+>/g, ''))
  process.exit(0)
}

let offset = readOffset()
let stopping = false
process.on('SIGTERM', () => { stopping = true })
process.on('SIGINT', () => { stopping = true })

while (!stopping) {
  let res
  try {
    res = await (await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=45&offset=${offset}&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D`,
      { signal: AbortSignal.timeout(60000) })).json()
  } catch { await new Promise((r) => setTimeout(r, 3000)); continue }
  if (!res.ok) { await new Promise((r) => setTimeout(r, 5000)); continue }

  for (const u of res.result || []) {
    offset = u.update_id + 1
    saveOffset(offset)

    const chatId = String(u.message?.chat?.id || u.callback_query?.message?.chat?.id || '')
    if (chatId !== owner) continue          // never answer a stranger, even with a valid token

    if (u.callback_query) {
      const cq = u.callback_query
      const parts = String(cq.data || '').split(':')
      const action = parts[1] || 'home'
      const idx = ALL_IDX   // no wallet selection: always ALL
      const page = Math.max(0, Number(parts[3] || 0) || 0)
      await api('answerCallbackQuery', { callback_query_id: cq.id, text: 'reading the chain…' })
      const text = await remoteView(idx, action, page)
      const r = await api('editMessageText', {
        chat_id: chatId, message_id: cq.message.message_id, text, parse_mode: 'HTML',
        reply_markup: kbFor(action, idx, page), disable_web_page_preview: true,
      })
      // "message is not modified" means the card already says exactly this: answer it as a no-op
      // rather than posting a duplicate message into the chat
      if (!r.ok && !/not modified/i.test(String(r.description || ''))) {
        console.log(`${new Date().toISOString().slice(11, 19)} edit failed: ${r.description} — sending new card`)
        await api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: kbFor(action, idx, page), disable_web_page_preview: true })
      }
      continue
    }

    const text = String(u.message?.text || '')
    if (text.startsWith('/start') || text.startsWith('/menu') || text.startsWith('/status')) {
      await sendHome(chatId)
    }
  }
}
