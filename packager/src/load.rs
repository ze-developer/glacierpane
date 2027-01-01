//! Files from the internet: download, check, unpack.

use sha2::{Digest, Sha256};
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};

pub struct Reply {
    pub bytes: Vec<u8>,
    /// Address after all redirects.
    pub address: String,
}

pub fn fetch(url: &str) -> Result<Reply, String> {
    use ureq::ResponseExt;
    let f = |e: ureq::Error| format!("{url}: {e}");
    let mut r = ureq::get(url).call().map_err(f)?;
    let address = r.get_uri().to_string();
    let bytes = r.body_mut().with_config().limit(400 << 20).read_to_vec().map_err(f)?;
    Ok(Reply { bytes, address })
}

/// Like `fetch`, but only with the right SHA-256 sum.
pub fn checked(url: &str, sum: &str) -> Result<Vec<u8>, String> {
    let b = fetch(url)?.bytes;
    let is: String = Sha256::digest(&b).iter().map(|b| format!("{b:02x}")).collect();
    if is.eq_ignore_ascii_case(sum) { Ok(b) } else { Err(format!("{url}: the checksum is wrong. Please try again.")) }
}

/// Unpack the archive to `target`, without its topmost folder. `target` exists only once everything is there: an abort
/// leaves nothing behind that looks finished.
pub fn unpack(archive: &[u8], zip: bool, target: &Path) -> Result<(), String> {
    let part = target.with_extension("part");
    let f = |e: std::io::Error| format!("{}: {e}", target.display());
    if part.exists() {
        std::fs::remove_dir_all(&part).map_err(f)?;
    }
    if zip {
        let mut z = zip::ZipArchive::new(Cursor::new(archive)).map_err(|e| e.to_string())?;
        for i in 0..z.len() {
            let mut e = z.by_index(i).map_err(|e| e.to_string())?;
            if e.is_file() && let Some(p) = inside(Path::new(e.name())) {
                store(&part.join(p), &mut e).map_err(f)?;
            }
        }
    } else {
        let mut t = tar::Archive::new(flate2::read::GzDecoder::new(archive));
        for e in t.entries().map_err(f)? {
            let mut e = e.map_err(f)?;
            if e.header().entry_type().is_file() && let Some(p) = inside(&e.path().map_err(f)?) {
                store(&part.join(p), &mut e).map_err(f)?;
            }
        }
    }
    std::fs::rename(&part, target).map_err(f)
}

/// Path without the topmost folder; `None` for anything that would lead out of the target.
fn inside(p: &Path) -> Option<PathBuf> {
    let parts: Vec<_> = p.components().collect();
    (parts.len() > 1 && parts.iter().all(|t| matches!(t, Component::Normal(_)))).then(|| parts[1..].iter().collect())
}

fn store(target: &Path, source: &mut impl Read) -> std::io::Result<()> {
    if let Some(o) = target.parent() {
        std::fs::create_dir_all(o)?;
    }
    std::io::copy(source, &mut std::fs::File::create(target)?).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_outside_the_target() {
        assert_eq!(inside(Path::new("node-v1/bin/node")), Some(PathBuf::from("bin/node")));
        assert_eq!(inside(Path::new("node-v1")), None);
        assert_eq!(inside(Path::new("a/../../b")), None);
        assert_eq!(inside(Path::new("/etc/passwd")), None);
    }
}
