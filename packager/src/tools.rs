//! Tools for compiling.
//!
//! - **Linux, macOS:** they come from `just setup`; here they are only checked.
//! - **Windows:** the packager sets them up itself, in fixed versions and in the project folder
//!   (`target/windows/tools`). Delete the folder = everything gone again.
//!   The exception are the Microsoft C++ Build Tools: they only exist as an installation.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Program name as the system knows it (npm and pnpm are .cmd files on Windows).
pub fn program(name: &str) -> String {
    match name {
        "pnpm" if cfg!(windows) => format!("{name}.cmd"),
        "python3" if cfg!(windows) => "python".into(),
        _ => name.to_owned(),
    }
}

/// First line of `<name> --version` or `None` if the program does not exist.
fn version(name: &str, folder: &Path) -> Option<String> {
    let out = Command::new(program(name)).arg("--version").current_dir(folder).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or("").trim().to_owned())
}

/// Fixed version from scripts/versions.env.
fn fixed(root: &Path, name: &str) -> Result<String, String> {
    let file = root.join("scripts/versions.env");
    let text = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    text.lines()
        .find_map(|z| z.strip_prefix(name)?.strip_prefix('='))
        .map(|v| v.split_whitespace().next().unwrap_or("").to_owned())
        .ok_or_else(|| format!("{name} is missing in {}", file.display()))
}

/// Compiler for the build kind “mingw” (only needed on Linux).
pub fn mingw() -> Result<(), String> {
    match version("x86_64-w64-mingw32-gcc", &std::env::temp_dir()) {
        Some(_) => Ok(()),
        None => Err("mingw-w64 is missing for Windows packages on Linux.\n  Fedora:        sudo dnf install mingw64-gcc\n  Debian/Ubuntu: sudo apt install gcc-mingw-w64-x86-64".into()),
    }
}

/// Is everything there? `ask` delivers the consent before anything is installed.
pub fn ensure(root: &Path, language: &str, ask: &mut dyn FnMut(&str) -> bool) -> Result<(), String> {
    if cfg!(windows) {
        return windows::setup(root, ask);
    }
    let main = |v: &str| v.trim_start_matches('v').split('.').next().unwrap_or("").to_owned();
    let mut missing = Vec::new();
    for (name, key) in [("node", "NODE_VERSION"), ("pnpm", "PNPM_VERSION")] {
        let should = fixed(root, key)?;
        if version(name, root).is_none_or(|v| main(&v) != main(&should)) {
            missing.push(format!("{name} {should}"));
        }
    }
    // In the project folder rustup would load the version from rust-toolchain.toml; rustup itself is enough here.
    if version("rustup", &std::env::temp_dir()).is_none() {
        missing.push("Rust".into());
    }
    if language == "python" && !Command::new("python3").args(["-c", "import tomllib"]).stderr(Stdio::null()).status().is_ok_and(|s| s.success()) {
        missing.push("Python 3.11 or newer".into());
    }
    if missing.is_empty() { Ok(()) } else { Err(format!("Missing: {}. Set up with: just setup", missing.join(", "))) }
}

/// Folder for everything that is created on Windows when building.
pub fn windows_folder(root: &Path) -> PathBuf {
    root.join("target").join("windows")
}

#[cfg_attr(not(windows), allow(dead_code))]
mod windows {
    use super::*;
    use crate::load;

    // Standalone Python for the bundle command; the same version that Python apps get
    // (sdks/python/glacierpane/package.py) – a test compares them.
    pub const PYTHON: &str = "3.15.3";
    pub const PYTHON_RELEASE: &str = "20261211";
    pub const PYTHON_CHECKSUM: &str = "d6205403f8dff62c5351d99dc6dbd799e5a12032d8e7c93ab25f9e1b267f93c4";

    /// Set up tools as far as they are missing and put them into PATH for all further commands.
    pub fn setup(root: &Path, ask: &mut dyn FnMut(&str) -> bool) -> Result<(), String> {
        let o = windows_folder(root).join("tools");
        let node_version = fixed(root, "NODE_VERSION")?;
        let pnpm_version = fixed(root, "PNPM_VERSION")?;
        // Version in the folder name: if it changes, it is set up again.
        let node = o.join(format!("node-{node_version}"));
        let pnpm = o.join(format!("pnpm-{pnpm_version}"));
        let python = o.join(format!("python-{PYTHON}"));
        let (cargo, rustup) = (o.join("cargo"), o.join("rustup"));

        let cpp = cpp_tools();
        let mut missing = Vec::new();
        if !cpp {
            missing.push("Microsoft C++ Build Tools   several GB, to drive C:, Windows asks for permission".to_owned());
        }
        for (there, name) in [(node.is_dir(), format!("Node {node_version}")), (pnpm.join("pnpm.cmd").is_file(), format!("pnpm {pnpm_version}")),
            (python.is_dir(), format!("Python {PYTHON}")), (cargo.join("bin/rustup.exe").is_file(), "Rust".to_owned())] {
            if !there {
                missing.push(format!("{name}   only in this project folder"));
            }
        }
        if !missing.is_empty() {
            println!("\nStill to be set up for building:");
            for f in &missing {
                println!("  - {f}");
            }
            println!("By saying yes you accept the licenses of these tools.");
            if !ask("Download and set up now?") {
                return Err("Without these tools I cannot build anything here.".into());
            }
        }
        std::fs::create_dir_all(&o).map_err(|e| format!("{}: {e}", o.display()))?;

        // Our own tools before everything else that is installed.
        let so_far = std::env::var_os("PATH").unwrap_or_default();
        let paths = [cargo.join("bin"), node.clone(), pnpm.clone(), python.clone()].into_iter().chain(std::env::split_paths(&so_far));
        let path = std::env::join_paths(paths).map_err(|e| e.to_string())?;
        // SAFETY: the packager has only this one thread.
        unsafe {
            std::env::set_var("PATH", path);
            std::env::set_var("CARGO_HOME", &cargo);
            std::env::set_var("RUSTUP_HOME", &rustup);
            // Cache of the Python SDK (Python to pack along).
            std::env::set_var("XDG_CACHE_HOME", o.join("cache"));
        }

        if !node.is_dir() {
            println!("- downloading Node {node_version}");
            let base = format!("https://nodejs.org/dist/v{node_version}");
            let name = format!("node-v{node_version}-win-x64.zip");
            let sums = String::from_utf8_lossy(&load::fetch(&format!("{base}/SHASUMS256.txt"))?.bytes).into_owned();
            let sum = sums.lines().find_map(|z| z.strip_suffix(&name)).ok_or_else(|| format!("{name} is missing in SHASUMS256.txt"))?.trim();
            load::unpack(&load::checked(&format!("{base}/{name}"), sum)?, true, &node)?;
        }
        if !pnpm.join("pnpm.cmd").is_file() {
            println!("- setting up pnpm {pnpm_version}");
            let npm = node.join("node_modules/npm/bin/npm-cli.js");
            command(Command::new(node.join("node.exe")).arg(npm).args(["install", "--global", "--no-fund", "--no-audit", "--loglevel=error", "--prefix"])
                .arg(&pnpm).arg(format!("pnpm@{pnpm_version}")).env("npm_config_cache", o.join("cache/npm")), "pnpm")?;
        }
        if !python.is_dir() {
            println!("- downloading Python {PYTHON}");
            let url = format!("https://github.com/astral-sh/python-build-standalone/releases/download/{PYTHON_RELEASE}/cpython-{PYTHON}%2B{PYTHON_RELEASE}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz");
            load::unpack(&load::checked(&url, PYTHON_CHECKSUM)?, false, &python)?;
        }
        if !cargo.join("bin/rustup.exe").is_file() {
            println!("- setting up Rust");
            let url = "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe";
            let sum = String::from_utf8_lossy(&load::fetch(&format!("{url}.sha256"))?.bytes).split_whitespace().next().unwrap_or("").to_owned();
            let setup = o.join("rustup-init.exe");
            std::fs::write(&setup, load::checked(url, &sum)?).map_err(|e| format!("{}: {e}", setup.display()))?;
            // rustup fetches the Rust version at the first cargo call according to rust-toolchain.toml.
            command(Command::new(&setup).args(["-y", "--quiet", "--no-modify-path", "--profile", "minimal", "--default-toolchain", "none",
                "--default-host", "x86_64-pc-windows-msvc"]), "Rust")?;
        }
        if !cpp {
            install_cpp(&o)?;
        }
        Ok(())
    }

    fn command(b: &mut Command, name: &str) -> Result<(), String> {
        let out = b.stdin(Stdio::null()).output().map_err(|e| format!("{name} could not be set up: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        let text = [out.stdout, out.stderr].map(|t| String::from_utf8_lossy(&t).trim().to_owned()).join("\n");
        Err(format!("{name} could not be set up (code {}).\n{}", out.status.code().unwrap_or(-1), text.trim()))
    }

    /// Is the Microsoft compiler there? `vswhere` belongs to every installation of Visual Studio; `*` also finds the
    /// Build Tools alone.
    fn cpp_tools() -> bool {
        let Some(p) = std::env::var_os("ProgramFiles(x86)") else { return false };
        Command::new(PathBuf::from(p).join("Microsoft Visual Studio/Installer/vswhere.exe"))
            .args(["-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"])
            .output()
            .is_ok_and(|a| !a.stdout.trim_ascii().is_empty())
    }

    fn install_cpp(o: &Path) -> Result<(), String> {
        println!("- installing the Microsoft C++ Build Tools (this takes a while; a Microsoft window shows the progress)");
        let setup = o.join("vs_BuildTools.exe");
        let a = load::fetch("https://aka.ms/vs/17/release/vs_buildtools.exe")?;
        if !from_microsoft(&a.address) || !a.bytes.starts_with(b"MZ") {
            return Err(format!("Unexpected answer from {}", a.address));
        }
        std::fs::write(&setup, a.bytes).map_err(|e| format!("{}: {e}", setup.display()))?;
        // Via PowerShell, because the setup needs administrator rights (Windows asks).
        let script = format!(
            "$p = Start-Process -FilePath '{}' -ArgumentList '--passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended' -Verb RunAs -Wait -PassThru; exit $p.ExitCode",
            setup.display().to_string().replace('\'', "''")
        );
        let code = Command::new("powershell.exe").args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &script]).status()
            .map_err(|e| format!("PowerShell: {e}"))?.code().unwrap_or(-1);
        // What counts is not the code but whether the compiler is there now.
        match (cpp_tools(), code) {
            (true, 3010) => Err("The Build Tools are installed, but Windows must restart. Then open the packager again.".into()),
            (true, _) => Ok(()),
            (false, _) => Err(format!("The C++ Build Tools were not installed (code {code}). By hand: open {} and choose “Desktop development with C++”.", setup.display())),
        }
    }
}

/// Is the address at Microsoft?
pub fn from_microsoft(address: &str) -> bool {
    let host = address.strip_prefix("https://").and_then(|r| r.split('/').next()).unwrap_or("");
    [".microsoft.com", ".visualstudio.com"].iter().any(|e| host.ends_with(e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> &'static Path {
        Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
    }

    #[test]
    fn versions_come_from_versions_env() {
        assert!(fixed(root(), "NODE_VERSION").unwrap().contains('.'));
        // A comment follows; it does not belong to the version.
        assert!(!fixed(root(), "JUST_VERSION").unwrap().contains('#'));
        assert!(fixed(root(), "DOESNOTEXIST").is_err());
    }

    #[test]
    fn python_like_in_the_sdk() {
        let sdk = std::fs::read_to_string(root().join("sdks/python/glacierpane/package.py")).unwrap();
        for value in [windows::PYTHON, windows::PYTHON_RELEASE, windows::PYTHON_CHECKSUM] {
            assert!(sdk.contains(&format!("\"{value}\"")), "{value} is not in package.py");
        }
    }

    #[test]
    fn only_addresses_of_microsoft() {
        assert!(from_microsoft("https://msedge.sf.dl.delivery.mp.microsoft.com/x/Setup.exe"));
        assert!(!from_microsoft("https://microsoft.com.example.org/Setup.exe"));
        assert!(!from_microsoft("http://download.microsoft.com/Setup.exe"));
    }
}
