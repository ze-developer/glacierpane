//! Glacierpane libraries as one WebAssembly module per page (browser, D-031).
//!
//! The same libraries as on the desktop; the buffers are in the memory of this module (feature `in-memory`). One module
//! for all, so that writers (test signal, audio analysis) and readers (the host) see the same list of buffers. The page
//! loads it once (`/glacierpane/libraries.wasm`); host and wrappers share it (`libraries/buffer/typescript`,
//! `librariesModule`).
//!
//! - Buffers: `gp_fetcher_*`, `gp_fetch` (snapshots for the host)
//! - Test signal (`libraries/buffer`): `gp_test_signal_*`
//! - Audio (`libraries/audio`, client audio in the browser): `gp_audio_*`
//!
//! Interface: simple C functions. Texts and snapshots go via the output ([`gp_output`], length as the return value);
//! errors: negative length, the output is then `"<code>\t<text>"`.

use std::cell::RefCell;
use std::collections::HashMap;

use glacierpane_buffer::Error;
use glacierpane_buffer::snapshot::{Fetcher, View};
use glacierpane_buffer::probe::TestSignal;

#[derive(Default)]
struct State {
    audio: glacierpane_audio::ClockService,
    audio_data: Vec<u8>,
    audio_values: Vec<f32>,
    next: u32,
    fetcher: HashMap<u32, Fetcher>,
    signals: HashMap<u32, TestSignal>,
    output: Vec<u8>,
    input: Vec<u8>,
}

thread_local! {
    static Z: RefCell<State> = RefCell::new(State { next: 1, ..Default::default() });
}

fn error(z: &mut State, e: &Error) -> i32 {
    z.output = format!("{}\t{e}", e.code()).into_bytes();
    -(z.output.len() as i32).max(1)
}

/// Room for an input (e.g. a name) with `n` bytes; the page writes there.
#[unsafe(no_mangle)]
pub extern "C" fn gp_input(n: usize) -> *mut u8 {
    Z.with_borrow_mut(|z| {
        z.input.clear();
        z.input.resize(n, 0);
        z.input.as_mut_ptr()
    })
}

/// Start of the last output (text or snapshot).
#[unsafe(no_mangle)]
pub extern "C" fn gp_output() -> *const u8 {
    Z.with_borrow(|z| z.output.as_ptr())
}

/// Fetcher for the buffer whose name is in the input. Result: number, 0 = error (output).
#[unsafe(no_mangle)]
pub extern "C" fn gp_open_fetcher() -> u32 {
    Z.with_borrow_mut(|z| {
        let name = String::from_utf8_lossy(&z.input).into_owned();
        match Fetcher::open(&name) {
            Ok(a) => {
                let nr = z.next;
                z.next += 1;
                z.fetcher.insert(nr, a);
                nr
            }
            Err(e) => {
                error(z, &e);
                0
            }
        }
    })
}

/// Fetch a snapshot (layout: `snapshot.rs`). x0/x1: NaN = edge of the data. Result: length of the output, negative = error.
#[unsafe(no_mangle)]
pub extern "C" fn gp_fetch(nr: u32, status: f64, last: f64, x0: f64, x1: f64, columns: u32, halted: u32) -> i32 {
    Z.with_borrow_mut(|z| {
        let z = &mut *z;
        let Some(a) = z.fetcher.get_mut(&nr) else {
            z.output = b"buffer-unavailable\tbuffer not open".to_vec();
            return -(z.output.len() as i32);
        };
        let view = View {
            x0: x0.is_finite().then_some(x0),
            x1: x1.is_finite().then_some(x1),
            columns: columns as usize,
        };
        let mut out = std::mem::take(&mut z.output);
        let r = a.fetch(status as u64, last as usize, view, halted != 0, &mut out);
        z.output = out;
        match r {
            Ok(()) => z.output.len() as i32,
            Err(e) => error(z, &e),
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn gp_close_fetcher(nr: u32) {
    Z.with_borrow_mut(|z| {
        z.fetcher.remove(&nr);
    });
}

/// Create a test signal. Result: number (0 = error); the names as JSON are in the output (length:
/// [`gp_output_length`]).
#[unsafe(no_mangle)]
pub extern "C" fn gp_test_signal_new() -> u32 {
    Z.with_borrow_mut(|z| match TestSignal::fresh() {
        Ok(t) => {
            z.output = t.names_json().into_bytes();
            let nr = z.next;
            z.next += 1;
            z.signals.insert(nr, t);
            nr
        }
        Err(e) => {
            error(z, &e);
            0
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn gp_output_length() -> usize {
    Z.with_borrow(|z| z.output.len())
}

/// Write the test signal up to `seconds` after its start. 0 = good, otherwise an error (output).
#[unsafe(no_mangle)]
pub extern "C" fn gp_test_signal_until(nr: u32, seconds: f64) -> i32 {
    Z.with_borrow_mut(|z| {
        let Some(t) = z.signals.get_mut(&nr) else { return -1 };
        match t.to(seconds) {
            Ok(()) => 0,
            Err(e) => error(z, &e),
        }
    })
}

/// End the test signal: its buffers count as ended and disappear from the list.
#[unsafe(no_mangle)]
pub extern "C" fn gp_test_signal_end(nr: u32) {
    Z.with_borrow_mut(|z| {
        z.signals.remove(&nr);
    });
}

// --- Audio (client audio in the browser) ---------------------------------------------
// Commands as with glacierpane-audio (libraries/audio/PROTOCOL.md) as JSON in the input; `open` takes the bytes of the
// file that were put at `gp_audio_data` before.

/// Room for the bytes of an audio file (for the next `open`).
#[unsafe(no_mangle)]
pub extern "C" fn gp_audio_data(n: usize) -> *mut u8 {
    Z.with_borrow_mut(|z| {
        z.audio_data = vec![0; n];
        z.audio_data.as_mut_ptr()
    })
}

/// Command (JSON in the input). Output: `{"ok": true, "result": …}` or `{"ok": false, "error": {"message": …}}`.
#[unsafe(no_mangle)]
pub extern "C" fn gp_audio_command() -> usize {
    Z.with_borrow_mut(|z| {
        let reply = match serde_json::from_slice::<serde_json::Value>(&z.input) {
            Err(e) => serde_json::json!({"ok": false, "error": {"message": format!("not valid JSON: {e}")}}),
            Ok(n) => {
                let op = n.get("op").and_then(serde_json::Value::as_str).unwrap_or("").to_owned();
                let bytes = (op == "open").then(|| std::mem::take(&mut z.audio_data));
                match z.audio.command(&op, &n, bytes) {
                    Ok(r) => serde_json::json!({"ok": true, "result": r}),
                    Err(e) => serde_json::json!({"ok": false, "error": {"message": e}}),
                }
            }
        };
        z.output = reply.to_string().into_bytes();
        z.output.len()
    })
}

/// Sample rate and channels of the opened file as `rate * 16 + channels` (0 = none).
#[unsafe(no_mangle)]
pub extern "C" fn gp_audio_format() -> f64 {
    Z.with_borrow(|z| z.audio.format().map_or(0.0, |(r, k)| r as f64 * 16.0 + k.min(15) as f64))
}

/// Fetch up to `frames` frames for the output; result: number of frames, values (f32, interleaved) at `gp_audio_values`.
#[unsafe(no_mangle)]
pub extern "C" fn gp_fetch_audio(frames: u32) -> u32 {
    Z.with_borrow_mut(|z| {
        let z = &mut *z;
        z.audio.fetch(frames as usize, &mut z.audio_values) as u32
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn gp_audio_values() -> *const f32 {
    Z.with_borrow(|z| z.audio_values.as_ptr())
}

/// This many scheduled frames can be heard now (go to the analysis).
#[unsafe(no_mangle)]
pub extern "C" fn gp_audio_belongs(frames: u32) {
    Z.with_borrow_mut(|z| z.audio.belongs(frames as usize));
}

/// Messages since the last call as a JSON list in the output; result: length.
#[unsafe(no_mangle)]
pub extern "C" fn gp_audio_status() -> usize {
    Z.with_borrow_mut(|z| {
        z.output = serde_json::Value::Array(z.audio.status()).to_string().into_bytes();
        z.output.len()
    })
}
