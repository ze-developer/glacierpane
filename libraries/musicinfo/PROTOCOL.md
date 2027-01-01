# glacierpane-musicinfo – protocol

`glacierpane-musicinfo` is a process of its own (D-020). The app starts it and controls it with JSON lines via
stdin/stdout. It reads details of music files – locally from the tags (ID3, Vorbis, MP4 …) and from folder and
file names – and looks for covers in the folder, in the files and on the internet.

Wrappers: `python/glacierpane_musicinfo` and `typescript/` (package `glacierpane-musicinfo`).
Program: `$GLACIERPANE_MUSICINFO`, otherwise `$GLACIERPANE_TARGET/release/glacierpane-musicinfo`.

Every request runs in a thread of its own; so replies can come in a different order than the requests (the
`id` assigns them).

## Commands (app → music info)

Reply: `{"re": id, "ok": true, "result": …}` or `{"re": id, "ok": false, "error": {"message": "…"}}`.

| `op` | Fields | Result |
|---|---|---|
| `read` | `path` | a **track** (see below) |
| `scan` | `roots` (folders), `cache` (file, optional) | `{tracks: [track …]}` – all music files below the folders (mp3, flac, ogg, opus, m4a, aac, wav, wma, aiff; except hidden folders). With `cache`, unchanged files (same size and modification time) are not read again; the file is written anew afterwards. Messages `progress` on the way. |
| `cover` | `files` (files of an album), `out` (folder), `size` (pixels, default 300) | `{file, source}` – cover from the tags (“embedded”) or an image in the folder of the files (“folder”: first `cover`, `folder`, `front` …, otherwise any image), scaled down to a square JPEG in `out`. If it already exists (“saved”), it is not created again; if the files or their folder change, it is searched again. No cover: `file` is `null` (this is remembered too). |
| `cover.online` | `artist`, `album`, `out`, `size` | `{file, release}` – looks for the album at MusicBrainz and fetches the cover from the Cover Art Archive (at most about one request per second to MusicBrainz). If the image is already in `out`, it does not ask (`release` is then empty). Nothing found: `file` is `null`; network error: `ok: false`. Only artist and album name are transmitted. |
| `genre.online` | `artist`, `album` | `{genres: [text …]}` – at most three genres (most frequent first, lower case as at MusicBrainz, e.g. `"latin rock"`): those of the release group, otherwise those of the artist. Empty = nothing found; network error: `ok: false`. 2–3 requests, each at most about one per second. |
| `quit` | – | ends the program (also when stdin ends) |

## Messages (music info → app)

| `event` | Fields |
|---|---|
| `hello` | `name`, `version` – after the start |
| `progress` | `request` (id of the `scan` request), `found` (files found), `read` (of these, read) – at most about 5 times per second |
| `error` | `message` – e.g. not valid JSON |

## Song

| Field | |
|---|---|
| `path`, `size` (bytes), `mtime` (seconds since 1970) | file |
| `duration` | seconds or `null` |
| `title`, `artist`, `albumArtist`, `album`, `genre` | text or `null` |
| `track`, `disc`, `year` | number or `null` |
| `hasCover` | an image is in the tags |
| `guessed` | fields that do not come from tags but were guessed from the path: file name “01. Title”, “01 - Title”, “Band - Title”; folder “Band - Album”, “Album (1971)”, “Band/Album/”, “…/Album/CD1/”. Folders from `roots` never count as an album or band. |
