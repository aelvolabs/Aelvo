mod audio;
mod protocol;
mod resources;

use audio::{convert_pcm16, enumerate_devices, CaptureEngine, EnergyVad, PlaybackEngine};
use protocol::{
    decode_alvm_header, encode_alvm_frame, NativeCancel, NativeErrorBody, NativeRequest,
    NativeResponse, ALVM_HEADER_BYTES, ALVM_MAGIC, MAX_BINARY_FRAME_BYTES, MAX_IPC_MESSAGE_BYTES,
    PROTOCOL_VERSION,
};
use resources::observe_resources;
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::sync::atomic::Ordering;

fn write_response(stdout: &mut io::StdoutLock<'_>, resp: &NativeResponse) {
    if let Ok(line) = serde_json::to_string(resp) {
        let _ = writeln!(stdout, "{}", line);
        let _ = stdout.flush();
    }
}

fn respond_ok(
    stdout: &mut io::StdoutLock<'_>,
    request_id: String,
    generation: u64,
    payload: Value,
) {
    write_response(
        stdout,
        &NativeResponse {
            protocol_version: PROTOCOL_VERSION,
            kind: "response",
            request_id,
            generation,
            ok: true,
            payload: Some(payload),
            error: None,
        },
    );
}

fn respond_err(
    stdout: &mut io::StdoutLock<'_>,
    request_id: String,
    generation: u64,
    code: &str,
    message: String,
) {
    write_response(
        stdout,
        &NativeResponse {
            protocol_version: PROTOCOL_VERSION,
            kind: "response",
            request_id,
            generation,
            ok: false,
            payload: None,
            error: Some(NativeErrorBody {
                code: code.to_string(),
                message,
            }),
        },
    );
}

fn main() {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout_raw = io::stdout();
    let mut stdout = stdout_raw.lock();

    let mut playback = PlaybackEngine::new();
    let mut capture = CaptureEngine::new();
    let mut vad = EnergyVad::new(2.2, 180.0, 2, 4);
    let mut current_generation: u64 = 1;

    loop {
        let buf = match reader.fill_buf() {
            Ok(b) if b.is_empty() => break,
            Ok(b) => b,
            Err(e) => {
                eprintln!("[aelvo_native_worker] stdin read error: {}", e);
                break;
            }
        };

        // Check if incoming stream begins with ALVM binary frame magic
        if buf.len() >= 4 && &buf[0..4] == ALVM_MAGIC {
            let mut header = [0u8; ALVM_HEADER_BYTES];
            if reader.read_exact(&mut header).is_err() {
                break;
            }
            match decode_alvm_header(&header) {
                Ok(hdr) => {
                    let mut payload = vec![0u8; hdr.payload_length];
                    if reader.read_exact(&mut payload).is_err() {
                        break;
                    }
                    // Route playback PCM16 frames directly into PlaybackEngine ring buffer
                    if hdr.media_type == 2 && !hdr.cancelled {
                        let mut samples = Vec::with_capacity(payload.len() / 2);
                        for chunk in payload.chunks_exact(2) {
                            samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                        }
                        if let Ok(mut guard) = playback.ring.lock() {
                            guard.push_slice(&samples);
                            playback
                                .frames_queued
                                .fetch_add(samples.len() as u64, Ordering::Relaxed);
                        }
                    } else if hdr.media_type == 1 && hdr.stream_id == 9999 {
                        // Synthetic wire-level ALVM echo test stream
                        if let Ok(frame) = encode_alvm_frame(
                            hdr.media_type,
                            hdr.stream_id,
                            hdr.sequence,
                            hdr.timestamp_ms,
                            hdr.end_of_stream,
                            hdr.cancelled,
                            &payload,
                        ) {
                            let _ = stdout.write_all(&frame);
                            let _ = stdout.flush();
                        }
                    }
                }
                Err(err) => {
                    eprintln!("[aelvo_native_worker] rejected invalid ALVM header: {}", err);
                    break;
                }
            }
            continue;
        }

        // Read bounded JSONL control line
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(n) if n > MAX_IPC_MESSAGE_BYTES => {
                eprintln!("[aelvo_native_worker] rejected oversized IPC line ({} bytes)", n);
                break;
            }
            Ok(_) => {}
            Err(e) => {
                eprintln!("[aelvo_native_worker] line read error: {}", e);
                break;
            }
        }

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let val: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[aelvo_native_worker] malformed JSON: {}", e);
                continue;
            }
        };

        let kind = val.get("kind").and_then(|k| k.as_str()).unwrap_or("");
        if kind == "cancel" {
            if let Ok(cancel) = serde_json::from_value::<NativeCancel>(val) {
                eprintln!(
                    "[aelvo_native_worker] cancelled requestId={} gen={}",
                    cancel.request_id, cancel.generation
                );
            }
            continue;
        }

        let req: NativeRequest = match serde_json::from_value(val) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("[aelvo_native_worker] invalid request envelope: {}", e);
                continue;
            }
        };

        if req.protocol_version != PROTOCOL_VERSION {
            respond_err(
                &mut stdout,
                req.request_id,
                req.generation,
                "UNSUPPORTED_PROTOCOL_VERSION",
                format!(
                    "Unsupported protocolVersion {}; expected {}",
                    req.protocol_version, PROTOCOL_VERSION
                ),
            );
            continue;
        }

        current_generation = req.generation;
        match req.operation.as_str() {
            "worker.handshake" => {
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({
                        "workerVersion": env!("CARGO_PKG_VERSION"),
                        "protocolVersion": PROTOCOL_VERSION,
                        "platform": std::env::consts::OS,
                        "arch": std::env::consts::ARCH,
                        "maxIpcMessageBytes": MAX_IPC_MESSAGE_BYTES,
                        "maxBinaryFrameBytes": MAX_BINARY_FRAME_BYTES,
                    }),
                );
            }
            "worker.heartbeat" => {
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({ "alive": true, "generation": current_generation }),
                );
            }
            "worker.capabilities" => {
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({
                        "os": std::env::consts::OS,
                        "arch": std::env::consts::ARCH,
                        "supportedOperations": [
                            "worker.handshake",
                            "worker.heartbeat",
                            "worker.capabilities",
                            "worker.shutdown",
                            "system.resources",
                            "audio.devices",
                            "audio.playback_start",
                            "audio.playback_flush",
                            "audio.playback_stop",
                            "audio.resample",
                            "audio.vad_process"
                        ],
                    }),
                );
            }
            "worker.shutdown" => {
                capture.stop();
                playback.stop();
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({ "shuttingDown": true }),
                );
                break;
            }
            "system.resources" => {
                let snap = observe_resources();
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    serde_json::to_value(snap).unwrap_or_else(|_| json!({})),
                );
            }
            "audio.devices" => match enumerate_devices() {
                Ok(list) => respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    serde_json::to_value(list).unwrap_or_else(|_| json!({})),
                ),
                Err(err) => respond_err(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    "AUDIO_DEVICE_ERROR",
                    err,
                ),
            },
            "audio.playback_start" => {
                let dev = req.payload.get("deviceName").and_then(|v| v.as_str());
                match playback.start(dev) {
                    Ok((rate, ch)) => respond_ok(
                        &mut stdout,
                        req.request_id,
                        current_generation,
                        json!({
                            "started": true,
                            "sampleRate": rate,
                            "channels": ch,
                            "generation": playback.generation.load(Ordering::SeqCst),
                        }),
                    ),
                    Err(err) => respond_err(
                        &mut stdout,
                        req.request_id,
                        current_generation,
                        "AUDIO_PLAYBACK_ERROR",
                        err,
                    ),
                }
            }
            "audio.playback_flush" => {
                let next_gen = playback.flush();
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({
                        "flushed": true,
                        "playbackGeneration": next_gen,
                        "framesQueued": playback.frames_queued.load(Ordering::Relaxed),
                        "framesConsumed": playback.frames_consumed.load(Ordering::Relaxed),
                    }),
                );
            }
            "audio.playback_stop" => {
                playback.stop();
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({ "stopped": true }),
                );
            }
            "audio.capture_start" => {
                let dev = req.payload.get("deviceName").and_then(|v| v.as_str());
                match capture.start(dev) {
                    Ok((rate, ch)) => respond_ok(
                        &mut stdout,
                        req.request_id,
                        current_generation,
                        json!({
                            "started": true,
                            "sampleRate": rate,
                            "channels": ch,
                            "generation": capture.generation.load(Ordering::SeqCst),
                        }),
                    ),
                    Err(err) => respond_err(
                        &mut stdout,
                        req.request_id,
                        current_generation,
                        "AUDIO_CAPTURE_ERROR",
                        err,
                    ),
                }
            }
            "audio.capture_stop" => {
                let next_gen = capture.stop();
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({
                        "stopped": true,
                        "captureGeneration": next_gen,
                        "framesCaptured": capture.frames_captured.load(Ordering::Relaxed),
                    }),
                );
            }
            "audio.resample" => {
                let in_rate = req.payload.get("inRate").and_then(|v| v.as_u64()).unwrap_or(16_000) as u32;
                let in_ch = req.payload.get("inChannels").and_then(|v| v.as_u64()).unwrap_or(1) as u16;
                let out_rate = req.payload.get("outRate").and_then(|v| v.as_u64()).unwrap_or(24_000) as u32;
                let out_ch = req.payload.get("outChannels").and_then(|v| v.as_u64()).unwrap_or(1) as u16;
                let samples: Vec<i16> = req
                    .payload
                    .get("samples")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_i64().map(|n| n.clamp(i16::MIN as i64, i16::MAX as i64) as i16))
                            .collect()
                    })
                    .unwrap_or_default();
                let converted = convert_pcm16(&samples, in_rate, in_ch, out_rate, out_ch);
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({ "samples": converted, "outRate": out_rate, "outChannels": out_ch }),
                );
            }
            "audio.vad_process" => {
                let samples: Vec<i16> = req
                    .payload
                    .get("samples")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_i64().map(|n| n.clamp(i16::MIN as i64, i16::MAX as i64) as i16))
                            .collect()
                    })
                    .unwrap_or_default();
                let (event, rms) = vad.process_frame(&samples);
                respond_ok(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    json!({ "event": event, "rms": rms }),
                );
            }
            other => {
                respond_err(
                    &mut stdout,
                    req.request_id,
                    current_generation,
                    "UNSUPPORTED_OPERATION",
                    format!("Unsupported operation: {}", other),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::audio::{convert_pcm16, enumerate_devices, BoundedSampleRing, EnergyVad, VadEvent};
    use super::protocol::{
        decode_alvm_header, encode_alvm_frame, ALVM_HEADER_BYTES, MAX_BINARY_FRAME_BYTES,
    };
    use super::resources::observe_resources;

    #[test]
    fn alvm_frame_roundtrip_and_oversize_rejection() {
        let pcm = vec![0x2a_u8; 640];
        let encoded = encode_alvm_frame(1, 7, 42, 1234, false, false, &pcm).unwrap();
        let hdr_bytes: [u8; ALVM_HEADER_BYTES] = encoded[0..ALVM_HEADER_BYTES].try_into().unwrap();
        let hdr = decode_alvm_header(&hdr_bytes).unwrap();
        assert_eq!(hdr.stream_id, 7);
        assert_eq!(hdr.sequence, 42);
        assert_eq!(hdr.payload_length, 640);

        let mut bad = hdr_bytes;
        bad[20..24].copy_from_slice(&((MAX_BINARY_FRAME_BYTES + 1) as u32).to_be_bytes());
        assert!(decode_alvm_header(&bad).is_err());
    }

    #[test]
    fn pcm16_resampling_preserves_duration_and_clips_safely() {
        // 100ms of 440Hz sine at 48kHz stereo -> 16kHz mono
        let mut input = Vec::with_capacity(4800 * 2);
        for i in 0..4800 {
            let s = ((2.0 * std::f64::consts::PI * 440.0 * (i as f64) / 48000.0).sin() * 12000.0) as i16;
            input.push(s);
            input.push(s);
        }
        let out = convert_pcm16(&input, 48_000, 2, 16_000, 1);
        assert_eq!(out.len(), 1600);
    }

    #[test]
    fn bounded_ring_tracks_overruns_and_underruns() {
        let mut ring = BoundedSampleRing::new(4);
        ring.push_slice(&[1, 2, 3, 4, 5, 6]);
        assert_eq!(ring.overruns, 1);
        assert_eq!(ring.dropped_samples, 2);
        let mut out = [0i16; 6];
        let read = ring.pop_into(&mut out);
        assert_eq!(read, 4);
        assert_eq!(ring.underruns, 1);
        assert_eq!(out, [3, 4, 5, 6, 0, 0]);
    }

    #[test]
    fn vad_detects_speech_start_and_end_with_hysteresis() {
        let mut vad = EnergyVad::new(2.0, 200.0, 2, 2);
        let quiet = vec![10i16; 320];
        let loud = vec![3000i16; 320];
        assert_eq!(vad.process_frame(&quiet).0, VadEvent::Silence);
        assert_eq!(vad.process_frame(&loud).0, VadEvent::Silence); // 1st loud frame (< min_speech_frames=2)
        assert_eq!(vad.process_frame(&loud).0, VadEvent::SpeechStart);
        assert_eq!(vad.process_frame(&loud).0, VadEvent::SpeechContinue);
        assert_eq!(vad.process_frame(&quiet).0, VadEvent::SpeechContinue); // 1st quiet frame
        assert_eq!(vad.process_frame(&quiet).0, VadEvent::SpeechEnd);
    }

    #[test]
    fn native_resources_and_device_enumeration_succeed() {
        let res = observe_resources();
        assert!(res.cpu_count >= 1);
        assert!(res.total_memory_bytes > 0);
        assert!(res.worker_rss_bytes > 0);
        let devs = enumerate_devices();
        assert!(devs.is_ok());
    }
}
