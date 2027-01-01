//! Playback: decoder thread → queue → output (sound or muted) → analysis.
//!
//! The output takes values from the queue in real time; every played block goes to the [`Analyse`] immediately, so that
//! wave and spectrum show what can be heard right now (except for the latency of the sound card).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::analyse::{Analyse, Names};
use crate::inbox::Inbox;

/// State shared by decoder, output and control.
pub struct Shared {
    pub rate: u32,
    pub channels: usize,
    queue: Mutex<VecDeque<f32>>,
    pub plays: AtomicBool,
    decoder_done: AtomicBool,
    /// Jumps the decoder has not executed yet: until then nothing is at the end.
    jumps: AtomicU32,
    /// Frame of the file that will be heard next.
    position: AtomicU64,
    stopp: AtomicBool,
}

impl Shared {
    pub fn seconds(&self) -> f64 {
        self.position.load(Ordering::Relaxed) as f64 / self.rate as f64
    }

    /// File played to the end (nothing decoded and nothing in the queue any more)?
    pub fn at_end(&self) -> bool {
        self.jumps.load(Ordering::Acquire) == 0
            && self.decoder_done.load(Ordering::Acquire)
            && self
                .queue
                .lock()
                .map(|w| w.is_empty())
                .unwrap_or(true)
    }

    /// Fetch up to `frames` frames (without waiting). Returns the number of frames.
    fn fetch(&self, frames: usize, target: &mut Vec<f32>) -> usize {
        target.clear();
        // try_lock: the audio thread never waits; if it does not work, there is silence.
        let Ok(mut w) = self.queue.try_lock() else {
            return 0;
        };
        let n = (frames * self.channels).min(w.len());
        target.extend(w.drain(..n));
        let f = n / self.channels;
        self.position.fetch_add(f as u64, Ordering::Relaxed);
        f
    }
}

enum Command {
    Jump(f64),
}

/// An opened file with running threads.
pub struct Playback {
    pub shared: Arc<Shared>,
    /// "sound" or "muted (reason)".
    pub output: String,
    /// Buffers of the analysis; `None` if opened without analysis.
    pub names: Option<Names>,
    commands: mpsc::Sender<Command>,
    threads: Vec<JoinHandle<()>>,
}

impl Playback {
    /// `with_analyse = false`: only play, no buffers (e.g. a music player).
    pub fn start(mut inbox: Box<dyn Inbox>, with_analyse: bool) -> Result<Playback, String> {
        let info = inbox.info().clone();
        let new_analyse = || -> Result<Option<Analyse>, String> {
            if with_analyse {
                Analyse::fresh(info.rate, info.channels).map(Some).map_err(|e| e.to_string())
            } else {
                Ok(None)
            }
        };
        let shared = Arc::new(Shared {
            rate: info.rate,
            channels: info.channels,
            queue: Mutex::new(VecDeque::with_capacity(
                info.rate as usize * info.channels * 2,
            )),
            plays: AtomicBool::new(false),
            decoder_done: AtomicBool::new(false),
            jumps: AtomicU32::new(0),
            position: AtomicU64::new(0),
            stopp: AtomicBool::new(false),
        });
        let (tx, rx) = mpsc::channel();

        // Decoder: keeps about one second in stock.
        let g = shared.clone();
        let decoder = std::thread::spawn(move || {
            let reserve = g.rate as usize * g.channels;
            while !g.stopp.load(Ordering::Relaxed) {
                if let Ok(Command::Jump(s)) = rx.try_recv() {
                    let mut w = g.queue.lock().unwrap();
                    w.clear();
                    match inbox.jump(s) {
                        Ok(frame) => g.position.store(frame, Ordering::Relaxed),
                        Err(e) => eprintln!("[glacierpane-audio] {e}"),
                    }
                    g.decoder_done.store(false, Ordering::Release);
                    g.jumps.fetch_sub(1, Ordering::AcqRel);
                    continue;
                }
                let seat = g
                    .queue
                    .lock()
                    .map(|w| w.len() < reserve)
                    .unwrap_or(false);
                if !seat || g.decoder_done.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
                match inbox.read() {
                    Ok(Some((_, values))) => g.queue.lock().unwrap().extend(values),
                    Ok(None) => g.decoder_done.store(true, Ordering::Release),
                    Err(e) => {
                        eprintln!("[glacierpane-audio] {e}");
                        g.decoder_done.store(true, Ordering::Release);
                    }
                }
            }
        });

        // First try with sound; if that fails, the analysis (with its buffers) is discarded and created anew for the
        // muted output.
        let analyse = new_analyse()?;
        let names = analyse.as_ref().map(Analyse::names);
        let (output, thread, names) = match sound::start(shared.clone(), analyse) {
            Ok(f) => ("sound".to_owned(), f, names),
            Err(reason) => {
                let analyse = new_analyse()?;
                let names = analyse.as_ref().map(Analyse::names);
                (
                    format!("muted ({reason})"),
                    start_muted(shared.clone(), analyse),
                    names,
                )
            }
        };
        Ok(Playback {
            shared,
            output,
            names,
            commands: tx,
            threads: vec![decoder, thread],
        })
    }

    pub fn jump(&self, seconds: f64) {
        self.shared.jumps.fetch_add(1, Ordering::AcqRel);
        let _ = self.commands.send(Command::Jump(seconds));
    }
}

impl Drop for Playback {
    fn drop(&mut self) {
        self.shared.stopp.store(true, Ordering::Relaxed);
        for f in self.threads.drain(..) {
            let _ = f.join();
        }
    }
}

/// Muted output: consumes in real time, without sound (no device, or without the feature `sound`).
fn start_muted(g: Arc<Shared>, mut analyse: Option<Analyse>) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut clock = Instant::now();
        let mut rest = 0.0f64;
        let mut block = Vec::new();
        while !g.stopp.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(5));
            let now = Instant::now();
            let dt = now.duration_since(clock).as_secs_f64();
            clock = now;
            if !g.plays.load(Ordering::Relaxed) {
                rest = 0.0;
                continue;
            }
            rest += dt * g.rate as f64;
            let frames = rest as usize;
            rest -= frames as f64;
            if g.fetch(frames, &mut block) > 0
                && let Some(a) = analyse.as_mut()
            {
                a.feed(&block);
            }
        }
    })
}

#[cfg(feature = "sound")]
mod sound {
    use super::*;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

    /// Starts the sound output in a thread of its own (the stream stays there).
    /// On success the analysis moves into the audio callback. If the device disappears (headphones unplugged …), it
    /// continues on the new default device.
    pub fn start(g: Arc<Shared>, analyse: Option<Analyse>) -> Result<JoinHandle<()>, String> {
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let thread = std::thread::spawn(move || {
            let analyse = Arc::new(Mutex::new(analyse));
            let lost = Arc::new(AtomicBool::new(false));
            let mut stream = match open_stream(&g, &analyse, &lost) {
                Ok(s) => Some(s),
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            let _ = ready_tx.send(Ok(()));
            let mut running = true;
            while !g.stopp.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(20));
                if lost.swap(false, Ordering::Relaxed) {
                    stream = None;
                }
                if stream.is_none() {
                    stream = open_stream(&g, &analyse, &lost).ok();
                    running = true;
                    if stream.is_none() {
                        std::thread::sleep(Duration::from_millis(300)); // no device at the moment: try again
                    }
                }
                // Phone: do not keep a silent stream open during a pause (battery).
                let should = g.plays.load(Ordering::Relaxed);
                if cfg!(target_os = "android") && should != running {
                    if let Some(s) = &stream {
                        let _ = if should { s.play() } else { s.pause() };
                    }
                    running = should;
                }
            }
        });
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(thread),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("the output does not start".into()),
        }
    }

    fn open_stream(g: &Arc<Shared>, analyse: &Arc<Mutex<Option<Analyse>>>, lost: &Arc<AtomicBool>) -> Result<cpal::Stream, String> {
        let host = cpal::default_host();
        let device = host.default_output_device().ok_or("no output device")?;
        let config = configuration(&device, g.rate).ok_or("no suitable format (f32)")?;
        let device_k = config.channels as usize;
        let mut converter = Converter::fresh(g.rate, config.sample_rate, g.channels);
        let (g, analyse, lost) = (g.clone(), analyse.clone(), lost.clone());
        let stream = device
            .build_output_stream::<f32, _, _>(
                config,
                move |out: &mut [f32], _| {
                    // Only one stream at a time uses the analysis; so the lock is always free.
                    match analyse.try_lock() {
                        Ok(mut a) if g.plays.load(Ordering::Relaxed) => converter.fill(&g, &mut a, out, device_k),
                        _ => out.fill(0.0),
                    }
                },
                move |e| {
                    eprintln!("[glacierpane-audio] output: {e}");
                    if matches!(e.kind(), cpal::ErrorKind::DeviceNotAvailable | cpal::ErrorKind::StreamInvalidated) {
                        lost.store(true, Ordering::Relaxed);
                    }
                },
                None,
            )
            .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(stream)
    }

    fn configuration(device: &cpal::Device, rate: u32) -> Option<cpal::StreamConfig> {
        let configs: Vec<_> = device.supported_output_configs().ok()?.collect();
        let f32_configs = configs
            .iter()
            .filter(|c| c.sample_format() == cpal::SampleFormat::F32);
        // Preferably: sample rate of the file, two channels.
        let mut best = None;
        for c in f32_configs {
            if c.min_sample_rate() <= rate && rate <= c.max_sample_rate() {
                let k = (*c).with_sample_rate(rate).config();
                if k.channels == 2 {
                    return Some(k);
                }
                best.get_or_insert(k);
            }
        }
        best.or_else(|| {
            let d = device.default_output_config().ok()?;
            (d.sample_format() == cpal::SampleFormat::F32).then(|| d.config())
        })
    }

    /// Brings frames of the file (rate, channels) to the device – converted linearly if the rates differ.
    struct Converter {
        step: f64,
        phase: f64,
        channels: usize,
        reserve: Vec<f32>,
        block: Vec<f32>,
    }

    impl Converter {
        fn fresh(file_rate: u32, device_rate: u32, channels: usize) -> Self {
            Converter {
                step: file_rate as f64 / device_rate as f64,
                phase: 0.0,
                channels,
                reserve: Vec::with_capacity(8192),
                block: Vec::with_capacity(8192),
            }
        }

        fn fill(
            &mut self,
            g: &Shared,
            analyse: &mut Option<Analyse>,
            out: &mut [f32],
            device_k: usize,
        ) {
            let k = self.channels;
            for frame in out.chunks_exact_mut(device_k) {
                // Enough in stock for interpolation between two frames?
                while (self.phase as usize + 1) * k >= self.reserve.len() {
                    if g.fetch(512, &mut self.block) == 0 {
                        frame.fill(0.0);
                        break;
                    }
                    if let Some(a) = analyse.as_mut() {
                        a.feed(&self.block);
                    }
                    self.reserve.extend_from_slice(&self.block);
                }
                if (self.phase as usize + 1) * k >= self.reserve.len() {
                    continue;
                }
                let i = self.phase as usize;
                let t = (self.phase - i as f64) as f32;
                for (c, target) in frame.iter_mut().enumerate() {
                    let q = if device_k == 1 { usize::MAX } else { c % k };
                    let value = |j: usize| {
                        if q == usize::MAX {
                            self.reserve[j * k..j * k + k].iter().sum::<f32>() / k as f32
                        } else {
                            self.reserve[j * k + q]
                        }
                    };
                    *target = value(i) * (1.0 - t) + value(i + 1) * t;
                }
                self.phase += self.step;
            }
            let consumed = self.phase as usize;
            if consumed > 0 {
                let n = (consumed * k).min(self.reserve.len());
                self.reserve.drain(..n);
                self.phase -= consumed as f64;
            }
        }
    }
}

#[cfg(not(feature = "sound"))]
mod sound {
    use super::*;
    pub fn start(_g: Arc<Shared>, _analyse: Option<Analyse>) -> Result<JoinHandle<()>, String> {
        Err("built without sound output".into())
    }
}
