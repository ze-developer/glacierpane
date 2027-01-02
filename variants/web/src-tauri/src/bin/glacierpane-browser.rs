//! Bridge between the browser extension of an app and this app while it is running (D-057, D-077).
//!
//! The browser starts this program (Native Messaging) and exchanges messages over stdin/stdout: 4 bytes of length per
//! message (the computer's byte order), then JSON. Every message of the extension carries `nr`; the reply carries the
//! same `nr` (replies may overtake each other).
//!
//! Every message names its app (`app`: the id). A running app puts a file `<app-id>` into
//! `$XDG_RUNTIME_DIR/glacierpane-autofill/` (otherwise into the temporary folder): port and secret, in the second line the
//! ids of its extension. The browser tells the bridge on the command line which extension is asking; if it is not one of
//! these, or the app is not running, the reply is `{"kind": "none"}`. Otherwise the bridge connects to the app (127.0.0.1),
//! sends the secret and the message as one line each and returns the single reply line.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

/// Largest message of the extension (the browser allows up to 4 GiB to us; we need little).
const LARGEST: u32 = 1 << 20;

fn folder() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(std::env::temp_dir).join("glacierpane-autofill")
}

/// The id of an app as the name of its file; nothing that leads out of the folder.
fn usable(app: &str) -> bool {
    !app.is_empty() && app.len() <= 200 && !app.starts_with('.') && app.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// Port and secret of the app if one of the `callers` is its extension. Firefox passes the id of the extension, Chrome its
/// address (`chrome-extension://<id>/`).
fn registration(content: &str, callers: &[String]) -> Option<(u16, String)> {
    let mut rows = content.lines();
    let (port, secret) = rows.next()?.split_once(' ')?;
    let known = rows.next()?.split(' ').any(|id| callers.iter().any(|c| c == id || *c == format!("chrome-extension://{id}/")));
    Some((port.parse().ok()?, secret.to_owned())).filter(|_| known)
}

/// One message to the app. `wait`: how long at most. `None`: the app is not running or does not answer.
fn ask(app: &str, callers: &[String], message: &Value, wait: Duration) -> Option<Value> {
    if !usable(app) {
        return None;
    }
    let (port, secret) = registration(&std::fs::read_to_string(folder().join(app)).ok()?, callers)?;
    // Marker: the extension is set up (`autofill.status` → enabled).
    let _ = std::fs::write(folder().join(format!(".{app}.extension")), b"");
    let mut s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).ok()?;
    let _ = s.set_read_timeout(Some(wait));
    writeln!(s, "{secret}\n{message}").ok()?;
    let mut row = String::new();
    BufReader::new(s).read_line(&mut row).ok().filter(|n| *n > 0)?;
    Some(serde_json::from_str(&row).unwrap_or_else(|_| json!({"kind": "error"})))
}

fn read(one: &mut impl Read) -> Option<Value> {
    let mut length = [0u8; 4];
    one.read_exact(&mut length).ok()?;
    let n = u32::from_ne_bytes(length);
    if n > LARGEST {
        return None;
    }
    let mut data = vec![0u8; n as usize];
    one.read_exact(&mut data).ok()?;
    serde_json::from_slice(&data).ok()
}

fn write(out: &Mutex<std::io::Stdout>, v: &Value) {
    let data = v.to_string();
    let mut out = out.lock().expect("stdout");
    let _ = out.write_all(&(data.len() as u32).to_ne_bytes());
    let _ = out.write_all(data.as_bytes());
    let _ = out.flush();
}

fn main() {
    let callers: Arc<[String]> = std::env::args().skip(1).collect();
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let mut one = std::io::stdin().lock();
    while let Some(message) = read(&mut one) {
        let (out, callers) = (Arc::clone(&out), Arc::clone(&callers));
        // Each message on its own: a choice in the app (minutes) does not hold up suggestions.
        std::thread::spawn(move || {
            let nr = message.get("nr").cloned().unwrap_or(Value::Null);
            let mut next = message.clone();
            let app = next.as_object_mut().and_then(|o| {
                o.remove("nr");
                o.remove("app")
            });
            let wait = match message.get("kind").and_then(Value::as_str) {
                Some("query") => Duration::from_secs(2),
                _ => Duration::from_secs(600), // Choice in the app, possibly after unlocking
            };
            let mut reply = app
                .as_ref()
                .and_then(Value::as_str)
                .and_then(|app| ask(app, &callers, &next, wait))
                .unwrap_or_else(|| json!({"kind": "none"}));
            if let Some(o) = reply.as_object_mut() {
                o.insert("nr".into(), nr);
            }
            write(&out, &reply);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_extension_of_the_app_gets_in() {
        let file = "4711 secret\n{ff-id} chromeid\n";
        let ask = |c: &[&str]| registration(file, &c.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>());
        assert_eq!(ask(&["/home/me/.mozilla/x.json", "{ff-id}"]), Some((4711, "secret".into())));
        assert_eq!(ask(&["chrome-extension://chromeid/"]), Some((4711, "secret".into())));
        assert_eq!(ask(&["chrome-extension://other/"]), None);
        assert_eq!(ask(&[]), None);
        assert_eq!(registration("4711 secret\n", &[String::new()]), None);
    }

    #[test]
    fn app_ids_do_not_lead_out_of_the_folder() {
        assert!(usable("io.github.ze_developer.keeotter"));
        for bad in ["", "..", "../x", "a/b", "a\\b", ".hidden"] {
            assert!(!usable(bad), "{bad}");
        }
    }
}
