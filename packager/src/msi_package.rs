//! msi package from the app bundle (Windows 10 and 11). Does not need WiX.
//!
//! It is installed for the logged-in user into `%LOCALAPPDATA%\Programs\<id>\`, i.e. without administrator rights, plus
//! an entry in the start menu. It is uninstalled via “Apps” in the settings.
//!
//! Every build gets a new product code, the upgrade code depends only on the app id. So before installing Windows
//! removes every other version of the app – older, newer, and the same version built again.
//!
//! Tables and sequences: learn.microsoft.com/windows/win32/msi/database-tables

use crate::job::Job;
use crate::bundle::{content, folder};
use crate::check;
use msi::{Column, Insert, LanguageId, Package, PackageType, Value};
use std::collections::BTreeMap;
use std::io::{Cursor, Read, Seek, Write};
use std::path::PathBuf;
use uuid::Uuid;

/// Namespace for ids that must be the same in every build. Never change it: otherwise Windows does not recognize
/// installed apps.
const NAMESPACE: Uuid = Uuid::from_u128(0x7d0c_5f1e_3b7a_4c52_9a64_1f8e_2d90_b6a3);
const KABINETT: &str = "data.cab";
const ICON: &str = "app.ico";
/// Microsoft's small setup for WebView2 (loads the rest from the internet); the packager puts it with the parts
/// (`run.rs`).
pub const WEBVIEW2_SETUP: &str = "MicrosoftEdgeWebview2Setup.exe";
/// This is how an installed WebView2 is recognized (Microsoft: “Distribute your app and the WebView2 Runtime”).
const WEBVIEW2_KEY: &str = r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

pub fn build(a: &Job) -> Result<PathBuf, String> {
    let kind = check::build_kind(&a.format).ok_or("msi: unknown build kind")?;
    let arch = match (kind, std::env::consts::ARCH) {
        ("mingw", _) | (_, "x86_64") => "x64",
        (_, "aarch64") => "arm64",
        (_, s) => return Err(format!("msi: processor {s} is not supported")),
    };
    folder(&a.output)?;
    let file = a.output.join(format!("{}-{}.{arch}-{kind}.msi", a.details.short_name(), a.details.version));
    // First write completely, then rename: never half a package under the final name.
    let part = file.with_extension("msi.part");
    let f = std::fs::File::options().read(true).write(true).create(true).truncate(true).open(&part);
    let f = f.map_err(|e| format!("{}: {e}", part.display()))?;
    write(a, arch, f)?;
    std::fs::rename(&part, &file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(file)
}

/// A file in the package; it is called `key` in the tables and in the cabinet.
struct File {
    key: String,
    path: String,
    folder: String,
    size: i32,
}

fn write<F: Read + Write + Seek>(a: &Job, arch: &str, target: F) -> Result<(), String> {
    let on = &a.details;
    let io = |e: std::io::Error| format!("msi: {e}");
    let short = on.short_name();
    let id = |kind: &str| Uuid::new_v5(&NAMESPACE, format!("{kind}:{}", on.id).as_bytes());

    let mut p = Package::create(PackageType::Installer, target).map_err(io)?;
    let charset = if fits_in_1252(&format!("{}{}", on.name, on.description.as_deref().unwrap_or(""))) {
        msi::CodePage::Windows1252
    } else {
        msi::CodePage::Utf8
    };
    p.set_database_codepage(charset);
    let s = p.summary_info_mut();
    s.set_codepage(charset);
    s.set_title("Installation Database");
    s.set_subject(&on.name);
    s.set_author(vendor(&on.id));
    s.set_uuid(Uuid::new_v4());
    s.set_arch(arch);
    s.set_languages(&[LanguageId::from_id(ENGLISH_US as u16)]);
    s.set_creating_application("Glacierpane packager");
    s.set_comments(build_kind_text(a));
    s.set_creation_time_to_now();
    s.set_page_count(500); // Windows Installer 5 (from Windows 7), required for arm64, allowed for x64
    s.set_word_count(2 | 8); // 2 = compressed, 8 = without administrator rights

    // --- Folders and files ----------------------------------------------------
    let (paths, subfolder) = content(&a.bundle)?;
    let mut folder_key = BTreeMap::from([(String::new(), "APPFOLDER".to_owned())]);
    let mut directories: Vec<Vec<Value>> = vec![
        vec![text("TARGETDIR"), Value::Null, text("SourceDir")],
        vec![text("LocalAppDataFolder"), text("TARGETDIR"), text(".")],
        vec![text("ProgramMenuFolder"), text("TARGETDIR"), text(".")],
        vec![text("PROGRAMS"), text("LocalAppDataFolder"), text("Programs")],
        vec![text("APPFOLDER"), text("PROGRAMS"), text(&format!("GLACIERPANE|{}", on.id))],
    ];
    for (i, o) in subfolder.iter().enumerate() {
        let (parent, name) = o.rsplit_once('/').unwrap_or(("", o));
        let key = format!("FOLDER{i}");
        directories.push(vec![text(&key), text(&folder_key[parent]), text(&format!("ORD{i}|{name}"))]);
        folder_key.insert(o.clone(), key);
    }
    let mut files = Vec::new();
    for (i, path) in paths.into_iter().enumerate() {
        let parent = path.rsplit_once('/').map_or("", |(e, _)| e);
        let meta = std::fs::metadata(a.bundle.join(&path)).map_err(|e| format!("{path}: {e}"))?;
        let size = i32::try_from(meta.len()).map_err(|_| format!("{path}: too large for an msi (over 2 GB)"))?;
        files.push(File { key: format!("FILE{i}"), folder: folder_key[parent].clone(), path, size });
    }

    // --- Tables -----------------------------------------------------------------
    table(&mut p, "Directory", vec![
        Column::build("Directory").primary_key().id_string(72),
        Column::build("Directory_Parent").nullable().id_string(72),
        Column::build("DefaultDir").localizable().string(255),
    ], directories)?;

    const COMPONENT_64BIT: i32 = 256;
    const KEY_IS_REGISTRY: i32 = 4;
    let mut components: Vec<Vec<Value>> = files
        .iter()
        .map(|d| vec![
            text(&component(d)),
            Uuid::new_v5(&id("component"), d.path.as_bytes()).into(),
            text(&d.folder),
            COMPONENT_64BIT.into(),
            Value::Null,
            text(&d.key),
        ])
        .collect();
    components.push(vec![
        text("K_START_MENU"),
        id("start-menu").into(),
        text("APPFOLDER"),
        (COMPONENT_64BIT | KEY_IS_REGISTRY).into(),
        Value::Null,
        text("R_START_MENU"),
    ]);
    let parts: Vec<Vec<Value>> = components.iter().map(|k| vec![text("App"), k[0].clone()]).collect();
    table(&mut p, "Component", vec![
        Column::build("Component").primary_key().id_string(72),
        Column::build("ComponentId").nullable().category(msi::Category::Guid).string(38),
        Column::build("Directory_").id_string(72),
        Column::build("Attributes").int16(),
        Column::build("Condition").nullable().string(255),
        Column::build("KeyPath").nullable().id_string(72),
    ], components)?;
    table(&mut p, "Feature", vec![
        Column::build("Feature").primary_key().id_string(38),
        Column::build("Feature_Parent").nullable().id_string(38),
        Column::build("Title").nullable().localizable().text_string(64),
        Column::build("Description").nullable().localizable().text_string(255),
        Column::build("Display").nullable().int16(),
        Column::build("Level").int16(),
        Column::build("Directory_").nullable().id_string(72),
        Column::build("Attributes").int16(),
    ], vec![vec![text("App"), Value::Null, Value::Null, Value::Null, 1.into(), 1.into(), Value::Null, 0.into()]])?;
    table(&mut p, "FeatureComponents", vec![
        Column::build("Feature_").primary_key().id_string(38),
        Column::build("Component_").primary_key().id_string(72),
    ], parts)?;
    table(&mut p, "File", vec![
        Column::build("File").primary_key().id_string(72),
        Column::build("Component_").id_string(72),
        Column::build("FileName").localizable().string(255),
        Column::build("FileSize").int32(),
        Column::build("Version").nullable().string(72),
        Column::build("Language").nullable().string(20),
        Column::build("Attributes").nullable().int16(),
        Column::build("Sequence").int16(),
    ], files.iter().zip(1i32..).map(|(d, n)| vec![
        text(&d.key),
        text(&component(d)),
        text(&format!("{}|{}", short_filename(n, &d.path), d.path.rsplit('/').next().unwrap_or(&d.path))),
        d.size.into(),
        Value::Null,
        Value::Null,
        Value::Null,
        n.into(),
    ]).collect())?;
    table(&mut p, "Media", vec![
        Column::build("DiskId").primary_key().int16(),
        Column::build("LastSequence").int16(),
        Column::build("DiskPrompt").nullable().localizable().text_string(64),
        Column::build("Cabinet").nullable().string(255),
        Column::build("VolumeLabel").nullable().string(32),
        Column::build("Source").nullable().string(72),
    ], vec![vec![1.into(), (files.len() as i32).into(), Value::Null, text(&format!("#{KABINETT}")), Value::Null, Value::Null]])?;
    const HKEY_CURRENT_USER: i32 = 1;
    table(&mut p, "Registry", vec![
        Column::build("Registry").primary_key().id_string(72),
        Column::build("Root").int16(),
        Column::build("Key").localizable().string(255),
        Column::build("Name").nullable().localizable().string(255),
        Column::build("Value").nullable().localizable().string(0),
        Column::build("Component_").id_string(72),
    ], [vec![text("R_START_MENU"), HKEY_CURRENT_USER.into(), text(&format!("Software\\{}", on.id)), text("installed"), text("#1"), text("K_START_MENU")]]
        .into_iter()
        .chain(filetypes(on).into_iter().enumerate().map(|(i, (key, name, value))| {
            vec![text(&format!("R_TYPE{i}")), HKEY_CURRENT_USER.into(), text(&key), name.map_or(Value::Null, |n| text(&n)), if value.is_empty() { Value::Null } else { text(&value) }, text("K_START_MENU")]
        }))
        .collect())?;
    table(&mut p, "Shortcut", vec![
        Column::build("Shortcut").primary_key().id_string(72),
        Column::build("Directory_").id_string(72),
        Column::build("Name").localizable().string(128),
        Column::build("Component_").id_string(72),
        Column::build("Target").string(72),
        Column::build("Arguments").nullable().string(255),
        Column::build("Description").nullable().localizable().text_string(255),
        Column::build("Hotkey").nullable().int16(),
        Column::build("Icon_").nullable().id_string(72),
        Column::build("IconIndex").nullable().int16(),
        Column::build("ShowCmd").nullable().int16(),
        Column::build("WkDir").nullable().id_string(72),
    ], vec![vec![
        text("V_START_MENU"),
        text("ProgramMenuFolder"),
        text(&format!("APP|{}", filename(&on.name))),
        text("K_START_MENU"),
        text(&format!("[APPFOLDER]{short}.exe")),
        Value::Null,
        on.description.as_deref().map_or(Value::Null, |b| text(&b.chars().take(255).collect::<String>())),
        Value::Null,
        text(ICON),
        0.into(),
        Value::Null,
        text("APPFOLDER"),
    ]])?;
    table(&mut p, "Icon", vec![
        Column::build("Name").primary_key().id_string(72),
        Column::build("Data").binary(),
    ], vec![vec![text(ICON), Value::Binary]])?;

    // Find all other versions of this app; RemoveExistingProducts removes them.
    const FROM_VERSION_INCLUSIVE: i32 = 256;
    table(&mut p, "Upgrade", vec![
        Column::build("UpgradeCode").primary_key().category(msi::Category::Guid).string(38),
        Column::build("VersionMin").primary_key().nullable().string(20),
        Column::build("VersionMax").primary_key().nullable().string(20),
        Column::build("Language").primary_key().nullable().string(255),
        Column::build("Attributes").primary_key().int32(),
        Column::build("Remove").nullable().string(255),
        Column::build("ActionProperty").id_string(72),
    ], vec![vec![id("upgrade").into(), text("0.0.0"), Value::Null, Value::Null, FROM_VERSION_INCLUSIVE.into(), Value::Null, text("OTHERVERSION")]])?;

    table(&mut p, "Property", vec![
        Column::build("Property").primary_key().id_string(72),
        Column::build("Value").localizable().text_string(0),
    ], vec![
        vec![text("ProductCode"), Uuid::new_v4().into()],
        vec![text("UpgradeCode"), id("upgrade").into()],
        vec![text("ProductName"), text(&on.name)],
        vec![text("ProductVersion"), text(&msi_version(&on.version))],
        vec![text("ProductLanguage"), text(&ENGLISH_US.to_string())],
        vec![text("Manufacturer"), text(&vendor(&on.id))],
        vec![text("ARPPRODUCTICON"), text(ICON)],
        vec![text("ARPNOMODIFY"), text("1")],
        vec![text("ARPCOMMENTS"), text(build_kind_text(a))],
        vec![text("SecureCustomProperties"), text("OTHERVERSION")],
        // a = write all files. Otherwise Windows compares file versions before removing the old version, leaves out
        // equal or newer ones and then deletes them with the old one.
        vec![text("REINSTALLMODE"), text("amus")],
    ])?;

    webview2(&mut p)?;

    let sequence = |steps: &[(&str, i32)]| {
        let condition = |n: &str| if n == "InstallWebView2" { text(WEBVIEW2_MISSING) } else { Value::Null };
        steps.iter().map(|(n, i)| vec![text(n), condition(n), (*i).into()]).collect::<Vec<_>>()
    };
    let columns = || vec![
        Column::build("Action").primary_key().id_string(72),
        Column::build("Condition").nullable().string(255),
        Column::build("Sequence").nullable().int16(),
    ];
    table(&mut p, "InstallUISequence", columns(), sequence(&[
        ("FindRelatedProducts", 25), ("AppSearch", 50), ("ValidateProductID", 700), ("CostInitialize", 800), ("FileCost", 900),
        ("CostFinalize", 1000), ("MigrateFeatureStates", 1200), ("ExecuteAction", 1300),
    ]))?;
    table(&mut p, "InstallExecuteSequence", columns(), sequence(&[
        ("FindRelatedProducts", 25), ("AppSearch", 50), ("ValidateProductID", 700), ("CostInitialize", 800), ("FileCost", 900),
        ("CostFinalize", 1000), ("MigrateFeatureStates", 1200), ("InstallValidate", 1400),
        // First remove the old version, then put the new one in place.
        ("RemoveExistingProducts", 1450),
        ("InstallInitialize", 1500), ("ProcessComponents", 1600), ("UnpublishFeatures", 1800),
        ("RemoveRegistryValues", 2600), ("RemoveShortcuts", 3200), ("RemoveFiles", 3500), ("RemoveFolders", 3600),
        ("CreateFolders", 3700), ("InstallFiles", 4000), ("CreateShortcuts", 4500), ("WriteRegistryValues", 5000),
        ("RegisterUser", 6000), ("RegisterProduct", 6100), ("PublishFeatures", 6300), ("PublishProduct", 6400),
        ("InstallWebView2", 6500), ("InstallFinalize", 6600),
    ]))?;

    // --- Contents -----------------------------------------------------------------
    p.write_stream(&format!("Icon.{ICON}")).map_err(io)?.write_all(&ico(a)?).map_err(io)?;
    let setup = a.parts.join(WEBVIEW2_SETUP);
    let setup = std::fs::read(&setup).map_err(|e| format!("{}: {e}", setup.display()))?;
    p.write_stream(&format!("Binary.{WEBVIEW2_SETUP}")).map_err(io)?.write_all(&setup).map_err(io)?;
    let cabinet = cabinet(a, &files)?;
    let mut stream = p.write_stream(KABINETT).map_err(io)?;
    stream.write_all(&cabinet).and_then(|()| stream.flush()).map_err(io)?;
    drop(stream);
    p.flush().map_err(io)
}

/// Registry entries for the app's file types (only this user): key, name, value.
/// If an extension already has a default program chosen by the user, it stays; the app is listed under “Open with”.
fn filetypes(on: &crate::job::Details) -> Vec<(String, Option<String>, String)> {
    let mut out = Vec::new();
    // In msi tables “[” starts a replacement.
    let clean = |s: &str| s.replace(['[', ']', '{', '}'], " ");
    for (i, t) in on.filetypes.iter().enumerate() {
        let kind = format!("{}.{}", on.id, i + 1);
        let exe = format!("[APPFOLDER]{}.exe", on.short_name());
        out.push((format!(r"Software\Classes\{kind}"), None, clean(&t.name)));
        out.push((format!(r"Software\Classes\{kind}\DefaultIcon"), None, format!("{exe},0")));
        out.push((format!(r"Software\Classes\{kind}\shell\open\command"), None, format!("\"{exe}\" \"%1\"")));
        for e in &t.extensions {
            if !t.aside() {
                out.push((format!(r"Software\Classes\.{e}"), None, kind.clone()));
            }
            out.push((format!(r"Software\Classes\.{e}\OpenWithProgids"), Some(kind.clone()), String::new()));
        }
    }
    out
}

const WEBVIEW2_MISSING: &str = r#"NOT REMOVE AND (NOT WEBVIEW2 OR WEBVIEW2 = "0.0.0.0")"#;

/// Install WebView2 along with it if it is missing (built like Tauri's msi template). If that fails, e.g. without
/// internet, the app is installed anyway; it then says at start what is missing.
fn webview2<F: Read + Write + Seek>(p: &mut Package<F>) -> Result<(), String> {
    const HKCU: i32 = 1;
    const HKLM: i32 = 2;
    const VALUE: i32 = 2;
    const VIEW_64BIT: i32 = 16;
    // Installed for all users (32-bit part of the registry, to be safe also 64-bit) or only for this user.
    let places = [("WV2_ALL", HKLM, VALUE), ("WV2_ALL64", HKLM, VALUE | VIEW_64BIT), ("WV2_USER", HKCU, VALUE)];
    table(p, "AppSearch", vec![
        Column::build("Property").primary_key().id_string(72),
        Column::build("Signature_").primary_key().id_string(72),
    ], places.iter().map(|(n, _, _)| vec![text("WEBVIEW2"), text(n)]).collect())?;
    // Empty, but must exist: AppSearch looks up every search here first, otherwise Windows aborts with error 2228
    // (Wine does not).
    table(p, "Signature", vec![
        Column::build("Signature").primary_key().id_string(72),
        Column::build("FileName").string(255),
        Column::build("MinVersion").nullable().string(20),
        Column::build("MaxVersion").nullable().string(20),
        Column::build("MinSize").nullable().int32(),
        Column::build("MaxSize").nullable().int32(),
        Column::build("MinDate").nullable().int32(),
        Column::build("MaxDate").nullable().int32(),
        Column::build("Languages").nullable().string(255),
    ], vec![])?;
    table(p, "RegLocator", vec![
        Column::build("Signature_").primary_key().id_string(72),
        Column::build("Root").int16(),
        Column::build("Key").string(255),
        Column::build("Name").nullable().string(255),
        Column::build("Type").nullable().int16(),
    ], places.iter().map(|(n, root, kind)| vec![text(n), (*root).into(), text(WEBVIEW2_KEY), text("pv"), (*kind).into()]).collect())?;
    table(p, "Binary", vec![
        Column::build("Name").primary_key().id_string(72),
        Column::build("Data").binary(),
    ], vec![vec![text(WEBVIEW2_SETUP), Value::Binary]])?;
    // 2 = exe from the table Binary, 64 = ignore errors, 1024 = during the installation
    const KIND: i32 = 2 | 64 | 1024;
    table(p, "CustomAction", vec![
        Column::build("Action").primary_key().id_string(72),
        Column::build("Type").int16(),
        Column::build("Source").nullable().string(72),
        Column::build("Target").nullable().string(255),
    ], vec![vec![text("InstallWebView2"), KIND.into(), text(WEBVIEW2_SETUP), text("/silent /install")]])?;
    table(p, "ActionText", vec![
        Column::build("Action").primary_key().id_string(72),
        Column::build("Description").nullable().localizable().string(64),
        Column::build("Template").nullable().localizable().string(128),
    ], vec![vec![text("InstallWebView2"), text("Microsoft WebView2 is being downloaded and installed …"), Value::Null]])
}

/// Shown in the properties of the msi file and, after the installation, in the list of programs.
fn build_kind_text(a: &Job) -> &'static str {
    match check::build_kind(&a.format) {
        Some("mingw") => "Built with mingw on Linux",
        _ => "Built with the Microsoft compiler on Windows",
    }
}

/// Windows language id for English (United States).
const ENGLISH_US: i32 = 1033;

fn text(s: &str) -> Value {
    Value::Str(s.to_owned())
}

fn component(d: &File) -> String {
    format!("K_{}", d.key)
}

fn table<F: Read + Write + Seek>(p: &mut Package<F>, name: &str, columns: Vec<Column>, rows: Vec<Vec<Value>>) -> Result<(), String> {
    p.create_table(name, columns)
        .and_then(|()| p.insert_rows(Insert::into(name).rows(rows)))
        .map_err(|e| format!("msi, table {name}: {e}"))
}

fn cabinet(a: &Job, files: &[File]) -> Result<Vec<u8>, String> {
    let io = |e: std::io::Error| format!("msi, cabinet: {e}");
    let mut b = cab::CabinetBuilder::new();
    let o = b.add_folder(cab::CompressionType::MsZip);
    for d in files {
        o.add_file(&d.key);
    }
    let mut c = b.build(Cursor::new(Vec::new())).map_err(io)?;
    let mut next = files.iter();
    while let Some(mut w) = c.next_file().map_err(io)? {
        let d = next.next().expect("as many files as announced");
        let mut f = std::fs::File::open(a.bundle.join(&d.path)).map_err(|e| format!("{}: {e}", d.path))?;
        std::io::copy(&mut f, &mut w).map_err(io)?;
    }
    Ok(c.finish().map_err(io)?.into_inner())
}

/// Icon for the start menu and “Apps” from the images of the bundle.
fn ico(a: &Job) -> Result<Vec<u8>, String> {
    let mut images = Vec::new();
    for g in [32u32, 48, 256] {
        let path = a.bundle.join(format!("icons/{g}.png"));
        let picture = image::open(&path).map_err(|e| format!("{}: {e}", path.display()))?.to_rgba8();
        images.push(image::codecs::ico::IcoFrame::as_png(&picture, g, g, image::ExtendedColorType::Rgba8).map_err(|e| e.to_string())?);
    }
    let mut out = Vec::new();
    image::codecs::ico::IcoEncoder::new(&mut out).encode_images(&images).map_err(|e| e.to_string())?;
    Ok(out)
}

/// Windows compares only three numbers; suffixes such as “-beta.1” are dropped.
fn msi_version(v: &str) -> String {
    let core = v.split(['-', '+']).next().unwrap_or("");
    let mut numbers = core.split('.').map(|z| z.parse::<u32>().unwrap_or(0));
    let mut next = |max: u32| numbers.next().unwrap_or(0).min(max);
    format!("{}.{}.{}", next(255), next(255), next(65535))
}

/// Required by Windows; until apps can name a manufacturer, the domain from the id: `com.example.notes` →
/// `example.com`.
fn vendor(id: &str) -> String {
    let mut parts = id.split('.');
    match (parts.next(), parts.next()) {
        (Some(country), Some(name)) => format!("{name}.{country}"),
        _ => id.to_owned(),
    }
}

/// Name of the shortcut: without characters that Windows forbids in file names.
fn filename(name: &str) -> String {
    let n: String = name.chars().map(|c| if r#"\/:*?"<>|"#.contains(c) { ' ' } else { c }).take(100).collect();
    let n = n.trim().trim_end_matches('.');
    if n.is_empty() { "App".into() } else { n.into() }
}

/// 8.3 short name that the table requires next to the real name.
fn short_filename(number: i32, path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let extension: String = name.rsplit_once('.').map_or("", |(_, e)| e).chars().filter(char::is_ascii_alphanumeric).take(3).collect();
    if extension.is_empty() { format!("D{number}") } else { format!("D{number}.{}", extension.to_uppercase()) }
}

fn fits_in_1252(s: &str) -> bool {
    s.chars().all(|c| matches!(c, ' '..='~' | '\u{a0}'..='\u{ff}' | '€' | '„' | '“' | '”' | '‚' | '‘' | '’' | '–' | '—' | '…'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job::tests::details;
    use msi::Select;

    #[test]
    fn names_and_versions() {
        assert_eq!(msi_version("1.2.0"), "1.2.0");
        assert_eq!(msi_version("1.2-beta.3"), "1.2.0");
        assert_eq!(vendor("de.example.notes"), "example.de");
        assert_eq!(filename("A/B: C?"), "A B  C");
        assert_eq!(short_filename(7, "app/app.mjs"), "D7.MJS");
        assert_eq!(short_filename(8, "app/license"), "D8");
        assert!(fits_in_1252("Café – “new”") && !fits_in_1252("音楽"));
    }

    /// Builds a small package and reads it again: same app → same upgrade code, but a new product code every time
    /// (otherwise Windows does not replace the old version).
    #[test]
    fn each_build_replaces_the_previous() {
        let base = std::env::temp_dir().join(format!("glacierpane-msi-{}", std::process::id()));
        let b = base.join("bundle");
        folder(&b.join("app/deep")).unwrap();
        folder(&b.join("icons")).unwrap();
        std::fs::write(b.join("app/app.mjs"), "x").unwrap();
        std::fs::write(base.join(WEBVIEW2_SETUP), "setup").unwrap();
        std::fs::write(b.join("app/deep/a.txt"), "").unwrap();
        for g in [32, 48, 256] {
            image::RgbaImage::new(g, g).save(b.join(format!("icons/{g}.png"))).unwrap();
        }
        let a = Job {
            language: "typescript".into(), format: "msi-mingw".into(), details: details("Café", "de.x.exercise", "1.0.0"), components: vec![], project: None, require_licenses: false, bundle: b,
            start: vec!["app/node".into()], programs: vec![], parts: base.clone(), output: base.clone(),
        };
        let read = || {
            let mut c = Cursor::new(Vec::new());
            write(&a, "x64", &mut c).unwrap();
            let mut p = Package::open(c).unwrap();
            let e: BTreeMap<String, String> = p
                .select_rows(Select::table("Property"))
                .unwrap()
                .map(|z| (z[0].as_str().unwrap().to_owned(), z[1].as_str().unwrap().to_owned()))
                .collect();
            let folder: Vec<String> = p.select_rows(Select::table("Directory")).unwrap().map(|z| z[2].as_str().unwrap().to_owned()).collect();
            // Without it AppSearch aborts on Windows with error 2228.
            assert!(p.has_table("AppSearch") && p.has_table("Signature"));
            let n = p.select_rows(Select::table("File")).unwrap().count();
            let mut cab = Vec::new();
            p.read_stream(KABINETT).unwrap().read_to_end(&mut cab).unwrap();
            assert_eq!(cab::Cabinet::new(Cursor::new(cab)).unwrap().folder_entries().next().unwrap().file_entries().count(), n);
            (e, folder)
        };
        let ((e1, o), (e2, _)) = (read(), read());
        std::fs::remove_dir_all(&base).unwrap();
        assert_eq!(e1["ProductName"], "Café");
        assert!(e1["ARPCOMMENTS"].contains("mingw"));
        assert_eq!(e1["UpgradeCode"], e2["UpgradeCode"]);
        assert_ne!(e1["ProductCode"], e2["ProductCode"]);
        assert!(o.iter().any(|d| d.ends_with("|deep")), "{o:?}");
    }
}
