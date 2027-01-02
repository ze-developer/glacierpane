//! The base: the folder in which everything is that foldersync remembers. The app chooses where it is.
//!
//! ```text
//! settings.json          limits
//! locals.json            id → path
//! remotes.json           id → name, local folder, provider, path, account
//! foldersync.sqlite      log of all changes (log.rs)
//! local/<id>/            local folder, if the app names none of its own
//! remote/<id>/           per remote folder:
//!     remote/            all files as they were last seen there
//!     remote_state.json  size, time, hash and revision of them
//!     local_state.json   size, time and hash of the local files at the last sync
//! ```

use std::collections::BTreeMap;
use std::fs::File;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use cloudstorage::{Error, Provider, path_norm};
use serde_json::{Map, Value, json};

use crate::log::Log;
use crate::{CloudFolder, Failure, FileStatus, Options, Pair, Peer, Report, write_json};

const SETTINGS: &str = "settings.json";
const LOCALS: &str = "locals.json";
const REMOTES: &str = "remotes.json";

/// From when on missing files are a problem (`many_files_missing`): more than `files` **and** more than `percent` of
/// the known ones. If all are missing, always.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub files: usize,
    pub percent: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { files: 10, percent: 20 }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    /// For the user; any text.
    pub name: String,
    /// Id of the local folder.
    pub local: String,
    pub provider: String,
    /// Folder there, `""` = root.
    pub path: String,
    /// Account it was first synced with.
    pub account: Option<String>,
}

pub struct Base {
    folder: PathBuf,
}

impl Base {
    /// Opens the base and creates it if it does not exist yet.
    pub fn open(folder: &Path) -> Result<Self, Failure> {
        let f = |e: std::io::Error| Failure::other(format!("{}: {e}", folder.display()));
        std::fs::create_dir_all(folder).map_err(f)?;
        let b = Base { folder: folder.canonicalize().map_err(f)? };
        let _lock = b.lock_lists()?;
        // settings.json comes last: if it is there, everything else has to be there too.
        if !b.folder.join(SETTINGS).exists() {
            Log::create(&b.folder)?;
            for name in [LOCALS, REMOTES] {
                if !b.folder.join(name).exists() {
                    write_json(&b.folder.join(name), &json!({}))?;
                }
            }
            b.write_limits(Limits::default())?;
        }
        Ok(b)
    }

    pub fn folder(&self) -> &Path {
        &self.folder
    }

    /// Folder with what is remembered about a remote folder.
    pub fn remote_folder(&self, id: &str) -> PathBuf {
        self.folder.join("remote").join(id)
    }

    // --- Lists ------------------------------------------------------------------

    fn read(&self, name: &str) -> Result<Map<String, Value>, Failure> {
        let file = self.folder.join(name);
        let bad = |e: String| Failure::problem("state_damaged", format!("{} cannot be read: {e}", file.display()), json!({"path": file}));
        let text = std::fs::read(&file).map_err(|e| bad(e.to_string()))?;
        serde_json::from_slice(&text).map_err(|e| bad(e.to_string()))
    }

    pub fn limits(&self) -> Result<Limits, Failure> {
        let v = self.read(SETTINGS)?;
        let n = |k: &str, d: usize| v.get(k).and_then(Value::as_u64).map_or(d, |n| n as usize);
        let d = Limits::default();
        Ok(Limits { files: n("many_missing_files", d.files), percent: n("many_missing_percent", d.percent) })
    }

    pub fn set_limits(&self, l: Limits) -> Result<(), Failure> {
        let _lock = self.lock_lists()?;
        self.write_limits(l)
    }

    fn write_limits(&self, l: Limits) -> Result<(), Failure> {
        write_json(&self.folder.join(SETTINGS), &json!({"version": 1, "many_missing_files": l.files, "many_missing_percent": l.percent}))
    }

    pub fn locals(&self) -> Result<BTreeMap<String, PathBuf>, Failure> {
        let text = |v: &Value| PathBuf::from(v.get("path").and_then(Value::as_str).unwrap_or_default());
        Ok(self.read(LOCALS)?.iter().map(|(k, v)| (k.clone(), text(v))).collect())
    }

    fn write_locals(&self, l: &BTreeMap<String, PathBuf>) -> Result<(), Failure> {
        let v: Map<String, Value> = l.iter().map(|(k, p)| (k.clone(), json!({"path": p}))).collect();
        write_json(&self.folder.join(LOCALS), &Value::Object(v))
    }

    pub fn remotes(&self) -> Result<BTreeMap<String, Remote>, Failure> {
        let remote = |v: &Value| {
            let t = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
            let n = |k: &str| t(k).unwrap_or_default();
            Remote { name: n("name"), local: n("local"), provider: n("provider"), path: n("path"), account: t("account") }
        };
        Ok(self.read(REMOTES)?.iter().map(|(k, v)| (k.clone(), remote(v))).collect())
    }

    fn write_remotes(&self, l: &BTreeMap<String, Remote>) -> Result<(), Failure> {
        let v: Map<String, Value> = l
            .iter()
            .map(|(k, r)| (k.clone(), json!({"name": r.name, "local": r.local, "provider": r.provider, "path": r.path, "account": r.account})))
            .collect();
        write_json(&self.folder.join(REMOTES), &Value::Object(v))
    }

    fn change_remote<T>(&self, id: &str, change: impl FnOnce(&mut Remote) -> T) -> Result<T, Failure> {
        let _lock = self.lock_lists()?;
        let mut all = self.remotes()?;
        let out = change(all.get_mut(id).ok_or_else(|| unknown("remote", id))?);
        self.write_remotes(&all)?;
        Ok(out)
    }

    pub fn remote(&self, id: &str) -> Result<Remote, Failure> {
        self.remotes()?.remove(id).ok_or_else(|| unknown("remote", id))
    }

    /// Random, and not in use: neither now nor earlier (a removed remote folder stays in the log).
    fn new_id(&self) -> Result<String, Failure> {
        const SIGNS: &[u8; 36] = b"abcdefghijklmnopqrstuvwxyz0123456789";
        let (locals, remotes) = (self.locals()?, self.remotes()?);
        loop {
            let mut id = String::new();
            while id.len() < 16 {
                let mut b = [0u8; 32];
                getrandom::fill(&mut b).map_err(|e| Failure::other(format!("no randomness: {e}")))?;
                // Only below 252 = 7 · 36, otherwise some signs would come more often.
                id.extend(b.iter().filter(|b| **b < 252).map(|b| SIGNS[(*b % 36) as usize] as char));
            }
            id.truncate(16);
            let used = locals.contains_key(&id)
                || remotes.contains_key(&id)
                || ["local", "remote"].iter().any(|f| self.folder.join(f).join(&id).exists())
                || Log::open(&self.folder, "").and_then(|l| l.read(Some(&id), None, 1)).is_ok_and(|l| !l.is_empty());
            if !used {
                return Ok(id);
            }
        }
    }

    // --- Local folders ------------------------------------------------------------

    /// `path`: folder of the user; without it one in the base. Result: its id.
    pub fn add_local(&self, path: Option<&Path>) -> Result<String, Failure> {
        let _lock = self.lock_lists()?;
        let id = self.new_id()?;
        let mut all = self.locals()?;
        let path = path.map_or_else(|| self.folder.join("local").join(&id), Path::to_path_buf);
        if !path.is_absolute() {
            return Err(Failure::other(format!("{}: expected an absolute path", path.display())));
        }
        all.insert(id.clone(), path);
        self.check_folders(&all)?;
        self.write_locals(&all)?;
        Ok(id)
    }

    /// The folder is somewhere else now. What is known about its files stays.
    pub fn set_local(&self, id: &str, path: &Path) -> Result<(), Failure> {
        let _sync = self.lock_sync()?;
        let _lock = self.lock_lists()?;
        if !path.is_absolute() {
            return Err(Failure::other(format!("{}: expected an absolute path", path.display())));
        }
        let mut all = self.locals()?;
        *all.get_mut(id).ok_or_else(|| unknown("local", id))? = path.to_path_buf();
        self.check_folders(&all)?;
        self.write_locals(&all)
    }

    /// Only removes the entry; the folder and its files stay.
    pub fn remove_local(&self, id: &str) -> Result<(), Failure> {
        let _sync = self.lock_sync()?;
        let _lock = self.lock_lists()?;
        if let Some((_, r)) = self.remotes()?.iter().find(|(_, r)| r.local == id) {
            return Err(Failure::other(format!("The local folder is still connected with the remote folder “{}”.", r.name)));
        }
        let mut all = self.locals()?;
        all.remove(id).ok_or_else(|| unknown("local", id))?;
        self.write_locals(&all)
    }

    /// No local folder may be another one or inside it, and none may contain the base.
    fn check_folders(&self, all: &BTreeMap<String, PathBuf>) -> Result<(), Failure> {
        let real: Vec<(&String, PathBuf)> = all.iter().map(|(id, p)| (id, real_path(p))).collect();
        let base = real_path(&self.folder);
        for (i, (id, p)) in real.iter().enumerate() {
            if base.starts_with(p) {
                let text = format!("The base {} is inside the local folder {}.", base.display(), p.display());
                return Err(Failure::problem("base_inside_folder", text, json!({"base": base, "path": p})));
            }
            let own = base.join("local").join(id);
            let other = if p.starts_with(&base) && *p != own { Some(&base) } else { None };
            let other = other.or_else(|| real[..i].iter().map(|(_, o)| o).find(|o| o.starts_with(p) || p.starts_with(o)));
            if let Some(o) = other {
                let text = format!("The folders {} and {} are the same or one is inside the other.", o.display(), p.display());
                return Err(Failure::problem("folders_overlap", text, json!({"paths": [o, p]})));
            }
        }
        Ok(())
    }

    // --- Remote folders -----------------------------------------------------------

    pub fn add_remote(&self, name: &str, local: &str, provider: &str, path: &str) -> Result<String, Failure> {
        let _lock = self.lock_lists()?;
        if !self.locals()?.contains_key(local) {
            return Err(unknown("local", local));
        }
        let id = self.new_id()?;
        let mut all = self.remotes()?;
        all.insert(id.clone(), Remote { name: name.into(), local: local.into(), provider: provider.into(), path: path_norm(path), account: None });
        self.write_remotes(&all)?;
        Ok(id)
    }

    /// Another name, or the folder has another path there now. What is known about its files stays.
    pub fn set_remote(&self, id: &str, name: Option<&str>, path: Option<&str>) -> Result<(), Failure> {
        let _sync = self.lock_sync()?;
        self.change_remote(id, |r| {
            if let Some(n) = name {
                r.name = n.to_owned();
            }
            if let Some(p) = path {
                r.path = path_norm(p);
            }
        })
    }

    /// Forget what was seen: the next sync is like the first one. Both sides only get what they are missing.
    pub fn reset_remote(&self, id: &str) -> Result<(), Failure> {
        let _sync = self.lock_sync()?;
        self.change_remote(id, |r| r.account = None)?;
        self.delete_remote_folder(id)
    }

    /// Remove the entry and what is remembered about it (`remote/<id>/`). Nothing is deleted in the local folder and in
    /// the cloud; the log stays.
    pub fn remove_remote(&self, id: &str) -> Result<(), Failure> {
        let _sync = self.lock_sync()?;
        let _lock = self.lock_lists()?;
        let mut all = self.remotes()?;
        all.remove(id).ok_or_else(|| unknown("remote", id))?;
        self.write_remotes(&all)?;
        self.delete_remote_folder(id)
    }

    /// `id` is a key of `remotes.json`, but that is a file anybody can edit: never delete outside.
    fn delete_remote_folder(&self, id: &str) -> Result<(), Failure> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(unknown("remote", id));
        }
        let p = self.remote_folder(id);
        match std::fs::remove_dir_all(&p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(Failure::other(format!("{}: {e}", p.display()))),
            _ => Ok(()),
        }
    }

    // --- Sync ---------------------------------------------------------------------

    fn pair(&self, id: &str, peer: Option<Box<dyn Peer>>) -> Result<(Remote, Pair), Failure> {
        let remote = self.remote(id)?;
        let locals = self.locals()?;
        self.check_folders(&locals)?;
        let local = locals.get(&remote.local).ok_or_else(|| unknown("local", &remote.local))?.clone();
        Ok((remote, Pair { id: id.to_owned(), local, folder: self.remote_folder(id), peer }))
    }

    pub fn sync(&self, id: &str, provider: Arc<dyn Provider>, o: &Options) -> Result<Report, Failure> {
        let remote = self.remote(id)?;
        if provider.name() != remote.provider {
            return Err(Failure::other(format!("The access is for {}, the remote folder is at {}.", provider.name(), remote.provider)));
        }
        self.sync_with(id, Box::new(CloudFolder::new(provider, &remote.path)), o)
    }

    /// Like `sync`, with any remote. Offline, login required or slowed down is no failure: it is in the report
    /// (`abort`), no matter when it happens.
    pub fn sync_with(&self, id: &str, peer: Box<dyn Peer>, o: &Options) -> Result<Report, Failure> {
        match self.sync_once(id, peer, o) {
            Err(Failure::Storage(e @ (Error::Net(_) | Error::Login(_) | Error::Throttled(_)))) => Ok(Report { abort: Some(e), ..Report::default() }),
            r => r,
        }
    }

    fn sync_once(&self, id: &str, peer: Box<dyn Peer>, o: &Options) -> Result<Report, Failure> {
        let _sync = self.lock_sync()?;
        let account = peer.account()?;
        let (remote, pair) = self.pair(id, Some(peer))?;
        if let (Some(known), Some(now)) = (&remote.account, &account)
            && known != now
        {
            let text = format!("“{}” was synced with another account so far.", remote.name);
            return Err(Failure::problem("wrong_account", text, json!({"remote": id, "known": known, "current": now})));
        }
        let mut log = Log::open(&self.folder, id)?;
        // Before the first change, so that no other account can ever be taken for this one.
        if remote.account.is_none() && account.is_some() {
            self.change_remote(id, |r| r.account = account)?;
        }
        pair.sync(o, self.limits()?, &mut log)
    }

    /// State of every file without asking the remote.
    pub fn status(&self, id: &str, files: Option<&[String]>) -> Result<Vec<FileStatus>, Failure> {
        self.pair(id, None)?.1.status(files)
    }

    // --- Log ------------------------------------------------------------------------

    pub fn changes(&self, remote: Option<&str>, path: Option<&str>, limit: u32) -> Result<Vec<Value>, Failure> {
        Log::open(&self.folder, "")?.read(remote, path, limit)
    }

    pub fn delete_changes(&self, before: &str, remote: Option<&str>) -> Result<usize, Failure> {
        Log::open(&self.folder, "")?.delete(before, remote)
    }

    /// Delete a damaged database and start an empty one.
    pub fn reset_database(&self) -> Result<(), Failure> {
        let _sync = self.lock_sync()?;
        Log::reset(&self.folder)
    }

    // --- Locks ------------------------------------------------------------------------

    fn lock_file(&self, name: &str) -> Result<File, Failure> {
        let p = self.folder.join(name);
        File::create(&p).map_err(|e| Failure::other(format!("{}: {e}", p.display())))
    }

    /// For a short time, while the lists change. Waits. Ends when the result is dropped.
    fn lock_lists(&self) -> Result<File, Failure> {
        let f = self.lock_file("lists.lock")?;
        f.lock().map_err(|e| Failure::other(format!("locking the base: {e}")))?;
        Ok(f)
    }

    /// During a whole sync; also for other programs with the same base. Does not wait.
    fn lock_sync(&self) -> Result<File, Failure> {
        let f = self.lock_file("sync.lock")?;
        match f.try_lock() {
            Ok(()) => Ok(f),
            Err(std::fs::TryLockError::WouldBlock) => Err(Failure::problem("busy", "A sync is already running.".into(), json!({}))),
            Err(std::fs::TryLockError::Error(e)) => Err(Failure::other(format!("locking the base: {e}"))),
        }
    }
}

fn unknown(what: &str, id: &str) -> Failure {
    Failure::problem("unknown_id", format!("There is no {what} folder with the id {id:?}."), json!({"id": id}))
}

/// Without links and `..`; what does not exist yet is added to the part that does.
fn real_path(p: &Path) -> PathBuf {
    if let Ok(r) = p.canonicalize() {
        return r;
    }
    match (p.parent(), p.components().next_back()) {
        (Some(parent), Some(Component::Normal(name))) => real_path(parent).join(name),
        (Some(parent), Some(Component::ParentDir)) => real_path(parent).parent().map(Path::to_path_buf).unwrap_or_default(),
        (Some(parent), _) => real_path(parent),
        _ => p.to_path_buf(),
    }
}
