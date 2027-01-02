# Libraries

Additions that apps can use next to their SDK (D-020). Not every library has fast data (music info, drives do
not). Libraries do not give fast data to the app but write it into **buffers** (`spec/buffer.md`); the app
only passes the name on to a component. Libraries run as a process of their own, controlled with a few JSON
messages.

| Folder | Content |
|---|---|
| `buffer/` | Rust: write and read buffers; `glacierpane-buffer-probe` (test signals), `glacierpane-buffer-bridge` (for the development host); `typescript/` (package `glacierpane-buffer`): `TestSignal.start()` – Node: program, browser: WebAssembly |
| `audio/` | Library and program `glacierpane-audio`: decode audio files (mp3, flac, wav, ogg, m4a …), play them, wave/spectrum/history as buffers. Wrappers **server audio** (sound from the app's computer) for Python (`python/glacierpane_serveraudio`) and TypeScript (`typescript/`, package `glacierpane-serveraudio`). Sound at the user's place: `ClientAudio` from the SDK, the host starts the same program for it (D-030). Protocol: [`audio/PROTOCOL.md`](audio/PROTOCOL.md) |
| `musicinfo/` | Program `glacierpane-musicinfo`: details of music files (tags, duration; if something is missing, from folder and file names), search folders with a cache, covers from tags, folder or internet (MusicBrainz, Cover Art Archive). Protocol: [`musicinfo/PROTOCOL.md`](musicinfo/PROTOCOL.md) |
| `wasm/` | One WebAssembly module per browser page with the libraries that exist there: buffers (in memory, snapshots, test signal) and audio (`ClockService` for client audio). Built by `scripts/current.sh`, delivered as `/glacierpane/libraries.wasm` |
| `drives/` | Program `glacierpane-drives`: inserted removable media (USB sticks, memory cards) with size and free space, message when plugged in or out (Linux, Windows); quick formatting and naming (Linux, via udisks). Protocol: [`drives/PROTOCOL.md`](drives/PROTOCOL.md) |
| `cloudstorage/` | Program `glacierpane-cloudstorage`: read files in a cloud storage and write them **conditionally** (only if the revision is still right), login without a secret (OAuth with PKCE). Provider today: Dropbox, others with the same interface. Building block `account` per language: choose a provider, log in, remember the access – the same for all apps (D-058). `CloudFile` and `LocalFile`: sync one file, also offline (D-069). Plus `glacierpane-dropbox-mock` for testing without an account. Protocol: [`cloudstorage/PROTOCOL.md`](cloudstorage/PROTOCOL.md) |
| `foldersync/` | Program `glacierpane-foldersync`: sync a local folder with a folder in the cloud storage, even after offline changes on several devices; the **app merges** (otherwise a conflict copy) and decides when a folder or many files are missing; everything remembered is in a base the app chooses (D-048, D-082). Protocol: [`foldersync/PROTOCOL.md`](foldersync/PROTOCOL.md) |
| `pdf/` | Program `glacierpane-pdf`: draw PDF pages as an image, read text with position and font size, find barcodes (D-062). Protocol: [`pdf/PROTOCOL.md`](pdf/PROTOCOL.md) |

Structure of a library: the program in Rust (`src/`), per language a thin wrapper (`python/<name>/`,
`typescript/`) that starts and controls it. Where no processes run (Android), the app runs the command loop of
the library as a thread (today `cloudstorage` and `pdf`, `program::operate`); the wrapper then uses
`startProgram` of the page (D-053). The examples find the wrappers via `scripts/run-example.sh` (Python) or
the pnpm workspace (TypeScript).

Every wrapper says with `available` (Python: `available()`) whether the library exists here.

Checking: `just test` (includes `cargo test` of every library).

Look at the test signal (without a source of your own):

```bash
just probe   # builds if necessary and prints {"wave": …, "spectrum": …, "recording": …}
```
