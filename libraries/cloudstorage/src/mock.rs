//! Mock Dropbox for tests and for trying things out without an account.
//!
//! A small HTTP server on 127.0.0.1 that answers the parts of the Dropbox API that `dropbox.rs` uses – with the same
//! errors (409 with `error_summary`, 401 with an expired token). The files are in memory.
//! Logging in: the page `/oauth2/authorize` always shows the code [`CODE`].
//!
//! Use: set `GLACIERPANE_DROPBOX_BASE` to [`Mock::address`] (program: `glacierpane-dropbox-mock`, prints the line).

use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::dropbox::content_hash;

/// The code shown by the login page of the mock.
pub const CODE: &str = "mock-code";
/// This many entries per page for `list_folder` (small, so that `continue` is tested).
const PAGE: usize = 3;

#[derive(Clone, Debug)]
pub struct File {
    pub path: String,
    pub data: Vec<u8>,
    pub rev: String,
    pub changed: String,
}

#[derive(Default)]
pub struct Storage {
    /// `account_id`; change it to play another account.
    pub account: String,
    /// Key: path in lower case (Dropbox does not distinguish upper and lower case).
    pub files: BTreeMap<String, File>,
    next: u64,
    access: HashSet<String>,
    refresh: HashSet<String>,
    /// Counted requests to the API (without logging in) – for checking how economically it syncs.
    pub requests: u64,
    /// Answer the next requests with 429 (this many).
    pub throttle: u32,
}

impl Storage {
    fn rev(&mut self) -> String {
        self.next += 1;
        format!("{:09x}", 0x1_0000_0000u64 + self.next)
    }

    fn set(&mut self, path: &str, data: Vec<u8>) -> File {
        let rev = self.rev();
        let d = File { path: path.to_owned(), data, rev, changed: now_iso() };
        self.files.insert(path.to_lowercase(), d.clone());
        d
    }

    fn is_folder(&self, path: &str) -> bool {
        let p = path.to_lowercase();
        p.is_empty() || self.files.keys().any(|k| k.starts_with(&format!("{p}/")))
    }
}

pub struct Mock {
    /// e.g. `http://127.0.0.1:43123`
    pub address: String,
    pub storage: Arc<Mutex<Storage>>,
}

impl Mock {
    /// Start on a free port (runs as long as the program runs).
    pub fn start() -> std::io::Result<Self> {
        Self::on_port(0)
    }

    pub fn on_port(port: u16) -> std::io::Result<Self> {
        let l = TcpListener::bind(("127.0.0.1", port))?;
        let address = format!("http://{}", l.local_addr()?);
        let storage = Arc::new(Mutex::new(Storage::default()));
        let s = storage.clone();
        std::thread::spawn(move || {
            for v in l.incoming().flatten() {
                let s = s.clone();
                std::thread::spawn(move || {
                    let _ = operate(v, &s);
                });
            }
        });
        Ok(Mock { address, storage })
    }

    /// Set a file as if another device had written it; returns the new revision.
    pub fn set(&self, path: &str, data: &[u8]) -> String {
        self.storage.lock().unwrap().set(path, data.to_vec()).rev
    }

    pub fn content(&self, path: &str) -> Option<Vec<u8>> {
        self.storage.lock().unwrap().files.get(&path.to_lowercase()).map(|d| d.data.clone())
    }

    pub fn remove(&self, path: &str) {
        self.storage.lock().unwrap().files.remove(&path.to_lowercase());
    }

    /// Make all access tokens invalid (as after four hours at Dropbox).
    pub fn tokens_expire(&self) {
        self.storage.lock().unwrap().access.clear();
    }

    /// Issue a permanent access without going through the login page.
    pub fn access(&self) -> Value {
        let mut s = self.storage.lock().unwrap();
        let r = format!("mock-refresh-{}", s.rev());
        s.refresh.insert(r.clone());
        json!({"provider": "dropbox", "appKey": "mock", "refreshToken": r})
    }
}

struct Request {
    method: String,
    path: String,
    header: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.header.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

fn read(v: &TcpStream) -> std::io::Result<Request> {
    let mut r = BufReader::new(v);
    let mut row = String::new();
    r.read_line(&mut row)?;
    let mut parts = row.split_whitespace();
    let method = parts.next().unwrap_or_default().to_owned();
    let path = parts.next().unwrap_or_default().to_owned();
    let mut header = Vec::new();
    loop {
        let mut z = String::new();
        if r.read_line(&mut z)? == 0 || z.trim().is_empty() {
            break;
        }
        if let Some((k, w)) = z.split_once(':') {
            header.push((k.trim().to_owned(), w.trim().to_owned()));
        }
    }
    let length = header
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, w)| w.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];
    r.read_exact(&mut body)?;
    Ok(Request { method, path, header, body })
}

fn answer(mut v: &TcpStream, status: u16, kind: &str, extra: &[(&str, String)], body: &[u8]) -> std::io::Result<()> {
    let text = match status {
        200 => "OK",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        409 => "Conflict",
        429 => "Too Many Requests",
        _ => "Status",
    };
    let mut k = format!("HTTP/1.1 {status} {text}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    for (n, w) in extra {
        k.push_str(&format!("{n}: {w}\r\n"));
    }
    k.push_str("\r\n");
    v.write_all(k.as_bytes())?;
    v.write_all(body)?;
    v.flush()
}

type Result = (u16, Value);

fn error(status: u16, summary: &str) -> Result {
    (status, json!({"error_summary": summary, "error": {".tag": summary.split('/').next().unwrap_or("")}}))
}

fn operate(v: TcpStream, storage: &Mutex<Storage>) -> std::io::Result<()> {
    let a = read(&v)?;
    let (way, query) = a.path.split_once('?').unwrap_or((&a.path, ""));
    if a.method == "GET" && way == "/oauth2/authorize" {
        let f = form(query);
        let field = |k: &str| f.iter().find(|(n, _)| n == k).map(|(_, w)| w.clone());
        // Like Dropbox with a registered `http://localhost:<port>/dropbox`: any port, otherwise rejected.
        // The user “agrees” immediately.
        if let Some(target) = field("redirect_uri") {
            let fits = target.strip_prefix("http://localhost:").and_then(|r| r.split_once('/')).is_some_and(|(port, way)| {
                port.parse::<u16>().is_ok() && way == "dropbox"
            });
            if !fits {
                return answer(&v, 400, "text/plain; charset=utf-8", &[], b"Invalid redirect_uri");
            }
            let destination = format!("{target}?code={CODE}&state={}", field("state").unwrap_or_default());
            return answer(&v, 302, "text/plain; charset=utf-8", &[("Location", destination)], b"");
        }
        let page = format!(
            "<!doctype html><meta charset=utf-8><title>Dropbox mock</title>\
             <p>Dropbox mock: login for <b>{}</b>.<p>Code to copy: <code>{CODE}</code>",
            form(query).iter().find(|(k, _)| k == "client_id").map(|(_, w)| w.as_str()).unwrap_or("?")
        );
        return answer(&v, 200, "text/html; charset=utf-8", &[], page.as_bytes());
    }
    if way == "/oauth2/token" {
        let (status, body) = token(&a, storage);
        return answer(&v, status, "application/json", &[], body.to_string().as_bytes());
    }
    // From here on: API with an access token.
    let mut s = storage.lock().unwrap();
    s.requests += 1;
    if s.throttle > 0 {
        s.throttle -= 1;
        drop(s);
        let (st, b) = error(429, "too_many_requests/");
        return answer(&v, st, "application/json", &[("Retry-After", "1".into())], b.to_string().as_bytes());
    }
    let token = a.header("Authorization").and_then(|w| w.strip_prefix("Bearer ")).unwrap_or("");
    if !s.access.contains(token) {
        drop(s);
        let (st, b) = error(401, "expired_access_token/");
        return answer(&v, st, "application/json", &[], b.to_string().as_bytes());
    }
    match way {
        "/2/files/download" => {
            let arg = arg(&a);
            let p = arg.get("path").and_then(Value::as_str).unwrap_or("");
            match s.files.get(&p.to_lowercase()).cloned() {
                Some(d) => {
                    drop(s);
                    let meta = crate::dropbox::json_ascii(&meta(&d));
                    answer(&v, 200, "application/octet-stream", &[("Dropbox-API-Result", meta)], &d.data)
                }
                None => {
                    drop(s);
                    let (st, b) = error(409, "path/not_found/..");
                    answer(&v, st, "application/json", &[], b.to_string().as_bytes())
                }
            }
        }
        "/2/files/upload" => {
            let (st, b) = upload(&mut s, &arg(&a), a.body.clone());
            drop(s);
            answer(&v, st, "application/json", &[], b.to_string().as_bytes())
        }
        _ => {
            let arg: Value = serde_json::from_slice(&a.body).unwrap_or(Value::Null);
            let (st, b) = rpc(&mut s, way, &arg);
            drop(s);
            answer(&v, st, "application/json", &[], b.to_string().as_bytes())
        }
    }
}

fn arg(a: &Request) -> Value {
    a.header("Dropbox-API-Arg").and_then(|w| serde_json::from_str(w).ok()).unwrap_or(Value::Null)
}

fn form(text: &str) -> Vec<(String, String)> {
    let decode = |s: &str| {
        let b = s.as_bytes();
        let mut out = Vec::new();
        let mut i = 0;
        while i < b.len() {
            match b[i] {
                b'+' => out.push(b' '),
                b'%' if i + 2 < b.len() => {
                    let h = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
                    match h {
                        Some(x) => {
                            out.push(x);
                            i += 2;
                        }
                        None => out.push(b'%'),
                    }
                }
                x => out.push(x),
            }
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    };
    text.split('&').filter_map(|p| p.split_once('=')).map(|(k, w)| (decode(k), decode(w))).collect()
}

fn token(a: &Request, storage: &Mutex<Storage>) -> Result {
    let f = form(&String::from_utf8_lossy(&a.body));
    let field = |k: &str| f.iter().find(|(n, _)| n == k).map(|(_, w)| w.clone()).unwrap_or_default();
    let mut s = storage.lock().unwrap();
    let refresh = match field("grant_type").as_str() {
        "authorization_code" if field("code") == CODE && !field("code_verifier").is_empty() => {
            let r = format!("mock-refresh-{}", s.rev());
            s.refresh.insert(r.clone());
            Some(r)
        }
        "refresh_token" if s.refresh.contains(&field("refresh_token")) => None,
        _ => return (400, json!({"error": "invalid_grant", "error_description": "code or access invalid"})),
    };
    let access = format!("mock-access-{}", s.rev());
    s.access.insert(access.clone());
    let mut v = json!({"access_token": access, "token_type": "bearer", "expires_in": 14400});
    if let Some(r) = refresh {
        v["refresh_token"] = json!(r);
    }
    (200, v)
}

fn meta(d: &File) -> Value {
    json!({
        ".tag": "file",
        "name": d.path.rsplit('/').next().unwrap_or(""),
        "path_display": d.path,
        "path_lower": d.path.to_lowercase(),
        "rev": d.rev,
        "size": d.data.len(),
        "server_modified": d.changed,
        "content_hash": content_hash(&d.data),
    })
}

fn folder_meta(path: &str) -> Value {
    json!({".tag": "folder", "name": path.rsplit('/').next().unwrap_or(""), "path_display": path, "path_lower": path.to_lowercase()})
}

fn upload(s: &mut Storage, arg: &Value, data: Vec<u8>) -> Result {
    let p = arg.get("path").and_then(Value::as_str).unwrap_or("").to_owned();
    if p.is_empty() || !p.starts_with('/') {
        return error(400, "malformed_path/");
    }
    if s.is_folder(&p) {
        return error(409, "path/conflict/folder/..");
    }
    let there = s.files.get(&p.to_lowercase()).cloned();
    let mode = arg.get("mode").cloned().unwrap_or(json!("add"));
    let kind = mode.as_str().map(str::to_owned).or_else(|| mode.get(".tag").and_then(Value::as_str).map(str::to_owned));
    match (kind.as_deref(), &there) {
        (Some("add"), Some(d)) if d.data == data => return (200, meta(d)),
        (Some("add"), Some(_)) => return error(409, "path/conflict/file/.."),
        (Some("update"), Some(d)) if mode.get("update").and_then(Value::as_str) == Some(d.rev.as_str()) => {
            if d.data == data {
                return (200, meta(d));
            }
        }
        (Some("update"), _) => return error(409, "path/conflict/file/.."),
        (Some("add") | Some("overwrite"), _) => {}
        _ => return error(400, "bad_mode/"),
    }
    // Upper and lower case stay as when first created (as at Dropbox).
    let path = there.map(|d| d.path).unwrap_or(p);
    (200, meta(&s.set(&path, data)))
}

fn rpc(s: &mut Storage, way: &str, arg: &Value) -> Result {
    let p = arg.get("path").and_then(Value::as_str).unwrap_or("").to_owned();
    match way {
        "/2/files/get_metadata" => match s.files.get(&p.to_lowercase()) {
            Some(d) => (200, meta(d)),
            None if !p.is_empty() && s.is_folder(&p) => (200, folder_meta(&p)),
            None => error(409, "path/not_found/.."),
        },
        "/2/files/list_folder" => {
            let recursive = arg.get("recursive").and_then(Value::as_bool).unwrap_or(false);
            if !p.is_empty() && !s.is_folder(&p) {
                return error(409, "path/not_found/..");
            }
            page(all(s, &p, recursive), 0, &p, recursive)
        }
        "/2/files/list_folder/continue" => {
            let c = arg.get("cursor").and_then(Value::as_str).unwrap_or("");
            let mut t = c.splitn(3, '|');
            let (Some(since), Some(rec), Some(p)) = (t.next().and_then(|x| x.parse().ok()), t.next(), t.next()) else {
                return error(409, "reset/");
            };
            page(all(s, p, rec == "1"), since, p, rec == "1")
        }
        "/2/files/delete_v2" => {
            let k = p.to_lowercase();
            if let Some(d) = s.files.get(&k) {
                if let Some(r) = arg.get("parent_rev").and_then(Value::as_str)
                    && r != d.rev
                {
                    return error(409, "path_write/conflict/file/..");
                }
                let m = meta(d);
                s.files.remove(&k);
                (200, json!({"metadata": m}))
            } else if !p.is_empty() && s.is_folder(&p) {
                s.files.retain(|n, _| !n.starts_with(&format!("{k}/")));
                (200, json!({"metadata": folder_meta(&p)}))
            } else {
                error(409, "path_lookup/not_found/..")
            }
        }
        "/2/users/get_current_account" => (200, json!({"account_id": s.account, "name": {"display_name": "Mock"}, "email": "mock@example.invalid"})),
        _ => (404, json!({"error_summary": "unknown endpoint"})),
    }
}

/// All entries below `p` (files and the folders in between), sorted.
fn all(s: &Storage, p: &str, recursive: bool) -> Vec<Value> {
    let base = p.to_lowercase();
    // Number of parts of p in the displayed path ("" → 1, "/a" → 2).
    let start = base.split('/').count();
    let mut folder = BTreeMap::new();
    let mut out = Vec::new();
    for (k, d) in &s.files {
        let Some(rest) = k.strip_prefix(&format!("{base}/")) else { continue };
        let n = rest.split('/').count();
        let display: Vec<&str> = d.path.split('/').collect();
        // Folders between p and the file (without recursive only the first level).
        for i in 0..n - 1 {
            if !recursive && i > 0 {
                break;
            }
            let o = display[..start + i + 1].join("/");
            folder.entry(o.to_lowercase()).or_insert(o);
        }
        if recursive || n == 1 {
            out.push(meta(d));
        }
    }
    let mut all: Vec<Value> = folder.values().map(|n| folder_meta(n)).collect();
    all.extend(out);
    all
}

fn page(all: Vec<Value>, since: usize, p: &str, recursive: bool) -> Result {
    let to = (since + PAGE).min(all.len());
    let more = to < all.len();
    (200, json!({"entries": all[since.min(to)..to], "cursor": format!("{to}|{}|{p}", if recursive { 1 } else { 0 }), "has_more": more}))
}

/// Now as ISO 8601 in UTC, without fractions (like Dropbox' `server_modified`).
fn now_iso() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    crate::iso_time(s)
}
