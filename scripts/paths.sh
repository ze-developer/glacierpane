# Common paths for the scripts (sourced with “.”).
#
# Build results are stored per user in target/<user>/: the project owner and the agent (own user, D-013) work in the
# same directory, and cargo/tauri must not change files of another user.
#   target/<user>/debug/glacierpane-host        host (web variant)
#   target/<user>/release/glacierpane-buffer-*  buffer programs
REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
export GLACIERPANE_TARGET="${GLACIERPANE_TARGET:-$REPO_ROOT/target/$(id -un)}"
export CARGO_TARGET_DIR="$GLACIERPANE_TARGET"
GLACIERPANE_HOST_BIN="$GLACIERPANE_TARGET/debug/glacierpane-host"
