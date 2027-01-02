#!/usr/bin/env bash
# Builds the packager if it is missing or its source code is newer. Linux and macOS; on Windows itself: build.cmd.
#
#   packager/build.sh             for this system
#   packager/build.sh mingw       exe for Windows 10/11, built on Linux with mingw-w64
#   packager/build.sh … --fresh   rebuild in any case
#
# Result (the path is the last line of the output):
#   packager/bin/linux-x86_64/packager_<version>
#   packager/bin/mingw-x86_64/packager_<version>_mingw.exe
#   packager/bin/windows-x86_64/packager_<version>_windows.exe   ← from build.cmd on Windows
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$HERE")"
# shellcheck source=../scripts/paths.sh
. "$REPO_ROOT/scripts/paths.sh"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
# shellcheck disable=SC1090
[[ -f "$ENV_FILE" ]] && . "$ENV_FILE"
log() { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }

case "$(uname -s)" in
  Linux) here=linux ;;
  Darwin) here=macos ;;
  *) echo "This script is for Linux and macOS; on Windows: packager\\build.cmd" >&2; exit 2 ;;
esac
system="$here"
FRESH=0
for arg in "$@"; do
  case "$arg" in
    linux|macos|mingw) system="$arg" ;;
    windows) echo "“windows” (Microsoft compiler) is built by packager\\build.cmd on Windows. On Linux the target is called: mingw" >&2; exit 2 ;;
    --fresh) FRESH=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown: $arg" >&2; exit 2 ;;
  esac
done

version="$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$HERE/Cargo.toml" | head -1)"
if [[ "$system" == "$here" ]]; then
  arch="$(uname -m)"; [[ "$arch" == arm64 ]] && arch=aarch64
  extension=""
elif [[ "$system" == mingw && "$here" == linux ]]; then
  arch=x86_64
  extension=_mingw.exe
else
  echo "The packager for $system can only be built on $system." >&2; exit 2
fi
target="$HERE/bin/$system-$arch/packager_$version$extension"

if (( ! FRESH )) && [[ -f "$target" ]] && [[ -z "$(find "$HERE/src" "$HERE/licenses" "$HERE/Cargo.toml" "$HERE/Cargo.lock" \
    "$REPO_ROOT/rust-toolchain.toml" -newer "$target" -print -quit)" ]]; then
  echo "$target"
  exit 0
fi

log "Building packager $version for $system"
cd "$REPO_ROOT" # rust-toolchain.toml applies here
if [[ "$system" == mingw ]]; then
  if ! command -v x86_64-w64-mingw32-gcc >/dev/null; then
    echo "mingw-w64 is missing for Windows. Fedora: sudo dnf install mingw64-gcc   Debian/Ubuntu: sudo apt install gcc-mingw-w64-x86-64" >&2
    exit 1
  fi
  triple=x86_64-pc-windows-gnu
  rustup target list --installed | grep -qx "$triple" || rustup target add "$triple" >&2
  cargo build --quiet --release --target "$triple" --manifest-path "$HERE/Cargo.toml" >&2
  built="$CARGO_TARGET_DIR/$triple/release/glacierpane-packager.exe"
else
  cargo build --quiet --release --manifest-path "$HERE/Cargo.toml" >&2
  built="$CARGO_TARGET_DIR/release/glacierpane-packager"
fi
mkdir -p "$(dirname "$target")"
# Via a second file: the old one may be running or belong to another user.
cp "$built" "$target.fresh" && chmod 775 "$target.fresh" && mv -f "$target.fresh" "$target"
echo "$target"
