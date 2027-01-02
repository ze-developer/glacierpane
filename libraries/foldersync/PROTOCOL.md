# glacierpane-foldersync – protocol

`glacierpane-foldersync` is a process of its own (D-020). It syncs **local folders** with **folders in the
cloud storage** (via the library `cloudstorage`, today Dropbox). Every device may make changes offline;
syncing merges them, and nothing gets lost (D-048, D-082). Other remotes will come later (e.g. a second device in the
same network), with the same method.

Wrappers: `python/glacierpane_foldersync` and `typescript/` (package `glacierpane-foldersync`).
Program: `$GLACIERPANE_FOLDERSYNC`, otherwise `$GLACIERPANE_TARGET/release/glacierpane-foldersync`.

## Method

- The cloud storage holds **one** version per file. Writing is always **conditional** (revision, see
  `cloudstorage/PROTOCOL.md`). If another device has written in the meantime, the file is looked at again and
  it starts over (up to five times).
- For each file the device remembers the version on which it last agreed with the cloud storage: its content, and size,
  time, checksum and revision on both sides.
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

- **Merging** is done by the app: it gets this version as `base` (`null` if there is none, e.g. newly created on both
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
- **Offline, login required, slowed down:** no error; the sync stops (`aborted` in the report). What is already done stays done, the
  rest follows next time. There is no queue: the next sync sees by itself what has changed.
- Names from the cloud storage that would write outside the folder (`..`, absolute) or that the system cannot save
  (`Was?.txt` on Windows) are in `errors`; the file stays in the cloud storage. Two local files that differ only in upper
  and lower case are not synced (Dropbox takes them for the same one). Links are not followed and not synced.
- What cannot be read at the moment (no permission, broken drive) is in `errors` and stays untouched there.
- Only one sync at a time runs with a base, also with several programs: otherwise error `busy`.

## The base

Everything that has to be remembered is in the base, a folder the app chooses, e.g. in its data folder. The synced
folders contain only the files of the user. Several apps may sync the same local folder, each with a base of its own.

```
settings.json            limits for many_files_missing
locals.json              { "<id>": { "path" } }
remotes.json             { "<id>": { "name", "local": "<id>", "provider", "path", "account" } }
foldersync.sqlite        log of all changes
local/<id>/              local folder, if the app names none of its own
remote/<id>/
    remote/              all files as they were last seen in the cloud storage
    remote_state.json    size, time, hash and revision of them
    local_state.json     size, time and hash of the local files at the last sync
```

- Every remote folder belongs to exactly one local folder. A local folder can have several remote folders; each has its
  own memory.
- Ids are made by the library: 16 random letters and digits, never one that is already in use. `name` is any text for the
  user.
- The access is **not** stored here; the app gives it with every `sync`.
- Both state files contain `saved_at` and `last_full_sync`. These times are only for showing.
- **The log never decides anything** and never gets shorter by itself (`changes.delete`).

## Problems: the app decides

If something looks like a mistake, `sync` answers with an error **before any file is changed**, and does so each time until
the app has done something about it. Other remote folders are not affected. Only if it happens in the middle of a sync (drive
removed, log not writable), some files may already be done; then `details` has `started: true`.

| `code` | When | `details` | What the app can do |
|---|---|---|---|
| `local_folder_missing` | a local folder is not there although this or another remote folder knows files in it, e.g. the drive is not connected. Also if it disappears during the sync; then it stops | `remote`, `path` | try again; `local.set`; `remote.reset` for all its remote folders: download everything again |
| `remote_folder_missing` | a known remote folder is not there | `remote` | try again; `remote.set`; `remote.reset`: upload everything again |
| `many_files_missing` | known files are missing on one side and would be deleted on the other: more than 10 **and** more than 20 % (`limits.set`), or all | `remote`, `known` (count), `missingLocal`, `missingRemote` (paths) | `sync` with `confirmDeletions` (valid only for these files) or with `manyMissing` |
| `wrong_account` | the access belongs to another account than so far | `remote`, `known`, `current` | other access; `remote.reset`: start over with this one |
| `state_damaged` | a state file cannot be read; without `remote` in `details` it is `settings.json`, `locals.json` or `remotes.json` | `remote`, `path` | `remote.reset`; without `remote`: `lists.reset` and add the folders again |
| `database_damaged` | the log is missing or cannot be read. It is looked at completely once per `open` | `path` | `database.reset` |
| `folders_overlap` | this local folder is the same as another one, inside it or around it (real paths, without links); also when adding | `paths` | `local.set`, `local.remove` |
| `base_inside_folder` | the base is inside this local folder; also when adding | `base`, `path` | as above, or another base |

Fewer missing files are taken for deleted and deleted on the other side. After `remote.reset` a sync is like the first one:
both sides get what they are missing, files with different contents are merged, nothing is deleted.

## Commands (app → folder sync)

Reply as with `cloudstorage`: `{"re", "ok", "result"}` or `"error": {"message", "code", "details"}`. Further codes: those of
`cloudstorage`, `busy`, `unknown_id`.

| `op` | Fields | Result |
|---|---|---|
| `open` | `base` (folder; is created) | `{base}` |
| `list` | – | `{locals: {id: {path}}, remotes: {id: {name, local, provider, path, account, folder}}}`; `folder`: its folder in the base |
| `lists.reset` | – replace those of `settings.json`, `locals.json` and `remotes.json` that cannot be read. Without one of the two lists the remote folders and what was seen of them are forgotten; the files of the user stay, also in `local/` | – |
| `limits.set` | `files`, `percent` (both optional) | – |
| `local.add` | `path` (optional, absolute; default: in the base) | `{id, path}` |
| `local.set` | `local` (id), `path` – the folder is somewhere else now | – |
| `local.remove` | `local` – only the entry, the files stay; not while a remote folder belongs to it | – |
| `remote.add` | `name`, `local` (id), `provider`, `path` (default: root) | `{id}` |
| `remote.set` | `remote` (id), `name`, `path` (optional) | – |
| `remote.reset` | `remote` – forget what was seen | – |
| `remote.remove` | `remote` – the entry and `remote/<id>/` in the base; the files on both sides and the log stay | – |
| `sync` | `remote`, `access` (from `cloudstorage`), `merge` (`true`: the app merges, otherwise conflict copies), `files` (optional: only these, relative), `manyMissing`: `raise` (default), `delete` (delete them on the other side too), `restore` (delete nothing, bring every missing file back), `confirmDeletions` (paths) | report |
| `status` | `remote`, `files` (optional) | `{files: [{path, state, size}]}` without asking the cloud storage; `state`: `synced`, `changed`, `new`, `deleted` |
| `changes` | `remote`, `path`, `limit` (default 1000), all optional | `{changes: […]}`, newest first |
| `changes.delete` | `before` (ISO 8601, UTC), `remote` (optional) | `{deleted}` – count |
| `database.reset` | – delete the log and start an empty one | – |
| `merge.result` | `request`, `data` (Base64) **or** `data: null` (cannot) **or** `error` | – (reply to the message `merge`) |
| `quit` | – | ends the program |

A change: `{id, time, sync, remote, side, path, event, old, new}`; `sync` is the number of the sync, `side` is `local` or
`remote`, `old` and `new` are `{size, modified, hash, revision}`. What was **seen** before the sync: `seen_new`,
`seen_changed`, `seen_missing`. What was **done** on this side: `created`, `updated`, `deleted`, `merged`, `conflict_copy`.
`confirmed`: the app has agreed to this deletion.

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
