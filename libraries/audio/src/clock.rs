//! Playback in the clock of somebody else: for environments without threads and without a sound device of their own –
//! the browser (WebAssembly, D-031).
//!
//! Whoever outputs the sound (in the browser: Web Audio) fetches values ([`ClockService::fetch`]) and reports what of
//! it could already be heard ([`ClockService::belongs`]). Only then do the values go to the [`Analyse`] – so wave and
//! spectrum show what is playing right now, as on the desktop.
//!
//! Commands and messages are the same as with `glacierpane-audio` (`PROTOCOL.md`); only `open` gets the bytes of the
//! file.

use std::collections::VecDeque;

use serde_json::{Value, json};

use crate::analyse::Analyse;
use crate::inbox::{FileInbox, Inbox};

/// This many seconds the player decodes in advance.
const RESERVE_S: f64 = 1.0;

struct Session {
    inbox: Box<dyn Inbox>,
    rate: u32,
    channels: usize,
    duration: Option<f64>,
    analyse: Option<Analyse>,
    /// Decoded, not fetched yet.
    reserve: VecDeque<f32>,
    /// Fetched (scheduled for output), not heard yet.
    planned: VecDeque<f32>,
    /// Frame of the file that will be heard next.
    position: u64,
    plays: bool,
    decoder_done: bool,
    end_reported: bool,
}

impl Session {
    fn fill(&mut self) {
        let should = (self.rate as f64 * RESERVE_S) as usize * self.channels;
        while !self.decoder_done && self.reserve.len() < should {
            match self.inbox.read() {
                Ok(Some((_, values))) => self.reserve.extend(values),
                Ok(None) => self.decoder_done = true,
                Err(_) => self.decoder_done = true,
            }
        }
    }

    fn at_end(&self) -> bool {
        self.decoder_done && self.reserve.is_empty() && self.planned.is_empty()
    }

    fn jump(&mut self, seconds: f64) -> Result<(), String> {
        self.reserve.clear();
        self.planned.clear();
        self.position = self.inbox.jump(seconds)?;
        self.decoder_done = false;
        Ok(())
    }

    /// Paused: scheduled values could not be heard – they come again when playing continues.
    fn defer(&mut self) {
        while let Some(w) = self.planned.pop_back() {
            self.reserve.push_front(w);
        }
    }
}

/// A playback with at most one opened file.
#[derive(Default)]
pub struct ClockService {
    session: Option<Session>,
    last: Option<(f64, bool)>,
}

impl ClockService {
    pub fn fresh() -> Self {
        Self::default()
    }

    /// Command as with `glacierpane-audio`; `open` takes the bytes of the file from `bytes`.
    pub fn command(&mut self, op: &str, n: &Value, bytes: Option<Vec<u8>>) -> Result<Value, String> {
        self.last = None; // report the state after every command
        let active = |s: &mut Option<Session>| -> Result<(), String> { s.as_ref().map(|_| ()).ok_or_else(|| "no file open".into()) };
        match op {
            "open" => {
                self.session = None; // close the previous file
                let bytes = bytes.ok_or("no data for the file")?;
                let extension = n.get("path").and_then(Value::as_str).and_then(|p| p.rsplit_once('.')).map(|(_, e)| e.to_owned());
                let inbox = FileInbox::from_bytes(bytes, extension.as_deref())?;
                let info = inbox.info().clone();
                let with_analyse = n.get("analysis").and_then(Value::as_bool).unwrap_or(true);
                let analyse = if with_analyse { Some(Analyse::fresh(info.rate, info.channels).map_err(|e| e.to_string())?) } else { None };
                let buffer = match analyse.as_ref().map(Analyse::names) {
                    Some(n) => json!({"wave": n.wave, "spectrum": n.spectrum, "history": n.history}),
                    None => Value::Null,
                };
                let result = json!({
                    "sampleRate": info.rate, "channels": info.channels, "duration": info.duration,
                    "output": "sound", "buffers": buffer,
                });
                let mut s = Session {
                    inbox: Box::new(inbox),
                    rate: info.rate,
                    channels: info.channels,
                    duration: info.duration,
                    analyse,
                    reserve: VecDeque::new(),
                    planned: VecDeque::new(),
                    position: 0,
                    plays: false,
                    decoder_done: false,
                    end_reported: false,
                };
                s.fill();
                self.session = Some(s);
                Ok(result)
            }
            "play" => {
                active(&mut self.session)?;
                let s = self.session.as_mut().unwrap();
                if s.at_end() {
                    s.jump(0.0)?; // from the beginning again after the end
                }
                s.end_reported = false;
                s.plays = true;
                Ok(Value::Null)
            }
            "pause" => {
                active(&mut self.session)?;
                let s = self.session.as_mut().unwrap();
                s.plays = false;
                s.defer();
                Ok(Value::Null)
            }
            "stop" => {
                active(&mut self.session)?;
                let s = self.session.as_mut().unwrap();
                s.plays = false;
                s.jump(0.0)?;
                Ok(Value::Null)
            }
            "seek" => {
                active(&mut self.session)?;
                let sec = n.get("seconds").and_then(Value::as_f64).ok_or("seconds is missing")?;
                let s = self.session.as_mut().unwrap();
                s.end_reported = false;
                s.jump(sec)?;
                Ok(Value::Null)
            }
            "close" => {
                self.session = None;
                Ok(Value::Null)
            }
            _ => Err(format!("unknown command: {op:?}")),
        }
    }

    /// Sample rate and channels of the opened file.
    pub fn format(&self) -> Option<(u32, usize)> {
        self.session.as_ref().map(|s| (s.rate, s.channels))
    }

    /// Fetch up to `frames` frames for the output (interleaved into `out`).
    /// Only while playing. Result: number of frames.
    pub fn fetch(&mut self, frames: usize, out: &mut Vec<f32>) -> usize {
        out.clear();
        let Some(s) = self.session.as_mut() else { return 0 };
        if !s.plays {
            return 0;
        }
        s.fill();
        let n = (frames * s.channels).min(s.reserve.len());
        out.extend(s.reserve.drain(..n));
        s.planned.extend(out.iter().copied());
        s.fill();
        n / s.channels
    }

    /// `frames` of the scheduled frames can be heard now: on to the analysis.
    pub fn belongs(&mut self, frames: usize) {
        let Some(s) = self.session.as_mut() else { return };
        let n = (frames * s.channels).min(s.planned.len());
        let values: Vec<f32> = s.planned.drain(..n).collect();
        s.position += (n / s.channels) as u64;
        if let Some(a) = s.analyse.as_mut() {
            a.feed(&values);
        }
    }

    /// Messages as with `glacierpane-audio`: `position` (on changes) and once `ended`.
    pub fn status(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        let Some(s) = self.session.as_mut() else { return out };
        if s.plays && s.at_end() {
            s.plays = false;
            if !s.end_reported {
                s.end_reported = true;
                out.push(json!({"event": "ended"}));
            }
        }
        let seconds = s.position as f64 / s.rate as f64;
        let status = ((seconds * 10.0).round() / 10.0, s.plays);
        if self.last != Some(status) {
            self.last = Some(status);
            out.push(json!({"event": "position", "seconds": seconds, "duration": s.duration, "playing": s.plays}));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// WAV in memory: PCM 16 bit, mono, sine.
    fn wav(rate: u32, seconds: f64) -> Vec<u8> {
        let n = (rate as f64 * seconds) as u32;
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + n * 2).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&rate.to_le_bytes());
        b.extend_from_slice(&(rate * 2).to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&(n * 2).to_le_bytes());
        for i in 0..n {
            let v = (0.5 * (std::f64::consts::TAU * 440.0 * i as f64 / rate as f64).sin() * 32767.0) as i16;
            b.extend_from_slice(&v.to_le_bytes());
        }
        b
    }

    #[test]
    fn plays_in_time_to_the_end() {
        unsafe { std::env::set_var("GLACIERPANE_BUFFER_FOLDER", std::env::temp_dir().join(format!("gp-clock-{}", std::process::id()))) };
        let mut d = ClockService::fresh();
        let info = d.command("open", &json!({"path": "sound.wav"}), Some(wav(8000, 1.0))).unwrap();
        assert_eq!(info["sampleRate"], 8000);
        let mut w = Vec::new();
        assert_eq!(d.fetch(100, &mut w), 0, "nothing without play");
        d.command("play", &Value::Null, None).unwrap();
        let mut overall = 0;
        while overall < 8000 {
            let n = d.fetch(1000, &mut w);
            assert!(n > 0);
            overall += n;
            d.belongs(n);
        }
        assert_eq!(d.fetch(1000, &mut w), 0);
        let m = d.status();
        assert!(m.iter().any(|m| m["event"] == "ended"), "{m:?}");
        assert!(m.iter().any(|m| m["event"] == "position" && m["seconds"] == 1.0 && m["playing"] == false));
        // Pause: scheduled values that could not be heard come again.
        d.command("play", &Value::Null, None).unwrap();
        assert_eq!(d.fetch(500, &mut w), 500);
        d.command("pause", &Value::Null, None).unwrap();
        d.command("play", &Value::Null, None).unwrap();
        assert_eq!(d.fetch(800, &mut w), 800);
        assert!((w[0]).abs() < 1e-3, "again from frame 0");
    }

    #[test]
    fn wrong_bytes_give_a_clear_error() {
        let mut d = ClockService::fresh();
        let mut asf = vec![0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C];
        asf.extend([0u8; 100]);
        let e = d.command("open", &json!({}), Some(asf)).unwrap_err();
        assert!(e.contains("WMA"), "{e}");
    }
}
