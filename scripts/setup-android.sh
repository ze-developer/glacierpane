#!/usr/bin/env bash
# Sets up the tools for Android: JDK, Android SDK, NDK, emulator and a virtual phone. Needs NO sudo, downloads several
# GB. Runs by itself before `just android`.
#
#   scripts/setup-android.sh                    asks about Google's terms
#   scripts/setup-android.sh --accept-licenses  accepts them without asking
#   scripts/setup-android.sh --check            changes nothing; exit code 1 if something is missing
#
# Versions: scripts/versions.env. Installed into ~/.local/share/glacierpane/android (delete = everything gone again);
# the virtual phone is there in avd/.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=versions.env
. "$REPO_ROOT/scripts/versions.env"
# shellcheck source=android-paths.sh
. "$REPO_ROOT/scripts/android-paths.sh"

ACCEPT=0
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --accept-licenses) ACCEPT=1 ;;
    --check) CHECK=1 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# The marker contains the versions that were set up; if one changes, the setup runs again.
MEMO="$ANDROID_ROOT/configured"
STATUS="$ANDROID_JDK $ANDROID_CMDLINE_TOOLS $ANDROID_PLATFORM $ANDROID_BUILD_TOOLS $ANDROID_NDK $ANDROID_IMAGE"
if [[ -f "$MEMO" && "$(cat "$MEMO")" == "$STATUS" ]]; then
  (( CHECK )) || log "the Android tools are there"
  exit 0
fi
(( CHECK )) && exit 1

[[ $EUID -ne 0 ]] || die "Do not run as root – this script installs into your own home directory."
[[ "$(uname -m)" == x86_64 ]] || die "So far the Android setup exists only for x86_64."
for tool in curl tar unzip sha256sum sha1sum; do
  command -v "$tool" >/dev/null || die "'$tool' is missing."
done

# --- License ------------------------------------------------------------------------
# Whoever installs the tools accepts Google's terms; so ask first.
if (( ! ACCEPT )); then
  [[ -t 0 ]] || die "Google's terms must be accepted: start in a terminal or use --accept-licenses."
  echo "For Android, tools by Google will be installed (several GB, without sudo)."
  echo "By doing so you accept Google's terms: https://developer.android.com/studio/terms"
  read -r -p "Agreed? [y/N] " reply
  [[ "$reply" == [yY]* ]] || die "Cancelled."
fi

mkdir -p "$ANDROID_ROOT"
tmp="$(mktemp -d "$ANDROID_ROOT/.load-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# --- JDK -------------------------------------------------------------------------
if [[ ! -x "$JAVA_HOME/bin/javac" ]]; then
  log "Installing JDK $ANDROID_JDK (Temurin)"
  file="OpenJDK21U-jdk_x64_linux_hotspot_${ANDROID_JDK/+/_}.tar.gz"
  curl -fsSL -o "$tmp/jdk.tar.gz" \
    "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-${ANDROID_JDK/+/%2B}/$file"
  echo "$ANDROID_JDK_SHA256_X64  $tmp/jdk.tar.gz" | sha256sum -c --quiet - || die "The checksum of the JDK is wrong."
  mkdir "$tmp/jdk"
  tar -xzf "$tmp/jdk.tar.gz" -C "$tmp/jdk" --strip-components=1
  rm -rf "$JAVA_HOME"
  mv "$tmp/jdk" "$JAVA_HOME"
fi

# --- Android SDK -------------------------------------------------------------------
# Google's “android” replaces sdkmanager; without --no-metrics it sends usage data.
CLI="$ANDROID_HOME/cmdline-tools/latest/bin/android"
if [[ ! -x "$CLI" ]]; then
  log "Installing the Android command line tools"
  curl -fsSL -o "$tmp/cmd.zip" \
    "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_CMDLINE_TOOLS}_latest.zip"
  echo "$ANDROID_CMDLINE_TOOLS_SHA1  $tmp/cmd.zip" | sha1sum -c --quiet - || die "The checksum of the Android tools is wrong."
  unzip -q "$tmp/cmd.zip" -d "$tmp/cmd"
  mkdir -p "$ANDROID_HOME/cmdline-tools"
  rm -rf "$ANDROID_HOME/cmdline-tools/latest"
  mv "$tmp/cmd/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
fi

log "Installing Android SDK, NDK, emulator and system image (several GB)"
"$CLI" --no-metrics --sdk="$ANDROID_HOME" sdk install \
  platform-tools emulator "platforms/android-$ANDROID_PLATFORM" "build-tools/$ANDROID_BUILD_TOOLS" \
  "ndk/$ANDROID_NDK" "${ANDROID_IMAGE//;//}" >"$ANDROID_ROOT/installation.log" 2>&1 </dev/null \
  || { tail -20 "$ANDROID_ROOT/installation.log" >&2; die "The installation failed (everything in $ANDROID_ROOT/installation.log)."; }

# --- Virtual phone ------------------------------------------------------------------
log "Creating the virtual phone “$ANDROID_PHONE”"
mkdir -p "$ANDROID_AVD_HOME"
echo no | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" create avd --force \
  --name "$ANDROID_PHONE" --package "$ANDROID_IMAGE" --device pixel_7 >/dev/null
# Use the computer's keyboard; enough memory for the WebView.
ini="$ANDROID_AVD_HOME/$ANDROID_PHONE.avd/config.ini"
sed -i '/^hw\.keyboard *=/d; /^hw\.ramSize *=/d' "$ini"
printf 'hw.keyboard=yes\nhw.ramSize=4096M\n' >> "$ini"

# --- Rust ----------------------------------------------------------------------------
# shellcheck disable=SC1090
. "${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh"
log "Rust targets for Android"
(cd "$REPO_ROOT" && rustup target add aarch64-linux-android x86_64-linux-android)

echo "$STATUS" > "$MEMO"
log "Done: $ANDROID_ROOT"
