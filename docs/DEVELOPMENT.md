# Development environment

Glacierpane is developed on Linux (primarily Fedora). All commands run via [`just`](https://just.systems) –
`just` alone shows the overview:

```bash
just run table py              # example in the native window
just run hello ts                # the same example in TypeScript
just run hello py --browser      # host interface in the browser (hot reload)
just app ~/my_app.py          # your own app file (optionally followed by --browser, --web, --web-standalone)
just run collection py --web       # client-server: app here, interface in the browser (D-031); from another computer: GLACIERPANE_ADDRESS=0.0.0.0, without a login!
just run collection ts --web-standalone  # everything in the browser (only TypeScript apps without node:…)
just test                        # type checking, tests, conformance, buffers
just check                       # like test, plus calm layout – before every commit
just run audio py                # choose an audio file (or append ~/song.mp3), see wave and spectrum
just package                       # choose project and package (D-038)
just package collection              # shows which packages work for the app (D-036)
just package collection rpm          # builds examples/collection/dist/collection-<version>.<arch>.rpm
just probe                       # write a test signal into buffers (D-020)
just run collection py             # grouped list, dialog, playback bar
just run notes py              # sync a folder via Dropbox (without an account: mock, see libraries/cloudstorage/PROTOCOL.md)
just app ~/dev/my-app/src/my_app.py   # an app of your own
```

**You never have to build yourself.** Before every command `scripts/current.sh` checks:
1. Are the system packages and tools there? If not, it starts the setup (see below) by itself.
2. Have `package.json`/`pnpm-lock.yaml` changed? → `pnpm install`.
3. Is a source file of the host newer than the host binary? → `pnpm build`.
   Without changes the check takes about 0.2 s.
4. Libraries (`libraries/*`) are built incrementally by `cargo` itself. If the ALSA package for the sound of
   the audio library is missing, it offers once in the terminal to install it with `setup-system.sh` (asks
   before `sudo`). Whoever declines is not asked again; to be asked again:
   `rm ~/.local/share/glacierpane/no-sound`.

`just rebuild` rebuilds the host even without a detected change.

**Build folder per user:** everything built is in `target/<user>/` (`scripts/paths.sh` sets
`CARGO_TARGET_DIR`). Project owner and agent (a user of its own, D-013) share the directory; cargo and tauri
must not change files of another user (“Operation not permitted”).

## Setup (happens by itself when needed)

| Part | Script | sudo? | Why |
|---|---|---|---|
| System packages | `scripts/setup-system.sh` | yes, asks first | The host (Tauri) is compiled against WebKitGTK, GTK 3, libsoup, OpenSSL …; their development packages come from the package manager. Plus ALSA for the sound of the audio library (without it: silent). Once per computer. |
| Tools | `scripts/setup-dev.sh` | no | Rust, Node, pnpm, just in fixed versions in your own home directory. Runs again if a version in `scripts/versions.env` changes. |
| Checking | `scripts/check-env.sh` (`just env`) | no | only shows, changes nothing |

On a new computer `just` itself is not there yet. Then once `sudo dnf install just` (or apt/pacman/zypper) –
or without sudo `scripts/setup-dev.sh`, which compiles just with cargo if needed. (If you do not like `just`:
`scripts/run-example.sh table py` does the same.)

App developers who only use an SDK will not need any of this later: the host then comes ready-built with the
SDK (D-018).

Run your own app against the host: set the environment variable `GLACIERPANE_HOST` to
`target/<user>/debug/glacierpane-host` (native) or `variants/web/dev/dev-host.mjs` (browser). Python SDK: `pip
install -e sdks/python` (or `PYTHONPATH=sdks/python`).

## Single steps (`just` otherwise does them by itself)

| Command | What |
|---|---|
| `pnpm install` | dependencies |
| `pnpm gen` | generate code from `spec/` (`codegen/`; runs automatically before `typecheck`, `test`, `build`) |
| `pnpm build` | host binary of the variant web (debug); via `just` to `target/<user>/debug/glacierpane-host` |
| `pnpm --filter @glacierpane/web build:release` | optimized host binary |
| `pnpm typecheck` | TypeScript check of all packages |
| `pnpm test` | `conformance/` (specification, both SDKs), runtime of the variant web |

### Checking the interface without a screen (for agents)
```bash
node variants/web/dev/screenshot.mjs --steps '[{"click":"text=Form"},{"shot":"/tmp/x.png"}]' \
  -- python3 examples/hello/hello.py      # set PYTHONPATH=sdks/python
```
Layout check: `pnpm check:layout` – moves over every control in all examples and reports if anything shifts.
Single:
`node variants/web/dev/layout-check.mjs [--steps '[[…],[…]]'] -- <app command>`.

Steps: `shot`, `click`, `fill`, `type`, `press`, `wait`, `expect`, `hover`, `drag` (`["<selector>", dx, dy,
fx?, fy?]`), `wheel` (`["<selector>", deltaY, fx?, fy?]`; fx/fy = position in the element as a fraction,
default center; deltaY 100 = one notch). Once: `pnpm --filter @glacierpane/web exec playwright install
chromium`. Console errors of the interface lead to exit code 1.

## Versions
- Rust: `rust-toolchain.toml` – in the repo rustup automatically takes this version.
- Node, pnpm and just: `scripts/versions.env`.

To update, change the version there and run `scripts/setup-dev.sh` again. Old Node versions stay under
`~/.local/share/glacierpane/node/` and can be deleted.

## PATH
`setup-dev.sh` creates `~/.local/share/glacierpane/env.sh` and loads it from `~/.bashrc` (and `~/.zshrc` if
present). If you do not want that: `scripts/setup-dev.sh --no-modify-path` and include `env.sh` yourself.

## Your own apps and the packager
There is one packager for all apps, in `packager/bin/<system>/`. It finds apps inside the Glacierpane folder
and next to it (D-074):

```
dev/
├─ glacierpane/     with packager/bin/…
├─ my-app/          package.json or pyproject.toml with a start file
└─ my-apps/         one level deeper works too
   ├─ one-app/
   └─ other-app/
```

A TypeScript app next to the Glacierpane folder enters the SDK like this: `"dependencies": { "glacierpane":
"link:../glacierpane/sdks/typescript" }`. If it enters a package of yours next to it with `link:` too, the packager
also installs the dependencies of that package. Apps in other places: `just package /path/to/app rpm`.

## Android
TypeScript apps also run as an Android app (from Android 8; how they behave there: D-045, D-047):

```bash
just android collection       # build, install in the emulator and start
just android ~/my_app.ts # your own app
just android --all         # install all examples (app list of the phone)
just android ~/my_app.ts --phone   # on a phone connected via USB (USB debugging allowed)
just android --emulator     # only start the emulator
just android --off          # stop the emulator
```

The first time, `scripts/setup-android.sh` sets up JDK, Android SDK, NDK, emulator and a virtual phone:
without sudo, about 13 GB in `~/.local/share/glacierpane/android` (delete the folder = all gone). It asks
first whether you accept Google's terms. Versions: `scripts/versions.env`. The emulator needs KVM.

Building happens in `target/<user>/android/<app-id>/`; the `apk` is there under
`src-tauri/gen/android/app/build/outputs/apk/`. The id of the app must work as a package name: no hyphens, at
least one dot.

Your own files in the emulator: drag single files into its window with the mouse; they are then under
“Downloads”.

For trying things out in the emulator: back gesture with the Esc key of the keyboard, media keys in the
extended settings of the emulator (“…”). Two fingers: hold Ctrl and drag. Without a window
`Input.dispatchTouchEvent` via `chrome://inspect` replaces that.

Without a screen (agents): `GLACIERPANE_NO_WINDOW=1 just android collection`, image with `adb exec-out
screencap -p`. Console of the page: `chrome://inspect` in the Chrome of the computer.

## Windows
Development happens on Linux. For Windows packages there are two kinds of building (D-039):

**`mingw` – build on Linux, only test on Windows.** Needs mingw-w64 (Fedora: `sudo dnf install mingw64-gcc`).

```bash
just package collection msi-mingw    # → examples/collection/dist/collection-<version>.x64-mingw.msi
```

**`windows` – build on Windows with the Microsoft compiler:**

1. Linux: `just windows /windows-share/users/<name>/dev/glacierpane` copies source code and packager. If
   needed, `just packager mingw` builds its exe.
2. Windows: in the copied folder double click `packager\bin\mingw-x86_64\packager_<version>_mingw.exe`, choose
   the project, build `msi`. (The packager itself is built with mingw; it still builds the package with the
   Microsoft compiler.) It downloads Node, pnpm, Python and Rust itself into the project folder
   (`target\windows\tools`); the Microsoft C++ Build Tools it installs to C: (several GB, Windows asks for
   permission).
3. The package `…-windows.msi` is in `dist\` of the project.

`just windows` does not copy apps that are next to the Glacierpane folder: on Windows, put their folder next
to the folder `glacierpane` too.

If an installation aborts, the log shows the reason: `msiexec /i package.msi /l*v log.txt`. Wine is more
lenient than Windows: an msi that works there can fail on Windows (as with the missing table `Signature`,
error 2228).

Opening = installing; remove it under Settings → Apps.

Building happens in `target\windows\build`. If a step fails, everything is in `packager\bin\log.txt`.
Rebuilding the exe works there too: `packager\build.cmd`.

If Linux and Windows share a drive: switch off fast startup in Windows (power options), otherwise Linux mounts
it read-only.
