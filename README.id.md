<div align="right">

[English](README.md) &nbsp;·&nbsp; **Bahasa Indonesia**

</div>

<h1 align="center">flop_farmOS</h1>

<p align="center"><b>Automasi wallet FLOP Testnet — claim, spend, settle, reclaim.</b></p>

<p align="center">
  <a href="https://nodejs.org"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-3c873a?style=flat-square"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-attribution-fbbf24?style=flat-square"></a>
  <a href="https://github.com/frianowzki"><img alt="author" src="https://img.shields.io/badge/by-%40frianowzki-5ac8fa?style=flat-square"></a>
</p>

---

## Apa ini

Satu set skrip untuk menjalankan **satu wallet FLOP testnet** secara otomatis. Empat pekerjaan, berulang, tanpa manusia:

1. **Klaim faucet** — tanda tangan ed25519, polling receipt async, nonce tetap saat `503`, rotasi otomatis saat `409`.
2. **Belanja ke miner yang terbukti hidup** — tiga gate (`live offer` → `info-proof` → `offer 200`), escrow 6–10 FLOP, 1024 token per sesi.
3. **Tunggu settle yang benar-benar terjadi** — hasilnya dibaca dari chain (`aggregateGn`, `minerPaid`), bukan dari laporan klien.
4. **Tarik escrow kembali** — `timeout` / `expireForceOpen` / `finalize` sesuai jadwal, dengan penjaga `NOT_DUE` supaya tidak pernah menembak transaksi yang pasti ditolak.

Semua angka uang yang dicetak berasal dari chain. Tidak ada hardcode, tidak ada snapshot.

**Diukur, bukan dikira-kira:** 775,8 FLOP escrow sempat nyangkut selama sepekan; 775,8 FLOP kembali lewat `timeout`; **0 hilang**. Biaya nyata hanya fee jaringan.

---

## Daftar isi

- [Kebutuhan](#kebutuhan)
- [Instalasi](#instalasi)
- [Konfigurasi](#konfigurasi)
- [Perintah](#perintah)
- [Cara kerja](#cara-kerja)
  - [1 · Faucet](#1--faucet)
  - [2 · Memilih miner](#2--memilih-miner)
  - [3 · Sesi dan settle](#3--sesi-dan-settle)
  - [4 · Reclaim](#4--reclaim)
- [Angka hasil ukur](#angka-hasil-ukur)
- [Keputusan desain dan alasannya](#keputusan-desain-dan-alasannya)
- [Model keamanan](#model-keamanan)
- [Peta file](#peta-file)
- [Troubleshooting](#troubleshooting)
- [Batas yang diketahui](#batas-yang-diketahui)
- [Dokumentasi](#dokumentasi)

---

## Kebutuhan

| Item | Nilai |
|---|---|
| Node | **≥ 20** (`AbortSignal.timeout`, `undici`, `fetch` bawaan) |
| OS | Linux, macOS, Windows |
| Chain | FLOP Testnet — genesis `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` |
| Format alamat | ss58, prefix `42` |
| RPC | `wss://testnet.flop.network` (satu-satunya endpoint yang mengikuti chain asli) |
| Wallet | keystore JSON terenkripsi + satu file password (satu baris) |

---

## Instalasi

```bash
git clone https://github.com/frianowzki/flopinowzki.git
cd flopinowzki
npm install
```

Lalu:

```bash
cp config.example.json config.json      # Windows: copy config.example.json config.json
mkdir -p wallets

# wallets/my-wallet.json  -> keystore terenkripsi (tidak pernah keluar dari mesinmu)
# wallets/password.txt    -> hanya password, satu baris, chmod 600
```

Cek dulu sebelum mengizinkan ia membelanjakan apa pun:

```bash
node status.mjs  --config config.json             # saldo + voucher, dibaca dari chain
node scan.mjs    --config config.json             # miner mana yang benar-benar ready
node spend.mjs   --config config.json --dry-run   # apakah akan buka sesi? tanpa uang bergerak
node reclaim.mjs --config config.json --once      # hanya menutup yang sudah layak
```

Jalankan:

```bash
node farm.mjs --config config.json
```

`farm.mjs` mengawasi tiga worker — `claim`, `spend`, `reclaim` — dan menghidupkan ulang yang mati dengan backoff (60 s → 300 s). Tiap worker menulis log sendiri di sebelah wallet.

---

## Konfigurasi

| Key | Default | Arti |
|---|---|---|
| `rpc` | `wss://testnet.flop.network` | endpoint chain. Selain ini berisiko melihat chain fork |
| `faucet` | `https://faucet.flop.network` | base URL faucet |
| `models` | `["auto"]` | `"auto"` = urut berdasarkan ketersediaan hidup; atau daftar tetap yang dicoba berurutan |
| `modelRank` | `["32b","14b","8b","4b"]` | urutan preferensi untuk `"auto"` |
| `escrow` | `10` | FLOP yang dikunci per sesi |
| `escrowMax` | `10` | plafon keras — miner dengan floor aneh tidak bisa membuka channel raksasa |
| `tokens` | `1024` | token output per sesi; 1024 adalah plafon jaringan |
| `sessionTimeout` | `1800` | detik menunggu settle sebelum menyerah |
| `pauseSeconds` | `30` | jeda antar putaran |
| `maxTriesPerRound` | `3` | jumlah sesi yang boleh dibuka dalam satu putaran sebelum berhenti — tiap percobaan tetap bayar fee |
| `reclaimSeconds` | `300` | seberapa sering `reclaim.mjs` menyapu |
| `claimMinHours` | `0` | cooldown lokal. **0 = biar server yang menentukan** |
| `requireBalance` | `true` | tolak buka sesi yang saldo tidak cukup; isi `false` hanya jika ada pihak lain yang mengisi saldo |
| `shards` / `shard` | `1` / `0` | bagi kandidat miner antar worker agar tidak berebut miner termurah yang sama |
| `directories` | 5 bawaan | endpoint direktori miner |
| `prompt` | acak dari 5 | prompt tetap, bukan acak |
| `wallets[].name` | — | label di log |
| `wallets[].keystore` | — | path ke keystore JSON terenkripsi |
| `wallets[].passfile` | — | path ke file berisi password |
| `wallets[].proxy` | `""` | opsional `http://user:pass@host:port` untuk faucet + miner |

String kosong berarti "pakai default". `rpc` dan `faucet` otomatis diberi skema bila tidak ditulis.

---

## Perintah

| Perintah | Fungsi | Flag berguna |
|---|---|---|
| `node farm.mjs` | jalankan claim + spend + reclaim, restart worker mati dengan backoff | `--config` |
| `node claim.mjs` | loop faucet: async `202`, polling receipt, rotasi nonce | `--once`, `--wallet` |
| `node spend.mjs` | satu sesi berbayar per wallet per putaran | `--rounds N`, `--dry-run`, `--wallet` |
| `node reclaim.mjs` | sapuan menutup semua channel yang layak | `--once`, `--every 300`, `--wallet` |
| `node status.mjs` | saldo, voucher, hitungan sesi, claim terakhir | `--json` |
| `node vouchers.mjs` | voucher on-chain: mints, total unit, 5 mint terakhir | `--address`, `--json` |
| `node scan.mjs` | probe **semua** endpoint direktori, laporkan yang ready | `--concurrency 30`, `--model`, `--json` |
| `node models.mjs` | ketersediaan per model, bukan per endpoint | `--probe 12`, `--json` |
| `node session.mjs` | buka tepat satu sesi, atau audit satu sesi | `--reconcile 0x…`, `--debug` |
| `node reclaim_extra.mjs` | pengirim transaksi di balik `reclaim.mjs` | `--all`, `--channel 0x…`, `--dry-run`, `--force` |
| `./push.sh N [escrow]` | N ronde settlement, miner termurah dulu, gagal = cooldown 30 menit | `FLOP_CONFIG` |
| `./cycle.sh N` | belanja separuh saldo, ambil refill, ulangi N kali | — |
| `./reconcile.sh` | kredit miner yang settlement-nya masuk setelah ronde ditutup | — |
| `node journal.mjs` | daftar atau tambah ronde pending secara manual | `add`, `list`, `drop` |
| `./dailyclaim.sh` | borong seluruh jatah faucet dalam satu jendela | `--quiet` |
| `./walletwatch.sh` | isi ulang saat rendah, hitung escrow, tutup channel jatuh tempo | `--quiet` |
| `./fundwatch.sh` | cek kesehatan faucet sebelum meminta | `--claim`, `--quiet` |
| `node pick.mjs` | miner berikutnya, melewati yang sedang cooldown | `--ok`, `--failed` |
| `node bal.mjs` | saldo bebas dalam FLOP, satu baris | `<keystore>` |

Semua perintah menerima `--config <file>`.

---

---

## Aturan uang yang tidak kelihatan

Tiga angka ini yang menentukan run tumbuh atau terkuras, dan tidak satu pun ada di `--help`.

**Refill = 2x gross spend channel**, minimum 10 FLOP, maksimal 1000 FLOP per akun per 24 jam
bergulir. Ini kalimat asli dari faucet:

> Refills scale at 2x finalized gross compute-channel spend, with a 10 FLOP minimum and a 1000
> FLOP per-account rolling 24h cap. Near the cap, refills use the remaining whole-FLOP allowance
> down to 2 FLOP. Qualifying refills have no address cooldown.

Jadi belanja separuh saldo lalu claim: `10 -> belanja 5 -> balik 10 -> 15`, dan siklus berikutnya
mulai dari angka lebih besar. `refillFlop: 10` di `/limits` itu **batas bawah**, bukan batas atas.

**Tiga grant per IP per hari adalah batas yang sebenarnya mengikat.**

```
"perClient": { "ipGrantsPerDay": 3, "ipRangeGrantsPerDay": 20 }
```

Cap 1000 FLOP/hari itu plafon, bukan jatah: untuk menyentuhnya harus membelanjakan beberapa ratus
FLOP, dan dari satu alamat hanya ada tiga kesempatan claim per hari. Jadi yang berguna bukan
menambah ronde, tapi memperbesar spend per ronde — itulah `step.sh` dengan `FLOP_ESCROW_DIV=2`.

**Settlement bisa masuk setelah klien menyerah.** Mint teramati muncul lima sampai tiga puluh
menit setelah ronde melaporkan `outcome unknown`. `push.sh` menunggu grace window yang bisa diatur
(`FLOP_VOUCHER_GRACE_MIN`, default 10), lalu mencatat ronde itu supaya `reconcile.sh` bisa
mengkredit miner saat mint-nya benar-benar muncul.

**Baca lewat HTTP, transaksi lewat socket.** Websocket testnet terukur 20-40 detik per query,
sementara node yang sama menjawab JSON-RPC lewat HTTPS sekitar 0,3 detik. `bal.mjs` dan `status.mjs`
memakai HTTP; apa pun yang butuh subscription tetap memakai websocket.

**Deadline channel harus lebih panjang dari inference-nya.** `session.mjs --duration 300`
memotong setiap sesi sebelum miner sempat settle; pesannya (`no settlement within 300s`) sama
persis dengan miner yang tidak menjawab, jadi mudah salah menyalahkan pihak yang salah.
`--duration 900` settle.

**Sesi gagal itu kehilangan fee buka, bukan escrow.** Escrow kembali saat deadline lewat dan
channel di-force-close, jadi kegagalan mahal di waktu, bukan di modal. Karena itu miner yang
gagal diparkir 30 menit, bukan diulang langsung: yang hangus cuma fee, dan mengulang berarti
membakarnya lagi.

---

## Otomasi yang jalan sendiri

| Skrip | Jadwal | Yang dijaga |
|---|---|---|
| `dailyclaim.sh` | sekali sehari, mis. 08:00 | claim cicil yang menghabiskan jatah per-IP |
| `walletwatch.sh` | tiap 5 menit | escrow melenceng dari saldo, channel jatuh tempo terlewat |
| `push.sh` | manual atau dari `cycle.sh` | membakar fee di miner yang tidak pernah settle |
| `fundwatch.sh` | tiap 15 menit | claim saat wallet faucet sendiri kosong |

`walletwatch.sh` menjaga escrow di **separuh saldo** (minimum 1, maksimum 25). Separuh adalah
ukuran yang selalu memenuhi syarat refill dan masih menyisakan satu ronde kalau sesinya gagal.

## Cara kerja

```
 ┌─────────┐   202 + receipt   ┌──────────┐   escrow   ┌───────────┐
 │ faucet  │ ────────────────► │  wallet  │ ─────────► │  channel  │
 └─────────┘                   └──────────┘            └─────┬─────┘
      ▲                             ▲                        │ compute
      │ refill = 2 × spend          │ escrow kembali         │ 1024 tok
      │                             │                        ▼
      │                       ┌─────┴─────┐            ┌───────────┐
      └───────────────────────│  reclaim  │◄───────────│  settle?  │
                              └───────────┘  timeout   └───────────┘
```

### 1 · Faucet

Claim itu pesan bertanda tangan, bukan sesi:

```
flop-faucet-agent/v1|<genesis>|<ss58 address>|<nonce>
```

ed25519, dikirim sebagai hex ke `/v1/testnet/agent-claims` dengan `async: true`.

| Jawaban | Arti | Yang dilakukan script |
|---|---|---|
| `200` | dibayar sinkron | selesai |
| `202` + receipt | diterima, antre | polling `/status` dengan `Authorization: Bearer <receipt>` sampai `finalized` |
| `503 faucet_busy` | edge penuh, **tidak ada yang dibayar** | ulangi **payload sama** setelah 7–12 s |
| `409 nonce_reused` | nonce itu sudah final | rotasi ke nonce baru |
| `403 agent_spend_missing` | butuh ≥ 0,425 FLOP settle | jeda 30 menit |
| `403 agent_daily_cap` | kuota 24 jam habis | jeda 30 menit |
| `502 transfer_failed` | gagal di sisi faucet, tidak dibayar | nonce baru nanti |

Kenapa retry cepat dengan nonce sama: payload identik = transaksi identik, jadi mustahil dibayar dua kali. Cadence 60 detik tidak pernah menangkap grant dalam 105 percobaan; 7–12 detik menangkapnya di percobaan ke-8.

Jalur claim diuji ke mock faucet yang **memverifikasi tanda tangan secara independen**:

```
503 → 503 → 409 (rotasi) → 202 → finalized
{"attempts":4,"distinctNonces":2,"signaturesAllValid":true}
```

`distinctNonces: 2` membuktikan nonce bertahan melewati dua `503` tanpa berubah, dan hanya berubah saat `409`.

### 2 · Memilih miner

Dua probe. Semua harus lulus, kalau tidak sesi tidak dibuka:

```
1. PROOF        /session/info-proof hidup (genesis, ready, model)
2. SLOT         /session/offer mengembalikan 200
```

Membuka sesi tetap membayar fee walau worker tidak menghasilkan compute, jadi miner yang gagal satu probe dilewati, bukan dicoba.

Kandidat diambil dari lima direktori, dideduplikasi per **(miner, model)**, lalu disaring:

- `floor <= escrowMax` — miner yang minta lebih dari batasmu langsung dibuang
- model cocok dengan target saat ini
- kurang dari **2 strike** untuk pasangan `model:miner` itu

Worker membagi daftar kandidat dengan `crc32(miner) % shards`. Irisan dengan kurang dari tiga kandidat kembali ke pool penuh — kalau tidak, pool tipis membuat worker menganggur berjam-jam.

Sesi gagal mencatat satu strike; settle mereset. Dua strike mengeluarkan miner dari pool model itu.

### 3 · Sesi dan settle

```
escrow = max(config.escrow, miner.floor)      dibatasi escrowMax
tokens = 1024                                 plafon jaringan, bukan batas model
via    = force                                channel id dipatok sebelum submit
fee    = base 0.0121 × nextFeeMultiplier      plafon 1000×
RPC    = 90 s                                 timeout pendek menghasilkan "outcome unknown"
```

Sesi berakhir `cooperative`, `force`, atau `timeout`. Hanya sesi yang settle yang membayar miner dan mencetak voucher. Laporan klien tidak pernah dipercaya — setelah tiap percobaan script membaca saldo akun dan, bila ada channel id, merekonsiliasi ke chain.

Penjaga saldo: wallet harus punya `escrow + 2` FLOP bebas sebelum sesi dimulai, sehingga sesi tidak pernah dibuka dengan saldo yang tidak cukup menutup fee-nya sendiri.

### 4 · Reclaim

Tidak ada refund pasif. Escrow kembali hanya kalau ada transaksi yang dikirim:

| Kondisi channel | Call | Hasil |
|---|---|---|
| `open`, deadline lewat | `computeChannel.timeout` | escrow penuh kembali |
| `pendingAck` | `computeChannel.expireForceOpen` | escrow kembali |
| `forcePending` | `computeChannel.finalize` | dana dibagi |
| `open`, deadline **belum** lewat | — | dilaporkan `NOT_DUE`, tidak ada yang dikirim |
| fee > escrow | — | dilaporkan `SKIP_NOT_WORTH_FEE`, sengaja dilewati |

Deadline dibaca dari storage channel itu sendiri (`sla.maxDuration` + `openedAt`), bukan ditebak. Kalau chain menolak nonce sebagai basi — biasanya karena proses lain menandatangani wallet yang sama — script menunggu empat detik lalu mencoba sekali lagi.

---

## Angka hasil ukur

Semua angka di bawah berasal dari pembacaan chain dan log nyata.

| Metrik | Nilai |
|---|---|
| Fee open pada multiplier 50–60× | 0,60–0,73 FLOP (fee = 0,0121 × multiplier) |
| Fee open pada multiplier 85–99× | 1,03–1,20 FLOP |
| Fee settle | ~0,44 FLOP |
| Tingkat settle, `sessionTimeout 600` | 52% |
| Tingkat settle, `sessionTimeout 1200` | **74%** |
| Tingkat settle, run live 15 Des (`--duration 900`, escrow 1-10) | ~30-40% dari percobaan |
| Pertumbuhan voucher, run live 15 Des | +5 sampai +6 tiap 25-30 menit selama loop jalan |
| Escrow per settle (campuran model) | 8,45 FLOP |
| `G_n` per settle | 23.939 |
| `G_n` per 1 FLOP escrow | 2.833 |
| Voucher | **1:1** dengan escrow yang settle |
| Escrow pernah nyangkut (kumulatif) | 775,8 FLOP |
| Escrow kembali lewat `timeout` | 775,8 FLOP |
| Escrow hilang permanen | **0** |
| Baca lewat websocket (terukur) | 24.000 ms, lalu timeout 40.000 ms |
| Baca lewat HTTP (terukur) | ~280 ms untuk query yang sama |
| Grant per IP per hari | **3** (`ipGrantsPerDay`) |
| Grant per blok IP per hari | 20 (`ipRangeGrantsPerDay`) |

**`G_n` per model** (1024 token; cocok dengan `2 × params × tokens`):

| Model | `G_n` per sesi | `G_n` per FLOP |
|---|---|---|
| 4b | 9.036 | 904 |
| 8b | 18.035 | 1.804 |
| 14b | 32.406 | 3.241 |
| 32b | 71.988 | 7.199 |

**Plafon token, sudah diuji:**

| Token | Hasil |
|---|---|
| 1024 | settle normal |
| 2048 | worker diam, compute 0 |
| 4096 | sama |
| 8192 | sama |

**Aturan faucet, dibaca dari `/limits` dan `/chain`:**

```
grant pertama     1 FLOP
refill            2 × spend sejak grant terakhir
minimum refill    10 FLOP
syarat spend      0,425 FLOP settle
cap bergulir      1000 FLOP / 24 jam
cooldown          tidak ada — yang mengikat adalah spend dan cap
```

---

## Keputusan desain dan alasannya

| Keputusan | Alasan |
|---|---|
| Nonce tetap saat `503` | payload tidak berubah, jadi transaksinya tidak berubah; rotasi membuang percobaan yang sah |
| Retry 7–12 s, bukan 60 s | terukur: 105 percobaan @60 s menghasilkan nol grant |
| `claimMinHours: 0` | cooldown lokal justru memblokir refill yang diizinkan faucet; server satu-satunya otoritas |
| 1024 token | 2048 ke atas konsisten menghasilkan compute 0 — worker berhenti merespons |
| `sessionTimeout` 1200–1800 | 600 s memotong miner lambat: 41% timeout |
| escrow 6–10 | fee open tetap per transaksi, jadi escrow besar menekan overhead dari ~20% ke ~8% |
| tiga gate sebelum buka | fee tetap keluar walau compute nol |
| 2 strike per `model:miner` | satu RPC putus tidak boleh menghapus miner bagus selamanya |
| sharding dengan fallback pool penuh | tanpa itu lima worker memilih miner termurah yang sama; dengan irisan keras mereka mati di pool tipis |
| `NOT_DUE` sebelum kirim | `timeout` yang ditolak = round trip sia-sia dan log menyesatkan |
| satu penulis per wallet | dua penandatangan pada satu akun menghasilkan `1010 Transaction is outdated` / `1014 Priority is too low` |
| `escrowMax` selalu ditegakkan | miner yang memasang floor 50 FLOP tidak boleh bisa mengunci 50 FLOP |

---

## Model keamanan

- **Password tidak pernah berpindah.** Dibaca dari file, tidak dari argv, tidak dicetak, tidak masuk log.
- **Lock per wallet.** Dibuat dengan `wx` sehingga dua proses tidak bisa menang bersamaan; lock dengan PID mati dibersihkan otomatis.
- **Plafon escrow keras.** `escrowMax` membatasi setiap channel, apa pun yang diminta miner.
- **Identitas chain diperiksa.** Genesis hash diverifikasi, bukan sekadar "berhasil connect".
- **Dry run.** `spend --dry-run` dan `reclaim_extra --dry-run` menjalankan seluruh keputusan tanpa uang bergerak.
- **Log terbatas.** Dipotong di 3 MB per tag.
- **Kegagalan yang ramah.** Config hilang, JSON rusak, atau password salah mencetak satu baris yang bisa ditindaklanjuti; `FLOP_DEBUG=1` menampilkan trace penuh.

---

## Peta file

| File | Tanggung jawab |
|---|---|
| `farm.mjs` | supervisor: spawn claim/spend/reclaim, restart dengan backoff |
| `claim.mjs` | faucet: tanda tangan, receipt async, kebijakan nonce, backoff |
| `spend.mjs` | discovery miner, tiga gate, sharding, strike, satu sesi per putaran |
| `session.mjs` | satu sesi langsung lewat SDK resmi; rekonsiliasi channel |
| `reclaim.mjs` | loop sapuan per wallet, dengan lock |
| `reclaim_extra.mjs` | pilih `timeout` / `expireForceOpen` / `finalize` lalu kirim |
| `status.mjs` | snapshot chain: saldo bebas, voucher, hitungan |
| `vouchers.mjs` | stream voucher on-chain: mints, total unit, mint terakhir |
| `scan.mjs` | scan penuh direktori dengan probe dua gate |
| `models.mjs` | ketersediaan per model dengan probe paralel |
| `balcached.sh` | saldo dengan cache 15 detik dan retry, untuk skrip shell |
| `session_offer.mjs` | sesi panjang offer-open: N turn satu prompt 40k token, tunggu allowance kalibrasi, close cooperative (preset `offer-long-14b`) |
| `deploy.sh` | menyalin file rilis ke samping target lalu rename, jadi skrip yang berjalan tidak pernah terpotong |
| `harvest.sh` | loop escrow kecil: belanja minimum, ambil lantai 10 FLOP, ulangi |
| `ladder.sh` | tangga bertahap: lewati ambang 5 FLOP, lalu besarkan spend sampai cap |
| `presets/` | konfigurasi bernama: conservative, balanced, aggressive, tiny, gn-max, claim-only, offer-long-14b |
| `step.sh` | satu anak tangga per pemanggilan, jadi scheduler yang menggerakkan dan gagal = satu tick |
| `cycle.sh` | belanja separuh saldo, ambil refill, ulangi |
| `journal.mjs` | mencatat ronde yang settlement-nya belum terkonfirmasi, untuk rekonsiliasi |
| `reconcile.sh` | menanyakan ke chain apakah mint telat itu masuk, lalu mengkredit miner |
| `push.sh` | ronde settlement, miner termurah, cooldown 30 menit saat gagal |
| `dailyclaim.sh` | sekali sehari borong seluruh jatah faucet |
| `walletwatch.sh` | escrow dari saldo, tutup channel jatuh tempo, isi ulang saat rendah |
| `fundwatch.sh` | cek faucet sanggup bayar sebelum meminta |
| `pick.mjs` | miner berikutnya, melewati yang cooldown |
| `bal.mjs` | saldo FLOP satu baris |
| `proof.mjs` | verifikasi `info-proof` miner: tanda tangan sr25519 atas challenge, akun miner, dan identitas model |
> `info-proof` diverifikasi secara kriptografis: session key menandatangani challenge baru, akun di
> dalam proof harus sama dengan alamat yang diiklankan direktori, dan identitas model ikut di-hash.
> Body JSON statis tidak bisa lolos. Enclave key belum dicek terhadap registrasi on-chain — itu
> batas kepercayaan yang tersisa.

| `common.mjs` | config, state per wallet (`state-<wallet>-<kind>.json`), log (`<wallet>-<tag>.log`), lock, proxy fetch, proses anak, error ramah |

---

## Troubleshooting

| Gejala | Arti | Tindakan |
|---|---|---|
| `503 faucet_busy` berulang | edge penuh | tidak ada — retry 7–12 s menangani |
| `409 nonce_reused` | nonce sudah final | rotasi otomatis |
| `403 agent_spend_missing` | belum ada 0,425 FLOP settle | selesaikan satu sesi |
| `403 agent_daily_cap` | 1000 FLOP / 24 jam terpakai | tunggu jendela berikutnya |
| `NOT_DUE` | deadline channel belum lewat | tunggu; sapuan akan mencoba lagi |
| `SKIP_NOT_WORTH_FEE` | fee reclaim melebihi escrow | sengaja dilewati |
| `1010 Transaction is outdated` | nonce basi — ada proses lain memakai wallet ini | jalankan reclaim di **satu** mesin |
| `1014 Priority is too low` | transaksi nonce sama masih di pool | hentikan penulis kedua, ulangi |
| `cannot reach … after 30s` | RPC salah/mati | periksa `rpc` di config |
| `no live signed offer` | offer kedaluwarsa | pilih miner lain lewat `scan.mjs` |
| `outcome unknown` saat open | RPC terlalu lambat, transaksi mungkin masuk | rekonsiliasi channel id sebelum retry |
| config not found / JSON rusak | belum ada `config.json` | salin `config.example.json` |
| `Invalid package config …package.json` atau file 0 byte di `node_modules` | instalasi terpotong, biasanya disk penuh (`npm error nospc`) | kosongkan disk, `rm -rf node_modules`, `npm install` lagi |

---

## Batas yang diketahui

**FLOP testnet tidak punya nilai uang.** Dokumentasi jaringan menyatakan grant faucet tidak
menghasilkan kredit airdrop; yang mencatat aktivitas adalah voucher Agent, yang tercetak 1:1 dengan
escrow yang settle. Anggap saldo sebagai bahan bakar testing, bukan hadiah.


- **Kapasitas faucet dibagi bersama.** Ledakan `503` adalah sifat kapasitas edge, bukan bug klien.
- **32b jarang siap.** Dari scan berulang, `qwen/qwen3-32b-fp8` biasanya 0–1 endpoint ready, sedangkan 14b yang menanggung beban. Karena itu ada `models: ["auto"]`.
- **Nilai leaderboard bukan aset 1:1.** Voucher on-chain dicetak 1:1 dengan escrow yang settle, tetapi skor leaderboard memakai `min(paid, G_n × 2e-8)`, dan `G_n` yang mengikat. Model lebih tinggi menaikkan `G_n` per voucher tanpa menaikkan escrow.
- **Enclave key tidak terikat on-chain.** `flopSessionKeys.sessions(miner, enclave)` mengembalikan
  `null` dan `sessionCount` `0` untuk miner yang sedang melayani trafik saat audit ini, jadi
  perbandingan dengan key terdaftar tidak bisa dipakai sebagai gate. Yang dibuktikan verifier:
  kepemilikan enclave key, kebaruan challenge, dan bahwa proof menyebut akun miner yang diiklankan;
  host yang menyalin account id lalu menandatangani dengan key sendiri masih bisa lolos. Penahan
  sebenarnya adalah chain: channel dibuka atas akun miner, jadi endpoint palsu tidak bisa mengambil
  escrow — paling banyak membuang satu fee sesi.
- **Satu host per wallet.** Lock bersifat per mesin, bukan global.

---

## Dokumentasi

| Dokumen | Isi |
|---|---|
| [`flop_farmOS-ID.md`](flop_farmOS-ID.md) | playbook lengkap bahasa Indonesia — 17 bab, 33 bug terdokumentasi, runbook |
| [`flop_farmOS-EN.md`](flop_farmOS-EN.md) | playbook yang sama dalam bahasa Inggris |
| [`CREDITS.md`](CREDITS.md) | atribusi dan daftar kontribusi teknis |
| [`LICENSE`](LICENSE) | Attribution License |

## Tes

```bash
npm test            # suite state/lock + suite differential proof
npm run test:state  # lock, PID mati, state atomik, isolasi per wallet
npm run test:proof  # proof.mjs dibandingkan dengan SDK resmi, per kasus
```

`tests/proof.diff.test.mjs` menandatangani proof asli dengan key sr25519 yang dibuat saat tes,
lalu membandingkan verifier repo ini dengan verifier SDK: byte pesan identik, keputusan identik
pada delapan bentuk valid, sepuluh pemalsuan, dan tiga kasus salah target.

`tests/money.test.mjs` menjalankan script asli terhadap faucet dan miner lokal, dengan anak
sesi/reclaim di-stub: sesi settle, sesi gagal (strike + cap putaran), endpoint palsu, penanganan
claim 503/409/202, dan satu sapuan reclaim. `.github/workflows/test.yml` menjalankan seluruh suite
di Node 20 dan 22 untuk setiap push.

---

<p align="center">
<b>flop_farmOS</b> — dibuat & dirawat oleh <a href="https://github.com/frianowzki">@frianowzki</a><br>
<sub>Kredit wajib dipertahankan saat menyalin atau memodifikasi — lihat <a href="CREDITS.md">CREDITS.md</a>.<br>
Bukan afiliasi resmi FLOP Labs. Dana testnet tidak bernilai; bug-nya nyata.</sub>
</p>
