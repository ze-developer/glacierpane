# Data blocks (D-032)

A **data block** is a set of bytes that an app gives to the host from its memory – for example an audio file
it holds in RAM and that the host is to play at the user's place (`audio.open` with `blob`). The bytes do not
go through the JSON protocol; it contains only the **name** (`BlobName`: 1–64 characters from `A–Z a–z 0–9 -
_`).

Capability in the host's `hello`: `blobs`.

## Where a data block is stored

| Environment | Place | Who writes | Who reads |
|---|---|---|---|
| Desktop, development, web | File `<buffer folder>/data/<name>` (on Linux in `/dev/shm`, i.e. in RAM) | the app's SDK | the host or its server part |
| web-standalone (everything in the browser) | List of the page (`__glacierpaneBrowserHost.storeBlob`) | the app's SDK | the host in the same page |

Buffer folder as in [`buffer.md`](buffer.md): `$GLACIERPANE_BUFFER_FOLDER`, otherwise
`/dev/shm/glacierpane-<user>` (Linux), otherwise `<temp>/glacierpane-<user>`.

## Rules

- **Immutable:** a block is written completely once (the file first under another name, then renamed) and not
  changed afterwards.
- **Lifetime:** the app releases it when it no longer needs it; its SDK deletes all its own blocks when the
  app ends. Whatever is still open for reading after that, the host reads to the end.
- **Names:** `d<process id>-<counter>`; every SDK may remove blocks of processes that are no longer running
  when it creates one.
- A reader opens only names in this folder, never paths.
