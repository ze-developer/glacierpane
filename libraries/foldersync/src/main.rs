//! glacierpane-foldersync: program around the library `foldersync` (D-020, D-048, D-082).
//!
//! JSON lines on stdin/stdout. During a sync the program asks the app with the message `merge` when a file was changed
//! on both sides; the app answers with `merge.result`. Protocol: `PROTOCOL.md`.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use cloudstorage::{Provider, from_b64, b64};
use foldersync::{Base, Failure, Limits, ManyMissing, Options};
use serde_json::{Value, json};

fn send(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}").and_then(|()| out.flush());
}

type MergeReply = Result<Option<Vec<u8>>, String>;

#[derive(Default)]
struct State {
    base: RwLock<Option<Arc<Base>>>,
    /// Last access per remote folder: keeps the connection and its short-lived token for the next sync.
    connected: Mutex<HashMap<String, (Value, Arc<dyn Provider>)>>,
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
                    // The app waits for a reply, also if something here breaks.
                    let result = catch_unwind(AssertUnwindSafe(|| execute(&z, &op, &n)));
                    send(match result.unwrap_or_else(|_| Err(Failure::other("internal error, see the output of the program".into()))) {
                        Ok(r) => json!({"re": id, "ok": true, "result": r}),
                        Err(e) => json!({"re": id, "ok": false, "error": e.json()}),
                    });
                });
            }
        }
    }
}

fn text<'a>(n: &'a Value, k: &str) -> Option<&'a str> {
    n.get(k).and_then(Value::as_str)
}

fn needed<'a>(n: &'a Value, k: &str) -> Result<&'a str, Failure> {
    text(n, k).ok_or_else(|| Failure::other(format!("{k} is missing")))
}

fn list(n: &Value, k: &str) -> Option<Vec<String>> {
    Some(n.get(k)?.as_array()?.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

fn provider(z: &State, remote: &str, access: &Value) -> Result<Arc<dyn Provider>, Failure> {
    let mut all = z.connected.lock().unwrap();
    if let Some((known, p)) = all.get(remote)
        && known == access
    {
        return Ok(p.clone());
    }
    let p: Arc<dyn Provider> = Arc::from(cloudstorage::connect(access)?);
    all.insert(remote.to_owned(), (access.clone(), p.clone()));
    Ok(p)
}

fn execute(z: &State, op: &str, n: &Value) -> Result<Value, Failure> {
    if op == "open" {
        let base = Base::open(Path::new(needed(n, "base")?))?;
        let folder = json!({"base": base.folder()});
        *z.base.write().unwrap() = Some(Arc::new(base));
        return Ok(folder);
    }
    let base = z.base.read().unwrap().clone().ok_or_else(|| Failure::other("open first".into()))?;
    let done = |()| json!({});
    match op {
        "list" => {
            let locals: HashMap<String, Value> = base.locals()?.into_iter().map(|(id, p)| (id, json!({"path": p}))).collect();
            let remotes: HashMap<String, Value> = base
                .remotes()?
                .into_iter()
                .map(|(id, r)| {
                    let folder = base.remote_folder(&id);
                    (id, json!({"name": r.name, "local": r.local, "provider": r.provider, "path": r.path, "account": r.account, "folder": folder}))
                })
                .collect();
            Ok(json!({"locals": locals, "remotes": remotes}))
        }
        "lists.reset" => base.reset_lists().map(done),
        "limits.set" => {
            let d = base.limits()?;
            let number = |k: &str, d: usize| n.get(k).and_then(Value::as_u64).map_or(d, |n| n as usize);
            base.set_limits(Limits { files: number("files", d.files), percent: number("percent", d.percent) }).map(done)
        }
        "local.add" => {
            let id = base.add_local(text(n, "path").map(Path::new))?;
            Ok(json!({"path": base.locals()?.get(&id), "id": id}))
        }
        "local.set" => base.set_local(needed(n, "local")?, &PathBuf::from(needed(n, "path")?)).map(done),
        "local.remove" => base.remove_local(needed(n, "local")?).map(done),
        "remote.add" => {
            let id = base.add_remote(needed(n, "name")?, needed(n, "local")?, needed(n, "provider")?, text(n, "path").unwrap_or(""))?;
            Ok(json!({"id": id}))
        }
        "remote.set" => base.set_remote(needed(n, "remote")?, text(n, "name"), text(n, "path")).map(done),
        "remote.reset" => base.reset_remote(needed(n, "remote")?).map(done),
        "remote.remove" => base.remove_remote(needed(n, "remote")?).map(done),
        "status" => {
            let l = base.status(needed(n, "remote")?, list(n, "files").as_deref())?;
            Ok(json!({"files": l.iter().map(|s| json!({"path": s.path, "state": s.state, "size": s.size})).collect::<Vec<_>>()}))
        }
        "sync" => sync(z, &base, n),
        "changes" => {
            let limit = n.get("limit").and_then(Value::as_u64).map_or(1000, |l| l.min(u64::from(u32::MAX)) as u32);
            Ok(json!({"changes": base.changes(text(n, "remote"), text(n, "path"), limit)?}))
        }
        "changes.delete" => Ok(json!({"deleted": base.delete_changes(needed(n, "before")?, text(n, "remote"))?})),
        "database.reset" => base.reset_database().map(done),
        _ => Err(Failure::other(format!("unknown command: {op:?}"))),
    }
}

fn sync(z: &State, base: &Base, n: &Value) -> Result<Value, Failure> {
    let remote = needed(n, "remote")?;
    let provider = provider(z, remote, n.get("access").unwrap_or(&Value::Null))?;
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
    let many_missing = match text(n, "manyMissing").unwrap_or("raise") {
        "raise" => ManyMissing::Raise,
        "delete" => ManyMissing::Delete,
        "restore" => ManyMissing::Restore,
        m => return Err(Failure::other(format!("manyMissing: {m:?} does not exist (raise, delete, restore)"))),
    };
    let options = Options {
        files: list(n, "files"),
        merge: if n.get("merge").and_then(Value::as_bool).unwrap_or(false) { Some(&merge) } else { None },
        progress: Some(&progress),
        many_missing,
        confirmed: list(n, "confirmDeletions").unwrap_or_default(),
    };
    Ok(base.sync(remote, provider, &options)?.json())
}
