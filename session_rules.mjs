// session_rules.mjs — pure decision helpers extracted from session_offer.mjs so they can be
// unit-tested without a chain or a miner (audit F-07 / D-M9). No imports, no I/O.

// Cooperative-close error classification: the miner rejected our session auth (401 / unauthorized).
// Must use a word boundary on 401 so block numbers / hashes / gn amounts that happen to contain
// "401" do not false-positive (audit D-H7). `errs` may be an array, string or undefined.
export function isAuthRejected(msg, errs) {
  const list = Array.isArray(errs) ? errs : (errs ? [errs] : [])
  const text = String(msg || '') + ' ' + list.map((x) => String((x && x.message) || x)).join(' ; ')
  return /\b401\b|unauthorized/i.test(text)
}

// Tx-pool "Immediately Dropped" (1016) / "couldn't enter the pool": retry path must recoverOpened
// first so a dropped submission that actually landed is not opened twice (audit A-C4).
export function isPoolDrop1016(text) {
  return /1016|Immediately Dropped|couldn't enter the pool|could not enter the pool/i.test(String(text || ''))
}

// Max turns that fit the snapshot allowance window: gn <= snapCap * elapsedBlocks.
// window = min(blockCap, max(400, dur - durBuffer)); returns Infinity when snap/gnt unknown.
export function allowanceTurnCap(snapCap, dur, gnt, blockCap = 1500, durBuffer = 280) {
  if (!(snapCap > 0) || !(gnt > 0)) return Infinity
  const window = Math.min(blockCap, Math.max(400, Number(dur) - durBuffer))
  return Math.floor((window * snapCap) / gnt)
}

// Tip cap parsing: env may be missing, NaN, negative or absurdly large — clamp to [0.001, 0.15].
// A-C1: the single hard ceiling for an open tip (FLOP). Every path clamps to this.
export const TIP_HARD_CAP_FLOP = 0.25
export function tipCapFlop(raw, fallback = 0.06) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return Math.min(TIP_HARD_CAP_FLOP, fallback)
  return Math.min(TIP_HARD_CAP_FLOP, Math.max(0.001, n))
}

// Mortal-era whitelist (polkadot-js accepts only power-of-two 4..128); 12 is NOT valid.
export function eraAllowed(raw, isOpen) {
  const n = Number(raw)
  return [4, 8, 16, 32, 64, 128].includes(n) ? n : (isOpen ? 16 : 32)
}
