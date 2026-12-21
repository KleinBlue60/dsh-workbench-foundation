use iroh::endpoint::{RecvStream, SendStream};
use tokio::io::AsyncWriteExt;

pub const DEFAULT_MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const CLOSE_CODE_NORMAL: u32 = 1000;
pub const CLOSE_CODE_GOING_AWAY: u32 = 1001;
pub const CLOSE_CODE_MSG_TOO_BIG: u32 = 1009;
pub const CLOSE_CODE_FORBIDDEN: u32 = 403;

#[derive(Debug)]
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

/// Writes a single length-prefixed UTF-8 frame: `[u32 BE len][utf8 bytes]`.
pub async fn write_frame(
    send: &mut SendStream,
    payload: &str,
    max_frame_bytes: usize,
) -> Result<(), FrameIoError> {
    let bytes = payload.as_bytes();
    if bytes.is_empty() {
        return Err(FrameIoError::Empty);
    }
    if bytes.len() > max_frame_bytes {
        return Err(FrameIoError::TooLarge(bytes.len()));
    }
    let len = u32::try_from(bytes.len()).map_err(|_| FrameIoError::TooLarge(bytes.len()))?;
    let header = len.to_be_bytes();
    send.write_all(&header)
        .await
        .map_err(|e| FrameIoError::Io(e.to_string()))?;
    send.write_all(bytes)
        .await
        .map_err(|e| FrameIoError::Io(e.to_string()))?;
    send.flush()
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
