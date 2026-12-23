# CHANGES — 2026-12-23 PART 3 (14:00 → 14:25 UTC)

Tambahan setelah `CHANGES-2026-12-23-PART2.md`. Isi: alasan voucher naik tipis + balik
prioritas ke **14B** dengan 32B sebagai fallback per-shot.

---

## 25. Diagnosa "voucher naik tipis" (14:08 UTC)

| sebab | bukti |
|---|---|
| 32B pool tipis (80 miner vs 986 di 14B) | 3 sesi terakhir 14:08: `ERROR no live signed offer matches (escrow/duration/model)` ×2, `TRANSACTION_UNCONFIRMED (SubmissionError, 0x74cd873a…)` |
| miner sibuk ditolak setelah open | `MinerTurnRejectedError … HTTP 400: miner_busy` (ms 1.707.421) |
| settle multi-turn nunggu allowance | sesi 12–40 turn butuh `elapsed ≥ ceil(gN/cap)` blok → 30–90 menit sebelum voucher mint |
| sesi 20-turn nyangkut UnknownBlock | `snapshot retry: UnknownBlock` (fix cap 15× di part 2 §15) |
| plafon escrow 0.8 | `voucher = min(escrow, gN×2e-8)` → maks 0.8/sesi (part 2 §18) |
| settle kecil (1-turn) dominan | voucher naik 0.03–0.07 per settle (w +0.28 = ±4 settle kecil) |

Saldo tidak menyusut drastis (w 4.017, w 11.453, w 11.748, w 11.976) →
masalahnya bukan biaya, tapi **sumber offer 32B tipis**.

## 26. Prioritas 14B, 32B fallback per-shot (`shoot_mix567.py`)

### 26a. Konstanta model

```python
MODEL_HASH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'
MODEL_NAME = 'qwen/qwen3-14b'
MODELS = [('qwen/qwen3-14b', '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'),
          ('qwen/qwen3-32b-fp8', '0x68ea6d37ba07a5725bd9ec63053ea7b3cca2a224282b816b66fd43e73696bd8e')]
```

### 26b. `_ky()` ranking dua model

```python
def _ky():
    ...
    for mdl in (m[0] for m in MODELS):
        try:
            req = urllib.request.Request('https://flop.kiyo-tech.com/v1/route/best/' + mdl, headers={'user-agent': 'flop/1'})
            ...
```

### 26c. `live_offers()` — 14B dulu, 32B kalau 14B kosong

Struktur loop setelah patch (semula satu loop `for base in (...)` dengan `MODEL_HASH` global):

```python
    rows = []
    for mdl_name, mdl_hash in MODELS:
        for base in ('https://mailbox.testnet.flop.network', 'https://flopmesh.com', 'https://hayesfloptribe.com'):
            try:
                u = '%s/api/session-offers?model=%s&limit=100' % (base, mdl_hash)
                ...
                rows.append({'miner': m, 'endpoint': ep, 'dur': min(md, remain - 25), 'indexer': base,
                             'minEscrow': me / 1e18,
                             'kg': float((_ky().get(m) or {}).get('gn') or 0),
                             'model': mdl_name, 'modelHash': mdl_hash})
            ...
        if rows:
            break
    if rows:
        kk = _ky()
        rows.sort(key=lambda r: (r.get('dur', 0) >= 1800, kk.get(r['miner'], {}).get('score', 0)), reverse=True)
        _LIVE.update(at=now, rows=rows)
```

### 26d. `shoot()` — model mengikuti row

```python
'--model', c.get('model') or MODEL_NAME,
```

`session_offer.mjs`: `GF`/cap prompt 30k token/`FULLGN` sudah dinamis dari `flag('model')`
(part 2 §19b) → untuk 14B `GF=1`, prompt penuh 40.367 token, gN/turn 1.875.781; untuk 32B
`GF=3.5`, prompt ≤30k token.

## 27. Deploy & verifikasi

- Semua 10 box + main: `grep -c "for mdl_name, mdl_hash"` = **1** (10/10), main disalin,
  shooter restart, `hermes cron run d79…` succeeded.
- Per-shot fallback: kalau 14B ada offer → sesi 14B (gN/turn 1.875.781); kalau kosong → 32B.

## 28. TODO / pantau

- Cek 10–15 menit: apakah sesi 14B mulai open lagi (log `offers=…` + `offer-opening`) dan
  settle PAID masuk.
- 32B GF 3.5 perlu re-kalibrasi kalau ada sesi 32B yang settle.
- Filter flopscan "calibration active" + "last job Paid recent" masih menunggu `/api/miners` hidup.
- w / w / walletI tunggu faucet; walletK belum diprovision.
