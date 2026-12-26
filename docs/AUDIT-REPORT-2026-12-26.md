# Audit report — 2026-12-26

Line-by-line audit of the live FLOP farm (main box + 11 boxes), done in four parallel
passes over every script on the money path. Every finding was reproduced against the
running code, fixed in place, exercised, and committed to `origin/main`.

Files audited (≈21k lines total): `sniper.py`, `boxsniper.py`, `session_offer.mjs`,
`box_resume.py`, `rate_watch.py`, `dash.py`, `board.html`, `health.py` (live copy at
`/usr/local/lib/keepawake/health.py`), `botd.mjs`, `node/reclaim_extra.mjs`,
`reclaim_all.sh`, `reclaim.py`, `claim-until-granted.sh`, `pick.mjs`, `fees.mjs`,
`watch.mjs`, `turn_alert.py`, `common.mjs`, `session.mjs`, `spend.mjs`, `claim.mjs`,
`gn.mjs`, `shoot_mix567.py`, `step.sh`.

## Impact summary

| Area | Before | After |
|---|---|---|
| Offer sources in `session_offer` | only the mailbox indexer survived (mirror rows were raw JSON → `eqU8` always false); direct miner quote dead | all mirrors normalised with `offerFromRow` + flop-miner-doctor added; `offers=300`, direct quote logs again |
| Stuck `closeCooperative` | unbounded 5 s retry loop, session hung 38 min holding a slot | bounded at 12 tries → outer force-close path reachable |
| Stuck escrow (settling channels) | `reclaim_extra` only queried `status=open&limit=60`; `reclaim.py` never queried `settling` | `open` + `settling` + `pendingAck` with pagination; `needed finalize: 32` discovered (was 0) |
| `reclaim_extra` deadlines | read `j.maxDuration` (0) → sent `timeout` before expiry, burning fee on `SessionNotExpired` | reads `j.sla.maxDuration`, `NOT_DUE` guard, per-attempt nonce, `--rpc` honoured, dry-run needs no password |
| `boxsniper` snapshot data | `miners_db()` returned the envelope → `snap_max` always 0, allowance guard dead | unwrapped `{miners:{…}}`; guard + ordering live |
| `health.py` gate | `/wake` leaked the status snapshot, `/api/box|view|settled` failed open | gate applies to all, `/wake` boots `null` without token, JSON escaped |
| `dash.py` | `pool` cache key collision, dead sort, late settles counted failed, live share on wrong units, reclaim button broken by `JSON.stringify` quotes, voucher total priced only 40 channels | all fixed; `/api/board` p95 < 1 s |
| alerts | watch advanced state before Telegram ack, scanned only last log line; turn_alert advanced offsets before send | state/offset only advance after delivery; byte-offset grant scan; atomic pending file |
| `shoot_mix567` | KeyError on 15-turn mode, ZeroDivision on empty list/empty indexers, unsynchronised `bad_miners.json` | fixed; flock + atomic replace |
| `step.sh` | `awk "BEGIN{…$var…}"` shell-injection shape, unvalidated numbers, lost spend when mint landed late | `awk -v`, numeric validation, pending spend ledger |

## Commit log

| Commit | Scope |
|---|---|
| `c5f3cd1` | enable view gate on :3000, wake page fetches carry token, botd status with token |
| `ee5f230` | batch 1 — session_offer (offer normalisation, close/capacity/lock/tip/retry bounds), boxsniper (miners_db, MINESCROW, GAP, fd), sniper (GAP, fd), health (gate leak, wake boot, escrow parse, tmp cache), dash (pool cache, sort, share, fin quotes, token), botd (reclaim path, OUR_ADDR) |
| `fef4aff` | batch 2 — reclaim_extra, reclaim.py, reclaim_all.sh, claim-until-granted.sh, shoot_mix567, common.mjs, session.mjs, gn.mjs, fees.mjs |
| `07bb5b9` | track reclaim.py + reclaim_all.sh |
| `af9b137` | box_resume validates `instabox ls` output |
| `2e9f53b` | batch 3 — watch, turn_alert, board (calc⇄leaderboard swap, escaping, single tick chain), dash (batch pricing, channel summary), botd (pagination, box label), health (WIB TZ, walletL key), step.sh, shoot, session timeout exit |
| `490b27b` | pick.mjs cooldown re-read + merge |
| `65f27cf` | batch 4 — shoot bad_miners flock, health path constants, dash BOARD_LAST fallback, step.sh pending spend ledger |

## Findings & status (by file)

### session_offer.mjs
- **HIGH** mirror/direct offers were raw rows, rejected at the modelHash check → normalised via `offerFromRow`; flop-miner-doctor.vercel.app added as mirror. **fixed**
- **MED** unbounded `closeCooperative` retry hid the force-close path → bounded to 12 tries. **fixed**
- **MED** capacity-wait loop ignored `--timeout` → bounded by session deadline. **fixed**
- **MED** open-lock leaked on error paths → released in `finally`. **fixed**
- **MED** stale-lock window 180 s shorter than worst-case hold → 900 s + heartbeat. **fixed**
- **MED** `FLOP_TIP_OPEN` stuck after first attempt (retries resent rejected tip) → pool tip evaluated with env cleared. **fixed**
- **MED** retry filter missed `discovery HTTP 5xx` → included. **fixed**
- **LOW** auto-turn floor forced 4 turns over budget → floor 1 + budget-capped turn count. **fixed**
- **LOW** adaptive diagnostic log unreachable (`i === 0` inside `i + 1 >= 40`) → logged at turn 40. **fixed**

### sniper.py / boxsniper.py / box_resume.py / rate_watch.py
- **HIGH** `boxsniper.miners_db` never unwrapped `miners` → snapshot guard dead. **fixed**
- **MED** boxsniper escrow capped at 500 while `SNIPER_MINESCROW` configurable; unreadable passfile silently became `''`; log fd leaked; GAP accumulated instead of resetting. **fixed**
- **LOW** sniper dead `if/else` (both 10.0) wiped the stagger; fd leak. **fixed**
- **LOW** `box_resume` did not validate `ls` rc/shape; `rate_watch` recorded zero rows if walletA was missing (deferred — board name is stable; noted). **fixed / deferred**

### health.py (live at /usr/local/lib/keepawake/health.py)
- **HIGH** `/wake` embedded full `status_snapshot()` without the gate → `null` for non-token, JSON `<>&` escaped. **fixed**
- **MED** `/api/box`, `/api/view`, `/api/settled` gated only on `VIEW_TOKEN` (fail-open with gate on) → `GATE_STATUS or VIEW_TOKEN`. **fixed**
- **MED** `escrowFlop` passed through `_flop()` (int of "4.21" → 0). **fixed**
- **MED** settled-cache `.tmp` shared by concurrent writers. **fixed**
- **LOW** `wib()` was 7 h off when host TZ ≠ UTC → `calendar.timegm`. **fixed**
- **LOW** `walletL` had no box key mapping → `friology` / sandbox `boxB`. **fixed**
- **LOW** hardcoded `/data/workspace/flop` paths → `WORK` / `LOG_DIR`. **fixed**

### dash.py
- **HIGH** `cached("pool")` shared by `pool_state()` (dict) and `miner_pool()` (list). **fixed**
- **MED** `slim_miners()` returned before its sort (dead code). **fixed**
- **MED** `failed` counted late settlements. **fixed**
- **MED** live leaderboard share computed on vouchers ÷ work-gn. **fixed**
- **MED** `fin()` buttons built with `JSON.stringify` double quotes inside a double-quoted attribute. **fixed**
- **MED** vouchers priced only first 40 settled channels → batched. **fixed**
- **LOW** `expired` labelled every open LOCKED channel (label removed from summary). **fixed**
- **LOW** `/api/status` on :3000 fetched without the token after the gate → token added. **fixed**
- **LOW** `/api/settled` failure zeroed the wallet's 24h series → `BOARD_LAST` fallback. **fixed**

### board.html
- **MED** every remote string (addr / wallet name) went into innerHTML unescaped → `esc()`. **fixed**
- **LOW** each tick() scheduled an independent 10 s chain → single timer. **fixed**
- **UI** Airdrop value calculator and Leaderboard positions swapped (calc above). **done**

### botd.mjs
- **HIGH** `expired` view ran `reclaim_extra.mjs` from the repo root (no node_modules) → `node/reclaim_extra.mjs`. **fixed**
- **MED** `allView()` ignored its `page` argument, `kbFor` never returned the pager. **fixed**
- **MED** `OUR_ADDR` placeholder meant the live overlay never matched a wallet → real address → `walletA`. **fixed**
- **LOW** `/api/status` fetch hardcoded `127.0.0.1:3000` label "walletA" → box name from boxes.json, token added. **fixed**

### reclaim_extra.mjs / reclaim.py / reclaim_all.sh
- **HIGH** discovery missed `settling` (and pagination / `limit=60`) → all statuses + pagination. **fixed**
- **HIGH** state→call mapping sent `timeout` for settling; `expireForceOpen` is not in this runtime → `open→timeout`, `settling→finalize`. **fixed**
- **HIGH** `maxDuration` read from the wrong level; no NOT_DUE guard → `sla.maxDuration` + guard. **fixed**
- **HIGH** `claim-until-granted.sh` re-seeded the same nonce every round, undoing `claim.mjs` rotation. **fixed**
- **MED** dry-run needed the password; `--rpc` ignored; stale nonce on retry; `escrow` null crash. **fixed**
- **MED** `reclaim_all.sh` swallowed `reclaim.py` failure. **fixed**
- **LOW** `reclaim.py`: PAID short-circuit only for `settled`, TimeoutExpired uncaught, address hardcoded. **fixed**

### watch.mjs / turn_alert.py / pick.mjs / fees.mjs
- **MED** watch advanced `seen` even when the Telegram send failed; grant scan only looked at the last log line → notify() returns success, byte-offset scan. **fixed**
- **MED** turn_alert advanced file offsets before a failed send → offsets only commit when every alert was delivered; atomic pending write. **fixed**
- **LOW** watch TTL default 60 s vs "15m" comment → 900 s. **fixed**
- **MED** fees `MAX_FEE` default below `HIGH` (mode `high` unreachable, threshold above SDK's 50x) → 50. **fixed**
- **LOW** pick.mjs cooldown prune could drop a concurrent `--failed` park → re-read + merge. **fixed**

### common.mjs / session.mjs / gn.mjs / shoot_mix567.py / step.sh
- **HIGH** shoot_mix567 `cnt[15]` KeyError. **fixed**
- **HIGH** shoot_mix567 ZeroDivision on empty list / empty indexer env. **fixed**
- **MED** shoot_mix567 `bad_miners.json` RMW without lock. **fixed**
- **MED** common `eat()` appended stderr into the stdout JSON buffer. **fixed**
- **MED** session `redact()` returned the raw subtree at depth > 6 (seed leak). **fixed**
- **MED** session intent file non-atomic / mode not applied on overwrite. **fixed**
- **MED** session timeout path left SDK timers alive → explicit exit after flush. **fixed**
- **MED** gn.mjs one corrupt keystore aborted the whole report. **fixed**
- **MED** step.sh awk-injection shape + unvalidated numbers. **fixed**
- **MED** step.sh lost spend when the mint landed after the voucher read → pending ledger. **fixed**

## Verification run after the fixes

- `node --test tests/money.test.mjs` → 0 fail
- `node reclaim_extra.mjs --all --dry-run` (no password) → reads `maxDuration 1800/3600`, `blocksLeft` sane
- `python3 reclaim.py --dry-run` → `channels seen: 1333, needed finalize: 32`
- `node fees.mjs --json` → `{"multiplier":100,"mode":"wait","maxFeeMult":50,…}` and `--gate` exits 3
- gate matrix on :3000 → `/api/status|/api/settled|/api/view|/api/box|/api/wake-all|/api/resume-all` 403 without token, 200 with; `/wake` boots `null` without token
- `health.wib("2026-12-15 19:57:57")` → `16 Dec 02:57 WIB`
- `board` served HTML order: calculator (32974) < leaderboard (34518) < airdrop estimate (35087)
- live: `offers=300`, `direct offer from miner nonce=…`, `rpc reconnect → rpc reconnected` then `allowance ok`
- all units active: `keepawake-health`, `flop-dash`, `flop-bot`, `flop-watch`, `flop-turn-alert`, `flop-sniper`, `flop-reclaim.timer`

## Deferred (low impact, not on the money path)

- `rate_watch.py`: if `walletA` disappears from `/api/board` a zero row would still be appended (wallet name is fixed in code).
- `health.py`: `/api/status` may block on a cold settled-cache (first call after boot).
- `dash.py`: `expired` field kept in the API payload but no longer labelled in the header.
- `shoot_mix567.py`: a merged duplicate `_EP` fallback is in place but `flopmesh` endpoint merge still happens inside the same try block as the network fetch.
