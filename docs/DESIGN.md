# Glacierpane – architecture

Glacierpane is a framework for office-like desktop apps: its own title bar with tabs and buttons, menus,
ribbon, toolbars, freely dockable panels, tables, charts, editors – modern, uniformly styled and adaptable by
theme.

**Core idea:** Glacierpane is a **standalone program (host)** that is controlled via a **language-neutral
protocol**. Apps can be written in **any language**; per language there is a **small SDK** (folder `sdks/`).
The host can exist in several **variants** (folder `variants/`: today web/Tauri, later e.g. Qt, Slint,
Flutter); which one runs is invisible to apps.

**N + M instead of N × M:** variants and SDKs do not know each other. Both only follow a common
**specification** (`spec/`), from which generators (`codegen/`) create code for every language (D-014 to
D-016).

Terms: *host* = a running *variant*; *SDK* = the connection of one language.

Decisions made and their reasons: [`DECISIONS.md`](DECISIONS.md).
Rules about what belongs where: [`../AGENTS.md`](../AGENTS.md).

---

## 1. The parts

```
  App in Python   App in TypeScript   App in Rust / Go / C# / …
      │                 │                    │
  Python SDK      TypeScript SDK         further SDKs          ← thin, per language
      └─────────────────┴──────────┬─────────┘
                                   │  Glacierpane protocol (JSON Lines via stdio)
                        ┌──────────┴──────────┐
                        │  Glacierpane host   │                ← one variant, for all languages
                        │  window · chrome ·  │                  (web, later qt / slint / flutter)
                        │  layout · theme ·   │
                        │  components         │
                        └─────────────────────┘

 spec/ ──codegen/──▶ types, validation rules and interfaces for every variant and every SDK
```

| Part | Responsibility | Knows |
|---|---|---|
| **Host** | Everything visible and usable that works the same in every app: window, title bar, menus, ribbon, dock layout, components, theme, keyboard, focus, drag & drop, dialogs, persistence of the layout. | The protocol. No app, no language. |
| **Protocol** | The contract between host and SDKs. Only source of truth: the specification in `spec/`, code generated from it via `codegen/`. | – |
| **SDK** | Translates between language and protocol: start the host, (de)serialize messages, typed builders for components, assign callbacks to the events. | The protocol. No rendering, no style. |
| **App** | The domain logic: which panels, commands, menus there are, data, files, state, choice of theme. | Only its SDK. Neither web nor Qt. |

---

## 2. Levels of the API

**Principle (fixed):** The API has several levels. At the bottom the app determines everything itself
(“bare”); further up the framework takes over decisions – up to levels at which the theme defines where e.g.
the menu is, and the result is deliberately not 100 % defined for the app. Every higher level is built from
the lower ones, and an app can choose per aspect how much it determines itself (e.g. position things itself
but take the colors from the theme).

**Draft (not fixed):** How many levels there are exactly and where the boundaries are is decided while
building. The following division is the current state of work.

```
 Level 2 · Shell     The app says WHAT (menu, toolbar, status bar …),
                     the theme decides WHERE and HOW.
 ─────────────────────────────────────────────────────────────
 Level 1 · Theme     Colors, fonts, spacing, rounding, look of the components
                     and shell templates – as named tokens.
 ─────────────────────────────────────────────────────────────
 Level 0 · Bare      Window, layout building blocks, components, style vocabulary.
                     Nothing is given; the app determines everything.
```

### Two independent axes
Arrangement and appearance are chosen separately:

| | **Own appearance** (`raw`) | **Appearance from the theme** (`theme`) |
|---|---|---|
| **Own arrangement** (`bare`) | Configure everything yourself | Position things yourself, colors/style from the theme |
| **Arrangement by the theme** (`shell`) | Standard arrangement, completely own look | Standard: everything from the theme – the easiest way |

```json
{"op": "window.configure", "structure": "shell", "look": "theme"}
```

### Level 0 – bare
- The app sends the **whole content of the window** as one tree (`window.render`).
- Available are all components, layout building blocks (Row, Column, Grid, Splitter, `DockArea`) and **window
  building blocks**: `DragRegion` (move the window), `WindowControls` (minimize/maximize/close), `MenuBar`,
  `Toolbar`, `StatusBar` as simple components without a fixed position.
- The app alone determines size, position and order.
- **Style vocabulary:** backend-neutral style properties per element (`background`, `foreground`, `border`,
  `radius`, `padding`, `gap`, `font`, `shadow`, …) – no CSS. Values are concrete (`"#1e1e2e"`, `8`) or
  references to the theme (`{"$token": "surface-raised"}`).
- With `look: "raw"` the app provides **its own, complete set of tokens** (`theme.set` with `extends:
  "none"`); components then use only these values.

### Level 1 – theme
A theme consists of two parts:
1. **Look** – tokens (primitive → semantic → components) and the style of the named parts of components. See
   the section on theming.
2. **Shell templates** – how the roles of level 2 are arranged. A shell template is itself only a **level 0
   tree with placeholders for roles**.

With `structure: "bare", look: "theme"` an app uses only the look: components look right automatically, and
its own style properties can refer to values of the theme via `$token`.

### Level 2 – shell
The app describes **roles**, not positions (`shell.set`):

| Role | Content the app delivers | Possible presentations depending on the theme |
|---|---|---|
| `title` | title, subtitle, icon | title bar left, centered, hidden |
| `mainMenu` | menu tree of commands | menu bar below the title bar · menu in the title bar · ☰ button |
| `commands` | command groups with priority | ribbon · one-row toolbar · buttons in the header bar |
| `documents` | open documents | tabs in the title bar · tabs above the workspace |
| `navigation` | areas (explorer, search …) | activity bar on the left · sidebar with tabs · hidden |
| `search` | search field / command palette | middle of the title bar · toolbar on the right · only a shortcut |
| `workspace` | dock layout with panels | always the main area |
| `status` | status entries (left/right, priority) | status bar · integrated into the toolbar · hidden |
| `notifications` | toasts, progress | bottom right corner · top center |

- **Not 100 % defined:** where the menu is, whether commands appear as ribbon or toolbar etc. is decided by
  the shell template of the theme. If the theme changes (also at runtime, e.g. by the end user), the window
  rearranges itself. Apps at level 2 must **not rely on positions**.
- **Hints** (`hints`): the app can express wishes (`{"mainMenu": {"prefer": "titlebar"}}`); the theme may
  ignore them.
- **Partly determining things yourself:** every role can be replaced by your own level 0 tree (`{"status":
  {"custom": {…tree…}}}`) – the theme still determines the position, the app the content. If the app wants to
  define the position too, it switches to `bare` for the window.
- The host reports via `shell.state` how the roles are currently presented (e.g. `commands: "ribbon"`) in case
  an app wants to react to it.

### Basic rule: the shell is built from bare
The shell templates of the themes use **only level 0 building blocks**. So this always holds: everything the
shell can do an app can also build itself at level 0. If a shell template needs something new, a level 0
building block is created for it first.

---

## 3. Structure of the repository

```
/
├─ AGENTS.md               rules for agents and people (what belongs where)
├─ CLAUDE.md               refers to AGENTS.md
├─ docs/                   DESIGN.md (this document), DECISIONS.md, DEVELOPMENT.md, DISTRIBUTION.md
├─ spec/                   specification – the one source (D-014)
│  ├─ glacierpane.schema.json  today JSON Schema; planned: a YAML description of its own
│  ├─ buffer.md            binary buffer format for fast data (D-020)
│  └─ examples/            sample messages
├─ codegen/                generators: spec/ → code per language
│  ├─ gen.mjs              so far creates the TypeScript code
│  └─ typescript/          generated types + validators (package @glacierpane/protocol)
├─ core/                   (planned, D-016) common host logic in Rust with a C ABI
├─ variants/               host variants – each implements the whole specification
│  └─ web/                 Tauri 2 + TypeScript/React
│     ├─ src-tauri/        Rust: process, window, stdio connection to the app
│     ├─ src/              renderer, components, theme, commands/shortcuts
│     └─ dev/              browser development host, screenshot tool
├─ sdks/                   SDKs, one per language
│  ├─ python/
│  └─ typescript/
├─ conformance/            tests against the specification, every SDK (and later every variant)
├─ libraries/              additions for apps (D-020), one program each + wrappers per language
│  ├─ buffer/              Rust: write and read buffers (format: spec/buffer.md)
│  ├─ audio/               glacierpane-audio: play audio files, wave/spectrum as buffers;
│  │                       “server audio” wrappers, program also for the client audio of the host (D-030)
│  ├─ musicinfo/           glacierpane-musicinfo: tags, duration, covers (local and internet)
│  ├─ drives/              glacierpane-drives: inserted USB sticks/memory cards
│  ├─ cloudstorage/        glacierpane-cloudstorage: read cloud storages, write conditionally (today Dropbox); `account`: choose a provider, log in (D-058)
│  ├─ pdf/                 glacierpane-pdf: draw pages, read text, find barcodes (D-062)
│  ├─ foldersync/          glacierpane-foldersync: sync a folder with the cloud storage, the app merges (D-048)
│  └─ wasm/                the libraries as WebAssembly for the browser
├─ packager/               program per system: find projects, check, build rpm and msi (D-036 to D-038)
├─ examples/               example apps – use only an SDK
└─ scripts/                setting up the development environment, starting examples
```

Planned (D-015, D-018): app developers install only the SDK of their language; the chosen host variant comes
along as a finished binary. The SDK starts the host and packages the app; a finished app contains only the one
variant it needs. How a project becomes a package to install: [`DISTRIBUTION.md`](DISTRIBUTION.md).

---

## 4. Protocol (version 0.2)

**The specification is authoritative:** [`spec/glacierpane.schema.json`](../spec/glacierpane.schema.json);
from it `codegen/` creates types and validators (`pnpm gen`). Sample messages:
[`spec/examples/session.jsonl`](../spec/examples/session.jsonl). This section describes the model; where they
differ, the schema counts.

Implemented in 0.1: handshake, `window.configure/render/show`, `theme.set`, `commands.register/update`,
`quit`; events `handler`, `command.invoke`, `theme.changed`, `error`; request `window.closing`. Components
`Table` (small tables, up to 1000 rows in the tree, editable cells, event `onEdit`) and `Chart` (`pie`,
`donut`; colors from the tokens `chart-1` … `chart-8`), `Trend` (line chart over numbers or days; events for
points and lines, see below; live lines from buffers, see “Buffers”); tables with date columns and row
selection.
New in 0.2: datasets (`data.set`, D-023), file dialog (`dialog.open`), client audio (`audio.*`, D-030), image
files (`FilePath`, D-025) and the components `GroupedList`, `ProgressBar`, `Dialog`, `Player` (see below). Not
yet: shell roles, layout/panels, `data.request`.

### Transport
- The **app starts the host** as a child process (the SDK finds the host binary).
- Messages: **JSON Lines** (one JSON message per line) via stdin/stdout of the host. stderr is for logs.
- Later optionally: MessagePack as a faster format; socket mode for development (the host keeps running, the
  app restarts → hot reload).

### Message format
```json
{"op": "panel.render", "id": 7, "panel": "table", "tree": { … }}   // request with id
{"re": 7, "ok": true}                                               // reply to it
{"event": "handler", "handler": "h12", "payload": {"value": "x"}}   // event
```
- `op`: request, `event`: event without a reply, `re`: reply to `id`.
- Both sides may make requests (e.g. the host asks for table rows).

### Sequence
1. Host → `hello` {protocolVersion, hostVersion, backend, capabilities}
2. App → `hello` {protocolVersion, sdk, app: {name, id}}
3. App → `window.configure` {structure, look}, then depending on the level theme, commands, panels and
   `shell.set` (level 2) or `window.render` (level 0).
4. App → `window.show`. Afterwards: events ↔ updates.
5. Host → `window.closing` (the app may refuse, e.g. “unsaved changes”) → `quit`.

### Groups of messages (v0)
| Group | App → host | Host → app |
|---|---|---|
| Window | `window.configure` (structure, look), `window.show`, `window.hide` (D-055), `tray.set` (icon in the notification area, D-055), `quit` | `window.closing`, `window.back` (D-047), `window.state`, `tray.select`, `files.open` (D-060), `url.opened` (D-064) |
| Level 0 | `window.render` (whole tree of the window) | – |
| Theme | `theme.set` (choose/derive a theme, token overrides, `extends: "none"` for raw) | `theme.changed` (e.g. system light/dark) |
| Commands | `commands.register`, `commands.update` (enabled/checked/label) | `command.invoke` |
| Level 2 | `shell.set` (roles, hints, own trees for roles) | `shell.state` (current presentation of the roles) |
| Panels & Layout | `panels.register`, `panel.render`, `layout.set`, `layout.get` | `panel.opened`, `panel.closed`, `layout.changed` |
| UI events | – | `handler` (click, input, selection …) |
| Data | `data.set` (dataset, implemented), later `data.reply`, `data.invalidate` | later `data.request` (range of rows/points) |
| Services | `dialog.open` (choose file/folder, implemented), `dialog.confirm` (question yes/no, D-065), `url.open` (open an address in the browser, implemented, D-049), `audio.open/play/pause/stop/seek/close` (client audio, implemented), `secret.check/store/load/delete` (secrets after a fingerprint, D-051), `autofill.status/enable/fill/cancel/offer` (data for the fields of other apps, D-052, D-079), `clipboard.write` (clipboard, D-054), later `notify` (toast) | replies; `audio.position`, `audio.ended`, `autofill.request`, `autofill.query` |
| Errors | – | `error` (invalid message, with path and reason) |

### UI tree
An app describes a panel as a tree of components; the host draws it.
```json
{"type": "Column", "children": [
  {"type": "Toolbar", "props": {"items": ["file.save", "edit.undo"]}},
  {"type": "Table", "key": "t1", "props": {
     "columns": [{"id": "month", "label": "Month"}, {"id": "revenue", "label": "Revenue", "format": "currency"}],
     "source": "rows",
     "onEdit": {"$handler": "h3"}}}
]}
```
- **Callbacks** are handler ids (`{"$handler": "h3"}`). The SDK manages the assignment id → function; the host
  sends `{"event":"handler","handler":"h3",…}`.
- **Diff in the host:** the app always sends the complete tree of a panel; the host compares it with the
  previous one (`key` for identity). So SDKs stay thin. Without a `key` a child counts as “the nth of its
  type”: if a child of another type appears before it, it is kept (focus, scroll position). If children of the
  same type come and go conditionally (e.g. a message row above the content), the content needs a `key`.
- **Large data** is never in the tree. Components such as `Table` and `Chart` refer to a **data source**
  (`source`); via `data.request` the host asks only for the visible range.

---

### Objects and events: the host reports, the app decides (D-019)

Parts of a component – e.g. points and lines of a `Trend` – are objects for which an app registers events by
setting handlers (`onPointHover`, `onPointClick`, `onPointDrag`, `onSeriesHover`, `onSeriesClick`).
- The host reports **what the user does**, in data values (not in pixels): “point 4 of the series `value` is
  being dragged, the mouse is at 2028-07-05 / 131.2”.
- The host **changes nothing itself** in the process. Whether a point moves, only vertically, only in steps or
  not at all is decided by the app, which sends the new tree. Another app can use the same event quite
  differently.
- What is the same in every app the host does: hover highlighting, tooltip, mouse pointer, freezing the axes
  while dragging, at most one `move` per frame.
- If a handler is not set, the object cannot be used for it (without `onPointDrag` nothing can be dragged).

### Datasets: sending large data once (D-023)

```json
{"op": "data.set", "source": "albums", "kind": "groups", "value": [ … thousands of groups … ]}
{"op": "data.set", "source": "highlighted", "kind": "ids", "value": ["t17", "t18"]}
{"op": "window.render", "tree": {"type": "GroupedList", "props": {"groups": {"$data": "albums"}, "marked": {"$data": "highlighted"}}}}
```
- The host keeps every dataset under its name until the app replaces it; the tree only refers to it. `kind`
  determines the check (`groups`, `ids`).
- SDKs: `app.set_data(name, value, kind=…)` / `app.setData(name, value, kind)` and `data(name)` for the
  reference. The app sends only when something changes; the SDK sends datasets set before connecting after the
  handshake.

### Context menus and the browser menu

The menu of the web view never appears except in text fields (D-029). Components with a context menu get
entries as `MenuEntry` and report the choice; the host draws and handles the menu (arrows, Home/End, Enter,
Escape; a click next to it closes). `TextField {readOnly}`: select and copy text but do not change it.

### GroupedList, ProgressBar, Dialog, Player

- **`GroupedList`:** groups (e.g. albums) with entries (songs); when open, the image of the group is large to
  the left of the entries, when closed, small in the header row. Entries can be **marked** (a group then
  completely or partly, the host shows “3/7”); on the right an action button (`action`, `markedAction`),
  double click/Enter = `onActivate`, jump bar A–Z (`indexBar`, from `index` of the groups). Opening/closing
  follows D-019: `expandAll` + `toggled`, the host only reports `onToggle`. Only the visible part is drawn
  (fixed row heights from the density, the position of every group is computed in advance).
  Context menu (D-029): `itemMenu`/`groupMenu` (entries `MenuEntry`), right click/context menu key/Shift+F10
  opens it, `onMenu` reports the choice.
  Keyboard: ↑/↓ selects, ←/→ opens/closes (← on an entry selects its group), Enter activates, Ctrl+↑/↓ only
  scrolls (the selection stays); keys in `keys` (e.g. `Delete`, `Space`) are reported by the list with `onKey`
  instead of being handled by it. `groupImages: false`: no images, the entries are indented below the header
  row (e.g. folders with files, D-050).
- **`ProgressBar`:** `value` (0…1), `segments` (usage, e.g. storage space) or indeterminate.
- **`Dialog`:** modal, content = children; open as long as it is in the tree. Escape, a click next to it, ✕ →
  `onClose`; the rest of the window cannot be used meanwhile, the focus stays in the dialog.
- **`Player`:** control bar of a playback (image, title, ▶/⏸, ⏮/⏭, position with dragging). The host plays
  nothing; while playback runs, it advances the position itself between two messages of the app (the app does
  not have to redraw many times per second).

- **`Barcode` (D-059):** barcode or matrix code for scanning (`format`, `value`, `encoding`), below it `text`.
  Always dark on light and with a quiet zone; matrix codes at most 320 px, barcodes and PDF417 460 px wide.
  `bright` keeps the screen bright and on as long as it is visible (capability `display.bright`, today
  Android). If the value does not fit the format, it is shown as text.
- **`ZoomView` (D-061):** enlarge, shrink, move content (two fingers, mouse wheel, keys + − 0, buttons).
  `zoom: "fit"`: starts so that everything is visible. `max: "fit"`: never larger than the area. `onZoom
  {zoom}` for remembering, `onClick` without dragging (also Enter, Escape). Computation: `src/zoom-math.ts`.
- **`Card` with `onClick` (D-061):** the whole card can be clicked.
- **`Column` with `onSwipe` (D-072):** swipe sideways with the finger, `{direction: "left" | "right"}`; the
  app pages. Up and down still scrolls; what drags sideways itself inside it (slider, wide table, enlarged
  `ZoomView`) has priority. Recognition: `src/swipe.ts`.
- **`Image` (D-059):** image from `path` or `blob` (data block); size via the style, `fit` contain/cover,
  `bright` as for `Barcode`.

### Title bar, panel, password field and question (D-065)

What almost every app needs, as a finished building block:

- **`TitleBar`:** icon, title, addition (`subtitle`, e.g. the open file), then the children, then the window
  buttons where there is a window. The free space drags the window, a double click maximizes. The children are
  on the right; if the app sets a `Spacer` itself, it determines the division. In a narrow window tabs get a
  row of their own. Whoever wants it differently keeps building from `DragRegion` and `WindowControls`.
- **`Panel`:** area with a header (title, `info`, buttons on the right). In the protocol the buttons are in
  the child `PanelActions`; in the SDKs it is the detail `actions`. The content has no inner padding so that
  lists and tables reach to the edge.
- **`TextField {secret, revealable}`:** an eye in the field. The host keeps whether it is shown or hidden, the
  app does not learn it; `revealed` gives the start. If the app empties the field, it is hidden again.
- **`dialog.confirm`** (capability `dialog.confirm`): question with title, text and labels; reply
  `{confirmed}`. Escape, a click next to it and the back gesture mean no. With `danger` yes is red, and the
  focus is on cancel. Several questions come one after the other; the same one again is answered with no right
  away. If the app asks while it is supposed to answer `window.closing`, the host stops its deadline. For more
  than yes or no there is `Dialog`.

### Choosing a file, status and settings (D-067)

- **`FileField`:** shows the chosen path, next to it the button. The host opens the dialog (`kind`: `file`,
  `folder`, `save`); `onChange {value}` comes only for a choice, cancelling reports nothing. With `clearable`
  there is a ✕ in the field that reports `""`. If the interface runs elsewhere, the SDK passes the places of
  the app along (`places`, as for `dialog.open`). If the dialog fails, the reason is shown below.
- **`Status`:** `busy` (text) with a bar, `value` 0 … 1 or indeterminate; `error` with ✕ (`onDismiss`).
  Without either it takes no space.
- **`SettingsPage`, `SettingsSection`:** scrollable page with a heading and a back button (only with
  `onBack`), in it sections with title, icon and explanation. In a `Dialog` the sections have no border.

In the SDK `Work` belongs to it: `work.start("Loading …", load)` runs work in the background, and
`Status(work)` shows it.

### Editing and comparing texts (D-050)

- **`TextField` with `multiline`:** field with several lines for editing (Enter = new line, no `onSubmit`);
  height via the style (`height`, `grow`), otherwise about ten lines.
- **`TextField` with `secret`:** password field – hidden, characters of equal width, no spell checking,
  browser and system do not remember it. `revealed` shows it openly; the eye next to it is an ordinary button
  of the app (D-051).
- **`TextField` with `autoFocus`:** gets the keyboard focus as soon as it appears (once, e.g. the password on
  a login screen), not at every render. If the user is typing in another field, the focus stays there.
- **`TextCompare`:** two versions (`left`, `right`, headings `leftTitle`, `rightTitle`) side by side, compared
  line by line: equal lines at the same height, missing ones as a hatched gap, both sides scroll together.
  With `base` (common predecessor) a three-way comparison like diff3: changed only on the left
  (`compare-left`), only on the right (`compare-right`), both the same, both different = conflict
  (`compare-conflict`); below it a legend of the kinds that occur. The host computes the comparison
  (`variants/web/src/comparison.ts`, later belongs in `core/`); what becomes of it (take over, merge, save) is
  decided by the app.

### Icon of the app (D-028)

`window.configure {icon: "/path/icon.png"}` (SDK: `App(icon=…)`). The SDK starts the host with `--app-id`; on
Linux that becomes the id of the window, and if needed the host creates an invisible `.desktop` file with name
and icon so that Alt+Tab and the taskbar show the right icon. In the browser (development host) it becomes the
favicon.

### Only one instance (D-056)

`App(singleInstance: true)` or `App(single_instance=True)`: the SDK starts the host with `--single-instance`.
If the app is already running, the new host brings its window to the front (also from the tray) and ends right
away; `run()` returns. Implementation: `src-tauri/src/single.rs`.

### Undo and redo (D-027)

In the SDK, not in the protocol: an app changes its data via **actions** (`do`, `undo`, optionally `redo`,
name) and runs them via `UndoStack.run(…)`. The stack registers the commands `edit.undo` (Mod+Z) and
`edit.redo` (Mod+Y), sets `enabled` and the label (“Undo: add Heroes to Hits”); buttons are
`Button(command="edit.undo", icon="undo-2")`. A new action after undo discards those taken back; if `do`
throws, the stack stays unchanged. The same behavior in all SDKs: `conformance/undo.json`.

```python
stack = UndoStack(app)
stack.run(Action.of("add Heroes to Hits", lambda: hits.add(heroes), lambda: hits.remove(heroes)))
```

### File dialog and image files (D-025)

- `dialog.open {id, kind: "file" | "folder" | "save", title, multiple, directory, fileName, filters, places}`
  is a request (`fileName`: only save, D-047); `places` are places on the app's computer for interfaces that
  run elsewhere (D-031); the reply carries `{"paths": […]}` (empty = cancelled) or the error `unsupported`.
  Web/Tauri: dialog of the system (tauri-plugin-dialog); development host: zenity on the host's computer.
  SDKs: `app.open_dialog(kind, on_result=…)` or `await app.openDialog({…})`.
- `FilePath`: absolute path of an image file; the host reads it itself, only images (png, jpg, webp, gif,
  bmp).

### Opening an address in the browser (D-049)

- `url.open {id, url}` is a request; only http and https (the schema rejects others). Reply `{}` as soon as
  the browser is started, otherwise an error `blocked` (pop-up blocker in the browser – the app then shows the
  address itself), `invalid` or `unsupported`. Desktop: `gp_open_address` (`xdg-open`/`open`/`rundll32`);
  Android: `openAddress` in `Shell.kt`; browser: `window.open`. Capability `url.open` in all environments.
  SDKs: `app.open_url(url, on_result=…)` or `await app.openUrl(url)` (`UrlOpenError`); `app.platform` says
  where the interface runs (for `browser` possibly not on the app's computer – important for logins with a
  redirect to localhost).

### Clipboard (D-054)

- App → host `clipboard.write {text, sensitive?, clearAfter?}` → `{}`; errors `unsupported`, `failed`.
  Capability `clipboard`. `sensitive`: not into the history of the clipboard, preview hidden (per system, see
  D-054); `clearAfter` (seconds): clear it if the same text is still in it.
- Desktop: `arboard` in the Tauri host; Android: `ClipboardManager` (Shell.kt); browser:
  `navigator.clipboard`.
- Shortcut: `Mod+C` in a text field without a selection goes to the command of the app (`shortcuts.ts`).

### Secrets at the user's place (D-051)

- Requests `secret.check` → `{available, reason?}`, `secret.store {name, value, prompt}`, `secret.load {name,
  prompt}` → `{value}`, `secret.delete {name}`; `prompt` = `{title, subtitle?, cancel?}` for the dialog of the
  system. Errors `cancelled`, `unavailable` (nothing set up), `not_found`, `invalidated` (key discarded by the
  device, e.g. a new fingerprint – set it up again), `unsupported`. Capability `secret`.
- Android: key in the Android Keystore, only usable after strong biometrics (BiometricPrompt with
  CryptoObject), ciphertext in the private data of the app (`src-android/Secret.kt`). Other environments:
  `unsupported` (`secret.check` answers `{available: false, reason: "unsupported"}`).
- SDKs: `secretCheck/secretStore/secretLoad/secretDelete` (`ServiceError` with `code`) or
  `secret_check/secret_store/secret_load/secret_delete(…, on_result)`.

### Opening files with the app (D-060)

- Host → app `files.open {paths}` after `hello`: double click, “Open with”, sharing (Android) or a second
  start with files. Capability `files.open` (desktop, Android). No reply necessary.
- `rank: "alternate"` on a file type: only “Open with” or sharing, never the default program.
- The app names its file types in the SDK (`fileTypes: [{name, extensions, mimeTypes, rank?}]`); packages
  register them with the system. On the desktop the SDK starts the host with `--open=<absolute path>` for
  every matching file from the command line; with `--single-instance` they go to the running instance
  (`src-tauri/src/single.rs`).
- Desktop: dragging files into the window (D-063). If the app names file types, the SDK starts the host with
  `--drop`; dropped files come as `files.open`, with any extension, without folders. As long as they are above
  the window the host shows a frame (`.gp-drop`).
- Android: `Shell.kt` (`opened`), filter in the manifest of `dev/android.mjs`.
- SDKs: `onOpenFiles` or `on_open_files`.

### Addresses of the app (D-064)

- Host → app `url.opened {url}` after `hello`: another app has opened an address with a scheme of this app,
  e.g. the browser after a login. Capability `url.opened` (Android). Any app can send them: check the content.
- Detail in the SDK `urlSchemes`/`url_schemes`, receiving with `onOpenUrl`/`on_open_url` (several possible).
  Android: filter in the manifest of `dev/android.mjs`, `Shell.kt` (`addressOpened`).

### Tray: icon in the notification area (D-055)

- App → host `tray.set {visible, tooltip?, menu?}`: icon of the app (`window.configure` `icon`) in the
  notification area; a left click shows the window (the host alone), a right click opens `menu` (`MenuEntry`
  as for context menus), the choice comes as `tray.select {id}`. Sending again replaces text and menu,
  `visible: false` removes the icon. Error `unsupported` without the capability `tray`.
- `window.hide`: hide the window, the app keeps running; without a visible icon the host minimizes. Back with
  `window.show` or a click on the icon.
- Desktop (`src-tauri/src/tray.rs`): Linux via StatusNotifierItem (`ksni`), Windows/macOS via the tray of
  Tauri. Android and browser: no capability `tray`.
- SDKs: `setTray({tooltip, menu} | null)`, `onTraySelect`, `hideWindow`, `showWindow` or `set_tray(tooltip,
  menu, visible=…)`, `on_tray_select`, `hide_window`, `show_window`.

### Autofill: data for the fields of other apps (D-052, D-079)

- The app chooses kinds of data in its detail `autofill`: `login`, `code`, `address`, `card`, `custom` (`true`: only
  `login`). Each kind has its fields (`AutofillField`); a request has fields of one kind only.
- Host → app `autofill.request {request, target: {app?, appName?, domain?}, kind, fields}`: another app (package
  name) or a page in the browser (host name) wants data for its fields; the system reports `target`. `appName` is the
  display name of the app if the host knows it – only for showing (e.g. as a suggested name), the assignment
  goes via `app`. The app answers with `autofill.fill {request, username?, password?, values?}` (`values`: by field; the host passes on only requested
  fields) or `autofill.cancel
  {request}` (error `expired` if the request is no longer valid). `autofill.status` → `{available, enabled}`,
  `autofill.enable` → `{enabled}` (question of the system). Capability `autofill`.
- Suggestions without a detour via the app: host → app `autofill.query {request, target, kind, fields}` as
  soon as the user enters a matching field – the app shows nothing and answers right away with `autofill.offer {request,
  entries: [{id, title, subtitle?}]}` (only names, no passwords; locked: empty) or not at all; after a short
  time (Android: 0.8 s) the host offers without them. If the user chooses an entry, `autofill.request` comes
  with `entry`; the app fills in without asking. If the reply does not come right away (Android: 1.5 s, e.g.
  locked), the host brings the app to the front.
- Pages count only if they are encrypted or on the same computer. Only fields the user can see are filled in, and only
  after a choice in the list.
- Android (`src-android/Autofill.kt`, `FieldNames.kt`): `AutofillService` finds the fields of the page or app the user is in and offers the entries from
  `autofill.offer` and “<App> …” in the list and in the bar of the keyboard (with the icon of the app);
  `AutofillActivity` brings the app to the front and passes its answer to the system. Only the package of an
  app with the detail `autofill` has the service; the kinds are in its manifest. `target.domain` comes only from browsers
  in `Browsers.kt` (package name and signature; updated by `dev/trusted-browsers.mjs`); every other app is `target.app`.
- Desktop (D-057, D-077): browser extension of the app (template `variants/web/browser/`, build with
  `just extension <app>`, check with `dev/browser-test.mjs`) → bridge `glacierpane-browser` (native messaging,
  registered under the id of the app) → host of the app (`src-tauri/src/browser.rs`, only with
  `--browser-firefox=<id>`/`--browser-chrome=<id>`) → the same `autofill.*` messages; `target` is `{domain}`
  from the browser. Chosen kinds: in the extension when it is built, for the host `--autofill=<kind>,…`. Fields of the kind
  `custom` are found by the app's own `browser/fields.js`. The list is in the top layer of the page, and a choice counts
  only while list and fields are visible.
- What apps have to take care of: [`AUTOFILL.md`](AUTOFILL.md).
- SDKs: `onAutofill`, `onAutofillQuery` (returns the entries, the SDK sends `autofill.offer`), `autofillFill`,
  `autofillCancel`, `autofillStatus`, `autofillEnable` or `on_autofill`, `on_autofill_query`, `autofill_fill`
  …; without a handler the SDK itself declines requests and offers nothing on queries.

### Client audio: sound at the user's place (D-030)

- Requests `audio.open {id, path | blob, analysis, title, subtitle}` (`title`/`subtitle`: for the media
  controls of the system, D-047; `blob`: data block of the app, D-032, spec/datablocks.md), `audio.play`,
  `audio.pause`, `audio.stop`, `audio.close` (each `{id}`), `audio.seek {id, seconds}`. `audio.open` answers
  with `{sampleRate, channels, duration, output, buffers: {wave, spectrum, history} | null}`; the app gives
  the buffer names to trends as `live`. Error codes in the reply: `audio` (command rejected, e.g. file not
  readable – no `error` event) or `unsupported` (no sound in this environment).
- Events: `audio.position {seconds, duration, playing}` (on changes, at most ~10 times per second) and
  `audio.ended`.
- Capability `audio` in the `hello` of the host if it can do sound. One playback per app (one file at a time).
- Web/Tauri and the development host pass the commands to the program `glacierpane-audio` (`libraries/audio`),
  which they start at the first command – the same program that the server audio wrapper starts. The
  translation `audio.*` ↔ program is in the interface (`variants/web/src/audio.ts`), the lines are transported
  per environment by an `AudioPipe`. Finding the program: `$GLACIERPANE_AUDIO`, next to the host,
  `$GLACIERPANE_TARGET/release`.
- In the browser (web, web-standalone) the same library plays as WebAssembly (`libraries/wasm`,
  `ClockService`) via Web Audio (`variants/web/src/audio-browser.ts`).
- Data blocks: `create_blob(bytes)` / `await createBlob(bytes)` → `audio.open(block)`.
- SDKs: `ClientAudio(app, on_position=…, on_ended=…)` or `new ClientAudio(app, {onPosition, onEnded})` – the
  same interface as `ServerAudio` from `glacierpane_serveraudio` / `glacierpane-serveraudio`. Commands wait
  for the host's answer; they only work after connecting (`app.on_ready` / `app.onReady`, handlers, commands).
  For this the Python SDK reads in one thread and calls handlers in a second one.

### `web` (client-server) and `web-standalone` (everything in the browser) (D-031, D-046)

Only the host knows which environment applies (`Environment` in `variants/web/src/window.ts`); the app learns
it via the capabilities in `hello`.

| | Desktop | Development (`--browser`) | **web** (`--web`) | **web-standalone** (`--web-standalone`) |
|---|---|---|---|---|
| App runs | user's computer | the same computer | server | in the browser (TypeScript) |
| Connection | stdio | stdio + WebSocket | stdio + WebSocket | in the page (`__glacierpaneBrowserHost`) |
| File dialog | system | zenity | in the browser: uploading (to the server), places of the app | in the browser: uploading (into the browser) |
| Capabilities | `dialog.open`, `url.open`, `buffers`, `files`, `audio` | the same | `dialog.open`, `url.open`, `dialog.upload`, `dialog.places`, `buffers`, `files` | `dialog.open`, `url.open`, `dialog.upload` |
| Client audio | `glacierpane-audio` | `glacierpane-audio` | in the browser: audio library as WebAssembly, Web Audio | the same |
| Data blocks (`blobs`) | folder in the buffer folder (RAM) | the same | the same; the browser fetches them via `/__gp/blob` | list of the page |
| Buffers | files in `/dev/shm` | the same | the same, copies over the network | buffer module of the page (WebAssembly) |
| Reading files (`readFolder`, `readFile`) | file system | the same | file system of the server | what the user has brought into the browser |

- **web:** `dev/dev-host.mjs` with `GLACIERPANE_MODE=web` listens on `GLACIERPANE_ADDRESS` (default only
  this computer, `0.0.0.0` = all networks). Uploads are in a folder of the session (`<temp>/glacierpane-web-<user>-<pid>/uploaded/…`, deleted
  at the end); the browser may only look around in places the app has named in `dialog.open` (`places`).
  Buffers are read via copies as in the development host. **No login yet.**
- **web-standalone:** `dev/web-standalone-host.mjs <app.ts>` delivers host and app as one page; the TS SDK
  recognizes the page and talks to the host without a process (`sdks/typescript/src/connection.ts`). Uploads
  stay in the browser; the app gets virtual paths `/browser/<n>/…` that the host resolves for images. The SDKs
  read files via `readFolder`/`readFile` (Python: `read_folder`/`read_file`) – with web-standalone from the
  browser, otherwise from the file system. Libraries run here as WebAssembly as far as they exist in that form
  (today `glacierpane-buffer`: buffers and test signal; `examples/live` runs this way). Apps with `node:`
  modules or other library programs do not run here.
- Both have no window buttons (`WindowControls` draws nothing).
- **Android** (environment `android`, D-045, D-047): host and app in one page like web-standalone, but files
  as on the desktop – the system's picker for files and folders, real paths, read in place
  (`src/android-files.ts`, `src-android/Shell.kt`). `platform: "android"`; capabilities `dialog.open`,
  `url.open`, `files`, `buffers`, `audio`, `blobs`, no `dialog.upload`. The audio library plays sound natively
  in the app (`src-android/src/sound.rs`, media controls `Media.kt`). Back: `back.ts`; narrow windows and
  fingers: `arrangement.ts` and `styles.css`. Plus `secret` (fingerprint, D-051) and `autofill` (D-052).
  Programs of libraries run here as a thread in the app (`src-android/src/programs.rs`, today
  `glacierpane-cloudstorage`, D-053); their wrappers find them via `__glacierpaneBrowserHost.startProgram`.
- **Data of the app** (`app.load`/`app.save`, D-047) is stored by the SDK where the app runs; in the page via
  `__glacierpaneBrowserHost.readStore/writeStore`. `writeFile` writes a path from `dialog.open` (save), in the
  browser as a download.

### Buffers: fast data past the protocol (D-020)

Data that changes many times per second (audio, spectrum, oscilloscope) does not go through JSON but through a
**buffer** – shared memory with a self-describing header. Format: [`spec/buffer.md`](../spec/buffer.md), Rust
implementation: `libraries/buffer/`.

```
 Writer (e.g. audio library)  ──writes──▶  Buffer  ◀──reads per frame──  Host
            ▲                                                                    ▲
            └────── App: “play”  ──────  name of the buffer  ── JSON ────────────┘
```
- One writer, one reader; kinds **full** (always whole, consistent pages), **ring** (continuous, like an
  oscilloscope) and **growing** (recording: only append, grows in place if needed).
- The app only passes the name on; the data does not flow through it.
- In the UI tree a buffer is `{"$buffer": "<name>"}`. Today the `Trend` series takes it as `live` (x =
  dimension 0, y = dimension 1, `liveLast` = only the newest n rows of a ring). Pausing = `paused: true`,
  switching = sending another name. The host reports the capability `buffers` in the handshake.
- The host reads every buffer with exactly one reader, no matter how many components show it, and at most once
  per frame. A second reader (another process or the same buffer opened twice) fails loudly: error
  `ReaderBusy` in Rust, `error` event `buffer-busy` to the app, a hint in the chart and a console error
  (headless checks end with exit code 1). Many points are condensed to screen columns (minimum/maximum per
  column).
- Variant web: the native part (Rust) reads the buffer and sends a binary copy to the interface (`gp_buffer`,
  no JSON). In the development host the bridge `glacierpane-buffer-bridge` reads (from `libraries/buffer`,
  built with `cargo` when first needed).
- For testing without a real source: `glacierpane-buffer-probe` writes a wave (ring) and a spectrum (full) and
  prints the names as JSON. Example app for it: `examples/live` (`just run live py` or `ts`).
- Much data: the native reader sends only the visible x range (binary search, x must increase) and per pixel
  column minimum and maximum. Up to `BUDGET` (400,000 visible rows, ~2 ms) exactly, above that a uniform
  sample per column – the effort then depends only on the width (measured: 100 million rows ~10 ms). Paused,
  it shows a snapshot.
- Audio: `libraries/audio` (library and program `glacierpane-audio`, D-022) opens and plays audio files and
  writes wave, spectrum and history into buffers. Sound at the user's place via the host (client audio, D-030)
  or on the app's computer (server audio wrapper); example `examples/audio` (`just run audio py <file>
  [--server]`).
- Planned: request `buffer.snapshot` (“give me the current state”), buffer writers in the SDKs.

### View of charts: zooming and panning (D-021)

```
 Mouse ─▶ Host: onViewGesture {kind, area, pixel, value, plot, view, data, paused}
                 │                                   (changes nothing itself)
                 ▼
          App: TrendView (SDK, can be overridden) computes the new view
                 │
                 ▼
          Trend {xView, yView} ──▶ the host draws; reads buffers only in the visible range
```
- Mouse wheel over the x or y labels: only this axis; over the area: what the app defines (`plot: "x" | "y" |
  "xy"`). Dragging pans, a double click resets.
- Limits per edge: `{"min": [a, b], "max": [c, d]}` (the left edge is in [a, b], the right one in [c, d]),
  `"data"` = only where there is data right now.
- `xView: {"width": w, "anchor": "end"}`: on the right always the end of the data, only the width is zoomed;
  while paused one can pan freely. With `TrendView(x_follow_free=True)` also while it is running (e.g. a
  growing recording); pan/zoom to the end or double click → follows again.
- Without `onViewGesture` the view cannot be changed (as with D-019).

```python
spectrum = TrendView(zoom={"x": True, "y": True, "plot": "x"},
                     x_bounds={"min": [0, 24000], "max": [0, 24000]},
                     y_bounds={"min": [0, 0]}, x_view=(0, 24000))
Trend([{"id": "s", "live": buffer}], view=spectrum)
```

---

## 5. Host – window and chrome

The picture shows **one possible** shell template (“Office”) of level 2. Other themes arrange the same roles
differently; at level 0 the app builds this itself.

```
┌──────────────────────────────────────────────────────────────────────┐
│ ◉ App  [File Edit View]        [Doc1.txt ×][Table ×][+]        ─ □ × │ Title bar
├──────────────────────────────────────────────────────────────────────┤
│ Home  Insert  Layout  Data                                           │ Ribbon tabs
│ [📋][✂] │ [B][I][U] Font ▾ │ [≡][≣] │ …                              │ Ribbon/toolbar
├────┬─────────────┬───────────────────────────────┬───────────────────┤
│ ▣  │ Explorer    │  Document                     │ Properties        │
│ ▤  │             │                               │                   │ Dock area
│ ▥  │             ├───────────────────────────────┤                   │
│    │             │  Chart | Console              │                   │
├────┴─────────────┴───────────────────────────────┴───────────────────┤
│ Ready                                     Line 3, column 12    100 % │ Status bar
└──────────────────────────────────────────────────────────────────────┘
```

- **Title bar:** frameless window; three slots `start`, `center`, `end` for menu, tabs, search field, buttons.
  Free space is a drag region, a double click maximizes. Window controls adapt to the platform (Windows,
  GNOME; left/right configurable), Windows 11 snap layouts are supported. If there is little space the menu
  bar folds into a ☰ menu.
- **Commands:** every action is registered once as a command (id, label, icon, shortcut, enabled, checked) and
  referred to by menu, toolbar, ribbon, context menu, command palette and shortcuts. The host manages
  shortcuts and the state of the buttons; when triggered it sends `command.invoke` to the app.
- **Ribbon:** tabs → groups → items. If there is little space, groups shrink in steps (large → small → icon
  only → dropdown).

---

## 6. Host – Layout-System

Two levels:
1. **Frame** – fixed regions outside: title bar, ribbon/toolbar, activity bar, status bar. Can be shown and
   hidden but not moved.
2. **Dock area** – tree of splits and tab groups, can be rearranged freely (models: VS Code, JetBrains,
   Blender).

```ts
type Size = { px: number } | { fr: number } | { percent: number };

interface Constraints { min?: number; max?: number; collapsible?: boolean; locked?: boolean }

type LayoutNode =
  | { type: "split"; id: string; direction: "row" | "column";
      children: Array<{ node: LayoutNode; size: Size } & Constraints> }
  | { type: "group"; id: string; panels: string[]; active: string;
      tabs?: "top" | "bottom" | "hidden"; locked?: boolean };

interface Layout { version: 1; root: LayoutNode; hidden?: string[] }
```

- The layout stores only **panel ids**; the app registers panels. The layout is pure JSON → can be saved,
  delivered as a preset, transferred in the protocol.
- **Sizes per split:** subtract fixed sizes (`px`, `percent`) → distribute the rest by `fr` weight → respect
  min/max (freeze children that violate them, distribute the rest again). Dragging a divider changes only the
  two neighbors; when the window is resized `px` children keep their size.
- **Drag & drop:** drag a tab → drop zones (middle = as a tab, edges = split, edge of the window = dock
  outside). Empty groups/splits are cleaned up.
- Everything also via commands (`layout.splitRight`, `layout.maximizePanel`, `layout.reset`, …).
- The host saves the layout per app automatically and restores it at the start; the app can set presets and is
  informed via `layout.changed`.
- Later: floating panels, several windows.

---

## 7. Host – Theming

A theme = **look** (this section) + **shell templates** (see level 2). Themes are backend-neutral data (JSON):
the host delivers built-in themes, the app or the end user can bring their own.

Three levels of tokens (in the web backend as CSS custom properties):
```
Primitive tokens   --gp-gray-100…950, --gp-accent-500, --gp-radius-2, --gp-space-3
       ↓
Semantic tokens    --gp-surface, --gp-text, --gp-text-muted, --gp-border, --gp-accent, --gp-focus-ring
       ↓
Component tokens   --gp-button-bg, --gp-tab-active-indicator, …
```
Components use only semantic/component tokens, never fixed colors.

Adaptation in four steps – all reachable via the protocol (`theme.set`):
1. **Do nothing** – the default looks finished, light/dark follows the system.
2. **Derive** – everything is generated from `{accent, mode, density, radius}` (OKLCH).
3. **Override tokens** – globally or per panel/subtree.
4. **Style parts** – every component has named parts (`trigger`, `indicator`, …) and states; overrides address
   `Component.part:state`.

A future Qt backend translates the same tokens into QML properties. That is why themes in the protocol may
contain only tokens and parts, no CSS.

**Emergency exit:** your own components are written as a plugin of the host (web technology), not in the
language of the app. They get a component type and are used in the UI tree like built-in components.

---

## 8. Catalog of components (goal)

| Area | Components |
|---|---|
| Structure | Row, Column, Grid, Stack, ScrollArea, Card, Separator, Splitter, DockArea |
| Window (level 0) | TitleBar, DragRegion, WindowControls, MenuBar, Toolbar, Ribbon, StatusBar, DocumentTabs |
| Actions | Button, IconButton, SplitButton, ToggleButton, ButtonGroup, Menu, ContextMenu |
| Inputs | TextField, NumberField, TextArea, Select, Combobox, Checkbox, Radio, Switch, Slider, ColorPicker, DatePicker |
| Navigation | Tabs, Tree, Breadcrumb |
| Data | Table/DataGrid (virtualized, sort, filter, move/pin columns, edit), List, PropertyGrid |
| Charts | Line, Bar, Area, Pie, Scatter (internally ECharts, automatically in the theme) |
| Text | Label, Heading, RichTextEditor (intern TipTap), CodeEditor (intern CodeMirror 6) |
| Feedback | Tooltip, Toast, Dialog, Popover, ProgressBar, Spinner, EmptyState, Badge |

All: keyboard use, focus ring, accessibility (ARIA), ready for RTL.

Available today: Column, Row, Card, Spacer, Separator, Label, Icon, Button, TextField, Checkbox, Tabs,
DragRegion, WindowControls, Table (small, editable, number and date columns, row selection), Chart (pie,
donut), Trend (lines over numbers or days, points can be dragged, live lines from buffers), GroupedList
(groups with an image that open and close, marking, action per row, jump bar, virtualized), ProgressBar
(value, segments, indeterminate), Dialog (modal), Player (playback bar), TextCompare (comparison of two
versions, also with a predecessor), Barcode, Image, ZoomView, TitleBar, Panel, FileField, Status,
SettingsPage, SettingsSection; TextField also with several lines and as a password field with an eye. The host
shows and reads numbers in the notation of the system.

**`grow`** distributes the free space proportionally (like `fr`): two siblings with `grow: 1` become equally
large, regardless of their content. The internal libraries (ECharts, TipTap, …) are implementation details of
the host and **never** appear in the protocol.

---

### Calm layout: changes of state never move anything

Hover, focus, selection, “active” and editing must change **neither size nor position** of an element or its
neighbors – otherwise the interface jumps when the mouse moves over it. Techniques:

- **Draw both states, one of them invisible.** If the normal and the highlighted state differ in size (e.g.
  bold font), both versions lie on top of each other in the same cell; the one not shown is invisible but
  takes up space. The size is always that of the larger version. The same applies to content that comes and
  goes: the space stays reserved.
- **Change only properties that have no layout:** color, opacity, shadow, outline, transformations (move,
  scale).
- **Hide instead of remove:** make invisible, keep the space.
- **Borders always there:** a border that appears on hover already exists before in a transparent color.
- **Numbers with digits of equal width**, so that changing values do not fidget.
- **Mouse areas do not move along:** if a part moves out on hover, the area the mouse detects stays in its
  place (otherwise it twitches).
- **Do not compute sizes from measurements that depend on hover**, and absorb small changes of content (e.g.
  round to a grid).

Check: `pnpm check:layout` moves over every control in all examples and reports every shift
(`variants/web/dev/layout-check.mjs`). Text that the app itself changes (e.g. a status line) may change its
own width but must not move anything else.

---

## 9. This is what an app looks like (Python SDK, target API)

### Level 2 – shell (the easiest way)
```python
from glacierpane import App, Column, Toolbar, Table, LineChart, DataSource

app = App(name="My Office", theme={"accent": "#7c3aed", "density": "compact"})
# Standard: structure="shell", look="theme"
rows = DataSource(lambda start, end: db.rows(start, end), count=db.count)

@app.command("file.save", label="Saving", icon="save", shortcut="Mod+S")
def save(ctx):
    db.save()

app.menus(menubar=[("file", ["file.save", "-", "app.quit"])])

@app.panel("table", title="Table")
def table():
    return Column(
        Toolbar(["file.save", "edit.undo"]),
        Table(source=rows, columns=["month", "revenue"], on_edit=db.update),
    )

@app.panel("chart", title="Chart")
def chart():
    return LineChart(source=rows, x="month", y=["revenue"])

app.run()   # starts the host and connects
```

### Level 0 with a theme – position things yourself, look from the theme
```python
from glacierpane import App, Column, Row, DragRegion, WindowControls, MenuBar, DockArea, Label, token

app = App(name="My Tool", structure="bare", look="theme")

@app.window
def window():
    return Column(
        Row(MenuBar(menu), DragRegion(Label("My Tool")), WindowControls(), height=36),
        DockArea(layout=my_layout, grow=1),
        Row(Label("Ready"), style={"background": token("accent"), "padding": 4}),
    )
```

---

## 10. Phases of implementation

1. ✅ **Protocol core + level 0** (done 2026-12-03) – schema 0.1, host (Tauri) via stdio, handshake, frameless
   window with its own window buttons and resizing at the edges, `window.render`, style vocabulary, theme
   tokens (light/dark/system, accent, density, rounding), commands with shortcuts; components Column, Row,
   Card, Spacer, Separator, Label, Icon, Button, TextField, Checkbox, Tabs, DragRegion, WindowControls; Python
   and TypeScript SDK; example `examples/hello`.
   Brought forward from phase 4 (2026-12-04): `Table` (small, editable) and `Chart` (pie/donut), `Trend` with
   events for points and lines (D-019), example `examples/table` with the tabs “Distribution” and “Trend”.
   Large tables via data sources and further kinds of charts stay in phase 4.
   Open from phase 1: `look: "raw"`.
   Brought forward (2026-12-07, protocol 0.2): datasets (`data.set`), file dialog, image files, `GroupedList`,
   `ProgressBar`, `Dialog`, `Player`; example `examples/collection`; libraries `musicinfo` and `drives`; first
   app, the music organizer.
1b. **Specification + codegen** (D-014, D-016) – specification as a YAML description of its own; generators
for TypeScript, Python and the variant interface; switch today's SDKs to generated code; start the common
`core/` (theme computation, checking messages).
2. **Layout** – dock engine (splits, tab groups, resize, drag & drop, persistence).
3. **Level 2 + chrome** – roles, `shell.set`, first shell templates (e.g. “Office” and “Compact”), menu bar,
   ribbon, toolbar, status bar, command palette, context menus.
4. **Data** – data sources in the protocol, Table, Tree, PropertyGrid, charts, editors.
5. **Polish** – protocol inspector, socket/hot reload mode, packaging (`.rpm`, `.deb`, AppImage, `.msi`) via
   the SDK (D-018), further SDKs, further variants (e.g. Qt).

Every phase ends with an example app that runs in `examples/`, in Python **and** TypeScript, and green
conformance tests from `conformance/`.
