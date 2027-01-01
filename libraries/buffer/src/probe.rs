//! Test signal: artificial data in three buffers, for trying out readers (host, charts) without a real source. The same
//! on the desktop (program `glacierpane-buffer-probe`) and in the browser (WebAssembly, `glacierpane-buffer-wasm`).
//!
//! - `wave` (Ring over 1 s, X = time in s, Y = signal): 48 000 values/s.
//! - `spectrum` (Complete, X = frequency in Hz, Y = level): about 120 pages/s.
//! - `recording` (Growing, like `wave`, but nothing is overwritten).
//!
//! Whoever uses it calls [`TestSignal::to`] regularly with the time passed; it catches up on everything up to then.

use std::f64::consts::TAU;

use crate::{Kind, Error, Form, CompleteWriter, RingWriter, GrowingWriter};

const RATE: f64 = 48_000.0;
const SPECTRUM_GAP: f64 = 1.0 / 120.0;

pub struct TestSignal {
    wave: RingWriter,
    spectrum: CompleteWriter,
    recording: GrowingWriter,
    n: u64,
    next_spectrum: f64,
    piece: Vec<f64>,
}

impl TestSignal {
    pub fn fresh() -> Result<Self, Error> {
        Ok(TestSignal {
            wave: RingWriter::create(Form { kind: Kind::Ring, rows: 48_000, dimensions: 2 })?,
            spectrum: CompleteWriter::create(Form { kind: Kind::Complete, rows: 512, dimensions: 2 })?,
            // room for 1 s, grows when needed
            recording: GrowingWriter::create(Form { kind: Kind::Growing, rows: 48_000, dimensions: 2 })?,
            n: 0,
            next_spectrum: 0.0,
            piece: Vec::with_capacity(2 * 64),
        })
    }

    /// The names as JSON: `{"wave": …, "spectrum": …, "recording": …}`.
    pub fn names_json(&self) -> String {
        format!(
            "{{\"wave\": \"{}\", \"spectrum\": \"{}\", \"recording\": \"{}\"}}",
            self.wave.name(),
            self.spectrum.name(),
            self.recording.name()
        )
    }

    /// Write everything up to `seconds` (since the start).
    pub fn to(&mut self, seconds: f64) -> Result<(), Error> {
        // Wave and recording: catch up on all samples until now.
        let should = (seconds * RATE) as u64;
        while self.n < should {
            self.piece.clear();
            let to = should.min(self.n + 64);
            for i in self.n..to {
                let t = i as f64 / RATE;
                let y = 0.7 * (TAU * 50.0 * t).sin() + 0.25 * (TAU * 150.0 * t + 0.4 * t).sin();
                self.piece.extend_from_slice(&[t, y]);
            }
            self.wave.write(&self.piece);
            self.recording.write(&self.piece)?;
            self.n = to;
        }
        // Spectrum: wandering peaks.
        if seconds >= self.next_spectrum {
            let t = seconds;
            let center1 = 2000.0 + 1500.0 * (t * 1.3).sin();
            let center2 = 9000.0 + 4000.0 * (t * 0.7).cos();
            for (i, z) in self.spectrum.page().as_chunks_mut::<2>().0.iter_mut().enumerate() {
                let f = i as f64 * 24_000.0 / 511.0;
                let s1 = (-((f - center1) / 600.0).powi(2)).exp();
                let s2 = 0.6 * (-((f - center2) / 1500.0).powi(2)).exp();
                z[0] = f;
                z[1] = 0.05 + s1 + s2;
            }
            self.spectrum.publish();
            self.next_spectrum = seconds + SPECTRUM_GAP;
        }
        Ok(())
    }
}
