//! Programs of libraries in this app (Android): no processes of their own run there. Each program runs as a thread with
//! the same loop that otherwise reads stdin/stdout (`program::operate` of the library); the page exchanges the same
//! JSON lines (`src/android-programs.ts`, `__glacierpaneBrowserHost.startProgram`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};

use tauri::State;
use tauri::ipc::Channel;

#[derive(Default)]
pub struct Programs {
    next: AtomicU32,
    running: Mutex<HashMap<u32, Sender<String>>>,
}

type Loop = fn(Box<dyn Iterator<Item = String> + Send>, Arc<dyn Fn(serde_json::Value) + Send + Sync>);

/// Programs this app includes.
fn find(name: &str) -> Option<Loop> {
    match name {
        "glacierpane-cloudstorage" => Some(|rows, send| cloudstorage::program::operate(rows, send)),
        "glacierpane-pdf" => Some(|rows, send| pdf::program::operate(rows, send)),
        _ => None,
    }
}

/// Starts the program; its lines arrive via `channel`, `null` means: ended.
#[tauri::command]
pub fn gp_start_program(programs: State<'_, Programs>, name: String, channel: Channel<Option<String>>) -> Result<u32, String> {
    let cycle = find(&name).ok_or_else(|| format!("{name} does not exist in this app"))?;
    let id = programs.next.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<String>();
    programs.running.lock().expect("programs").insert(id, tx);
    let out = channel.clone();
    std::thread::Builder::new()
        .name(format!("{name}-{id}"))
        .spawn(move || {
            let send: Arc<dyn Fn(serde_json::Value) + Send + Sync> = Arc::new(move |v| {
                let _ = out.send(Some(v.to_string()));
            });
            cycle(Box::new(rx.into_iter()), send);
            let _ = channel.send(None);
        })
        .map_err(|e| e.to_string())?;
    Ok(id)
}

#[tauri::command]
pub fn gp_send_program(programs: State<'_, Programs>, id: u32, row: String) -> Result<(), String> {
    let running = programs.running.lock().expect("programs");
    let tx = running.get(&id).ok_or("The program is no longer running")?;
    tx.send(row.trim_end().to_owned()).map_err(|_| "The program is no longer running".to_owned())
}

/// Like closing stdin: the loop ends.
#[tauri::command]
pub fn gp_stop_program(programs: State<'_, Programs>, id: u32) {
    programs.running.lock().expect("programs").remove(&id);
}
