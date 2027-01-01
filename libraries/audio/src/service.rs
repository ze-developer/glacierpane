//! The service: run commands and report the state – regardless of how the commands arrive. The program
//! `glacierpane-audio` (`main.rs`) reads them as JSON lines from stdin; a host can connect the same service
//! differently. Commands and messages: `PROTOCOL.md`.

use std::sync::atomic::Ordering;

use serde_json::{Value, json};

use crate::inbox::{FileInbox, Inbox};
use crate::playback::Playback;

/// Opens the file for a path if the file system does not simply do that (Android).
pub type Opener = Box<dyn Fn(&str) -> Result<std::fs::File, String> + Send>;

struct Session {
    playback: Playback,
    duration: Option<f64>,
    end_reported: bool,
}

/// A playback with at most one opened file.
#[derive(Default)]
pub struct Service {
    session: Option<Session>,
    last: Option<(f64, bool)>,
    opener: Option<Opener>,
}

impl Service {
    pub fn fresh() -> Self {
        Self::default()
    }

    pub fn with_opener(opener: Opener) -> Self {
        Service { opener: Some(opener), ..Self::default() }
    }

    /// Run a command (`op` and fields as in `PROTOCOL.md`). Result or error text.
    pub fn command(&mut self, op: &str, message: &Value) -> Result<Value, String> {
        self.last = None; // report the state after every command
        execute(op, message, &mut self.session, self.opener.as_ref())
    }

    /// Messages since the last call: `position` (on changes, compared rounded to 0.1 s) and once `ended`. Call it about
    /// 10 times per second.
    pub fn status(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        let Some(s) = self.session.as_mut() else { return out };
        let g = &s.playback.shared;
        let mut plays = g.plays.load(Ordering::Relaxed);
        if plays && g.at_end() {
            g.plays.store(false, Ordering::Relaxed);
            plays = false;
            if !s.end_reported {
                s.end_reported = true;
                out.push(json!({"event": "ended"}));
            }
        }
        let status = ((g.seconds() * 10.0).round() / 10.0, plays);
        if self.last != Some(status) {
            self.last = Some(status);
            out.push(json!({"event": "position", "seconds": g.seconds(), "duration": s.duration, "playing": plays}));
        }
        out
    }
}

fn execute(op: &str, n: &Value, session: &mut Option<Session>, opener: Option<&Opener>) -> Result<Value, String> {
    let active = |s: &Option<Session>| -> Result<(), String> {
        if s.is_some() {
            Ok(())
        } else {
            Err("no file open".into())
        }
    };
    match op {
        "open" => {
            // File: `path`; data block of the app (bytes from its memory, D-032): `blob`.
            let file_path = match (n.get("path").and_then(Value::as_str), n.get("blob").and_then(Value::as_str)) {
                (Some(p), _) => std::path::PathBuf::from(p),
                (None, Some(b)) => glacierpane_buffer::data_block_path(b).map_err(|e| e.to_string())?,
                (None, None) => return Err("path or blob is missing".into()),
            };
            *session = None; // close the previous file
            let with_analyse = n.get("analysis").and_then(Value::as_bool).unwrap_or(true);
            let opened = match opener {
                Some(open) => open(&file_path.to_string_lossy())
                    .and_then(|file| FileInbox::from_file(file, file_path.extension().and_then(|e| e.to_str()))),
                None => FileInbox::open(&file_path),
            };
            let inbox = opened.map_err(|e| {
                if n.get("blob").is_some() { e.replace(&file_path.display().to_string(), "Data block") } else { e }
            })?;
            let info = inbox.info().clone();
            let playback =
                Playback::start(Box::new(inbox) as Box<dyn Inbox>, with_analyse)?;
            let buffer = match &playback.names {
                Some(n) => json!({"wave": n.wave, "spectrum": n.spectrum, "history": n.history}),
                None => Value::Null,
            };
            let result = json!({
                "sampleRate": info.rate,
                "channels": info.channels,
                "duration": info.duration,
                "output": playback.output,
                "buffers": buffer,
            });
            *session = Some(Session {
                playback,
                duration: info.duration,
                end_reported: false,
            });
            Ok(result)
        }
        "play" => {
            active(session)?;
            let s = session.as_mut().unwrap();
            if s.playback.shared.at_end() {
                s.playback.jump(0.0); // from the beginning again after the end
            }
            s.end_reported = false;
            s.playback.shared.plays.store(true, Ordering::Relaxed);
            Ok(Value::Null)
        }
        "pause" => {
            active(session)?;
            session
                .as_ref()
                .unwrap()
                .playback
                .shared
                .plays
                .store(false, Ordering::Relaxed);
            Ok(Value::Null)
        }
        "stop" => {
            active(session)?;
            let s = session.as_ref().unwrap();
            s.playback.shared.plays.store(false, Ordering::Relaxed);
            s.playback.jump(0.0);
            Ok(Value::Null)
        }
        "seek" => {
            active(session)?;
            let sec = n
                .get("seconds")
                .and_then(Value::as_f64)
                .ok_or("seconds is missing")?;
            session.as_mut().unwrap().end_reported = false;
            session.as_ref().unwrap().playback.jump(sec);
            Ok(Value::Null)
        }
        "close" => {
            *session = None;
            Ok(Value::Null)
        }
        _ => Err(format!("unknown command: {op:?}")),
    }
}
