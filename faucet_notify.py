#!/usr/bin/env python3
"""faucet_notify.py — Telegram alert whenever a farm wallet's faucet claim succeeds.

Watches:
  * main  (walletA)  -> /data/workspace/flop/logs/claim-async-run.log  ("grant <X> FLOP recorded")
  * 11 boxes       -> <box>:/data/workspace/flop/flop_farmOS/wallets/logs/<name>-claim.log
                      ("... [name] 200 granted tx=0x...")

Sends via the Hermes Telegram bot (same chat as the agent) with the wallet label, the grant
amount (from /limits: refillFlop, fallback 10) and the tx hash. State keeps notified tx hashes
so restarts do not repeat a message.
"""
import json
import os
import re
import subprocess
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

FLOP = '/data/workspace/flop'
KEYS = '/data/workspace/instabox-agent/instabox-keys.json'
STATE = FLOP + '/state/faucet_notify.json'
MAIN_LOG = FLOP + '/logs/claim-async-run.log'
ENV = '/data/home/.hermes/.env'
BOX_LOG = '/data/workspace/flop/flop_farmOS/wallets/logs/%s-claim.log'
CUTOFF_MIN = 60          # on first run, report grants from the last CUTOFF_MIN minutes
POLL_S = 25


def env():
    d = {}
    try:
        for line in open(ENV):
            if '=' in line and not line.lstrip().startswith('#'):
                k, v = line.rstrip('\n').split('=', 1)
                d[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return d


E = env()


def _tokfile(p):
    try:
        return open(p).read().strip()
    except OSError:
        return ''


# notifications go to the flopinowzki bot (tg/token + tg/chat), not the Hermes gateway chat
TG_TOKEN = _tokfile(FLOP + '/tg/token') or E.get('TELEGRAM_BOT_TOKEN', '')
TG_CHAT = _tokfile(FLOP + '/tg/chat') or E.get('TELEGRAM_HOME_CHANNEL') or (E.get('TELEGRAM_ALLOWED_USERS') or '').split(',')[0]


def tg(text):
    """Send a Telegram message; return its message_id (for the 30-minute auto-delete)."""
    if not TG_TOKEN or not TG_CHAT:
        print('no telegram creds', flush=True)
        return None
    try:
        req = urllib.request.Request(
            'https://api.telegram.org/bot%s/sendMessage' % TG_TOKEN,
            data=json.dumps({'chat_id': TG_CHAT, 'text': text, 'disable_web_page_preview': True}).encode(),
            headers={'content-type': 'application/json'})
        resp = json.loads(urllib.request.urlopen(req, timeout=20).read())
        return (resp.get('result') or {}).get('message_id')
    except Exception as e:
        print('tg send failed:', str(e)[:100], flush=True)
        return None


def tg_delete(chat, mid):
    try:
        req = urllib.request.Request(
            'https://api.telegram.org/bot%s/deleteMessage' % TG_TOKEN,
            data=json.dumps({'chat_id': chat, 'message_id': mid}).encode(),
            headers={'content-type': 'application/json'})
        urllib.request.urlopen(req, timeout=20).read()
        return True
    except Exception as e:
        print('tg delete failed:', str(e)[:80], flush=True)
        return False


def wallet_addrs():
    """label -> ss58 address, from board_last.json"""
    m = {}
    try:
        d = json.load(open(FLOP + '/board_last.json'))
        for name, w in (d.get('wallets') or {}).items():
            if isinstance(w, dict) and w.get('addr'):
                m[name] = w['addr']
    except Exception:
        pass
    return m


def tx_amount(txhash, addr):
    """FLOP paid to addr by this tx (parsed from the explorer params); None if unknown."""
    if not txhash or not addr:
        return None
    try:
        d = json.load(urllib.request.urlopen(urllib.request.Request(
            'https://testnet.flopscan.io/api/transactions/' + txhash,
            headers={'user-agent': 'flop-notify/1'}), timeout=20))
        p = json.dumps(d.get('params') or {})
        for mm in re.finditer(re.escape(addr), p):
            seg = p[mm.end():mm.end() + 200]
            v = re.search(r'"value": "?([0-9,]+)"?', seg)
            if v:
                return int(v.group(1).replace(',', '')) / 1e18
    except Exception:
        pass
    return None


def refill_amount():
    try:
        d = json.load(urllib.request.urlopen(urllib.request.Request(
            'https://faucet.flop.network/limits', headers={'user-agent': 'flop-notify/1'}), timeout=20))
        return float((d.get('agent') or {}).get('refillFlop') or 10)
    except Exception:
        return 10.0


def chain_head():
    try:
        req = urllib.request.Request('https://testnet.flop.network',
            data=json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'chain_getHeader', 'params': []}).encode(),
            headers={'content-type': 'application/json'})
        return int(json.loads(urllib.request.urlopen(req, timeout=15).read())['result']['number'], 16)
    except Exception:
        return 0


def tx_block(txhash):
    try:
        d = json.load(urllib.request.urlopen(urllib.request.Request(
            'https://testnet.flopscan.io/api/transactions/' + txhash, headers={'user-agent': 'flop-notify/1'}), timeout=20))
        return int(d.get('blockNumber') or 0)
    except Exception:
        return 0


def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {}


def save_state(st):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + '.tmp'
    json.dump(st, open(tmp, 'w'))
    os.replace(tmp, STATE)


def load_seen():
    return set(load_state().get('seen') or [])


def save_seen(s, tdel=None):
    st = load_state()
    st['seen'] = sorted(s)[-2000:]
    if tdel is not None:
        st['tdel'] = tdel
    save_state(st)


def boxes():
    k = json.load(open(KEYS))
    out = []
    for key, v in k.items():
        if key == 'main':
            continue
        out.append((v.get('flop_wallet') or key, v.get('box') or key, v.get('instabox_api_key', '')))
    return out


LINE_RE = re.compile(r'^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[.*?\] (?:GRANT ok via=\S+ tx=|200 granted tx=)(0x[0-9a-fA-F]{64})')


def box_grants(label, box, tok):
    """Return list of (ts_epoch, txhash) from this box's wallet claim log."""
    try:
        sh = "grep -hE 'GRANT ok via=|200 granted tx=' /data/workspace/flop/flop_farmOS/wallets/logs/*-claim.log 2>/dev/null | tail -40"
        r = subprocess.run(['instabox', 'exec', box, '--', 'bash', '-lc', sh],
                           env=dict(os.environ, INSTABOX_API_KEY=tok),
                           capture_output=True, text=True, timeout=60)
        out = []
        for ln in (r.stdout or '').splitlines():
            m = LINE_RE.match(ln.strip())
            if m:
                try:
                    ts = time.mktime(time.strptime(m.group(1), '%Y-%m-%d %H:%M:%S'))
                except Exception:
                    ts = 0
                out.append((ts, m.group(2).lower()))
        return out
    except Exception as e:
        print('box', box, 'err', str(e)[:60], flush=True)
        return []


MAIN_RE = re.compile(r'^(\d{2}:\d{2}:\d{2})Z grant ([\d.]+) FLOP recorded')


MAIN_GRANT_RE = re.compile(r'^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[.*?\] GRANT ok via=\S+ tx=(0x[0-9a-fA-F]{64})')


def main_grants():
    out = []
    try:
        for ln in open(MAIN_LOG, errors='ignore').read().splitlines()[-200:]:
            m = MAIN_RE.match(ln.strip())
            if m:
                out.append((m.group(2), ln.strip()))
    except OSError:
        pass
    # main wallet's claim.mjs also writes GRANT ok lines to logs/win2-claim.log
    try:
        for ln in open(FLOP + '/logs/win2-claim.log', errors='ignore').read().splitlines()[-200:]:
            m = MAIN_GRANT_RE.match(ln.strip())
            if m:
                out.append(('10', ln.strip()))
    except OSError:
        pass
    return out


def main():
    seen = load_seen()
    tdel = load_state().get('tdel') or []
    first = not seen
    now = time.time()
    while True:
        # delete messages whose 30-minute life is over
        if tdel:
            keep = []
            for it in tdel:
                if it.get('at', 0) <= time.time():
                    tg_delete(it.get('chat'), it.get('msg'))
                else:
                    keep.append(it)
            if len(keep) != len(tdel):
                tdel = keep
                save_seen(seen, tdel)
        amt = refill_amount()
        new_msgs = []
        addrs = wallet_addrs()
        # --- main (amount already in the log line) ---
        for amount, line in main_grants():
            key = 'main:' + line
            if key in seen:
                continue
            seen.add(key)
            if first:  # H-14: first run only seeds seen, never replays old grants
                continue
            txh = ''
            mm = re.search(r'tx=(0x[0-9a-fA-F]{64})', line)
            if mm:
                txh = mm.group(1).lower()
            val = tx_amount(txh, addrs.get('walletA', '')) if txh else None
            if val:
                new_msgs.append('💧 Faucet refill OK — walletA\n+%s FLOP\ntx %s' % (format(val, ',.0f'), txh))
            else:
                new_msgs.append('💧 Faucet refill OK — walletA\n+%s FLOP (claim_async)' % amount)
        # --- boxes ---
        head = chain_head()
        bs = boxes()
        with ThreadPoolExecutor(max_workers=6) as ex:
            results = list(ex.map(lambda b: (b[0], box_grants(*b)), bs))
        for label, gs in results:
            for ts, tx in gs:
                key = 'box:%s:%s' % (label, tx)
                if key in seen:
                    continue
                seen.add(key)
                if first and (now - ts) > CUTOFF_MIN * 60 and ts > 0:
                    continue
                bn = tx_block(tx)
                if not bn or (head and (head - bn) > 7200):
                    # unverifiable (explorer 503) or old block -> never notify; drop from seen so a
                    # real fresh grant can still be announced later when the explorer answers again
                    seen.discard(key)
                    print('%s: unverified/stale grant tx %s (block %s, head %s) — ignored' % (label, tx[:14], bn, head), flush=True)
                    continue
                val = tx_amount(tx, addrs.get(label, ''))
                if val:
                    new_msgs.append('💧 Faucet refill OK — %s\n+%s FLOP\ntx %s' % (label, format(val, ',.0f'), tx))
                else:
                    new_msgs.append('💧 Faucet refill OK — %s\ntx %s' % (label, tx))
        for m in new_msgs:
            print(m.replace('\n', ' | '), flush=True)
            mid = tg(m)
            if mid:
                tdel.append({'chat': TG_CHAT, 'msg': mid, 'at': time.time() + 1800})
        if new_msgs:
            save_seen(seen, tdel)
        first = False
        time.sleep(POLL_S)


if __name__ == '__main__':
    main()
