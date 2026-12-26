use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::Connection;
use iroh::Endpoint;
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify, RwLock};
use tokio::task::{AbortHandle, JoinHandle};

use crate::endpoint::{
    bind_endpoint, inspect_connection_path, normalize_peer_id, parse_relay_mode,
    ConnectionPathInfo, ParsedRelayMode,
};
use crate::framing::CLOSE_CODE_NORMAL;
use crate::ticket::{decode_ticket, ticket_to_endpoint_addr};
use crate::tunnel_reconnect::{
    spawn_accept_loop, spawn_reconnect_supervisor, AcceptLoopArgs, ReconnectSupervisorArgs,
};
use crate::tunnel_server::{DEFAULT_IDLE_TIMEOUT_MS, TCP_TUNNEL_ALPN};

pub const DEFAULT_MAX_CLIENT_TUNNEL_STREAMS: usize = 128;
pub const DEFAULT_MAX_FORBIDDEN_RETRIES: u32 = 3;

#[derive(Debug, Clone)]
pub struct TunnelClientConfig {
    pub secret_key_hex: String,
    pub ticket: String,
    pub local_host: Option<String>,
    pub local_port: Option<u32>,
    pub relay_mode: Option<String>,
    pub relay_urls: Option<Vec<String>>,
    pub reconnect: Option<bool>,
    pub reconnect_initial_delay_ms: Option<u32>,
    pub reconnect_max_delay_ms: Option<u32>,
    pub max_reconnect_attempts: Option<u32>,
    pub idle_timeout_ms: Option<u32>,
    pub max_concurrent_streams: Option<u32>,
    pub stop_on_forbidden: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct TunnelClientInfo {
    pub local_endpoint_id: String,
    pub remote_endpoint_id: String,
    pub local_host: String,
    pub local_port: u32,
}

#[derive(Debug, Clone)]
pub struct TunnelClientEvent {
    /// `"connected"` | `"reconnecting"` | `"stopped"` | `"error"`
    pub kind: String,
    pub attempt: Option<u32>,
    pub reason: Option<String>,
}

pub trait TunnelClientEventSink: Send + Sync + 'static {
    fn on_event(&self, event: TunnelClientEvent);
}

pub fn is_terminal_auth_close_reason(reason: &str) -> bool {
    reason.contains("PEER_REVOKED")
        || reason.contains("PEER_NOT_ALLOWED")
        || reason.contains("TUNNEL_TARGET_FORBIDDEN")
        || reason.contains("TUNNEL_TARGET_REVOKED")
}

#[derive(Default)]
pub(crate) struct ClientStreamHandles {
    pub handles: HashMap<u64, AbortHandle>,
}

impl ClientStreamHandles {
    pub fn abort_all(&mut self) -> Vec<AbortHandle> {
        self.handles.drain().map(|(_, h)| h).collect()
    }
}

pub(crate) struct ClientStreamGuard {
    pub map: Arc<StdMutex<ClientStreamHandles>>,
    pub id: u64,
}

impl Drop for ClientStreamGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        guard.handles.remove(&self.id);
    }
}

pub struct IrohTunnelClient {
    secret_key_hex: String,
    ticket: String,
    local_host: IpAddr,
    local_port: u16,
    relay_mode: ParsedRelayMode,
    reconnect: bool,
    reconnect_initial_delay: Duration,
    reconnect_max_delay: Duration,
    max_reconnect_attempts: Option<u32>,
    idle_timeout: Duration,
    max_concurrent_streams: usize,
    stop_on_forbidden: bool,
    sink: Arc<Mutex<Option<Arc<dyn TunnelClientEventSink>>>>,
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    active_conn: Arc<RwLock<Option<Connection>>>,
    accept_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    monitor_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    client_streams: Arc<StdMutex<ClientStreamHandles>>,
    next_stream_id: Arc<AtomicU64>,
    conn_ready_notify: Arc<Notify>,
    drop_notify: Arc<Notify>,
    stop_notify: Arc<Notify>,
    stopping: Arc<AtomicBool>,
}

impl IrohTunnelClient {
    pub fn new(options: TunnelClientConfig) -> Result<Self, String> {
        let relay_mode = parse_relay_mode(options.relay_mode.as_deref(), options.relay_urls)?;
        let raw_host = options
            .local_host
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let local_host = IpAddr::from_str(raw_host.trim())
            .map_err(|e| format!("Invalid localHost '{raw_host}': {e}"))?;
        if !local_host.is_loopback() {
            return Err(format!(
                "NON_LOOPBACK_HOST_FORBIDDEN: localHost must be a loopback address (e.g. 127.0.0.1 or ::1), got '{raw_host}'"
            ));
        }
        let raw_port = options.local_port.unwrap_or(0);
        if raw_port > u16::MAX as u32 {
            return Err(format!("localPort must be between 0 and 65535, got {raw_port}"));
        }
        let initial_ms = options.reconnect_initial_delay_ms.unwrap_or(200).max(10) as u64;
        let max_ms = options
            .reconnect_max_delay_ms
            .unwrap_or(5_000)
            .max(initial_ms as u32) as u64;
        let idle_ms = options
            .idle_timeout_ms
            .map(|v| v as u64)
            .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS);
        if idle_ms == 0 {
            return Err("idleTimeoutMs must be > 0".to_string());
        }
        let max_concurrent_streams = options
            .max_concurrent_streams
            .map(|v| v as usize)
            .unwrap_or(DEFAULT_MAX_CLIENT_TUNNEL_STREAMS);
        if max_concurrent_streams == 0 {
            return Err("maxConcurrentStreams must be > 0".to_string());
        }

        Ok(Self {
            secret_key_hex: options.secret_key_hex,
            ticket: options.ticket,
            local_host,
            local_port: raw_port as u16,
            relay_mode,
            reconnect: options.reconnect.unwrap_or(true),
            reconnect_initial_delay: Duration::from_millis(initial_ms),
            reconnect_max_delay: Duration::from_millis(max_ms),
            max_reconnect_attempts: options.max_reconnect_attempts,
            idle_timeout: Duration::from_millis(idle_ms),
            max_concurrent_streams,
            stop_on_forbidden: options.stop_on_forbidden.unwrap_or(false),
            sink: Arc::new(Mutex::new(None)),
            endpoint: Arc::new(Mutex::new(None)),
            active_conn: Arc::new(RwLock::new(None)),
            accept_task: Arc::new(Mutex::new(None)),
            monitor_task: Arc::new(Mutex::new(None)),
            client_streams: Arc::new(StdMutex::new(ClientStreamHandles::default())),
            next_stream_id: Arc::new(AtomicU64::new(1)),
            conn_ready_notify: Arc::new(Notify::new()),
            drop_notify: Arc::new(Notify::new()),
            stop_notify: Arc::new(Notify::new()),
            stopping: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn set_event_sink(&self, sink: Arc<dyn TunnelClientEventSink>) -> Result<(), String> {
        let mut guard = self
            .sink
            .try_lock()
            .map_err(|_| "Tunnel client callback slot busy".to_string())?;
        *guard = Some(sink);
        Ok(())
    }

    pub async fn start(&self) -> Result<TunnelClientInfo, String> {
        if self.endpoint.lock().await.is_some() {
            return Err("IrohTunnelClient is already started".to_string());
        }
        let sink = self.sink.lock().await.as_ref().cloned();
        let ticket_data = decode_ticket(&self.ticket)?;
        let (relay_disabled, custom_relay_urls) = match &self.relay_mode {
            ParsedRelayMode::Default => (false, None),
            ParsedRelayMode::Disabled => (true, None),
            ParsedRelayMode::Custom(urls) => (false, Some(urls.as_slice())),
        };
        let (addr, alpn) = ticket_to_endpoint_addr(&ticket_data, relay_disabled, custom_relay_urls)?;
        let alpn_str = String::from_utf8_lossy(&alpn).to_string();
        if alpn_str != TCP_TUNNEL_ALPN {
            return Err(format!(
                "INVALID_TUNNEL_ALPN: expected '{TCP_TUNNEL_ALPN}', got '{alpn_str}'"
            ));
        }
        let remote_endpoint_id = normalize_peer_id(&addr.id.to_string());
        self.stopping.store(false, Ordering::SeqCst);

        let listener = TcpListener::bind(SocketAddr::new(self.local_host, self.local_port))
            .await
            .map_err(|e| format!("Failed to bind local TCP listener: {e}"))?;
        let bound_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to read bound local addr: {e}"))?;

        let endpoint =
            bind_endpoint(&self.secret_key_hex, vec![alpn.clone()], &self.relay_mode, None).await?;
        if self.stopping.load(Ordering::SeqCst) {
            endpoint.close().await;
            return Err("IrohTunnelClient stopped during start".to_string());
        }
        let local_endpoint_id = normalize_peer_id(&endpoint.addr().id.to_string());

        let initial_conn = match endpoint.connect(addr.clone(), &alpn).await {
            Ok(c) => c,
            Err(e) => {
                let err_str = e.to_string();
                if is_terminal_auth_close_reason(&err_str)
                    && !self.reconnect
                    && !self.stop_on_forbidden
                {
                    endpoint.close().await;
                    if let Some(cb) = sink.as_ref() {
                        cb.on_event(TunnelClientEvent {
                            kind: "stopped".to_string(),
                            attempt: None,
                            reason: Some(err_str),
                        });
                    }
                    return Ok(TunnelClientInfo {
                        local_endpoint_id,
                        remote_endpoint_id,
                        local_host: bound_addr.ip().to_string(),
                        local_port: bound_addr.port() as u32,
                    });
                }
                endpoint.close().await;
                if is_terminal_auth_close_reason(&err_str) && self.stop_on_forbidden {
                    if let Some(cb) = sink.as_ref() {
                        cb.on_event(TunnelClientEvent {
                            kind: "stopped".to_string(),
                            attempt: None,
                            reason: Some(err_str.clone()),
                        });
                    }
                }
                return Err(format!("iroh tunnel connect failed: {err_str}"));
            }
        };
        if self.stop_on_forbidden {
            // Post-handshake server hooks (`PEER_NOT_ALLOWED`) and tunnel target checks
            // (`TUNNEL_TARGET_FORBIDDEN`) close the connection right after 1-RTT. Wait a
            // short RTT-scaled window so unauthorized initial dials fail with Err(...)
            // instead of returning a dead handle as Ok(...).
            let early_close = if let Some(existing) = initial_conn.close_reason() {
                Some(existing.to_string())
            } else {
                let rtt_ms = inspect_connection_path(&initial_conn)
                    .map(|p| p.rtt_ms)
                    .unwrap_or(15.0);
                let settle_ms = ((rtt_ms * 3.0).ceil() as u64).clamp(60, 300);
                tokio::select! {
                    reason = initial_conn.closed() => Some(reason.to_string()),
                    _ = self.stop_notify.notified() => None,
                    _ = tokio::time::sleep(Duration::from_millis(settle_ms)) => {
                        initial_conn.close_reason().map(|r| r.to_string())
                    }
                }
            };
            if let Some(reason_str) = early_close {
                if is_terminal_auth_close_reason(&reason_str) {
                    endpoint.close().await;
                    if let Some(cb) = sink.as_ref() {
                        cb.on_event(TunnelClientEvent {
                            kind: "stopped".to_string(),
                            attempt: None,
                            reason: Some(reason_str.clone()),
                        });
                    }
                    return Err(format!("iroh tunnel connect failed: {reason_str}"));
                }
                if !self.reconnect {
                    endpoint.close().await;
                    return Err(format!("iroh tunnel connect failed: {reason_str}"));
                }
            }
        }
        if self.stopping.load(Ordering::SeqCst) {
            if initial_conn.close_reason().is_none() {
                initial_conn.close(CLOSE_CODE_NORMAL.into(), b"STOPPED_DURING_START");
            }
            endpoint.close().await;
            return Err("IrohTunnelClient stopped during start".to_string());
        }

        *self.endpoint.lock().await = Some(endpoint.clone());
        *self.active_conn.write().await = Some(initial_conn.clone());
        self.conn_ready_notify.notify_waiters();
        if let Some(cb) = sink.as_ref() {
            cb.on_event(TunnelClientEvent {
                kind: "connected".to_string(),
                attempt: Some(0),
                reason: None,
            });
        }

        *self.accept_task.lock().await = Some(spawn_accept_loop(AcceptLoopArgs {
            listener,
            active_conn: self.active_conn.clone(),
            conn_ready: self.conn_ready_notify.clone(),
            drop_notify: self.drop_notify.clone(),
            stop_notify: self.stop_notify.clone(),
            stopping: self.stopping.clone(),
            client_streams: self.client_streams.clone(),
            next_stream_id: self.next_stream_id.clone(),
            idle_timeout: self.idle_timeout,
            max_concurrent_streams: self.max_concurrent_streams,
        }));
        *self.monitor_task.lock().await = Some(spawn_reconnect_supervisor(ReconnectSupervisorArgs {
            endpoint,
            addr,
            alpn,
            initial_conn,
            active_conn: self.active_conn.clone(),
            conn_ready: self.conn_ready_notify.clone(),
            drop_notify: self.drop_notify.clone(),
            stop_notify: self.stop_notify.clone(),
            stopping: self.stopping.clone(),
            reconnect: self.reconnect,
            initial_delay: self.reconnect_initial_delay,
            max_delay: self.reconnect_max_delay,
            max_attempts: self.max_reconnect_attempts,
            stop_on_forbidden: self.stop_on_forbidden,
            sink,
        }));

        Ok(TunnelClientInfo {
            local_endpoint_id,
            remote_endpoint_id,
            local_host: bound_addr.ip().to_string(),
            local_port: bound_addr.port() as u32,
        })
    }

    pub async fn is_connected(&self) -> bool {
        self.active_conn
            .read()
            .await
            .as_ref()
            .map(|c| c.close_reason().is_none())
            .unwrap_or(false)
    }

    pub async fn get_path_info(&self) -> Option<ConnectionPathInfo> {
        self.active_conn.read().await.as_ref().and_then(inspect_connection_path)
    }

    pub async fn network_change(&self) {
        if let Some(endpoint) = self.endpoint.lock().await.clone() {
            endpoint.network_change().await;
        }
    }

    pub async fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.stop_notify.notify_waiters();
        self.conn_ready_notify.notify_waiters();
        if let Some(task) = self.accept_task.lock().await.take() { task.abort(); }
        if let Some(task) = self.monitor_task.lock().await.take() { task.abort(); }
        for h in self.client_streams.lock().unwrap_or_else(|e| e.into_inner()).abort_all() {
            h.abort();
        }
        if let Some(conn) = self.active_conn.write().await.take() {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"CLIENT_STOPPED");
            }
        }
        if let Some(ep) = self.endpoint.lock().await.take() { ep.close().await; }
        let _ = self.sink.lock().await.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_cfg(host: &str) -> TunnelClientConfig {
        TunnelClientConfig {
            secret_key_hex: "11".repeat(32),
            ticket: "dummy".to_string(),
            local_host: Some(host.to_string()),
            local_port: Some(0),
            relay_mode: Some("disabled".to_string()),
            relay_urls: None,
            reconnect: Some(true),
            reconnect_initial_delay_ms: None,
            reconnect_max_delay_ms: None,
            max_reconnect_attempts: None,
            idle_timeout_ms: None,
            max_concurrent_streams: None,
            stop_on_forbidden: Some(true),
        }
    }

    #[test]
    fn enforces_loopback_local_host_strictly() {
        assert!(IrohTunnelClient::new(base_cfg("127.0.0.1")).is_ok());
        assert!(IrohTunnelClient::new(base_cfg("::1")).is_ok());
        for forbidden in ["0.0.0.0", "::", "192.168.1.10", "10.0.0.5"] {
            let err = IrohTunnelClient::new(base_cfg(forbidden)).err().unwrap();
            assert!(
                err.contains("NON_LOOPBACK_HOST_FORBIDDEN"),
                "expected loopback rejection for {forbidden}, got {err}"
            );
        }
    }

    struct NoopServerSink;
    impl crate::server::ServerEventSink for NoopServerSink {
        fn on_control_event(&self, _event: crate::server::ServerEvent) {}
        fn on_telemetry_event(&self, _event: crate::server::ServerEvent) {}
    }

    struct RecordingClientSink {
        events: Arc<StdMutex<Vec<TunnelClientEvent>>>,
    }
    impl TunnelClientEventSink for RecordingClientSink {
        fn on_event(&self, event: TunnelClientEvent) {
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(event);
        }
    }

    #[tokio::test]
    async fn start_returns_err_on_initial_peer_not_allowed_and_missing_target_when_stop_on_forbidden()
    {
        use crate::server::{IrohServer, IrohServerConfig};
        use crate::ticket::parse_secret_key_hex;

        let server_key = "11".repeat(32);
        let server = IrohServer::new(IrohServerConfig {
            secret_key_hex: server_key,
            alpn: None,
            relay_mode: Some("disabled".to_string()),
            relay_urls: None,
            allowed_peer_ids: None,
            allow_any_peer: Some(false),
            max_frame_bytes: None,
            tunnel_enabled: Some(true),
            tunnel_alpn: None,
            tunnel_max_streams_per_peer: None,
            tunnel_idle_timeout_ms: None,
            peer_tunnel_targets: None,
        })
        .unwrap();
        server.set_event_sink(Arc::new(NoopServerSink)).unwrap();
        let server_info = server.start().await.unwrap();
        let tunnel_ticket = server_info.tunnel_ticket.clone().unwrap();

        // 1. Unlisted peer with stop_on_forbidden=true fails start() with PEER_NOT_ALLOWED
        let stranger_key = "22".repeat(32);
        let stranger = IrohTunnelClient::new(TunnelClientConfig {
            secret_key_hex: stranger_key,
            ticket: tunnel_ticket.clone(),
            local_host: Some("127.0.0.1".to_string()),
            local_port: Some(0),
            relay_mode: Some("disabled".to_string()),
            relay_urls: None,
            reconnect: Some(true),
            reconnect_initial_delay_ms: Some(50),
            reconnect_max_delay_ms: Some(200),
            max_reconnect_attempts: None,
            idle_timeout_ms: None,
            max_concurrent_streams: None,
            stop_on_forbidden: Some(true),
        })
        .unwrap();
        let events = Arc::new(StdMutex::new(Vec::new()));
        stranger
            .set_event_sink(Arc::new(RecordingClientSink {
                events: events.clone(),
            }))
            .unwrap();
        let err = stranger.start().await.unwrap_err();
        assert!(
            err.contains("PEER_NOT_ALLOWED"),
            "expected PEER_NOT_ALLOWED error, got: {err}"
        );
        assert!(!stranger.is_connected().await);
        {
            let recorded = events.lock().unwrap();
            assert!(
                !recorded.iter().any(|e| e.kind == "connected"),
                "unauthorized peer must never emit connected event: {recorded:?}"
            );
            assert!(
                recorded.iter().any(|e| e.kind == "stopped"),
                "expected stopped event on initial auth rejection: {recorded:?}"
            );
        }
        stranger.stop().await;

        // 2. Allowed peer without a tunnel target fails start() with TUNNEL_TARGET_FORBIDDEN
        let no_target_key = "33".repeat(32);
        let no_target_id = parse_secret_key_hex(&no_target_key)
            .unwrap()
            .public()
            .to_string()
            .to_lowercase();
        server.allow_peer(&no_target_id).await.unwrap();

        let no_target = IrohTunnelClient::new(TunnelClientConfig {
            secret_key_hex: no_target_key.clone(),
            ticket: tunnel_ticket.clone(),
            local_host: Some("127.0.0.1".to_string()),
            local_port: Some(0),
            relay_mode: Some("disabled".to_string()),
            relay_urls: None,
            reconnect: Some(true),
            reconnect_initial_delay_ms: Some(50),
            reconnect_max_delay_ms: Some(200),
            max_reconnect_attempts: None,
            idle_timeout_ms: None,
            max_concurrent_streams: None,
            stop_on_forbidden: Some(true),
        })
        .unwrap();
        let target_err = no_target.start().await.unwrap_err();
        assert!(
            target_err.contains("TUNNEL_TARGET_FORBIDDEN"),
            "expected TUNNEL_TARGET_FORBIDDEN error, got: {target_err}"
        );
        assert!(!no_target.is_connected().await);
        no_target.stop().await;

        // 3. Allowed peer WITH a tunnel target succeeds and reports is_connected() == true
        server
            .set_peer_tunnel_target(&no_target_id, 43080)
            .await
            .unwrap();
        let authorized = IrohTunnelClient::new(TunnelClientConfig {
            secret_key_hex: no_target_key,
            ticket: tunnel_ticket,
            local_host: Some("127.0.0.1".to_string()),
            local_port: Some(0),
            relay_mode: Some("disabled".to_string()),
            relay_urls: None,
            reconnect: Some(true),
            reconnect_initial_delay_ms: Some(50),
            reconnect_max_delay_ms: Some(200),
            max_reconnect_attempts: None,
            idle_timeout_ms: None,
            max_concurrent_streams: None,
            stop_on_forbidden: Some(true),
        })
        .unwrap();
        let info = authorized.start().await.unwrap();
        assert_eq!(info.local_host, "127.0.0.1");
        assert!(info.local_port > 0);
        assert!(authorized.is_connected().await);
        authorized.stop().await;
        server.stop().await;
    }
}
