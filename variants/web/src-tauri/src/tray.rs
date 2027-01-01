//! Icon of the app in the notification area (`tray.set`, `window.hide`, `tray.select`).
//!
//! Left click shows the window, right click opens the menu; the choice goes to the page as `gp:tray` (→ `tray.select`).
//! On Linux via StatusNotifierItem (`ksni`; KDE, GNOME with the “AppIndicator” extension), otherwise via Tauri's tray.

use std::sync::Mutex;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Deserialize, Clone, Debug)]
pub struct TrayEntry {
    pub id: Option<String>,
    pub label: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub separator: bool,
}

/// Icon (PNG) of the app, remembered from `gp_symbol`; and the running tray.
#[derive(Default)]
pub struct TrayState {
    pub symbol: Option<Vec<u8>>,
    visible: bool,
    #[cfg(target_os = "linux")]
    handle: Option<ksni::blocking::Handle<Linux>>,
    #[cfg(not(target_os = "linux"))]
    icon: Option<tauri::tray::TrayIcon>,
}

/// Show the window, restore it from minimized and bring it to the front.
pub fn show_window(app: &AppHandle) {
    if let Some(f) = app.get_webview_window("main") {
        let _ = f.show();
        let _ = f.unminimize();
        let _ = f.set_focus();
    }
}

#[tauri::command]
pub fn gp_hide(app: AppHandle, state: State<'_, Mutex<TrayState>>) {
    let visible = state.lock().map(|z| z.visible).unwrap_or(false);
    if let Some(f) = app.get_webview_window("main") {
        // Without an icon the app would no longer be reachable: then only minimize.
        let _ = if visible { f.hide() } else { f.minimize() };
    }
}

#[tauri::command]
pub fn gp_tray(app: AppHandle, state: State<'_, Mutex<TrayState>>, visible: bool, tooltip: Option<String>, entries: Vec<TrayEntry>) -> Result<(), String> {
    let mut z = state.lock().map_err(|e| e.to_string())?;
    let title = tooltip.unwrap_or_else(|| app.package_info().name.clone());
    if !visible {
        remove(&mut z);
        return Ok(());
    }
    set(&app, &mut z, title, entries)?;
    z.visible = true;
    Ok(())
}

// --- Linux: StatusNotifierItem ---------------------------------------------------------------------

#[cfg(target_os = "linux")]
pub struct Linux {
    app: AppHandle,
    title: String,
    entries: Vec<TrayEntry>,
    symbol: Vec<ksni::Icon>,
}

#[cfg(target_os = "linux")]
impl ksni::Tray for Linux {
    fn id(&self) -> String {
        self.app.config().identifier.clone()
    }
    fn title(&self) -> String {
        self.title.clone()
    }
    fn tool_tip(&self) -> ksni::ToolTip {
        ksni::ToolTip { title: self.title.clone(), ..Default::default() }
    }
    fn icon_name(&self) -> String {
        if self.symbol.is_empty() { "application-x-executable".into() } else { String::new() }
    }
    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        self.symbol.clone()
    }
    fn activate(&mut self, _x: i32, _y: i32) {
        show_window(&self.app);
    }
    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        use ksni::menu::StandardItem;
        self.entries
            .iter()
            .map(|e| {
                if e.separator {
                    return ksni::MenuItem::Separator;
                }
                let id = e.id.clone().unwrap_or_default();
                StandardItem {
                    label: e.label.clone().unwrap_or_default().replace('_', "__"),
                    enabled: !e.disabled,
                    activate: Box::new(move |t: &mut Self| {
                        let _ = t.app.emit("gp:tray", id.clone());
                    }),
                    ..Default::default()
                }
                .into()
            })
            .collect()
    }
}

/// PNG → ARGB32 (network byte order), as StatusNotifierItem wants it.
#[cfg(target_os = "linux")]
fn pixmap(png: &[u8]) -> Vec<ksni::Icon> {
    let Ok(image) = tauri::image::Image::from_bytes(png) else { return Vec::new() };
    let data = image.rgba().chunks_exact(4).flat_map(|p| [p[3], p[0], p[1], p[2]]).collect();
    vec![ksni::Icon { width: image.width() as i32, height: image.height() as i32, data }]
}

#[cfg(target_os = "linux")]
fn set(app: &AppHandle, z: &mut TrayState, title: String, entries: Vec<TrayEntry>) -> Result<(), String> {
    use ksni::blocking::TrayMethods;
    let symbol = z.symbol.as_deref().map(pixmap).unwrap_or_default();
    if let Some(h) = &z.handle
        && !h.is_closed()
    {
        h.update(move |t: &mut Linux| {
            t.title = title;
            t.entries = entries;
            t.symbol = symbol;
        });
        return Ok(());
    }
    let tray = Linux { app: app.clone(), title, entries, symbol };
    // Without a service for tray icons (GNOME without the extension) this is an error: the app is told.
    z.handle = Some(tray.spawn().map_err(|e| format!("Tray icon does not work: {e}"))?);
    Ok(())
}

#[cfg(target_os = "linux")]
fn remove(z: &mut TrayState) {
    if let Some(h) = z.handle.take() {
        let _ = h.shutdown().wait();
    }
    z.visible = false;
}

// --- Windows, macOS: Tauri's tray -----------------------------------------------------------------

#[cfg(not(target_os = "linux"))]
fn set(app: &AppHandle, z: &mut TrayState, title: String, entries: Vec<TrayEntry>) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let m = Menu::new(app).map_err(|e| e.to_string())?;
    for e in &entries {
        if e.separator {
            m.append(&PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        } else {
            let id = e.id.clone().unwrap_or_default();
            let item = MenuItem::with_id(app, id, e.label.clone().unwrap_or_default(), !e.disabled, None::<&str>).map_err(|e| e.to_string())?;
            m.append(&item).map_err(|e| e.to_string())?;
        }
    }
    if let Some(icon) = &z.icon {
        icon.set_menu(Some(m)).map_err(|e| e.to_string())?;
        icon.set_tooltip(Some(&title)).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let mut b = TrayIconBuilder::with_id("glacierpane")
        .menu(&m)
        .tooltip(&title)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| {
            let _ = app.emit("gp:tray", ev.id().0.clone());
        })
        .on_tray_icon_event(|icon, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                show_window(icon.app_handle());
            }
        });
    if let Some(png) = &z.symbol
        && let Ok(image) = tauri::image::Image::from_bytes(png)
    {
        b = b.icon(image.to_owned());
    } else if let Some(image) = app.default_window_icon() {
        b = b.icon(image.clone());
    }
    z.icon = Some(b.build(app).map_err(|e| e.to_string())?);
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn remove(z: &mut TrayState) {
    if let Some(icon) = z.icon.take() {
        let _ = icon.set_visible(false);
    }
    z.visible = false;
}
