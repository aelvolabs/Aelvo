use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::SampleFormat;
use serde::Serialize;
use std::f64::consts::PI;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub name: String,
    pub is_input: bool,
    pub is_output: bool,
    pub is_default_input: bool,
    pub is_default_output: bool,
    pub sample_rate_min: Option<u32>,
    pub sample_rate_max: Option<u32>,
    pub channels: Option<u16>,
    pub sample_format: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceList {
    pub host: String,
    pub inputs: Vec<AudioDeviceInfo>,
    pub outputs: Vec<AudioDeviceInfo>,
}

pub fn enumerate_devices() -> Result<AudioDeviceList, String> {
    let host = cpal::default_host();
    let host_name = format!("{:?}", host.id());
    let default_in = host.default_input_device().and_then(|d| d.name().ok());
    let default_out = host.default_output_device().and_then(|d| d.name().ok());

    let mut inputs = Vec::new();
    if let Ok(devs) = host.input_devices() {
        for d in devs {
            let name = d.name().unwrap_or_else(|_| "unknown-input".to_string());
            let is_default_input = default_in.as_deref() == Some(name.as_str());
            let (min_r, max_r, ch, fmt) = d
                .default_input_config()
                .map(|c| {
                    (
                        Some(c.sample_rate().0),
                        Some(c.sample_rate().0),
                        Some(c.channels()),
                        Some(format!("{:?}", c.sample_format())),
                    )
                })
                .unwrap_or((None, None, None, None));
            inputs.push(AudioDeviceInfo {
                name,
                is_input: true,
                is_output: false,
                is_default_input,
                is_default_output: false,
                sample_rate_min: min_r,
                sample_rate_max: max_r,
                channels: ch,
                sample_format: fmt,
            });
        }
    }

    let mut outputs = Vec::new();
    if let Ok(devs) = host.output_devices() {
        for d in devs {
            let name = d.name().unwrap_or_else(|_| "unknown-output".to_string());
            let is_default_output = default_out.as_deref() == Some(name.as_str());
            let (min_r, max_r, ch, fmt) = d
                .default_output_config()
                .map(|c| {
                    (
                        Some(c.sample_rate().0),
                        Some(c.sample_rate().0),
                        Some(c.channels()),
                        Some(format!("{:?}", c.sample_format())),
                    )
                })
                .unwrap_or((None, None, None, None));
            outputs.push(AudioDeviceInfo {
                name,
                is_input: false,
                is_output: true,
                is_default_input: false,
                is_default_output,
                sample_rate_min: min_r,
                sample_rate_max: max_r,
                channels: ch,
                sample_format: fmt,
            });
        }
    }

    Ok(AudioDeviceList {
        host: host_name,
        inputs,
        outputs,
    })
}

/// Preallocated fixed-capacity circular ring buffer (zero heap allocation on push/pop).
pub struct BoundedSampleRing {
    buf: Vec<i16>,
    capacity: usize,
    head: usize,
    len: usize,
    pub overruns: u64,
    pub underruns: u64,
    pub dropped_samples: u64,
}

impl BoundedSampleRing {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            buf: vec![0; cap],
            capacity: cap,
            head: 0,
            len: 0,
            overruns: 0,
            underruns: 0,
            dropped_samples: 0,
        }
    }

    pub fn push_slice(&mut self, samples: &[i16]) {
        if samples.is_empty() {
            return;
        }
        if samples.len() >= self.capacity {
            self.overruns += 1;
            self.dropped_samples += (self.len + samples.len() - self.capacity) as u64;
            let start = samples.len() - self.capacity;
            self.buf.copy_from_slice(&samples[start..]);
            self.head = 0;
            self.len = self.capacity;
            return;
        }
        let needed = (self.len + samples.len()).saturating_sub(self.capacity);
        if needed > 0 {
            self.overruns += 1;
            self.dropped_samples += needed as u64;
            self.head = (self.head + needed) % self.capacity;
            self.len -= needed;
        }
        let write_start = (self.head + self.len) % self.capacity;
        let first_part = (self.capacity - write_start).min(samples.len());
        self.buf[write_start..write_start + first_part].copy_from_slice(&samples[..first_part]);
        if first_part < samples.len() {
            let rem = samples.len() - first_part;
            self.buf[..rem].copy_from_slice(&samples[first_part..]);
        }
        self.len += samples.len();
    }

    pub fn pop_into(&mut self, out: &mut [i16]) -> usize {
        let count = out.len().min(self.len);
        if count > 0 {
            let first_part = (self.capacity - self.head).min(count);
            out[..first_part].copy_from_slice(&self.buf[self.head..self.head + first_part]);
            if first_part < count {
                let rem = count - first_part;
                out[first_part..count].copy_from_slice(&self.buf[..rem]);
            }
            self.head = (self.head + count) % self.capacity;
            self.len -= count;
        }
        if count < out.len() {
            self.underruns += 1;
            out[count..].fill(0);
        }
        count
    }

    pub fn drain_up_to(&mut self, max_samples: usize, out: &mut Vec<i16>) -> usize {
        let count = max_samples.min(self.len);
        if count == 0 {
            return 0;
        }
        out.resize(count, 0);
        let first_part = (self.capacity - self.head).min(count);
        out[..first_part].copy_from_slice(&self.buf[self.head..self.head + first_part]);
        if first_part < count {
            let rem = count - first_part;
            out[first_part..count].copy_from_slice(&self.buf[..rem]);
        }
        self.head = (self.head + count) % self.capacity;
        self.len -= count;
        count
    }

    pub fn clear(&mut self) {
        self.head = 0;
        self.len = 0;
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.len
    }
}

/// Mix channels + anti-aliased windowed-sinc (downsampling) / linear (upsampling) resample.
pub fn convert_pcm16(
    input: &[i16],
    in_rate: u32,
    in_channels: u16,
    out_rate: u32,
    out_channels: u16,
) -> Vec<i16> {
    if input.is_empty() || in_rate == 0 || out_rate == 0 || in_channels == 0 || out_channels == 0 {
        return Vec::new();
    }
    let in_ch = in_channels as usize;
    let out_ch = out_channels as usize;
    let in_frames = input.len() / in_ch;
    if in_frames == 0 {
        return Vec::new();
    }

    // Step 1: Channel mix to mono f64
    let mut mono = Vec::with_capacity(in_frames);
    if in_ch == 1 {
        for &s in &input[..in_frames] {
            mono.push(s as f64);
        }
    } else {
        for frame in 0..in_frames {
            let mut sum: i32 = 0;
            for c in 0..in_ch {
                sum += input[frame * in_ch + c] as i32;
            }
            mono.push((sum as f64) / (in_ch as f64));
        }
    }

    if in_rate == out_rate {
        if out_ch == 1 {
            return mono
                .into_iter()
                .map(|v| v.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16)
                .collect();
        }
        let mut out = Vec::with_capacity(in_frames * out_ch);
        for v in mono {
            let s = v.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
            for _ in 0..out_ch {
                out.push(s);
            }
        }
        return out;
    }

    let out_frames = ((in_frames as f64) * (out_rate as f64) / (in_rate as f64))
        .round()
        .max(1.0) as usize;
    let mut out = Vec::with_capacity(out_frames * out_ch);
    let ratio = (in_frames as f64) / (out_frames as f64);

    if out_rate < in_rate {
        // Windowed-sinc anti-aliasing low-pass FIR filter for downsampling
        let cutoff = 0.45 * (out_rate as f64) / (in_rate as f64);
        let radius: isize = 8;
        let radius_f = radius as f64;
        for i in 0..out_frames {
            let center = (i as f64) * ratio;
            let center_idx = center.floor() as isize;
            let mut acc = 0.0;
            let mut w_sum = 0.0;
            for k in (center_idx - radius)..=(center_idx + radius) {
                let d = (k as f64) - center;
                if d.abs() > radius_f {
                    continue;
                }
                let sinc = if d.abs() < 1e-9 {
                    2.0 * cutoff
                } else {
                    (2.0 * PI * cutoff * d).sin() / (PI * d)
                };
                // Hann window over [-radius, +radius]
                let win = 0.5 * (1.0 + (PI * d / radius_f).cos());
                let w = sinc * win;
                let clamped_k = k.clamp(0, (in_frames - 1) as isize) as usize;
                acc += mono[clamped_k] * w;
                w_sum += w;
            }
            let val = if w_sum.abs() > 1e-12 {
                acc / w_sum
            } else {
                mono[center_idx.clamp(0, (in_frames - 1) as isize) as usize]
            };
            let clamped = val.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
            for _ in 0..out_ch {
                out.push(clamped);
            }
        }
    } else {
        for i in 0..out_frames {
            let pos = (i as f64) * ratio;
            let idx = (pos.floor() as usize).min(in_frames - 1);
            let next = (idx + 1).min(in_frames - 1);
            let frac = pos - (idx as f64);
            let val = mono[idx] * (1.0 - frac) + mono[next] * frac;
            let clamped = val.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
            for _ in 0..out_ch {
                out.push(clamped);
            }
        }
    }
    out
}

/// Lightweight playback-reference echo suppressor (NOT full WebRTC AEC3).
/// Tracks recent 16kHz playback reference energy to classify echo vs double-talk.
pub struct EchoSuppressor {
    ref_rms_ema: f64,
    active: bool,
}

impl EchoSuppressor {
    pub fn new() -> Self {
        Self {
            ref_rms_ema: 0.0,
            active: false,
        }
    }

    pub fn push_playback_16k(&mut self, samples_16k: &[i16]) {
        if samples_16k.is_empty() {
            self.ref_rms_ema *= 0.85;
            if self.ref_rms_ema < 40.0 {
                self.active = false;
            }
            return;
        }
        let sum_sq: f64 = samples_16k.iter().map(|&s| (s as f64) * (s as f64)).sum();
        let rms = (sum_sq / (samples_16k.len() as f64)).sqrt();
        self.ref_rms_ema = 0.5 * self.ref_rms_ema + 0.5 * rms;
        self.active = self.ref_rms_ema > 120.0;
    }

    pub fn decay_idle(&mut self) {
        self.ref_rms_ema *= 0.8;
        if self.ref_rms_ema < 40.0 {
            self.active = false;
        }
    }

    /// Returns true if the capture frame is likely acoustic echo rather than near-end double-talk.
    pub fn is_likely_echo(&self, capture_rms: f64) -> bool {
        self.active && capture_rms < (self.ref_rms_ema * 0.75)
    }

    pub fn suppress_in_place(&self, samples_16k: &mut [i16], capture_rms: f64) -> bool {
        if self.is_likely_echo(capture_rms) {
            for s in samples_16k.iter_mut() {
                *s = (*s as f64 * 0.15) as i16;
            }
            true
        } else {
            false
        }
    }
}

/// Adaptive energy-based VAD with hysteresis and pre-roll tracking.
pub struct EnergyVad {
    noise_floor_rms: f64,
    threshold_multiplier: f64,
    min_rms: f64,
    in_speech: bool,
    speech_frames: u32,
    silence_frames: u32,
    min_speech_frames: u32,
    min_silence_frames: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VadEvent {
    Silence,
    SpeechStart,
    SpeechContinue,
    SpeechEnd,
}

impl EnergyVad {
    pub fn new(
        threshold_multiplier: f64,
        min_rms: f64,
        min_speech_frames: u32,
        min_silence_frames: u32,
    ) -> Self {
        let clamped_min = min_rms.max(20.0);
        Self {
            noise_floor_rms: (clamped_min * 0.4).max(15.0),
            threshold_multiplier: threshold_multiplier.max(1.2),
            min_rms: clamped_min,
            in_speech: false,
            speech_frames: 0,
            silence_frames: 0,
            min_speech_frames: min_speech_frames.max(1),
            min_silence_frames: min_silence_frames.max(1),
        }
    }

    pub fn reset(&mut self) {
        self.in_speech = false;
        self.speech_frames = 0;
        self.silence_frames = 0;
    }

    pub fn process_frame(&mut self, pcm16: &[i16]) -> (VadEvent, f64) {
        if pcm16.is_empty() {
            return (VadEvent::Silence, 0.0);
        }
        let sum_sq: f64 = pcm16.iter().map(|&s| (s as f64) * (s as f64)).sum();
        let rms = (sum_sq / (pcm16.len() as f64)).sqrt();
        let threshold = (self.noise_floor_rms * self.threshold_multiplier).max(self.min_rms);

        if rms >= threshold {
            self.silence_frames = 0;
            self.speech_frames += 1;
            if !self.in_speech && self.speech_frames >= self.min_speech_frames {
                self.in_speech = true;
                return (VadEvent::SpeechStart, rms);
            }
            if self.in_speech {
                return (VadEvent::SpeechContinue, rms);
            }
            return (VadEvent::Silence, rms);
        }

        // Adapt noise floor slowly during silence
        self.noise_floor_rms = 0.95 * self.noise_floor_rms + 0.05 * rms;
        self.speech_frames = 0;
        if self.in_speech {
            self.silence_frames += 1;
            if self.silence_frames >= self.min_silence_frames {
                self.in_speech = false;
                self.silence_frames = 0;
                return (VadEvent::SpeechEnd, rms);
            }
            return (VadEvent::SpeechContinue, rms);
        }
        (VadEvent::Silence, rms)
    }
}

pub struct PlaybackEngine {
    pub ring: Arc<Mutex<BoundedSampleRing>>,
    pub generation: Arc<AtomicU64>,
    pub frames_queued_24k: Arc<AtomicU64>,
    pub frames_consumed_device: Arc<AtomicU64>,
    pub callback_lock_misses: Arc<AtomicU64>,
    pub device_rate: u32,
    pub device_channels: u16,
    stream: Option<cpal::Stream>,
}

impl PlaybackEngine {
    pub fn new() -> Self {
        Self {
            ring: Arc::new(Mutex::new(BoundedSampleRing::new(48_000 * 2 * 10))),
            generation: Arc::new(AtomicU64::new(1)),
            frames_queued_24k: Arc::new(AtomicU64::new(0)),
            frames_consumed_device: Arc::new(AtomicU64::new(0)),
            callback_lock_misses: Arc::new(AtomicU64::new(0)),
            device_rate: 24_000,
            device_channels: 1,
            stream: None,
        }
    }

    pub fn push_pcm24k_mono(&self, samples_24k: &[i16]) {
        if samples_24k.is_empty() {
            return;
        }
        let converted = if self.device_rate == 24_000 && self.device_channels == 1 {
            samples_24k.to_vec()
        } else {
            convert_pcm16(
                samples_24k,
                24_000,
                1,
                self.device_rate,
                self.device_channels,
            )
        };
        if let Ok(mut guard) = self.ring.lock() {
            guard.push_slice(&converted);
            self.frames_queued_24k
                .fetch_add(samples_24k.len() as u64, Ordering::Relaxed);
        }
    }

    pub fn played_ms(&self) -> u64 {
        let consumed = self.frames_consumed_device.load(Ordering::Relaxed);
        let rate = self.device_rate.max(1) as u64;
        (consumed * 1000) / rate
    }

    pub fn start(&mut self, device_name: Option<&str>) -> Result<(u32, u16), String> {
        self.stop();
        let host = cpal::default_host();
        let device = match device_name {
            Some(name) => host
                .output_devices()
                .map_err(|e| e.to_string())?
                .find(|d| d.name().ok().as_deref() == Some(name))
                .ok_or_else(|| format!("Output device '{}' not found", name))?,
            None => host
                .default_output_device()
                .ok_or_else(|| "No default output device available".to_string())?,
        };
        let config = device.default_output_config().map_err(|e| e.to_string())?;
        let sample_rate = config.sample_rate().0;
        let channels = config.channels();
        let sample_format = config.sample_format();
        self.device_rate = sample_rate;
        self.device_channels = channels;

        let ring = Arc::clone(&self.ring);
        let consumed = Arc::clone(&self.frames_consumed_device);
        let misses = Arc::clone(&self.callback_lock_misses);
        let ch_usize = (channels as usize).max(1);
        let stream_cfg: cpal::StreamConfig = config.into();

        let err_fn = |err| {
            eprintln!("[aelvo_native_worker] playback stream error: {}", err);
        };

        let stream = match sample_format {
            SampleFormat::F32 => {
                let mut scratch = vec![0i16; 8192];
                device.build_output_stream(
                    &stream_cfg,
                    move |data: &mut [f32], _: &cpal::OutputCallbackInfo| {
                        let len = data.len();
                        if scratch.len() < len {
                            data.fill(0.0);
                            return;
                        }
                        if let Ok(mut guard) = ring.try_lock() {
                            let read = guard.pop_into(&mut scratch[..len]);
                            for i in 0..len {
                                data[i] = (scratch[i] as f32) / 32768.0;
                            }
                            consumed.fetch_add((read / ch_usize) as u64, Ordering::Relaxed);
                        } else {
                            misses.fetch_add(1, Ordering::Relaxed);
                            data.fill(0.0);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            SampleFormat::I16 => device.build_output_stream(
                &stream_cfg,
                move |data: &mut [i16], _: &cpal::OutputCallbackInfo| {
                    if let Ok(mut guard) = ring.try_lock() {
                        let read = guard.pop_into(data);
                        consumed.fetch_add((read / ch_usize) as u64, Ordering::Relaxed);
                    } else {
                        misses.fetch_add(1, Ordering::Relaxed);
                        data.fill(0);
                    }
                },
                err_fn,
                None,
            ),
            SampleFormat::U16 => {
                let mut scratch = vec![0i16; 8192];
                device.build_output_stream(
                    &stream_cfg,
                    move |data: &mut [u16], _: &cpal::OutputCallbackInfo| {
                        let len = data.len();
                        if scratch.len() < len {
                            data.fill(32768);
                            return;
                        }
                        if let Ok(mut guard) = ring.try_lock() {
                            let read = guard.pop_into(&mut scratch[..len]);
                            for i in 0..len {
                                data[i] = ((scratch[i] as i32) + 32768) as u16;
                            }
                            consumed.fetch_add((read / ch_usize) as u64, Ordering::Relaxed);
                        } else {
                            misses.fetch_add(1, Ordering::Relaxed);
                            data.fill(32768);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            other => return Err(format!("Unsupported output sample format: {:?}", other)),
        }
        .map_err(|e| e.to_string())?;

        stream.play().map_err(|e| e.to_string())?;
        self.stream = Some(stream);
        Ok((sample_rate, channels))
    }

    pub fn flush(&mut self) -> u64 {
        let next_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut guard) = self.ring.lock() {
            guard.clear();
        }
        self.frames_queued_24k.store(0, Ordering::Relaxed);
        self.frames_consumed_device.store(0, Ordering::Relaxed);
        next_gen
    }

    pub fn stop(&mut self) {
        self.stream = None;
        if let Ok(mut guard) = self.ring.lock() {
            guard.clear();
        }
    }
}

pub struct CaptureEngine {
    pub ring: Arc<Mutex<BoundedSampleRing>>,
    pub generation: Arc<AtomicU64>,
    pub frames_captured: Arc<AtomicU64>,
    pub callback_lock_misses: Arc<AtomicU64>,
    pub device_rate: u32,
    pub device_channels: u16,
    stream: Option<cpal::Stream>,
}

impl CaptureEngine {
    pub fn new() -> Self {
        Self {
            ring: Arc::new(Mutex::new(BoundedSampleRing::new(48_000 * 2 * 10))),
            generation: Arc::new(AtomicU64::new(1)),
            frames_captured: Arc::new(AtomicU64::new(0)),
            callback_lock_misses: Arc::new(AtomicU64::new(0)),
            device_rate: 16_000,
            device_channels: 1,
            stream: None,
        }
    }

    pub fn start(&mut self, device_name: Option<&str>) -> Result<(u32, u16), String> {
        self.stop();
        let host = cpal::default_host();
        let device = match device_name {
            Some(name) => host
                .input_devices()
                .map_err(|e| e.to_string())?
                .find(|d| d.name().ok().as_deref() == Some(name))
                .ok_or_else(|| format!("Input device '{}' not found", name))?,
            None => host
                .default_input_device()
                .ok_or_else(|| "No default input device available".to_string())?,
        };
        let config = device.default_input_config().map_err(|e| e.to_string())?;
        let sample_rate = config.sample_rate().0;
        let channels = config.channels();
        let sample_format = config.sample_format();
        self.device_rate = sample_rate;
        self.device_channels = channels;

        let ring = Arc::clone(&self.ring);
        let captured = Arc::clone(&self.frames_captured);
        let misses = Arc::clone(&self.callback_lock_misses);
        let ch_usize = (channels as usize).max(1);
        let stream_cfg: cpal::StreamConfig = config.into();

        let err_fn = |err| {
            eprintln!("[aelvo_native_worker] capture stream error: {}", err);
        };

        let stream = match sample_format {
            SampleFormat::F32 => {
                let mut scratch = vec![0i16; 8192];
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[f32], _: &cpal::InputCallbackInfo| {
                        let len = data.len().min(scratch.len());
                        for i in 0..len {
                            scratch[i] = (data[i].clamp(-1.0, 1.0) * 32767.0).round() as i16;
                        }
                        if let Ok(mut guard) = ring.try_lock() {
                            guard.push_slice(&scratch[..len]);
                            captured.fetch_add((len / ch_usize) as u64, Ordering::Relaxed);
                        } else {
                            misses.fetch_add(1, Ordering::Relaxed);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            SampleFormat::I16 => device.build_input_stream(
                &stream_cfg,
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    if let Ok(mut guard) = ring.try_lock() {
                        guard.push_slice(data);
                        captured.fetch_add((data.len() / ch_usize) as u64, Ordering::Relaxed);
                    } else {
                        misses.fetch_add(1, Ordering::Relaxed);
                    }
                },
                err_fn,
                None,
            ),
            SampleFormat::U16 => {
                let mut scratch = vec![0i16; 8192];
                device.build_input_stream(
                    &stream_cfg,
                    move |data: &[u16], _: &cpal::InputCallbackInfo| {
                        let len = data.len().min(scratch.len());
                        for i in 0..len {
                            scratch[i] = ((data[i] as i32) - 32768) as i16;
                        }
                        if let Ok(mut guard) = ring.try_lock() {
                            guard.push_slice(&scratch[..len]);
                            captured.fetch_add((len / ch_usize) as u64, Ordering::Relaxed);
                        } else {
                            misses.fetch_add(1, Ordering::Relaxed);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            other => return Err(format!("Unsupported input sample format: {:?}", other)),
        }
        .map_err(|e| e.to_string())?;

        stream.play().map_err(|e| e.to_string())?;
        self.stream = Some(stream);
        Ok((sample_rate, channels))
    }

    pub fn stop(&mut self) -> u64 {
        self.stream = None;
        if let Ok(mut guard) = self.ring.lock() {
            guard.clear();
        }
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }
}
