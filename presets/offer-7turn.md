# Preset `offer-7turn` — sesi 7 turn (gate ketat: rate tinggi · dur 1200 · headroom)

Status: **PROVEN** — 7/7 turn, `settled PAID` · 13.130.467 G_n → voucher **0,26261**
(Qwen3-14B, 20 Des 2026, allowance ok blok 1.662.680 elapsed 889, cooperative, minerPaid 0,425).
Lanjutan dari `offer-56turn-mixed` (5/6 turn): 7 turn = **+16,6%** voucher vs 6-turn dengan bahan
yang sama (prompt 40.367 token × 7 turn).

> Preset ini **lebih ketat** dari 5/6 turn: miner wajib **rate tinggi**, **durasi offer 1200**,
> dan **headroom kapasitas** (free ≫ rate). Tanpa tiga syarat itu, 7-turn rapuh — terbukti gagal
> sekali (6/7 turn lalu 502 ×4 → channel `open` sampai deadline, 11,25 jt G_n hangus).

---

## 0. Ringkasan satu paragraf

Satu sesi = satu channel `spot` yang dibuka lewat **signed offer miner** (bukan force-open),
lalu **7 turn** memakai prompt yang sama (40.367 token) + `max_tokens 256` per turn. Tiap turn =
**1.875.781 G_n**: 7 turn = **13.130.467 G_n** → voucher **0,26261** = `min(escrow, G_n × 2e-8)`.
Setelah allowance blok cukup (need = ceil(13.130.467 / rate) blok, 770–908 pada rate 14,4–17k),
agent menutup channel secara **cooperative** → miner submit settle → `settled · PAID`.
minerPaid 0,425 · burned 0.

---

## 1. Kenapa 7 turn butuh aturan lebih ketat

Batas keras per turn tetap sama: `max_model_len` Qwen3-14B = **40.960 token** → prompt 40.367 +
output 256 = 40.623 (sisa 337). Konteks **di-reset tiap turn**, jadi jumlah turn tidak dibatasi
panjang prompt — yang membatasi cuma **allowance** (G_n ≤ cap × elapsed blok) dan `maxDuration`
channel.

| turns | G_n total | voucher | need @14.027 | need @14.774 | need @17.054 | sisa blok (dur 1200) @14,7k |
|---|---|---|---|---|---|---|
| 4 | 7.503.124 | 0,15006 | 535 | 508 | 440 | — |
| 5 | 9.378.905 | 0,18758 | 669 | 635 | 550 | — |
| 6 | 11.254.686 | 0,22509 | 803 | 762 | 660 | — |
| **7** | **13.130.467** | **0,26261** | **937** | **889** | **770** | **311 blok (≈ 9 mnt)** |
| 8 | 15.006.248 | 0,30012 | 1070 | 1016 | 880 | tidak muat di dur 1200 |

> `need = ceil(G_n / rate)`, rate = `minerCapacityReservationRate(miner)`.
> Syarat fit lama (5/6 turn): `need ≤ dur − 280` (280 blok = ruang closing + slack).
> Untuk 7 turn syarat itu **tidak cukup** — perlu 3 lapis gate tambahan:

**Aturan ketat 7-turn (semua wajib):**

1. **`maxDuration == 1200`** — persis 1200 (bukan 2400/3600; itu domain 8-turn).
2. **`rate ≥ 14.500`** G_n/s (need ≤ 906). Ideal ≥ 15.000 (m01 17.054 → need 770, slack 430 blok).
3. **Headroom: `free ≥ 10 × rate`** (≥ 145.000 G_n/s pada rate 14,5k). `free ≥ rate` saja tidak cukup —
   headroom besar yang membuat reservation cepat dapat & settle tidak ngantri.
4. `need ≤ dur − 280` (implisit dari 1+2: need ≤ 920).
5. **`in_progress ≤ 20`** di flopmesh (fleet padat = settle lag 20+ menit).
6. **Reliability ≥ 60%**: `settledCount / (settledCount + timeoutCount)`, `settledCount ≥ 1.000`.
7. **Offer hidup**: mailbox `expiry > block`, `minEscrow ≤ 0.5`, `maxTurns ≥ 7`, modelHash 14b.
8. **Skip miner yang sudah 502 di turn 7** (mis. `flop-mining-24.thefmdev.com` — pelaku kegagalan
   pertama). Miner thefmdev lain yang belum pernah gagal di turn 7 tetap boleh.

Ringkasan gate dalam satu baris:

```js
c.fits && c.dur === 1200 && c.rate >= 14500 && c.free >= 10 * c.rate
  && c.need <= c.dur - 280 && inProgress <= 20 && reliability >= 0.60
```

Hasil scan 20 Des 05:41 WIB (188 miner ber-offer ≥ 1200@0.5): `fitN` 13.130.467 → 40 fit+endpoint
→ filter ketat → **8 kandidat dur 1200** → shortlist:

| miner | endpoint | rate | need | free (×rate) | in_progress | rel settled |
|---|---|---|---|---|---|---|
| `5Eeo7n…` | m01-flop.quantnode.xyz | 17.054 | 770 | 51.162 (3×) | 60 ⚠ | 73% |
| `5CWwEZW…` | flop-mining-25.thefmdev.com | 14.774 | 889 | 206.837 (14×) | 14 ✓ | 62% |
| `5EPiMUa…` | flop-mining-23.thefmdev.com | 14.641 | 897 | 248.923 (17×) | 24 | 57% |
| `5CLjNw…` | flop-mining-27.thefmdev.com | 14.468 | 908 | 188.115 (13×) | 24 | 70% |
| `5GWQdno…` | m07-flop.quantnode.xyz | 14.671 | 895 | 58.706 (4×) | 58 ⚠ | 74% |

**Pick yang terbukti**: `flop-mining-25.thefmdev.com` (rate 14.774 · need 889 · free 206.837 ·
in_progress 14) — dipilih karena rate tinggi + headroom 14× + fleet lengang.
(m01 rate paling tinggi, tapi `in_progress 60` = padat → settle bisa telat; hanya cadangan.)

---

## 2. Parameter preset

| flag | nilai | catatan |
|---|---|---|
| `--model` | `qwen/qwen3-14b` | modelHash `0x4f8fcb14…2634ce` |
| `--prompt-file` | `prompts/prompt-vyn-1..4.txt` | rotasi per shot; 40.367 token (tokenizer Qwen) |
| `--max-tokens` | `256` | 40.367 + 256 = 40.623 ≤ 40.960 |
| `--turns` | **7** | 7 × 1.875.781 = 13.130.467 G_n |
| `--escrow` | `0.5` | minerPaid 0.425 (85%), voucher 0,26261 |
| `--duration` | **`1200`** (wajib, persis) | harus = `maxDuration` offer yang dipilih — offer dur 2400/3600 **ditolak** |
| `--fee-ceiling` | `120` | ceiling mult fee (mult pasar 90–100x) |
| `--timeout` | `3600` | sesi 7-turn ±25–45 menit (retry turn bisa lama) |
| `--wait-capacity` | `1` | tunggu `free ≥ rate` sebelum open |
| `--keystore` | per wallet | satu file keystore per wallet |

Biaya per sesi: **escrow 0.5 + fee ~2.6 ≈ 3,1–3,2 FLOP** (sama seperti 4/6 turn; turn tidak
membuat tx on-chain baru). Anggaran: `floor(balance / 3.2)`.

---

## 3. Gate kandidat (sebelum jalan)

Semua langkah ini offline/read-only — nggak ada tx.

**Step 1 — tarik offer 14b dari mailbox**

```
GET https://mailbox.testnet.flop.network/api/session-offers
      ?model=0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce
      &limit=100&offset=0..N
```

Filter per offer: `minEscrow ≤ 5e17` (0.5 FLOP), `maxDuration ≥ 1200`, `maxTurns ≥ 7`.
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

**Step 4 — tes fit 7 turn**

```bash
node fitN.mjs 13130467 /tmp/fit7_out.json     # 7-turn
```

Di dalamnya: `need = ceil(13130467 / rate)`; `fits = free ≥ rate && need ≤ dur − 280`.

**Step 5 — filter ketat 7-turn** (di atas `fits`):

```js
const strict = fits.filter(c =>
  c.dur === 1200 && c.rate >= 14500 && c.free >= 10 * c.rate && c.need <= 920)
```

lalu cek `in_progress ≤ 20` (flopmesh) & `reliability ≥ .60` (mailbox `onChainFacts`) &
offer masih hidup (expiry > block). Urutkan `need` terkecil → `free` terbesar.

**Step 6 — cek offer hidup tepat sebelum tembak** (offer rotate tiap beberapa menit):

```bash
curl -s "https://mailbox.testnet.flop.network/api/session-offers?miner=<SS58>&limit=5" \
  | python3 -c "import sys,json; j=json.load(sys.stdin); print(len(j.get('data') or []))"
```

Harus > 0. Kalau 0 → tunggu/poll (lihat §5) atau pindah kandidat.

---

## 4. Satu sesi — urutan persisnya (`session_offer.mjs`)

1. **Load wallet** — keystore + password (`FLOP_KEY_PASSWORD` atau passfile).
2. **Connect** — `WsProvider` → `@flop-labs/sdk@0.17.2` → `createDirectSessionRuntime`.
3. **Resolve identity** — modelHash / precision / `modelIdentity` dari endpoint miner.
4. **Pick offer** — filter: miner cocok, modelHash cocok, `maxDuration ≥ --duration` (1200),
   `minEscrow ≤ --escrow`, expiry > block, nonce belum dipakai → `openChannelWithOffer`.
5. **Wait capacity** — loop 2,5 dtk sampai `free ≥ rate`.
6. **Buka channel** — ttd acceptance → `sdk-intent` → submit `openChannelWithOffer` →
   tunggu finalized → `channelId = 0x…`.
7. **Verifikasi Open** — state `Open`, escrow 0.5, miner & modelIdentity cocok.
8. **`/session/info`** — retry 6× (3 dtk), `isReady === true` + identity sama.
   (run sukses: 4× `isReady:false`, attempt ke-5 baru OK — jangan menyerah di attempt 4.)
9. **Turn loop 1..7** — tiap turn kirim prompt 40.367 token + `max_tokens 256`:
   - sukses → `gN=1875781 aggregate=k×1875781`.
   - error transient (5xx / timeout) → **retry turn yang sama** (maks 4×, jarak 6 dtk).
   - 1 turn ≈ 60–170 dtk (prefill 40k token; ada retry).
10. **Wait allowance** — `elapsed = blockNow − openedBlock`; syarat
    `G_n ≤ min(snapshotCap, capNow) × elapsed`. Untuk 7-turn: need = **770–908 blok**
    (rate 14,5–17k). **Jangan close sebelum ini** → `SettlementExceedsCalibrationCap` (G_n hangus).
11. **Close cooperative** — ttd claim → `POST /session/close` → miner submit settle →
    event `computeChannel.Settled`. Retry transient (`WebSocket|timed out|reconcile`) tiap 5 dtk.
    Gagal non-fatal → **salvage**: tunggu allowance lalu cooperative close ulang (cukup pakai
    turn yang sudah verified — mis. 6 dari 7 → settle 11.254.686). Jangan langsung force close.
12. **Verifikasi on-chain** — `GET /api/compute-channels?agent=<ss58>` →
    `status=settled`, `paymentStatus=PAID`, `cooperative=true`, `aggregateGn=13130467`.

---

## 5. Cara menembak — 1 sesi (poll offer → launch)

Offer di mailbox expire dalam beberapa menit dan di-rotate. Pola yang bekerja: poll mailbox tiap
~4 dtk untuk kandidat berurutan; begitu ada offer hidup → spawn `session_offer.mjs`; kalau proses
mati < 15 dtk (kalah cepat: `no live signed offer`, `OfferNonceUsed`) → lanjut kandidat berikutnya,
ulang.

```bash
# contoh langsung (miner + endpoint dari shortlist §1)
FLOP_KEY_PASSWORD="$(cat /data/workspace/flop/.keypass)" \
FLOP_STATE=/data/workspace/flop FLOP_RPC=https://testnet.flop.network FLOP_RPC_TIMEOUT_MS=90000 \
node session_offer.mjs --keystore /data/workspace/flop/wallet.json \
  --miner <SS58> --endpoint <https://...> --model qwen/qwen3-14b \
  --escrow 0.5 --max-tokens 256 --turns 7 --timeout 3600 --duration 1200 \
  --fee-ceiling 120 --wait-capacity 1 \
  --prompt-file /data/workspace/flop/prompts/prompt-vyn-1.txt
```

Poller (dipakai saat run sukses): 5 kandidat shortlist di atas, poll mailbox tiap 4 dtk,
launch, cek 15 dtk apakah masih hidup → `LAUNCHED` atau lanjut kandidat. Deadline 25 menit.

Shooter paralel untuk beberapa shot (opsional, 1 shot per putaran lebih aman untuk 7-turn):

```bash
python3 shoot_nt.py --keystore wallets/<wallet>.json --password-file wallets/password.txt \
  --turns 7 --max-shots <N> --tag t7-<label> --list /data/workspace/flop/fit7_out.json
```

Per-shot log: `logs/long-session-<tag>-7t-<n>-<miner6>-<dur>.log`; hasil akhir 1 baris JSON
(`{"ok":true,…,"gn":"13130467",…}`).

---

## 6. Anggaran & faucet

- Satu sesi 7-turn ≈ **3,1–3,2 FLOP** (escrow 0,5 + fee ~2,6 @ mult ~100x). Cek `fees.mjs --json`
  dulu (mult 20→100 berubah-ubah).
- `max_shots = floor(balance / 3.2)`; sisakan 1–2 FLOP buffer.
- Faucet: **agent grant 100 FLOP / akun / rolling 24 jam**; **refill = 2× spend** sejak grant
  terakhir (minimal spend 0,425 FLOP miner-paid settled).
- Error faucet: `503 faucet_busy` (retry nonce sama), `429 agent_daily_cap` (tunggu window),
  `403 insufficient spend` (belum ada settle ≥ 0.425 sejak grant).
- Sesi gagal (timeout / 502): escrow 0.5 ke-lock sampai `maxDuration` lewat → timeout → refund 0.5;
  tx timeout kena fee (~1,2) > escrow → praktis nggak dikejar. Anggap biaya hangus.

---

## 7. Failure matrix (yang sudah kejadian di 7-turn)

| gejala | arti | aksi |
|---|---|---|
| `no live signed offer matches (escrow/duration/model)` | offer habis/expired saat launch | skip → poll lagi / kandidat berikutnya |
| `computeChannel.OfferNonceUsed` | offer single-use, kepakai orang lain | skip → kandidat berikutnya |
| `/session/info` `isReady:false` × N | miner belum siap | retry 6× (3 dtk) — run sukses: attempt 5 OK |
| `turn N attempt k failed: … 500 {"error":"TypeError: fetch failed"}` | endpoint miner ngadat sesaat | retry turn yang sama (maks 4×) — run sukses: turn 3 & 5 selamat |
| `turn N failed after 4 attempts` | turn tak pernah sukses | salvage: settle turn yang sudah verified (G_n parsial) |
| WS `1006` di tengah turn / close | RPC blip (sering di jam sibuk) | snapshot retry 3 dtk; turn molor (106–118 dtk) tapi lanjut |
| `SettlementExceedsCalibrationCap` | close sebelum allowance | tunggu allowance lagi (salvage) |
| `CutoffExceeded`/timeout → `timedout REFUNDED` | miner nggak settle sampai maxDuration | escrow balik 0.5; G_n hangus |
| **7-turn gagal total** (kejadian pertama): 6/7 turn → turn 7 `502` ×4 → salvage `allowance ok` → WS `1006` pas cooperative close → `salvage failed` → channel `open` lewat deadline | miner 502 + WS putus bersamaan | channel sekarang masih `open` (escrow 0,5 ke-lock); jangan ulangi di miner yang sama |

Pelajaran: 7-turn **butuh** miner dengan rate tinggi + free headroom (§1 aturan 2–4) dan retry
sabar; kalau miner 502 di turn 7 → salvage; jangan asal pindah miner yang belum lolos gate.

---

## 8. Bukti hasil (settled PAID, Qwen3-14B, 20 Des 2026)

| item | nilai |
|---|---|
| miner | `5CWwEZW51i…` — flop-mining-25.thefmdev.com (rate 14.774 · need 889 · free 206.837) |
| channel | `0xa5ac400761d6e6…f7e17` · open block 1.661.784 |
| turns | 7/7 — per turn 1.875.781 G_n |
| turn times | 68,3 · 106,2 · 118,5 · 59,5 · 168,7 · 73,0 · 94,8 dtk (turn 2–5 kena retry) |
| allowance | `ok block=1662680 elapsed=889 gn=13130467 cap=14774` |
| hasil | **aggregateGn 13.130.467 → voucher 0,26260934** · cooperative · minerPaid 0,425 · burned 0 |
| total waktu | 1.489.887 ms ≈ 24,8 menit |

---

## 9. Checklist menjalankan

```bash
# 0) refresh offer + endpoint, hitung fit 7 turn
node fitN.mjs 13130467 /tmp/fit7_out.json
# 1) filter ketat (jalankan di python/node): dur==1200, rate>=14500, free>=10*rate, need<=920
# 2) cek in_progress<=20 + reliability>=0.60 + offer hidup
# 3) 1 sesi: poll offer → launch session_offer.mjs --turns 7 --duration 1200 …
# 4) cek hasil: curl "https://testnet.flopscan.io/api/compute-channels?agent=<SS58>&limit=25" | grep -E 'status|paymentStatus|aggregateGn'
# 5) cek saldo & voucher: node balq.mjs <SS58>
```

---

## 10. File terkait

| file | isi |
|---|---|
| `session_offer.mjs` | orkestrator 1 sesi (offer → capacity → open → N turn → allowance → close/salvage) |
| `presets/offer-4turn-parallel.md` | preset dasar 4-turn (7.503.124 G_n → 0,15006) |
| `presets/offer-56turn-mixed.md` | preset 5/6 turn (9.378.905 / 11.254.686 G_n) |
| `presets/offer-7turn.md` | dokumen ini |
| `fitN.mjs` | hitung kandidat fit untuk target G_n sembarang |
| `fit7_out.json` | daftar kandidat 7-turn (urut need) |
| `shoot_nt.py` | shooter N-turn (dipakai untuk 7 turn) |
| `prompts/prompt-vyn-{1..4}.txt` | 4 prompt 40.367 token, rotasi per shot |
| `logs/long-session-<tag>-7t-*.log` | log per sesi (JSON di baris akhir) |

---

## 11. Varian & pengembangan

- **8-turn** (15.006.248 G_n → voucher 0,30012): di dur 1200 tidak muat (need ≥ 1.016 blok sisa
  184 blok → mustahil). Secara aritmetika cuma cocok di miner **dur 3600 rate ~4,6–4,7k**
  (need ~3.200/3.600, tunggu allowance ~1,5 jam) — belum terbukti, risiko tinggi. Coba setelah
  semua di atas stabil.
- **Adaptif**: kalau ada dua kandidat, pilih yang `free/rate` terbesar dulu (headroom > need kecil).
- **Jangan** pakai `--duration 2400/3600` untuk 7-turn — aturan preset ini kunci `dur == 1200`.
- Semua angka G_n mengikuti formula:
  `effectiveFlops = 2·P_act·N + 4·d_attn·n_layer·N(N+1)/2`, `G_n = effectiveFlops / 1e9`,
  `N = prompt + output`. Voucher per channel: `min(escrow, G_n × 2e-8)`.
