use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Serialize;
use std::collections::VecDeque;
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
            let (min_r, max_r, ch) = d
                .default_input_config()
                .map(|c| (Some(c.sample_rate().0), Some(c.sample_rate().0), Some(c.channels())))
                .unwrap_or((None, None, None));
            inputs.push(AudioDeviceInfo {
                name,
                is_input: true,
                is_output: false,
                is_default_input,
                is_default_output: false,
                sample_rate_min: min_r,
                sample_rate_max: max_r,
                channels: ch,
            });
        }
    }

    let mut outputs = Vec::new();
    if let Ok(devs) = host.output_devices() {
        for d in devs {
            let name = d.name().unwrap_or_else(|_| "unknown-output".to_string());
            let is_default_output = default_out.as_deref() == Some(name.as_str());
            let (min_r, max_r, ch) = d
                .default_output_config()
                .map(|c| (Some(c.sample_rate().0), Some(c.sample_rate().0), Some(c.channels())))
                .unwrap_or((None, None, None));
            outputs.push(AudioDeviceInfo {
                name,
                is_input: false,
                is_output: true,
                is_default_input: false,
                is_default_output,
                sample_rate_min: min_r,
                sample_rate_max: max_r,
                channels: ch,
            });
        }
    }

    Ok(AudioDeviceList {
        host: host_name,
        inputs,
        outputs,
    })
}

/// Bounded audio ring buffer tracking overruns/underruns explicitly.
pub struct BoundedSampleRing {
    buf: VecDeque<i16>,
    capacity: usize,
    pub overruns: u64,
    pub underruns: u64,
    pub dropped_samples: u64,
}

impl BoundedSampleRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(capacity.max(1)),
            capacity: capacity.max(1),
            overruns: 0,
            underruns: 0,
            dropped_samples: 0,
        }
    }

    pub fn push_slice(&mut self, samples: &[i16]) {
        if samples.len() >= self.capacity {
            self.overruns += 1;
            self.dropped_samples += (self.buf.len() + samples.len() - self.capacity) as u64;
            self.buf.clear();
            let start = samples.len() - self.capacity;
            self.buf.extend(&samples[start..]);
            return;
        }
        let needed = (self.buf.len() + samples.len()).saturating_sub(self.capacity);
        if needed > 0 {
            self.overruns += 1;
            self.dropped_samples += needed as u64;
            for _ in 0..needed {
                let _ = self.buf.pop_front();
            }
        }
        self.buf.extend(samples);
    }

    pub fn pop_into(&mut self, out: &mut [i16]) -> usize {
        let count = out.len().min(self.buf.len());
        for item in out.iter_mut().take(count) {
            *item = self.buf.pop_front().unwrap_or(0);
        }
        if count < out.len() {
            self.underruns += 1;
            for item in out.iter_mut().skip(count) {
                *item = 0;
            }
        }
        count
    }

    pub fn clear(&mut self) {
        self.buf.clear();
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }
}

/// Mix channels + linear interpolation resample with clipping protection.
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

    // Step 1: Channel mix to mono f32 if needed
    let mut mono = Vec::with_capacity(in_frames);
    for frame in 0..in_frames {
        let mut sum: i32 = 0;
        for c in 0..in_ch {
            sum += input[frame * in_ch + c] as i32;
        }
        mono.push((sum as f64) / (in_ch as f64));
    }

    // Step 2: Resample via linear interpolation
    let out_frames = ((in_frames as f64) * (out_rate as f64) / (in_rate as f64)).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_frames * out_ch);
    let ratio = (in_frames as f64) / (out_frames as f64);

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
    out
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
    pub fn new(threshold_multiplier: f64, min_rms: f64, min_speech_frames: u32, min_silence_frames: u32) -> Self {
        Self {
            noise_floor_rms: min_rms,
            threshold_multiplier: threshold_multiplier.max(1.2),
            min_rms: min_rms.max(50.0),
            in_speech: false,
            speech_frames: 0,
            silence_frames: 0,
            min_speech_frames: min_speech_frames.max(1),
            min_silence_frames: min_silence_frames.max(1),
        }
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
    pub frames_queued: Arc<AtomicU64>,
    pub frames_consumed: Arc<AtomicU64>,
    stream: Option<cpal::Stream>,
}

impl PlaybackEngine {
    pub fn new() -> Self {
        Self {
            ring: Arc::new(Mutex::new(BoundedSampleRing::new(24_000 * 10))),
            generation: Arc::new(AtomicU64::new(1)),
            frames_queued: Arc::new(AtomicU64::new(0)),
            frames_consumed: Arc::new(AtomicU64::new(0)),
            stream: None,
        }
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
        let ring = Arc::clone(&self.ring);
        let consumed = Arc::clone(&self.frames_consumed);

        let stream = device
            .build_output_stream(
                &config.into(),
                move |data: &mut [i16], _: &cpal::OutputCallbackInfo| {
                    if let Ok(mut guard) = ring.try_lock() {
                        let read = guard.pop_into(data);
                        consumed.fetch_add((read / (channels as usize).max(1)) as u64, Ordering::Relaxed);
                    } else {
                        for s in data.iter_mut() {
                            *s = 0;
                        }
                    }
                },
                |err| {
                    eprintln!("[aelvo_native_worker] playback stream error: {}", err);
                },
                None,
            )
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
    stream: Option<cpal::Stream>,
}

impl CaptureEngine {
    pub fn new() -> Self {
        Self {
            ring: Arc::new(Mutex::new(BoundedSampleRing::new(16_000 * 10))),
            generation: Arc::new(AtomicU64::new(1)),
            frames_captured: Arc::new(AtomicU64::new(0)),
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
        let ring = Arc::clone(&self.ring);
        let captured = Arc::clone(&self.frames_captured);

        let stream = device
            .build_input_stream(
                &config.into(),
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    if let Ok(mut guard) = ring.try_lock() {
                        guard.push_slice(data);
                        captured.fetch_add((data.len() / (channels as usize).max(1)) as u64, Ordering::Relaxed);
                    }
                },
                |err| {
                    eprintln!("[aelvo_native_worker] capture stream error: {}", err);
                },
                None,
            )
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
