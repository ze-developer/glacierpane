# glacierpane-foldersync – protocol

`glacierpane-foldersync` is a process of its own (D-020). It syncs a **local folder** with a **folder in the
cloud storage** (via the library `cloudstorage`, today Dropbox). Every device may make changes offline;
syncing merges them, and nothing gets lost (D-048). Other remotes will come later (e.g. a second device in the
same network), with the same method.

Wrappers: `python/glacierpane_foldersync` and `typescript/` (package `glacierpane-foldersync`).
Program: `$GLACIERPANE_FOLDERSYNC`, otherwise `$GLACIERPANE_TARGET/release/glacierpane-foldersync`.

## Method

- The cloud storage holds **one** version per file. Writing is always **conditional** (revision, see
  `cloudstorage/PROTOCOL.md`). If another device has written in the meantime, the file is looked at again and
  it starts over (up to five times).
- For each file the device remembers the **base**: the version on which it last agreed with the cloud storage
  (content, revision, size and time of the local file).
  So the following holds:

  | here | there | result |
  |---|---|---|
  | unchanged | unchanged | nothing (only one request: the list) |
  | changed / new | unchanged | upload (only if the base is still there) |
  | deleted | unchanged | delete there (only if the base is still there) |
  | unchanged | changed / new | download |
  | unchanged | deleted | delete here |
  | changed | changed | same content → only remember; otherwise **`merge(base, local, remote)` of the app** |
  | deleted | changed | download (the change wins) |
  | changed | deleted | upload again (the change wins) |

- **Merging** is done by the app: it gets the base (`null` if there is none, e.g. newly created on both
  devices), the local and the remote version, and returns the result. It is written here and uploaded with the
  revision of the remote version; the remote version becomes the new base. If uploading fails, the next round
  merges with it as the base.
- **If the app cannot** (it answers with `data: null` or has no `merge`): the remote version wins, the local
  one stays next to it as a **conflict copy** – `Note (conflict 2026-12-16 140300).txt` –, also in the cloud
  storage, so that the other devices see it.
- Whether a local file has changed is decided first by size and modification time, and if they differ by the
  content (SHA-256). In the cloud storage the revision decides; the checksum of the provider recognizes equal
  contents without downloading.
- Locally a file is only replaced if it is still as it was just seen; if the app is writing at that moment,
  the file has its turn again in the next round. It is first written next to it, then renamed.
- **Offline, login required, slowed down:** the sync stops (`aborted`); what is already done stays done, the
  rest follows next time. There is no queue: the next sync sees by itself what has changed.
- **State:** `state` (default `local/.foldersync/<remote>/`): `status.json` and the base of each file below
  `base/`. `.foldersync` is never synced. If the state belongs to another remote, `open` rejects it.
- **Nothing is deleted by mistake:** the state remembers the account (`id` from `cloudstorage`). With another account
  it starts without a base: both sides only get what they are missing. What cannot be read at the moment (no
  permission, broken drive) is reported in `errors` and stays untouched there. If the state is stored elsewhere and the
  folder is suddenly completely empty (drive not mounted), everything is fetched again.
- Names from the cloud storage that would write outside the folder (`..`, absolute) are rejected. Two local
  files that differ only in upper and lower case are not synced (Dropbox takes them for the same one).
- Not protected: two programs that sync the same local folder with the same state **at the same time**. An app
  therefore opens a folder only once.

## Commands (app → folder sync)

Reply as with `cloudstorage`: `{"re", "ok", "result"}` or `"error": {"message", "code"}`.

| `op` | Fields | Result |
|---|---|---|
| `open` | `local` (folder), `access` (access from `cloudstorage`), `remote` (folder there, default root), `state` (optional), `files` (optional: only these files, relative) | `{remote}` – identifier, e.g. `dropbox:/Notes` |
| `sync` | `merge` (`true`: the app merges, otherwise conflict copies) | report |
| `status` | – | `{files: [{path, state, size}]}` without asking the cloud storage; `state`: `synced`, `changed`, `new`, `deleted` |
| `merge.result` | `request`, `data` (Base64) **or** `data: null` (cannot) **or** `error` | – (reply to the message `merge`) |
| `quit` | – | ends the program |

At most one `sync` runs at a time.

## Messages (folder sync → app)

| `event` | Fields |
|---|---|
| `hello` | `name`, `version` |
| `progress` | `path`, `action`: `upload`, `download`, `merge`, `delete-local`, `delete-remote` |
| `merge` | `request` (number), `path`, `base` (Base64 or `null`), `local`, `remote` (Base64) – the app answers with `merge.result`; the sync waits for it (at most 30 minutes) |

## Report

| Field | |
|---|---|
| `uploaded`, `downloaded`, `merged` | paths (relative) |
| `conflictCopies` | names of the conflict copies |
| `deletedLocal`, `deletedRemote` | paths |
| `errors` | `[{path, message}]` – these files have their turn again next time |
| `unchanged` | count |
| `aborted` | `null` or `{message, code}` (`network`, `auth`, `rate_limited`) |
