#!/usr/bin/env python3
"""Wait ~1h; if the concurrency-6 run really improved settle rate, bump to 9."""
import glob, os, re, subprocess, time

import os as _os
_FLOP_STATE = _os.environ.get('FLOP_STATE', '/data/workspace/flop')
LOGDIR = _os.environ.get('FLOP_LOGDIR') or _os.path.join(_FLOP_STATE, 'logs')
LOG = _os.path.join(LOGDIR, 'autobump.log')
BASE = '2026-12-23 16:19'


def log(m):
    line = time.strftime('%Y-%m-%d %H:%M:%S ') + m
    print(line, flush=True)
    try:
        open(LOG, 'a').write(line + '\n')
    except OSError:
        pass


def stats(since_epoch):
    files = []
    for f in glob.glob(os.path.join(LOGDIR, 'long-session-*.log')):
        try:
            if os.path.getmtime(f) >= since_epoch:
                files.append(f)
        except OSError:
            pass
    opened = turn1 = ok = 0
    for f in files:
        try:
            t = open(f, errors='ignore').read()
        except OSError:
            continue
        if 'offer-opening' in t:
            opened += 1
        if 'turn 1/' in t:
            turn1 += 1
        if '"ok":true' in t:
            ok += 1
    return len(files), opened, turn1, ok


def main():
    log('autobump armed: sleeping 3600s')
    time.sleep(3600)
    since = time.mktime(time.strptime('2026-12-23 16:19', '%Y-%m-%d %H:%M')) - time.timezone
    n, opened, turn1, ok = stats(since)
    r1 = (turn1 / opened) if opened else 0
    log('measured since %s: files=%d opened=%d turn1=%d ok=%d turn1/opened=%.2f' % (BASE, n, opened, turn1, ok, r1))
    if not (ok >= 5 and r1 >= 0.3):
        log('NOT bumped: not enough improvement (need ok>=5 and turn1/opened>=0.3)')
        return
    # bump concurrency 6 -> 9 on all boxes (watch launcher) and main
    p = '/data/home/.hermes/scripts/flop_shoot_watch.py'
    s = open(p).read()
    if 'FLOP_SHOOT_CONCURRENCY=6' in s:
        open(p, 'w').write(s.replace('FLOP_SHOOT_CONCURRENCY=6', 'FLOP_SHOOT_CONCURRENCY=9'))
    p2 = _os.path.join(_FLOP_STATE, 'shoot_loop.sh')
    s2 = open(p2).read()
    if 'FLOP_SHOOT_CONCURRENCY=6' in s2:
        open(p2, 'w').write(s2.replace('FLOP_SHOOT_CONCURRENCY=6', 'FLOP_SHOOT_CONCURRENCY=9'))
    # kill box shooters so watch relaunches them with the new env
    KEYS = _os.environ.get('FLOP_KEYS', '/data/workspace/keys')
    boxes = [('worker-1', 'worker1.key')]
    for b, kf in boxes:
        env = dict(os.environ, INSTABOX_API_KEY=open(os.path.join(KEYS, kf)).read().strip())
        subprocess.run(['instabox', 'exec', b, '--timeout', '40', '--', 'bash', '-lc',
                        'for p in $(pgrep -f "shoot_mix567[.]py"); do kill $p; done; echo killed'],
                       capture_output=True, text=True, env=env, timeout=90)
        time.sleep(1)
    # restart main loop
    subprocess.run("ps -eo pid,args | awk '($2==\"bash\" && $3==\"/data/workspace/flop/shoot_loop.sh\")||($2==\"python3\" && $3==\"/tmp/v4/shoot_mix567.py\"){print $1}' | xargs -r kill",
                   shell=True)
    time.sleep(1)
    subprocess.Popen("setsid nohup bash /data/workspace/flop/shoot_loop.sh >> /data/workspace/flop/logs/shoot-loop-main.log 2>&1 </dev/null &",
                     shell=True)
    time.sleep(2)
    subprocess.run(['hermes', 'cron', 'run', 'd79d1ba6e879'], capture_output=True, text=True, timeout=120)
    log('BUMPED concurrency 6 -> 9 (boxes + main) and relaunched shooters')


if __name__ == '__main__':
    # C3-H3: this script edits files outside the repo, kills shooters and re-runs a cron job.
    # It must be an explicit operator decision, never a silent background one-shot.
    import sys as _sys
    if '--execute' not in _sys.argv:
        print('autobump disabled (C3-H3): pass --execute to actually bump')
        _sys.exit(2)   # A3-M12: non-zero so callers cannot mistake a dry refusal for success
        raise SystemExit(0)
    main()
