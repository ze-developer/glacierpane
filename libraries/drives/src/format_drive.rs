//! Quick-format a removable medium (new, empty file system; the data is not overwritten, only the management is created
//! anew) and name it at the same time.
//!
//! - **Linux:** via udisks2 (D-Bus, with `busctl`): unmount, `Block.Format`, mount again. For removable media of the
//!   logged-in session udisks allows this without a password; otherwise polkit asks.
//! - **Extra folder** (`extra`, for trying things out): the content is deleted.
//! - **Windows:** `FormatEx` from `fmifs.dll` (see `format_windows.rs`).
//! - **macOS:** not yet (`canFormat` is `false` there).
//!
//! Only what `all()` reports as a removable medium right now is formatted – never an arbitrary path. Hard disks
//! (`Kind::HardDisk`) only if the app explicitly asks for it: backups are often stored on them.

use std::path::PathBuf;

use crate::drive::{Kind, Drive, all};

/// File systems that can be formatted.
pub const FILESYSTEMS: [&str; 2] = ["vfat", "exfat"];

/// May every app format this medium here? `false` for hard disks, see `technical`.
pub fn possible(l: &Drive) -> bool {
    l.kind != Kind::HardDisk && technical(l)
}

/// Can this system format the medium, no matter whether it is protected?
fn technical(l: &Drive) -> bool {
    !l.read_only && (l.filesystem == "folder" || (cfg!(target_os = "linux") && l.device.starts_with("/dev/")) || cfg!(windows))
}

/// Label as the file system allows it. FAT: at most 11 characters, upper case, only ASCII (umlauts are transcribed).
/// exFAT: at most 15 characters.
pub fn volume_label(filesystem: &str, name: &str) -> String {
    let out: String = if filesystem == "exfat" {
        name.chars().filter(|c| !c.is_control() && !"\"*/:<>?\\|".contains(*c)).take(15).collect()
    } else {
        let mut s = String::new();
        for c in name.chars() {
            let fallback = match c {
                'ä' | 'Ä' => "AE".to_owned(),
                'ö' | 'Ö' => "OE".to_owned(),
                'ü' | 'Ü' => "UE".to_owned(),
                'ß' => "SS".to_owned(),
                c if c.is_ascii_alphanumeric() || " !#$%&'()-@^_`{}~".contains(c) => c.to_ascii_uppercase().to_string(),
                c if c.is_ascii() => "_".to_owned(),
                _ => String::new(),
            };
            s.push_str(&fallback);
        }
        s.chars().take(11).collect()
    };
    out.trim().to_owned()
}

/// Windows creates no larger FAT32 (it can only read and write such media).
const FAT32_LIMIT_WINDOWS: u64 = 32 << 30;

/// Target file system: as requested, otherwise as before (exFAT stays exFAT), otherwise FAT – on Windows exFAT above 32
/// GB.
pub fn target_filesystem(wanted: Option<&str>, so_far: &str, overall: u64) -> Result<String, String> {
    target(wanted, so_far, cfg!(windows) && overall > FAT32_LIMIT_WINDOWS)
}

fn target(wanted: Option<&str>, so_far: &str, too_large_for_fat: bool) -> Result<String, String> {
    match wanted {
        Some("vfat") if too_large_for_fat => Err("Windows creates FAT32 only up to 32 GB; exFAT works for this medium".into()),
        Some(f) if FILESYSTEMS.contains(&f) => Ok(f.to_owned()),
        Some(f) => Err(format!("file system not supported: {f:?} (possible: vfat, exfat)")),
        None => Ok(if so_far == "exfat" || too_large_for_fat { "exfat" } else { "vfat" }.to_owned()),
    }
}

/// Format; returns the medium afterwards (new id, new name, new place).
/// `hard-disk`: the app explicitly asks that it may also be a hard disk.
pub fn format_drive(place: &str, filesystem: Option<&str>, name: Option<&str>, hard_disk: bool, extra: &[PathBuf]) -> Result<Drive, String> {
    let l = all(extra).into_iter().find(|l| l.place == place).ok_or_else(|| format!("not a removable medium: {place}"))?;
    if l.kind == Kind::HardDisk && !hard_disk {
        return Err(format!("“{}” is a hard disk; it is only formatted if the app explicitly asks for it (allowDisk)", l.name));
    }
    if !technical(&l) {
        return Err(format!("“{}” cannot be formatted here", l.name));
    }
    if l.filesystem == "folder" {
        return clear_folder(&l, extra);
    }
    let fs = target_filesystem(filesystem, &l.filesystem, l.overall)?;
    let label = volume_label(&fs, name.unwrap_or(&l.name));
    system::format_drive(&l, &fs, &label)
}

fn clear_folder(l: &Drive, extra: &[PathBuf]) -> Result<Drive, String> {
    for e in std::fs::read_dir(&l.place).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        let r = if p.is_dir() && !p.is_symlink() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
        r.map_err(|e| format!("{}: {e}", p.display()))?;
    }
    all(extra).into_iter().find(|x| x.place == l.place).ok_or_else(|| "folder disappeared".to_owned())
}

#[cfg(target_os = "linux")]
mod system {
    use super::*;
    use std::process::Command;
    use std::time::{Duration, Instant};

    /// D-Bus path of the block device at udisks (`/dev/sdb1` → `…/block_devices/sdb1`).
    pub fn object(device: &str) -> String {
        let real = std::fs::canonicalize(device).unwrap_or_else(|_| PathBuf::from(device));
        let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut s = String::from("/org/freedesktop/UDisks2/block_devices/");
        for b in name.bytes() {
            if b.is_ascii_alphanumeric() {
                s.push(b as char);
            } else {
                s.push_str(&format!("_{b:02x}"));
            }
        }
        s
    }

    fn call(object: &str, interface: &str, method: &str, args: &[&str]) -> Result<String, String> {
        let out = Command::new("busctl")
            .args(["call", "--system", "--json=short", "--timeout=600", "org.freedesktop.UDisks2", object])
            .arg(format!("org.freedesktop.UDisks2.{interface}"))
            .arg(method)
            .args(args)
            .output()
            .map_err(|e| format!("busctl not found: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(format!("{method}: {}", String::from_utf8_lossy(&out.stderr).trim()))
        }
    }

    pub fn format_drive(l: &Drive, fs: &str, label: &str) -> Result<Drive, String> {
        let o = object(&l.device);
        call(&o, "Filesystem", "Unmount", &["a{sv}", "0"])?;
        let result = if label.is_empty() {
            call(&o, "Block", "Format", &["sa{sv}", fs, "0"])
        } else {
            call(&o, "Block", "Format", &["sa{sv}", fs, "1", "label", "s", label])
        };
        // Mount again even after an error, so that the medium does not “disappear”.
        let mounted = call(&o, "Filesystem", "Mount", &["a{sv}", "0"]);
        result?;
        let reply = mounted?;
        let place = serde_json::from_str::<serde_json::Value>(&reply)
            .ok()
            .and_then(|v| v["data"][0].as_str().map(str::to_owned))
            .ok_or_else(|| format!("Mount: unexpected answer {reply}"))?;
        // udev needs a moment until name and UUID are in /dev/disk/….
        let start = Instant::now();
        loop {
            if let Some(n) = all(&[]).into_iter().find(|x| x.place == place)
                && (n.id.starts_with("uuid:") || start.elapsed() > Duration::from_secs(5))
            {
                return Ok(n);
            }
            if start.elapsed() > Duration::from_secs(10) {
                return Err(format!("formatted but not found again: {place}"));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

#[cfg(windows)]
use crate::format_windows as system;

#[cfg(not(any(target_os = "linux", windows)))]
mod system {
    use super::*;
    pub fn format_drive(_l: &Drive, _fs: &str, _label: &str) -> Result<Drive, String> {
        Err("Formatting is not supported on this system yet".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(volume_label("vfat", "Summer road trip"), "SUMMER ROAD");
        assert_eq!(volume_label("vfat", "Größte Hits"), "GROESSTE HI");
        assert_eq!(volume_label("vfat", "a/b.c"), "A_B_C");
        assert_eq!(volume_label("vfat", "Музыка"), "");
        assert_eq!(volume_label("exfat", "Summer road trip 2026"), "Summer road tri");
        assert_eq!(volume_label("exfat", "Музыка: Хиты"), "Музыка Хиты");
    }

    #[test]
    fn hard_disks_are_protected() {
        let mut l = Drive {
            id: "x".into(), name: "Backup".into(), place: "/x".into(), device: "/dev/sdz1".into(), kind: Kind::HardDisk,
            filesystem: "exfat".into(), overall: 1, free: 1, read_only: false,
        };
        assert!(!possible(&l));
        assert_eq!(l.json()["canFormat"], false);
        assert_eq!(l.json()["kind"], "disk");
        l.kind = Kind::Stick;
        assert_eq!(possible(&l), cfg!(any(target_os = "linux", windows)));
        l.read_only = true;
        assert!(!possible(&l));
    }

    #[test]
    fn choose_filesystem() {
        assert_eq!(target(None, "exfat", false).unwrap(), "exfat");
        assert_eq!(target(None, "ntfs", false).unwrap(), "vfat");
        assert_eq!(target(Some("exfat"), "vfat", false).unwrap(), "exfat");
        assert!(target(Some("ext4"), "vfat", false).is_err());
        // Windows, above 32 GB
        assert_eq!(target(None, "vfat", true).unwrap(), "exfat");
        assert!(target(Some("vfat"), "vfat", true).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn udisks_path() {
        assert_eq!(system::object("/dev/does-not-exist-sdz1"), "/org/freedesktop/UDisks2/block_devices/does_2dnot_2dexist_2dsdz1");
    }

    #[test]
    fn folder_is_cleared() {
        let o = std::env::temp_dir().join(format!("glacierpane-format-{}", std::process::id()));
        std::fs::create_dir_all(o.join("Stick/Album")).unwrap();
        std::fs::write(o.join("Stick/Album/song.mp3"), b"x").unwrap();
        std::fs::write(o.join("Stick/note.txt"), b"y").unwrap();
        let place = o.join("Stick").display().to_string();
        let n = format_drive(&place, None, Some("New"), false, &[o.join("Stick")]).unwrap();
        assert_eq!(n.place, place);
        assert_eq!(std::fs::read_dir(o.join("Stick")).unwrap().count(), 0);
        // What is not reported as a medium is never formatted.
        assert!(format_drive(&o.display().to_string(), None, None, true, &[o.join("Stick")]).is_err());
        let _ = std::fs::remove_dir_all(&o);
    }
}
