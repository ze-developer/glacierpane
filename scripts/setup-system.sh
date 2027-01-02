#!/usr/bin/env bash
# Installs the system packages that Glacierpane (Tauri 2) needs for building.
# Needs sudo. Run once per computer, then scripts/setup-dev.sh.
#
#   scripts/setup-system.sh            shows the commands and asks
#   scripts/setup-system.sh -y         without asking
#   scripts/setup-system.sh --dry-run  only shows the commands
#
# Tested: Fedora. Debian/Ubuntu, Arch and openSUSE according to the Tauri documentation.
set -euo pipefail

ASSUME_YES=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

[[ -r /etc/os-release ]] || { echo "Error: /etc/os-release is missing – unknown system." >&2; exit 1; }
# shellcheck disable=SC1091
. /etc/os-release
ids=" ${ID:-} ${ID_LIKE:-} "

SUDO="sudo"
[[ $EUID -eq 0 ]] && SUDO=""

cmds=()
case "$ids" in
  *" fedora "*|*" rhel "*|*" centos "*)
    cmds+=("$SUDO dnf install -y gcc gcc-c++ make pkgconf-pkg-config git curl file tar xz \
webkit2gtk4.1-devel gtk3-devel libsoup3-devel openssl-devel librsvg2-devel \
libappindicator-gtk3-devel libxdo-devel alsa-lib-devel")
    ;;
  *" debian "*|*" ubuntu "*)
    cmds+=("$SUDO apt-get update")
    cmds+=("$SUDO apt-get install -y build-essential pkg-config git curl wget file xz-utils \
libwebkit2gtk-4.1-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libasound2-dev")
    ;;
  *" arch "*)
    cmds+=("$SUDO pacman -S --needed --noconfirm base-devel git curl wget file xz openssl \
webkit2gtk-4.1 appmenu-gtk-module libappindicator-gtk3 librsvg xdotool alsa-lib")
    ;;
  *" suse "*|*" opensuse "*)
    cmds+=("$SUDO zypper install -y gcc gcc-c++ make pkg-config git curl wget file xz \
webkit2gtk3-devel libopenssl-devel libappindicator3-1 librsvg-devel alsa-devel")
    ;;
  *)
    echo "Error: the distribution '${ID:-?}' is not supported." >&2
    echo "Needed: C compiler, pkg-config, WebKitGTK 4.1 (dev), GTK 3 (dev), libsoup 3 (dev)," >&2
    echo "OpenSSL (dev), librsvg (dev), AppIndicator (dev), libxdo (dev), ALSA (dev, for sound), curl, git." >&2
    exit 1
    ;;
esac

echo "System: ${PRETTY_NAME:-$ID}"
echo "The following commands will be run:"
for c in "${cmds[@]}"; do echo "  $c"; done

(( DRY_RUN )) && exit 0

if (( ! ASSUME_YES )); then
  read -r -p "Proceed? [y/N] " answer
  [[ "$answer" =~ ^[yY]$ ]] || { echo "Cancelled."; exit 1; }
fi

for c in "${cmds[@]}"; do
  echo "==> $c"
  eval "$c"
done

echo
echo "Done. Next (without sudo): scripts/setup-dev.sh"
