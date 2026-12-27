#!/usr/bin/env bash
# flop_farmOS — autonomous FLOP Testnet wallet automation
# Author & maintainer: @frianowzki
# deploy.sh — copy the release files into a runtime directory without breaking a running script.
#
# `cp` truncates the destination in place, and bash reads a script incrementally: overwriting a
# script while it runs makes bash parse a half-written file and die with a syntax error that has
# nothing to do with the code. Writing beside the target and renaming into place swaps the inode
# instead, so a running shell keeps reading the old copy and the next invocation gets the new one.
#
#   ./deploy.sh /tmp/v4
set -uo pipefail
FLOP_DIR=${FLOP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
DEST=${1:-}
[ -n "$DEST" ] || { echo "usage: $0 <destination-dir>"; exit 2; }
[ -d "$DEST" ] || { echo "no such directory: $DEST"; exit 2; }

cd "$FLOP_DIR" || exit 1
failed=0
for f in *.mjs *.sh *.py; do
  [ -f "$f" ] || continue
  case "$f" in deploy.sh) continue;; esac
  # -p keeps the executable bit on the .sh files
  if ! { cp -p "$f" "$DEST/.$f.new" && mv -f "$DEST/.$f.new" "$DEST/$f"; }; then
    rm -f "$DEST/.$f.new"
    echo "failed: $f"
    failed=1
  fi
done
[ "$failed" = "0" ] || exit 1
echo "deployed to $DEST"
