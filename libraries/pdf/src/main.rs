//! glacierpane-pdf: program around the library `pdf` (D-062).
//!
//! JSON lines on stdin/stdout; every request runs in a thread of its own. Protocol: `PROTOCOL.md`.

use std::io::{BufRead, Write};
use std::sync::Arc;

fn main() {
    let rows = std::io::stdin().lock().lines().map_while(Result::ok);
    pdf::program::operate(
        rows,
        Arc::new(|v| {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{v}").and_then(|()| out.flush());
        }),
    );
}
