# glacierpane-audio – protocol

`glacierpane-audio` is a process of its own (D-020), controlled with JSON lines via stdin/stdout. The samples
never go through the app: wave, spectrum and history are in buffers (`spec/buffer.md`), whose names the app
gives to charts.

Who starts the program determines where the sound plays (D-030):
- **Server audio:** the app, via the wrappers `python/glacierpane_serveraudio` (`ServerAudio`) and
  `typescript/` (package `glacierpane-serveraudio`) – sound from the app's computer.
- **Client audio:** the host, when the app sends `audio.*` (`ClientAudio` in the SDK) – sound at the user's
  place. The host translates `audio.open` → `open` etc.

The library does the work (`src/lib.rs`, `Service`); `src/main.rs` only reads and writes the lines.
Program: `$GLACIERPANE_AUDIO`, otherwise `$GLACIERPANE_TARGET/release/glacierpane-audio` (the host
additionally looks next to its own binary).


Formats: MP1/MP2/MP3, AAC and ALAC (MP4/M4A), FLAC, Vorbis (Ogg), WAV, AIFF, CAF, MKV. **Not:** WMA, Opus,
APE, WavPack – `open` then says what it is (“glacierpane-audio cannot play WMA (Windows Media)”).

## Commands (app → audio)

Every command has an `id`; the reply is `{"re": id, "ok": true, "result": …}` or `{"re": id, "ok": false,
"error": {"message": "…"}}`.

| `op` | Fields | Result |
|---|---|---|
| `open` | `path` or `blob` (name of a data block, spec/datablocks.md), `analysis` (default `true`) | `{sampleRate, channels, duration (s, or null), output ("sound" or "muted (reason)"), buffers: {wave, spectrum, history}}` – closes a file opened before. With `analysis: false` it only plays: no buffers, `buffers` is `null` (e.g. for a music player; the history would otherwise grow every second). |
| `play` | – | plays (from the beginning again after the end) |
| `pause` | – | pauses |
| `stop` | – | stops and jumps to the beginning |
| `seek` | `seconds` | jumps to this position in the file |
| `close` | – | closes the file; its buffers are ended and deleted |
| `quit` | – | ends the program (also when stdin ends) |

## Messages (audio → app)

| `event` | Fields |
|---|---|
| `hello` | `name`, `version` – after the start |
| `position` | `seconds` (position in the file), `duration`, `playing` – on changes, at most about 10 times per second |
| `ended` | – the file has been played to the end |
| `error` | `message` – e.g. not valid JSON |

## Buffers

| Name | Kind | x | y |
|---|---|---|---|
| `wave` | Ring, 2 s | playing time in s | signal, average of the channels (−1 … 1) |
| `spectrum` | Complete, 1024 rows, ~60/s | frequency in Hz (0 … half the sample rate) | amplitude: a sine of height A gives a peak ≈ A (2048 values, Hann window) |
| `history` | Growing | playing time in s | like `wave`, but nothing is deleted – everything since opening |

x is the **playing time** since opening, not the position in the file: after a jump x keeps rising, as buffers
require.

## Sound

With the cargo feature `sound` (needs `alsa-lib-devel` for building) the program plays via the default output
device; `scripts/current.sh` builds it this way as soon as ALSA is there. Without the feature or without a
device the playback continues muted in real time – the buffers are written just the same (`output` says why).
Wave and spectrum show what is going to the sound card right now; its latency (usually 10–50 ms) comes on top.
