// flop_farmOS — autonomous FLOP Testnet wallet automation
// Author & maintainer: @frianowzki
// watch.mjs — the real-time side: a small loop that notices a mint or a faucet grant the moment it
// lands, instead of waiting for the hourly card.
//
// Two signals are cheap enough to poll every 20 seconds: the voucher total (one query against the
// assets pallet) and the last line of the claim log. The wallet balance is only read when one of
// them fires, because a fresh balance read is the expensive call and it is exactly what a spent
// session drags out into tens of seconds.
//
// Nothing is announced twice: the last values seen are kept in state/tg/seen.json, so a restart
// resumes from what the operator was already told.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, renameSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = process.env.FLOP_STATE || HERE
const DIR = process.env.FLOP_DIR || HERE
const CFG = process.env.FLOP_CONFIG || 'config.json'
// the keystore follows the config unless one is named explicitly
const KS = process.env.FLOP_KEYSTORE || (() => {
  try {
    const w = JSON.parse(readFileSync(join(DIR, CFG), 'utf8')).wallets?.[0] || {}
    return w.keystore ? resolve(DIR, w.keystore) : join(DIR, 'wallets', 'my-wallet.json')
  } catch { return join(DIR, 'wallets', 'my-wallet.json') }
})()
// every wallet writes its own <name>-claim.log; the freshest one is the log this box is using
const LOG = process.env.FLOP_CLAIM_LOG || (() => {
  try {
    // claim.mjs writes <keystore folder>/logs/<name>-claim.log, which is not STATE/logs when the
    // keystore lives outside the repo: look there too
    const dirs = [join(STATE, 'logs'), join(dirname(KS), 'logs')]
    const files = dirs.flatMap((dir) => { try { return readdirSync(dir).filter((x) => x.endsWith('-claim.log')).map((x) => join(dir, x)) } catch { return [] } })
    if (!files.length) return join(STATE, 'logs', 'claim.log')
    return files.map((f) => [f, statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1])[0][0]
  } catch { return join(STATE, 'logs', 'claim.log') }
})()
const SEEN = join(STATE, 'tg', 'seen.json')
// every pushed alert is deleted after this many seconds (default 15m) so the chat stays clean
if (!process.env.FLOP_ALERT_TTL_S) process.env.FLOP_ALERT_TTL_S = '900'
const TG_TOKEN = (() => { try { return readFileSync(join(STATE, 'tg', 'token'), 'utf8').trim() } catch { return '' } })()
const DELETE_Q = join(STATE, 'tg', 'autodelete.json')
const TICK_MS = Number(process.env.FLOP_WATCH_SECONDS || 20) * 1000
const LABEL = (process.env.FLOP_LABEL || 'FLOP farm').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
const WIB_MS = 7 * 3600 * 1000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const wib = (d = new Date()) => {
  const t = new Date(d.getTime() + WIB_MS)
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())} WIB`
}

const read = (p, fb = '') => { try { return readFileSync(p, 'utf8') } catch { return fb } }
const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`)

const run = (args, ms) => new Promise((resolve) => {
  execFile('node', args, { cwd: DIR, timeout: ms, maxBuffer: 2 * 1024 * 1024, env: process.env },
    (err, stdout) => resolve(err ? '' : String(stdout).trim()))
})

// shell scripts need bash: handing balcached.sh to node is a SyntaxError, which is why the balance
// fallback never worked
const sh = (args, ms) => new Promise((resolve) => {
  execFile('bash', args, { cwd: DIR, timeout: ms, maxBuffer: 2 * 1024 * 1024, env: process.env },
    (err, stdout) => resolve(err ? '' : String(stdout).trim()))
})

const num = (s) => { const n = Number(String(s).match(/-?\d+(\.\d+)?/)?.[0]); return Number.isFinite(n) ? n : null }

async function vouchers() {
  return num((await run([join(DIR, 'vouchers.mjs'), '--config', CFG, '--total'], 40000)).split('\n').pop())
}

async function balance() {
  // bal.mjs reads the address straight out of the keystore, so no password is needed here, and it
  // is the shortest path to the number; the cached wrapper is the fallback when it misbehaves
  const direct = num((await run([join(DIR, 'bal.mjs'), KS], 60000)).split('\n').pop())
  if (direct !== null) return direct
  return num((await sh([join(DIR, 'balcached.sh'), '--fresh', KS], 120000)).split('\n').pop())
}

const activeSession = () => new Promise((resolve) => {
  execFile('bash', ['-c', 'pgrep -f "[s]ession(_offer)?\.mjs|[s]pend.mjs" >/dev/null && echo 1 || echo 0'],
    { timeout: 5000 }, (e, out) => resolve(String(out).trim() === '1'))
})

const notify = (text) => new Promise((resolve) => {
  execFile('node', [join(DIR, 'notify.mjs'), '--html', text], { timeout: 25000 }, (e, out, err) => {
    if (e) { log(`notify failed: ${String(err || e.message).slice(0, 120)}`); return resolve(false) }
    resolve(true)
  })
})
const fx = (n) => Number(n).toFixed(2)

let seen = { voucher: null, lastLine: '', claimOffset: 0, balance: null }
try { if (existsSync(SEEN)) seen = { ...seen, ...JSON.parse(readFileSync(SEEN, 'utf8')) } } catch {}
// write then rename: a half-written seen.json would replay or swallow an event after a restart
const save = () => {
  try {
    writeFileSync(SEEN + '.tmp', JSON.stringify(seen))
    renameSync(SEEN + '.tmp', SEEN)
  } catch {}
}

// first run only records the current state: do not announce the past as if it just happened
if (seen.voucher === null) {
  seen.voucher = await vouchers()
  seen.lastLine = read(LOG).trim().split('\n').pop() || ''
  seen.balance = await balance()
  save()
  log(`baseline: vouchers ${seen.voucher}, balance ${seen.balance}`)
}

async function sweepDeletes() {
  if (!TG_TOKEN) return
  let q
  try { q = JSON.parse(readFileSync(DELETE_Q, 'utf8')) } catch { return }
  if (!Array.isArray(q) || !q.length) return
  const now = Math.floor(Date.now() / 1000)
  const rest = []
  for (const m of q) {
    if (!m || !m.message_id) continue
    if (Number(m.delete_at) > now) { rest.push(m); continue }
    let gone = false
    try {
      const rr = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/deleteMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: m.chat_id, message_id: m.message_id }),
        signal: AbortSignal.timeout(15000),
      }).then((x) => x.json())
      gone = rr && rr.ok === true
      if (!gone) {
        const d = String(rr && rr.description || '')
        if (/not found|can't be deleted|can't delete/i.test(d)) gone = true
        else log(`autodelete ${m.message_id}: ${d.slice(0, 60)}`)
      }
    } catch {}
    // keep the entry when the delete failed for a transient reason: retry next tick
    if (!gone) rest.push(m)
  }
  if (rest.length !== q.length) {
    try { writeFileSync(DELETE_Q + '.tmp', JSON.stringify(rest)); renameSync(DELETE_Q + '.tmp', DELETE_Q) } catch {}
  }
}

let tick = 0
for (;;) {
  tick++
  try {
    await sweepDeletes()
    // 1. a mint: the settlement the operator actually cares about
    const vou = await vouchers()
    if (vou !== null && seen.voucher !== null && vou > seen.voucher + 0.0001) {
      const gain = vou - seen.voucher
      const bal = await balance()
      if (bal !== null) seen.balance = bal
      const _ok = await notify(`<b>${LABEL}</b>\n✅ <b>Escrow settled</b>\n+${fx(gain)} vouchers → <b>${fx(vou)}</b>\nbalance ${bal === null ? '?' : fx(bal)} FLOP\n🕒 ${wib()}`)
      log(`settle +${fx(gain)} -> ${fx(vou)}`)
      if (_ok) { seen.voucher = vou; save() }
      else { log('settle alert not delivered; retry next tick') }
    } else if (vou !== null && vou !== seen.voucher) {
      // persist even when nothing is announced, so a restart does not replay an old mint
      seen.voucher = vou
      save()
    }

    // 2. a faucet grant: scan every NEW complete line of the claim log for "GRANT ok"
    //    (more lines land between ticks, so checking only the last line can miss a grant)
    const cl = read(LOG)
    let off = Number(seen.claimOffset || 0)
    if (cl.length < off) off = 0                      // log rotated/truncated
    const fresh = cl.slice(off)
    const nl = fresh.lastIndexOf('\n')
    if (nl >= 0) {
      const newLines = fresh.slice(0, nl).split('\n')
      let advanced = off + nl + 1
      let allOk = true
      for (const line of newLines) {
        if (!line.includes('GRANT ok')) continue
        const tx = (line.match(/tx=(0x[0-9a-f]+)/) || [])[1] || ''
        const bal = await balance()
        const today = new Date().toISOString().slice(0, 10)
        const count = cl.split('\n').filter((l) => l.startsWith(today) && l.includes('GRANT ok')).length
        const ok = await notify(`<b>${LABEL}</b>\n💰 <b>Faucet grant #${count}</b>\nbalance <b>${bal === null ? '?' : fx(bal)}</b> FLOP\ntx <code>${tx.slice(0, 14)}…</code>\n🕒 ${wib()}`)
        if (!ok) { log('grant alert not delivered; will retry'); allOk = false; break }
        if (bal !== null) seen.balance = bal
        log(`grant #${count} ${tx.slice(0, 12)}`)
      }
      if (allOk) { seen.claimOffset = advanced; save() }
    }

    // 3. an escrow coming back without a mint (the session timed out and the channel refunded).
    //    Checked slowly, and only while nothing is spending, so a running session's own balance
    //    swings are never mistaken for a refund.
    if (tick % 15 === 0 && !(await activeSession())) {
      const bal = await balance()
      if (bal !== null && seen.balance !== null && bal > seen.balance + 3) {
        const back = bal - seen.balance
        if (await notify(`<b>${LABEL}</b>\n↩️ <b>Escrow returned</b>\n+${fx(back)} FLOP → balance <b>${fx(bal)}</b>\n🕒 ${wib()}`)) {
          log(`escrow back +${fx(back)}`)
          seen.balance = bal; save()
        } else { log('escrow-back alert not delivered; retry next tick') }
      }
      if (bal !== null) { seen.balance = bal; save() }
    }
  } catch (e) {
    log(`tick error: ${String(e.message).slice(0, 100)}`)
  }
  try { await sweepDeletes() } catch {}
  await new Promise((r) => setTimeout(r, TICK_MS))
}
