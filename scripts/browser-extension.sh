#!/usr/bin/env bash
# Builds the browser extension of an app (D-077) into its folder dist/browser/. Short form: just extension <folder>
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"
command -v zip >/dev/null || { echo "zip is missing (sudo dnf install zip)" >&2; exit 1; }
path="$REPO_ROOT/sdks/python"
for b in "$REPO_ROOT"/libraries/*/python; do [[ -d "$b" ]] && path="$path:$b"; done
PYTHONPATH="$path${PYTHONPATH:+:$PYTHONPATH}" exec node "$REPO_ROOT/variants/web/dev/browser.mjs" "${1:?The folder of the app is missing}"
