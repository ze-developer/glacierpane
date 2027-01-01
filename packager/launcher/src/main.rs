//! Launcher of a shipped app on Windows.
//!
//! Node and Python are console programs: started directly, they would open a black window. This program has no console,
//! starts the app invisibly and shows a message if it ends with an error – otherwise the user would see nothing at all.
//!
//! What is started is in `glacierpane\start.txt`: one path per line, relative to this program; the first one is the
//! program, the rest are arguments. Lines starting with “-” are switches and stay as they are.
//! The packager compiles it and puts both into the bundle (packager/src/bundle.rs).
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};

fn main() {
    let me = std::env::current_exe().unwrap_or_default();
    let name = me.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    match start(me.parent().unwrap_or(Path::new("."))) {
        Ok((0, _)) => {}
        Ok((code, error)) => {
            report(&name, &format!("The program ended with an error (code {code}).\n\n{error}"));
            std::process::exit(code);
        }
        Err(e) => {
            report(&name, &format!("The program could not be started.\n\n{e}"));
            std::process::exit(1);
        }
    }
}

/// Starts the app and waits. Result: exit code and the end of the error output.
fn start(folder: &Path) -> Result<(i32, String), String> {
    let file = folder.join("glacierpane").join("start.txt");
    let text = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    let mut parts = text.lines().filter(|z| !z.is_empty()).map(|z| if z.starts_with('-') { z.into() } else { folder.join(z) });
    let program = parts.next().ok_or("start.txt is empty")?;
    let mut command = Command::new(&program);
    command.args(parts).args(std::env::args_os().skip(1)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut kind = command.spawn().map_err(|e| format!("{}: {e}", program.display()))?;
    // Keep only the end: an app can run for hours and report a lot.
    const END: usize = 2000;
    let mut end: Vec<u8> = Vec::new();
    let mut buffer = [0u8; 4096];
    let mut output = kind.stderr.take().expect("stderr is piped");
    while let Ok(n) = output.read(&mut buffer) {
        if n == 0 {
            break;
        }
        end.extend_from_slice(&buffer[..n]);
        let too_many = end.len().saturating_sub(END);
        end.drain(..too_many);
    }
    let code = kind.wait().map_err(|e| e.to_string())?.code().unwrap_or(1);
    Ok((code, String::from_utf8_lossy(&end).trim().to_owned()))
}

#[cfg(windows)]
fn report(title: &str, text: &str) {
    #[link(name = "user32")]
    unsafe extern "system" {
        fn MessageBoxW(window: *mut std::ffi::c_void, text: *const u16, title: *const u16, kind: u32) -> i32;
    }
    const MB_ICONERROR: u32 = 0x10;
    let wide = |s: &str| s.replace('\0', " ").encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (text, title) = (wide(text), wide(title));
    // SAFETY: both pointers point to null-terminated UTF-16 strings that live until after the call.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_ICONERROR) };
}

#[cfg(not(windows))]
fn report(title: &str, text: &str) {
    eprintln!("{title}: {text}");
}
