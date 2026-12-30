#!/usr/bin/env python3
"""faucet_notify.py — Telegram alert whenever a farm wallet's faucet claim succeeds.

Watches:
  * main wallet  -> /data/workspace/flop/logs/claim-async-run.log  ("grant <X> FLOP recorded")
  * worker boxes  -> <box>:/data/workspace/flop/flop_farmOS/wallets/logs/<name>-claim.log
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
    if not TG_TOKEN or not TG_CHAT:
        print('no telegram creds', flush=True)
        return
    try:
        req = urllib.request.Request(
            'https://api.telegram.org/bot%s/sendMessage' % TG_TOKEN,
            data=json.dumps({'chat_id': TG_CHAT, 'text': text, 'disable_web_page_preview': True}).encode(),
            headers={'content-type': 'application/json'})
        urllib.request.urlopen(req, timeout=20).read()
    except Exception as e:
        print('tg send failed:', str(e)[:100], flush=True)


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


def load_seen():
    try:
        return set(json.load(open(STATE)).get('seen') or [])
    except Exception:
        return set()


def save_seen(s):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + '.tmp'
    json.dump({'seen': sorted(s)[-2000:]}, open(tmp, 'w'))
    os.replace(tmp, STATE)


def boxes():
    k = json.load(open(KEYS))
    out = []
    for key, v in k.items():
        if key == 'main':
            continue
        out.append((v.get('flop_wallet') or key, v.get('box') or key, v.get('instabox_api_key', '')))
    return out


LINE_RE = re.compile(r'^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[.*?\] 200 granted tx=(0x[0-9a-fA-F]{64})')


def box_grants(label, box, tok):
    """Return list of (ts_epoch, txhash) from this box's wallet claim log."""
    try:
        sh = "f=$(ls -t /data/workspace/flop/flop_farmOS/wallets/logs/*-claim.log 2>/dev/null | head -1); [ -n \"$f\" ] && tail -c 4000 \"$f\""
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


def main_grants():
    out = []
    try:
        for ln in open(MAIN_LOG, errors='ignore').read().splitlines()[-200:]:
            m = MAIN_RE.match(ln.strip())
            if m:
                out.append((m.group(2), ln.strip()))
    except OSError:
        pass
    return out


def main():
    seen = load_seen()
    first = not seen
    now = time.time()
    while True:
        amt = refill_amount()
        new_msgs = []
        # --- main (amount already in the log line) ---
        for amount, line in main_grants():
            key = 'main:' + line
            if key in seen:
                continue
            seen.add(key)
            if first and False:
                continue
            new_msgs.append('💧 Faucet refill OK — main\n+%s FLOP (claim_async)' % amount)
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
                if head and bn and (head - bn) > 900:
                    print('%s: stale grant tx %s (block %d, head %d) — ignored' % (label, tx[:14], bn, head), flush=True)
                    continue
                new_msgs.append('💧 Faucet refill OK — %s\n+%g FLOP\ntx %s' % (label, amt, tx))
        for m in new_msgs:
            print(m.replace('\n', ' | '), flush=True)
            tg(m)
        if new_msgs:
            save_seen(seen)
        first = False
        time.sleep(POLL_S)


if __name__ == '__main__':
    main()
