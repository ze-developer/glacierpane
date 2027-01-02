//! glacierpane-foldersync: sync a local folder with a remote – today a folder in the cloud storage
//! (`libraries/cloudstorage`), later others too (e.g. a second device in the same network).
//!
//! Method (D-048):
//! - The remote holds **one** version per file. Writing is always **conditional** (only if it still has the known
//!   revision); if that fails, another device has written in the meantime, and it starts over.
//! - For each file the device remembers the **base**: the last version on which it agreed with the remote (content and
//!   revision, in the folder of the state). This makes clear who has changed what:
//!   only here → upload; only there → download; on both sides → **merge** with `merge(base, local, remote)` of the app.
//! - If the app cannot merge, the remote wins, and the local version stays next to it as a conflict copy (also
//!   uploaded) – nothing gets lost.
//! - Deleting against changing: the change wins.
//!
//! The library knows nothing about file formats; merging is up to the app.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use cloudstorage::{Provider, Condition, Entry, Error, write_file, path_norm};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Name of the folder for the state in the local folder (never synced).
pub const STATE_FOLDER: &str = ".foldersync";

/// Where it syncs to. Paths are relative and separated by `/` (`Folder/File.txt`).
pub trait Peer: Send + Sync {
    /// Identifier under which the state is saved, e.g. `dropbox:/Notes`.
    fn id(&self) -> String;
    /// Stable id of the account behind it (`None`: unknown). If it changes, nothing known before counts any more:
    /// otherwise every file that another account does not have would look deleted there.
    fn account(&self) -> Result<Option<String>, Error> {
        Ok(None)
    }
    /// All files (recursive), `Entry::path` relative. If the folder does not exist: empty.
    fn files(&self) -> Result<Vec<Entry>, Error>;
    fn info(&self, path: &str) -> Result<Option<Entry>, Error>;
    fn read(&self, path: &str) -> Result<(Vec<u8>, Entry), Error>;
    fn write(&self, path: &str, data: &[u8], when: &Condition) -> Result<Entry, Error>;
    fn remove(&self, path: &str, revision: &str) -> Result<(), Error>;
    /// Checksum like `Entry::hash`, if the remote has one.
    fn hash(&self, data: &[u8]) -> Option<String>;
}

/// A folder at a provider from `cloudstorage`.
pub struct CloudFolder {
    provider: Arc<dyn Provider>,
    folder: String,
}

impl CloudFolder {
    pub fn new(provider: Arc<dyn Provider>, folder: &str) -> Self {
        CloudFolder { provider, folder: path_norm(folder) }
    }

    fn full(&self, rel: &str) -> String {
        format!("{}/{rel}", self.folder)
    }

    fn relative(&self, mut e: Entry) -> Option<Entry> {
        let p = path_norm(&e.path);
        // Dropbox does not distinguish upper and lower case: compare the prefix the same way.
        let n = self.folder.len();
        if p.len() <= n + 1 || !p[..n].eq_ignore_ascii_case(&self.folder) || !p.is_char_boundary(n) {
            return None;
        }
        e.path = p[n + 1..].to_owned();
        Some(e)
    }
}

impl Peer for CloudFolder {
    fn id(&self) -> String {
        format!("{}:{}", self.provider.name(), if self.folder.is_empty() { "/" } else { &self.folder })
    }

    fn account(&self) -> Result<Option<String>, Error> {
        Ok(self.provider.account()?.get("id").and_then(Value::as_str).map(str::to_owned))
    }

    fn files(&self) -> Result<Vec<Entry>, Error> {
        match self.provider.list(&self.folder, true) {
            Ok(l) => Ok(l.into_iter().filter(|e| !e.folder).filter_map(|e| self.relative(e)).collect()),
            Err(Error::NotFound(_)) => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    fn info(&self, path: &str) -> Result<Option<Entry>, Error> {
        Ok(self.provider.info(&self.full(path))?.filter(|e| !e.folder).and_then(|e| self.relative(e)))
    }

    fn read(&self, path: &str) -> Result<(Vec<u8>, Entry), Error> {
        let (d, e) = self.provider.read(&self.full(path))?;
        let e = self.relative(e).ok_or_else(|| Error::Otherwise(format!("unexpected path for {path}")))?;
        Ok((d, e))
    }

    fn write(&self, path: &str, data: &[u8], when: &Condition) -> Result<Entry, Error> {
        let e = self.provider.write(&self.full(path), data, when)?;
        self.relative(e).ok_or_else(|| Error::Otherwise(format!("unexpected path for {path}")))
    }

    fn remove(&self, path: &str, revision: &str) -> Result<(), Error> {
        self.provider.remove(&self.full(path), Some(revision))
    }

    fn hash(&self, data: &[u8]) -> Option<String> {
        self.provider.hash(data)
    }
}

/// What the app gets for merging: path, base (if known), local and remote version. `Ok(None)`: cannot merge → conflict
/// copy.
pub type Merge<'a> = &'a (dyn Fn(&str, Option<&[u8]>, &[u8], &[u8]) -> Result<Option<Vec<u8>>, String> + Sync);

/// Result of a sync (paths relative).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Report {
    pub uploaded: Vec<String>,
    pub downloaded: Vec<String>,
    pub merged: Vec<String>,
    /// Local versions that could not be merged (new name).
    pub conflict_copies: Vec<String>,
    pub deleted_local: Vec<String>,
    pub deleted_removes: Vec<String>,
    /// (path, reason); these files have their turn again next time.
    pub error: Vec<(String, String)>,
    pub unchanged: usize,
    /// Stopped because all further files would fail the same way (offline, login required, slowed down).
    pub abort: Option<Error>,
}

impl Report {
    pub fn json(&self) -> Value {
        json!({
            "uploaded": self.uploaded,
            "downloaded": self.downloaded,
            "merged": self.merged,
            "conflictCopies": self.conflict_copies,
            "deletedLocal": self.deleted_local,
            "deletedRemote": self.deleted_removes,
            "errors": self.error.iter().map(|(p, m)| json!({"path": p, "message": m})).collect::<Vec<_>>(),
            "unchanged": self.unchanged,
            "aborted": self.abort.as_ref().map(Error::json),
        })
    }
}

/// What was known about a file at the last agreement.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Base {
    /// Path as written (upper/lower case).
    path: String,
    revision: String,
    sha: String,
    /// Size and modification time of the local file afterwards: if they still match, it is unchanged.
    size: u64,
    time: u64,
}

#[derive(Default)]
struct Status {
    id: String,
    /// Account the files were agreed with (`Peer::account`).
    account: Option<String>,
    /// Key: path in lower case.
    files: BTreeMap<String, Base>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Stamp {
    size: u64,
    time: u64,
}

#[derive(Clone, Debug)]
struct Local {
    path: String,
    stamp: Stamp,
}

fn sha(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

/// `Ok(None)` only if the file is certainly not there. Everything else (no permission, broken drive) is an error:
/// taking it for “deleted” would delete the file on the other devices too.
fn stamp(p: &Path) -> std::io::Result<Option<Stamp>> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let m = match std::fs::metadata(p) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return Ok(None),
        Err(e) if matches!(e.kind(), NotFound | NotADirectory) => return Ok(None),
        Err(e) => return Err(e),
    };
    let time = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos() as u64).unwrap_or(0);
    Ok(Some(Stamp { size: m.len(), time }))
}

/// Only paths like `a/b.txt`: no empty parts, no `.`/`..`, nothing absolute – a name from the remote must never write
/// outside the folder.
fn safe(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains('\\')
        && !rel.contains('\0')
        && rel.split('/').all(|t| !t.is_empty() && t != "." && t != "..")
        && !rel.split('/').next().is_some_and(|t| t == STATE_FOLDER)
}

/// Conflict copy: `Note.txt` → `Note (Conflict 2026-12-16 140300).txt`.
fn conflict_name(rel: &str) -> String {
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let z = cloudstorage::iso_time(now); // 2026-12-16T14:03:00Z
    let mark = format!("conflict {} {}", &z[..10], z[11..19].replace(':', ""));
    let (folder, name) = rel.rsplit_once('/').map(|(o, n)| (format!("{o}/"), n)).unwrap_or((String::new(), rel));
    match name.rsplit_once('.').filter(|(s, _)| !s.is_empty()) {
        Some((stem, extension)) => format!("{folder}{stem} ({mark}).{extension}"),
        None => format!("{folder}{name} ({mark})"),
    }
}

pub struct FolderSync {
    local: PathBuf,
    state: PathBuf,
    only: Option<BTreeSet<String>>,
    peer: Box<dyn Peer>,
}

/// How a file stands right now (without asking the remote).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileStatus {
    pub path: String,
    /// `synced`, `changed`, `new` or `deleted` (deleted locally, not synced yet).
    pub state: &'static str,
    pub size: Option<u64>,
}

impl FolderSync {
    /// `local`: the folder on this device. `state`: where base and state are (default:
    /// `local/.foldersync/<identifier>`). `only`: only these files (relative), otherwise all.
    pub fn new(local: &Path, peer: Box<dyn Peer>, state: Option<&Path>, only: Option<Vec<String>>) -> Result<Self, Error> {
        let id = peer.id();
        let state = state.map(Path::to_path_buf).unwrap_or_else(|| {
            let name: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
            local.join(STATE_FOLDER).join(format!("{name}-{}", &sha(id.as_bytes())[..8]))
        });
        let only = match only {
            Some(l) => {
                let mut s = BTreeSet::new();
                for p in l {
                    let p = p.replace('\\', "/").trim_start_matches('/').to_owned();
                    if !safe(&p) {
                        return Err(Error::Otherwise(format!("invalid path: {p:?}")));
                    }
                    s.insert(p.to_lowercase());
                }
                Some(s)
            }
            None => None,
        };
        std::fs::create_dir_all(local).map_err(|e| Error::Otherwise(format!("{}: {e}", local.display())))?;
        Ok(FolderSync { local: local.to_path_buf(), state, only, peer })
    }

    pub fn id(&self) -> String {
        self.peer.id()
    }

    fn load_status(&self) -> Result<Status, Error> {
        let id = self.peer.id();
        let file = self.state.join("status.json");
        let text = match std::fs::read_to_string(&file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Status { id, ..Status::default() }),
            Err(e) => return Err(Error::Otherwise(format!("{}: {e}", file.display()))),
        };
        let v: Value = serde_json::from_str(&text).map_err(|e| Error::Otherwise(format!("{}: {e}", file.display())))?;
        let saved = v.get("remote").and_then(Value::as_str).unwrap_or("");
        if saved != id {
            return Err(Error::Otherwise(format!("The state in {} belongs to {saved}, not to {id}", self.state.display())));
        }
        let mut files = BTreeMap::new();
        for (k, b) in v.get("files").and_then(Value::as_object).into_iter().flatten() {
            let t = |f: &str| b.get(f).and_then(Value::as_str).unwrap_or("").to_owned();
            let z = |f: &str| b.get(f).and_then(Value::as_u64).unwrap_or(0);
            files.insert(k.clone(), Base { path: t("path"), revision: t("revision"), sha: t("sha256"), size: z("size"), time: z("mtime") });
        }
        let account = v.get("account").and_then(Value::as_str).map(str::to_owned);
        Ok(Status { id, account, files })
    }

    fn save_status(&self, s: &Status) -> Result<(), Error> {
        let files: serde_json::Map<String, Value> = s
            .files
            .iter()
            .map(|(k, b)| {
                (k.clone(), json!({"path": b.path, "revision": b.revision, "sha256": b.sha, "size": b.size, "mtime": b.time}))
            })
            .collect();
        let v = json!({"version": 1, "remote": s.id, "account": s.account, "files": files});
        write_file(&self.state.join("status.json"), serde_json::to_string_pretty(&v).unwrap_or_default().as_bytes())
            .map_err(|e| Error::Otherwise(format!("Saving the state: {e}")))
    }

    fn base_file(&self, key: &str) -> PathBuf {
        self.state.join("base").join(key)
    }

    fn local_path(&self, rel: &str) -> PathBuf {
        rel.split('/').fold(self.local.clone(), |p, t| p.join(t))
    }

    fn wanted(&self, key: &str) -> bool {
        self.only.as_ref().is_none_or(|n| n.contains(key))
    }

    /// All local files (without the state and half-written ones), keys in lower case.
    fn local(&self, error: &mut Vec<(String, String)>) -> BTreeMap<String, Local> {
        let mut out = BTreeMap::new();
        let mut double = BTreeSet::new();
        let mut opened = vec![(self.local.clone(), String::new())];
        while let Some((folder, prefix)) = opened.pop() {
            let list = match std::fs::read_dir(&folder) {
                Ok(l) => l,
                Err(e) => {
                    // The files below stay as they are: `stamp` reports an error for them too.
                    error.push((prefix.trim_end_matches('/').to_owned(), format!("the folder cannot be read: {e}")));
                    continue;
                }
            };
            for e in list.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                let rel = format!("{prefix}{name}");
                let Ok(kind) = e.file_type() else { continue };
                if (prefix.is_empty() && name == STATE_FOLDER) || e.path() == self.state || name.ends_with(".glacierpane-tmp") {
                    continue;
                }
                if kind.is_dir() {
                    opened.push((e.path(), format!("{rel}/")));
                } else if kind.is_file() {
                    let k = rel.to_lowercase();
                    if !self.wanted(&k) {
                        continue;
                    }
                    let st = match stamp(&e.path()) {
                        Ok(Some(st)) => st,
                        Ok(None) => continue,
                        Err(e) => {
                            error.push((rel, e.to_string()));
                            continue;
                        }
                    };
                    if out.insert(k.clone(), Local { path: rel.clone(), stamp: st }).is_some() {
                        double.insert(k);
                    }
                }
            }
        }
        for k in double {
            error.push((k.clone(), "several files that differ only in upper and lower case".into()));
            out.remove(&k);
        }
        out
    }

    /// State of every file without asking the remote.
    pub fn status(&self) -> Result<Vec<FileStatus>, Error> {
        let status = self.load_status()?;
        let mut error = Vec::new();
        let local = self.local(&mut error);
        let key: BTreeSet<&String> = local.keys().chain(status.files.keys().filter(|k| self.wanted(k))).collect();
        let mut out = Vec::new();
        for k in key {
            let (l, b) = (local.get(k), status.files.get(k));
            // Cannot be read at the moment: nothing certain to say.
            if let (None, Some(b)) = (l, b)
                && !matches!(stamp(&self.local_path(&b.path)), Ok(None))
            {
                continue;
            }
            let state = match (l, b) {
                (Some(_), None) => "new",
                (None, Some(_)) => "deleted",
                (Some(l), Some(b)) if l.stamp == (Stamp { size: b.size, time: b.time }) => "synced",
                (Some(l), Some(b)) => match std::fs::read(self.local_path(&l.path)) {
                    Ok(d) if sha(&d) == b.sha => "synced",
                    _ => "changed",
                },
                (None, None) => continue,
            };
            let path = l.map(|l| l.path.clone()).or_else(|| b.map(|b| b.path.clone())).unwrap_or_default();
            out.push(FileStatus { path, state, size: l.map(|l| l.stamp.size) });
        }
        Ok(out)
    }

    /// Sync once. `merge`: merging of the app (`None`: conflict copy).
    /// `progress(path, what)` reports every file to which something happens.
    pub fn synchronize(&self, merge: Option<Merge>, progress: &dyn Fn(&str, &str)) -> Result<Report, Error> {
        let mut status = self.load_status()?;
        let mut b = Report::default();
        let local = self.local(&mut b.error);
        // The folder is completely empty although files are known (drive not mounted, folder deleted): fetch everything
        // again instead of deleting it on all other devices. Only possible if the state is stored elsewhere.
        if !status.files.is_empty() && std::fs::read_dir(&self.local).is_ok_and(|mut d| d.next().is_none()) {
            status.files.clear();
        }
        let mut removed = BTreeMap::new();
        let there = self.peer.files()?;
        if let Some(account) = self.peer.account()?
            && status.account.as_ref() != Some(&account)
        {
            // Another account: start without a base, then both sides only get what they are missing.
            status.files.clear();
            status.account = Some(account);
            self.save_status(&status)?;
        }
        for e in there {
            let k = e.path.to_lowercase();
            if !safe(&e.path) {
                b.error.push((e.path.clone(), "the name cannot be saved here".into()));
                continue;
            }
            if self.wanted(&k) {
                removed.insert(k, e);
            }
        }
        let key: BTreeSet<String> = local
            .keys()
            .chain(removed.keys())
            .chain(status.files.keys().filter(|k| self.wanted(k)))
            .filter(|k| !b.error.iter().any(|(p, _)| p.to_lowercase() == **k))
            .cloned()
            .collect();
        for k in key {
            let mut r = removed.get(&k).cloned();
            let mut done = false;
            for attempt in 0..5 {
                let name = self.display(&k, local.get(&k), r.as_ref(), &status);
                let step = if attempt == 0 {
                    Ok(())
                } else {
                    // Somebody was faster (or something has changed locally): look again.
                    self.peer.info(&name).map(|fresh| r = fresh)
                };
                let result = step.and_then(|()| {
                    let l = self.local_now(&k, local.get(&k), &status)?;
                    self.file(&mut status, &k, l, r.clone(), merge, progress, &mut b)
                });
                match result {
                    Ok(()) => {
                        done = true;
                        break;
                    }
                    Err(Error::Conflict(_) | Error::NotFound(_)) => continue,
                    Err(e @ (Error::Net(_) | Error::Login(_) | Error::Throttled(_))) => {
                        // Would affect all further files the same way: stop, continue next time.
                        b.abort = Some(e);
                        return Ok(b);
                    }
                    Err(e) => {
                        b.error.push((name, e.to_string()));
                        done = true;
                        break;
                    }
                }
            }
            if !done {
                let name = self.display(&k, local.get(&k), r.as_ref(), &status);
                b.error.push((name, "is changing all the time at the moment, again next time".into()));
            }
        }
        Ok(b)
    }

    /// Path for showing and writing: local as it exists, otherwise as remote, otherwise as last time.
    fn display(&self, k: &str, l: Option<&Local>, r: Option<&Entry>, status: &Status) -> String {
        l.map(|l| l.path.clone())
            .or_else(|| r.map(|r| r.path.clone()))
            .or_else(|| status.files.get(k).map(|b| b.path.clone()))
            .unwrap_or_else(|| k.to_owned())
    }

    /// Local file as it is now (may have come or gone since the search).
    fn local_now(&self, k: &str, before: Option<&Local>, status: &Status) -> Result<Option<Local>, Error> {
        let Some(path) = before.map(|l| l.path.clone()).or_else(|| status.files.get(k).map(|b| b.path.clone())) else {
            return Ok(None);
        };
        Ok(self.stamp_of(&path)?.map(|stamp| Local { path, stamp }))
    }

    fn stamp_of(&self, rel: &str) -> Result<Option<Stamp>, Error> {
        stamp(&self.local_path(rel)).map_err(|e| Error::Otherwise(format!("{rel}: {e}")))
    }

    fn read_local(&self, l: &Local) -> Result<Vec<u8>, Error> {
        std::fs::read(self.local_path(&l.path)).map_err(|e| Error::Otherwise(format!("{}: {e}", l.path)))
    }

    /// Replace locally, but only if the file is still as it was seen (`expected`; `None` = it did not exist). Otherwise
    /// `Conflict`: the app has just written.
    fn replace_local(&self, rel: &str, data: &[u8], expected: Option<Stamp>) -> Result<Stamp, Error> {
        let p = self.local_path(rel);
        if self.stamp_of(rel)? != expected {
            return Err(Error::Conflict(rel.to_owned()));
        }
        write_file(&p, data).map_err(|e| Error::Otherwise(format!("{rel}: {e}")))?;
        self.stamp_of(rel)?.ok_or_else(|| Error::Otherwise(format!("{rel}: not there after writing")))
    }

    fn agree(&self, status: &mut Status, k: &str, path: &str, e: &Entry, data: &[u8], st: Option<Stamp>) -> Result<(), Error> {
        write_file(&self.base_file(k), data).map_err(|e| Error::Otherwise(format!("Saving the base: {e}")))?;
        let st = st.unwrap_or(Stamp { size: 0, time: 0 });
        status.files.insert(
            k.to_owned(),
            Base { path: path.to_owned(), revision: e.revision.clone(), sha: sha(data), size: st.size, time: st.time },
        );
        self.save_status(status)
    }

    fn forget(&self, status: &mut Status, k: &str) -> Result<(), Error> {
        let _ = std::fs::remove_file(self.base_file(k));
        status.files.remove(k);
        self.save_status(status)
    }

    #[allow(clippy::too_many_arguments)]
    fn file(
        &self,
        status: &mut Status,
        k: &str,
        l: Option<Local>,
        r: Option<Entry>,
        merge: Option<Merge>,
        progress: &dyn Fn(&str, &str),
        b: &mut Report,
    ) -> Result<(), Error> {
        let base = status.files.get(k).cloned();
        let path = self.display(k, l.as_ref(), r.as_ref(), status);
        // Changed locally? First size and time, only if they differ the content.
        let mut local_data = None;
        let local_changed = match (&base, &l) {
            (None, None) => false,
            (None, Some(_)) | (Some(_), None) => true,
            (Some(ba), Some(lo)) => {
                if lo.stamp == (Stamp { size: ba.size, time: ba.time }) {
                    false
                } else {
                    let d = self.read_local(lo)?;
                    let different = sha(&d) != ba.sha;
                    if !different {
                        // Only touched: remember the new stamp, then it need not be read again.
                        let mut ba = ba.clone();
                        (ba.size, ba.time) = (lo.stamp.size, lo.stamp.time);
                        status.files.insert(k.to_owned(), ba);
                        self.save_status(status)?;
                    }
                    local_data = Some(d);
                    different
                }
            }
        };
        let removed_changed = match (&base, &r) {
            (None, None) => false,
            (None, Some(_)) | (Some(_), None) => true,
            (Some(ba), Some(re)) => re.revision != ba.revision,
        };
        let local = |local_data: &mut Option<Vec<u8>>, lo: &Local| -> Result<Vec<u8>, Error> {
            match local_data.take() {
                Some(d) => Ok(d),
                None => self.read_local(lo),
            }
        };

        match (local_changed, removed_changed) {
            (false, false) => {
                if base.is_some() {
                    b.unchanged += 1;
                }
                Ok(())
            }
            // Changed only here.
            (true, false) => match (&l, &base) {
                (Some(lo), _) => {
                    progress(&path, "upload");
                    let d = local(&mut local_data, lo)?;
                    let when = base.as_ref().map(|ba| Condition::Revision(ba.revision.clone())).unwrap_or(Condition::New);
                    let e = self.peer.write(&path, &d, &when)?;
                    self.agree(status, k, &path, &e, &d, Some(lo.stamp))?;
                    b.uploaded.push(path);
                    Ok(())
                }
                (None, Some(ba)) => {
                    progress(&path, "delete-remote");
                    self.peer.remove(&path, &ba.revision)?;
                    self.forget(status, k)?;
                    b.deleted_removes.push(path);
                    Ok(())
                }
                (None, None) => Ok(()),
            },
            // Changed only there.
            (false, true) => match &r {
                Some(_) => {
                    progress(&path, "download");
                    let (d, e) = self.peer.read(&path)?;
                    let st = self.replace_local(&path, &d, l.as_ref().map(|lo| lo.stamp))?;
                    self.agree(status, k, &path, &e, &d, Some(st))?;
                    b.downloaded.push(path);
                    Ok(())
                }
                None => {
                    if let Some(lo) = &l {
                        progress(&path, "delete-local");
                        let p = self.local_path(&lo.path);
                        if self.stamp_of(&lo.path)? != Some(lo.stamp) {
                            return Err(Error::Conflict(path));
                        }
                        std::fs::remove_file(&p).map_err(|e| Error::Otherwise(format!("{path}: {e}")))?;
                        self.remove_empty_folders(&p);
                        b.deleted_local.push(path);
                    }
                    self.forget(status, k)
                }
            },
            // Changed on both sides.
            (true, true) => match (&l, &r) {
                (None, None) => self.forget(status, k),
                // Deleted here, changed there: the change wins.
                (None, Some(_)) => {
                    progress(&path, "download");
                    let (d, e) = self.peer.read(&path)?;
                    let st = self.replace_local(&path, &d, None)?;
                    self.agree(status, k, &path, &e, &d, Some(st))?;
                    b.downloaded.push(path);
                    Ok(())
                }
                // Deleted there, changed here (or new): upload again.
                (Some(lo), None) => {
                    progress(&path, "upload");
                    let d = local(&mut local_data, lo)?;
                    let e = self.peer.write(&path, &d, &Condition::New)?;
                    self.agree(status, k, &path, &e, &d, Some(lo.stamp))?;
                    b.uploaded.push(path);
                    Ok(())
                }
                (Some(lo), Some(re)) => {
                    let ld = local(&mut local_data, lo)?;
                    // Same content? Then only remember (without downloading if the checksum says so).
                    if let (Some(h), Some(rh)) = (self.peer.hash(&ld), re.hash.as_ref())
                        && h == *rh
                    {
                        self.agree(status, k, &path, re, &ld, Some(lo.stamp))?;
                        b.unchanged += 1;
                        return Ok(());
                    }
                    progress(&path, "merge");
                    let (rd, re) = self.peer.read(&path)?;
                    if sha(&rd) == sha(&ld) {
                        self.agree(status, k, &path, &re, &ld, Some(lo.stamp))?;
                        b.unchanged += 1;
                        return Ok(());
                    }
                    let base_data = match &base {
                        Some(_) => std::fs::read(self.base_file(k)).ok(),
                        None => None,
                    };
                    let result = match merge {
                        Some(m) => m(&path, base_data.as_deref(), &ld, &rd).map_err(|e| Error::Otherwise(format!("Merging: {e}")))?,
                        None => None,
                    };
                    match result {
                        Some(md) => {
                            // The remote version is now worked in: it becomes the base.
                            // If the upload right after this fails, the next round merges with it.
                            let st = self.replace_local(&path, &md, Some(lo.stamp))?;
                            self.agree(status, k, &path, &re, &rd, Some(Stamp { size: u64::MAX, time: 0 }))?;
                            let e = self.peer.write(&path, &md, &Condition::Revision(re.revision.clone()))?;
                            self.agree(status, k, &path, &e, &md, Some(st))?;
                            b.merged.push(path);
                            Ok(())
                        }
                        None => {
                            // The remote wins; the local version stays as a copy (there too).
                            let copy = conflict_name(&path);
                            let kk = copy.to_lowercase();
                            let st_copy = self.replace_local(&copy, &ld, None)?;
                            let st = self.replace_local(&path, &rd, Some(lo.stamp))?;
                            self.agree(status, k, &path, &re, &rd, Some(st))?;
                            match self.peer.write(&copy, &ld, &Condition::New) {
                                Ok(e) => self.agree(status, &kk, &copy, &e, &ld, Some(st_copy))?,
                                // Is there locally; will be uploaded next time.
                                Err(e) => b.error.push((copy.clone(), e.to_string())),
                            }
                            b.conflict_copies.push(copy);
                            Ok(())
                        }
                    }
                }
            },
        }
    }

    /// After deleting, remove empty folders up to the local folder.
    fn remove_empty_folders(&self, file: &Path) {
        let mut o = file.parent();
        while let Some(p) = o {
            if p == self.local || std::fs::remove_dir(p).is_err() {
                break;
            }
            o = p.parent();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(safe("a/b.txt"));
        assert!(!safe("../a"));
        assert!(!safe("a//b"));
        assert!(!safe("/a"));
        assert!(!safe("a/./b"));
        assert!(!safe(".foldersync/status.json"));
        let k = conflict_name("Folder/Note.txt");
        assert!(k.starts_with("Folder/Note (conflict 20") && k.ends_with(").txt"), "{k}");
        assert!(conflict_name(".bashrc").starts_with(".bashrc (conflict"));
        assert!(conflict_name("README").starts_with("README (conflict"));
    }
}
