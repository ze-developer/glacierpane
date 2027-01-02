//! Input: where the samples come from.
//!
//! An input delivers blocks of samples (f32, channels interleaved) and can jump to a time. Today there is one:
//! [`FileInbox`] with the decoders from `symphonia` (mp3, flac, wav, ogg/vorbis, aac/m4a, alac). Further inputs
//! (decoders of the operating system, ffmpeg, a microphone …) implement the same interface.

use std::fs::File;
use std::path::Path;

use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::Time;

/// Properties of an input.
#[derive(Clone, Debug)]
pub struct Info {
    pub rate: u32,
    pub channels: usize,
    /// Length in seconds, if known.
    pub duration: Option<f64>,
}

/// Source of samples.
pub trait Inbox: Send {
    fn info(&self) -> &Info;
    /// Next block (interleaved, `info().channels` values per frame) with the number of its first frame. `None` = end.
    fn read(&mut self) -> Result<Option<(u64, Vec<f32>)>, String>;
    /// Jump to a time; returns the frame at which it continues.
    fn jump(&mut self, seconds: f64) -> Result<u64, String>;
}

/// Audio file, decoded with `symphonia`.
pub struct FileInbox {
    info: Info,
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track: u32,
    /// Next frame (counted from the start of the file).
    frame: u64,
    time_base: Option<symphonia::core::units::TimeBase>,
}

/// Recognize formats it cannot decode at the start of the file – so that the message says what it is instead of just
/// “not recognized”.
pub fn kind(path: &Path) -> Option<&'static str> {
    use std::io::Read;
    let mut header = [0u8; 64];
    let n = File::open(path).and_then(|mut f| f.read(&mut header)).ok()?;
    unsupported(&header[..n])
}

pub fn unsupported(header: &[u8]) -> Option<&'static str> {
    const ASF: [u8; 16] = [0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C];
    if header.starts_with(&ASF) {
        return Some("WMA (Windows Media)");
    }
    if header.starts_with(b"OggS") && header.windows(8).any(|w| w == b"OpusHead") {
        return Some("Opus");
    }
    if header.starts_with(b"MAC ") {
        return Some("Monkey's Audio (APE)");
    }
    if header.starts_with(b"wvpk") {
        return Some("WavPack");
    }
    None
}

impl FileInbox {
    pub fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("File not found: {}", path.display()),
            std::io::ErrorKind::PermissionDenied => {
                format!("No permission to read: {}", path.display())
            }
            _ => format!("{}: {e}", path.display()),
        })?;
        let mss = MediaSourceStream::new(Box::new(file), Default::default());
        Self::from_source(mss, path.extension().and_then(|e| e.to_str()), || kind(path))
    }

    /// From an already opened file (Android: the host gets no paths from the system but opened files). It is read piece
    /// by piece while playing; only if jumping is not possible in the source (cloud storage) is it loaded into memory
    /// completely.
    pub fn from_file(mut file: File, extension: Option<&str>) -> Result<Self, String> {
        use std::io::{Read, Seek, SeekFrom};
        let mut header = Vec::new();
        (&mut file).take(64).read_to_end(&mut header).map_err(|e| e.to_string())?;
        if file.seek(SeekFrom::Start(0)).is_err() {
            let mut bytes = header;
            file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            return Self::from_bytes(bytes, extension);
        }
        let mss = MediaSourceStream::new(Box::new(file), Default::default());
        Self::from_source(mss, extension, || unsupported(&header))
    }

    /// From bytes in memory (data block of the app, D-030/D-031; the only way in the browser).
    pub fn from_bytes(bytes: Vec<u8>, extension: Option<&str>) -> Result<Self, String> {
        let header = bytes[..bytes.len().min(64)].to_vec();
        let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes)), Default::default());
        Self::from_source(mss, extension, || unsupported(&header))
    }

    fn from_source(mss: MediaSourceStream<'static>, extension: Option<&str>, kind: impl Fn() -> Option<&'static str>) -> Result<Self, String> {
        let mut hint = Hint::new();
        if let Some(extension) = extension {
            hint.with_extension(extension);
        }
        let format = symphonia::default::get_probe()
            .probe(
                &hint,
                mss,
                FormatOptions::default(),
                MetadataOptions::default(),
            )
            .map_err(|e| match kind() {
                Some(a) => format!("glacierpane-audio cannot play {a}"),
                None => format!("Format not recognized: {e}"),
            })?;
        let track = format
            .default_track(TrackType::Audio)
            .ok_or("no audio track found")?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or("no details of the audio track")?
            .clone();
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&params, &AudioDecoderOptions::default())
            .map_err(|e| format!("no decoder for this format: {e}"))?;
        let rate = params.sample_rate.ok_or("sample rate unknown")?;
        let channels = params
            .channels
            .as_ref()
            .map(|c| c.count())
            .unwrap_or(2)
            .max(1);
        let duration = track.num_frames.map(|n| n as f64 / rate as f64);
        let time_base = track.time_base;
        let track = track.id;
        Ok(FileInbox {
            info: Info {
                rate,
                channels,
                duration,
            },
            format,
            decoder,
            track,
            frame: 0,
            time_base,
        })
    }
}

impl Inbox for FileInbox {
    fn info(&self) -> &Info {
        &self.info
    }

    fn read(&mut self) -> Result<Option<(u64, Vec<f32>)>, String> {
        loop {
            let package = match self.format.next_packet() {
                Ok(Some(p)) => p,
                Ok(None) => return Ok(None),
                Err(SymError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                    return Ok(None);
                }
                Err(e) => return Err(format!("Read error: {e}")),
            };
            if package.track_id != self.track {
                continue;
            }
            match self.decoder.decode(&package) {
                Ok(buffer) => {
                    let channels = buffer.spec().channels().count().max(1);
                    let mut values = vec![0f32; buffer.samples_interleaved()];
                    buffer.copy_to_slice_interleaved(&mut values);
                    // The number of channels can (rarely) change: bring it to the announced one.
                    let values = if channels == self.info.channels {
                        values
                    } else {
                        adapt_channels(&values, channels, self.info.channels)
                    };
                    let start = self.frame;
                    self.frame += (values.len() / self.info.channels) as u64;
                    return Ok(Some((start, values)));
                }
                // Skip a broken packet, as players do.
                Err(SymError::DecodeError(_)) => continue,
                Err(e) => return Err(format!("Decoding error: {e}")),
            }
        }
    }

    fn jump(&mut self, seconds: f64) -> Result<u64, String> {
        let time = Time::try_from_secs_f64(seconds.max(0.0)).ok_or("invalid time")?;
        let target = self
            .format
            .seek(
                SeekMode::Accurate,
                SeekTo::Time {
                    time: time,
                    track_id: Some(self.track),
                },
            )
            .map_err(|e| format!("Jumping is not possible: {e}"))?;
        self.decoder.reset();
        // Convert time stamps into frames (time base usually 1/sample rate).
        let ts = target.actual_ts.get().max(0) as u64;
        self.frame = match self.time_base {
            Some(tb) => (ts as f64 * tb.numer.get() as f64 / tb.denom.get() as f64
                * self.info.rate as f64)
                .round() as u64,
            None => ts,
        };
        Ok(self.frame)
    }
}

fn adapt_channels(values: &[f32], from: usize, after: usize) -> Vec<f32> {
    let frames = values.len() / from;
    let mut out = Vec::with_capacity(frames * after);
    for f in values.chunks_exact(from) {
        let center = f.iter().sum::<f32>() / from as f32;
        // Take over existing channels, fill missing ones with the average.
        out.extend(f.iter().copied().chain(std::iter::repeat(center)).take(after));
    }
    out
}

#[cfg(test)]
mod tests_kind {
    use super::unsupported;

    #[test]
    fn unknown_formats_are_named() {
        let mut ogg = b"OggS".to_vec();
        ogg.extend([0u8; 24]);
        ogg.extend(b"OpusHead");
        assert_eq!(unsupported(&ogg), Some("Opus"));
        assert_eq!(unsupported(&[0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62, 0xCE, 0x6C, 1]), Some("WMA (Windows Media)"));
        assert_eq!(unsupported(b"ID3\x03\x00"), None);
    }
}
