//! Formatting on Windows with `FormatEx` from `fmifs.dll` – the function behind the dialog of the Explorer and
//! `format.com`. It is not documented but unchanged since Windows NT; call and messages as in Rufus (src/format.c).
//!
//! Whether it works without administrator rights depends on the Windows version and policies. So first without; if
//! Windows reports “access denied”, the program starts once more with a prompt (UAC) and formats there.
//!
//! Safety: only a drive letter is formatted that at this moment is a medium of the same kind with the expected serial
//! number – checked immediately before, also in the process with administrator rights. If the stick was swapped in the
//! meantime, nothing happens.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_CANCELLED, GENERIC_READ, GENERIC_WRITE, GetLastError, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, GetVolumeNameForVolumeMountPointW, OPEN_EXISTING};
use windows_sys::Win32::System::Diagnostics::Debug::{SEM_FAILCRITICALERRORS, SetErrorMode};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::FSCTL_DISMOUNT_VOLUME;
use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};
use windows_sys::Win32::System::Threading::{GetExitCodeProcess, INFINITE, WaitForSingleObject};
use windows_sys::Win32::UI::Shell::{SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_HIDE};

use crate::drive::{Kind, Drive, all, kind_of};

/// First argument of the process with administrator rights; then letter, id, kind, file system, name.
const RAISED: &str = "--format-elevated";

static RUNNING: AtomicBool = AtomicBool::new(false);

pub fn running() -> bool {
    RUNNING.load(Ordering::SeqCst)
}

/// What went wrong; the number is also the exit code of the process with administrator rights.
#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u32)]
enum Error {
    Unknown = 1,
    NoRights = 2,
    Readonly = 3,
    InUse = 4,
    Size = 5,
    NotReady = 6,
    OtherMedium = 7,
    Name = 8,
    NoQuickFormat = 9,
    Cancelled = 10,
    NoFmifs = 11,
}

impl Error {
    fn out(code: u32) -> Error {
        use Error::*;
        [NoRights, Readonly, InUse, Size, NotReady, OtherMedium, Name, NoQuickFormat, Cancelled, NoFmifs]
            .into_iter()
            .find(|f| *f as u32 == code)
            .unwrap_or(Unknown)
    }

    fn text(self) -> &'static str {
        match self {
            Error::Unknown => "Windows could not format the medium",
            Error::NoRights => "Windows does not allow formatting (missing rights)",
            Error::Readonly => "the medium is write-protected",
            Error::InUse => "another program is using the medium – please close it and try again",
            Error::Size => "the file system does not fit the size of the medium",
            Error::NotReady => "the medium is not ready",
            Error::OtherMedium => "the medium was swapped in the meantime; nothing was formatted",
            Error::Name => "Windows rejects the name of the medium",
            Error::NoQuickFormat => "the medium cannot be quick-formatted",
            Error::Cancelled => "cancelled – nothing was formatted",
            Error::NoFmifs => "the format function of Windows is missing (fmifs.dll)",
        }
    }
}

/// At the start of the program: no Windows message boxes “There is no disk in the drive”. If this is the process with
/// administrator rights, it formats and returns the exit code.
pub fn start() -> Option<i32> {
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS) };
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.first().map(String::as_str) != Some(RAISED) {
        return None;
    }
    let [_, drive, id, kind, fs, name] = a.as_slice() else { return Some(Error::Unknown as i32) };
    // Believe nothing that comes as an argument: check everything once more.
    if !crate::format_drive::FILESYSTEMS.contains(&fs.as_str()) || crate::format_drive::volume_label(fs, name) != *name {
        return Some(Error::Name as i32);
    }
    let Some(kind) = [Kind::Stick, Kind::Card, Kind::HardDisk].into_iter().find(|x| x.name() == kind) else {
        return Some(Error::OtherMedium as i32);
    };
    Some(here(drive, id, kind, fs, name).map_or_else(|f| f as i32, |()| 0))
}

/// Format; returns the medium afterwards.
pub fn format_drive(l: &Drive, fs: &str, label: &str) -> Result<Drive, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("a medium is already being formatted".into());
    }
    let result = match here(&l.device, &l.id, l.kind, fs, label) {
        Err(Error::NoRights) => raised(&l.device, &l.id, l.kind, fs, label),
        e => e,
    };
    // Windows needs a moment until it has mounted the new file system.
    let start = Instant::now();
    let fresh = result.map_err(|f| f.text().to_owned()).and_then(|()| {
        loop {
            // A new file system has a new serial number. Apps remember media by it; so wait briefly in case Windows
            // still reports the old one.
            if let Some(n) = all(&[]).into_iter().find(|x| x.place == l.place && x.filesystem == fs)
                && (n.id != l.id || start.elapsed() > Duration::from_secs(5))
            {
                return Ok(n);
            }
            if start.elapsed() > Duration::from_secs(20) {
                return Err(format!("formatted but not found again: {}", l.place));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
    RUNNING.store(false, Ordering::SeqCst);
    fresh
}

/// Format in this process, with the rights it has.
fn here(drive: &str, id: &str, kind: Kind, fs: &str, label: &str) -> Result<(), Error> {
    let place = format!("{drive}\\");
    let mut last = Error::InUse;
    let mut overall = 0;
    for attempt in 0..6 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(700));
        }
        // Before every attempt: still the same medium?
        match all(&[]).into_iter().find(|l| l.place == place) {
            Some(l) if l.id == id && l.kind == kind => overall = l.overall,
            // After half an attempt the old file system is gone and the medium is missing in the list. Then continue,
            // otherwise it would be left unusable.
            None if attempt > 0 && kind_of(drive) == Some(kind) => {}
            _ => return Err(Error::OtherMedium),
        }
        last = match format_ex(&place, kind, filesystem_windows(fs, overall), label) {
            Ok(()) => return Ok(()),
            Err(f) => f,
        };
        match last {
            // An open Explorer window or a virus scanner holds on to the medium: unmount – the user has already
            // confirmed the deletion.
            Error::InUse => unmount(drive),
            Error::NotReady | Error::Unknown => {}
            f => return Err(f),
        }
    }
    Err(last)
}

/// Name at Windows; below 512 MB FAT32 would be too large for the medium.
fn filesystem_windows(fs: &str, overall: u64) -> &'static str {
    match fs {
        "exfat" => "exFAT",
        _ if overall < 512 << 20 => "FAT",
        _ => "FAT32",
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

// --- fmifs.dll --------------------------------------------------------------------

type Callback = unsafe extern "system" fn(command: u32, action: u32, data: *mut c_void) -> u8;
type FormatEx = unsafe extern "system" fn(
    drive: *const u16, medium: u32, filesystem: *const u16, name: *const u16, fast: i32, cluster: u32, callback: Callback,
);
/// MEDIA_TYPE `RemovableMedia` and `FixedMedia`.
const REMOVABLEMEDIUM: u32 = 11;
const FIXED_MEDIUM: u32 = 12;

/// Result of the running call: `FormatEx` returns nothing, everything comes via the callback. Only one runs at a time
/// (`RUNNING`). 0 = nothing yet, `DONE`, otherwise a `Error`.
static RESULT: AtomicU32 = AtomicU32::new(0);
const DONE: u32 = u32::MAX;

unsafe extern "system" fn callback(command: u32, _action: u32, data: *mut c_void) -> u8 {
    let error = match command {
        // Progress, text output, intermediate messages
        0x00 | 0x01 | 0x0E | 0x0F | 0x19 => return 1,
        0x0B => {
            // Done; `data` points to a BOOLEAN: did it work?
            let good = !data.is_null() && unsafe { *data.cast::<u8>() } != 0;
            let value = if good { DONE } else { Error::Unknown as u32 };
            // A more precise error from before stays.
            let _ = RESULT.compare_exchange(0, value, Ordering::SeqCst, Ordering::SeqCst);
            return u8::from(good);
        }
        0x06 => Error::NoRights,
        0x07 | 0x20 => Error::Readonly,
        0x08 => Error::InUse,
        0x09 => Error::NoQuickFormat,
        0x0C => Error::Name,
        0x03 | 0x10..=0x13 | 0x25 => Error::Size,
        0x14 | 0x18 => Error::NotReady,
        // Do not count unknown messages as errors: what “done” says is decisive.
        _ => return 1,
    };
    let _ = RESULT.compare_exchange(0, error as u32, Ordering::SeqCst, Ordering::SeqCst);
    0
}

fn format_ex(place: &str, kind: Kind, fs: &str, label: &str) -> Result<(), Error> {
    // SAFETY: library from System32; the signature is that of `FormatEx` (see Rufus, src/format.h).
    let format_ex: FormatEx = unsafe {
        let dll = LoadLibraryExW(wide("fmifs.dll").as_ptr(), std::ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
        if dll.is_null() {
            return Err(Error::NoFmifs);
        }
        let f = GetProcAddress(dll, c"FormatEx".as_ptr().cast()).ok_or(Error::NoFmifs)?;
        std::mem::transmute::<unsafe extern "system" fn() -> isize, FormatEx>(f)
    };
    // Like Rufus: name of the volume without “\” at the end (\\?\Volume{…}); otherwise the drive letter.
    let mut volume = [0u16; 64];
    let found = unsafe { GetVolumeNameForVolumeMountPointW(wide(place).as_ptr(), volume.as_mut_ptr(), volume.len() as u32) } != 0;
    let target = if found {
        let n = volume.iter().position(|c| *c == 0).unwrap_or(0);
        String::from_utf16_lossy(&volume[..n]).trim_end_matches('\\').to_owned()
    } else {
        place.to_owned()
    };
    RESULT.store(0, Ordering::SeqCst);
    let medium = if kind == Kind::HardDisk { FIXED_MEDIUM } else { REMOVABLEMEDIUM };
    let (target, fs, label) = (wide(&target), wide(fs), wide(label));
    // SAFETY: all texts are null-terminated and live until after the call; the callback is a free function.
    unsafe { format_ex(target.as_ptr(), medium, fs.as_ptr(), label.as_ptr(), 1, 0, callback) };
    match RESULT.load(Ordering::SeqCst) {
        DONE => Ok(()),
        0 => Err(Error::Unknown),
        c => Err(Error::out(c)),
    }
}

/// Invalidate all open handles to the medium. If it does not work, the next attempt reports it.
fn unmount(drive: &str) {
    unsafe {
        let h = CreateFileW(wide(&format!("\\\\.\\{drive}")).as_ptr(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
        if h == INVALID_HANDLE_VALUE {
            return;
        }
        let mut n = 0;
        DeviceIoControl(h, FSCTL_DISMOUNT_VOLUME, std::ptr::null(), 0, std::ptr::null_mut(), 0, &mut n, std::ptr::null_mut());
        CloseHandle(h);
    }
}

/// The same program with administrator rights; Windows asks the user.
fn raised(drive: &str, id: &str, kind: Kind, fs: &str, label: &str) -> Result<(), Error> {
    let me = std::env::current_exe().map_err(|_| Error::Unknown)?;
    let file = wide(&me.to_string_lossy());
    // `volume_label` allows neither “"” nor “\”; so the quotation marks are enough.
    let args = wide(&format!("{RAISED} {drive} {id} {} {fs} \"{label}\"", kind.name()));
    let verb = wide("runas");
    // SAFETY: zero is valid for all other fields; the texts live until after the call.
    unsafe {
        let mut i: SHELLEXECUTEINFOW = std::mem::zeroed();
        i.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        i.fMask = SEE_MASK_NOCLOSEPROCESS;
        // Without a window in the foreground the prompt would only blink in the taskbar.
        i.hwnd = GetForegroundWindow();
        i.lpVerb = verb.as_ptr();
        i.lpFile = file.as_ptr();
        i.lpParameters = args.as_ptr();
        i.nShow = SW_HIDE;
        if ShellExecuteExW(&mut i) == 0 {
            return Err(if GetLastError() == ERROR_CANCELLED { Error::Cancelled } else { Error::NoRights });
        }
        if i.hProcess.is_null() {
            return Err(Error::Unknown);
        }
        WaitForSingleObject(i.hProcess, INFINITE);
        let mut code = Error::Unknown as u32;
        GetExitCodeProcess(i.hProcess, &mut code);
        CloseHandle(i.hProcess);
        if code == 0 { Ok(()) } else { Err(Error::out(code)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_survive_the_exit_code() {
        for c in 2..=11 {
            assert_eq!(Error::out(c) as u32, c);
        }
        assert_eq!(Error::out(99), Error::Unknown);
    }

    #[test]
    fn small_media_get_fat() {
        assert_eq!(filesystem_windows("vfat", 128 << 20), "FAT");
        assert_eq!(filesystem_windows("vfat", 16 << 30), "FAT32");
        assert_eq!(filesystem_windows("exfat", 128 << 20), "exFAT");
    }
}
