# glacierpane-drives – protocol

`glacierpane-drives` is a process of its own (D-020). The app starts it and controls it with JSON lines via
stdin/stdout. It finds inserted **removable media** – USB sticks, USB hard disks, memory cards – and reports
when one comes or goes.

Wrappers: `python/glacierpane_drives` and `typescript/` (package `glacierpane-drives`).
Program: `$GLACIERPANE_DRIVES`, otherwise `$GLACIERPANE_TARGET/release/glacierpane-drives`.

- **Linux:** mounted file systems from `/proc/self/mountinfo` whose device is connected via USB, is a memory
  card or counts as “removable”. Name from `/dev/disk/by-label` (otherwise the name of the folder), id from
  `/dev/disk/by-uuid`. Mounting does not happen here but, as usual, by the desktop (GNOME, KDE …) when the
  medium is plugged in.
- **Windows:** drives of the type “removable disk” and hard disks on USB, never the system drive; id from the
  serial number of the volume.
- **Kind** (`kind`), the same everywhere: `stick`, `card`, `disk`. A stick is what reports itself as
  removable; hard disks and SSDs do not. The few sticks that do not either count as `disk` and are thus
  protected. A card reader on USB is recognized by its model name, otherwise the card counts as `stick`.

## Commands (app → drives)

Reply: `{"re": id, "ok": true, "result": …}` or `{"re": id, "ok": false, "error": {"message": "…"}}`.

| `op` | Fields | Result |
|---|---|---|
| `list` | `extra` (folders, optional) | `{drives: [medium …]}` |
| `watch` | `extra`, `interval` (ms, default 1000) | like `list`; afterwards messages `changed` as soon as a medium comes, goes or is renamed |
| `unwatch` | – | no more messages |
| `format` | `path` (of a reported medium), `label`, `filesystem` (`vfat`/`exfat`, otherwise as before), `allowDisk` (default `false`), `extra` | `{drive: medium}` – the medium afterwards (new `id`, possibly new `path`); the reply comes only when it is done |
| `label` | `path`, `label`, `filesystem`, `extra` | `{label, filesystem}` – which name `format` would result in |
| `quit` | – | ends the program (also when stdin ends) |

`extra`: folders that are treated like a medium (file system `"folder"`) – for trying things out without a
stick.

### Formatting

Quick: a new, empty file system; the old data is not overwritten but can no longer be reached. Only a medium
that the program itself reports as a removable medium (`canFormat`) is formatted, never an arbitrary path.

**Hard disks are protected:** `canFormat` is `false`, and `format` refuses unless the app sends `allowDisk:
true`. The program never reports built-in drives, so they cannot be formatted even with that.

- **Linux:** via udisks2 (`busctl`): unmount, `Block.Format`, mount again. For removable media of the
  logged-in session udisks needs no password; otherwise polkit asks.
- **Name:** FAT at most 11 characters, upper case, only ASCII (Ä → AE …); exFAT at most 15 characters.
- **Extra folder:** the content is deleted (for trying things out).
- **Windows:** `FormatEx` from `fmifs.dll`, like the Explorer. First without administrator rights; if Windows
  refuses, it asks the user (UAC), and the program starts once more for this. Immediately before, it checks
  every time whether the same removable disk is still behind the letter (serial number).
  Windows creates FAT32 only up to 32 GB; larger media get exFAT.
- **macOS:** not yet (`canFormat: false`, `format` answers with an error).

## Messages (drives → app)

| `event` | Fields |
|---|---|
| `hello` | `name`, `version` |
| `changed` | `drives` – the complete new list |

## Medium

| Field | |
|---|---|
| `id` | stable id, the same even after plugging in again (`uuid:…`, `serial:…`, `folder:…`; without a UUID `device:/dev/…`) |
| `name` | label of the volume, otherwise the name of the folder |
| `path` | where it is mounted |
| `device`, `filesystem` | z. B. `/dev/sdb1`, `vfat` |
| `kind` | `stick`, `card`, `disk` (hard disk, SSD) or `folder` (`extra`) |
| `total`, `free` | bytes; `free` = free for the user |
| `readOnly` | mounted read-only |
| `canFormat` | can be formatted with `format`; always `false` for `disk` (see `allowDisk`) |
