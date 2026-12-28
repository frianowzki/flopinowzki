<div align="right">

[English](README.md) &nbsp;·&nbsp; **Bahasa Indonesia**

</div>

<h1 align="center">flop_farmOS</h1>

<p align="center"><b>Automasi wallet FLOP testnet — claim, offer, infer, settle, reclaim.</b></p>

<p align="center">
  <a href="https://nodejs.org"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-3c873a?style=flat-square"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-attribution-fbbf24?style=flat-square"></a>
  <a href="https://github.com/frianowzki"><img alt="author" src="https://img.shields.io/badge/by-%40frianowzki-5ac8fa?style=flat-square"></a>
</p>


---

## Apa ini

Set automasi untuk wallet FLOP testnet. Seluruh putaran uangnya jalan sendiri, 24 jam:

```
 grant faucet ──▶ offer live dipilih (3 indexer, urut snapshot)
        ▲                      │
        │                      ▼
   reclaim / timeout ◀── ChannelSession (auth enclave-key, turn, max_tokens 256)
                               │
                               ▼
                     settle  (cooperative close)
                               │
                               ▼
                   voucher = min(escrow, G_n × 2e-8)
```

Semua angka uang yang dilaporkan dibaca balik dari chain atau dari log settlement wallet
sendiri — tidak ada angka hardcode, tidak ada snapshot yang pura-pura live.

---

## Model voucher (apa yang berubah sejak tarif)

Sejak runtime **1.14.57** (blok 1.497.059, 16 Des 2026) satu settlement menghasilkan paling banyak:

```
tariff  = 0,00000002 FLOP × verified G_n          (sisi agent)
miner   = min(net receipt, tariff setelah fee)     (spot: miner 85 %, validator 15 %)
voucher = min(settled spend, tariff)
```

Konsekuensi yang jadi dasar desain:

- **Besar escrow tidak lagi membeli voucher** — batasnya tarif, jadi **G_n adalah target**.
- Budget G_n per channel ditetapkan saat open oleh snapshot chain:
  `budgetGn = snapshotCap × (maxDuration − 280)`.
- Miner dengan snapshot tinggi (data sampai **40.443** di Qwen3-14B) memberi
  `40.000 × 2.120 ≈ 85M G_n ≈ 1,7 voucher` untuk sesi 2400 blok.
- **DeepSeek-V4.1-Flash-1017 (763B)** punya snapshot sampai **611.483**; terukur
  **1,04–1,10M G_n per turn** (`ms` 6–145 dtk). Sesi 3600 blok dengan ~314 turn dapat
  sekitar **330M G_n ≈ 6,6 voucher** — 14B jadi pekerja harian, 763B jadi target big score.
- Pool konversi agent **1,2 B token**; supply voucher agent jaringan
  `= Σ G_n × 2e-8` (miner 85 % dari itu). Supply di-refresh dari explorer dan di-cache
  bersama timestamp (`lb/market.json`) — tidak pernah ditulis mati di kode.

---

## Cara satu sesi berjalan (jalur panas)

`session_offer.mjs` adalah runner-nya. Satu pemanggilan = satu channel:

1. **Pilih offer** — signed spot offer dari tiga indexer (`mailbox`, `hayesfloptribe`,
   `flopmesh`) **plus quote langsung** (`POST /session/offer`) ke endpoint miner untuk model yang
   listing indexer-nya telat (DeepSeek), disaring `minEscrow ≤ 500`, `duration ≥ 900`,
   `expiry > head + 10`, bukan blacklist, lalu diurutkan berdasarkan **snapshot cap** miner
   (`miners_db.json`).
2. **Open** — `openChannelWithProfiledOffer` (jalur offer, bukan force-open). Cek ulang
   `usedOfferNonces`, pilih ulang kalau nonce keburu diambil saat antre.
3. **Snapshot gate** — baca `channelCalibrationSnapshots(channelId)`:
   - Qwen: `MAXT = min(96, floor(maxDuration × 1.57 / 90))` → 62 turn @3600, 83 @4800, `CAL = 1.32`
   - DeepSeek: `MAXT = min(1024, floor(maxDuration × 1.57 / 18))` → 314 turn @3600, `CAL = 0.58`
     (terukur 1,04M gN/turn)
   - kalau prompt penuh tidak muat budget, prompt di-trim binary search sehingga
     `MAXT × gnOfChars(len) × CAL ≤ budgetGn`
   - **adaptive stop**: tiap turn loop membandingkan sisa blok dengan
     `(sisa turn × rata-rata blok/turn) + tunggu allowance + 80` lalu mengecilkan `turns` supaya
     sesi selalu settle sebelum `openedAt + maxDuration`
4. **Session info** — `rt.info(channelId, key, openedCh.enclaveKey)`. Enclave key di header
   adalah fix terpenting di repo ini (lihat bagian Engineering). 5 percobaan dengan verifikasi
   identitas (`modelHash`, `measuredRoot`, `decodePolicyHash`, `precision`).
5. **Turn** — `turns` × turn chat, `max_tokens 256`, 10 retry per turn untuk error transient,
   outcome wait 50 iterasi.
6. **Settle** — tunggu allowance on-chain (`gn ≤ snap × elapsed blok`), lalu cooperative
   `close`; baris JSON terakhir membawa `gn`, `turnsVerified`, `settlement.txHash`.
7. **Reclaim** — sisanya dipulihkan lewat `timeout` / `expireForceOpen` sesuai timer
   (`reclaim.mjs`), dengan penjaga supaya tidak menembak tx yang pasti ditolak.

---

## Engineering highlights

| fix | yang diselesaikan |
|---|---|
| **`rt.info(…, openedCh.enclaveKey)`** | tanpa argumen ketiga SDK mengirim `x-flop-session-key: 0x`; gateway menjawab 421 "wrong session route" **tanpa** header challenge, jadi `/session/info` gagal 14/14 dan channel membakar deadline-nya dengan nol turn |
| **kalibrasi meter `CAL = 1.32`** | estimator gN internal ~1,26× di bawah gN terukur (690.978 vs 547.588 per turn). Dengan faktor ini sesi berhenti overshoot allowance dan close, bukan timeout |
| **prompt auto-trim** | binary search panjang prompt supaya jumlah turn tetap muat `snapshotCap × (maxDuration − 280)` |
| **`MAXT` 64 → 96** | dur 4800 bisa jalan 83 turn (~157M G_n) |
| **escrow minimal** | voucher yang diharapkan dihitung dulu (`turns ≈ dur×1,57/18` untuk DeepSeek × 1,05M gN, `dur×1,57/90` untuk Qwen × 0,62M gN, × 2e-8), lalu `esc = min(2×minEscrow, max(1,1, minEscrow×1,05+0,01, voucher))` — maksimal 2× minimum miner, tidak pernah diskalakan ke saldo wallet. Escrow cuma batas atas payout (`min(escrow, G_n×2e-8)`), jadi kunci 29 FLOP untuk voucher 0,2 itu modal terbuang; Qwen kini ~1,1–1,6, DeepSeek tetap di minimum miner 45–60 |
| **identitas model 763B** | `modelName` on-chain berupa hex bytes (`0x646565…` → `deepseek-ai/DeepSeek-V4.1-Flash-1017`); miner melayani nama **lowercase**, jadi payload turn pakai `info.model` dari `/session/info` (`deepseek-ai/deepseek-v4.1-flash-1017`) — selain itu HTTP 500 "requested model … does not match …" |
| **quote offer langsung** | `POST /session/offer` ke endpoint miner saat offer indexer basi/terpakai (`OfferNonceUsed`); miner DeepSeek memberi quote bertanda tangan baru saat diminta |
| **feed flop-miner-doctor** | `sync_market.py` menarik `/api/network`, `/api/agent`, `/api/miners` tiap 10 menit → `lb/doctor.json` (`/api/doctor` di dashboard), dan merge `freeSlots`, `perSlotRateGn`, `healthTag`, `score` ke `miners_db.json` (aditif saja, field lama tidak ditimpa) |
| **filter offer** `minEscrow ≤ 500` | miner yang minta minimum 10–60+ FLOP ikut eligible, escrow mengikuti `minEscrow × 1.05` |
| **failover RPC** | `UnknownBlock` / 4003 → sampai 6 retry dengan rotasi endpoint RPC, jeda 6 dtk |
| **kebijakan tip di SDK** | `flopTipFor` sekarang juga memberi tip untuk `computeChannel.timeout` (0,05); 30 timeout tip-0 pernah menyumbat antrean nonce |
| **lock open per keystore** | lock `mkdir` supaya dua sesi tidak memakai nonce akun yang sama |

---

## Komponen

| file | peran |
|---|---|
| `session_offer.mjs` | runner sesi (offer → open → turn → settle) |
| `claim.mjs`, `claim-until-granted.sh` | claim faucet: nonce tetap saat 503, rotasi saat 409 |
| `reclaim.mjs`, `reclaim_extra.mjs` | sapuan timeout / expireForceOpen / refund |
| `miners_db.json`, `minerdb.py` | 2.330 miner (1.209 punya riwayat DeepSeek): burst cap, endpoint, snapshot max, rate per slot, free slot, health tag, statistik sukses |
| `health.py` | `/api/status`: saldo, voucher (tarif), G_n, jumlah settle, spent hari ini (WIB) |
| `dash.py`, `board.html` | dashboard leaderboard + token (explorer live → market cache → scan parsial berlabel) |
| `botd.mjs` | kartu Telegram interaktif (Refresh baca `/api/status` live) |
| `turn_alert.py` | satu alert Telegram per sesi settle — format detail, auto-hapus 3 menit |
| `sync_market.py` | tiap 10 menit: explorer traffic → `lb/market.json` + `lb/coverage.json`; flop-miner-doctor → `lb/doctor.json` + merge health miner |
| `chain_tracker.mjs` | subscribe event `computeChannel.Settled` on-chain, catat settlement (`chain-settles.jsonl`) |
| `watch.mjs`, `walletwatch.sh` | watcher saldo / grant / refund (diam, tanpa notif berisik) |

---

## Quick start

**Kebutuhan:** Node ≥ 20, keystore terenkripsi (Polkadot JSON) + file passwordnya, wallet
testnet berisi saldo, internet ke `wss://testnet.flop.network`.

```bash
git clone https://github.com/frianowzki/flopinowzki.git flop_farmOS
cd flop_farmOS
npm install

# config.json — satu wallet, model, rentang escrow
cp config.example.json config.json
#   {
#     "wallets": [
#       { "name": "main", "keystore": "/path/wallet.json", "passfile": "/path/.keypass" }
#     ]
#   }
#   hanya satu wallet — satu entri saja di list. keystore + passfile: chmod 600, jangan di-commit.
#   keystore + passfile chmod 600, jangan pernah di-commit

node claim.mjs --config config.json          # 1 · faucet
node session_offer.mjs \
  --keystore /path/wallet.json --passfile /path/.keypass \
  --rpc wss://testnet.flop.network \
  --miner <miner> --endpoint <url> --model qwen/qwen3-14b \
  --max-tokens 256 --turns 6 --duration 3600 --escrow 1.1 \
  --prompt-file prompts/prompt-vyn-1.txt     # 2 · satu sesi
node reclaim.mjs --config config.json        # 3 · reclaim yang sudah jatuh tempo
```

Atau jalankan loop-nya: `./cycle.sh` (claim → sniper → reclaim, terawasi), dengan
`flop-bot.service` dan `keepawake-health.service` sebagai endpoint UI / status.

---

## Data • telemetri (live, bukan mock)

- **`/api/status`** (health) — dihitung per request: cache saldo (≤20 dtk, refresh di
  background), voucher = `Σ min(escrow, gn×2e-8)` atas channel settled, spent hari ini
  (sejak 00:00 WIB) dari escrow settled, status faucet. Fallback ke cache settled dan log
  settlement lokal (`{"ok":true,…}` di `logs/snipe-*.log`) saat explorer mati.
- **settled cache** (`.settled-cache.json`) — channel wallet, dedupe per `channelId`,
  paginasi 100/baris, refresh single-flight.
- **chain tracker** — event `computeChannel.Settled` dibaca langsung dari RPC, ditulis sebagai
  baris JSON: `{block, at, channelId, agent, miner, gn, escrowFlop, voucher, minerPaidFlop, cooperative}`.
  Read-only, tanpa key.
- **supply / market** — `settlement-traffic` (workGn whole-life) tiap 10 menit ke
  `lb/market.json` + `savedAt`; rantai fallback: live → cache (umur dilabeli) → scan lokal
  (cakupan ~69 % sekarang, ditandai **PARTIAL**). Snapshot live: `workGn` ≈ **24,87 B** →
  supply voucher agen ≈ **497.322** (`Σ G_n × 2e-8`).
- **miner doctor** — `lb/doctor.json` (`/api/doctor`): fee multiplier jaringan, audit channel
  per agen (channel open, escrow recoverable, status spend-gate 0,425 FLOP) dan 20 miner sehat
  terverifikasi dengan `freeSlots` / `perSlotRateGn` / `healthTag`.
- **estimasi token** — supply agen `= workGn × 2e-8`, pool agen **1,2 B**, rate
  `1,2 B ÷ supply`, 25 % cair saat claim, sisanya unlock 3:1 lewat spend inference.

Supply di-refresh tiap 10 menit dari explorer (workGn × 2e-8) dan dilabeli umurnya; tidak ada yang hardcode.

---

## Model keamanan

- keystore terenkripsi; password di file terpisah `chmod 600` — bukan di argv, env, atau git
- tidak ada secret di log; endpoint tracker / status sama sekali tidak butuh key
- cap keras: escrow per tx, durasi sesi, retry buka, penjaga reclaim `NOT_DUE`
- signer settlement hanya menandatangani: `open`, `settle`, `timeout`, `forceack`, `toploc`
- `simulate before send` di jalur reclaim; cek saldo/allowance dibaca dari chain
- genesis hash diverifikasi saat connect, bukan sekadar "connected"

---

## Aturan uang yang tidak kelihatan

**Refill = 2× gross spend channel**, minimum 10 FLOP, maksimal 100 FLOP per akun per 24 jam
bergulir. Belanja separuh saldo lalu claim: `10 → 5 spend → +10 balik → 15`.

**Fee multiplier tinggi membuat sesi jadi rugi.** Tiap transaksi dikali
`transactionPayment.nextFeeMultiplier` (1× saat blok kosong, 50–60× saat penuh; runtime
maks 100×). `fees.mjs` melaporkan multiplier dan escrow terkecil yang layak; sniper menolak
open saat mode `wait` dan menaikkan escrow ke floor mode.

**Tiga grant per IP per hari** adalah batas yang mengikat — jadi yang berguna adalah spend
lebih besar per ronde, bukan lebih banyak ronde.

**Settlement bisa masuk setelah klien menyerah** — journal + rekonsiliasi mengkredit miner
saat mint muncul telat, bukan menghukumnya.

---

## Peta file

```
session_offer.mjs      satu sesi: offer → open → turn → settle
claim.mjs              claim faucet (signed, receipt async, aman nonce)
reclaim.mjs            sapuan timeout / expiry / refund
miners_db.json         metadata miner (cap, snapshot, endpoint, sukses)
minerdb.py             query DB miner (top / --settled / --ep)
health.py              /api/status (saldo, voucher, G_n, settled, spent)
dash.py                dashboard leaderboard + token
board.html             UI dashboard
botd.mjs               kartu Telegram interaktif
turn_alert.py          alert Telegram settlement (detail, TTL 3 menit)
sync_market.py         explorer traffic → lb/market.json tiap 10 menit
chain_tracker.mjs      listener event Settled on-chain
farm.mjs               supervisor: claim / spend / reclaim dengan backoff
models.mjs, scan.mjs   probing ketersediaan model/endpoint
presets/               resep sesi bernama
prompts/               preset prompt
tests/                 suite state/lock, money loop, proof differential
```

---

## Troubleshooting

| gejala | penyebab | tindakan |
|---|---|---|
| `miner did not advertise a session authentication challenge` | `rt.info` dipanggil tanpa enclave key | kirim `openedCh.enclaveKey` sebagai argumen ke-3 |
| `miner /session/info failed after N attempts` | auth miner gagal (421/401) | blacklist 30 menit, coba offer lain |
| `offer nonce … used/expired before submit` | offer diambil saat tx antre | pilih ulang offer live (cek nonce + expiry) |
| `MinerCapacityFullyReserved` | miner penuh | lewati dan urut ulang kandidat |
| `open retry N/6 after priority clash (Timeout)` | tip terlalu rendah saat chain sibuk | tip naik (base × 20 saat flush) |
| `UnknownBlock` / `4003` | RPC basi | rotasi RPC, retry ≤ 6, jeda 6 dtk |
| sesi berakhir `rc=1` tanpa settle | close terlalu cepat / allowance kurang | tunggu blok `allowance ok` sebelum close |
| voucher tidak bergerak | explorer 503 (settled cache basi) | supplement log + chain tracker jaga total tetap hidup |
| `503 faucet_busy` berulang | edge penuh | tidak ada — retry 7–12 dtk menangani |
| `409 nonce_reused` | nonce sudah final | rotasi otomatis |
| `1010 Transaction is outdated` / `1014 Priority is too low` | dua penulis di satu akun | jalankan satu signer per wallet |

---

## Batas yang diketahui

- **FLOP testnet tidak punya nilai uang** — voucher satu-satunya catatan; saldo cuma bahan bakar.
- **Kapasitas faucet dibagi bersama** — ledakan 503 adalah sifat edge, bukan bug klien.
- **DeepSeek 763B lambat dan naik-turun** — latensi turn bisa 6 dtk sampai 145 dtk di miner
  yang sama, jadi jumlah turn dibatasi adaptive stopper, bukan angka tetap; dan hanya beberapa
  endpoint DeepSeek yang memasang offer pada satu waktu.
- **32B jarang siap** dan hanya memberi ~22 % lebih gN/token (56,7 vs 46,5) dengan konteks
  lebih kecil, jadi 14B yang jadi pekerja utama.
- **Snapshot cap ditulis saat open** — snapshot rendah membatasi seluruh sesi (5–10M G_n → 0,10–0,20).
- **Ketersediaan leaderboard** tergantung endpoint traffic explorer; saat mati, dashboard
  melabeli angkanya **PARTIAL** daripada pura-pura.
- **Satu host per wallet** — lock lokal, bukan global.

---

## Dokumentasi

| dokumen | isi |
|---|---|
| [`flop_farmOS-EN.md`](flop_farmOS-EN.md) | playbook lengkap, Inggris — bab, bug terdokumentasi, runbook |
| [`flop_farmOS-ID.md`](flop_farmOS-ID.md) | playbook yang sama dalam bahasa Indonesia |
| [`CREDITS.md`](CREDITS.md) | atribusi dan kontribusi teknis |
| [`LICENSE`](LICENSE) | Attribution License |

## Tes

```bash
npm test            # suite state/lock + money loop + proof differential
npm run test:state  # lock, PID mati, state atomik
npm run test:proof  # proof.mjs vs SDK resmi, per kasus
```

`tests/proof.diff.test.mjs` menandatangani proof asli dengan key sr25519 lalu membandingkan
verifier repo ini dengan verifier SDK: byte pesan identik, keputusan identik pada delapan
bentuk valid, sepuluh pemalsuan, dan tiga kasus salah target.

`tests/money.test.mjs` menjalankan script asli terhadap faucet dan miner lokal: sesi settle,
sesi gagal (strike + cap putaran), endpoint palsu, penanganan claim 503/409/202, dan sapuan
reclaim. `.github/workflows/test.yml` menjalankan suite di Node 20 dan 22 setiap push.

---

<p align="center">
<b>flop_farmOS</b> — dibuat & dirawat oleh <a href="https://github.com/frianowzki">@frianowzki</a><br>
<sub>Kredit wajib dipertahankan saat menyalin atau memodifikasi — lihat <a href="CREDITS.md">CREDITS.md</a>.<br>
Bukan afiliasi resmi FLOP Labs. Dana testnet tidak bernilai; bug-nya nyata.</sub>
</p>
