//! `licenses.txt` in every package (D-081): the licenses of everything that is in it. Most of them allow passing the
//! software on only together with their text.
//!
//! `collect` runs after building the host and the programs and writes down what was compiled into each of them.
//! `write` puts together the file for one package: app, Glacierpane, the programs it contains, and what the SDK names.

use crate::bundle;
use crate::check;
use crate::job::{Details, Job};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;

pub const FILE: &str = "licenses.txt";
/// With the finished programs: what is compiled into them (`Parts`).
const PARTS: &str = "licenses.json";
/// The build of the interface writes its npm packages here (variants/web/vite.config.ts).
pub const INTERFACE: &str = "interface-packages.json";

const GLACIERPANE: &str = include_str!("../../LICENSE");
const GLACIERPANE_NOTICE: &str = include_str!("../../NOTICE");
const WEBVIEW2: &str = include_str!("../licenses/webview2.txt");
const MINGW: &str = include_str!("../licenses/mingw-w64.txt");
const JACKSON: &str = include_str!("../licenses/jackson.txt");
/// For packages that name their license but do not bring its text along.
const STANDARD: [(&str, &str); 4] = [
    ("MIT", include_str!("../licenses/MIT.txt")),
    ("Apache-2.0", GLACIERPANE),
    ("BSD-3-Clause", include_str!("../licenses/BSD-3-Clause.txt")),
    ("MPL-2.0", include_str!("../licenses/MPL-2.0.txt")),
];
/// Compiled into the Python interpreter that the Python SDK packs along. Source: python-build-standalone, the release
/// named in sdks/python/glacierpane/package.py.
const PYTHON: [(&str, &str); 13] = [
    ("bzip2", include_str!("../licenses/python/bzip2.txt")),
    ("Expat", include_str!("../licenses/python/expat.txt")),
    ("libedit", include_str!("../licenses/python/libedit.txt")),
    ("libffi", include_str!("../licenses/python/libffi.txt")),
    ("liblzma", include_str!("../licenses/python/liblzma.txt")),
    ("libuuid", include_str!("../licenses/python/libuuid.txt")),
    ("mpdecimal", include_str!("../licenses/python/mpdecimal.txt")),
    ("ncurses", include_str!("../licenses/python/ncurses.txt")),
    ("OpenSSL", include_str!("../licenses/python/openssl-3.txt")),
    ("SQLite", include_str!("../licenses/python/sqlite.txt")),
    ("zlib", include_str!("../licenses/python/zlib.txt")),
    ("zlib-ng", include_str!("../licenses/python/zlib-ng.txt")),
    ("Zstandard", include_str!("../licenses/python/zstd.txt")),
];

/// Foreign software in the package.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Component {
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    /// As the package names it, usually an SPDX expression (`MIT OR Apache-2.0`).
    #[serde(default)]
    pub license: Option<String>,
    /// Where the source code is.
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub authors: Vec<String>,
    /// Folder of the package; its license files are read from it.
    pub folder: PathBuf,
}

#[derive(Deserialize, Serialize)]
struct Parts {
    /// Version and notices of the Rust standard library, which is in every program.
    rust: (String, String),
    /// Program → what is compiled into it.
    programs: BTreeMap<String, Vec<Component>>,
}

/// An entry of the finished file.
struct Entry {
    title: String,
    license: Option<String>,
    source: Option<String>,
    texts: Vec<String>,
}

impl Entry {
    fn fixed(title: &str, license: Option<&str>, source: Option<&str>, texts: &[&str]) -> Self {
        Self { title: title.into(), license: license.map(Into::into), source: source.map(Into::into), texts: texts.iter().map(|t| tidy(t)).collect() }
    }
}

// --- After building -------------------------------------------------------------------

/// Writes down for every program what is compiled into it. `target`: Rust target the programs were built for.
pub fn collect(root: &Path, cargo: &str, target: Option<&str>, manifests: &[(String, bool)], interface: &Path, parts: &Path) -> Result<(), String> {
    let target = match target {
        Some(t) => t.to_owned(),
        None => here(root)?,
    };
    let mut programs: BTreeMap<String, Vec<Component>> = BTreeMap::new();
    for (manifest, sound) in manifests {
        let options: &[&str] = if *sound { &["--locked", "--features", "sound"] } else { &["--locked"] };
        let (names, components) = metadata(root, cargo, &target, Path::new(manifest), options)?.compiled_in()?;
        for name in names {
            programs.insert(name, components.clone());
        }
    }
    let npm = packages(interface)?;
    programs.get_mut("glacierpane-host").ok_or("Licenses: glacierpane-host is missing")?.extend(npm);
    let all = Parts { rust: rust(root)?, programs };
    bundle::write(&parts.join(PARTS), &serde_json::to_vec_pretty(&all).expect("JSON"))
}

/// The list the build of the interface has written.
fn packages(interface: &Path) -> Result<Vec<Component>, String> {
    let text = std::fs::read(interface).map_err(|e| format!("{}: {e}", interface.display()))?;
    serde_json::from_slice(&text).map_err(|e| format!("{}: {e}", interface.display()))
}

fn metadata(root: &Path, cargo: &str, target: &str, manifest: &Path, options: &[&str]) -> Result<Metadata, String> {
    let out = Command::new(cargo)
        .args(["metadata", "--format-version", "1", "--filter-platform", target, "--manifest-path"])
        .arg(manifest)
        .args(options)
        .current_dir(root)
        .output()
        .map_err(|e| format!("cargo metadata: {e}"))?;
    if !out.status.success() {
        return Err(format!("Licenses of {}:\n{}", manifest.display(), String::from_utf8_lossy(&out.stderr)));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| format!("cargo metadata: {e}"))
}

/// Ask rustc. In the repository: which version counts is in its rust-toolchain.toml; elsewhere there may be none.
fn rustc(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new(crate::tools::program("rustc")).args(args).current_dir(root).output().map_err(|e| format!("rustc: {e}"))?;
    if !out.status.success() {
        return Err(format!("rustc {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// Rust target of this computer.
fn here(root: &Path) -> Result<String, String> {
    rustc(root, &["-vV"])?.lines().find_map(|z| z.strip_prefix("host: ")).map(str::to_owned).ok_or_else(|| "rustc -vV names no target".into())
}

/// Version and notices of the Rust standard library; rustc brings them along (as HTML).
fn rust(root: &Path) -> Result<(String, String), String> {
    let file = Path::new(&rustc(root, &["--print", "sysroot"])?).join("share/doc/rust/COPYRIGHT-library.html");
    let html = std::fs::read_to_string(&file).map_err(|e| format!("Licenses of the Rust standard library: {}: {e}", file.display()))?;
    let version = rustc(root, &["--version"])?.split(' ').nth(1).unwrap_or_default().to_owned();
    Ok((version, plain(&html)))
}

#[derive(Deserialize)]
struct Metadata {
    packages: Vec<Package>,
    resolve: Resolve,
}

#[derive(Deserialize)]
struct Package {
    id: String,
    name: String,
    version: String,
    license: Option<String>,
    repository: Option<String>,
    authors: Vec<String>,
    manifest_path: PathBuf,
    targets: Vec<Target>,
}

#[derive(Deserialize)]
struct Target {
    name: String,
    kind: Vec<String>,
}

#[derive(Deserialize)]
struct Resolve {
    nodes: Vec<Node>,
    root: Option<String>,
}

#[derive(Deserialize)]
struct Node {
    id: String,
    deps: Vec<Dep>,
}

#[derive(Deserialize)]
struct Dep {
    pkg: String,
    dep_kinds: Vec<DepKind>,
}

#[derive(Deserialize)]
struct DepKind {
    /// None: a normal dependency; otherwise `dev` or `build`, which do not get into the program.
    kind: Option<String>,
}

impl Metadata {
    /// Programs of the package and everything that is compiled into them.
    fn compiled_in(&self) -> Result<(Vec<String>, Vec<Component>), String> {
        let root = self.resolve.root.as_deref().ok_or("cargo metadata: no package")?;
        let nodes: HashMap<&str, &Node> = self.resolve.nodes.iter().map(|k| (k.id.as_str(), k)).collect();
        let (mut seen, mut open) = (BTreeSet::from([root]), vec![root]);
        while let Some(id) = open.pop() {
            for d in nodes.get(id).into_iter().flat_map(|k| &k.deps) {
                if d.dep_kinds.iter().any(|k| k.kind.is_none()) && seen.insert(&d.pkg) {
                    open.push(&d.pkg);
                }
            }
        }
        let own = self.packages.iter().find(|p| p.id == root).ok_or("cargo metadata: no package")?;
        let names = own.targets.iter().filter(|t| t.kind.iter().any(|k| k == "bin")).map(|t| t.name.clone()).collect();
        let components = self.packages.iter().filter(|p| p.id != root && seen.contains(p.id.as_str())).map(Package::component).collect();
        Ok((names, components))
    }
}

impl Package {
    fn component(&self) -> Component {
        Component {
            name: self.name.clone(),
            version: Some(self.version.clone()),
            license: self.license.clone(),
            source: self.repository.clone().or_else(|| Some(format!("https://crates.io/crates/{}", self.name))),
            authors: self.authors.clone(),
            folder: self.manifest_path.parent().map(Path::to_path_buf).unwrap_or_default(),
        }
    }
}

// --- For a package --------------------------------------------------------------------

/// Puts `licenses.txt` into the bundle. `programs`: names of the Glacierpane programs in it.
pub fn write(a: &Job, programs: &[&str]) -> Result<(), String> {
    let file = a.parts.join(PARTS);
    let text = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    let known: Parts = serde_json::from_slice(&text).map_err(|e| format!("{}: {e}", file.display()))?;

    let mut components: Vec<&Component> = a.components.iter().collect();
    for p in programs {
        components.extend(known.programs.get(*p).ok_or_else(|| format!("{}: {p} is missing", file.display()))?);
    }
    let mut entries = always(&known.rust);
    if a.language == "python" {
        entries.extend(PYTHON.iter().map(|(name, text)| Entry::fixed(&format!("{name} (in Python)"), None, None, &[text])));
    }
    if check::for_windows(&a.format) {
        entries.push(Entry::fixed("Microsoft Edge WebView2 SDK", Some("BSD-3-Clause"), Some("https://www.nuget.org/packages/Microsoft.Web.WebView2"), &[WEBVIEW2]));
    }
    if check::build_kind(&a.format) == Some("mingw") {
        entries.push(Entry::fixed("mingw-w64 runtime", None, Some("https://www.mingw-w64.org"), &[MINGW]));
    }
    entries.extend(read(&components)?);
    finish(&a.details, a.project.as_deref(), a.require_licenses, entries, &a.bundle.join(FILE))
}

/// What is in every package.
fn always(rust: &(String, String)) -> Vec<Entry> {
    vec![
        Entry::fixed("Glacierpane", Some("Apache-2.0"), Some("https://glacierpane.eu"), &[GLACIERPANE_NOTICE, GLACIERPANE]),
        Entry::fixed(&format!("Rust standard library {}", rust.0), Some("MIT OR Apache-2.0"), Some("https://github.com/rust-lang/rust"), &[&rust.1]),
    ]
}

fn finish(details: &Details, project: Option<&Path>, require: bool, entries: Vec<Entry>, target: &Path) -> Result<(), String> {
    let missing: Vec<String> = entries
        .iter()
        .filter(|e| e.texts.is_empty())
        .map(|e| format!("no license text found for {} ({})", e.title, e.license.as_deref().unwrap_or("no license named")))
        .collect();
    if require && !missing.is_empty() {
        return Err(format!("The app requires licenses for everything in the package (requireLicenses), but:\n  {}", missing.join("\n  ")));
    }
    for m in missing {
        // stderr: android.mjs uses stdout for its result.
        eprintln!("  Note: {m} – please check whether you may pass it on.");
    }
    let own = project.map_or(Ok(vec![]), |p| texts(p, 0))?;
    bundle::write(target, render(details, &own, entries).as_bytes())
}

// --- Android --------------------------------------------------------------------------

/// Order from variants/web/dev/android.mjs (`packager licenses`): there the packager does not build the package.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Android {
    root: PathBuf,
    details: Details,
    project: Option<PathBuf>,
    #[serde(default)]
    require_licenses: bool,
    /// Cargo.toml and the Rust target it is built for.
    manifests: Vec<(PathBuf, String)>,
    /// What the build of the interface has written; here the app is in it too.
    interface: PathBuf,
    /// The finished file.
    output: PathBuf,
}

/// Java libraries in every apk: dependencies of Tauri's Android part and ours (biometric, autofill), with everything
/// they bring along. All are under Apache-2.0 according to their details at Google and Maven Central.
const JAVA: [(&str, &str); 6] = [
    ("AndroidX", "https://github.com/androidx/androidx"),
    ("Material Components for Android", "https://github.com/material-components/material-components-android"),
    ("Kotlin standard library", "https://github.com/JetBrains/kotlin"),
    ("kotlinx.coroutines", "https://github.com/Kotlin/kotlinx.coroutines"),
    ("JetBrains Java annotations", "https://github.com/JetBrains/java-annotations"),
    ("Guava ListenableFuture", "https://github.com/google/guava"),
];

pub fn android(a: &Android) -> Result<(), String> {
    let cargo = crate::tools::program("cargo");
    let mut components = packages(&a.interface)?;
    for (manifest, target) in &a.manifests {
        components.extend(metadata(&a.root, &cargo, target, manifest, &[])?.compiled_in()?.1);
    }
    let mut entries = always(&rust(&a.root)?);
    entries.extend(JAVA.iter().map(|(name, source)| Entry::fixed(name, Some("Apache-2.0"), Some(source), &[GLACIERPANE])));
    entries.push(Entry::fixed("Jackson", Some("Apache-2.0"), Some("https://github.com/FasterXML/jackson"), &[JACKSON, GLACIERPANE]));
    entries.extend(read(&components.iter().collect::<Vec<_>>())?);
    finish(&a.details, a.project.as_deref(), a.require_licenses, entries, &a.output)
}

// --------------------------------------------------------------------------------------

fn read(components: &[&Component]) -> Result<Vec<Entry>, String> {
    let mut seen = BTreeSet::new();
    let mut entries = Vec::new();
    for k in components {
        let title = match &k.version {
            Some(v) => format!("{} {v}", k.name),
            None => k.name.clone(),
        };
        if !seen.insert(title.clone()) {
            continue;
        }
        let mut found = texts(&k.folder, 3)?;
        if found.is_empty() {
            // Parts of Glacierpane itself: covered by its own entry.
            if k.name.starts_with("glacierpane") || k.name.starts_with("@glacierpane/") {
                continue;
            }
            found = standard(k);
        }
        entries.push(Entry { title, license: k.license.clone(), source: k.source.clone(), texts: found });
    }
    Ok(entries)
}

/// Text of an HTML page without its markup.
fn plain(html: &str) -> String {
    let body = html.split_once("<body>").map_or(html, |(_, b)| b);
    let mut out = String::new();
    for (i, part) in body.split('<').enumerate() {
        out += if i == 0 { part } else { part.split_once('>').map_or("", |(_, t)| t) };
    }
    for (from, to) in [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#34;", "\""), ("&#39;", "'"), ("&#x27;", "'"), ("&amp;", "&")] {
        out = out.replace(from, to);
    }
    // At most one empty line in a row.
    let mut rows: Vec<&str> = Vec::new();
    for z in out.lines().map(str::trim_end) {
        if !(z.trim().is_empty() && rows.last().is_none_or(|l| l.is_empty())) {
            rows.push(if z.trim().is_empty() { "" } else { z });
        }
    }
    rows.join("\n")
}

/// License files in a folder; `depth`: how many levels of subfolders (embedded C code often has its own).
fn texts(folder: &Path, depth: usize) -> Result<Vec<String>, String> {
    let f = |e: std::io::Error| format!("{}: {e}", folder.display());
    let mut entries = std::fs::read_dir(folder).map_err(f)?.collect::<Result<Vec<_>, _>>().map_err(f)?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    let mut out: Vec<String> = Vec::new();
    for e in entries {
        let name = e.file_name().to_string_lossy().to_lowercase();
        let path = e.path();
        let kind = e.file_type().map_err(f)?;
        let new = if kind.is_dir() {
            let skip = depth == 0 || name.starts_with('.') || ["node_modules", "target", "test", "tests", "examples", "__pycache__"].contains(&name.as_str());
            if skip { vec![] } else { texts(&path, depth - 1)? }
        } else if path.is_file() && is_license(&name) {
            vec![tidy(&String::from_utf8_lossy(&std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?))]
        } else {
            vec![]
        };
        for t in new {
            if !t.is_empty() && !out.contains(&t) {
                out.push(t);
            }
        }
    }
    Ok(out)
}

/// `name` in lower case. Not source code that only happens to be called that (`license.rs`).
fn is_license(name: &str) -> bool {
    let starts = ["license", "licence", "copying", "copyright", "notice", "unlicense", "mit-license"].iter().any(|a| name.starts_with(a));
    let code = ["rs", "js", "cjs", "mjs", "ts", "tsx", "map", "json", "toml", "yml", "yaml", "py", "pyc", "c", "h", "html", "css", "sh", "svg", "png"];
    starts && !Path::new(name).extension().and_then(|e| e.to_str()).is_some_and(|e| code.contains(&e))
}

/// Same line ends and no empty edges, so that the same text is recognized.
fn tidy(t: &str) -> String {
    t.trim_start_matches('\u{feff}').replace("\r\n", "\n").trim_matches('\n').trim_end().to_owned()
}

/// The usual text of the licenses the package names.
fn standard(k: &Component) -> Vec<String> {
    let expression = k.license.as_deref().unwrap_or_default();
    let ids: Vec<&str> = expression.split(|c: char| c.is_whitespace() || "()/,".contains(c)).collect();
    let holder = if k.authors.is_empty() { format!("the authors of {}", k.name) } else { k.authors.join(", ") };
    STANDARD
        .iter()
        .filter(|(id, _)| ids.contains(id))
        .map(|(_, t)| tidy(&t.replace("<year> <copyright holders>", &holder).replace("<year> <owner>. ", &holder)))
        .collect()
}

fn render(d: &Details, own: &[String], mut entries: Vec<Entry>) -> String {
    let line = "=".repeat(80);
    let mut out = format!("{} {}\n", d.name, d.version);
    if let Some(l) = &d.license {
        out += &format!("License: {l}\n");
    }
    for t in own {
        out += &format!("\n{t}\n");
    }
    entries.sort_by_key(|e| e.title.to_lowercase());
    out += &format!("\n{line}\nThis package also contains the following software. The license texts are below the list.\n\n");
    for e in &entries {
        out += &format!("- {} – {}", e.title, e.license.as_deref().unwrap_or("see below"));
        out += &e.source.as_deref().map(|q| format!(" – {q}")).unwrap_or_default();
        out.push('\n');
    }
    // The same text only once, in the order of the list.
    let mut order: Vec<(&str, Vec<&str>)> = Vec::new();
    for e in &entries {
        for t in &e.texts {
            match order.iter_mut().find(|(text, _)| text == t) {
                Some((_, titles)) => titles.push(&e.title),
                None => order.push((t, vec![&e.title])),
            }
        }
    }
    for (text, titles) in order {
        out += &format!("\n{line}\n{}\n{}\n\n{text}\n", titles.join(", "), "-".repeat(80));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job::tests::details;

    fn component(name: &str, license: &str, folder: &Path) -> Component {
        Component { name: name.into(), version: Some("1.0".into()), license: Some(license.into()), source: None, authors: vec!["Jo <jo@x>".into()], folder: folder.into() }
    }

    #[test]
    fn finds_texts_and_falls_back_to_the_standard_text() {
        let dev = std::env::temp_dir().join(format!("glacierpane-licenses-{}", std::process::id()));
        for (file, text) in [("a/LICENSE-MIT", "MIT text\r\n"), ("a/license.rs", "code"), ("a/vendor/zlib/COPYING", "zlib text"), ("b/LICENSE", "MIT text"), ("c/x", ""), ("d/x", ""), ("e/x", "")] {
            let p = dev.join(file);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        let list = [component("a", "MIT", &dev.join("a")), component("b", "MIT", &dev.join("b")), component("c", "MIT/Apache-2.0", &dev.join("c")),
            component("d", "Strange-1.0", &dev.join("d")), component("glacierpane-e", "Apache-2.0", &dev.join("e")), component("a", "MIT", &dev.join("a"))];
        let entries = read(&list.iter().collect::<Vec<_>>()).unwrap();
        std::fs::remove_dir_all(&dev).unwrap();
        assert_eq!(entries.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(), ["a 1.0", "b 1.0", "c 1.0", "d 1.0"]);
        assert_eq!(entries[0].texts, ["MIT text", "zlib text"]);
        assert!(entries[2].texts.len() == 2 && entries[2].texts[0].contains("Copyright (c) Jo <jo@x>"));
        assert!(entries[3].texts.is_empty());

        let text = render(&details("App", "de.x.app", "1"), &["own text".into()], entries);
        assert!(text.contains("own text") && text.contains("- a 1.0 – MIT\n") && text.contains("\na 1.0, b 1.0\n"), "{text}");
        assert_eq!(text.matches("MIT text").count(), 1);
    }

    #[test]
    fn stops_without_a_license_only_if_the_app_wants_it() {
        let dev = std::env::temp_dir().join(format!("glacierpane-require-{}", std::process::id()));
        std::fs::create_dir_all(&dev).unwrap();
        let file = dev.join(FILE);
        let run = |require, texts: &[&str]| finish(&details("App", "de.x.app", "1"), None, require, vec![Entry::fixed("odd 1.0", None, None, texts)], &file);
        let error = run(true, &[]).unwrap_err();
        assert!(error.contains("odd 1.0 (no license named)"), "{error}");
        assert!(!file.exists());
        assert!(run(true, &["text"]).is_ok());
        assert!(run(false, &[]).is_ok() && file.exists());
        std::fs::remove_dir_all(&dev).unwrap();
    }

    #[test]
    fn html_becomes_text() {
        assert_eq!(plain("<html><body>\n<h1>A</h1>\n\n\n<p>x &lt;b&gt; &amp;lt;</p></body>"), "A\n\nx <b> &lt;");
    }

    #[test]
    fn only_normal_dependencies_count() {
        let p = |n: &str, kind: &str| format!(r#"{{"id":"{n}","name":"{n}","version":"1","license":"MIT","repository":null,"authors":[],"manifest_path":"/{n}/Cargo.toml","targets":[{{"name":"{n}","kind":["{kind}"]}}]}}"#);
        let text = format!(
            r#"{{"packages":[{},{},{},{}],"resolve":{{"root":"app","nodes":[
                {{"id":"app","deps":[{{"pkg":"a","dep_kinds":[{{"kind":null}}]}},{{"pkg":"b","dep_kinds":[{{"kind":"build"}}]}}]}},
                {{"id":"a","deps":[{{"pkg":"c","dep_kinds":[{{"kind":"dev"}},{{"kind":null}}]}}]}},{{"id":"b","deps":[]}},{{"id":"c","deps":[]}}]}}}}"#,
            p("app", "bin"), p("a", "lib"), p("b", "lib"), p("c", "lib")
        );
        let (names, parts) = serde_json::from_str::<Metadata>(&text).unwrap().compiled_in().unwrap();
        assert_eq!(names, ["app"]);
        assert_eq!(parts.iter().map(|k| k.name.as_str()).collect::<Vec<_>>(), ["a", "c"]);
    }
}
