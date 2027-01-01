//! glacierpane-cloudstorage: program around the library `cloudstorage` (D-020, D-048).
//!
//! JSON lines on stdin/stdout; every request runs in a thread of its own.
//! Protocol: `PROTOCOL.md`.

use std::io::{BufRead, Write};
use std::sync::Arc;

fn main() {
    let rows = std::io::stdin().lock().lines().map_while(Result::ok);
    cloudstorage::program::operate(
        rows,
        Arc::new(|v| {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{v}").and_then(|()| out.flush());
        }),
    );
}
