use bytes::Bytes;
use iroh::endpoint::{RecvStream, SendStream};
use serde::Deserialize;

pub const DEFAULT_MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const CLOSE_CODE_NORMAL: u32 = 1000;
pub const CLOSE_CODE_GOING_AWAY: u32 = 1001;
pub const CLOSE_CODE_MSG_TOO_BIG: u32 = 1009;
pub const CLOSE_CODE_FORBIDDEN: u32 = 403;

/// Delivery priority for workbench frames over QUIC.
/// - `Control`: reliable ordered P0 bidirectional stream (never dropped).
/// - `Telemetry`: bounded drop-oldest queue; prefers QUIC unreliable datagrams (RFC 9221)
///   when payload fits `max_datagram_size()`, with graceful stream fallback.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FramePriority {
    #[default]
    Control,
    Telemetry,
}

pub fn parse_priority(raw: Option<&str>) -> Result<FramePriority, String> {
    match raw.map(str::trim) {
        None | Some("") | Some("control") => Ok(FramePriority::Control),
        Some("telemetry") => Ok(FramePriority::Telemetry),
        Some(other) => Err(format!(
            "Unsupported frame priority '{other}' (expected 'control' or 'telemetry')"
        )),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum FrameIoError {
    Eof,
    TooLarge(usize),
    Empty,
    InvalidUtf8,
    Io(String),
}

impl std::fmt::Display for FrameIoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameIoError::Eof => write!(f, "stream EOF"),
            FrameIoError::TooLarge(n) => write!(f, "frame exceeds maxFrameBytes ({n})"),
            FrameIoError::Empty => write!(f, "empty frame is forbidden"),
            FrameIoError::InvalidUtf8 => write!(f, "frame payload is not valid UTF-8"),
            FrameIoError::Io(msg) => write!(f, "I/O error: {msg}"),
        }
    }
}

impl std::error::Error for FrameIoError {}

/// Encodes a single length-prefixed UTF-8 frame into a single contiguous buffer:
/// `[u32 BE len][utf8 bytes]`.
pub fn encode_length_prefixed_frame(
    payload: &str,
    max_frame_bytes: usize,
) -> Result<Vec<u8>, FrameIoError> {
    let bytes = payload.as_bytes();
    if bytes.is_empty() {
        return Err(FrameIoError::Empty);
    }
    if bytes.len() > max_frame_bytes {
        return Err(FrameIoError::TooLarge(bytes.len()));
    }
    let len = u32::try_from(bytes.len()).map_err(|_| FrameIoError::TooLarge(bytes.len()))?;
    let mut coalesced = Vec::with_capacity(4 + bytes.len());
    coalesced.extend_from_slice(&len.to_be_bytes());
    coalesced.extend_from_slice(bytes);
    Ok(coalesced)
}

/// Writes a single length-prefixed UTF-8 frame using ONE coalesced write (4B header + payload).
pub async fn write_frame(
    send: &mut SendStream,
    payload: &str,
    max_frame_bytes: usize,
) -> Result<(), FrameIoError> {
    let coalesced = encode_length_prefixed_frame(payload, max_frame_bytes)?;
    send.write_all(&coalesced)
        .await
        .map_err(|e| FrameIoError::Io(e.to_string()))?;
    Ok(())
}

/// Reads a single length-prefixed UTF-8 frame, enforcing `max_frame_bytes` BEFORE allocation.
pub async fn read_frame(
    recv: &mut RecvStream,
    max_frame_bytes: usize,
) -> Result<String, FrameIoError> {
    let mut header = [0u8; 4];
    match recv.read_exact(&mut header).await {
        Ok(()) => {}
        Err(iroh::endpoint::ReadExactError::FinishedEarly(_)) => return Err(FrameIoError::Eof),
        Err(e) => return Err(FrameIoError::Io(e.to_string())),
    }

    let len = u32::from_be_bytes(header) as usize;
    if len == 0 {
        return Err(FrameIoError::Empty);
    }
    if len > max_frame_bytes {
        return Err(FrameIoError::TooLarge(len));
    }

    let mut buf = vec![0u8; len];
    match recv.read_exact(&mut buf).await {
        Ok(()) => {}
        Err(iroh::endpoint::ReadExactError::FinishedEarly(_)) => return Err(FrameIoError::Eof),
        Err(e) => return Err(FrameIoError::Io(e.to_string())),
    }

    String::from_utf8(buf).map_err(|_| FrameIoError::InvalidUtf8)
}

/// Validates and packs a UTF-8 frame for QUIC unreliable datagram transmission (RFC 9221).
pub fn encode_datagram_frame(
    payload: &str,
    max_frame_bytes: usize,
) -> Result<Bytes, FrameIoError> {
    let bytes = payload.as_bytes();
    if bytes.is_empty() {
        return Err(FrameIoError::Empty);
    }
    if bytes.len() > max_frame_bytes {
        return Err(FrameIoError::TooLarge(bytes.len()));
    }
    Ok(Bytes::copy_from_slice(bytes))
}

/// Decodes an incoming QUIC unreliable datagram payload, enforcing bounds and valid UTF-8.
pub fn decode_datagram_frame(
    data: &[u8],
    max_frame_bytes: usize,
) -> Result<String, FrameIoError> {
    if data.is_empty() {
        return Err(FrameIoError::Empty);
    }
    if data.len() > max_frame_bytes {
        return Err(FrameIoError::TooLarge(data.len()));
    }
    std::str::from_utf8(data)
        .map(str::to_owned)
        .map_err(|_| FrameIoError::InvalidUtf8)
}

#[derive(Debug, Deserialize)]
struct StreamSeqHeader<'a> {
    #[serde(rename = "type", borrow)]
    frame_type: Option<&'a str>,
    #[serde(rename = "channelId", borrow)]
    channel_id: Option<&'a str>,
    #[serde(rename = "streamId", borrow)]
    stream_id: Option<&'a str>,
    seq: Option<u64>,
}

/// Extracts `(stream_key, seq)` for `stream:data` frames to enable receiver-side stale datagram drop
/// without allocating a `serde_json::Value` tree for the payload body.
pub fn extract_stream_seq(payload: &str) -> Option<(String, u64)> {
    let header: StreamSeqHeader<'_> = serde_json::from_str(payload).ok()?;
    if header.frame_type? != "stream:data" {
        return None;
    }
    let channel_id = header.channel_id?;
    let stream_id = header.stream_id?;
    let seq = header.seq?;
    Some((format!("{channel_id}:{stream_id}"), seq))
}

pub fn truncate_close_reason(reason: &str) -> Vec<u8> {
    let bytes = reason.as_bytes();
    if bytes.len() <= 120 {
        return bytes.to_vec();
    }
    let mut end = 120;
    while end > 0 && (bytes[end] & 0xc0) == 0x80 {
        end -= 1;
    }
    bytes[..end].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesced_frame_encodes_4byte_be_len_plus_payload() {
        let out = encode_length_prefixed_frame(r#"{"type":"ping","ts":1}"#, 1024).unwrap();
        let expected_len = r#"{"type":"ping","ts":1}"#.len() as u32;
        assert_eq!(&out[..4], &expected_len.to_be_bytes());
        assert_eq!(&out[4..], r#"{"type":"ping","ts":1}"#.as_bytes());
    }

    #[test]
    fn rejects_empty_and_oversized_frames() {
        assert_eq!(
            encode_length_prefixed_frame("", 1024).unwrap_err(),
            FrameIoError::Empty
        );
        assert_eq!(
            encode_length_prefixed_frame("12345", 4).unwrap_err(),
            FrameIoError::TooLarge(5)
        );
        assert_eq!(
            decode_datagram_frame(&[], 1024).unwrap_err(),
            FrameIoError::Empty
        );
        assert_eq!(
            decode_datagram_frame(&[0xff, 0xfe], 1024).unwrap_err(),
            FrameIoError::InvalidUtf8
        );
    }

    #[test]
    fn parses_priority_and_stream_seq() {
        assert_eq!(parse_priority(None).unwrap(), FramePriority::Control);
        assert_eq!(
            parse_priority(Some("control")).unwrap(),
            FramePriority::Control
        );
        assert_eq!(
            parse_priority(Some("telemetry")).unwrap(),
            FramePriority::Telemetry
        );
        assert!(parse_priority(Some("invalid")).is_err());

        let frame = r#"{"type":"stream:data","channelId":"c1","streamId":"arm.telemetry","seq":42}"#;
        assert_eq!(
            extract_stream_seq(frame),
            Some(("c1:arm.telemetry".to_string(), 42))
        );
        assert_eq!(extract_stream_seq(r#"{"type":"ping","ts":1}"#), None);
    }

    #[test]
    fn stream_seq_header_borrows_fields_and_skips_nested_payload() {
        let frame = r#"{"payload":{"nested":[1,2,3],"escaped":"line1\n\"quoted\"","blob":"abcdef"},"type":"stream:data","channelId":"ch-9","streamId":"imu.raw","seq":9001,"encoding":"json"}"#;
        let header: StreamSeqHeader<'_> = serde_json::from_str(frame).unwrap();
        assert_eq!(header.frame_type, Some("stream:data"));
        assert_eq!(header.channel_id, Some("ch-9"));
        assert_eq!(header.stream_id, Some("imu.raw"));
        assert_eq!(header.seq, Some(9001));
        assert_eq!(
            extract_stream_seq(frame),
            Some(("ch-9:imu.raw".to_string(), 9001))
        );
        // Rejects missing fields, wrong types, negative seq, and non-stream:data frames
        assert_eq!(
            extract_stream_seq(r#"{"type":"stream:data","channelId":"c1","seq":1}"#),
            None
        );
        assert_eq!(
            extract_stream_seq(r#"{"type":"stream:data","channelId":"c1","streamId":"s1","seq":-5}"#),
            None
        );
        assert_eq!(
            extract_stream_seq(r#"{"type":"rpc:req","channelId":"c1","streamId":"s1","seq":1}"#),
            None
        );
        assert_eq!(extract_stream_seq("{not-json"), None);
    }

    #[test]
    fn truncates_close_reason_on_utf8_boundary() {
        let multi = "急停".repeat(40); // 240 bytes
        let out = truncate_close_reason(&multi);
        assert!(out.len() <= 120);
        assert!(std::str::from_utf8(&out).is_ok());
    }
}
