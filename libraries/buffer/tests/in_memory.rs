//! Buffers in memory (as in the browser): the same methods without files.
//! Runs only with `--features in-memory` (just test calls it this way).
#![cfg(feature = "in-memory")]

use glacierpane_buffer::snapshot::{Fetcher, View};
use glacierpane_buffer::probe::TestSignal;
use glacierpane_buffer::{Kind, Error, Form, CompleteWriter, Reader, RingWriter, GrowingWriter};

#[test]
fn complete_and_ring() {
    let mut k = CompleteWriter::create(Form { kind: Kind::Complete, rows: 4, dimensions: 2 }).unwrap();
    let Reader::Complete(mut lk) = Reader::open(k.name()).unwrap() else { panic!() };
    assert!(!lk.refresh().unwrap());
    k.write(&[0., 1., 1., 2., 2., 3., 3., 4.]);
    assert!(lk.refresh().unwrap());
    assert_eq!(lk.data(), &[0., 1., 1., 2., 2., 3., 3., 4.]);

    let mut r = RingWriter::create(Form { kind: Kind::Ring, rows: 3, dimensions: 1 }).unwrap();
    let Reader::Ring(lr) = Reader::open(r.name()).unwrap() else { panic!() };
    r.write(&[1., 2., 3., 4.]);
    let mut z = Vec::new();
    lr.last(3, &mut z);
    assert_eq!(z, [2., 3., 4.]);
}

#[test]
fn second_reader_fails_and_end_is_seen() {
    let k = CompleteWriter::create(Form { kind: Kind::Complete, rows: 1, dimensions: 1 }).unwrap();
    let name = k.name().to_owned();
    let l = Reader::open(&name).unwrap();
    assert!(matches!(Reader::open(&name), Err(Error::ReaderBusy { .. })));
    drop(k);
    assert!(l.writer_ended());
    assert!(Reader::open(&name).is_err(), "no longer in the list after the end");
}

#[test]
fn growing_moves_while_read() {
    let mut w = GrowingWriter::create(Form { kind: Kind::Growing, rows: 2, dimensions: 1 }).unwrap();
    let Reader::Growing(mut l) = Reader::open(w.name()).unwrap() else { panic!() };
    w.write(&[1., 2.]).unwrap();
    assert_eq!(l.data().unwrap(), &[1., 2.]);
    // Not enough room: new block; the reader must see this and follow.
    w.write(&[3., 4., 5.]).unwrap();
    assert_eq!(l.written(), 5);
    assert_eq!(l.data().unwrap(), &[1., 2., 3., 4., 5.]);
    w.write(&[6.]).unwrap();
    assert_eq!(l.data().unwrap(), &[1., 2., 3., 4., 5., 6.]);
    drop(w);
    assert!(l.writer_ended());
}

#[test]
fn test_signal_and_snapshot() {
    let mut t = TestSignal::fresh().unwrap();
    let names: std::collections::HashMap<String, String> =
        t.names_json().trim_matches(['{', '}']).split(", ").map(|p| {
            let (k, v) = p.split_once(": ").unwrap();
            (k.trim_matches('"').to_owned(), v.trim_matches('"').to_owned())
        }).collect();
    t.to(0.5).unwrap();
    let mut out = Vec::new();
    for n in ["wave", "spectrum", "recording"] {
        let mut a = Fetcher::open(&names[n]).unwrap();
        a.fetch(0, 0, View { x0: None, x1: None, columns: 200 }, false, &mut out).unwrap();
        let rows = u32::from_le_bytes(out[4..8].try_into().unwrap());
        assert!(rows > 100, "{n}: {rows} rows in the snapshot");
    }
    // The recording grows beyond its first room (1 s); a reader sees everything.
    let mut a = Fetcher::open(&names["recording"]).unwrap();
    t.to(2.5).unwrap();
    a.fetch(0, 0, View { x0: None, x1: None, columns: 200 }, false, &mut out).unwrap();
    let end = f64::from_le_bytes(out[32..40].try_into().unwrap());
    assert!(end > 2.4, "last x {end}");
}
