use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_IPC_MESSAGE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_BINARY_FRAME_BYTES: usize = 1024 * 1024;
pub const ALVM_MAGIC: &[u8; 4] = b"ALVM";
pub const ALVM_HEADER_BYTES: usize = 24;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct NativeRequest {
    pub protocol_version: u32,
    pub kind: String,
    pub request_id: String,
    pub generation: u64,
    pub operation: String,
    pub deadline_ms: u64,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct NativeCancel {
    pub protocol_version: u32,
    pub kind: String,
    pub request_id: String,
    pub generation: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeErrorBody {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeResponse {
    pub protocol_version: u32,
    pub kind: &'static str,
    pub request_id: String,
    pub generation: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<NativeErrorBody>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEvent {
    pub protocol_version: u32,
    pub kind: &'static str,
    pub generation: u64,
    pub event: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlvmHeader {
    pub version: u8,
    pub media_type: u8,
    pub end_of_stream: bool,
    pub cancelled: bool,
    pub stream_id: u32,
    pub sequence: u32,
    pub timestamp_ms: u32,
    pub payload_length: usize,
}

pub fn decode_alvm_header(header: &[u8; ALVM_HEADER_BYTES]) -> Result<AlvmHeader, String> {
    if &header[0..4] != ALVM_MAGIC {
        return Err("Invalid ALVM magic".to_string());
    }
    let version = header[4];
    if version != PROTOCOL_VERSION as u8 {
        return Err(format!("Unsupported ALVM version {}", version));
    }
    let payload_length =
        u32::from_be_bytes([header[20], header[21], header[22], header[23]]) as usize;
    if payload_length > MAX_BINARY_FRAME_BYTES {
        return Err(format!(
            "ALVM payload length {} exceeds max {}",
            payload_length, MAX_BINARY_FRAME_BYTES
        ));
    }
    let flags = header[6];
    Ok(AlvmHeader {
        version,
        media_type: header[5],
        end_of_stream: (flags & 0x01) != 0,
        cancelled: (flags & 0x02) != 0,
        stream_id: u32::from_be_bytes([header[8], header[9], header[10], header[11]]),
        sequence: u32::from_be_bytes([header[12], header[13], header[14], header[15]]),
        timestamp_ms: u32::from_be_bytes([header[16], header[17], header[18], header[19]]),
        payload_length,
    })
}

pub fn encode_alvm_frame(
    media_type: u8,
    stream_id: u32,
    sequence: u32,
    timestamp_ms: u32,
    end_of_stream: bool,
    cancelled: bool,
    payload: &[u8],
) -> Result<Vec<u8>, String> {
    if payload.len() > MAX_BINARY_FRAME_BYTES {
        return Err(format!(
            "ALVM payload {} exceeds max {}",
            payload.len(),
            MAX_BINARY_FRAME_BYTES
        ));
    }
    let mut out = Vec::with_capacity(ALVM_HEADER_BYTES + payload.len());
    out.extend_from_slice(ALVM_MAGIC);
    out.push(PROTOCOL_VERSION as u8);
    out.push(media_type);
    let flags = (if end_of_stream { 0x01 } else { 0 }) | (if cancelled { 0x02 } else { 0 });
    out.push(flags);
    out.push(0);
    out.extend_from_slice(&stream_id.to_be_bytes());
    out.extend_from_slice(&sequence.to_be_bytes());
    out.extend_from_slice(&timestamp_ms.to_be_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}
