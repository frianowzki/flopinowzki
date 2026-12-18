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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const DIR = process.env.FLOP_DIR || HERE
const CFG = process.env.FLOP_CONFIG || 'config.json'
// the keystore follows the config unless one is named: no machine's filename belongs in the code
const KS = process.env.FLOP_KEYSTORE || (() => {
  try {
    const w = JSON.parse(readFileSync(join(DIR, CFG), 'utf8')).wallets?.[0] || {}
    return w.keystore ? join(DIR, w.keystore) : join(DIR, 'wallets', 'my-wallet.json')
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
    const dir = join(STATE, 'logs')
    const files = readdirSync(dir).filter((f) => f.endsWith('-claim.log')).map((f) => join(dir, f))
    if (!files.length) return join(dir, 'claim.log')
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

const api = (method, body) => fetch(`https://api.telegram.org/bot${token}/${method}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(60000),
}).then((r) => r.json()).catch((e) => ({ ok: false, description: String(e.message) }))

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

const shortName = (name) => String(name).replace(/\(.*\)/, '').trim().slice(0, 12)
const ALL_IDX = BOXES.length   // pseudo-box: every wallet summed into one card

const selector = (idx) => [
  ...BOXES.map((b, i) => [{
    text: `${i === idx ? '• ' : ''}${shortName(b.name)}`,
    callback_data: `a:home:${i}`,
  }]),
  [{ text: `${idx === ALL_IDX ? '• ' : ''}🌐 ALL (${BOXES.length} wallets)`, callback_data: `a:home:${ALL_IDX}` }],
]

const KEYBOARD = (idx = 0) => ({
  inline_keyboard: [
    ...selector(idx),
    [{ text: '💰 Balance', callback_data: `a:bal:${idx}` }, { text: '🎟 Vouchers', callback_data: `a:vou:${idx}` }],
    [{ text: '✅ Settled', callback_data: `a:settled:${idx}` }, { text: '🔄 Active', callback_data: `a:active:${idx}` }],
    [{ text: '⏳ Expired', callback_data: `a:expired:${idx}` }, { text: '⛏ Miners', callback_data: `a:miners:${idx}` }],
    [{ text: '📊 Full status', callback_data: `a:status:${idx}` }, { text: '🖥 Boxes', callback_data: `a:boxes:${idx}` }],
    [{ text: '🧮 Tokens', callback_data: `a:calc:${idx}` }, { text: '🚰 Faucet', callback_data: `a:faucet:${idx}` }],
    [{ text: '🔁 Refresh', callback_data: `a:home:${idx}` }],
    ...(WAKE_URL ? [[{ text: '⚡ Wake / status page', url: WAKE_URL }]] : []),
  ],
})

// A detail page is the same message, redrawn: the selector stays on top so switching wallet is one
// tap from anywhere, and the way back is one row below.
const detailBar = (action, idx, page = 0) => {
  const rows = [...selector(idx)]
  if (['settled', 'active', 'expired'].includes(action)) {
    rows.push([
      { text: '⏪ Prev', callback_data: `a:settled:${idx}:${Math.max(0, page - 1)}` },
      { text: `📄 ${page + 1}`, callback_data: `a:settled:${idx}:${page}` },
      { text: 'Next ⏩', callback_data: `a:settled:${idx}:${page + 1}` },
    ])
  }
  rows.push([{ text: '⬅️ Back to dashboard', callback_data: `a:home:${idx}` }])
  rows.push([{ text: '🔁 Refresh', callback_data: ['settled', 'active', 'expired'].includes(action) ? `a:${action}:${idx}:${page}` : `a:${action}:${idx}` }])
  return { inline_keyboard: rows }
}
const kbFor = (action, idx, page = 0) => (['home', 'status', 'boxes', 'calc'].includes(action) ? KEYBOARD(idx) : detailBar(action, idx, page))

// ask the selected box for the page; fall back to this machine's own renderer for the main box
async function remoteView(idx, action, page = 0) {
  // these two read every box at once, so proxying them to one box would answer with that box's home
  if (action === 'boxes' || action === 'calc') return view(action)
  if (idx === ALL_IDX) return allView(action, page)

  const box = BOXES[idx] || BOXES[0]
  try {
    const base = String(box.url).replace(/\/$/, '')
    const token = box.token ? `&t=${encodeURIComponent(box.token)}` : ''
    const act = ['settled', 'active', 'expired'].includes(action) ? `${action}:${page}` : action
    const url = `${base}/api/view?action=${encodeURIComponent(act)}${token}`
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) })
    const j = await r.json()
    if (j && typeof j.text === 'string' && j.text.trim()) return j.text
  } catch {}
  return idx === 0 ? view(action) : `<b>${esc(box.name)}</b>\nbox did not answer — try Refresh`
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
  // the cached reader comes first: it is instant when another view just read the chain, and the
  // direct read is the fallback rather than the default (a cold read can take a minute on this RPC)
  // last non-empty line: the output ends with a newline, so a plain pop() returns an empty string
  const lastLine = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean).pop() || ''
  let bal = lastLine(await sh([join(DIR, 'balcached.sh'), KS], 90000))
  if (!/^[0-9.]+$/.test(bal)) bal = lastLine(await node([join(DIR, 'bal.mjs'), KS], 120000))
  const vou = (await node([join(DIR, 'vouchers.mjs'), '--config', CFG, '--total'], 60000)).trim()
  const budget = (() => {
    let spent = 0
    try {
      const b = JSON.parse(readFileSync(join(STATE, 'daily-budget.json'), 'utf8'))
      // yesterday's spend is not today's: step.sh resets the file, but a card read before that
      // first tick would otherwise report the previous day as if it were this one
      if (b.date === new Date().toISOString().slice(0, 10)) spent = b.spent || 0
    } catch {}
    // the faucet's own finalized lines are the authority on how many grants landed today
    const today = new Date().toISOString().slice(0, 10)
    let grants = 0
    try {
      grants = readFileSync(claimLog(), 'utf8')
        .split('\n').filter((l) => l.startsWith(today) && l.includes('finalized')).length
    } catch {}
    return { spent, grants }
  })()
  const pending = (await node([join(DIR, 'journal.mjs'), 'list'], 30000)).split('\n').filter((l) => l.trim()).length
  let cool = 0
  try { cool = Object.keys(JSON.parse(readFileSync(join(STATE, 'miner-cooldown.json'), 'utf8'))).length } catch {}
  const last = (() => {
    try {
      const l = readFileSync(claimLog(), 'utf8').trim().split('\n').pop() || ''
      return toWib(l)
    } catch { return '—' }
  })()
  let faucet = 'unreadable'
  try {
    const { f, q } = await limits()
    faucet = `${f.status} · ${q.waiting ?? '?'} waiting`
  } catch {}
  const ok = (v) => (v && /^[0-9.]+$/.test(v) ? v : '?')
  return `<b>${esc(process.env.FLOP_LABEL || 'FLOP farm')}</b>

💰 Balance   : <b>${ok(bal)}</b> FLOP
🎟 Vouchers  : <b>${ok(vou)}</b>
📊 Today     : ${fx(budget.spent)}/500 FLOP spent · ${budget.grants} grants (max 3/24h)
⏳ Orders    : ${pending} pending · ${cool} miners cooling
🚰 Faucet    : ${esc(faucet)}
🕒 Last claim: ${esc(last)}`
}


// Per-box liveness. A paused sandbox answers nothing, and a request that takes seconds means the
// box had to resume first - which is worth showing rather than hiding.
async function boxesView() {
  const rows = await Promise.all(BOXES.map(async (box, i) => {
    const base = String(box.url).replace(/\/$/, '')
    const tok = box.token ? `?t=${encodeURIComponent(box.token)}` : ''
    const started = Date.now()
    const name = shortName(box.name)
    try {
      const [st, box2] = await Promise.all([
        fetch(`${base}/api/status${tok}`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json()),
        fetch(`${base}/api/box${tok}`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json()).catch(() => null),
      ])
      const ms = Date.now() - started
      const up = box2 && box2.uptime_s ? `${Math.floor(box2.uptime_s / 3600)}h${String(Math.floor((box2.uptime_s % 3600) / 60)).padStart(2, '0')}m` : '?'
      const watch = box2?.services?.['flop-watch'] || '?'
      // the main box runs its step from the agent's cron, not a systemd timer: say so
      const timerState = box2?.services?.['flop-step.timer'] || '?'
      const step = timerState === 'active' ? 'timer' : (box2?.step_source || timerState)
      const dot = ms < 3000 ? '🟢' : '🟡'
      const when = ms < 3000 ? 'live' : `woke in ${(ms / 1000).toFixed(1)}s`
      return `${dot} <b>${esc(name)}</b> · ${when}\n   up ${esc(up)} · watch ${esc(watch)} · step ${esc(step)}\n   data ${esc(st?.age_s ?? '?')}s old · ${esc(st?.balance ?? '?')} FLOP`
    } catch {
      return `🔴 <b>${esc(name)}</b> · asleep (no answer)\n   a tap on Wake all wakes it`
    }
  }))
  return `<b>Boxes</b>\n\n${rows.join('\n')}`
}


// Tokens = your vouchers / every voucher in existence x 1.2 billion. The denominator is the asset's
// issuance, read from chain, so the estimate moves as the network mints - no snapshot involved.
const CAMPAIGN_TOKENS = Number(process.env.FLOP_CAMPAIGN_TOKENS || 1_200_000_000)

async function calculator() {
  const parts = await Promise.all(BOXES.map(async (box) => {
    const base = String(box.url).replace(/\/$/, '')
    const tok = box.token ? `?t=${encodeURIComponent(box.token)}` : ''
    try {
      const st = await fetch(`${base}/api/status${tok}`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json())
      return { name: shortName(box.name), vouchers: Number(st?.vouchers || 0) }
    } catch {
      return { name: shortName(box.name), vouchers: 0, down: true }
    }
  }))
  const mine = parts.reduce((a, p2) => a + p2.vouchers, 0)

  const raw = await node([join(DIR, 'supply.mjs'), '--json'], 60000)
  let supply = 0
  try { supply = JSON.parse(raw.trim().split('\n').pop()).supply } catch {}
  if (!supply) return '<b>Tokens</b>\nnetwork supply unreadable right now — try Refresh'

  const rate = CAMPAIGN_TOKENS / supply
  const lines = parts
    .map((p2) => `   ${esc(p2.name)}: ${p2.vouchers.toFixed(2)}${p2.down ? ' (box silent)' : ''}`)
    .join('\n')
  const fmt = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const at = (v) => fmt(v * rate)

  return `<b>Token calculator</b>

<b>Your vouchers</b>
${lines}
   <b>total: ${fmt(mine)}</b>

<b>Network</b>
   vouchers in existence: ${fmt(supply)}
   payout pool: ${fmt(CAMPAIGN_TOKENS)} tokens
   rate: <b>1 voucher = ${rate.toFixed(4)} tokens</b>

<b>If the campaign ended now</b>
   <b>${at(mine)} tokens</b>  (${((mine / supply) * 100).toFixed(4)}% of all vouchers)

<b>Milestones</b>
   +100 vouchers  → ${at(mine + 100)}
   +1,000 vouchers → ${at(mine + 1000)}
   +10,000 vouchers → ${at(mine + 10000)}

<i>Each mint raises the denominator too, so the rate falls slightly as the network grows.</i>`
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
  const base = String(box.url).replace(/\/$/, '')
  const q = box.token ? `${path.includes('?') ? '&' : '?'}t=${encodeURIComponent(box.token)}` : ''
  try {
    const r = await fetch(`${base}${path}${q}`, { signal: AbortSignal.timeout(25000) })
    return await r.json()
  } catch { return null }
}

async function allBoxes() {
  const [sts, sds] = await Promise.all([
    Promise.all(BOXES.map((b) => boxJson(b, '/api/status'))),
    Promise.all(BOXES.map((b) => boxJson(b, '/api/settled'))),
  ])
  return BOXES.map((b, i) => ({ name: shortName(b.name), st: sts[i], sd: sds[i] }))
}

async function allView(action, page = 0) {
  const parts = await allBoxes()
  const online = parts.filter((p) => p.st)
  const sumField = (k) => parts.reduce((a, p) => a + (p.st ? _n(p.st[k]) : 0), 0)
  const sds = parts.map((p) => (p.sd && !p.sd.error ? p.sd : { totals: {}, channels: [] }))
  const t = { count: 0, escrow: 0, gn: 0, voucher: 0 }
  for (const s of sds) for (const k of Object.keys(t)) t[k] += _n(s.totals?.[k])
  const bal = sumField('balance'), vou = sumField('vouchers'), spent = sumField('spent'), grants = sumField('grants')

  if (action === 'settled') {
    const rows = []
    sds.forEach((s, i) => (s.channels || []).forEach((c) => rows.push({ ...c, wallet: parts[i].name })))
    rows.sort((a, b) => _n(b.block) - _n(a.block))
    const per = 3
    const pages = Math.max(1, Math.ceil(rows.length / per))
    const pg = Math.min(Math.max(0, page), pages - 1)
    const head = `<b>✅ Settled — ALL wallets (${parts.length})</b>\n<b>${t.count}</b> channels · escrow <b>${_f2(t.escrow)}</b> FLOP · G_n <b>${t.gn.toLocaleString('en-US')}</b> · voucher <b>${t.voucher.toFixed(4)}</b>\n<i>voucher = min(escrow, G_n × 2e-8)</i>`
    if (!rows.length) return head + '\n\nno settled channel yet'
    const blocks = rows.slice(pg * per, pg * per + per).map((c, i) => {
      const n = pg * per + i + 1
      const turns = c.turns ? `${c.turns} turns` : 'turns ?'
      const kind = `${c.marketKind || '?'} · ${c.cooperative ? 'cooperative' : 'timeout'}`
      return `<b>#${n} · ${wibMs(c.atMs)} · ${esc(c.wallet)}</b>\n` +
        `escrow <b>${_f2(c.escrowFlop)}</b> · ${esc(kind)} · <b>${turns}</b>\n` +
        `model ${esc(c.model || '?')}\n` +
        `G_n <b>${_n(c.gn).toLocaleString('en-US')}</b> → voucher <b>+${_n(c.voucher).toFixed(4)}</b>\n` +
        `miner ${esc(c.minerName || '—')} <code>${esc(c.miner || '?')}</code>`
    })
    return head + '\n\n' + blocks.join('\n\n') + `\n\n<i>page ${pg + 1}/${pages}</i>`
  }

  if (action === 'active') {
    const rows = []
    sds.forEach((s, i) => (s.active || []).forEach((c) => rows.push({ ...c, wallet: parts[i].name })))
    rows.sort((a, b) => _n(a.blocksLeft === undefined ? 9e9 : a.blocksLeft) - _n(b.blocksLeft === undefined ? 9e9 : b.blocksLeft))
    const per = 3
    const pages = Math.max(1, Math.ceil(rows.length / per))
    const pg = Math.min(Math.max(0, page), pages - 1)
    const lock = rows.reduce((a, c) => a + _n(c.escrowFlop), 0)
    const head = `<b>🔄 Active channels — ALL wallets</b>\n⏳ <b>${rows.length}</b> open · 🔒 <b>${_f2(lock)}</b> FLOP locked`
    if (!rows.length) return head + '\n\n<i>no active channel 🎉</i>'
    const blocks = rows.slice(pg * per, pg * per + per).map((c, i) => {
      const n = pg * per + i + 1
      let due
      if (c.status === 'settling') due = '⏱ settling'
      else if (c.blocksLeft === undefined || c.blocksLeft === null) due = '⏳ due ?'
      else if (_n(c.blocksLeft) < 0) due = `⌛ overdue ${-_n(c.blocksLeft)} blocks`
      else due = `⏳ due in ${_n(c.blocksLeft)} blocks`
      return `<b>#${n} · ${esc(c.status)} · ${esc(c.wallet)}</b>\n` +
        `<code>${esc(String(c.channelId || '').slice(0, 14))}…</code>\n` +
        `💸 <b>${_f2(c.escrowFlop)}</b> FLOP · ⛏ ${esc(c.minerName || '—')}\n` +
        `🤖 ${esc(c.model || '?')}\n` +
        `🕒 ${wibMs(c.atMs)} · ${due}`
    })
    return head + '\n\n' + blocks.join('\n\n') + `\n\n<i>📄 page ${pg + 1}/${pages}</i>`
  }

  if (action === 'expired') {
    const rows = []
    sds.forEach((s, i) => (s.expired || []).forEach((c) => rows.push({ ...c, wallet: parts[i].name })))
    rows.sort((a, b) => _n(b.block) - _n(a.block))
    const per = 6
    const pages = Math.max(1, Math.ceil(rows.length / per))
    const pg = Math.min(Math.max(0, page), pages - 1)
    const ref = rows.reduce((a, c) => a + _n(c.refunded || c.escrowFlop), 0)
    const head = `<b>⏳ Expired channels — ALL wallets</b>\n🧾 <b>${rows.length}</b> timed out · ↩️ <b>${_f2(ref)}</b> FLOP refunded`
    if (!rows.length) return head + '\n\n<i>nothing expired 🎉</i>'
    const blocks = rows.slice(pg * per, pg * per + per).map((c, i) => {
      const n = pg * per + i + 1
      return `<b>#${n}</b> · ${esc(c.wallet)} · <code>${esc(String(c.channelId || '').slice(0, 12))}…</code>\n` +
        `    💸 ${_f2(c.escrowFlop)} FLOP · ↩️ ${_f2(c.refunded)} · ⛏ ${esc(c.minerName || '—')} · ${wibMs(c.atMs)}`
    })
    return head + '\n\n' + blocks.join('\n\n') + `\n\n<i>📄 page ${pg + 1}/${pages}</i>`
  }

  if (action === 'vou') {
    const lines = parts.map((p) => `   ${esc(p.name)}: ${p.st ? _n(p.st.vouchers).toFixed(2) : 'down'}`)
    return `<b>🎟 Vouchers — ALL wallets</b>\n\non-chain total <b>${vou.toFixed(2)}</b>\n` +
      `settled calc <b>${t.voucher.toFixed(4)}</b> (min(escrow, G_n×2e-8))\n\n${lines.join('\n')}`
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

  const per = parts.map((p) => {
    const st = p.st || {}
    const sdm = p.sd && !p.sd.error ? p.sd.totals : null
    return `   ${esc(p.name)}: ${p.st ? _f2(st.balance) : '—'} FLOP · ${p.st ? _n(st.vouchers).toFixed(2) : '—'} 🎟 · G_n ${sdm ? _n(sdm.gn).toLocaleString('en-US') : '—'} · ${sdm ? _n(sdm.count) : '—'} settled`
  })
  const fstat = online[0]?.st?.faucet_status || '?'
  const fqueue = online[0]?.st?.faucet_queue ?? '?'
  return `<b>🌐 ALL WALLETS (${online.length}/${parts.length} online)</b>\n\n` +
    `💰 Balance   : <b>${_f2(bal)}</b> FLOP\n` +
    `🎟 Vouchers  : <b>${vou.toFixed(2)}</b>\n` +
    `✅ Settled   : <b>${t.count}</b> · G_n <b>${t.gn.toLocaleString('en-US')}</b>\n` +
    `💸 Escrow    : ${_f2(t.escrow)} FLOP → voucher <b>${t.voucher.toFixed(4)}</b>\n` +
    `📊 Today     : ${_f2(spent)} FLOP spent · ${grants} grants\n` +
    `🚰 Faucet    : ${esc(fstat)} · ${esc(fqueue)} waiting\n\n` +
    `<b>by wallet</b>\n${per.join('\n')}`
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
      const out = await node([join(DIR, 'reclaim_extra.mjs'), '--all', '--dry-run',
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
    case 'boxes':
      return boxesView()
    case 'status':
      return `${await dashboard()}\n\n<b>Faucet detail</b>\n${await faucetInfo()}`
    case 'home':
    default:
      return dashboard()
  }
}

async function sendHome(chatId, editId) {
  const text = await remoteView(0, 'home')
  if (editId) {
    const r = await api('editMessageText', { chat_id: chatId, message_id: editId, text, parse_mode: 'HTML', reply_markup: KEYBOARD(0), disable_web_page_preview: true })
    if (r.ok || /not modified/i.test(String(r.description || ''))) return
  }
  await api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: KEYBOARD(0), disable_web_page_preview: true })
}

const readOffset = () => { try { return Number(readFileSync(OFFSET_FILE, 'utf8').trim()) || 0 } catch { return 0 } }
const saveOffset = (n) => { try { writeFileSync(OFFSET_FILE, String(n)) } catch {} }

// `node botd.mjs --print <view>` renders a page to stdout and exits: the only way to check a card
// without poking the bot, and what CI and a human both use before shipping a layout change.
if (process.argv.includes('--print')) {
  const which = process.argv[process.argv.indexOf('--print') + 1] || 'home'
  console.log((await view(which)).replace(/<[^>]+>/g, ''))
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
      const idx = Math.max(0, Math.min(ALL_IDX, Number(parts[2] || 0) || 0))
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
        console.log(`${new Date().toISOString().slice(11, 19)} edit failed: ${r.description}`)
      }
      continue
    }

    const text = String(u.message?.text || '')
    if (text.startsWith('/start') || text.startsWith('/menu') || text.startsWith('/status')) {
      await sendHome(chatId)
    }
  }
}
