//! From the project to the package: check tools, build the host and the programs of the libraries, then call the bundle
//! command of the SDK (which in turn calls `glacierpane-packager build`).
//!
//! Later the host and the programs come ready-made with the SDK (D-018); until then the packager builds them from the
//! repository.

use crate::projects::Project;
use crate::{check, licenses, tools};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Rust target for compiling for Windows on Linux (build kind “mingw”).
const MINGW: &str = "x86_64-pc-windows-gnu";

pub fn package(root: &Path, project: &Project, formats: &str, ask: &mut dyn FnMut(&str) -> bool) -> Result<(), String> {
    // First ask whether it works at all – before the long build.
    check::all(project.language, formats.split(','))?;
    tools::ensure(root, project.language, ask)?;
    if formats.split(',').any(|f| check::build_kind(f) == Some("mingw")) {
        tools::mingw()?;
    }
    let target = target_folder(root)?;
    let log = root.join("packager/bin/log.txt");
    let mut s = Steps { root, target: &target, log };
    s.begin()?;
    s.step("Dependencies", "pnpm", &["install", "--frozen-lockfile"])?;
    s.step("Protocol code", "pnpm", &["gen"])?;
    if project.language == "typescript" && (!project.folder.starts_with(root) || project.folder.join("pnpm-workspace.yaml").is_file()) {
        // If the app is not inside Glacierpane or is a workspace of its own, it has its own dependencies.
        let locked = project.folder.join("pnpm-lock.yaml").is_file();
        let args: &[&str] = if locked { &["install", "--frozen-lockfile"] } else { &["install"] };
        s.step_in(&project.folder, &format!("Dependencies of {}", project.short), "pnpm", args)?;
        for other in linked(root, &project.folder) {
            let name = other.file_name().unwrap_or_default().to_string_lossy().into_owned();
            s.step_in(&other, &format!("Dependencies of {name}"), "pnpm", &["install", "--frozen-lockfile"])?;
        }
    }

    if formats.split(',').any(check::for_windows) {
        webview2_setup(&target)?;
    }

    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    for format in formats.split(',') {
        let parts = if check::build_kind(format) == Some("mingw") { parts_mingw(&mut s)? } else { parts_here(&mut s)? };
        if check::for_windows(format) {
            let file = crate::msi_package::WEBVIEW2_SETUP;
            std::fs::copy(target.join(file), parts.join(file)).map_err(|e| format!("{file}: {e}"))?;
        }
        let status = sdk_command(root, project)?
            .args(["bundle", "--format", format])
            .current_dir(&project.folder)
            .env("GLACIERPANE_PARTS", parts)
            .env("GLACIERPANE_PACKAGER", &me)
            .status()
            .map_err(|e| format!("Bundle command of the SDK: {e}"))?;
        if !status.success() {
            return Err("The package was not built (see the reason above).".into());
        }
    }
    Ok(())
}

/// Packages next to the app that it enters with `link:` and that have dependencies of their own: pnpm does not install
/// those. Packages inside Glacierpane are already done.
fn linked(root: &Path, app: &Path) -> Vec<PathBuf> {
    let p: serde_json::Value = std::fs::read(app.join("package.json")).ok().and_then(|t| serde_json::from_slice(&t).ok()).unwrap_or_default();
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    p["dependencies"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(_, v)| app.join(v.as_str()?.strip_prefix("link:")?).canonicalize().ok())
        .filter(|o| !o.starts_with(&root) && o.join("pnpm-lock.yaml").is_file())
        // Windows: pnpm does not understand the long form of paths that `canonicalize` delivers.
        .map(|o| o.to_str().and_then(|t| t.strip_prefix(r"\\?\")).map(PathBuf::from).unwrap_or(o))
        .collect()
}

/// Fetch Microsoft's setup for WebView2 (2 MB); the msi starts it if WebView2 is missing.
/// Microsoft permits redistribution and updates it continuously, hence no fixed checksum: it must come from Microsoft
/// via HTTPS and be a program.
fn webview2_setup(target: &Path) -> Result<(), String> {
    let file = target.join(crate::msi_package::WEBVIEW2_SETUP);
    if file.is_file() {
        return Ok(());
    }
    println!("- downloading the WebView2 setup (once)");
    let a = crate::load::fetch("https://go.microsoft.com/fwlink/p/?LinkId=2124703")?;
    if !tools::from_microsoft(&a.address) || !a.bytes.starts_with(b"MZ") {
        return Err(format!("WebView2 setup: unexpected answer from {}", a.address));
    }
    let part = file.with_extension("part");
    std::fs::write(&part, a.bytes).and_then(|()| std::fs::rename(&part, &file)).map_err(|e| format!("{}: {e}", file.display()))
}

const HOST_TITLE: &str = "Host (the first time this takes many minutes)";

/// Host, launcher and the programs of all libraries for the system the packager runs on. Only the SDK knows which
/// programs the app needs.
fn parts_here(s: &mut Steps) -> Result<PathBuf, String> {
    let sound = sound();
    if !sound {
        println!("  Note: the development files of ALSA are missing – the package plays no sound.");
    }
    libraries(s, &["build", "--release"], sound)?;
    if cfg!(windows) {
        s.step("Launcher", "cargo", &["build", "--release", "--manifest-path", "packager/launcher/Cargo.toml"])?;
    }
    s.step(HOST_TITLE, "pnpm", &["--filter", "@glacierpane/web", "build:release"])?;
    // Bridge for the browser extension (D-057); the same features as the host, so cargo builds nothing twice.
    s.step("Bridge for the browser", "cargo",
        &["build", "--release", "--manifest-path", "variants/web/src-tauri/Cargo.toml", "--features", "tauri/custom-protocol", "--bin", "glacierpane-browser"])?;
    let parts = s.target.join("release");
    s.licenses(None, sound, &parts)?;
    Ok(parts)
}

/// The same parts for Windows, compiled on Linux with mingw.
fn parts_mingw(s: &mut Steps) -> Result<PathBuf, String> {
    s.step("Rust target for Windows", "rustup", &["target", "add", MINGW])?;
    let build = ["build", "--release", "--target", MINGW];
    libraries(s, &build, true)?;
    s.step("Launcher", "cargo", &[&build[..], &["--manifest-path", "packager/launcher/Cargo.toml"]].concat())?;
    s.step("Interface", "pnpm", &["--filter", "@glacierpane/web", "build:ui"])?;
    // Without the tauri CLI: `custom-protocol` embeds the interface instead of loading it from the development server.
    s.step(HOST_TITLE, "cargo",
        &[&build[..], &["--manifest-path", "variants/web/src-tauri/Cargo.toml", "--features", "tauri/custom-protocol"]].concat())?;
    let parts = s.target.join(MINGW).join("release");
    s.licenses(Some(MINGW), true, &parts)?;
    Ok(parts)
}

/// Compile every library with programs.
fn libraries(s: &mut Steps, build: &[&str], sound: bool) -> Result<(), String> {
    for name in library_names(s.root)? {
        let manifest = format!("libraries/{name}/Cargo.toml");
        let mut args = [build, &["--manifest-path", &manifest]].concat();
        if sound && name == "audio" {
            args.extend(["--features", "sound"]);
        }
        s.step(&format!("Library {name}"), "cargo", &args)?;
    }
    Ok(())
}

/// Libraries with programs (`src/main.rs` or `src/bin/`).
fn library_names(root: &Path) -> Result<Vec<String>, String> {
    let folder = root.join("libraries");
    let mut names: Vec<String> = std::fs::read_dir(&folder)
        .map_err(|e| format!("{}: {e}", folder.display()))?
        .flatten()
        .filter(|e| e.path().join("src/main.rs").is_file() || e.path().join("src/bin").is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    Ok(names)
}

/// Bundle command of the SDK in the language of the app.
fn sdk_command(root: &Path, project: &Project) -> Result<Command, String> {
    if project.language == "python" {
        // The SDK and the wrappers of the libraries are not installed in the repository (like scripts/run-example.sh).
        let mut paths = vec![root.join("sdks/python")];
        paths.extend(std::fs::read_dir(root.join("libraries")).into_iter().flatten().flatten().map(|e| e.path().join("python")).filter(|p| p.is_dir()));
        paths.extend(std::env::var_os("PYTHONPATH").iter().flat_map(std::env::split_paths));
        let mut c = Command::new(tools::program("python3"));
        c.args(["-B", "-Xutf8", "-m", "glacierpane"]).env("PYTHONPATH", std::env::join_paths(paths).map_err(|e| e.to_string())?);
        return Ok(c);
    }
    // TypeScript: the SDK that is installed in the project (field `bin` of its package).
    let sdk = project.folder.join("node_modules/glacierpane");
    let file = sdk.join("package.json");
    let p: serde_json::Value = std::fs::read(&file)
        .map_err(|e| e.to_string())
        .and_then(|t| serde_json::from_slice(&t).map_err(|e| e.to_string()))
        .map_err(|e| format!("{}: {e}", file.display()))?;
    let command = p["bin"]["glacierpane"].as_str().ok_or_else(|| format!("{}: command “glacierpane” is missing", file.display()))?;
    let mut c = Command::new("node");
    c.arg(sdk.join(command));
    Ok(c)
}

/// Build folder: $GLACIERPANE_TARGET (scripts), otherwise on Windows in the project folder next to the tools, and
/// otherwise as in scripts/paths.sh.
fn target_folder(root: &Path) -> Result<PathBuf, String> {
    if let Some(z) = std::env::var_os("GLACIERPANE_TARGET") {
        return Ok(z.into());
    }
    if cfg!(windows) {
        return Ok(tools::windows_folder(root).join("build"));
    }
    let user = std::env::var("USER").map_err(|_| "USER is not set")?;
    Ok(root.join("target").join(user))
}

/// Can sound be built in? Windows and macOS bring everything along, Linux needs ALSA.
fn sound() -> bool {
    !cfg!(target_os = "linux") || Command::new("pkg-config").args(["--exists", "alsa"]).status().is_ok_and(|s| s.success())
}

struct Steps<'a> {
    root: &'a Path,
    target: &'a Path,
    log: PathBuf,
}

impl Steps<'_> {
    fn begin(&mut self) -> Result<(), String> {
        std::fs::create_dir_all(self.target).map_err(|e| format!("{}: {e}", self.target.display()))?;
        if let Some(o) = self.log.parent() {
            std::fs::create_dir_all(o).map_err(|e| format!("{}: {e}", o.display()))?;
        }
        // Delete instead of emptying: the file may belong to another user.
        let _ = std::fs::remove_file(&self.log);
        Ok(())
    }

    /// Write down what is compiled into the programs (D-081).
    fn licenses(&mut self, target: Option<&str>, sound: bool, parts: &Path) -> Result<(), String> {
        println!("- Licenses");
        let mut manifests = vec![("variants/web/src-tauri/Cargo.toml".to_owned(), false)];
        if target.is_some() || cfg!(windows) {
            manifests.push(("packager/launcher/Cargo.toml".to_owned(), false));
        }
        manifests.extend(library_names(self.root)?.into_iter().map(|n| (format!("libraries/{n}/Cargo.toml"), sound && n == "audio")));
        licenses::collect(self.root, &tools::program("cargo"), target, &manifests, &self.target.join(licenses::INTERFACE), parts)
    }

    /// A command in the repository. Its output goes to the log; on an error the end of it is shown.
    fn step(&mut self, title: &str, program: &str, args: &[&str]) -> Result<(), String> {
        self.step_in(self.root, title, program, args)
    }

    fn step_in(&mut self, folder: &Path, title: &str, program: &str, args: &[&str]) -> Result<(), String> {
        println!("- {title}");
        let f = |e: std::io::Error| format!("{}: {e}", self.log.display());
        let file = std::fs::File::options().create(true).append(true).open(&self.log).map_err(f)?;
        let second = file.try_clone().map_err(f)?;
        let status = Command::new(tools::program(program))
            .args(args)
            .current_dir(folder)
            .env("CARGO_TARGET_DIR", self.target)
            .env("GLACIERPANE_TARGET", self.target)
            .env("GLACIERPANE_LICENSES", self.target.join(licenses::INTERFACE))
            .env("CARGO_TERM_COLOR", "never")
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(file)
            .stderr(second)
            .status()
            .map_err(|e| format!("{program}: {e}"))?;
        if status.success() {
            return Ok(());
        }
        let text = std::fs::read(&self.log).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        let rows: Vec<&str> = text.lines().collect();
        let end = rows[rows.len().saturating_sub(30)..].join("\n");
        Err(format!("{title} failed.\n\n{end}\n\nEverything is in {}", self.log.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_linked_packages_outside_the_framework() {
        let dev = std::env::temp_dir().join(format!("glacierpane-linked-{}", std::process::id()));
        for o in ["glacierpane/sdk", "group/app", "group/part", "group/bare"] {
            std::fs::create_dir_all(dev.join(o)).unwrap();
        }
        for o in ["glacierpane/sdk", "group/part"] {
            std::fs::write(dev.join(o).join("pnpm-lock.yaml"), "").unwrap();
        }
        std::fs::write(
            dev.join("group/app/package.json"),
            r#"{"dependencies":{"a":"link:../../glacierpane/sdk","b":"link:../part","c":"link:../bare","d":"^1.0.0","e":"link:../missing"}}"#,
        )
        .unwrap();
        let names: Vec<_> = linked(&dev.join("glacierpane"), &dev.join("group/app")).iter().map(|o| o.file_name().unwrap().to_owned()).collect();
        assert_eq!(names, ["part"]);
        std::fs::remove_dir_all(&dev).unwrap();
    }
}
