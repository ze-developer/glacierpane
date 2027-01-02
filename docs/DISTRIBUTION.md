# Distribution – from source code to the installed app

State: **partly implemented** (D-018, D-037). There is the packager for TypeScript and Python apps with `rpm`
(Linux), `msi` (built on Windows) and `msi-mingw` (for Windows, built on Linux; D-039), in the repository with
`just package collection rpm`, on Windows by starting the packager exe. The rest of this document defines how
it is supposed to work.

| Implemented | Not yet |
|---|---|
| TypeScript and Python (D-040) with `rpm`, `msi`, `msi-mingw` (tested for Windows only with Wine so far) | Rust; `deb`, `appimage`, `apk` … |
| Details from `App(...)` (`id`, `name`, `icon`, `fileTypes`) and the project file (`version`, `description`, `license`, start file) | `id`/`name` in the project file, `requires` |
| Check of language and computer (D-036); programs of the libraries come along (D-040) | check of `requires`; a warning if a library cannot do everything on the target system |
| Finding the host in the bundle | the host comes with the SDK (today the packager builds it from the repository) |

## Principle: the developer needs only the SDK

An app developer installs **only the SDK of their language** – via the usual package tool – and writes code.
No separate Glacierpane tool, no environment variable, no additional configuration file. The SDK can do
everything that is necessary: find, start and stop the host and package the app for end users.

The end user installs the app **like any other**: program list, its own icon, its own name, uninstalling via
the system. They need neither Python nor Node nor Rust and do not have to know that Glacierpane exists.

```
Developer                                         End user
─────────                                         ────────
pip install glacierpane[web]                      installs notes.AppImage / .rpm / .deb / .msi
python notes.py             ──▶ try it out        starts via program list, icon, double click on a file
python -m glacierpane bundle --format rpm ──▶ package
```

## 1. The host comes with the SDK

Every host variant is published as a **finished binary per platform** and installed along via the package tool
of the language. The developer chooses the variant when installing:

| Language | Installation | The host comes as … |
|---|---|---|
| Python | `pip install glacierpane[web]` | additional package `glacierpane-host-web`, one wheel per platform |
| TypeScript | `npm install glacierpane @glacierpane/host-web` | package with optional dependencies per platform |
| Rust | `cargo add glacierpane --features web` | the build script places the right binary |

The host is **not** loaded from the internet at runtime: that fails offline, and it would not be traceable
which version runs. Via the package tool the version is fixed and can be installed again in exactly the same
way.

Several variants may be installed at the same time; which one is used is in the details of the app (`variant`,
section 2), otherwise the only one installed.

## 2. Details of the app – in the code or in the project file

The app describes itself with a few details:

| Detail | Meaning | Required |
|---|---|---|
| `id` | id that is unique worldwide, reversed domain (`com.example.notes`) | yes |
| `name` | display name | yes |
| `version` | version of the app | yes (for packaging) |
| `icon` | path to an icon (SVG or PNG), relative to the project file or, in the code, next to the start file | no |
| `start` | start file of the app; is always in the project file (TypeScript: `"glacierpane": { "start": "app.ts" }`, Python: `[tool.glacierpane]` `start = "app.py"`) | yes (for packaging) |
| `description`, `vendor` | for packages and the program list | no |
| `variant` | host variant, e.g. `web` | no |
| `browserExtension` | ids of the app's own browser extension (D-077), only with `autofill`; the package contains the bridge, the extension itself is installed in the browser | no |
| `fileTypes` | files the app opens (D-060); in `App(...)`: `fileTypes`/`file_types` with name, extensions, MIME types; `rank: "alternate"`: only under “Open with”, never the default program | no |
| `autofill` | kinds of data the app fills into other apps, e.g. `["login", "card"]`; `true`: only logins (Android: autofill service in the package, D-052, D-079; [`AUTOFILL.md`](AUTOFILL.md)) | no |
| `requireLicenses` | `true`: do not build the package if the license of a foreign part is missing (section 4); only in the project file, Python: `require-licenses` | no |
| `requires` | what is indispensable for the app; if it is missing on a target system, the packager refuses (D-036; name and values are preliminary) | no |

Every detail is **in exactly one place** – the developer chooses:

**a) in the code** as an argument of `App(...)`:
```python
app = App(id="de.example.notes", name="Notes", version="1.2.0", icon="icon.svg")
```

**b) in the project file of the language** – then `App()` stays empty:
```python
app = App()
```

| Language | Project file | Where the details are |
|---|---|---|
| Python | `pyproject.toml` | `[tool.glacierpane]`; `version` and `description` from `[project]` |
| TypeScript | `package.json` | field `"glacierpane": {…}`; `version` and `description` from the top level |
| Rust | `Cargo.toml` | `[package.metadata.glacierpane]`; `version` and `description` from `[package]` |

```toml
# pyproject.toml
[project]
name = "notes"
version = "1.2.0"
description = "Simple notes"

[tool.glacierpane]
id   = "de.example.notes"
name = "Notes"
icon = "icon.svg"
variant = "web"
```

**Rules (binding for all SDKs):**
- If a detail is missing in the code, the SDK looks for it in the project file: from the folder of the entry
  point (Python: main script, TypeScript: `process.argv[1]`) upwards to the first matching project file. Rust
  reads the details when compiling.
- If the same detail is in **both** places with different values, the SDK stops with an error message that
  names both places. So there are never two contradicting sources.
- If a required detail is missing completely, the error message names both possible places.
- In the finished bundle the SDK reads the details from `glacierpane/app.json` (section 4); the project file
  is not needed there.

**Packaging with details only in the code:** the bundler starts the app briefly in description mode
(environment variable `GLACIERPANE_DESCRIBE` = path of a file): `App(...)` then writes its details as JSON
into this file and ends the program before a host is started. So nothing has to be stated twice.

## 3. How the app finds the host (binding for all SDKs)

The SDK takes the first match:

1. explicitly in the code (`App(host=…)`) – for special cases
2. environment variable `GLACIERPANE_HOST` – only for the development of Glacierpane itself
3. **in the bundle:** `glacierpane/glacierpane-host` next to the executable of the app (Windows:
   `glacierpane\glacierpane-host.exe`)
4. **variant installed with the SDK** (section 1), matching `variant`

If the app uses `ClientAudio` (D-030), `glacierpane-audio` belongs next to the host
(`glacierpane/glacierpane-audio`); the host looks there first after `$GLACIERPANE_AUDIO`. If it is missing,
the host does not report the capability `audio`.

If the SDK finds no host, it stops with a message that names all places searched and says how to install a
variant (e.g. `pip install glacierpane[web]`). The order is checked in `conformance/`.

The SDK starts the host with the id of the app: `glacierpane-host --app-id com.example.notes`. With it the
host sets the window class (X11 `WM_CLASS`, Wayland `app_id`) and the taskbar group (Windows AppUserModelID)
**before** the first window is created.

Settings and the saved layout are under the id of the app (`~/.config/<id>/`, `%APPDATA%\<id>\`), not under
“glacierpane” – two Glacierpane apps do not get in each other's way.

## 4. Packaging

Every SDK has a bundle command in the form usual for the language:

| Language | Command |
|---|---|
| Python | `python -m glacierpane bundle --format rpm` |
| TypeScript | `npx glacierpane bundle …` |
| Rust | `cargo glacierpane bundle …` |

With `--format` the developer names one format or several (`rpm,deb`); without `--format` nothing is built,
the command only shows which formats work for this app and why others do not. Before building it checks
whether the app can run on the target system and otherwise refuses with a reason (D-036).

It first builds an **app bundle** – a folder that contains the app completely – and from it the chosen
packages.

```
notes/                         app bundle (Linux x64)
├─ notes                       the executable app – what the user starts
├─ licenses.txt                licenses of the app and of everything in the package (D-081)
├─ app/                        code, dependencies, language runtime if needed
├─ glacierpane/
│  ├─ glacierpane-host         exactly one host variant
│  ├─ host.toml                variant, version, protocol versions, system requirements
│  └─ app.json                 the resolved details of the app (section 2)
└─ icons/                      icon in all sizes
```

**The language in the bundle** – the app must run without the language being installed:

| Language | What goes into the bundle |
|---|---|
| Rust, C++, Go | the compiled app |
| Python | standalone Python interpreter + app + dependencies, a small launcher |
| TypeScript | Node as a standalone binary with the bundled app |

Which tools the bundler uses for this (e.g. PyInstaller, standalone Python builds, Node SEA) is decided when
implementing it; for the developer it stays one command.

TypeScript today: `esbuild` turns app and dependencies into one file (`app/app.mjs`), next to it is the Node
it was built with.

Python today (D-040): `app/code/` (modules of the app), `app/packages/` (SDK, libraries), `app/python/`
(standalone interpreter) and `app/start.py`, which connects it all.

In both languages other files of the app (images, data) do not come along yet, only the icon.

**rpm** (D-037): installs to `/opt/<id>/`, plus `<id>.desktop` and icons. The package is named like the id of
the app, the file `<name>-<version>.<arch>.rpm`. The packager reads the system libraries needed from the
programs.

**msi** (D-038): installs for the logged-in user to `%LOCALAPPDATA%\Programs\<id>\` with an entry in the start
menu; uninstalling is under Settings → Apps. The file is named `<name>-<version>.x64-<kind>.msi` (`windows` or
`mingw`, D-039). Instead of the shell script the bundle contains `<name>.exe` (launcher), and
`glacierpane/start.txt` tells it what to start. If WebView2 is missing, the `msi` installs it too (needs
internet, D-041).

**Licenses** (D-081): `licenses.txt` contains the license of the app (`license` in the project file and the file `LICENSE`
next to it), a list of all foreign software in the package, and its license texts: Glacierpane, the packages compiled into the
host and the programs, Node or Python, and the packages of the app. The developer does not have to do anything. If a package
brings no license text and names no usual license, the packager says so; then check whether you may pass it on. Whoever
wants to be safe lets it stop instead: `"glacierpane": { "start": "app.ts", "requireLicenses": true }` in package.json or
`require-licenses = true` under `[tool.glacierpane]`. `rpm` also knows the file as a license
file (`rpm -q --licensefiles <id>`). In the `apk` it is `assets/licenses.txt`.

**Package formats:**

| Format | Platform | Installation | Remark |
|---|---|---|---|
| `appimage` | Linux | none – start the file | one file, runs on almost every distribution |
| `rpm` | Fedora, openSUSE | package manager | system requirements of the variant as dependencies |
| `deb` | Debian, Ubuntu | package manager | like `rpm` |
| `flatpak` | Linux | Flathub or your own source | later |
| `msi` | Windows | installer | start menu, uninstalling, file types |
| `zip` | Windows/Linux | unpack, start | “portable” |

Every package contains the bundle, a start entry (`.desktop` file or start menu shortcut) with name and icon,
and the file types. System requirements of the variant `web`: on Linux WebKitGTK 4.1 (as a dependency for
`rpm`/`deb`, included in the AppImage), on Windows WebView2 (included in Windows 10/11; otherwise the `msi`
installs it).

Building happens **for the platform on which the command runs**: Linux packages on Linux, Windows packages on
Windows (or in CI). Exception: `msi-mingw` is created on Linux for Windows (D-039).

## 5. What happens at the start (end user)

```
User clicks “Notes”
  └─▶ notes (app with SDK, from the bundle)
        ├─ details of the app from glacierpane/app.json
        ├─ finding the host: … 3. glacierpane/glacierpane-host ✔
        └─▶ glacierpane-host --app-id com.example.notes
              └─ handshake (hello), the window appears
```

## 6. What belongs where

| Part | Task in distribution |
|---|---|
| **Host / variant** | evaluate `--app-id`; `host.toml` with system requirements; publish finished binaries per platform as packages for every language |
| **Protocol** | nothing – distribution is not part of the protocol |
| **SDK** | details of the app (code, project file, `app.json`); finding the host; starting the host with `--app-id`; bundle command for its own language |
| **App** | details in the code or in the project file, icon, code |

Common parts of bundling (checking, converting icons, `.desktop` file, creating package formats) exist only
once, as a program (`packager/`, Rust) that every bundler calls; per language only packing the language itself
remains.

## 7. Open

- **Todo: `deb` for Ubuntu and Debian.** The `rpm` cannot be installed there. Needed: a `deb_package.rs` in the packager next to
  `rpm_package.rs`, with the same bundle, start entry, icons and file types. Two things differ from `rpm`: dependencies are
  names of packages instead of libraries (e.g. `libwebkit2gtk-4.1-0`), and the programs have to be built on the oldest
  Ubuntu that is supported: they do not start with an older glibc than the one they were built with.
- Signing the packages (Windows code signature, otherwise SmartScreen warns; GPG for `rpm`/`deb`).
- Automatic updates of the app.
- Whether distributions get a common host as a system package that several apps share.
- Where the finished host binaries are published (PyPI, npm, crates.io, own downloads).
- Android: build and sign the `apk` for passing on (D-033, D-035).
- macOS and iOS (later targets, D-033).
