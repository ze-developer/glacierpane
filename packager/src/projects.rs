//! Find projects from which packages can be built.
//!
//! A project is a folder whose project file names a start file (`"glacierpane": { "start": … }` in package.json,
//! `[tool.glacierpane] start = …` in pyproject.toml). The search covers the Glacierpane folder and the folder it is in:
//! so apps can be next to Glacierpane (D-043). All others are given by their path.

use std::path::{Path, PathBuf};

pub struct Project {
    pub folder: PathBuf,
    /// Last part of the folder; this is how it is called (`packager package collection`).
    pub short: String,
    pub version: String,
    pub language: &'static str,
}

/// Root of the Glacierpane repository: upwards from the working directory or from the program.
pub fn repo_root() -> Result<PathBuf, String> {
    let here = std::env::current_dir().ok();
    let exe = std::env::current_exe().ok();
    here.iter()
        .chain(exe.iter())
        .flat_map(|p| p.ancestors())
        .find(|p| is_glacierpane(p))
        .map(Path::to_path_buf)
        .ok_or_else(|| "Glacierpane folder not found. The packager must be inside it (packager/bin/…) or be started there.".into())
}

fn is_glacierpane(folder: &Path) -> bool {
    folder.join("spec/glacierpane.schema.json").is_file() && folder.join("packager").is_dir()
}

/// Projects in Glacierpane, then those next to it (`dev/my-app`, `dev/group/my-app`).
pub fn search(root: &Path) -> Vec<Project> {
    let mut found = Vec::new();
    scan(root, 3, &mut found);
    found.sort_by(|a, b| a.folder.cmp(&b.folder));
    let mut beside = Vec::new();
    for o in root.parent().map(subfolder).unwrap_or_default() {
        // Other copies of Glacierpane have their own packager.
        if o != root && !is_glacierpane(&o) {
            scan(&o, 1, &mut beside);
        }
    }
    beside.sort_by(|a, b| a.folder.cmp(&b.folder));
    found.extend(beside);
    found
}

fn scan(folder: &Path, depth: u32, found: &mut Vec<Project>) {
    if let Some(p) = read(folder) {
        found.push(p);
        return;
    }
    if depth == 0 {
        return;
    }
    for o in subfolder(folder) {
        scan(&o, depth - 1, found);
    }
}

/// Subfolders that may contain source code. Unreadable folders count as empty.
fn subfolder(folder: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            // `file_type` does not follow links: this also leaves out pnpm links.
            e.file_type().is_ok_and(|t| t.is_dir()) && !name.starts_with('.') && !matches!(&*name, "node_modules" | "target" | "dist" | "tmp")
        })
        .map(|e| e.path())
        .collect()
}

/// Project in exactly this folder.
pub fn read(folder: &Path) -> Option<Project> {
    let (version, language) = typescript(folder).map(|v| (v, "typescript")).or_else(|| python(folder).map(|v| (v, "python")))?;
    Some(Project { folder: folder.to_path_buf(), short: folder.file_name()?.to_string_lossy().into_owned(), version, language })
}

/// Version according to package.json if it names a start file.
fn typescript(folder: &Path) -> Option<String> {
    let p: serde_json::Value = serde_json::from_slice(&std::fs::read(folder.join("package.json")).ok()?).ok()?;
    p["glacierpane"]["start"].as_str()?;
    Some(p["version"].as_str().unwrap_or("?").to_owned())
}

/// Version according to pyproject.toml if it names a start file.
fn python(folder: &Path) -> Option<String> {
    let p: toml::Table = std::fs::read_to_string(folder.join("pyproject.toml")).ok()?.parse().ok()?;
    p.get("tool")?.get("glacierpane")?.get("start")?.as_str()?;
    Some(p.get("project").and_then(|p| p.get("version")).and_then(|v| v.as_str()).unwrap_or("?").to_owned())
}

/// Project by name (`collection`) or path.
pub fn choose(root: &Path, name: &str) -> Result<Project, String> {
    if let Some(p) = std::path::absolute(name).ok().and_then(|p| read(&p)) {
        return Ok(p);
    }
    let mut all = search(root);
    let names: Vec<String> = all.iter().map(|p| p.short.clone()).collect();
    let hits: Vec<usize> = (0..all.len()).filter(|&i| all[i].short == name).collect();
    match hits.as_slice() {
        [i] => Ok(all.swap_remove(*i)),
        [_, _, ..] => Err(format!(
            "“{name}” exists several times. Please give the path:\n{}",
            hits.iter().map(|&i| format!("  {}", all[i].folder.display())).collect::<Vec<_>>().join("\n")
        )),
        [] => Err(format!(
            "Project “{name}” not found (available: {}). A project names its start file: in package.json \"glacierpane\": {{ \"start\": \"app.ts\" }}, in pyproject.toml [tool.glacierpane] start = \"app.py\"",
            names.join(", ")
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_only_folders_with_a_main_file() {
        // One level deeper, because `search` also searches next to the folder.
        let base = std::env::temp_dir().join(format!("glacierpane-projects-{}", std::process::id()));
        let w = base.join("glacierpane");
        for (o, content) in [
            ("a/one", r#"{"version":"1.0.0","glacierpane":{"start":"x.ts"}}"#),
            ("a/two", r#"{"version":"1.0.0"}"#),
            ("node_modules/three", r#"{"glacierpane":{"start":"x.ts"}}"#),
        ] {
            std::fs::create_dir_all(w.join(o)).unwrap();
            std::fs::write(w.join(o).join("package.json"), content).unwrap();
        }
        std::fs::create_dir_all(w.join("a/four")).unwrap();
        std::fs::write(w.join("a/four/pyproject.toml"), "[project]\nversion = \"2.0\"\n[tool.glacierpane]\nstart = \"x.py\"\n").unwrap();
        let names: Vec<(String, &str)> = search(&w).into_iter().map(|p| (p.short, p.language)).collect();
        assert_eq!(names, [("four".to_owned(), "python"), ("one".to_owned(), "typescript")]);
        assert_eq!(choose(&w, "four").unwrap().version, "2.0");
        assert_eq!(choose(&w, "one").unwrap().version, "1.0.0");
        assert!(choose(&w, "two").is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn finds_projects_next_to_the_framework() {
        let dev = std::env::temp_dir().join(format!("glacierpane-beside-{}", std::process::id()));
        let project = |o: &str| {
            std::fs::create_dir_all(dev.join(o)).unwrap();
            std::fs::write(dev.join(o).join("package.json"), r#"{"version":"1.0.0","glacierpane":{"start":"x.ts"}}"#).unwrap();
        };
        for w in ["glacierpane", "copy"] {
            std::fs::create_dir_all(dev.join(w).join("spec")).unwrap();
            std::fs::create_dir_all(dev.join(w).join("packager")).unwrap();
            std::fs::write(dev.join(w).join("spec/glacierpane.schema.json"), "{}").unwrap();
        }
        for o in ["glacierpane/apps/one", "copy/apps/one", "two", "group/three", "closed/deep/four"] {
            project(o);
        }
        let root = dev.join("glacierpane");
        let names: Vec<String> = search(&root).into_iter().map(|p| p.short).collect();
        assert_eq!(names, ["one", "three", "two"]);
        project("group/two");
        let error = choose(&root, "two").err().unwrap();
        assert!(error.contains("several times"), "{error}");
        assert!(choose(&root, dev.join("two").to_str().unwrap()).is_ok());
        std::fs::remove_dir_all(&dev).unwrap();
    }
}
