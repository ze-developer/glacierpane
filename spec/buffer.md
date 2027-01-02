# Glacierpane buffer – binary format (version 1)

A **buffer** is a memory area of fixed size through which large, rapidly changing data (audio waves, spectra,
measurements) flows past the JSON connection (D-020). The JSON protocol only controls: a component gets the
**name** of a buffer, the host reads the rest from the buffer itself.

A buffer describes itself: the **header** contains everything a reader needs. This document is the only source
for the format (D-014); the Rust implementation is in [`libraries/buffer/`](../libraries/buffer/).

## Where a buffer is stored

The format is a pure sequence of bytes and does not depend on where it is stored:

| Place | Who shares it | Name |
|---|---|---|
| File mapped into memory | different processes (desktop) | File name in the buffer folder |
| Block in the memory of the libraries module (WebAssembly) | Host and libraries in one page (browser: web-standalone; with web the buffers of client audio) | Name in the module's list (`m<n>`); on Android also in the native part of the app (`n<n>`) |
| `SharedArrayBuffer` | Threads in the browser (planned) | Name in a list of the page |

**Libraries module (browser):** `libraries/wasm` – the same libraries (buffer with the feature `in-memory`,
audio), one module per page. The page loads it once (`/glacierpane/libraries.wasm`); everything in the page
shares it (`librariesModule()`, `bufferInBrowser()` in `glacierpane-buffer`). With web the host reads each
name where the buffer is stored: in the module (client audio) or on the server (snapshots over the network).
If a buffer of the kind Growing grows, the writer moves into a larger block and refers to the new one in the
old one; the reader sees the header of the newest one and follows – counters and procedure stay as described.

**Buffer folder (desktop):** `$GLACIERPANE_BUFFER_FOLDER`, otherwise on Linux `/dev/shm/glacierpane-<user>`,
otherwise `<temp>/glacierpane-<user>`.
**Name:** 1–64 characters from `A–Z a–z 0–9 - _`. A reader opens only names, never paths, and only files in
this folder.

In the JSON protocol a buffer appears as `{"$buffer": "<name>"}` (schema: `BufferRef`; today in
`TrendSeries.live`).

## Basic rules

- **One writer, one reader** (`access = 1`). Other kinds of access will get their own values in this field
  later.
- **Nobody waits, there are no locks.** A writer (e.g. an audio thread) must never block, and a crashed
  process must not leave anything locked behind. Synchronization happens only via atomic counters in the
  header.
- **Byte order:** little-endian. All counters are aligned to their size.
- **Data by rows:** a row is a point with `dimensions` values (with 2 dimensions: X, Y, X, Y, …). Type in
  version 1: only `f64`.
- **x rises:** for live lines dimension 0 (x) must rise from row to row (or stay equal). The reader finds the
  visible range by binary search and shows only minimum and maximum per pixel column – otherwise a buffer with
  millions of rows could not be read in every frame.
- **Notification via counters:** the reader looks at a counter whenever it wants (e.g. once per frame). If it
  has not changed, there is nothing to do. There is no message per change.

## Header (256 bytes)

| Byte | Type | Field | Meaning |
|---|---|---|---|
| 0 | 8 × u8 | `id` | `GPBUFFER` (ASCII) |
| 8 | u32 | `version` | `1` |
| 12 | u32 | `header_bytes` | `256` |
| 16 | u32 | `access` | `1` = one writer, one reader |
| 20 | u32 | `kind` | `1` = Complete, `2` = Ring, `3` = Growing (see below) |
| 24 | u32 | `type` | `1` = f64 |
| 28 | u32 | `dimensions` | 1–16 (today usually 2) |
| 32 | u64 (atomic for Growing) | `rows` | Rows per page (Complete), in the ring, or capacity (Growing), ≥ 1 |
| 40 | u64 | `page_bytes` | Distance between two pages = 64 + data, rounded up to 64 |
| 48 | u32 | `pages` | Complete: `3`, Ring and Growing: `1` |
| 52 | u32 | – | 0 |
| 56 | u64 | `total_bytes` | `256 + pages × page_bytes` |
| **64** | | | *– line of the writer: only it writes here –* |
| 64 | u32 atomic | `state` | `1` = writer active, `2` = writer ended |
| 68 | u32 | `write_page` | Complete: page the writer is currently filling |
| 72 | u64 atomic | `counter` | Complete: published generations; Ring and Growing: rows written in total |
| 80 | u64 atomic | `reserved` | Ring: rows the writer is currently writing (up to here) |
| **128** | | | *– shared line –* |
| 128 | u32 atomic | `center` | Complete: bits 0–1 page in the middle, bit 2 = “new” |
| **192** | | | *– line of the reader: only it writes here –* |
| 192 | u32 | `read_page` | Complete: page the reader is currently reading |
| 196 | u32 atomic | `reader` | `0` = free, otherwise process id of the reader (see “Exactly one reader”) |

All other bytes are 0. The lines of the writer, the reader and the shared fields are in 64-byte blocks of
their own so that the two sides do not slow each other down.

Page `i` starts at `256 + i × page_bytes`. A page has a **page header** of 64 bytes (byte 0: u64
`generation`), followed by the data: `rows × dimensions` values.

## Exactly one reader

When opening, a reader enters its process id in `reader` (compare-and-swap from `0`) and sets the field back
to `0` when closing. If there is already a process id, **opening fails** – even if it is its own (the same
buffer twice in the same process is an error). Only if the process entered there is no longer running may a
new reader take over (checked on Linux via `/proc/<pid>`; where that is not possible, the process counts as
alive). Error code in the protocol: `buffer-busy`.

There is only one writer anyway: it creates the file (exclusively).

## Kind 1: Complete (triple buffer)

For data that must **always fit together as a whole** and that the writer writes completely anew every time
(spectrum, a wave as a picture). The reader always sees a complete page, never an old X with a new Y.

There are three pages. At any time each belongs to exactly one role: *writer* (`write_page`), *middle*
(`center`), *reader* (`read_page`). Initially: writer 0, middle 1, reader 2, “new” not set.

**Writer:**
1. Write all data of its page anew (it contains old values), set `generation` in the page header to `counter +
   1`.
2. `old = swap(center, write_page | FRESH)` (Release/Acquire),
   `write_page = old & 3`, `counter += 1` (Release).

**Reader:**
1. If the “new” bit is not set in `center`: nothing new, done.
2. Otherwise `old = swap(center, read_page)` (Release/Acquire), `read_page = old & 3`.
3. The page `read_page` now belongs to the reader alone until it swaps again.

Because writer and reader never use the same page, neither has to wait or repeat. If the writer writes faster
than the reader reads, intermediate states are lost. The reader always gets the newest one.

## Kind 2: Ring (continuous, e.g. oscilloscope)

For data that keeps being added: row `n` (counted from the start) is at position `n mod rows`, the oldest rows
are overwritten. One page; its page header is not used. Data values are read and written as whole 64-bit words
(atomic, without ordering). Every row is consistent in itself, and a section that was read is always a piece
without gaps.

**Writer** (at most `rows` rows at once; from `g = counter`, `k` rows):
1. `reserved = g + k`, then a release fence.
2. Write rows `g … g+k-1`.
3. `counter = g + k` (Release).

**Reader** (the last `n` rows):
1. `e = counter` (Acquire), copy rows `max(0, e-n) … e-1`.
2. Acquire fence, then `r = reserved`.
3. Only copied rows `≥ r - rows` are valid; earlier ones may already have been overwritten by the writer and
   are discarded.

## Kind 3: Growing (recording, audio file)

For data that keeps being added and is **not** deleted. Rows are only appended; a row below `counter` never
changes again.

**Writer:** write rows from `counter` on, then increase `counter` (Release).
If the capacity (`rows`) is not enough, the buffer grows – the data stays where it is, nothing is copied:
1. extend the file to `256 + 64 + new_rows × dimensions × 8` (rounded up to 64) and map it anew itself,
2. adjust `page_bytes` and `total_bytes` in the header,
3. `rows = new_rows` (Release).
Recommended: at least double it, so that this is rarely necessary. On Linux (`/dev/shm`) empty parts of the
file take no memory.

**Reader:** `n = counter` (Acquire). If `n` is larger than the mapped capacity, read `rows` (Acquire) and map
the file anew. Then the rows `0 … n-1` are valid and stay valid. The file may be longer than `rows` requires
(it is extended before `rows` is increased).

## Lifetime

The writer creates the buffer (create the file, write the header, `state = 1`) and sets `state = 2` when it
ends. Then it deletes the file. On Linux the mapping of the reader stays valid until the reader closes it.

The name starts with the process id of the writer (`p<pid>-…`). If a writer is killed and cannot clean up, the
next writer, when creating a buffer, removes all buffers whose writer process is no longer running (on Linux;
elsewhere they stay until the restart or until the folder is emptied).

## Later (not in version 1)

Further types (`f32`, `i16` …), a kind “any” that names the changed rows, a source that delivers condensed
data on request (for data that does not fit into memory), several readers, labels and units of the dimensions
in the header.
