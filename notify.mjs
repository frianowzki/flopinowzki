// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// notify.mjs — push one message to the owner's own Telegram bot.
//
// The token and the chat id are read from files, never from arguments or environment: a token on
// a command line ends up in `ps` and in shell history. Nothing here prints the token, and if the
// files are missing the script exits quietly so an unconfigured machine still runs the farm.
//
//   node notify.mjs "text"        plain text (HTML escaping applied)
//   node notify.mjs --html "<b>bold</b>"   already-valid HTML
//   node notify.mjs --html --buttons "..."  HTML plus the inline keyboard
import { readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const TOKEN_FILE = process.env.FLOP_BOT_TOKEN_FILE || join(STATE, 'tg', 'token')
const CHAT_FILE = process.env.FLOP_BOT_CHAT_FILE || join(STATE, 'tg', 'chat')

const read = (p) => {
  try { return existsSync(p) ? readFileSync(p, 'utf8').trim() : '' } catch { return '' }
}
const token = read(TOKEN_FILE)
const chat = read(CHAT_FILE)
if (!token || !chat) process.exit(0)      // not configured yet: stay silent, never break a run

const args = process.argv.slice(2)
const html = args.includes('--html')
// --buttons puts the same inline keyboard the interactive card uses under a pushed message, so an
// hourly card is as tappable as the one /menu sends
const buttons = args.includes('--buttons')
const text = args.filter((a) => a !== '--html' && a !== '--buttons').join(' ')
if (!text.trim()) process.exit(0)

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const WAKE_URL = process.env.FLOP_WAKE_URL || ''
// A pushed card belongs to one box: every button it carries must keep pointing at that box, or a
// tap on a satellite's card would answer with the main wallet's numbers.
const IDX = Math.max(0, Number(process.env.FLOP_BOX_INDEX || 0) || 0)
const BOXES = (() => {
  try {
    return JSON.parse(readFileSync(join(STATE, 'boxes.json'), 'utf8'))
  } catch {
    return [{ name: 'main' }]
  }
})()
const shortName = (n) => String(n).replace(/\(.*\)/, '').trim().slice(0, 12)
const selector = BOXES.map((b, i) => [{ text: `${i === IDX ? '• ' : ''}${shortName(b.name)}`, callback_data: `a:home:${i}` }])
const KEYBOARD = {
  inline_keyboard: [
    ...selector,
    [{ text: '💰 Balance', callback_data: `a:bal:${IDX}` }, { text: '🎟 Vouchers', callback_data: `a:vou:${IDX}` }],
    [{ text: '🚰 Faucet', callback_data: `a:faucet:${IDX}` }, { text: '⛏ Miners', callback_data: `a:miners:${IDX}` }],
    [{ text: '✅ Settled', callback_data: `a:settled:${IDX}` }, { text: '⏳ Expired', callback_data: `a:expired:${IDX}` }],
    [{ text: '📊 Full status', callback_data: `a:status:${IDX}` }, { text: '🖥 Boxes', callback_data: `a:boxes:${IDX}` }],
    [{ text: '🧮 Tokens', callback_data: `a:calc:${IDX}` }, { text: '🔁 Refresh', callback_data: `a:home:${IDX}` }],
    ...(WAKE_URL ? [[{ text: '⚡ Wake all boxes', url: WAKE_URL }]] : []),
  ],
}

const body = {
  chat_id: chat,
  text: html ? text : escape(text),
  parse_mode: 'HTML',
  disable_web_page_preview: true,
  disable_notification: true,
  ...(buttons ? { reply_markup: KEYBOARD } : {}),
}

try {
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    // the reason is useful, the token is not: log the status and the API's own description only
    console.error(`notify: ${r.status} ${j.description || ''}`.trim())
    process.exit(1)
  }
  // FLOP_ALERT_TTL_S > 0: the alert is queued for deletion, so the chat does not fill up
  const ttl = Number(process.env.FLOP_ALERT_TTL_S || 0)
  const mid = j?.result?.message_id
  if (ttl > 0 && mid) {
    try {
      const qf = join(STATE, 'tg', 'autodelete.json')
      let q = []
      try { q = JSON.parse(readFileSync(qf, 'utf8')) } catch {}
      if (!Array.isArray(q)) q = []
      q.push({ chat_id: chat, message_id: mid, delete_at: Math.floor(Date.now() / 1000) + ttl })
      writeFileSync(qf + '.tmp', JSON.stringify(q))
      renameSync(qf + '.tmp', qf)
    } catch {}
  }
} catch (e) {
  console.error(`notify: ${String(e.message).slice(0, 120)}`)
  process.exit(1)
}
