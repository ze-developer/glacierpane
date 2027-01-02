//! Started without arguments: choose project and package. On Windows a double click on the exe is enough.

use crate::{run, projects, check};
use std::io::{BufRead, IsTerminal, Write};

pub fn start() -> Result<(), String> {
    println!("Glacierpane packager {}\n", crate::version());
    let result = choose();
    if let Err(e) = &result {
        eprintln!("\nError: {e}");
    }
    // After a double click the window would otherwise close immediately.
    if cfg!(windows) && std::io::stdin().is_terminal() {
        input("\nPress Enter to close ");
    }
    if result.is_ok() { Ok(()) } else { Err(String::new()) }
}

fn choose() -> Result<(), String> {
    let root = projects::repo_root()?;
    let all = projects::search(&root);
    if all.is_empty() {
        return Err(format!("No projects found in {} or next to it.", root.display()));
    }
    println!("Projects in {}:", root.display());
    let inside = all.iter().filter(|p| p.folder.starts_with(&root)).count();
    for (i, p) in all.iter().enumerate() {
        if i == inside {
            println!("Projects next to it in {}:", root.parent().unwrap_or(&root).display());
        }
        println!("  {}  {:<14} {:<8} {}", i + 1, p.short, p.version, check::language_name(p.language));
    }
    let Some(p) = number("\nWhich project?", all.len()).map(|i| &all[i]) else { return Ok(()) };

    println!("\nPackages for {}:", p.short);
    print!("{}", check::overview(p.language));
    let formats = check::possible(p.language);
    let format = match formats.as_slice() {
        [] => return Err("No package can be built for this project on this computer.".into()),
        [one] => {
            if !yes(&format!("\nBuild {one}?")) {
                return Ok(());
            }
            *one
        }
        multiple => {
            println!();
            for (i, f) in multiple.iter().enumerate() {
                println!("  {}  {f}", i + 1);
            }
            let Some(i) = number("Which package?", multiple.len()) else { return Ok(()) };
            multiple[i]
        }
    };
    println!();
    run::package(&root, p, format, &mut yes)?;
    println!("\nDone. Open the file to install{}.", if check::for_windows(format) && !cfg!(windows) { " – in Windows" } else { "" });
    if check::for_windows(format) {
        println!("Uninstall: Settings > Apps.");
    }
    Ok(())
}

/// One line from the user; `None` at the end of the input.
fn input(question: &str) -> Option<String> {
    print!("{question}");
    let _ = std::io::stdout().flush();
    let mut z = String::new();
    match std::io::stdin().lock().read_line(&mut z) {
        Ok(n) if n > 0 => Some(z.trim().to_owned()),
        _ => None,
    }
}

/// Number 1..=`count` as an index; empty input or end of input = cancel.
fn number(question: &str, count: usize) -> Option<usize> {
    loop {
        let z = input(&format!("{question} (number, empty = cancel) ")).filter(|z| !z.is_empty())?;
        match z.parse::<usize>() {
            Ok(n) if (1..=count).contains(&n) => return Some(n - 1),
            _ => println!("Please enter a number from 1 to {count}."),
        }
    }
}

/// Yes/no question; Enter = yes, end of input = no (never install without being asked).
pub fn yes(question: &str) -> bool {
    input(&format!("{question} [Y/n] ")).is_some_and(|z| matches!(z.to_lowercase().as_str(), "" | "y" | "yes"))
}
