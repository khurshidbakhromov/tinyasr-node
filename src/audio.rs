//! Audio in: WAV files and raw samples at any rate, turned into the engine's 16 kHz mono f32 as they are read.

use std::f64::consts::PI;
use std::io::{self, Read};

use tinyasr::SAMPLE_RATE;

/// Sample rates accepted (Hz).
pub const MIN_RATE: u32 = 4_000;
pub const MAX_RATE: u32 = 384_000;

pub fn check_rate(rate: u32) -> Result<(), String> {
    if (MIN_RATE..=MAX_RATE).contains(&rate) {
        Ok(())
    } else {
        Err(format!("sample rate {rate} Hz is outside {MIN_RATE}-{MAX_RATE}"))
    }
}

/// A sample as the engine takes it: NaN and infinities, which would spread through the models, become silence.
pub fn clean(x: f32) -> f32 {
    if x.is_finite() { x } else { 0.0 }
}

pub fn from_i16(x: i16) -> f32 {
    x as f32 / 32768.0
}

fn gcd(a: u32, b: u32) -> u32 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// Windowed-sinc resampler to 16 kHz (Hann window, 16 zero crossings a side) for audio that arrives in pieces: the
/// output does not depend on how the input was cut, and is not delayed (word times stay right).
pub struct Resampler {
    up: u64,
    down: u64,
    phases: usize,
    half: usize,
    table: Vec<f32>, // [phase][tap]
    buf: Vec<f32>,   // input from sample `base` on
    base: u64,
    next: u64, // the next output sample
}

impl Resampler {
    pub fn new(from: u32) -> Resampler {
        let g = gcd(from, SAMPLE_RATE);
        let (up, down) = (SAMPLE_RATE / g, from / g);
        let cutoff = (SAMPLE_RATE as f64 / from as f64).min(1.0); // of the input's Nyquist frequency
        let half = (16.0 / cutoff).ceil() as usize;
        let phases = if up == down { 0 } else { (up as usize).min(4096) };
        let mut table = Vec::with_capacity(phases * 2 * half);
        for ph in 0..phases {
            let frac = ph as f64 / phases as f64;
            let row: Vec<f64> = (0..2 * half)
                .map(|j| {
                    let dist = j as f64 - half as f64 + 1.0 - frac;
                    let x = PI * dist * cutoff;
                    let sinc = if x.abs() < 1e-9 { 1.0 } else { x.sin() / x };
                    sinc * (0.5 + 0.5 * (PI * dist / half as f64).cos()).max(0.0)
                })
                .collect();
            let norm: f64 = row.iter().sum();
            table.extend(row.iter().map(|w| (w / norm) as f32));
        }
        Resampler { up: up as u64, down: down as u64, phases, half, table, buf: Vec::new(), base: 0, next: 0 }
    }

    /// Adds input; returns the output it completes.
    pub fn push(&mut self, x: Vec<f32>) -> Vec<f32> {
        if self.phases == 0 {
            return x;
        }
        self.buf.extend_from_slice(&x);
        let end = self.base + self.buf.len() as u64;
        self.run(|r| r.next * r.down / r.up + (r.half as u64) < end)
    }

    /// The rest of the output once the input has ended.
    pub fn finish(&mut self) -> Vec<f32> {
        if self.phases == 0 {
            return Vec::new();
        }
        let total = (self.base + self.buf.len() as u64) * self.up / self.down;
        self.run(|r| r.next < total)
    }

    fn run(&mut self, ready: impl Fn(&Self) -> bool) -> Vec<f32> {
        let mut out = Vec::new();
        while ready(self) {
            let pos = self.next * self.down;
            let phase = (pos % self.up) as usize * self.phases / self.up as usize;
            let row = &self.table[phase * 2 * self.half..(phase + 1) * 2 * self.half];
            // the input sample of the first tap; before the start and after the end the signal is silent
            let first = (pos / self.up) as i64 - self.half as i64 + 1 - self.base as i64;
            let skip = (-first).max(0) as usize;
            let at = first.max(0) as usize;
            let input = self.buf.get(at..).unwrap_or(&[]);
            out.push(row[skip.min(row.len())..].iter().zip(input).map(|(w, x)| w * x).sum());
            self.next += 1;
        }
        let keep = (self.next * self.down / self.up).saturating_sub(self.half as u64);
        let drop = (keep.saturating_sub(self.base) as usize).min(self.buf.len());
        self.buf.drain(..drop);
        self.base += drop as u64;
        out
    }
}

#[derive(Clone, Copy)]
enum Format {
    Int(usize), // bytes per sample
    F32,
    F64,
}

/// A WAV file (also RF64, and files streamed by a program that could not write the length) read in blocks, its
/// channels averaged to one.
pub struct Wav<R> {
    r: R,
    pub rate: u32,
    channels: usize,
    format: Format,
    left: u64, // bytes of audio not read yet
}

const HINT: &str = "convert it with: ffmpeg -i input -ar 16000 -ac 1 output.wav";

fn read_text(e: io::Error) -> String {
    match e.kind() {
        io::ErrorKind::UnexpectedEof => format!("not a complete WAV file; {HINT}"),
        _ => format!("cannot read the audio: {e}"),
    }
}

impl<R: Read> Wav<R> {
    pub fn open(mut r: R) -> Result<Wav<R>, String> {
        let mut head = [0u8; 12];
        r.read_exact(&mut head).map_err(read_text)?;
        if !matches!(&head[..4], b"RIFF" | b"RF64" | b"BW64") || &head[8..] != b"WAVE" {
            return Err(format!("not a WAV file; {HINT}"));
        }
        let mut fmt: Option<(Format, usize, u32)> = None;
        loop {
            let mut h = [0u8; 8];
            r.read_exact(&mut h).map_err(read_text)?;
            let size = u32::from_le_bytes([h[4], h[5], h[6], h[7]]);
            match &h[..4] {
                b"fmt " => {
                    let mut b = Vec::new();
                    r.by_ref().take(padded(size)).read_to_end(&mut b).map_err(read_text)?;
                    fmt = Some(parse_fmt(&b)?);
                }
                b"data" => {
                    let (format, channels, rate) = fmt.ok_or_else(|| format!("WAV file without a format; {HINT}"))?;
                    // length unknown (RF64, or written to a pipe): up to the end of the file
                    let left = if matches!(size, 0 | u32::MAX) { u64::MAX } else { size as u64 };
                    return Ok(Wav { r, rate, channels, format, left });
                }
                _ => {
                    let n = io::copy(&mut r.by_ref().take(padded(size)), &mut io::sink()).map_err(read_text)?;
                    if n < size as u64 {
                        return Err(format!("WAV file without audio; {HINT}"));
                    }
                }
            }
        }
    }

    /// Up to `frames` samples (all channels averaged to one); empty at the end.
    pub fn read(&mut self, frames: usize) -> Result<Vec<f32>, String> {
        let size = match self.format {
            Format::Int(n) => n,
            Format::F32 => 4,
            Format::F64 => 8,
        };
        let frame = size * self.channels;
        let want = ((frames * frame) as u64).min(self.left);
        let mut b = Vec::new();
        self.r.by_ref().take(want).read_to_end(&mut b).map_err(read_text)?;
        self.left -= b.len() as u64;
        let scale = 1.0 / self.channels as f32;
        let sample = |s: &[u8]| match (self.format, s) {
            (Format::Int(1), &[a]) => (a as f32 - 128.0) / 128.0, // 8 bits: unsigned
            (Format::Int(2), &[a, b]) => from_i16(i16::from_le_bytes([a, b])),
            (Format::Int(3), &[a, b, c]) => i32::from_le_bytes([0, a, b, c]) as f32 / 2147483648.0,
            (Format::Int(4), &[a, b, c, d]) => i32::from_le_bytes([a, b, c, d]) as f32 / 2147483648.0,
            (Format::F32, &[a, b, c, d]) => clean(f32::from_le_bytes([a, b, c, d])),
            (Format::F64, &[a, b, c, d, e, f, g, h]) => clean(f64::from_le_bytes([a, b, c, d, e, f, g, h]) as f32),
            _ => 0.0,
        };
        Ok(b.chunks_exact(frame).map(|f| f.chunks_exact(size).map(sample).sum::<f32>() * scale).collect())
    }
}

/// Chunks are padded to an even length.
fn padded(size: u32) -> u64 {
    size as u64 + (size & 1) as u64
}

fn parse_fmt(b: &[u8]) -> Result<(Format, usize, u32), String> {
    let u16_at = |i: usize| b.get(i..i + 2).map(|s| u16::from_le_bytes([s[0], s[1]]));
    let u32_at = |i: usize| b.get(i..i + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]));
    let (Some(mut tag), Some(channels), Some(rate), Some(bits)) = (u16_at(0), u16_at(2), u32_at(4), u16_at(14)) else {
        return Err(format!("WAV file with a broken format; {HINT}"));
    };
    if tag == 0xFFFE {
        tag = u16_at(24).unwrap_or(0); // WAVE_FORMAT_EXTENSIBLE: the real one
    }
    let format = match (tag, bits) {
        (1, 8 | 16 | 24 | 32) => Format::Int(bits as usize / 8),
        (3, 32) => Format::F32,
        (3, 64) => Format::F64,
        _ => return Err(format!("WAV encoding not supported (format {tag}, {bits} bits); {HINT}")),
    };
    if channels == 0 {
        return Err(format!("WAV file without channels; {HINT}"));
    }
    check_rate(rate)?;
    Ok((format, channels as usize, rate))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: u32, hz: f64, n: usize) -> Vec<f32> {
        (0..n).map(|i| (2.0 * PI * hz * i as f64 / rate as f64).sin() as f32).collect()
    }

    #[test]
    fn resampled_tone_stays_in_time() {
        for rate in [8_000, 11_025, 22_050, 44_100, 48_000, 96_000] {
            let mut r = Resampler::new(rate);
            let mut y = r.push(tone(rate, 1000.0, rate as usize));
            y.extend(r.finish());
            assert_eq!(y.len(), 16_000, "{rate}");
            let want = tone(16_000, 1000.0, 16_000);
            // away from the edges, where the filter sees the silence around the signal
            let off = (200..15_800).map(|i| (y[i] - want[i]).abs()).fold(0.0, f32::max);
            assert!(off < 0.01, "{rate}: off by {off}");
        }
    }

    #[test]
    fn resampling_removes_what_16_khz_cannot_hold() {
        let mut r = Resampler::new(48_000);
        let y = r.push(tone(48_000, 12_000.0, 48_000));
        assert!(y[200..15_000].iter().all(|v| v.abs() < 0.01));
    }

    #[test]
    fn resampling_does_not_depend_on_the_pieces() {
        let x = tone(44_100, 440.0, 20_000);
        let run = |n: usize| {
            let mut r = Resampler::new(44_100);
            let mut y: Vec<f32> = x.chunks(n).flat_map(|c| r.push(c.to_vec())).collect();
            y.extend(r.finish());
            y
        };
        let whole = run(x.len());
        for n in [1, 7, 441, 4096] {
            assert_eq!(run(n), whole, "{n}");
        }
    }
}
