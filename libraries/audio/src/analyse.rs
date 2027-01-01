//! Analysis: writes played samples into buffers (D-020).
//!
//! - **Wave** (Ring, 2 s): x = playing time in s, y = signal (average of the channels).
//! - **History** (Growing): like the wave, but nothing is deleted – everything since opening.
//! - **Spectrum** (Complete): x = frequency in Hz, y = amplitude (a sine wave of height A gives a peak of height ≈ A),
//!   about 60 times per second from the last 2048 values (Hann window).
//!
//! x of the wave is the **playing time** since opening, not the position in the file: after a jump x keeps rising, as
//! buffers require.
//!
//! Runs in the audio thread: no locks, memory is allocated in advance.

use std::sync::Arc;

use rustfft::num_complex::Complex;
use rustfft::{Fft, FftPlanner};
use glacierpane_buffer::{Kind, Error, Form, CompleteWriter, RingWriter, GrowingWriter};

const FFT: usize = 2048;
const BINS: usize = FFT / 2;

pub struct Analyse {
    wave: RingWriter,
    history: GrowingWriter,
    spectrum: CompleteWriter,
    rate: u32,
    channels: usize,
    played: u64,
    piece: Vec<f64>,
    // Spectrum
    window: Vec<f32>,
    window_pos: usize,
    hann: Vec<f32>,
    fft: Arc<dyn Fft<f32>>,
    field: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    since_spectrum: u64,
}

/// Names of the buffers as they go to charts.
#[derive(Clone, Debug)]
pub struct Names {
    pub wave: String,
    pub spectrum: String,
    pub history: String,
}

impl Analyse {
    pub fn fresh(rate: u32, channels: usize) -> Result<Self, Error> {
        let wave = RingWriter::create(Form {
            kind: Kind::Ring,
            rows: rate as usize * 2,
            dimensions: 2,
        })?;
        let history = GrowingWriter::create(Form {
            kind: Kind::Growing,
            rows: rate as usize * 30, // room for 30 s, grows when needed
            dimensions: 2,
        })?;
        let spectrum = CompleteWriter::create(Form {
            kind: Kind::Complete,
            rows: BINS,
            dimensions: 2,
        })?;
        let hann = (0..FFT)
            .map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / FFT as f32).cos())
            .collect();
        let fft = FftPlanner::new().plan_fft_forward(FFT);
        let scratch = vec![Complex::default(); fft.get_inplace_scratch_len()];
        Ok(Analyse {
            wave,
            history,
            spectrum,
            rate,
            channels: channels.max(1),
            played: 0,
            piece: Vec::with_capacity(16_384),
            window: vec![0.0; FFT],
            window_pos: 0,
            hann,
            fft,
            field: vec![Complex::default(); FFT],
            scratch,
            since_spectrum: 0,
        })
    }

    pub fn names(&self) -> Names {
        Names {
            wave: self.wave.name().to_owned(),
            spectrum: self.spectrum.name().to_owned(),
            history: self.history.name().to_owned(),
        }
    }

    /// Take over played values (interleaved).
    pub fn feed(&mut self, values: &[f32]) {
        let k = self.channels;
        let frames = values.len() / k;
        if frames == 0 {
            return;
        }
        self.piece.clear();
        for (i, f) in values.chunks_exact(k).enumerate() {
            let mono = f.iter().sum::<f32>() / k as f32;
            let t = (self.played + i as u64) as f64 / self.rate as f64;
            self.piece.extend_from_slice(&[t, mono as f64]);
            self.window[self.window_pos] = mono;
            self.window_pos = (self.window_pos + 1) % FFT;
        }
        self.wave.write(&self.piece);
        // Growing rarely needs new room; if that fails, only the history stops.
        let _ = self.history.write(&self.piece);
        self.played += frames as u64;

        self.since_spectrum += frames as u64;
        if self.since_spectrum >= (self.rate / 60) as u64 {
            self.since_spectrum = 0;
            self.compute_spectrum();
        }
    }

    fn compute_spectrum(&mut self) {
        // Oldest values first: the window is a ring from window_pos on.
        for i in 0..FFT {
            let v = self.window[(self.window_pos + i) % FFT];
            self.field[i] = Complex::new(v * self.hann[i], 0.0);
        }
        self.fft
            .process_with_scratch(&mut self.field, &mut self.scratch);
        let scale = 4.0 / FFT as f32; // Hann: sine of height A → peak ≈ A
        let rate = self.rate as f64;
        let page = self.spectrum.page();
        for (b, z) in page.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            z[0] = b as f64 * rate / FFT as f64;
            z[1] = (self.field[b].norm() * scale) as f64;
        }
        self.spectrum.publish();
    }
}
