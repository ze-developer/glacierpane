//! Only one instance per app (`--single-instance`, D-056).
//!
//! The first instance listens on 127.0.0.1 (a free port) and puts the port and a secret into a file of the user. A
//! second one reads it, identifies itself with the secret and exits before a window appears; the first one then shows
//! its window (also from the tray) and opens the files the second one was started with (D-060). If the connection fails
//! (stale file, program crashed), the new instance becomes the first.

use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, DragDropEvent, Emitter, Manager, State};

/// Files the user opens with the app (`files.open`, D-060). `Some`: waiting until the page fetches them; `None`: the
/// page is listening, new ones go to it directly as `gp:opened`.
pub struct Opened(Mutex<Option<Vec<String>>>);

impl Opened {
    pub fn fresh(files: Vec<String>) -> Self {
        Self(Mutex::new(Some(files)))
    }
}

/// Waiting files; afterwards more arrive as events. After a reload of the page: none.
#[tauri::command]
pub fn gp_opened(g: State<'_, Opened>) -> Vec<String> {
    g.0.lock().expect("opened lock").take().unwrap_or_default()
}

fn open(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    if let Some(waiting) = app.state::<Opened>().0.lock().expect("opened lock").as_mut() {
        waiting.extend(files);
        return;
    }
    let _ = app.emit("gp:opened", files);
}

/// Dragging files onto the window (`--drop`, D-063): dropping opens them like “Open with”; while they are over the
/// window the page shows it (`gp:drag`). Folders and dragged text do not count.
pub fn drag(app: &AppHandle, event: &DragDropEvent) {
    let files = |file_paths: &[PathBuf]| -> Vec<String> { file_paths.iter().filter(|p| p.is_file()).filter_map(|p| p.to_str().map(str::to_owned)).collect() };
    let show = |on: bool| {
        let _ = app.emit("gp:drag", on);
    };
    match event {
        DragDropEvent::Enter { paths, .. } => show(!files(paths).is_empty()),
        DragDropEvent::Leave => show(false),
        DragDropEvent::Drop { paths, .. } => {
            show(false);
            open(app, files(paths));
        }
        _ => {}
    }
}

pub struct First {
    /// None: listening did not work – the app runs anyway, just without handover.
    listener: Option<TcpListener>,
    secret: String,
}

/// Folder only for this user: `$XDG_RUNTIME_DIR`, otherwise the temporary folder (Windows: per user).
fn file(id: &str) -> PathBuf {
    let folder = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(std::env::temp_dir);
    folder.join(format!("glacierpane-{id}.instance"))
}

/// Is the app already running? Then have it show its window (and open `files`) and return `None`; otherwise listen.
pub fn check(id: &str, files: &[String]) -> Option<First> {
    let path = file(id);
    if let Ok(content) = std::fs::read_to_string(&path)
        && let Some((port, secret)) = content.trim().split_once(' ')
        && let Ok(port) = port.parse::<u16>()
        && handed(port, secret, files)
    {
        return None;
    }
    let listener = match TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr().map(|a| (l, a.port()))) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[glacierpane-host] single instance: {e}");
            return Some(First { listener: None, secret: String::new() });
        }
    };
    let (listener, port) = listener;
    let secret = random();
    if let Err(e) = write(&path, &format!("{port} {secret}\n")) {
        eprintln!("[glacierpane-host] single instance: {}: {e}", path.display());
    }
    Some(First { listener: Some(listener), secret })
}

/// Contact the running instance; true if it confirms.
fn handed(port: u16, secret: &str, files: &[String]) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&address, Duration::from_millis(500)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    // One line: the secret, then (only with files) the paths as JSON. An older running version rejects the line with
    // files; then this instance opens them itself.
    let row = if files.is_empty() { secret.to_owned() } else { format!("{secret} {}", serde_json::json!(files)) };
    if writeln!(s, "{row}").is_err() {
        return false;
    }
    let mut reply = String::new();
    BufReader::new(s).read_line(&mut reply).is_ok() && reply.trim() == "ok"
}

/// Wait for further starts and show the window each time.
pub fn listen(first: First, app: AppHandle) {
    let Some(listener) = first.listener else { return };
    std::thread::spawn(move || {
        for connection in listener.incoming() {
            let Ok(mut s) = connection else { continue };
            let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
            let mut row = String::new();
            let Ok(copy) = s.try_clone() else { continue };
            if BufReader::new(copy).read_line(&mut row).is_err() {
                continue;
            }
            let (secret, files) = row.trim().split_once(' ').unwrap_or((row.trim(), "[]"));
            if !first.secret.is_empty() && secret == first.secret {
                let _ = writeln!(s, "ok");
                crate::tray::show_window(&app);
                open(&app, serde_json::from_str(files).unwrap_or_default());
            }
        }
    });
}

#[cfg(unix)]
fn write(path: &std::path::Path, content: &str) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::fs::PermissionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    // Also for an existing file: only the user may read the secret.
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    f.write_all(content.as_bytes())
}

#[cfg(not(unix))]
fn write(path: &std::path::Path, content: &str) -> std::io::Result<()> {
    std::fs::write(path, content)
}

/// 128 bits from the random keys of the standard library (without a dependency of our own).
fn random() -> String {
    use std::hash::{BuildHasher, Hasher};
    (0..2)
        .map(|_| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
            h.write_u32(std::process::id());
            format!("{:016x}", h.finish())
        })
        .collect()
}
