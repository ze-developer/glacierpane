//! glacierpane-foldersync: program around the library `foldersync` (D-020, D-048).
//!
//! JSON lines on stdin/stdout. During a sync the program asks the app with the message `merge` when a file was changed
//! on both sides; the app answers with `merge.result`. Protocol: `PROTOCOL.md`.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use cloudstorage::{Error, from_b64, b64};
use foldersync::{FolderSync, CloudFolder};
use serde_json::{Value, json};

fn send(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}").and_then(|()| out.flush());
}

type MergeReply = Result<Option<Vec<u8>>, String>;

#[derive(Default)]
struct State {
    sync: RwLock<Option<Arc<FolderSync>>>,
    running: AtomicBool,
    next: AtomicU64,
    wait: Mutex<HashMap<u64, Sender<MergeReply>>>,
}

fn main() {
    send(json!({"event": "hello", "name": "glacierpane-foldersync", "version": env!("CARGO_PKG_VERSION")}));
    let z = Arc::new(State::default());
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
        let op = n.get("op").and_then(Value::as_str).unwrap_or("").to_owned();
        match op.as_str() {
            "quit" => {
                send(json!({"re": id, "ok": true}));
                return;
            }
            // Reply of the app to `merge`: right here, the sync is waiting for it.
            "merge.result" => {
                let nr = n.get("request").and_then(Value::as_u64).unwrap_or(0);
                let reply = match (n.get("error").and_then(Value::as_str), n.get("data")) {
                    (Some(e), _) => Err(e.to_owned()),
                    (None, Some(Value::String(d))) => from_b64(d).map(Some),
                    _ => Ok(None),
                };
                if let Some(s) = z.wait.lock().unwrap().remove(&nr) {
                    let _ = s.send(reply);
                }
                if !id.is_null() {
                    send(json!({"re": id, "ok": true, "result": {}}));
                }
            }
            _ => {
                let z = z.clone();
                std::thread::spawn(move || {
                    send(match execute(&z, &op, &n) {
                        Ok(r) => json!({"re": id, "ok": true, "result": r}),
                        Err(e) => json!({"re": id, "ok": false, "error": e.json()}),
                    });
                });
            }
        }
    }
}

fn execute(z: &State, op: &str, n: &Value) -> Result<Value, Error> {
    let sync = || z.sync.read().unwrap().clone().ok_or_else(|| Error::Otherwise("open first".into()));
    match op {
        "open" => {
            let local = n.get("local").and_then(Value::as_str).ok_or_else(|| Error::Otherwise("local is missing".into()))?;
            let provider = cloudstorage::connect(n.get("access").unwrap_or(&Value::Null))?;
            let folder = n.get("remote").and_then(Value::as_str).unwrap_or("");
            let state = n.get("state").and_then(Value::as_str).map(PathBuf::from);
            let only = n
                .get("files")
                .and_then(Value::as_array)
                .map(|l| l.iter().filter_map(Value::as_str).map(str::to_owned).collect());
            let g = FolderSync::fresh(&PathBuf::from(local), Box::new(CloudFolder::fresh(Arc::from(provider), folder)), state.as_deref(), only)?;
            let id = g.id();
            *z.sync.write().unwrap() = Some(Arc::new(g));
            Ok(json!({"remote": id}))
        }
        "status" => {
            let l = sync()?.status()?;
            Ok(json!({"files": l.iter().map(|s| json!({"path": s.path, "state": s.state, "size": s.size})).collect::<Vec<_>>()}))
        }
        "sync" => {
            let g = sync()?;
            if z.running.swap(true, Ordering::SeqCst) {
                return Err(Error::Otherwise("a sync is already running".into()));
            }
            let with_merge = n.get("merge").and_then(Value::as_bool).unwrap_or(false);
            let merge = |path: &str, base: Option<&[u8]>, local: &[u8], removed: &[u8]| -> MergeReply {
                let nr = z.next.fetch_add(1, Ordering::SeqCst) + 1;
                let (s, e) = channel();
                z.wait.lock().unwrap().insert(nr, s);
                send(json!({
                    "event": "merge", "request": nr, "path": path,
                    "base": base.map(b64), "local": b64(local), "remote": b64(removed),
                }));
                // The app may take its time (e.g. to ask the user), but not forever.
                e.recv_timeout(Duration::from_secs(30 * 60)).unwrap_or_else(|_| {
                    z.wait.lock().unwrap().remove(&nr);
                    Err("no reply from the app".into())
                })
            };
            let progress = |path: &str, what: &str| send(json!({"event": "progress", "path": path, "action": what}));
            let result = g.synchronize(if with_merge { Some(&merge) } else { None }, &progress);
            z.running.store(false, Ordering::SeqCst);
            Ok(result?.json())
        }
        _ => Err(Error::Otherwise(format!("unknown command: {op:?}"))),
    }
}
