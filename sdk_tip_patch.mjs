// sdk_tip_patch.mjs — re-apply the local FLOP tip + mortal-era patch to @flop-labs/sdk.
// Patch sets: tip per method (openChannel* -> FLOP_TIP_OPEN, others -> FLOP_TIP_SETTLE ||
// FLOP_TX_TIP) and a short mortal era (FLOP_ERA_OPEN / FLOP_ERA, default 32 blocks) so
// u64::MAX-tied extrinsics land inside their final blocks, before the SDK 120s timeout.
// Idempotent: always rewrites the signAndSend block.
import { readFileSync, writeFileSync, existsSync, copyFileSync, renameSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const p = process.argv[2] || '/data/workspace/flop/flop_farmOS/node_modules/@flop-labs/sdk/dist/transaction-signer.js'
if (!existsSync(p)) { console.log('missing', p); process.exit(1) }
let s = readFileSync(p, 'utf8')
const re = /export function signAndSend\(tx, account, callback\) \{[\s\S]*?\n\}/
if (!re.test(s)) { console.log('signAndSend block not found'); process.exit(1) }
const neu = `export function signAndSend(tx, account, callback) {
    // local patch (flop_farmOS): per-method tip + short mortal era (16-32 blocks).
    // SDK ignores FLOP_TX_TIP and uses the default 64-block era; under congestion u64::MAX ties
    // land in the final mortal blocks, past the SDK 120s open timeout.
    let opts;
    try {
        const m = (tx && tx.method && tx.method.method) || "";
        const isOpen = m.indexOf("openChannel") === 0;
        const t = isOpen
            ? (process.env.FLOP_TIP_OPEN || process.env.FLOP_TX_TIP)
            : (process.env.FLOP_TIP_SETTLE || process.env.FLOP_TX_TIP);
        // era whitelist: only power-of-two 4..128 are valid; anything else falls back (never 12)
        const _eraw = Number(isOpen ? (process.env.FLOP_ERA_OPEN || 16) : (process.env.FLOP_ERA || 32));
        const era = [4, 8, 16, 32, 64, 128].includes(_eraw) ? _eraw : (isOpen ? 16 : 32);
        opts = { era };
        try {
            if (t && String(t).trim() !== "0" && /^[0-9]+$/.test(String(t).trim())) {
                const _cap = 250000000000000000n;   // A-C1 hard ceiling: 0.25 FLOP
                let _tip = BigInt(String(t).trim());
                if (_tip > _cap) _tip = _cap;
                opts.tip = _tip;
            }
        } catch (e) {}  // bad tip must not drop the era
    } catch (e) { opts = undefined; }
    if (isExternalSigner(account))
        return tx.signAndSend(account.address, opts ? { signer: account.signer, ...opts } : { signer: account.signer }, callback);
    return opts ? tx.signAndSend(account, opts, callback) : tx.signAndSend(account, callback);
}`
s = s.replace(re, neu)
// H-17: keep a backup, syntax-check the patched file, then swap it in atomically
if (!existsSync(p + '.bak')) copyFileSync(p, p + '.bak')
if (!/isExternalSigner/.test(s)) { console.log('patch would drop isExternalSigner — abort'); process.exit(1) }
const _tmp = p + '.tmp.mjs'   // --check needs a JS extension
writeFileSync(_tmp, s)
execFileSync(process.execPath, ['--check', _tmp], { stdio: 'inherit' })
renameSync(_tmp, p)
console.log('tip+era patch applied')
