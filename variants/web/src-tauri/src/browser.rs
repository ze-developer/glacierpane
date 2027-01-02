//! Autofill in the desktop's browser (`autofill.*`, D-057).
//!
//! If an app names its own browser extension (`--browser-firefox=<id>`, `--browser-chrome=<id>`, D-077), the host listens
//! on 127.0.0.1 and puts port, secret and the ids of the extension into `glacierpane-autofill/<app-id>` (folder of the
//! user). The bridge `glacierpane-browser`, which the browser starts for
//! the extension, connects once per message: one line with the secret, one line of JSON `{kind: "query"|"request",
//! domain, data, fields, entry?}` (`data`: the kind, D-079); the host replies with one line (`offer`, `fill`, `cancel`). In between, the request goes
//! to the page as `gp:autofill` and from there to the app as `autofill.query`/`autofill.request`; the app's reply comes
//! back via `gp_autofill_reply`.
//!
//! On start the host registers the bridge under the id of the app with Firefox and the Chrome browsers (manifest for Native Messaging, on
//! Windows also a registry entry) – like the `.desktop` file (D-028).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};

/// Ids of the app's browser extension; every app has one of its own (D-077).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Extension {
    /// `browser_specific_settings.gecko.id`
    pub firefox: Option<String>,
    /// From the `key` in the manifest, or given by the Chrome Web Store.
    pub chrome: Option<String>,
}

impl Extension {
    /// `--browser-firefox=…`, `--browser-chrome=…`; `None` without a usable id.
    pub fn from_args(args: impl Iterator<Item = String>) -> Option<Self> {
        let mut e = Self::default();
        for a in args {
            let (place, id, usable) = if let Some(id) = a.strip_prefix("--browser-firefox=") {
                (&mut e.firefox, id.to_owned(), !id.is_empty() && id.chars().all(|c| c.is_ascii_graphic()))
            } else if let Some(id) = a.strip_prefix("--browser-chrome=") {
                (&mut e.chrome, id.to_owned(), id.len() == 32 && id.bytes().all(|c| (b'a'..=b'p').contains(&c)))
            } else {
                continue;
            };
            if usable {
                *place = Some(id);
            } else {
                eprintln!("[glacierpane-host] Not the id of a browser extension: “{id}”");
            }
        }
        (e != Self::default()).then_some(e)
    }
}

/// Kinds of data (D-079) the app has chosen: `--autofill=login,card`; without it only the login.
pub fn kinds_from_args(args: impl Iterator<Item = String>) -> Vec<String> {
    args.filter_map(|a| a.strip_prefix("--autofill=").map(|k| k.split(',').map(str::to_owned).collect())).last().unwrap_or_else(|| vec!["login".to_owned()])
}

/// The kind a field belongs to; `None`: no such field. As in the specification (`AutofillField`).
fn kind_of(field: &str) -> Option<&'static str> {
    Some(match field {
        "username" | "password" => "login",
        "oneTimeCode" => "code",
        "name" | "givenName" | "familyName" | "organization" | "email" | "phone" | "street" | "street2" | "postalCode" | "city" | "region" | "country" => "address",
        "cardNumber" | "cardHolder" | "cardExpiry" | "cardExpiryMonth" | "cardExpiryYear" | "cardCode" => "card",
        _ => {
            let name = field.strip_prefix("custom:")?;
            ((1..=64).contains(&name.len()) && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))).then_some("custom")?
        }
    })
}

/// Kind and fields of a message: known, all of one kind, and chosen by the app.
fn requested<'a>(m: &'a Value, chosen: &[String]) -> Option<(&'static str, Vec<&'a str>)> {
    let fields: Vec<&str> = m.get("fields")?.as_array()?.iter().filter_map(Value::as_str).take(20).collect();
    let kind = kind_of(fields.first()?)?;
    (chosen.iter().any(|k| k == kind) && fields.iter().all(|f| kind_of(f) == Some(kind))).then_some((kind, fields))
}

/// Name of the bridge in the browser: the id of the app, with the characters that browsers allow there. The same rule
/// as `nativeName` in dev/browser.mjs.
fn native_name(app: &str) -> String {
    app.chars().map(|c| c.to_ascii_lowercase()).map(|c| if c.is_ascii_alphanumeric() || c == '.' { c } else { '_' }).collect()
}

/// How long the app may take for suggestions.
const WAIT_SUGGESTION: Duration = Duration::from_millis(800);
/// Chosen entry: how long to wait before the window appears (e.g. locked).
const WAIT_ENTRY: Duration = Duration::from_millis(1500);
/// Choice in the app (possibly after unlocking).
const WAIT_CHOICE: Duration = Duration::from_secs(600);

#[derive(Default)]
pub struct AutofillState {
    /// Id of the app if it has a browser extension.
    pub app: Option<String>,
    /// Kinds of data the app has chosen (D-079).
    pub kinds: Vec<String>,
    opened: HashMap<String, mpsc::Sender<Value>>,
}

/// Register the bridge, listen, announce. Errors only go to the log: the app runs without it too.
pub fn start(app: &AppHandle, id: &str, extension: &Extension) {
    if let Err(e) = register(id, extension) {
        eprintln!("[glacierpane-host] registering the browser extension: {e}");
    }
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => return eprintln!("[glacierpane-host] Autofill: {e}"),
    };
    let Ok(port) = listener.local_addr().map(|a| a.port()) else { return };
    let secret = random();
    // The bridge answers only these extensions.
    let ids: Vec<&str> = [&extension.firefox, &extension.chrome].into_iter().flatten().map(String::as_str).collect();
    let file = folder().join(id);
    if let Err(e) = std::fs::create_dir_all(folder()).and_then(|_| only_user(&file, &format!("{port} {secret}\n{}\n", ids.join(" ")))) {
        return eprintln!("[glacierpane-host] Autofill: {}: {e}", file.display());
    }
    if let Ok(mut z) = app.state::<Mutex<AutofillState>>().lock() {
        z.app = Some(id.to_owned());
    }
    let app = app.clone();
    std::thread::spawn(move || {
        for v in listener.incoming().flatten() {
            let (app, secret) = (app.clone(), secret.clone());
            std::thread::spawn(move || {
                if let Err(e) = operate(&app, v, &secret) {
                    eprintln!("[glacierpane-host] Autofill: {e}");
                }
            });
        }
    });
}

/// Folder of the registrations (only for the user).
pub fn folder() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(std::env::temp_dir).join("glacierpane-autofill")
}

fn operate(app: &AppHandle, s: TcpStream, secret: &str) -> Result<(), String> {
    s.set_read_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    let mut one = BufReader::new(s.try_clone().map_err(|e| e.to_string())?);
    let mut row = String::new();
    one.read_line(&mut row).map_err(|e| e.to_string())?;
    if row.trim() != secret {
        return Err("wrong secret".into());
    }
    row.clear();
    one.read_line(&mut row).map_err(|e| e.to_string())?;
    let reply = answer(app, &row);
    let mut s = s;
    writeln!(s, "{reply}").map_err(|e| e.to_string())
}

/// Check a message of the bridge, pass it to the page, wait for the app.
fn answer(app: &AppHandle, row: &str) -> Value {
    let Ok(m) = serde_json::from_str::<Value>(row) else { return json!({"kind": "error", "message": "not JSON"}) };
    let kind = m.get("kind").and_then(Value::as_str).unwrap_or("");
    let domain = m.get("domain").and_then(Value::as_str).filter(|d| !d.is_empty() && d.len() <= 256 && !d.contains(char::is_whitespace));
    let Some(domain) = domain else { return json!({"kind": "error", "message": "domain is missing"}) };
    let chosen = app.state::<Mutex<AutofillState>>().lock().map(|z| z.kinds.clone()).unwrap_or_default();
    let Some((data, fields)) = requested(&m, &chosen) else { return json!({"kind": "none"}) };
    let entry = m.get("entry").and_then(Value::as_str).filter(|e| !e.is_empty() && e.len() <= 256);
    let question = match kind {
        "query" => true,
        "request" => false,
        _ => return json!({"kind": "error", "message": "unknown kind"}),
    };

    static NR: AtomicU64 = AtomicU64::new(1);
    let request = format!("b{}-{}", NR.fetch_add(1, Ordering::Relaxed), &random()[..8]);
    let (tx, rx) = mpsc::channel();
    if let Ok(mut z) = app.state::<Mutex<AutofillState>>().lock() {
        z.opened.insert(request.clone(), tx);
    }
    let mut req = json!({"request": request, "target": {"domain": domain}, "kind": data, "fields": fields});
    if question {
        req["question"] = true.into();
    } else if let Some(e) = entry {
        req["entry"] = e.into();
    }
    let _ = app.emit("gp:autofill", req);

    let window = app.get_webview_window("main");
    let was_hidden = window.as_ref().is_some_and(|f| !f.is_visible().unwrap_or(true));
    let mut shown = false;
    let result = if question {
        rx.recv_timeout(WAIT_SUGGESTION).ok()
    } else {
        // Chosen entry: first wait briefly (if unlocked the app answers at once), otherwise show right away.
        let first = if entry.is_some() { rx.recv_timeout(WAIT_ENTRY).ok() } else { None };
        first.or_else(|| {
            crate::tray::show_window(app);
            shown = true;
            rx.recv_timeout(WAIT_CHOICE).ok()
        })
    };
    if let Ok(mut z) = app.state::<Mutex<AutofillState>>().lock() {
        z.opened.remove(&request);
    }
    // If the app was in the tray, send it back there: the user wants to return to the browser.
    if shown
        && was_hidden
        && let Some(f) = &window
    {
        let _ = f.hide();
    }
    let mut reply = result.unwrap_or_else(|| if question { json!({"kind": "offer", "entries": []}) } else { json!({"kind": "cancel"}) });
    reply["app"] = json!({"name": app.package_info().name.clone(), "title": title(app), "icon": symbol(app)});
    reply
}

/// Name of the app (window title), otherwise that of the host.
fn title(app: &AppHandle) -> String {
    app.get_webview_window("main").and_then(|f| f.title().ok()).filter(|t| !t.is_empty()).unwrap_or_else(|| app.package_info().name.clone())
}

/// Icon of the app as a data: address (for the suggestions in the browser).
fn symbol(app: &AppHandle) -> Value {
    let png = app.state::<Mutex<crate::tray::TrayState>>().lock().ok().and_then(|z| z.symbol.clone());
    png.map(|p| format!("data:image/png;base64,{}", base64(&p)).into()).unwrap_or(Value::Null)
}

/// The app's reply (via the page): `offer` with `entries`, `fill` with values or `cancel`.
#[tauri::command]
pub fn gp_autofill_reply(
    state: State<'_, Mutex<AutofillState>>,
    request: String,
    kind: String,
    entries: Option<Value>,
    values: Option<HashMap<String, String>>,
) -> Result<(), String> {
    let tx = state.lock().map_err(|e| e.to_string())?.opened.remove(&request).ok_or("expired: the request is no longer valid")?;
    let reply = match kind.as_str() {
        "offer" => json!({"kind": "offer", "entries": entries.unwrap_or_else(|| json!([]))}),
        "fill" => json!({"kind": "fill", "values": values.unwrap_or_default()}),
        _ => json!({"kind": "cancel"}),
    };
    tx.send(reply).map_err(|_| "expired: the request is no longer valid".to_owned())
}

/// `autofill.status`: available = the app has a browser extension; enabled = the extension has been in touch at least
/// once (the bridge then leaves a marker).
#[tauri::command]
pub fn gp_autofill_status(state: State<'_, Mutex<AutofillState>>) -> Value {
    let app = state.lock().ok().and_then(|z| z.app.clone());
    json!({"available": app.is_some(), "enabled": app.is_some_and(|id| folder().join(format!(".{id}.extension")).exists())})
}

#[tauri::command]
pub fn gp_autofill_there(state: State<'_, Mutex<AutofillState>>) -> bool {
    state.lock().is_ok_and(|z| z.app.is_some())
}

// --- Registering the bridge with the browser --------------------------------------------------------

fn bridge() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let name = if cfg!(windows) { "glacierpane-browser.exe" } else { "glacierpane-browser" };
    let p = exe.parent().ok_or("no folder")?.join(name);
    p.is_file().then_some(p).ok_or_else(|| format!("{name} is missing next to the host"))
}

/// Manifest for Native Messaging; `allowed`: field and value that name the extension.
fn manifest(name: &str, path: &Path, allowed: (&str, String)) -> String {
    let mut m = json!({
        "name": name,
        "description": format!("Fills data from {name} into the browser"),
        "path": path.to_string_lossy(),
        "type": "stdio",
    });
    m[allowed.0] = json!([allowed.1]);
    serde_json::to_string_pretty(&m).expect("JSON")
}

/// Manifests for Firefox and for the Chrome browsers, as far as the app has an extension there.
fn manifests(name: &str, path: &Path, e: &Extension) -> (Option<String>, Option<String>) {
    (
        e.firefox.as_ref().map(|id| manifest(name, path, ("allowed_extensions", id.clone()))),
        e.chrome.as_ref().map(|id| manifest(name, path, ("allowed_origins", format!("chrome-extension://{id}/")))),
    )
}

/// Write only if something changes (the host starts often).
fn write_if_different(file: &Path, content: &str) -> Result<(), String> {
    if std::fs::read_to_string(file).ok().as_deref() == Some(content) {
        return Ok(());
    }
    if let Some(o) = file.parent() {
        std::fs::create_dir_all(o).map_err(|e| format!("{}: {e}", o.display()))?;
    }
    std::fs::write(file, content).map_err(|e| format!("{}: {e}", file.display()))
}

#[cfg(not(windows))]
fn register(app: &str, extension: &Extension) -> Result<(), String> {
    let name = native_name(app);
    let (firefox, chrome) = manifests(&name, &bridge()?, extension);
    let home = PathBuf::from(std::env::var_os("HOME").ok_or("no home directory")?);
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".config"));
    let file = format!("{name}.json");
    if let Some(m) = firefox {
        // Firefox (even if it never ran: the folder is unambiguous); newer versions also under ~/.config/mozilla.
        write_if_different(&home.join(".mozilla/native-messaging-hosts").join(&file), &m)?;
        if config.join("mozilla").is_dir() {
            write_if_different(&config.join("mozilla/native-messaging-hosts").join(&file), &m)?;
        }
    }
    if let Some(m) = chrome {
        // Chrome browsers: only those that exist.
        for b in ["google-chrome", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge", "vivaldi"] {
            let o = config.join(b);
            if o.is_dir() {
                write_if_different(&o.join("NativeMessagingHosts").join(&file), &m)?;
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn register(app: &str, extension: &Extension) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let name = native_name(app);
    let (firefox, chrome) = manifests(&name, &bridge()?, extension);
    let base = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA is missing")?).join("glacierpane").join("native-messaging");
    for (kind, content, browsers) in [
        ("firefox", firefox, &["Mozilla"][..]),
        ("chrome", chrome, &["Google\\Chrome", "Chromium", "Microsoft\\Edge", "BraveSoftware\\Brave-Browser"][..]),
    ] {
        let Some(content) = content else { continue };
        let file = base.join(format!("{name}.{kind}.json"));
        write_if_different(&file, &content)?;
        for browser in browsers {
            let key = format!("HKCU\\Software\\{browser}\\NativeMessagingHosts\\{name}");
            let _ = std::process::Command::new("reg")
                .args(["add", &key, "/ve", "/t", "REG_SZ", "/d", &file.to_string_lossy(), "/f"])
                .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
    Ok(())
}

// --- Helpers -----------------------------------------------------------------------------------------

#[cfg(unix)]
fn only_user(path: &Path, content: &str) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    f.write_all(content.as_bytes())
}

#[cfg(not(unix))]
fn only_user(path: &Path, content: &str) -> std::io::Result<()> {
    std::fs::write(path, content)
}

fn random() -> String {
    use std::hash::{BuildHasher, Hasher};
    (0..2)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
            h.write_u32(std::process::id() ^ i);
            format!("{:016x}", h.finish())
        })
        .collect()
}

fn base64(data: &[u8]) -> String {
    const Z: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { Z[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_from_the_start_options() {
        let read = |a: &[&str]| Extension::from_args(a.iter().map(|s| (*s).to_owned()));
        assert_eq!(read(&["host", "--app-id", "a.b"]), None);
        let chrome = "knfpmbgncojoldnmoaaljlcnkmaoekmb";
        let both = read(&["--browser-firefox={1-2}", &format!("--browser-chrome={chrome}")]).unwrap();
        assert_eq!(both, Extension { firefox: Some("{1-2}".into()), chrome: Some(chrome.into()) });
        assert_eq!(read(&["--browser-chrome=too-short", "--browser-firefox="]), None);
    }

    #[test]
    fn only_kinds_the_app_has_chosen() {
        let kinds = |a: &[&str]| kinds_from_args(a.iter().map(|s| (*s).to_owned()));
        assert_eq!(kinds(&["host", "--browser-chrome=x"]), ["login"]);
        assert_eq!(kinds(&["--autofill=login,card"]), ["login", "card"]);
        let chosen = kinds(&["--autofill=login,custom"]);
        let ask = |fields: Value| requested(&json!({"fields": fields}), &chosen).map(|(k, f)| (k, f.len()));
        assert_eq!(ask(json!(["username", "password"])), Some(("login", 2)));
        assert_eq!(ask(json!(["custom:article"])), Some(("custom", 1)));
        for not in [json!(["cardNumber"]), json!(["username", "custom:a"]), json!(["pin"]), json!(["custom:"]), json!([])] {
            assert_eq!(ask(not.clone()), None, "{not}");
        }
    }

    #[test]
    fn every_app_registers_its_own_bridge() {
        assert_eq!(native_name("io.github.ze_developer.My-App"), "io.github.ze_developer.my_app");
        let e = Extension { firefox: Some("{1}".into()), chrome: None };
        let (firefox, chrome) = manifests("a.b", Path::new("/x/bridge"), &e);
        let m: Value = serde_json::from_str(&firefox.unwrap()).unwrap();
        assert_eq!((m["name"].as_str(), m["allowed_extensions"][0].as_str()), (Some("a.b"), Some("{1}")));
        assert!(chrome.is_none());
    }

    #[test]
    fn base64_as_usual() {
        assert_eq!(super::base64(b""), "");
        assert_eq!(super::base64(b"f"), "Zg==");
        assert_eq!(super::base64(b"fo"), "Zm8=");
        assert_eq!(super::base64(b"foo"), "Zm9v");
        assert_eq!(super::base64(b"foobar"), "Zm9vYmFy");
    }
}
