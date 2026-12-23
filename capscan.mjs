import { ApiPromise } from '@polkadot/api'
import { HttpProvider } from '@polkadot/rpc-provider'
import { writeFileSync } from 'node:fs'
const get = async (u, t=30000) => (await fetch(u, { headers: { 'user-agent': 'flop/1' }, signal: AbortSignal.timeout(t) })).json()
const [fm, tp, ky] = await Promise.all([
  get('https://flopmesh.com/api/miners?all=1').catch(() => ({ data: [] })),
  get('https://flop.trackingport.com/api/miners').catch(() => ({ miners: [] })),
  get('https://flop.kiyo-tech.com/v1/route/best/qwen/qwen3-14b').catch(() => ({ candidates: [] })),
])
const ep = new Map(); const ready = new Map()
for (const x of fm.data || []) { if (x.miner) { ep.set(x.miner, x.endpoint || ep.get(x.miner) || ''); ready.set(x.miner, !!x.ready && !x.gasPaused) } }
const tpm = new Map((tp.miners || []).map((m) => [m.address, m]))
const kym = new Map((ky.candidates || []).map((c) => [c.account, c]))
for (const a of [...tpm.keys(), ...kym.keys()]) if (!ep.has(a)) ep.set(a, tpm.get(a)?.endpoint || kym.get(a)?.endpoint || '')
const addrs = [...ep.keys()]
console.log('miners:', addrs.length, 'flopmesh', (fm.data||[]).length, 'tp', tpm.size, 'kiyo', kym.size)
const api = await ApiPromise.create({ provider: new HttpProvider('https://testnet.flop.network'), noInitWarn: true })
const CH = 400, out = []
for (let i = 0; i < addrs.length; i += CH) {
  const batch = addrs.slice(i, i + CH)
  try {
    const res = await api.query.hwCalibration.benchmarkBurstCaps.multi(batch)
    batch.forEach((a, j) => { const j2 = res[j]?.toJSON() || {}; out.push([a, Number(j2.capGflopsPerSec || 0)]) })
  } catch (e) { console.error('batch err', i, String(e.message).slice(0, 80)) }
}
const byCap = new Map(out)
let c124=0, c79=0, c14=0, c29=0
for (const [, cap] of out) { if (cap >= 12400) c124++; if (cap >= 7900) c79++; if (cap >= 14600) c14++; if (cap >= 29400) c29++ }
console.log('queried', out.length)
console.log('cap >= 12400 :', c124, ' (dur2400 budget >= 25M)')
console.log('cap >= 7900  :', c79, ' (dur3600 budget >= 25M)')
const rows = out.map(([a, cap]) => ({ addr: a, cap, endpoint: ep.get(a) || '', ready: ready.get(a) ?? null,
  kiyo_score: kym.get(a)?.score ?? null, kiyo_gn: kym.get(a)?.gn_per_settle ?? null,
  tp_succ: tpm.get(a)?.successRate24h ?? null, tp_settled24h: tpm.get(a)?.settled24h ?? null }))
rows.sort((x, y) => y.cap - x.cap)
writeFileSync('/data/workspace/flop/cap_scan.json', JSON.stringify({ at: new Date().toISOString(), n: rows.length, c124, c79, rows }, null, 1))
console.log('top caps:', rows.slice(0, 15).map(r => `${r.addr.slice(0,8)} cap=${r.cap} gn=${r.kiyo_gn ? Math.round(r.kiyo_gn/1e6)+'M' : '-'}`).join(' | '))
await api.disconnect(); process.exit(0)
