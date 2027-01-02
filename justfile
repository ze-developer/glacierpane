# Glacierpane – commands for development. Overview: `just`
#
# You never have to build yourself: every command first checks the environment and builds only what has changed
# (scripts/current.sh). If something is missing, the setup starts by itself.

set shell := ["bash", "-euo", "pipefail", "-c"]
# Arguments as $1, $2 … – paths with spaces stay one argument.
set positional-arguments

# Tools (Rust, Node, pnpm) in PATH, even if ~/.bashrc does not load them.
load := '. "${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/env.sh" 2>/dev/null || true; . scripts/paths.sh;'

# This overview
default:
    @just --list --unsorted

# Start an example, e.g. `just run table py`, `just run hello ts --browser`, `just run audio py song.mp3`,
# web: `just run collection py --web` (app here, interface in the browser), `just run hello ts --web-standalone`
# (everything in the browser)
run example="table" language="py" *options:
    scripts/run-example.sh "{{example}}" "{{language}}" "${@:3}"

# Start an app file of your own, e.g. `just app ~/my_app.py` (then optionally --browser)
app file *options:
    scripts/run-example.sh "{{file}}" "${@:2}"

# Build a package for installing: `just package` (choose), `just package collection` (show what works), `just package
# collection rpm` (Windows: `msi-mingw`)
package *selection:
    scripts/package.sh "$@"

# Start as an Android app in the emulator: `just android collection`, `just android ~/app.ts`; install all examples:
# `just android --all`; stop the emulator: `just android --off`
android app *options:
    scripts/android.sh "$@"

# Build the browser extension of an app with autofill, e.g. `just extension ~/dev/my-app` (variants/web/browser/README.md)
extension folder:
    scripts/browser-extension.sh "$1"

# Build the packager itself if it is missing: `just packager`, for Windows: `just packager mingw`
packager *options:
    packager/build.sh "$@"

# Copy the project including packager.exe for Windows, e.g. `just windows /windows-share/users/me/dev/glacierpane`
windows folder:
    scripts/windows.sh "$1"

# Build what has changed (happens before `run` anyway)
build:
    scripts/current.sh

# Build the host again, even if nothing seems to have changed
rebuild:
    scripts/current.sh --fresh

# Tests: TypeScript, conformance of both SDKs, libraries (Rust)
test:
    scripts/check-repo.sh
    scripts/current.sh --no-host
    {{load}} pnpm typecheck
    {{load}} pnpm test
    {{load}} cargo test --quiet --release --manifest-path libraries/buffer/Cargo.toml
    # Own target folder: otherwise the test would overwrite the buffer programs with their memory version.
    {{load}} CARGO_TARGET_DIR="$GLACIERPANE_TARGET/in-memory" cargo test --quiet --release --manifest-path libraries/buffer/Cargo.toml --features in-memory --test in_memory
    {{load}} cargo test --quiet --release --manifest-path libraries/audio/Cargo.toml
    {{load}} cargo test --quiet --release --manifest-path libraries/musicinfo/Cargo.toml
    {{load}} cargo test --quiet --release --manifest-path libraries/drives/Cargo.toml
    {{load}} cargo test --quiet --release --manifest-path libraries/cloudstorage/Cargo.toml
    {{load}} cargo test --quiet --release --manifest-path libraries/foldersync/Cargo.toml
    {{load}} cargo test --quiet --release --manifest-path libraries/pdf/Cargo.toml
    {{load}} cargo test --quiet --release --manifest-path packager/Cargo.toml

# Check everything as before a commit: tests + calm layout
check: test
    {{load}} pnpm check:layout

# Write a test signal (wave + spectrum) into buffers; prints the names
probe:
    scripts/current.sh --no-host
    {{load}} "$GLACIERPANE_TARGET/release/glacierpane-buffer-probe"

# Set up the environment (also runs by itself when needed): system packages with sudo, tools in the home folder
setup:
    scripts/setup-system.sh
    scripts/setup-dev.sh

# Show whether everything is set up
env:
    scripts/check-env.sh
