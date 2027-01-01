//! Bridge for the development host in the browser (`variants/web/dev/dev-host.mjs`).
//!
//! Node cannot map shared memory; this small binary reads the buffers and delivers snapshots (see `snapshot.rs`).
//!
//! Input (stdin), one request per line:
//!   `<id> fetch <name> <state> <last> <x0> <x1> <columns> <paused 0|1>`
//!   (x0/x1: number or `-` = edge of the data)
//!   `<id> close <name>`
//! Output (stdout), per request: u32 id, i32 length, then this many bytes – a snapshot (length ≥ 0) or an error in
//! UTF-8 (length = −bytes) as `<code>\t<text>` (code: `buffer-busy` or `buffer-unavailable`).

use std::collections::HashMap;
use std::io::{BufRead, Write};

use glacierpane_buffer::snapshot::{Fetcher, View};

fn main() {
    let mut opened: HashMap<String, Fetcher> = HashMap::new();
    let mut out = Vec::new();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for row in stdin.lock().lines() {
        let Ok(row) = row else { break };
        let parts: Vec<&str> = row.split_whitespace().collect();
        let Some(id) = parts.first().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        let result: Result<(), String> = match parts.as_slice() {
            [
                _,
                "fetch",
                name,
                status,
                last,
                x0,
                x1,
                columns,
                halted,
            ] => (|| {
                let status: u64 = status.parse().map_err(|_| "status".to_owned())?;
                let last: usize = last.parse().map_err(|_| "last".to_owned())?;
                let margin = |s: &str| s.parse::<f64>().ok().filter(|v| v.is_finite());
                let view = View {
                    x0: margin(x0),
                    x1: margin(x1),
                    columns: columns.parse().map_err(|_| "columns".to_owned())?,
                };
                if !opened.contains_key(*name) {
                    let a = Fetcher::open(name).map_err(|e| format!("{}\t{e}", e.code()))?;
                    opened.insert((*name).to_owned(), a);
                }
                let a = opened.get_mut(*name).expect("just inserted");
                a.fetch(status, last, view, *halted == "1", &mut out)
                    .map_err(|e| format!("{}\t{e}", e.code()))
            })(),
            [_, "close", name] => {
                opened.remove(*name);
                out.clear();
                Ok(())
            }
            _ => Err(format!("unknown request: {row}")),
        };
        let ok = match result {
            Ok(()) => stdout
                .write_all(&id.to_le_bytes())
                .and_then(|()| stdout.write_all(&(out.len() as i32).to_le_bytes()))
                .and_then(|()| stdout.write_all(&out)),
            Err(text) => stdout
                .write_all(&id.to_le_bytes())
                .and_then(|()| stdout.write_all(&(-(text.len() as i32)).to_le_bytes()))
                .and_then(|()| stdout.write_all(text.as_bytes())),
        };
        if ok.and_then(|()| stdout.flush()).is_err() {
            break;
        }
    }
}
