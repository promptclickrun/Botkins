//! WAV files: reading any common one, writing 16-bit mono ones, and telling whether a recording can
//! hold speech.
//!
//! Local speech to text takes 16 kHz mono 16-bit PCM only, so any other WAV is converted first.
//! Follows link/wav.mjs, and `wavFromPcm` and `wavHasSpeech` of link/voice.mjs.

use bk_base::{Error, Result, js, refuse};

/// The sample rate local speech to text reads.
pub const STT_RATE: u32 = 16_000;

/// What a `DataView` says when a read goes past the end.
const OUT_OF_BOUNDS: &str = "Offset is outside the bounds of the DataView";

fn tag(bytes: &[u8], at: usize) -> [u8; 4] {
    let mut out = [0u8; 4];
    for (offset, byte) in out.iter_mut().enumerate() {
        *byte = bytes.get(at + offset).copied().unwrap_or(0);
    }
    out
}

fn u16_at(bytes: &[u8], at: usize) -> Result<u16> {
    bytes.get(at..at + 2).map(|slice| u16::from_le_bytes([slice[0], slice[1]])).ok_or_else(|| Error::new(OUT_OF_BOUNDS))
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    bytes.get(at..at + 4).map(|slice| u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]])).ok_or_else(|| Error::new(OUT_OF_BOUNDS))
}

/// Mono samples and their rate.
#[derive(Clone, Debug, PartialEq)]
pub struct Decoded {
    pub samples: Vec<f32>,
    pub rate: u32,
}

/// Reads a PCM (format 1, 8/16/24/32-bit) or float (format 3, 32-bit) WAV into mono float samples.
pub fn decode_wav(bytes: &[u8]) -> Result<Decoded> {
    if bytes.len() < 12 || &tag(bytes, 0) != b"RIFF" || &tag(bytes, 8) != b"WAVE" {
        refuse!("Not a WAV file.");
    }
    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    let mut data: Option<(usize, usize)> = None;
    let mut at = 12usize;
    while at + 8 <= bytes.len() {
        let id = tag(bytes, at);
        let size = u32_at(bytes, at + 4)? as usize;
        let body = at + 8;
        if &id == b"fmt " && size >= 16 {
            let mut format = u16_at(bytes, body)?;
            if format == 0xfffe && size >= 40 {
                format = u16_at(bytes, body + 24)?;
            }
            fmt = Some((format, u16_at(bytes, body + 2)?, u32_at(bytes, body + 4)?, u16_at(bytes, body + 14)?));
        } else if &id == b"data" {
            data = Some((body, size.min(bytes.len() - body)));
        }
        at = body + size + (size & 1);
    }
    let (Some((format, channels, rate, bits)), Some((start, length))) = (fmt, data) else { refuse!("The WAV file has no audio.") };
    let width = usize::from(bits) / 8;
    let known = (format == 1 && matches!(bits, 8 | 16 | 24 | 32)) || (format == 3 && bits == 32);
    if !known || !(1..=8).contains(&channels) || !(4000..=384_000).contains(&rate) {
        refuse!("That WAV format isn't supported.");
    }
    let channels = usize::from(channels);
    let frames = length / (width * channels);
    let mut samples = Vec::with_capacity(frames);
    for frame in 0..frames {
        let mut sum = 0f64;
        for channel in 0..channels {
            let at = start + (frame * channels + channel) * width;
            let raw = &bytes[at..at + width];
            sum += match (format, bits) {
                (3, _) => f64::from(f32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]])),
                (_, 8) => (f64::from(raw[0]) - 128.0) / 128.0,
                (_, 16) => f64::from(i16::from_le_bytes([raw[0], raw[1]])) / 32768.0,
                (_, 24) => f64::from(i32::from_le_bytes([0, raw[0], raw[1], raw[2]]) >> 8) / 8_388_608.0,
                _ => f64::from(i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]])) / 2_147_483_648.0,
            };
        }
        samples.push((sum / channels as f64) as f32);
    }
    Ok(Decoded { samples, rate })
}

/// Linear resampling: enough for speech going to a recognizer.
pub fn resample(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to {
        return samples.to_vec();
    }
    let length = (samples.len() as f64 * f64::from(to) / f64::from(from)).floor().max(0.0) as usize;
    let step = f64::from(from) / f64::from(to);
    let mut out = Vec::with_capacity(length);
    for index in 0..length {
        let pos = index as f64 * step;
        let left = pos.floor() as usize;
        let right = (left + 1).min(samples.len().saturating_sub(1));
        let t = pos - left as f64;
        let at = |place: usize| samples.get(place).map_or(f64::NAN, |value| f64::from(*value));
        out.push((at(left) * (1.0 - t) + at(right) * t) as f32);
    }
    out
}

/// Mono float samples to a 16-bit PCM WAV file.
pub fn encode_wav(samples: &[f32], rate: u32) -> Vec<u8> {
    let data = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data);
    header(&mut out, data, rate);
    for sample in samples {
        let value = f64::from(*sample);
        let value = if value.is_finite() { value.clamp(-1.0, 1.0) } else { 0.0 };
        let scaled = if value < 0.0 { js::round(value * 32768.0) } else { js::round(value * 32767.0) };
        out.extend_from_slice(&(scaled as i16).to_le_bytes());
    }
    out
}

fn header(out: &mut Vec<u8>, data: usize, rate: u32) {
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data as u32).to_le_bytes());
}

/// Raw 16-bit little-endian mono samples as a WAV file (`wavFromPcm`).
pub fn wav_from_pcm(pcm: &[u8], rate: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + pcm.len());
    header(&mut out, pcm.len(), rate);
    out.extend_from_slice(pcm);
    out
}

/// Interleaved 16-bit little-endian PCM (as a phone's audio stream gives it) to mono float samples.
pub fn pcm16_to_mono(bytes: &[u8], channels: usize) -> Vec<f32> {
    let channels = channels.max(1);
    let frames = bytes.len() / (2 * channels);
    (0..frames)
        .map(|frame| {
            let sum: f64 = (0..channels)
                .map(|channel| {
                    let at = (frame * channels + channel) * 2;
                    f64::from(i16::from_le_bytes([bytes[at], bytes[at + 1]])) / 32768.0
                })
                .sum();
            (sum / channels as f64) as f32
        })
        .collect()
}

/// Any supported WAV to 16 kHz mono 16-bit PCM WAV.
pub fn normalize_wav(bytes: &[u8]) -> Result<Vec<u8>> {
    let Decoded { samples, rate } = decode_wav(bytes)?;
    Ok(encode_wav(&resample(&samples, rate, STT_RATE), STT_RATE))
}

/// Whether a WAV is already 16 kHz mono 16-bit PCM.
pub fn is_stt_wav(bytes: &[u8]) -> bool {
    let check = || -> Result<bool> {
        Ok(&tag(bytes, 0) == b"RIFF"
            && &tag(bytes, 12) == b"fmt "
            && u16_at(bytes, 20)? == 1
            && u16_at(bytes, 22)? == 1
            && u32_at(bytes, 24)? == STT_RATE
            && u16_at(bytes, 34)? == 16)
    };
    check().unwrap_or(false)
}

/// A recording shorter than this (ms) is a tap, not speech.
const MIN_CLIP_MS: f64 = 250.0;
/// A recording whose loudest 20 ms stay under this level (RMS, 0 to 1 of full scale; about -40 dBFS)
/// has no speech in it.
const SPEECH_RMS: f64 = 0.01;

/// Whether a 16-bit PCM WAV recording can hold speech: false when it is shorter than a tap or never
/// gets louder than a quiet room. Speech models answer silence with an invented word, so such a
/// clip is not sent to one. A recording this can't read (another format or encoding) is true: the
/// provider judges it.
pub fn wav_has_speech(wav: &[u8]) -> bool {
    if wav.len() < 44 || &tag(wav, 0) != b"RIFF" || &tag(wav, 8) != b"WAVE" {
        return true;
    }
    let (mut rate, mut channels) = (0u32, 0u32);
    let mut at = 12usize;
    while at + 8 <= wav.len() {
        let id = tag(wav, at);
        let Ok(size) = u32_at(wav, at + 4) else { return true };
        let body = at + 8;
        if &id == b"fmt " {
            if size < 16 || body + 16 > wav.len() {
                return true;
            }
            let (Ok(format), Ok(count), Ok(hz), Ok(bits)) = (u16_at(wav, body), u16_at(wav, body + 2), u32_at(wav, body + 4), u16_at(wav, body + 14)) else {
                return true;
            };
            (channels, rate) = (u32::from(count), hz);
            if format != 1 || bits != 16 || channels == 0 || rate == 0 {
                return true;
            }
        } else if &id == b"data" {
            if rate == 0 {
                return true;
            }
            let size = size as usize;
            // A file still being written, or streamed, says 0 or too much: the data is what is there.
            let end = if size != 0 && body + size <= wav.len() { body + size } else { wav.len() };
            let samples = (end - body) / 2;
            if samples as f64 / f64::from(channels) / f64::from(rate) * 1000.0 < MIN_CLIP_MS {
                return false;
            }
            let window = (js::round(f64::from(rate) * 0.02).max(1.0) as usize) * channels as usize;
            let mut from = 0;
            while from < samples {
                let to = samples.min(from + window);
                let sum: f64 = (from..to)
                    .map(|index| {
                        let place = body + index * 2;
                        let value = f64::from(i16::from_le_bytes([wav[place], wav[place + 1]])) / 32768.0;
                        value * value
                    })
                    .sum();
                if (sum / (to - from) as f64).sqrt() >= SPEECH_RMS {
                    return true;
                }
                from += window;
            }
            return false;
        }
        at = body + size as usize + (size as usize & 1);
    }
    true
}

/// What an audio file starts with: "wav", "mp3" or nothing known (`sniff`).
pub fn sniff(audio: &[u8]) -> Option<&'static str> {
    if audio.len() > 12 && audio.starts_with(b"RIFF") {
        return Some("wav");
    }
    if audio.len() > 3 && audio.starts_with(b"ID3") {
        return Some("mp3");
    }
    if audio.len() > 2 && audio[0] == 0xff && audio[1] & 0xe0 == 0xe0 {
        return Some("mp3");
    }
    None
}
