//! Glacierpane on Android (D-033, D-045, D-047): host and app both run in the page (like web-standalone,
//! `variants/web/src/web-standalone.ts`). For them, this part is what the native host is on the desktop: files of the
//! phone, sound (`sound.rs`), buffers, permanent data, back and quit. What only Android itself can do is written in
//! Kotlin (`Shell.kt`, `Media.kt`).
//!
//! This folder is a template: `dev/android.mjs` copies it into the build folder for each app and fills in id, name and
//! interface.
#![cfg(target_os = "android")]

mod programs;
mod sound;

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::FromRawFd;
use std::path::PathBuf;
use std::sync::Mutex;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::Response;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, State, Wry};
use glacierpane_buffer::snapshot::{Fetcher, View};

/// The Kotlin part (`Shell.kt`).
pub struct Shell(PluginHandle<Wry>);

#[derive(Serialize)]
struct Path<'a> {
    path: &'a str,
    write: bool,
}
#[derive(Deserialize)]
struct Opened {
    fd: i32,
}

impl Shell {
    /// Open a file of the phone. Blocks – do not call on the main thread.
    fn open(&self, path: &str, write: bool) -> Result<File, String> {
        let r: Opened = self.0.run_mobile_plugin("open", Path { path, write }).map_err(|e| e.to_string())?;
        // SAFETY: the plugin has given up the file descriptor (detachFd); it belongs only to us now.
        Ok(unsafe { File::from_raw_fd(r.fd) })
    }
}

async fn in_background<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

fn unpack(base64: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD.decode(base64).map_err(|e| e.to_string())
}

// --- files --------------------------------------------------------------------------

#[derive(Serialize)]
struct Choice {
    kind: String,
    multiple: bool,
    extensions: Vec<String>,
    name: Option<String>,
}
#[derive(Deserialize)]
struct Paths {
    paths: Vec<String>,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    path: String,
    relative: String,
    size: u64,
}
#[derive(Deserialize)]
struct List {
    files: Vec<Entry>,
}

/// The system's picker (`kind`: file, folder, save); empty = cancelled.
#[tauri::command]
async fn gp_choose(app: AppHandle, kind: String, multiple: bool, extensions: Vec<String>, name: Option<String>) -> Result<Vec<String>, String> {
    let choice = Choice { kind, multiple, extensions, name };
    let r: Paths = app.state::<Shell>().0.run_mobile_plugin_async("choose", choice).await.map_err(|e| e.to_string())?;
    Ok(r.paths)
}

/// Content of a file, read where it is.
#[tauri::command]
async fn gp_read(app: AppHandle, path: String) -> Result<Response, String> {
    in_background(move || {
        let mut content = Vec::new();
        app.state::<Shell>().open(&path, false)?.read_to_end(&mut content).map_err(|e| e.to_string())?;
        Ok(Response::new(content))
    })
    .await
}

/// Replace a file. base64: on Android the page cannot send bytes as a body.
#[tauri::command]
async fn gp_write(app: AppHandle, path: String, base64: String) -> Result<(), String> {
    in_background(move || {
        let content = unpack(&base64)?;
        app.state::<Shell>().open(&path, true)?.write_all(&content).map_err(|e| e.to_string())
    })
    .await
}

/// All files in a chosen folder (recursive).
#[tauri::command]
async fn gp_list(app: AppHandle, path: String) -> Result<Vec<Entry>, String> {
    let question = Path { path: &path, write: false };
    let r: List = app.state::<Shell>().0.run_mobile_plugin_async("list", question).await.map_err(|e| e.to_string())?;
    Ok(r.files)
}

// --- Permanent data of the app ---------------------------------------------------------

fn store(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    glacierpane_buffer::check_name(name).map_err(|e| e.to_string())?; // the same rule as in the SDKs
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("store").join(format!("{name}.json")))
}

#[tauri::command]
fn gp_read_store(app: AppHandle, name: String) -> Result<Option<String>, String> {
    match std::fs::read_to_string(store(&app, &name)?) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn gp_write_store(app: AppHandle, name: String, text: String) -> Result<(), String> {
    let target = store(&app, &name)?;
    let fresh = target.with_extension("fresh");
    std::fs::create_dir_all(target.parent().expect("is not inside a folder"))
        .and_then(|()| std::fs::write(&fresh, text))
        .and_then(|()| std::fs::rename(&fresh, &target))
        .map_err(|e| e.to_string())
}

// --- Buffers (D-020) of the audio library in this app, like `gp_buffer` in the desktop host ---

#[derive(Default)]
struct SharedBuffer {
    opened: Mutex<HashMap<String, Fetcher>>,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn gp_buffer(
    buffer: State<'_, SharedBuffer>,
    name: String,
    status: u64,
    last: u64,
    x0: Option<f64>,
    x1: Option<f64>,
    columns: u32,
    halted: bool,
) -> Result<Response, String> {
    let view = View { x0: x0.filter(|v| v.is_finite()), x1: x1.filter(|v| v.is_finite()), columns: columns as usize };
    let error = |e: glacierpane_buffer::Error| format!("{}\t{e}", e.code());
    let mut opened = buffer.opened.lock().expect("buffer lock");
    if !opened.contains_key(&name) {
        opened.insert(name.clone(), Fetcher::open(&name).map_err(error)?);
    }
    let mut out = Vec::new();
    let a = opened.get_mut(&name).expect("just inserted");
    a.fetch(status, last as usize, view, halted, &mut out).map_err(error)?;
    Ok(Response::new(out))
}

#[tauri::command]
fn gp_close_buffer(buffer: State<'_, SharedBuffer>, name: String) {
    buffer.opened.lock().expect("buffer lock").remove(&name);
}

// --- App ----------------------------------------------------------------------------------

/// Back, and nobody had anything to close: app to the background like other apps.
#[tauri::command]
async fn gp_background(app: AppHandle) -> Result<(), String> {
    app.state::<Shell>().0.run_mobile_plugin_async::<Value>("background", ()).await.map(drop).map_err(|e| e.to_string())
}

/// Open an address in the browser (`url.open`); the page has already checked it.
#[tauri::command]
async fn gp_open_address(app: AppHandle, address: String) -> Result<(), String> {
    #[derive(Serialize)]
    struct Address {
        address: String,
    }
    app.state::<Shell>().0.run_mobile_plugin_async::<Value>("openAddress", Address { address }).await.map(drop).map_err(|e| e.to_string())
}

// --- Services from Kotlin: secrets (D-051), autofill (D-052) ---------------------------------

/// Commands of the Kotlin shell that the page may call directly (arguments and result as JSON).
const SERVICES: &[&str] = &[
    "writeClipboard",
    "checkSecret",
    "storeSecret",
    "fetchSecret",
    "deleteSecret",
    "autofillStatus",
    "enableAutofill",
    "answerAutofill",
    "offerAutofill",
    "bright",
];

/// Rejection from Kotlin as “code: text” (the page turns it into the error code for the protocol).
fn rejected(e: tauri::plugin::mobile::PluginInvokeError) -> String {
    match e {
        tauri::plugin::mobile::PluginInvokeError::InvokeRejected(r) => {
            format!("{}: {}", r.code.unwrap_or_else(|| "error".into()), r.message.unwrap_or_default())
        }
        e => format!("error: {e}"),
    }
}

#[tauri::command]
async fn gp_shell(app: AppHandle, command: String, args: Value) -> Result<Value, String> {
    if !SERVICES.contains(&command.as_str()) {
        return Err(format!("error: unknown service {command}"));
    }
    app.state::<Shell>().0.run_mobile_plugin_async::<Value>(&command, args).await.map_err(rejected)
}

/// Pass a channel of the page to a command of the Kotlin shell; whatever goes in there arrives in the page.
async fn connect(app: AppHandle, command: &str, channel: tauri::ipc::Channel<Value>) -> Result<(), String> {
    #[derive(Serialize)]
    struct Connect {
        channel: tauri::ipc::Channel<Value>,
    }
    let next = tauri::ipc::Channel::new(move |content| {
        if let tauri::ipc::InvokeResponseBody::Json(text) = content {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                let _ = channel.send(v);
            }
        }
        Ok(())
    });
    app.state::<Shell>().0.run_mobile_plugin_async::<Value>(command, Connect { channel: next }).await.map(drop).map_err(rejected)
}

/// Autofill requests of other apps to the page (also those already waiting).
#[tauri::command]
async fn gp_connect_autofill(app: AppHandle, channel: tauri::ipc::Channel<Value>) -> Result<(), String> {
    connect(app, "connectAutofill", channel).await
}

/// Files the user opens with or shares to this app (also those already waiting).
#[tauri::command]
async fn gp_connect_address_opened(app: AppHandle, channel: tauri::ipc::Channel<Value>) -> Result<(), String> {
    connect(app, "connectAddress", channel).await
}

#[tauri::command]
async fn gp_connect_opened(app: AppHandle, channel: tauri::ipc::Channel<Value>) -> Result<(), String> {
    connect(app, "connectOpened", channel).await
}

/// Quit the app completely (`quit`, closing).
#[tauri::command]
async fn gp_stop(app: AppHandle) -> Result<(), String> {
    app.state::<Shell>().0.run_mobile_plugin_async::<Value>("stop", ()).await.map(drop).map_err(|e| e.to_string())
}

fn shell() -> TauriPlugin<Wry> {
    Builder::new("glacierpane-shell")
        .setup(|app, api| {
            app.manage(Shell(api.register_android_plugin("eu.glacierpane.shell", "Shell")?));
            Ok(())
        })
        .build()
}

#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .plugin(shell())
        .manage(SharedBuffer::default())
        .manage(sound::Sound::default())
        .manage(programs::Programs::default())
        .invoke_handler(tauri::generate_handler![
            gp_choose,
            gp_read,
            gp_write,
            gp_list,
            gp_read_store,
            gp_write_store,
            gp_open_address,
            gp_buffer,
            gp_close_buffer,
            gp_background,
            gp_stop,
            gp_shell,
            gp_connect_autofill,
            gp_connect_opened,
            gp_connect_address_opened,
            programs::gp_start_program,
            programs::gp_send_program,
            programs::gp_stop_program,
            sound::gp_sound_start,
            sound::gp_sound,
            sound::gp_sound_block
        ])
        .run(tauri::generate_context!())
        .expect("Glacierpane could not start");
}
