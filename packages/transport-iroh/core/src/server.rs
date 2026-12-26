use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::Connection;
use iroh::Endpoint;
use tokio::sync::{mpsc, oneshot, Mutex, Notify, RwLock};
use tokio::task::JoinHandle;

use crate::endpoint::{
    bind_endpoint, inspect_connection_path, normalize_peer_id, parse_relay_mode,
    ConnectionPathInfo, ParsedRelayMode, PeerAllowlistHook,
};
use crate::framing::{
    truncate_close_reason, FramePriority, CLOSE_CODE_FORBIDDEN, CLOSE_CODE_GOING_AWAY,
    DEFAULT_MAX_FRAME_BYTES,
};
use crate::pair::{
    PairingWindowState, PendingPairingRecord, MAX_PAIRING_ATTEMPTS_PER_WINDOW, PAIRING_ALPN,
};
use crate::server_session::{handle_incoming_connection, IncomingDispatchContext};
use crate::stream_io::{push_telemetry_bounded, WriterCommand, CLOSE_DRAIN_TIMEOUT};
use crate::ticket::{encode_ticket_from_addr, DEFAULT_ALPN};
use crate::tunnel_server::{
    validate_tunnel_port, TunnelConnEntry, TunnelServerState, DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_MAX_STREAMS_PER_PEER, TCP_TUNNEL_ALPN,
};

#[derive(Debug, Clone)]
pub struct TunnelTargetConfig {
    pub endpoint_id: String,
    pub target_port: u32,
}

#[derive(Debug, Clone)]
pub struct IrohServerConfig {
    pub secret_key_hex: String,
    pub alpn: Option<String>,
    pub relay_mode: Option<String>,
    pub relay_urls: Option<Vec<String>>,
    pub allowed_peer_ids: Option<Vec<String>>,
    pub allow_any_peer: Option<bool>,
    pub max_frame_bytes: Option<u32>,
    pub tunnel_enabled: Option<bool>,
    pub tunnel_alpn: Option<String>,
    pub tunnel_max_streams_per_peer: Option<u32>,
    pub tunnel_idle_timeout_ms: Option<u32>,
    pub peer_tunnel_targets: Option<Vec<TunnelTargetConfig>>,
}

#[derive(Debug, Clone)]
pub struct ServerInfo {
    pub endpoint_id: String,
    pub ticket: String,
    pub tunnel_ticket: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ServerEvent {
    /// `"connected"` | `"frame"` | `"closed"`
    pub kind: String,
    pub conn_id: u32,
    pub remote_endpoint_id: Option<String>,
    pub payload: Option<String>,
    pub reason: Option<String>,
    pub priority: FramePriority,
}

pub trait ServerEventSink: Send + Sync + 'static {
    fn on_control_event(&self, event: ServerEvent);
    fn on_telemetry_event(&self, event: ServerEvent);
}

pub(crate) struct PendingConn {
    pub remote_id: String,
    pub conn: Connection,
}

pub(crate) struct ActiveConn {
    pub remote_id: String,
    pub conn: Connection,
    pub control_tx: mpsc::Sender<WriterCommand>,
    pub telemetry_queue: Arc<StdMutex<VecDeque<String>>>,
    pub telemetry_notify: Arc<Notify>,
}

pub struct IrohServer {
    secret_key_hex: String,
    alpn: String,
    relay_mode: ParsedRelayMode,
    max_frame_bytes: usize,
    allow_any_peer: bool,
    allowed_peers: Arc<RwLock<HashSet<String>>>,
    pairing_state: Arc<PairingWindowState>,
    pending_conns: Arc<RwLock<HashMap<u32, PendingConn>>>,
    active_conns: Arc<RwLock<HashMap<u32, ActiveConn>>>,
    tunnel: TunnelServerState,
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    accept_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    sink: Arc<Mutex<Option<Arc<dyn ServerEventSink>>>>,
    next_conn_id: Arc<AtomicU32>,
    stopping: Arc<AtomicBool>,
}

impl IrohServer {
    pub fn new(options: IrohServerConfig) -> Result<Self, String> {
        let relay_mode = parse_relay_mode(options.relay_mode.as_deref(), options.relay_urls)?;
        let max_frame_bytes = options
            .max_frame_bytes
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_FRAME_BYTES);
        if max_frame_bytes == 0 {
            return Err("maxFrameBytes must be > 0".to_string());
        }
        let mut initial_peers = HashSet::new();
        for p in options.allowed_peer_ids.unwrap_or_default() {
            let norm = normalize_peer_id(&p);
            if !norm.is_empty() {
                initial_peers.insert(norm);
            }
        }
        let tunnel_enabled = options.tunnel_enabled.unwrap_or(false);
        let tunnel_alpn = options
            .tunnel_alpn
            .unwrap_or_else(|| TCP_TUNNEL_ALPN.to_string());
        let alpn = options.alpn.unwrap_or_else(|| DEFAULT_ALPN.to_string());
        if tunnel_enabled && tunnel_alpn == alpn {
            return Err("tunnelAlpn must be distinct from control alpn".to_string());
        }
        if alpn == PAIRING_ALPN || (tunnel_enabled && tunnel_alpn == PAIRING_ALPN) {
            return Err("Control/tunnel ALPN must not collide with pairing ALPN".to_string());
        }
        let max_streams_per_peer = options
            .tunnel_max_streams_per_peer
            .unwrap_or(DEFAULT_MAX_STREAMS_PER_PEER) as usize;
        if max_streams_per_peer == 0 {
            return Err("tunnelMaxStreamsPerPeer must be > 0".to_string());
        }
        let idle_timeout_ms = options
            .tunnel_idle_timeout_ms
            .map(|v| v as u64)
            .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS);
        if idle_timeout_ms == 0 {
            return Err("tunnelIdleTimeoutMs must be > 0".to_string());
        }
        let mut initial_targets = HashMap::new();
        for entry in options.peer_tunnel_targets.unwrap_or_default() {
            let norm = normalize_peer_id(&entry.endpoint_id);
            if norm.is_empty() {
                return Err("peerTunnelTargets endpointId must not be empty".to_string());
            }
            initial_targets.insert(norm, validate_tunnel_port(entry.target_port)?);
        }

        Ok(Self {
            secret_key_hex: options.secret_key_hex,
            alpn,
            relay_mode,
            max_frame_bytes,
            allow_any_peer: options.allow_any_peer.unwrap_or(false),
            allowed_peers: Arc::new(RwLock::new(initial_peers)),
            pairing_state: Arc::new(PairingWindowState::new(MAX_PAIRING_ATTEMPTS_PER_WINDOW)),
            pending_conns: Arc::new(RwLock::new(HashMap::new())),
            active_conns: Arc::new(RwLock::new(HashMap::new())),
            tunnel: TunnelServerState::new(
                tunnel_enabled,
                tunnel_alpn,
                max_streams_per_peer,
                Duration::from_millis(idle_timeout_ms),
                initial_targets,
            ),
            endpoint: Arc::new(Mutex::new(None)),
            accept_task: Arc::new(Mutex::new(None)),
            sink: Arc::new(Mutex::new(None)),
            next_conn_id: Arc::new(AtomicU32::new(1)),
            stopping: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn set_event_sink(&self, sink: Arc<dyn ServerEventSink>) -> Result<(), String> {
        let mut guard = self
            .sink
            .try_lock()
            .map_err(|_| "Server callback slot busy".to_string())?;
        *guard = Some(sink);
        Ok(())
    }

    pub async fn start(&self) -> Result<ServerInfo, String> {
        if self.endpoint.lock().await.is_some() {
            return Err("IrohServer is already started".to_string());
        }
        let sink = self
            .sink
            .lock()
            .await
            .as_ref()
            .cloned()
            .ok_or_else(|| "setEventHandler must be called before start()".to_string())?;

        self.stopping.store(false, Ordering::SeqCst);
        let mut alpns = vec![self.alpn.as_bytes().to_vec(), PAIRING_ALPN.as_bytes().to_vec()];
        if self.tunnel.enabled {
            alpns.push(self.tunnel.alpn.as_bytes().to_vec());
        }
        let hook = PeerAllowlistHook::new(
            self.allow_any_peer,
            self.allowed_peers.clone(),
            self.pairing_state.clone(),
        );
        let endpoint =
            bind_endpoint(&self.secret_key_hex, alpns, &self.relay_mode, Some(hook)).await?;

        let addr = endpoint.addr();
        let endpoint_id = addr.id.to_string().to_lowercase();
        let ticket = encode_ticket_from_addr(&addr, &self.alpn)?;
        let tunnel_ticket = if self.tunnel.enabled {
            Some(encode_ticket_from_addr(&addr, &self.tunnel.alpn)?)
        } else {
            None
        };

        {
            let mut ep_guard = self.endpoint.lock().await;
            if self.stopping.load(Ordering::SeqCst) || ep_guard.is_some() {
                drop(ep_guard);
                endpoint.close().await;
                return Err("IrohServer stopped or already started during startup".to_string());
            }
            *ep_guard = Some(endpoint.clone());
        }

        let allowed_peers = self.allowed_peers.clone();
        let allow_any_peer = self.allow_any_peer;
        let pairing_state = self.pairing_state.clone();
        let pending_conns = self.pending_conns.clone();
        let active_conns = self.active_conns.clone();
        let tunnel_state = self.tunnel.clone_shared();
        let next_conn_id = self.next_conn_id.clone();
        let stopping = self.stopping.clone();
        let max_frame_bytes = self.max_frame_bytes;

        let handle = tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                let conn_id = next_conn_id.fetch_add(1, Ordering::Relaxed);
                let ctx = IncomingDispatchContext {
                    allow_any_peer,
                    allowed_peers: allowed_peers.clone(),
                    pairing_state: pairing_state.clone(),
                    pending_conns: pending_conns.clone(),
                    active_conns: active_conns.clone(),
                    tunnel_state: tunnel_state.clone_shared(),
                    stopping: stopping.clone(),
                    max_frame_bytes,
                    sink: sink.clone(),
                };
                tokio::spawn(async move {
                    if let Ok(conn) = incoming.await {
                        handle_incoming_connection(conn, conn_id, ctx).await;
                    }
                });
            }
        });

        *self.accept_task.lock().await = Some(handle);
        Ok(ServerInfo { endpoint_id, ticket, tunnel_ticket })
    }

    pub async fn open_pairing_window(&self, token: String, ttl_ms: u64) -> Result<String, String> {
        let ep = self
            .endpoint
            .lock()
            .await
            .clone()
            .ok_or_else(|| "IrohServer is not started".to_string())?;
        self.pairing_state.open_window(token, Duration::from_millis(ttl_ms))?;
        encode_ticket_from_addr(&ep.addr(), PAIRING_ALPN)
    }

    pub fn close_pairing_window(&self) {
        self.pairing_state.close_window();
    }

    pub fn list_pending_pairings(&self) -> Vec<PendingPairingRecord> {
        self.pairing_state.list_pending()
    }

    pub fn take_pending_pairing(&self, endpoint_id: &str) -> Option<PendingPairingRecord> {
        self.pairing_state.take_pending(endpoint_id)
    }

    pub async fn get_connection_path_info(&self, conn_id: u32) -> Option<ConnectionPathInfo> {
        self.active_conns.read().await.get(&conn_id).and_then(|c| inspect_connection_path(&c.conn))
    }

    pub async fn allow_peer(&self, endpoint_id: &str) -> Result<(), String> {
        let norm = normalize_peer_id(endpoint_id);
        if norm.is_empty() {
            return Err("endpointId must not be empty".to_string());
        }
        self.allowed_peers.write().await.insert(norm.clone());
        self.pairing_state.clear_pending(&norm);
        Ok(())
    }

    pub async fn set_peer_tunnel_target(&self, endpoint_id: &str, target_port: u32) -> Result<(), String> {
        let norm = normalize_peer_id(endpoint_id);
        if norm.is_empty() {
            return Err("endpointId must not be empty".to_string());
        }
        let port = validate_tunnel_port(target_port)?;
        let mut to_close = Vec::new();
        let mut to_abort = Vec::new();
        {
            let mut targets = self.tunnel.peer_targets.write().await;
            let prev = targets.insert(norm.clone(), port);
            if prev.is_some() && prev != Some(port) {
                let mut tconns = self.tunnel.conns.write().await;
                let ids: Vec<u32> = tconns.iter().filter(|(_, c)| c.remote_id == norm).map(|(id, _)| *id).collect();
                for id in ids {
                    if let Some(e) = tconns.remove(&id) { to_close.push(e); }
                }
                to_abort = self.tunnel.abort_peer_streams(&norm);
            }
        }
        for e in &to_close {
            if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_CHANGED"); }
        }
        for h in to_abort { h.abort(); }
        Ok(())
    }

    pub async fn clear_peer_tunnel_target(&self, endpoint_id: &str) {
        let norm = normalize_peer_id(endpoint_id);
        let mut to_close = Vec::new();
        let to_abort;
        {
            self.tunnel.peer_targets.write().await.remove(&norm);
            let mut tconns = self.tunnel.conns.write().await;
            let ids: Vec<u32> = tconns.iter().filter(|(_, c)| c.remote_id == norm).map(|(id, _)| *id).collect();
            for id in ids {
                if let Some(e) = tconns.remove(&id) { to_close.push(e); }
            }
            to_abort = self.tunnel.abort_peer_streams(&norm);
        }
        for e in &to_close {
            if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_REVOKED"); }
        }
        for h in to_abort { h.abort(); }
    }

    pub async fn get_peer_tunnel_target(&self, endpoint_id: &str) -> Option<u32> {
        self.tunnel.peer_targets.read().await.get(&normalize_peer_id(endpoint_id)).copied().map(|p| p as u32)
    }

    pub fn get_active_tunnel_stream_count(&self, endpoint_id: &str) -> u32 {
        self.tunnel.active_stream_count(&normalize_peer_id(endpoint_id)) as u32
    }

    pub async fn revoke_peer(&self, endpoint_id: &str) {
        let norm = normalize_peer_id(endpoint_id);
        self.pairing_state.clear_pending(&norm);
        let (mut pending_close, mut active_close, mut tunnel_close) = (Vec::new(), Vec::new(), Vec::new());
        let to_abort;
        {
            self.allowed_peers.write().await.remove(&norm);
            self.tunnel.peer_targets.write().await.remove(&norm);
            let mut p = self.pending_conns.write().await;
            for id in p.iter().filter(|(_, c)| c.remote_id == norm).map(|(id, _)| *id).collect::<Vec<_>>() {
                if let Some(e) = p.remove(&id) { pending_close.push(e); }
            }
            drop(p);
            let mut a = self.active_conns.write().await;
            for id in a.iter().filter(|(_, c)| c.remote_id == norm).map(|(id, _)| *id).collect::<Vec<_>>() {
                if let Some(e) = a.remove(&id) { active_close.push(e); }
            }
            drop(a);
            let mut t = self.tunnel.conns.write().await;
            for id in t.iter().filter(|(_, c)| c.remote_id == norm).map(|(id, _)| *id).collect::<Vec<_>>() {
                if let Some(e) = t.remove(&id) { tunnel_close.push(e); }
            }
            to_abort = self.tunnel.abort_peer_streams(&norm);
        }
        for e in &pending_close { if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED"); } }
        for e in &active_close { if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED"); } }
        for e in &tunnel_close { if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED"); } }
        for h in to_abort { h.abort(); }
    }

    pub async fn list_allowed_peers(&self) -> Vec<String> {
        let mut out: Vec<String> = self.allowed_peers.read().await.iter().cloned().collect();
        out.sort();
        out
    }

    pub async fn send_frame(&self, conn_id: u32, payload: String, priority: FramePriority) -> Result<(), String> {
        if payload.is_empty() { return Err("Frame payload must not be empty".to_string()); }
        if payload.len() > self.max_frame_bytes {
            return Err(format!("Outgoing frame exceeds maxFrameBytes ({})", self.max_frame_bytes));
        }
        match priority {
            FramePriority::Telemetry => {
                let target = self.active_conns.read().await.get(&conn_id).map(|c| (c.telemetry_queue.clone(), c.telemetry_notify.clone()));
                let (queue, notify) = target.ok_or_else(|| format!("Connection {conn_id} is closed"))?;
                push_telemetry_bounded(&queue, &notify, payload);
                Ok(())
            }
            FramePriority::Control => {
                let tx = self.active_conns.read().await.get(&conn_id).map(|c| c.control_tx.clone());
                let tx = tx.ok_or_else(|| format!("Connection {conn_id} is closed"))?;
                let (ack_tx, ack_rx) = oneshot::channel();
                tx.send(WriterCommand::Frame { payload, ack: ack_tx }).await.map_err(|_| format!("Connection {conn_id} writer closed"))?;
                ack_rx.await.map_err(|_| format!("Connection {conn_id} writer terminated"))??;
                Ok(())
            }
        }
    }

    pub async fn close_connection(&self, conn_id: u32, code: u32, reason: &str) {
        if let Some(entry) = self.active_conns.write().await.remove(&conn_id) {
            let (ack_tx, ack_rx) = oneshot::channel();
            if entry.control_tx.send(WriterCommand::FlushAndFinish { ack: ack_tx }).await.is_ok() {
                let _ = tokio::time::timeout(CLOSE_DRAIN_TIMEOUT + Duration::from_millis(100), ack_rx).await;
            }
            if entry.conn.close_reason().is_none() {
                entry.conn.close(code.into(), &truncate_close_reason(reason));
            }
        }
    }

    pub async fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.pairing_state.close_window();
        if let Some(task) = self.accept_task.lock().await.take() { task.abort(); }
        for (_, e) in self.pending_conns.write().await.drain() {
            if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED"); }
        }
        for (_, e) in self.active_conns.write().await.drain() {
            if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED"); }
        }
        let tunnel_conns: Vec<TunnelConnEntry> = self.tunnel.conns.write().await.drain().map(|(_, v)| v).collect();
        let to_abort = self.tunnel.abort_all_streams();
        for e in &tunnel_conns {
            if e.conn.close_reason().is_none() { e.conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED"); }
        }
        for h in to_abort { h.abort(); }
        drop(tunnel_conns);
        if let Some(ep) = self.endpoint.lock().await.take() { ep.close().await; }
        let _ = self.sink.lock().await.take();
    }
}
