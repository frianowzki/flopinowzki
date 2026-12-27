#!/usr/bin/env python3
"""Send a Telegram message to the farm owner (same bot/chat as turn_alert)."""
import sys

sys.path.insert(0, '/data/workspace/flop')
import turn_alert  # noqa: E402

text = ' '.join(sys.argv[1:]).strip() or 'ping'
turn_alert.send_retry(text)
print('sent')
