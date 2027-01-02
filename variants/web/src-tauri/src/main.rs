//! Glacierpane host – native part.
//!
//! The app starts this binary as a child process. The protocol runs as JSON Lines over stdin (app → host) and stdout
//! (host → app); stderr is for logs. This part does not validate messages – the interface does that (`src/runtime.ts`).
//! It only passes lines on, buffers them until the interface is ready, and quits the host when the app closes stdin.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser;
mod single;
mod tray;

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::Mutex;

use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State};
use glacierpane_buffer::snapshot::{Fetcher, View};

#[derive(Default)]
struct Bridge {
    ready: bool,
    queue: Vec<String>,
}

/// The interface is ready: fetch the buffered lines, from now on send directly.
#[tauri::command]
fn gp_ready(bridge: State<'_, Mutex<Bridge>>) -> Vec<String> {
    let mut b = bridge.lock().expect("bridge lock");
    b.ready = true;
    std::mem::take(&mut b.queue)
}

/// Send one protocol line to the app.
#[tauri::command]
fn gp_send(line: String) -> Result<(), String> {
    if line.contains('\n') {
        return Err("A line must not contain a line break".into());
    }
    let mut out = std::io::stdout().lock();
    writeln!(out, "{line}")
        .and_then(|()| out.flush())
        .map_err(|e| e.to_string())
}

/// Opened buffers (D-020): exactly one reader per name, no matter how many components show it.
#[derive(Default)]
struct SharedBuffer {
    opened: HashMap<String, Fetcher>,
}

/// Fetch a snapshot of a buffer (layout: `libraries/buffer/src/snapshot.rs`): only the visible range `x0..x1` (missing
/// = edge of the data), condensed to `columns`; `halted` shows the state at the moment of pausing.
/// Arrives in the interface as an ArrayBuffer, without JSON. Errors: `"<code>\t<text>"`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn gp_buffer(
    buffer: State<'_, Mutex<SharedBuffer>>,
    name: String,
    status: u64,
    last: u64,
    x0: Option<f64>,
    x1: Option<f64>,
    columns: u32,
    halted: bool,
) -> Result<Response, String> {
    let view = View { x0: x0.filter(|v| v.is_finite()), x1: x1.filter(|v| v.is_finite()), columns: columns as usize };
    let mut p = buffer.lock().expect("buffer lock");
    if !p.opened.contains_key(&name) {
        let a = Fetcher::open(&name).map_err(|e| format!("{}\t{e}", e.code()))?;
        p.opened.insert(name.clone(), a);
    }
    let mut out = Vec::new();
    let a = p.opened.get_mut(&name).expect("just inserted");
    a.fetch(status, last as usize, view, halted, &mut out).map_err(|e| format!("{}\t{e}", e.code()))?;
    Ok(Response::new(out))
}

/// Close a buffer (no component shows it any more).
#[tauri::command]
fn gp_close_buffer(buffer: State<'_, Mutex<SharedBuffer>>, name: String) {
    buffer.lock().expect("buffer lock").opened.remove(&name);
}

/// Read an image file (`FilePath` in the protocol, e.g. the album cover of a `GroupedList`). Images only: the interface
/// should not be able to read arbitrary files.
#[tauri::command]
fn gp_file(path: String) -> Result<Response, String> {
    const IMAGES: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];
    let p = std::path::Path::new(&path);
    let extension = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !p.is_absolute() || !IMAGES.contains(&extension.as_str()) {
        return Err(format!("not an image: {path}"));
    }
    std::fs::read(p).map(Response::new).map_err(|e| format!("{path}: {e}"))
}

/// Data block of the app (D-032) for `Image`: images only, recognized by the start of the content.
#[tauri::command]
fn gp_blob(name: String) -> Result<Response, String> {
    let path = glacierpane_buffer::data_block_path(&name).map_err(|e| e.to_string())?;
    let b = std::fs::read(&path).map_err(|e| format!("Data block {name}: {e}"))?;
    let image = b.starts_with(b"\x89PNG") || b.starts_with(b"\xff\xd8\xff") || b.starts_with(b"GIF8") || b.starts_with(b"BM") || (b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP"));
    if image { Ok(Response::new(b)) } else { Err(format!("Data block {name} is not an image")) }
}

/// The system's clipboard (`clipboard.write`, D-054). The object stays alive: on Linux (X11) this program serves the
/// content itself as long as nobody else copies.
fn store() -> &'static Mutex<Option<arboard::Clipboard>> {
    static STORE: std::sync::OnceLock<Mutex<Option<arboard::Clipboard>>> = std::sync::OnceLock::new();
    STORE.get_or_init(|| Mutex::new(None))
}

fn store_with<T>(f: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>) -> Result<T, String> {
    let mut g = store().lock().map_err(|_| "failed: clipboard is locked".to_string())?;
    if g.is_none() {
        *g = Some(arboard::Clipboard::new().map_err(|e| format!("failed: {e}"))?);
    }
    f(g.as_mut().unwrap()).map_err(|e| format!("failed: {e}"))
}

/// Text into the clipboard. `secret`: not into the history (Windows, KDE and others), not into the cloud.
/// `clear_after`: clear after this many seconds if the same text is still in it.
#[tauri::command]
fn gp_clipboard(text: String, secret: bool, clear_after: Option<u64>) -> Result<(), String> {
    store_with(|c| {
        let mut s = c.set();
        if secret {
            #[cfg(target_os = "windows")]
            {
                use arboard::SetExtWindows;
                s = s.exclude_from_history().exclude_from_cloud().exclude_from_monitoring();
            }
            #[cfg(target_os = "macos")]
            {
                use arboard::SetExtApple;
                s = s.exclude_from_history();
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                use arboard::SetExtLinux;
                s = s.exclude_from_history();
            }
        }
        s.text(text.clone())
    })?;
    *to_clear().lock().unwrap_or_else(|e| e.into_inner()) = clear_after.map(|_| text.clone());
    if let Some(sec) = clear_after {
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(sec));
            clear_clipboard(&text);
        });
    }
    Ok(())
}

/// Text that is to be cleared later (`clear_after`): if the host ends before that, it clears it then.
fn to_clear() -> &'static Mutex<Option<String>> {
    static TEXT: Mutex<Option<String>> = Mutex::new(None);
    &TEXT
}

fn clear_clipboard(text: &str) {
    let _ = store_with(|c| match c.get_text() {
        Ok(now) if now == text => c.clear(),
        _ => Ok(()),
    });
}

/// Open an address in the system's browser (`url.open`). Only http and https.
#[tauri::command]
fn gp_open_address(address: String) -> Result<(), String> {
    let a = address.trim();
    let allowed = (a.starts_with("https://") || a.starts_with("http://")) && !a.chars().any(|c| c.is_whitespace() || c.is_control());
    if !allowed {
        return Err(format!("invalid: only http and https addresses ({a:?})"));
    }
    #[cfg(target_os = "windows")]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let mut b = std::process::Command::new("rundll32");
        // Without cmd: the address goes unchanged to the default browser (no quoting of & etc.).
        b.args(["url.dll,FileProtocolHandler", a]).creation_flags(0x0800_0000);
        b
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut b = std::process::Command::new("open");
        b.arg(a);
        b
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut command = {
        let mut b = std::process::Command::new("xdg-open");
        b.arg(a);
        // From an AppImage: do not pass its library paths on to the browser.
        if std::env::var_os("APPIMAGE").is_some() {
            for v in ["LD_LIBRARY_PATH", "LD_PRELOAD", "GIO_MODULE_DIR", "GDK_PIXBUF_MODULE_FILE", "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_PATH", "GTK_PATH", "PYTHONHOME", "PYTHONPATH"] {
                b.env_remove(v);
            }
        }
        b
    };
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|mut kind| {
            // Do not wait for the browser, but reap the process so that no zombie remains.
            std::thread::spawn(move || kind.wait());
        })
        .map_err(|e| format!("Browser not started: {e}"))
}

/// Wishes for the file dialog (`dialog.open` without op/id).
#[derive(serde::Deserialize)]
struct DialogOptions {
    kind: String,
    title: Option<String>,
    multiple: Option<bool>,
    directory: Option<String>,
    #[serde(rename = "fileName")]
    file_name: Option<String>,
    filters: Option<Vec<DialogFilter>>,
}

#[derive(serde::Deserialize)]
struct DialogFilter {
    name: String,
    extensions: Vec<String>,
}

/// The system's file dialog. Result: chosen paths, empty = cancelled.
#[tauri::command]
async fn gp_dialog(app: AppHandle, options: DialogOptions) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file();
    if let Some(window) = app.get_webview_window("main") {
        d = d.set_parent(&window);
    }
    if let Some(t) = &options.title {
        d = d.set_title(t);
    }
    if let Some(o) = &options.directory {
        d = d.set_directory(o);
    }
    if let Some(n) = &options.file_name {
        d = d.set_file_name(n);
    }
    for f in options.filters.iter().flatten() {
        let extensions: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
        d = d.add_filter(&f.name, &extensions);
    }
    let multiple = options.multiple.unwrap_or(false);
    let kind = options.kind.clone();
    // The blocking calls wait for the user – not on the main thread.
    let paths = tauri::async_runtime::spawn_blocking(move || match (kind.as_str(), multiple) {
        ("folder", false) => d.blocking_pick_folder().into_iter().collect::<Vec<_>>(),
        ("folder", true) => d.blocking_pick_folders().unwrap_or_default(),
        ("file", false) => d.blocking_pick_file().into_iter().collect(),
        ("file", true) => d.blocking_pick_files().unwrap_or_default(),
        _ => d.blocking_save_file().into_iter().collect(),
    })
    .await
    .map_err(|e| e.to_string())?;
    paths
        .into_iter()
        .map(|p| p.into_path().map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string()))
        .collect()
}

// --- Client audio (D-030) -------------------------------------------------------
// The app sends `audio.*`; the interface translates that into commands for the program `glacierpane-audio`
// (libraries/audio, the same as for server audio) and passes them on here as lines. The program is started on the
// first command and ends with the host (stdin closes).

/// Find the program: $GLACIERPANE_AUDIO → next to the host (shipped app) → $GLACIERPANE_TARGET/release → ../release
/// next to the host (development).
fn audio_program() -> Option<std::path::PathBuf> {
    let name = if cfg!(windows) { "glacierpane-audio.exe" } else { "glacierpane-audio" };
    if let Some(p) = std::env::var_os("GLACIERPANE_AUDIO") {
        return Some(p.into());
    }
    let folder = std::env::current_exe().ok().and_then(|p| p.parent().map(std::path::Path::to_path_buf));
    [
        folder.as_ref().map(|o| o.join(name)),
        std::env::var_os("GLACIERPANE_TARGET").map(|z| std::path::PathBuf::from(z).join("release").join(name)),
        folder.as_ref().and_then(|o| o.parent().map(|p| p.join("release").join(name))),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.is_file())
}

#[derive(Default)]
struct Audio {
    input: Option<std::process::ChildStdin>,
}

/// Is there an audio program? Otherwise the host does not report the "audio" capability.
#[tauri::command]
fn gp_audio_present() -> bool {
    audio_program().is_some()
}

/// One command line to the audio program (starts it if needed). Replies and messages arrive as the event `gp:audio`,
/// its end as `gp:audio-ended`.
#[tauri::command]
fn gp_audio(app: AppHandle, audio: State<'_, Mutex<Audio>>, row: String) -> Result<(), String> {
    if row.contains('\n') {
        return Err("A line must not contain a line break".into());
    }
    let mut a = audio.lock().expect("audio lock");
    if a.input.is_none() {
        let program = audio_program().ok_or("glacierpane-audio not found")?;
        let mut command = std::process::Command::new(&program);
        #[cfg(windows)]
        {
            // Otherwise a console window opens next to the app.
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut kind = command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .map_err(|e| format!("{}: {e}", program.display()))?;
        let output = kind.stdout.take().expect("stdout is piped");
        a.input = kind.stdin.take();
        let app2 = app.clone();
        std::thread::spawn(move || {
            for row in std::io::BufReader::new(output).lines() {
                let Ok(row) = row else { break };
                let _ = app2.emit("gp:audio", row);
            }
            let _ = kind.wait();
            app2.state::<Mutex<Audio>>().lock().expect("audio lock").input = None;
            let _ = app2.emit("gp:audio-ended", ());
        });
    }
    let input = a.input.as_mut().expect("just started");
    if let Err(e) = writeln!(input, "{row}").and_then(|()| input.flush()) {
        a.input = None;
        return Err(format!("Audio program: {e}"));
    }
    Ok(())
}

/// Id of the app (`--app-id`, passed by the SDK), otherwise `None`.
struct AppId(Option<String>);

fn read_app_id() -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let value = if a == "--app-id" { args.next() } else { a.strip_prefix("--app-id=").map(str::to_owned) };
        if let Some(id) = value {
            // Only simple ids (as in the protocol): they become part of a file name.
            return (!id.is_empty() && id.len() <= 200 && id.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))).then_some(id);
        }
    }
    None
}

/// Icon of the app: window (Windows, X11) and, on Linux, the desktop integration.
///
/// GNOME/KDE on Wayland do not take the icon from the window but from the `.desktop` file whose name matches the
/// window's id (which `main` sets to `--app-id`). If there is no such file, the host creates one (invisible in the
/// menu, `NoDisplay`); it leaves an existing foreign file alone – for example from an installed package (D-028).
#[tauri::command]
fn gp_symbol(app: AppHandle, app_id: State<'_, AppId>, path: String, name: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.is_absolute() {
        return Err(format!("The icon needs an absolute path: {path}"));
    }
    let extension = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if extension == "png"
        && let Some(window) = app.get_webview_window("main")
    {
        let data = std::fs::read(p).map_err(|e| format!("{path}: {e}"))?;
        let image = tauri::image::Image::from_bytes(&data).map_err(|e| format!("{path}: {e}"))?;
        window.set_icon(image).map_err(|e| e.to_string())?;
        // Also for the tray icon (`tray.set`).
        if let Ok(mut z) = app.state::<Mutex<tray::TrayState>>().lock() {
            z.symbol = Some(data);
        }
    }
    #[cfg(target_os = "linux")]
    if let Some(id) = &app_id.0 {
        desktop_entry(id, &name, p)?;
    }
    let _ = (&app_id, &name);
    Ok(())
}

#[cfg(target_os = "linux")]
fn desktop_entry(id: &str, name: &str, symbol: &std::path::Path) -> Result<(), String> {
    const MARK: &str = "X-Glacierpane-Generated=true";
    let folder = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share")))
        .ok_or("no home directory")?
        .join("applications");
    let file = folder.join(format!("{id}.desktop"));
    // If the app is installed as a package, its entry counts. Ours is in the home folder and would take precedence:
    // the app would vanish from the program list (NoDisplay).
    let system_wide = std::env::var("XDG_DATA_DIRS").ok().filter(|d| !d.is_empty()).unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    if std::env::split_paths(&system_wide).any(|d| d.join("applications").join(format!("{id}.desktop")).is_file()) {
        if std::fs::read_to_string(&file).is_ok_and(|old| old.contains(MARK)) {
            std::fs::remove_file(&file).map_err(|e| format!("{}: {e}", file.display()))?;
        }
        return Ok(());
    }
    if let Ok(old) = std::fs::read_to_string(&file)
        && !old.contains(MARK)
    {
        return Ok(()); // belongs to someone else (e.g. an installed package)
    }
    let singleline = |s: &str| s.replace(['\n', '\r'], " ");
    let content = format!(
        "[Desktop Entry]\nType=Application\nName={}\nIcon={}\n# Only for the icon and name in Alt+Tab and the taskbar; the app itself is what gets started.\nExec=true\nNoDisplay=true\nStartupNotify=false\n{MARK}\n",
        singleline(if name.is_empty() { id } else { name }),
        singleline(&symbol.to_string_lossy()),
    );
    if std::fs::read_to_string(&file).ok().as_deref() == Some(content.as_str()) {
        return Ok(());
    }
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    std::fs::write(&file, content).map_err(|e| format!("{}: {e}", file.display()))
}

/// Quit the host (protocol message `quit`).
#[tauri::command]
fn gp_exit(app: AppHandle, code: i32) {
    app.exit(code);
}

fn spawn_stdin_reader(app: AppHandle) {
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            let bridge = app.state::<Mutex<Bridge>>();
            let mut b = bridge.lock().expect("bridge lock");
            if b.ready {
                // Send while holding the lock, so that the order after gp_ready is right.
                if let Err(e) = app.emit("gp:in", line) {
                    eprintln!("[glacierpane-host] emit failed: {e}");
                }
            } else {
                b.queue.push(line);
            }
        }
        // The app has closed stdin (ended or crashed) → quit the host.
        eprintln!("[glacierpane-host] connection to the app ended");
        app.exit(0);
    });
}

#[cfg(target_os = "linux")]
unsafe extern "C" {
    fn g_set_prgname(name: *const std::ffi::c_char);
}

fn main() {
    let app_id = read_app_id();
    // On Wayland the program name is the window's id (app_id); by it the desktop recognizes the app (icon, name,
    // grouping in Alt+Tab). Must be set before GTK starts.
    #[cfg(target_os = "linux")]
    if let Some(id) = &app_id
        && let Ok(c) = std::ffi::CString::new(id.as_str())
    {
        unsafe { g_set_prgname(c.as_ptr()) };
    }
    // Files the app was started with (`--open=<Path>`, D-060).
    let files: Vec<String> = std::env::args().filter_map(|a| a.strip_prefix("--open=").map(str::to_owned)).collect();
    // Only one instance (`--single-instance`, D-056): if the app is already running, that one shows its window.
    let first = match &app_id {
        Some(id) if std::env::args().any(|a| a == "--single-instance") => match single::check(id, &files) {
            Some(e) => Some(e),
            None => {
                eprintln!("[glacierpane-host] {id} is already running – opened there");
                std::process::exit(0);
            }
        },
        _ => None,
    };
    let autofill = app_id.clone().zip(browser::Extension::from_args(std::env::args()));
    // Dragging files onto the window (`--drop`, D-063): only for apps that open files.
    let store = std::env::args().any(|a| a == "--drop");
    tauri::Builder::default()
        .on_window_event(move |window, event| {
            if store && let tauri::WindowEvent::DragDrop(e) = event {
                single::drag(window.app_handle(), e);
            }
        })
        .manage(single::Opened::new(files))
        .manage(AppId(app_id))
        .plugin(tauri_plugin_dialog::init())
        .manage(Mutex::new(Bridge::default()))
        .manage(Mutex::new(SharedBuffer::default()))
        .manage(Mutex::new(Audio::default()))
        .manage(Mutex::new(tray::TrayState::default()))
        .manage(Mutex::new(browser::AutofillState::default()))
        .invoke_handler(tauri::generate_handler![gp_ready, gp_send, gp_exit, gp_buffer, gp_close_buffer, gp_file, gp_blob, single::gp_opened, gp_dialog, gp_open_address, gp_clipboard, gp_symbol, gp_audio_present, gp_audio, tray::gp_tray, tray::gp_hide, browser::gp_autofill_reply, browser::gp_autofill_status, browser::gp_autofill_there])
        .setup(move |app| {
            spawn_stdin_reader(app.handle().clone());
            if let Some(e) = first {
                single::listen(e, app.handle().clone());
            }
            // Autofill in the browser (D-057): only for apps with a browser extension of their own (D-077).
            if let Some((id, extension)) = &autofill {
                if let Ok(mut z) = app.state::<Mutex<browser::AutofillState>>().lock() {
                    z.kinds = browser::kinds_from_args(std::env::args());
                }
                browser::start(app.handle(), id, extension);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("The Glacierpane host could not start")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event
                && let Some(text) = to_clear().lock().ok().and_then(|mut t| t.take())
            {
                clear_clipboard(&text);
            }
        });
}
