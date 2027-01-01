#!/usr/bin/env bash
# Makes sure that everything is there and up to date – and builds only what has changed.
# Runs automatically before `just run` and the other just commands; you never have to call “build” yourself.
#
#   scripts/current.sh               tools, dependencies, host, buffer programs
#   scripts/current.sh --no-host     as above, but without the host binary (e.g. for --browser)
#   scripts/current.sh --fresh       rebuild the host in any case
#
# If something is missing in the environment, it calls the setup:
#   system packages → scripts/setup-system.sh (asks, needs sudo, once per computer)
#   Rust/Node/pnpm/just → scripts/setup-dev.sh (without sudo)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=paths.sh
. "$REPO_ROOT/scripts/paths.sh"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
log() { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }

HOST=1
FRESH=0
SETUP_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --no-host) HOST=0 ;;
    --fresh) FRESH=1 ;;
    --setup-only) SETUP_ONLY=1 ;; # only the environment, build nothing
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

# --- Environment ------------------------------------------------------------------
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"
if ! "$REPO_ROOT/scripts/check-env.sh" --only system --silent; then
  log "System packages are missing – setup (once per computer, needs sudo):"
  "$REPO_ROOT/scripts/setup-system.sh"
fi
if ! "$REPO_ROOT/scripts/check-env.sh" --only tools --silent; then
  log "Tools are missing or have the wrong version – setup (without sudo):"
  "$REPO_ROOT/scripts/setup-dev.sh"
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
(( SETUP_ONLY )) && exit 0

cd "$REPO_ROOT"

# Is one of the files below the paths newer than $1 (or is $1 missing)?
stale() {
  local target="$1"; shift
  [[ -e "$target" ]] || return 0
  [[ -n "$(find "$@" -type f -newer "$target" -not -path '*/node_modules/*' -not -path '*/target/*' -print -quit 2>/dev/null)" ]]
}

# --- Node dependencies ---------------------------------------------------------
if stale node_modules/.modules.yaml pnpm-lock.yaml package.json pnpm-workspace.yaml; then
  log "Installing dependencies (pnpm install)"
  pnpm install --frozen-lockfile >&2
  touch node_modules/.modules.yaml # pnpm does not change it if there was nothing to do
fi

# --- Libraries (buffer programs, audio, music info, drives, cloud storage, folder sync, PDF …)
# cargo itself builds only what has changed; without changes this takes a fraction of a second.
cargo build --quiet --release --manifest-path libraries/buffer/Cargo.toml
# The same libraries (buffer, audio) as one WebAssembly module for the browser (web, web-standalone; D-031).
# The target wasm32 comes via rust-toolchain.toml; if it is missing after all, only a note.
if rustup target list --installed 2>/dev/null | grep -qx wasm32-unknown-unknown; then
  cargo build --quiet --release --target wasm32-unknown-unknown --manifest-path libraries/wasm/Cargo.toml
else
  log "Note: the Rust target wasm32 is missing (rustup target add wasm32-unknown-unknown) – no buffers in the browser (web-standalone)"
fi
# Audio with sound as soon as the ALSA development files are there (otherwise muted, buffers work anyway).
# If they are missing, offer once to install them (setup-system.sh asks before using sudo).
# Whoever declines is not asked again: marker in $NO_SOUND (delete = ask again).
NO_SOUND="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/no-sound"
if ! pkg-config --exists alsa 2>/dev/null && [[ -t 0 && ! -e "$NO_SOUND" ]]; then
  log "The ALSA development package is missing for the sound of the audio library."
  if "$REPO_ROOT/scripts/setup-system.sh"; then
    :
  else
    mkdir -p "$(dirname "$NO_SOUND")"
    echo "Created by scripts/current.sh: audio without sound, do not ask for ALSA again. Delete = ask again." > "$NO_SOUND"
    log "All right, audio stays muted. To be asked again: rm $NO_SOUND"
  fi
fi
if pkg-config --exists alsa 2>/dev/null; then
  cargo build --quiet --release --manifest-path libraries/audio/Cargo.toml --features sound
else
  [[ -e "$NO_SOUND" ]] || log "Note: audio was built without sound – for sound run once: scripts/setup-system.sh (installs alsa-lib-devel)"
  cargo build --quiet --release --manifest-path libraries/audio/Cargo.toml
fi

cargo build --quiet --release --manifest-path libraries/musicinfo/Cargo.toml
cargo build --quiet --release --manifest-path libraries/drives/Cargo.toml
cargo build --quiet --release --manifest-path libraries/cloudstorage/Cargo.toml
cargo build --quiet --release --manifest-path libraries/foldersync/Cargo.toml
cargo build --quiet --release --manifest-path libraries/pdf/Cargo.toml

# --- Host ---------------------------------------------------------------------------
if (( HOST )); then
  BIN="$GLACIERPANE_HOST_BIN"
  if (( FRESH )) || stale "$BIN" \
      spec codegen/gen.mjs pnpm-lock.yaml \
      variants/web/src variants/web/index.html variants/web/package.json \
      variants/web/vite.config.ts variants/web/tsconfig.json \
      variants/web/src-tauri/src variants/web/src-tauri/Cargo.toml variants/web/src-tauri/Cargo.lock \
      variants/web/src-tauri/tauri.conf.json variants/web/src-tauri/build.rs \
      variants/web/src-tauri/capabilities variants/web/src-tauri/icons \
      libraries/buffer/src libraries/buffer/Cargo.toml; then
    log "Building the host (something has changed)"
    pnpm build >&2
    touch "$BIN" # even if cargo did not have to link anything again
  fi
fi
