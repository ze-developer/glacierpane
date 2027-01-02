//! rpm package from the app bundle (Fedora, openSUSE). Does not need `rpmbuild`.
//!
//! It is installed into `/opt/<id>/`; plus a start entry `<id>.desktop` (equal to the window id, D-028) and icons. The
//! package is named like the app id: the display name could be the same as a package of the distribution and replace
//! it.

use crate::dependencies;
use crate::job::{Details, Job};
use crate::bundle::{ICON_SIZES, content, folder, write};
use rpm::{BuildConfig, CompressionWithLevel, Dependency, FileOptions, PackageBuilder};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn build(a: &Job) -> Result<PathBuf, String> {
    let on = &a.details;
    let f = |e: rpm::Error| format!("rpm: {e}");
    let arch = std::env::consts::ARCH;
    let short = on.short_name();
    let target = format!("/opt/{}", on.id);
    let summary = on.description.as_deref().unwrap_or(&on.name);
    let license = on.license.as_deref().unwrap_or("Unknown");
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs();

    let mut p = PackageBuilder::new(&on.id, &rpm_version(&on.version), license, arch, summary);
    p.using_config(BuildConfig::v4().compression(CompressionWithLevel::Zstd(10)))
        .release(stamp(now))
        .description(summary);

    // The bundle: the folders belong to the package so that nothing is left behind when uninstalling.
    let (files, subfolder) = content(&a.bundle)?;
    p.with_dir_entry(FileOptions::dir(&target).permissions(0o755)).map_err(f)?;
    for o in subfolder {
        p.with_dir_entry(FileOptions::dir(format!("{target}/{o}")).permissions(0o755)).map_err(f)?;
    }
    let mut needs: BTreeSet<String> = BTreeSet::from(["/bin/sh".to_owned()]);
    for d in files {
        let bytes = std::fs::read(a.bundle.join(&d)).map_err(|e| format!("{d}: {e}"))?;
        // Do not take over permissions from the disk: in the build folder they are often tighter.
        let program = bytes.starts_with(b"\x7fELF") || d == short;
        needs.extend(dependencies::read(&bytes).map_err(|e| format!("{d}: {e}"))?);
        let mut options = FileOptions::new(format!("{target}/{d}")).permissions(if program { 0o755 } else { 0o644 });
        if d == crate::licenses::FILE {
            options = options.license(); // rpm -q --licensefiles
        }
        p.with_file_contents(bytes, options).map_err(f)?;
    }
    for b in needs {
        p.requires(Dependency::any(b));
    }

    p.with_file_contents(
        launcher_entry(on, &target),
        FileOptions::new(format!("/usr/share/applications/{}.desktop", on.id)).permissions(0o644),
    )
    .map_err(f)?;
    if !on.filetypes.is_empty() {
        // The system reads the file by itself after the installation (trigger of shared-mime-info).
        p.with_file_contents(mime_types(on), FileOptions::new(format!("/usr/share/mime/packages/{}.xml", on.id)).permissions(0o644))
            .map_err(f)?;
    }
    for g in ICON_SIZES {
        let icon = std::fs::read(a.bundle.join(format!("icons/{g}.png"))).map_err(|e| e.to_string())?;
        p.with_file_contents(icon, FileOptions::new(format!("/usr/share/icons/hicolor/{g}x{g}/apps/{}.png", on.id)).permissions(0o644))
            .map_err(f)?;
    }

    let mut bytes = Vec::new();
    p.build().map_err(f)?.write(&mut bytes).map_err(f)?;
    folder(&a.output)?;
    let file = a.output.join(format!("{short}-{}.{arch}.rpm", on.version));
    // First write completely, then rename: never half a package under the final name.
    let part = file.with_extension("rpm.part");
    write(&part, &bytes)?;
    std::fs::rename(&part, &file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(file)
}

/// rpm allows no “-” in versions; “~” sorts prereleases before the finished one.
fn rpm_version(v: &str) -> String {
    v.replacen('-', "~", 1).replace('-', ".")
}

/// Build time as the release (UTC, `20261213.014805`). So every new build of the same version is an update for the
/// system and replaces the old one.
fn stamp(seconds: u64) -> String {
    let (days, rest) = (seconds / 86400, seconds % 86400);
    // Days since 1970 → date (method by Howard Hinnant, “civil_from_days”).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let tag = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!("{year:04}{month:02}{tag:02}.{:02}{:02}{:02}", rest / 3600, rest / 60 % 60, rest % 60)
}

fn launcher_entry(on: &Details, target: &str) -> String {
    // “\” starts special characters in .desktop files; line breaks would open new entries.
    let clean = |s: &str| s.replace('\\', "\\\\").replace(char::is_control, " ");
    let comment = on.description.as_deref().map(|b| format!("Comment={}\n", clean(b))).unwrap_or_default();
    // Last, what the app opens only incidentally. The desktop determines the default program for it.
    let mime: String = on.filetypes.iter().filter(|t| !t.aside()).chain(on.filetypes.iter().filter(|t| t.aside())).flat_map(|t| &t.mime).map(|m| format!("{m};")).collect();
    // %F: the opened files; only if the app opens any.
    let (open, mime) = if mime.is_empty() { ("", String::new()) } else { (" %F", format!("MimeType={mime}\n")) };
    format!(
        "[Desktop Entry]\nType=Application\nName={}\n{comment}Exec={target}/{}{open}\n{mime}Icon={id}\nStartupWMClass={id}\nTerminal=false\nCategories=Utility;\n",
        clean(&on.name),
        on.short_name(),
        id = on.id,
    )
}

/// File types of the app for shared-mime-info: extension → MIME type.
fn mime_types(on: &Details) -> String {
    let xml = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<mime-info xmlns=\"http://www.freedesktop.org/standards/shared-mime-info\">\n");
    // The system already knows common types (pdf); only the app's own ones here.
    for t in on.filetypes.iter().filter(|t| !t.aside()) {
        let Some(m) = t.mime.first() else { continue };
        out += &format!("  <mime-type type=\"{m}\">\n    <comment>{}</comment>\n", xml(&t.name));
        for alias in &t.mime[1..] {
            out += &format!("    <alias type=\"{alias}\"/>\n");
        }
        for e in &t.extensions {
            // Weight above the usual (50): the files are often archives at the same time.
            out += &format!("    <glob pattern=\"*.{e}\" weight=\"60\"/>\n");
        }
        out += "  </mime-type>\n";
    }
    out + "</mime-info>\n"
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job::tests::details;

    #[test]
    fn versions() {
        assert_eq!(rpm_version("1.2.0"), "1.2.0");
        assert_eq!(rpm_version("1.0.0-beta-2.1"), "1.0.0~beta.2.1");
    }

    #[test]
    fn stamp_is_date_and_time() {
        assert_eq!(stamp(0), "19700101.000000");
        assert_eq!(stamp(951_782_400), "20000229.000000");
        assert_eq!(stamp(1_798_761_599), "20261231.235959");
    }

    #[test]
    fn launcher_entry_points_to_the_launcher() {
        let mut a = details("My App", "de.x.app", "1");
        a.description = Some("Line 1\nExec=evil".into());
        let e = launcher_entry(&a, "/opt/de.x.app");
        assert!(e.contains("\nExec=/opt/de.x.app/my-app\n"));
        assert_eq!(e.matches("\nExec=").count(), 1);
        assert!(!e.contains("MimeType"));
    }

    #[test]
    fn file_types_are_in_the_launcher_entry_and_the_mime_file() {
        let mut a = details("App", "de.x.app", "1");
        a.filetypes = vec![crate::job::Filetype { name: "Card <1>".into(), extensions: vec!["pkpass".into()], mime: vec!["a/x".into(), "a/y".into()], rank: None }];
        let e = launcher_entry(&a, "/opt/de.x.app");
        assert!(e.contains("/start-app %F\nMimeType=a/x;a/y;\nIcon="), "{e}");
        let m = mime_types(&a);
        assert!(m.contains("<mime-type type=\"a/x\">") && m.contains("<alias type=\"a/y\"/>") && m.contains("*.pkpass") && m.contains("Card &lt;1&gt;"));
    }
}
