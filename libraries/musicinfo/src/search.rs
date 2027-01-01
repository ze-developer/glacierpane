//! Search folders: find and read all music files. A cache (JSON file) remembers what has already been read – unchanged
//! files (same size and modification time) are not read again next time.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::read::{self, Song};

const STORAGE_VERSION: u64 = 2; // 2: format, bitrate, read errors

/// All music files below `roots` (including subfolders, except hidden folders and links to folders), sorted.
pub fn find(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut opened: Vec<PathBuf> = roots.to_vec();
    while let Some(folder) = opened.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for e in entries.flatten() {
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(kind) = e.file_type() else { continue };
            let p = e.path();
            if kind.is_dir() {
                opened.push(p);
            } else if (kind.is_file() || kind.is_symlink() && p.is_file()) && read::is_music(&p) {
                out.push(p);
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

pub struct Storage {
    file: Option<PathBuf>,
    entries: HashMap<String, Song>,
}

impl Storage {
    pub fn load(file: Option<PathBuf>) -> Storage {
        let mut entries = HashMap::new();
        if let Some(d) = &file
            && let Ok(text) = std::fs::read_to_string(d)
            && let Ok(v) = serde_json::from_str::<Value>(&text)
            && v.get("version").and_then(Value::as_u64) == Some(STORAGE_VERSION)
        {
            for l in v.get("tracks").and_then(Value::as_array).into_iter().flatten() {
                if let Some(l) = Song::from_json(l) {
                    entries.insert(l.path.clone(), l);
                }
            }
        }
        Storage { file, entries }
    }

    /// Stored details if the file is unchanged.
    fn valid(&self, path: &Path, size: u64, changed: f64) -> Option<&Song> {
        let l = self.entries.get(path.to_string_lossy().as_ref())?;
        (l.size == size && (l.changed - changed).abs() < 1e-3).then_some(l)
    }

    /// Writes only the given tracks (deleted ones drop out); via a temporary file, so that an interruption never leaves
    /// half a file.
    fn write(&self, songs: &[Song]) -> std::io::Result<()> {
        let Some(d) = &self.file else { return Ok(()) };
        if let Some(o) = d.parent() {
            std::fs::create_dir_all(o)?;
        }
        let v = json!({"version": STORAGE_VERSION, "tracks": songs.iter().map(Song::json).collect::<Vec<_>>()});
        let tmp = d.with_extension("tmp");
        std::fs::write(&tmp, v.to_string())?;
        std::fs::rename(&tmp, d)
    }
}

/// Searches `roots`; reports the state on the way (at most ~5 times per second).
pub fn scan(roots: &[PathBuf], storage_file: Option<PathBuf>, mut status: impl FnMut(usize, usize)) -> Vec<Song> {
    let storage = Storage::load(storage_file);
    let files = find(roots);
    let root_refs: Vec<&Path> = roots.iter().map(PathBuf::as_path).collect();
    let mut songs = Vec::with_capacity(files.len());
    let mut last = Instant::now();
    status(files.len(), 0);
    for (i, p) in files.iter().enumerate() {
        let Ok((size, changed)) = read::status(p) else { continue };
        let song = match storage.valid(p, size, changed) {
            Some(l) => l.clone(),
            None => match read::read(p, &root_refs) {
                Ok(l) => l,
                Err(_) => continue, // deleted in the meantime or not readable
            },
        };
        songs.push(song);
        if last.elapsed() > Duration::from_millis(200) {
            last = Instant::now();
            status(files.len(), i + 1);
        }
    }
    status(files.len(), files.len());
    if let Err(e) = storage.write(&songs) {
        eprintln!("[glacierpane-musicinfo] cache not written: {e}");
    }
    songs
}
