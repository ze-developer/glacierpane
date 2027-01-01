//! Details of a music file: from the tags (ID3, Vorbis, MP4 …) and – where they are missing – from folder and file
//! names (“Band - Album/01. Title.mp3”).

use std::path::Path;
use std::time::UNIX_EPOCH;

use lofty::config::ParseOptions;
use lofty::prelude::*;
use lofty::probe::Probe;
use serde_json::{Value, json};

/// Extensions that count as a music file.
pub const EXTENSIONS: [&str; 11] = ["mp3", "flac", "ogg", "oga", "opus", "m4a", "mp4", "aac", "wav", "wma", "aiff"];

pub fn is_music(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

/// Details of a file. Fields that are missing are `None`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Song {
    pub path: String,
    pub size: u64,
    pub changed: f64,
    pub duration: Option<f64>,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub number: Option<u32>,
    pub cd: Option<u32>,
    pub year: Option<u32>,
    pub genre: Option<String>,
    pub has_cover: bool,
    /// Recognized format (“MPEG”, “FLAC”, “MP4”, “WMA” …), even if it was not readable.
    pub format: Option<String>,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u8>,
    /// Why tags and duration could not be read.
    pub error: Option<String>,
    /// Fields that were guessed from the path (not from tags).
    pub guessed: Vec<&'static str>,
}

impl Song {
    pub fn json(&self) -> Value {
        json!({
            "path": self.path, "size": self.size, "mtime": self.changed,
            "duration": self.duration, "title": self.title, "artist": self.artist,
            "albumArtist": self.album_artist, "album": self.album, "track": self.number,
            "disc": self.cd, "year": self.year, "genre": self.genre, "hasCover": self.has_cover,
            "guessed": self.guessed, "format": self.format, "bitrate": self.bitrate,
            "sampleRate": self.sample_rate, "channels": self.channels, "readError": self.error,
        })
    }

    pub fn from_json(v: &Value) -> Option<Song> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
        let n = |k: &str| v.get(k).and_then(Value::as_u64).map(|x| x as u32);
        let guessed = v
            .get("guessed")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.as_str()).filter_map(field_name).collect())
            .unwrap_or_default();
        Some(Song {
            path: s("path")?,
            size: v.get("size")?.as_u64()?,
            changed: v.get("mtime")?.as_f64()?,
            duration: v.get("duration").and_then(Value::as_f64),
            title: s("title"),
            artist: s("artist"),
            album_artist: s("albumArtist"),
            album: s("album"),
            number: n("track"),
            cd: n("disc"),
            year: n("year"),
            genre: s("genre"),
            has_cover: v.get("hasCover").and_then(Value::as_bool).unwrap_or(false),
            format: s("format"),
            bitrate: n("bitrate"),
            sample_rate: n("sampleRate"),
            channels: n("channels").map(|c| c as u8),
            error: s("readError"),
            guessed,
        })
    }
}

fn field_name(s: &str) -> Option<&'static str> {
    ["title", "artist", "album", "track"].into_iter().find(|f| *f == s)
}

/// Size and modification time (seconds since 1970).
pub fn status(path: &Path) -> std::io::Result<(u64, f64)> {
    let m = std::fs::metadata(path)?;
    let t = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    Ok((m.len(), t))
}

fn clean(s: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    let s = s?.trim().trim_matches('\0').to_owned();
    (!s.is_empty()).then_some(s)
}

/// Reads a file. `roots`: folders that are not an album/a band themselves (when guessing from the path). Errors when
/// reading the tags are not an error: then all details come from the path.
pub fn read(path: &Path, roots: &[&Path]) -> std::io::Result<Song> {
    let (size, changed) = status(path)?;
    let mut song = Song {
        path: path.to_string_lossy().into_owned(),
        size,
        changed,
        ..Song::default()
    };
    // Images are read too, to know whether there is an embedded cover.
    let file = (|| {
        let probe = Probe::open(path).map_err(|e| e.to_string())?;
        let probe = probe.options(ParseOptions::new().read_cover_art(true)).guess_file_type().map_err(|e| e.to_string())?;
        song.format = probe.file_type().map(format_name);
        probe.read().map_err(|e| e.to_string())
    })();
    let file = match file {
        Ok(d) => Some(d),
        Err(e) => {
            song.error = Some(match (song.format.is_none()).then(|| header_format(path)).flatten() {
                Some(f) => {
                    let text = format!("{f} is not supported – tags and duration are missing");
                    song.format = Some(f);
                    text
                }
                None => e,
            });
            None
        }
    };
    if let Some(file) = file {
        let p = file.properties();
        let d = p.duration().as_secs_f64();
        song.duration = (d > 0.0).then_some(d);
        song.bitrate = p.audio_bitrate().filter(|b| *b > 0);
        song.sample_rate = p.sample_rate().filter(|r| *r > 0);
        song.channels = p.channels().filter(|c| *c > 0);
        if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
            song.title = clean(tag.title());
            song.artist = clean(tag.artist());
            song.album = clean(tag.album());
            song.genre = clean(tag.genre());
            song.album_artist = tag
                .get_string(ItemKey::AlbumArtist)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            song.number = tag.track().filter(|n| *n > 0);
            song.cd = tag.disk().filter(|n| *n > 0);
            song.year = tag.date().map(|d| d.year as u32).filter(|y| *y > 0);
            song.has_cover = !tag.pictures().is_empty();
        }
    }
    guess(&mut song, path, roots);
    Ok(song)
}

fn format_name(t: lofty::file::FileType) -> String {
    use lofty::file::FileType as F;
    match t {
        F::Aac => "AAC", F::Aiff => "AIFF", F::Ape => "APE", F::Flac => "FLAC", F::Mpeg => "MPEG (MP3)",
        F::Mp4 => "MP4/M4A", F::Mpc => "Musepack", F::Opus => "Opus", F::Vorbis => "Ogg Vorbis",
        F::Speex => "Speex", F::Wav => "WAV", F::WavPack => "WavPack",
        _ => return format!("{t:?}"),
    }
    .to_owned()
}

/// What the file is if lofty does not know it (e.g. WMA): recognize it by its start.
fn header_format(path: &Path) -> Option<String> {
    use std::io::Read;
    const ASF: [u8; 16] = [0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C];
    let mut header = [0u8; 16];
    let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut header)).ok()?;
    (n == 16 && header == ASF).then(|| "WMA (Windows Media)".to_owned())
}

/// Fill in missing details from the path.
fn guess(song: &mut Song, path: &Path, roots: &[&Path]) {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let (number, rest) = number_first(stem);
    if song.number.is_none()
        && let Some(n) = number
    {
        song.number = Some(n);
        song.guessed.push("track");
    }
    let folder = path.parent();
    let is_root = |p: &Path| roots.iter().any(|w| *w == p);
    // “Band - Title” in the file name if no band is known.
    let mut title = rest.to_owned();
    if song.artist.is_none()
        && let Some((b, t)) = share(rest)
    {
        song.artist = Some(b.to_owned());
        song.guessed.push("artist");
        title = t.to_owned();
    }
    if song.title.is_none() && !title.trim().is_empty() {
        song.title = Some(title.trim().to_owned());
        song.guessed.push("title");
    }
    if song.album.is_none()
        && let Some(o) = folder.filter(|o| !is_root(o))
    {
        let name = o.file_name().and_then(|s| s.to_str()).unwrap_or("");
        // “CD1”, “Disc 2”: the album is the folder above.
        let (o, name) = if is_cd_folder(name) {
            match o.parent().filter(|p| !is_root(p)) {
                Some(p) => (p, p.file_name().and_then(|s| s.to_str()).unwrap_or("")),
                None => (o, name),
            }
        } else {
            (o, name)
        };
        if let Some((b, a)) = share(name) {
            song.album = Some(without_year(a).to_owned());
            song.guessed.push("album");
            if song.artist.is_none() {
                song.artist = Some(b.to_owned());
                song.guessed.push("artist");
            }
        } else if !name.is_empty() {
            song.album = Some(without_year(name).to_owned());
            song.guessed.push("album");
            // Band = folder above (“Santana/Santana III/…”) if it is not a root.
            if song.artist.is_none()
                && let Some(b) = o.parent().filter(|p| !is_root(p)).and_then(|p| p.file_name()).and_then(|s| s.to_str())
            {
                song.artist = Some(b.to_owned());
                song.guessed.push("artist");
            }
        }
    }
}

/// “01. Title”, “01 - Title”, “1-03 Title”, “03_Title” → (number, title).
pub fn number_first(s: &str) -> (Option<u32>, &str) {
    let t = s.trim_start();
    let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 3 {
        return (None, s);
    }
    let mut rest = &t[digits..];
    let mut number: u32 = t[..digits].parse().unwrap_or(0);
    // “1-03”: CD 1, song 3
    if let Some(r) = rest.strip_prefix('-') {
        let z2 = r.chars().take_while(|c| c.is_ascii_digit()).count();
        if (1..=3).contains(&z2) {
            number = r[..z2].parse().unwrap_or(number);
            rest = &r[z2..];
        }
    }
    let without = rest.trim_start_matches(['.', ' ', '-', '_', ')']);
    // Without a separator it is part of the title (“99 Luftballons” stays).
    if without.len() == rest.len() || without.is_empty() {
        return (None, s);
    }
    if rest.starts_with(' ') && !rest.trim_start().starts_with(['-', '.', '_']) {
        // “99 Luftballons”: only spaces – a number only if it is small and a title follows.
        if number > 99 || digits > 2 {
            return (None, s);
        }
    }
    (Some(number).filter(|n| *n > 0), without)
}

/// „Band - Album“ → (Band, Album).
fn share(s: &str) -> Option<(&str, &str)> {
    let (a, b) = s.split_once(" - ").or_else(|| s.split_once(" – "))?;
    let (a, b) = (a.trim(), b.trim());
    (!a.is_empty() && !b.is_empty()).then_some((a, b))
}

/// „Album (1971)“ / „1971 - Album“ → „Album“.
fn without_year(s: &str) -> &str {
    let t = s.trim();
    if let Some(i) = t.rfind(" (")
        && t.ends_with(')')
        && t[i + 2..t.len() - 1].chars().all(|c| c.is_ascii_digit())
    {
        return t[..i].trim();
    }
    t
}

fn is_cd_folder(name: &str) -> bool {
    let n = name.to_ascii_lowercase().replace([' ', '_', '-'], "");
    ["cd", "disc", "disk"].iter().any(|p| n.strip_prefix(p).is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_digit())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_first() {
        assert_eq!(number_first("01. Batuka"), (Some(1), "Batuka"));
        assert_eq!(number_first("07 - Jungle Strut"), (Some(7), "Jungle Strut"));
        assert_eq!(number_first("1-03 Taboo"), (Some(3), "Taboo"));
        assert_eq!(number_first("03_Taboo"), (Some(3), "Taboo"));
        assert_eq!(number_first("99 Luftballons"), (Some(99), "Luftballons"));
        assert_eq!(number_first("1999"), (None, "1999"));
        assert_eq!(number_first("Batuka"), (None, "Batuka"));
    }

    #[test]
    fn guess_from_the_path() {
        let w = Path::new("/m");
        let mut l = Song::default();
        guess(&mut l, Path::new("/m/Santana - Santana III (1971)/02. No One to Depend On.mp3"), &[w]);
        assert_eq!(l.album.as_deref(), Some("Santana III"));
        assert_eq!(l.artist.as_deref(), Some("Santana"));
        assert_eq!(l.title.as_deref(), Some("No One to Depend On"));
        assert_eq!(l.number, Some(2));

        let mut l = Song::default();
        guess(&mut l, Path::new("/m/Santana/Abraxas/CD1/01 Singing Winds.flac"), &[w]);
        assert_eq!((l.artist.as_deref(), l.album.as_deref()), (Some("Santana"), Some("Abraxas")));

        // Directly in the root: no album.
        let mut l = Song::default();
        guess(&mut l, Path::new("/m/Queen - Bohemian Rhapsody.mp3"), &[w]);
        assert_eq!((l.artist.as_deref(), l.title.as_deref(), l.album.as_deref()), (Some("Queen"), Some("Bohemian Rhapsody"), None));
    }
}
