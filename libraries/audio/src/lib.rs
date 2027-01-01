//! Glacierpane audio as a library: decode audio files (`inbox`), play them (`playback`), write wave, spectrum and
//! history into buffers (`analyse`) and control all of it with commands (`service`; without threads and a sound device
//! of its own, in the clock of the browser's output: `clock`).
//!
//! It is used by the program `glacierpane-audio` (`main.rs`, JSON lines via stdio). This program is started by the app
//! itself (server audio: sound from the app's computer) or by the host (client audio: sound at the user's place,
//! D-030).

pub mod analyse;
pub mod service;
pub mod inbox;
pub mod clock;
pub mod playback;

pub use service::Service;
pub use clock::ClockService;

#[cfg(test)]
mod tests {
    use crate::analyse::Analyse;
    use crate::inbox::{FileInbox, Inbox};
    use glacierpane_buffer::Reader;

    /// Simple WAV file (PCM 16 bit, mono) with a sine.
    fn wav_sinus(path: &std::path::Path, rate: u32, hz: f64, height: f64, seconds: f64) {
        let n = (rate as f64 * seconds) as u32;
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + n * 2).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes()); // PCM
        b.extend_from_slice(&1u16.to_le_bytes()); // Mono
        b.extend_from_slice(&rate.to_le_bytes());
        b.extend_from_slice(&(rate * 2).to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&(n * 2).to_le_bytes());
        for i in 0..n {
            let v = (height * (std::f64::consts::TAU * hz * i as f64 / rate as f64).sin() * 32767.0)
                as i16;
            b.extend_from_slice(&v.to_le_bytes());
        }
        std::fs::write(path, b).unwrap();
    }

    #[test]
    fn sine_gives_a_peak_in_the_spectrum() {
        let folder =
            std::env::temp_dir().join(format!("glacierpane-audio-test-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        // Buffers into a folder of their own so that the test disturbs nothing else.
        unsafe { std::env::set_var("GLACIERPANE_BUFFER_FOLDER", &folder) };
        let file = folder.join("sinus.wav");
        wav_sinus(&file, 48_000, 1000.0, 0.5, 1.0);

        let mut e = FileInbox::open(&file).unwrap();
        let info = e.info().clone();
        assert_eq!((info.rate, info.channels), (48_000, 1));
        assert!((info.duration.unwrap() - 1.0).abs() < 1e-6);

        let mut a = Analyse::fresh(info.rate, info.channels).unwrap();
        let names = a.names();
        let mut frames = 0;
        while let Some((_, values)) = e.read().unwrap() {
            frames += values.len();
            a.feed(&values);
        }
        assert_eq!(frames, 48_000);

        let Reader::Complete(mut sp) = Reader::open(&names.spectrum).unwrap() else {
            panic!()
        };
        assert!(sp.refresh().unwrap());
        let (f, y) = sp
            .data()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|z| (z[0], z[1]))
            .fold((0.0, 0.0), |m, z| if z.1 > m.1 { z } else { m });
        assert!((f - 1000.0).abs() < 48_000.0 / 2048.0, "peak at {f} Hz");
        assert!((y - 0.5).abs() < 0.05, "height {y}");

        let Reader::Ring(w) = Reader::open(&names.wave).unwrap() else {
            panic!()
        };
        let mut z = Vec::new();
        let out = w.last(10, &mut z);
        assert_eq!(out.first + 10, 48_000);
        assert!(
            (z[18] - 0.999979).abs() < 1e-3,
            "x = playing time in s: {}",
            z[18]
        );
        assert!(z.as_chunks::<2>().0.iter().all(|p| p[1].abs() <= 0.51));
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn open_file_and_pipe_sound_the_same() {
        let path = std::env::temp_dir().join(format!("glacierpane-audio-opened-{}.wav", std::process::id()));
        wav_sinus(&path, 8_000, 440.0, 0.5, 0.25);
        let count = |mut e: FileInbox| {
            let mut n = 0;
            while let Some((_, w)) = e.read().unwrap() {
                n += w.len();
            }
            n
        };
        let file = std::fs::File::open(&path).unwrap();
        assert_eq!(count(FileInbox::from_file(file, Some("wav")).unwrap()), 2_000);
        // A source in which jumping is not possible (like cloud files on Android).
        #[cfg(unix)]
        {
            let kind = std::process::Command::new("cat").arg(&path).stdout(std::process::Stdio::piped()).spawn().unwrap();
            let pipe = std::fs::File::from(std::os::fd::OwnedFd::from(kind.stdout.unwrap()));
            assert_eq!(count(FileInbox::from_file(pipe, Some("wav")).unwrap()), 2_000);
        }
        let _ = std::fs::remove_file(&path);
    }

    /// After the end “play” plays from the beginning again – even if the jump to the beginning has not arrived in the
    /// decoder thread yet when the state is queried.
    #[test]
    fn after_the_end_from_the_start_again() {
        let folder = std::env::temp_dir().join(format!("glacierpane-audio-end-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        unsafe { std::env::set_var("GLACIERPANE_BUFFER_FOLDER", &folder) };
        let file = folder.join("short.wav");
        wav_sinus(&file, 8_000, 440.0, 0.5, 0.2);
        let mut d = crate::Service::fresh();
        let path = serde_json::json!({"path": file, "analysis": false});
        d.command("open", &path).unwrap();
        d.command("play", &serde_json::Value::Null).unwrap();
        let end = std::time::Instant::now();
        while !d.status().iter().any(|m| m["event"] == "ended") {
            assert!(end.elapsed().as_secs() < 5, "no end");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        for _ in 0..20 {
            d.command("play", &serde_json::Value::Null).unwrap();
            let status = d.status();
            assert!(!status.iter().any(|m| m["event"] == "ended"), "at the end again right away: {status:?}");
            d.command("pause", &serde_json::Value::Null).unwrap();
            d.command("seek", &serde_json::json!({"seconds": 1.0})).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(30));
            d.status();
        }
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn unknown_file_gives_a_clear_error() {
        let error = FileInbox::open(std::path::Path::new("/gives/es/not.mp3"))
            .err()
            .unwrap();
        assert!(error.contains("not.mp3"), "{error}");
    }
}
