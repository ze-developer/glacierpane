#!/usr/bin/env bash
# Starts an example app. What has changed is built first (scripts/current.sh). Short form: just run <name> py|ts
# [--browser]
#
#   scripts/run-example.sh <name> py|ts            with a native host window
#   scripts/run-example.sh <name> py|ts --browser  host interface in the browser (hot reload)
#   scripts/run-example.sh <name> py|ts --web      client-server: app here, interface in the browser;
#                                                  GLACIERPANE_ADDRESS=0.0.0.0: also from other computers (no login!)
#   scripts/run-example.sh <name> ts --web-standalone  everything in the browser (only TypeScript, only the SDK)
#   scripts/run-example.sh <name> py|ts [--browser] [arguments for the app …]
#   scripts/run-example.sh <file.py|.ts> [--browser] [arguments for the app …]
#
# Examples are in examples/<name>/<name>.py or .ts. Variant: web (so far the only one).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=paths.sh
. "$REPO_ROOT/scripts/paths.sh"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"

target="${1:?Name of the example (e.g. table) or path of an app file is missing}"
shift
if [[ -f "$target" ]]; then
  # An app file of your own: language from the extension, then optionally --browser, the rest goes to the app.
  file="$(cd "$(dirname "$target")" && pwd)/$(basename "$target")"
  case "$file" in
    *.py) lang=py ;;
    *.ts) lang=ts ;;
    *) echo "Unknown extension: $target (.py or .ts)" >&2; exit 2 ;;
  esac
else
  [[ -d "$REPO_ROOT/examples/$target" ]] || {
    echo "Neither a file nor an example: '$target'. Examples: $(ls "$REPO_ROOT/examples" | tr '\n' ' ')" >&2; exit 2; }
  lang="${1:?The language is missing: py or ts}"
  shift
  file="$REPO_ROOT/examples/$target/$target.$lang"
fi
mode=native
if [[ "${1:-}" == "--browser" || "${1:-}" == "--web" || "${1:-}" == "--web-standalone" ]]; then
  mode="$1"
  shift
fi

# Everything there and up to date? Builds only what has changed (host, buffer programs).
if [[ "$mode" == "--web-standalone" ]]; then
  [[ "$lang" == ts ]] || { echo "web-standalone (everything in the browser) so far only exists for TypeScript apps." >&2; exit 2; }
  "$REPO_ROOT/scripts/current.sh" --no-host
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  cd "$(dirname "$file")"
  GLACIERPANE_OPEN="${GLACIERPANE_OPEN:-1}" exec node "$REPO_ROOT/variants/web/dev/web-standalone-host.mjs" "$file" "$@"
elif [[ "$mode" == "--browser" || "$mode" == "--web" ]]; then
  "$REPO_ROOT/scripts/current.sh" --no-host
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  export GLACIERPANE_HOST="$REPO_ROOT/variants/web/dev/dev-host.mjs"
  if [[ "$mode" == "--web" ]]; then
    export GLACIERPANE_MODE=web
    export GLACIERPANE_OPEN="${GLACIERPANE_OPEN:-0}"  # the browser is usually on another computer
  else
    export GLACIERPANE_OPEN="${GLACIERPANE_OPEN:-1}"
  fi
else
  "$REPO_ROOT/scripts/current.sh"
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  export GLACIERPANE_HOST="$GLACIERPANE_HOST_BIN"
fi

case "$lang" in
  py) # SDK and Python wrappers of the libraries (libraries/*/python)
      path="$REPO_ROOT/sdks/python"
      for b in "$REPO_ROOT"/libraries/*/python; do [[ -d "$b" ]] && path="$path:$b"; done
      PYTHONPATH="$path${PYTHONPATH:+:$PYTHONPATH}" exec python3 "$file" "$@" ;;
  # TS apps of your own need tsx and the SDK in their project (like the examples).
  ts) cd "$(dirname "$file")" && exec pnpm exec tsx "$file" "$@" ;;
  *) echo "Unknown language: $lang (py or ts)" >&2; exit 2 ;;
esac
