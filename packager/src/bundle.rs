//! Finish the app bundle: launcher, `glacierpane/` and `icons/` in addition to the `app/` folder the SDK has delivered
//! (docs/DISTRIBUTION.md, section 4).

use crate::job::Job;
use crate::check;
use crate::licenses;
use std::path::Path;

pub const ICON_SIZES: [u32; 5] = [32, 48, 64, 128, 256];
const STANDARD_ICON: &[u8] = include_bytes!("../../variants/web/src-tauri/icons/icon.png");

pub fn complete(a: &Job) -> Result<(), String> {
    let b = &a.bundle;
    let program = b.join(&a.start[0]);
    if !program.is_file() {
        return Err(format!("{} is missing in the bundle", program.display()));
    }
    folder(&b.join("glacierpane"))?;
    folder(&b.join("icons"))?;
    let windows = check::for_windows(&a.format);
    let exe = if windows { ".exe" } else { "" };
    // Audio: client audio of the host (D-030); browser: bridge for the extension (D-057).
    let always = ["glacierpane-host", "glacierpane-audio", "glacierpane-browser"];
    let programs: Vec<&str> = always.into_iter().chain(a.programs.iter().map(String::as_str).filter(|p| !always.contains(p))).collect();
    for name in &programs {
        copy(&a.parts.join(format!("{name}{exe}")), &b.join(format!("glacierpane/{name}{exe}")))?;
    }
    // Built with mingw, the host loads WebView2 via this DLL; the Microsoft compiler links it in.
    if check::build_kind(&a.format) == Some("mingw") {
        copy(&a.parts.join("WebView2Loader.dll"), &b.join("glacierpane/WebView2Loader.dll"))?;
    }
    let mut details = serde_json::to_value(&a.details).expect("the details are JSON");
    if let Some(kind) = check::build_kind(&a.format) {
        details["build-kind"] = kind.into();
    }
    write(&b.join("glacierpane/app.json"), serde_json::to_string_pretty(&details).expect("JSON").as_bytes())?;
    licenses::write(a, &programs)?;
    if windows { launcher_windows(a)? } else { start_script(a)? }
    icons(a)
}

/// Linux, macOS: a small shell script. Paths in the start command have been checked (`Job::check`).
fn start_script(a: &Job) -> Result<(), String> {
    let parts: Vec<String> = a.start.iter().map(|s| if s.starts_with('-') { s.clone() } else { format!("\"$here/{s}\"") }).collect();
    let script = format!("#!/bin/sh\nhere=$(dirname \"$(readlink -f \"$0\")\")\nexec {} \"$@\"\n", parts.join(" "));
    write(&a.bundle.join(a.details.short_name()), script.as_bytes())
}

/// Windows: the exe from `launcher/` and the file that tells it what to start.
fn launcher_windows(a: &Job) -> Result<(), String> {
    let parts: Vec<String> = a.start.iter().map(|s| s.replace('/', "\\")).collect();
    write(&a.bundle.join("glacierpane/start.txt"), parts.join("\n").as_bytes())?;
    copy(&a.parts.join("glacierpane-launcher.exe"), &a.bundle.join(format!("{}.exe", a.details.short_name())))
}

fn icons(a: &Job) -> Result<(), String> {
    let picture = match &a.details.icon {
        Some(p) => image::open(p).map_err(|e| format!("Icon {}: {e} (expected: PNG)", p.display()))?,
        None => image::load_from_memory(STANDARD_ICON).expect("Standard-Icon"),
    };
    for g in ICON_SIZES {
        // `resize` keeps the aspect ratio; the rest stays transparent.
        let small = picture.resize(g, g, image::imageops::FilterType::Lanczos3).to_rgba8();
        let mut surface = image::RgbaImage::new(g, g);
        let (x, y) = ((g - small.width()) / 2, (g - small.height()) / 2);
        image::imageops::overlay(&mut surface, &small, x.into(), y.into());
        let target = a.bundle.join(format!("icons/{g}.png"));
        surface.save(&target).map_err(|e| format!("{}: {e}", target.display()))?;
    }
    Ok(())
}

pub fn folder(p: &Path) -> Result<(), String> {
    std::fs::create_dir_all(p).map_err(|e| format!("{}: {e}", p.display()))
}

pub fn write(p: &Path, content: &[u8]) -> Result<(), String> {
    std::fs::write(p, content).map_err(|e| format!("{}: {e}", p.display()))
}

fn copy(from: &Path, after: &Path) -> Result<(), String> {
    std::fs::copy(from, after).map(|_| ()).map_err(|e| format!("{}: {e}", from.display()))
}

/// All files and folders under `base`, paths relative with “/”, folders before their content, sorted.
pub fn content(base: &Path) -> Result<(Vec<String>, Vec<String>), String> {
    let (mut files, mut subfolder) = (Vec::new(), Vec::new());
    collect(base, "", &mut files, &mut subfolder)?;
    Ok((files, subfolder))
}

fn collect(base: &Path, rel: &str, files: &mut Vec<String>, subfolder: &mut Vec<String>) -> Result<(), String> {
    let place = base.join(rel);
    let f = |e: std::io::Error| format!("{}: {e}", place.display());
    let mut entries = std::fs::read_dir(&place).map_err(f)?.collect::<Result<Vec<_>, _>>().map_err(f)?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for e in entries {
        let name = e.file_name().into_string().map_err(|n| format!("{}: the file name is not UTF-8", n.display()))?;
        let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        let kind = e.file_type().map_err(f)?;
        if kind.is_dir() {
            subfolder.push(r.clone());
            collect(base, &r, files, subfolder)?;
        } else if kind.is_file() {
            files.push(r);
        } else {
            return Err(format!("{r}: only files and folders are allowed in the bundle"));
        }
    }
    Ok(())
}
