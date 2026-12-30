# FLOP Signed-Offer Indexer — skeleton siap pakai (deploy lokal)

Dokumen ini berisi **semua file** untuk menjalankan indexer offer FLOP testnet sendiri:
server ringan (`GET /api/session-offers`), aggregator dari beberapa feeder publik, plus
quote langsung ke endpoint miner. **Zero npm dependency** — cuma butuh Node >= 20 (fetch bawaan).

---

## 1. Butuh storage / resource berapa?

| Item | Angka |
|---|---|
| RAM | **64–256 MB** (Node + ±5.000 offer di memori ≈ 5–8 MB data) |
| Disk — instalasi | **< 100 MB** (Node runtime ~30 MB + kode ~50 KB, tanpa node_modules) |
| Disk — runtime | **snapshot opsional ~6 MB**; kalau mau persist ke SQLite: live offers 5–15 MB; 30 hari riwayat ≈ **0,5–2 GB** |
| Disk — rekomendasi total | **2–5 GB** cukup (untuk log + snapshot + history kalau nanti ditambah) |
| Bandwidth — polling miner | 50–200 miner × `POST /session/offer` tiap 20 dtk ≈ **3–10 KB/s** |
| Bandwidth — melayani client | 1 respons `limit=100` ≈ **110 KB** JSON; fleet ramai 100–300 req/menit → **11–33 MB/menit** tanpa kompresi (gzip ~4–8× lebih kecil) |

**Yang bikin disk cepat habis (jangan dilakukan):** menyimpan raw response setiap poll
(5 MB × 2.880 cycle/hari ≈ **14 GB/hari**) atau log akses nginx tanpa rotasi. Cukup simpan
state di memori (±6 MB) atau snapshot sekali per beberapa menit; set `SNAPSHOT_FILE=` kosong
untuk mematikan sama sekali.

**Vm minimum:** 1 vCPU · 512 MB RAM · 2 GB disk · 1 IPv4 (atau di belakang Cloudflare Tunnel).

---

## 2. Kontrak API yang dipakai client (flop_farmOS `session_offer.mjs`)

```
GET /api/session-offers?model=<modelHash>&limit=100&offset=0[&miner=<ss58>][&minExpiry=<block>]
```

Respons (200):

```json
{
  "data": [
    {
      "offer": {
        "feeProfile": 1,
        "miner": "5EUQFToEBY4J2AjMGZNc2mT1satwLxi3cyMankAQxC5gWSTu",
        "modelHash": "0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce",
        "precision": 2,
        "enclaveKey": "0xa6306f0bc0b7f2e01ccfc95d6f2666a319f8551cebe404ae46cb3a6ad989846a",
        "minEscrow": "17000000000000000000",
        "maxTurns": 20,
        "maxDuration": "1800",
        "reattestEvery": 1,
        "capacityHint": 1,
        "expiry": "2194757",
        "nonce": "15338079558876325731"
      },
      "minerSignature": "0x…",
      "endpoint": "https://miner-host"
    }
  ],
  "pagination": { "total": 123, "limit": 100, "offset": 0, "hasMore": true },
  "updatedAt": 1798640753196
}
```

- Angka besar (`minEscrow`, `expiry`, `nonce`, `maxDuration`) **string digit** — jangan diubah jadi number (presisi 2^53 hilang).
- `endpoint` per baris dipakai client untuk `POST {endpoint}/session/offer` (direct quote) dan `/session/info-proof`.
- `GET /healthz` untuk cek hidup.

---

## 3. Cara kerja

```
seed feeds (mailbox / flopmesh / hayesfloptribe)  ──┐
                                                      ├─▶  cache offers (Map miner:nonce, TTL 30 mnt) ─▶ HTTP :8787
tiap miner endpoint: POST /session/offer (fresh signed quote) ──┘
```

- Tiap `REFRESH_MS` (20 dtk): tarik `data` dari seed feed → simpan barisnya + **belajar endpoint miner** dari `row.endpoint`, lalu **quote langsung** ke semua miner endpoint (`POST /session/offer`) supaya dapat offer yang lebih segar.
- Dedup kunci `miner:nonce`; prune baris yang tak terlihat > `PRUNE_MS`.
- Sort server: `minEscrow` naik lalu `maxTurns` turun (tier terbaik dulu, sama seperti SDK pick).

---

## 4. File 1 — `package.json`

```json
{
  "name": "flop-indexer",
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": { "start": "node index.mjs" }
}
```

## 5. File 2 — `index.mjs` (server lengkap)

```js
#!/usr/bin/env node
// flop-indexer — minimal signed-offer indexer for FLOP testnet.
// Node >= 20, zero npm dependencies (uses global fetch).
// Env: PORT (8787) · REFRESH_MS (20000) · TIMEOUT_MS (8000) · PRUNE_MS (30 min)
//      MAX_MINERS (200) · SEED_SOURCES (comma list) · MINERS_FILE (./miners.json)
//      SNAPSHOT_FILE ('' = off; e.g. ./snapshot.json) · BIND (0.0.0.0)

import http from 'node:http'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const PORT = Number(process.env.PORT || 8787)
const BIND = process.env.BIND || '0.0.0.0'
const REFRESH_MS = Number(process.env.REFRESH_MS || 20000)
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 8000)
const PRUNE_MS = Number(process.env.PRUNE_MS || 30 * 60 * 1000)
const MAX_MINERS = Number(process.env.MAX_MINERS || 200)
const SEED_SOURCES = (process.env.SEED_SOURCES ??
  'https://mailbox.testnet.flop.network,https://flopmesh.com,https://hayesfloptribe.com')
  .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
const MINERS_FILE = process.env.MINERS_FILE || './miners.json'
const SNAPSHOT_FILE = process.env.SNAPSHOT_FILE || ''

// ---- state ---------------------------------------------------------------
const miners = new Map()   // miner ss58 -> endpoint
const offers = new Map()   // `${miner}:${nonce}` -> { row, endpoint, src, lastSeen }
let updatedAt = 0
const stats = { ticks: 0, seedOk: 0, seedErr: 0, quoteOk: 0, quoteErr: 0, lastError: null }

if (existsSync(MINERS_FILE)) {
  try {
    for (const m of JSON.parse(readFileSync(MINERS_FILE, 'utf8'))) {
      if (m && m.miner && m.endpoint) miners.set(String(m.miner), String(m.endpoint).replace(/\/$/, ''))
    }
  } catch (e) { console.error('[miners.json]', e.message) }
}

function addRow(row, endpoint, src) {
  if (!row || !row.offer || !row.minerSignature) return false
  const o = row.offer
  if (!o.miner || !o.nonce || !o.modelHash) return false
  const key = `${o.miner}:${o.nonce}`
  offers.set(key, {
    row,
    endpoint: endpoint || row.endpoint || offers.get(key)?.endpoint || null,
    src,
    lastSeen: Date.now(),
  })
  const ep = row.endpoint || endpoint
  if (ep) miners.set(String(o.miner), String(ep).replace(/\/$/, ''))
  return true
}

async function pollSeed(host) {
  try {
    const r = await fetch(`${host}/api/session-offers?limit=100`, {
      headers: { 'user-agent': 'flop-indexer/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!r.ok) throw new Error(`http ${r.status}`)
    const j = await r.json()
    for (const x of (j.data || [])) addRow(x, x.endpoint, host)
    stats.seedOk++
  } catch (e) {
    stats.seedErr++
    stats.lastError = `seed ${host}: ${String(e?.message || e).slice(0, 120)}`
  }
}

async function quoteMiner(miner, endpoint) {
  try {
    const r = await fetch(`${endpoint}/session/offer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!r.ok) throw new Error(`http ${r.status}`)
    const j = await r.json()
    if (!addRow(j, endpoint, 'quote')) throw new Error('bad offer row')
    stats.quoteOk++
  } catch (e) {
    stats.quoteErr++
    stats.lastError = `quote ${endpoint}: ${String(e?.message || e).slice(0, 120)}`
  }
}

async function tick() {
  await Promise.allSettled(SEED_SOURCES.map(pollSeed))
  const targets = [...miners.entries()].slice(0, MAX_MINERS)
  await Promise.allSettled(targets.map(([m, e]) => quoteMiner(m, e)))
  const cutoff = Date.now() - PRUNE_MS
  for (const [k, v] of offers) if (v.lastSeen < cutoff) offers.delete(k)
  updatedAt = Date.now()
  stats.ticks++
  if (SNAPSHOT_FILE) {
    try {
      writeFileSync(`${SNAPSHOT_FILE}.tmp`,
        JSON.stringify({ updatedAt, rows: [...offers.values()].map((v) => v.row) }))
    } catch {}
  }
}

// ---- HTTP ----------------------------------------------------------------
function send(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  })
  res.end(body)
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' })
    return res.end()
  }
  if (u.pathname === '/healthz') {
    return send(res, 200, { ok: true, offers: offers.size, miners: miners.size, updatedAt, ...stats })
  }
  if (u.pathname !== '/api/session-offers') return send(res, 404, { error: 'not found' })

  const model = (u.searchParams.get('model') || '').toLowerCase()
  const miner = u.searchParams.get('miner') || ''
  const minExpiry = Number(u.searchParams.get('minExpiry') || 0)
  const limit = Math.max(1, Math.min(500, Number(u.searchParams.get('limit') || 100)))
  const offset = Math.max(0, Number(u.searchParams.get('offset') || 0))

  const rows = []
  for (const v of offers.values()) {
    const o = v.row.offer
    if (model && String(o.modelHash).toLowerCase() !== model) continue
    if (miner && String(o.miner) !== miner) continue
    if (minExpiry && Number(o.expiry) < minExpiry) continue
    rows.push(v)
  }
  rows.sort((a, b) =>
    Number(a.row.offer.minEscrow) - Number(b.row.offer.minEscrow) ||
    Number(b.row.offer.maxTurns) - Number(a.row.offer.maxTurns))

  const page = rows.slice(offset, offset + limit)
    .map((v) => ({ ...v.row, endpoint: v.row.endpoint || v.endpoint }))
  send(res, 200, {
    data: page,
    pagination: { total: rows.length, limit, offset, hasMore: offset + page.length < rows.length },
    updatedAt,
  })
})

server.listen(PORT, BIND, () => console.log(`flop-indexer listening on http://${BIND}:${PORT}`))
tick().catch((e) => console.error('tick', e))
setInterval(() => tick().catch((e) => console.error('tick', e)), REFRESH_MS)
```

## 6. File 3 — `miners.json` (opsional, seed miner + endpoint)

```json
[
  { "miner": "5EUQFToEBY4J2AjMGZNc2mT1satwLxi3cyMankAQxC5gWSTu", "endpoint": "https://REPLACE-WITH-MINER-ENDPOINT" }
]
```

## 7. File 4 — `.env.example`

```ini
PORT=8787
BIND=0.0.0.0
REFRESH_MS=20000
TIMEOUT_MS=8000
PRUNE_MS=1800000
MAX_MINERS=200
SEED_SOURCES=https://mailbox.testnet.flop.network,https://flopmesh.com,https://hayesfloptribe.com
MINERS_FILE=./miners.json
SNAPSHOT_FILE=
```

---

## 8. Jalanin di local machine

```bash
# 1) Node 20+
node -v    # harus >= v20

# 2) taruh file: index.mjs, package.json, miners.json, .env
mkdir -p ~/flop-indexer && cd ~/flop-indexer
cp /path/ke/index.mjs /path/ke/package.json .
cp .env.example .env      # edit kalau perlu

# 3) jalan
node index.mjs            # listening http://0.0.0.0:8787
# atau:
PORT=8787 node index.mjs &
```

Cek cepat:

```bash
curl -s http://127.0.0.1:8787/healthz
# {"ok":true,"offers":352,"miners":200,"ticks":1,"seedOk":3,"seedErr":0,"quoteOk":62,...}

curl -s "http://127.0.0.1:8787/api/session-offers?model=0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce&limit=3" | head -c 400
```

Pakai dari wallet / client kita (contoh):

```bash
FLOP_INDEXER_URL=http://127.0.0.1:8787 ...
# atau tambahkan host-nya ke daftar host session_offer / sniper
```

---

## 9. Jalanin permanen (systemd) — contoh

`/etc/systemd/system/flop-indexer.service`:

```ini
[Unit]
Description=FLOP signed-offer indexer
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=flop
WorkingDirectory=/opt/flop-indexer
EnvironmentFile=-/opt/flop-indexer/.env
ExecStart=/usr/bin/node index.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd -r -s /usr/sbin/nologin flop 2>/dev/null || true
sudo mkdir -p /opt/flop-indexer && sudo cp index.mjs package.json miners.json /opt/flop-indexer/
sudo cp .env.example /opt/flop-indexer/.env
sudo systemctl daemon-reload && sudo systemctl enable --now flop-indexer
sudo systemctl status flop-indexer --no-pager
```

### HTTPS di depan (Caddy)

`/etc/caddy/Caddyfile`:

```
idx.example.com {
	reverse_proxy 127.0.0.1:8787
	encode gzip zstd
	header Access-Control-Allow-Origin *
}
```

```bash
sudo systemctl reload caddy
curl -s https://idx.example.com/healthz
```

(Alternatif tanpa buka port: `cloudflared tunnel` ke `127.0.0.1:8787`.)

---

## 10. Opsional tapi berguna

1. **Verifikasi signature** — skeleton ini meneruskan `minerSignature` apa adanya (client kita
   memverifikasi sendiri lewat SDK `offerFromRow`/SDK verifier). Kalau mau indexer yang menolak
   offer palsu, tambahkan `@polkadot/util-crypto` (`signatureVerify`) dan cek
   signature atas payload offer kanonik dengan `offer.miner` + genesis hash sebelum `addRow`.
2. **Filter expiry terhadap head** — ambil head dari `wss://testnet.flop.network`
   (`@polkadot/api`) lalu buang `Number(offer.expiry) <= head`.
3. **Persistensi** — set `SNAPSHOT_FILE=./snapshot.json` (ditulis tiap tick, ~6 MB) atau ganti
   ke SQLite (`better-sqlite3`) dengan kolom `miner, nonce, modelHash, precision, minEscrow,
   maxTurns, maxDuration, expiry, json, firstSeen, lastSeen`.
4. **Performa** — `MAX_MINERS` (default 200) dan `TIMEOUT_MS` (8000) bisa dikecilkan kalau
   banyak miner mati; jalankan `quoteMiner` dengan concurrency terbatas kalau mesin kecil.
5. **Rate limit** — jangan pasang anti-bot ketat (mailbox sendiri kena 503/429 karena ini);
   endpoint ini publik untuk read.

---

## 11. Batasan yang perlu tahu

- `offer` yang diteruskan harus **apa adanya** (semua field string/angka persis) — kalau ada satu
  digit berubah, `offerFromRow` di client menolak (`invalid signed session offer row`).
- Miner publik bisa mati/reshape → `quoteErr` naik; itu normal, seed feed tetap bikin cache terisi.
- Ini **bukan** gateway/payment; indexer cuma menyebar signed offer. Pembayaran tetap di wallet client.
