//! Glacierpane buffers: shared memory of fixed size for fast data.
//!
//! The format is described in `spec/buffer.md`; this library implements it for desktop processes (file in the buffer
//! folder, mapped into memory) and in the browser (WebAssembly, feature `in-memory`): there the buffers are in the
//! memory of the module, writer and reader find them by name in a list of the page. Format and method are the same in
//! both cases.
//! Version 1: one writer, one reader, values `f64`, two kinds:
//!
//! - [`Kind::Complete`] – triple buffer: the reader always sees a whole, consistent page. For data that is written
//!   completely anew every time.
//! - [`Kind::Ring`] – continuous rows, the oldest ones are overwritten.
//!
//! Nobody waits, there are no locks; synchronization happens via atomic counters in the header.
//!
//! ```no_run
//! use glacierpane_buffer::{CompleteWriter, Form, Kind, Reader};
//! let mut s = CompleteWriter::create(Form { kind: Kind::Complete, rows: 512, dimensions: 2 })?;
//! s.page().fill(0.0);
//! s.publish();
//! let name = s.name().to_owned(); // goes to the host via the JSON protocol
//! let Reader::Complete(mut l) = Reader::open(&name)? else { unreachable!() };
//! if l.refresh()? { let _values: &[f64] = l.data(); }
//! # Ok::<(), glacierpane_buffer::Error>(())
//! ```

#[cfg(not(target_endian = "little"))]
compile_error!("The buffer format is little-endian; other platforms are not supported.");

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering, fence};

pub mod snapshot;
mod store;
pub mod probe;

use store::Block;

/// Size of the header in bytes.
pub const HEADER_BYTES: usize = 256;
/// Size of the page header in bytes.
pub const PAGE_HEADER_BYTES: usize = 64;
/// Maximum number of dimensions in version 1.
pub const MAX_DIMENSIONS: usize = 16;
/// Format version that this library writes and reads.
pub const VERSION: u32 = 1;

const ID: &[u8; 8] = b"GPBUFFER";
const ACCESS_1_WRITER_1_READER: u32 = 1;
const TYPE_F64: u32 = 1;
const FRESH: u32 = 4;
const PAGE_MASK: u32 = 3;

const STATE_ACTIVE: u32 = 1;
const STATE_ENDED: u32 = 2;

// Field positions in the header (see spec/buffer.md).
const O_VERSION: usize = 8;
const O_HEADER_BYTES: usize = 12;
const O_ACCESS: usize = 16;
const O_KIND: usize = 20;
const O_TYPE: usize = 24;
const O_DIMENSIONS: usize = 28;
const O_ROWS: usize = 32;
const O_PAGE_BYTES: usize = 40;
const O_PAGES: usize = 48;
const O_TOTAL_BYTES: usize = 56;
const O_STATE: usize = 64;
const O_WRITE_PAGE: usize = 68;
const O_COUNTER: usize = 72;
const O_RESERVED: usize = 80;
const O_CENTER: usize = 128;
const O_READ_PAGE: usize = 192;
const O_READER: usize = 196;

/// Kind of a buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// Triple buffer: always whole, consistent pages.
    Complete,
    /// Continuous rows, the oldest ones are overwritten.
    Ring,
    /// Rows are only appended, nothing is overwritten; if there is not enough room, the writer enlarges the file
    /// (recording, audio file).
    Growing,
}

impl Kind {
    fn code(self) -> u32 {
        match self {
            Kind::Complete => 1,
            Kind::Ring => 2,
            Kind::Growing => 3,
        }
    }
    fn from_code(code: u32) -> Option<Self> {
        match code {
            1 => Some(Kind::Complete),
            2 => Some(Kind::Ring),
            3 => Some(Kind::Growing),
            _ => None,
        }
    }
    fn pages(self) -> usize {
        match self {
            Kind::Complete => 3,
            Kind::Ring | Kind::Growing => 1,
        }
    }
}

/// Shape of a buffer: kind, rows (points) and values per row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Form {
    pub kind: Kind,
    pub rows: usize,
    pub dimensions: usize,
}

impl Form {
    /// Number of values of a page (`rows × dimensions`).
    pub fn values(&self) -> usize {
        self.rows * self.dimensions
    }

    fn check(&self) -> Result<(), Error> {
        if self.rows == 0 {
            return Err(Error::Form("the number of rows must be at least 1".into()));
        }
        if self.dimensions == 0 || self.dimensions > MAX_DIMENSIONS {
            return Err(Error::Form(format!(
                "the number of dimensions must be between 1 and {MAX_DIMENSIONS}"
            )));
        }
        self.total_bytes().map(|_| ())
    }

    fn page_bytes(&self) -> Result<usize, Error> {
        self.rows
            .checked_mul(self.dimensions)
            .and_then(|w| w.checked_mul(8))
            .and_then(|b| b.checked_add(PAGE_HEADER_BYTES + 63))
            .map(|b| b / 64 * 64)
            .ok_or_else(|| Error::Form("buffer too large".into()))
    }

    fn total_bytes(&self) -> Result<usize, Error> {
        self.page_bytes()?
            .checked_mul(self.kind.pages())
            .and_then(|b| b.checked_add(HEADER_BYTES))
            .ok_or_else(|| Error::Form("buffer too large".into()))
    }
}

/// Errors when creating or opening a buffer.
#[derive(Debug)]
pub enum Error {
    /// Invalid buffer name.
    Name(String),
    /// Invalid shape when creating.
    Form(String),
    /// The file is not a valid buffer (the header does not match).
    Invalid(String),
    /// The buffer has a kind the caller does not expect.
    WrongKind {
        expected: Kind,
        found: Kind,
    },
    /// The buffer already has a reader (one writer, one reader).
    ReaderBusy {
        process: u32,
    },
    Io(std::io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Name(s) => write!(f, "invalid buffer name: {s}"),
            Error::Form(s) => write!(f, "invalid buffer shape: {s}"),
            Error::Invalid(s) => write!(f, "not a valid buffer: {s}"),
            Error::WrongKind { expected, found } => {
                write!(f, "the buffer has the kind {found:?}, expected {expected:?}")
            }
            Error::ReaderBusy { process } if *process == std::process::id() => write!(
                f,
                "the buffer is already open for reading in this process – a buffer has exactly one reader"
            ),
            Error::ReaderBusy { process } => write!(
                f,
                "the buffer already has a reader (process {process}) – a buffer has exactly one reader"
            ),
            Error::Io(e) => write!(f, "input/output error: {e}"),
        }
    }
}

impl Error {
    /// Short, fixed code for messages across process boundaries (`buffer-busy` or `buffer-unavailable`).
    pub fn code(&self) -> &'static str {
        match self {
            Error::ReaderBusy { .. } => "buffer-busy",
            _ => "buffer-unavailable",
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

/// The buffer folder: `$GLACIERPANE_BUFFER_FOLDER`, otherwise on Linux `/dev/shm/glacierpane-<user>`, otherwise
/// `<temp>/glacierpane-<user>`.
pub fn folder() -> PathBuf {
    if cfg!(any(target_arch = "wasm32", feature = "in-memory")) {
        return PathBuf::new(); // in memory: no folder
    }
    if let Some(o) = std::env::var_os("GLACIERPANE_BUFFER_FOLDER") {
        return o.into();
    }
    let user: String = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let user = if user.is_empty() {
        "glacierpane".to_owned()
    } else {
        user
    };
    let shm = Path::new("/dev/shm");
    let base = if cfg!(target_os = "linux") && shm.is_dir() {
        shm.to_path_buf()
    } else {
        std::env::temp_dir()
    };
    base.join(format!("glacierpane-{user}"))
}

/// Folder for data blocks (D-032): bytes that an app gives to the host from its memory (e.g. an audio file it holds in
/// memory). It is in the buffer folder, so on Linux in RAM (`/dev/shm`). Name as with buffers.
pub fn data_block_folder() -> PathBuf {
    folder().join("data")
}

/// Path of a data block; checks the name (never paths from outside).
pub fn data_block_path(name: &str) -> Result<PathBuf, Error> {
    check_name(name)?;
    Ok(data_block_folder().join(name))
}

/// Checks a buffer name: 1–64 characters from `A–Z a–z 0–9 - _`.
pub fn check_name(name: &str) -> Result<(), Error> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err(Error::Name(format!("{name:?}")))
    }
}

// ---------------------------------------------------------------------------
// Mapped memory

struct Storage {
    block: Block,
    base: *mut u8,
    form: Form,
    page_bytes: usize,
}

// The pointer points into its own block, which moves along with the value.
unsafe impl Send for Storage {}

impl Storage {
    fn fresh(mut block: Block, form: Form) -> Result<Self, Error> {
        let page_bytes = form.page_bytes()?;
        if block.length() < form.total_bytes()? {
            return Err(Error::Invalid("file shorter than its shape".into()));
        }
        let base = block.base();
        Ok(Storage {
            block,
            base,
            form,
            page_bytes,
        })
    }

    /// Map anew after growing (kind Growing); the data stays where it is (file) or is already in the new block
    /// (memory).
    fn reveal_new(&mut self, rows: usize) -> Result<(), Error> {
        let form = Form {
            rows,
            ..self.form
        };
        let mut block = self.block.fetch_again()?;
        if block.length() < form.total_bytes()? {
            return Err(Error::Invalid("file shorter than stated".into()));
        }
        self.base = block.base();
        self.block = block;
        self.form = form;
        self.page_bytes = form.page_bytes()?;
        Ok(())
    }

    /// Start of the header. It counts for the newest block: in memory a growing buffer moves to a new block, and the
    /// reader must see its counter before it moves itself.
    fn header(&self) -> *mut u8 {
        self.block.header().unwrap_or(self.base)
    }

    fn u32_atomic(&self, o: usize) -> &AtomicU32 {
        debug_assert!(o.is_multiple_of(4) && o < HEADER_BYTES);
        // SAFETY: o is in the header and aligned (the block starts at an 8-byte boundary).
        unsafe { &*(self.header().add(o) as *const AtomicU32) }
    }

    fn u64_atomic(&self, o: usize) -> &AtomicU64 {
        debug_assert!(o.is_multiple_of(8) && o < HEADER_BYTES);
        // SAFETY: as above.
        unsafe { &*(self.header().add(o) as *const AtomicU64) }
    }

    fn page(&self, i: usize) -> *mut u8 {
        assert!(i < self.form.kind.pages());
        // SAFETY: the file has exactly HEADER_BYTES + pages × page_bytes bytes.
        unsafe { self.base.add(HEADER_BYTES + i * self.page_bytes) }
    }

    fn data(&self, i: usize) -> *mut f64 {
        // SAFETY: the page header is within the page.
        unsafe { self.page(i).add(PAGE_HEADER_BYTES) as *mut f64 }
    }

    fn generation_of_page(&self, i: usize) -> &AtomicU64 {
        // SAFETY: the page header is 64-byte aligned.
        unsafe { &*(self.page(i) as *const AtomicU64) }
    }

    fn state(&self) -> u32 {
        self.u32_atomic(O_STATE).load(Ordering::Acquire)
    }
}

fn header_u32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(b[o..o + 4].try_into().unwrap())
}
fn header_u64(b: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(b[o..o + 8].try_into().unwrap())
}

/// Shared part of both writers: create the block, write the header, clean up at the end.
struct Attachment {
    s: Storage,
    name: String,
}

impl Attachment {
    fn create(folder: &Path, form: Form) -> Result<Self, Error> {
        form.check()?;
        let overall = form.total_bytes()?;
        let (mut block, name) = Block::make(folder, overall)?;
        let page_bytes = form.page_bytes()?;
        // SAFETY: the block is new, belongs only to us and is `overall` ≥ HEADER_BYTES in size.
        let k = unsafe { std::slice::from_raw_parts_mut(block.base(), HEADER_BYTES) };
        k[0..8].copy_from_slice(ID);
        k[O_VERSION..O_VERSION + 4].copy_from_slice(&VERSION.to_le_bytes());
        k[O_HEADER_BYTES..O_HEADER_BYTES + 4].copy_from_slice(&(HEADER_BYTES as u32).to_le_bytes());
        k[O_ACCESS..O_ACCESS + 4].copy_from_slice(&ACCESS_1_WRITER_1_READER.to_le_bytes());
        k[O_KIND..O_KIND + 4].copy_from_slice(&form.kind.code().to_le_bytes());
        k[O_TYPE..O_TYPE + 4].copy_from_slice(&TYPE_F64.to_le_bytes());
        k[O_DIMENSIONS..O_DIMENSIONS + 4].copy_from_slice(&(form.dimensions as u32).to_le_bytes());
        k[O_ROWS..O_ROWS + 8].copy_from_slice(&(form.rows as u64).to_le_bytes());
        k[O_PAGE_BYTES..O_PAGE_BYTES + 8].copy_from_slice(&(page_bytes as u64).to_le_bytes());
        k[O_PAGES..O_PAGES + 4].copy_from_slice(&(form.kind.pages() as u32).to_le_bytes());
        k[O_TOTAL_BYTES..O_TOTAL_BYTES + 8].copy_from_slice(&(overall as u64).to_le_bytes());
        if form.kind == Kind::Complete {
            k[O_WRITE_PAGE..O_WRITE_PAGE + 4].copy_from_slice(&0u32.to_le_bytes());
            k[O_CENTER..O_CENTER + 4].copy_from_slice(&1u32.to_le_bytes());
            k[O_READ_PAGE..O_READ_PAGE + 4].copy_from_slice(&2u32.to_le_bytes());
        }
        let s = match Storage::fresh(block, form) {
            Ok(s) => s,
            Err(e) => {
                store::remove(folder, &name);
                return Err(e);
            }
        };
        // Last: from here on the header is complete – and the buffer visible to readers.
        s.u32_atomic(O_STATE).store(STATE_ACTIVE, Ordering::Release);
        s.block.publish(&name);
        Ok(Attachment { s, name })
    }
}

impl Drop for Attachment {
    fn drop(&mut self) {
        self.s
            .u32_atomic(O_STATE)
            .store(STATE_ENDED, Ordering::Release);
        // File: on Linux the mapping stays valid for the reader; on Windows deleting fails as long as the reader has
        // it open.
        // Memory: the reader keeps its block until it closes it.
        self.s.block.cleanup(&self.name);
    }
}

// ---------------------------------------------------------------------------
// Writers

/// Writer of a buffer of the kind [`Kind::Complete`].
///
/// Procedure: fill [`page`](Self::page) completely anew (it contains old values), then
/// [`publish`](Self::publish).
pub struct CompleteWriter {
    a: Attachment,
    write_page: usize,
    counter: u64,
}

impl CompleteWriter {
    /// Creates a new buffer in the [`folder`].
    pub fn create(form: Form) -> Result<Self, Error> {
        Self::create_in(&folder(), form)
    }

    /// Creates a new buffer in `folder`.
    pub fn create_in(folder: &Path, form: Form) -> Result<Self, Error> {
        if form.kind != Kind::Complete {
            return Err(Error::WrongKind {
                expected: Kind::Complete,
                found: form.kind,
            });
        }
        Ok(CompleteWriter {
            a: Attachment::create(folder, form)?,
            write_page: 0,
            counter: 0,
        })
    }

    /// Name of the buffer as a reader needs it for opening.
    pub fn name(&self) -> &str {
        &self.a.name
    }

    pub fn form(&self) -> Form {
        self.a.s.form
    }

    /// Number of pages published so far.
    pub fn generation(&self) -> u64 {
        self.counter
    }

    /// The page the writer is filling right now (`rows × dimensions` values).
    pub fn page(&mut self) -> &mut [f64] {
        let values = self.a.s.form.values();
        // SAFETY: according to the triple buffer method this page belongs only to the writer.
        unsafe { std::slice::from_raw_parts_mut(self.a.s.data(self.write_page), values) }
    }

    /// Makes the filled page visible to the reader.
    pub fn publish(&mut self) {
        let s = &self.a.s;
        let new_gen = self.counter + 1;
        s.generation_of_page(self.write_page)
            .store(new_gen, Ordering::Relaxed);
        let old = s
            .u32_atomic(O_CENTER)
            .swap(self.write_page as u32 | FRESH, Ordering::AcqRel);
        // The value comes from ourselves or from the reader; only 0–2 are possible.
        self.write_page = ((old & PAGE_MASK) as usize).min(2);
        s.u32_atomic(O_WRITE_PAGE)
            .store(self.write_page as u32, Ordering::Relaxed);
        self.counter = new_gen;
        s.u64_atomic(O_COUNTER).store(new_gen, Ordering::Release);
    }

    /// Writes all values and publishes them. `values.len()` must be `rows × dimensions`.
    pub fn write(&mut self, values: &[f64]) {
        self.page().copy_from_slice(values);
        self.publish();
    }
}

/// Writer of a buffer of the kind [`Kind::Ring`].
pub struct RingWriter {
    a: Attachment,
    counter: u64,
}

impl RingWriter {
    /// Creates a new buffer in the [`folder`].
    pub fn create(form: Form) -> Result<Self, Error> {
        Self::create_in(&folder(), form)
    }

    /// Creates a new buffer in `folder`.
    pub fn create_in(folder: &Path, form: Form) -> Result<Self, Error> {
        if form.kind != Kind::Ring {
            return Err(Error::WrongKind {
                expected: Kind::Ring,
                found: form.kind,
            });
        }
        Ok(RingWriter {
            a: Attachment::create(folder, form)?,
            counter: 0,
        })
    }

    pub fn name(&self) -> &str {
        &self.a.name
    }

    pub fn form(&self) -> Form {
        self.a.s.form
    }

    /// Rows written in total.
    pub fn written(&self) -> u64 {
        self.counter
    }

    /// Appends rows (`values` row by row, length a multiple of `dimensions`).
    /// If there are more rows than the ring holds, only the last ones are written.
    pub fn write(&mut self, values: &[f64]) {
        let s = &self.a.s;
        let dim = s.form.dimensions;
        let kap = s.form.rows;
        assert!(
            values.len().is_multiple_of(dim),
            "the length must be a multiple of the number of dimensions"
        );
        let all = values.len() / dim;
        let k = all.min(kap);
        if k == 0 {
            return;
        }
        // Skipped rows count anyway: they would have been overwritten immediately.
        let start = self.counter + (all - k) as u64;
        let values = &values[(all - k) * dim..];
        let end = start + k as u64;

        s.u64_atomic(O_RESERVED).store(end, Ordering::Relaxed);
        fence(Ordering::Release);
        let data = s.data(0) as *const AtomicU64;
        for (j, row) in values.chunks_exact(dim).enumerate() {
            let pos = ((start + j as u64) % kap as u64) as usize * dim;
            for (d, w) in row.iter().enumerate() {
                // SAFETY: pos + d < rows × dimensions; 8-byte aligned.
                unsafe { &*data.add(pos + d) }.store(w.to_bits(), Ordering::Relaxed);
            }
        }
        self.counter = end;
        s.u64_atomic(O_COUNTER).store(end, Ordering::Release);
    }
}

// ---------------------------------------------------------------------------
// Readers

/// An opened buffer, depending on the kind in the header.
pub enum Reader {
    Complete(CompleteReader),
    Ring(RingReader),
    Growing(GrowingReader),
}

impl Reader {
    /// Opens the buffer `name` in the [`folder`] and checks the header.
    pub fn open(name: &str) -> Result<Self, Error> {
        Self::open_in(&folder(), name)
    }

    /// Opens the buffer `name` in `folder` and checks the header.
    pub fn open_in(folder: &Path, name: &str) -> Result<Self, Error> {
        let s = ReaderStorage::claim(open_storage(folder, name)?)?;
        Ok(match s.form.kind {
            Kind::Complete => {
                let read = s.u32_atomic(O_READ_PAGE).load(Ordering::Relaxed) as usize;
                if read > 2 {
                    return Err(Error::Invalid("read_page".into()));
                }
                Reader::Complete(CompleteReader {
                    s,
                    read_page: read,
                })
            }
            Kind::Ring => Reader::Ring(RingReader { s }),
            Kind::Growing => Reader::Growing(GrowingReader { s }),
        })
    }

    pub fn form(&self) -> Form {
        match self {
            Reader::Complete(l) => l.s.form,
            Reader::Ring(l) => l.s.form,
            Reader::Growing(l) => l.s.form,
        }
    }

    /// Has the writer ended the buffer?
    pub fn writer_ended(&self) -> bool {
        match self {
            Reader::Complete(l) => l.writer_ended(),
            Reader::Ring(l) => l.writer_ended(),
            Reader::Growing(l) => l.writer_ended(),
        }
    }
}

/// Memory of a reader. The reader enters its process id in the header (`reader`) and releases the buffer again when
/// closing. A second reader – even in the same process – gets [`Error::ReaderBusy`].
struct ReaderStorage {
    s: Storage,
}

impl ReaderStorage {
    fn claim(s: Storage) -> Result<Self, Error> {
        let me = store::process_id();
        let field = s.u32_atomic(O_READER);
        let mut old = 0;
        loop {
            match field.compare_exchange(old, me, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => return Ok(ReaderStorage { s }),
                // A reader whose process is no longer running leaves nothing behind.
                Err(v) if v != me && !process_alive(v) => old = v,
                Err(v) => return Err(Error::ReaderBusy { process: v }),
            }
        }
    }
}

impl std::ops::Deref for ReaderStorage {
    type Target = Storage;
    fn deref(&self) -> &Storage {
        &self.s
    }
}

impl std::ops::DerefMut for ReaderStorage {
    fn deref_mut(&mut self) -> &mut Storage {
        &mut self.s
    }
}

impl Drop for ReaderStorage {
    fn drop(&mut self) {
        let _ = self.s.u32_atomic(O_READER).compare_exchange(
            store::process_id(),
            0,
            Ordering::AcqRel,
            Ordering::Relaxed,
        );
    }
}

use store::process_alive;

fn open_storage(folder: &Path, name: &str) -> Result<Storage, Error> {
    check_name(name)?;
    let mut block = Block::open(folder, name)?;
    let length = block.length();
    if length < HEADER_BYTES {
        return Err(Error::Invalid("file shorter than the header".into()));
    }
    let length = length as u64;
    // SAFETY: the block is at least HEADER_BYTES long; it is checked before every use.
    let k = unsafe { std::slice::from_raw_parts(block.base(), HEADER_BYTES) };
    let invalid = |s: &str| Err(Error::Invalid(s.into()));
    if &k[0..8] != ID {
        return invalid("the identifier is missing");
    }
    if header_u32(k, O_VERSION) != VERSION {
        return invalid("unknown version");
    }
    if header_u32(k, O_HEADER_BYTES) as usize != HEADER_BYTES {
        return invalid("header_bytes");
    }
    if header_u32(k, O_ACCESS) != ACCESS_1_WRITER_1_READER {
        return invalid("unknown access type");
    }
    if header_u32(k, O_TYPE) != TYPE_F64 {
        return invalid("unknown value type");
    }
    let Some(kind) = Kind::from_code(header_u32(k, O_KIND)) else {
        return invalid("unknown kind");
    };
    let form = Form {
        kind,
        rows: usize::try_from(header_u64(k, O_ROWS))
            .map_err(|_| Error::Invalid("rows".into()))?,
        dimensions: header_u32(k, O_DIMENSIONS) as usize,
    };
    form.check()
        .map_err(|e| Error::Invalid(e.to_string()))?;
    let fits = if kind == Kind::Growing {
        // Growing right now: the file is enlarged before `rows`, so it may be longer.
        header_u32(k, O_PAGES) as usize == kind.pages() && length >= form.total_bytes()? as u64
    } else {
        header_u64(k, O_PAGE_BYTES) == form.page_bytes()? as u64
            && header_u32(k, O_PAGES) as usize == kind.pages()
            && header_u64(k, O_TOTAL_BYTES) == form.total_bytes()? as u64
            && length == form.total_bytes()? as u64
    };
    if !fits {
        return invalid("the sizes do not match the file");
    }
    let s = Storage::fresh(block, form)?;
    if s.state() == 0 {
        return invalid("the writer has not finished the header yet");
    }
    Ok(s)
}

/// Reader of a buffer of the kind [`Kind::Complete`].
pub struct CompleteReader {
    s: ReaderStorage,
    read_page: usize,
}

impl CompleteReader {
    /// Fetches the newest page if the writer has published one since the last call. `Ok(true)`: [`data`](Self::data)
    /// is new.
    pub fn refresh(&mut self) -> Result<bool, Error> {
        let center = self.s.u32_atomic(O_CENTER);
        if center.load(Ordering::Relaxed) & FRESH == 0 {
            return Ok(false);
        }
        let old = center.swap(self.read_page as u32, Ordering::AcqRel);
        let fresh = (old & PAGE_MASK) as usize;
        if fresh > 2 {
            return Err(Error::Invalid(
                "the middle slot contains no valid page".into(),
            ));
        }
        self.read_page = fresh;
        self.s
            .u32_atomic(O_READ_PAGE)
            .store(fresh as u32, Ordering::Relaxed);
        Ok(true)
    }

    /// The page fetched last (`rows × dimensions` values, row by row).
    pub fn data(&self) -> &[f64] {
        // SAFETY: according to the triple buffer method this page belongs only to the reader.
        unsafe { std::slice::from_raw_parts(self.s.data(self.read_page), self.s.form.values()) }
    }

    /// Generation of the page fetched last (0 = none yet).
    pub fn generation(&self) -> u64 {
        self.s
            .generation_of_page(self.read_page)
            .load(Ordering::Relaxed)
    }

    /// Number of pages published by the writer.
    pub fn counter(&self) -> u64 {
        self.s.u64_atomic(O_COUNTER).load(Ordering::Acquire)
    }

    pub fn form(&self) -> Form {
        self.s.form
    }

    pub fn writer_ended(&self) -> bool {
        self.s.state() == STATE_ENDED
    }
}

/// A section read from a ring.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RingExcerpt {
    /// Running number of the first row read.
    pub first: u64,
    /// Number of rows read.
    pub rows: usize,
}

/// Reader of a buffer of the kind [`Kind::Ring`].
pub struct RingReader {
    s: ReaderStorage,
}

impl RingReader {
    /// Rows written in total. Unchanged → nothing new.
    pub fn written(&self) -> u64 {
        self.s.u64_atomic(O_COUNTER).load(Ordering::Acquire)
    }

    /// Copies the last (at most) `n` rows to `target` (row by row).
    /// The result is always a piece without gaps; rows that the writer has overwritten during reading are cut off at
    /// the front.
    pub fn last(&self, n: usize, target: &mut Vec<f64>) -> RingExcerpt {
        let end = self.written();
        let start = end.saturating_sub(n.min(self.s.form.rows) as u64);
        self.area(start, end, target)
    }

    /// Values are valid from this row on: the writer has already overwritten older ones or is overwriting them right
    /// now.
    pub fn valid_from(&self) -> u64 {
        fence(Ordering::Acquire);
        self.s
            .u64_atomic(O_RESERVED)
            .load(Ordering::Relaxed)
            .saturating_sub(self.s.form.rows as u64)
    }

    /// Number of the oldest row that is (still) in the ring.
    pub fn oldest(&self) -> u64 {
        self.written().saturating_sub(self.s.form.rows as u64)
    }

    /// Value `dimension` of the row with the running number `row` – without checking whether the writer is overwriting
    /// it right now (for searches; the result of a search is then read and checked with [`area`](Self::area)).
    pub fn value(&self, row: u64, dimension: usize) -> f64 {
        let dim = self.s.form.dimensions;
        let pos = (row % self.s.form.rows as u64) as usize * dim + dimension.min(dim - 1);
        let data = self.s.data(0) as *const AtomicU64;
        // SAFETY: pos < rows × dimensions; 8-byte aligned.
        f64::from_bits(unsafe { &*data.add(pos) }.load(Ordering::Relaxed))
    }

    /// Copies the rows `from .. to` (running numbers) to `target`.
    /// Rows that are no longer in the ring or were overwritten during reading are cut off at the front; the result has
    /// no gaps.
    pub fn area(&self, from: u64, to: u64, target: &mut Vec<f64>) -> RingExcerpt {
        let dim = self.s.form.dimensions;
        let kap = self.s.form.rows as u64;
        let end = to.min(self.written());
        let mut start = from.max(end.saturating_sub(kap)).min(end);
        target.clear();
        target.reserve(((end - start) as usize) * dim);
        let data = self.s.data(0) as *const AtomicU64;
        for z in start..end {
            let pos = (z % kap) as usize * dim;
            for d in 0..dim {
                // SAFETY: pos + d < rows × dimensions; 8-byte aligned.
                let bits = unsafe { &*data.add(pos + d) }.load(Ordering::Relaxed);
                target.push(f64::from_bits(bits));
            }
        }
        fence(Ordering::Acquire);
        let reserved = self.s.u64_atomic(O_RESERVED).load(Ordering::Relaxed);
        let valid_from = reserved.saturating_sub(kap);
        if valid_from > start {
            let way = (valid_from - start).min(end - start);
            target.drain(..way as usize * dim);
            start += way;
        }
        RingExcerpt {
            first: start,
            rows: ((end - start) as usize),
        }
    }

    pub fn form(&self) -> Form {
        self.s.form
    }

    pub fn writer_ended(&self) -> bool {
        self.s.state() == STATE_ENDED
    }
}

// ---------------------------------------------------------------------------
// Growing

/// Writer of a buffer of the kind [`Kind::Growing`]: appends rows, nothing is overwritten. If there is not enough room,
/// it doubles the file; the data stays where it is (the reader maps it anew).
pub struct GrowingWriter {
    a: Attachment,
    counter: u64,
}

impl GrowingWriter {
    /// Creates a new buffer in the [`folder`]; `form.rows` is the room at the start.
    pub fn create(form: Form) -> Result<Self, Error> {
        Self::create_in(&folder(), form)
    }

    pub fn create_in(folder: &Path, form: Form) -> Result<Self, Error> {
        if form.kind != Kind::Growing {
            return Err(Error::WrongKind {
                expected: Kind::Growing,
                found: form.kind,
            });
        }
        Ok(GrowingWriter {
            a: Attachment::create(folder, form)?,
            counter: 0,
        })
    }

    pub fn name(&self) -> &str {
        &self.a.name
    }

    /// Current shape; `rows` is the current room.
    pub fn form(&self) -> Form {
        self.a.s.form
    }

    /// Rows written in total.
    pub fn written(&self) -> u64 {
        self.counter
    }

    /// Appends rows (row by row, length a multiple of `dimensions`).
    pub fn write(&mut self, values: &[f64]) -> Result<(), Error> {
        let dim = self.a.s.form.dimensions;
        assert!(
            values.len().is_multiple_of(dim),
            "the length must be a multiple of the number of dimensions"
        );
        let k = values.len() / dim;
        let n = self.counter as usize;
        if n + k > self.a.s.form.rows {
            self.make_room(n + k)?;
        }
        // SAFETY: nobody reads rows from `counter` on yet; the room is checked.
        let target =
            unsafe { std::slice::from_raw_parts_mut(self.a.s.data(0).add(n * dim), k * dim) };
        target.copy_from_slice(values);
        self.counter += k as u64;
        self.a
            .s
            .u64_atomic(O_COUNTER)
            .store(self.counter, Ordering::Release);
        Ok(())
    }

    /// Makes room for at least `rows` rows (at least doubling, so that this is rarely necessary).
    pub fn make_room(&mut self, rows: usize) -> Result<(), Error> {
        let s = &mut self.a.s;
        if rows <= s.form.rows {
            return Ok(());
        }
        let fresh = rows.max(s.form.rows.saturating_mul(2));
        let form = Form {
            rows: fresh,
            ..s.form
        };
        form.check()?;
        let overall = form.total_bytes()?;
        // First enlarge, then map anew, then tell the reader the new size – only after that does it map anew.
        s.block.enlarge(overall)?;
        s.reveal_new(fresh)?;
        // SAFETY: header of our own (new) block; the reader reads these fields only after `rows`.
        let k = unsafe { std::slice::from_raw_parts_mut(s.header(), HEADER_BYTES) };
        k[O_PAGE_BYTES..O_PAGE_BYTES + 8].copy_from_slice(&(s.page_bytes as u64).to_le_bytes());
        k[O_TOTAL_BYTES..O_TOTAL_BYTES + 8].copy_from_slice(&(overall as u64).to_le_bytes());
        s.u64_atomic(O_ROWS).store(fresh as u64, Ordering::Release);
        Ok(())
    }
}

/// Reader of a buffer of the kind [`Kind::Growing`].
pub struct GrowingReader {
    s: ReaderStorage,
}

impl GrowingReader {
    /// Rows written in total. Unchanged → nothing new.
    pub fn written(&self) -> u64 {
        self.s.u64_atomic(O_COUNTER).load(Ordering::Acquire)
    }

    /// All rows written so far (row by row). If the buffer has grown, it is mapped anew first.
    pub fn data(&mut self) -> Result<&[f64], Error> {
        let n = self.written() as usize;
        if n > self.s.form.rows {
            let rows = self.s.u64_atomic(O_ROWS).load(Ordering::Acquire) as usize;
            if rows < n {
                return Err(Error::Invalid(
                    "more rows written than there is room".into(),
                ));
            }
            self.s.reveal_new(rows)?;
        }
        let dim = self.s.form.dimensions;
        // SAFETY: the writer never changes rows below `written` again (Acquire above).
        Ok(unsafe { std::slice::from_raw_parts(self.s.data(0), n * dim) })
    }

    pub fn form(&self) -> Form {
        self.s.form
    }

    pub fn writer_ended(&self) -> bool {
        self.s.state() == STATE_ENDED
    }
}
