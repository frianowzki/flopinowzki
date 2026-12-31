#!/usr/bin/env python3
"""FLOP farm watchdog (main host) — mechanical self-healing, every 3 minutes.

Checks and fixes:
  * flop-sniper / flop-dash / keepawake-health services up
  * stale /tmp/flop-openlock-* (owner dead or very old) removed
  * main sessions stuck in a non-progressing state >12 min -> killed (slot recycled)
  * box wallets: /api/status probe; if LIVE -> boxsniper alive? log fresh? -> restart via
    /data/workspace/flop/restart_bs.sh (env from boxsniper.env)
  * settlement stall tracking (board settled count) -> WARN in log + state for review
  * dashboard /api/board healthy (restart flop-dash if not)
"""
import json
import os
import re
import subprocess
import shutil
import time
import urllib.error
import urllib.request

FLOP = '/data/workspace/flop'


def _main_name():
    n = os.environ.get('FLOP_MAIN_NAME')
    if n:
        return n
    try:
        b = json.load(open('/data/workspace/flop/boxes.json'))
        return (b[0] or {}).get('name') or ''
    except Exception:
        return ''

STATE = FLOP + '/state/watchdog.json'
LOG = FLOP + '/logs/watchdog.log'
BOXES = FLOP + '/boxes.json'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
TOKEN = open(FLOP + '/dash.token').read().strip()


def log(msg):
    line = time.strftime('%H:%M:%S ', time.localtime()) + msg
    try:
        with open(LOG, 'a') as fh:
            fh.write(line + '\n')
    except OSError:
        pass


def sh(cmd, timeout=30):
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return (r.stdout or '') + (r.stderr or '')
    except Exception as e:
        return 'ERR ' + str(e)[:120]


def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {}


def save_state(st):
    try:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        json.dump(st, open(STATE, 'w'), indent=1)
    except OSError:
        pass


def board():
    try:
        with urllib.request.urlopen('http://127.0.0.1:3100/api/board?t=' + TOKEN, timeout=15) as r:
            return json.load(r)
    except Exception as e:
        return None


def probe_box(b):
    url = (b.get('url') or '').rstrip('/') + '/api/status?t=' + (b.get('token') or '')
    try:
        urllib.request.urlopen(url, timeout=6).read(32)
        return 'live'
    except urllib.error.HTTPError as e:
        if e.code == 409:
            try:
                if 'machine_cooldown' in e.read(200).decode('utf-8', 'ignore'):
                    return 'cool'
            except Exception:
                pass
        return 'down'
    except Exception:
        return 'down'


def box_sniper_state(sb, api_key):
    """Return (alive_count, log_age_s, session_count) on the box or (None, None, None) if exec fails."""
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    cmd = ("pgrep -fc 'boxsniper[.]py'; "
           "echo T; tail -1 /data/workspace/flop/logs/boxsniper.log 2>/dev/null | cut -c1-60; "
           "echo A; echo $(( $(date +%s) - $(stat -c %Y /data/workspace/flop/logs/boxsniper.log 2>/dev/null || echo 0) )); "
           "echo S; pgrep -fc 'session_offer[.]mjs'")
    try:
        r = subprocess.run(['instabox', 'exec', sb, '--timeout', '45', '--', 'bash', '-lc', cmd],
                           capture_output=True, text=True, env=env, timeout=90)
        out = (r.stdout or '') + (r.stderr or '')
        m = re.match(r'\s*(\d+)', out)
        alive = int(m.group(1)) if m else None
        age = None
        if '\nA\n' in out:
            try:
                age = int(out.split('\nA\n', 1)[1].strip().split()[0])
            except Exception:
                pass
        sess = None
        if '\nS\n' in out:
            try:
                sess = int(out.split('\nS\n', 1)[1].strip().split()[0])
            except Exception:
                pass
        return alive, age, sess
    except Exception:
        return None, None, None


def box_restart(sb, api_key, why):
    env = dict(os.environ, INSTABOX_API_KEY=api_key)
    try:
        r = subprocess.run(['instabox', 'exec', sb, '--timeout', '60', '--', 'bash', '-lc',
                            'bash /data/workspace/flop/restart_bs.sh'],
                           capture_output=True, text=True, env=env, timeout=120)
        out = ((r.stdout or '') + (r.stderr or '')).strip().replace('\n', ' ')[-80:]
        log('BOX-FIX %s (%s) -> restart_bs: %s' % (sb, why, out))
        return out
    except Exception as e:
        log('BOX-FIX %s (%s) -> ERR %s' % (sb, why, str(e)[:80]))
        return 'ERR'


def main():
    st = load_state()
    now = time.time()
    acts = []

    # --- 1) services -------------------------------------------------------
    for unit in ('flop-sniper.service', 'flop-dash.service', 'keepawake-health.service',
                 'flop-maxc.timer', 'flop-boxresume.timer', 'flop-memguard.timer'):
        act = sh('systemctl is-active ' + unit).strip()
        if act != 'active':
            sh('sudo systemctl start ' + unit)
            log('SERVICE %s was %s -> started' % (unit, act))
            acts.append('svc:' + unit)

    # --- 1b) sniper stalled (no fire line) while the pool is idle ----------
    # A PoolProc whose log never got a final JSON stays "alive" forever -> len(procs)>=limit ->
    # the sniper silently stops firing (seen 06:46-07:09). Restart it when nothing runs.
    try:
        sl = '/data/workspace/flop/logs/sniper.log'
        nofire = now - os.path.getmtime(sl)
        try:
            act_main = int(float(open('/data/workspace/flop/state/active_main.txt').read().strip()))
        except Exception:
            act_main = 0
        running = -1
        try:
            with open('/data/workspace/flop/logs/pool.err', 'rb') as fh:
                fh.seek(0, 2)
                fh.seek(max(0, fh.tell() - 4000))
                tail = fh.read().decode('utf-8', 'ignore')
            import re as _re
            mm = _re.findall(r'running=(\d+)', tail)
            if mm:
                running = int(mm[-1])
        except Exception:
            pass
        avail = -1
        try:
            for ln in open('/proc/meminfo'):
                if ln.startswith('MemAvailable:'):
                    avail = int(ln.split()[1]) // 1024
                    break
        except Exception:
            pass
        if (nofire > 600 and running >= 0 and running < 5 and act_main < 400
                and (avail < 0 or avail > 1500)):
            if now - st.get('sniper_restart_at', 0) > 900:
                sh('sudo systemctl restart flop-sniper.service')
                st['sniper_restart_at'] = int(now)
                log('SNIPER stalled: no fire for %d min (running=%d active=%d avail=%dMB) -> restarted'
                    % (nofire // 60, running, act_main, avail))
                acts.append('sniper-stall')
    except Exception as e:
        log('sniper-stall check err ' + str(e)[:80])

    # --- 2) stale open locks ----------------------------------------------
    for d in sorted(os.listdir('/tmp')) if True else []:
        if not d.startswith('flop-openlock-'):
            continue
        p = '/tmp/' + d
        try:
            pidf = os.path.join(p, 'pid')
            age = now - os.stat(p).st_mtime
            dead = False
            if os.path.exists(pidf):
                try:
                    pid = int(open(pidf).read().strip())
                    if pid > 0:
                        try:
                            os.kill(pid, 0)
                        except ProcessLookupError:
                            dead = True
                except Exception:
                    pass
            if not re.match(r'^/tmp/flop-openlock-[1-9A-HJ-NP-Za-km-z]+$', p):
                continue
            if dead or (not os.path.exists(pidf) and age > 300):
                shutil.rmtree(p, ignore_errors=True)
                log('LOCK stale removed %s (dead=%s age=%ds)' % (d, dead, age))
                acts.append('lock')
        except FileNotFoundError:
            pass

    # --- 2b) open-lock holder that never releases (blocks every fire) ------
    try:
        import glob as _g
        for p in _g.glob('/tmp/flop-openlock-*'):
            if p.endswith('.longwait') or not os.path.isdir(p):
                continue
            pidf = os.path.join(p, 'pid')
            if not os.path.exists(pidf):
                continue
            try:
                hp = int(open(pidf).read().strip())
                held = now - os.stat(pidf).st_mtime
            except Exception:
                continue
            # never kill a live holder just because the lock is old: the lock wait is 1200s and a
            # legit open can take ~1000s. Only a holder that is still the session_offer process AND
            # held past the wait budget (1500s) is stuck; then SIGTERM (no shell rm, no blind SIGKILL)
            if held < 1500:
                continue
            if not re.match(r'^/tmp/flop-openlock-[1-9A-HJ-NP-Za-km-z]+$', p):
                continue
            try:
                cmd = open('/proc/%d/cmdline' % hp, 'rb').read().replace(b'\0', b' ').decode('utf8', 'ignore')
            except Exception:
                continue
            if 'session_offer.mjs' not in cmd:
                log('LOCK-HOLDER pid=%s held=%ds is not session_offer — report only' % (hp, held))
                continue
            try:
                os.kill(hp, 15)
                time.sleep(1)
            except Exception:
                pass
            shutil.rmtree(p, ignore_errors=True)
            log('LOCK-HOLDER stuck pid=%s held=%ds -> SIGTERM, lock freed' % (hp, held))
            acts.append('lockstuck')
    except Exception:
        pass

    # --- 3) stuck session processes ---------------------------------------
    out = sh("pgrep -f 'session_offer.mjs'").split()
    killed = 0
    for pid in out:
        try:
            logf = os.readlink('/proc/%s/fd/1' % pid)
            mt = os.stat(logf).st_mtime
            age = now - mt
            tail = sh('tail -1 ' + logf).strip()
            # post-turn phases (turn N/N done, allowance ok, close transient) are SILENT by design
            # while waiting for the allowance window (~1500 blocks, up to ~1h). Killing them there
            # burns a mined session and leaves its channel open, locking escrow against the A1 cap.
            # adaptive stop/trim lines are also followed by the silent allowance wait
            post_turn = ('allowance ok' in tail or 'close transient' in tail
                         or ('turn ' in tail and ' done' in tail)
                         or 'adaptive stop at turn' in tail or 'adaptive trim turns' in tail
                         or 'salvage:' in tail)
            grace = 5400 if post_turn else 780
            if age < grace:                    # 90 min post-turn, 13 min otherwise: leave it alone
                continue
            if ('allowance ok' in tail or 'close transient' in tail or 'waiting capacity' in tail
                    or 'offer-opening' in tail or 'wait allowance' in tail or 'capacity' in tail
                    or 'turn ' in tail or 'RECONCILE' in tail):
                try:
                    os.kill(int(pid), 15)
                except Exception:
                    pass
                killed += 1
                log('STUCK-SESSION killed pid=%s age=%ds tail=%s' % (pid, age, tail[:100]))
        except Exception:
            continue
    if killed:
        acts.append('killed:%d' % killed)

    # --- 4) dashboard health ------------------------------------------------
    b = board()
    if b is None:
        sh('sudo systemctl restart flop-dash.service')
        log('DASH not answering -> restarted flop-dash')
        acts.append('dash')
    else:
        settled = int((b.get('totals') or {}).get('settled') or 0)
        prev = st.get('settled')
        if prev is None or settled > prev:
            st['settled'] = settled
            st['settled_at'] = int(now)
        else:
            stall = int(now - st.get('settled_at', now))
            if stall > 1500 and not st.get('stall_logged_at', 0) + 1500 > now:
                log('WARN no settled increment for %d min (total %.2f v)' % (stall // 60, (b.get('totals') or {}).get('vouchers') or 0))
                st['stall_logged_at'] = int(now)
                acts.append('stall')
        st['total_v'] = (b.get('totals') or {}).get('vouchers')
        st['block'] = b.get('block')
        # active channels per wallet -> sniper reservation guard (state/active_main.txt etc.)
        try:
            _w = {x.get('name'): x for x in (b.get('wallets') or [])}
            _ma = _w.get(_main_name(), {}).get('active')
            if _ma is not None:
                with open(FLOP + '/state/active_main.txt', 'w') as fh:
                    fh.write(str(int(_ma)) + '\n')
            st['active_by_wallet'] = {k: int(v.get('active') or 0) for k, v in _w.items()}
        except Exception:
            pass

    # --- 5) boxes -----------------------------------------------------------
    try:
        boxes = json.load(open(BOXES))
        keys = json.load(open(KEYS))
    except Exception:
        boxes, keys = [], {}
    sb_by_wallet = {}
    for _n, _v in keys.items():
        _w = str(_v.get('flop_wallet') or '')
        _k = re.sub(r'[^a-z0-9]', '', _w.lower())
        sb_by_wallet[_w] = _n
        sb_by_wallet['5' + _k if not _k.startswith('5') else _k] = _n
        if _k.startswith('5'):
            sb_by_wallet[_k[1:]] = _n
    box_states = st.get('boxes') or {}
    for bx in boxes:
        name = bx.get('name')
        if name == _main_name():
            continue
        _nm = re.sub(r'[^a-z0-9]', '', str(name).lower())
        sb = sb_by_wallet.get(name) or sb_by_wallet.get(_nm) or sb_by_wallet.get(_nm[1:] if _nm.startswith('5') else _nm)
        if not sb or sb not in keys:
            continue
        stt = probe_box(bx)
        prev = box_states.get(name) or {}
        box_states[name] = {'state': stt, 'at': int(now)}
        if stt == 'live':
            alive, age, sess = box_sniper_state(sb, keys[sb]['instabox_api_key'])
            box_states[name].update({'sniper': alive, 'log_age': age})
            if alive is None:
                continue                     # exec failed; try next round
            if alive == 0:
                box_restart(sb, keys[sb]['instabox_api_key'], 'no sniper process')
                acts.append('box:' + name)
            elif age is not None and age > 600:
                # A sniper paused at the active cap writes nothing, so a stale log is expected.
                _abw = st.get('active_by_wallet') or {}
                _act_now = _abw.get(name)
                if _act_now is None and str(name)[:1] != '5':
                    _act_now = _abw.get('5' + str(name))
                _cap = int(os.environ.get('SNIPER_ACTIVE_LIMIT', '400'))
                _bmc = 6
                try:
                    _bmc = int((json.load(open('/data/workspace/flop/state/maxc_boxes.json')).get(name) or {}).get('maxc') or 6)
                except Exception:
                    pass
                if _act_now is not None and int(_act_now) >= _cap:
                    box_states[name]['capped_idle'] = True
                elif sess is not None and sess >= _bmc:
                    # boxsniper is sat at its own maxc (maxc_box.txt) and legitimately silent;
                    # restarting it would reset its proc list and stack up extra sessions.
                    box_states[name]['capped_idle'] = True
                    box_states[name]['sess'] = sess
                else:
                    box_restart(sb, keys[sb]['instabox_api_key'], 'log stale %ds' % age)
                    acts.append('box:' + name)
            elif alive > 1:
                box_restart(sb, keys[sb]['instabox_api_key'], 'duplicate snipers %d' % alive)
                acts.append('box:' + name)
            # push active-channel count so boxsniper stops firing at the reservation cap
            try:
                _act = (st.get('active_by_wallet') or {}).get(name)
                if _act is None:
                    _act = st.get('active_by_wallet', {}).get('5' + str(name)) if str(name)[:1] != '5' else None
                if _act is not None:
                    _pushed = st.setdefault('active_pushed', {})
                    _cap_p = int(os.environ.get('SNIPER_ACTIVE_LIMIT', '400'))
                    _prev_p = _pushed.get(name)
                    _cross = _prev_p is not None and (int(_prev_p) >= _cap_p) != (int(_act) >= _cap_p)
                    # boxsniper adds its own fires-since-file-mtime to the pushed count, so a
                    # stale active_box.txt (no push when |delta|<5) deadlocks it at the cap
                    # (walletL stuck at 'lim=0' with 4 active channels on 2026-12-28 04:30 UTC).
                    _pts = st.setdefault('active_pushed_at', {})
                    _stale_push = int(now) - int(_pts.get(name) or 0) >= 600
                    if _prev_p is None or abs(int(_act) - int(_prev_p)) >= 5 or _cross or _stale_push:
                        env2 = dict(os.environ, INSTABOX_API_KEY=keys[sb]['instabox_api_key'])
                        subprocess.run(['instabox', 'exec', sb, '--timeout', '30', '--', 'bash', '-lc',
                                        'mkdir -p /data/workspace/flop/state; echo %d > /data/workspace/flop/state/active_box.txt' % int(_act)],
                                       capture_output=True, text=True, env=env2, timeout=60)
                        _pushed[name] = int(_act)
                        _pts[name] = int(now)
            except Exception:
                pass
    st['boxes'] = box_states
    st['ts'] = int(now)
    st['acts'] = acts
    save_state(st)
    print('watchdog acts=%s' % (','.join(acts) or 'none'))


if __name__ == '__main__':
    main()
