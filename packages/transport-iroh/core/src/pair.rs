use std::collections::{HashSet, VecDeque};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use iroh::endpoint::Connection;
use serde::{Deserialize, Serialize};

use crate::endpoint::{bind_endpoint, normalize_peer_id, ParsedRelayMode};
use crate::framing::{
    read_frame, truncate_close_reason, write_frame, CLOSE_CODE_FORBIDDEN, CLOSE_CODE_NORMAL,
};
use crate::ticket::{decode_ticket, ticket_to_endpoint_addr};

/// Dedicated rate-limited pairing ALPN, strictly isolated from `workbench/v2` and `workbench/tcp-tunnel/v1`.
pub const PAIRING_ALPN: &str = "workbench/pair/v1";
pub const DEFAULT_PAIRING_WINDOW_SECS: u64 = 60;
pub const MAX_PAIRING_FRAME_BYTES: usize = 1024;
pub const MAX_PAIRING_ATTEMPTS_PER_WINDOW: u32 = 16;
const MAX_PENDING_PAIRINGS: usize = 64;
const MAX_CONSUMED_TOKENS: usize = 256;
const PAIRING_IO_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingRecord {
    pub endpoint_id: String,
    pub label: Option<String>,
    pub received_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRequestFrame {
    pub v: u8,
    pub token: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingResponseFrame {
    pub ok: bool,
    pub code: String,
    #[serde(default)]
    pub endpoint_id: Option<String>,
}

#[derive(Debug)]
struct PairingInner {
    active_token: Option<String>,
    expires_at: Option<Instant>,
    attempts_in_window: u32,
    max_attempts: u32,
    consumed_order: VecDeque<String>,
    consumed_tokens: HashSet<String>,
    pending: Vec<PendingPairingRecord>,
}

#[derive(Debug)]
pub struct PairingWindowState {
    inner: StdMutex<PairingInner>,
}

impl Default for PairingWindowState {
    fn default() -> Self {
        Self::new(MAX_PAIRING_ATTEMPTS_PER_WINDOW)
    }
}

impl PairingWindowState {
    pub fn new(max_attempts: u32) -> Self {
        Self {
            inner: StdMutex::new(PairingInner {
                active_token: None,
                expires_at: None,
                attempts_in_window: 0,
                max_attempts: max_attempts.max(1),
                consumed_order: VecDeque::new(),
                consumed_tokens: HashSet::new(),
                pending: Vec::new(),
            }),
        }
    }

    pub fn open_window(&self, token: String, ttl: Duration) -> Result<(), String> {
        let trimmed = token.trim().to_string();
        if trimmed.len() < 8 || trimmed.len() > 256 {
            return Err("Pairing token length must be between 8 and 256 chars".to_string());
        }
        if ttl.is_zero() || ttl > Duration::from_secs(300) {
            return Err("Pairing window TTL must be within 1ms..=300s".to_string());
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_token = Some(trimmed);
        guard.expires_at = Some(Instant::now() + ttl);
        guard.attempts_in_window = 0;
        Ok(())
    }

    pub fn close_window(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_token = None;
        guard.expires_at = None;
        guard.attempts_in_window = 0;
    }

    pub fn is_window_open(&self) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::check_window_open_locked(&mut guard)
    }

    fn check_window_open_locked(inner: &mut PairingInner) -> bool {
        match (&inner.active_token, inner.expires_at) {
            (Some(_), Some(exp)) if Instant::now() < exp => true,
            (Some(_), Some(_)) => {
                inner.active_token = None;
                inner.expires_at = None;
                false
            }
            _ => false,
        }
    }

    pub fn try_consume_attempt(&self) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !Self::check_window_open_locked(&mut guard) {
            return false;
        }
        if guard.attempts_in_window >= guard.max_attempts {
            return false;
        }
        guard.attempts_in_window += 1;
        true
    }

    pub fn verify_and_record(
        &self,
        remote_endpoint_id: &str,
        req: PairingRequestFrame,
    ) -> Result<PendingPairingRecord, &'static str> {
        if req.v != 1 {
            return Err("UNSUPPORTED_PAIRING_VERSION");
        }
        let provided = req.token.trim();
        if provided.is_empty() {
            return Err("INVALID_PAIRING_TOKEN");
        }

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.consumed_tokens.contains(provided) {
            return Err("TICKET_REPLAYED");
        }
        if !Self::check_window_open_locked(&mut guard) {
            return Err("TICKET_EXPIRED");
        }
        let expected = match guard.active_token.as_deref() {
            Some(tok) => tok,
            None => return Err("TICKET_EXPIRED"),
        };
        if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
            return Err("INVALID_PAIRING_TOKEN");
        }

        // Single-use token: consume immediately and close active window
        let consumed = guard.active_token.take().unwrap_or_default();
        guard.expires_at = None;
        if guard.consumed_tokens.insert(consumed.clone()) {
            guard.consumed_order.push_back(consumed);
            while guard.consumed_order.len() > MAX_CONSUMED_TOKENS {
                if let Some(oldest) = guard.consumed_order.pop_front() {
                    guard.consumed_tokens.remove(&oldest);
                }
            }
        }

        let norm_id = normalize_peer_id(remote_endpoint_id);
        let label = req
            .label
            .map(|l| l.trim().chars().take(64).collect::<String>())
            .filter(|l| !l.is_empty());
        let record = PendingPairingRecord {
            endpoint_id: norm_id.clone(),
            label,
            received_at_ms: now_epoch_ms(),
        };
        guard.pending.retain(|p| p.endpoint_id != norm_id);
        if guard.pending.len() >= MAX_PENDING_PAIRINGS {
            guard.pending.remove(0);
        }
        guard.pending.push(record.clone());
        Ok(record)
    }

    pub fn list_pending(&self) -> Vec<PendingPairingRecord> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.pending.clone()
    }

    pub fn take_pending(&self, endpoint_id: &str) -> Option<PendingPairingRecord> {
        let norm = normalize_peer_id(endpoint_id);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let pos = guard.pending.iter().position(|p| p.endpoint_id == norm)?;
        Some(guard.pending.remove(pos))
    }

    pub fn clear_pending(&self, endpoint_id: &str) {
        let _ = self.take_pending(endpoint_id);
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Handles a single incoming connection on `workbench/pair/v1`:
/// reads at most one <= 1 KiB pairing proof frame, verifies and records the verified
/// `remoteEndpointId` into `pending_pairings`, replies once, and closes immediately.
pub async fn handle_pairing_connection(
    conn: Connection,
    remote_id: String,
    state: std::sync::Arc<PairingWindowState>,
) {
    if !state.try_consume_attempt() {
        if conn.close_reason().is_none() {
            conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PAIRING_RATE_LIMITED");
        }
        return;
    }

    let (mut send_stream, mut recv_stream) =
        match tokio::time::timeout(PAIRING_IO_TIMEOUT, conn.accept_bi()).await {
            Ok(Ok(pair)) => pair,
            _ => {
                if conn.close_reason().is_none() {
                    conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PAIRING_TIMEOUT");
                }
                return;
            }
        };

    let raw = match tokio::time::timeout(
        PAIRING_IO_TIMEOUT,
        read_frame(&mut recv_stream, MAX_PAIRING_FRAME_BYTES),
    )
    .await
    {
        Ok(Ok(payload)) => payload,
        _ => {
            let resp = PairingResponseFrame {
                ok: false,
                code: "PAIRING_FRAME_INVALID".to_string(),
                endpoint_id: None,
            };
            if let Ok(json) = serde_json::to_string(&resp) {
                let _ = write_frame(&mut send_stream, &json, MAX_PAIRING_FRAME_BYTES).await;
                let _ = send_stream.finish();
                let _ = tokio::time::timeout(Duration::from_millis(300), send_stream.stopped()).await;
            }
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PAIRING_FRAME_INVALID");
            }
            return;
        }
    };

    let resp = match serde_json::from_str::<PairingRequestFrame>(&raw) {
        Ok(req) => match state.verify_and_record(&remote_id, req) {
            Ok(rec) => PairingResponseFrame {
                ok: true,
                code: "PAIRING_PENDING_APPROVAL".to_string(),
                endpoint_id: Some(rec.endpoint_id),
            },
            Err(code) => PairingResponseFrame {
                ok: false,
                code: code.to_string(),
                endpoint_id: None,
            },
        },
        Err(_) => PairingResponseFrame {
            ok: false,
            code: "PAIRING_PAYLOAD_INVALID".to_string(),
            endpoint_id: None,
        },
    };

    if let Ok(json) = serde_json::to_string(&resp) {
        let _ = write_frame(&mut send_stream, &json, MAX_PAIRING_FRAME_BYTES).await;
        let _ = send_stream.finish();
        let _ = tokio::time::timeout(Duration::from_millis(500), send_stream.stopped()).await;
    }

    let close_code = if resp.ok {
        CLOSE_CODE_NORMAL
    } else {
        CLOSE_CODE_FORBIDDEN
    };
    if conn.close_reason().is_none() {
        conn.close(close_code.into(), &truncate_close_reason(&resp.code));
    }
}

/// Client-side helper submitting a single <= 1 KiB ticket proof over `workbench/pair/v1`
/// (strict 1-RTT — never 0-RTT).
pub async fn submit_pairing_proof(
    secret_key_hex: &str,
    pairing_ticket: &str,
    token: &str,
    label: Option<String>,
    relay_mode: &ParsedRelayMode,
) -> Result<PairingResponseFrame, String> {
    let ticket_data = decode_ticket(pairing_ticket)?;
    if ticket_data.alpn != PAIRING_ALPN {
        return Err(format!(
            "INVALID_PAIRING_ALPN: expected '{PAIRING_ALPN}', got '{}'",
            ticket_data.alpn
        ));
    }
    let (relay_disabled, custom_urls) = match relay_mode {
        ParsedRelayMode::Default => (false, None),
        ParsedRelayMode::Disabled => (true, None),
        ParsedRelayMode::Custom(urls) => (false, Some(urls.as_slice())),
    };
    let (addr, alpn) = ticket_to_endpoint_addr(&ticket_data, relay_disabled, custom_urls)?;

    let endpoint = bind_endpoint(secret_key_hex, vec![alpn.clone()], relay_mode, None).await?;
    let result = async {
        let conn = endpoint
            .connect(addr, &alpn)
            .await
            .map_err(|e| format!("Pairing connect failed: {e}"))?;
        let (mut send_stream, mut recv_stream) = conn
            .open_bi()
            .await
            .map_err(|e| format!("Pairing open_bi failed: {e}"))?;
        let req = PairingRequestFrame {
            v: 1,
            token: token.trim().to_string(),
            label,
        };
        let payload =
            serde_json::to_string(&req).map_err(|e| format!("Serialize pairing req: {e}"))?;
        write_frame(&mut send_stream, &payload, MAX_PAIRING_FRAME_BYTES)
            .await
            .map_err(|e| format!("Send pairing proof failed: {e}"))?;
        let _ = send_stream.finish();

        let raw_resp = tokio::time::timeout(
            PAIRING_IO_TIMEOUT,
            read_frame(&mut recv_stream, MAX_PAIRING_FRAME_BYTES),
        )
        .await
        .map_err(|_| "Pairing response timeout".to_string())?
        .map_err(|e| format!("Read pairing response failed: {e}"))?;
        let parsed: PairingResponseFrame = serde_json::from_str(&raw_resp)
            .map_err(|e| format!("Invalid pairing response JSON: {e}"))?;
        if conn.close_reason().is_none() {
            conn.close(CLOSE_CODE_NORMAL.into(), b"PAIRING_DONE");
        }
        Ok(parsed)
    }
    .await;

    endpoint.close().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_window_enforces_single_use_replay_and_expiry() {
        let state = PairingWindowState::new(3);
        assert!(!state.is_window_open());

        state
            .open_window("tok-secret-123456".to_string(), Duration::from_secs(60))
            .unwrap();
        assert!(state.is_window_open());

        // Wrong token fails without consuming the active token
        let err = state
            .verify_and_record(
                "AABBCC",
                PairingRequestFrame {
                    v: 1,
                    token: "wrong-token".to_string(),
                    label: None,
                },
            )
            .unwrap_err();
        assert_eq!(err, "INVALID_PAIRING_TOKEN");
        assert!(state.is_window_open());

        // Valid token records pending pairing and closes window
        let rec = state
            .verify_and_record(
                "AABBCC",
                PairingRequestFrame {
                    v: 1,
                    token: "tok-secret-123456".to_string(),
                    label: Some("Xiaomi 13 Ultra".to_string()),
                },
            )
            .unwrap();
        assert_eq!(rec.endpoint_id, "aabbcc");
        assert_eq!(rec.label.as_deref(), Some("Xiaomi 13 Ultra"));
        assert!(!state.is_window_open());
        assert_eq!(state.list_pending().len(), 1);

        // Replay of the same token returns TICKET_REPLAYED
        let replay = state
            .verify_and_record(
                "DDEEFF",
                PairingRequestFrame {
                    v: 1,
                    token: "tok-secret-123456".to_string(),
                    label: None,
                },
            )
            .unwrap_err();
        assert_eq!(replay, "TICKET_REPLAYED");
    }

    #[test]
    fn pairing_window_rate_limits_attempts() {
        let state = PairingWindowState::new(2);
        state
            .open_window("tok-rate-limit-1".to_string(), Duration::from_secs(60))
            .unwrap();
        assert!(state.try_consume_attempt());
        assert!(state.try_consume_attempt());
        assert!(!state.try_consume_attempt());
    }
}
