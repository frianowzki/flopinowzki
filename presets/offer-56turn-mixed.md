# Preset `offer-56turn-mixed` — sesi random 5/6 turn, paralel (step-by-step)

Status: **PROVEN** — 5-turn settled `PAID` (9.378.905 G_n → 0,18758 voucher) dan 6-turn
settled `PAID` (11.254.686 G_n → 0,22509 voucher), Qwen3-14B, 19 Des 2026.
Lanjutan dari `offer-4turn-parallel` (4 turn → 0,15006): 5/6 turn memberi **+25% / +50%**
voucher per sesi dengan bahan yang sama (prompt 40.367 token × N turn).

---

## 0. Ringkasan satu paragraf

Satu sesi = satu channel `spot` yang dibuka lewat **signed offer miner** (bukan force-open),
lalu **N turn** (N = 5 atau 6, dipilih acak per shot dengan bobot 70% ke 6) memakai prompt yang
sama (40.367 token) + `max_tokens 256` per turn. Tiap turn = **1.875.781 G_n**:
5 turn = **9.378.905 G_n** → voucher **0,18758**; 6 turn = **11.254.686 G_n** → voucher
**0,22509**. Setelah allowance blok cukup, agent menutup channel secara **cooperative**;
miner submit settle → `settled · PAID`. Voucher = `min(escrow, G_n × 2e-8)`; minerPaid 0,425;
burned 0.

---

## 1. Kenapa 5–6 turn (dan bukan 4 / 7)

Batas keras per turn tetap sama: `max_model_len` Qwen3-14B = **40.960 token** → prompt 40.367 +
output 256 = 40.623 (sisa 337). Konteks **di-reset tiap turn**, jadi jumlah turn tidak dibatasi
panjang prompt — yang membatasi cuma **allowance** (G_n ≤ cap × elapsed blok) dan `maxDuration`
channel.

| turns | G_n total | voucher | need blok @cap 14.4k | need @cap 29.4k | waktu turn (@~110 dtk) |
|---|---|---|---|---|---|
| 4 | 7.503.124 | 0,15006 | 521 | 256 | ~220 blok |
| **5** | **9.378.905** | **0,18758** | 651 | 320 | ~275 blok |
| **6** | **11.254.686** | **0,22509** | 781 | 383 | ~330 blok |
| 7 | 13.130.467 | 0,26261 | 911 | 447 | ~385 blok |

> `need = ceil(G_n / cap)`, cap = `benchmarkBurstCaps(miner).capGflopsPerSec`.
> Syarat fit: `need ≤ dur − 280` (280 blok = ruang closing + slack).

- **5-turn** — terbukti: 5/5 turn sukses, settle PAID, satu sesi ≈ 25 menit.
- **6-turn** — terbukti: 3 channel settled PAID beruntun (0,22509 each).
- **7-turn** — terbukti (20 Des 2026): 7/7 turn → 13.130.467 G_n → 0,26261, settled PAID —
  **hanya** dengan gate ketat (rate ≥ 14.500 · dur 1200 · free ≥ 10× rate), lihat
  [`offer-7turn.md`](offer-7turn.md). Percobaan pertama gagal (6/7 → 502 ×4 → channel `open`)
  karena miner asal-asalan — jangan tembak 7-turn tanpa gate itu.

Karena 6-turn = +50% voucher vs 4-turn tapi cuma +50% durasi, **default sekarang: 70% 6-turn,
30% 5-turn** (biar kalau miner 6-turn lagi rewel, 5-turn tetap jalan).

---

## 2. Parameter preset

| flag | nilai | catatan |
|---|---|---|
| `--model` | `qwen/qwen3-14b` | modelHash `0x4f8fcb14…2634ce` |
| `--prompt-file` | `prompts/prompt-vyn-1..4.txt` | rotasi per shot; 40.367 token (tokenizer Qwen) |
| `--max-tokens` | `256` | 40.367 + 256 = 40.623 ≤ 40.960 |
| `--turns` | **5 atau 6** | random per shot (bobot `--p6`, default 0.7) |
| `--escrow` | `0.5` | minerPaid 0.425 (85%) |
| `--duration` | `1200` / `2400` / `3600` | **harus ≤ `maxDuration` offer** yang dipilih |
| `--fee-ceiling` | `120` | ceiling mult fee (mult pasar 90–100x) |
| `--timeout` | `3600` | 5/6 turn bisa 25–35 menit → jangan pelit (4-turn pakai 2400) |
| `--wait-capacity` | `1` | tunggu `free ≥ rate` sebelum open |
| `--keystore` | per wallet | satu file keystore per wallet |

Biaya per sesi: **escrow 0.5 + fee ~2.6 ≈ 3,1–3,2 FLOP** (sama seperti 4-turn; turn tidak
membuat tx on-chain baru). Anggaran shot: `floor(balance / 3.2)`.

---

## 3. Gate kandidat (sebelum jalan)

Semua langkah ini offline/read-only — nggak ada tx.

**Step 1 — tarik offer 14b dari mailbox**

```
GET https://mailbox.testnet.flop.network/api/session-offers
      ?model=0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce
      &limit=100&offset=0..N
```

Filter per offer: `minEscrow ≤ 5e17` (0.5 FLOP), `maxDuration ≥ 1200`.
Group per miner → `miner_durs.json` = `{ miner: { maxdur, n } }`.

**Step 2 — peta miner → endpoint**

```
GET https://flopmesh.com/api/miners?all=1        → fm_all2.json (endpoint per miner)
```

**Step 3 — snapshot on-chain (finalized head)**

```js
const at = await api.at(await api.rpc.chain.getFinalizedHead())
cap   = Number((await at.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON().capGflopsPerSec)
rate  = Number((await at.query.computeChannel.minerCapacityReservationRate(miner)).toString())
res   = (await at.query.computeChannel.minerCapacityReservations(miner)).toJSON()
free  = cap − Σ rateGnPerSec dari reservasi yang lapsesAt > blockNow
```

**Step 4 — tes fit, dua target G_n terpisah**

`fitN.mjs` generik — argumen: target G_n + path output:

```bash
node fitN.mjs 9378905  /tmp/fit5_out.json     # 5-turn
node fitN.mjs 11254686 /tmp/fit6_out.json     # 6-turn
```

Di dalamnya: `need = ceil(GN / rate)`; `fits = free ≥ rate && need ≤ dur − 280`.
Contoh saat run: **59 kandidat fit 5-turn · 50 kandidat fit 6-turn** (dari 171 miner).

**Step 5 — urutkan**

`fitN_out.json`: array `{miner, endpoint, rate, free, need, dur, nm, fits}` diurutkan `need`
terkecil (allowance cepat → settle cepat → risiko timeout kecil).

---

## 4. Satu sesi — urutan persisnya (`session_offer.mjs`)

1. **Load wallet** — keystore + password (`FLOP_KEY_PASSWORD` atau passfile).
2. **Connect** — `WsProvider` → `@flop-labs/sdk@0.17.2` → `createDirectSessionRuntime`.
3. **Resolve identity** — modelHash / precision / `modelIdentity` dari endpoint miner.
4. **Pick offer** — filter: miner cocok, modelHash cocok, `maxDuration ≥ --duration`,
   `minEscrow ≤ --escrow`, expiry > block, nonce belum dipakai.
   Offer = **signed offer** → `openChannelWithOffer`. (Force-open → `ChannelPriceMissing D-0554`. Jangan.)
5. **Wait capacity** — loop 2,5 dtk sampai `free ≥ rate`.
6. **Buka channel** — ttd acceptance → `sdk-intent` → submit `openChannelWithOffer` →
   tunggu finalized → `channelId = 0x…`.
7. **Verifikasi Open** — state `Open`, escrow 0.5, miner & modelIdentity cocok.
8. **`/session/info`** — retry 6× (3 dtk), `isReady === true` + identity sama.
9. **Turn loop 1..N (N = 5 | 6)** — tiap turn kirim prompt 40.367 token + `max_tokens 256`:
   - `preAccept` check: `forceSettlePayable ≤ escrow`.
   - sukses → `gN=1875781 aggregate=k×1875781`.
   - error transient (5xx / timeout) → **retry turn yang sama** (maks 4×).
   - 1 turn ≈ 70–190 dtk (prefill 40k token).
10. **Wait allowance** — `elapsed = blockNow − openedBlock`; syarat
    `G_n ≤ min(snapshotCap, capNow) × elapsed`:
    5-turn butuh ≥ 651 blok @cap 14.4k (≥ 320 @cap 29.4k), 6-turn ≥ 781 / 383.
    **Jangan close sebelum ini** → `SettlementExceedsCalibrationCap` (G_n hangus).
11. **Close cooperative** — ttd claim → `POST /session/close` ke miner → miner submit settle
    → event `computeChannel.Settled`. Retry transient (`WebSocket|timed out|reconcile`) tiap 5 dtk.
    Gagal non-fatal → **salvage**: tunggu allowance lalu cooperative close ulang
    (cukup pakai turn yang sudah verified — mis. 6 dari 7 turn → settle 11.254.686).
    Jangan langsung force close.
12. **Verifikasi on-chain** — `GET /api/compute-channels?agent=<ss58>` →
    `status=settled`, `paymentStatus=PAID`, `cooperative=true`, `aggregateGn` sesuai.

---

## 5. Mode paralel — `shoot_mix.py` (shooter random 5/6)

Logika inti:

```
tiap iterasi:
    turns = 6 dengan probabilitas p6 (default 0.7), selain itu 5
    ambil kandidat berikutnya dari fit{turns}_out.json (round-robin, urut need)
    spawn session_offer.mjs --turns {turns} --duration {cand.dur} --timeout 3600 ...
    tunggu 55 detik:
        proses masih hidup → SHOT (dihitung)   # lolos gate, open/berjalan
        proses sudah exit  → SKIP → kandidat berikutnya (langsung, tanpa jitter)
    jitter 4–9 dtk sebelum shot berikutnya      # nonce wallet sama → jangan barengan
```

- Satu sesi hidup ±25–35 menit → semua shot otomatis jalan paralel.
- **Multi-wallet**: daftar kandidat sama persis, cuma keystore beda; masing-masing wallet
  punya shooter sendiri (1 proses per wallet).
- Banyak **skip** itu normal: offer single-use → dua shooter rebutan offer sama
  (`OfferNonceUsed`), atau mailbox belum punya offer hidup (`no live signed offer`).
  Saat run campuran: skip ±65% (27× no live offer + 11× OfferNonceUsed per beberapa puluh shot).
- Target: `--max-shots 80` per wallet ≈ ±80–90 menit (1 shot/menit).

Perintah:

```bash
# box: cwd /data/workspace/flop/flop_farmOS, list di /data/workspace/flop/fit5_out.json + fit6_out.json
python3 shoot_mix.py --keystore wallets/<wallet>.json --password-file wallets/password.txt \
  --max-shots 80 --tag mix-<label> --p6 0.7 \
  --list5 /data/workspace/flop/fit5_out.json --list6 /data/workspace/flop/fit6_out.json \
  --cwd /data/workspace/flop/flop_farmOS >> /data/workspace/flop/logs/shoot-mix-<label>.log 2>&1 &

# lokal: list di /tmp/fit5_out.json + /tmp/fit6_out.json, cwd /tmp/v4 (default)
python3 shoot_mix.py --keystore /data/workspace/flop/wallet.json --password-file /data/workspace/flop/.keypass \
  --max-shots 80 --tag mix-main --p6 0.7 >> /data/workspace/flop/logs/shoot-mix-main.log 2>&1 &
```

Log: `logs/shoot-mix-<label>.log` (baris `shot n/max -> <tag>` / `skip <tag>`),
per-sesi: `logs/long-session-<tag>-<turns>t-<n>-<miner>-<dur>.log`, hasil akhir 1 baris JSON
(`{"ok":true,...,"gn":"11254686",...}`).

---

## 6. Anggaran & faucet

- Satu sesi 5/6-turn ≈ **3,1–3,2 FLOP** (escrow 0,5 + fee ~2,6 @ mult ~100x).
  Mult pasar berubah-ubah (20 → 100 → 94): cek `fees.mjs --json` dulu sebelum hitung shot.
- `max_shots = floor(balance / 3.2)`; sisakan 1–2 FLOP buffer.
- Faucet: **agent grant 100 FLOP / akun / rolling 24 jam**; **refill = 2× spend** sejak grant
  terakhir (minimal spend 0,425 FLOP miner-paid settled).
- Error faucet: `503 faucet_busy` (retry nonce sama), `429 agent_daily_cap` (tunggu window),
  `403 insufficient spend` (belum ada settle ≥ 0.425 sejak grant).
- Sesi gagal (timeout / 502): escrow 0.5 ke-lock sampai `maxDuration` lewat → timeout →
  refund 0.5; tapi tx timeout sendiri kena fee (~1.2) > escrow → praktis nggak dikejar.
  Anggap biaya hangus.

---

## 7. Failure matrix (yang sudah kejadian)

| gejala | arti | aksi |
|---|---|---|
| `computeChannel.OfferNonceUsed` | offer single-use, kepakai shooter lain | skip → kandidat berikutnya |
| `no live signed offer matches (escrow/duration/model)` | offer habis/expired | skip; tunggu offer baru / miner lain |
| `MinerCapacityFullyReserved: D-0542` | kapasitas habis saat pre-open | skip / `--wait-capacity 1` |
| `/session/info` 401 / identity mismatch | miner belum siap | retry 6× → abort sebelum open |
| `turn N attempt k failed (retrying): … → 502` | miner endpoint ngadat | retry turn (maks 4×) → kalau tetap gagal: salvage |
| `turn N failed after 4 attempts` | turn tak pernah sukses | salvage: settle turn yang sudah verified (G_n parsial!) |
| `salvage failed: cooperative close and reconciliation failed` | salvage kebentur WS putus | cek on-chain; kalau tetap `open` → tunggu timeout (G_n hangus) |
| `Transaction outcome unconfirmed (…); reconcile finalized state` | tx close belum pasti | jangan langsung ulang; cek flopscan dulu |
| `SettlementExceedsCalibrationCap` | close sebelum allowance | tunggu allowance lagi (salvage) |
| `ChannelPriceMissing D-0554` | force-close spot pasca-upgrade | **abaikan** — sering false alarm SDK; verify flopscan |
| `TurnTimeoutError` / `turn 0 timed out after 255001ms` | miner lambat banget | biarkan retry; kalau gagal → salvage |
| WS `1006` / RPC blip | koneksi putus (sering di jam sibuk) | client retry snapshot 3 dtk; sesi tetap jalan |
| timeout → `timedout REFUNDED` | miner nggak settle sampai maxDuration | escrow balik 0.5; G_n hangus |
| `InsufficientBalance` saat open | saldo habis | stop shooter; top up |

Kasus khusus **7-turn** (jangan diulang): 6/7 turn verified → turn 7 `502` ×4 → salvage
`allowance ok` → WS `1006` pas cooperative close → “salvage failed” → channel tetap `open`
lewat deadline → 11,25 jt G_n hangus. Penyebab: miner 502 + WS putus di saat yang sama.

---

## 8. Bukti hasil (settled PAID, Qwen3-14B)

| sesi | turn | G_n | voucher | status |
|---|---|---|---|---|
| 5-turn | 5 | 9.378.905 | 0,18758 | settled PAID · cooperative · block 1641692 · 25 menit |
| 6-turn | 6 | 11.254.686 | 0,22509 | settled PAID · 3× beruntun (23:12–23:16 WIB) |
| 7-turn | 6/7 | 11.254.686 | — | **gagal** (minggu yang sama, lihat §7) |

Detail 5-turn (satu sesi, 5/5 turn): durasi turn 70 / 73 / 148 / 138 / 187 dtk,
total sesi 1.516 dtk (~25 mnt), settle cooperative tepat setelah allowance ok.

---

## 9. Checklist menjalankan

```bash
# 0) refresh offer + endpoint, hitung fit 5 & 6 turn
node fitN.mjs 9378905  /tmp/fit5_out.json
node fitN.mjs 11254686 /tmp/fit6_out.json

# 1) uji 1 sesi manual (opsional, 5-turn dulu biar cepat)
FLOP_KEY_PASSWORD="$(cat wallets/password.txt)" \
node session_offer.mjs --keystore wallets/<wallet>.json \
  --miner <SS58> --endpoint <https://...> \
  --model qwen/qwen3-14b --escrow 0.5 --max-tokens 256 \
  --turns 5 --duration 1200 --fee-ceiling 120 --wait-capacity 1 \
  --timeout 3600 --prompt-file /data/workspace/flop/prompts/prompt-vyn-1.txt

# 2) paralel random 5/6 (satu shooter per wallet)
python3 shoot_mix.py --keystore wallets/<wallet>.json --password-file wallets/password.txt \
  --max-shots 80 --tag mix-<label> --p6 0.7 \
  --list5 /data/workspace/flop/fit5_out.json --list6 /data/workspace/flop/fit6_out.json

# 3) cek hasil
curl -s "https://testnet.flopscan.io/api/compute-channels?agent=<SS58>&limit=25" \
  | python3 -m json.tool | grep -E 'status|paymentStatus|aggregateGn'

# 4) cek saldo & voucher
node balq.mjs <SS58>
```

---

## 10. File terkait

| file | isi |
|---|---|
| `session_offer.mjs` | orkestrator 1 sesi (offer → capacity → open → N turn → allowance → close/salvage) |
| `presets/offer-4turn-parallel.md` | preset dasar 4-turn (7.503.124 G_n → 0,15006) |
| `presets/offer-56turn-mixed.md` | dokumen ini |
| `/tmp/v4/fitN.mjs` | hitung kandidat fit untuk target G_n sembarang |
| `/tmp/v4/fit5_out.json`, `/tmp/fit6_out.json` | daftar kandidat 5-turn / 6-turn (urut need) |
| `/tmp/v4/shoot_mix.py` | shooter paralel random 5/6 (weighted `--p6`) |
| `/data/workspace/flop/prompts/prompt-vyn-{1..4}.txt` | 4 prompt 40.367 token, rotasi per shot |
| `/data/workspace/flop/logs/shoot-mix-*.log` | log shooter |
| `/data/workspace/flop/logs/long-session-<tag>-5t|6t-*.log` | log per sesi (JSON di baris akhir) |

---

## 11. Varian & pengembangan

- **`--p6` tuning**: 0.7 default; `0.9` kalau miner 6-turn lagi sehat (mayoritas settle
  0,22509); `0.5` kalau 6-turn banyak gagal.
- **Adaptif per miner**: pilih `turns` menurut `need` kandidat (`need6 ≤ dur−280` → 6-turn,
  `need5 ≤ dur−280` tapi 6 nggak → 5-turn).
- **6-turn = batas aman tanpa gate**; 7-turn sudah terbukti dengan gate ketat → `offer-7turn.md`.
- Semua angka G_n mengikuti formula:
  `effectiveFlops = 2·P_act·N + 4·d_attn·n_layer·N(N+1)/2`, `G_n = effectiveFlops / 1e9`,
  `N = prompt + output`. Voucher per channel: `min(escrow, G_n × 2e-8)`.
