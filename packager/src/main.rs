//! Glacierpane packager (D-018, D-036, D-038).
//!
//!   packager                                choose project and package
//!   packager package <project> [format]     build without asking; without a format: show what works
//!
//! Called by the bundle command of an SDK (e.g. `npx glacierpane bundle`), which packs what its language needs:
//!
//!   packager check --language typescript [--format rpm]
//!   packager build < order.json
//!   packager licenses < order.json          only licenses.txt, for the apk (variants/web/dev/android.mjs)

#[cfg(target_os = "linux")]
mod dependencies;
mod run;
mod job;
mod bundle;
mod licenses;
mod load;
mod menu;
mod msi_package;
mod projects;
mod check;
#[cfg(target_os = "linux")]
mod rpm_package;
mod tools;

use std::io::Read;
use std::process::ExitCode;

/// Version and, for an exe, what it was built with: “0.2.0 (mingw)”.
pub fn version() -> String {
    let kind = match (cfg!(windows), cfg!(target_env = "gnu")) {
        (true, true) => " (mingw)",
        (true, false) => " (windows)",
        _ => "",
    };
    format!("{}{kind}", env!("CARGO_PKG_VERSION"))
}

const HELP: &str = "Usage:
  packager                                choose project and package
  packager package <project> [format]     build a package; without a format: show what works";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match execute(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            if !e.is_empty() {
                eprintln!("Error: {e}");
            }
            ExitCode::FAILURE
        }
    }
}

fn execute(args: &[String]) -> Result<(), String> {
    let option = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str);
    match args.first().map(String::as_str) {
        None => menu::start(),
        Some("package") => {
            let root = projects::repo_root()?;
            let project = projects::choose(&root, args.get(1).ok_or(HELP)?)?;
            match args.get(2).filter(|f| !f.is_empty()) {
                Some(formats) => run::package(&root, &project, formats, &mut menu::yes),
                None => {
                    println!("Packages for {}:\n{}", project.short, check::overview(project.language));
                    Ok(())
                }
            }
        }
        Some("check") => {
            let language = option("--language").ok_or("--language is missing")?;
            match option("--format") {
                Some(f) => check::all(language, f.split(',')),
                None => {
                    print!("{}", check::overview(language));
                    Ok(())
                }
            }
        }
        Some("build") => build(),
        Some("licenses") => licenses::android(&order()?),
        _ => Err(HELP.into()),
    }
}

/// JSON from stdin.
fn order<T: serde::de::DeserializeOwned>() -> Result<T, String> {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("Job: {e}"))
}

fn build() -> Result<(), String> {
    let job: job::Job = order()?;
    job.check()?;
    check::all(&job.language, [job.format.as_str()].into_iter())?;
    bundle::complete(&job)?;
    let file = match job.format.as_str() {
        #[cfg(target_os = "linux")]
        "rpm" => rpm_package::build(&job)?,
        "msi" | "msi-mingw" => msi_package::build(&job)?,
        f => return Err(format!("{f}: not implemented yet")),
    };
    println!("{}", file.display());
    Ok(())
}
