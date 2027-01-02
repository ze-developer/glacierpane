//! glacierpane-cloudstorage: read files in a cloud storage and write them **conditionally** – today at Dropbox, later
//! at other providers with the same interface ([`Provider`]).
//!
//! Conditionally means: writing and deleting only succeed if the file still has the revision we know (or does not exist
//! at all yet). So no device overwrites the change of another one without noticing (D-048). Merging does not happen
//! here but in `libraries/foldersync` or in the app.
//!
//! Paths are the same for all providers: `/Folder/File.txt`, the root is `""` or `/`. What the root is depends on the
//! provider (for a Dropbox app with “App folder” the folder `Apps/<name of the app>`).

pub mod mock;
pub mod dropbox;
pub mod program;
pub mod redirect;

use serde_json::{Value, json};

/// A file or a folder in the cloud storage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// As the provider shows it, starts with `/`.
    pub path: String,
    pub folder: bool,
    /// Revision of the file (empty for folders). Changes with every write.
    pub revision: String,
    pub size: u64,
    /// Last change according to the server, ISO 8601 (UTC).
    pub changed: Option<String>,
    /// Checksum of the content in the manner of the provider ([`Provider::hash`] computes it locally).
    pub hash: Option<String>,
}

impl Entry {
    pub fn json(&self) -> Value {
        json!({
            "path": self.path,
            "folder": self.folder,
            "revision": if self.folder { Value::Null } else { Value::String(self.revision.clone()) },
            "size": self.size,
            "modified": self.changed,
            "hash": self.hash,
        })
    }
}

/// When a write may succeed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Condition {
    /// Always (overwrites what is there).
    Always,
    /// Only if the file does not exist yet.
    New,
    /// Only if the file has exactly this revision.
    Revision(String),
}

/// Errors an app has to distinguish; `code()` is how they appear in the protocol.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// The file or folder does not exist.
    NotFound(String),
    /// The condition is not met: somebody else has written in the meantime.
    Conflict(String),
    /// Not logged in (any more): access invalid or revoked.
    Login(String),
    /// No connection (offline, timeout).
    Net(String),
    /// Too many requests: wait this many seconds.
    Throttled(u64),
    Otherwise(String),
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::NotFound(_) => "not_found",
            Error::Conflict(_) => "conflict",
            Error::Login(_) => "auth",
            Error::Net(_) => "network",
            Error::Throttled(_) => "rate_limited",
            Error::Otherwise(_) => "other",
        }
    }

    pub fn json(&self) -> Value {
        let mut v = json!({"message": self.to_string(), "code": self.code()});
        if let Error::Throttled(s) = self {
            v["retryAfter"] = json!(s);
        }
        v
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NotFound(p) => write!(f, "not found: {p}"),
            Error::Conflict(p) => write!(f, "changed in the meantime: {p}"),
            Error::Login(m) => write!(f, "login required: {m}"),
            Error::Net(m) => write!(f, "no connection: {m}"),
            Error::Throttled(s) => write!(f, "too many requests, try again in {s} s"),
            Error::Otherwise(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for Error {}

/// A cloud storage. Every provider (Dropbox, later WebDAV, Google Drive …) implements the same functions.
pub trait Provider: Send + Sync {
    /// Short name, e.g. `dropbox`.
    fn name(&self) -> &'static str;
    /// Details of a file or a folder; `None` if it does not exist.
    fn info(&self, path: &str) -> Result<Option<Entry>, Error>;
    /// Content of a folder (with `recursive` also of all subfolders). If the folder is missing: `NotFound`.
    fn list(&self, folder: &str, recursive: bool) -> Result<Vec<Entry>, Error>;
    fn read(&self, path: &str) -> Result<(Vec<u8>, Entry), Error>;
    /// Writes the whole file; missing folders are created. If the condition is not met: `Conflict`, and nothing was
    /// changed.
    fn write(&self, path: &str, data: &[u8], when: &Condition) -> Result<Entry, Error>;
    /// Deletes a file (or a folder with its content). With `revision` only if the file still has this revision,
    /// otherwise `Conflict`.
    fn remove(&self, path: &str, revision: Option<&str>) -> Result<(), Error>;
    /// The same checksum as `Entry::hash`, computed locally; this shows without downloading whether two contents are
    /// equal.
    fn hash(&self, data: &[u8]) -> Option<String>;
    /// Who is logged in (`id`: stable, `name`, `email`), as far as the provider tells.
    fn account(&self) -> Result<Value, Error> {
        Ok(Value::Null)
    }
}

/// A provider as the account management of Glacierpane offers it to the user (D-058).
///
/// A new provider is only added here (plus `connect` and `login.start` in `program.rs`); every app that uses `account`
/// then offers it by itself.
pub struct ProviderDetails {
    /// Like `provider` in the access.
    pub id: &'static str,
    /// Display name.
    pub name: &'static str,
    /// Glacierpane's app key at this provider (not secret: login with PKCE).
    pub app_key: &'static str,
    /// Environment variable that sets another app key for trying things out.
    pub app_key_variable: &'static str,
}

impl ProviderDetails {
    pub fn id(&self) -> String {
        std::env::var(self.app_key_variable).ok().filter(|k| !k.is_empty()).unwrap_or_else(|| self.app_key.to_owned())
    }

    pub fn json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "appKey": self.id()})
    }
}

/// All providers; the first one is the default.
pub const PROVIDER: &[ProviderDetails] =
    &[ProviderDetails { id: "dropbox", name: "Dropbox", app_key: "b3qim03nrk32ikk", app_key_variable: "GLACIERPANE_DROPBOX_KEY" }];

/// Normalize a path: exactly one `/` at the front, none at the end, no double ones; root = `""`.
pub fn path_norm(p: &str) -> String {
    let parts: Vec<&str> = p.split('/').filter(|t| !t.is_empty() && *t != ".").collect();
    if parts.is_empty() { String::new() } else { format!("/{}", parts.join("/")) }
}

/// Access from JSON (`{"provider": "dropbox", "appKey": …, "refreshToken": …}`) to a provider.
pub fn connect(access: &Value) -> Result<Box<dyn Provider>, Error> {
    match access.get("provider").and_then(Value::as_str) {
        Some("dropbox") => Ok(Box::new(dropbox::Dropbox::from_access(access)?)),
        Some(a) => Err(Error::Otherwise(format!("unknown provider: {a:?}"))),
        None => Err(Error::Otherwise("provider is missing in the access".into())),
    }
}

/// Seconds since 1970 as ISO 8601 in UTC, e.g. `2026-12-16T14:03:00Z`.
pub fn iso_time(seconds: i64) -> String {
    let (days, rest) = (seconds.div_euclid(86400), seconds.rem_euclid(86400));
    // Calendar date from days since 1970 (Howard Hinnant, civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Base64 (standard, with `=`), as used in the protocol for file contents.
pub fn b64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub fn from_b64(text: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text).map_err(|e| format!("not valid Base64: {e}"))
}

/// Write a file so that it is never half there: first next to it, then rename.
pub fn write_file(target: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(o) = target.parent() {
        std::fs::create_dir_all(o)?;
    }
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = target.with_file_name(format!(".{name}.{}.glacierpane-tmp", std::process::id()));
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, target).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        assert_eq!(path_norm(""), "");
        assert_eq!(path_norm("/"), "");
        assert_eq!(path_norm("a//b/"), "/a/b");
        assert_eq!(path_norm("/Notes/./x.txt"), "/Notes/x.txt");
    }

    #[test]
    fn time() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_time(1_797_436_800), "2026-12-16T16:00:00Z");
        assert_eq!(iso_time(951_782_400), "2000-02-29T00:00:00Z");
    }
}
