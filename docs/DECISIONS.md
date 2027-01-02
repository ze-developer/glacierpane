# Decision log

Every fundamental decision is here with date, reason and rejected alternatives. New decisions are **appended
at the bottom**; old ones are not deleted but marked as “replaced by D-xxx” if necessary.

---

### D-001 · Glacierpane is a framework, not a single app
**Date:** 2026-12-03 · **Status:** valid, extended by D-020 (also measuring and real-time apps)
The goal is a framework for office-like desktop apps (menus, ribbon, toolbars, integrated title bar with
tabs/buttons, dock layout, the usual components). App developers should not have to care about style but
should be able to adapt everything in detail.

### D-002 · Primarily Linux, Windows without extra effort
**Date:** 2026-12-03 · **Status:** valid, extended by D-033 (further target systems)
Development and testing happen on Linux (Fedora) first. Windows must work with the same code base;
platform-specific code stays in the host and is small.

### D-003 · Host + protocol + SDKs instead of a library for one language
**Date:** 2026-12-03 · **Status:** valid, supplemented by D-020 (fast data via buffers)
Glacierpane is a standalone host program, controlled via a language-neutral protocol. Apps can be written in
any language; per language there is a thin SDK.
**Why:** Users should choose their language freely and not have to know which technology is behind it. The
process boundary enforces the separation.
**Rejected:**
- A library for only one language – ties all users to this language.
- A C ABI library with bindings – faster, but much more work per language, and crashes take the host down too.
**Price:** two processes, large data has to be requested piece by piece, your own components are written in
the technology of the host.

### D-004 · Host with Tauri 2 (Rust) + TypeScript/React interface
**Date:** 2026-12-03 · **Status:** valid, extended by D-015 (web is the first of several variants)
**Why:** For a modern look, a title bar of its own, free theming and finished building blocks (tables, charts,
editors) web technology is the fastest way. Tauri uses the web engine of the system (WebKitGTK on Linux,
WebView2 on Windows): small binaries (~10 MB), Rust for native services.
**Rejected:**
- Electron – too large (~150 MB).
- Qt Widgets – modern style and frameless windows are laborious.
- Qt Quick/QML – possible and almost as beautiful, but about 1.5–2× the effort and fewer finished components.
  Remains a candidate for a **second backend**.
- Slint, egui, iced – docking, charts, rich text and data tables are missing.
- Flutter – hardly any docking/office building blocks.
**Known disadvantages:** WebKitGTK is slower than Chromium → always virtualize tables and charts; CI tests
WebKit and Chromium.

### D-005 · The rendering backend is exchangeable and invisible to apps
**Date:** 2026-12-03 · **Status:** valid
Nothing web-specific (CSS, HTML, React, names of internal libraries) may get into the protocol or into SDKs.
Themes consist of tokens and named parts of components that a Qt backend could implement too.

### D-006 · Transport: JSON Lines via stdio, the app starts the host
**Date:** 2026-12-03 · **Status:** valid (for v0)
**Why:** Every language can start processes and read JSON; easy to debug. MessagePack and a socket mode (hot
reload) can be added later as an option without changing the message model.

### D-007 · Complete UI tree per panel, diff in the host
**Date:** 2026-12-03 · **Status:** valid, supplemented by D-020 (buffers next to data sources) and D-023
(datasets)
At every change the app sends the whole tree of a panel; the host compares. Callbacks are handler ids.
**Why:** keeps SDKs thin and the same between languages. Large data is never in the tree but comes via data
sources (`data.request`).

### D-008 · First SDKs: Python and TypeScript
**Date:** 2026-12-03 · **Status:** valid
Two very different languages check whether the protocol is really neutral. Further SDKs (Rust, Go, C#) later.

### D-009 · Working title
**Date:** 2026-12-03 · **Status:** replaced by D-066

### D-010 · API in several layers (levels from “bare” to “the theme decides”)
**Date:** 2026-12-03 · **Status:** the principle is valid; the exact division is a draft
**Fixed:** The API has several levels; at the bottom the app determines everything, at the top the theme takes
over decisions (also positions). Higher levels are built from lower ones; arrangement and appearance can be
chosen separately.
**Draft** (can change while building):
- **Level 0 (bare):** the app configures everything itself.
- **Level 1 (theme):** look as tokens, plus shell templates.
- **Level 2 (shell):** the app describes roles (menu, commands, status bar …); where and how they appear is
  decided by the theme and is deliberately not 100 % defined for the app.
Arrangement (`bare`/`shell`) and appearance (`raw`/`theme`) are two independent axes; e.g. “position things
myself, colors from the theme” = `bare` + `theme`.
**Why:** Beginners get a finished window without effort; whoever wants full control loses nothing. Roles
instead of positions allow themes that redesign the whole window.
**Rule:** Shell templates consist only of level 0 building blocks – what the shell can do an app can do itself
too.

### D-011 · Themes contain look and shell templates (extends D-005)
**Date:** 2026-12-03 · **Status:** valid
A theme determines not only colors but also the arrangement of the shell roles. Still backend-neutral: tokens,
named parts of components and level 0 trees with placeholders for roles – no CSS.

### D-012 · The host checks every message with precompiled validators
**Date:** 2026-12-03 · **Status:** partly replaced by D-014 (the JSON Schema is no longer the source but is
generated; checking without `eval` stays)
When building, validators are generated from the schema (`protocol/scripts/gen.mjs`, Ajv “standalone”), plus
the TypeScript types. At runtime there is no `eval` and no Ajv dependency. Invalid messages are not displayed
but reported as `error` with a JSON Pointer. In the web backend React does the comparison of the UI tree
(D-007) via `key` or type + position.

### D-013 · Development host in the browser and headless checks
**Date:** 2026-12-03 · **Status:** valid
`host/dev/dev-host.mjs` behaves like the host binary towards apps but shows the interface in the browser (hot
reload, the history is replayed after reloading). `host/dev/screenshot.mjs` uses it to control apps headless
(Playwright/Chromium): clicking, typing, screenshots.
**Why:** a fast cycle when developing; agents (a user of their own on the computer) deliberately have no
access to the user's screen and check interfaces this way.
`protocol/test/fake-host.mjs` checks the conformance of the SDKs without an interface.

### D-014 · One specification from which everything is generated
**Date:** 2026-12-04 · **Status:** valid; format of the specification still open (draft: a YAML description of
its own)
The interface between app and host is described once in `spec/`: messages, components, props, events. From it
generators in `codegen/` create
- the rules with which every variant checks incoming messages,
- the interface that every variant has to implement (Rust trait, C++ class with purely virtual methods, Dart
  class …), so that a variant no longer compiles as long as a new case is not handled,
- the largest part of every SDK: types, builders, names of events.
Only a small, stable core per SDK remains to be written by hand (start the host, message loop, assignment of
handlers, idiomatic form such as decorators). JSON is still what is transferred (D-006); a binary format can
be added later without changing the specification. Generated code is never changed by hand.
**Why:** N variants and M languages should cost N + M work, not N × M. Changes of the interface necessarily
reach all parts.
**Rejected:**
- JSON Schema as the source (so far, D-012) – describes data well but no requests/events/components;
  generators per language differ a lot in quality.
- Protobuf – good generators, but components with props are awkward in it, hard to read by hand. gRPC – brings
  HTTP/2 along, too heavy for stdio.
- TypeSpec/Smithy – mature but bent out of shape for interfaces.
**Transition:** Until the YAML description exists, `spec/glacierpane.schema.json` is the source. Older entries
still name the paths from before the restructuring (`protocol/`, `host/` → `spec/`, `codegen/`,
`conformance/`, `variants/web/`).

### D-015 · Several host variants, language and variant can be chosen separately
**Date:** 2026-12-04 · **Status:** valid
There can be several variants of the host (`variants/`: today `web`, later e.g. `qt`, `slint`, `flutter`).
Variants and SDKs do not know each other; every SDK runs with every variant.
- Every variant implements the generated interface. What it cannot do yet it answers explicitly with
  `unsupported` and reports it in the capabilities of the handshake.
- The conformance tests (`conformance/`) run against every variant.
- Themes consist only of tokens (D-005, D-011) so that they can look the same in every variant.
- A finished app contains exactly one variant.
- *(This point is replaced by D-018.)* Planned: a tool `glacierpane` (`new`/`run`/`bundle`) that installs
  exactly one SDK (via the package tool of the language) and exactly one ready-built variant for app
  developers. Which one is in a project file (e.g. `glacierpane.toml`); `GLACIERPANE_HOST` stays for
  development.
**Why:** Variants can be exchanged without changing apps; developers load only what they need.

### D-016 · Common core for all variants
**Date:** 2026-12-04 · **Status:** valid; not started yet
Logic that would be the same in every variant exists only once: as a Rust library in `core/` with a C
interface (C ABI). This includes checking messages, computing theme tokens, recognizing shortcuts, later dock
layout and data cache. Tauri and Slint include the core directly, Qt via the C interface, Flutter via Dart
FFI. The variants then only draw.
**Why:** Otherwise the same logic is created several times and the variants drift apart (e.g. other colors in
Qt than in web).
**Boundary:** The C interface is *inside* a variant. Between app and host it stays a separate process with a
protocol (D-003, D-006).

### D-017 · Distribution: bundle with exactly one variant, the same way of finding the host in all SDKs
**Date:** 2026-12-04 · **Status:** replaced by D-018
- Every app project describes itself in a `glacierpane.toml` (id, name, version, icon, language, entry point,
  variant, package formats).
- From it `glacierpane bundle` builds a standalone **app bundle** (app, language runtime if needed, exactly
  one host variant) and from that packages (AppImage, rpm, deb, msi, zip). End users need no language and know
  nothing about Glacierpane.
- The app still starts the host (D-006); a starter in the bundle is the program the user starts.
- All SDKs look for the host in the same order: code → `GLACIERPANE_HOST` → bundle → shared installation →
  `PATH`. The host gets `--app-id`.
- Settings and layout are under the id of the app.
**Why:** A Glacierpane app should be installed and started like any other app; the rules must be the same for
all languages, otherwise every SDK builds its own way.
**Rejected:** the host as the main program that starts the app – would have reversed D-006 and brought nothing
for development and tests.

### D-018 · The developer needs only the SDK (replaces D-017)
**Date:** 2026-12-04 · **Status:** draft, supplemented by D-035 (installing and uninstalling) and D-036
(packager); details in [`DISTRIBUTION.md`](DISTRIBUTION.md)
- The SDK can do everything an app needs: find the host, start it with `--app-id`, stop it and package the app
  (`python -m glacierpane bundle` etc.). There is no separate Glacierpane tool and no `glacierpane.toml`.
- Host variants are published as finished binaries per platform and installed with the SDK via the package
  tool of the language (e.g. `pip install glacierpane[web]`) – not downloaded at runtime.
- Details of the app (id, name, version, icon, variant …) are either arguments of `App(...)` or in the project
  file of the language (`pyproject.toml`, `package.json`, `Cargo.toml`). If one is missing in the code, the
  SDK reads it from the project file; if it is in both places with different values, that is an error.
- Finding the host is the same in all SDKs: code → `GLACIERPANE_HOST` → bundle → variant installed with the
  SDK.
- Unchanged from D-017: app bundle with exactly one variant, packages (AppImage, rpm, deb, msi, zip), the app
  starts the host (D-006), settings under the id of the app.
**Why:** An app developer should learn and install only one thing – the API of their language. Every detail
has exactly one place.

### D-019 · Objects in components: the host reports, the app decides
**Date:** 2026-12-04 · **Status:** valid, extended by D-021 (view of charts)
Parts of components (e.g. points and lines in the `Trend`) are objects with events (hover, click, drag …). An
app registers by setting handlers. The host reports user actions in data values and changes nothing about the
data itself; the app decides what follows (e.g. move points only vertically) and sends new values. General
behavior (highlighting, hints, mouse pointer, fixed axes while dragging, at most one event per frame) is done
by the host.
**Why:** Different apps need different behavior for the same gesture; the data belongs to the app (D-007). A
round trip app ↔ host per frame is fast enough via stdio.
**Rejected:** behavior as a setting in the host (e.g. `drag: "vertical"`) – covers only cases thought of in
advance and spreads domain logic to the host.

### D-020 · Fast data via buffers, not via the protocol
**Date:** 2026-12-06 · **Status:** valid; format in [`spec/buffer.md`](../spec/buffer.md); supplemented by
D-030 (the host may start a library program too)
Glacierpane is also meant for measuring and real-time apps: audio waves, spectra, oscilloscope values that
change many times per second. Such data does not flow through the JSON protocol and not through the code of
the app but through a **buffer**: shared memory of fixed size that describes itself in its header. The
protocol only controls (bind a buffer to a component, switch, pause, fetch the state); the app only passes the
name on.
- Version 1: **one writer, one reader** (stated in the header), values `f64`, three kinds: **full** (triple
  buffer, the reader always sees a whole, consistent page), **ring** (continuous, the oldest rows are
  overwritten) and **growing** (only append, nothing is deleted; if the space is not enough, the writer
  extends the file and both map it again – the data is not copied; added 2026-12-06).
- No locks, nobody waits: synchronization is via atomic counters. An audio thread must never block, a crashed
  process must leave nothing locked behind.
- No message per change: the reader looks at a counter whenever it wants (the host once per frame).
- A reader opens only names in a fixed folder, never paths, and checks the header.
- The format is a pure sequence of bytes: as a mapped file between processes (desktop), as a
  `SharedArrayBuffer` between threads in the browser.
- Code that apps can use additionally (buffers, audio …) is in `libraries/`. **Libraries run as a process of
  their own** (confirmed 2026-12-06): the app starts them and controls them with few JSON messages, they write
  the fast data into buffers themselves. So a library is created once (in Rust) and every language needs only
  a thin wrapper; if it crashes, the app keeps running (as in D-003).
- A web target in which everything runs in the browser (buffers as `SharedArrayBuffer`, libraries as
  WebAssembly) comes later.
**Why:** A screen shows 60–144 frames per second; sending data that changes every millisecond through JSON and
a scripting language costs a lot and brings nothing. The buffer separates control (slow, JSON) from data
(fast, binary).
**Rejected:**
- Mutex in shared memory – the writer would have to wait; a crashed process leaves a lock behind.
- Double buffer – with a fast writer the reader would have to repeat or the writer to wait; three pages solve
  both.
- Data via `data.request` or binary messages in the protocol – every value would go through the app.
**Rejected (growing data):** feedback to the source, which delivers fewer values per second depending on the
zoom – practically unlimited but complex; remains a possibility for data that does not fit into memory. Moving
to a new block of memory with copying – unnecessary because a mapped file can grow in place.
**Rejected (libraries):** C interface with bindings per language – much work per language (Node has no
built-in FFI), crashes take the app down too.
**Open:** further kinds (writing anywhere, several readers) and value types; protocol and wrappers for library
processes.

### D-021 · View of charts: the host reports gestures, default behavior in the SDK
**Date:** 2026-12-06 · **Status:** valid
Zooming (mouse wheel) and panning (dragging) of a `Trend` follow D-019: the host never changes the view
itself, it reports the gesture (`onViewGesture`) with everything needed for computing (pixels, data values,
size of the area, range shown and available, paused). The app answers with `xView`/`yView`.
- Every SDK delivers the **default behavior** (zoom around the mouse, limits per edge, selectable axes,
  following the end of the data) as a class `TrendView` that can be overridden; your own actions come from
  overriding (`on_wheel`/`onWheel` …) or a handler of your own.
- The computation is the same in all SDKs; `conformance/trend-view.json` checks this with the same cases.
- The host does only what the app cannot know: “on the right always the end of the data” (`xView: {width,
  anchor: "end"}`) is computed by it in every frame because only it sees the live data.
- Paused, the host shows a snapshot of the moment of pausing, so that one can zoom in it while the writer
  keeps running.
- With `x_follow_free` one may also zoom and pan while it is running; the view follows the end again as soon
  as one pans/zooms to the end or double clicks.
**Why:** Many apps will want to adapt the behavior; that is easiest if it is already on the side of the app
(decision of the project owner, 2026-12-06). A round trip app ↔ host per frame is fast enough (D-019).
**Rejected:** default behavior in the host with limits as a setting – fewer round trips, but your own actions
only via a second mode.
**Price:** The default behavior exists once per SDK; the shared test catches deviations.

### D-022 · Audio: symphonia for decoding, cpal for sound, sound can be switched off
**Date:** 2026-12-06 · **Status:** valid (draft; can change if there are problems)
`libraries/audio` decodes with `symphonia` (pure Rust: mp3, flac, wav, ogg/vorbis, aac/m4a, alac – the same on
Linux and Windows, no system packages) behind the interface `Inbox`; further inputs (decoders of the operating
system, ffmpeg, microphone) implement it. Sound via `cpal` (Linux: ALSA, also under PipeWire; Windows: WASAPI)
as the Cargo feature `sound`: without the ALSA development package or without a device playback runs silently
in real time, and the buffers work just the same.
**Why:** simplest, the same behavior everywhere; `symphonia` can later be compiled to WebAssembly for a web
target.
**Known:** Opus is missing in `symphonia`; the sound card adds a latency by which wave and spectrum are ahead
of what is heard.

### D-023 · Datasets: send large data once, only refer to it in the tree
**Date:** 2026-12-07 · **Status:** valid; supplements D-007
An app sends large data that rarely changes (e.g. the albums of a music collection with thousands of songs)
once with `data.set {source, kind, value}`; the UI tree refers to it with `{"$data": source}`. The host keeps
the dataset until the app replaces it. `kind` says what the value is (`groups`: groups of a `GroupedList`,
`ids`: list of ids) and determines the check against the specification.
**Why:** The tree goes to the host completely after every event (D-007). With 10,000 songs in the tree every
click (and every position message while playing) would be a megabyte of JSON. This way a click on + changes
only the small list of marked ids.
**Rejected:** `data.request` (the host asks for visible rows) – for a list that opens and closes, with a jump
bar and totals, the host would have to know structure that only the app has; remains the way for data that
does not fit into memory. Diff in the SDK – contradicts “SDK without a diff”.
**Rule:** The SDK sends `data.set` only when the app calls it; the app calls it only on changes.

### D-024 · `apps/`: standalone apps in the repository, ignored by the framework
**Date:** 2026-12-07 · **Status:** replaced by D-076
Real apps (first the music organizer) are in `apps/`. They use only SDK and libraries, like any app outside.
The framework (host, SDKs, scripts, tests, `justfile`) never refers to `apps/` and looks for nothing there.
**Why:** As long as the framework grows, one sees immediately which app a change affects and can adapt it in
the same step. Still, every app must be able to live elsewhere too.
**Difference to `examples/`:** Examples show the framework, exist in every SDK language and are part of the
conformance and layout checks. Apps are written in one language and have tests of their own.

### D-025 · The host reads image files whose path the app names
**Date:** 2026-12-07 · **Status:** valid
Components can show images (`image` in `GroupedList` and `Player`, type `FilePath`): the app names an absolute
path, the host reads the file itself. Image data does not go through the protocol.
- Variant web: the native part reads (`gp_file`), only image files (png, jpg, webp, gif, bmp). The development
  host gives out only images whose path the app has named in a message.
- A path is backend-neutral; Qt or Flutter read it just the same.
**Why:** Covers and previews are often hundreds of KB; as Base64 in the tree they would be part of every
render. The app runs on the same computer as the host (D-006).
**Rejected:** images as a dataset (D-023) – unnecessarily large; an image buffer of its own (D-020) – images
do not change many times per second.

### D-026 · Libraries may use the internet only at the request of the app
**Date:** 2026-12-07 · **Status:** valid
`libraries/musicinfo` searches covers at MusicBrainz and in the Cover Art Archive (`cover.online`). A library
only uses the internet if the app explicitly demands it (a command of its own), transmits only what is
necessary (artist, album name), follows the rules of the service (MusicBrainz: at most about one request per
second, a user agent of its own without personal details) and remembers what was found so that it does not ask
repeatedly. Whether it asks at all is decided by the app or its user (can be switched off in the music
organizer).
**Why:** Many collections have albums without a cover; the user wants to load them. Privacy and fair use of
other people's services should not have to be thought through anew by every app.

### D-027 · Undo/redo via actions in the SDK
**Date:** 2026-12-07 · **Status:** valid (wish of the project owner)
If an app wants to offer undo, it changes its data only via **actions** (objects with `do`, `undo`, optionally
`redo`, and a name). Every SDK delivers `UndoStack` for this: `run(action)` runs `do` and puts the action onto
the stack, `undo`/`redo` move the pointer, a new action after undo discards those taken back; optionally a
maximum number. Every action may rely on the state after `do` being present before `undo` and vice versa.
Connected to the app, the stack registers the commands `edit.undo` (Mod+Z) and `edit.redo` (Mod+Y) and keeps
their state current (“Undo: <name>”); buttons are `Button(command="edit.undo")`. The host leaves
Mod+Z/Y/A/C/V/X in text fields to the text field.
**Why in the SDK, not in the host:** Actions change data of the app; they live in the process of the app. The
host can already do everything necessary (commands, shortcuts, state of the buttons). Like `TrendView` (D-021)
this is default behavior that is the same in every SDK; `conformance/undo.json` checks that.
**Rejected:** a stack in the host with copies of the app's state – would have to know app data; building undo
per app – every app would do it differently.

### D-028 · Icon and id of the app on the window
**Date:** 2026-12-07 · **Status:** valid; implements a part of D-018 (`--app-id`)
- The SDK starts the host with `--app-id <id of the app>`; the app names its icon in `window.configure {icon}`
  (`App(icon=…)`).
- Linux: before starting GTK the host sets the program name to the id – under Wayland that is the id of the
  window (`app_id`) by which GNOME/KDE recognize the app. Icon and name in Alt+Tab and the taskbar come from
  the `.desktop` file with this name; if it is missing, the host creates
  `~/.local/share/applications/<id>.desktop` (`NoDisplay=true`, so not in the menu, marked with
  `X-Glacierpane-Generated=true`). Files of others with the same name – e.g. from an installed package – stay
  untouched.
- Windows and X11: the host sets the icon directly on the window (PNG).
**Why:** Without a matching id the desktop shows a generic icon; all Glacierpane apps would be called
“glacierpane-host”. Packages (rpm …) bring their own `.desktop` file, which then has priority.
**Rejected:** GTK application id (Tauri `enableGtkAppId`) – registers the app uniquely on the D-Bus, a second
start of the same app would fail.

---

### D-029 · Context menus: the app names the entries, the host shows them
**Date:** 2026-12-08 · **Status:** valid
- The menu of the browser or web view (Back, Reload, Inspect …) never appears; it stays only in text fields
  (cut, copy, paste).
- Components with a context menu get the entries as data (`MenuEntry`: `id`, `label`, `icon`, `hint`,
  `disabled` or a divider) and report the choice (`onMenu`). First `GroupedList` (`itemMenu`, `groupMenu`);
  further components follow the same pattern.
- The host opens the menu on right click, context menu key and Shift+F10, selects the row in the process and
  handles it with the keyboard.
**Why:** A browser menu gives the web view away and offers nonsense. Entries as data instead of a component of
their own keep the protocol simple and let a Qt variant show a native menu (D-019: the host reports, the app
decides). The entries are fixed per list (entry or header row) – what does not fit for a row is decided by the
app when it is reported.
**Rejected:** building the menu only after asking the app (a round trip before every opening, a noticeable
delay).

### D-030 · Client audio and server audio: the host is everything that happens at the user's place
**Date:** 2026-12-11 · **Status:** valid
Sound can be heard in two places: at the user's place (**client audio**) or on the app's computer (**server
audio**, e.g. sound controlled remotely). On the desktop that is the same computer; in a web interface whose
app runs on a server it is not. Usually client audio is right: the user wants to see *and* hear.
- **The host is everything that happens at the user's place:** screen, input, dialogs – and sound. An app
  reaches the user only via the host; that is why client audio is a service of the host (`audio.*` in the
  protocol, capability `audio`). Boundary: domain logic (reading tags, formatting drives) stays in libraries
  that the app uses.
- **One library, two wrappers:** `libraries/audio` is one library (`Service`: decode, play, analyze) with the
  program `glacierpane-audio` (JSON lines). Server audio = the previous wrappers of the app, renamed
  (`glacierpane_serveraudio.ServerAudio`, `glacierpane-serveraudio`). Client audio = the host starts the same
  program and passes the commands on; in the SDK `ClientAudio` with **the same interface** as `ServerAudio`. A
  host variant may use a library program for this; the library still does not know the variant.
- The translation `audio.*` ↔ program is in the interface, the transport per environment is exchangeable
  (`AudioPipe`). For an interface that runs completely in the browser, the same library as WebAssembly in a
  worker is later to speak the same lines (sound output then via an AudioWorklet instead of cpal).
- For this the SDKs get requests whose reply is waited for, and `on_ready`/`onReady` (commands work only after
  connecting). The Python SDK reads in one thread for this and calls handlers in another.
**Why:** In a web interface (app on the server, interface in the browser) the user otherwise hears nothing;
and because the buffers are then created where the drawing happens, no copies go over the network for audio
charts. Server audio remains for sound that is deliberately to be heard elsewhere.
**Rejected:** client audio as a library of its own that the app addresses directly – the app can reach the
user's computer only via the host. Linking the library into the Tauri host – the development host (Node) could
not do that, and a crash in the sound would take the window down.

### D-031 · Web interfaces: `web` (app on the server) and `web-standalone` (everything in the browser)
**Date:** 2026-12-11 · **Status:** valid; first version for trying out; names: D-046
- **web:** app, libraries and buffers on the server; the browser shows only the interface. The basis is the
  development host (`GLACIERPANE_MODE=web`): buffers go over the network as copies, never themselves (see
  D-020).
- **web-standalone:** host and app in one page; today only TypeScript apps that need nothing but the SDK. The
  protocol stays JSON lines, only without a process.
- **The file dialog is an interface, not a place:** the app calls `dialog.open` as always and gets paths it
  can read. With web and web-standalone the host shows the dialog in the browser: uploading from the user's
  computer (web: to the server, web-standalone: into the browser, virtual paths) and with web the **places**
  the app names (`places` in `dialog.open`, default in `App(places=…)`). The user sees no more of the server;
  the hardware of the server stays hidden.
- **Limits are visible:** new capabilities `dialog.upload`, `dialog.places`; what is missing (`audio`,
  `buffers`, `files` with web-standalone) is missing in `hello`, and commands for it fail with `unsupported`.
  Apps ask `app.capabilities` or react to the error.
- **Libraries in the browser:** the same Rust library as WebAssembly (`libraries/wasm`, one module per page);
  the language wrapper chooses per environment (`TestSignal.start()`: Node → program, browser → module). In
  the browser buffers are in the memory of the buffer module that host and libraries of the page share
  (spec/buffer.md).
- **Reading files:** `readFolder`/`readFile` in the SDK read from the browser with web-standalone, otherwise
  from the file system – no protocol, only the same access per environment (like `connect` in
  `connection.ts`). Where it says “memory of the app”, with web that is the server, with web-standalone the
  user's computer.
- Still open: uploads with web are also a file on the server until the end of the session (the app reads them
  from there), saving as a download (`dialog.open` with `kind: "save"` works with web only into a place, with
  web-standalone not yet), Python with web-standalone (Pyodide), login and lost connections with web, several
  users.
**Why:** The same app should run as a desktop or web app without case distinctions in the domain code; where
that does not work, it learns about it.

### D-032 · Data blocks: bytes from the app's memory for the host; client audio in the browser
**Date:** 2026-12-11 · **Status:** valid; format in [`spec/datablocks.md`](../spec/datablocks.md)
An app that keeps files only in its memory (example “collection”) must still be able to play them at the
user's place. So far the host read only files whose path the app named.
- **Data block:** the app stores bytes (`create_blob`/`createBlob`), only the name goes through the protocol
  (`BlobName`, capability `blobs`). Desktop, web: a file in the folder of the data blocks in the buffer folder
  (on Linux `/dev/shm`, RAM); web-standalone: a list of the page. First write completely, then rename;
  unchangeable; the SDK cleans up at the end.
- `audio.open` takes `path` **or** `blob`.
- **Client audio in the browser** (web, web-standalone): the same audio library as WebAssembly in the library
  module of the page (`libraries/wasm`, with the buffers). Without threads and a sound device of its own it
  plays “in time” (`ClockService`): Web Audio schedules small pieces, and only what was heard goes to the
  analysis. Towards the outside the same lines as `glacierpane-audio`; the audio service of the host notices
  no difference. With web the browser fetches the bytes from the server part (only data blocks and files named
  by the app in `audio.open`), with web-standalone from the page.
- With web, buffers of client audio are in the browser, those of the app on the server; the host reads each
  name where it is.
**Why:** The user wants the folders completely virtual in the memory of the app; the sound should still be
heard at the user's place, in every environment with the same code.
**Rejected:** bytes as Base64 in the JSON (too expensive with several MB per song, and against “large data
never through the protocol”); remembering the path of the original file (no longer virtual; deleted or changed
files would be played); a binary format of its own in the stdio stream (every variant and every SDK would have
to read it – this storage uses what already exists for buffers); AudioWorklet with shared memory (needs
COOP/COEP; scheduled pieces are enough).

### D-033 · Target systems: one app code for all, TypeScript everywhere
**Date:** 2026-12-12 · **Status:** valid, partly implemented (Linux, Windows, web, Android); extends D-002
- **Targets:** Linux, web (D-031), Windows, Android; later macOS and iOS. Development still happens on Linux
  first.
- **Order:** first Windows and Android, Apple later.
- **TypeScript is the language with which an app reaches all target systems.** Other languages may support
  fewer systems. If an app starts on a system that does not support its language (e.g. Python on Android), it
  shows an understandable error.
- **What a system cannot do is missing there** (e.g. formatting USB sticks) and is reported as before via
  capabilities and `unsupported`.
- **Android, way of trying it out:** the page of web-standalone (host and app in one page, libraries as
  WebAssembly), packed as an app with Tauri 2. Whether that is good enough is shown by a trial with
  `collection.ts`; only afterwards the way is decided.
**Why:** Whoever wants an app for all systems needs a language they can rely on. Supporting all languages
everywhere would be much effort; Python would have to be embedded on Android.

### D-034 · Phone: a shell template of its own; details of the device only for special cases
**Date:** 2026-12-12 · **Status:** valid, not implemented yet
- **Normal case:** the app names only roles (level 2). A mobile shell template in the host arranges them for
  small screens, e.g. the menu as a drawer, panels as pages. The app code stays the same.
- **Special case:** the app can query the device: operating system, screen size, available inputs (touch,
  mouse, keyboard, motion sensor), and receive inputs such as shaking. That belongs in the protocol and in all
  SDKs; what a device does not have the host reports as not available. Names and form are defined when it is
  implemented.
- Normal apps should not need the details of the device. If many apps need the same query, something is
  missing in the host.
**Why:** The developer should not have to care about devices but have the freedom when they need it.

### D-035 · Apps can be installed and uninstalled normally everywhere
**Date:** 2026-12-12 · **Status:** valid, implemented for `rpm` and `msi`; supplements D-018, which packages
are built: D-036
- Packages can be built from apps, also for Linux. Starting without a package stays the fast way when
  developing.
- For every target system on which apps are installed Glacierpane offers a package format that is installed
  **and uninstalled** via the usual ways of the system. Linux: `rpm` (first, development is on Fedora) and
  `deb`; Windows: `msi`; Android: `apk`.
- `appimage` and `zip` remain additional offers: they are not installed and therefore do not meet this
  requirement on their own. On the web there is nothing to install.
**Why:** The end user should be able to treat a Glacierpane app like any other.

### D-036 · Packager: the developer chooses the package, the impossible is refused beforehand
**Date:** 2026-12-12 · **Status:** valid, partly implemented (language and computer are checked); supplements
D-018 and D-035
- **Nothing is built automatically.** The developer calls the packager when they want a package and names the
  format (e.g. `rpm`), also several. Without a format it builds nothing but shows which formats work for this
  app and the reason for the others.
- **The developer decides which systems they support**, one or several. An app does not have to run
  everywhere.
- **Check before building:** If it is certain that the app cannot run on the target system, the packager
  refuses and names the reason. If only a part of the app may be missing, it warns and builds. It checks four
  things:
  1. **Language:** does it support the target system? Otherwise refuse (e.g. Python app for iOS).
  2. **Libraries:** each names the systems on which it runs. If the target system is missing, only warn – the
     app is often useful without it too.
  3. **Detail of the app:** it may name what is indispensable for it (e.g. formatting USB sticks). If that
     does not exist on the target system, refuse.
  4. **Computer:** can the format be built here? Otherwise refuse and say where it works (e.g. `msi` on Linux;
     since D-039 there is `msi-mingw` there).
- “Does not work for this app” (1, 3) and “does not work on this computer” (4) are different messages.
- The packager is the bundle command of the SDK (D-018), not a tool of its own (changed by D-038: it can also
  be started directly).
**Why:** The developer should build only what they need and see an error when building instead of only at the
end user's place. The error at the start (D-033) remains as a second safeguard.

### D-037 · rpm: the package is named like the id of the app, every build replaces the previous one
**Date:** 2026-12-13 · **Status:** valid, implemented
- **Package name = id of the app**, installed to `/opt/<id>/`. No command in `/usr/bin`.
- **Release = build time (UTC).** Building and installing the same version several times works; the old one is
  replaced. An older version can be installed over it too with `dnf install ./file.rpm`.
- **The common part is a Rust program** (`packager/`) and writes the `rpm` itself; `rpmbuild` is not
  necessary.
- **Start file in the project file** (`"glacierpane": { "start": … }`).
- The host does not create its own hidden start entry (D-028) if the app is installed, and removes an old one.
  Otherwise the installed app would disappear from the program list.
**Why:** An app “Git” or “Notes” could otherwise replace a package of the distribution with the same name or
collide with its files.
**Rejected:** display name as package name (see above); `rpmbuild` (additional system package); packing
everything into a single program file (brings nothing for an installed package).

### D-038 · The packager is a program of its own per system; msi without administrator rights
**Date:** 2026-12-13 · **Status:** valid, supplemented by D-039 (kinds of building `windows` and `mingw`)
- **One program per system**, one source code, in `packager/bin/`. `packager/build.sh` (Linux, macOS) and
  `build.cmd` (Windows) build it if it is missing; `build.sh` also if the source code is newer.
- **Without arguments** it looks for projects and lets you choose project and package. Every folder whose
  project file names a start file is a project. The bundle command of the SDK stays; both use the same
  program.
- **Building on Windows:** `just windows <folder>` copies source code and exe to a drive that Windows can
  read. The packager offers to install missing tools (Node, pnpm, Rust, C++ Build Tools) with `winget`.
- **msi** is installed only for the logged-in user (`%LOCALAPPDATA%\Programs\<id>\`), without administrator
  rights. It first removes every other version of the app, also the same or a newer one.
- The packager writes the `msi` itself (Rust), without WiX.
- A small **launcher** (`packager/launcher/`) is the exe of the app on Windows: Node started directly would
  open a console window. If the app ends with an error, it shows it.
**Why:** On Windows a double click should be enough, without scripts and without agents.
**Rejected:** a build helper of its own with an interface (the packager is enough); `build.exe` instead of
`build.cmd` (would have to be built first itself); WiX (additional tool, cannot be checked on Linux).

### D-039 · Two kinds of building for Windows: `windows` and `mingw`, to be told apart by the name
**Date:** 2026-12-13 · **Status:** valid
- **`windows`:** built on Windows with the Microsoft compiler (recommended by Tauri). **`mingw`:** built on
  Linux with mingw-w64. Both are supposed to run on Windows 10 and 11.
- They are **separate build targets with names of their own**:

  | | `windows` | `mingw` |
  |---|---|---|
  | Format | `msi` | `msi-mingw` |
  | Package | `<name>-<version>.x64-windows.msi` | `<name>-<version>.x64-mingw.msi` |
  | Packager | `bin/windows-x86_64/packager_<version>_windows.exe` |
  `bin/mingw-x86_64/packager_<version>_mingw.exe` |

- Recognizable after the installation too: a field in `glacierpane/app.json` and the comment of the package
  (“Built with mingw on Linux”).
- Both packages of an app replace each other when installed; installing them side by side does not work.
- For `mingw` the SDK fetches Node for Windows from nodejs.org (with a checksum), and the package additionally
  contains `WebView2Loader.dll`.
**Why:** Building on Linux saves restarts and the tools on Windows. But Tauri only intends this as an
emergency solution; that is why the recommended way stays, and in case of an error it must be clear which kind
is running.

### D-040 · Packages for Python apps; libraries name their programs
**Date:** 2026-12-13 · **Status:** valid
- **Python comes along:** the package contains a standalone interpreter (python-build-standalone, fixed
  version and checksum in `sdks/python/glacierpane/package.py`) without the test, Tk and development parts. It
  runs isolated (`-I`), so it does not use a Python of the user.
- **What comes along is in the source code:** the bundle command reads the `import` lines and takes along
  modules of the app, SDK and libraries. Something missing is an error, except in `try … except ImportError`.
  It still refuses packages with compiled code (`.so`, `.pyd`).
- **Bytecode is delivered too**, and Python writes nothing into the program folder: otherwise every start
  would be slow or something would be left over when uninstalling.
- **Libraries name the programs they need:** Python `__glacierpane_programs__`, TypeScript `"glacierpane": {
  "programs": […] }` in `package.json`. In the bundle they are next to the host; SDK and wrappers find them
  via `GLACIERPANE_BUNDLE`, which the start of the app sets.
- Project file: `pyproject.toml` with `[tool.glacierpane] start = "app.py"`.
**Why:** The end user should have to install neither Python nor libraries.
**Rejected:** PyInstaller (additional dependency, cannot build for Windows on Linux); using the Python of the
system (usually not there on Windows).

### D-041 · Windows: WebView2 comes with the msi, tools in the project folder, formatting
**Date:** 2026-12-13 · **Status:** valid; checked with Wine and real WebView2, formatting there only with a
substitute DLL
- **WebView2:** both kinds of `msi` contain Microsoft's small setup (2 MB) and start it if WebView2 is missing
  (loads the rest from the internet). If that fails, the app is still installed and says at the start what is
  missing.
- **Tools:** when building on Windows the packager loads Node, pnpm, Python and Rust in fixed versions to
  `target/windows/tools` in the project folder, building happens in `target/windows/build`. Only the Microsoft
  C++ Build Tools are really installed (to C:). Replaces `winget` and `%LOCALAPPDATA%` from D-038.
- **Formatting** removable media with `FormatEx` (`fmifs.dll`), first without, then with a question for
  administrator rights.
**Why:** The end user should not have to install anything afterwards. When building, versions should be fixed
and everything should be in one place that can simply be deleted.
**Rejected:** `winget` (often old or missing on Windows 10); the complete WebView2 in the msi (over 150 MB);
`format.com` (asks for input, more likely needs administrator rights); a FAT32 formatter of our own for more
than 32 GB (much risk).

### D-042 · Drives: kind of medium, hard disks are protected from formatting
**Date:** 2026-12-13 · **Status:** valid
- `drives` reports `kind` per medium: `stick`, `card` or `disk`, the same on Linux and Windows. It now shows
  USB hard disks on Windows too.
- It formats a hard disk only if the app explicitly demands it (`allowDisk`). `canFormat` is `false` for them;
  apps that only look at that are safe by themselves. The music organizer does not demand it.
- In case of doubt a medium counts as a hard disk. The library never reports built-in drives, not even eMMC
  storage.
**Why:** USB hard disks often contain backups. The protection belongs in the library so that no app can forget
it.

### D-043 · One packager for all apps: it also finds apps next to the framework
**Date:** 2026-12-14 · **Status:** valid, supplements D-038; folder name: D-074
- The packager is in exactly one place: `glacierpane/packager/bin/<system>/`. It is never copied into the
  folder of an app.
- Started there, it finds the projects inside the Glacierpane folder **and** in the folder that contains it,
  there up to one level deeper (`dev/my-app`, `dev/group/my-app`). Apps in other places are named with their
  path.
- If a name exists several times, it demands the path instead of picking one.
- A TypeScript app outside the Glacierpane folder names the SDK with `"glacierpane":
  "link:../glacierpane/sdks/typescript"` until it is published (D-018). The packager installs its
  dependencies. Python needs nothing.
**Why:** With many apps there should be only one packager, without a list to maintain.
**Rejected:** a settings file with app folders (has to be maintained, different paths per system).

### D-044 · Android: trial with web-standalone in Tauri passed, `just android`
**Date:** 2026-12-14 · **Status:** trial from D-033 done; whether the way becomes final is decided by the
project owner
- **Way:** the page of web-standalone (host, app, libraries as WebAssembly), built and packed as an `apk` with
  Tauri 2. The shell is `variants/web/src-android/`, separate from the desktop host `src-tauri/`; it has
  commands of its own only for files (D-045). `dev/android.mjs` copies it per app to
  `target/<user>/android/<app-id>/` and enters id, name and icon.
- **Result in the emulator (Android 16, x86_64):** all five examples run with unchanged code, also buffers,
  sound, on-screen keyboard and rotating.
- **What is missing before an app looks good and works well with it:**
  - ~~Arrangement for narrow screens~~, ~~choosing folders~~, ~~saving files and storing data of the app~~,
    ~~two fingers~~, ~~`quit`~~, ~~sound in the background~~: done (D-045, D-047).
  - The shell template for phones (D-034) still does not exist.
  - Not checked: a real phone.
- `apk` is not yet a format of the packager: it is a debug build, signed only for development and not meant to
  be passed on.
**Why:** First see whether it is good enough, then decide (D-033).

### D-045 · An Android app behaves like a desktop app, not like a web page
**Date:** 2026-12-14 · **Status:** valid, implemented for files; supplements D-033 and D-044
- **Android is an environment of its own** (`android` in `window.ts`), even if host and app technically run in
  one page as with web-standalone. `hello` says `platform: "android"` instead of `browser`; the capability
  `dialog.upload` does not exist there.
- **Files as on the desktop:** `dialog.open` immediately opens the picker of the system, also for folders. The
  file is read where it is; nothing is uploaded or copied.
- **The app gets paths** (`/storage/emulated/0/Download/Song.mp3`), not Android's `content://` addresses. The
  host permanently remembers which address belongs to which path: a saved path works after a restart too.
  Files without a path (cloud storage) are named `/documents/<id>/<name>`.
- **Only what the user has chosen can be read** (file or folder); Android does not allow more without the app
  asking for further rights. Android does not allow all of “Download” to be chosen as a folder, but subfolders
  are fine.
- **Changed by D-047:** At first sound still ran as WebAssembly in the page, the whole file came into memory
  for it, and `kind: "save"` reported `unsupported`.
**Why:** The user has installed an app. They should not notice that a page runs inside it.

### D-047 · Phone: using, listening and storing as in other apps
**Date:** 2026-12-15 · **Status:** valid; supplements D-034 (level 0, not the shell template) and D-045
- **Narrow windows** (up to 600 px, so also browsers on the phone): nothing runs over the edge. The host
  decides for every `Row` by its content (`arrangement.ts`): bars of buttons and texts wrap, tabs of a title
  bar get a row of their own, areas side by side (cards, tables, charts) stand below each other and scroll.
  Wide windows show exactly what the app says.
- **Fingers** (`pointer: coarse`): larger controls and font from the theme, without the app doing anything.
- **Two fingers on a `Trend`:** the host reports the gesture `pinch` with both fingers; `TrendView` computes x
  and y **separately** from how far the fingers move apart in this direction (not by position like the mouse
  wheel). What may not be zoomed stays in place. Small movements (below 12 px) do not count, so that a
  horizontal gesture does not accidentally drag y along. The same computation in both SDKs, checked in
  `trend-view.json`.
- **Back gesture:** first the host closes an open menu or dialog, then it asks the app (`window.back`,
  `onBack`/`on_back`, e.g. to the previous page), otherwise the app goes into the background. `quit` really
  ends it.
- **Sound on Android is native:** the same audio library, but in the app instead of as WebAssembly. It keeps
  running in the background and with the screen off, with notification, lock screen, headphone keys, pause on
  calls and when the headphones are unplugged. What is shown there the app says with `title`/`subtitle` in
  `audio.open`. If the output device is lost, the library continues on the new one (all systems). Android from
  8.0 (AAudio).
- **Saving:** `dialog.open` with `kind: "save"` (new: `fileName`) and `writeFile`/`write_file` in the SDK.
  Android: dialog of the system; web-standalone: download.
- **Data of the app:** `app.load(name)`/`app.save(name, value)`, one JSON value per name that survives
  restarts: desktop and `web` in the system's folder for app data (`$GLACIERPANE_DATA` for testing),
  web-standalone in the storage of the browser, Android in the storage of the app. That is SDK, not protocol:
  it happens where the app runs.
**Why:** The project owner wants the feel of a desktop app on the phone, not that of a web page (2026-12-15);
what other apps can do there a Glacierpane app should be able to do too.
**Open:** previous/next in the media controls (needs an event to the app), an image for the song.

### D-046 · Names: `web` and `web-standalone` instead of M1 and M2
**Date:** 2026-12-14 · **Status:** valid; only changes the names from D-031
- **`web`** (formerly M1): a classic client-server web app. The app runs on the server, the browser shows the
  interface. Start with `--web`.
- **`web-standalone`** (formerly M2): everything runs in the browser, also the app. Start with
  `--web-standalone`.
- The old names no longer exist anywhere, not even as arguments; they are only here.
- Not to be confused: the host variant `variants/web` is named so because of its technology; it also draws the
  desktop window.
**Why:** The names should say what is meant.

### D-048 · Syncing via cloud storage: one version, conditional writing, the app merges
**Date:** 2026-12-16 · **Status:** valid; wish of the project owner, first version with Dropbox; where the state is and what happens with missing files: replaced by D-082
Files are to be used on several devices that also change them offline; the sync comes later and must not lose
anything. The solution should suit many projects (e.g. a password app with kdbx files).
- **Two libraries:** `cloudstorage` is only transport: one interface (`Provider`: read, list, write and delete
  conditionally, checksum), today Dropbox, later more. `foldersync` is the procedure and uses `cloudstorage`;
  other remotes (e.g. a second device in the network) later implement the same interface `Peer`.
- **Procedure:** per file there is **one** version there; writing happens only if it still has the known
  revision (Dropbox: `mode: update`). Every device remembers the **base** per file (last common version). So
  it is clear who changed what; only if both have changed is there a merge – **three-way** (base, local,
  remote).
- **The app merges** (domain logic: only it knows the format). The library asks it with the message `merge`
  and waits for `merge.result` – the first library that asks the app back during a request. If the app cannot,
  the local version is kept as a conflict copy. Deleting against changing: the change wins.
- **Library, not host:** sync and network happen on the app's computer (test question from AGENTS.md). The
  login needs no secret of the app (OAuth with PKCE): the user opens an address and copies a code into the
  app.
- **kdbx needs no extension:** the file stays as it is (KeePassXC, Keepass2Android still read it); with the
  base an app can even merge entries per field.
- For testing without an account there is a mock Dropbox (`glacierpane-dropbox-mock`).
**Why:** A sync client of the provider overwrites or creates conflict copies that nobody merges; KeePass
merges without a base (whole entries, by the clocks of the devices). Conditional writing prevents losses, the
base makes the merge precise.
**Rejected:**
- Uploading only changes (a log per device) that a server or a device works in – unnecessarily complicated for
  single files; a server would have to be able to read encrypted data.
- A kdbx extension with versions per field – the base does the same without changing the format.
- Syncing in the host – does not happen at the user's place but where the app has its data.
**Open:** web-standalone and ~~Android~~ (Android: `cloudstorage` runs in the app, D-053; `foldersync` not
yet), ~~a host function “open an address in the browser” for the login~~ (done, D-049), further providers
(WebDAV, Google Drive, OneDrive), the remote “device in the network” (e.g. via Meshnet, with a button),
storing the access encrypted, files over 150 MB, a lock against two simultaneous syncs of the same folder,
noticing changes there (Dropbox `longpoll`).

### D-049 · Opening an address in the browser (`url.open`); login with a redirect to localhost
**Decision:** New request app → host `url.open {id, url}` (only http/https, capability `url.open`, reply `{}`
or error `blocked`/`invalid`/`unsupported`). The host opens the address where the user is: desktop via the
system (`xdg-open`, `open`, `rundll32`), Android via the native part (intent), in the browser as a new tab
(`window.open`; if the pop-up blocker prevents that, it answers `blocked`, and the app shows the address
itself). The SDKs pass on `platform` from the `hello` of the host (`app.platform`). For Dropbox
`libraries/cloudstorage` logs in with a redirect (`login.start` with `redirect`, then `login.wait`): after the
consent Dropbox sends the browser to `http://localhost:<port>/dropbox`, where the library listens briefly
(only 127.0.0.1/::1, only with the matching `state`, at most 10 minutes; if the browser comes later,
`login.finish` also takes the whole address it was sent to). For this `http://localhost:53682/dropbox` is
entered once in the app console; for localhost Dropbox accepts any port (checked), the library takes a free
one – so an occupied port is no problem.
**Reason:** Typing the code is laborious; a redirect to your own computer is the usual way for programs on the
computer (RFC 8252) and needs no server of its own. The host opens the browser, not the app: the app possibly
runs on another computer (web), and what happens at the user's place is the host's business (D-030). A
redirect to a real domain would need a server that passes the code on to the app.
**Limits:** The redirect reaches the library only if the browser runs on the app's computer. So apps use it
only with `platform` linux/windows/macos and otherwise (and always as a fallback) offer the way with the code.
For web and Android later a redirect to the page of the app or an app link (the same Dropbox app, a further
address under “Redirect URIs”).
**Rejected:**
- Starting the browser from the app or library – with web that would open it on the server.
- A fixed port with alternative ports – unnecessary, as Dropbox accepts any port for localhost.

### D-050 · Editing and comparing texts: `TextField` with several lines, `TextCompare`
**Decision:** Two building blocks in level 0. `TextField` gets `multiline` (text for editing). New component
`TextCompare {left, right, base?, leftTitle?, rightTitle?}`: two versions side by side, compared line by line;
with `base` a three-way comparison that shows who has changed and where both have changed differently. The
host computes the comparison; merging stays the business of the app (it depends on the format). Tokens
`compare-left`, `compare-right`, `compare-conflict`. Plus `GroupedList.groupImages` (false: groups without an
image, e.g. folders with files).
**Reason:** A comparison looks the same in every app and has to scroll, align and color – that is work at the
user's place (host), not domain logic. Put together from labels it would be slow and different in every app.
The app “Notes” shows it on a conflict when saving (base = opened version, on the left your own, on the right
the one in Dropbox).
**Open:** highlighting words within a line, drawing large files virtualized, choice per section (“take over
left”) as an event, several windows per app (Notes opens files as tabs in the same window for now; “several
windows” remains an open question).

### D-051 · Secrets at the user's place: `secret.*` with confirmation; password field `TextField.secret`
**Date:** 2026-12-18 · **Status:** valid; implemented for Android, other environments report `unsupported`
An app wants to store a secret (e.g. the master password of a password file) so that it only comes out again
after a fingerprint or face – like other apps on the phone.
- **Host, not app or library:** fingerprint and secure storage are at the user's place (test question from
  AGENTS.md: if the app ran on a server, it would have to happen where the finger is).
- **Protocol:** `secret.check` (can the device do it, is something set up?), `secret.store {name, value,
  prompt}`, `secret.load {name, prompt}` → `{value}`, `secret.delete {name}`; capability `secret`. Errors
  `cancelled`, `unavailable`, `not_found`, `invalidated`. The app only names the texts of the dialog
  (`prompt`).
- **Android:** per secret an AES-256-GCM key in the Android Keystore, usable only after strong biometrics
  (BiometricPrompt with CryptoObject), invalid as soon as a fingerprint is added
  (`setInvalidatedByBiometricEnrollment`); only the ciphertext is stored, in the private data of the app.
  KeePassDX and Keepass2Android do it this way.
- **Password field:** `TextField {secret, revealed}` – hidden, characters of equal width, without spell
  checking, not remembered by browser and system. The eye is a button of the app (D-019: the host shows, the
  app decides).
**Why:** Without the help of the system a password cannot be remembered safely on the device; every app would
do it differently (and usually worse).
**Rejected:** the secret in `app.save` (plain text in the app data); biometrics only as yes/no without a key
(`tauri-plugin-biometric` – the password would still be readable next to it).
**Open:** Windows Hello, macOS Keychain with Touch ID, Secret Service on Linux; device lock (PIN) as a
substitute if no fingerprint is set up.

### D-052 · Autofill: login data for other apps via the host (`autofill.*`)
**Date:** 2026-12-18 · **Status:** valid; implemented for Android (supplemented by D-079)
A password app should – like Keepass2Android – be able to fill user name and password into other apps and into
the browser when the user taps a login field.
- **Host:** the autofill of the system talks to a service of the installed app (Android: `AutofillService`).
  The service (`src-android/Autofill.kt`) finds the user name and password fields, offers “<App> …” in the
  list and in the bar of the keyboard and brings the app to the front when tapped.
- **Protocol:** host → app `autofill.request {request, target: {app, domain}, fields}`; app → host
  `autofill.fill {request, username, password}` or `autofill.cancel`; plus `autofill.status` and
  `autofill.enable` (question of the system whether this app may be the service). Capability `autofill`.
  `target.appName` (added 2026-12-19, optional): display name of the app, so that an app can name new entries
  sensibly (“My Bank” instead of `com.example.bank`). Only for showing; the assignment is via `app`. Android
  reads it from the `PackageManager` (manifest: `<queries>` for apps with a start icon).
- **The app decides** which entry fits and remembers assignments in its data (KeeOtter:
  `androidapp://<package>` or the address of the page in the URL or `KP2A_URL_n`, like Keepass2Android). The
  system reports `target`, not the asking app – that is what ensures that a foreign app gets no login data of
  another.
- **Detail of the app `autofill: true`** (in `App(…)` or the project file): only then is the service in the
  package; other apps do not appear in the list of autofill services.
**Why:** What happens at the user's place (keyboard, other apps) is host; which data fits is app.
**Rejected:** a keyboard of our own (IME) as formerly in Keepass2Android – autofill is the way of the system
and needs no change of keyboard; giving entries to the service in advance – passwords would then be outside
the unlocked app.
**Added 2026-12-19 – entries without a detour via the app:** As with Keepass2Android matching entries are
right in the list and the bar of the keyboard; tapping fills in without opening the app. For this the host
asks silently (`autofill.query`), the app names entries (`autofill.offer`, only names and user names) and gets
the choice as `autofill.request {entry}`. Passwords still leave the app only after the user's choice – so the
“Rejected” above (entries in advance) still holds. Locked, the app names nothing; if it is locked between
offer and choice, the host brings it to the front after a short time. An event of its own instead of a kind in
`autofill.request`: apps with an older SDK do not know it, do not answer, and the host only offers the app as
before.
**Open:** saving new login data from other apps (`onSaveRequest`). Desktop: see D-057.

### D-053 · Programs of libraries on Android: in the process of the app
**Date:** 2026-12-18 · **Status:** valid, supplements D-033 and D-048 (“Open: Android”)
On Android no processes of their own run; but libraries such as `cloudstorage` need the network and Rust.
Instead of WebAssembly with `fetch` (D-048) the same library runs **natively in the app**, as the sound
already does (D-047):
- The library offers its command loop without a process (`cloudstorage::program::operate`); the program uses
  the same function with stdin/stdout.
- The Android app starts it as a thread (`src-android/src/programs.rs`); the page exchanges the same JSON
  lines (`__glacierpaneBrowserHost.startProgram`, `android-programs.ts`).
- The TypeScript wrapper of the library takes this way if the page offers it, otherwise the child process. The
  app notices no difference.
- Today only `glacierpane-cloudstorage`. `foldersync` still needs a folder with a path there; KeeOtter syncs a
  single file directly with `cloudstorage` (write conditionally, merge – the procedure from D-048).
**Why:** No second way for the network (fetch, CORS, login) next to the proven one; the library brings the TLS
roots itself.
**Rejected:** library as WebAssembly with `fetch` – Dropbox contents and login would need CORS and a second
implementation of the HTTP part.

### D-054 · Clipboard via the host (`clipboard.write`)
**Date:** 2026-12-19 · **Status:** valid; implemented for desktop, Android and browser
A password app should copy user name and password with one click or Ctrl+B/Ctrl+C.
- **Host:** the clipboard belongs to the user (test question: if the app ran on a server, it would have to
  happen in the browser) → `clipboard.write {text, sensitive?, clearAfter?}`, capability `clipboard`. Desktop:
  `arboard` in the Tauri host (Linux X11 and Wayland, Windows, macOS); Android: `ClipboardManager`; browser:
  `navigator.clipboard`.
- **`sensitive`:** the host asks the system not to take the text into the history or not to show it: Windows
  “not in history/cloud”, Linux `x-kde-passwordManagerHint`, macOS `org.nspasteboard.ConcealedType`, Android
  13+ `EXTRA_IS_SENSITIVE` (preview hidden).
- **`clearAfter`:** the host clears after this many seconds – only if the same text is still in it, so that
  something copied later is not lost. Where it may not read that (browser without permission, Android in the
  background) the text stays.
- **Shortcuts:** in a text field Ctrl+C belongs to the field – unless nothing is selected; the field would
  then do nothing, and the command of the app gets it (e.g. copy the password while the search field has the
  focus).
**Why:** Copying is the same in every app and happens at the user's place; clearing has to run in the host
because only it sees what is in the clipboard right now.
**Rejected:** copying only in the interface via the browser API – in the WebView that needs a fresh gesture of
the user (the detour via the app can use it up) and cannot exclude passwords from the history.
`clipboard.read` – so far no app needs it.


### D-055 · Icon in the notification area (`tray.set`) and hiding the window (`window.hide`)
**Date:** 2026-12-19 · **Status:** valid; implemented for desktop (Linux, Windows; macOS unchecked)
A password app should not quit when closed but go to the tray and stay unlocked; a left click on the icon
opens it, a right click shows a menu (“Lock”, “Quit”).
- **Host:** icon, menu and clicks are at the user's place and the same in every app. A left click shows the
  window (the host does that itself without asking the app), the choice in the menu goes to the app as
  `tray.select {id}`. `window.hide` hides the window only if the icon is visible – otherwise the host
  minimizes, so that the app never becomes unreachable.
- **Protocol:** `tray.set {visible, tooltip?, menu?: MenuEntry[]}` (reply `{}` or `unsupported`), event
  `tray.select`, `window.hide`; capability `tray`. The icon is that of the app (`window.configure` `icon`) –
  no image of its own in the protocol.
- **Linux:** StatusNotifierItem directly (`ksni`), not the tray of Tauri: that uses libappindicator there and
  reports no left click (every click opens the menu). GNOME shows icons only with the extension
  “AppIndicator”; without it `tray.set` fails, and the app behaves as without a tray (KeeOtter: closing
  quits).
- **Windows/macOS:** the tray of Tauri (feature `tray-icon`), menu only on right click.
- **The app decides** whether closing goes to the tray (`window.closing` → `allow: false` and `window.hide`)
  and what the entries do.
**Why:** Test question from AGENTS.md – the icon appears at the user's place, so host; only the app knows what
“Lock” means.
**Rejected:** menu via commands (`commands.register`) – commands have shortcuts and state that the tray does
not need; `MenuEntry` already exists for context menus (D-029).
**Open:** Android (there is no tray; a permanent notification would be the counterpart), browser (not possible
– `tray` is missing in the capabilities).


### D-056 · Only one instance of an app (`--single-instance`)
**Date:** 2026-12-19 · **Status:** valid; implemented for desktop (Linux, Windows)
If the user starts an app once more while it is running (e.g. in the tray, D-055), the running window should
appear instead of a second one.
- **Host:** starting happens at the user's place and is the same in every app. The first instance listens on
  127.0.0.1 (free port) and stores port and a random secret in `glacierpane-<app-id>.instance`
  (`$XDG_RUNTIME_DIR`, otherwise the temporary folder; readable only for the user). A second one reports there
  with the secret and ends before a window is created; the first one shows its window. If nobody answers
  (outdated file), the new one becomes the first.
- **SDK:** detail `singleInstance`/`single_instance` in `App(…)`; the SDK then starts the host with
  `--single-instance` (next to `--app-id`, D-028). If the host ends right away, `run()` returns.
- **Not in the protocol:** the decision is made before app and host exchange messages.
**Why:** Whether an app may have several windows is a property of the app (an editor yes, a password app no) –
so a detail of the app; how to find the running one is the same for all – host.
**Rejected:** `tauri-plugin-single-instance` – it distinguishes by the id of the host, not of the app; all
Glacierpane apps would be one instance. Unix socket/named pipe – two ways instead of one.
**Open:** ~~passing arguments of the second start (e.g. a file) on to the first~~ (files: D-060); Android does
not need it (there is only one anyway).


### D-057 · Autofill in the browser of the desktop: extension and bridge (`--autofill`)
**Date:** 2026-12-19 · **Status:** valid, supplemented by D-077 (one extension per app instead of one for all) and D-079;
implemented for Linux and Windows, Firefox and Chrome browsers
As with KeePassXC and LastPass, login pages in the browser should offer the entries of the running app.
- **Host** (everything at the user's place, the same for every app):
  - Extension `variants/web/browser/` (one source, a manifest per browser): finds login fields, shows the
    suggestions below the field when it is clicked, fills in the values and colors the fields green until the
    user types themselves.
  - Bridge `glacierpane-browser` (native messaging): the browser starts it for the extension; per message it
    connects to the running app.
  - The host of an app with `--autofill` listens on 127.0.0.1, stores port and secret in
    `glacierpane-autofill/<app-id>` (readable only for the user) and registers the bridge with Firefox and the
    Chrome browsers (manifest, on Windows also registry) – like the `.desktop` file (D-028).
- **Protocol:** nothing new. The browser asks the same questions as Android (`autofill.query` →
  `autofill.offer`, `autofill.request {entry?}` → `autofill.fill`); `target` is `{domain}`, namely the address
  the *browser* reports for the page (`sender.url`), not the script in the page. Capability `autofill` on the
  desktop only with `--autofill`. `autofill.status`: `enabled` as soon as the extension has started the bridge
  once; `autofill.enable` → `unsupported` (it can only be installed in the browser).
- **SDK:** the detail `autofill: true` starts the host with `--autofill` (like `--single-instance`, D-056).
- **For the user:** suggestions only as long as the app runs and is unlocked; “<App> …” brings the window to
  the front (if it was in the tray, it goes back there after the choice); a chosen entry is filled in without
  a window, locked the window appears after 1.5 s.
**Why:** On Linux there is no autofill of the system; the extension is the way that browsers offer. The
browser allows the bridge only for the registered extension (`allowed_extensions`, `allowed_origins`); the
secret keeps other users away. Programs of the same user could read it – as with KeePassXC, your own user
counts as trustworthy.
**Rejected:** the extension talks directly to a local HTTP port (formerly KeePassHttp) – every website could
address it; a bridge of its own per app – one for all, it finds the running apps.
**Open:** signing for Firefox (addons.mozilla.org, otherwise only as a temporary add-on) and the Chrome Web
Store; Firefox as Flatpak/Snap (there it may not start programs outside); macOS; saving new login data from
the browser; programs outside the browser (auto-type).


### D-058 · Choice of cloud storage, login and app ids belong to the library
**Date:** 2026-12-31 · **Status:** valid; wish of the project owner, supplements D-048; the point “Ids” is replaced by D-080
So far every app had its own login at Dropbox together with the app key. If a provider is added, all apps
should offer it without a change.
- **Place: `libraries/cloudstorage`**, not the host: access to the network happens where the app runs (D-048).
  The program knows the providers with name and id (`PROVIDER` in `src/lib.rs`) and names them on request
  (`providers`).
- **Building block `account`** in every language (`CloudAccount`): choice of the provider, login (browser with
  redirect or code, D-049), remembering the access under `app.save("cloud")`, a finished card for the settings
  (`card()`), afterwards `storage`. It only uses what the SDK offers every app.
- **Ids:** one per provider for all apps (for Dropbox the previous one of KeeOtter; that is why this name
  appears there when consenting). An app can state its own (`appKeys`, example Notes); only with that does it
  get a folder of its own that other apps cannot reach – recommended for real apps. The app key is not a
  secret (PKCE).
- **Login per app and device:** apps do not share the access. What an app remembered itself before is taken
  over (`previous`).
**Rejected:** login in the host – the app could run on a server; a shared access for all apps – every
installed app would then have access to all files.
**Open:** providers without a login in the browser (WebDAV: address, user, password) will need a form in
`account`; storing the access encrypted (as D-048).


### D-059 · Barcodes and images: `Barcode` and `Image`
**Date:** 2026-12-31 · **Status:** valid; implemented for all environments, brightness only Android
An app for tickets has to show codes that a scanner recognizes, plus logos from the card.
- **`Barcode {format, value, encoding?, text?, bright?}`:** the host draws, the app only names format and
  value. Always dark on light (tokens `barcode-foreground`, `barcode-background`, the same in every theme) and
  with the quiet zone of the format. `encoding: "latin1"`: one byte per character – railway tickets and
  boarding passes contain binary data. If the value does not fit the format, the host shows it as text.
- **`bright`:** the screen is bright and on as long as the code is visible (capability `display.bright`). It
  is on the component instead of being a command of its own so that it never stays on when the view changes.
- **`Image {path | blob, old?, fit?, bright?}`:** image from a file or from a data block (D-032); the desktop
  gives out only data blocks that really are images.
- Variant web: `bwip-js` (MIT), loaded only when a code is visible. Tests read every code back with an
  independent reader (zxing-cpp).
**Rejected:** the app draws the code as an image – every app and language would need a library of its own, and
quiet zone, sharpness and brightness would have to be solved anew every time.


### D-060 · Opening files with an app (`files.open`, detail `fileTypes`)
**Date:** 2026-12-31 · **Status:** valid; implemented for Linux, Windows and Android
Double click, “Open with” and sharing should give a file to the matching app, also to a running one.
- **App:** names its file types (`fileTypes`/`file_types`: name, extensions, MIME types) and gets the paths
  via `onOpenFiles`/`on_open_files`. Reading as after the file dialog (`readFile`).
- **Protocol:** event `files.open {paths}` after `hello`; capability `files.open`.
- **Desktop:** the system starts the app with the paths as arguments. The SDK gives matching, existing files
  to the host as `--open=<absolute path>`; the host reports them back or, with `singleInstance`, hands them to
  the running instance (D-056). So there is only one way for the app.
- **Android:** filters for “Open” and “Share” in the manifest. Only `content://` addresses of other apps
  count; the access is often valid only as long as the app runs – it should take the file over right away.
  When sharing, the app also accepts unknown files and archives because many apps do not know the type; when
  opening, only if the address ends with an extension of the app.
- **Packages:** rpm with `MimeType` in the start entry and file types for shared-mime-info; msi registers the
  extensions for the user without overwriting a deliberate choice.
- **`rank: "alternate"`** on a file type: the app can open it but never wants to be the default program (PDF
  in a card app). Linux: at the end of `MimeType`, no file type of its own; Windows: only under “Open with”;
  Android: only when sharing, not when opening.
**Open:** macOS; ~~dragging files onto the window~~ (D-063); web and web-standalone (browsers pass no files
on).


### D-061 · `ZoomView` and clickable `Card`
**Date:** 2026-12-31 · **Status:** valid; implemented in web (all environments)
A code should fill the window and be enlarged and shrunk because some scanners recognize small codes better;
images and later PDF pages need the same.
- **`ZoomView {zoom?, min?, max?, onZoom?, onClick?}`** with any content: the host handles two fingers, mouse
  wheel, keys and buttons; the point under the finger stays in place. The app learns the zoom in order to
  remember it. The buttons have a strip of their own and never cover anything. `max: "fit"`: at most so large
  that the content is completely visible – a cut-off code cannot be read.
- **`onClick`** only without dragging; Enter and Escape do the same. Full screen is not a function of its own:
  the app then draws only the `ZoomView`.
- **`Card {onClick?}`:** the whole card can be clicked; buttons in it have priority.
- `zoom: "fit"`: starts so that the content is just completely visible (PDF pages).
**Rejected:** zoom only on `Barcode` – images would need it once more; `onClick` on every container – unclear
who gets the click with nested ones.


### D-062 · Library `pdf`: draw pages, read text, find codes
**Date:** 2026-12-31 · **Status:** valid; implemented for Linux, Windows and Android (browser open)
Many cards only exist as a PDF. An app must be able to show the code from it like any other and suggest title
and time.
- **Library `glacierpane-pdf`** (Rust, `libraries/pdf`), wrappers for TypeScript and Python: `open`, `text`
  (lines with position and font size), `codes` (format, value and encoding exactly as `Barcode` takes them),
  `render` (PNG for `Image`).
- **Not in the host:** reading happens where the file is – at the app. Drawing uses existing building blocks
  (`Image` in `ZoomView`).
- **Domain logic stays in the app:** which code is the card, what the title is, which date counts.
- **Technology:** `hayro` (PDF, pure Rust) and `rxing` (codes, pure Rust): no C, no system PDF, the same
  result on every system. Codes are read cut out one by one because the readers expect them large and
  centered.
- PDF files are foreign data: a process of its own (Android: thread), errors only cost the request, limits for
  size and resolution.
**Rejected:** PDFium/poppler – large C++ libraries to be built separately per system; pdf.js in the host – the
app would not get at text and codes; text recognition for scans – very large for little use (title and date
are typed).
**Open:** browser (web-standalone); passwords; form fields and annotations.


### D-063 · Dragging files into the window (`--drop`)
**Date:** 2026-12-31 · **Status:** valid; implemented for the desktop (Linux, Windows)
The app should open files dragged from file manager, mail or browser as with “Open with” (D-060).
- **No new event:** they come as `files.open`; an app with `fileTypes` and `onOpenFiles` can do it without a
  change.
- **SDK:** starts the host with `--drop` if the app names file types (like `--browser-…`, D-057). Without them
  the window accepts nothing.
- **Host:** passes on all files, not only those with a matching extension: the user has deliberately chosen
  this app, and browsers rename files. If one does not fit, the app says so – better than nothing happening.
  Folders and dragged text do not count.
- **Display:** a frame over the whole window, without text (the host does not know the language of the app).
**Rejected:** dragging onto single components (`onDrop`) – no app needs it yet, remains possible in addition.
**Open:** web and web-standalone (the browser gives contents instead of paths); macOS unchecked.


### D-064 · Return from the browser into the app (`urlSchemes`, `url.opened`)
**Date:** 2026-12-31 · **Status:** valid; implemented for Android
On Android the user had to copy a code from the browser when logging in (D-049, D-058).
- **App:** names schemes of its own (`urlSchemes`/`url_schemes`, e.g. `db-<app key>`); the Android package
  registers them. If the browser opens such an address, Android brings the app to the front.
- **Protocol:** event `url.opened {url}` after `hello`; capability `url.opened`. SDK:
  `onOpenUrl`/`on_open_url`, several receivers, because libraries (cloud account) and app can each have their
  own addresses.
- **Cloud storage:** `login.start {redirect: "app"}` returns `{url, redirectUri}`; for Dropbox `db-<app
  key>://2/token`, the form that the phone SDKs of Dropbox use too. The whole address goes to `login.finish`.
- **Account (`CloudAccount`):** uses the return by itself if host and app can do it; otherwise localhost
  (desktop) or the code. “Use a code instead” remains as a way out.
- **Security:** any app can send such addresses or register the same scheme. So only an answer with the
  `state` of the running login counts, and an intercepted code is useless without the PKCE key.
**Rejected:** localhost on Android too – Android pauses apps in the background, and the browser would stay in
front; app links (https) – need a domain of their own.
**Open:** if Android ends the app during the login, one has to start again (the app says so); web; desktop
(does not need it).

---

## Open questions
- Whether settings and data of the app stay or are deleted when uninstalling (D-035).
- Which shell templates exist at the start (suggestion: “Office” with menu bar + ribbon, “Compact” with the
  menu in the title bar + one-row toolbar).
- Whether a window may mix levels beyond replacing roles (e.g. shell at the top, a status bar of your own
  positioned freely).
- Format of the specification (D-014): a YAML description of its own or an alternative.
- Signing (today packages are unsigned; `dnf` installs local files anyway) and automatic updates of
  distributed apps (see `DISTRIBUTION.md`).
- Keyboard use for chart objects (choosing and moving points with the arrow keys).
- Versioning rule of the protocol (suggestion: SemVer; the host supports the current and the previous minor
  version).
- Several windows per app and floating panels – when and how in the protocol.
- How host plugins (your own components) are distributed and loaded.

### D-065 · Finished building blocks: title bar, panel, password field with an eye, question
**Date:** 2027-01-01 · **Status:** valid (supplements D-051)
**Occasion:** Every app built title bar, question, password field with an eye and panel with a header itself.
Building an app should be as easy as possible, also outside this repository.
**Decision:** All four belong in the host, for they happen at the user's place and are the same in every app:
`TitleBar`, `Panel`, `TextField.revealable` and `dialog.confirm`.
- **Question as a request, not as a component:** the app asks and gets yes or no instead of keeping “question
  open” in its state. TypeScript waits with `await app.confirm(…)`, Python names `on_confirm` (as for
  `open_dialog`).
- **Closing waits for the answer:** otherwise the host would close the window after 3 seconds while “Unsaved –
  quit?” is still open, and the changes would be gone.
- **The eye belongs to the host:** so far (D-051) the app placed it and toggled `revealed`. That still works
  if the app wants to control it itself.
- **Buttons in the panel as the child `PanelActions`:** so elements are children everywhere; there is never a
  tree in the props.
- New texts of the host are in `variants/web/src/texts.ts` so that they can be translated later.
**Added:** field “Choose file” and settings page (D-067).

### D-066 · The framework is called Glacierpane (replaces D-009)
**Date:** 2027-01-01 · **Status:** valid, implemented
**Occasion:** The framework is to be published; its previous working title is taken by others on npm, PyPI and
crates.io.
**Decision:** Name **Glacierpane**, domain `glacierpane.eu`, ids of the framework `eu.glacierpane.…`. It was
renamed together with the translation into English, before files came into the new, public repository.

### D-067 · Choosing a file, settings page, “work is running” and errors as finished parts
**Date:** 2027-01-01 · **Status:** valid (supplements D-027, D-065)
**Occasion:** Notes, KeeOtter and KeeOtter Merge each had their own versions of: path with a button, settings
page, “first show that something is running, then work, catch errors”.
**Decision:**
- **Host:** `FileField` (opens the dialog itself; the app only hears the choice), `Status` (bar with text,
  below it the error with ✕), `SettingsPage` and `SettingsSection` (a card on the page, without a border in a
  dialog).
- **SDK:** `Work` runs work in the background, keeps text, progress and errors and redraws; `Status(work)`
  shows it. That is default behavior like `UndoStack` (D-027): the same in all SDKs, checked in
  `conformance/helpers.test.ts`.
- The path in the `FileField` cannot be changed by hand: in the browser and on Android paths are not texts
  that one can type.

### D-068 · The SDK names folders, arguments and icon of the app
**Date:** 2027-01-01 · **Status:** valid (supplements D-047)
**Occasion:** Apps worked out their folders per system themselves and asked whether they run in Node.
**Decision:** `app.folder("data" | "config" | "cache")` creates the folder and names it (without an app
object: `appFolder`/`app_folder`); in TypeScript `app.hasFolders` says whether there are any here. `app.args`
are the start arguments (empty in the browser), an icon without a path counts as next to the start file,
`safeFileName`/`safe_file_name` turns text into a file name that works on every system. `$GLACIERPANE_DATA`
puts everything into one folder.

### D-069 · Synced file in the library
**Date:** 2027-01-01 · **Status:** valid (supplements D-048, D-058)
**Occasion:** Syncing a single file (offline, conflict) was inside KeeOtter and is not domain logic.
**Decision:** Into the wrappers of `cloudstorage`, the same in Python and TypeScript:
- **`CloudFile`:** a file with a copy in the data of the app; saves here first, then conditionally there. The
  app only provides `merge(own, other)`. If that does not work, its own version is next to it
  (`ConflictError.savedAs`); if it cannot be stored there, it stays pending here.
- **`LocalFile`:** the same interface for a file on the device.
- The state is a short code (`synced`, `merged`, `offline` …), not a sentence: the app writes texts.
- `CloudFile` does not need the SDK: only `load` and `save` of the app and an account with `storage`. Only
  `account` (D-058) uses SDK building blocks; its card is a `SettingsSection` (D-067).
- The copy names the provider and is valid only for it.
- Every library says with `available` whether it exists here. Apps ask that instead of the platform.
**Boundary:** whole folders are still synced by the library `foldersync` (D-048).

### D-070 · License Apache-2.0
**Date:** 2027-01-01 · **Status:** valid
**Decision:** The framework is under the Apache License 2.0 (`LICENSE`, `NOTICE`): everyone may use it, change
it and also ship it in closed apps but has to pass on license and notice in `NOTICE`.
**Why not MIT:** Apache additionally covers patents and with `NOTICE` has a fixed place for naming the
authors.
**Names:** `NOTICE` says “The Glacierpane Authors”; who that is is in `AUTHORS`.
**Does not apply to the apps:** see D-071.
**Open:** the packager should put `LICENSE` and `NOTICE` into every package.

### D-071 · The apps are under GPL-3.0-or-later
**Date:** 2027-01-01 · **Status:** valid
**Decision:** KeeOtter, KeeOtter Merge, `kdbx-merge`, PocketOtter and the music organizer are under
`GPL-3.0-or-later`, with a `LICENSE` of their own in the folder of the app. Whoever passes on a changed app
has to include the source code under the same license.
**Compatible:** an app under GPL 3 may use the framework (Apache-2.0); GPL 2 alone would not work.
**Consequence:** code of other contributors from an app may only go into the framework with their consent.
**Open:** check the packages of the Android variant for their licenses; in Apple's App Store the GPL is
difficult.

### D-072 · Swiping sideways: `Column {onSwipe}`
**Date:** 2027-01-01 · **Status:** valid; implemented in web (all environments)
On the phone one pages with the finger, not with small buttons.
- The host recognizes the gesture and reports only the direction of the finger; what it means is decided by
  the app.
- Only on `Column`: a view for paging always is one, and the area includes everything in it, also a card or
  `ZoomView`. With nested ones the innermost counts – here that is unambiguous, unlike `onClick` (D-061).
- What drags sideways itself has priority: a `ZoomView` moves as soon as its content is wider than the area.
- Only finger and pen, not the mouse (it selects text). Swiping is always an addition: apps keep the buttons.

### D-073 · The apps stay in this repository
**Date:** 2027-01-01 · **Status:** replaced by D-076
**Decision:** `apps/` is not temporary any more: the apps stay next to the framework. The framework still does
not know them – no host, SDK, script or test refers to them.
**Why:** whoever changes an interface sees at once what it means for real apps and adapts them in the same step.
**Rejected:** a repository of its own for the apps – every change of an interface would need two steps.
**Consequence:** two licenses in one repository (D-070, D-071); each app carries its own `LICENSE`.

### D-074 · The folder is called `glacierpane`
**Date:** 2027-01-01 · **Status:** valid (supplements D-043)
**Decision:** The packager finds the framework in a folder named `glacierpane` and looks for apps in it and next to
it. Ids: the framework uses `eu.glacierpane.…` (domain `glacierpane.eu`), the apps of the project owner
`io.github.ze_developer.…`. Apps of others use a domain or account of their own.
**Underscores:** an id for Android must not contain hyphens, so `keeotter_merge` instead of `keeotter-merge`.

### D-075 · Everything in the repository is in English
**Date:** 2027-01-01 · **Status:** valid
**Decision:** Names, comments, documentation, messages and texts for the user are in English.
**Until several languages are supported:** the host has its texts in one place (`texts.ts`), so that translating
them later does not mean searching for them.
**Exceptions:** words that programs look for in foreign content (login fields of web pages, tickets), and test data
for them.
**Check:** `scripts/check-repo.sh` looks for leftovers, private addresses and keys.

### D-076 · Every app has a repository of its own
**Date:** 2027-01-02 · **Status:** valid, replaces D-024 and D-073 (wish of the project owner)
**Decision:** This repository contains only the framework and its examples. KeeOtter, KeeOtter Merge, `kdbx-merge`,
PocketOtter and the music organizer each get a repository with their own commands, rules, tests, license and version.
**Why:** apps of others will live outside too; if our own do, we notice what is missing for that. Each app has its own
license (D-071), issues and releases.
**Price:** changing an interface takes two steps – first the framework, then the apps. So interfaces change only
compatibly or with a version jump and a note how to adapt.
**Until the SDK is published (D-018)** the apps enter it with `link:../../glacierpane/…`: the folders `glacierpane/` and
`glacierpaneapps/<app>/` lie next to each other. The packager finds them there (D-043) and also installs the
dependencies of packages that an app enters with `link:`.
**Icon:** the path in `App(icon=…)` is relative to the main file, now also when packaging TypeScript apps; so the main
file can be in `src/` and the icon in `assets/`.

### D-077 · Every app has a browser extension of its own
**Date:** 2027-01-02 · **Status:** valid, supplements D-057 (wish of the project owner)
**Decision:** There is no extension named Glacierpane. An app that fills in logins on websites has its own, with its
name, its icon and its ids – e.g. “KeeOtter”.
- **Framework:** the code that is the same for all (`variants/web/browser/`) and `just extension <app>`, which makes the
  extension from it. **App:** `browser/` with name, version, description, ids and icons, and the ids in `App(…)`:
  `browserExtension {firefox?, chrome?}`. The build stops if the two differ.
- **Host:** started with `--browser-firefox=<id>`, `--browser-chrome=<id>` instead of `--autofill`. It registers the bridge
  with the browsers under the id of the app. Without ids there is no capability `autofill` on the desktop; on Android
  `autofill: true` is enough as before.
- **Bridge:** an extension reaches only its own app. Every message names the app; the app names its extensions in its file,
  and the browser tells the bridge who is asking.
**Why:** users know the app, not the framework it is built with; with a shared extension nobody knows who gets the
passwords. Version, description and publishing belong to the app. Two password apps do not get in each other's way – so
far the one started last answered.
**Price:** each app has to have its extension signed by Mozilla and to publish it.
**Rejected:** a shared extension that shows the name of the running app – in the browser and in the store it would still be
called Glacierpane; the whole code in the app – corrections would have to be copied into every app.

### D-078 · Glacierpane extensions: components of others, without conflicts of names
**Date:** 2027-01-02 · **Status:** draft, waiting for confirmation by the project owner; plan: [`EXTENSIONS.md`](EXTENSIONS.md)
App developers should be able to build components of their own, keep them private or publish them, and combine several of
them in one app.
- **Names:** every extension has an id from a domain or account of its author; everything it brings along is called
  `<id>@<main version>/<name>`. Names of Glacierpane never contain a `/`. So neither new versions of Glacierpane nor other
  extensions nor another main version of the same one can collide with it.
- **Host part:** a finished file that the finished host loads at the start; it draws into an area of its own and knows only
  a narrow interface with a version number of its own.
- **Not in the first version:** new functions of the system in the host; changing existing components.
**Why:** not every building block belongs into the framework, and not everyone wants to publish theirs. Names are the one
thing that cannot be corrected later, so they are fixed first.

### D-079 · Autofill for more than logins: the app chooses kinds of data
**Date:** 2027-01-02 · **Status:** valid, supplements D-052, D-057 and D-077 (wish of the project owner)
**Decision:** Autofill is not only for passwords. An app names the kinds of data it offers, and gets requests only for these.
- **Kinds:** `login`, `code`, `address`, `card`, `custom`; `autofill: ["login", "card"]` in `App(…)`. `true` stays what it was:
  the login. Every kind has fixed fields (`AutofillField`), a request has fields of one kind.
- **Protocol:** `kind` in `autofill.request`/`autofill.query`, `values` in `autofill.fill`; `username` and `password` stay. The
  host passes on only values for requested fields. All additions are optional, so apps do not have to change.
- **Browser:** the extension finds the fields by `autocomplete`, otherwise by names. Fields of the kind `custom` are found by the
  app's own file `browser/fields.js`; which fields these are is decided by the app alone.
- **Always the same way:** the user chooses in a list. A choice counts only if it is real input and list and fields are
  visible; only visible fields are filled in, and for other data than logins the list names them. Pages have to be
  encrypted or on the same computer. Unencrypted pages in the home network (router, NAS) get nothing either: in a foreign
  Wi-Fi another device can be behind the same address (confirmed by the project owner).
- **Android:** the address of a page comes only from known browsers, recognized by package name and signature
  (`Browsers.kt`, from the public list of Google for passkeys). An unknown browser counts as an app.
- **Responsibility of the apps:** which data goes where is decided by the app; what it has to take care of is in
  [`AUTOFILL.md`](AUTOFILL.md).
**Why:** the system asks for all these fields anyway, and only one autofill service can be active on Android – whoever offers
logins often has to offer cards and addresses too. Choosing keeps an app from getting requests it cannot answer.
**Rejected:** free names for all fields – no app could rely on them, only `custom` has them; `custom` on Android – there is no
code of the app in the service.
**Open:** selection lists (country, month), saving new data.

### D-080 · Every app has its own app key at a cloud provider
**Date:** 2027-01-02 · **Status:** valid, replaces the point “Ids” in D-058 (decision of the project owner)
**Decision:** Glacierpane has no app key of its own any more. `CloudAccount` requires `appKeys`/`app_keys` and offers only the
providers named there; without one it reports an error when the app starts.
**Why:** with a shared key all apps depend on each other: if the provider blocks it because of one app, or its limit for users
is reached, all others stop working too. When consenting, the user saw the name of another app, and the apps could reach each
other's files. A key of its own gives each app its name and its folder.
**Price:** every developer registers their app at the provider once (free of charge), and a new provider appears in an app only
when the app names a key for it.

### D-081 · Every package contains the licenses of its contents
**Date:** 2027-01-02 · **Status:** valid (confirmed by the project owner)
**Decision:** The packager puts a file `licenses.txt` into every package: license of the app, list of all foreign software, and
the license texts, the same text only once. The SDK names what it puts into `app/` (`components` in the job), the packager
knows the rest: from `cargo metadata` for the programs, from the build of the interface for npm packages.
**Why:** almost all of these licenses (MIT, Apache-2.0, BSD …) allow passing the software on only together with their text, and
the developer of an app cannot know what is in the host. It is not about the license of the app; its developer chooses that.
**Details:** texts come from the packages themselves. If a package only names its license, the usual text is used; if that does
not work either, the packager prints a note but still builds; with `requireLicenses` in the project file it stops. The licenses of the libraries in the Python interpreter are in
`packager/licenses/python/` and have to be fetched again when it is updated.
**Android:** the `apk` is built by Tauri, so `dev/android.mjs` lets the packager write only the file (`packager licenses`); it is in
`assets/`. The Java libraries are a fixed list in `packager/src/licenses.rs`; when one is added, add it there too.
**Open:** a page “Open source licenses” inside the app – on the phone the file is otherwise hard to find.

### D-082 · Folder sync: everything in a base of the app, and the app decides when something is missing
**Date:** 2027-01-02 · **Status:** valid, replaces the state folder and the handling of missing files in D-048 (decision of the
project owner)
**Decision:** `foldersync` keeps everything it has to remember in the **base**, a folder chosen by the app: lists of local and
remote folders, per remote folder a copy of all files as last seen there and the details of both sides, and a log of all
changes in SQLite. Nothing is stored in the synced folders. Details: `libraries/foldersync/PROTOCOL.md`.
- **Missing is not the same as deleted.** If a whole folder or many files are missing, the account is another one, or the state
  is damaged, the library changes nothing and raises an exception. The app decides, because only it can ask the user.
  Single missing files still count as deleted.
- **A local folder can have several remote folders**, each remote folder belongs to one local one. Ids are made by the library,
  names are only for the user.
- **The log decides nothing:** syncing uses the state files. It grows without a limit; the app can delete old entries.
- **SQLite** (`rusqlite`, built in) instead of a text file: several programs can use it safely, and it can be searched.
**Why:** a state folder inside the synced folder is easily lost, copied or synced along with it, and a drive that is not
connected looks like a folder whose files were all deleted.
**Price:** every file is on the disk twice; the copy is the base for merging.
**Adapting an app** (`foldersync` 0.2.0, not compatible with 0.1.0): `Foldersync(base, merge)` instead of
`Foldersync(local, access, remote, state)`; once `add_local` and `add_remote`, then `sync(remote_id, access)`; handle the new
exceptions. An old `.foldersync` folder is ignored and can be deleted; the first sync compares the contents and deletes nothing.
Example: `examples/notes`.
**Rejected:** a marker file in the folders – the app can be just as careful without it; deciding in the library what a missing
folder means.
**To do:** trash and backup. Before a file is deleted or replaced, the copy in `remote/<id>/remote/` goes to
`remote/<id>/trash/` (at most one version per path) or `remote/<id>/backup/` (several), with the tables `trash` and `backup` in the
database (when and why added and removed). Rows of the log they refer to are then kept by `changes.delete`. Open: how long, how
large, and how apps use it.
