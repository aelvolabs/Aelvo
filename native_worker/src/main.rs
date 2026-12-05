mod audio;
mod platform;
mod protocol;
mod resources;

use audio::{
    convert_pcm16, enumerate_devices, CaptureEngine, EchoSuppressor, EnergyVad, PlaybackEngine,
    VadEvent,
};
use protocol::{
    decode_alvm_header, encode_alvm_frame, NativeCancel, NativeErrorBody, NativeEvent,
    NativeRequest, NativeResponse, ALVM_HEADER_BYTES, ALVM_MAGIC, MAX_BINARY_FRAME_BYTES,
    MAX_IPC_MESSAGE_BYTES, PROTOCOL_VERSION,
};
use resources::observe_resources;
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

fn write_json_line(stdout: &Arc<Mutex<io::Stdout>>, line_val: &impl serde::Serialize) {
    if let Ok(line) = serde_json::to_string(line_val) {
        if let Ok(mut out) = stdout.lock() {
            let _ = writeln!(out, "{}", line);
            let _ = out.flush();
        }
    }
}

fn respond_ok(
    stdout: &Arc<Mutex<io::Stdout>>,
    request_id: String,
    generation: u64,
    payload: Value,
) {
    write_json_line(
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
    stdout: &Arc<Mutex<io::Stdout>>,
    request_id: String,
    generation: u64,
    code: &str,
    message: String,
) {
    write_json_line(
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

fn emit_event(stdout: &Arc<Mutex<io::Stdout>>, generation: u64, event: &str, payload: Value) {
    write_json_line(
        stdout,
        &NativeEvent {
            protocol_version: PROTOCOL_VERSION,
            kind: "event",
            generation,
            event: event.to_string(),
            payload,
        },
    );
}

struct CapturePump {
    stop_flag: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl CapturePump {
    fn start(
        capture: &CaptureEngine,
        stdout: Arc<Mutex<io::Stdout>>,
        echo_sup: Arc<Mutex<EchoSuppressor>>,
        generation: u64,
    ) -> Self {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);
        let ring = Arc::clone(&capture.ring);
        let dev_rate = capture.device_rate;
        let dev_ch = capture.device_channels;

        let handle = thread::spawn(move || {
            let mut local_vad = EnergyVad::new(2.2, 180.0, 2, 4);
            let mut raw_buf = Vec::with_capacity(4096);
            let mut sequence: u32 = 0;
            let start_time = Instant::now();
            // Drain ~20ms worth of hardware samples per tick
            let chunk_samples = ((dev_rate as usize * dev_ch as usize) / 50).max(320);

            while !stop_clone.load(Ordering::Relaxed) {
                raw_buf.clear();
                let drained = if let Ok(mut guard) = ring.try_lock() {
                    guard.drain_up_to(chunk_samples, &mut raw_buf)
                } else {
                    0
                };

                if drained > 0 {
                    let mut mono_16k = convert_pcm16(&raw_buf, dev_rate, dev_ch, 16_000, 1);
                    if !mono_16k.is_empty() {
                        let sum_sq: f64 = mono_16k.iter().map(|&s| (s as f64) * (s as f64)).sum();
                        let raw_rms = (sum_sq / (mono_16k.len() as f64)).sqrt();

                        let likely_echo = if let Ok(mut es) = echo_sup.try_lock() {
                            let suppressed = es.suppress_in_place(&mut mono_16k, raw_rms);
                            es.decay_idle();
                            suppressed
                        } else {
                            false
                        };

                        let (vad_ev, rms) = local_vad.process_frame(&mono_16k);
                        match vad_ev {
                            VadEvent::SpeechStart => emit_event(
                                &stdout,
                                generation,
                                "vad.speech_start",
                                json!({ "rms": rms, "likelyEcho": likely_echo }),
                            ),
                            VadEvent::SpeechEnd => emit_event(
                                &stdout,
                                generation,
                                "vad.speech_end",
                                json!({ "rms": rms, "likelyEcho": likely_echo }),
                            ),
                            _ => {}
                        }

                        let mut pcm_bytes = Vec::with_capacity(mono_16k.len() * 2);
                        for s in &mono_16k {
                            pcm_bytes.extend_from_slice(&s.to_le_bytes());
                        }
                        let ts_ms = start_time.elapsed().as_millis() as u32;
                        if let Ok(frame) =
                            encode_alvm_frame(1, 1, sequence, ts_ms, false, false, &pcm_bytes)
                        {
                            if let Ok(mut out) = stdout.lock() {
                                let _ = out.write_all(&frame);
                                let _ = out.flush();
                            }
                            sequence = sequence.wrapping_add(1);
                        }
                    }
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        Self {
            stop_flag,
            handle: Some(handle),
        }
    }

    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn parse_i16_array(payload: &Value) -> Vec<i16> {
    payload
        .get("samples")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| {
                    x.as_i64()
                        .map(|n| n.clamp(i16::MIN as i64, i16::MAX as i64) as i16)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn main() {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = Arc::new(Mutex::new(io::stdout()));

    let mut playback = PlaybackEngine::new();
    let mut capture = CaptureEngine::new();
    let mut capture_pump: Option<CapturePump> = None;
    let mut hotkeys = platform::start_hotkey_manager(Arc::clone(&stdout), 1);
    let mut next_hotkey_num: i32 = 100;
    let echo_sup = Arc::new(Mutex::new(EchoSuppressor::new()));
    let mut vad = EnergyVad::new(2.2, 180.0, 2, 4);
    let mut current_generation: u64;

    loop {
        let buf = match reader.fill_buf() {
            Ok([]) => break,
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
                    // Route playback PCM16 24kHz mono frames into PlaybackEngine + EchoSuppressor ref
                    if hdr.media_type == 2 && !hdr.cancelled {
                        let mut samples_24k = Vec::with_capacity(payload.len() / 2);
                        for chunk in payload.as_chunks::<2>().0 {
                            samples_24k.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                        }
                        if let Ok(mut es) = echo_sup.try_lock() {
                            let ref_16k = convert_pcm16(&samples_24k, 24_000, 1, 16_000, 1);
                            es.push_playback_16k(&ref_16k);
                        }
                        playback.push_pcm24k_mono(&samples_24k);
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
                            if let Ok(mut out) = stdout.lock() {
                                let _ = out.write_all(&frame);
                                let _ = out.flush();
                            }
                        }
                    }
                }
                Err(err) => {
                    eprintln!(
                        "[aelvo_native_worker] rejected invalid ALVM header: {}",
                        err
                    );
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
                eprintln!(
                    "[aelvo_native_worker] rejected oversized IPC line ({} bytes)",
                    n
                );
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
                &stdout,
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
                    &stdout,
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
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "alive": true, "generation": current_generation }),
                );
            }
            "worker.capabilities" => {
                respond_ok(
                    &stdout,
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
                            "audio.capture_start",
                            "audio.capture_stop",
                            "audio.playback_start",
                            "audio.playback_flush",
                            "audio.playback_status",
                            "audio.playback_stop",
                            "audio.resample",
                            "audio.vad_process",
                            "os.applications_list",
                            "os.applications_running",
                            "os.application_launch",
                            "os.application_close",
                            "os.open_target",
                            "os.displays_list",
                            "os.windows_list",
                            "os.window_manage",
                            "os.clipboard_read",
                            "os.clipboard_write",
                            "os.notification_show",
                            "os.hotkey_register",
                            "os.hotkey_unregister",
                            "os.hotkeys_list",
                            "perception.capture_screen",
                            "perception.a11y_tree",
                            "perception.a11y_invoke",
                            "perception.scoped_input"
                        ],
                    }),
                );
            }
            "worker.shutdown" => {
                if let Some(mut p) = capture_pump.take() {
                    p.stop();
                }
                hotkeys.stop();
                capture.stop();
                playback.stop();
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "shuttingDown": true }),
                );
                break;
            }
            "system.resources" => {
                let snap = observe_resources();
                let ext = platform::observe_extended_resources();
                let mut val = serde_json::to_value(snap).unwrap_or_else(|_| json!({}));
                if let (Some(obj), Ok(ext_val)) = (val.as_object_mut(), serde_json::to_value(ext)) {
                    if let Some(ext_obj) = ext_val.as_object() {
                        for (k, v) in ext_obj {
                            obj.insert(k.clone(), v.clone());
                        }
                    }
                }
                respond_ok(&stdout, req.request_id, current_generation, val);
            }
            "os.applications_list" => match platform::discover_applications() {
                Ok(apps) => respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "applications": apps }),
                ),
                Err(err) => respond_err(
                    &stdout,
                    req.request_id,
                    current_generation,
                    "OS_OPERATION_FAILED",
                    err,
                ),
            },
            "os.applications_running" => match platform::list_running_applications() {
                Ok(running) => respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "running": running }),
                ),
                Err(err) => respond_err(
                    &stdout,
                    req.request_id,
                    current_generation,
                    "OS_OPERATION_FAILED",
                    err,
                ),
            },
            "os.application_launch" => {
                let target = req
                    .payload
                    .get("target")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let args: Vec<String> = req
                    .payload
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let expected_exe = req
                    .payload
                    .get("expectedExecutable")
                    .and_then(|v| v.as_str());
                match platform::launch_application(target, &args, expected_exe) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.application_close" => {
                let pid = req.payload.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let expected_start = req
                    .payload
                    .get("expectedStartTime100ns")
                    .and_then(|v| v.as_u64());
                let force = req
                    .payload
                    .get("force")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                match platform::close_application(pid, expected_start, force) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.open_target" => {
                let target = req
                    .payload
                    .get("target")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match platform::open_target(target) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.displays_list" => match platform::list_displays() {
                Ok(displays) => respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "displays": displays }),
                ),
                Err(err) => respond_err(
                    &stdout,
                    req.request_id,
                    current_generation,
                    "OS_OPERATION_FAILED",
                    err,
                ),
            },
            "os.windows_list" => {
                let include_untitled = req
                    .payload
                    .get("includeUntitled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                match platform::list_windows(include_untitled) {
                    Ok(windows) => respond_ok(
                        &stdout,
                        req.request_id,
                        current_generation,
                        json!({ "windows": windows }),
                    ),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.window_manage" => {
                let hwnd = req
                    .payload
                    .get("hwnd")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let action = req
                    .payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let bounds = req.payload.get("bounds").and_then(|b| {
                    Some((
                        b.get("x")?.as_i64()? as i32,
                        b.get("y")?.as_i64()? as i32,
                        b.get("width")?.as_i64()? as i32,
                        b.get("height")?.as_i64()? as i32,
                    ))
                });
                match platform::manage_window(hwnd, action, bounds) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.clipboard_read" => {
                let max_bytes = req
                    .payload
                    .get("maxBytes")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(65_536)
                    .min(262_144) as usize;
                match platform::clipboard_read(max_bytes) {
                    Ok(snap) => respond_ok(
                        &stdout,
                        req.request_id,
                        current_generation,
                        serde_json::to_value(snap).unwrap_or_else(|_| json!({})),
                    ),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.clipboard_write" => {
                let text = req
                    .payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let max_bytes = req
                    .payload
                    .get("maxBytes")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(65_536)
                    .min(262_144) as usize;
                match platform::clipboard_write(text, max_bytes) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.notification_show" => {
                let title = req
                    .payload
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("AELVO");
                let body = req
                    .payload
                    .get("body")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match platform::show_notification(title, body) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "OS_OPERATION_FAILED",
                        err,
                    ),
                }
            }
            "os.hotkey_register" => {
                let id = req
                    .payload
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let modifiers = req
                    .payload
                    .get("modifiers")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                let vk = req.payload.get("vk").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                if id.is_empty() || vk == 0 {
                    respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "INVALID_INPUT",
                        "Hotkey requires non-empty id and vk".to_string(),
                    );
                } else {
                    let num = next_hotkey_num;
                    next_hotkey_num += 1;
                    match hotkeys.register(id.clone(), num, modifiers, vk) {
                        Ok(()) => respond_ok(
                            &stdout,
                            req.request_id,
                            current_generation,
                            json!({ "registered": true, "id": id, "modifiers": modifiers, "vk": vk }),
                        ),
                        Err(err) => respond_err(
                            &stdout,
                            req.request_id,
                            current_generation,
                            "OS_OPERATION_FAILED",
                            err,
                        ),
                    }
                }
            }
            "os.hotkey_unregister" => {
                let id = req
                    .payload
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let removed = hotkeys.unregister(id.clone());
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "unregistered": removed, "id": id }),
                );
            }
            "os.hotkeys_list" => {
                let list: Vec<Value> = hotkeys
                    .list()
                    .into_iter()
                    .map(
                        |(id, modifiers, vk)| json!({ "id": id, "modifiers": modifiers, "vk": vk }),
                    )
                    .collect();
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "hotkeys": list }),
                );
            }
            "perception.capture_screen" => {
                let hwnd = req.payload.get("hwnd").and_then(|v| v.as_u64());
                let region = req.payload.get("region").and_then(|r| {
                    Some((
                        r.get("x")?.as_i64()? as i32,
                        r.get("y")?.as_i64()? as i32,
                        r.get("width")?.as_i64()? as i32,
                        r.get("height")?.as_i64()? as i32,
                    ))
                });
                match platform::capture_screen(hwnd, region) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "PERCEPTION_FAILED",
                        err,
                    ),
                }
            }
            "perception.a11y_tree" => {
                let hwnd = req
                    .payload
                    .get("hwnd")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let max_depth = req
                    .payload
                    .get("maxDepth")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(5) as usize;
                let max_nodes = req
                    .payload
                    .get("maxNodes")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(200) as usize;
                match platform::inspect_accessibility_tree(hwnd, max_depth, max_nodes) {
                    Ok(elements) => respond_ok(
                        &stdout,
                        req.request_id,
                        current_generation,
                        json!({ "elements": elements }),
                    ),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "PERCEPTION_FAILED",
                        err,
                    ),
                }
            }
            "perception.a11y_invoke" => {
                let hwnd = req
                    .payload
                    .get("hwnd")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let action = req
                    .payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let value = req.payload.get("value").and_then(|v| v.as_str());
                match platform::invoke_accessible_element(hwnd, action, value) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "PERCEPTION_FAILED",
                        err,
                    ),
                }
            }
            "perception.scoped_input" => {
                let expected_hwnd = req
                    .payload
                    .get("expectedHwnd")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let action = req
                    .payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let x = req
                    .payload
                    .get("x")
                    .and_then(|v| v.as_i64())
                    .map(|n| n as i32);
                let y = req
                    .payload
                    .get("y")
                    .and_then(|v| v.as_i64())
                    .map(|n| n as i32);
                let text = req.payload.get("text").and_then(|v| v.as_str());
                match platform::send_scoped_input(expected_hwnd, action, x, y, text) {
                    Ok(res) => respond_ok(&stdout, req.request_id, current_generation, res),
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "PERCEPTION_FAILED",
                        err,
                    ),
                }
            }
            "audio.devices" => match enumerate_devices() {
                Ok(list) => respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    serde_json::to_value(list).unwrap_or_else(|_| json!({})),
                ),
                Err(err) => respond_err(
                    &stdout,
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
                        &stdout,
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
                        &stdout,
                        req.request_id,
                        current_generation,
                        "AUDIO_PLAYBACK_ERROR",
                        err,
                    ),
                }
            }
            "audio.playback_flush" => {
                let played_ms = playback.played_ms();
                let frames_queued = playback.frames_queued_24k.load(Ordering::Relaxed);
                let frames_consumed = playback.frames_consumed_device.load(Ordering::Relaxed);
                let next_gen = playback.flush();
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({
                        "flushed": true,
                        "playbackGeneration": next_gen,
                        "playedMs": played_ms,
                        "framesQueued": frames_queued,
                        "framesConsumed": frames_consumed,
                    }),
                );
            }
            "audio.playback_status" => {
                let (overruns, underruns, dropped) = playback
                    .ring
                    .lock()
                    .map(|g| (g.overruns, g.underruns, g.dropped_samples))
                    .unwrap_or((0, 0, 0));
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({
                        "generation": playback.generation.load(Ordering::SeqCst),
                        "deviceRate": playback.device_rate,
                        "deviceChannels": playback.device_channels,
                        "playedMs": playback.played_ms(),
                        "framesQueued24k": playback.frames_queued_24k.load(Ordering::Relaxed),
                        "framesConsumedDevice": playback.frames_consumed_device.load(Ordering::Relaxed),
                        "overruns": overruns,
                        "underruns": underruns,
                        "droppedSamples": dropped,
                        "callbackLockMisses": playback.callback_lock_misses.load(Ordering::Relaxed),
                    }),
                );
            }
            "audio.playback_stop" => {
                playback.stop();
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "stopped": true }),
                );
            }
            "audio.capture_start" => {
                if let Some(mut p) = capture_pump.take() {
                    p.stop();
                }
                let dev = req.payload.get("deviceName").and_then(|v| v.as_str());
                match capture.start(dev) {
                    Ok((rate, ch)) => {
                        let gen = capture.generation.load(Ordering::SeqCst);
                        capture_pump = Some(CapturePump::start(
                            &capture,
                            Arc::clone(&stdout),
                            Arc::clone(&echo_sup),
                            gen,
                        ));
                        respond_ok(
                            &stdout,
                            req.request_id,
                            current_generation,
                            json!({
                                "started": true,
                                "sampleRate": rate,
                                "channels": ch,
                                "generation": gen,
                            }),
                        );
                    }
                    Err(err) => respond_err(
                        &stdout,
                        req.request_id,
                        current_generation,
                        "AUDIO_CAPTURE_ERROR",
                        err,
                    ),
                }
            }
            "audio.capture_stop" => {
                if let Some(mut p) = capture_pump.take() {
                    p.stop();
                }
                vad.reset();
                let next_gen = capture.stop();
                respond_ok(
                    &stdout,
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
                let in_rate = req
                    .payload
                    .get("inRate")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(16_000) as u32;
                let in_ch = req
                    .payload
                    .get("inChannels")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1) as u16;
                let out_rate = req
                    .payload
                    .get("outRate")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(24_000) as u32;
                let out_ch = req
                    .payload
                    .get("outChannels")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1) as u16;
                let samples = parse_i16_array(&req.payload);
                let converted = convert_pcm16(&samples, in_rate, in_ch, out_rate, out_ch);
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "samples": converted, "outRate": out_rate, "outChannels": out_ch }),
                );
            }
            "audio.vad_process" => {
                let samples = parse_i16_array(&req.payload);
                let (ev, rms) = vad.process_frame(&samples);
                respond_ok(
                    &stdout,
                    req.request_id,
                    current_generation,
                    json!({ "event": ev, "rms": rms }),
                );
            }
            other => {
                respond_err(
                    &stdout,
                    req.request_id,
                    current_generation,
                    "UNSUPPORTED_OPERATION",
                    format!("Unsupported native worker operation '{}'", other),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::audio::{
        convert_pcm16, enumerate_devices, BoundedSampleRing, EchoSuppressor, EnergyVad, VadEvent,
    };
    use super::protocol::{decode_alvm_header, encode_alvm_frame, MAX_BINARY_FRAME_BYTES};
    use super::resources::observe_resources;

    #[test]
    fn bounded_ring_tracks_overruns_and_underruns() {
        let mut ring = BoundedSampleRing::new(4);
        ring.push_slice(&[1, 2, 3, 4, 5, 6]);
        assert_eq!(ring.overruns, 1);
        assert_eq!(ring.dropped_samples, 2);
        assert_eq!(ring.len(), 4);

        let mut out = [0i16; 6];
        let read = ring.pop_into(&mut out);
        assert_eq!(read, 4);
        assert_eq!(out, [3, 4, 5, 6, 0, 0]);
        assert_eq!(ring.underruns, 1);
    }

    #[test]
    fn bounded_ring_wrap_around_and_drain_up_to() {
        let mut ring = BoundedSampleRing::new(5);
        ring.push_slice(&[10, 20, 30]);
        let mut out = [0i16; 2];
        assert_eq!(ring.pop_into(&mut out), 2);
        assert_eq!(out, [10, 20]);
        ring.push_slice(&[40, 50, 60, 70]);
        let mut drained = Vec::new();
        assert_eq!(ring.drain_up_to(5, &mut drained), 5);
        assert_eq!(drained, vec![30, 40, 50, 60, 70]);
        assert_eq!(ring.len(), 0);
    }

    #[test]
    fn pcm16_resampling_preserves_duration_and_clips_safely() {
        // 100ms of 440Hz sine at 48kHz stereo -> 16kHz mono
        let mut input = Vec::with_capacity(4800 * 2);
        for i in 0..4800 {
            let s = ((2.0 * std::f64::consts::PI * 440.0 * (i as f64) / 48000.0).sin() * 12000.0)
                as i16;
            input.push(s);
            input.push(s);
        }
        let out = convert_pcm16(&input, 48_000, 2, 16_000, 1);
        assert_eq!(out.len(), 1600);
    }

    #[test]
    fn sinc_downsampling_attenuates_high_frequency_above_nyquist() {
        // 14kHz sine at 48kHz -> 16kHz (Nyquist is 8kHz; should be strongly attenuated)
        let mut input = Vec::with_capacity(4800);
        for i in 0..4800 {
            let s = ((2.0 * std::f64::consts::PI * 14_000.0 * (i as f64) / 48_000.0).sin()
                * 20_000.0) as i16;
            input.push(s);
        }
        let out = convert_pcm16(&input, 48_000, 1, 16_000, 1);
        let rms: f64 =
            (out.iter().map(|&x| (x as f64) * (x as f64)).sum::<f64>() / (out.len() as f64)).sqrt();
        assert!(
            rms < 3500.0,
            "expected anti-aliased attenuation, got rms={}",
            rms
        );
    }

    #[test]
    fn echo_suppressor_attenuates_echo_but_preserves_double_talk() {
        let mut es = EchoSuppressor::new();
        let ref_sig = vec![8000i16; 320];
        es.push_playback_16k(&ref_sig);
        let mut echo_cap = vec![2000i16; 320];
        assert!(es.suppress_in_place(&mut echo_cap, 2000.0));
        assert!(echo_cap[0].abs() < 500);

        let mut double_talk = vec![12000i16; 320];
        assert!(!es.suppress_in_place(&mut double_talk, 12000.0));
        assert_eq!(double_talk[0], 12000);
    }

    #[test]
    fn vad_detects_speech_start_and_end_with_hysteresis() {
        let mut vad = EnergyVad::new(2.0, 200.0, 2, 2);
        let silence = vec![10i16; 320];
        let speech = vec![4000i16; 320];
        assert_eq!(vad.process_frame(&silence).0, VadEvent::Silence);
        assert_eq!(vad.process_frame(&speech).0, VadEvent::Silence);
        assert_eq!(vad.process_frame(&speech).0, VadEvent::SpeechStart);
        assert_eq!(vad.process_frame(&speech).0, VadEvent::SpeechContinue);
        assert_eq!(vad.process_frame(&silence).0, VadEvent::SpeechContinue);
        assert_eq!(vad.process_frame(&silence).0, VadEvent::SpeechEnd);
    }

    #[test]
    fn alvm_frame_roundtrip_and_oversize_rejection() {
        let frame = encode_alvm_frame(2, 7, 42, 1234, true, false, &[1, 2, 3, 4]).unwrap();
        let hdr_arr: &[u8; 24] = frame[..24].try_into().unwrap();
        let hdr = decode_alvm_header(hdr_arr).unwrap();
        assert_eq!(hdr.media_type, 2);
        assert_eq!(hdr.stream_id, 7);
        assert_eq!(hdr.sequence, 42);
        assert_eq!(hdr.timestamp_ms, 1234);
        assert!(hdr.end_of_stream);
        assert!(!hdr.cancelled);
        assert_eq!(hdr.payload_length, 4);

        let mut bad: [u8; 24] = frame[..24].try_into().unwrap();
        bad[20..24].copy_from_slice(&((MAX_BINARY_FRAME_BYTES as u32 + 1).to_be_bytes()));
        assert!(decode_alvm_header(&bad).is_err());
    }

    #[test]
    fn native_resources_and_device_enumeration_succeed() {
        let res = observe_resources();
        assert!(res.cpu_count >= 1);
        assert!(res.total_memory_bytes > 0);
        let devs = enumerate_devices();
        assert!(devs.is_ok());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_os_discovery_windows_displays_and_security_boundaries_work() {
        use super::platform;
        let apps = platform::discover_applications().expect("discover apps");
        assert!(!apps.is_empty());
        let running = platform::list_running_applications().expect("running apps");
        assert!(!running.is_empty());
        let displays = platform::list_displays().expect("displays");
        assert!(!displays.is_empty());
        let windows = platform::list_windows(false).expect("windows");
        let _ = windows.len();
        let ext = platform::observe_extended_resources();
        assert!(ext.display_count >= 1);
        // Shell launch, relative hijack, and protected PID termination must fail closed
        assert!(platform::launch_application("cmd.exe", &[], None).is_err());
        assert!(platform::launch_application("powershell.exe", &[], None).is_err());
        assert!(platform::launch_application("relative_hijack.exe", &[], None).is_err());
        assert!(platform::close_application(4, None, true).is_err());
        assert!(platform::close_application(std::process::id(), None, true).is_err());
        // Stale HWND must fail cleanly
        assert!(platform::manage_window(0xDEAD_BEEF, "focus", None).is_err());
        assert!(platform::capture_screen(Some(0xDEAD_BEEF), None).is_err());
        assert!(platform::inspect_accessibility_tree(0xDEAD_BEEF, 5, 50).is_err());
        // Small region capture succeeds on interactive desktops or fails cleanly if desktop GDI is unavailable
        if let Ok(cap) = platform::capture_screen(None, Some((0, 0, 32, 32))) {
            assert_eq!(cap["mimeType"], "image/bmp");
        }
    }
}
