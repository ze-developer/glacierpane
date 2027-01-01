//! System libraries a program needs – read from the ELF file, in the notation rpm knows:
//! `libc.so.6(GLIBC_2.34)(64bit)`.
//! This way the system refuses the installation if something is missing, instead of the app failing at start.

use goblin::elf::Elf;
use std::collections::BTreeSet;

/// Empty if the file is not an ELF program (e.g. JavaScript).
pub fn read(bytes: &[u8]) -> Result<BTreeSet<String>, String> {
    let mut out = BTreeSet::new();
    if !bytes.starts_with(b"\x7fELF") {
        return Ok(out);
    }
    let elf = Elf::parse(bytes).map_err(|e| e.to_string())?;
    let bit = if elf.is_64 { "(64bit)" } else { "" };
    for lib in &elf.libraries {
        // The loader itself (ld-linux) always comes with glibc.
        if !lib.starts_with("ld-linux") {
            out.insert(if elf.is_64 { format!("{lib}(){bit}") } else { (*lib).to_owned() });
        }
    }
    if let Some(verneed) = &elf.verneed {
        for v in verneed.iter() {
            let Some(lib) = elf.dynstrtab.get_at(v.vn_file) else { continue };
            if lib.starts_with("ld-linux") {
                continue;
            }
            for aux in v.iter() {
                if let Some(version) = elf.dynstrtab.get_at(aux.vna_name) {
                    out.insert(format!("{lib}({version}){bit}"));
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(target_os = "linux")]
    fn own_program_needs_glibc() {
        let me = std::fs::read(std::env::current_exe().unwrap()).unwrap();
        let a = super::read(&me).unwrap();
        assert!(a.iter().any(|d| d.starts_with("libc.so.6()")), "{a:?}");
        assert!(a.iter().any(|d| d.starts_with("libc.so.6(GLIBC_")), "{a:?}");
        assert!(super::read(b"#!/bin/sh\n").unwrap().is_empty());
    }
}
