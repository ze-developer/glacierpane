//! Find covers: in the tag of the files, as an image in the folder – or on the internet (MusicBrainz finds the album,
//! the Cover Art Archive delivers the image).
//!
//! Images found are scaled down to a square and written as JPEG into a folder of the app; the app only shows this file.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use image::imageops::FilterType;
use lofty::config::ParseOptions;
use lofty::picture::PictureType;
use lofty::prelude::*;
use lofty::probe::Probe;
use serde_json::Value;

/// FNV-1a: stable, short name for files in the app's folder.
pub fn id(parts: &[&str]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for t in parts {
        for b in t.as_bytes().iter().chain(std::iter::once(&0u8)) {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    format!("{h:016x}")
}

/// Scale an image down (square, cropped around the center) and save it as JPEG.
fn save(data: &[u8], target: &Path, size: u32) -> Result<(), String> {
    let picture = image::load_from_memory(data).map_err(|e| format!("image not readable: {e}"))?;
    let small = if picture.width() > size || picture.height() > size {
        picture.resize_to_fill(size, size, FilterType::Lanczos3)
    } else {
        picture
    };
    if let Some(o) = target.parent() {
        std::fs::create_dir_all(o).map_err(|e| e.to_string())?;
    }
    let tmp = target.with_extension("tmp");
    let mut out = std::io::BufWriter::new(std::fs::File::create(&tmp).map_err(|e| e.to_string())?);
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 88)
        .encode_image(&small.to_rgb8())
        .map_err(|e| e.to_string())?;
    drop(out);
    std::fs::rename(&tmp, target).map_err(|e| e.to_string())
}

fn embedded(file: &Path) -> Option<Vec<u8>> {
    let f = Probe::open(file).ok()?.options(ParseOptions::new().read_properties(false)).guess_file_type().ok()?.read().ok()?;
    let mut images: Vec<_> = f.tags().iter().flat_map(|t| t.pictures().iter()).collect();
    // Front side first.
    images.sort_by_key(|p| p.pic_type() != PictureType::CoverFront);
    images.first().map(|p| p.data().to_vec())
}

const FOLDER_NAMES: [&str; 6] = ["cover", "folder", "front", "albumart", "album", "albumartsmall"];

fn in_folder(folder: &Path) -> Option<PathBuf> {
    let mut images: Vec<PathBuf> = std::fs::read_dir(folder)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| ["jpg", "jpeg", "png", "webp", "gif", "bmp"].contains(&e.to_ascii_lowercase().as_str()))
        })
        .collect();
    let rank = |p: &PathBuf| {
        let s = p.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
        FOLDER_NAMES.iter().position(|n| s == *n || s.starts_with(&format!("{n}_")) || s.starts_with(&format!("{n} "))).unwrap_or(FOLDER_NAMES.len())
    };
    images.sort_by_key(|p| (rank(p), p.clone()));
    images.into_iter().next()
}

/// Result: path of the saved image and where it came from.
pub struct Found {
    pub file: PathBuf,
    pub source: &'static str,
}

/// Cover for the files of an album: embedded or in the folder.
/// Images already saved are reused (the name depends on the files and their folders – if something changes there, it is
/// searched again).
pub fn local(files: &[PathBuf], target_folder: &Path, size: u32) -> Result<Option<Found>, String> {
    let mut parts: Vec<String> = Vec::new();
    for d in files {
        let (g, t) = crate::read::status(d).unwrap_or((0, 0.0));
        parts.push(format!("{}|{g}|{t}", d.display()));
    }
    let mut folder: Vec<&Path> = files.iter().filter_map(|d| d.parent()).collect();
    folder.sort();
    folder.dedup();
    for o in &folder {
        let (_, t) = crate::read::status(o).unwrap_or((0, 0.0));
        parts.push(format!("{}|{t}", o.display()));
    }
    parts.push(size.to_string());
    let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
    let k = id(&refs);
    let target = target_folder.join(format!("{k}.jpg"));
    let none = target_folder.join(format!("{k}.none"));
    if target.exists() {
        return Ok(Some(Found { file: target, source: "saved" }));
    }
    if none.exists() {
        return Ok(None);
    }
    for d in files {
        if let Some(data) = embedded(d)
            && save(&data, &target, size).is_ok()
        {
            return Ok(Some(Found { file: target, source: "embedded" }));
        }
    }
    for o in &folder {
        if let Some(picture) = in_folder(o)
            && let Ok(data) = std::fs::read(&picture)
            && save(&data, &target, size).is_ok()
        {
            return Ok(Some(Found { file: target, source: "folder" }));
        }
    }
    // Nothing found: remember it, so that the next start does not read everything again.
    let _ = std::fs::create_dir_all(target_folder).and_then(|()| std::fs::write(&none, b""));
    Ok(None)
}

// --- Internet -----------------------------------------------------------------------

const AGENT: &str = concat!("glacierpane-musicinfo/", env!("CARGO_PKG_VERSION"));
/// MusicBrainz allows about one request per second.
static LAST_REQUEST: Mutex<Option<Instant>> = Mutex::new(None);

fn wait_for_musicbrainz() {
    let mut l = LAST_REQUEST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(t) = *l {
        let rest = Duration::from_millis(1500).saturating_sub(t.elapsed());
        std::thread::sleep(rest);
    }
    *l = Some(Instant::now());
}

/// Escape special characters of the Lucene search of MusicBrainz.
pub fn lucene(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if "+-&|!(){}[]^\"~*?:\\/".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .user_agent(AGENT)
        .build()
        .into()
}

/// Candidates (release group id, release id) from a MusicBrainz answer, best first.
pub fn candidates(reply: &Value) -> Vec<(Option<String>, String)> {
    let mut out = Vec::new();
    for r in reply.get("releases").and_then(Value::as_array).into_iter().flatten() {
        let score = r.get("score").and_then(Value::as_u64).unwrap_or(0);
        if score < 90 {
            continue;
        }
        let Some(id) = r.get("id").and_then(Value::as_str) else { continue };
        let group = r.get("release-group").and_then(|g| g.get("id")).and_then(Value::as_str).map(str::to_owned);
        out.push((group, id.to_owned()));
    }
    out
}

fn fetch_image(a: &ureq::Agent, url: &str) -> Option<Vec<u8>> {
    let mut r = a.get(url).call().ok()?;
    let mut data = Vec::new();
    r.body_mut().as_reader().take(20 << 20).read_to_end(&mut data).ok()?;
    (!data.is_empty()).then_some(data)
}

/// Search releases of an album at MusicBrainz (answer of the search as JSON).
fn search_releases(a: &ureq::Agent, artist: &str, album: &str) -> Result<Value, String> {
    let mut query = format!("release:\"{}\"", lucene(album));
    if !artist.is_empty() {
        query.push_str(&format!(" AND artist:\"{}\"", lucene(artist)));
    }
    fetch_mb(a, "https://musicbrainz.org/ws/2/release/", &[("query", &query), ("limit", "8")])
}

/// One request to MusicBrainz (at most about one per second).
fn fetch_mb(a: &ureq::Agent, url: &str, parameter: &[(&str, &str)]) -> Result<Value, String> {
    // 503 means “too fast” at MusicBrainz: wait briefly and try twice more.
    for attempt in 0..3 {
        wait_for_musicbrainz();
        let mut r = a.get(url).query("fmt", "json");
        for (k, v) in parameter {
            r = r.query(*k, *v);
        }
        match r.call() {
            Ok(mut reply) => return reply.body_mut().read_json().map_err(|e| format!("MusicBrainz: {e}")),
            Err(ureq::Error::StatusCode(503)) if attempt < 2 => std::thread::sleep(Duration::from_secs(3 << attempt)),
            Err(e) => return Err(format!("MusicBrainz: {e}")),
        }
    }
    unreachable!()
}

/// Genres from a MusicBrainz answer (field `genres`, otherwise `tags`), most frequent first, at most `n`.
pub fn genres_from(v: &Value, n: usize) -> Vec<String> {
    let list = |field: &str| -> Vec<(i64, String)> {
        v.get(field)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|g| Some((g.get("count").and_then(Value::as_i64).unwrap_or(0), g.get("name")?.as_str()?.to_owned())))
            .filter(|(c, _)| *c > 0)
            .collect()
    };
    let mut g = list("genres");
    if g.is_empty() {
        g = list("tags");
    }
    g.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    g.into_iter().map(|(_, name)| name).take(n).collect()
}

/// Genres of an album: first those of the release group at MusicBrainz, otherwise those of the artist. Empty = nothing
/// found.
pub fn genres_online(artist: &str, album: &str) -> Result<Vec<String>, String> {
    let a = agent();
    let reply = search_releases(&a, artist, album)?;
    let releases = reply.get("releases").and_then(Value::as_array).cloned().unwrap_or_default();
    let best = releases.iter().find(|r| r.get("score").and_then(Value::as_u64).unwrap_or(0) >= 90);
    let Some(r) = best else { return Ok(vec![]) };
    if let Some(g) = r.get("release-group").and_then(|g| g.get("id")).and_then(Value::as_str) {
        let v = fetch_mb(&a, &format!("https://musicbrainz.org/ws/2/release-group/{g}"), &[("inc", "genres+tags")])?;
        let g = genres_from(&v, 3);
        if !g.is_empty() {
            return Ok(g);
        }
    }
    let artist_id = r
        .get("artist-credit")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(|c| c.get("artist"))
        .and_then(|k| k.get("id"))
        .and_then(Value::as_str);
    if let Some(k) = artist_id {
        let v = fetch_mb(&a, &format!("https://musicbrainz.org/ws/2/artist/{k}"), &[("inc", "genres+tags")])?;
        return Ok(genres_from(&v, 3));
    }
    Ok(vec![])
}

/// Look for a cover on the internet. `Ok(None)`: nothing found.
pub fn online(artist: &str, album: &str, target_folder: &Path, size: u32) -> Result<Option<(PathBuf, String)>, String> {
    let k = id(&["online", artist, album, &size.to_string()]);
    let target = target_folder.join(format!("{k}.jpg"));
    // Already found once: do not ask again.
    if target.exists() {
        return Ok(Some((target, String::new())));
    }
    let a = agent();
    let reply = search_releases(&a, artist, album)?;
    let mut tried = std::collections::HashSet::new();
    for (group, release) in candidates(&reply) {
        let mut urls = Vec::new();
        if let Some(g) = &group
            && tried.insert(g.clone())
        {
            urls.push(format!("https://coverartarchive.org/release-group/{g}/front-500"));
        }
        urls.push(format!("https://coverartarchive.org/release/{release}/front-500"));
        for url in urls {
            if let Some(data) = fetch_image(&a, &url)
                && save(&data, &target, size).is_ok()
            {
                return Ok(Some((target, release)));
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn id_is_stable() {
        assert_eq!(id(&["a", "b"]), id(&["a", "b"]));
        assert_ne!(id(&["since", ""]), id(&["a", "b"]));
    }

    #[test]
    fn lucene_escaped() {
        assert_eq!(lucene("AC/DC: Back (Live)"), "AC\\/DC\\: Back \\(Live\\)");
    }

    #[test]
    fn genres_commonest_first() {
        let v = json!({"genres": [{"name": "rock", "count": 2}, {"name": "latin rock", "count": 5}, {"name": "x", "count": 0}],
                       "tags": [{"name": "any", "count": 9}]});
        assert_eq!(genres_from(&v, 3), vec!["latin rock", "rock"]);
        let only_tags = json!({"tags": [{"name": "jazz", "count": 1}]});
        assert_eq!(genres_from(&only_tags, 3), vec!["jazz"]);
    }

    #[test]
    fn candidates_by_score() {
        let v = json!({"releases": [
            {"id": "r1", "score": 100, "release-group": {"id": "g1"}},
            {"id": "r2", "score": 40, "release-group": {"id": "g2"}},
            {"id": "r3", "score": 95}
        ]});
        assert_eq!(candidates(&v), vec![(Some("g1".into()), "r1".into()), (None, "r3".into())]);
    }

    #[test]
    fn cover_from_the_folder_and_cached() {
        let o = std::env::temp_dir().join(format!("glacierpane-musicinfo-cover-{}", std::process::id()));
        let album = o.join("Band - Album");
        std::fs::create_dir_all(&album).unwrap();
        let song = album.join("01. Song.mp3");
        std::fs::write(&song, b"not a real mp3").unwrap();
        // 4×2 image as PNG: becomes square.
        let picture = image::RgbImage::from_pixel(400, 200, image::Rgb([200, 30, 30]));
        picture.save(album.join("folder.png")).unwrap();
        let target = o.join("cover");
        let g = local(std::slice::from_ref(&song), &target, 100).unwrap().unwrap();
        assert_eq!(g.source, "folder");
        let large = image::image_dimensions(&g.file).unwrap();
        assert_eq!(large, (100, 100));
        // Second time: from the app's folder.
        assert_eq!(local(&[song], &target, 100).unwrap().unwrap().source, "saved");
        let _ = std::fs::remove_dir_all(&o);
    }
}
