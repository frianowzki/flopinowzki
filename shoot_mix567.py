#!/usr/bin/env python3
"""5/6/7-turn mixed shooter.

  r = random();  turns = 7 if r < p7 else 6 if r < p7+p6 else 5
  * 7-turn draws ONLY from the strict gate list (fit7_strict_out.json — preset offer-7turn):
    dur 1200, rate >= 14500, free >= 10x rate, need <= 920, in_progress <= 20, rel >= 0.60.
  * 5/6-turn use the usual fit5_out.json / fit6_out.json lists.

usage: shoot_mix567.py --keystore PATH --password-file PATH --max-shots N --tag TAG
       [--list5 PATH] [--list6 PATH] [--list7 PATH] [--p7 0.15] [--p6 0.60] [--cwd DIR]
"""
import argparse, json, subprocess, os, time, random
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument('--keystore', required=True)
ap.add_argument('--password-file', required=True)
ap.add_argument('--max-shots', type=int, default=40)
ap.add_argument('--tag', required=True)
ap.add_argument('--list5', default='/tmp/fit5_out.json')
ap.add_argument('--list6', default='/tmp/fit6_out.json')
ap.add_argument('--list7', default='/tmp/fit7_strict_out.json')
ap.add_argument('--p7', type=float, default=0.15)
ap.add_argument('--p6', type=float, default=0.60)
ap.add_argument('--gate', type=int, default=25)
ap.add_argument('--cwd', default='/tmp/v4')
ap.add_argument('--logdir', default='/data/workspace/flop/logs')
ap.add_argument('--promptdir', default='/data/workspace/flop/prompts')
ap.add_argument('--min-balance', type=float, default=0)
ap.add_argument('--escrow', type=float, default=0.5)
a = ap.parse_args()


def load(path):
    try:
        fits = [x for x in json.load(open(path)) if x.get('fits') and x.get('endpoint')]
    except Exception:
        fits = []
    seen = set(); out = []
    for c in fits:
        if c['miner'] in seen:
            continue
        seen.add(c['miner']); out.append(c)
    return out


L = {5: load(a.list5), 6: load(a.list6), 7: load(a.list7)}
print(f"[{a.tag}] candidates 5t={len(L[5])} 6t={len(L[6])} 7t={len(L[7])} max {a.max_shots} p7={a.p7} p6={a.p6}", flush=True)

env = dict(os.environ)
env['FLOP_KEY_PASSWORD'] = open(a.password_file).read().strip()
env['FLOP_STATE'] = '/data/workspace/flop'
env['FLOP_RPC'] = 'https://testnet.flop.network'
env['FLOP_RPC_TIMEOUT_MS'] = '90000'

cnt = {5: 0, 6: 0, 7: 0}


MAX_CONCURRENT = int(os.environ.get('FLOP_SHOOT_CONCURRENCY', '10'))
MIN_AVAIL_MB = int(os.environ.get('FLOP_SHOOT_MIN_AVAIL_MB', '1800'))


def _mem_avail_mb():
    try:
        for line in open('/proc/meminfo'):
            if line.startswith('MemAvailable:'):
                return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 99999


def _alive_sessions():
    n = 0
    for ent in os.listdir('/proc'):
        if not ent.isdigit():
            continue
        try:
            if b'session_offer.mjs' in open(f'/proc/{ent}/cmdline', 'rb').read():
                n += 1
        except OSError:
            pass
    return n


def _wait_for_room():
    """Never let shooters stack past MAX_CONCURRENT or starve the box of RAM (OOM kills Hermes)."""
    waited = 0
    while True:
        alive = _alive_sessions()
        avail = _mem_avail_mb()
        if alive < MAX_CONCURRENT and avail >= MIN_AVAIL_MB:
            return True
        if waited == 0:
            print(f"{time.strftime('%H:%M:%S')} hold: {alive} sessions alive, {avail}MB free "
                  f"(cap {MAX_CONCURRENT} / >= {MIN_AVAIL_MB}MB)", flush=True)
        time.sleep(5)
        waited += 5
        if waited >= 600:
            print(f"{time.strftime('%H:%M:%S')} hold gave up after 600s", flush=True)
            return False


def shoot(turns, c):
    if not _wait_for_room():
        return False, 'room-timeout'
    cnt[turns] += 1
    n = cnt[turns]
    tag = f"{a.tag}-{turns}t-{n}-{c['miner'][:6]}-{c['dur']}"
    log = Path(a.logdir) / f"long-session-{tag}.log"
    cmd = ['node', 'session_offer.mjs', '--keystore', a.keystore,
           '--miner', c['miner'], '--endpoint', c['endpoint'], '--model', 'qwen/qwen3-14b',
           '--escrow', str(a.escrow), '--max-tokens', '256', '--turns', str(turns), '--timeout', '3600',
           '--duration', str(c['dur']), '--fee-ceiling', '120', '--wait-capacity', '1',
           '--prompt-file', f"{a.promptdir}/prompt-vyn-{(n - 1) % 4 + 1}.txt"]
    f = open(log, 'a')
    p = subprocess.Popen(cmd, cwd=a.cwd, stdout=f, stderr=f, stdin=subprocess.DEVNULL,
                         env=env, start_new_session=True)
    for _ in range(a.gate):
        time.sleep(1)
        if p.poll() is not None:
            return False, tag
    return True, tag


def balance():
    try:
        r = subprocess.run(['node', 'bal.mjs', a.keystore], cwd=a.cwd, capture_output=True, text=True, timeout=40,
                           env={**os.environ, 'FLOP_RPC': 'https://testnet.flop.network'})
        return float(r.stdout.strip().splitlines()[-1])
    except Exception:
        return None


shots = 0
i = random.randrange(0, 100000)  # stagger per process: wallets do not line up on the same miner offer
DEADLINE = time.time() + max(2400, a.max_shots * 150)
fails = 0
while shots < a.max_shots and time.time() < DEADLINE:
    if a.min_balance > 0:
        b = balance()
        if b is not None and b <= a.min_balance + 2.0:
            print(f"{time.strftime('%H:%M:%S')} balance {b:.2f} <= {a.min_balance:.2f} FLOP — stop (reserve)", flush=True)
            break
    r = random.random()
    if r < a.p7 and L[7]:
        turns = 7
    elif r < a.p7 + a.p6 and L[6]:
        turns = 6
    elif L[5]:
        turns = 5
    elif L[6]:
        turns = 6
    else:
        turns = 7
    lst = L[turns]
    c = lst[i % len(lst)]
    i += 1
    ok, tag = shoot(turns, c)
    if ok:
        shots += 1
        fails = 0
        print(f"{time.strftime('%H:%M:%S')} shot {shots}/{a.max_shots} -> {tag} running", flush=True)
        time.sleep(random.uniform(2, 4))
    else:
        print(f"{time.strftime('%H:%M:%S')} skip {tag}", flush=True)
        fails += 1
        time.sleep(min(30.0, 2.0 * fails) + random.uniform(0, 2.0))
print(f"[{a.tag}] shooter done: {shots} alive shots", flush=True)
