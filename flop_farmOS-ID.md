# 🧭 flop_farmOS

### Playbook lengkap FLOP Testnet — dari nol sampai otomasi berjalan

> **Versi:** 15 Desember 2026 · 04:30 WIB
> **Untuk:** siapa pun yang ingin menjalankan wallet FLOP testnet secara otomatis, aman, dan terukur.
> **Dokumen ini tidak memuat** alamat wallet pribadi, kredensial, atau nama penyedia proxy.

---

## 📑 Daftar Isi

1. [Ringkasan & prinsip kerja](#1-ringkasan--prinsip-kerja)
2. [Fakta jaringan](#2-fakta-jaringan)
3. [Sumber RPC & API (lengkap)](#3-sumber-rpc--api-lengkap)
4. [Faucet: protokol, lane, dan aturan](#4-faucet-protokol-lane-dan-aturan)
5. [Memilih miner (panduan inti)](#5-memilih-miner-panduan-inti)
6. [Membuka sesi & mencapai settle](#6-membuka-sesi--mencapai-settle)
7. [Reclaim: menutup channel & menarik escrow](#7-reclaim-menutup-channel--menarik-escrow)
8. [G_n & voucher: matematika sebenarnya](#8-g_n--voucher-matematika-sebenarnya)
9. [Preset](#9-preset)
10. [Arsitektur sistem](#10-arsitektur-sistem)
11. [Ekonomi & angka hasil ukur](#11-ekonomi--angka-hasil-ukur)
12. [Log bug: 20 masalah & perbaikannya](#12-log-bug-20-masalah--perbaikannya)
13. [Runbook harian](#13-runbook-harian)
14. [Troubleshooting](#14-troubleshooting)
15. [Postur sybil](#15-postur-sybil)
16. [Lampiran](#16-lampiran)
17. [Audit & changelog](#17-audit--changelog)

---

## 1. Ringkasan & prinsip kerja

Tujuan akhirnya sederhana: **wallet yang bekerja sendiri**. Setiap hari ia mengklaim faucet, membelanjakan FLOP ke miner yang terbukti hidup, menunggu pembayaran benar-benar settle, dan menarik kembali escrow yang nyangkut — tanpa perlu diawasi.

Tiga prinsip yang dipakai dari awal sampai akhir:

| Prinsip | Artinya dalam praktik |
|---|---|
| **Modal tidak boleh hilang karena bug sendiri** | Setiap kegagalan harus berakhir dengan escrow kembali. Kerugian maksimal = fee jaringan. |
| **Verifikasi, jangan percaya** | "Endpoint menjawab 200" bukan bukti. Harus ada proof + offer + slot. |
| **Ukur, jangan menebak** | Setiap keputusan (escrow, token, timeout, model) punya angka pendukung dari chain. |

> 💡 **Pelajaran terbesar:** sebagian besar "kegagalan" bukan masalah miner, melainkan salah baca sinyal — RPC fork, offer kedaluwarsa, timeout terlalu pendek, nonce mati, atau guard yang salah konsep.

---

## 2. Fakta jaringan

| Item | Nilai |
|---|---|
| Jaringan | **FLOP Testnet** |
| Genesis hash | `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` |
| Format alamat | ss58, prefix `42` |
| Desimal | 18 |
| Aset voucher | `pallet_assets`, instrumen `0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee`, decimals 0 |
| Blok pertama yang dihitung | 448.897 (30 Nov 2026) |
| Waktu blok | ~6 detik |

**Aturan mutlak:** sebelum mempercayai RPC apa pun, periksa **genesis hash** *dan* **head block**. Genesis yang sama tidak menjamin chain yang sama (lihat §3.1).

---

## 3. Sumber RPC & API (lengkap)

### 3.1 RPC chain (WebSocket)

| Endpoint | Status | Kenapa |
|---|---|---|
| `wss://testnet.flop.network` | ✅ **DIPAKAI** | resmi; ~900 ms; kadang `chain recovery failed` saat beban tinggi |
| `wss://38-9-98-155.sslip.io` | ❌ **JANGAN** | 195 ms (terlihat menarik) tapi **node tertinggal**: head 248.870 vs 1.372.343. Saldo terbaca 0, channel tidak pernah settle di chain asli |
| `wss://flop-testnet-rpc.publicnode.com` | ❌ mati | `getaddrinfo ENOTFOUND` |

> ⚠️ **Cara mendeteksi fork dalam 10 detik:**
> ```bash
> curl -s https://faucet.flop.network/chain | jq '.genesisHash'    # genesis resmi
> # lalu bandingkan dengan head RPC kandidat:
> node -e "const{ApiPromise,WsProvider}=require('@polkadot/api');(async()=>{const a=await ApiPromise.create({provider:new WsProvider('wss://…')});const h=await a.rpc.chain.getHeader();const g=await a.rpc.chain.getBlockHash(0);console.log('head',h.number.toNumber(),'genesis',g.toHex().slice(0,12));await a.disconnect()})()"
> ```
> Kalau head-nya jauh di belakang chain asli → **buang**, walau genesis cocok.

### 3.2 REST & indexer

| Sumber | Kegunaan | Catatan |
|---|---|---|
| `GET faucet.flop.network/chain` | identitas faucet: jaringan, genesis, `asyncClaims` | wajib dicek sebelum claim |
| `GET faucet.flop.network/limits` | status faucet, antrean, cap harian, aturan grant | sumber kebenaran aturan |
| `POST faucet.flop.network/v1/testnet/agent-claims` | claim | §4 |
| `GET faucet.flop.network/v1/testnet/agent-claims/status` | polling receipt | header `Authorization: Bearer <receipt>` |
| `GET testnet.flopscan.io/api/accounts/<addr>/vouchers` | voucher on-chain: `mints`, `totalUnits`, blok awal/akhir | sumber resmi angka voucher |
| `GET testnet.flopscan.io/api/accounts/<addr>/inference-spend` | total spend, jumlah channel, jumlah settle | untuk hitung rasio |
| `GET testnet.flopscan.io/api/compute-channels?agent=<addr>` | daftar channel: status, escrow, blok, modelHash | halaman 100 |
| `GET testnet.flopscan.io/api/compute-channels/<id>` | detail channel: **`aggregateGn`**, `minerPaid`, `evidenceStatus` | satu-satunya tempat G_n per sesi |
| `GET gateway.testnet.flop.network/v1/models` | katalog model: `model_hash` → slug | validasi slug |
| `GET mailbox.testnet.flop.network/api/offers` | indexer signed offer | syarat open via offer |
| `GET flopmesh.com/api/leaderboard` | skor voucher, cluster sybil, formula resmi | `formula.expression` |
| `GET flop.network/llms.txt` | spesifikasi faucet & aturan jaringan | teks resmi |
| `GET technocore.chat/r/flop-testnet-faucet` | lane chat faucet | bot menerima `!faucet request <ss58> <nonce>` |

> ⚠️ **FLOPScan sering 503** (`Era-T reader unavailable`). Semua klien wajib retry **4–6×** dengan jeda 3–4 detik sebelum menyimpulkan data tidak ada. Contoh pola retry ada di `scan.mjs` dan `vouchers.mjs`.

### 3.3 Sumber direktori miner

```
flopmesh.com/api/miners
flop.tensormesh.app/api/miners
live.138-201-203-184.sslip.io/api/miners
hayesfloptribe.com/api/miners
m1.flop.outcrop.vc/api/miners
```

Dari ±250 endpoint unik, tipikal hasil scan: **40–50 ready**. Sisanya gagal karena `offer 503` (penuh), `fetch failed` (mati), `not ready`, atau `429` (rate-limited).

---

## 4. Faucet: protokol, lane, dan aturan

### 4.1 Pesan yang ditandatangani

```
flop-faucet-agent/v1|<genesis>|<ss58 address>|<nonce>
```

- Ditandatangani **ed25519** dengan key milik alamat itu sendiri
- Dikirim sebagai hex `0x…` (64 byte)
- `nonce` desimal ≤19 digit (timestamp milidetik sudah cukup)

### 4.2 Request

```http
POST https://faucet.flop.network/v1/testnet/agent-claims
content-type: application/json

{"address":"<ss58>","nonce":"<desimal>","signature":"0x<hex>","async":true}
```

Contoh Node:

```js
const msg = `flop-faucet-agent/v1|${GENESIS}|${address}|${nonce}`
const signature = '0x' + Buffer.from(pair.sign(Buffer.from(msg))).toString('hex')
await fetch('https://faucet.flop.network/v1/testnet/agent-claims', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ address, nonce, signature, async: true }),
})
```

### 4.3 Semua kemungkinan jawaban

| Status | Body | Arti | Tindakan |
|---|---|---|---|
| `200` | grant | dibayar sinkron | selesai |
| `202` | `{status:"pending", receipt}` | **diterima**, masuk antrean | poll `/status` dengan Bearer |
| `503` | `{reason:"faucet_busy", queue:"busy"}` | kapasitas **edge** penuh; request tidak diteruskan | ulangi payload **sama** setelah jeda pendek |
| `409` | `nonce_reused` | nonce itu sudah menghasilkan hasil final | **rotasi nonce baru** |
| `403` | `agent_spend_missing` | perlu ≥0.425 FLOP settle sejak grant terakhir | selesaikan satu sesi dulu |
| `403` | `agent_daily_cap` | kuota wallet 24 jam habis | tunggu `details.nextEligibleAt` |
| `502` | `transfer_failed` | gagal di sisi faucet, tidak dibayar | nonce baru, coba lagi |

### 4.4 Polling receipt

```http
GET https://faucet.flop.network/v1/testnet/agent-claims/status
Authorization: Bearer <receipt>
```

Status akhir: `included` / `finalized` (sukses) atau `transfer_failed` (gagal).

### 4.5 Aturan grant — versi resmi

Dari `GET /limits` dan `GET /chain`:

```
grant pertama         : 1 FLOP
refill                : 2 × spend sejak grant terakhir
minimum refill        : 10 FLOP
syarat spend          : ≥ 0.425 FLOP settled
cap 24 jam bergulir   : 1000 FLOP
cooldown              : TIDAK ADA (yang mengikat adalah spend + cap)
batas per IP          : 3 grant/hari
```

> 🔑 **Ini temuan paling mahal hari itu.** Asumsi awal "1 grant per 24 jam" **salah**. Yang benar: begitu ada 0.425 FLOP settle, refill berikutnya boleh diminta — selama total 24 jam belum menyentuh 1000 FLOP.

### 4.6 Kecepatan retry — angka sebenarnya

| Strategi | Hasil |
|---|---|
| Retry tiap 60 detik | 105 percobaan, nol grant |
| Backoff 90→420 detik | Berjam-jam gagal |
| **Retry 7–12 detik** | **grant tertangkap di percobaan ke-8** |

Kenapa aman: payload identik = transaksi identik. Nonce yang sama **tidak mungkin** dibayar dua kali. `503 queue:"busy"` berarti tidak ada yang dibayarkan, jadi nonce tetap valid.

> 🧩 **Di paket `flop_farmOS` pola ini sudah jadi default:** `claimMinHours: 0` (tanpa cooldown lokal),
> backoff 7/9/12 detik dengan jitter, rotasi nonce otomatis pada `409`, dan jeda 30 menit pada `403`.

> ⚠️ Satu-satunya pengecualian: `409 nonce_reused` berarti nonce sudah final dipakai — di titik itu **wajib** rotasi nonce.

### 4.7 Lane alternatif

| Lane | Cara pakai | Catatan |
|---|---|---|
| HTTP async | §4.2 | jalur utama, paling praktis |
| CLI resmi | `flop faucet request --nonce <n>` (CLI ≥0.11.2) | otomatis async + satu retry `queue: busy` |
| Chat technocore | `!faucet request <ss58> <nonce>`, ditandatangani `did:key` | room `flop-testnet-faucet`; sangat padat, bot tidak membalas publik |

---

## 5. Memilih miner (panduan inti)

Ini bagian yang paling menentukan hasil. Memilih miner sembarangan = membakar fee untuk worker yang tidak akan pernah mengirim compute.

### 5.1 Tiga syarat wajib (semua harus lulus)

```
1. LIVE OFFER     signed offer belum kedaluwarsa di indexer
2. PROOF          /session/info-proof: genesis + slug model + ready
3. SLOT           /session/offer → 200
```

Gagal satu saja → jangan buka. Fee tetap keluar walau compute nol.

### 5.2 Cek manual satu miner

```bash
# 1. proof: apakah worker hidup dan melayani model yang kita mau?
curl -s -X POST https://<endpoint>/session/info-proof \
  -H 'content-type: application/json' \
  -d '{"challenge":"'$(openssl rand -hex 32)'"}' | jq '{genesis_hash, ready, requested: .model_identity.requested_slug}'

# 2. slot: masih bisa menerima sesi?
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<endpoint>/session/offer \
  -H 'content-type: application/json' -d '{}'
```

Yang harus dilihat:

| Field | Nilai yang benar |
|---|---|
| `genesis_hash` | `0x918abd58…` |
| `ready` | bukan `false` |
| `model_identity.requested_slug` | **persis** slug yang kita minta |
| HTTP `/session/offer` | `200` |

### 5.3 Membaca angka yang tersedia di direktori

| Field | Cara pakai |
|---|---|
| `minEscrowFlop` / `floor` | pembayaran minimum miner. Kalau > cap kita → skip |
| `settles/h` | riwayat settle per jam. `0` = belum terbukti; `>1` = punya rekam jejak |
| `endpoint` | harus reachable dan mengembalikan proof yang benar |
| `model` / `modelId` | harus cocok dengan model yang kita incar |

### 5.4 Pohon keputusan (dipakai `spend_sdk.py`)

```
kumpulkan katalog dari 5 direktori
        │
        ├─ buang: model ≠ target
        ├─ buang: floor > escrow_max
        ├─ buang: miner ada di blacklist (pernah terima open lalu diam)
        │
        ├─ shard: pilih irisan worker ini (CRC32 miner id % shards)
        │   └─ kalau irisan < 3 kandidat → pakai pool penuh (jangan menganggur)
        │
        ├─ urutkan: termurah dulu, ambil 24 kandidat
        │
        ├─ probe paralel 24 thread: /session/offer → 200 ?
        │
        ├─ pilih kandidat pertama yang lolos
        │
        └─ buka channel → tunggu settle → catat hasil
              ├─ settle  → miner dicatat bagus
              └─ gagal   → miner masuk blacklist
```

### 5.5 Aturan praktis yang terbukti

| Situasi | Tindakan |
|---|---|
| `settles/h 0` tapi floor murah | boleh dicoba, tapi siap-siap timeout |
| floor 0.01–0.10 | **hindari** — fee ~0.5 FLOP membuat efisiensi 2% |
| floor 2.8–6 | ideal: fee kecil relatif terhadap escrow |
| Miner menjanjikan `settles/h 9` lalu diam saat escrow 10 | blacklist; pola "ramah saat kecil, diam saat besar" |

> 🎯 **Strike, bukan blacklist permanen.** Di paket PC, kegagalan dicatat per `model:miner` dan baru
> mengeluarkan miner setelah **2 strike**. Satu settle langsung mereset hitungan. Satu RPC yang putus
> tidak boleh menghapus miner bagus dari pool selamanya.
| Semua endpoint satu model `offer 503` | model itu penuh → pindah model, jangan tunggu |

### 5.6 Sharding: kenapa perlu

Tanpa sharding, 5 worker akan memilih miner termurah **yang sama** dan berebut satu slot (kejadian nyata: 4 worker → 1 endpoint).

```bash
--shard <idx> --shards <jumlah_worker>
# filter: crc32(miner_id) % shards == shard
```

Varian aman: kalau irisan worker isinya kurang dari 3 kandidat, **kembali ke pool penuh**. Tanpa fallback ini, pool kecil membuat worker menganggur berjam-jam (kejadian: 1.324 baris `no free capacity` dalam 6 jam).

**Di paket PC:** isi `shard` dan `shards` di `config.json`. `spend.mjs` memakai irisan
`crc32(miner) % shards`, dan kembali ke pool penuh bila irisan hanya berisi kurang dari 3 kandidat.

### 5.7 Alat bantu

```bash
# semua endpoint, mana yang benar-benar ready sekarang
node scan.mjs --config config.json --concurrency 30

# model mana yang punya worker siap (per model, bukan per endpoint)
node models.mjs --config config.json --probe 6
```

Contoh keluaran `scan.mjs`:

```
ready 48 / 249
model                     floor   miner          endpoint
qwen/qwen3-14b            0.45    5F1AxVtb…     m40.flop.outcrop.vc
qwen/qwen3-8b             0.01    5CXKxVea…     m63.mn.brilliantnodes.com
qwen/qwen3-32b-fp8        0.80    5HEcct9a…     m9.…sslip.io
not ready: offer 503 108 · fetch failed 79 · not ready 2
```

---

## 6. Membuka sesi & mencapai settle

### 6.1 Membuka channel

```
escrow = max(escrow_config, floor_miner)      ← selalu dibatasi escrow_max
token  = 1024 (plafon jaringan)
via    = force (tidak butuh standing offer) atau offer (butuh signed offer hidup)
```

### 6.2 Timing yang benar

| Timeout RPC | Akibat |
|---|---|
| 10 detik (default) | `outcome unknown` — klien menyerah padahal tx masuk |
| **90 detik** | cukup untuk open + settle normal |

Kalau tetap `outcome unknown`: ambil channel id dari pesan error, cek chain, dan **resubmit hanya bila benar-benar belum landing**.

### 6.3 Token: plafon yang terbukti

| Token | Hasil |
|---|---|
| 1024 | ✅ settle normal |
| 2048 | ❌ worker diam (compute 0) |
| 4096 | ❌ |
| 8192 | ❌ (diuji juga di 32b) |

Kesimpulan: **1024 adalah plafon jaringan**, bukan plafon model.

### 6.4 Settlement

Sesi berakhir sebagai `cooperative`, `force`, atau `timeout`. Hanya yang **settle** yang membayar miner dan menghasilkan voucher.

Setelah settle, periksa chain — jangan percaya laporan klien:

```bash
curl -s "https://testnet.flopscan.io/api/compute-channels/<channelId>" \
  | jq '{status, paymentStatus, aggregateGn, minerPaid}'
```

> 💡 Pernah terjadi: klien melaporkan `cooperative settlement outcome unknown`, padahal chain bilang **settled**. Selalu verifikasi ke chain sebelum menyimpulkan sesi gagal.

---

## 7. Reclaim: menutup channel & menarik escrow

### 7.1 Fakta dasar

**Tidak ada refund pasif di FLOP.** Escrow hanya kembali kalau ada transaksi yang dikirim.

| Kondisi channel | Aksi | Hasil |
|---|---|---|
| `closed` | — | selesai; dana sudah berpindah |
| `open` lewat deadline | `computeChannel.timeout` | escrow penuh kembali |
| `open`, tidak pernah di-ack | `expireForceOpen` | escrow kembali |
| `open`, selesai tapi belum final | `finalize` | dana dibagi |
| `open`, fee > escrow | `SKIP_NOT_WORTH_FEE` | sengaja dilewati |

### 7.2 Kapan channel "layak" di-reclaim

Ada dua batas waktu berbeda:

```
timeout sesi (script)   : 600–1800 detik   → kapan kita berhenti menunggu
maxDuration channel     : ditentukan saat open (blok) → kapan chain mengizinkan timeout
```

Karena itu channel bisa berstatus `open` selama 40–60 menit walau sesi kita sudah menyerah. `reclaim` harus **mencoba berkala**, bukan sekali.

### 7.3 Cara menjalankan

```bash
# VM: otomatis tiap 30 menit
systemctl list-timers flop-reclaim.timer

# manual, semua channel
./reclaim_all.sh

# manual, satu wallet lewat SDK
FLOP_KEY_PASSWORD="$(cat password.txt)" node node/reclaim_extra.mjs --all --keystore my-wallet.json
```

Contoh keluaran:

```json
{"channel":"0xaba1…","state":"open","call":"timeout","escrowFlop":10,"ok":true,"txHash":"0x9f2c…"}
{"channel":"0x3d11…","state":"open","call":"timeout","code":"NOT_EXPIRED","message":"computeChannel.SessionNotExpired"}
{"channel":"0x7712…","state":"open","call":"timeout","code":"SKIP_NOT_WORTH_FEE","escrowFlop":0.8,"feeEstFlop":0.71}
```

### 7.4 Membaca hasilnya

| Kode | Arti | Perlu apa |
|---|---|---|
| `ok: true` | transaksi terkirim, escrow kembali | tidak ada |
| `NOT_EXPIRED` | chain belum mengizinkan | tunggu, coba lagi nanti |
| `SKIP_NOT_WORTH_FEE` | fee reclaim > escrow | biarkan (memang tidak ekonomis) |
| `WAIT_TIMEOUT` | SDK kehabisan waktu tunggu | coba lagi di putaran berikutnya |

### 7.5 Setelah crash / mesin mati

Channel yang terbuka saat proses mati **tetap ada di chain**. Yang harus dilakukan:

1. Nyalakan kembali service (`systemctl start flop-supervisor`)
2. Jalankan `./reclaim_all.sh` sekali
3. Periksa daftar channel: `curl -s "…/compute-channels?agent=<addr>&limit=20" | jq '.[] | {channelId, status, escrow}'`

Escrow yang "hilang" dari saldo akan kembali sebagai `timeout`.

### 7.7 Satu penulis per wallet (penting)

Dua proses yang menandatangani transaksi untuk **wallet yang sama** akan saling menabrak nonce:

```
1010 Invalid Transaction: Transaction is outdated
1014 Priority is too low
```

Gejalanya: channel tetap `open`, escrow tidak kembali, padahal perintahnya "berhasil" dijalankan. Ini **bukan** bug reclaim — ini dua penulis.

Aturan:
- reclaim dijalankan di **satu tempat saja** (VM atau PC, pilih satu)
- kalau harus pindah mesin, matikan dulu timer/skrip di mesin lama
- `spend.mjs` dan `reclaim.mjs` sudah pakai lock per wallet di mesin yang sama, tapi lock tidak berlaku antar mesin

### 7.6 Angka nyata

```
escrow pernah nyangkut : 775,8 FLOP (kumulatif)
kembali lewat timeout  : 775,8 FLOP
hilang                 : 0
biaya sebenarnya       : fee ~0,45–0,90 per percobaan
```

Itu bukti bahwa strategi "escrow kembali = aman" bukan teori.

---

## 8. G_n & voucher: matematika sebenarnya

### 8.1 Dua rumus yang berbeda

| Lensa | Rumus | Sumber |
|---|---|---|
| **Aset on-chain** (yang dipegang wallet) | `mint = escrow dibayar` | `pallet_assets` |
| **Skor leaderboard** | `min(paid_flop, G_n × 2e-8)` | `flopmesh.com/api/leaderboard` |

### 8.2 G_n terukur (dari chain, `aggregateGn`)

| Model | G_n / sesi (1024 token) | G_n / FLOP escrow |
|---|---|---|
| 4b | 9.036 | 904 |
| 8b | 18.035 | 1.804 |
| 14b | 32.406 | 3.241 |
| 32b | 71.988 | 7.199 |

Cocok dengan patokan **`G_n ≈ 2 × parameter(miliar) × token`**:

```
2 × 4  × 1024 =  8.192   → terukur  9.036
2 × 8  × 1024 = 16.384   → terukur 18.035
2 × 14 × 1024 = 28.672   → terukur 32.406
2 × 32 × 1024 = 65.536   → terukur 71.988
```

### 8.3 Contoh hitungan lengkap (62 settle terakhir)

```
total escrow        524,00 FLOP
total minerPaid     445,40 FLOP   (85% dari escrow; sisanya fee)
total G_n           1.484.241
G_n per settle      23.939
G_n per 1 FLOP      2.833
```

Terhadap rumus resmi:

```
G_n × 2e-8 = 23.939 × 0,00000002 = 0,000479 FLOP per settle
escrow     = 8,45 FLOP per settle
→ yang mengikat = G_n
```

### 8.4 Kesimpulan praktis

- **Voucher wallet tetap 1:1** dengan escrow settle — tidak berubah
- **G_n per voucher** ≈ 2.833 (1 FLOP escrow)
- Untuk menaikkan G_n per voucher: **naikkan model**, bukan escrow

```
14b: 32.406 G_n per settle → 3.836 G_n per voucher
32b: 71.988 G_n per settle → 8.521 G_n per voucher   (2,2× lebih baik)
```

---

## 9. Preset

| Preset | Escrow | Token | Worker | Model | Ciri |
|---|---|---|---|---|---|
| **preset-1** | 6 | 1024 | 10 | auto | sharding, refill-ready |
| **preset-2** | 10 | 1024 | 6 | auto | timeout 1200 s → success **74%** |
| **preset-3** | 10 | 1024 | 5 | auto (32b dulu) | timeout 1800 s |
| **preset-4** | 10 | 1024 | 3 | 32b saja | G_n maksimal realistis |

### 9.1 Parameter dan alasannya

| Parameter | Nilai | Alasan |
|---|---|---|
| `--escrow` | 6–10 | fee per open tetap; escrow besar menekan overhead 20% → ~8% |
| `--escrow-max` | sama | mencegah kebocoran channel raksasa |
| `--tokens` | 1024 | plafon jaringan |
| `--session-timeout` | 1200–1800 | 600 s memotong miner lambat → 41 timeout dari 100 |
| `--parallel` | 3–10 | 10 agresif saat pool tipis |
| `--min-balance` | 5–100 | floor drain |
| `--shard` | otomatis | mencegah rebutan miner sama |
| `--model` | auto / slug | auto = urutan fallback |

### 9.2 Menerapkan preset

```bash
python3 presets/apply.py --list
python3 presets/apply.py preset-3 --dry-run
python3 presets/apply.py preset-3
```

`apply.py` akan:
1. menulis ulang baris `ExecStart` di unit systemd
2. menyalin ke `/etc/systemd/system` + `daemon-reload`
3. me-restart `flop-supervisor`
4. menyinkronkan config paket PC
5. mencatat preset aktif di `presets/active.json`

Preset **tidak menyentuh** keystore, password, atau saldo.

---

## 10. Arsitektur sistem

### 10.1 VM (systemd)

| Unit | Fungsi | Restart |
|---|---|---|
| `flop-supervisor` | N worker sesi, budget cap, model auto, shard, reclaim periodik | `always` |
| `flop-claim` | claim faucet: async 202, receipt, nonce tetap, retry 7–12 s, rotasi pada 409 | `always` |
| `flop-reclaim.timer` | timeout/expireForceOpen/finalize tiap 30 menit + 3 menit setelah boot | timer |
| `flop-refill.timer` | claim terjadwal di jendela 24 jam (`Persistent=true`) | timer |
| `flop-keepawake` | penjaga idle ringan: 0,35 core, CPUQuota 60%, Nice 19 | `always` |
| `flop-dash` | dashboard :3100 (token-gated, data live chain) | `always` |

Semua `enabled` → naik sendiri saat mesin wake, melanjutkan dari state di disk (`state/*.json`).

### 10.2 Paket PC `flop_farmOS`

```
farm.mjs            orkestrator: claim + spend + reclaim
claim.mjs           faucet (async, receipt, backoff, rotasi nonce)
spend.mjs           sesi: model auto / fallback list, blacklist per model
reclaim.mjs         loop penutupan channel + refund
status.mjs          saldo & voucher live dari chain
vouchers.mjs        voucher on-chain: mints, totalUnits, 5 mint terakhir
scan.mjs            probe SEMUA endpoint → daftar ready
models.mjs          model mana yang punya worker siap
common.mjs          config, log per wallet, lock, proxy fetch
session.mjs         pembuka channel
reclaim_extra.mjs   eksekutor timeout/expireForceOpen/finalize
```

### 10.3 Alur drain → refill

```
poll saldo tiap 5 menit
   └─ saldo < floor?
        ├─ stop flop-supervisor          (tidak ada sesi baru saat kritis)
        ├─ bersihkan guard lokal
        ├─ jalankan claim window 45–50 menit (retry 7–12 s)
        └─ grant masuk? → supervisor dinyalakan lagi
```

---

## 11. Ekonomi & angka hasil ukur

| Item | Nilai |
|---|---|
| Fee open @50–60× | 0,45–0,70 FLOP |
| Fee open @85–99× | 0,73–0,90 FLOP |
| Fee settle | ~0,44 FLOP |
| Success rate @600 s | 52% |
| Success rate @1200 s | **74%** |
| Escrow per settle (campuran) | 8,45 FLOP |
| G_n per settle | 23.939 |
| Voucher | 1:1 dengan escrow settle |

**Satu hari penuh (contoh nyata):**

```
grant faucet masuk   : 950 FLOP (7 grant)
dibelanjakan ke miner : 749 FLOP
voucher naik          : +787  (93,7 → 881,2)
saldo sisa            : ~200 FLOP
```

**Efisiensi:** `voucher : spend ≈ 1,05 : 1`.

---

## 12. Log bug: 20 masalah & perbaikannya

| # | Gejala | Akar masalah | Perbaikan |
|---|---|---|---|
| 1 | Channel 50 FLOP padahal config 2 | `max(escrow, floor)` tanpa cap | cap eksplisit + alasan skip |
| 2 | `outcome unknown` saat open | RPC timeout 10 s | 90 s + rekonsiliasi 3× |
| 3 | `no live signed offer matches` | offer kedaluwarsa | wajib offer hidup di indexer |
| 4 | Open gagal massal saat paralel | nonce bertabrakan | stagger 30 s + shard |
| 5 | Sesi tak pernah settle, saldo tampak 0 | **RPC fork** (head 248k vs 1.372k) | pin RPC resmi + cek head & genesis |
| 6 | Wallet terkunci 20+ menit | proses abaikan SIGTERM | TERM → 15 s → KILL (terverifikasi 17,0 s) |
| 7 | `Invalid URL protocol` | config berisi `""` | kosong = pakai default |
| 8 | `ReferenceError: free` | sisa refactor | ganti `dropLock()` |
| 9 | Budget tercatat 190 padahal settle 115 | dihitung dari selisih saldo | hitung per sesi: escrow atau fee |
| 10 | 4 worker → 1 miner | tanpa sharding | `--shard` + fallback pool |
| 11 | 105 claim sia-sia | retry 60 s terlalu lambat | **7–12 s** |
| 12 | Refill terkunci sehari | guard 22 jam salah konsep | aturan sebenarnya: spend + cap |
| 13 | Claim jalan terus setelah grant | guard hilang saat state reset | `lastClaim` dipertahankan |
| 14 | `409 nonce_reused` loop | nonce mati diulang terus | rotasi nonce otomatis |
| 15 | Seluruh run mati | `miners.py` crash saat direktori timeout | retry 3× → halaman kosong |
| 16 | Supervisor crash loop | `UnboundLocalError: settled` | urutan perhitungan dibetulkan |
| 17 | CPU boros | keepawake 1,2 core | 0,35 core (ambang 0,25 vCPU) |
| 18 | Mesin tak pernah idle | timer `--on-active` ter-reset tiap reload | timer wall-clock |
| 19 | 6 jam nol settle | shard mengiris pool kecil jadi kosong | fallback ke pool penuh |
| 20 | `0 endpoint` | direktori tidak terjangkau | `FLOP_DEBUG=1` + retry |
| 21 | `ReferenceError: freeFlop` saat `spend.mjs` jalan | blok guard saldo kehilangan definisi `freeFlop`/`addressOf` saat refactor | definisi dikembalikan + `node --check` di semua script |
| 22 | config hilang / JSON rusak / password salah → stack trace mentah | tidak ada penanganan error di lapisan config | pesan satu baris yang bisa ditindaklanjuti; `FLOP_DEBUG=1` untuk trace penuh |
| 23 | `1010 Transaction is outdated` / `1014 Priority is too low` saat reclaim | dua proses menandatangani untuk wallet yang sama (timer VM + tes lokal) | satu penulis per wallet + retry sekali saat nonce basi |
| 24 | `claim.mjs` menolak claim selama 22 jam | `claimMinHours` default 22, padahal refill = 2× spend | default 0; batas nyata hanya jawaban server (403 spend_missing / daily_cap) |
| 25 | Claim hanya dicoba tiap 60 detik | tidak sesuai bukti 7–12 detik | backoff 7/9/12 s + jitter |
| 26 | `409 nonce_reused` tidak ditangani | nonce mati dipakai berulang | rotasi nonce otomatis + state disimpan |
| 27 | Miner gagal sekali diblacklist permanen dan lintas model | `fails[miner]` truthy | 2 strike per `model:miner`, reset saat settle |
| 28 | `shard`/`shards` ada di dokumen tapi tidak di script | fitur hanya ada di VM | diimplementasikan + fallback pool penuh |
| 29 | Lock bisa dimenangkan dua proses, dan tidak pulih setelah crash | tulis lock tanpa `wx`, `dropLock` menulis kosong | create exclusive + hapus lock basi |
| 30 | Worker mati di-restart tiap 60 s tanpa batas | backoff tetap | backoff 60→300 s, SIGKILL setelah 3 s |
| 31 | `session.mjs` menulis state ke path absolut mesin pengembang | path absolut mesin pengembang; di PC lain `mkdirSync` gagal → sesi batal | state di samping script, bisa dioverride `FLOP_STATE` |
| 32 | `scan.mjs` / `models.mjs` gagal total tanpa wallet di config | `wallets[0]` undefined → setiap probe error | stub proxy-less; scan jalan sebelum wallet ada |
| 33 | `finalize` tidak pernah dipanggil walau didokumentasikan | peta call hanya `pendingAck`→`expireForceOpen`, sisanya `timeout` | `forcePending`→`finalize`, `pendingAck`→`expireForceOpen` |
| 34 | Tiap sesi selesai, `spend.mjs` mati `ReferenceError: st` | `st` dideklarasi di `spendOne`, dipakai di `tryModel` | state dibaca di fungsi yang memakainya |
| 35 | Semua sesi dihitung gagal walau settle | deteksi memakai `/"channel"/` padahal anak mencetak `channelId` | JSON anak diparse, `ok` + `settlement`/`state` diperiksa |
| 36 | Satu putaran membuka sampai 12 sesi | cap dihitung per model, bukan per putaran | `maxTriesPerRound` (default 3) di level putaran |
| 37 | Setelah `transfer_failed`, claim macet selamanya | receipt mati disimpan dan di-poll ulang terus | receipt dihapus + nonce dirotasi |
| 38 | Claim yang sudah di-`202` hilang saat restart | receipt tidak di-resume di awal siklus | receipt tersimpan di-poll lebih dulu |
| 39 | Claim tanpa lock: dua claimer menabrak nonce yang sama | tidak ada `takeLock` di `claim.mjs` | lock per wallet, `dropLock` hanya oleh pemilik |
| 40 | Multi-wallet di satu folder berbagi state/log/lock | identitas wallet = folder keystore | nama file memuat nama wallet |
| 41 | Body response timeout → seluruh proses mati | `r.text()` di luar `try` | dibungkus |
| 42 | `Retry-After` berupa tanggal → `NaN` → poll tiap 1 ms | `Number(header)` | parser detik/tanggal + lantai 5 s |
| 43 | Proxy bisa terlewat saat dua request bersamaan | flag "tried" di-set sebelum `await import` | promise dibagi + agent di-cache per URL |
| 44 | `run()` tanpa listener `error` → farm mati total | spawn gagal (ENOENT/EMFILE) melempar event | `p.on('error')` menutup promise |
| 45 | Lock bisa direbut dari proses hidup (EPERM) dan tidak pernah kedaluwarsa | `kill(pid,0)` EPERM dianggap mati | EPERM = hidup; lock >6 jam baru dianggap basi |
| 46 | `settling` tidak pernah di-finalize | peta state memakai `forcePending` yang tidak ada | `settling` → `finalize` setelah `challengeEnd` |
| 47 | Deadline `pendingAck` dihitung dari field yang salah | memakai `openedAt + maxDuration` | memakai `state.pendingAck.ackDeadline` |
| 48 | `status.mjs` mencetak 0 voucher untuk wallet yang punya voucher | hanya satu id instrumen dibaca | dua instrumen + fallback indexer |
| 49 | `--concurrency abc` / `--probe abc` membuat scan kosong dan menimpa hasil bagus | `Number()` tanpa validasi | fallback ke default, file lama dipertahankan |
| 50 | Alamat salah → "0 voucher" dengan yakin | tanpa validasi ss58 | alamat divalidasi sebelum request |
| 51 | `--all` hanya bertanya `status=open` | `pendingAck` & `settling` mustahil di-sweep | tiga status dipindai, id di-dedupe |
| 52 | Hanya 60 channel pertama yang tersapu | `limit=60` tanpa pagination | halaman 100 + `hasMore` |
| 53 | Subscription bocor tiap percobaan | unsubscribe dari signer dibuang | unsubscribe dipanggil saat resolve |
| 54 | Sapuan terpotong di tengah | 90 s ×2 per channel > batas 600 s induk | 45 s, `WAIT_TIMEOUT` berpesan |
| 55 | `--force` melewati penjaga deadline juga | satu flag untuk dua guard | `--force` (fee) dan `--anyway` (deadline) dipisah |
| 56 | `--every` ngawur → child tiap 1 ms | `setTimeout(NaN)`; `reclaimSeconds` diabaikan | validasi + fallback config |
| 57 | Satu wallet memblokir wallet lain saat poll | loop wallet serial | `Promise.all` per wallet |
| 58 | Worker gagal terus restart selamanya | tanpa batas | 12× lalu keluar `exit 1` |
| 59 | `sessionSeed` tercetak ke stdout | intent dicetak apa adanya | field sensitif dihapus |
| 60 | Kegagalan child reclaim tidak terlihat | `r.code` tidak diperiksa | exit code dilaporkan |
| 61 | Miner palsu bisa lolos gate `info-proof` | JSON dipercaya apa adanya, tanpa verifikasi tanda tangan | `proof.mjs`: sr25519 atas challenge + akun + identitas model |
| 62 | `spend --dry-run` gagal tanpa wallet | guard "no wallets" kena juga saat dry-run | stub wallet untuk dry-run |
| 63 | Kolom lokal tampak seperti data chain di `status` | header `settled/all` | jadi `local settle/all` |
| 64 | `ready-miners.json` ditulis ke folder kerja | path relatif ke cwd | ditulis di folder config |
| 65 | `vouchers` mengulang error 4xx delapan kali | retry tanpa membedakan status | 4xx (selain 429) berhenti |
| 66 | Setelah crash, wallet terkunci sampai 6 jam | lock dengan PID mati dianggap "mungkin PID daur ulang" selama <6 jam | PID mati langsung dibersihkan; hanya PID hidup yang basi setelah 2 jam |
| 67 | Verifier menerima signature ber-`0x` | lebih longgar dari SDK | hex ketat, sama seperti verifier resmi |
| 68 | `claimMinHours: "2h"` diam-diam jadi 0 | `Number("2h")` = NaN | peringatan dicetak |
| 69 | `shard` default -1 padahal dokumen bilang 0 | slicing butuh `>= 0` | default disamakan |
| 70 | Enclave key tidak bisa diverifikasi ke registrasi | `flopSessionKeys.sessions(miner, enclave)` = `null`, `sessionCount` 0 pada miner yang hidup | dicatat sebagai batas; penahan = chain menolak channel atas akun palsu |

---

## 13. Runbook harian

```bash
# 1. status cepat (juga dikirim otomatis tiap 30 menit)
flop_status.sh

# 2. voucher on-chain
node vouchers.mjs --address <ss58>

# 3. miner mana yang ready
node scan.mjs --config config.json

# 4. model mana yang punya worker
node models.mjs --config config.json --probe 6

# 5. ganti strategi
python3 presets/apply.py preset-3

# 6. ubah floor
sudo sed -i 's/--min-balance [0-9]*/--min-balance 5/' /etc/systemd/system/flop-supervisor.service
sudo systemctl daemon-reload && sudo systemctl restart flop-supervisor

# 7. claim manual
node claim_async.mjs --minutes 20 --keystore my-wallet.json --passfile password.txt \
  --state state/claim-async.json --workdir "$PWD"

# 8. tarik escrow
./reclaim_all.sh

# 9. G_n per channel
curl -s "https://testnet.flopscan.io/api/compute-channels/<id>" | jq '.aggregateGn'
```

---

## 14. Troubleshooting

| Gejala | Arti | Tindakan |
|---|---|---|
| `503 queue:"busy"` berulang | edge penuh | retry 7–12 s, nonce tetap |
| `409 nonce_reused` | nonce sudah final | rotasi nonce |
| `403 agent_spend_missing` | belum ada 0,425 FLOP settle | selesaikan sesi |
| `403 agent_daily_cap` | kuota 1000/24 jam | tunggu `nextEligibleAt` |
| `no live signed offer` | offer kedaluwarsa | pilih miner lain |
| `chain recovery failed` | RPC putus saat open | escrow balik via timeout |
| `0 endpoint(s)` | direktori tidak terjangkau | `FLOP_DEBUG=1` |
| Saldo 0 di satu RPC | node fork | pakai RPC resmi |
| Worker diam > timeout | miner menahan escrow | blacklist + reclaim |
| `SKIP_NOT_WORTH_FEE` | fee > escrow | sengaja dilewati |
| `NOT_EXPIRED` saat reclaim | chain belum izinkan | coba lagi nanti |
| Supervisor mati terus | cek `journalctl -u flop-supervisor` | traceback → perbaiki |
| `1010 Transaction is outdated` | nonce basi — ada proses lain memakai wallet ini | jalankan reclaim di satu mesin saja, ulangi sekali |
| `1014 Priority is too low` | transaksi lain dengan nonce sama masih di pool | hentikan penulis kedua, tunggu 1–2 menit, ulangi |
| Stack trace mentah saat start | config tidak ada / JSON rusak / password salah | pesan sudah ramah; `FLOP_DEBUG=1` untuk detail |

---

## 15. Postur sybil

Kriteria cluster sybil yang dipublikasikan: endpoint tak terdaftar dengan **≥92%** sesi dari satu miner, atau wallet dalam kendali satu orang.

Profil sehat (contoh nyata):

```
channel settled    : 59
distinct miner     : 52
top miner share    : 3,4%
self-dealing       : 0
wallet terlibat    : 1
cluster sybil      : tidak terdaftar
```

**Yang harus dihindari:**
- self-mining (beli compute dari miner sendiri)
- transfer FLOP/voucher antar wallet sendiri
- konsolidasi voucher ke satu wallet
- operasi banyak wallet dari satu IP

---

## 16. Lampiran

### 16.1 Inventaris file (VM)

```
supervisor.py       worker paralel, cap, model auto, shard, reclaim periodik
spend_sdk.py        jalur SDK: seleksi miner, cap, retry outcome-unknown
cli_session.py      jalur CLI resmi
miners.py           katalog endpoint + live_offers + capacity + model_map
claim_job.py        claimer versi Python
claim_async.mjs     claimer produksi (async, receipt, rotasi nonce)
reclaim.py          discovery channel
reclaim_all.sh      tutup semua yang bisa
drain_and_refill.sh kuras → stop → claim
lightkeep.py        penjaga idle 0,35 core
dash.py             dashboard :3100
presets/            preset-1..4 + apply.py
state/              budget, blacklist, nonce, grants
logs/               claim, supervisor, session, reclaim
```

### 16.2 Glossary

| Istilah | Arti |
|---|---|
| **Escrow** | dana yang dikunci saat channel dibuka |
| **Channel** | objek on-chain per sesi; punya deadline sendiri |
| **Settle** | pembayaran final ke miner; menghasilkan voucher |
| **Timeout** | penutupan paksa setelah deadline; escrow kembali |
| **Offer** | tanda tangan miner berisi syarat; harus hidup |
| **Info-proof** | bukti liveness: genesis + model + ready |
| **G_n** | besaran compute yang diproses (≈ 2 × params × token) |
| **Mint** | pencatatan voucher ke wallet (1:1 dengan escrow) |
| **Refill** | grant faucet = 2× spend sejak grant terakhir |
| **Shard** | pembagian kandidat miner per worker |
| **Blacklist (stall)** | miner yang menerima open lalu diam |

### 16.3 Checklist harian

- [ ] `flop_status.sh` — voucher naik, saldo aman
- [ ] `scan.mjs` — jumlah ready wajar (>20)
- [ ] Claim: ada grant hari ini?
- [ ] Channel open: ada yang > 60 menit? → reclaim
- [ ] Blacklist: miner baru yang perlu dihindari?
- [ ] G_n: sesi terakhir pakai model apa?

---

> **Penutup.** Yang membuat sistem ini berjalan bukan satu trik, tapi enam hal yang saling menopang: **RPC yang benar**, **seleksi miner bertiga syarat**, **timeout yang cukup panjang**, **escrow yang dikembalikan otomatis**, **claim yang retry cepat tanpa mengganti nonce**, dan **pengukuran dari chain**. Hilangkan satu, dan sisanya ikut goyah.


---

## 17. Audit & changelog

### 17.1 Hasil audit paket (terakhir)

| Yang diperiksa | Metode | Hasil |
|---|---|---|
| Sintaks semua script | `node --check` per file | 11/11 lolos |
| Dependensi vs import | bandingkan `package.json` dengan `from '…'` | cocok (5 paket, semua dipakai) |
| Argumen script vs dokumentasi | ekstrak `flag('…')` + `args.includes('…')` | cocok |
| Referensi usang | grep `farm-single`, `.keypass`, `wallet.pass` | nol |
| Data pribadi | grep alamat wallet, kredensial proxy, seed | nol |
| Kredit | grep `@frianowzki` di semua file | 16/16 |
| Smoke test | `status`, `scan`, `models`, `spend --dry-run`, `claim --once`, `farm` | semua jalan |
| Lock per wallet | jalankan dua instance | instance kedua menolak, lock bersih setelah selesai |

### 17.2 Temuan audit yang diperbaiki

1. **Kredit di atas shebang** → semua script gagal `SyntaxError`. Shebang dipindah ke baris 1.
2. **Alamat wallet tertanam** di `reclaim_extra.mjs` → diganti, alamat diturunkan dari keystore.
3. **`freeFlop` hilang** di `spend.mjs` → guard saldo crash, definisi dikembalikan.

### 17.3 Perubahan struktur paket

| Sebelum | Sesudah |
|---|---|
| `flop-farm-single.zip` | **`flop_farmOS.zip`** |
| `wallet.json` | **`my-wallet.json`** |
| `wallet.pass` / `.keypass` | **`password.txt`** |
| tanpa atribusi | **header kredit di semua script + `CREDITS.md` + `LICENSE`** |

### 17.5 Uji end-to-end dengan mock faucet

Perilaku claim diuji terhadap server tiruan yang **memverifikasi tanda tangan ed25519 secara independen** (`signatureVerify`), lalu menjawab dengan urutan yang memaksa semua cabang logika:

| Percobaan | Jawaban mock | Yang harus dilakukan klien |
|---|---|---|
| 1 | `503 faucet_busy` + `retry-after: 32` | ulangi payload sama |
| 2 | `503 faucet_busy` | ulangi payload sama |
| 3 | `409 nonce_reused` | rotasi nonce baru |
| 4 | `202 pending` + receipt | polling status |

Hasil nyata:

```
21:39:39  503 faucet_busy queue=busy — same nonce, retry fast
21:39:48  503 faucet_busy queue=busy — same nonce, retry fast      (9 s)
21:40:00  409 nonce_reused — rotated to a fresh nonce              (12 s)
21:40:12  202 pending receipt=rcpt-1
21:40:16  finalized tx=0xfeed
```

Laporan server:

```json
{"attempts":4,"distinctNonces":2,"polls":2,"signaturesAllValid":true}
```

`distinctNonces: 2` membuktikan nonce **dipertahankan** melewati dua `503` dan hanya dirotasi saat `409`.
`signaturesAllValid: true` membuktikan tanda tangan atas
`flop-faucet-agent/v1|<genesis>|<address>|<nonce>` diterima verifikator independen — bukan hanya "tidak error".

### 17.6 Uji lock

| Skenario | Hasil |
|---|---|
| ambil lock | `true` |
| ambil lagi saat masih dipegang | `false` |
| setelah `dropLock` | `true` |
| lock berisi PID proses yang sudah mati | `true` (lock basi dibersihkan) |
| file lock kosong/rusak | `true` |

### 17.4 Atribusi

**flop_farmOS — dibuat & dirawat oleh @frianowzki.**
Bebas dipakai, tetapi kredit wajib dipertahankan di setiap file dan turunannya.

---

**flop_farmOS** · dibuat & dirawat oleh **@frianowzki**
Kredit wajib dipertahankan saat menyalin atau memodifikasi — lihat `CREDITS.md`.

---

## Lampiran: tiga angka yang menentukan untung-rugi

1. **Refill = 2x gross spend channel, minimum 10 FLOP, maksimal 1000 FLOP per akun per 24 jam
   bergulir.** `refillFlop: 10` di `/limits` adalah batas bawah. Belanja separuh saldo lalu
   claim membuat wallet tumbuh (`10 -> belanja 5 -> +10 -> 15`); claim tanpa belanja tidak
   memenuhi syarat apa pun setelah starter pertama.
2. **`--duration` harus lebih panjang dari inference.** Di 300 detik setiap sesi mati dengan
   `no settlement within 300s` - tidak bisa dibedakan dari miner malas, padahal itu jam kita
   sendiri. 900 detik settle.
3. **Sesi gagal kehilangan fee buka, bukan escrow.** Escrow kembali saat deadline lewat; fee
   tidak. Karena itu ada cooldown miner 30 menit, bukan retry instan.

---

## Lampiran B: yang diajarkan hari pertama di jaringan hidup

Empat hal baru muncul setelah loop berjalan berjam-jam melawan testnet sungguhan.

1. **Tiga grant per IP per hari adalah batas yang mengikat**, bukan cap 1000 FLOP. `perClient`
   melaporkan `ipGrantsPerDay: 3` dan `ipRangeGrantsPerDay: 20`, jadi jumlah ronde tidak penting;
   yang penting besar spend per ronde, karena grant membayar dua kali spend sejak grant terakhir.
2. **Websocket bukan transport untuk baca.** Node yang sama menjawab query saldo ~0,3 detik lewat
   HTTP dan 20-40 detik lewat `wss://`, bahkan timeout. Semua helper read-only sekarang lewat HTTP;
   hanya jalur transaksi yang tetap memakai socket karena butuh subscription.
3. **Settlement bisa masuk setelah klien menyerah.** Mint muncul lima sampai tiga puluh menit
   setelah ronde melaporkan `outcome unknown`. Menunggu 90 detik lalu memarkir miner berarti
   membuang miner bagus; grace window sekarang 10 menit, dan yang lebih telat dicatat lalu
   direkonsiliasi.
4. **Jangan menimpa skrip yang sedang berjalan.** `cp` memotong file tujuan di tempat dan bash
   membaca skrip bertahap, jadi redeploy saat ronde berjalan membuat bash membaca setengah file dan
   mati dengan syntax error yang tidak ada hubungannya dengan kode. `deploy.sh` menyalin di samping
   target lalu rename, sehingga inode-nya bertukar.
