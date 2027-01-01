#!/usr/bin/env bash
# Checks the development environment without changing anything.
# Exit code 0 = everything is there, 1 = something is missing.
#
#   scripts/check-env.sh                check everything, show the result
#   scripts/check-env.sh --only system  only system packages (setup-system.sh)
#   scripts/check-env.sh --only tools   only Rust, Node, pnpm, just (setup-dev.sh)
#   scripts/check-env.sh --silent       print nothing, only the exit code
set -uo pipefail

ONLY=""
SILENT=0
while (( $# )); do
  case "$1" in
    --only) ONLY="${2:-}"; shift ;;
    --silent) SILENT=1 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=versions.env
. "$REPO_ROOT/scripts/versions.env"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"

RUST_VERSION="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$REPO_ROOT/rust-toolchain.toml")"
missing=0
ok()   { (( SILENT )) || printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { (( SILENT )) || printf '  \033[31m✗\033[0m %s\n' "$*"; missing=1; }
say()  { (( SILENT )) || echo "$*"; }

if [[ "$ONLY" != "tools" ]]; then
say "System packages (scripts/setup-system.sh):"
for tool in cc pkg-config git curl; do
  command -v "$tool" >/dev/null && ok "$tool" || bad "$tool is missing"
done
for mod in webkit2gtk-4.1 javascriptcoregtk-4.1 gtk+-3.0 libsoup-3.0 openssl librsvg-2.0; do
  if pkg-config --exists "$mod" 2>/dev/null; then
    ok "$mod $(pkg-config --modversion "$mod")"
  else
    bad "$mod (development package) is missing"
  fi
done
# Optional: without ALSA the audio library runs muted (does not count as missing).
if pkg-config --exists alsa 2>/dev/null; then
  ok "alsa $(pkg-config --modversion alsa) (sound for libraries/audio)"
else
  (( SILENT )) || printf '  \033[33m!\033[0m alsa (development package) is missing – audio library without sound\n'
fi

fi

if [[ "$ONLY" != "system" ]]; then
say "Tools (scripts/setup-dev.sh):"
# Without this file the other scripts do not find the tools, even if they happen to be in PATH.
[[ -f "$ENV_FILE" ]] && ok "$ENV_FILE" || bad "$ENV_FILE is missing"
if command -v rustc >/dev/null && v="$(cd "$REPO_ROOT" && rustc --version 2>/dev/null)"; then
  [[ "$v" == "rustc $RUST_VERSION "* ]] && ok "$v" || bad "$v (expected $RUST_VERSION)"
else
  bad "rustc is missing"
fi
if command -v node >/dev/null; then
  v="$(node --version)"
  [[ "$v" == "v$NODE_VERSION" ]] && ok "node $v" || bad "node $v (expected v$NODE_VERSION)"
else
  bad "node is missing"
fi
if command -v pnpm >/dev/null; then
  v="$(pnpm --version)"
  [[ "$v" == "$PNPM_VERSION" ]] && ok "pnpm $v" || bad "pnpm $v (expected $PNPM_VERSION)"
else
  bad "pnpm is missing"
fi

if command -v just >/dev/null; then
  # Any version is enough (e.g. from the package manager); the justfile uses only basic functions.
  ok "just $(just --version | cut -d' ' -f2)"
else
  bad "just is missing"
fi
fi

say
if (( missing )); then
  say "Something is missing – see docs/DEVELOPMENT.md (or simply: just setup)."
  exit 1
fi
say "Everything is ready."
