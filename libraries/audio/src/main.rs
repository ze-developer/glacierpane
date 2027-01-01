//! glacierpane-audio: open audio files, play them and provide them as buffers.
//!
//! A process of its own (D-020), controlled via JSON lines on stdin/stdout. The library does the work (`lib.rs`,
//! [`Service`]); here it is only read and written. The program is started by the server audio wrapper (sound from the
//! app's computer) or by the host for client audio (sound at the user's place, D-030). Protocol: `PROTOCOL.md`.

use std::io::{BufRead, Write};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{Value, json};
use glacierpane_audio::Service;

fn send(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}").and_then(|()| out.flush());
}

fn main() {
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for row in std::io::stdin().lock().lines() {
            let Ok(row) = row else { break };
            if tx.send(row).is_err() {
                break;
            }
        }
    });

    send(json!({"event": "hello", "name": "glacierpane-audio", "version": env!("CARGO_PKG_VERSION")}));
    let mut service = Service::fresh();
    loop {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(row) => {
                if row.trim().is_empty() {
                    continue;
                }
                let message: Value = match serde_json::from_str(&row) {
                    Ok(v) => v,
                    Err(e) => {
                        send(json!({"event": "error", "message": format!("not valid JSON: {e}")}));
                        continue;
                    }
                };
                let id = message.get("id").cloned().unwrap_or(Value::Null);
                let op = message.get("op").and_then(Value::as_str).unwrap_or("");
                if op == "quit" {
                    send(json!({"re": id, "ok": true}));
                    break;
                }
                match service.command(op, &message) {
                    Ok(result) => send(json!({"re": id, "ok": true, "result": result})),
                    Err(error) => send(json!({"re": id, "ok": false, "error": {"message": error}})),
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break, // app or host ended
        }
        for report in service.status() {
            send(report);
        }
    }
    // End the service: stop threads, mark buffers as ended and delete them.
    drop(service);
}
