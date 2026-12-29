// tests/tips-sync.test.mjs — pure open-tip policy (A-C1/A-H1/A-H3/A-H4/A-M1) via python3 import.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const mod = join(here, '..', '..', 'tips_sync.py')
const py = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('ts', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cases = []
def c(oracle, gp50, cap, mult, prev, want_final, want_want, want_bound):
    f, w, b = m.compute_open_tip(oracle, gp50, cap, mult, prev)
    cases.append((f == want_final and w == want_want and b == want_bound, f, w, b, (want_final, want_want, want_bound)))
c(0.0625, 0.10, 0.25, 1.5, 0, 0.15, 0.15, False)      # floor 1.5x p50 wins
c(0.0625, 0.50, 0.25, 1.5, 0, 0.25, 0.75, True)       # cap binds (hard cap)
c(0.0625, 0.0, 0.25, 1.5, 0, 0.0625, 0.0625, False)   # no p50 -> oracle rec
c(0.0625, 0.10, 9.0, 1.5, 0, 0.15, 0.15, False)        # cap above hard cap clamped by HARD_CAP
c(0.5, 0.0, 0.25, 1.5, 0, 0.25, 0.5, True)             # oracle rec over cap
c(0.0625, 0.10, 0.25, 1.5, 0.08, 0.10, 0.10, False)   # ratchet: prev*1.25 = 0.10
c(0.0625, 0.20, 0.25, 1.5, 0.10, 0.125, 0.125, False) # ratchet binds instead of 0.30
c(0.0625, 0.10, 0.06, 1.5, 0, 0.06, 0.15, True)       # low env cap still binds
c(0.0625, 0.10, 0.25, 1.5, 0, 0.15, 0.15, False)
ok = all(x[0] for x in cases)
print('\\n'.join(('PASS | ' if x[0] else 'FAIL | ') + str(x[1:]) for x in cases))
print('hard cap const', m.HARD_CAP)
sys.exit(0 if ok else 1)
`
try {
  const out = execFileSync('python3', ['-c', py, mod], { encoding: 'utf8' })
  console.log(out.trim())
} catch (e) {
  console.log(String(e.stdout || e.message))
  process.exit(1)
}
