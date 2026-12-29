#!/usr/bin/env node
// nonce_guard.mjs — every 120s: if our wallet has a pending tx stuck (same nonce still pending),
// flush it with a tipped self-transfer to advance the nonce (max 1 flush / 15 min).
import { readFileSync, readdirSync, appendFileSync, existsSync, statSync } from 'node:fs'
import { join as pjoin } from 'node:path'
import { ApiPromise } from '@polkadot/api'
import { HttpProvider } from '@polkadot/rpc-provider'
import { Keyring } from '@polkadot/keyring'
import { cryptoWaitReady } from '@polkadot/util-crypto'

const RPC = 'https://testnet.flop.network'
const FLOP_STATE = process.env.FLOP_STATE || '/data/workspace/flop'
const LOG = process.env.FLOP_NONCE_GUARD_LOG || pjoin(FLOP_STATE, 'logs', 'nonce-guard.log')
const log = (m) => { try { appendFileSync(LOG, new Date().toISOString().replace('T', ' ').slice(0, 19) + ' ' + m + '\n') } catch {} ; console.log(m) }

function findKeystore() {
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue
      let cl
      try { cl = readFileSync(`/proc/${pid}/cmdline`, 'utf8') } catch { continue }
      if (!cl.includes('shoot_mix567.py')) continue
      const a = cl.split('\0')
      const i = a.indexOf('--keystore'), j = a.indexOf('--password-file')
      if (i > 0 && j > 0 && a[i + 1] && a[j + 1]) return { ks: a[i + 1], pw: a[j + 1] }
    }
  } catch {}
  // fallbacks
  for (const [ks, pw] of [[pjoin(FLOP_STATE, 'wallet.json'), pjoin(FLOP_STATE, '.keypass')],
                          [pjoin(FLOP_STATE, 'wallet-main.json'), pjoin(FLOP_STATE, '.keypass-main')]]) {
    try { readFileSync(ks); return { ks, pw } } catch {}
  }
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  await cryptoWaitReady()
  let lastFlush = 0
  let streak = 0
  for (;;) {
    try {
      const f = findKeystore()
      if (!f) { log('no keystore found'); await sleep(120000); continue }
      const pw = readFileSync(f.pw, 'utf8').trim()
      const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 })
      const account = keyring.addFromJson(JSON.parse(readFileSync(f.ks, 'utf8')))
      account.decodePkcs8(pw)
      const api = await ApiPromise.create({ provider: new HttpProvider(RPC), noInitWarn: true })
      try {
        // H-7: a leftover marker must not block flush forever — ignore it once it is older than 10 min
        { const _mk = '/tmp/flop-openlock-' + account.address
          let _held = false
          try { const st = statSync(_mk); _held = Date.now() - st.mtimeMs < 600000 } catch {}
          if (_held) { log('open lock held by a session -> skip flush'); await sleep(120000); continue } }
      const nonce = (await api.query.system.account(account.address)).nonce.toNumber()
        const pend = await api.rpc.author.pendingExtrinsics()
        const mineAll = pend.filter((t) => t.isSigned && t.signer.toString() === account.address)
        const mine = mineAll.filter((t) => t.nonce.toNumber() === nonce)
        // C6: a pending tx ABOVE the chain nonce (gap) is invisible to the check below — report it
        let nextIdx = nonce
        try { nextIdx = Number((await api.rpc.system.accountNextIndex(account.address)).toString()) } catch {}
        if (mine.length === 0 && (nextIdx > nonce + 1 || mineAll.length > 0)) {
          log(`nonce GAP: chain=${nonce} next=${nextIdx} pending=${mineAll.length} — report only (no flush)`)
          streak = 0
          await sleep(120000)
          continue
        }
        if (mine.length === 0) { streak = 0; }
        else {
          streak++
          log(`${account.address.slice(0, 8)} pending at nonce ${nonce} (${mine[0].method.section}.${mine[0].method.method}) streak=${streak}`)
          const isOpen = mine.some((t) => String(t.method.section) === 'computeChannel' && /^openChannel/.test(String(t.method.method)))
          // H-7: allowlist — only replace a pending tx whose method is safe to replace (a stuck
          // timeout/batchTimeout/finalize). openChannel and everything else is left to land/expire.
          const replaceable = mine.every((t) => String(t.method.section) === 'computeChannel' && /^(batchTimeout|timeout|finalize|reclaim)/.test(String(t.method.method)))
          if (isOpen) { log(`skip flush: pending tx at nonce ${nonce} is ${mine[0].method.method} — let it land/expire`); }
          else if (!replaceable) { log(`skip flush: pending tx at nonce ${nonce} is ${mine[0].method.section}.${mine[0].method.method} — outside allowlist`); }
          else if (streak >= 2 && Date.now() - lastFlush > 8 * 60000 && process.env.NONCE_GUARD_FLUSH !== '1') {
            log(`flush DISABLED (report-only) — set NONCE_GUARD_FLUSH=1 to let the guard replace pending non-open txs`)
          }
          else if (streak >= 2 && Date.now() - lastFlush > 8 * 60000) {
            const tx = api.tx.balances.transferKeepAlive(account.address, 1000000)
            const info = await tx.paymentInfo(account.address)
            const mult = streak >= 4 ? 50n : 10n
            const t0 = BigInt(info.partialFee.toString()) * mult
            const cap = 150000000000000000n
            const tip = t0 > cap ? cap : t0
            log(`flushing nonce ${nonce} with tip ${tip} (x${mult})`)
            // Do not try to replace a pending tx whose priority is already saturated, and do not use era 0.
            const headTip = BigInt(mine[0].tip.toString())
            if (headTip >= tip || headTip >= 150000000000000000n) {
              log(`skip flush: pending tx at nonce ${nonce} tip ${headTip} >= our tip ${tip} — cannot replace`)
              await sleep(120000)
              continue
            }
            await tx.signAndSend(account, { nonce, tip, era: 64 }, () => {})
            log(`flush submitted ${tx.hash.toHex()} — nonce should advance`)
            lastFlush = Date.now(); streak = 0
            await sleep(30000)
          }
        }
      } finally { try { await api.disconnect() } catch {} }
    } catch (e) { log('err ' + String(e?.message || e).slice(0, 120)) }
    await sleep(120000)
  }
}
main()
