// wallet_lock.mjs — kernel-level (flock(2)) per-wallet open lock.
//
// The old lock was a directory created with mkdir(): correct on first acquisition, but a dead
// owner left a directory that had to be reaped by hand (TOCTOU-prone). flock(2) is owned by
// the kernel: it disappears the instant the holder dies, so there is nothing to take over.
//
// No native addon needed: util-linux `flock` runs a tiny `cat` that keeps the lock for as long
// as we keep its stdin open. release() closes stdin -> cat exits -> the kernel drops the lock.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

export function acquireWalletFlock(address, timeoutMs = 3000) {
  const path = `/tmp/flop-openlock-${address}.flock`
  return new Promise((resolve) => {
    let cp
    try {
      cp = spawn('flock', ['-n', '-x', path, '-c', 'echo READY; cat >/dev/null'], {
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      resolve(null)
      return
    }
    let buf = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v) } }
    const t = setTimeout(() => { try { cp.kill('SIGKILL') } catch {} ; finish(null) }, timeoutMs)
    let released = false
    let exited = false
    cp.on('error', (e) => {
      // F-05/H-1: missing util-linux flock is a setup error, not a busy lock — callers must be
      // able to tell the two apart or every session reports "another session holds the lock".
      if (e && e.code === 'ENOENT') {
        console.error('flock not found — install util-linux (this lock helper is Linux-only)')
        finish({ unavailable: true, path, isAlive: () => false, release: () => {} })
        return
      }
      finish(null)
    })
    cp.on('exit', () => { exited = true })
    cp.stdout.on('data', (d) => {
      buf += d.toString()
      if (buf.includes('READY')) {
        try { writeFileSync(path + '.pid', String(process.pid)) } catch {}
        finish({
          path,
          // C-4: the kernel lock lives exactly as long as this helper process. If it dies (OOM,
          // kill), we no longer hold the lock — callers must be able to tell.
          isAlive: () => !released && !exited && cp.exitCode === null,
          release: () => {
            if (released) return
            released = true
            try { cp.stdin.end() } catch {}
            try { cp.kill('SIGTERM') } catch {}
          },
        })
      }
    })
    cp.on('error', () => finish(null))
    cp.on('exit', () => finish(null))
  })
}
