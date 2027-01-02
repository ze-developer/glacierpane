#!/usr/bin/env bash
# Checks all examples: hover must not move anything (variants/web/dev/layout-check.mjs).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"
cd "$REPO_ROOT"
export PYTHONPATH="$REPO_ROOT/sdks/python"
# The browser for the check; the download is skipped if it is there.
pnpm --filter @glacierpane/web exec playwright install --only-shell chromium >&2
check() { node variants/web/dev/layout-check.mjs --steps "$2" -- python3 "examples/$1/$1.py"; }

check hello   '[[],[{"click":"text=Form"},{"wait":300}],[{"click":"text=About"},{"wait":300}]]'
check table '[[],[{"click":"text=Ring"},{"wait":400}],[{"click":"text=Trend"},{"expect":".gp-trend__hit"},{"wait":300}]]'
check collection '[[],[{"click":"[data-group=a0] .gp-glist__actbtn"},{"click":"text=Espresso"},{"click":"[aria-label=Play]"},{"wait":300}],[{"click":"text=Info"},{"wait":300}]]'
