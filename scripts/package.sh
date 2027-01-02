#!/usr/bin/env bash
# Builds an installable package (D-036). Short form: just package [project] [format]
# Without a project: choose. If the packager is missing, packager/build.sh builds it.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=paths.sh
. "$REPO_ROOT/scripts/paths.sh"
"$REPO_ROOT/scripts/current.sh" --no-host
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"
packager="$("$REPO_ROOT/packager/build.sh" | tail -1)"
if (( $# )); then set -- package "$@"; fi
exec "$packager" "$@"
