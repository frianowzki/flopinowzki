import { txOptions } from '../common.mjs'
let fail = 0
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' | ' + m); if (!c) fail++ }

const d = txOptions({})
ok(d.era >= 4 && d.era <= 128 && (d.era & (d.era - 1)) === 0, 'default era is a mortal power of two')
ok(typeof d.tip === 'bigint' && d.tip > 0n, 'default tip is a positive bigint (never 0)')

const bad = txOptions({ FLOP_ERA: '0' })
ok(bad.era !== 0, 'era 0 (immortal) is refused')
const bad2 = txOptions({ FLOP_ERA: 'abc' })
ok(bad2.era === 64, 'non-numeric era falls back to 64')

const t1 = txOptions({ FLOP_TX_TIP_FLOP: '0.5' })
ok(t1.tip === 500000000000000000n, '0.5 FLOP tip = 5e17 planck (18 decimals)')
const t2 = txOptions({ FLOP_TX_TIP_FLOP: '-1' })
ok(t2.tip === 50000000000000000n, 'negative tip falls back to 0.05 FLOP')
const t3 = txOptions({ FLOP_TX_TIP_FLOP: 'NaN' })
ok(t3.tip === 50000000000000000n, 'NaN tip falls back to 0.05 FLOP')

process.exit(fail ? 1 : 0)
