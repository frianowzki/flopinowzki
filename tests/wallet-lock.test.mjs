import { acquireWalletFlock } from '../wallet_lock.mjs'
import { spawn } from 'node:child_process'
let fail = 0
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' | ' + m); if (!c) fail++ }
const addr = '5TestWalletLock' + Date.now()

const a = await acquireWalletFlock(addr)
ok(!!a, 'first acquire wins')
const b = await acquireWalletFlock(addr)
ok(b === null, 'second concurrent acquire is refused (kernel flock)')
a.release()
await new Promise(r => setTimeout(r, 300))
const c = await acquireWalletFlock(addr)
ok(!!c, 'acquire succeeds after release')
c.release()

// crash recovery: a SIGKILLed holder must not leave a stale lock
const addr2 = addr + 'b'
const child = spawn(process.execPath, ['-e', `
  import('./wallet_lock.mjs').then(async m => {
    const h = await m.acquireWalletFlock(${JSON.stringify(addr2)})
    console.log(h ? 'HELD' : 'NOHELD'); setInterval(() => {}, 1000)
  })`], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise(r => child.stdout.on('data', d => { if (String(d).includes('HELD')) r() }))
const during = await acquireWalletFlock(addr2)
ok(during === null, 'child holder blocks parent')
child.kill('SIGKILL')
await new Promise(r => setTimeout(r, 500))
const after = await acquireWalletFlock(addr2)
ok(!!after, 'lock is free immediately after the holder is SIGKILLed (no stale lock)')
after && after.release()
process.exit(fail ? 1 : 0)
