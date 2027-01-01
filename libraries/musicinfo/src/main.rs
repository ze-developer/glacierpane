//! glacierpane-musicinfo: details of music files – local (tags, folder and file names, cover in the file or folder) and
//! from the internet (covers via MusicBrainz and the Cover Art Archive).
//!
//! A process of its own (D-020), controlled via JSON lines on stdin/stdout.
//! Every request runs in a thread of its own: a long search does not hold up a cover request. Protocol: `PROTOCOL.md`.

mod cover;
mod read;
mod search;

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

fn send(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}").and_then(|()| out.flush());
}

fn main() {
    send(json!({"event": "hello", "name": "glacierpane-musicinfo", "version": env!("CARGO_PKG_VERSION")}));
    for row in std::io::stdin().lock().lines() {
        let Ok(row) = row else { break };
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
        std::thread::spawn(move || {
            let reply = match execute(&op, &n, &id) {
                Ok(r) => json!({"re": id, "ok": true, "result": r}),
                Err(e) => json!({"re": id, "ok": false, "error": {"message": e}}),
            };
            send(reply);
        });
    }
    // stdin closed: app ended → end the program (running threads end with it).
}

fn path(n: &Value, field: &str) -> Result<PathBuf, String> {
    n.get(field).and_then(Value::as_str).map(PathBuf::from).ok_or_else(|| format!("{field} is missing"))
}

fn paths(n: &Value, field: &str) -> Result<Vec<PathBuf>, String> {
    n.get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{field} is missing"))?
        .iter()
        .map(|v| v.as_str().map(PathBuf::from).ok_or_else(|| format!("{field}: text expected")))
        .collect()
}

fn size(n: &Value) -> u32 {
    n.get("size").and_then(Value::as_u64).map(|g| g.clamp(32, 2048) as u32).unwrap_or(300)
}

fn execute(op: &str, n: &Value, id: &Value) -> Result<Value, String> {
    match op {
        "read" => {
            let p = path(n, "path")?;
            let l = read::read(&p, &[]).map_err(|e| format!("{}: {e}", p.display()))?;
            Ok(l.json())
        }
        "scan" => {
            let roots = paths(n, "roots")?;
            let storage = n.get("cache").and_then(Value::as_str).map(PathBuf::from);
            let songs = search::scan(&roots, storage, |found, parsed| {
                send(json!({"event": "progress", "request": id, "found": found, "read": parsed}));
            });
            Ok(json!({"tracks": songs.iter().map(read::Song::json).collect::<Vec<_>>()}))
        }
        "cover" => {
            let files = paths(n, "files")?;
            let target = path(n, "out")?;
            Ok(match cover::local(&files, &target, size(n))? {
                Some(g) => json!({"file": g.file, "source": g.source}),
                None => json!({"file": null, "source": null}),
            })
        }
        "cover.online" => {
            let artist = n.get("artist").and_then(Value::as_str).unwrap_or("");
            let album = n.get("album").and_then(Value::as_str).ok_or("album is missing")?;
            let target = path(n, "out")?;
            Ok(match cover::online(artist, album, Path::new(&target), size(n))? {
                Some((file, release)) => json!({"file": file, "release": release}),
                None => json!({"file": null, "release": null}),
            })
        }
        "genre.online" => {
            let artist = n.get("artist").and_then(Value::as_str).unwrap_or("");
            let album = n.get("album").and_then(Value::as_str).ok_or("album is missing")?;
            Ok(json!({"genres": cover::genres_online(artist, album)?}))
        }
        _ => Err(format!("unknown command: {op:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_with_cache() {
        let o = std::env::temp_dir().join(format!("glacierpane-musicinfo-search-{}", std::process::id()));
        let a = o.join("music/Santana - Abraxas");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(o.join("music/.hidden")).unwrap();
        std::fs::write(a.join("01. Singing Winds.mp3"), b"x").unwrap();
        std::fs::write(a.join("02. Black Magic Woman.flac"), b"x").unwrap();
        std::fs::write(a.join("note.txt"), b"x").unwrap();
        std::fs::write(o.join("music/.hidden/x.mp3"), b"x").unwrap();
        let roots = vec![o.join("music")];
        let storage = o.join("storage.json");
        let mut messages = 0;
        let l = search::scan(&roots, Some(storage.clone()), |_, _| messages += 1);
        assert_eq!(l.len(), 2);
        assert!(messages >= 2);
        assert_eq!(l[0].album.as_deref(), Some("Abraxas"));
        assert_eq!(l[1].title.as_deref(), Some("Black Magic Woman"));
        assert_eq!(l[1].number, Some(2));
        // The second run reads from the cache – same result.
        let text = std::fs::read_to_string(&storage).unwrap();
        assert!(text.contains("Singing Winds"));
        let l2 = search::scan(&roots, Some(storage), |_, _| {});
        assert_eq!(l, l2);
        let _ = std::fs::remove_dir_all(&o);
    }
}
