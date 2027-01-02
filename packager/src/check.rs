//! Which packages work for an app – and if not, why? (D-036)

struct Format {
    name: &'static str,
    /// System on which the package is installed.
    target: &'static str,
    /// Systems on which it can be built (values of `std::env::consts::OS`).
    buildable_under: &'static [&'static str],
    done: bool,
}

const FORMATS: &[Format] = &[
    Format { name: "rpm", target: "Linux", buildable_under: &["linux"], done: true },
    Format { name: "deb", target: "Linux", buildable_under: &["linux"], done: false },
    Format { name: "appimage", target: "Linux", buildable_under: &["linux"], done: false },
    // Two build kinds for Windows, always distinguishable by name (D-039).
    Format { name: "msi", target: "Windows", buildable_under: &["windows"], done: true },
    Format { name: "msi-mingw", target: "Windows", buildable_under: &["linux"], done: true },
    Format { name: "apk", target: "Android", buildable_under: &["linux", "windows", "macos"], done: false },
    Format { name: "ipa", target: "iOS", buildable_under: &["macos"], done: false },
];

pub fn for_windows(format: &str) -> bool {
    FORMATS.iter().any(|f| f.name == format && f.target == "Windows")
}

/// What the programs for Windows are compiled with; shown in the file name, `app.json` and “Apps”.
pub fn build_kind(format: &str) -> Option<&'static str> {
    match format {
        "msi" => Some("windows"),
        "msi-mingw" => Some("mingw"),
        _ => None,
    }
}

#[derive(Debug, PartialEq)]
enum Verdict {
    Works,
    /// Not possible for this app, on no computer.
    AppNot(String),
    /// Possible, but not on this computer.
    ComputerNot(String),
    NotYet,
}

/// Only TypeScript reaches all target systems (D-033).
fn language_works(language: &str, target: &str) -> bool {
    language == "typescript" || !matches!(target, "Android" | "iOS")
}

pub fn language_name(language: &str) -> &str {
    match language {
        "typescript" => "TypeScript",
        "python" => "Python",
        s => s,
    }
}

fn verdict(f: &Format, language: &str, computer: &str) -> Verdict {
    if !language_works(language, f.target) {
        return Verdict::AppNot(format!("{} is not supported on {}", language_name(language), f.target));
    }
    if !f.buildable_under.contains(&computer) {
        let place: Vec<&str> = f
            .buildable_under
            .iter()
            .map(|s| match *s {
                "linux" => "Linux",
                "windows" => "Windows",
                _ => "macOS",
            })
            .collect();
        return Verdict::ComputerNot(format!("works for this app, but can only be built on {}", place.join(", ")));
    }
    if f.done { Verdict::Works } else { Verdict::NotYet }
}

/// Formats that can be built for this language on this computer.
pub fn possible(language: &str) -> Vec<&'static str> {
    FORMATS.iter().filter(|f| verdict(f, language, std::env::consts::OS) == Verdict::Works).map(|f| f.name).collect()
}

/// Overview for the developer (call without a format).
pub fn overview(language: &str) -> String {
    FORMATS
        .iter()
        .map(|f| {
            let (char, text) = match verdict(f, language, std::env::consts::OS) {
                Verdict::Works => ("yes ", String::new()),
                Verdict::AppNot(g) => ("no  ", g),
                Verdict::ComputerNot(g) => ("no  ", g),
                Verdict::NotYet => ("no  ", "the packager cannot do this yet".into()),
            };
            format!("  {char} {:<10} {:<8} {text}", f.name, f.target).trim_end().to_owned() + "\n"
        })
        .collect()
}

/// Do all named formats work? Otherwise the reason, before anything is built.
pub fn all<'a>(language: &str, formats: impl Iterator<Item = &'a str>) -> Result<(), String> {
    let mut reasons = Vec::new();
    for name in formats {
        let Some(f) = FORMATS.iter().find(|f| f.name == name) else {
            let known: Vec<&str> = FORMATS.iter().map(|f| f.name).collect();
            reasons.push(format!("{name}: unknown format (known: {})", known.join(", ")));
            continue;
        };
        match verdict(f, language, std::env::consts::OS) {
            Verdict::Works => {}
            Verdict::AppNot(g) | Verdict::ComputerNot(g) => reasons.push(format!("{name}: {g}")),
            Verdict::NotYet => reasons.push(format!("{name}: the packager cannot do this yet")),
        }
    }
    if reasons.is_empty() { Ok(()) } else { Err(reasons.join("\n")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(name: &str, language: &str, computer: &str) -> Verdict {
        verdict(FORMATS.iter().find(|f| f.name == name).unwrap(), language, computer)
    }

    #[test]
    fn app_and_computer_are_different_reasons() {
        assert_eq!(u("rpm", "typescript", "linux"), Verdict::Works);
        assert!(matches!(u("ipa", "python", "macos"), Verdict::AppNot(_)));
        assert!(matches!(u("apk", "python", "linux"), Verdict::AppNot(_)));
        assert!(matches!(u("ipa", "typescript", "linux"), Verdict::ComputerNot(_)));
        assert!(matches!(u("rpm", "typescript", "windows"), Verdict::ComputerNot(_)));
        assert_eq!(u("apk", "typescript", "linux"), Verdict::NotYet);
        assert_eq!(u("msi-mingw", "typescript", "linux"), Verdict::Works);
        assert!(matches!(u("msi", "typescript", "linux"), Verdict::ComputerNot(_)));
        assert!(matches!(u("msi-mingw", "typescript", "windows"), Verdict::ComputerNot(_)));
    }

    #[test]
    fn unknown_format_is_rejected() {
        assert!(all("typescript", ["xyz"].into_iter()).unwrap_err().contains("unknown format"));
    }
}
