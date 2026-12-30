# PRESET SAFE — HYBRID VOLUME (baseline aman, 30 Des 2026)

Dokumen ini adalah **preset lengkap A sampai Z** untuk flop_farmOS setelah semua audit
(29–30 Des) dan setelah eksperimen konkurensi dimundurkan. Semua angka di sini adalah nilai
yang **terpasang dan teruji aman** di produksi saat dokumen ditulis.

> Aturan repo: tidak ada wallet address / keystore / password / token di dokumen ini.
> Placeholder: `<wallet>`, `<keystore>`, `<state>`, `<repo>`.

---

## 0. TL;DR (satu layar)

| Komponen | Nilai |
|---|---|
| Preset haul | `mode: long`, **volume 20–48 turn** (`enabled`, max_parallel 8), **long 80–400 turn** (`long_slots: 2`, max_parallel 4), `short_turns: 6`, `bypass {active:true, slots:8}` |
| Tips | `open = min(HARD_CAP 0.25, max(4×oracle_rec, 1.5×p50_openChannel))`, `settle = oracle.settle` (cap 0.25) |
| Tip guard | `HARD_CAP = 0.25 FLOP`, ratchet `+25%/sync`, env divalidasi, oracle gagal → pakai file lama (tanpa compounding) |
| Era | default SDK patch: **open 16**, **settle/non-open 32** (whitelist 4/8/16/32/64/128) |
| Escrow | `esc = min(SNIPER_MAX_ESCROW_FLOP=50, max(1.1, minEsc×1.05+0.01, want×1.05))`, `want = turns×gnt×2e-8` |
| d`max tokens` | 256 (dipanggil sniper/boxsniper) |
| `fee-ceiling` | 120 (sniper) / 120 (session_offer default) |
| Durasi | durasi offer miner (`maxDuration`), timeout = `clamp(dur×1.9, 3400, 6600)` s |
| Konkurensi main | `maxc_main.txt = 50` (BASE_MAIN 50 / CAP_MAIN 70) + `SNIPER_MEM_FLOOR_MB=1500`, heap 768 MB |
| Konkurensi box | `maxc_box.txt = 30` (BASE_BOX 30 / CAP_BOX 48) **dan** `dyn_maxc = min(maxc_box, _mem_cap())`; heap 448 MB |
| Mem cap | `450 MB/sesi` terukur, sisakan `800 MB` (`(avail-800)/450`), hard floor `avail < 800 → 2` |
| Open lock | `flock(2)` kernel di `/tmp/flop-openlock-<wallet>.flock` (wallet_lock.mjs) |
| Waiter lock | `SNIPER_WAITERS = 4` |
| Active limit | `SNIPER_ACTIVE_LIMIT = 400` per wallet |
| Voucher rule | `voucher = min(escrow, G_n × 2e-8)` — escrow besar tidak menambah voucher |
| Allowance rule | `gN ≤ min(snapshot, current) × elapsed_blocks` → sesi di-shrink biar muat |

---

## 1. Arsitektur & alur

```
                    ┌──────────────────────────────┐
                    │  tips_sync.py (timer 5 mnt)   │  oracle flop-miner-doctor /api/v1/tips
                    │  → state/tips.json            │
                    │  → tip_open.txt, tip_settle.txt│  planck (1e18)
                    └──────────────┬───────────────┘
                                   │  tips_push.py → 11 box
┌──────────────────────┐   ┌───────▼───────────────┐
│ sniper.py (main)     │──▶│ session_offer.mjs     │──▶ miner /session/offer, /session/turn
│ boxsniper.py (box ×11)│  │ (per-session process) │──▶ SDK openChannelWithOffer
│  poll indexer offers │   │  lock flock per wallet│──▶ settle/close → probe chain
└──────────────────────┘   └───────────────────────┘
       │  spawn per sesi          │
       ▼                          ▼
  state/haul.json (preset)   state/maxc_main.txt, maxc_box.txt (dari maxc_balance.py tiap 2 mnt)
  state/txpool.json          state/maxc_boxes.json
```

Satu sesi = satu process `node /tmp/v4/session_offer.mjs` (main) atau
`node /tmp/v4/session_offer.mjs` di box. Tiap wallet mana punya satu **head open lock**
(flock) sehingga open tx tidak pernah tabrakan nonce; sesi yang sudah open boleh jalan paralel
(turns/settle di process masing-masing).

Siklus satu sesi:
1. sniper/boxsniper pilih offer (indexer / direct / extra_endpoints).
2. probe `/session/info-proof` → **verifyInfoProof()** (challenge acak, genesis, miner, model, signature).
3. ambil **open lock** (flock), tulis intent seed 0600, submit `openChannelWithOffer`.
4. tunggu `ChannelOpened` di blok (recover scan ≤80 blok), cek snapshot-cap → `turns` boleh di-shrink.
5. jalankan turn 1..N ke miner (`/session/turn`), kumpulkan `gN` per turn.
6. close kooperatif (close retry 4×) → fallback force close; **ok:true hanya kalau chain
   finalized menunjukkan state Closed atau settlement punya txHash 32-byte** (`settleProof`).
7. kalau gagal di tengah: salvage (kalau turn>0), atau `orphan-channels.json` kalau channel sudah
   open tapi `session` belum jadi → diambil reclaim/drain.

---

## 2. Preset haul — `state/haul.json` (verbatim, live)

```json
{
  "mode": "long",
  "long": {
    "min_turns": 80,
    "max_turns": 400,
    "prompt": "prompt-vyn",
    "max_parallel": 4
  },
  "short_turns": 6,
  "bypass": {
    "active": true,
    "slots": 8,
    "note": "emergency: let sniper open while drain clears the pile"
  },
  "volume": {
    "enabled": true,
    "min_turns": 20,
    "max_turns": 48,
    "max_parallel": 8,
    "note": "hybrid volume: min 20 turns, max follows the offer (cap 48) → fast cycle, frequent settle"
  },
  "long_slots": 2
}
```

Arti tiap field (dibaca `sniper.py` dan `boxsniper.py` via `_haul()`):

| Field | Fungsi |
|---|---|
| `mode: "long"` | mengaktifkan dua band (volume + long). Mode lain: short (`short_turns`) |
| `long.min_turns/max_turns` | band sesi panjang: 80–400 turn, dibatasi `long_slots` |
| `long.max_parallel` | maksimum sesi *per miner* pada band long |
| `long_slots: 2` | maksimum sesi long total yang boleh jalan paralel (per wallet) |
| `volume.enabled: true` | band volume aktif: 20–48 turn |
| `volume.min_turns/max_turns` | batas bawah (skip kalau offer tak bisa 20+) & atas 48 |
| `volume.max_parallel: 8` | maksimum sesi per miner pada band volume |
| `short_turns: 6` | hanya untuk mode short (bukan mode long ini) |
| `bypass.active/slots` | saat `active_blocked()` (active ≥ `SNIPER_ACTIVE_LIMIT`) sniper boleh buka `slots` sesi tambahan. `active:false` → 0 (dipatuhi sejak H-9) |

**Logika pemilihan band** (`sniper.py`/`boxsniper.py`):
- mode long + volume enabled → default `band = vol`, `tmin/tmax = limit volume`.
- kalau `long_slots>0` dan sesi long yang jalan < `long_slots` → `band = long`; offer dengan
  `maxTurns >= 80` diprioritaskan; kalau offer tak bisa mencapai `long.min_turns` → **fallback ke band volume** (tidak dibuang).
- `turns_run = min(turns_est, offer.maxTurns, tmax)`, lalu **allowance shrink**:
  `_maxt = int(min(1500, max(400, dur − 280)) × snap // gnt)`.
  Kalau `turns_run > _maxt`: kalau `_maxt < tmin` → skip; kalau tidak → turunkan ke `_maxt`.

Catatan: `max_parallel` di cek terhadap jumlah sesi **per miner** (`procs` yang miner-nya sama),
bukan total. Total dikendalikan `maxc` (lihat §3) dan `SNIPER_ACTIVE_LIMIT`.

---

## 3. Konkurensi (maxc) — `maxc_balance.py` + `state/maxc_*.txt`

`maxc_balance.py` (timer 2 menit) menulis `state/maxc_main.txt` (main) dan `state/maxc_box.txt`
(per box; di-push lewat `instabox exec`). Dua probe: `/api/status` box (200 live, 409 cooldown)
dan status wallet main.

Konstanta (live):

```python
BASE_MAIN, BASE_BOX = 50, 30
CAP_MAIN, CAP_BOX   = 70, 48
```

- Normal (≥6 box live): `t_main = 50`, `t_box = 30`.
- Kalau banyak box cooldown (≤4 live): slot tambahan didistribusikan, dibatasi CAP.
- Guard `TooManyActiveReservations` → `state/maxc_cap_override.txt` (12) menang atas semua.
- `main_at_cap()` → 0/1/2 → `maxc_main.txt`.

`boxsniper.dyn_maxc()` = `min(maxc_box, _mem_cap())`.
`_mem_cap()` (RAM guard; 1 sesi ≈ 336–460 MB):

```python
def _mem_cap():
    # avail = MemAvailable (MB), tot = MemTotal (MB)
    if avail is not None and avail < 800:
        return 2
    caps = []
    if tot:
        caps.append(int((tot * 0.80 - 1200) / 450))   # 8 GB box -> 11
    if avail is not None:
        caps.append(max(2, int((avail - 800) / 450)))  # sisakan ~800 MB
    return max(2, min(caps)) if caps else 99
```

`boxsniper` juga punya rem keras: `if mem_available_mb() < MEM_FLOOR_MB: _lim = 0` (berhenti fire).
Live: main `SNIPER_MEM_FLOOR_MB=1500`, box `boxsniper.env` = 1500.

> **Pelajaran (30 Des):** maxc box 11 → fleet turun −38%; 15 → tidak menolong saat kongesti.
> Nilai aman: **30**, dengan `_mem_cap` sebagai rem RAM. Jangan naikkan melebihi 30 tanpa mem
> cap + ukur.

---

## 4. Tips — `tips_sync.py` / `tips_push.py` / `sdk_tip_patch.mjs`

`tips_sync.py` (`flop-tipsync.timer`, tiap ~5 menit) menarik oracle
`https://flop-miner-doctor.vercel.app/api/v1/tips`, menulis `state/tips.json`,
`tip_open.txt`, `tip_settle.txt` (planck string; dibaca sniper sebagai `FLOP_TIP_OPEN`,
`FLOP_TX_TIP`, `FLOP_TIP_SETTLE`). `tips_push.py` mengirim dua file itu ke 11 box
(`/data/workspace/flop/tip_*.txt` dan `flop_farmOS/tip_*.txt`).

**Konstanta live:**

```python
HARD_CAP = 0.25            # satu-satunya batas atas tip (FLOP); env tak bisa melewatinya
RATCHET_MAX = 1.25         # kenaikan maksimum per sync (+25%), turun bebas
FALLBACK_OPEN = 0.0625
FALLBACK_SETTLE = 0.1574
FALLBACK_TIMEOUT = 0.0774
FALLBACK_EVIDENCE = 0.0586
```

**Env (drop-in systemd `/etc/systemd/system/flop-tipsync.service.d/cap.conf`):**
`FLOP_TIP_CAP_OPEN=0.25` (clamp [0.001, HARD_CAP]); `FLOP_TIP_FLOOR_MULT` default 1.5 (clamp [1.0, 2.0]).

**Kebijakan open tip (fungsi murni, diuji di `tests/tips-sync.test.mjs`):**

```python
def compute_open_tip(oracle_open, gp50, cap, mult, prev):
    g = gp50 if (isinstance(gp50, (int, float)) and math.isfinite(gp50) and gp50 > 0) else 0.0
    want = max(oracle_open, round(g * mult, 4)) if g else oracle_open
    if prev and prev > 0:
        want = min(want, round(prev * RATCHET_MAX, 4))   # ratchet: maks +25%/sync
    final = round(min(HARD_CAP, cap, want), 4)
    return final, round(want, 4), bool(want > min(HARD_CAP, cap))
```

Alur `main()`:
1. `oracle_open` = `min(0.5, oracle.recommendedTipsFlop.openChannel × 4)` (fallback 0.0625).
2. `gp50` = **`byCall[computeChannel.openChannel*].p50TipFlop`** kalau `count ≥ 20` (sumber dicatat
   di `gp50Source`), else `globalTipsFlop.p50`.
3. `compute_open_tip(...)` → `recommended.openChannel`, flag `capBound`, `wantOpenChannel`, `gp50`.
4. `settle/timeout/registerEvidence` = nilai oracle di-clamp `[0, HARD_CAP]`.
5. **Oracle gagal** → `state/tips.json` ditulis `{stale:true, error}`, file `tip_open.txt` /
   `tip_settle.txt` **tidak diubah**, tidak ada ×4 compounding.
6. Tulis: `json.dump(..., allow_nan=False)` setelah kedua planck divalidasi; lalu replace file tip
   (atomik `.tmp` + `os.replace`).
7. `tips_push.py` cek planck (digits, `0 < v ≤ 0.25e18`) sebelum kirim.

**Sniper/box env tip:** `FLOP_TIP_OPEN`, `FLOP_TX_TIP` = isi `tip_open.txt` (fallback 0.06 bila
file hilang); `FLOP_TIP_SETTLE` = `tip_settle.txt` (fallback `157400000000000000`).

**SDK patch** (`flop_farmOS/sdk_tip_patch.mjs`, idempotent, diterapkan ke
`node_modules/@flop-labs/sdk/dist/transaction-signer.js`):

```js
export function signAndSend(tx, account, callback) {
    let opts;
    try {
        const m = (tx && tx.method && tx.method.method) || "";
        const isOpen = m.indexOf("openChannel") === 0;
        const t = isOpen
            ? (process.env.FLOP_TIP_OPEN || process.env.FLOP_TX_TIP)
            : (process.env.FLOP_TIP_SETTLE || process.env.FLOP_TX_TIP);
        const _eraw = Number(isOpen ? (process.env.FLOP_ERA_OPEN || 16) : (process.env.FLOP_ERA || 32));
        const era = [4, 8, 16, 32, 64, 128].includes(_eraw) ? _eraw : (isOpen ? 16 : 32);
        opts = { era };
        try {
            if (t && String(t).trim() !== "0" && /^[0-9]+$/.test(String(t).trim())) {
                const _cap = 250000000000000000n;   // A-C1 hard ceiling 0.25 FLOP
                let _tip = BigInt(String(t).trim());
                if (_tip > _cap) _tip = _cap;
                opts.tip = _tip;
            }
        } catch (e) {}                      // tip jelek tidak boleh menghapus era
    } catch (e) { opts = undefined; }
    if (isExternalSigner(account))
        return tx.signAndSend(account.address, opts ? { signer: account.signer, ...opts } : { signer: account.signer }, callback);
    return opts ? tx.signAndSend(account, opts, callback) : tx.signAndSend(account, callback);
}
```

**Era live:** default patch **open 16 / non-open 32**. (Era 64 sempat dicoba saat SPAM_FLOOD
30 Des pagi dan dimundurkan lagi — era 16/32 adalah nilai aman.)

**Nonce RBF guard** (`nonce_watch.mjs`, `nonce_guard.mjs`): cap keras 0.15 FLOP, whitelist method
(`batchTimeout|timeout|finalize|reclaim`); `nonce_guard` report-only kecuali `NONCE_GUARD_FLUSH=1`.

---

## 5. Pemilihan offer, escrow, ukuran sesi (sniper & boxsniper)

**Konstanta main (`sniper.py`):** `MAX_ESCROW_FLOP = env SNIPER_MAX_ESCROW_FLOP (default 50,
divalidasi: non-numerik/≤0/inf → 50, clamp ≤1000)`, `MINESCROW`: `minEscrow offer > 500` skip,
`MINDUR`: 900 blok, `SNIPER_ERA=64` (dipakai hanya untuk `FLOP_ERA_PERIOD`, bukan patch),
`MH`=qwen3-14b, `MH32`=qwen3-32b-fp8, `DH`=deepseek-v4.1-flash.

**Konstanta box (`boxsniper.py`):** `SNIPER_MINESCROW=500`, `SNIPER_MINDUR=900`,
`SNIPER_MAXC=3` (fallback bila file maxc hilang), GAP antar-fire **25–40 s** (random),
per-miner maksimum **1 sesi** (`sum(1 for x in procs if x[1]==miner) >= 1 → continue`),
DeepSeek di-skip (main only).

**Rumus escrow & gN (dipakai dua-duanya):**

```
turns_est  = min(1024, int(dur × 1.57 / 20))        # qwen 14B/32B; DS: /18
gnt        = 1.28e6 (qwen-14B) | 2.56e6 (qwen-32B) | 12e6 (DeepSeek)
exp_gn     = turns × gnt
want       = round(exp_gn × 2e-8, 2)                # voucer yang diharapkan (FLOP)
esc        = min(MAX_ESCROW_FLOP, max(1.1, minme×1.05 + 0.01, want×1.05))  # round 2dp
skip bila  minme > max(60, want×30)                 # main  (box: max(20, want×15))
skip bila  sn>0 dan exp_gn/sn > min(1500, max(400, dur−280))   # allowance wait
```

`session_offer.mjs` memanggil `session_offer` dengan `--max-tokens 256`, `--fee-ceiling 120`,
`--turns N`, `--duration <offer.maxDuration>`, `--timeout clamp(dur×1.9, 3400, 6600)`,
`--escrow E`, `--prompt-file prompt-vyn-N.txt`, plus `--policy-index 1` untuk DeepSeek,
`--wait-capacity 1`.

Di `session_offer.mjs` ada gate `snapshot-cap`:

```
budgetGn  = snap × (maxDur − 120) × 0.85
fitTurns  = floor(budgetGn / gnFull)   → turns efektif = min(turns, fitTurns)  (log "auto turns X -> Y")
```

**Snapshot cap gate** (log): `snapshot-cap gate: snap=… budgetGn=… gnFull=… fitTurns=… wantTurns=… maxDur=… att=…`.

**Bypass/active:** `ACTIVE_LIMIT=400` (`SNIPER_ACTIVE_LIMIT`), dihitung dari
`state/active_box.txt` (di-push watchdog tiap beberapa menit) + jumlah fire sejak file ditulis.

---

## 6. Keamanan uang & hardening (jangan dihapus)

### 6.1 Wallet open lock — `wallet_lock.mjs` (flock kernel)

```js
export function acquireWalletFlock(address, timeoutMs = 3000) {
  const path = `/tmp/flop-openlock-${address}.flock`
  return new Promise((resolve) => {
    const cp = spawn('flock', ['-n', '-x', path, '-c', 'echo READY; cat >/dev/null'],
                     { stdio: ['pipe', 'pipe', 'ignore'] })
    ...
  })
}
```

- Lock dipegang helper `flock` (util-linux); `isAlive()` menunjukkan apakah helper masih hidup.
- Kalau helper mati → `openFlock.isAlive() === false` → sesi membatalkan sebelum submit.
- Release: hapus dir marker dulu (hanya kalau pid di marker = pid kita), baru `flock` dilepas.
- Dir marker `/tmp/flop-openlock-<wallet>` tetap dipakai sniper sebagai penanda observasi
  (`_open_lock_held`), dengan aturan basi: pid mati, atau pid tak terbaca >600 s → dianggap basi.
- Sniper/boxsniper hanya menghitung lock milik wallet sendiri; `SNIPER_WAITERS` (4) membatasi
  jumlah waiter di belakang pemegang lock.

### 6.2 Lock state (common.mjs) untuk claim/spend/reclaim

- Nama file lock per **basename keystore**: `.claim-<keystore>.lock` (bukan label config) → dua
  config utk wallet sama tetap satu lock.
- Ambil: `writeFileSync(flag:'wx')` dengan payload `{pid, at, token}`.
- Stale takeover: `rename()` flock file ke `<lock>.stale.<pid>.<ts>` (atomik, satu pemenang),
  lalu create baru; kalau rename gagal → kalah (tidak menghapus lock baru).
- `dropLock`: hanya pemilik token (fallback: pid) yang boleh `unlinkSync`.
- Test: `tests/lock-reclaim.test.mjs` (6 proses rebutan stale lock → tepat 1 menang).

### 6.3 Secret & file sensitif

- `secure_fs.mjs` `writeSecretAtomic(file, text)`: tmp unik per-pid, `openSync(tmp,'wx',0o600)`,
  `fchmodSync(fd,0o600)`, lalu `renameSync` → dipakai untuk intent seed (`session_offer.mjs`,
  `session.mjs`).
- Password tidak pernah lewat env di sniper/box: dikirim `--passfile <file 600>`.
  (`batch_timeout_self.mjs`, `nonce_watch.mjs`, `session.mjs`, `reclaim_extra.mjs` dukung `--passfile`.)
- `.gitignore`: pola by-shape (`.keypass*`, `*keystore*.json`, `wallet*.json`, `*.key`, `*.pem`, `.env*`)
  + file runtime (`tip_open.txt`, `tip_settle.txt`, `turn_alert_state.json`, `highcap_miners.json`,
  `spend.py`, `spend_sdk.py`, `claim_job.py`, dst).

### 6.4 Proof miner pra-open (F-03)

`sniper.py` / `session_offer.mjs` memanggil `requestSessionInfoProof()` → `verifyInfoProof(proof,
{ challenge, miner, model, genesis })` (proof.mjs) yang memverifikasi signature sr25519 atas
`"flop-session-info-v1" ‖ challenge(32) ‖ genesis(32) ‖ account(32) ‖ enclave_key(32) ‖
model_identity_hash(32) ‖ ready ‖ image/backend`. Gagal → **tidak** open channel.

### 6.5 Settle proof & status UNKNOWN

- `ok:true` **wajib** proof: channel state dibaca di **finalized head** (`api.at(getFinalizedHead())
  → computeChannel.channels(channelId)`) Closed/Settled, atau settlement punya `txHash` 0x+64 hex.
  Tanpa itu → `ok:false, code:'UNSETTLED_NO_PROOF'` (exit 1).
- Salvage (`offer-session-salvage`) kena aturan sama.
- `session.mjs` timeout → `code:'UNKNOWN'`, `state:'UNKNOWN_TIMEOUT'`; `spend.mjs` dan `push.sh`
  **berhenti** di UNKNOWN (tidak lanjut ke miner lain) sampai direkonsiliasi.
- Channel open tanpa `session` (gagal di info/identity) → dicatat ke `state/orphan-channels.json`
  (`{channelId, at, reason}`) untuk reclaim/drain.

### 6.6 Nonce lane & gate pool (fail-closed)

- Sebelum submit: tunggu `accountNextIndex ≤ chain nonce` (maks 20×1.5 s) → kalau tidak bersih:
  abort `nonce lane still busy`.
- Pool gate: tunggu `own pending === 0` (maks 20×3 s) → kalau masih ada: abort
  `own pending tx still in pool`.
- Setelah 1016 (pool drop) dan setelah wait: kalau chain nonce sudah maju tapi `recoverOpened()`
  tidak menemukan `ChannelOpened` → **refuse resubmit** (jangan kirim ulang offer yang sama).
- `recoverOpened()` scan blok `[max(head−80, headBeforeOpen−1) .. head]` untuk event
  `computeChannel.ChannelOpened` milik account+miner+model.

### 6.7 Claim / spend / reclaim

- `claim.mjs`: 200 tanpa receipt **wajib ada txHash** (flag success saja tidak cukup); status
  regex exact `^(granted?|success|ok|claimed)$`; 409 `nonce_reused` → poll receipt dulu sebelum
  rotasi nonce; lock `'wallet'`.
- `spend.mjs`: `MAX_TRIES` divalidasi (NaN → 3, clamp 50); settle hanya dihitung kalau
  `ok===true` dan `settlement.txHash` 0x+64.
- `reclaim_extra.mjs`: gagal baca `nextFeeMultiplier` → `FEE_MULT_UNKNOWN` exit 3 (fail-closed),
  refresh per-channel: gagal → skip channel `FEE_MULT_STALE`; `IN_BLOCK_UNFINALIZED` → exit 3;
  `NOT_DUE` untuk `settling` yang belum lewat `challengeEnd` (finalized head).
- `transfer.mjs`: timeout → `UNKNOWN` dengan `tx=hash nonce=n`; `FLOP_TX_TIMEOUT_SECONDS`
  divalidasi (10–3600, default 180).
- `sweepbulk.mjs`: timeout → `unknown` (tidak di-retry), balance di-refresh per wallet.
- `flush_nonce.mjs`: mult 1–50, tip ≤ 0.25 FLOP, hanya replace kalau tip > tip tx pending.

### 6.8 Guard lain

- `guard_escrow.py`: hanya menimpa/menghapus override (`maxc 12`) yang ia sendiri pasang
  (`.owner` file); override manual operator dipertahankan.
- `autobump.py`: butuh `--execute` (tanpa itu print & exit 0) — tidak jalan diam-diam.
- `dash.py`: token aksi (`X-Farm-Token` header untuk POST), token view boleh `?t=`; token
  disimpan `sessionStorage` (bukan `localStorage`); clamp `tokens ≤ 1024`, `escrow_cap ≤ 100`;
  helper spend absen → 503.
- `boxes_sync.py`: push chunk 30 KB, decode ke `.new`, **cek md5** sebelum `mv -f` (atomik),
  gagal → tidak restart box, file lokal hilang di-skip.
- `board.html`: semua `${w.name}` lewat `esc()`; `onclick` pakai `data-addr` (bukan string JS).

---

## 7. File & lokasi

| Path | Isi |
|---|---|
| `/tmp/v4/session_offer.mjs`, `session_rules.mjs`, `wallet_lock.mjs`, `secure_fs.mjs`, `proof.mjs` | runtime main (salinan dari repo) |
| `/data/workspace/flop/sniper.py` (juga `/tmp/sniper.py`) | sniper main (systemd `flop-sniper`) |
| `/data/workspace/flop/boxsniper.py` | sniper box (dijalankan tiap box) |
| `/data/workspace/flop/boxsniper.env` | env box (tanpa password) |
| `/data/workspace/flop/state/haul.json` | preset band (dikirim ke box via `boxes_sync`) |
| `/data/workspace/flop/state/maxc_main.txt`, `maxc_box.txt`, `maxc_boxes.json` | konkurensi |
| `/data/workspace/flop/state/tips.json`, `tip_open.txt`, `tip_settle.txt` | tips |
| `/data/workspace/flop/state/txpool.json` | snapshot pool (pending, cap, mult) |
| `/data/workspace/flop/state/orphan-channels.json` | channel open tanpa session (R-02) |
| `/data/workspace/flop/flop_farmOS/tests/*.test.mjs` | test suite (`npm test`) |
| `/etc/systemd/system/flop-sniper.service`, `flop-dash`, `flop-bot`, `flop-tipsync.timer`, `flop-maxc.timer`, `flop-boxsync.timer`, `flop-watchdog.timer`, `flop-guard.timer` | units |

**Repo:** `flop_farmOS/` (kode + docs + tests). Branch `main`.

**Script penting:** `sniper.py`, `boxsniper.py`, `session_offer.mjs`, `session.mjs`, `spend.mjs`,
`claim.mjs`, `reclaim.mjs`, `reclaim_extra.mjs`, `wallet_lock.mjs`, `session_rules.mjs`,
`secure_fs.mjs`, `proof.mjs`, `common.mjs`, `nonce_watch.mjs`, `nonce_guard.mjs`, `transfer.mjs`,
`flush_nonce.mjs`, `sweepbulk.mjs`, `batch_timeout_self.mjs`, `dash.py`, `board.html`,
`maxc_balance.py`, `farm_watchdog.py`, `guard_escrow.py`, `boxes_sync.py`, `box_drain.sh`,
`box_noncewatch.sh`, `restart_bs.sh`, `tips_sync.py`, `tips_push.py`, `sdk_tip_patch.mjs`,
`botd.mjs`.

---

## 8. Deploy & operasi

### 8.1 Menerapkan/mengubah preset band

```bash
# edit state/haul.json (contoh di §2), lalu:
python3 /data/workspace/flop/boxes_sync.py --sync      # push session_offer/rules/lock/boxsniper/haul
systemctl restart flop-sniper                          # main (besoknya baca state/haul.json live)
```

`boxes_sync.py` membandingkan md5 (6 file), push yang beda, restart box hanya kalau semua push ok.

### 8.2 Restart / status layanan (main)

```bash
systemctl is-active flop-sniper flop-dash flop-bot flop-watch flop-turn-alert
systemctl list-timers --all | grep flop
sudo systemctl restart flop-sniper
# bot & sniper bisa butuh ~45 s untuk berhenti (long-poll getUpdates / loop tidur)
```

### 8.3 Cek cepat (health check)

```bash
cd /data/workspace/flop
TZ=Asia/Jakarta date '+%H:%M WIB'
curl -s "http://127.0.0.1:3100/api/board?t=$(cat dash.token)" -o /tmp/b.json
jq -r '"at \(.atWib) blk \(.block) v \(.totals.vouchers) settled \(.totals.settled) active \(.totals.active)",
       (.wallets[]|"\(.name)\t\(.vouchers)\t\(.settled)\t\(.active)")' /tmp/b.json

# 15 menit terakhir: sesi open / sampai turn1 / ok / gagal
grep -h 'offer-opening' logs/snipe-*.log | wc -l
grep -l '"ok":true' logs/snipe-*.log | wc -l

python3 -c "import json;d=json.load(open('state/txpool.json'));print('txpool',d['pending'],'/',d['cap'],'mult',d['mult'])"
cat tip_open.txt tip_settle.txt
jq -r '.recommended, .gp50, .gp50Source, .capBound, .stale' state/tips.json
```

### 8.4 Cek box (contoh satu box)

```bash
INSTABOX_API_KEY=$(jq -r '."muse".instabox_api_key' /data/workspace/instabox-agent/instabox-keys.json)
instabox exec muse --timeout 25 -- bash -lc '
  echo "sessions $(pgrep -fc session_offer.mjs) avail=$(free -m|sed -n 2p|awk "{print \$7}") maxc=$(cat /data/workspace/flop/state/maxc_box.txt)";
  tail -2 /data/workspace/flop/logs/boxsniper.log'
```

Yang normal: `sessions 8–16`, `avail 1,7–4,2 GB`, `maxc=30`, log terakhir < 2 menit
(`fire`/`cand`/`hb`), `boxsniper=1`.

### 8.5 Menjalankan test suite

```bash
cd /data/workspace/flop/flop_farmOS && npm test
# state-lock, money, proof.diff, session-rules, sdk-tip-patch, wallet-lock, lock-reclaim, tips-sync
```

---

## 9. Troubleshooting (gejala → sebab → tindakan)

| Gejala di log | Sebab | Tindakan |
|---|---|---|
| `1010: Invalid Transaction: Transaction has an ancient birth block` / open `Invalid` setelah ~27 s-2 mnt | mortal era habis sebelum masuk blok (pool banjir / tip kalah) | cek `txpool.json` & oracle `globalTipsFlop.p50`; pastikan tip ≥ p50; era default 16/32 (era 64 hanya pernah dicoba saat SPAM_FLOOD — hasil belum bukti). Jangan naikkan tip > HARD_CAP 0.25 tanpa keputusan operator |
| `1016: Immediately Dropped: … limit` | pool penuh (cap 8192) | pool gate akan menunggu & retry; lihat `pend ≥ 7000` → `pool full` log |
| `1014 Priority is too low` | tip di bawah pool | cek tips sync (floor p50×1.5, cap 0.25) |
| `open lock busy: another session holds the wallet open lock` | `SNIPER_WAITERS` habis; sesi lain masih memegang flock | normal sesekali; kalau terus-menerus: cek apakah ada sesi nyangkut (proses lama), lock stale >600 s dianggap basi oleh sniper; `wallet_lock` flock hilang otomatis kalau helper mati |
| `proof invalid: serves …` / `miner info-proof not ready` | miner tak ready / model beda / proof palsu | biarkan; sniper cooldown/blacklist miner 10–30 mnt |
| `UNSETTLED_NO_PROOF` | settle balik tanpa state Closed finalized / txHash | perlakukan sbg UNKNOWN; cek reclaim_extra di channel tersebut |
| `snapshot-cap gate: … auto turns X -> Y` | snapshot miner kecil → turns di-shrink | normal; kalau Y < min_turns → skip (log `skip … > allowance cap`) |
| `nonce lane still busy` / `own pending tx still in pool` | ada tx pending wallet sendiri | tunggu; jangan paksa submit baru |
| Sesi `waiting capacity: free=… n=…` berulang | miner capasitas penuh (banyak agent) | normal saat ramai; sesi akan lanjut saat free>0 / timeout |
| Box avail <800 MB, `hb procs=… lim=0` | mem-gate (RAM) | biarkan; `_mem_cap` + `MEM_FLOOR_MB` menahan fire sampai avail naik |
| rate drop tiba-tiba seluruh fleet | cek 3 hal: `txpool.json` (banjir?), oracle `mempool.status` (`SPAM_FLOOD`?), `maxc_box.txt` (turun?) | jangan ubah era/maxc refleks; tunggu pool reda, atau ukur dulu |

**Aturan main saat kongesti (pelajaran 30 Des):** jangan ubah banyak tuas sekaligus. Kalau
rate turun: (1) cek txpool/SPAM_FLOOD; (2) cek maxc & mem; (3) cek log error dominan; baru
putuskan satu perubahan; tunggu ≥30 menit sebelum menyimpulkan.

---

## 10. Baseline & angka acuan (30 Des 2026)

- Fleet 12 wallet: **vouchers 1.900 · settled 5.941 · active 1.310** (16:41 WIB)
- Pace sehat: **30–44 v/jam** (fleet), 4 jam terakhir ~35/jam
- Per wallet teratas ~170–270 vouchers; total balance ~175.000 FLOP
- Fee burnt seed: 2.382 FLOP (kumulatif)
- Normal: `boxsniper` 1 proses/box, `session_offer` 8–16/box, `txpool` <5.000, mult ≤100×

---

## 11. Rollback & hal-hal yang pernah dicoba lalu dimundurkan

| Eksperimen | Hasil | Status |
|---|---|---|
| `maxc_box 30 → 11` (uji RAM) | fleet −38%; RAM lega tapi throughput turun | **dimundurkan** ke 30 (mem cap sudah menjaga) |
| `maxc_box 11 → 15` | tidak menolong saat kongesti; tidak pernah tercapai penuh | **dimundurkan** ke 30 |
| `SNIPER_HAUL`-based uji preset volume-only di 1 wallet | tidak beda signifikan vs median; 2 jendela uji kena kongesti | **dimundurkan** (file `haul_test.json` dihapus/diabaikan; env `SNIPER_HAUL` dihapus) |
| `FLOP_ERA_OPEN=64 / FLOP_ERA=64` | belum terbukti memperbaiki saat SPAM_FLOOD | **dimundurkan** ke default 16/32 |
| Tip cap 0.06 default lama | di bawah median pool → 1014/UNCONFIRMED | diganti cap 0.25 + floor p50×1.5 |

**Rollback satu perintah:** `git revert <commit>` di repo lalu `boxes_sync.py --sync` +
`systemctl restart flop-sniper`.

---

## 12. Checklist "sehat" sebelum tidur / setelah perubahan

1. `systemctl is-active flop-sniper` = active; `pgrep -fc session_offer.mjs` ≥ 3 (main).
2. `state/txpool.json` pending < ~6.000; mult diketahui.
3. `state/tips.json`: `stale:false`, `recommended.openChannel ≤ 0.25`, `capBound` masuk akal.
4. `tip_open.txt` = planck yang sama dengan `tips.json` (bukan kosong/0).
5. Semua box: `pgrep -fc boxsniper.py` = 1, `session_offer` 5–16, `avail > 800 MB`.
6. `/api/board`: `ageS` kecil (<60), settled naik dalam 30 menit terakhir.
7. Tidak ada `UNSETTLED_NO_PROOF` / `nonce lane still busy` beruntun >5 dalam 15 menit.
8. `npm test` hijau (107 PASS).

---

*Dokumen ini bagian dari repo; setiap perubahan parameter di produksi harus disertai update
tabel di §0 dan §3/§4.*
