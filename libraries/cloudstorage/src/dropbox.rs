//! Dropbox via the HTTP API v2 (https://www.dropbox.com/developers/documentation/http/documentation).
//!
//! - **Login:** OAuth 2 with PKCE, without a secret and without a redirect: the user opens an address, logs in at
//!   Dropbox and copies the code Dropbox shows them into the app. This becomes a permanent access (refresh token); this
//!   file fetches short-lived access tokens itself.
//! - **Conditional writing:** `files/upload` with `mode: update` and the known revision (`strict_conflict`), for new
//!   files `mode: add`.
//! - **Checksum:** Dropbox' `content_hash` (SHA-256 per 4 MiB, and SHA-256 over those again).
//!
//! `GLACIERPANE_DROPBOX_BASE=http://127.0.0.1:…` redirects all requests to the mock (`mock.rs`) – for tests and for
//! trying things out without an account.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{Provider, Condition, Entry, Error, hex, path_norm};

/// Dropbox accepts at most 150 MB with a single request.
const MAX_UPLOAD: usize = 150 * 1024 * 1024;
const MAX_DOWNLOAD: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Clone, Debug)]
struct Endpoints {
    api: String,
    content: String,
    www: String,
}

impl Endpoints {
    fn all(b: &str) -> Self {
        let b = b.trim_end_matches('/').to_owned();
        Endpoints { api: b.clone(), content: b.clone(), www: b }
    }

    fn from_environment() -> Self {
        match std::env::var("GLACIERPANE_DROPBOX_BASE") {
            Ok(b) if !b.is_empty() => Self::all(&b),
            _ => Endpoints {
                api: "https://api.dropboxapi.com".into(),
                content: "https://content.dropboxapi.com".into(),
                www: "https://www.dropbox.com".into(),
            },
        }
    }
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_per_read(Some(Duration::from_secs(60)))
        .timeout_per_write(Some(Duration::from_secs(60)))
        .user_agent(concat!("glacierpane-cloudstorage/", env!("CARGO_PKG_VERSION")))
        .build()
        .into()
}

fn net_error(e: ureq::Error) -> Error {
    match e {
        ureq::Error::Io(_) | ureq::Error::Timeout(_) | ureq::Error::HostNotFound | ureq::Error::ConnectionFailed => {
            Error::Net(e.to_string())
        }
        ureq::Error::BodyExceedsLimit(_) => Error::Otherwise("file too large".into()),
        e => Error::Otherwise(format!("Dropbox: {e}")),
    }
}

/// For headers: JSON in which everything except ASCII is written as `\uXXXX` (Dropbox requires this for `Dropbox-API-Arg`).
pub(crate) fn json_ascii(v: &Value) -> String {
    let mut out = String::new();
    for c in v.to_string().chars() {
        if c.is_ascii() && c != '\u{7f}' {
            out.push(c);
        } else {
            let mut buffer = [0u16; 2];
            for e in c.encode_utf16(&mut buffer) {
                out.push_str(&format!("\\u{e:04x}"));
            }
        }
    }
    out
}

fn url_part(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn b64url(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

/// Dropbox' `content_hash`: SHA-256 per block of 4 MiB, the results concatenated, SHA-256 of that.
pub fn content_hash(data: &[u8]) -> String {
    let mut overall = Sha256::new();
    for block in data.chunks(4 * 1024 * 1024) {
        overall.update(Sha256::digest(block));
    }
    hex(&overall.finalize())
}

/// Entry from Dropbox metadata (`.tag`: file, folder; deleted → `None`).
fn entry(v: &Value) -> Option<Entry> {
    let kind = v.get(".tag").and_then(Value::as_str)?;
    let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    let path = text("path_display").or_else(|| text("path_lower"))?;
    match kind {
        "file" => Some(Entry {
            path,
            folder: false,
            revision: text("rev")?,
            size: v.get("size").and_then(Value::as_u64).unwrap_or(0),
            changed: text("server_modified"),
            hash: text("content_hash"),
        }),
        "folder" => Some(Entry { path, folder: true, revision: String::new(), size: 0, changed: None, hash: None }),
        _ => None,
    }
}

struct Reply {
    status: u16,
    /// Header `Dropbox-API-Result` (metadata when downloading).
    result: Option<String>,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Result<Value, Error> {
        serde_json::from_slice(&self.body).map_err(|e| Error::Otherwise(format!("Dropbox: unexpected answer ({e})")))
    }

    /// `error_summary` of an error answer, e.g. `path/not_found/..`.
    fn summary(&self) -> String {
        serde_json::from_slice::<Value>(&self.body)
            .ok()
            .and_then(|v| v.get("error_summary").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| String::from_utf8_lossy(&self.body).chars().take(300).collect())
    }

    fn error(&self, path: &str) -> Error {
        let z = self.summary();
        match self.status {
            409 if z.contains("not_found") => Error::NotFound(path.to_owned()),
            409 if z.contains("conflict") => Error::Conflict(path.to_owned()),
            409 if z.contains("insufficient_space") => Error::Otherwise("Dropbox is full".into()),
            409 if z.contains("malformed_path") || z.contains("disallowed_name") => {
                Error::Otherwise(format!("Name not allowed in Dropbox: {path}"))
            }
            // The app lacks a permission (app console, tab “Permissions”). An access created before gets it only with
            // a new login.
            400 if z.contains("required scope") => {
                let right = z.split("required scope '").nth(1).and_then(|r| r.split('\'').next()).unwrap_or("?");
                Error::Login(format!(
                    "The Dropbox app lacks the permission {right} (Dropbox app console, tab “Permissions”); log in again afterwards"
                ))
            }
            _ => Error::Otherwise(format!("Dropbox ({}): {z}", self.status)),
        }
    }
}

pub struct Dropbox {
    app_key: String,
    refresh_token: String,
    endpoints: Endpoints,
    agent: ureq::Agent,
    /// Access token and until when it is valid.
    token: Mutex<Option<(String, Instant)>>,
}

impl Dropbox {
    pub fn new(app_key: &str, refresh_token: &str) -> Self {
        Dropbox {
            app_key: app_key.to_owned(),
            refresh_token: refresh_token.to_owned(),
            endpoints: Endpoints::from_environment(),
            agent: agent(),
            token: Mutex::new(None),
        }
    }

    /// Send all requests to `base` (mock in tests) instead of to Dropbox.
    pub fn redirect(mut self, base: &str) -> Self {
        self.endpoints = Endpoints::all(base);
        self
    }

    pub fn from_access(z: &Value) -> Result<Self, Error> {
        let text = |k: &str| {
            z.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| Error::Login(format!("{k} is missing in the access")))
        };
        Ok(Self::new(text("appKey")?, text("refreshToken")?))
    }

    /// The permanent access that the app remembers (it contains the refresh token: treat it like a password).
    pub fn access(&self) -> Value {
        json!({"provider": "dropbox", "appKey": self.app_key, "refreshToken": self.refresh_token})
    }

    fn access_token(&self, renew: bool) -> Result<String, Error> {
        let mut t = self.token.lock().unwrap();
        if !renew && let Some((token, to)) = t.as_ref() && Instant::now() < *to {
            return Ok(token.clone());
        }
        let reply = self
            .agent
            .post(format!("{}/oauth2/token", self.endpoints.api))
            .send_form([
                ("grant_type", "refresh_token"),
                ("refresh_token", self.refresh_token.as_str()),
                ("client_id", self.app_key.as_str()),
            ])
            .map_err(net_error)?;
        let (token, to) = read_token(reply)?;
        *t = Some((token.clone(), to));
        Ok(token)
    }

    /// A request with an access token; renews the token once on 401, waits briefly on 429/5xx and tries again.
    fn send(&self, url: &str, header: &[(&str, String)], body: Option<(&str, &[u8])>) -> Result<Reply, Error> {
        let mut renewed = false;
        let mut fetch_again = false;
        for attempt in 0..4 {
            let token = self.access_token(std::mem::take(&mut fetch_again))?;
            let mut r = self.agent.post(url).header("Authorization", format!("Bearer {token}"));
            for (k, v) in header {
                r = r.header(*k, v.as_str());
            }
            let mut res = match body {
                Some((kind, data)) => r.content_type(kind).send(data),
                None => r.send_empty(),
            }
            .map_err(net_error)?;
            let status = res.status().as_u16();
            let head_value = |k: &str| res.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_owned);
            let result = head_value("Dropbox-API-Result");
            let wait = head_value("Retry-After").and_then(|s| s.trim().parse::<u64>().ok());
            let data = res.body_mut().with_config().limit(MAX_DOWNLOAD).read_to_vec().map_err(net_error)?;
            let a = Reply { status, result, body: data };
            match status {
                401 if !renewed => (renewed, fetch_again) = (true, true),
                401 => return Err(Error::Login(a.summary())),
                429 | 503 => {
                    let s = wait.unwrap_or(2);
                    if attempt >= 2 || s > 15 {
                        return Err(Error::Throttled(s));
                    }
                    std::thread::sleep(Duration::from_secs(s));
                }
                500..=599 if attempt < 2 => std::thread::sleep(Duration::from_millis(500 << attempt)),
                _ => return Ok(a),
            }
        }
        Err(Error::Otherwise("Dropbox does not answer as expected".into()))
    }

    fn rpc(&self, endpoint: &str, arg: &Value) -> Result<Reply, Error> {
        let url = format!("{}/2/{endpoint}", self.endpoints.api);
        self.send(&url, &[], Some(("application/json", arg.to_string().as_bytes())))
    }

    fn content(&self, endpoint: &str, arg: &Value, data: Option<&[u8]>) -> Result<Reply, Error> {
        let url = format!("{}/2/{endpoint}", self.endpoints.content);
        let header = [("Dropbox-API-Arg", json_ascii(arg))];
        self.send(&url, &header, data.map(|d| ("application/octet-stream", d)))
    }

    fn file_path(path: &str) -> Result<String, Error> {
        let p = path_norm(path);
        if p.is_empty() { Err(Error::Otherwise("expected the path of a file, not the root".into())) } else { Ok(p) }
    }
}

fn read_token(mut reply: ureq::http::Response<ureq::Body>) -> Result<(String, Instant), Error> {
    let status = reply.status().as_u16();
    let v: Value = reply.body_mut().read_json().unwrap_or(Value::Null);
    if status != 200 {
        let reason = v.get("error_description").or_else(|| v.get("error")).and_then(Value::as_str).unwrap_or("rejected");
        return Err(if status == 400 || status == 401 {
            Error::Login(format!("Dropbox: {reason}"))
        } else {
            Error::Otherwise(format!("Dropbox ({status}): {reason}"))
        });
    }
    let token = v.get("access_token").and_then(Value::as_str).ok_or_else(|| Error::Otherwise("Dropbox: no access_token".into()))?;
    // One minute of margin so that the token does not expire in the middle of a request.
    let seconds = v.get("expires_in").and_then(Value::as_u64).unwrap_or(3600).saturating_sub(60).max(30);
    Ok((token.to_owned(), Instant::now() + Duration::from_secs(seconds)))
}

impl Provider for Dropbox {
    fn name(&self) -> &'static str {
        "dropbox"
    }

    fn info(&self, path: &str) -> Result<Option<Entry>, Error> {
        let p = path_norm(path);
        if p.is_empty() {
            return Ok(Some(Entry { path: String::new(), folder: true, revision: String::new(), size: 0, changed: None, hash: None }));
        }
        let a = self.rpc("files/get_metadata", &json!({"path": p}))?;
        match a.status {
            200 => Ok(entry(&a.json()?)),
            409 if a.summary().contains("not_found") => Ok(None),
            _ => Err(a.error(&p)),
        }
    }

    fn list(&self, folder: &str, recursive: bool) -> Result<Vec<Entry>, Error> {
        let p = path_norm(folder);
        let mut a = self.rpc("files/list_folder", &json!({"path": p, "recursive": recursive, "include_deleted": false}))?;
        let mut out = Vec::new();
        loop {
            if a.status != 200 {
                return Err(a.error(if p.is_empty() { "/" } else { &p }));
            }
            let v = a.json()?;
            out.extend(v.get("entries").and_then(Value::as_array).into_iter().flatten().filter_map(entry));
            if !v.get("has_more").and_then(Value::as_bool).unwrap_or(false) {
                break;
            }
            let cursor = v.get("cursor").and_then(Value::as_str).unwrap_or_default();
            a = self.rpc("files/list_folder/continue", &json!({"cursor": cursor}))?;
        }
        // Recursively, Dropbox delivers the folder itself too.
        out.retain(|e| !(e.folder && path_norm(&e.path).eq_ignore_ascii_case(&p)));
        Ok(out)
    }

    fn read(&self, path: &str) -> Result<(Vec<u8>, Entry), Error> {
        let p = Self::file_path(path)?;
        let a = self.content("files/download", &json!({"path": p}), None)?;
        if a.status != 200 {
            return Err(a.error(&p));
        }
        let mut meta: Value = a
            .result
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .ok_or_else(|| Error::Otherwise("Dropbox: details of the file are missing".into()))?;
        meta[".tag"] = json!("file");
        let mut e = entry(&meta).ok_or_else(|| Error::Otherwise("Dropbox: details of the file are incomplete".into()))?;
        e.size = a.body.len() as u64;
        Ok((a.body, e))
    }

    fn write(&self, path: &str, data: &[u8], when: &Condition) -> Result<Entry, Error> {
        let p = Self::file_path(path)?;
        if data.len() > MAX_UPLOAD {
            return Err(Error::Otherwise("Files over 150 MB do not work with Dropbox yet".into()));
        }
        let mode = match when {
            Condition::Always => json!("overwrite"),
            Condition::New => json!("add"),
            Condition::Revision(r) => json!({".tag": "update", "update": r}),
        };
        let arg = json!({"path": p, "mode": mode, "autorename": false, "mute": true, "strict_conflict": true});
        let a = self.content("files/upload", &arg, Some(data))?;
        if a.status != 200 {
            return Err(a.error(&p));
        }
        let mut v = a.json()?;
        v[".tag"] = json!("file");
        let e = entry(&v).ok_or_else(|| Error::Otherwise("Dropbox: answer without details of the file".into()))?;
        // `add` reports no conflict if an equal file already exists; then the content is right anyway. But a different
        // file must not go unnoticed.
        if *when == Condition::New && e.hash.as_deref().is_some_and(|h| h != content_hash(data)) {
            return Err(Error::Conflict(p));
        }
        Ok(e)
    }

    fn remove(&self, path: &str, revision: Option<&str>) -> Result<(), Error> {
        let p = Self::file_path(path)?;
        let mut arg = json!({"path": p});
        if let Some(r) = revision {
            match self.info(&p)? {
                None => return Err(Error::NotFound(p)),
                Some(e) if e.revision != r => return Err(Error::Conflict(p)),
                Some(_) => arg["parent_rev"] = json!(r),
            }
        }
        let a = self.rpc("files/delete_v2", &arg)?;
        match a.status {
            200 => Ok(()),
            409 if a.summary().contains("not_found") => Err(Error::NotFound(p)),
            // The revision no longer matched (written between looking and deleting).
            409 if revision.is_some() => Err(Error::Conflict(p)),
            _ => Err(a.error(&p)),
        }
    }

    fn hash(&self, data: &[u8]) -> Option<String> {
        Some(content_hash(data))
    }

    fn account(&self) -> Result<Value, Error> {
        let url = format!("{}/2/users/get_current_account", self.endpoints.api);
        let a = self.send(&url, &[], Some(("application/json", b"null")))?;
        if a.status != 200 {
            return Err(a.error("account"));
        }
        let v = a.json()?;
        Ok(json!({
            "id": v.get("account_id").and_then(Value::as_str),
            "name": v.pointer("/name/display_name").and_then(Value::as_str),
            "email": v.get("email").and_then(Value::as_str),
        }))
    }
}

/// A login that was started: address for the user, secret (PKCE) for finishing.
#[derive(Clone)]
pub struct Login {
    pub url: String,
    app_key: String,
    verifier: String,
    endpoints: Endpoints,
    /// With a redirect: address Dropbox sends the browser to, and check value.
    pub redirect: Option<(String, String)>,
}

fn localhost(port: u16) -> String {
    format!("http://localhost:{port}/dropbox")
}

impl Login {
    pub fn start(app_key: &str) -> Result<Self, Error> {
        Self::start_at(app_key, Endpoints::from_environment(), None)
    }

    /// With a redirect to `http://localhost:<port>/dropbox` (receiver: `redirect::Receiver`).
    /// For localhost Dropbox accepts any port if `http://localhost:<any port>/dropbox` is entered under “Redirect URIs”
    /// in the app console.
    pub fn with_redirect(app_key: &str, port: u16) -> Result<Self, Error> {
        Self::start_at(app_key, Endpoints::from_environment(), Some(localhost(port)))
    }

    /// With a return to the app itself (Android, D-064): `db-<app key>://2/token`. With this address the system opens
    /// the app that has registered the scheme `db-<app key>`; the app gives the address to `login.finish`.
    pub fn with_return(app_key: &str) -> Result<Self, Error> {
        Self::start_at(app_key, Endpoints::from_environment(), Some(format!("db-{}://2/token", app_key.trim())))
    }

    /// Like `start`, but at `base` (mock in tests).
    pub fn redirected(app_key: &str, base: &str) -> Result<Self, Error> {
        Self::start_at(app_key, Endpoints::all(base), None)
    }

    pub fn redirected_with_redirect(app_key: &str, base: &str, port: u16) -> Result<Self, Error> {
        Self::start_at(app_key, Endpoints::all(base), Some(localhost(port)))
    }

    fn start_at(app_key: &str, endpoints: Endpoints, target: Option<String>) -> Result<Self, Error> {
        if app_key.trim().is_empty() {
            return Err(Error::Otherwise("the app key is missing (from the Dropbox app console)".into()));
        }
        let mut random = [0u8; 64];
        getrandom::fill(&mut random).map_err(|e| Error::Otherwise(format!("no randomness: {e}")))?;
        let verifier = b64url(&random[..48]);
        let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
        let mut url = format!(
            "{}/oauth2/authorize?client_id={}&response_type=code&code_challenge={challenge}&code_challenge_method=S256&token_access_type=offline",
            endpoints.www,
            url_part(app_key.trim()),
        );
        let redirect = target.map(|z| (z, b64url(&random[48..])));
        if let Some((address, state)) = &redirect {
            url.push_str(&format!("&redirect_uri={}&state={state}", url_part(address)));
        }
        Ok(Login { url, app_key: app_key.trim().to_owned(), verifier, endpoints, redirect })
    }

    /// Fetch the permanent access with the code that Dropbox has shown to the user (or sent to the redirect).
    pub fn finish(&self, code: &str) -> Result<Dropbox, Error> {
        let mut fields = vec![
            ("code", code.trim()),
            ("grant_type", "authorization_code"),
            ("code_verifier", self.verifier.as_str()),
            ("client_id", self.app_key.as_str()),
        ];
        if let Some((address, _)) = &self.redirect {
            fields.push(("redirect_uri", address.as_str()));
        }
        let mut reply = agent()
            .post(format!("{}/oauth2/token", self.endpoints.api))
            .send_form(fields)
            .map_err(net_error)?;
        let status = reply.status().as_u16();
        let v: Value = reply.body_mut().read_json().unwrap_or(Value::Null);
        if status != 200 {
            let reason = v.get("error_description").or_else(|| v.get("error")).and_then(Value::as_str).unwrap_or("rejected");
            return Err(Error::Login(format!("Dropbox rejects the code: {reason}")));
        }
        let refresh = v
            .get("refresh_token")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Otherwise("Dropbox: no refresh_token (token_access_type=offline?)".into()))?;
        let mut d = Dropbox::new(&self.app_key, refresh);
        d.endpoints = self.endpoints.clone();
        if let Some(t) = v.get("access_token").and_then(Value::as_str) {
            let s = v.get("expires_in").and_then(Value::as_u64).unwrap_or(3600).saturating_sub(60).max(30);
            *d.token.lock().unwrap() = Some((t.to_owned(), Instant::now() + Duration::from_secs(s)));
        }
        Ok(d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_permission_means_login() {
        let body = b"Error in call to API function \"files/upload\": Your app (ID: 1) is not permitted to access this endpoint because it does not have the required scope 'files.content.write'. The owner of the app can enable the scope for the app using the Permissions tab on the App Console.";
        let a = Reply { status: 400, result: None, body: body.to_vec() };
        match a.error("/a.txt") {
            Error::Login(m) => assert!(m.contains("files.content.write"), "{m}"),
            f => panic!("{f:?}"),
        }
    }

    #[test]
    fn header_line_only_ascii() {
        assert_eq!(json_ascii(&json!({"path": "/Gr\u{f6}\u{df}e \u{1f600}"})), r#"{"path":"/Gr\u00f6\u00dfe \ud83d\ude00"}"#);
    }

    #[test]
    fn content_hash_like_dropbox() {
        // Empty file: SHA-256 over nothing.
        assert_eq!(content_hash(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        // One block: SHA-256(SHA-256(data)).
        let one = hex(&Sha256::digest(Sha256::digest(b"abc")));
        assert_eq!(content_hash(b"abc"), one);
    }
}
