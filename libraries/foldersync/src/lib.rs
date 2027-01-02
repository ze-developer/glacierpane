//! glacierpane-foldersync: sync a local folder with a remote – today a folder in the cloud storage
//! (`libraries/cloudstorage`), later others too (e.g. a second device in the same network).
//!
//! Method (D-048, D-082):
//! - The remote holds **one** version per file. Writing is always **conditional** (only if it still has the known
//!   revision); if that fails, another device has written in the meantime, and it starts over.
//! - For each file the device remembers the version on which it last agreed with the remote: its content and the details
//!   on both sides. This makes clear who has changed what:
//!   only here → upload; only there → download; on both sides → **merge** with `merge(base, local, remote)` of the app.
//! - If the app cannot merge, the remote wins, and the local version stays next to it as a conflict copy (also
//!   uploaded) – nothing gets lost.
//! - Deleting against changing: the change wins.
//! - A file that is missing was probably deleted. Nobody can know that for sure, so a missing folder or many missing
//!   files are a `Problem` the app decides about. It is reported before anything is changed.
//!
//! Everything that is remembered is in the base, a folder the app chooses (`Base`). Neither the local nor the remote
//! folder contains anything but the files of the user. The library knows nothing about file formats; merging is up to
//! the app.

mod base;
pub mod log;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

pub use base::{Base, Limits, Remote};
use cloudstorage::{Condition, Entry, Error, Provider, iso_time, path_norm, write_file};
use log::{Change, Event, Log, Meta, Side};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// Here earlier versions kept their state, inside the local folder. Skipped on both sides.
const OLD_STATE_FOLDER: &str = ".foldersync";

/// Something the app has to decide. Nothing was changed yet, except with `started` in the details.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub code: &'static str,
    pub message: String,
    pub details: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    Storage(Error),
    Problem(Box<Problem>),
}

impl Failure {
    fn problem(code: &'static str, message: String, details: Value) -> Self {
        Failure::Problem(Box::new(Problem { code, message, details }))
    }

    /// It happened during the sync: some files may already be done.
    fn started(mut self) -> Self {
        if let Failure::Problem(p) = &mut self {
            p.details["started"] = true.into();
        }
        self
    }

    pub fn other(message: String) -> Self {
        Failure::Storage(Error::Otherwise(message))
    }

    pub fn code(&self) -> &'static str {
        match self {
            Failure::Storage(e) => e.code(),
            Failure::Problem(p) => p.code,
        }
    }

    pub fn json(&self) -> Value {
        match self {
            Failure::Storage(e) => e.json(),
            Failure::Problem(p) => json!({"message": p.message, "code": p.code, "details": p.details}),
        }
    }
}

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        Failure::Storage(e)
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Storage(e) => e.fmt(f),
            Failure::Problem(p) => f.write_str(&p.message),
        }
    }
}

impl std::error::Error for Failure {}

/// Where it syncs to. Paths are relative and separated by `/` (`Folder/File.txt`).
pub trait Peer: Send + Sync {
    /// Short name of the kind, e.g. `dropbox` (for the log).
    fn kind(&self) -> &str;
    /// Stable id of the account behind it (`None`: unknown).
    fn account(&self) -> Result<Option<String>, Error> {
        Ok(None)
    }
    /// All files (recursive), `Entry::path` relative. `None`: the folder does not exist.
    fn files(&self) -> Result<Option<Vec<Entry>>, Error>;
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

    /// The storage does not distinguish upper and lower case: compare the folder the same way (also `Ü` and `ü`).
    fn relative(&self, mut e: Entry) -> Option<Entry> {
        let p = path_norm(&e.path);
        let mut rest = p.split('/').skip(1);
        for own in self.folder.split('/').skip(1) {
            if rest.next()?.to_lowercase() != own.to_lowercase() {
                return None;
            }
        }
        e.path = rest.collect::<Vec<_>>().join("/");
        (!e.path.is_empty()).then_some(e)
    }
}

impl Peer for CloudFolder {
    fn kind(&self) -> &str {
        self.provider.name()
    }

    fn account(&self) -> Result<Option<String>, Error> {
        Ok(self.provider.account()?.get("id").and_then(Value::as_str).map(str::to_owned))
    }

    fn files(&self) -> Result<Option<Vec<Entry>>, Error> {
        let all = match self.provider.list(&self.folder, true) {
            Err(Error::NotFound(_)) => return Ok(None),
            l => l?,
        };
        let mut out = Vec::new();
        for e in all.into_iter().filter(|e| !e.folder) {
            let path = e.path.clone();
            // Never skip one: it would look deleted.
            out.push(self.relative(e).ok_or_else(|| Error::Otherwise(format!("unexpected path in the list: {path}")))?);
        }
        Ok(Some(out))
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

/// What the app wants for a sync.
#[derive(Default)]
pub struct Options<'a> {
    /// Only these files (relative), otherwise all.
    pub files: Option<Vec<String>>,
    /// Merging of the app (`None`: conflict copy).
    pub merge: Option<Merge<'a>>,
    /// Reports every file to which something happens: path, what.
    pub progress: Option<&'a dyn Fn(&str, &str)>,
    pub many_missing: ManyMissing,
    /// Files that may be deleted on the other side although many are missing (from the details of the problem).
    pub confirmed: Vec<String>,
}

/// What happens if many known files are missing on one side (`Limits`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ManyMissing {
    /// Problem `many_files_missing`, the app decides.
    #[default]
    Raise,
    /// They were deleted on purpose: delete them on the other side too.
    Delete,
    /// Delete nothing: bring every missing file back from the other side.
    Restore,
}

/// What was known about a file at the last agreement.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Known {
    /// Path as written (upper/lower case).
    path: String,
    sha: String,
    /// Size and modification time of the local file afterwards: if they still match, it is unchanged.
    stamp: Stamp,
    remote: Meta,
}

impl Known {
    fn local_meta(&self) -> Meta {
        local_meta(self.stamp, Some(&self.sha))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Stamp {
    size: u64,
    /// Nanoseconds since 1970.
    time: u64,
}

#[derive(Clone, Debug)]
struct Local {
    path: String,
    stamp: Stamp,
}

fn local_meta(s: Stamp, sha: Option<&str>) -> Meta {
    Meta {
        size: Some(s.size),
        mtime: Some(iso_time((s.time / 1_000_000_000) as i64)),
        hash: sha.map(|h| format!("sha256:{h}")),
        revision: None,
    }
}

fn now() -> String {
    iso_time(std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64))
}

fn sha(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn stamp_from(m: &std::fs::Metadata) -> Stamp {
    let time = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64);
    Stamp { size: m.len(), time }
}

/// `Ok(None)` only if the file is certainly not there. Everything else (no permission, broken drive) is an error:
/// taking it for “deleted” would delete the file on the other devices too.
fn stamp(p: &Path) -> std::io::Result<Option<Stamp>> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    match std::fs::metadata(p) {
        Ok(m) => Ok(m.is_file().then(|| stamp_from(&m))),
        Err(e) if matches!(e.kind(), NotFound | NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Like `write_file`, and returns the stamp of exactly this content: if somebody changes the file right afterwards, its
/// stamp is another one.
fn write_stamped(target: &Path, data: &[u8]) -> std::io::Result<Stamp> {
    use std::io::Write;
    if let Some(o) = target.parent() {
        std::fs::create_dir_all(o)?;
    }
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = target.with_file_name(format!(".{name}.{}{TEMPORARY}", std::process::id()));
    let write = || {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        let s = stamp_from(&f.metadata()?);
        drop(f);
        std::fs::rename(&tmp, target)?;
        Ok(s)
    };
    write().inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// End of the name of half-written files (also in `cloudstorage::write_file`).
const TEMPORARY: &str = ".glacierpane-tmp";

fn write_json(target: &Path, v: &Value) -> Result<(), Failure> {
    let text = serde_json::to_vec_pretty(v).unwrap_or_default();
    write_file(target, &text).map_err(|e| Failure::other(format!("{}: {e}", target.display())))
}

/// Only paths like `a/b.txt`: no empty parts, no `.`/`..`, nothing absolute – a name from the remote must never write
/// outside the folder.
fn safe(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains('\\')
        && !rel.contains('\0')
        && rel.split('/').all(|t| !t.is_empty() && t != "." && t != ".." && (!cfg!(windows) || windows_name(t)))
}

/// Can Windows save a file or folder with this name?
fn windows_name(t: &str) -> bool {
    let stem = t.split('.').next().unwrap_or_default().trim_end().to_uppercase();
    let number = |p: &str| stem.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && "123456789¹²³".contains(n));
    !t.chars().any(|c| c < ' ' || "<>:\"|?*".contains(c))
        && !t.ends_with(['.', ' '])
        && !["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        && !number("COM")
        && !number("LPT")
}

fn old_state(rel: &str) -> bool {
    rel.split('/').next().is_some_and(|t| t.eq_ignore_ascii_case(OLD_STATE_FOLDER))
}

/// Conflict copy: `Note.txt` → `Note (conflict 2026-12-16 140300).txt`.
fn conflict_name(rel: &str) -> String {
    let z = now(); // 2026-12-16T14:03:00Z
    let mark = format!("conflict {} {}", &z[..10], z[11..19].replace(':', ""));
    let (folder, name) = rel.rsplit_once('/').map(|(o, n)| (format!("{o}/"), n)).unwrap_or((String::new(), rel));
    match name.rsplit_once('.').filter(|(s, _)| !s.is_empty()) {
        Some((stem, extension)) => format!("{folder}{stem} ({mark}).{extension}"),
        None => format!("{folder}{name} ({mark})"),
    }
}

/// After deleting, remove empty folders up to `top`.
fn remove_empty_folders(top: &Path, file: &Path) {
    let mut o = file.parent();
    while let Some(p) = o {
        if p == top || std::fs::remove_dir(p).is_err() {
            break;
        }
        o = p.parent();
    }
}

/// How a file stands right now (without asking the remote).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileStatus {
    pub path: String,
    /// `synced`, `changed`, `new` or `deleted` (deleted locally, not synced yet).
    pub state: &'static str,
    pub size: Option<u64>,
}

/// One remote folder and its local one.
struct Pair {
    id: String,
    local: PathBuf,
    /// `remote/<id>/` in the base.
    folder: PathBuf,
    /// The same for the other remote folders with this local one.
    others: Vec<PathBuf>,
    /// Missing for `status`.
    peer: Option<Box<dyn Peer>>,
}

/// Is a file wanted (key)? Everything without a selection.
struct Wanted(Option<BTreeSet<String>>);

impl Wanted {
    fn new(files: Option<&[String]>) -> Result<Self, Failure> {
        let Some(files) = files else { return Ok(Wanted(None)) };
        let key = |p: &String| {
            let p = p.replace('\\', "/").trim_start_matches('/').to_owned();
            if safe(&p) { Ok(p.to_lowercase()) } else { Err(Failure::other(format!("invalid path: {p:?}"))) }
        };
        Ok(Wanted(Some(files.iter().map(key).collect::<Result<_, _>>()?)))
    }

    fn has(&self, key: &str) -> bool {
        self.0.as_ref().is_none_or(|n| n.contains(key))
    }
}

/// What is known about all files. Keys: path in lower case.
struct State {
    folder: PathBuf,
    files: BTreeMap<String, Known>,
    last_full_sync: Option<String>,
    saved: Instant,
    open: bool,
}

impl State {
    const LOCAL: &str = "local_state.json";
    const REMOTE: &str = "remote_state.json";

    /// Only what is in both files counts as known. So nothing is ever taken for deleted because one of them is missing
    /// or older than the other.
    fn load(folder: &Path) -> Result<Self, Failure> {
        let id = folder.file_name().map(|n| n.to_string_lossy());
        let read = |name: &str| -> Result<Map<String, Value>, Failure> {
            let file = folder.join(name);
            let bad = |e: String| Failure::problem("state_damaged", format!("{} cannot be read: {e}", file.display()), json!({"remote": id, "path": file}));
            match std::fs::read(&file) {
                Ok(t) => serde_json::from_slice(&t).map_err(|e| bad(e.to_string())),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
                Err(e) => Err(bad(e.to_string())),
            }
        };
        let (local, remote) = (read(Self::LOCAL)?, read(Self::REMOTE)?);
        let there = |v: &Map<String, Value>| v.get("files").and_then(Value::as_object).cloned().unwrap_or_default();
        let remote_files = there(&remote);
        let mut files = BTreeMap::new();
        for (path, l) in there(&local) {
            let Some(r) = remote_files.get(&path) else { continue };
            let t = |v: &Value, f: &str| v.get(f).and_then(Value::as_str).map(str::to_owned);
            let n = |v: &Value, f: &str| v.get(f).and_then(Value::as_u64);
            let (Some(sha), Some(size), Some(time), Some(revision)) = (t(&l, "sha256"), n(&l, "size"), n(&l, "mtime"), t(r, "revision")) else {
                continue;
            };
            let remote = Meta { size: n(r, "size"), mtime: t(r, "modified"), hash: t(r, "hash"), revision: Some(revision) };
            files.insert(path.to_lowercase(), Known { path, sha, stamp: Stamp { size, time }, remote });
        }
        let last_full_sync = local.get("last_full_sync").and_then(Value::as_str).map(str::to_owned);
        Ok(State { folder: folder.to_path_buf(), files, last_full_sync, saved: Instant::now(), open: false })
    }

    fn save(&mut self) -> Result<(), Failure> {
        let time = now();
        let file = |v: Map<String, Value>| json!({"version": 1, "saved_at": time, "last_full_sync": self.last_full_sync, "files": v});
        let local = self.files.values().map(|k| (k.path.clone(), json!({"size": k.stamp.size, "mtime": k.stamp.time, "sha256": k.sha}))).collect();
        let remote = self
            .files
            .values()
            .map(|k| (k.path.clone(), json!({"size": k.remote.size, "modified": k.remote.mtime, "hash": k.remote.hash, "revision": k.remote.revision})))
            .collect();
        write_json(&self.folder.join(Self::LOCAL), &file(local))?;
        write_json(&self.folder.join(Self::REMOTE), &file(remote))?;
        (self.saved, self.open) = (Instant::now(), false);
        Ok(())
    }

    /// With many files it would take too long to save after each one. If the program ends before, the next sync finds
    /// equal contents on both sides and only remembers them.
    fn save_soon(&mut self) -> Result<(), Failure> {
        self.open = true;
        if self.saved.elapsed().as_secs() >= 2 { self.save() } else { Ok(()) }
    }

    /// The file as it was last seen at the remote.
    fn copy(&self, rel: &str) -> PathBuf {
        rel.split('/').fold(self.folder.join("remote"), |p, t| p.join(t))
    }

    /// Both sides have this content now.
    fn agree(&mut self, key: &str, path: &str, remote: Meta, data: &[u8], stamp: Stamp) -> Result<(), Failure> {
        write_file(&self.copy(path), data).map_err(|e| Failure::other(format!("Saving the copy of {path}: {e}")))?;
        let known = Known { path: path.to_owned(), sha: sha(data), stamp, remote };
        if let Some(old) = self.files.insert(key.to_owned(), known)
            && old.path != path
            && !same_file(&self.copy(&old.path), &self.copy(path))
        {
            self.remove_copy(&old.path);
        }
        self.save_soon()
    }

    fn forget(&mut self, key: &str) -> Result<(), Failure> {
        if let Some(old) = self.files.remove(key) {
            self.remove_copy(&old.path);
        }
        self.save_soon()
    }

    fn remove_copy(&self, rel: &str) {
        let p = self.copy(rel);
        let _ = std::fs::remove_file(&p);
        remove_empty_folders(&self.folder.join("remote"), &p);
    }
}

/// On systems that do not distinguish upper and lower case.
fn same_file(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

/// Everything a single file needs during a sync.
struct Run<'a> {
    state: State,
    log: &'a mut Log,
    options: &'a Options<'a>,
    report: Report,
    /// Keys that may be deleted here and there. A file that only disappears during the sync is not among them: perhaps
    /// the drive was just removed.
    delete_local: BTreeSet<String>,
    delete_remote: BTreeSet<String>,
}

impl Run<'_> {
    fn progress(&self, path: &str, what: &str) {
        if let Some(p) = self.options.progress {
            p(path, what);
        }
    }

    fn log(&mut self, side: Side, event: Event, path: &str, old: Option<Meta>, new: Option<Meta>) -> Result<(), Failure> {
        self.log.add(&[Change { side, path, event, old: old.unwrap_or_default(), new: new.unwrap_or_default() }])
    }
}

impl Pair {
    fn peer(&self) -> Result<&dyn Peer, Failure> {
        self.peer.as_deref().ok_or_else(|| Failure::other("no remote".into()))
    }

    fn remote_meta(&self, e: &Entry) -> Meta {
        let kind = self.peer.as_ref().map_or("", |p| p.kind());
        Meta { size: Some(e.size), mtime: e.changed.clone(), hash: e.hash.as_ref().map(|h| format!("{kind}:{h}")), revision: Some(e.revision.clone()) }
    }

    fn local_path(&self, rel: &str) -> PathBuf {
        rel.split('/').fold(self.local.clone(), |p, t| p.join(t))
    }

    /// Is the local folder there? `Err` if that cannot be said.
    fn local_there(&self) -> Result<bool, Failure> {
        use std::io::ErrorKind::{NotADirectory, NotFound};
        match std::fs::metadata(&self.local) {
            Ok(m) if m.is_dir() => Ok(true),
            Ok(_) => Err(Failure::other(format!("{} is not a folder", self.local.display()))),
            Err(e) if matches!(e.kind(), NotFound | NotADirectory) => Ok(false),
            Err(e) => Err(Failure::other(format!("{}: {e}", self.local.display()))),
        }
    }

    fn local_missing(&self) -> Failure {
        let text = format!("The local folder {} is missing.", self.local.display());
        Failure::problem("local_folder_missing", text, json!({"remote": self.id, "path": self.local}))
    }

    /// All local files (without half-written ones), keys in lower case.
    fn local(&self, wanted: &Wanted, error: &mut Vec<(String, String)>) -> BTreeMap<String, Local> {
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
                if old_state(&rel) || name.ends_with(TEMPORARY) {
                    continue;
                }
                if kind.is_dir() {
                    opened.push((e.path(), format!("{rel}/")));
                } else if kind.is_file() {
                    let k = rel.to_lowercase();
                    if !wanted.has(&k) {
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
    fn status(&self, files: Option<&[String]>) -> Result<Vec<FileStatus>, Failure> {
        let wanted = Wanted::new(files)?;
        let state = State::load(&self.folder)?;
        if !self.local_there()? {
            return if state.files.is_empty() { Ok(vec![]) } else { Err(self.local_missing()) };
        }
        let local = self.local(&wanted, &mut Vec::new());
        let key: BTreeSet<&String> = local.keys().chain(state.files.keys().filter(|k| wanted.has(k))).collect();
        let mut out = Vec::new();
        for k in key {
            let (path, state, size) = match (local.get(k), state.files.get(k)) {
                (Some(l), None) => (&l.path, "new", Some(l.stamp.size)),
                (Some(l), Some(b)) => {
                    let same = l.stamp == b.stamp || std::fs::read(self.local_path(&l.path)).is_ok_and(|d| sha(&d) == b.sha);
                    (&l.path, if same { "synced" } else { "changed" }, Some(l.stamp.size))
                }
                (None, Some(b)) if matches!(stamp(&self.local_path(&b.path)), Ok(None)) => (&b.path, "deleted", None),
                // Cannot be read at the moment: nothing certain to say.
                _ => continue,
            };
            out.push(FileStatus { path: path.clone(), state, size });
        }
        Ok(out)
    }

    /// Sync once.
    fn sync(&self, options: &Options, limits: Limits, log: &mut Log) -> Result<Report, Failure> {
        let wanted = Wanted::new(options.files.as_deref())?;
        let mut state = State::load(&self.folder)?;
        // All files count, also with a selection: otherwise the folder would be created anew and the others look deleted.
        let nothing_known = state.files.is_empty();
        if !self.local_there()? {
            // The same for the other remote folders. What cannot be read there may be something known.
            let known_elsewhere = || self.others.iter().any(|f| State::load(f).map_or(true, |s| !s.files.is_empty()));
            if !nothing_known || known_elsewhere() {
                return Err(self.local_missing());
            }
            std::fs::create_dir_all(&self.local).map_err(|e| Failure::other(format!("{}: {e}", self.local.display())))?;
        }
        let mut report = Report::default();
        let there = match self.peer()?.files()? {
            Some(l) => l,
            None if nothing_known => vec![],
            None => return Err(Failure::problem("remote_folder_missing", "The remote folder is missing.".into(), json!({"remote": self.id}))),
        };
        let mut remote = BTreeMap::new();
        for e in there {
            let k = e.path.to_lowercase();
            if old_state(&e.path) {
                continue;
            }
            if !safe(&e.path) {
                report.error.push((e.path.clone(), "the name cannot be saved here".into()));
            } else if wanted.has(&k) {
                remote.insert(k, e);
            }
        }
        let local = self.local(&wanted, &mut report.error);
        let broken: BTreeSet<String> = report.error.iter().map(|(p, _)| p.to_lowercase()).collect();

        let mut run = Run { log, options, report, delete_local: BTreeSet::new(), delete_remote: BTreeSet::new(), state };
        let missing = self.look(&mut run, &local, &remote, &wanted, &broken)?;
        // The drive may have disappeared while looking: then every file seemed to be missing.
        if !self.local_there()? {
            return Err(self.local_missing());
        }
        self.check_missing(&mut run, limits, missing)?;

        state = match self.all(&mut run, &local, &remote, &wanted, &broken) {
            Ok(()) => run.state,
            Err(e) => {
                // What is done stays done.
                let _ = run.state.save();
                return Err(e.started());
            }
        };
        let full = run.report.abort.is_none() && options.files.is_none();
        if full {
            state.last_full_sync = Some(now());
        }
        if full || state.open {
            state.save()?;
        }
        Ok(run.report)
    }

    /// Write down what has changed since the last time, and find out what would have to be deleted. Changes nothing.
    fn look(
        &self, run: &mut Run, local: &BTreeMap<String, Local>, remote: &BTreeMap<String, Entry>, wanted: &Wanted, broken: &BTreeSet<String>,
    ) -> Result<Missing, Failure> {
        let mut seen: Vec<(Side, Event, String, Meta, Meta)> = Vec::new();
        for (k, l) in local {
            match run.state.files.get_mut(k) {
                None => seen.push((Side::Local, Event::SeenNew, l.path.clone(), Meta::default(), local_meta(l.stamp, None))),
                Some(b) if b.stamp != l.stamp => match std::fs::read(self.local_path(&l.path)).map(|d| sha(&d)) {
                    // Only touched: remember the new stamp, then it need not be read again.
                    Ok(h) if h == b.sha => (b.stamp, run.state.open) = (l.stamp, true),
                    Ok(h) => seen.push((Side::Local, Event::SeenChanged, l.path.clone(), b.local_meta(), local_meta(l.stamp, Some(&h)))),
                    // Is reported when its turn comes.
                    Err(_) => {}
                },
                Some(_) => {}
            }
        }
        for (k, e) in remote {
            match run.state.files.get(k) {
                None => seen.push((Side::Remote, Event::SeenNew, e.path.clone(), Meta::default(), self.remote_meta(e))),
                Some(b) if b.remote.revision.as_ref() != Some(&e.revision) => {
                    seen.push((Side::Remote, Event::SeenChanged, e.path.clone(), b.remote.clone(), self.remote_meta(e)));
                }
                Some(_) => {}
            }
        }
        let mut missing = Missing::default();
        for (k, b) in run.state.files.iter().filter(|(k, _)| wanted.has(k) && !broken.contains(*k)) {
            missing.known += 1;
            let gone_here = !local.contains_key(k) && matches!(stamp(&self.local_path(&b.path)), Ok(None));
            let gone_there = !remote.contains_key(k);
            if gone_here {
                missing.here += 1;
                seen.push((Side::Local, Event::SeenMissing, b.path.clone(), b.local_meta(), Meta::default()));
                if remote.get(k).is_some_and(|e| Some(&e.revision) == b.remote.revision.as_ref()) {
                    run.delete_remote.insert(k.clone());
                }
            }
            if gone_there {
                missing.there += 1;
                seen.push((Side::Remote, Event::SeenMissing, b.path.clone(), b.remote.clone(), Meta::default()));
                // Changed here in the meantime: then it is uploaded again instead.
                if local.get(k).is_some_and(|l| l.stamp == b.stamp) {
                    run.delete_local.insert(k.clone());
                }
            }
        }
        let changes: Vec<Change> =
            seen.iter().map(|(side, event, path, old, new)| Change { side: *side, event: *event, path, old: old.clone(), new: new.clone() }).collect();
        run.log.add(&changes)?;
        Ok(missing)
    }

    /// Would too much be deleted? Then the app decides, before anything is changed.
    fn check_missing(&self, run: &mut Run, limits: Limits, missing: Missing) -> Result<(), Failure> {
        if run.options.many_missing == ManyMissing::Restore {
            // Nothing known any more about these files: then they are new on the side that still has them.
            for k in run.delete_local.iter().chain(&run.delete_remote) {
                run.state.files.remove(k);
                run.state.open = true;
            }
            run.delete_local.clear();
            run.delete_remote.clear();
            return Ok(());
        }
        let many = |delete: &BTreeSet<String>, missing: usize, known: usize| {
            !delete.is_empty() && (missing == known || (delete.len() > limits.files && delete.len() * 100 > limits.percent * known))
        };
        let (here, there) = (many(&run.delete_remote, missing.here, missing.known), many(&run.delete_local, missing.there, missing.known));
        if run.options.many_missing == ManyMissing::Delete || !(here || there) {
            return Ok(());
        }
        let concerned = |on: bool, keys: &BTreeSet<String>| -> Vec<String> {
            keys.iter().filter(|_| on).filter_map(|k| run.state.files.get(k)).map(|b| b.path.clone()).collect()
        };
        let (here, there) = (concerned(here, &run.delete_remote), concerned(there, &run.delete_local));
        let agreed: BTreeSet<String> = run.options.confirmed.iter().map(|p| p.to_lowercase()).collect();
        if !here.iter().chain(&there).all(|p| agreed.contains(&p.to_lowercase())) {
            let text = format!("{} of {} known files are missing.", here.len() + there.len(), missing.known);
            let details = json!({"remote": self.id, "known": missing.known, "missingLocal": here, "missingRemote": there});
            return Err(Failure::problem("many_files_missing", text, details));
        }
        let confirmed = |side: Side, paths: &[String]| -> Vec<(Side, String)> { paths.iter().map(|p| (side, p.clone())).collect() };
        let all = [confirmed(Side::Remote, &here), confirmed(Side::Local, &there)].concat();
        let changes: Vec<Change> =
            all.iter().map(|(side, path)| Change { side: *side, event: Event::Confirmed, path, old: Meta::default(), new: Meta::default() }).collect();
        run.log.add(&changes)
    }

    fn all(
        &self, run: &mut Run, local: &BTreeMap<String, Local>, remote: &BTreeMap<String, Entry>, wanted: &Wanted, broken: &BTreeSet<String>,
    ) -> Result<(), Failure> {
        let key: BTreeSet<String> = local
            .keys()
            .chain(remote.keys())
            .chain(run.state.files.keys().filter(|k| wanted.has(k)))
            .filter(|k| !broken.contains(*k))
            .cloned()
            .collect();
        for k in key {
            // Drive removed in the middle: stop instead of creating the folder anew somewhere else.
            if !self.local_there()? {
                return Err(self.local_missing());
            }
            let mut r = remote.get(&k).cloned();
            let mut done = false;
            for attempt in 0..5 {
                let name = self.display(&k, local.get(&k), r.as_ref(), &run.state);
                let step = if attempt == 0 {
                    Ok(())
                } else {
                    // Somebody was faster (or something has changed locally): look again.
                    self.peer()?.info(&name).map(|new| r = new).map_err(Failure::from)
                };
                let result = step.and_then(|()| {
                    let l = self.local_now(&k, local.get(&k), &run.state)?;
                    self.file(run, &k, l, r.clone())
                });
                match result {
                    Ok(()) => {
                        done = true;
                        break;
                    }
                    Err(Failure::Storage(Error::Conflict(_) | Error::NotFound(_))) => continue,
                    Err(Failure::Storage(e @ (Error::Net(_) | Error::Login(_) | Error::Throttled(_)))) => {
                        // Would affect all further files the same way: stop, continue next time.
                        run.report.abort = Some(e);
                        return Ok(());
                    }
                    Err(Failure::Storage(e)) => {
                        run.report.error.push((name, e.to_string()));
                        done = true;
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            if !done {
                let name = self.display(&k, local.get(&k), r.as_ref(), &run.state);
                run.report.error.push((name, "is changing all the time at the moment, again next time".into()));
            }
        }
        Ok(())
    }

    /// Path for showing and writing: local as it exists, otherwise as remote, otherwise as last time.
    fn display(&self, k: &str, l: Option<&Local>, r: Option<&Entry>, state: &State) -> String {
        l.map(|l| l.path.clone())
            .or_else(|| r.map(|r| r.path.clone()))
            .or_else(|| state.files.get(k).map(|b| b.path.clone()))
            .unwrap_or_else(|| k.to_owned())
    }

    /// Local file as it is now (may have come or gone since the search).
    fn local_now(&self, k: &str, before: Option<&Local>, state: &State) -> Result<Option<Local>, Failure> {
        let Some(path) = before.map(|l| l.path.clone()).or_else(|| state.files.get(k).map(|b| b.path.clone())) else {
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
        if self.stamp_of(rel)? != expected {
            return Err(Error::Conflict(rel.to_owned()));
        }
        write_stamped(&self.local_path(rel), data).map_err(|e| Error::Otherwise(format!("{rel}: {e}")))
    }

    fn upload(&self, run: &mut Run, k: &str, path: &str, lo: &Local, when: &Condition) -> Result<(), Failure> {
        run.progress(path, "upload");
        let d = self.read_local(lo)?;
        let e = self.peer()?.write(path, &d, when)?;
        let (old, new) = (run.state.files.get(k).map(|b| b.remote.clone()), self.remote_meta(&e));
        run.state.agree(k, path, new.clone(), &d, lo.stamp)?;
        run.log(Side::Remote, if *when == Condition::New { Event::Created } else { Event::Updated }, path, old, Some(new))?;
        run.report.uploaded.push(path.to_owned());
        Ok(())
    }

    fn download(&self, run: &mut Run, k: &str, path: &str, l: Option<&Local>) -> Result<(), Failure> {
        run.progress(path, "download");
        let (d, e) = self.peer()?.read(path)?;
        let st = self.replace_local(path, &d, l.map(|lo| lo.stamp))?;
        let old = if l.is_some() { run.state.files.get(k).map(Known::local_meta) } else { None };
        run.state.agree(k, path, self.remote_meta(&e), &d, st)?;
        run.log(Side::Local, if l.is_some() { Event::Updated } else { Event::Created }, path, old, Some(local_meta(st, Some(&sha(&d)))))?;
        run.report.downloaded.push(path.to_owned());
        Ok(())
    }

    fn file(&self, run: &mut Run, k: &str, l: Option<Local>, r: Option<Entry>) -> Result<(), Failure> {
        let base = run.state.files.get(k).cloned();
        let path = self.display(k, l.as_ref(), r.as_ref(), &run.state);
        // Changed locally? First size and time, only if they differ the content.
        let local_changed = match (&base, &l) {
            (None, None) => false,
            (None, Some(_)) | (Some(_), None) => true,
            (Some(ba), Some(lo)) => lo.stamp != ba.stamp && sha(&self.read_local(lo)?) != ba.sha,
        };
        let remote_changed = match (&base, &r) {
            (None, None) => false,
            (None, Some(_)) | (Some(_), None) => true,
            (Some(ba), Some(re)) => ba.remote.revision.as_ref() != Some(&re.revision),
        };
        let gone = |run: &mut Run| {
            run.report.error.push((path.clone(), "disappeared during the sync, again next time".into()));
            Ok(())
        };
        match (local_changed, remote_changed) {
            (false, false) => {
                if base.is_some() {
                    run.report.unchanged += 1;
                }
                Ok(())
            }
            // Changed only here.
            (true, false) => match (&l, &base) {
                (Some(lo), _) => {
                    let when = base.as_ref().and_then(|ba| ba.remote.revision.clone()).map_or(Condition::New, Condition::Revision);
                    self.upload(run, k, &path, lo, &when)
                }
                (None, Some(_)) if !run.delete_remote.contains(k) => gone(run),
                (None, Some(ba)) => {
                    run.progress(&path, "delete-remote");
                    self.peer()?.remove(&path, ba.remote.revision.as_deref().unwrap_or_default())?;
                    run.log(Side::Remote, Event::Deleted, &path, Some(ba.remote.clone()), None)?;
                    run.report.deleted_removes.push(path);
                    run.state.forget(k)
                }
                (None, None) => Ok(()),
            },
            // Changed only there.
            (false, true) => match (&r, &l) {
                (Some(_), _) => self.download(run, k, &path, l.as_ref()),
                (None, None) => run.state.forget(k),
                (None, Some(_)) if !run.delete_local.contains(k) => gone(run),
                (None, Some(lo)) => {
                    run.progress(&path, "delete-local");
                    let p = self.local_path(&lo.path);
                    if self.stamp_of(&lo.path)? != Some(lo.stamp) {
                        return Err(Error::Conflict(path).into());
                    }
                    std::fs::remove_file(&p).map_err(|e| Error::Otherwise(format!("{path}: {e}")))?;
                    remove_empty_folders(&self.local, &p);
                    run.log(Side::Local, Event::Deleted, &path, base.as_ref().map(Known::local_meta), None)?;
                    run.report.deleted_local.push(path);
                    run.state.forget(k)
                }
            },
            // Changed on both sides.
            (true, true) => match (&l, &r) {
                (None, None) => run.state.forget(k),
                // Deleted here, changed there: the change wins.
                (None, Some(_)) => self.download(run, k, &path, None),
                // Deleted there, changed here (or new): upload again.
                (Some(lo), None) => self.upload(run, k, &path, lo, &Condition::New),
                (Some(lo), Some(re)) => self.both(run, k, &path, base.as_ref(), lo, re),
            },
        }
    }

    /// Changed here and there.
    fn both(&self, run: &mut Run, k: &str, path: &str, base: Option<&Known>, lo: &Local, re: &Entry) -> Result<(), Failure> {
        let ld = self.read_local(lo)?;
        // Same content? Then only remember (without downloading if the checksum says so).
        if let (Some(h), Some(rh)) = (self.peer()?.hash(&ld), re.hash.as_ref())
            && h == *rh
        {
            run.state.agree(k, path, self.remote_meta(re), &ld, lo.stamp)?;
            run.report.unchanged += 1;
            return Ok(());
        }
        run.progress(path, "merge");
        let (rd, re) = self.peer()?.read(path)?;
        let there = self.remote_meta(&re);
        if rd == ld {
            run.state.agree(k, path, there, &ld, lo.stamp)?;
            run.report.unchanged += 1;
            return Ok(());
        }
        // After a crash the copy can be newer than what is known: then it is not the base.
        let base_data = base.and_then(|ba| std::fs::read(run.state.copy(&ba.path)).ok().filter(|d| sha(d) == ba.sha));
        let result = match run.options.merge {
            Some(m) => m(path, base_data.as_deref(), &ld, &rd).map_err(|e| Error::Otherwise(format!("Merging: {e}")))?,
            None => None,
        };
        let here = local_meta(lo.stamp, Some(&sha(&ld)));
        if let Some(md) = result {
            // The remote version is now worked in: it becomes the base.
            // If the upload right after this fails, the next round merges with it.
            let st = self.replace_local(path, &md, Some(lo.stamp))?;
            run.state.agree(k, path, there.clone(), &rd, Stamp { size: u64::MAX, time: 0 })?;
            run.state.save()?;
            let new = local_meta(st, Some(&sha(&md)));
            run.log(Side::Local, Event::Merged, path, Some(here), Some(new))?;
            let e = self.peer()?.write(path, &md, &Condition::Revision(re.revision.clone()))?;
            let new = self.remote_meta(&e);
            run.state.agree(k, path, new.clone(), &md, st)?;
            run.log(Side::Remote, Event::Merged, path, Some(there), Some(new))?;
            run.report.merged.push(path.to_owned());
            return Ok(());
        }
        // The remote wins; the local version stays as a copy (there too).
        let copy = conflict_name(path);
        let kk = copy.to_lowercase();
        let st_copy = self.replace_local(&copy, &ld, None)?;
        let st = self.replace_local(path, &rd, Some(lo.stamp))?;
        run.state.agree(k, path, there, &rd, st)?;
        run.log(Side::Local, Event::ConflictCopy, &copy, None, Some(local_meta(st_copy, Some(&sha(&ld)))))?;
        run.log(Side::Local, Event::Updated, path, Some(here), Some(local_meta(st, Some(&sha(&rd)))))?;
        match self.peer()?.write(&copy, &ld, &Condition::New) {
            Ok(e) => {
                let new = self.remote_meta(&e);
                run.state.agree(&kk, &copy, new.clone(), &ld, st_copy)?;
                run.log(Side::Remote, Event::ConflictCopy, &copy, None, Some(new))?;
            }
            // Is there locally; will be uploaded next time.
            Err(e) => run.report.error.push((copy.clone(), e.to_string())),
        }
        run.report.conflict_copies.push(copy);
        Ok(())
    }
}

/// How many known files there are, and how many of them are missing here and there.
#[derive(Clone, Copy, Default)]
struct Missing {
    known: usize,
    here: usize,
    there: usize,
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
        for bad in ["Was?.txt", "10:30.txt", "con", "Nul.txt", "COM1", "lpt9.a", "end.", "end "] {
            assert!(!windows_name(bad), "{bad}");
        }
        for good in ["console", "com", "com10", "a.b", ".bashrc", "äöü (1).txt"] {
            assert!(windows_name(good), "{good}");
        }
        let k = conflict_name("Folder/Note.txt");
        assert!(k.starts_with("Folder/Note (conflict 20") && k.ends_with(").txt"), "{k}");
        assert!(conflict_name(".bashrc").starts_with(".bashrc (conflict"));
        assert!(conflict_name("README").starts_with("README (conflict"));
    }
}
