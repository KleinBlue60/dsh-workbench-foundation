use std::collections::HashSet;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use iroh::endpoint::{
    presets, AfterHandshakeOutcome, Connection, EndpointHooks, QuicTransportConfig, VarInt,
};
use iroh::{Endpoint, RelayMap, RelayMode, RelayUrl};
use tokio::sync::RwLock;

use crate::framing::CLOSE_CODE_FORBIDDEN;
use crate::pair::{PairingWindowState, PAIRING_ALPN};
use crate::ticket::parse_secret_key_hex;

/// Bounded QUIC stream receive window (2 MiB) to prevent per-stream OOM.
pub const QUIC_STREAM_RECEIVE_WINDOW_BYTES: u32 = 2 * 1024 * 1024;
/// Bounded QUIC connection receive window (8 MiB) to prevent per-peer OOM.
pub const QUIC_CONN_RECEIVE_WINDOW_BYTES: u32 = 8 * 1024 * 1024;
pub const QUIC_MAX_CONCURRENT_BIDI_STREAMS: u32 = 128;
pub const QUIC_MAX_CONCURRENT_UNI_STREAMS: u32 = 128;
pub const QUIC_DATAGRAM_BUFFER_BYTES: usize = 256 * 1024;

pub fn normalize_peer_id(peer_id: &str) -> String {
    peer_id.trim().to_lowercase()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedRelayMode {
    Default,
    Disabled,
    Custom(Vec<String>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ConnectionPathInfo {
    /// `"direct"` or `"relay"`
    pub path_kind: String,
    pub rtt_ms: f64,
}

pub fn inspect_connection_path(conn: &Connection) -> Option<ConnectionPathInfo> {
    let paths = conn.paths();
    let selected = paths
        .iter()
        .find(|p| p.is_selected())
        .or_else(|| paths.iter().next())?;
    let path_kind = if selected.is_relay() {
        "relay".to_string()
    } else {
        "direct".to_string()
    };
    let rtt_ms = selected.rtt().as_secs_f64() * 1000.0;
    Some(ConnectionPathInfo { path_kind, rtt_ms })
}

pub fn parse_relay_mode(
    relay_mode: Option<&str>,
    relay_urls: Option<Vec<String>>,
) -> Result<ParsedRelayMode, String> {
    match relay_mode.unwrap_or("default") {
        "default" => Ok(ParsedRelayMode::Default),
        "disabled" => {
            if let Some(urls) = relay_urls {
                if urls.iter().any(|u| !u.trim().is_empty()) {
                    return Err("relayUrls cannot be set when relayMode is 'disabled'".to_string());
                }
            }
            Ok(ParsedRelayMode::Disabled)
        }
        "custom" => {
            let raw_urls = relay_urls.unwrap_or_default();
            if raw_urls.is_empty() {
                return Err(
                    "relayUrls must be a non-empty array when relayMode is 'custom'".to_string(),
                );
            }
            let mut validated = Vec::with_capacity(raw_urls.len());
            for raw in raw_urls {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err("relayUrls entries must not be empty".to_string());
                }
                if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
                    return Err(format!(
                        "Invalid relayUrl scheme (expected http:// or https://): {trimmed}"
                    ));
                }
                RelayUrl::from_str(trimmed)
                    .map_err(|e| format!("Invalid relayUrl '{trimmed}': {e}"))?;
                validated.push(trimmed.to_string());
            }
            RelayMap::try_from_iter(validated.iter().map(String::as_str))
                .map_err(|e| format!("Failed to construct custom RelayMap: {e}"))?;
            Ok(ParsedRelayMode::Custom(validated))
        }
        other => Err(format!("Unsupported relayMode: {other}")),
    }
}

/// Builds a bounded `QuicTransportConfig` with strict stream/connection receive windows
/// and RFC 9221 datagram buffers. All connections enforce strict 1-RTT (never `into_0rtt()`).
pub fn build_quic_transport_config() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        .stream_receive_window(VarInt::from_u32(QUIC_STREAM_RECEIVE_WINDOW_BYTES))
        .receive_window(VarInt::from_u32(QUIC_CONN_RECEIVE_WINDOW_BYTES))
        .max_concurrent_bidi_streams(VarInt::from_u32(QUIC_MAX_CONCURRENT_BIDI_STREAMS))
        .max_concurrent_uni_streams(VarInt::from_u32(QUIC_MAX_CONCURRENT_UNI_STREAMS))
        .datagram_receive_buffer_size(Some(QUIC_DATAGRAM_BUFFER_BYTES))
        .datagram_send_buffer_size(QUIC_DATAGRAM_BUFFER_BYTES)
        .build()
}

/// `EndpointHooks` installed on server endpoints to block unlisted peers at the
/// QUIC post-handshake boundary and gate `workbench/pair/v1` behind an active 60s window.
#[derive(Debug, Clone)]
pub struct PeerAllowlistHook {
    allow_any_peer: bool,
    allowed_peers: Arc<RwLock<HashSet<String>>>,
    pairing_state: Arc<PairingWindowState>,
}

impl PeerAllowlistHook {
    pub fn new(
        allow_any_peer: bool,
        allowed_peers: Arc<RwLock<HashSet<String>>>,
        pairing_state: Arc<PairingWindowState>,
    ) -> Self {
        Self {
            allow_any_peer,
            allowed_peers,
            pairing_state,
        }
    }
}

impl EndpointHooks for PeerAllowlistHook {
    fn after_handshake<'a>(
        &'a self,
        conn: &'a Connection,
    ) -> impl std::future::Future<Output = AfterHandshakeOutcome> + Send + 'a {
        async move {
            if conn.alpn() == PAIRING_ALPN.as_bytes() {
                if self.pairing_state.is_window_open() {
                    return AfterHandshakeOutcome::Accept;
                }
                return AfterHandshakeOutcome::Reject {
                    error_code: CLOSE_CODE_FORBIDDEN.into(),
                    reason: b"PAIRING_WINDOW_CLOSED".to_vec(),
                };
            }

            if self.allow_any_peer {
                return AfterHandshakeOutcome::Accept;
            }
            let remote_id = normalize_peer_id(&conn.remote_id().to_string());
            let allowed = self.allowed_peers.read().await;
            if allowed.contains(&remote_id) {
                AfterHandshakeOutcome::Accept
            } else {
                AfterHandshakeOutcome::Reject {
                    error_code: CLOSE_CODE_FORBIDDEN.into(),
                    reason: b"PEER_NOT_ALLOWED".to_vec(),
                }
            }
        }
    }
}

/// Binds an iroh 1.7 endpoint with bounded `QuicTransportConfig` and optional server hooks.
/// Strictly 1-RTT: this crate never invokes `into_0rtt()`.
pub async fn bind_endpoint(
    secret_key_hex: &str,
    alpns: Vec<Vec<u8>>,
    relay_mode: &ParsedRelayMode,
    hook: Option<PeerAllowlistHook>,
) -> Result<Endpoint, String> {
    let secret_key = parse_secret_key_hex(secret_key_hex)?;
    let transport_cfg = build_quic_transport_config();

    let endpoint = match relay_mode {
        ParsedRelayMode::Disabled => {
            let mut b = Endpoint::builder(presets::Minimal)
                .secret_key(secret_key)
                .relay_mode(RelayMode::Disabled)
                .transport_config(transport_cfg)
                .alpns(alpns);
            if let Some(h) = hook {
                b = b.hooks(h);
            }
            b.bind()
                .await
                .map_err(|e| format!("Failed to bind local iroh endpoint: {e}"))?
        }
        ParsedRelayMode::Default => {
            let mut b = Endpoint::builder(presets::N0)
                .secret_key(secret_key)
                .transport_config(transport_cfg)
                .alpns(alpns);
            if let Some(h) = hook {
                b = b.hooks(h);
            }
            let ep = b
                .bind()
                .await
                .map_err(|e| format!("Failed to bind iroh endpoint: {e}"))?;
            let _ = tokio::time::timeout(Duration::from_secs(5), ep.online()).await;
            ep
        }
        ParsedRelayMode::Custom(urls) => {
            let relay_map = RelayMap::try_from_iter(urls.iter().map(String::as_str))
                .map_err(|e| format!("Failed to construct custom RelayMap: {e}"))?;
            let mut b = Endpoint::builder(presets::Minimal)
                .secret_key(secret_key)
                .relay_mode(RelayMode::Custom(relay_map))
                .transport_config(transport_cfg)
                .alpns(alpns);
            if let Some(h) = hook {
                b = b.hooks(h);
            }
            let ep = b
                .bind()
                .await
                .map_err(|e| format!("Failed to bind custom-relay iroh endpoint: {e}"))?;
            let _ = tokio::time::timeout(Duration::from_secs(5), ep.online()).await;
            ep
        }
    };
    Ok(endpoint)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_mode_validation_is_fail_closed() {
        assert_eq!(parse_relay_mode(None, None).unwrap(), ParsedRelayMode::Default);
        assert_eq!(
            parse_relay_mode(Some("disabled"), None).unwrap(),
            ParsedRelayMode::Disabled
        );
        assert!(parse_relay_mode(Some("disabled"), Some(vec!["https://a.test".into()])).is_err());
        assert!(parse_relay_mode(Some("custom"), None).is_err());
        assert!(parse_relay_mode(Some("custom"), Some(vec![])).is_err());
        assert!(parse_relay_mode(Some("custom"), Some(vec!["ftp://a.test".into()])).is_err());
        assert!(parse_relay_mode(Some("unknown"), None).is_err());
    }

    #[test]
    fn transport_config_builds_with_bounded_windows() {
        let _cfg = build_quic_transport_config();
    }
}
