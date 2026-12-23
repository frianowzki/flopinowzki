# RANGKUMAN PERBAIKAN — 23–24 Des 2026 (repo `frianowzki/flopinowzki`, branch `main`)

Semua di-commit & push ke `origin/main`. Deploy ke **10 box + main** tiap patch (`instabox exec … bash -lc` + restart shooter / `hermes cron run d79d1ba6e879`). Jam ditulis WIB (UTC+7).

---

## 0. Daftar commit (urut)

| commit | isi |
|---|---|
| `609996b` | feat(farm): reliability + throughput pass — offer proofs, open lock, nonce guard, tip, 14B priority, adaptive prompt meter |
| `cc258f3` | docs(readme): session reliability & throughput pass |
| `7d78f9a` | fix(core): audit fixes (15 bug dari AUDIT-REPORT) |
| `c3a5ba3` | fix(lock,paths): abort open saat open-lock busy (240s); env override path |
| `a590bd8` | fix(audit U2/U4/U6): bot pagination, bootstrap-box abs keystore, transfer sign-then-send |
| (+ push) | feat(shooter): prefer `maxDuration>=2400` |
| (+ push) | feat(shooter): on-chain cap ranking (`cap_scan.json`) + `capscan.mjs` |
| (+ push) | feat(registry): `registry_refresh.sh` (cap_scan tiap 5 mnt + ship ke box) |
| (+ push) | perf(shooter): offer cache TTL 20s → 5s |
| (+ push) | fix(session): retry cooperative close 3× (unconfirmed/timeout) + prefer offer `feeProfile` |
| (+ push) | feat(registry): `snapstats.py` — aggregate snap per miner → `snap_stats.json` |

---

## 1. Audit fixes (dari AUDIT-REPORT.md, 15 item)

1. **Grant detection** — `claim-until-granted.sh`, `dailyclaim.sh`, `step.sh`, `botstatus.sh`, `health.py`, `watch.mjs`: sukses = baris **`GRANT ok`** (bukan `finalized`, karena baris pending `accepted but not finalized yet` juga mengandung kata itu). Baris pending tidak dihitung.
2. **Receipt pending tidak di-reset** — `claim-until-granted.sh`: baris `st.receipt = null` dihapus → claim berikutnya me-re-poll receipt lama, bukan POST baru.
3. **Keystore/passfile ikut config.json** — `push.sh`, `walletwatch.sh`, `cycle.sh`, `dailyclaim.sh`, `harvest.sh`, `ladder.sh` pakai helper `_cfg_ks()` / `_cfg_wallet()` (python baca config, resolve path relatif dari folder config; env `FLOP_KEYSTORE`/`FLOP_PASSFILE` tetap menang).
4. **Path absolut** — `watch.mjs`, `botd.mjs`: `join(DIR, ks)` → **`resolve(DIR, ks)`** (join merusak abs path).
5. **Claim log dicari di `<folder keystore>/logs`** juga — `watch.mjs`, `botd.mjs`, `botstatus.sh`, `step.sh`, `health.py` (`claim_log()`), ambil yang paling baru.
6. **`.gitignore`** — tambah `state/`, `outputs/` (cegah `sdk-intent-*.json` ber-`sessionSeed` ke-commit).
7. **`pick.mjs`** — `loadStats()` (tahan JSON korup) saat `--failed`.
8. **`seed-gn.mjs`** — hitung ulang dari chain tanpa dobel (hapus `gnSum/gnN` lama dulu; exit 1 kalau explorer non-200; try/catch JSON).
9. **`health.py`** — `wallet["passfile"]` dari config (absolut/relatif), fallback `password.txt`; `claim_log()` gabung dua dir; `grants` pakai `GRANT ok`.

## 2. Fix lanjutan (U2/U4/U6)

- **U4 `botd.mjs`** `detailBar(action, idx, page)`: `a:settled:${idx}:…` → **`a:${action}:${idx}:…`** (Prev/Next Active/Expired tidak lompat ke Settled).
- **U6 `bootstrap-box.sh`**: kalau keystore absolut → `KS_PATH`/`KS_CFG` dipakai di config & `Environment=FLOP_KEYSTORE=`; relatif tetap `wallets/<ks>`.
- **U2 `transfer.mjs`**: `signAndSend(pair)` → **`await tx.signAsync(pair)` lalu `tx.send(cb)`** (sign eksplisit, hindari bad-signature).
- **U7 (tidak diubah)** — `claim.mjs` kirim User-Agent browser (biar lolos WAF faucet), sengaja dibiarkan.
- **U3**: open lock timeout — `session_offer.mjs` 150→**240 dtk**, dan kalau tetap gagal → **throw `open lock busy`** (abort sebelum open), tidak lagi "lanjut anyway".
- **U5**: hardcoded `/data/workspace` → env override: `FLOP_LOGDIR`, `FLOP_PROMPTDIR`, `FLOP_BAD_MINERS`, `FLOP_STATE`, `FLOP_KEYS`, `FLOP_NONCE_GUARD_LOG` (default tetap path lama).

## 3. Session reliability (`session_offer.mjs`)

- **Pre-open `/session/info-proof`** (SDK `requestSessionInfoProof`, v2): wajib `proof.ready === true` + `model_identity.modelHash` cocok dengan model offer; 3× retry (2s,4s); gagal → throw `miner info-proof not ready before open: …` sebelum buka channel.
- **Open lock per-wallet** `/tmp/flop-openlock-<addr>` (mkdir): ditahan sampai open tx finalized; **stale takeover 180 dtk** (statSync mtime); waktu tunggu 240 dtk → busy = abort.
- **Recovery `UNCONFIRMED`**: scan blok dari `headBeforeOpen` cari event `computeChannel.ChannelOpened` (agent + miner + model match) → `{channelId, recovered:true}` → lanjut sesi; log `(recovered)`.
- **Snapshot retry cap**: `snapErrs` > 15 → throw (backoff 3/6/9/12/15 dtk), tidak hang selamanya.
- **`/session/info`** setelah open: retry **14×** (jeda 3 dtk).
- **Retry 1014**: 7 percobaan jeda `15/30/45/60/60/60` dtk + log `nonce=`.
- **Close retry**: `settleCooperative` gagal `unconfirmed|timeout` → **ulang 3×** (8 dtk, 20 dtk) baru fallback `force close`.
- **gN meter resmi**: `gnOfChars(chars) = 30·(tok+out) + ATT·(tok²/2 + out·tok + out²/2)/1e6`, `tok=ceil(chars/3.756)`, `out=256`, `ATT=819` (14B) / `2250` (32B).
  - `MAXT = max(12, min(64, floor(maxDur·1.57/90)))`
  - kalau `budgetGn >= MAXT·gnFull` → `turns = MAXT` (`auto turns N -> MAXT (full)`)
  - else **binary search** panjang prompt supaya `MAXT·gnOfChars(len) ≤ budgetGn` → `prompt trimmed … for MAXT turns`
  - `expect = turns·gnFull`
- **Min turns 3**; `fitTurns` dihitung dari `budgetGn / gnFull`.
- **Escrow** (`shoot_mix567.py`): `min(3.5, max(1.10, a.escrow, turns·0.0375·2.5, minEscrow·1.05+0.01, kg·2e-8))`; `kg` = kiyo `gn_per_settle`.

## 4. Shooter (`shoot_mix567.py`)

- **Model**: `qwen/qwen3-14b` prioritas (`MODEL_HASH 0x4f8fcb14…`), fallback per-shot ke `qwen/qwen3-32b-fp8` (`0x68ea6d37…`) kalau 14B kosong. `_ky()` ranking dua model.
- **Urutan sort offer**: `dur≥2400` → `dur≥1800` → **`feeProfile` ada** → skor kiyo → **cap on-chain** (`cap_scan.json`).
- **Quality gates**: TrackingPort `successRate24h ≥0.7`, `settled24h ≥8`, buang `timeout > settled`; FLOPScan gate (ala Kriptolia 0.1.27): `isActive/blacklisted/leaseState/availability`, `mostly_refunded` (`refunded2h+stuckLong ≥ paid2h/2`), `stalled` (`openNow≥10 & lastPaidMin>15`), `no_recent_paid`; plus `closed≥5 & ratio≥0.9 & lastPaid≤6h`; cache 600 s per miner.
- **Busy**: `miner_busy` → `_BUSY[miner]=now+300` (5 mnt, bukan blacklist 12 jam).
- **`OfferNonceUsed`** → `_LIVE['at']=0` + drop row miner itu.
- **Offer cache TTL 5 dtk** (snipe).
- **escaping/expiry**: buang offer `expiry−head < 380`; `dur = min(maxDuration, remain−25)`.
- **`--duration` tidak di-clamp 1200** (dulu `min(c['dur'],1200)`).
- **`cap_scan.json` ranking**: `_caps()` baca file (mtime <600 s), default kosong di box yang belum punya file.
- **`fp`** = `o.get('feeProfile') is not None` per row.

## 5. Registry & scan on-chain (bypass FLOPScan down)

- **`capscan.mjs`**: tarik live `flopmesh/api/miners?all=1` + `flop.trackingport.com/api/miners` + `kiyo/v1/route/best/qwen/qwen3-14b` → **2.064 miner** → `api.query.hwCalibration.benchmarkBurstCaps.multi()` (batch 400) → `cap_scan.json` (`rows`: addr, cap, endpoint, kiyo score/gn, tp succ/settled24h; `c124`, `c79`). Catatan unit: benchmark cap skala juta-an; snapshot cap skala ribuan → threshold 12.400/7.900 berlaku untuk **snap**.
- **`registry_refresh.sh`**: loop 5 mnt → `node capscan.mjs` → ship `cap_scan.json` ke 10 box via instabox exec. Log `logs/capscan.log`.
- **`snapstats.py`**: agregasi **snap nyata** dari log sesi (`snapshot-cap gate: snap=` + miner `offer-opening`) → `snap_stats.json` (n, avg, max per miner). Hasil sekarang: **145 miner** punya data snap; **45** pernah `snap≥12.400`; **81** pernah `snap≥7.900`.
- Distribusi snap (212 gate log): median **7.907**, p75 **13.248**, max **40.443**.

## 6. Nonce & tx (kongesti fee 100×)

- **`FLOP_TX_TIP=500000000000000000` (0.5 FLOP)** — patch SDK:
  - `transaction-signer.js`: `const tipOpt = process.env.FLOP_TX_TIP ? { tip: process.env.FLOP_TX_TIP } : undefined; tx.signAndSend(account, tipOpt, callback)` (dan external signer dapat `tip`).
  - `flop-submitter.js`: `if (process.env.FLOP_TX_TIP) options.tip = process.env.FLOP_TX_TIP`.
  - env di `shoot_loop.sh` (main) & `flop_shoot_watch.py` (`--setenv`, box).
- **`nonce_guard.mjs`**: loop 2 mnt; cek `pendingExtrinsics` di nonce on-chain → streak≥2 → flush `transferKeepAlive(self, 1e6)` dengan tip `10×` (streak≥4 → `50×`), jeda min 8 mnt; log `logs/nonce-guard.log`.
- **`flush_nonce.mjs`**: util manual `node flush_nonce.mjs <keystore> <pwfile> [tipMult]`.
- **`autobump.py`**: ukur 1 jam; kalau `ok≥5 & turn1/opened≥0.3` naikkan concurrency (tidak jalan / tidak memenuhi syarat).
- **Concurrency**: main **10** (walletA prioritas), box **4**.

## 7. Bot & dashboard

- **`botd.mjs`**: `OUR_ADDR` sanitized → `'YOUR_WALLET_ADDRESS_HERE': 'wallet'`; `resolve()`; claim-log juga di `<ks>/logs`; `GRANT ok`.
- **Telegram turn alert** `turn_alert.py`: `est voucher {agg×2e-8:.4f}` di baris turn (`… turn 2/6 ✓ · est voucher 0.0750`); deploy 10 box + main.
- **Dashboard `boxes.json`**: tambah entry walletL (`health.py` di box, `config.json` keystore+address) → `/api/board` 12 wallet; `farm_ops.py` W + `ks`/`pw`; `farm_ops` loop wrapper `while true … sleep 120`; saldo lokal via `bal.mjs` (bukan `/api/status` stale); `cycles_all.py` auto-resume + boxB.
- **`flop_claim_tick.sh`**: fix quote `"walletj|…" "boxA|…"`.

## 8. Data referensi (live)

- kiyo `/v1/models` (23:4x WIB): qwen3-14b 986 miner; qwen3-32b-fp8 80; deepseek-v4.1-flash 2.
- TrackingPort `/api/miners`: 1.531 (988 lolos success≥0.7 & settled≥8; 1.519 endpoint).
- flopmesh `/api/miners?all=1`: 2.054 (1.383 ready).
- FLOPScan `/api/miners` DOWN (`Era-T reader unavailable`) → bypass via capscan on-chain.
- Harga voucher: `voucher = min(escrow, gN×2e-8)`; 25M gN = 0.5 voucher; 50 FLOP settled/hari → refill maks 100; refill = floor(2× settled), min 10, cap 100/24h; hanya spend dari faucet yang dihitung.

## 9. File yang berubah / baru

baru: `nonce_guard.mjs`, `flush_nonce.mjs`, `autobump.py`, `capscan.mjs`, `registry_refresh.sh`, `snapstats.py`, `docs/CHANGES-2026-12-23*.md`
ubah: `session_offer.mjs`, `shoot_mix567.py`, `botd.mjs`, `watch.mjs`, `health.py`, `pick.mjs`, `seed-gn.mjs`, `transfer.mjs`, `bootstrap-box.sh`, `.gitignore`, `.sh` (botstatus, claim-until-granted, cycle, dailyclaim, harvest, ladder, push, step, walletwatch), `README.md`, SDK `transaction-signer.js` + `flop-submitter.js` (patch di box, tidak di-commit karena node_modules).
