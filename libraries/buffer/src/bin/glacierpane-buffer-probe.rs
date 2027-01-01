//! Test writer: creates three buffers with artificial signals, for testing readers (host, charts) without a real
//! source.
//!
//! - `wave` (Ring over 1 s, X = time in s, Y = signal): 48 000 values/s, 48 new ones every 1 ms.
//! - `spectrum` (Complete, X = frequency in Hz, Y = level): about 120 new pages/s.
//! - `recording` (Growing, like `wave`, but nothing is overwritten): like a recording that gets longer and longer (768
//!   KB per second).
//!
//! First prints one line of JSON: `{"wave": "<name>", "spectrum": "<name>", "recording": "<name>"}`.
//! Runs until stdin is closed (or `--seconds N` have passed).
//! The signals themselves: `src/probe.rs` (the same runs in the browser as WebAssembly).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use glacierpane_buffer::probe::TestSignal;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let seconds = args
        .iter()
        .position(|a| a == "--seconds")
        .and_then(|i| args.get(i + 1))
        .and_then(|s| s.parse::<f64>().ok());

    let mut signal = TestSignal::fresh()?;
    println!("{}", signal.names_json());

    let end = Arc::new(AtomicBool::new(false));
    if seconds.is_none() {
        let e = end.clone();
        std::thread::spawn(move || {
            let mut s = String::new();
            while std::io::stdin()
                .read_line(&mut s)
                .map(|n| n > 0)
                .unwrap_or(false)
            {
                s.clear();
            }
            e.store(true, Ordering::Release);
        });
    }

    let start = Instant::now();
    while !end.load(Ordering::Acquire) {
        let now = start.elapsed().as_secs_f64();
        if seconds.is_some_and(|s| now > s) {
            break;
        }
        signal.to(now)?;
        std::thread::sleep(Duration::from_millis(1));
    }
    Ok(())
}
