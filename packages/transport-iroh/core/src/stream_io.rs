use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::{Connection, SendStream};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::task::JoinHandle;

use crate::framing::{
    decode_datagram_frame, encode_datagram_frame, extract_stream_seq, truncate_close_reason,
    write_frame, FrameIoError, CLOSE_CODE_MSG_TOO_BIG, CLOSE_CODE_NORMAL,
};

pub const CLOSE_DRAIN_TIMEOUT: Duration = Duration::from_millis(1500);
pub const PEER_CLOSE_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
pub const CONTROL_CHANNEL_CAP: usize = 256;
pub const TELEMETRY_RING_CAP: usize = 32;
pub const MAX_TRACKED_STREAM_SEQ_KEYS: usize = 2048;

/// Bounded FIFO tracker for per-stream `seq` values to prevent unbounded memory growth
/// when peers emit frames across dynamic `channelId`/`streamId` combinations.
pub struct BoundedSeqTracker {
    cap: usize,
    last_seq: HashMap<String, u64>,
    order: VecDeque<String>,
}

impl BoundedSeqTracker {
    pub fn new(cap: usize) -> Self {
        let cap = cap.max(1);
        Self {
            cap,
            last_seq: HashMap::with_capacity(cap.min(256)),
            order: VecDeque::with_capacity(cap.min(256)),
        }
    }

    /// Returns `true` if `seq` is strictly newer than the tracked sequence (or unseen),
    /// updating the map and evicting the oldest key when capacity is reached.
    pub fn accept(&mut self, key: String, seq: u64) -> bool {
        if let Some(prev) = self.last_seq.get_mut(&key) {
            if seq <= *prev {
                return false;
            }
            *prev = seq;
            return true;
        }
        while self.last_seq.len() >= self.cap {
            if let Some(oldest) = self.order.pop_front() {
                self.last_seq.remove(&oldest);
            } else {
                break;
            }
        }
        self.order.push_back(key.clone());
        self.last_seq.insert(key, seq);
        true
    }

    pub fn len(&self) -> usize {
        self.last_seq.len()
    }

    pub fn is_empty(&self) -> bool {
        self.last_seq.is_empty()
    }
}

pub enum WriterCommand {
    Frame {
        payload: String,
        ack: oneshot::Sender<Result<(), String>>,
    },
    FlushAndFinish {
        ack: oneshot::Sender<()>,
    },
}

pub async fn resolve_reader_close_reason(conn: &Connection, err: FrameIoError) -> String {
    if let Some(existing) = conn.close_reason() {
        return existing.to_string();
    }
    if matches!(err, FrameIoError::Eof | FrameIoError::Io(_)) {
        if let Ok(peer_err) = tokio::time::timeout(PEER_CLOSE_WAIT_TIMEOUT, conn.closed()).await {
            return peer_err.to_string();
        }
    }
    let code = match err {
        FrameIoError::TooLarge(_) => CLOSE_CODE_MSG_TOO_BIG,
        FrameIoError::Eof => CLOSE_CODE_NORMAL,
        _ => 1007,
    };
    let msg = err.to_string();
    if conn.close_reason().is_none() {
        conn.close(code.into(), &truncate_close_reason(&msg));
    }
    msg
}

pub fn push_telemetry_bounded(
    queue: &Arc<StdMutex<VecDeque<String>>>,
    notify: &Arc<Notify>,
    payload: String,
) {
    {
        let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
        while q.len() >= TELEMETRY_RING_CAP {
            q.pop_front();
        }
        q.push_back(payload);
    }
    notify.notify_one();
}

async fn send_telemetry_payload(
    conn: &Connection,
    send_stream: &mut SendStream,
    payload: &str,
    max_frame_bytes: usize,
) -> Result<(), ()> {
    if let Some(max_dgram) = conn.max_datagram_size() {
        if payload.len() <= max_dgram {
            if let Ok(bytes) = encode_datagram_frame(payload, max_frame_bytes) {
                if conn.send_datagram(bytes).is_ok() {
                    return Ok(());
                }
            }
        }
    }
    write_frame(send_stream, payload, max_frame_bytes)
        .await
        .map_err(|_| ())
}

async fn handle_writer_cmd(
    cmd: WriterCommand,
    send_stream: &mut SendStream,
    conn: &Connection,
    max_frame_bytes: usize,
    finished: &mut bool,
) -> bool {
    match cmd {
        WriterCommand::Frame { payload, ack } => {
            match write_frame(send_stream, &payload, max_frame_bytes).await {
                Ok(()) => {
                    let _ = ack.send(Ok(()));
                    false
                }
                Err(err) => {
                    let msg = err.to_string();
                    let code = match err {
                        FrameIoError::TooLarge(_) => CLOSE_CODE_MSG_TOO_BIG,
                        _ => 1007,
                    };
                    if conn.close_reason().is_none() {
                        conn.close(code.into(), &truncate_close_reason(&msg));
                    }
                    let _ = ack.send(Err(msg));
                    true
                }
            }
        }
        WriterCommand::FlushAndFinish { ack } => {
            let _ = send_stream.finish();
            *finished = true;
            let _ = tokio::time::timeout(CLOSE_DRAIN_TIMEOUT, send_stream.stopped()).await;
            let _ = ack.send(());
            true
        }
    }
}

/// Spawns a priority writer loop that strictly prefers `control_rx` over bounded drop-oldest
/// `telemetry_queue`, sending small telemetry payloads as QUIC datagrams with stream fallback.
pub fn spawn_priority_writer(
    conn: Connection,
    mut send_stream: SendStream,
    mut control_rx: mpsc::Receiver<WriterCommand>,
    telemetry_queue: Arc<StdMutex<VecDeque<String>>>,
    telemetry_notify: Arc<Notify>,
    max_frame_bytes: usize,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut finished = false;
        loop {
            let next_telem = {
                let mut q = telemetry_queue.lock().unwrap_or_else(|e| e.into_inner());
                q.pop_front()
            };
            if let Some(payload) = next_telem {
                if let Ok(cmd) = control_rx.try_recv() {
                    telemetry_queue
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push_front(payload);
                    if handle_writer_cmd(cmd, &mut send_stream, &conn, max_frame_bytes, &mut finished)
                        .await
                    {
                        break;
                    }
                    continue;
                }
                if send_telemetry_payload(&conn, &mut send_stream, &payload, max_frame_bytes)
                    .await
                    .is_err()
                {
                    break;
                }
                continue;
            }

            tokio::select! {
                biased;
                maybe_cmd = control_rx.recv() => {
                    let Some(cmd) = maybe_cmd else { break; };
                    if handle_writer_cmd(cmd, &mut send_stream, &conn, max_frame_bytes, &mut finished).await {
                        break;
                    }
                }
                _ = telemetry_notify.notified() => {}
            }
        }
        if !finished {
            let _ = send_stream.finish();
        }
    })
}

/// Spawns a concurrent QUIC datagram reader delivering decoded telemetry frames
/// while dropping out-of-order stale `stream:data` frames (`seq <= last_seq`).
pub fn spawn_datagram_reader<F>(
    conn: Connection,
    max_frame_bytes: usize,
    on_payload: F,
) -> JoinHandle<()>
where
    F: Fn(String) + Send + Sync + 'static,
{
    tokio::spawn(async move {
        let mut seq_tracker = BoundedSeqTracker::new(MAX_TRACKED_STREAM_SEQ_KEYS);
        while let Ok(bytes) = conn.read_datagram().await {
            let Ok(payload) = decode_datagram_frame(&bytes, max_frame_bytes) else {
                continue;
            };
            if let Some((key, seq)) = extract_stream_seq(&payload) {
                if !seq_tracker.accept(key, seq) {
                    continue;
                }
            }
            on_payload(payload);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_seq_tracker_drops_stale_and_evicts_oldest_fifo() {
        let mut tracker = BoundedSeqTracker::new(3);
        assert!(tracker.is_empty());

        assert!(tracker.accept("ch1:s1".to_string(), 10));
        assert!(!tracker.accept("ch1:s1".to_string(), 10));
        assert!(!tracker.accept("ch1:s1".to_string(), 9));
        assert!(tracker.accept("ch1:s1".to_string(), 11));
        assert_eq!(tracker.len(), 1);

        assert!(tracker.accept("ch2:s1".to_string(), 1));
        assert!(tracker.accept("ch3:s1".to_string(), 1));
        assert_eq!(tracker.len(), 3);

        // Inserting a 4th distinct key evicts oldest ("ch1:s1") while keeping map capped at 3
        assert!(tracker.accept("ch4:s1".to_string(), 1));
        assert_eq!(tracker.len(), 3);

        // Remaining keys still enforce monotonic seq
        assert!(!tracker.accept("ch2:s1".to_string(), 1));
        assert!(tracker.accept("ch2:s1".to_string(), 2));

        // Evicted key can be re-accepted fresh with seq=1 and evicts "ch2:s1"
        assert!(tracker.accept("ch1:s1".to_string(), 1));
        assert_eq!(tracker.len(), 3);
    }

    #[test]
    fn bounded_seq_tracker_respects_default_cap_under_churn() {
        let mut tracker = BoundedSeqTracker::new(MAX_TRACKED_STREAM_SEQ_KEYS);
        for i in 0..(MAX_TRACKED_STREAM_SEQ_KEYS + 500) {
            assert!(tracker.accept(format!("dyn-{i}:telemetry"), 1));
            assert!(tracker.len() <= MAX_TRACKED_STREAM_SEQ_KEYS);
        }
        assert_eq!(tracker.len(), MAX_TRACKED_STREAM_SEQ_KEYS);
    }
}
