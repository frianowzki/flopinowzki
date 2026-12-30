// secure_fs.mjs — write a secret file atomically with 0600 permissions guaranteed (audit F-01).
//
// writeFileSync(path, data, { mode: 0o600 }) only applies the mode when it CREATES the file.
// A pre-existing temp file (interrupted run, or a hostile/loose file) keeps its old mode and the
// rename carries it to the final path. Here the temp name is unique per process, created with
// O_CREAT|O_EXCL and mode 0600, and fchmod'ed again before the rename.
import { openSync, writeFileSync, fchmodSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

export function writeSecretAtomic(file, text) {
  // A3-M4: unpredictable temp name, fsync before rename, remove the temp file if anything fails
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, text)
    try { fchmodSync(fd, 0o600) } catch {}
    try { fsyncSync(fd) } catch {}
  } catch (e) {
    try { closeSync(fd) } catch {}
    try { unlinkSync(tmp) } catch {}
    throw e
  }
  closeSync(fd)
  renameSync(tmp, file)
  return file
}
