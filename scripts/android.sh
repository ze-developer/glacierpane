#!/usr/bin/env bash
# Builds TypeScript apps as an apk and starts them in the Android emulator (D-033).
# Short form: just android <example|file.ts> [arguments for the app …]
#
#   scripts/android.sh <name|file.ts> [arguments …]   build, install, start
#   scripts/android.sh --all                          build and install all examples
#   scripts/android.sh <file.ts> --phone              build for a real phone, install via USB (otherwise: show the apk)
#   scripts/android.sh --emulator                     only start the emulator
#   scripts/android.sh --off                          stop the emulator
#
# GLACIERPANE_NO_WINDOW=1: emulator without a window (for agents; picture: adb exec-out screencap -p).
# If the tools are missing, scripts/setup-android.sh sets them up.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=paths.sh
. "$REPO_ROOT/scripts/paths.sh"
# shellcheck source=versions.env
. "$REPO_ROOT/scripts/versions.env"
# shellcheck source=android-paths.sh
. "$REPO_ROOT/scripts/android-paths.sh"
ENV_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
log() { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# Own port for the emulator and the adb server: several users of the computer (project owner, agent) would otherwise
# get in each other's way.
EMU_PORT=$(( 5554 + ($(id -u) % 50) * 2 ))
export ANDROID_ADB_SERVER_PORT=$(( 15037 + $(id -u) % 1000 ))
DEVICE="emulator-$EMU_PORT"
adb() { "$ADB" -s "$DEVICE" "$@"; }
running() { [[ "$(adb get-state 2>/dev/null)" == device ]]; }

start_emulator() {
  running && return
  [[ -w /dev/kvm ]] || die "/dev/kvm cannot be used – without KVM the emulator is uselessly slow."
  local options=(-avd "$ANDROID_PHONE" -port "$EMU_PORT" -no-boot-anim -no-metrics)
  [[ "${GLACIERPANE_NO_WINDOW:-0}" == 1 ]] && options+=(-no-window -no-audio -gpu swiftshader_indirect)
  log "Starting the Android emulator"
  setsid "$ANDROID_HOME/emulator/emulator" "${options[@]}" >"$ANDROID_ROOT/emulator.log" 2>&1 </dev/null &
  local pid=$!
  for _ in $(seq 180); do
    if [[ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; then return; fi
    kill -0 "$pid" 2>/dev/null || { tail -20 "$ANDROID_ROOT/emulator.log" >&2; die "The emulator has not started."; }
    sleep 1
  done
  die "The emulator is not ready after 3 minutes (log: $ANDROID_ROOT/emulator.log)."
}

# --phone may stand anywhere; the rest goes to the app.
PHONE=0
rest=()
for arg in "$@"; do
  if [[ "$arg" == --phone ]]; then PHONE=1; else rest+=("$arg"); fi
done
set -- ${rest[@]+"${rest[@]}"}

target="${1:?Name of an example or path of a .ts file is missing}"
shift
if [[ "$target" == --off ]]; then
  running && adb emu kill
  exit 0
fi

"$REPO_ROOT/scripts/setup-android.sh" --check || "$REPO_ROOT/scripts/setup-android.sh"
if [[ "$target" == --emulator ]]; then
  start_emulator
  exit 0
fi

apps=()
if [[ "$target" == --all ]]; then
  apps=("$REPO_ROOT"/examples/*/*.ts)
elif [[ -f "$target" && "$target" == *.ts ]]; then
  apps=("$(realpath "$target")")
elif [[ -f "$REPO_ROOT/examples/$target/$target.ts" ]]; then
  apps=("$REPO_ROOT/examples/$target/$target.ts")
else
  die "Neither a .ts file nor an example: '$target'. Python apps do not work on Android (D-033)."
fi

"$REPO_ROOT/scripts/current.sh" --no-host
# shellcheck disable=SC1090
. "$ENV_FILE"
(cd "$REPO_ROOT" && pnpm gen >&2)
if (( PHONE )); then
  export GLACIERPANE_ANDROID_TARGET=aarch64
  adb() { "$ADB" -d "$@"; } # -d: the one device on USB
else
  start_emulator
fi
for file in "${apps[@]}"; do
  log "$(basename "$file") for Android"
  result="$(node "$REPO_ROOT/variants/web/dev/android.mjs" "$file" "$@")"
  id="$(node -p 'JSON.parse(process.argv[1]).id' "$result")"
  apk="$(node -p 'JSON.parse(process.argv[1]).apk' "$result")"
  if (( PHONE )) && ! running; then
    log "No phone found on USB (allow “USB debugging” on it and confirm this computer). The finished app: $apk"
    exit 0
  fi
  log "Installing: $apk"
  adb install -r "$apk" >&2
done
# Several apps are in the phone's app list afterwards; a single one starts right away.
if (( ${#apps[@]} == 1 )); then
  adb shell monkey -p "$id" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || die "$id could not be started."
fi
