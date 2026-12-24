use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::Endpoint;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, RwLock};
use tokio::task::{AbortHandle, JoinHandle};

use crate::framing::{CLOSE_CODE_FORBIDDEN, CLOSE_CODE_GOING_AWAY, CLOSE_CODE_NORMAL};
use crate::ticket::{decode_ticket, ticket_to_endpoint_addr};
use crate::{bind_endpoint, normalize_peer_id, parse_relay_mode, ParsedRelayMode};

pub const TCP_TUNNEL_ALPN: &str = "workbench/tcp-tunnel/v1";
pub const TUNNEL_STREAM_VERSION: u8 = 0x01;
pub const DEFAULT_MAX_STREAMS_PER_PEER: u32 = 64;
pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 300_000;
pub const CLOSE_CODE_IDLE_TIMEOUT: u32 = 408;
pub const CLOSE_CODE_TOO_MANY_STREAMS: u32 = 429;

const STREAM_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const STREAM_PUMP_BUF_SIZE: usize = 32 * 1024;
const TUNNEL_CONNECT_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeTunnelTargetEntry {
    pub endpoint_id: String,
    pub target_port: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeTunnelClientOptions {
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
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeTunnelClientInfo {
    pub local_endpoint_id: String,
    pub remote_endpoint_id: String,
    pub local_host: String,
    pub local_port: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeTunnelClientEvent {
    /// "connected" | "reconnecting" | "stopped" | "error"
    pub kind: String,
    pub attempt: Option<u32>,
    pub reason: Option<String>,
}

type TunnelClientTsfn = ThreadsafeFunction<
    NativeTunnelClientEvent,
    (),
    NativeTunnelClientEvent,
    Status,
    false,
    true,
>;

pub fn validate_tunnel_port(port: u32) -> Result<u16> {
    if port == 0 || port > u16::MAX as u32 {
        return Err(Error::from_reason(format!(
            "INVALID_TUNNEL_PORT: port must be between 1 and 65535, got {port}"
        )));
    }
    Ok(port as u16)
}

pub struct TunnelConnEntry {
    pub remote_id: String,
    pub conn: Connection,
}

#[derive(Default)]
pub struct TunnelStreamsState {
    pub counts: HashMap<String, usize>,
    pub handles: HashMap<String, HashMap<u64, AbortHandle>>,
    pub generations: HashMap<String, u64>,
}

pub struct TunnelServerState {
    pub enabled: bool,
    pub alpn: String,
    pub max_streams_per_peer: usize,
    pub idle_timeout: Duration,
    pub peer_targets: Arc<RwLock<HashMap<String, u16>>>,
    pub conns: Arc<RwLock<HashMap<u32, TunnelConnEntry>>>,
    pub streams_state: Arc<StdMutex<TunnelStreamsState>>,
    pub next_stream_id: Arc<AtomicU64>,
}

impl TunnelServerState {
    pub fn new(
        enabled: bool,
        alpn: String,
        max_streams_per_peer: usize,
        idle_timeout: Duration,
        initial_targets: HashMap<String, u16>,
    ) -> Self {
        Self {
            enabled,
            alpn,
            max_streams_per_peer,
            idle_timeout,
            peer_targets: Arc::new(RwLock::new(initial_targets)),
            conns: Arc::new(RwLock::new(HashMap::new())),
            streams_state: Arc::new(StdMutex::new(TunnelStreamsState::default())),
            next_stream_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn clone_shared(&self) -> Self {
        Self {
            enabled: self.enabled,
            alpn: self.alpn.clone(),
            max_streams_per_peer: self.max_streams_per_peer,
            idle_timeout: self.idle_timeout,
            peer_targets: self.peer_targets.clone(),
            conns: self.conns.clone(),
            streams_state: self.streams_state.clone(),
            next_stream_id: self.next_stream_id.clone(),
        }
    }

    pub fn active_stream_count(&self, peer_id: &str) -> usize {
        let state = self
            .streams_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *state.counts.get(peer_id).unwrap_or(&0)
    }

    pub fn abort_peer_streams(&self, peer_id: &str) -> Vec<AbortHandle> {
        let mut state = self
            .streams_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let next_gen = state.generations.get(peer_id).copied().unwrap_or(0) + 1;
        state.generations.insert(peer_id.to_string(), next_gen);
        match state.handles.remove(peer_id) {
            Some(map) => map.into_values().collect(),
            None => Vec::new(),
        }
    }

    pub fn abort_all_streams(&self) -> Vec<AbortHandle> {
        let mut state = self
            .streams_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        let keys: Vec<String> = state.handles.keys().cloned().collect();
        for k in keys {
            let next_gen = state.generations.get(&k).copied().unwrap_or(0) + 1;
            state.generations.insert(k.clone(), next_gen);
            if let Some(map) = state.handles.remove(&k) {
                out.extend(map.into_values());
            }
        }
        out
    }

    fn try_reserve_slot(&self, peer_id: &str) -> Option<(u64, u64)> {
        let mut state = self
            .streams_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let cur = state.counts.get(peer_id).copied().unwrap_or(0);
        if cur >= self.max_streams_per_peer {
            return None;
        }
        let stream_id = self.next_stream_id.fetch_add(1, Ordering::Relaxed);
        let gen = state.generations.get(peer_id).copied().unwrap_or(0);
        state.counts.insert(peer_id.to_string(), cur + 1);
        Some((stream_id, gen))
    }

    fn register_abort_handle(&self, peer_id: &str, stream_id: u64, gen: u64, handle: AbortHandle) {
        let mut state = self
            .streams_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let cur_gen = state.generations.get(peer_id).copied().unwrap_or(0);
        if cur_gen != gen {
            handle.abort();
            return;
        }
        state
            .handles
            .entry(peer_id.to_string())
            .or_default()
            .insert(stream_id, handle);
    }
}

struct StreamSlotGuard {
    state: Arc<StdMutex<TunnelStreamsState>>,
    peer_id: String,
    stream_id: u64,
}

impl Drop for StreamSlotGuard {
    fn drop(&mut self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(peer_handles) = state.handles.get_mut(&self.peer_id) {
            peer_handles.remove(&self.stream_id);
            if peer_handles.is_empty() {
                state.handles.remove(&self.peer_id);
            }
        }
        if let Some(count) = state.counts.get_mut(&self.peer_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                state.counts.remove(&self.peer_id);
            }
        }
    }
}

pub async fn pump_bidirectional(
    mut quic_send: SendStream,
    mut quic_recv: RecvStream,
    tcp: TcpStream,
    idle_timeout: Duration,
) {
    let _ = tcp.set_nodelay(true);
    let (mut tcp_read, mut tcp_write) = tcp.into_split();
    let mut c2s_buf = vec![0u8; STREAM_PUMP_BUF_SIZE];
    let mut s2c_buf = vec![0u8; STREAM_PUMP_BUF_SIZE];
    let mut c2s_done = false;
    let mut s2c_done = false;

    let deadline = tokio::time::sleep(idle_timeout);
    tokio::pin!(deadline);

    while !(c2s_done && s2c_done) {
        tokio::select! {
            res = quic_recv.read(&mut c2s_buf), if !c2s_done => {
                match res {
                    Ok(Some(n)) if n > 0 => {
                        if tcp_write.write_all(&c2s_buf[..n]).await.is_err() {
                            let _ = tcp_write.shutdown().await;
                            let _ = quic_send.finish();
                            return;
                        }
                        deadline.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        let _ = tcp_write.shutdown().await;
                        c2s_done = true;
                    }
                    Err(_) => {
                        let _ = tcp_write.shutdown().await;
                        let _ = quic_send.finish();
                        return;
                    }
                }
            }
            res = tcp_read.read(&mut s2c_buf), if !s2c_done => {
                match res {
                    Ok(0) => {
                        let _ = quic_send.flush().await;
                        let _ = quic_send.finish();
                        s2c_done = true;
                    }
                    Ok(n) => {
                        if quic_send.write_all(&s2c_buf[..n]).await.is_err() {
                            let _ = tcp_write.shutdown().await;
                            return;
                        }
                        let _ = quic_send.flush().await;
                        deadline.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                    }
                    Err(_) => {
                        let _ = tcp_write.shutdown().await;
                        let _ = quic_send.finish();
                        return;
                    }
                }
            }
            _ = &mut deadline => {
                let _ = tcp_write.shutdown().await;
                let _ = quic_send.reset(CLOSE_CODE_IDLE_TIMEOUT.into());
                let _ = quic_recv.stop(CLOSE_CODE_IDLE_TIMEOUT.into());
                return;
            }
        }
    }
}

pub async fn handle_tunnel_connection(
    conn: Connection,
    conn_id: u32,
    remote_id: String,
    allow_any_peer: bool,
    allowed_peers: Arc<RwLock<HashSet<String>>>,
    stopping: Arc<AtomicBool>,
    tunnel: TunnelServerState,
) {
    if !tunnel.enabled {
        if conn.close_reason().is_none() {
            conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_DISABLED");
        }
        return;
    }

    // Strict lock order: allowed_peers -> peer_targets -> tunnel.conns
    let initial_target_port = {
        let allowed = allowed_peers.read().await;
        if !allow_any_peer && !allowed.contains(&remote_id) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_NOT_ALLOWED");
            }
            return;
        }
        let targets = tunnel.peer_targets.read().await;
        let Some(&port) = targets.get(&remote_id) else {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_FORBIDDEN");
            }
            return;
        };
        if port == 0 {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_FORBIDDEN");
            }
            return;
        }
        let mut conns = tunnel.conns.write().await;
        if stopping.load(Ordering::SeqCst) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
            }
            return;
        }
        conns.insert(
            conn_id,
            TunnelConnEntry {
                remote_id: remote_id.clone(),
                conn: conn.clone(),
            },
        );
        port
    };

    while let Ok((mut send_stream, mut recv_stream)) = conn.accept_bi().await {
        // Re-check auth, stopping flag, and exact target port on every stream
        let current_port = {
            let allowed = allowed_peers.read().await;
            if stopping.load(Ordering::SeqCst) {
                if conn.close_reason().is_none() {
                    conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
                }
                break;
            }
            if !allow_any_peer && !allowed.contains(&remote_id) {
                if conn.close_reason().is_none() {
                    conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED");
                }
                break;
            }
            let targets = tunnel.peer_targets.read().await;
            match targets.get(&remote_id).copied() {
                Some(p) if p > 0 => p,
                _ => {
                    if conn.close_reason().is_none() {
                        conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_REVOKED");
                    }
                    break;
                }
            }
        };

        if current_port != initial_target_port {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_CHANGED");
            }
            break;
        }

        let Some((stream_id, gen)) = tunnel.try_reserve_slot(&remote_id) else {
            let _ = send_stream.reset(CLOSE_CODE_TOO_MANY_STREAMS.into());
            let _ = recv_stream.stop(CLOSE_CODE_TOO_MANY_STREAMS.into());
            continue;
        };

        let slot_guard = StreamSlotGuard {
            state: tunnel.streams_state.clone(),
            peer_id: remote_id.clone(),
            stream_id,
        };
        let allowed_peers_s = allowed_peers.clone();
        let peer_targets_s = tunnel.peer_targets.clone();
        let stopping_s = stopping.clone();
        let remote_id_s = remote_id.clone();
        let idle_timeout = tunnel.idle_timeout;

        let handle = tokio::spawn(async move {
            let _guard = slot_guard;

            let mut ver = [0u8; 1];
            match tokio::time::timeout(STREAM_HANDSHAKE_TIMEOUT, recv_stream.read_exact(&mut ver))
                .await
            {
                Ok(Ok(())) if ver[0] == TUNNEL_STREAM_VERSION => {}
                _ => {
                    let _ = send_stream.reset(CLOSE_CODE_FORBIDDEN.into());
                    let _ = recv_stream.stop(CLOSE_CODE_FORBIDDEN.into());
                    return;
                }
            }

            // Re-validate immediately prior to local loopback dial (no wire-provided host/port!)
            let verified_port = {
                let allowed = allowed_peers_s.read().await;
                if stopping_s.load(Ordering::SeqCst)
                    || (!allow_any_peer && !allowed.contains(&remote_id_s))
                {
                    let _ = send_stream.reset(CLOSE_CODE_FORBIDDEN.into());
                    let _ = recv_stream.stop(CLOSE_CODE_FORBIDDEN.into());
                    return;
                }
                let targets = peer_targets_s.read().await;
                match targets.get(&remote_id_s).copied() {
                    Some(p) if p == current_port && p > 0 => p,
                    _ => {
                        let _ = send_stream.reset(CLOSE_CODE_FORBIDDEN.into());
                        let _ = recv_stream.stop(CLOSE_CODE_FORBIDDEN.into());
                        return;
                    }
                }
            };

            // Hard-coded IPv4 loopback prevents SSRF to LAN, metadata IPs, IPv6, or DNS targets.
            let target_addr = SocketAddr::from(([127, 0, 0, 1], verified_port));
            let tcp = match tokio::time::timeout(
                STREAM_HANDSHAKE_TIMEOUT,
                TcpStream::connect(target_addr),
            )
            .await
            {
                Ok(Ok(stream)) => stream,
                _ => {
                    let _ = send_stream.reset(CLOSE_CODE_NORMAL.into());
                    let _ = recv_stream.stop(CLOSE_CODE_NORMAL.into());
                    return;
                }
            };

            pump_bidirectional(send_stream, recv_stream, tcp, idle_timeout).await;
        });

        tunnel.register_abort_handle(&remote_id, stream_id, gen, handle.abort_handle());
    }

    tunnel.conns.write().await.remove(&conn_id);
}

#[derive(Default)]
struct ClientStreamHandles {
    handles: HashMap<u64, AbortHandle>,
}

impl ClientStreamHandles {
    fn abort_all(&mut self) -> Vec<AbortHandle> {
        self.handles.drain().map(|(_, h)| h).collect()
    }
}

struct ClientStreamGuard {
    map: Arc<StdMutex<ClientStreamHandles>>,
    id: u64,
}

impl Drop for ClientStreamGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        guard.handles.remove(&self.id);
    }
}

#[napi]
pub struct NativeIrohTunnelClient {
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
    callback: Arc<Mutex<Option<Arc<TunnelClientTsfn>>>>,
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

#[napi]
impl NativeIrohTunnelClient {
    #[napi(constructor)]
    pub fn new(options: NativeTunnelClientOptions) -> Result<Self> {
        let relay_mode = parse_relay_mode(options.relay_mode.as_deref(), options.relay_urls)?;
        let raw_host = options
            .local_host
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let local_host = IpAddr::from_str(raw_host.trim()).map_err(|e| {
            Error::from_reason(format!("Invalid localHost '{raw_host}': {e}"))
        })?;
        let raw_port = options.local_port.unwrap_or(0);
        if raw_port > u16::MAX as u32 {
            return Err(Error::from_reason(format!(
                "localPort must be between 0 and 65535, got {raw_port}"
            )));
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
            return Err(Error::from_reason("idleTimeoutMs must be > 0"));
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
            callback: Arc::new(Mutex::new(None)),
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

    #[napi(ts_args_type = "onEvent: (event: NativeTunnelClientEvent) => void")]
    pub fn set_event_handler(&self, on_event: TunnelClientTsfn) -> Result<()> {
        let mut guard = self
            .callback
            .try_lock()
            .map_err(|_| Error::from_reason("Tunnel client callback slot busy"))?;
        *guard = Some(Arc::new(on_event));
        Ok(())
    }

    #[napi]
    pub async fn start(&self) -> Result<NativeTunnelClientInfo> {
        {
            if self.endpoint.lock().await.is_some() {
                return Err(Error::from_reason("NativeIrohTunnelClient is already started"));
            }
        }
        let tsfn = {
            let cb_guard = self.callback.lock().await;
            cb_guard.as_ref().cloned()
        };

        let ticket_data = decode_ticket(&self.ticket).map_err(Error::from_reason)?;
        let (relay_disabled, custom_relay_urls) = match &self.relay_mode {
            ParsedRelayMode::Default => (false, None),
            ParsedRelayMode::Disabled => (true, None),
            ParsedRelayMode::Custom(urls) => (false, Some(urls.as_slice())),
        };
        let (addr, alpn) = ticket_to_endpoint_addr(&ticket_data, relay_disabled, custom_relay_urls)
            .map_err(Error::from_reason)?;
        let alpn_str = String::from_utf8_lossy(&alpn).to_string();
        if alpn_str != TCP_TUNNEL_ALPN {
            return Err(Error::from_reason(format!(
                "INVALID_TUNNEL_ALPN: expected '{TCP_TUNNEL_ALPN}', got '{alpn_str}'"
            )));
        }
        let remote_endpoint_id = normalize_peer_id(&addr.id.to_string());

        self.stopping.store(false, Ordering::SeqCst);

        let listener = TcpListener::bind(SocketAddr::new(self.local_host, self.local_port))
            .await
            .map_err(|e| Error::from_reason(format!("Failed to bind local TCP listener: {e}")))?;
        let bound_addr = listener
            .local_addr()
            .map_err(|e| Error::from_reason(format!("Failed to read bound local addr: {e}")))?;

        let endpoint =
            bind_endpoint(&self.secret_key_hex, vec![alpn.clone()], &self.relay_mode).await?;
        if self.stopping.load(Ordering::SeqCst) {
            endpoint.close().await;
            return Err(Error::from_reason("NativeIrohTunnelClient stopped during start"));
        }
        let local_endpoint_id = normalize_peer_id(&endpoint.addr().id.to_string());

        let initial_conn = match endpoint.connect(addr.clone(), &alpn).await {
            Ok(c) => c,
            Err(e) => {
                endpoint.close().await;
                return Err(Error::from_reason(format!("iroh tunnel connect failed: {e}")));
            }
        };
        if self.stopping.load(Ordering::SeqCst) {
            if initial_conn.close_reason().is_none() {
                initial_conn.close(CLOSE_CODE_NORMAL.into(), b"STOPPED_DURING_START");
            }
            endpoint.close().await;
            return Err(Error::from_reason("NativeIrohTunnelClient stopped during start"));
        }

        *self.endpoint.lock().await = Some(endpoint.clone());
        *self.active_conn.write().await = Some(initial_conn.clone());
        self.conn_ready_notify.notify_waiters();

        if let Some(cb) = tsfn.as_ref() {
            cb.call(
                NativeTunnelClientEvent {
                    kind: "connected".to_string(),
                    attempt: Some(0),
                    reason: None,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }

        // Spawn local TCP accept loop
        let active_conn_a = self.active_conn.clone();
        let conn_ready_a = self.conn_ready_notify.clone();
        let drop_notify_a = self.drop_notify.clone();
        let stop_notify_a = self.stop_notify.clone();
        let stopping_a = self.stopping.clone();
        let client_streams_a = self.client_streams.clone();
        let next_stream_id_a = self.next_stream_id.clone();
        let idle_timeout = self.idle_timeout;

        let accept_handle = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    res = listener.accept() => res,
                    _ = stop_notify_a.notified() => break,
                };
                let (tcp, _) = match accepted {
                    Ok(pair) => pair,
                    Err(_) => break,
                };

                let active_conn = active_conn_a.clone();
                let conn_ready = conn_ready_a.clone();
                let drop_notify = drop_notify_a.clone();
                let stopping = stopping_a.clone();
                let client_streams = client_streams_a.clone();
                let stream_id = next_stream_id_a.fetch_add(1, Ordering::Relaxed);

                let stream_handle = tokio::spawn(async move {
                    let _guard = ClientStreamGuard {
                        map: client_streams,
                        id: stream_id,
                    };

                    let conn = wait_for_connection(
                        &active_conn,
                        &conn_ready,
                        &stopping,
                        TUNNEL_CONNECT_WAIT_TIMEOUT,
                    )
                    .await;
                    let Some(conn) = conn else {
                        return;
                    };

                    let (mut send_stream, recv_stream) = match conn.open_bi().await {
                        Ok(pair) => pair,
                        Err(_) => {
                            let is_current = active_conn
                                .read()
                                .await
                                .as_ref()
                                .map(|c| c.stable_id() == conn.stable_id())
                                .unwrap_or(false);
                            if is_current {
                                drop_notify.notify_one();
                            }
                            return;
                        }
                    };

                    if send_stream.write_all(&[TUNNEL_STREAM_VERSION]).await.is_err()
                        || send_stream.flush().await.is_err()
                    {
                        let _ = send_stream.reset(CLOSE_CODE_NORMAL.into());
                        return;
                    }

                    pump_bidirectional(send_stream, recv_stream, tcp, idle_timeout).await;
                });

                let abort_h = stream_handle.abort_handle();
                let mut map = client_streams_a.lock().unwrap_or_else(|e| e.into_inner());
                if stopping_a.load(Ordering::SeqCst) {
                    abort_h.abort();
                } else {
                    map.handles.insert(stream_id, abort_h);
                }
            }
        });
        *self.accept_task.lock().await = Some(accept_handle);

        // Spawn connection monitor + reconnect supervisor loop
        let active_conn_m = self.active_conn.clone();
        let conn_ready_m = self.conn_ready_notify.clone();
        let drop_notify_m = self.drop_notify.clone();
        let stop_notify_m = self.stop_notify.clone();
        let stopping_m = self.stopping.clone();
        let reconnect = self.reconnect;
        let initial_delay = self.reconnect_initial_delay;
        let max_delay = self.reconnect_max_delay;
        let max_attempts = self.max_reconnect_attempts;
        let tsfn_m = tsfn.clone();

        let monitor_handle = tokio::spawn(async move {
            let mut current_conn = initial_conn;
            let mut connected_at = tokio::time::Instant::now();
            let mut delay = initial_delay;
            loop {
                let closed_reason = tokio::select! {
                    reason = current_conn.closed() => reason.to_string(),
                    _ = drop_notify_m.notified() => {
                        if let Some(existing) = current_conn.close_reason() {
                            existing.to_string()
                        } else {
                            "stream open failed".to_string()
                        }
                    }
                    _ = stop_notify_m.notified() => break,
                };

                {
                    let mut slot = active_conn_m.write().await;
                    if slot
                        .as_ref()
                        .map(|c| c.stable_id() == current_conn.stable_id())
                        .unwrap_or(false)
                    {
                        *slot = None;
                    }
                }
                if current_conn.close_reason().is_none() {
                    current_conn.close(CLOSE_CODE_GOING_AWAY.into(), b"RECONNECTING");
                }

                if stopping_m.load(Ordering::SeqCst) {
                    break;
                }

                if !reconnect {
                    if let Some(cb) = tsfn_m.as_ref() {
                        cb.call(
                            NativeTunnelClientEvent {
                                kind: "stopped".to_string(),
                                attempt: None,
                                reason: Some(closed_reason),
                            },
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                    break;
                }

                // Reset backoff only after a connection stayed healthy long enough
                if connected_at.elapsed() >= Duration::from_secs(2) {
                    delay = initial_delay;
                } else {
                    delay = delay.saturating_mul(2).min(max_delay);
                }

                let mut attempt: u32 = 0;
                let reconnected = loop {
                    if stopping_m.load(Ordering::SeqCst) {
                        break None;
                    }
                    if let Some(limit) = max_attempts {
                        if attempt >= limit {
                            if let Some(cb) = tsfn_m.as_ref() {
                                cb.call(
                                    NativeTunnelClientEvent {
                                        kind: "stopped".to_string(),
                                        attempt: Some(attempt),
                                        reason: Some(format!("Max reconnect attempts ({limit}) reached: {closed_reason}")),
                                    },
                                    ThreadsafeFunctionCallMode::NonBlocking,
                                );
                            }
                            break None;
                        }
                    }
                    attempt = attempt.saturating_add(1);
                    if let Some(cb) = tsfn_m.as_ref() {
                        cb.call(
                            NativeTunnelClientEvent {
                                kind: "reconnecting".to_string(),
                                attempt: Some(attempt),
                                reason: Some(closed_reason.clone()),
                            },
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }

                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {},
                        _ = stop_notify_m.notified() => break None,
                    }
                    if stopping_m.load(Ordering::SeqCst) {
                        break None;
                    }

                    match endpoint.connect(addr.clone(), &alpn).await {
                        Ok(next_conn) => {
                            break Some(next_conn);
                        }
                        Err(e) => {
                            if let Some(cb) = tsfn_m.as_ref() {
                                cb.call(
                                    NativeTunnelClientEvent {
                                        kind: "error".to_string(),
                                        attempt: Some(attempt),
                                        reason: Some(e.to_string()),
                                    },
                                    ThreadsafeFunctionCallMode::NonBlocking,
                                );
                            }
                            delay = delay.saturating_mul(2).min(max_delay);
                        }
                    }
                };

                let Some(next_conn) = reconnected else {
                    break;
                };
                if stopping_m.load(Ordering::SeqCst) {
                    if next_conn.close_reason().is_none() {
                        next_conn.close(CLOSE_CODE_NORMAL.into(), b"CLIENT_STOPPED");
                    }
                    break;
                }
                *active_conn_m.write().await = Some(next_conn.clone());
                conn_ready_m.notify_waiters();
                if let Some(cb) = tsfn_m.as_ref() {
                    cb.call(
                        NativeTunnelClientEvent {
                            kind: "connected".to_string(),
                            attempt: Some(attempt),
                            reason: None,
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
                connected_at = tokio::time::Instant::now();
                current_conn = next_conn;
            }
        });
        *self.monitor_task.lock().await = Some(monitor_handle);

        Ok(NativeTunnelClientInfo {
            local_endpoint_id,
            remote_endpoint_id,
            local_host: bound_addr.ip().to_string(),
            local_port: bound_addr.port() as u32,
        })
    }

    #[napi]
    pub async fn is_connected(&self) -> Result<bool> {
        Ok(self.active_conn.read().await.is_some())
    }

    #[napi]
    pub async fn stop(&self) -> Result<()> {
        self.stopping.store(true, Ordering::SeqCst);
        self.stop_notify.notify_waiters();
        self.conn_ready_notify.notify_waiters();

        if let Some(task) = self.accept_task.lock().await.take() {
            task.abort();
        }
        if let Some(task) = self.monitor_task.lock().await.take() {
            task.abort();
        }

        let handles = {
            let mut map = self
                .client_streams
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.abort_all()
        };
        for h in handles {
            h.abort();
        }

        if let Some(conn) = self.active_conn.write().await.take() {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"CLIENT_STOPPED");
            }
        }
        if let Some(ep) = self.endpoint.lock().await.take() {
            ep.close().await;
        }
        let _ = self.callback.lock().await.take();
        Ok(())
    }
}

async fn wait_for_connection(
    active_conn: &Arc<RwLock<Option<Connection>>>,
    conn_ready: &Arc<Notify>,
    stopping: &Arc<AtomicBool>,
    timeout: Duration,
) -> Option<Connection> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if stopping.load(Ordering::SeqCst) {
            return None;
        }
        let notified = conn_ready.notified();
        if let Some(conn) = active_conn.read().await.clone() {
            return Some(conn);
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let _ = tokio::time::timeout(remaining, notified).await;
    }
}
