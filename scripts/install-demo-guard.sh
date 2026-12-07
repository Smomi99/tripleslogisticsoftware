#!/bin/sh
# Installs the demo-data merge guard into this clone — DEMO_BRANCH.md.
#
#   pnpm demo:guard
#
# Copies .githooks/* into the clone's own hooks folder rather than pointing
# core.hooksPath at .githooks: that folder exists only on the demo branch, and
# the guard has to be there while main is checked out — that is when a merge of
# demo-data would happen. Run it once per clone.

set -eu
cd "$(git rev-parse --show-toplevel)"
hooks="$(git rev-parse --git-path hooks)"
mkdir -p "$hooks"

for name in pre-merge-commit post-merge pre-commit pre-push; do
  target="$hooks/$name"
  if [ -e "$target" ] && ! grep -q 'demo-data guard' "$target"; then
    echo "  $target already exists and is not the guard — left alone. Add the guard's lines to it by hand."
    continue
  fi
  cp ".githooks/$name" "$target"
  chmod +x "$target"
  echo "  installed $name"
done
echo "The demo-data guard is on for this clone: demo-data cannot be merged into, committed to, or pushed to main."
