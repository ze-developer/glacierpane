//! Snapshots: the visible part of a buffer, condensed to screen columns, as a byte sequence for the way from the reader
//! (native part of the host) to the interface.
//!
//! This is **not** part of the protocol and not in `spec/`: the snapshots stay within a variant (e.g. Rust → webview in
//! Tauri or bridge → browser in the development host).
//!
//! A buffer can have millions of rows; only as many points are shown as the chart has pixel columns. Because x rises
//! (requirement for live lines, see `spec/buffer.md`), a binary search finds start and end of the visible range; for
//! each column minimum and maximum of y are taken over (in the order in which they occur), so that peaks stay visible.
//! With more than [`BUDGET`] visible rows only from a sample per column.
//!
//! Layout (little-endian), 48 bytes of header, then `rows` pairs (x, y) as f64:
//!
//! | Byte | Type | Field |
//! |---|---|---|
//! | 0  | u32 | flags: bit 0 = data follows, bit 1 = writer ended |
//! | 4  | u32 | `rows` in the snapshot (pairs) |
//! | 8  | u64 | state (Complete: generation, Ring: rows written) |
//! | 16 | u64 | Ring: number of the first existing row; Complete: 0 |
//! | 24 | f64 | x of the first existing row (NaN = no data) |
//! | 32 | f64 | x of the last existing row |
//! | 40 | u32 | kind (1 = Complete, 2 = Ring, 3 = Growing) |
//! | 44 | u32 | – |
//!
//! x is dimension 0, y dimension 1. If the buffer has only one dimension, x is the row number and y the value.

use crate::{Error, Reader};
use std::path::Path;

/// Size of the snapshot header in bytes.
pub const SNAPSHOT_HEADER: usize = 48;
/// Flag: data follows.
pub const DATA: u32 = 1;
/// Flag: the writer has ended the buffer.
pub const ENDED: u32 = 2;
/// At most this many visible rows are read per snapshot (measured: about 2–3 ms). Up to there minimum and maximum per
/// column are exact; above it an even sample per column is evaluated – the effort then depends only on the width, not
/// on the amount of data. A single peak between two samples can then be missing; it appears when zooming in.
pub const BUDGET: usize = 400_000;

/// Which part is shown.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    /// Left edge in x; `None` = start of the data.
    pub x0: Option<f64>,
    /// Right edge in x; `None` = end of the data.
    pub x1: Option<f64>,
    /// Width of the chart in pixels (columns).
    pub columns: usize,
}

/// Reads a buffer and delivers snapshots, but only if something has changed.
pub struct Fetcher {
    reader: Reader,
    between: Vec<f64>,
    /// State when paused; as long as it is paused, only this is shown.
    snapshot: Option<Snapshot>,
}

/// Copy of the existing data at the moment of pausing. Without it the paused data of a ring would soon be overwritten –
/// one could no longer zoom in.
struct Snapshot {
    /// Copy of the rows; empty for the kind Growing – nothing is overwritten there, it is enough to show only the rows
    /// up to `status`.
    values: Vec<f64>,
    dim: usize,
    first: u64,
    status: u64,
    kind: u32,
}

impl Fetcher {
    pub fn open(name: &str) -> Result<Self, Error> {
        Ok(Fetcher {
            reader: Reader::open(name)?,
            between: Vec::new(),
            snapshot: None,
        })
    }

    pub fn open_in(folder: &Path, name: &str) -> Result<Self, Error> {
        Ok(Fetcher {
            reader: Reader::open_in(folder, name)?,
            between: Vec::new(),
            snapshot: None,
        })
    }

    pub fn reader(&self) -> &Reader {
        &self.reader
    }

    /// Writes a snapshot to `out` (emptied first).
    ///
    /// `status`: the state the caller already has (0 = nothing yet; pass 0 after a change of the view). If it is
    /// current, the snapshot contains only the header without data.
    /// `last`: Ring – only the newest this many rows count as existing (0 = all).
    /// `halted`: on the first call the current state is copied; as long as `halted` stays set, all snapshots (in every
    /// view) show only this state.
    pub fn fetch(
        &mut self,
        status: u64,
        last: usize,
        view: View,
        halted: bool,
        out: &mut Vec<u8>,
    ) -> Result<(), Error> {
        out.clear();
        let ended = if self.reader.writer_ended() {
            ENDED
        } else {
            0
        };
        let dim = self.reader.form().dimensions;
        let mut pairs = Vec::new();
        if !halted {
            self.snapshot = None;
        } else {
            if self.snapshot.is_none() {
                self.snapshot = Some(self.take_snapshot(last)?);
            }
            let s = self.snapshot.as_ref().expect("just created");
            if status != 0 && status == s.status {
                header(out, ended, 0, s.status, s.first, f64::NAN, f64::NAN, s.kind);
                return Ok(());
            }
            let w: &[f64] = match &mut self.reader {
                Reader::Growing(l) => {
                    let d = l.data()?;
                    &d[(s.first as usize * s.dim).min(d.len())
                        ..(s.status as usize * s.dim).min(d.len())]
                }
                _ => &s.values,
            };
            show_rows(
                w,
                s.dim,
                s.first,
                s.status,
                s.kind,
                DATA | ended,
                view,
                &mut pairs,
                out,
            );
            return Ok(());
        }
        match &mut self.reader {
            Reader::Complete(l) => {
                l.refresh()?;
                let g = l.generation();
                if g == 0 || g == status {
                    header(out, ended, 0, g, 0, f64::NAN, f64::NAN, 1);
                    return Ok(());
                }
                let d = l.data();
                let n = d.len() / dim;
                let x = |i: usize| if dim == 1 { i as f64 } else { d[i * dim] };
                let y = |i: usize| d[i * dim + (dim > 1) as usize];
                condense(n, x, y, view, &mut pairs);
                header(
                    out,
                    DATA | ended,
                    pairs.len() / 2,
                    g,
                    0,
                    x(0),
                    x(n - 1),
                    1,
                );
            }
            Reader::Ring(l) => {
                let g = l.written();
                if g == status {
                    header(out, ended, 0, g, 0, f64::NAN, f64::NAN, 2);
                    return Ok(());
                }
                let mut old = l.oldest();
                if last > 0 {
                    old = old.max(g.saturating_sub(last as u64));
                }
                let x_at = |z: u64| if dim == 1 { z as f64 } else { l.value(z, 0) };
                // Find the visible range in the ring (one extra row per side for the line), then copy and check only
                // this.
                let (from, to) = if g > old {
                    let a = match view.x0 {
                        Some(x0) => first_with(old, g, |z| x_at(z) >= x0)
                            .saturating_sub(1)
                            .max(old),
                        None => old,
                    };
                    let b = match view.x1 {
                        Some(x1) => (first_with(old, g, |z| x_at(z) > x1) + 1).min(g),
                        None => g,
                    };
                    (a, b.max(a))
                } else {
                    (g, g)
                };
                if ((to - from) as usize) <= BUDGET {
                    // Few rows: copy (checked, without gaps), then condense.
                    let a = l.area(from, to, &mut self.between);
                    let w = &self.between;
                    let first = a.first;
                    let x = |i: usize| {
                        if dim == 1 {
                            (first + i as u64) as f64
                        } else {
                            w[i * dim]
                        }
                    };
                    let y = |i: usize| w[i * dim + (dim > 1) as usize];
                    condense(a.rows, x, y, view, &mut pairs);
                } else {
                    // Very many rows: do not copy, read samples directly in the ring.
                    // Distance to the writer, so that it does not overwrite the rows being read; check afterwards and
                    // if necessary repeat once.
                    let gap = (l.form().rows as u64 / 64).max(1);
                    for _ in 0..2 {
                        let start = from.max(l.valid_from() + gap).min(to);
                        let y_at = |z: u64| l.value(z, (dim > 1) as usize);
                        condense(
                            (to - start) as usize,
                            |i| x_at(start + i as u64),
                            |i| y_at(start + i as u64),
                            view,
                            &mut pairs,
                        );
                        if l.valid_from() <= start {
                            break;
                        }
                    }
                }
                // Existing data: from the oldest still valid to the newest row.
                let (xa, xe) = if g > old {
                    (x_at(old.max(l.oldest())), x_at(g - 1))
                } else {
                    (f64::NAN, f64::NAN)
                };
                header(out, DATA | ended, pairs.len() / 2, g, old, xa, xe, 2);
            }
            Reader::Growing(l) => {
                let g = l.written();
                if g == status || g == 0 {
                    header(out, ended, 0, g, 0, f64::NAN, f64::NAN, 3);
                    return Ok(());
                }
                let d = l.data()?;
                let n = d.len() / dim;
                let first = if last > 0 {
                    n.saturating_sub(last)
                } else {
                    0
                };
                show_rows(
                    &d[first * dim..],
                    dim,
                    first as u64,
                    n as u64,
                    3,
                    DATA | ended,
                    view,
                    &mut pairs,
                    out,
                );
                return Ok(());
            }
        }
        values(out, &pairs);
        Ok(())
    }
}

/// Snapshot from contiguous rows `w` (row `first` … ): condense, header, values.
#[allow(clippy::too_many_arguments)]
fn show_rows(
    w: &[f64],
    d: usize,
    first: u64,
    status: u64,
    kind: u32,
    traits: u32,
    view: View,
    pairs: &mut Vec<f64>,
    out: &mut Vec<u8>,
) {
    let n = w.len() / d;
    if n == 0 {
        header(
            out,
            traits & !DATA,
            0,
            status,
            first,
            f64::NAN,
            f64::NAN,
            kind,
        );
        return;
    }
    let x = |i: usize| {
        if d == 1 {
            (first + i as u64) as f64
        } else {
            w[i * d]
        }
    };
    let y = |i: usize| w[i * d + (d > 1) as usize];
    condense(n, x, y, view, pairs);
    header(
        out,
        traits,
        pairs.len() / 2,
        status,
        first,
        x(0),
        x(n - 1),
        kind,
    );
    values(out, pairs);
}

impl Fetcher {
    fn take_snapshot(&mut self, last: usize) -> Result<Snapshot, Error> {
        let dim = self.reader.form().dimensions;
        Ok(match &mut self.reader {
            Reader::Complete(l) => {
                l.refresh()?;
                let g = l.generation();
                Snapshot {
                    values: if g == 0 {
                        Vec::new()
                    } else {
                        l.data().to_vec()
                    },
                    dim,
                    first: 0,
                    status: g,
                    kind: 1,
                }
            }
            Reader::Growing(l) => {
                let g = l.written();
                Snapshot {
                    values: Vec::new(),
                    dim,
                    first: if last > 0 {
                        g.saturating_sub(last as u64)
                    } else {
                        0
                    },
                    status: g,
                    kind: 3,
                }
            }
            Reader::Ring(l) => {
                let mut values = Vec::new();
                let n = if last == 0 { usize::MAX } else { last };
                let a = l.last(n, &mut values);
                Snapshot {
                    values,
                    dim,
                    first: a.first,
                    status: a.first + a.rows as u64,
                    kind: 2,
                }
            }
        })
    }
}

/// Smallest row in `from..to` for which `bed` holds (with rising x), otherwise `to`.
fn first_with(mut from: u64, mut to: u64, bed: impl Fn(u64) -> bool) -> u64 {
    while from < to {
        let m = from + (to - from) / 2;
        if bed(m) {
            to = m;
        } else {
            from = m + 1;
        }
    }
    from
}

/// Condenses `n` rows (x rising) to at most about 2 points per column of the view.
/// Writes pairs (x, y) to `out`. NaN in y interrupts the line.
pub fn condense(
    n: usize,
    x: impl Fn(usize) -> f64,
    y: impl Fn(usize) -> f64,
    view: View,
    out: &mut Vec<f64>,
) {
    out.clear();
    if n == 0 {
        return;
    }
    // Find the visible range, with one extra row per side.
    let search = |bed: &dyn Fn(f64) -> bool| first_with(0, n as u64, |i| bed(x(i as usize))) as usize;
    let i0 = view
        .x0
        .map_or(0, |x0| search(&|v| v >= x0).saturating_sub(1));
    let i1 = view.x1.map_or(n, |x1| (search(&|v| v > x1) + 1).min(n));
    if i1 <= i0 {
        return;
    }
    let columns = view.columns.max(1);
    if i1 - i0 <= 2 * columns + 2 {
        for i in i0..i1 {
            out.extend_from_slice(&[x(i), y(i)]);
        }
        return;
    }
    let lo = view.x0.unwrap_or_else(|| x(i0));
    let hi = view.x1.unwrap_or_else(|| x(i1 - 1));
    let width = if hi > lo { hi - lo } else { 1.0 };
    if i1 - i0 > BUDGET {
        sample(i0, i1, &x, &y, lo, width, columns, out);
        return;
    }
    let column_of = |v: f64| {
        ((v - lo) / width * columns as f64)
            .floor()
            .clamp(-1.0, columns as f64) as i64
    };

    // Per column: index of minimum and maximum.
    let mut column = i64::MIN;
    let mut min_i = 0usize;
    let mut max_i = 0usize;
    let mut empty = true;
    let output = |out: &mut Vec<f64>, empty: bool, min_i: usize, max_i: usize| {
        if empty {
            return;
        }
        let (a, b) = if min_i <= max_i {
            (min_i, max_i)
        } else {
            (max_i, min_i)
        };
        out.extend_from_slice(&[x(a), y(a)]);
        if b != a {
            out.extend_from_slice(&[x(b), y(b)]);
        }
    };
    for i in i0..i1 {
        let yi = y(i);
        if yi.is_nan() {
            output(out, empty, min_i, max_i);
            empty = true;
            column = i64::MIN;
            out.extend_from_slice(&[x(i), f64::NAN]);
            continue;
        }
        let s = column_of(x(i));
        if s != column || empty {
            if s != column {
                output(out, empty, min_i, max_i);
            }
            column = s;
            min_i = i;
            max_i = i;
            empty = false;
        } else {
            if yi < y(min_i) {
                min_i = i;
            }
            if yi > y(max_i) {
                max_i = i;
            }
        }
    }
    output(out, empty, min_i, max_i);
}

/// Like [`condense`], but per column only an even sample (about [`BUDGET`] rows in total). A binary search finds the
/// limits of the columns because x rises.
#[allow(clippy::too_many_arguments)]
fn sample(
    i0: usize,
    i1: usize,
    x: &impl Fn(usize) -> f64,
    y: &impl Fn(usize) -> f64,
    lo: f64,
    width: f64,
    columns: usize,
    out: &mut Vec<f64>,
) {
    let per_column = (BUDGET / columns).max(2);
    let mut output = |a: usize, b: usize| {
        let (a, b) = if a <= b { (a, b) } else { (b, a) };
        out.extend_from_slice(&[x(a), y(a)]);
        if b != a {
            out.extend_from_slice(&[x(b), y(b)]);
        }
    };
    // Extra row on the left (before the view) for the line up to the edge.
    if x(i0) < lo {
        output(i0, i0);
    }
    let mut pos = i0;
    for s in 0..columns {
        let c_hi = lo + (s + 1) as f64 * width / columns as f64;
        let end = if s + 1 == columns {
            first_with(pos as u64, i1 as u64, |i| x(i as usize) > c_hi) as usize
        } else {
            first_with(pos as u64, i1 as u64, |i| x(i as usize) >= c_hi) as usize
        };
        let (a, b) = (pos.max(i0 + (x(i0) < lo) as usize), end);
        pos = end;
        if a >= b {
            continue;
        }
        let k = per_column.min(b - a);
        let step = (b - a) as f64 / k as f64;
        let mut min_i = usize::MAX;
        let mut max_i = usize::MAX;
        for t in 0..=k {
            let i = if t == k {
                b - 1
            } else {
                a + (t as f64 * step) as usize
            };
            let yi = y(i);
            if yi.is_nan() {
                continue;
            }
            if min_i == usize::MAX || yi < y(min_i) {
                min_i = i;
            }
            if max_i == usize::MAX || yi > y(max_i) {
                max_i = i;
            }
        }
        if min_i != usize::MAX {
            output(min_i, max_i);
        }
    }
    // Extra row on the right (behind the view).
    if pos < i1 {
        output(i1 - 1, i1 - 1);
    }
}

#[allow(clippy::too_many_arguments)]
fn header(
    out: &mut Vec<u8>,
    traits: u32,
    rows: usize,
    status: u64,
    first: u64,
    x_start: f64,
    x_end: f64,
    kind: u32,
) {
    out.extend_from_slice(&traits.to_le_bytes());
    out.extend_from_slice(&(rows as u32).to_le_bytes());
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&first.to_le_bytes());
    out.extend_from_slice(&x_start.to_le_bytes());
    out.extend_from_slice(&x_end.to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
}

fn values(out: &mut Vec<u8>, w: &[f64]) {
    out.reserve(w.len() * 8);
    for v in w {
        out.extend_from_slice(&v.to_le_bytes());
    }
}
