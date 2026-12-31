# Audit report — 2026-12-31 (post-rename sweep)

Scope: the live farm tree after renaming every `miner*` file to `peer*`
(`minerdb.py → peerdb.py`, `watch_miner.py → watch_peer.py`,
`miners_db.json → peers_db.json`, `discover_miners.py → discover_peers.py`,
`minerdump.mjs → peerdump.mjs`, state/log file names) and this repository mirror.

## Findings (new this pass)

| # | Area | Finding | Fix | Evidence |
|---|------|---------|-----|----------|
| 1 | `cli_session.py` | `import miners` broke once `miners.py` became `peers.py` | `import peers as miners` | `py_compile` ok, module runs |
| 2 | `indexer-skeleton/.env.example` | `MINERS_FILE=./miners.json` pointed at the old name | `./peers.json` | `grep` clean |
| 3 | `node/claim_async.mjs` | `grantTxFresh(txHash)` referenced `address` from `main()` scope → `ReferenceError` caught as `verify error`, so every async-lane grant failed verification | passed `address` as an argument at both call sites | eslint `no-undef` error gone |
| 4 | `node/claim_async.mjs` | `telegram()` had unreachable code after an early `return` (3 `no-unreachable` errors) | reduced to a documented no-op | eslint 0 errors |
| 5 | whole tree | 61 files carried stale `miner*` paths/module names | replaced filenames + references | grep: 0 stale references |
| 6 | docs (README, docs/*.md) | referenced `miners_db.json` after the rename | replaced with `peers_db.json` | diff |

## Verification run

- `python3 -m py_compile *.py flop_farmOS/*.py` → 0 errors
- `bash -n *.sh flop_farmOS/*.sh` → 0 errors
- `node --check` on every `.mjs` → 0 errors
- `eslint@9` with `no-undef` / `no-unreachable` / `no-dupe-*` (audit config):
  before → 4 errors / 91 warnings; after → **0 errors**, 91 warnings (unused vars only)
- `pyflakes` over all `.py`: no undefined names (24 unused-import/variable warnings only)
- smoke: `peers.py --help`, `peerdb.py`, `discover_peers.py` execute; dashboard HTTP 200;
  all `flop-*` units active; boxsnipers on 12 boxes fire; no new tracebacks in 20 min of logs

## Deferred

- unused imports/variables flagged by pyflakes/eslint (warnings only, no behaviour impact)
- `SNIPER_MINERS_DB` env-var name kept for backward compatibility (env contract, not a file path)
