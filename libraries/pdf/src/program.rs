//! The commands of `glacierpane-pdf` (protocol: `PROTOCOL.md`), independent of where the lines come from: stdin
//! (`main.rs`) or an app in which the library runs in the same process (D-053).

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};

use crate::Document;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};

/// Where replies go (one JSON line per call).
pub type SendFn = Arc<dyn Fn(Value) + Send + Sync>;

struct Error(&'static str, String);

const MAX_FILE: usize = 100 * 1024 * 1024;

#[derive(Default)]
struct State {
    next: u64,
    opened: HashMap<u64, Arc<Document>>,
}

pub fn operate(rows: impl Iterator<Item = String>, send: SendFn) {
    send(json!({"event": "hello", "name": "glacierpane-pdf", "version": env!("CARGO_PKG_VERSION")}));
    let z = Arc::new(Mutex::new(State::default()));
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
        if n.get("op").and_then(Value::as_str) == Some("quit") {
            send(json!({"re": id, "ok": true}));
            return;
        }
        let (z, send) = (z.clone(), send.clone());
        // Pages can be deeply nested: more room than usual.
        let thread = std::thread::Builder::new().stack_size(16 * 1024 * 1024);
        let started = thread.spawn(move || {
            // A broken PDF may only cost this one request.
            let r = catch_unwind(AssertUnwindSafe(|| execute(&z, &n))).unwrap_or_else(|_| Err(Error("invalid", "PDF not readable".into())));
            send(match r {
                Ok(r) => json!({"re": id, "ok": true, "result": r}),
                Err(Error(code, text)) => json!({"re": id, "ok": false, "error": {"code": code, "message": text}}),
            });
        });
        if let Err(e) = started {
            eprintln!("glacierpane-pdf: {e}");
        }
    }
}

fn otherwise(t: impl Into<String>) -> Error {
    Error("other", t.into())
}

fn execute(z: &Mutex<State>, n: &Value) -> Result<Value, Error> {
    let op = n.get("op").and_then(Value::as_str).unwrap_or("");
    let lock = || z.lock().unwrap_or_else(|e| e.into_inner());
    if op == "open" {
        let data = match (n.get("data").and_then(Value::as_str), n.get("file").and_then(Value::as_str)) {
            (Some(d), _) => B64.decode(d).map_err(|e| otherwise(format!("data: {e}")))?,
            (None, Some(f)) => std::fs::read(f).map_err(|e| otherwise(format!("{f}: {e}")))?,
            _ => return Err(otherwise("data or file is missing")),
        };
        if data.len() > MAX_FILE {
            return Err(otherwise("file too large"));
        }
        let d = Document::open(data).map_err(|c| Error(c, if c == "password" { "the PDF is protected with a password" } else { "not a readable PDF" }.into()))?;
        let pages: Vec<Value> = d.pages().iter().map(|(b, h)| json!({"width": b, "height": h})).collect();
        let mut z = lock();
        z.next += 1;
        let doc = z.next;
        z.opened.insert(doc, Arc::new(d));
        return Ok(json!({"doc": doc, "pages": pages}));
    }
    if !["close", "text", "codes", "render"].contains(&op) {
        return Err(otherwise(format!("unknown command: {op:?}")));
    }
    let doc = n.get("doc").and_then(Value::as_u64).ok_or_else(|| otherwise("doc is missing"))?;
    if op == "close" {
        lock().opened.remove(&doc);
        return Ok(json!({}));
    }
    let d = lock().opened.get(&doc).cloned().ok_or_else(|| otherwise("the document is not open"))?;
    let page = n.get("page").and_then(Value::as_u64).unwrap_or(0) as usize;
    if page >= d.pages().len() {
        return Err(otherwise("the page does not exist"));
    }
    match op {
        "text" => Ok(json!({"lines": d.text(page).iter().map(|l| json!({"text": l.text, "x": l.x, "y": l.y, "width": l.width, "size": l.size})).collect::<Vec<_>>()})),
        "codes" => Ok(json!({"codes": d.codes(page).iter().map(|c| json!({
            "format": c.format, "value": c.value, "encoding": if c.latin1 { "latin1" } else { "utf-8" },
            "x": c.x, "y": c.y, "width": c.width, "height": c.height,
        })).collect::<Vec<_>>()})),
        _ => {
            let width = n.get("width").and_then(Value::as_f64).unwrap_or(1200.0) as f32;
            let image = d.draw(page, width).ok_or_else(|| Error("invalid", "the page cannot be drawn".into()))?;
            let (b, h) = (image.width(), image.height());
            let png = image.into_png().map_err(|e| otherwise(e.to_string()))?;
            Ok(json!({"width": b, "height": h, "png": B64.encode(png)}))
        }
    }
}
