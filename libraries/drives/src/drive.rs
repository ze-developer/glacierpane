#![cfg_attr(not(target_os = "linux"), allow(dead_code))]
//! Find removable media. Linux: `/proc/self/mountinfo` and `/sys` (USB or “removable”), names from
//! `/dev/disk/by-label`, id from `/dev/disk/by-uuid`.
//! Windows: removable disks and hard disks on USB, never the system drive.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

/// What kind of medium it is. Hard disks often hold backups; they are only formatted if the app explicitly asks for it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Stick,
    Card,
    HardDisk,
    /// Extra folder for trying things out.
    Folder,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Stick => "stick",
            Kind::Card => "card",
            Kind::HardDisk => "disk",
            Kind::Folder => "folder",
        }
    }
}

/// Kind of a disk on USB. `removable`: it reports itself as a removable disk – sticks and card readers do, hard disks
/// and SSDs do not.
/// The few sticks that do not count as a hard disk: better once too careful.
pub fn kind_at_usb(removable: bool, rotated: bool, model: &str) -> Kind {
    let m = model.to_ascii_lowercase();
    if !removable || rotated {
        Kind::HardDisk
    } else if ["card", "reader", "sd/mmc", "sdhc", "sdxc", "microsd", "micro sd", "compact flash", "compactflash"].iter().any(|w| m.contains(w)) {
        Kind::Card
    } else {
        Kind::Stick
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Drive {
    /// Stable id of the medium (UUID of the file system), the same even after plugging in again.
    pub id: String,
    pub name: String,
    /// Where it is mounted (folder or “E:\”).
    pub place: String,
    pub device: String,
    pub kind: Kind,
    pub filesystem: String,
    pub overall: u64,
    pub free: u64,
    pub read_only: bool,
}

impl Drive {
    pub fn json(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "path": self.place, "device": self.device, "kind": self.kind.name(),
            "filesystem": self.filesystem, "total": self.overall, "free": self.free,
            "readOnly": self.read_only, "canFormat": crate::format_drive::possible(self),
        })
    }
}

/// All removable media, plus `extra`: folders that are treated like a medium (for trying things out without a stick).
pub fn all(extra: &[PathBuf]) -> Vec<Drive> {
    let mut l = system::removable_media();
    for z in extra {
        if z.is_dir() {
            let (overall, free) = space(z).unwrap_or((0, 0));
            let name = z.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| z.display().to_string());
            l.push(Drive {
                id: format!("folder:{}", z.display()),
                name,
                place: z.display().to_string(),
                device: String::new(),
                kind: Kind::Folder,
                filesystem: "folder".into(),
                overall,
                free,
                read_only: false,
            });
        }
    }
    l
}

/// (Total size, free for the user) in bytes.
#[cfg(unix)]
pub fn space(p: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(p.as_os_str().as_bytes()).ok()?;
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return None;
    }
    let f = s.f_frsize as u64;
    Some((s.f_blocks as u64 * f, s.f_bavail as u64 * f))
}

#[cfg(windows)]
pub fn space(p: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let w: Vec<u16> = p.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let (mut free, mut overall, mut all_free) = (0u64, 0u64, 0u64);
    let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut free, &mut overall, &mut all_free) };
    (ok != 0).then_some((overall, free))
}

/// Convert `\040` etc. in mountinfo back.
pub fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 3 < b.len() && b[i + 1..i + 4].iter().all(|c| (b'0'..=b'7').contains(c)) {
            out.push((b[i + 1] - b'0') * 64 + (b[i + 2] - b'0') * 8 + (b[i + 3] - b'0'));
            i += 4;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// udev writes special characters in `/dev/disk/by-label` as `\xHH` (“MY\x20STICK”).
pub fn decode_udev(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 3 < b.len() && b[i + 1] == b'x'
            && let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 2..i + 4]).unwrap_or("zz"), 16)
        {
            out.push(v);
            i += 4;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// An entry from mountinfo: (device number, place, options, file system, source).
#[derive(Debug, PartialEq)]
pub struct Embedding {
    pub number: String,
    pub place: String,
    pub options: String,
    pub filesystem: String,
    pub source: String,
}

pub fn read_mountinfo(text: &str) -> Vec<Embedding> {
    text.lines()
        .filter_map(|z| {
            let (front, back) = z.split_once(" - ")?;
            let v: Vec<&str> = front.split(' ').collect();
            let h: Vec<&str> = back.split(' ').collect();
            Some(Embedding {
                number: v.get(2)?.to_string(),
                place: decode(v.get(4)?),
                options: v.get(5)?.to_string(),
                filesystem: h.first()?.to_string(),
                source: decode(h.get(1)?),
            })
        })
        .collect()
}

#[cfg(target_os = "linux")]
mod system {
    use super::*;
    use std::collections::HashMap;

    /// Device (/dev/sdb1) → name of the link in `folder` (UUID or label).
    fn links(folder: &str) -> HashMap<PathBuf, String> {
        let mut m = HashMap::new();
        for e in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            if let Ok(target) = std::fs::canonicalize(e.path()) {
                m.insert(target, decode_udev(&e.file_name().to_string_lossy()));
            }
        }
        m
    }

    /// Is the device connected via USB, is it a removable disk or a memory card?
    /// `None`: built in.
    fn kind(number: &str) -> Option<Kind> {
        let sys = std::fs::canonicalize(format!("/sys/dev/block/{number}")).ok()?;
        // A partition is in the folder of its disk; only the disk has `removable`.
        let disk = if sys.join("removable").exists() { sys.clone() } else { sys.parent()?.to_path_buf() };
        let read = |p: &str| std::fs::read_to_string(disk.join(p)).map(|t| t.trim().to_owned()).unwrap_or_default();
        let s = sys.to_string_lossy();
        if s.contains("/mmc") {
            // “MMC” is built-in storage (eMMC in tablets and small computers).
            return (read("device/type") != "MMC").then_some(Kind::Card);
        }
        let removable = read("removable") == "1";
        (s.contains("/usb") || removable).then(|| kind_at_usb(removable, read("queue/rotational") == "1", &read("device/model")))
    }

    pub fn removable_media() -> Vec<Drive> {
        let Ok(text) = std::fs::read_to_string("/proc/self/mountinfo") else { return vec![] };
        let uuids = links("/dev/disk/by-uuid");
        let names = links("/dev/disk/by-label");
        let mut out: Vec<Drive> = Vec::new();
        for e in read_mountinfo(&text) {
            if !e.source.starts_with("/dev/") || e.place == "/" || e.place.starts_with("/boot") || e.place.starts_with("/efi") {
                continue;
            }
            let Some(kind) = kind(&e.number) else { continue };
            if out.iter().any(|l| l.device == e.source) {
                continue; // the same device mounted twice: show it once
            }
            let device = std::fs::canonicalize(&e.source).unwrap_or_else(|_| PathBuf::from(&e.source));
            let (overall, free) = space(Path::new(&e.place)).unwrap_or((0, 0));
            let place_name = Path::new(&e.place).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            out.push(Drive {
                id: uuids.get(&device).map(|u| format!("uuid:{u}")).unwrap_or_else(|| format!("device:{}", e.source)),
                name: names.get(&device).cloned().filter(|n| !n.is_empty()).unwrap_or(place_name),
                place: e.place.clone(),
                device: e.source.clone(),
                kind,
                filesystem: e.filesystem.clone(),
                overall,
                free,
                read_only: e.options.split(',').any(|o| o == "ro"),
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }
}

#[cfg(windows)]
mod system {
    use super::*;
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BusTypeSd, BusTypeUsb, CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW, OPEN_EXISTING,
        STORAGE_BUS_TYPE,
    };
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::{
        IOCTL_STORAGE_QUERY_PROPERTY, PropertyStandardQuery, STORAGE_DEVICE_DESCRIPTOR, STORAGE_PROPERTY_QUERY, StorageDeviceProperty,
    };

    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    /// What is behind this drive (“E:”)? `None`: built in, system, network, DVD …
    pub fn kind(drive: &str) -> Option<Kind> {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        if drive.eq_ignore_ascii_case(&system) {
            return None; // not even if Windows itself runs from USB
        }
        let kind = unsafe { GetDriveTypeW(wide(&format!("{drive}\\")).as_ptr()) };
        if kind != DRIVE_REMOVABLE && kind != DRIVE_FIXED {
            return None;
        }
        match (kind, connection(drive)) {
            (_, Some((bus, _))) if bus == BusTypeSd => Some(Kind::Card),
            (DRIVE_REMOVABLE, a) => Some(kind_at_usb(true, false, &a.map(|(_, model)| model).unwrap_or_default())),
            (_, Some((bus, model))) if bus == BusTypeUsb => Some(kind_at_usb(false, false, &model)),
            _ => None,
        }
    }

    /// Connection and model of the disk; the query needs no special rights.
    fn connection(drive: &str) -> Option<(STORAGE_BUS_TYPE, String)> {
        // As u64 so that the start is aligned for STORAGE_DEVICE_DESCRIPTOR.
        let mut buffer = [0u64; 128];
        let size = size_of_val(&buffer);
        let mut n = 0u32;
        // SAFETY: buffer and request live until after the call, their sizes are right.
        let ok = unsafe {
            let h = CreateFileW(wide(&format!("\\\\.\\{drive}")).as_ptr(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
            if h == INVALID_HANDLE_VALUE {
                return None;
            }
            let question = STORAGE_PROPERTY_QUERY { PropertyId: StorageDeviceProperty, QueryType: PropertyStandardQuery, AdditionalParameters: [0] };
            let ok = DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, (&raw const question).cast::<c_void>(), size_of::<STORAGE_PROPERTY_QUERY>() as u32,
                buffer.as_mut_ptr().cast::<c_void>(), size as u32, &mut n, std::ptr::null_mut());
            CloseHandle(h);
            ok
        };
        if ok == 0 || (n as usize) < size_of::<STORAGE_DEVICE_DESCRIPTOR>() {
            return None;
        }
        // SAFETY: Windows has written at least one whole structure, the buffer is aligned.
        let d = unsafe { &*buffer.as_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>() };
        let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), (n as usize).min(size)) };
        // Vendor and model are null-terminated texts behind the structure; 0 = not given.
        let text = |o: u32| match bytes.get(o as usize..) {
            Some(b) if o != 0 => String::from_utf8_lossy(&b[..b.iter().position(|c| *c == 0).unwrap_or(b.len())]).trim().to_owned(),
            _ => String::new(),
        };
        Some((d.BusType, format!("{} {}", text(d.VendorIdOffset), text(d.ProductIdOffset))))
    }

    pub fn removable_media() -> Vec<Drive> {
        let mask = unsafe { GetLogicalDrives() };
        let mut out = Vec::new();
        for i in 0..26u32 {
            if mask & (1 << i) == 0 {
                continue;
            }
            let root = format!("{}:\\", (b'A' + i as u8) as char);
            let Some(kind) = kind(&root[..2]) else { continue };
            let w = wide(&root);
            let mut name = [0u16; 261];
            let mut fs = [0u16; 261];
            let (mut serial, mut length, mut traits) = (0u32, 0u32, 0u32);
            let ok = unsafe {
                GetVolumeInformationW(w.as_ptr(), name.as_mut_ptr(), name.len() as u32, &mut serial, &mut length, &mut traits, fs.as_mut_ptr(), fs.len() as u32)
            };
            if ok == 0 {
                continue; // reader without a card
            }
            let text = |b: &[u16]| String::from_utf16_lossy(&b[..b.iter().position(|c| *c == 0).unwrap_or(b.len())]);
            let (overall, free) = space(Path::new(&root)).unwrap_or((0, 0));
            let label = text(&name);
            out.push(Drive {
                id: format!("serial:{serial:08X}"),
                name: if label.is_empty() { format!("Removable disk ({})", &root[..2]) } else { label },
                place: root.clone(),
                device: root[..2].to_owned(),
                kind,
                // Names as on Linux, so that apps need not distinguish.
                filesystem: match text(&fs).to_ascii_lowercase().as_str() {
                    "fat" | "fat32" => "vfat".into(),
                    s => s.to_owned(),
                },
                overall,
                free,
                read_only: traits & 0x0008_0000 != 0, // FILE_READ_ONLY_VOLUME
            });
        }
        out
    }
}

#[cfg(windows)]
pub use system::kind as kind_of;

#[cfg(not(any(target_os = "linux", windows)))]
mod system {
    use super::*;
    pub fn removable_media() -> Vec<Drive> {
        vec![]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mountinfo() {
        let t = "36 35 98:0 / /mnt1 rw,noatime master:1 - ext3 /dev/root rw,errors=continue\n\
                 512 30 8:17 / /run/media/me/MY\\040STICK rw,nosuid,nodev,relatime shared:298 - vfat /dev/sdb1 rw,fmask=0022\n";
        let e = read_mountinfo(t);
        assert_eq!(e.len(), 2);
        assert_eq!(e[1], Embedding {
            number: "8:17".into(),
            place: "/run/media/me/MY STICK".into(),
            options: "rw,nosuid,nodev,relatime".into(),
            filesystem: "vfat".into(),
            source: "/dev/sdb1".into(),
        });
    }

    #[test]
    fn kinds() {
        assert_eq!(kind_at_usb(true, false, "Ultra Fit"), Kind::Stick);
        assert_eq!(kind_at_usb(true, false, "STORAGE DEVICE SD/MMC"), Kind::Card);
        assert_eq!(kind_at_usb(true, false, "Generic Card Reader"), Kind::Card);
        assert_eq!(kind_at_usb(false, true, "Elements 25A2"), Kind::HardDisk);
        assert_eq!(kind_at_usb(false, false, "Portable SSD T7"), Kind::HardDisk);
        // Reports itself as removable but has spinning platters: protect it anyway.
        assert_eq!(kind_at_usb(true, true, "Ultra Fit"), Kind::HardDisk);
    }

    #[test]
    fn udev_names() {
        assert_eq!(decode_udev("MY\\x20STICK"), "MY STICK");
        assert_eq!(decode_udev("A\\x"), "A\\x");
    }

    #[test]
    fn extra_folders_as_medium() {
        let o = std::env::temp_dir().join(format!("glacierpane-drives-{}", std::process::id()));
        std::fs::create_dir_all(o.join("Stick")).unwrap();
        let l = all(&[o.join("Stick"), o.join("does-not-exist")]);
        let z: Vec<_> = l.iter().filter(|x| x.filesystem == "folder").collect();
        assert_eq!(z.len(), 1);
        assert_eq!(z[0].name, "Stick");
        assert!(z[0].overall > 0 && z[0].free <= z[0].overall);
        let _ = std::fs::remove_dir_all(&o);
    }
}
