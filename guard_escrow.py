#!/usr/bin/env python3
"""guard_escrow.py — if the chain starts refusing opens (TooManyActiveReservations), drop the
concurrency: write state/maxc_cap_override.txt = 12 (maxc_balance will cap main/box at 12) and
log it. Reads recent snipe logs only; does nothing when logs are clean.
Remove state/maxc_cap_override.txt to restore normal concurrency."""
import glob, json, os, time

FLOP = '/data/workspace/flop'
LOGS = FLOP + '/logs'
OV = FLOP + '/state/maxc_cap_override.txt'
GLOG = FLOP + '/logs/guard_escrow.log'
WINDOW = 300  # seconds: only logs touched in the last 5 minutes


def log(m):
    line = time.strftime('%H:%M:%S ', time.localtime()) + m
    open(GLOG, 'a').write(line + '\n')
    print(line)


def main():
    now = time.time()
    hits = 0
    files = sorted(glob.glob(LOGS + '/snipe-*.log'), key=os.path.getmtime, reverse=True)[:25]
    files += [f for f in (LOGS + '/boxsniper.log', LOGS + '/snipe_box.log') if os.path.exists(f)]
    for f in files:
        try:
            if now - os.path.getmtime(f) > WINDOW:
                continue
            with open(f, 'rb') as fh:
                fh.seek(max(0, os.path.getsize(f) - 3000))
                d = fh.read().decode('utf8', 'ignore')
            hits += d.count('TooManyActiveReservations')
        except Exception:
            pass
    if hits > 0:
        try:
            cur = open(OV).read().strip()
        except Exception:
            cur = ''
        # H-8: never overwrite a MANUAL override (one not owned by the guard)
        try:
            owned = (not os.path.exists(OV)) or (os.path.exists(OV + '.owner') and open(OV + '.owner').read().strip() == 'guard')
        except Exception:
            owned = False
        if cur != '12' and owned:
            open(OV, 'w').write('12')
            try:
                open(OV + '.owner', 'w').write('guard')
            except Exception:
                pass
            log('TooManyActiveReservations x%d in 5m -> set maxc override 12 (main/box capped)' % hits)
        elif cur and cur != '12':
            log('TooManyActiveReservations x%d in 5m -> manual override %s kept (not touched)' % (hits, cur))
    else:
        # A-H10: only clear an override the GUARD installed — a manual operator override stays
        try:
            owned = os.path.exists(OV + '.owner') and open(OV + '.owner').read().strip() == 'guard'
            if os.path.exists(OV) and owned and time.time() - os.path.getmtime(OV) > 1800:
                os.remove(OV); os.remove(OV + '.owner')
                log('override cleared: 30 min without TooManyActiveReservations (guard-owned)')
        except Exception:
            pass


if __name__ == '__main__':
    main()
