//! The commands of `glacierpane-cloudstorage` (protocol: `PROTOCOL.md`), independent of where the lines come from:
//! stdin (`main.rs`) or an app in which the library runs in the same process (Android).

use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};

use crate::dropbox::{Login, Dropbox};
use crate::redirect::{Receiver, DEADLINE, code_from_input};
use crate::{PROVIDER, Provider, Condition, Error, from_b64, b64, write_file};
use serde_json::{Value, json};

/// Where replies and messages go (one JSON line per call).
pub type SendFn = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Default)]
struct State {
    provider: RwLock<Option<Arc<dyn Provider>>>,
    login: Mutex<Option<Login>>,
    /// Listens for the redirect of the running login (`login.start` with `redirect`).
    receiver: Mutex<Option<Arc<Receiver>>>,
}

impl State {
    /// End a running login with a redirect (its `login.wait` ends with an error).
    fn stop_receive(&self) {
        if let Some(e) = self.receiver.lock().unwrap().take() {
            e.cancel();
        }
    }

    fn registered(&self, d: Dropbox) -> Value {
        let access = d.access();
        // At Dropbox, a token that was just issued is sometimes valid only a moment later.
        let account = d.account().or_else(|_| {
            std::thread::sleep(std::time::Duration::from_secs(1));
            d.account()
        });
        let account = account.unwrap_or_else(|f| {
            eprintln!("glacierpane-cloudstorage: account not read after the login: {f}");
            Value::Null
        });
        *self.provider.write().unwrap() = Some(Arc::new(d));
        json!({"access": access, "account": account})
    }
}

/// The program without a process: lines come from `rows`, replies go to `send`.
/// `glacierpane-cloudstorage` reads stdin and writes stdout; an app in which no programs run (Android) calls the same
/// loop in a thread.
/// Ends with `quit` or when `rows` ends.
pub fn operate(rows: impl Iterator<Item = String>, send: SendFn) {
    send(json!({"event": "hello", "name": "glacierpane-cloudstorage", "version": env!("CARGO_PKG_VERSION")}));
    let z = Arc::new(State::default());
    for row in rows {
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
        if op == "quit" {
            send(json!({"re": id, "ok": true}));
            return;
        }
        let z = z.clone();
        let send = send.clone();
        std::thread::spawn(move || {
            send(match execute(&z, &op, &n) {
                Ok(r) => json!({"re": id, "ok": true, "result": r}),
                Err(e) => json!({"re": id, "ok": false, "error": e.json()}),
            });
        });
    }
}

fn text<'a>(n: &'a Value, field: &str) -> Result<&'a str, Error> {
    n.get(field).and_then(Value::as_str).ok_or_else(|| Error::Otherwise(format!("{field} is missing")))
}

/// Content from `data` (Base64) or `file` (path of a local file).
fn content(n: &Value) -> Result<Vec<u8>, Error> {
    if let Some(d) = n.get("data").and_then(Value::as_str) {
        return from_b64(d).map_err(Error::Otherwise);
    }
    let f = text(n, "file").map_err(|_| Error::Otherwise("data or file is missing".into()))?;
    std::fs::read(f).map_err(|e| Error::Otherwise(format!("{f}: {e}")))
}

fn execute(z: &State, op: &str, n: &Value) -> Result<Value, Error> {
    let provider = || z.provider.read().unwrap().clone().ok_or_else(|| Error::Login("not connected (connect)".into()));
    match op {
        "providers" => Ok(json!({"providers": PROVIDER.iter().map(|a| a.json()).collect::<Vec<_>>()})),
        "login.start" => {
            let name = n.get("provider").and_then(Value::as_str).unwrap_or(PROVIDER[0].id);
            let details = PROVIDER.iter().find(|a| a.id == name).ok_or_else(|| Error::Otherwise(format!("unknown provider: {name:?}")))?;
            z.stop_receive();
            let key = n.get("appKey").and_then(Value::as_str).map_or_else(|| details.id(), str::to_owned);
            let key = key.as_str();
            let a = if n.get("redirect").and_then(Value::as_str) == Some("app") {
                Login::with_return(key)?
            } else if n.get("redirect").and_then(Value::as_bool).unwrap_or(false) {
                let e = Receiver::open(0)
                    .map_err(|e| Error::Otherwise(format!("no free port for the redirect ({e}) – log in with a code")))?;
                let a = Login::with_redirect(key, e.port())?;
                *z.receiver.lock().unwrap() = Some(Arc::new(e));
                a
            } else {
                Login::start(key)?
            };
            let url = a.url.clone();
            let target = a.redirect.as_ref().map(|(z, _)| z.clone());
            *z.login.lock().unwrap() = Some(a);
            Ok(json!({"url": url, "redirectUri": target}))
        }
        "login.wait" => {
            let (a, e) = {
                let a = z.login.lock().unwrap().clone();
                let e = z.receiver.lock().unwrap().clone();
                match (a, e) {
                    (Some(a), Some(e)) if a.redirect.is_some() => (a, e),
                    _ => return Err(Error::Otherwise("first login.start with redirect".into())),
                }
            };
            let state = a.redirect.as_ref().map(|(_, s)| s.clone()).unwrap_or_default();
            let result = e.wait("/dropbox", &state, DEADLINE);
            // Close the receiver (if no new login has started in the meantime). The login itself stays until it
            // succeeds: if the browser came too late, the user can still paste the address it was sent to into
            // login.finish.
            let equal = {
                let mut now = z.receiver.lock().unwrap();
                let equal = now.as_ref().is_some_and(|j| Arc::ptr_eq(j, &e));
                if equal {
                    *now = None;
                }
                equal
            };
            let d = a.finish(&result?)?;
            if equal {
                *z.login.lock().unwrap() = None;
            }
            Ok(z.registered(d))
        }
        "login.cancel" => {
            z.stop_receive();
            *z.login.lock().unwrap() = None;
            Ok(json!({}))
        }
        "login.finish" => {
            let d = {
                let a = z.login.lock().unwrap();
                let a = a.as_ref().ok_or_else(|| Error::Otherwise("login.start first".into()))?;
                let state = a.redirect.as_ref().map(|(_, s)| s.as_str());
                a.finish(&code_from_input(text(n, "code")?, state)?)?
            };
            z.stop_receive();
            *z.login.lock().unwrap() = None;
            Ok(z.registered(d))
        }
        "connect" => {
            let a = crate::connect(n.get("access").unwrap_or(&Value::Null))?;
            *z.provider.write().unwrap() = Some(Arc::from(a));
            Ok(json!({}))
        }
        "account" => provider()?.account(),
        "info" => Ok(json!({"entry": provider()?.info(text(n, "path")?)?.map(|e| e.json())})),
        "list" => {
            let recursive = n.get("recursive").and_then(Value::as_bool).unwrap_or(false);
            let l = provider()?.list(n.get("path").and_then(Value::as_str).unwrap_or(""), recursive)?;
            Ok(json!({"entries": l.iter().map(|e| e.json()).collect::<Vec<_>>()}))
        }
        "read" => {
            let (data, e) = provider()?.read(text(n, "path")?)?;
            match n.get("file").and_then(Value::as_str) {
                Some(f) => {
                    write_file(&PathBuf::from(f), &data).map_err(|err| Error::Otherwise(format!("{f}: {err}")))?;
                    Ok(json!({"entry": e.json()}))
                }
                None => Ok(json!({"entry": e.json(), "data": b64(&data)})),
            }
        }
        "write" => {
            let when = match (n.get("ifRevision").and_then(Value::as_str), n.get("ifAbsent").and_then(Value::as_bool)) {
                (Some(r), _) => Condition::Revision(r.to_owned()),
                (None, Some(true)) => Condition::Fresh,
                _ => Condition::Always,
            };
            let e = provider()?.write(text(n, "path")?, &content(n)?, &when)?;
            Ok(json!({"entry": e.json()}))
        }
        "delete" => {
            provider()?.remove(text(n, "path")?, n.get("ifRevision").and_then(Value::as_str))?;
            Ok(json!({}))
        }
        "hash" => Ok(json!({"hash": provider()?.hash(&content(n)?)})),
        _ => Err(Error::Otherwise(format!("unknown command: {op:?}"))),
    }
}
