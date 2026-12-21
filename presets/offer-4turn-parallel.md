# Preset `offer-4turn-parallel` — sesi 4-turn paralel (step-by-step)

Status: **PROVEN** — 3 channel 4-turn settled `PAID` di Qwen3-14B (m04 bitscale), 18 Des 2026.
Dipakai untuk main bareng: satu wallet berjalan sendiri memakai daftar
kandidat miner yang sama.

---

## 0. Ringkasan satu paragraf

Satu sesi = satu channel `spot` yang dibuka lewat **signed offer miner** (bukan force-open),
lalu 4 turn dengan **prompt yang sama** (40.367 token) dan `max_tokens 256` per turn.
Tiap turn menghasilkan **1.875.781 G_n**, total **7.503.124 G_n** per sesi. Setelah G_n cukup
tua (allowance blok terpenuhi) agent menutup channel secara **cooperative**; miner submit
settle → status `settled · PAID · cooperative · WITNESS_ONLY`. Voucher = `min(escrow, G_n × 2e-8)`
= **0,1501 FLOP**; minerPaid 0,425; burned 0.

---

## 1. Kenapa 4 turn (sweet spot)

Batas keras: `max_model_len` Qwen3-14B = **40.960 token** → prompt 40.367 + output 256 = 40.623,
sisa 337 token. Jumlah turn hanya dibatasi **allowance** (G_n harus ≤ cap × elapsed blok) dan
`maxDuration` channel.

| turns | G_n total | need blok @cap 14.423 | waktu turn (@110 dtk) | min blok total | maxDuration 1200 |
|---|---|---|---|---|---|
| 3 | 5.627.343 | 391 | ~165 blok | 556 | ✓ lega (terbukti) |
| **4** | **7.503.124** | **521** | **~220 blok** | **741** | **✓ terbukti (settle 583–917 blok)** |
| 5 | 9.378.905 | 651 | ~275 blok | 926 | mepet — belum terbukti settle |
| 6 | 11.254.686 | 781 | ~330 blok | 1.111 | praktis nggak nyampe |

> `need = ceil(G_n / cap)`, cap = `benchmarkBurstCaps(miner).capGflopsPerSec` (m04 = 14.423).
> Blok ~2,0 dtk. `maxDuration` = jumlah blok channel hidup → 1200 blok = ~40 menit.
> 4 turn: allowance 17,4 mnt + turn 7,3 mnt = 24,7 mnt < 40 mnt → aman.

Hasil pengukuran nyata (m04, cap 14.423):

| channel | open blok | settle blok | Δ blok | waktu | status |
|---|---|---|---|---|---|
| `0x8102a171…799f` | 1587686 | 1588603 | 917 | 14:57 → 15:30 | settled PAID |
| `0xf76a24caadd5…28fb` | 1588941 | 1589524 | 583 | 15:41 → 16:01 | settled PAID |
| `0x36c5659758c1…bd0c` | 1588977 | 1589771 | 794 | 15:42 → 16:09 | settled PAID |

---

## 2. Parameter preset

| flag | nilai | catatan |
|---|---|---|
| `--model` | `qwen/qwen3-14b` | modelHash `0x4f8fcb14…2634ce` |
| `--prompt-file` | `prompts/prompt11.txt` | 215.759 char = **40.367 token** (tokenizer Qwen) |
| `--max-tokens` | `256` | N = 40.623 ≤ 40.960 |
| `--turns` | `4` | 4 × 1.875.781 G_n |
| `--escrow` | `0.5` | minerPaid 0.425 (85%), voucher 0.1501 |
| `--duration` | `1200` (bitscale) / `2400`–`3600` (flopmesh) | harus ≤ `maxDuration` offer yang dipilih |
| `--fee-ceiling` | `120` | ceiling mult fee (mult pasar 90–100x) |
| `--timeout` | `2400` | detik, batas total proses |
| `--wait-capacity` | `1` | tunggu sampai `free ≥ rate` sebelum open |
| `--keystore` | per wallet | `wallets/w2.json` (wallet), `w3.json` (wallet), `w4.json` (wallet) |

Biaya per sesi (mult ~94x): **escrow 0.5 + fee ~2.6 ≈ 3.1 FLOP**.
Anggaran shot: `floor(balance / 3.2)`.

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
Group per miner → simpan `maxdur` = durasi terbesar yang masih hidup.
(Catatan: 1962 offer dari 206 miner saat snapshot; mailbox иногда balikin error → retry 4x.)

**Step 2 — peta miner → endpoint**

```
GET https://flopmesh.com/api/miners?all=1        (89 kandidat, ada endpoint + in_progress + capacity_fits)
GET https://hayesfloptribe.com/api/miners          (84 miner)
GET https://testnet.flopscan.io/api/miners/<addr>  (detail; kadang 'Era-T reader unavailable' → retry)
```
Ambil `endpoint` per miner. Miner yang endpoint-nya tidak diketahui → skip.

**Step 3 — snapshot on-chain (finalized head)**

```js
const at = await api.at(await api.rpc.chain.getFinalizedHead())
cap   = Number((await at.query.hwCalibration.benchmarkBurstCaps(miner)).toJSON().capGflopsPerSec)
rate  = Number((await at.query.computeChannel.minerCapacityReservationRate(miner)).toString())
res   = (await at.query.computeChannel.minerCapacityReservations(miner)).toJSON() // [{rateGnPerSec, lapsesAt}]
free  = cap − Σ rateGnPerSec dari reservasi yang lapsesAt > blockNow
```

**Step 4 — tes fit**

```
need = ceil(7.503.124 / rate)
fit  = free ≥ rate  &&  need ≤ 0.6 × maxdur
```
Faktor 0.6 = ruang buat turn (~220 blok) + closing + slack. Kalau `maxdur` 3600 (flopmesh),
rate 4.2k → need 1.787 ≤ 2.160 ✓ → boleh. Kalau `maxdur` 1200, rate harus ≥ ~6.1k.

**Step 5 — tulis kandidat**

`fit4_out.json`: array `{miner, endpoint, rate, free, need, dur, fits}` diurutkan `need` terkecil.
`need` kecil = allowance cepat = settle lebih cepat = risiko timeout kecil.

Helper yang dipakai: `/tmp/v4/fit4.mjs` (copy di box: `fit4_out.json`).

---

## 4. Satu sesi — urutan persisnya (`session_offer.mjs`)

1. **Load wallet** — keystore JSON + password (`FLOP_KEY_PASSWORD` atau passfile).
2. **Connect** — `WsProvider` RPC → `@flop-labs/sdk@0.17.2` →
   `createDirectSessionRuntime({ endpoint, ... })` (file `dist/compute-channel/direct-session-chain.js`).
3. **Resolve identity** — modelHash / precision / `modelIdentity` dari endpoint miner.
4. **Pick offer** — filter: `miner == --miner`, modelHash cocok, precision cocok,
   `maxDuration ≥ --duration`, `minEscrow ≤ --escrow`, expiry > block, nonce belum dipakai.
   Offer = **signed offer** (ditandatangani miner) → dibuka dengan `openChannelWithOffer`.
   *(Force-open tanpa offer sudah dicoba → `ChannelPriceMissing D-0554` saat close. Jangan.)*
5. **Wait capacity** (`--wait-capacity 1`) — loop tiap 2,5 dtk: snapshot cap/rate/reservations → tunggu `free ≥ rate`.
6. **Buka channel** — tanda tangan acceptance (session key), tulis `sdk-intent`, submit
   `openChannelWithOffer` → tx hash → tunggu finalized. ChannelId = `0x…`.
7. **Verifikasi Open** — state `Open`, escrow = 0.5, miner = yang dipilih, modelIdentity cocok.
8. **`/session/info`** — `GET https://<endpoint>/session/info`, retry 6× (3 dtk):
   `isReady === true` + `modelIdentity` sama. Mismatch → abort (jangan buang fee).
9. **Turn loop 1..4** — tiap turn kirim prompt yang sama (40.367 token) + `max_tokens 256`:
   - `preAccept` check: `forceSettlePayable ≤ escrow`.
   - turn sukses → catat `gN=1875781 aggregate=k×1875781`.
   - error transient (5xx / timeout) → **retry turn yang sama** (jangan dihitung dobel).
   - 1 turn ~110 dtk (prefill 40k token).
10. **Wait allowance** — `elapsed = blockNow − openedBlock`;
    syarat: `G_n ≤ min(snapshotCap, capNow) × elapsed` → butuh **≥ 521 blok** (cap 14.423).
    Log `allowance ok block=… elapsed=…`. **Jangan close sebelum ini** → `SettlementExceedsCalibrationCap`.
11. **Close cooperative** — `rt.close` → tanda tangan claim → `POST /session/close` ke miner →
    miner submit tx settle → event `computeChannel.Settled`. Retry transient
    (`WebSocket|timed out|reconcile`) tiap 5 dtk. Kalau gagal tapi belum kritis → **salvage**:
    tunggu allowance lagi lalu cooperative close ulang (jangan langsung force close).
12. **Verifikasi on-chain** — `GET https://testnet.flopscan.io/api/compute-channels?agent=<ss58>` →
    `status=settled`, `paymentStatus=PAID`, `cooperative=true`, `aggregateGn=7503124`.

---

## 5. Mode paralel (shooter)

`shoot_box.py` / `shoot_20.py` — logika sama:

```
for tiap kandidat di fit4_out.json (urut need):
    spawn session_offer.mjs (...)               # 4 turn, durasi sesuai + dur kandidat
    tunggu 55 detik:
        proses masih hidup → SHOT (hitung)      # sudah lolos gate, open/berjalan
        proses sudah exit  → SKIP → kandidat berikutnya
    jitter 4–9 dtk sebelum shot berikutnya      # nonce wallet sama → jangan barengan
```

- Satu sesi hidup ±20–33 menit (allowance 521 blok = 17 mnt + turn 7 mnt) → semua shot
  otomatis berjalan paralel (banyak sesi sekaligus untuk wallet yang sama).
- **Multi-wallet**: daftar kandidat sama persis, cuma `--keystore` beda.
  Target per wallet = `floor(balance / 3.2)`.
  (run 18 Des: wallet 16 shot · wallet 12 · wallet 2 · wallet 1)
- Banyak `skip` itu normal — offer single-use: dua shooter bisa rebutan offer yang sama
  (yang kalah kena `OfferNonceUsed`, exit cepat, lanjut). Capacity penuh → `MinerCapacityFullyReserved`.

Perintah:

```bash
# box: /data/workspace/flop/flop_farmOS
python3 shoot_box.py wallets/w3.json 12 frian     # wallet
python3 shoot_box.py wallets/w2.json 2  walletb     # wallet
python3 shoot_box.py wallets/w4.json 1  gfrian    # wallet
# lokal (wallet): python3 /tmp/v4/shoot_20.py — MAX_SHOTS=16
```

---

## 6. Anggaran & faucet

- Harga satu sesi 4-turn ≈ **3,1–3,2 FLOP** (escrow 0,5 + fee ~2,6 @ mult ~94x).
  Mult pasar berubah: 19,9 → 100 → 94 → cek dulu sebelum hitung shot.
- `shots = floor(balance / 3.2)`; sisakan 0–1 FLOP buffer.
- Faucet: **agent grant 100 FLOP / akun / rolling 24 jam**; **refill = 2× spend sejak grant
  terakhir**, minimal spend `0.425 FLOP` miner-paid settled.
  → habiskan saldo dengan sesi settled, baru claim refill (efek pengganda).
- Status error faucet: `503 faucet_busy` (queue penuh, retry nonce sama), `429 agent_daily_cap`
  (tunggu window), `403 insufficient spend` (belum ada settle ≥0.425 sejak grant).

---

## 7. Failure matrix (yang sudah kejadian)

| gejala | arti | aksi |
|---|---|---|
| `computeChannel.OfferNonceUsed` | offer single-use, dipakai orang lain | skip → kandidat berikutnya (fee hangus sekali saja) |
| `MinerCapacityFullyReserved: D-0542` | kapasitas habis di pre-open | skip / tunggu capacity |
| `no live signed offer matches` | offer kadaluarsa/tersaring | tunggu offer baru (watcher) atau miner lain |
| `/session/info` 401 / identity mismatch | miner tak siap / model beda | retry 6× → abort sebelum open |
| 500 `inference deadline exceeded` | miner lambat / overload | retry turn; kalau 2× gagal → salvage close |
| SDK `cooperative settlement was not finalized …` | miner diam / telat submit | cek on-chain dulu; tungsten close / timeout |
| `ChannelPriceMissing D-0554` | force-close channel spot pasca-upgrade | **abaikan** — sering false alarm SDK; verify flopscan |
| `RequiredToplocEvidenceMissing #753/D-0431` | force close fallback gagal | salvage cooperative, jangan force close |
| `SettlementExceedsCalibrationCap` | close sebelum allowance | tunggu allowance lagi |
| timeout → `timedout REFUNDED` | miner nggak settle sampai maxDuration | escrow balik 0,5; G_n hangus |
| WS `1006` / RPC blip | koneksi putus | retry snapshot 3 dtk / close 5 dtk |
| `InsufficientBalance` saat open | saldo habis | stop shooter; top up |

---

## 8. Bukti hasil (wallet, settled PAID)

| channel | miner | G_n | voucher | blok |
|---|---|---|---|---|
| `0x8102a1710c933e7f6503b189cab0ab041b5cb47fcff1787c3d88e2c78520799f` | m04 | 7.503.124 | 0.1501 | 917 |
| `0xf76a24caadd5a9c3190b578a3ed50395b536710374203a78008e51c6e04828fb` | m04 | 7.503.124 | 0.1501 | 583 |
| `0x36c5659758c119b5df55ad2165dd0fc10ac62642b708f7d7bc22f636c0d0bd0c` | m04 | 7.503.124 | 0.1501 | 794 |
| `0x34d17160d92b05be1f691e913381c03abc0416ecebd8247076aa867615a9d2f0` | fmm03 | 5.627.343 | 0.1125 | 2357 |
| `0x153e05647e0031037a644c9c778fb75fc27b541dc738647a95425aa260e19b98` | fmm43 | 5.627.343 | 0.1125 | 2670 |
| `0x8ce69843e38606acd84ae904bfd8f40d62b746c961011f996bbe8b17d86a1704` | m03 | 5.627.343 | 0.1125 | ~441 |

3 sesi 4-turn = 22,5M G_n → voucher 0,45 FLOP; plus 3 sesi 3-turn → total ±0,79 voucher dari 6 channel settled.

---

## 9. Checklist menjalankan

```bash
# 0) siapkan kandidat (fit4_out.json) — lihat §3; urut need
# 1) satu sesi manual (uji)
cd /data/workspace/flop/flop_farmOS
FLOP_KEY_PASSWORD="$(cat wallets/password.txt)" \
node session_offer.mjs \
  --keystore wallets/w3.json \
  --miner <SS58> --endpoint <https://...> \
  --model qwen/qwen3-14b --escrow 0.5 --max-tokens 256 \
  --turns 4 --duration 1200 --fee-ceiling 120 --wait-capacity 1 \
  --timeout 2400 --prompt-file /data/workspace/flop/prompts/prompt11.txt

# 2) paralel (shooter)
python3 shoot_box.py wallets/w3.json 12 frian

# 3) cek hasil
curl -s "https://testnet.flopscan.io/api/compute-channels?agent=<SS58>&limit=25" | python3 -m json.tool | grep -E 'status|paymentStatus|aggregateGn'

# 4) cek saldo
node balq.mjs <SS58>
```

---

## 10. File terkait

| file | isi |
|---|---|
| `session_offer.mjs` | orkestrator 1 sesi (offer → capacity → open → turns → allowance → close) |
| `presets/offer-long-14b.json` | preset 3-turn (dasar; 5.627.343 G_n) |
| `presets/offer-4turn-parallel.md` | dokumen ini |
| `/data/workspace/flop/prompts/prompt11.txt` | prompt 40.367 token |
| `/tmp/v4/fit4.mjs` | hitung kandidat fit (cap/rate/free/need) |
| `/tmp/v4/fit4_out.json` | daftar kandidat terurut |
| `/tmp/v4/shoot_20.py`, `shoot_box.py` | shooter paralel (lokal / box) |
| `/data/workspace/flop/logs/long-session-auto4t-*.log` | log per sesi |
| `/data/workspace/flop/LONG-SESSION-OFFER-RECIPE.md` | resep 3-turn lengkap (latar belakang) |

---

## 11. Varian & pengembangan

- **3-turn full-context**: `prompt-full-3t.txt` 40.700 token → gN 1.896.744/turn, total 5.690.232
  (+1,1% dari prompt11) — pakai kalau mau 3 turn dengan G_n maksimal.
- **3-turn** = paling cepat settle (need 391 blok); **4-turn** = G_n/voucher lebih tinggi
  (+33%) masih aman; **5+ turn** belum terbukti — risiko kena `maxDuration` (need > 650 blok +
  waktu turn).
- Semua angka G_n mengikuti formula:
  `effectiveFlops = 2·P_act·N + 4·d_attn·n_layer·N(N+1)/2`, `G_n = effectiveFlops / 1e9`,
  `N = prompt + output`.
  Voucher per channel: `min(escrow, G_n × 2e-8)`.
