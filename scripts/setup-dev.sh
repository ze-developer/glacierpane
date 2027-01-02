#!/usr/bin/env bash
# Sets up the Glacierpane development tools in your own home directory.
# Needs NO sudo. Run scripts/setup-system.sh once before.
#
#   scripts/setup-dev.sh                    installs/updates Rust, Node, pnpm, just
#   scripts/setup-dev.sh --no-modify-path   does not change ~/.bashrc / ~/.zshrc
#
# Versions: scripts/versions.env (Node, pnpm, just) and rust-toolchain.toml (Rust).
# Installed into:
#   Rust  -> ~/.cargo, ~/.rustup                 (rustup)
#   Node  -> ~/.local/share/glacierpane/node/    (official archive, SHA-256 checked)
#   pnpm  -> together with Node
# The script can be repeated: whatever exists is skipped.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=versions.env
. "$REPO_ROOT/scripts/versions.env"

MODIFY_PATH=1
for arg in "$@"; do
  case "$arg" in
    --no-modify-path) MODIFY_PATH=0 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane"
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
NODE_ROOT="$DATA_DIR/node"
ENV_FILE="$DATA_DIR/env.sh"

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -ne 0 ]] || die "Do not run as root – this script installs into your own home directory."
for tool in curl tar xz sha256sum; do
  command -v "$tool" >/dev/null || die "'$tool' is missing. Please run scripts/setup-system.sh first."
done

mkdir -p "$DATA_DIR"

# --- Rust ---------------------------------------------------------------------
if [[ -x "$CARGO_HOME/bin/rustup" ]]; then
  log "rustup is there"
else
  log "Installing rustup"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --default-toolchain none --profile minimal
fi
export PATH="$CARGO_HOME/bin:$PATH"
log "Installing the Rust toolchain from rust-toolchain.toml"
(cd "$REPO_ROOT" && rustup toolchain install)

# --- Node ---------------------------------------------------------------------
case "$(uname -m)" in
  x86_64) NODE_ARCH=x64 ;;
  aarch64|arm64) NODE_ARCH=arm64 ;;
  *) die "Unsupported architecture: $(uname -m)" ;;
esac
NODE_DIR="$NODE_ROOT/v$NODE_VERSION"

if [[ -x "$NODE_DIR/bin/node" ]]; then
  log "Node $NODE_VERSION is there"
else
  log "Installing Node $NODE_VERSION"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  file="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  curl -fsSL -o "$tmp/$file" "$base/$file"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep -F "  $file" SHASUMS256.txt | sha256sum -c --quiet -) \
    || die "The checksum of $file is wrong."
  mkdir -p "$NODE_DIR"
  tar -xJf "$tmp/$file" -C "$NODE_DIR" --strip-components=1
fi
ln -sfn "$NODE_DIR" "$NODE_ROOT/current"
export PATH="$NODE_ROOT/current/bin:$PATH"

# --- pnpm ---------------------------------------------------------------------
current_pnpm="$(pnpm --version 2>/dev/null || true)"
if [[ "$current_pnpm" == "$PNPM_VERSION" ]]; then
  log "pnpm $PNPM_VERSION is there"
else
  log "Installing pnpm $PNPM_VERSION"
  npm install --global --no-fund --no-audit --no-update-notifier \
    --allow-scripts=pnpm "pnpm@$PNPM_VERSION" >/dev/null
fi

# --- just (commands: just run, just test …) -------------------------------------
# An existing just (e.g. “sudo dnf install just”) is enough.
if command -v just >/dev/null; then
  log "just is there ($(just --version))"
else
  log "Installing just $JUST_VERSION (compiled once, about 1–2 minutes)"
  cargo install --locked --quiet "just@$JUST_VERSION"
fi

# --- PATH ---------------------------------------------------------------------
cat > "$ENV_FILE" <<EOF
# Created by scripts/setup-dev.sh. Makes Rust, Node and pnpm available for Glacierpane.
case ":\$PATH:" in *":$CARGO_HOME/bin:"*) ;; *) PATH="$CARGO_HOME/bin:\$PATH" ;; esac
case ":\$PATH:" in *":$NODE_ROOT/current/bin:"*) ;; *) PATH="$NODE_ROOT/current/bin:\$PATH" ;; esac
export PATH
EOF

if (( MODIFY_PATH )); then
  line="[ -f \"$ENV_FILE\" ] && . \"$ENV_FILE\"  # glacierpane"
  for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
    [[ "$rc" == "$HOME/.bashrc" || -f "$rc" ]] || continue
    if ! grep -qsF "# glacierpane" "$rc"; then
      printf '\n%s\n' "$line" >> "$rc"
      log "Added a PATH entry to $rc"
    fi
  done
fi

echo
log "Done:"
echo "    $(rustc --version)"
echo "    node $(node --version)"
echo "    pnpm $(pnpm --version)"
echo "    $(just --version)"
echo
echo "Open a new terminal (or: . \"$ENV_FILE\"), then e.g.: just run table py"
