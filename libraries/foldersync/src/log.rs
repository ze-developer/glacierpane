//! `foldersync.sqlite` in the base: every change that was seen or made, one row each. The sync decides with the state
//! files, not with this log.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use serde_json::{Value, json};

use crate::{Failure, now};

pub const FILE: &str = "foldersync.sqlite";

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS syncs (id INTEGER PRIMARY KEY AUTOINCREMENT, remote TEXT NOT NULL, started_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  sync_id INTEGER NOT NULL,
  remote TEXT NOT NULL,
  side TEXT NOT NULL,
  path TEXT NOT NULL,
  event TEXT NOT NULL,
  old_size INTEGER, old_mtime TEXT, old_hash TEXT, old_revision TEXT,
  new_size INTEGER, new_mtime TEXT, new_hash TEXT, new_revision TEXT
);
CREATE INDEX IF NOT EXISTS changes_path ON changes (remote, side, path, id);
CREATE INDEX IF NOT EXISTS changes_time ON changes (time);
";

/// Which side a change concerns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Local,
    Remote,
}

impl Side {
    fn text(self) -> &'static str {
        match self {
            Side::Local => "local",
            Side::Remote => "remote",
        }
    }
}

/// `Seen…`: found while looking. The others: done by the sync.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    SeenNew,
    SeenChanged,
    SeenMissing,
    Created,
    Updated,
    Deleted,
    Merged,
    ConflictCopy,
    /// The app has agreed to delete this file on the other side.
    Confirmed,
}

impl Event {
    fn text(self) -> &'static str {
        match self {
            Event::SeenNew => "seen_new",
            Event::SeenChanged => "seen_changed",
            Event::SeenMissing => "seen_missing",
            Event::Created => "created",
            Event::Updated => "updated",
            Event::Deleted => "deleted",
            Event::Merged => "merged",
            Event::ConflictCopy => "conflict_copy",
            Event::Confirmed => "confirmed",
        }
    }
}

/// What is known about one version of a file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Meta {
    pub size: Option<u64>,
    pub mtime: Option<String>,
    /// With its kind in front: `sha256:…`, `dropbox:…`.
    pub hash: Option<String>,
    pub revision: Option<String>,
}

pub struct Change<'a> {
    pub side: Side,
    pub path: &'a str,
    pub event: Event,
    pub old: Meta,
    pub new: Meta,
}

fn failure(file: &Path, e: rusqlite::Error) -> Failure {
    match e.sqlite_error_code() {
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => damaged(file, &e.to_string()),
        _ => Failure::other(format!("{}: {e}", file.display())),
    }
}

fn damaged(file: &Path, reason: &str) -> Failure {
    Failure::problem("database_damaged", format!("The database {} cannot be used: {reason}", file.display()), json!({"path": file}))
}

pub struct Log {
    file: PathBuf,
    db: Connection,
    /// Remote and number of the current sync; the number comes with its first change.
    remote: String,
    sync: Option<i64>,
}

impl Log {
    /// For a new base, or after `reset`.
    pub fn create(base: &Path) -> Result<(), Failure> {
        let file = base.join(FILE);
        let db = Connection::open(&file).map_err(|e| failure(&file, e))?;
        db.execute_batch(TABLES).map_err(|e| failure(&file, e))
    }

    /// Delete the database and start an empty one.
    pub fn reset(base: &Path) -> Result<(), Failure> {
        for end in ["", "-journal", "-wal", "-shm"] {
            let p = base.join(format!("{FILE}{end}"));
            match std::fs::remove_file(&p) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(Failure::other(format!("{}: {e}", p.display()))),
                _ => {}
            }
        }
        Self::create(base)
    }

    pub fn open(base: &Path, remote: &str) -> Result<Self, Failure> {
        let file = base.join(FILE);
        if !file.is_file() {
            return Err(damaged(&file, "it is missing"));
        }
        let f = |e| failure(&file, e);
        let db = Connection::open(&file).map_err(f)?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(f)?;
        // An empty file is a valid, empty database: then the tables are missing.
        let tables: i64 = db.query_row("SELECT count(*) FROM sqlite_master WHERE name IN ('syncs', 'changes')", [], |r| r.get(0)).map_err(f)?;
        if tables != 2 {
            return Err(damaged(&file, "its tables are missing"));
        }
        Ok(Log { file, db, remote: remote.to_owned(), sync: None })
    }

    /// Look at the whole database. The longer the log, the longer it takes.
    pub fn check(&self) -> Result<(), Failure> {
        let result: String = self.db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0)).map_err(|e| failure(&self.file, e))?;
        if result == "ok" { Ok(()) } else { Err(damaged(&self.file, &result)) }
    }

    /// Several changes at once. Something seen that is already the last entry of its file is not repeated.
    pub fn add(&mut self, changes: &[Change]) -> Result<(), Failure> {
        let file = self.file.clone();
        self.insert(changes).map_err(|e| failure(&file, e))
    }

    fn insert(&mut self, changes: &[Change]) -> rusqlite::Result<()> {
        let time = now();
        let t = self.db.transaction()?;
        let mut sync = self.sync;
        for c in changes {
            let (side, event) = (c.side.text(), c.event.text());
            let (old_size, new_size) = (c.old.size.map(|n| n as i64), c.new.size.map(|n| n as i64));
            if matches!(c.event, Event::SeenNew | Event::SeenChanged | Event::SeenMissing) {
                let last = t
                    .prepare_cached("SELECT event, new_size, new_mtime, new_hash, new_revision FROM changes WHERE remote = ?1 AND side = ?2 AND path = ?3 ORDER BY id DESC LIMIT 1")?
                    .query_row(params![self.remote, side, c.path], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                    })
                    .optional()?;
                if last == Some((event.to_owned(), new_size, c.new.mtime.clone(), c.new.hash.clone(), c.new.revision.clone())) {
                    continue;
                }
            }
            let id = match sync {
                Some(id) => id,
                None => {
                    t.execute("INSERT INTO syncs (remote, started_at) VALUES (?1, ?2)", params![self.remote, time])?;
                    *sync.insert(t.last_insert_rowid())
                }
            };
            t.prepare_cached(
                "INSERT INTO changes (time, sync_id, remote, side, path, event, old_size, old_mtime, old_hash, old_revision, new_size, new_mtime, new_hash, new_revision)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )?
            .execute(params![time, id, self.remote, side, c.path, event, old_size, c.old.mtime, c.old.hash, c.old.revision, new_size, c.new.mtime, c.new.hash, c.new.revision])?;
        }
        t.commit()?;
        self.sync = sync;
        Ok(())
    }

    /// Newest first. `remote`, `path`: only these.
    pub fn read(&self, remote: Option<&str>, path: Option<&str>, limit: u32) -> Result<Vec<Value>, Failure> {
        let f = |e| failure(&self.file, e);
        let mut q = self
            .db
            .prepare(
                "SELECT id, time, sync_id, remote, side, path, event, old_size, old_mtime, old_hash, old_revision, new_size, new_mtime, new_hash, new_revision
                 FROM changes WHERE (?1 IS NULL OR remote = ?1) AND (?2 IS NULL OR path = ?2) ORDER BY id DESC LIMIT ?3",
            )
            .map_err(f)?;
        let rows = q
            .query_map(params![remote, path, limit], |r| {
                let meta = |i: usize| -> rusqlite::Result<Value> {
                    Ok(json!({"size": r.get::<_, Option<i64>>(i)?, "modified": r.get::<_, Option<String>>(i + 1)?,
                        "hash": r.get::<_, Option<String>>(i + 2)?, "revision": r.get::<_, Option<String>>(i + 3)?}))
                };
                Ok(json!({
                    "id": r.get::<_, i64>(0)?, "time": r.get::<_, String>(1)?, "sync": r.get::<_, i64>(2)?,
                    "remote": r.get::<_, String>(3)?, "side": r.get::<_, String>(4)?, "path": r.get::<_, String>(5)?,
                    "event": r.get::<_, String>(6)?, "old": meta(7)?, "new": meta(11)?,
                }))
            })
            .map_err(f)?;
        rows.collect::<rusqlite::Result<_>>().map_err(f)
    }

    /// Delete everything older than `before` (ISO 8601, UTC). Result: how many rows.
    pub fn delete(&mut self, before: &str, remote: Option<&str>) -> Result<usize, Failure> {
        let file = self.file.clone();
        let mut run = || -> rusqlite::Result<usize> {
            let t = self.db.transaction()?;
            let n = t.execute("DELETE FROM changes WHERE time < ?1 AND (?2 IS NULL OR remote = ?2)", params![before, remote])?;
            t.execute("DELETE FROM syncs WHERE id NOT IN (SELECT sync_id FROM changes)", [])?;
            t.commit()?;
            Ok(n)
        };
        run().map_err(|e| failure(&file, e))
    }
}
