#!/usr/bin/env bash
# Copies the source code including packager.exe into a folder that Windows can read.
# Short form: just windows /windows-share/users/<name>/dev/glacierpane
#
# Then on Windows: double click packager\bin\mingw-x86_64\packager_<version>_mingw.exe.
#
# Only what is not in .gitignore is copied. The next time changes are transferred and whatever no longer exists here
# is deleted in the target; what Windows has built there (node_modules, dist) stays.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${1:?Target folder is missing, e.g. /windows-share/users/$USER/dev/glacierpane}"
mark=".glacierpane-copy"
command -v rsync >/dev/null || { echo "rsync is missing (sudo dnf install rsync)" >&2; exit 1; }

# Because files are deleted in the target: only into an empty folder or an earlier copy.
if [[ -d "$target" && -n "$(ls -A "$target")" && ! -e "$target/$mark" ]]; then
  echo "$target is not empty and not an earlier copy. Please name a new folder of its own." >&2
  exit 1
fi
exe="$("$REPO_ROOT/packager/build.sh" mingw | tail -1)"
mkdir -p "$target"
target="$(cd "$target" && pwd)"
case "$target/" in "$REPO_ROOT"/*) echo "The target must not be inside the project itself." >&2; exit 1 ;; esac
touch "$target/$mark"
# Compare by content (-c) and set no times: on a share that belongs to another user this is not allowed. Changed files
# get the current time, so cargo on Windows rebuilds exactly those.
rsync -rc --delete --exclude "/$mark" --exclude /.git --filter=':- .gitignore' "$REPO_ROOT/" "$target/"
rel="${exe#"$REPO_ROOT"/}"
mkdir -p "$target/$(dirname "$rel")"
cp "$exe" "$target/$rel"
echo "Copied to $target"
echo "Double click on Windows: ${rel//\//\\}"
