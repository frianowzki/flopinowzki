// secure_fs.mjs — write a secret file atomically with 0600 permissions guaranteed (audit F-01).
//
// writeFileSync(path, data, { mode: 0o600 }) only applies the mode when it CREATES the file.
// A pre-existing temp file (interrupted run, or a hostile/loose file) keeps its old mode and the
// rename carries it to the final path. Here the temp name is unique per process, created with
// O_CREAT|O_EXCL and mode 0600, and fchmod'ed again before the rename.
import { openSync, writeFileSync, fchmodSync, closeSync, renameSync } from 'node:fs'

export function writeSecretAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, text)
    try { fchmodSync(fd, 0o600) } catch {}
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
  return file
}
