//! Order from the bundle command of an SDK (JSON via stdin).

use crate::licenses::Component;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Job {
    pub language: String,
    pub format: String,
    pub details: Details,
    /// Bundle folder; the SDK has already put `app/` (code, runtime) into it.
    pub bundle: PathBuf,
    /// Start command: program, then arguments (e.g. `["app/node", "app/app.mjs"]`). Paths are relative to the bundle;
    /// whatever starts with “-” is a switch and stays as it is.
    pub start: Vec<String>,
    /// Programs that libraries of the app need (e.g. `glacierpane-musicinfo`).
    #[serde(default)]
    pub programs: Vec<String>,
    /// Foreign software the SDK has put into `app/`: language runtime, packages of the app (for `licenses.txt`, D-081).
    pub components: Vec<Component>,
    /// Folder of the app; its LICENSE comes along.
    #[serde(default)]
    pub project: Option<PathBuf>,
    /// Do not build if a license is missing (setting of the app, D-081).
    #[serde(default)]
    pub require_licenses: bool,
    /// Folder with the finished programs for the target system: host, audio program (D-030) and, on Windows, the
    /// launcher.
    pub parts: PathBuf,
    /// Folder for the finished packages.
    pub output: PathBuf,
}

/// Resolved app details (docs/DISTRIBUTION.md, section 2).
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Details {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
    /// PNG; if it is missing, the app gets the Glacierpane icon.
    #[serde(default, skip_serializing)]
    pub icon: Option<PathBuf>,
    /// Files the app opens (D-060); the package registers them with the system.
    #[serde(default, skip_serializing)]
    pub filetypes: Vec<Filetype>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Filetype {
    pub name: String,
    #[serde(rename = "extensions")]
    pub extensions: Vec<String>,
    #[serde(rename = "mimeTypes")]
    pub mime: Vec<String>,
    /// “alternate”: only under “Open with”, never as the default program.
    #[serde(default, rename = "rank")]
    pub rank: Option<String>,
}

impl Filetype {
    pub fn aside(&self) -> bool {
        self.rank.as_deref() == Some("alternate")
    }
}

impl Job {
    /// The details become part of paths, start script and package – allow only what is safe there.
    pub fn check(&self) -> Result<(), String> {
        let a = &self.details;
        let simple = |s: &str, extra: &str| {
            s.len() <= 200
                && s.starts_with(|c: char| c.is_ascii_alphanumeric())
                && s.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
        };
        if !simple(&a.id, "._-") {
            return Err(format!("App id “{}” is invalid: only letters, digits, dot, _ and -", a.id));
        }
        if a.name.trim().is_empty() || a.name.contains(char::is_control) {
            return Err("The app name is empty or contains control characters".into());
        }
        if !simple(&a.version, "._-+") {
            return Err(format!("Version “{}” is invalid (example: 1.2.0)", a.version));
        }
        for t in &a.filetypes {
            if t.name.trim().is_empty() || t.name.contains(char::is_control) || t.extensions.is_empty() {
                return Err("File type without a name or without an extension".into());
            }
            if t.rank.as_deref().is_some_and(|r| r != "alternate") {
                return Err("File type: rank only knows \"alternate\"".into());
            }
            if let Some(e) = t.extensions.iter().find(|e| !simple(e, "_-")) {
                return Err(format!("File extension “{e}” is invalid (example: pkpass, without a dot)"));
            }
            if let Some(m) = t.mime.iter().find(|m| m.matches('/').count() != 1 || !simple(m, "/.+_-")) {
                return Err(format!("MIME type “{m}” is invalid"));
            }
        }
        let path = |s: &str| simple(s, "._-/") && !s.contains("..");
        let mut start = self.start.iter();
        if !start.next().is_some_and(|s| path(s)) || !start.all(|s| path(s.strip_prefix('-').unwrap_or(s))) {
            return Err("The start command in the order is empty or invalid".into());
        }
        if let Some(p) = self.programs.iter().find(|p| !simple(p, "_-")) {
            return Err(format!("Program name “{p}” is invalid"));
        }
        Ok(())
    }
}

impl Details {
    /// Short name for launcher and package file: “My Notes” → `my-notes`.
    pub fn short_name(&self) -> String {
        let mut k = String::new();
        for c in self.name.to_lowercase().chars() {
            match c {
                'ä' => k.push_str("ae"),
                'ö' => k.push_str("oe"),
                'ü' => k.push_str("ue"),
                'ß' => k.push_str("ss"),
                c if c.is_ascii_alphanumeric() => k.push(c),
                _ if !k.is_empty() && !k.ends_with('-') => k.push('-'),
                _ => {}
            }
        }
        let k = k.trim_end_matches('-');
        // "app", "glacierpane" and "icons" are folders in the bundle.
        if k.is_empty() || matches!(k, "app" | "glacierpane" | "icons") { format!("start-{k}").trim_end_matches('-').to_owned() } else { k.to_owned() }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn details(name: &str, id: &str, version: &str) -> Details {
        Details { id: id.into(), name: name.into(), version: version.into(), description: None, license: None, icon: None, filetypes: vec![] }
    }

    #[test]
    fn short_name() {
        let k = |n| details(n, "a.b", "1").short_name();
        assert_eq!(k("Collection"), "collection");
        assert_eq!(k("Müsli & Co (2)!"), "muesli-co-2");
        assert_eq!(k("App"), "start-app");
        assert_eq!(k("音楽"), "start");
    }

    #[test]
    fn dangerous_input_is_rejected() {
        let check = |a: Details| {
            Job { components: vec![], project: None, require_licenses: false,
                language: "typescript".into(), format: "rpm".into(), details: a, bundle: "/x".into(),
                start: vec!["app/node".into()], programs: vec![], parts: "/x".into(), output: "/x".into(),
            }
            .check()
        };
        assert!(check(details("A", "de.example.a", "1.0.0-beta.1")).is_ok());
        assert!(check(details("A", "../etc", "1")).is_err());
        assert!(check(details("A", "a b", "1")).is_err());
        assert!(check(details("A\nExec=x", "a.b", "1")).is_err());
        assert!(check(details("A", "a.b", "1 0")).is_err());
        let using = |e: &str, m: &str| Details { filetypes: vec![Filetype { name: "K".into(), extensions: vec![e.into()], mime: vec![m.into()], rank: None }], ..details("A", "a.b", "1") };
        assert!(check(using("pkpass", "application/vnd.x+zip")).is_ok());
        assert!(check(using(".pk\"pass", "a/b")).is_err());
        assert!(check(using("pkpass", "a/b;Exec=x")).is_err());
    }
}
