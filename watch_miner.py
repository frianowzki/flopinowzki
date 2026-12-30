#!/usr/bin/env python3
"""watch_miner.py - poll a miner endpoint / mailbox until it starts offering sessions.
Edge-triggered: sends one Telegram message when the miner goes ready (and one when it drops).
State: state/watch_miner.json  Log: logs/watch_miner.log
"""
import json, os, time, threading, urllib.request

FLOP = '/data/workspace/flop'
STATE = FLOP + '/state/watch_miner.json'
LOG = FLOP + '/logs/watch_miner.log'
TG_TOKEN = open(FLOP + '/tg/token').read().strip()
TG_CHAT = open(FLOP + '/tg/chat').read().strip()

MINERS = {
    '5GeQcZ3YYfwHuf4bxJqCutazUG94nZbc6D8rzKJZu5sNVT5R': 'https://flop-miner.cloudmail26.de5.net',
}
INTERVAL = 300


def log(msg):
    with open(LOG, 'a') as f:
        f.write('%s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime()), msg))


def tg(text, ttl=60):
    mid = None
    try:
        data = json.dumps({'chat_id': TG_CHAT, 'text': text}).encode()
        req = urllib.request.Request(
            'https://api.telegram.org/bot%s/sendMessage' % TG_TOKEN, data=data,
            headers={'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36'})
        r = json.loads(urllib.request.urlopen(req, timeout=15).read() or b'{}')
        mid = (r.get('result') or {}).get('message_id')
    except Exception as e:
        log('tg send error: %s' % e)
    if mid and ttl:
        def _del():
            time.sleep(ttl)
            try:
                d = json.dumps({'chat_id': TG_CHAT, 'message_id': mid}).encode()
                urllib.request.urlopen(urllib.request.Request(
                    'https://api.telegram.org/bot%s/deleteMessage' % TG_TOKEN, data=d,
                    headers={'content-type': 'application/json'}), timeout=15).read()
            except Exception as e:
                log('tg delete error: %s' % e)
        threading.Thread(target=_del, daemon=True).start()


def probe_endpoint(ep):
    """POST /session/offer {} -> signed offer or error."""
    try:
        req = urllib.request.Request(ep.rstrip('/') + '/session/offer', data=b'{}',
                                     headers={'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36'})
        r = urllib.request.urlopen(req, timeout=12)
        d = json.loads(r.read())
        if d.get('offer'):
            o = d['offer']
            return {'ready': True, 'minEscrow': o.get('minEscrow'), 'maxTurns': o.get('maxTurns'),
                    'maxDuration': o.get('maxDuration'), 'model': o.get('modelHash') or o.get('model'),
                    'raw': {k: o.get(k) for k in ('minEscrow', 'maxTurns', 'maxDuration', 'precision')}}
        return {'ready': False, 'why': d.get('error') or 'no offer'}
    except Exception as e:
        return {'ready': False, 'why': 'err: %s' % e}


def probe_mailbox(addr):
    try:
        req = urllib.request.Request('https://mailbox.testnet.flop.network/api/session-offers?limit=500', headers={'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36'}); r = urllib.request.urlopen(req, timeout=15)
        rows = (json.loads(r.read()).get('data') or [])
        hit = [x for x in rows if addr in json.dumps(x)]
        return len(hit)
    except Exception as e:
        return -1


def main():
    prev = {}
    try:
        prev = json.load(open(STATE)).get('status', {})
    except Exception:
        pass
    while True:
        cur = {}
        for addr, ep in MINERS.items():
            p = probe_endpoint(ep)
            mb = probe_mailbox(addr)
            p['mailbox_rows'] = mb
            p['at'] = int(time.time())
            cur[addr] = p
            was = (prev.get(addr) or {}).get('ready', False)
            now = bool(p['ready']) or mb > 0
            if now and not was:
                tg('Miner %s siap buka sesi!\nendpoint: %s\nmailbox_rows: %s\n%s' % (
                    addr[:8] + '…', ep, mb, json.dumps({k: p.get(k) for k in ('minEscrow', 'maxTurns', 'maxDuration')})))
                log('READY %s %s' % (addr, json.dumps({k: p.get(k) for k in ('minEscrow', 'maxTurns', 'maxDuration', 'mailbox_rows')})))
            elif was and not now:
                log('DOWN %s (%s)' % (addr, p.get('why')))
            prev[addr] = {'ready': now}
        json.dump({'at': int(time.time()), 'status': cur}, open(STATE + '.tmp', 'w'))
        os.replace(STATE + '.tmp', STATE)
        time.sleep(INTERVAL)


if __name__ == '__main__':
    main()
