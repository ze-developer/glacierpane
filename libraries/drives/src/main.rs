//! glacierpane-drives: detect inserted removable media (USB sticks, memory cards) – with name, place, size and free
//! space – and report changes.
//!
//! A process of its own (D-020), controlled via JSON lines on stdin/stdout.
//! Protocol: `PROTOCOL.md`.

mod format_drive;
#[cfg(windows)]
mod format_windows;
mod drive;

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use drive::Drive;

fn send(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}").and_then(|()| out.flush());
}

fn as_json(l: &[Drive]) -> Value {
    Value::Array(l.iter().map(Drive::json).collect())
}

fn extra(n: &Value) -> Vec<PathBuf> {
    n.get("extra")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(PathBuf::from).collect())
        .unwrap_or_default()
}

fn text(n: &Value, field: &str) -> Option<String> {
    n.get(field).and_then(Value::as_str).map(str::to_owned)
}

/// Watching: which extra folders, every how many milliseconds.
struct Observer {
    extra: Vec<PathBuf>,
    clock: u64,
    active: bool,
}

fn main() {
    #[cfg(windows)]
    if let Some(code) = format_windows::start() {
        std::process::exit(code);
    }
    send(json!({"event": "hello", "name": "glacierpane-drives", "version": env!("CARGO_PKG_VERSION")}));
    let obs = Arc::new(Mutex::new(Observer { extra: vec![], clock: 1000, active: false }));
    {
        let obs = obs.clone();
        std::thread::spawn(move || {
            let mut last: Option<Vec<(String, String, String)>> = None;
            loop {
                let (active, extra, clock) = {
                    let b = obs.lock().unwrap();
                    (b.active, b.extra.clone(), b.clock)
                };
                // While formatting nobody else may touch the medium.
                #[cfg(windows)]
                if format_windows::running() {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                if active {
                    let l = drive::all(&extra);
                    // It is reported when a medium comes, goes or is renamed – not at every byte.
                    let key: Vec<_> = l.iter().map(|x| (x.id.clone(), x.place.clone(), x.name.clone())).collect();
                    if last.as_ref().is_some_and(|z| *z != key) {
                        send(json!({"event": "changed", "drives": as_json(&l)}));
                    }
                    last = Some(key);
                } else {
                    last = None;
                }
                std::thread::sleep(Duration::from_millis(clock));
            }
        });
    }
    for row in std::io::stdin().lock().lines() {
        let Ok(row) = row else { break };
        if row.trim().is_empty() {
            continue;
        }
        let n: Value = match serde_json::from_str(&row) {
            Ok(v) => v,
            Err(e) => {
                send(json!({"event": "error", "message": format!("not valid JSON: {e}")}));
                continue;
            }
        };
        let id = n.get("id").cloned().unwrap_or(Value::Null);
        match n.get("op").and_then(Value::as_str).unwrap_or("") {
            "quit" => {
                send(json!({"re": id, "ok": true}));
                return;
            }
            "list" => send(json!({"re": id, "ok": true, "result": {"drives": as_json(&drive::all(&extra(&n)))}})),
            "watch" => {
                let mut b = obs.lock().unwrap();
                b.extra = extra(&n);
                b.clock = n.get("interval").and_then(Value::as_u64).unwrap_or(1000).clamp(200, 60_000);
                b.active = true;
                let l = drive::all(&b.extra);
                send(json!({"re": id, "ok": true, "result": {"drives": as_json(&l)}}));
            }
            "format" => {
                // Takes seconds: in a thread of its own, the reply comes when it is done.
                let (place, fs, name, extra_text) = (text(&n, "path"), text(&n, "filesystem"), text(&n, "label"), extra(&n));
                let hard_disk = n.get("allowDisk").and_then(Value::as_bool).unwrap_or(false);
                std::thread::spawn(move || {
                    let Some(place) = place else {
                        return send(json!({"re": id, "ok": false, "error": {"message": "path is missing"}}));
                    };
                    match format_drive::format_drive(&place, fs.as_deref(), name.as_deref(), hard_disk, &extra_text) {
                        Ok(l) => send(json!({"re": id, "ok": true, "result": {"drive": l.json()}})),
                        Err(e) => send(json!({"re": id, "ok": false, "error": {"message": e}})),
                    }
                });
            }
            "label" => {
                // Which label would `format` result in with this name?
                let so_far = text(&n, "path")
                    .and_then(|o| drive::all(&extra(&n)).into_iter().find(|l| l.place == o))
                    .map(|l| (l.filesystem, l.overall))
                    .unwrap_or_default();
                match format_drive::target_filesystem(text(&n, "filesystem").as_deref(), &so_far.0, so_far.1) {
                    Ok(fs) => {
                        let label = format_drive::volume_label(&fs, &text(&n, "label").unwrap_or_default());
                        send(json!({"re": id, "ok": true, "result": {"label": label, "filesystem": fs}}));
                    }
                    Err(e) => send(json!({"re": id, "ok": false, "error": {"message": e}})),
                }
            }
            "unwatch" => {
                obs.lock().unwrap().active = false;
                send(json!({"re": id, "ok": true}));
            }
            op => send(json!({"re": id, "ok": false, "error": {"message": format!("unknown command: {op:?}")}})),
        }
    }
}
