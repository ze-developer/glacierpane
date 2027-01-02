//! Checks format and consistency: writer and reader each map the file themselves – exactly like two processes – and run
//! in threads of their own.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use glacierpane_buffer::{Kind, Error, Form, CompleteWriter, Reader, RingWriter};

fn test_folder(name: &str) -> PathBuf {
    let o = std::env::temp_dir().join(format!(
        "glacierpane-buffer-test-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&o);
    o
}

#[test]
fn header_is_read() {
    let o = test_folder("header");
    let form = Form {
        kind: Kind::Complete,
        rows: 100,
        dimensions: 2,
    };
    let s = CompleteWriter::create_in(&o, form).unwrap();
    let l = Reader::open_in(&o, s.name()).unwrap();
    assert_eq!(l.form(), form);
    assert!(!l.writer_ended());
    // Size: header + 3 pages of (64 + 1600 → 1664)
    let length = std::fs::metadata(o.join(s.name())).unwrap().len();
    assert_eq!(length, 256 + 3 * 1664);
    let name = s.name().to_owned();
    drop(s);
    assert!(l.writer_ended());
    assert!(
        !o.join(name).exists(),
        "the writer deletes the file when it ends"
    );
}

#[test]
fn invalid_is_rejected() {
    let o = test_folder("invalid");
    std::fs::create_dir_all(&o).unwrap();
    for name in ["", "../etc/passwd", "a/b", "ä", &"x".repeat(65)] {
        assert!(
            matches!(Reader::open_in(&o, name), Err(Error::Name(_))),
            "{name}"
        );
    }
    std::fs::write(o.join("junk"), vec![7u8; 4096]).unwrap();
    assert!(matches!(
        Reader::open_in(&o, "junk"),
        Err(Error::Invalid(_))
    ));
    std::fs::write(o.join("short"), b"GPBUFFER").unwrap();
    assert!(matches!(
        Reader::open_in(&o, "short"),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(Reader::open_in(&o, "missing"), Err(Error::Io(_))));

    // The header is right, but the file is cut off.
    let s = RingWriter::create_in(
        &o,
        Form {
            kind: Kind::Ring,
            rows: 64,
            dimensions: 2,
        },
    )
    .unwrap();
    let mut b = std::fs::read(o.join(s.name())).unwrap();
    b.truncate(b.len() - 8);
    std::fs::write(o.join("truncated"), b).unwrap();
    assert!(matches!(
        Reader::open_in(&o, "truncated"),
        Err(Error::Invalid(_))
    ));

    assert!(
        CompleteWriter::create_in(
            &o,
            Form {
                kind: Kind::Complete,
                rows: 0,
                dimensions: 2
            }
        )
        .is_err()
    );
    assert!(
        CompleteWriter::create_in(
            &o,
            Form {
                kind: Kind::Complete,
                rows: 1,
                dimensions: 17
            }
        )
        .is_err()
    );
    assert!(
        CompleteWriter::create_in(
            &o,
            Form {
                kind: Kind::Ring,
                rows: 1,
                dimensions: 2
            }
        )
        .is_err()
    );
}

/// The writer writes whole pages as fast as it can (X = i, Y = generation); the reader must never see a mixed page.
#[test]
fn complete_is_always_consistent() {
    let o = test_folder("complete");
    let form = Form {
        kind: Kind::Complete,
        rows: 4096,
        dimensions: 2,
    };
    let mut s = CompleteWriter::create_in(&o, form).unwrap();
    let Reader::Complete(mut l) = Reader::open_in(&o, s.name()).unwrap() else {
        panic!()
    };
    assert!(!l.refresh().unwrap());
    assert_eq!(l.generation(), 0);

    let done = Arc::new(AtomicBool::new(false));
    let f = done.clone();
    let writer = thread::spawn(move || {
        let end = Instant::now() + Duration::from_millis(700);
        while Instant::now() < end {
            let g = (s.generation() + 1) as f64;
            for (i, z) in s.page().as_chunks_mut::<2>().0.iter_mut().enumerate() {
                z[0] = i as f64;
                z[1] = g;
            }
            s.publish();
        }
        f.store(true, Ordering::Release);
        s.generation()
    });

    let mut seen = 0u64;
    let mut last = 0u64;
    while !done.load(Ordering::Acquire) {
        if l.refresh().unwrap() {
            let g = l.generation();
            assert!(g > last, "the generation must rise: {g} after {last}");
            for (i, z) in l.data().as_chunks::<2>().0.iter().enumerate() {
                assert_eq!(z[0], i as f64);
                assert_eq!(z[1], g as f64, "mixed page at row {i}");
            }
            last = g;
            seen += 1;
        }
    }
    let overall = writer.join().unwrap();
    // After the end the reader gets exactly the last state.
    l.refresh().unwrap();
    assert_eq!(l.generation(), overall);
    assert_eq!(l.counter(), overall);
    assert!(l.writer_ended());
    assert!(
        seen > 10,
        "the reader has seen too little: {seen} of {overall}"
    );
    eprintln!("complete: {overall} pages written, {seen} read consistently");
}

/// The writer appends pieces of various lengths (X = n, Y = −2n) and constantly overtakes the small ring; every piece
/// read must have no gaps.
#[test]
fn ring_delivers_gapless_pieces() {
    let o = test_folder("ring");
    let form = Form {
        kind: Kind::Ring,
        rows: 257,
        dimensions: 2,
    };
    let mut s = RingWriter::create_in(&o, form).unwrap();
    let Reader::Ring(l) = Reader::open_in(&o, s.name()).unwrap() else {
        panic!()
    };

    let mut target = Vec::new();
    assert_eq!(l.last(10, &mut target).rows, 0);

    let done = Arc::new(AtomicBool::new(false));
    let f = done.clone();
    let writer = thread::spawn(move || {
        let end = Instant::now() + Duration::from_millis(700);
        let mut piece = Vec::new();
        let mut length = 1usize;
        while Instant::now() < end {
            piece.clear();
            let n0 = s.written();
            for j in 0..length as u64 {
                let x = (n0 + j) as f64;
                piece.extend_from_slice(&[x, -2.0 * x]);
            }
            s.write(&piece);
            length = length % 300 + 7; // also more than the ring holds
        }
        f.store(true, Ordering::Release);
        s
    });

    let mut reads = 0u64;
    let mut shortened = 0u64;
    while !done.load(Ordering::Acquire) {
        let a = l.last(200, &mut target);
        assert_eq!(target.len(), a.rows * 2);
        if a.rows < 200 && a.first + (a.rows as u64) > 200 {
            shortened += 1;
        }
        for (j, z) in target.as_chunks::<2>().0.iter().enumerate() {
            let n = (a.first + j as u64) as f64;
            assert_eq!(z[0], n, "gap or old value at position {j}");
            assert_eq!(z[1], -2.0 * n);
        }
        reads += 1;
    }
    let s = writer.join().unwrap();
    let a = l.last(1000, &mut target);
    assert_eq!(a.rows, 257);
    assert_eq!(a.first + 257, s.written());
    eprintln!(
        "ring: {} rows written, {reads} reads, {shortened} of them cut",
        s.written()
    );
}

#[test]
fn snapshot_only_on_change() {
    use glacierpane_buffer::snapshot::{SNAPSHOT_HEADER, Fetcher, DATA, View};
    let all = View {
        x0: None,
        x1: None,
        columns: 1000,
    };
    let o = test_folder("snapshot");
    let mut s = RingWriter::create_in(
        &o,
        Form {
            kind: Kind::Ring,
            rows: 8,
            dimensions: 2,
        },
    )
    .unwrap();
    let mut a = Fetcher::open_in(&o, s.name()).unwrap();
    let mut out = Vec::new();
    let u32_at = |b: &[u8], i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    let u64_at = |b: &[u8], i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    let f64_at = |b: &[u8], i: usize| f64::from_le_bytes(b[i..i + 8].try_into().unwrap());

    a.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!(out.len(), SNAPSHOT_HEADER);
    assert_eq!(u32_at(&out, 0) & DATA, 0);

    s.write(&[1.0, 10.0, 2.0, 20.0, 3.0, 30.0]);
    a.fetch(0, 2, all, false, &mut out).unwrap();
    assert_eq!(u32_at(&out, 0) & DATA, DATA);
    assert_eq!(u32_at(&out, 4), 2); // pairs
    assert_eq!(u64_at(&out, 8), 3); // status
    assert_eq!(u64_at(&out, 16), 1); // first existing row (last 2)
    assert_eq!(f64_at(&out, 24), 2.0); // x start
    assert_eq!(f64_at(&out, 32), 3.0); // x end
    let w = |i: usize| f64_at(&out, SNAPSHOT_HEADER + i * 8);
    assert_eq!([w(0), w(1), w(2), w(3)], [2.0, 20.0, 3.0, 30.0]);

    a.fetch(3, 2, all, false, &mut out).unwrap();
    assert_eq!(out.len(), SNAPSHOT_HEADER, "unchanged → no data");

    // View x ∈ [1.6, 2.4]: row 2 plus one extra row on each side.
    let eng = View {
        x0: Some(1.6),
        x1: Some(2.4),
        columns: 100,
    };
    a.fetch(0, 0, eng, false, &mut out).unwrap();
    assert_eq!(u32_at(&out, 4), 3);
    assert_eq!(
        f64_at(&out, 24),
        1.0,
        "existing data independent of the view"
    );

    let mut k = CompleteWriter::create_in(
        &o,
        Form {
            kind: Kind::Complete,
            rows: 2,
            dimensions: 2,
        },
    )
    .unwrap();
    let mut b = Fetcher::open_in(&o, k.name()).unwrap();
    b.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!(out.len(), SNAPSHOT_HEADER, "nothing published yet");
    k.write(&[0.0, 5.0, 1.0, 6.0]);
    b.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!(u64_at(&out, 8), 1);
    assert_eq!(out.len(), SNAPSHOT_HEADER + 4 * 8);
    // A second consumer without a state gets the page once more.
    b.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!(out.len(), SNAPSHOT_HEADER + 4 * 8);
    b.fetch(1, 0, all, false, &mut out).unwrap();
    assert_eq!(out.len(), SNAPSHOT_HEADER);
}

/// Up to the budget: exactly minimum and maximum per column – a single peak stays visible.
#[test]
fn condense_keeps_peaks() {
    use glacierpane_buffer::snapshot::{BUDGET, View, condense};
    let n = BUDGET;
    let x = |i: usize| i as f64;
    // Noise between -1 and 1, a single peak at 777 777.
    let y = |i: usize| {
        if i == 277_777 {
            50.0
        } else {
            ((i * 7919) % 200) as f64 / 100.0 - 1.0
        }
    };
    let mut out = Vec::new();
    let t = std::time::Instant::now();
    condense(
        n,
        x,
        y,
        View {
            x0: None,
            x1: None,
            columns: 1000,
        },
        &mut out,
    );
    let duration = t.elapsed();
    let pairs = out.len() / 2;
    assert!(pairs <= 2 * 1000 + 2, "too many points: {pairs}");
    assert!(
        out.as_chunks::<2>().0.iter().any(|p| p[1] == 50.0),
        "the peak is missing"
    );
    assert!(out.as_chunks::<2>().0.iter().any(|p| p[1] == -1.0));
    // x keeps rising.
    assert!(
        out.as_chunks::<2>()
            .0
            .iter()
            .zip(out.as_chunks::<2>().0.iter().skip(1))
            .all(|(a, b)| a[0] <= b[0])
    );
    eprintln!("{n} rows (exact) → {pairs} points in {duration:?}");

    // Narrow view: only the range (with the extra rows), few rows → not condensed.
    condense(
        n,
        x,
        y,
        View {
            x0: Some(500.0),
            x1: Some(510.0),
            columns: 1000,
        },
        &mut out,
    );
    let xs: Vec<f64> = out.as_chunks::<2>().0.iter().map(|p| p[0]).collect();
    assert_eq!(xs.first(), Some(&499.0));
    assert_eq!(xs.last(), Some(&511.0));
    assert_eq!(xs.len(), 13);
}

/// Large ring, view into the middle: the binary search finds the right range.
#[test]
fn ring_view_finds_range() {
    use glacierpane_buffer::snapshot::{SNAPSHOT_HEADER, Fetcher, View};
    let o = test_folder("ring-view");
    let mut s = RingWriter::create_in(
        &o,
        Form {
            kind: Kind::Ring,
            rows: 100_000,
            dimensions: 2,
        },
    )
    .unwrap();
    // 150 000 rows: the ring has overflowed once; x = row / 1000.
    let values: Vec<f64> = (0..150_000)
        .flat_map(|i| [i as f64 / 1000.0, (i % 10) as f64])
        .collect();
    for piece in values.chunks(2 * 7_000) {
        s.write(piece);
    }
    let mut a = Fetcher::open_in(&o, s.name()).unwrap();
    let mut out = Vec::new();
    a.fetch(
        0,
        0,
        View {
            x0: Some(120.0),
            x1: Some(121.0),
            columns: 400,
        },
        false,
        &mut out,
    )
    .unwrap();
    let f = |i: usize| f64::from_le_bytes(out[i..i + 8].try_into().unwrap());
    assert_eq!(f(24), 50.0, "oldest existing row: 50 000");
    assert_eq!(f(32), 149.999);
    let pairs = (out.len() - SNAPSHOT_HEADER) / 16;
    let x_first = f(SNAPSHOT_HEADER);
    let x_last = f(SNAPSHOT_HEADER + (pairs - 1) * 16);
    assert!((119.998..=120.0).contains(&x_first), "{x_first}");
    assert!((121.0..=121.002).contains(&x_last), "{x_last}");
}

/// A buffer has exactly one reader: a second one fails loudly, even in the same process.
#[test]
fn second_reader_fails() {
    let o = test_folder("second");
    let s = RingWriter::create_in(
        &o,
        Form {
            kind: Kind::Ring,
            rows: 8,
            dimensions: 2,
        },
    )
    .unwrap();
    let first = Reader::open_in(&o, s.name()).unwrap();
    let second = Reader::open_in(&o, s.name());
    match second {
        Err(e @ Error::ReaderBusy { .. }) => {
            assert_eq!(e.code(), "buffer-busy");
            assert!(e.to_string().contains("exactly one reader"), "{e}");
        }
        _ => panic!("a second reader must fail"),
    }
    // After closing the buffer is free again.
    drop(first);
    let _third = Reader::open_in(&o, s.name()).unwrap();
}

/// A reader whose process is no longer running does not block the buffer.
#[cfg(target_os = "linux")]
#[test]
fn dead_reader_is_replaced() {
    let o = test_folder("dead");
    let s = CompleteWriter::create_in(
        &o,
        Form {
            kind: Kind::Complete,
            rows: 4,
            dimensions: 2,
        },
    )
    .unwrap();
    // Set the field `reader` (byte 196) to a process that does not exist.
    let path = o.join(s.name());
    let mut b = std::fs::read(&path).unwrap();
    b[196..200].copy_from_slice(&(u32::MAX - 1).to_le_bytes());
    std::fs::write(&path, &b).unwrap();
    assert!(Reader::open_in(&o, s.name()).is_ok());
}

/// Buffers of a writer that is no longer running are cleaned up by the next writer.
#[cfg(target_os = "linux")]
#[test]
fn orphaned_buffers_are_removed() {
    let o = test_folder("orphaned");
    std::fs::create_dir_all(&o).unwrap();
    let dead = o.join(format!("p{}-abc-0", u32::MAX - 1));
    let foreign = o.join("other");
    std::fs::write(&dead, b"x").unwrap();
    std::fs::write(&foreign, b"x").unwrap();
    let _s = RingWriter::create_in(
        &o,
        Form {
            kind: Kind::Ring,
            rows: 4,
            dimensions: 2,
        },
    )
    .unwrap();
    assert!(!dead.exists(), "the orphaned buffer must be gone");
    assert!(foreign.exists(), "other files stay");
}

/// 100 million rows (100 000 per pixel): a sample instead of everything, effort only by width.
#[test]
fn condense_very_many_rows() {
    use glacierpane_buffer::snapshot::{View, condense};
    let n = 100_000_000;
    let x = |i: usize| i as f64;
    // Sine with a period of 3000 rows: minimum and maximum per column are -1 and 1.
    let y = |i: usize| (i as f64 * std::f64::consts::TAU / 3000.0).sin();
    let mut out = Vec::new();
    let t = std::time::Instant::now();
    condense(
        n,
        x,
        y,
        View {
            x0: None,
            x1: None,
            columns: 1000,
        },
        &mut out,
    );
    let duration = t.elapsed();
    let pairs = out.len() / 2;
    eprintln!("100 million rows → {pairs} points in {duration:?}");
    assert!(pairs <= 2 * 1000 + 2, "too many points: {pairs}");
    assert!(
        duration < std::time::Duration::from_millis(100),
        "too slow: {duration:?}"
    );
    // Every column has roughly the full height of the wave.
    let ys: Vec<f64> = out.as_chunks::<2>().0.iter().map(|p| p[1]).collect();
    for column in ys.as_chunks::<2>().0 {
        let (lo, hi) = (column[0].min(column[1]), column[0].max(column[1]));
        assert!(lo < -0.99 && hi > 0.99, "column {lo}..{hi}");
    }
    assert!(
        out.as_chunks::<2>()
            .0
            .iter()
            .zip(out.as_chunks::<2>().0.iter().skip(1))
            .all(|(a, b)| a[0] <= b[0])
    );
}

/// Paused: the state when pausing stays, even if the writer continues writing and the ring overflows – and one can keep
/// zooming in it.
#[test]
fn paused_stays_paused() {
    use glacierpane_buffer::snapshot::{SNAPSHOT_HEADER, Fetcher, View};
    let o = test_folder("halted");
    let mut s = RingWriter::create_in(
        &o,
        Form {
            kind: Kind::Ring,
            rows: 100,
            dimensions: 2,
        },
    )
    .unwrap();
    let rows =
        |from: usize, to: usize| -> Vec<f64> { (from..to).flat_map(|i| [i as f64, 1.0]).collect() };
    s.write(&rows(0, 100));
    let mut a = Fetcher::open_in(&o, s.name()).unwrap();
    let mut out = Vec::new();
    let all = View {
        x0: None,
        x1: None,
        columns: 1000,
    };
    let f = |b: &[u8], i: usize| f64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    a.fetch(0, 0, all, true, &mut out).unwrap();
    assert_eq!((f(&out, 24), f(&out, 32)), (0.0, 99.0));
    // The writer overwrites the whole ring.
    s.write(&rows(100, 200));
    a.fetch(
        0,
        0,
        View {
            x0: Some(10.0),
            x1: Some(12.0),
            columns: 1000,
        },
        true,
        &mut out,
    )
    .unwrap();
    assert_eq!(
        (f(&out, 24), f(&out, 32)),
        (0.0, 99.0),
        "the copy stays"
    );
    assert_eq!(f(&out, SNAPSHOT_HEADER), 9.0);
    // Continue: the current state again.
    a.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!((f(&out, 24), f(&out, 32)), (100.0, 199.0));
}

/// Growing: the writer appends and enlarges the file several times while a reader reads along. Nothing gets lost,
/// nothing is overwritten.
#[test]
fn growing_grows_while_read() {
    use glacierpane_buffer::GrowingWriter;
    let o = test_folder("growing");
    let mut s = GrowingWriter::create_in(
        &o,
        Form {
            kind: Kind::Growing,
            rows: 16,
            dimensions: 2,
        },
    )
    .unwrap();
    let Reader::Growing(mut l) = Reader::open_in(&o, s.name()).unwrap() else {
        panic!()
    };
    assert_eq!(
        l.data().unwrap().len(),
        0,
        "empty at first although there is room"
    );

    let done = Arc::new(AtomicBool::new(false));
    let f = done.clone();
    let writer = thread::spawn(move || {
        let mut n = 0u64;
        let mut piece = Vec::new();
        while n < 2_000_000 {
            piece.clear();
            for i in n..n + 997 {
                piece.extend_from_slice(&[i as f64, -(i as f64)]);
            }
            s.write(&piece).unwrap();
            n += 997;
        }
        f.store(true, Ordering::Release);
        s
    });
    let mut reads = 0;
    let mut last = 0;
    while !done.load(Ordering::Acquire) {
        let d = l.data().unwrap();
        let n = d.len() / 2;
        assert!(n >= last, "it never gets less");
        // Samples: start, middle and end are right.
        for i in [0, n / 2, n.saturating_sub(1)] {
            if i < n {
                assert_eq!(d[i * 2], i as f64);
                assert_eq!(d[i * 2 + 1], -(i as f64));
            }
        }
        last = n;
        reads += 1;
    }
    let s = writer.join().unwrap();
    let d = l.data().unwrap();
    assert_eq!(d.len() / 2, s.written() as usize);
    assert!(
        d.as_chunks::<2>().0.iter()
            .enumerate()
            .all(|(i, z)| z[0] == i as f64 && z[1] == -(i as f64))
    );
    assert!(
        s.form().rows >= 2_000_000,
        "the room has grown along: {}",
        s.form().rows
    );
    eprintln!(
        "growing: {} rows, room {}, {reads} reads",
        s.written(),
        s.form().rows
    );
}

/// Growing in the snapshot: existing data from the first to the last row; while paused the state stays although more is
/// appended.
#[test]
fn growing_snapshot_and_pause() {
    use glacierpane_buffer::GrowingWriter;
    use glacierpane_buffer::snapshot::{SNAPSHOT_HEADER, Fetcher, View};
    let o = test_folder("growing-snapshot");
    let mut s = GrowingWriter::create_in(
        &o,
        Form {
            kind: Kind::Growing,
            rows: 4,
            dimensions: 2,
        },
    )
    .unwrap();
    let mut a = Fetcher::open_in(&o, s.name()).unwrap();
    let mut out = Vec::new();
    let all = View {
        x0: None,
        x1: None,
        columns: 1000,
    };
    let f = |b: &[u8], i: usize| f64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    a.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!(out.len(), SNAPSHOT_HEADER, "still empty");
    let rows = |from: usize, to: usize| -> Vec<f64> {
        (from..to)
            .flat_map(|i| [i as f64, 2.0 * i as f64])
            .collect()
    };
    s.write(&rows(0, 10)).unwrap(); // grows beyond 4
    a.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!((f(&out, 24), f(&out, 32)), (0.0, 9.0));
    assert_eq!((out.len() - SNAPSHOT_HEADER) / 16, 10);
    a.fetch(0, 0, all, true, &mut out).unwrap(); // pause at 10 rows
    s.write(&rows(10, 100)).unwrap();
    a.fetch(0, 0, all, true, &mut out).unwrap();
    assert_eq!(f(&out, 32), 9.0, "paused: still at row 9");
    a.fetch(0, 0, all, false, &mut out).unwrap();
    assert_eq!(f(&out, 32), 99.0, "continue: everything");
}
