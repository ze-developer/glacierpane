//! Client audio on Android (D-030, D-047): the same library as on the desktop (`libraries/audio`), here directly in the
//! app instead of as a separate program. So the sound keeps playing when the app is in the background or the screen is
//! off.
//!
//! One thread runs the commands (lines as in `libraries/audio/PROTOCOL.md`) and tells the media service (`Media.kt`)
//! what is playing: for the notification, lock screen and headphone buttons. Their commands come back the same way.

use std::fs::File;
use std::sync::{Mutex, mpsc};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};
use glacierpane_audio::Service;

use crate::Shell;

#[derive(Default)]
pub struct Sound {
    commands: Mutex<Option<mpsc::Sender<String>>>,
}

/// What the media service shows.
#[derive(Serialize, Clone, PartialEq, Default)]
struct Status {
    opened: bool,
    plays: bool,
    title: String,
    subtitle: String,
    seconds: f64,
    duration: f64,
}

#[derive(Serialize)]
struct Connect {
    channel: Channel<Value>,
}

/// Start the thread; `rows` receives replies and messages.
#[tauri::command]
pub fn gp_sound_start(app: AppHandle, sound: State<'_, Sound>, rows: Channel<String>) {
    let mut b = sound.commands.lock().expect("sound lock");
    if b.is_some() {
        return;
    }
    let (tx, rx) = mpsc::channel();
    *b = Some(tx.clone());
    std::thread::spawn(move || thread(app, tx, rx, rows));
}

#[tauri::command]
pub fn gp_sound(sound: State<'_, Sound>, row: String) -> Result<(), String> {
    let b = sound.commands.lock().expect("sound lock");
    b.as_ref().ok_or("Sound not started")?.send(row).map_err(|e| e.to_string())
}

/// Prepare a data block of the app (D-032) for the next open.
#[tauri::command]
pub fn gp_sound_block(app: AppHandle, name: String, base64: String) -> Result<(), String> {
    std::fs::write(block_file(&app, &name)?, crate::unpack(&base64)?).map_err(|e| e.to_string())
}

fn block_file(app: &AppHandle, name: &str) -> Result<std::path::PathBuf, String> {
    glacierpane_buffer::check_name(name).map_err(|e| e.to_string())?;
    let folder = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("datablocks");
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    Ok(folder.join(name))
}

fn thread(app: AppHandle, tx: mpsc::Sender<String>, rx: mpsc::Receiver<String>, rows: Channel<String>) {
    let app2 = app.clone();
    let mut service = Service::with_opener(Box::new(move |path| {
        // Data block: is in the app's cache; it is no longer needed after opening.
        if let Some(name) = path.strip_prefix(BLOCK) {
            let file = block_file(&app2, name)?;
            let opened = File::open(&file).map_err(|_| "The data block does not exist (any more)".to_owned());
            let _ = std::fs::remove_file(file);
            return opened;
        }
        app2.state::<Shell>().open(path, false)
    }));

    // Commands from the lock screen, headphone buttons, on calls …
    let channel = Channel::new(move |content| {
        if let InvokeResponseBody::Json(text) = content {
            let _ = tx.send(text);
        }
        Ok(())
    });
    if let Err(e) = app.state::<Shell>().0.run_mobile_plugin::<Value>("connectMedia", Connect { channel }) {
        eprintln!("[glacierpane] Media control: {e}");
    }

    let mut status = Status::default();
    let mut reported = Status::default();
    loop {
        let mut fresh = false;
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(row) => {
                let Ok(mut n) = serde_json::from_str::<Value>(&row) else { continue };
                let op = n["op"].as_str().unwrap_or("").to_owned();
                if op == "open" {
                    status = Status { title: title(&app, &n), subtitle: text(&n, "subtitle"), ..Status::default() };
                    if let Some(b) = n["blob"].as_str() {
                        n["path"] = json!(format!("{BLOCK}{b}"));
                    }
                }
                let result = service.command(&op, &n);
                match (op.as_str(), &result) {
                    ("open", Ok(r)) => {
                        status.opened = true;
                        status.duration = r["duration"].as_f64().unwrap_or(0.0);
                    }
                    ("close", _) => status = Status::default(),
                    _ => {}
                }
                fresh = op == "seek" || op == "stop";
                // Without an id: command of the media service for which no reply is expected.
                if !n["id"].is_null() {
                    let reply = match result {
                        Ok(r) => json!({"re": n["id"], "ok": true, "result": r}),
                        Err(e) => json!({"re": n["id"], "ok": false, "error": {"message": e}}),
                    };
                    let _ = rows.send(reply.to_string());
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        for m in service.status() {
            if m["event"] == "position" {
                status.plays = m["playing"] == true;
                status.seconds = m["seconds"].as_f64().unwrap_or(0.0);
            }
            let _ = rows.send(m.to_string());
        }
        // The position advances by itself in the system; report only if something else changes.
        let without_time = |s: &Status| Status { seconds: 0.0, ..s.clone() };
        if fresh || without_time(&status) != without_time(&reported) {
            reported = status.clone();
            let app = app.clone();
            let s = status.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = app.state::<Shell>().0.run_mobile_plugin_async::<Value>("media", s).await {
                    eprintln!("[glacierpane] Media control: {e}");
                }
            });
        }
    }
}

const BLOCK: &str = "datablock:";

fn text(n: &Value, field: &str) -> String {
    n[field].as_str().unwrap_or("").to_owned()
}

/// Title from the app, otherwise the file name, otherwise the name of the app.
fn title(app: &AppHandle, n: &Value) -> String {
    let t = text(n, "title");
    if !t.is_empty() {
        return t;
    }
    let file = n["path"].as_str().and_then(|p| std::path::Path::new(p).file_stem()).map(|s| s.to_string_lossy().into_owned());
    file.unwrap_or_else(|| app.config().product_name.clone().unwrap_or_default())
}
