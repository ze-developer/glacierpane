# glacierpane-cloudstorage – protocol

`glacierpane-cloudstorage` is a process of its own (D-020). The app starts it and controls it with JSON lines
via stdin/stdout. It reads files in a cloud storage and writes them **conditionally**: only if the file still
has the revision the app knows (or does not exist yet). So no device overwrites the change of another one
unnoticed (D-048). Merging does not happen here but in `libraries/foldersync` or in the app.

Provider today: **Dropbox**. Others (WebDAV, Google Drive, OneDrive …) will come with the same interface
(`Provider` in `src/lib.rs`); apps change nothing for that except the access.

Wrappers: `python/glacierpane_cloudstorage` and `typescript/` (package `glacierpane-cloudstorage`).
Program: `$GLACIERPANE_CLOUDSTORAGE`, otherwise `$GLACIERPANE_TARGET/release/glacierpane-cloudstorage`.
On Android the same command loop (`program::operate`) runs as a thread in the app; the TypeScript wrapper then
uses `__glacierpaneBrowserHost.startProgram` instead of a process (D-053).
The library only goes online when the app asks for it (D-026).

## Commands (app → cloud storage)

Reply: `{"re": id, "ok": true, "result": …}` or `{"re": id, "ok": false, "error": {"message": "…", "code":
"…"}}`.

| `op` | Fields | Result |
|---|---|---|
| `providers` | – | `{providers: [{id, name}]}` – providers to choose from, the first one is the default; works without a network and without a login |
| `login.start` | `provider` (default: the first one), `appKey` (required: the app's own app key at this provider), `redirect` (default `false`; `true` or `"app"`) | `{url, redirectUri}` – address for the user; with `redirect: "app"` the browser then opens the app via the scheme of `redirectUri`, the app gives the address to `login.finish`; with `redirect: true` the provider then sends the browser to this program (error if no port is free: then without `redirect`) |
| `login.wait` | – | only after `login.start` with `redirect`: waits until the browser comes back (at most 10 minutes), then like `login.finish` |
| `login.cancel` | – | `{}` – ends the login that was started; a waiting `login.wait` ends with an error |
| `login.finish` | `code`: shown to the user by the provider – or the whole address the browser was sent to (the redirect did not arrive: too late, other computer) | `{access: access, account: {id, name, email} \| null}`; connected afterwards |
| `connect` | `access` (access) | `{}` – checks nothing online; errors come with the first request |
| `account` | – | `{id, name, email}`; `id` stays the same for an account |
| `info` | `path` | `{entry: Entry \| null}` |
| `list` | `path` (default: root), `recursive` (default `false`) | `{entries: [entry …]}` |
| `read` | `path`, `file` (optional: save there instead of `data`) | `{entry, data}` (Base64) or `{entry}` |
| `write` | `path`, `data` (Base64) **or** `file`; `ifRevision` **or** `ifAbsent: true` | `{entry}` – missing folders are created |
| `delete` | `path`, `ifRevision` (optional) | `{}` |
| `hash` | `data` or `file` | `{hash}` – checksum like `entry.hash`, computed locally |
| `quit` | – | ends the program (also when stdin ends) |

Paths are the same for all providers: `/Folder/File.txt`, root `""` or `/`.
What the root is depends on the access (Dropbox with “App folder”: `Apps/<name of the app>`).
Dropbox does not distinguish upper and lower case.

### Errors (`code`)

| `code` | Meaning | What the app does |
|---|---|---|
| `not_found` | the file/folder does not exist | |
| `conflict` | the condition is not met: somebody else has written in the meantime | read again, merge, try again |
| `auth` | access invalid or revoked, or the Dropbox app lacks a permission (the message names it) | log in again; if a permission is missing, first set it in the app console |
| `network` | offline, timeout | again later |
| `rate_limited` | too many requests; `retryAfter` seconds | wait (the program itself waits for short times) |
| `other` | everything else (`message`) | show it |

## Messages (cloud storage → app)

| `event` | Fields |
|---|---|
| `hello` | `name`, `version` |
| `error` | `message` – the line was not JSON |

## Entry

| Field | |
|---|---|
| `path` | as the provider shows it, starts with `/` |
| `folder` | `true` for folders |
| `revision` | revision of the file (folder: `null`); changes with every write |
| `size` | Bytes |
| `modified` | last change according to the server, ISO 8601 (UTC) |
| `hash` | checksum in the manner of the provider (Dropbox: `content_hash`) |

## Account: choosing the provider and logging in (D-058)

Apps do not build choosing, logging in and remembering the access themselves. `account` in the wrappers does
that, the same in both languages – including an interface made of level 0 components of the SDK:

| | TypeScript (`glacierpane-cloudstorage/account`) | Python (`glacierpane_cloudstorage.account`) |
|---|---|---|
| open | `await CloudAccount.open(app, {…})` | `CloudAccount(app, …)` |
| card for the settings | `cloud.card({ note, children })` | `cloud.card(*children, note=…)` |
| state | `available`, `connected`, `name`, `provider`, `account` | likewise |
| files | `cloud.storage` (`Cloudstorage`) | `cloud.storage` |
| log out, end | `disconnect()`, `close()` | likewise |

`account` stores the access under the name `cloud` in the data of the app (`app.save`). It is valid only for
the app key (`appKey`) that was used to log in; after a change you have to log in again.

**Own app key (D-080):** every app names its own in `appKeys` (`app_keys`), e.g. `{ dropbox: "…" }`; Glacierpane has none.
Without one `CloudAccount` reports an error. Only providers with a key are offered. The key is not secret.

**New provider:** implement `Provider`, enter it in `PROVIDER` and `connect` (`src/lib.rs`) and in
`login.start` (`src/program.rs`). An app offers it as soon as it names its app key there. If it does not log in via the
browser (e.g. WebDAV with address and password), `account` needs a form for that once – also only here.

## Access

`{"provider": "dropbox", "appKey": "…", "refreshToken": "…"}` – permanent, the app remembers it (e.g.
`app.save`). It contains a secret: treat it like a password. The program fetches short-lived access tokens
itself and renews them when needed.

## Dropbox

- **Create an app** (once, by the developer of the app): https://www.dropbox.com/developers/apps → “Scoped
  access”, “App folder”; permissions `files.content.read`, `files.content.write` (these include
  `files.metadata.read` and the preset `account_info.read`). The **app key** is on the page of the app; this
  library does not need a secret (app secret).
- **Login:** OAuth 2 with PKCE, without an app secret. Three ways:
  - *With a redirect* (`redirect: true`, then `login.wait`): the app opens the address in the browser (host:
    `url.open`). After the user has agreed, Dropbox sends the browser to `http://localhost:<port>/dropbox`;
    this program listens there (only on its own computer, only during the login, at most 10 minutes, accepts
    only the reply with the matching `state`). For this, `http://localhost:53682/dropbox` must be entered
    under “Redirect URIs” in the app console; for localhost Dropbox accepts any port, the program takes a free
    one.
    Works only if the browser runs on the same computer as the app.
  - *With a return to the app* (`redirect: "app"`, Android, D-064): Dropbox opens `db-<app
    key>://2/token?code=…&state=…`; the app must have registered the scheme (`urlSchemes`). If Dropbox reports
    “Invalid redirect_uri”, exactly `db-<app key>://2/token` belongs under “Redirect URIs” in the app console.
  - *With a code*: Dropbox shows the user a code which they copy into the app (`login.finish`). Always
    possible, even if the app runs on another computer. A new Dropbox app is in the state “development” and
    only enabled for a limited number of users; for more the developer applies for “production” at Dropbox.
- **Conditional writing:** `files/upload` with `mode: update` and the revision (`strict_conflict`); `ifAbsent`
  → `mode: add`. Single files up to 150 MB.
- **Deleting with a revision:** first look, then `files/delete_v2` with `parent_rev`.
- **Repeating:** on 401 once with a new access token, on 429/503 after `Retry-After` (up to 15 s), on 5xx
  twice after a short time.

## A synced file (D-069)

Not part of the protocol but a ready-made part of the wrappers: `CloudFile` (in the cloud storage, with a copy
for offline use) and `LocalFile` (on the device). In Python they have the same names and wait for the network,
so call them in `Work`. The account is `CloudAccount` (above) or anything with `storage`.

```ts
const file = new CloudFile(app, cloud, "/list.txt", { merge: (mine, other) => … });
let content = await file.read();       // offline: the copy on this device
content = await file.write(fresh);       // may merge: the result counts
const different = await file.sync();     // new content or null
file.status;                          // {state: "synced" | "offline" | …, at, pending}
```

`merge` returns `null` if it does not work. Then our own version lies next to it, and `ConflictError.savedAs`
gives its name.

## Mock (trying out and testing without an account)

`glacierpane-dropbox-mock [port]` is a mock Dropbox on 127.0.0.1 (files only in memory). It prints
`GLACIERPANE_DROPBOX_BASE=http://127.0.0.1:…`; with this environment variable the program sends all requests
there. Its login page always shows the code `mock-code` (with `redirect` it immediately redirects with this
code); the app key can be anything. The tests (`cargo test`) use it too (`mock.rs`).

```bash
"$GLACIERPANE_TARGET/release/glacierpane-dropbox-mock" 47811 &
GLACIERPANE_DROPBOX_BASE=http://127.0.0.1:47811 just run notes py
```
