# CHANGES — 2026-12-23 PART 2 (12:00 → 14:00 UTC)

Lanjutan `CHANGES-2026-12-23.md` (part 1: TrackingPort, kiyo, quality gate, pre-open probe,
min-3 turn, adaptive trim, MAXT 12–40, escrow kg, OfferNonceUsed retry, farm_ops loop, saldo
on-chain, claim tick quote, turn_alert voucher).

Semua patch di-deploy ke **10 box + main** (`w w w w w w w w
w w` + `main`), shooter restart tiap deploy.

---

## 15. Snapshot retry cap (fix sesi 20-turn nyangkut)

Gejala: sesi 20-turn (agg 16.65M) berhenti di log 13:25:40 `snapshot retry: UnknownBlock`
dan tidak ada baris log baru — `for(;;)` retry tanpa batas.

`session_offer.mjs` (`settleCooperative`):

```js
      let scanFrom
      let needBlocks = 0
      let snapErrs = 0
      for (;;) {
        let snap
        try { snap = await rt.snapshot(channelId) } catch (e) {
          const msg = String(e?.message || e)
          snapErrs++
          log(`snapshot retry ${snapErrs}: ${msg.slice(0, 120)}`)
          if (snapErrs > 15) throw new Error(`snapshot unavailable after ${snapErrs} retries: ${msg.slice(0, 120)}`)
          await sleepMs(Math.min(15000, 3000 * (1 + (snapErrs % 4))))
          continue
        }
        snapErrs = 0
```

- Backoff 3s → 6s → 9s → 12s → 15s (loop), **stop setelah 15 percobaan** → throw → force-close.
- Penyebab UnknownBlock: `view()` ambil `chain.getFinalizedHead()` lalu `api.at(hash)`; kalau
  load-balancer mengarah ke node yang belum punya blok itu → `4003 UnknownBlock`. Retry
  memperbaiki; cap menghindari hang.

## 16. Filter miner_busy (2 lapis)

### 16a. flopscan busy/gateway poll (`shoot_mix567.py`)

```python
_FB = {'at': 0, 'busy': set()}


def _fb():
    """flopscan miner busy/gateway flags (cache 300s). Empty set while API is down."""
    import urllib.request
    now = time.time()
    if now - _FB['at'] < 300:
        return _FB['busy']
    try:
        req = urllib.request.Request('https://testnet.flopscan.io/api/miners', headers={'user-agent': 'flop/1'})
        d = json.loads(urllib.request.urlopen(req, timeout=15).read())
        arows = d.get('data') or []
        b = set()
        for m in arows:
            a = m.get('address')
            if not a:
                continue
            busy = any(m.get(k) for k in ('busy', 'minerBusy', 'miner_busy'))
            st = m.get('status')
            if isinstance(st, str) and 'busy' in st.lower():
                busy = True
            gw = m.get('gateway')
            if isinstance(gw, dict) and (gw.get('busy') or gw.get('online') is False or str(gw.get('state') or '').lower() in ('busy', 'offline')):
                busy = True
            if busy:
                b.add(a)
        if arows:
            _FB.update(at=now, busy=b)
    except Exception:
        pass
    return _FB['busy']
```

Filter di `live_offers()`:
```python
and m not in _tp()['bad'] and m not in _fb():
```
Catatan: flopscan sering balas `{"error":"Era-T reader unavailable"}` → `_fb()` kosong (tidak
memblok apa-apa), cache 300s, mencoba lagi setelah cache expired.

### 16b. blacklist 1 jam saat miner balas `miner_busy`

`shoot_mix567.py`, di tail-check setelah sesi selesai:

```python
                if 'miner_busy' in tail:
                    _mark_bad(c['miner'], 1)
                if 'OfferNonceUsed' in tail:
                    _LIVE['at'] = 0
                    _LIVE['rows'] = [r for r in _LIVE.get('rows', []) if r.get('miner') != c['miner']]
```

Sumber: sesi `5t-21-5Dc82X-568` → `MinerTurnRejectedError … HTTP 400: miner_busy`
(ms 1707421) — persis checklist @mine_flop #1.

## 17. w suspended → resume + deploy susulan

- Saat deploy patch 15–16, `instabox exec w` gagal: `sandbox w is paused; run
  instabox resume w`. `instabox get w --json` → `state: suspended`, `desiredState: running`.
- `instabox resume w` (timeout 100s) → `Running`; loop `cycles_all`/`farm_ops` tetap hidup
  (pid 2351417 / 2351511).
- Deploy ulang ke w setelah resume: `b=1 s=6 shoot=2` → patch sama dengan box lain.

## 18. Escrow turun: multiplier 1.0 + floor 0.8 (saran @alfathuss)

Alasan (tweet @alfathuss 12:38 UTC): "Stop raising escrow. Keep it at the picker minimum,
around **0.8** single-turn. Escrow size no longer mints, and voucher is capped by what changed
hands." → `voucher = min(escrow, gN×2e-8)`; kelebihan escrow tidak jadi voucher.

`shoot_mix567.py` (`shoot()`):

```python
'--escrow', str(min(3.5, max(0.8, a.escrow,
    round(turns * 0.0375 * 2.5, 2),
    round(float(c.get('minEscrow') or 0) * 1.05 + 0.01, 2),
    round(float(c.get('kg') or 0) * 2e-8 * (1.0 if balance() >= 1000 else 1.0), 2))))
```

- Floor **0.8**; `kg×2e-8` (kiyo gn_per_settle) tetap ada tapi ×1.0 (bukan 1.6 / 1.1).
- Efek: escrow ~0.8–1.3 (32B `kg` 4.8M → 0.10 → floor 0.8 menang).

## 19. Pindah ke model `qwen/qwen3-32b-fp8` (Gn/token 3.5×)

### 19a. Konstanta (`shoot_mix567.py`)

```python
MODEL_HASH = '0x68ea6d37ba07a5725bd9ec63053ea7b3cca2a224282b816b66fd43e73696bd8e'
MODEL_NAME = 'qwen/qwen3-32b-fp8'
...
'--model', MODEL_NAME,          # di cmd session_offer (dulu literal 'qwen/qwen3-14b')
...
def _ky():
    for mdl in (MODEL_NAME,):   # dulu ('qwen/qwen3-14b',)
```

Referensi hash (flopscan `/api/models`):
- Qwen3-14B `0x4f8fcb14…2634ce` (gflopsPerToken 30)
- Qwen3-32B-FP8 `0x68ea6d37…36bd8e` (gflopsPerToken 66)
- DeepSeek-V4.1-Flash-1017 `0x7cc5e6b5…20f9` (33)
- Qwen2.5-14B-Instruct `0xbc9c24b9…0b1a` (30)

Kiyo `/v1/models` (13:40 UTC): qwen3-14b 986 miner / gn-settle 4.2M / succ 0.69 ·
qwen3-32b-fp8 **80 miner** / 4.8M / 0.76 · deepseek-v4.1-flash 2 miner / 36.1M / 0.59.

### 19b. Faktor Gn 32B + cap prompt (`session_offer.mjs`)

```js
    let prompt = readFileSync(flag('prompt-file'), 'utf8')
    let MODELN = 'qwen/qwen3-14b'
    try { MODELN = String(flag('model') || MODELN) } catch (e) {}
    const GF = MODELN.includes('32b') ? 3.5 : 1
    if (GF !== 1) {
      // 32B context is smaller: cap prompt at ~30k tokens (3.756 chars/token measured on prompt-vyn)
      const cap = Math.floor(30000 * 3.756)
      if (prompt.length > cap) prompt = prompt.slice(0, cap)
    }
```

Semua turunan gN memakai `GF`:
```js
const fitTurns = budgetGn > 0 ? Math.floor(budgetGn / Math.round(1875781 * GF)) : 0
const expect = turns * Math.round(1875781 * GF)
const FULLGN = Math.round(1875781 * GF)
```

**Kalibrasi GF**: percobaan pertama GF=2.2 → sesi 40-turn (snap 8722, maxDur 2400,
budgetGn 18.49M) jalan `gN/turn 743.017` (turn 32: agg 23.7M) → **overshoot 28%** → settle
kemungkinan ditolak. Dari data: prompt 50.7k char (~13.5k token) → gN 743k → GF ≈ **3.59** →
dipatch **GF = 3.5** dan deploy ulang. (Rumus 14B: gN/turn = 1.875.781 × (N/40.623)², N = token.)

Dampak: 32B token `gflopsPerToken` 66 vs 30 = 2.2×, tapi gN aktual 3.5× per token² → pakai 3.5.

## 20. Angka acuan voucher (setelah escrow 0.8)

| sesi | snap | maxDur | budgetGn | est voucher |
|---|---|---|---|---|
| 13:33 | 10.991 | 1200 | 10.11M | 0.20 |
| 13:37 | 20.158 | 1200 | 18.55M | 0.37 |
| 13:35 | 19.582 | 2400 | 41.51M | 0.83 → **cap escrow 0.80** |

`voucher = min(escrow, budgetGn×2e-8)`; escrow 0.8 → plafon efektif 0.8/sesi.

## 21. Tweet @alfathuss (aturan main runtime 1014057) — ringkas

- `agent voucher = aggregateGn × 2e-8` (1 FLOP ≠ 1 voucher)
- Faucet: refill `floor(2× settled)`, **min 10, cap 100 / rolling 24h**; settled spend membuka
  klaim berikutnya → klaim→spend→settle→klaim; jangan tahan FLOP; fee tinggi sementara,
  balance turun ≠ voucher turun.
- Escrow cukup ~0.8; jangan naikkan escrow.
- Prompt panjang: 32B ~78 Gn/token, 14B ~32 Gn/token (dari tweet; kalibrasi kami ~3.5× total
  pengaruh N²); pilih model yang benar-benar melayani.
- Cek miner: kalibrasi aktif on-chain, `waiting + in_progress` rendah, miner pihak ketiga.
- **Settlement kooperatif yang dihitung**; timeout/forced/own-channel → miner tak dapat kredit.
- Verifikasi on-chain: `voucher mint delta / 2e-8 = aggregateGn`.

## 22. Tweet @mine_flop — checklist "Session refunded? Check these 4"

1. Busy miner → pilih yang *On gateway* di flopscan, skip `miner_busy` (→ §16)
2. Calibration → cap aktif di flopscan; probe GPU baru sejak 22 Des
3. Escrow size → voucher cuma hitung Gn (50M ≈ 1 voucher); escrow lebih ≠ voucher lebih (→ §18)
4. Track record → job terakhir miner harus *Paid* yang recent

## 23. Daftar file

- `/tmp/v4/shoot_mix567.py` (+ `/data/workspace/flop/flop_farmOS/shoot_mix567.py` di 10 box)
- `/tmp/v4/session_offer.mjs` (+ copy box)
- `/data/workspace/flop/turn_alert.py` (est voucher, dari part 1)
- `/data/workspace/flop/farm_ops.py` (saldo on-chain + loop wrapper, part 1)
- `/data/home/.hermes/scripts/flop_claim_tick.sh` (quote fix, part 1)

## 24. Sisa / TODO

- Kalibrasi GF 32B lagi setelah ada settle PAID (target: tidak overshoot budget; sekarang 3.5)
- Pastikan escrow 0.8 cukup untuk kasus budget >40M → voucher ter-cap 0.8 (kalau mau >0.8
  naikkan floor escrow ke 1.2–1.5)
- Filter "calibration active" + "last job Paid recent" dari flopscan (masih menunggu
  `/api/miners` hidup; `Era-T reader unavailable` intermitten)
- Sesi 40-turn 32B yang overshoot (13:46, agg 23.7M) — cek hasil settle/force-close-nya
- w / w (saldo ~1.050) & walletI (0.85): tunggu faucet claim; walletK belum diprovision
