//! Where a buffer is stored (spec/buffer.md, “Where a buffer is stored”):
//!
//! - **File** (desktop): in the buffer folder, mapped into memory by writer and reader – between processes.
//! - **Memory** (browser, WebAssembly; for checking also with the feature `in-memory`): a block in the memory of the
//!   module, found in a list by its name – writer and reader in the same module.
//!
//! The rest of the library sees only [`Block`]: start, length, fetch anew, enlarge. Format and method (counters, pages)
//! are the same everywhere.

#[cfg(not(any(target_arch = "wasm32", feature = "in-memory")))]
pub(crate) use file::*;
#[cfg(any(target_arch = "wasm32", feature = "in-memory"))]
pub(crate) use storage::*;

#[cfg(not(any(target_arch = "wasm32", feature = "in-memory")))]
mod file {
    use std::fs::OpenOptions;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    use memmap2::MmapMut;

    use crate::Error;

    pub(crate) struct Block {
        file: std::fs::File,
        map: MmapMut,
        /// Only for the writer: the file is deleted at the end.
        path: Option<PathBuf>,
    }

    impl Block {
        /// New, empty file with `overall` bytes and a new name.
        pub(crate) fn make(folder: &Path, overall: usize) -> Result<(Block, String), Error> {
            make_folder(folder)?;
            remove_orphaned(folder);
            let (name, path, file) = loop {
                let name = new_name();
                let path = folder.join(&name);
                match OpenOptions::new().read(true).write(true).create_new(true).open(&path) {
                    Ok(d) => break (name, path, d),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e.into()),
                }
            };
            let block = (|| -> Result<Block, Error> {
                file.set_len(overall as u64)?;
                // SAFETY: the file belongs to this buffer; other processes access it only according to this format.
                let map = unsafe { MmapMut::map_mut(&file)? };
                Ok(Block { file, map, path: Some(path.clone()) })
            })();
            if block.is_err() {
                let _ = std::fs::remove_file(&path);
            }
            Ok((block?, name))
        }

        pub(crate) fn open(folder: &Path, name: &str) -> Result<Block, Error> {
            let file = OpenOptions::new().read(true).write(true).open(folder.join(name))?;
            // SAFETY: the content is checked before every use; data is only read within the checked size.
            let map = unsafe { MmapMut::map_mut(&file)? };
            Ok(Block { file, map, path: None })
        }

        pub(crate) fn base(&mut self) -> *mut u8 {
            self.map.as_mut_ptr()
        }

        pub(crate) fn length(&self) -> usize {
            self.map.len()
        }

        /// The header is always in its own mapping.
        pub(crate) fn header(&self) -> Option<*mut u8> {
            None
        }

        /// Map the same file anew (after it has grown).
        pub(crate) fn fetch_again(&self) -> Result<Block, Error> {
            let file = self.file.try_clone()?;
            // SAFETY: as with the first mapping; the caller checks the size.
            let map = unsafe { MmapMut::map_mut(&file)? };
            Ok(Block { file, map, path: self.path.clone() })
        }

        /// Enlarge the file; the data stays where it is.
        pub(crate) fn enlarge(&mut self, overall: usize) -> Result<(), Error> {
            self.file.set_len(overall as u64)?;
            Ok(())
        }

        /// The file is visible in the folder from the start; the header says when it is ready.
        pub(crate) fn publish(&self, _name: &str) {}

        pub(crate) fn cleanup(&mut self, _name: &str) {
            if let Some(p) = self.path.take() {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    pub(crate) fn remove(folder: &Path, name: &str) {
        let _ = std::fs::remove_file(folder.join(name));
    }

    pub(crate) fn process_id() -> u32 {
        std::process::id()
    }

    /// Is the process still running? On Linux via `/proc`; elsewhere cautiously “yes” (a crashed reader then blocks the
    /// buffer until the next writer).
    pub(crate) fn process_alive(pid: u32) -> bool {
        if cfg!(target_os = "linux") {
            Path::new(&format!("/proc/{pid}")).exists()
        } else {
            true
        }
    }

    fn make_folder(folder: &Path) -> Result<(), Error> {
        let mut b = std::fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            b.mode(0o700);
        }
        b.create(folder)?;
        Ok(())
    }

    /// Removes buffers whose writer is no longer running (crashed or killed before it could clean up). The process id
    /// is in the name (`p<pid>-…`); where it cannot be checked whether a process is running, everything stays.
    fn remove_orphaned(folder: &Path) {
        let Ok(entries) = std::fs::read_dir(folder) else {
            return;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let Some(pid) = name
                .to_str()
                .and_then(|n| n.strip_prefix('p'))
                .and_then(|n| n.split('-').next())
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            if pid != std::process::id() && !process_alive(pid) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }

    fn new_name() -> String {
        static RUNNING: AtomicU32 = AtomicU32::new(0);
        let n = RUNNING.fetch_add(1, Ordering::Relaxed);
        let time = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        format!("p{}-{:x}-{n}", std::process::id(), time)
    }
}

#[cfg(any(target_arch = "wasm32", feature = "in-memory"))]
mod storage {
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};

    use crate::Error;

    /// A memory block. When a buffer grows, the writer moves to a larger block (`successor`); the reader of the old
    /// block sees the header of the newest one and follows when it needs more data.
    struct Mem {
        _values: Box<[u64]>,
        start: *mut u8,
        length: usize,
        successor: OnceLock<Arc<Mem>>,
    }

    // The memory is only used according to the method of the format (atomic counters).
    unsafe impl Send for Mem {}
    unsafe impl Sync for Mem {}

    impl Mem {
        fn fresh(overall: usize) -> Arc<Mem> {
            // u64: 8-byte aligned, as the atomic fields require.
            let mut values = vec![0u64; overall.div_ceil(8)].into_boxed_slice();
            let start = values.as_mut_ptr() as *mut u8;
            Arc::new(Mem { _values: values, start, length: overall, successor: OnceLock::new() })
        }

        fn newest(self: &Arc<Mem>) -> Arc<Mem> {
            let mut m = self.clone();
            while let Some(n) = m.successor.get() {
                m = n.clone();
            }
            m
        }
    }

    /// The list of the page: name → newest block.
    fn list() -> &'static Mutex<HashMap<String, Arc<Mem>>> {
        static L: OnceLock<Mutex<HashMap<String, Arc<Mem>>>> = OnceLock::new();
        L.get_or_init(Default::default)
    }

    pub(crate) struct Block {
        mem: Arc<Mem>,
    }

    impl Block {
        pub(crate) fn make(_folder: &Path, overall: usize) -> Result<(Block, String), Error> {
            static RUNNING: AtomicU32 = AtomicU32::new(0);
            // Android has both: a module in the page (“m”) and the native part (“n”).
            let kind = if cfg!(target_arch = "wasm32") { "m" } else { "n" };
            let name = format!("{kind}{}", RUNNING.fetch_add(1, Ordering::Relaxed));
            Ok((Block { mem: Mem::fresh(overall) }, name))
        }

        pub(crate) fn open(_folder: &Path, name: &str) -> Result<Block, Error> {
            let mem = list().lock().unwrap().get(name).cloned();
            mem.map(|mem| Block { mem }).ok_or_else(|| {
                Error::Io(std::io::Error::new(std::io::ErrorKind::NotFound, format!("no buffer {name:?}")))
            })
        }

        pub(crate) fn base(&mut self) -> *mut u8 {
            self.mem.start
        }

        pub(crate) fn length(&self) -> usize {
            self.mem.length
        }

        pub(crate) fn header(&self) -> Option<*mut u8> {
            self.mem.successor.get().map(|_| self.mem.newest().start)
        }

        pub(crate) fn fetch_again(&self) -> Result<Block, Error> {
            Ok(Block { mem: self.mem.newest() })
        }

        /// Move to a larger block: copy everything, then set the successor – from then on header and data of the new
        /// block count.
        pub(crate) fn enlarge(&mut self, overall: usize) -> Result<(), Error> {
            let fresh = Mem::fresh(overall);
            // SAFETY: both blocks belong to the writer; the old one is at most as long as the new one.
            unsafe { std::ptr::copy_nonoverlapping(self.mem.start, fresh.start, self.mem.length.min(overall)) };
            let _ = self.mem.successor.set(fresh.clone());
            let mut l = list().lock().unwrap();
            for v in l.values_mut() {
                if Arc::ptr_eq(v, &self.mem) {
                    *v = fresh.clone();
                }
            }
            self.mem = fresh;
            Ok(())
        }

        /// Only now, with the header ready, do readers find the buffer.
        pub(crate) fn publish(&self, name: &str) {
            list().lock().unwrap().insert(name.to_owned(), self.mem.clone());
        }

        pub(crate) fn cleanup(&mut self, name: &str) {
            list().lock().unwrap().remove(name);
        }
    }

    pub(crate) fn remove(_folder: &Path, name: &str) {
        list().lock().unwrap().remove(name);
    }

    /// In memory there is only one “process”: the module.
    pub(crate) fn process_id() -> u32 {
        1
    }

    pub(crate) fn process_alive(_pid: u32) -> bool {
        true
    }
}
