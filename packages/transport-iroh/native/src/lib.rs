mod framing;
mod ticket;
mod tunnel;

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, RelayMap, RelayMode, RelayUrl};
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};
use tokio::task::JoinHandle;

use crate::framing::{
    read_frame, truncate_close_reason, write_frame, CLOSE_CODE_FORBIDDEN, CLOSE_CODE_GOING_AWAY,
    CLOSE_CODE_MSG_TOO_BIG, CLOSE_CODE_NORMAL, DEFAULT_MAX_FRAME_BYTES,
};
use crate::ticket::{
    decode_ticket, encode_ticket_from_addr, parse_secret_key_hex, ticket_to_endpoint_addr,
    DEFAULT_ALPN,
};
use crate::tunnel::{
    handle_tunnel_connection, validate_tunnel_port, NativeTunnelTargetEntry, TunnelConnEntry,
    TunnelServerState, DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_STREAMS_PER_PEER, TCP_TUNNEL_ALPN,
};

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeServerOptions {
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
    pub peer_tunnel_targets: Option<Vec<NativeTunnelTargetEntry>>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeServerInfo {
    pub endpoint_id: String,
    pub ticket: String,
    pub tunnel_ticket: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeServerEvent {
    /// "connected" | "frame" | "closed"
    pub kind: String,
    pub conn_id: u32,
    pub remote_endpoint_id: Option<String>,
    pub payload: Option<String>,
    pub reason: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeClientOptions {
    pub secret_key_hex: String,
    pub ticket: String,
    pub relay_mode: Option<String>,
    pub relay_urls: Option<Vec<String>>,
    pub max_frame_bytes: Option<u32>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeClientInfo {
    pub local_endpoint_id: String,
    pub remote_endpoint_id: String,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeClientEvent {
    /// "frame" | "closed"
    pub kind: String,
    pub payload: Option<String>,
    pub reason: Option<String>,
}

const CLOSE_DRAIN_TIMEOUT: Duration = Duration::from_millis(1500);
const PEER_CLOSE_WAIT_TIMEOUT: Duration = Duration::from_millis(500);

enum WriterCommand {
    Frame {
        payload: String,
        ack: oneshot::Sender<std::result::Result<(), String>>,
    },
    FlushAndFinish {
        ack: oneshot::Sender<()>,
    },
}

struct PendingConn {
    remote_id: String,
    conn: Connection,
}

struct ActiveConn {
    remote_id: String,
    conn: Connection,
    send_tx: mpsc::Sender<WriterCommand>,
}

type ServerTsfn = ThreadsafeFunction<
    NativeServerEvent,
    (),
    NativeServerEvent,
    Status,
    false,
    true,
>;

type ClientTsfn = ThreadsafeFunction<
    NativeClientEvent,
    (),
    NativeClientEvent,
    Status,
    false,
    true,
>;

pub(crate) fn normalize_peer_id(peer_id: &str) -> String {
    peer_id.trim().to_lowercase()
}

#[derive(Debug, Clone)]
pub(crate) enum ParsedRelayMode {
    Default,
    Disabled,
    Custom(Vec<String>),
}

pub(crate) fn parse_relay_mode(
    relay_mode: Option<&str>,
    relay_urls: Option<Vec<String>>,
) -> Result<ParsedRelayMode> {
    match relay_mode.unwrap_or("default") {
        "default" => Ok(ParsedRelayMode::Default),
        "disabled" => {
            if let Some(urls) = relay_urls {
                if urls.iter().any(|u| !u.trim().is_empty()) {
                    return Err(Error::from_reason(
                        "relayUrls cannot be set when relayMode is 'disabled'",
                    ));
                }
            }
            Ok(ParsedRelayMode::Disabled)
        }
        "custom" => {
            let raw_urls = relay_urls.unwrap_or_default();
            if raw_urls.is_empty() {
                return Err(Error::from_reason(
                    "relayUrls must be a non-empty array when relayMode is 'custom'",
                ));
            }
            let mut validated = Vec::with_capacity(raw_urls.len());
            for raw in raw_urls {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(Error::from_reason("relayUrls entries must not be empty"));
                }
                if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
                    return Err(Error::from_reason(format!(
                        "Invalid relayUrl scheme (expected http:// or https://): {trimmed}"
                    )));
                }
                RelayUrl::from_str(trimmed)
                    .map_err(|e| Error::from_reason(format!("Invalid relayUrl '{trimmed}': {e}")))?;
                validated.push(trimmed.to_string());
            }
            RelayMap::try_from_iter(validated.iter().map(String::as_str)).map_err(|e| {
                Error::from_reason(format!("Failed to construct custom RelayMap: {e}"))
            })?;
            Ok(ParsedRelayMode::Custom(validated))
        }
        other => Err(Error::from_reason(format!("Unsupported relayMode: {other}"))),
    }
}

async fn resolve_reader_close_reason(
    conn: &Connection,
    err: crate::framing::FrameIoError,
) -> String {
    // 1. Preserve any existing close reason before touching the connection.
    if let Some(existing) = conn.close_reason() {
        return existing.to_string();
    }

    // 2. For stream EOF or transport I/O errors, wait briefly in case the peer
    //    sent CONNECTION_CLOSE right behind stream FIN (e.g. FlushAndFinish -> close).
    if matches!(
        err,
        crate::framing::FrameIoError::Eof | crate::framing::FrameIoError::Io(_)
    ) {
        if let Ok(peer_err) = tokio::time::timeout(PEER_CLOSE_WAIT_TIMEOUT, conn.closed()).await {
            return peer_err.to_string();
        }
    }

    // 3. No peer close reason arrived — close locally and return the framing error
    //    message directly rather than reading back `LocallyClosed` ("closed").
    let code = match err {
        crate::framing::FrameIoError::TooLarge(_) => CLOSE_CODE_MSG_TOO_BIG,
        crate::framing::FrameIoError::Eof => CLOSE_CODE_NORMAL,
        _ => 1007,
    };
    let msg = err.to_string();
    if conn.close_reason().is_none() {
        conn.close(code.into(), &truncate_close_reason(&msg));
    }
    msg
}

pub(crate) async fn bind_endpoint(
    secret_key_hex: &str,
    alpns: Vec<Vec<u8>>,
    relay_mode: &ParsedRelayMode,
) -> Result<Endpoint> {
    let secret_key = parse_secret_key_hex(secret_key_hex).map_err(Error::from_reason)?;
    let endpoint = match relay_mode {
        ParsedRelayMode::Disabled => Endpoint::builder(presets::Minimal)
            .secret_key(secret_key)
            .relay_mode(RelayMode::Disabled)
            .alpns(alpns)
            .bind()
            .await
            .map_err(|e| Error::from_reason(format!("Failed to bind local iroh endpoint: {e}")))?,
        ParsedRelayMode::Default => {
            let ep = Endpoint::builder(presets::N0)
                .secret_key(secret_key)
                .alpns(alpns)
                .bind()
                .await
                .map_err(|e| Error::from_reason(format!("Failed to bind iroh endpoint: {e}")))?;
            let _ = tokio::time::timeout(Duration::from_secs(5), ep.online()).await;
            ep
        }
        ParsedRelayMode::Custom(urls) => {
            let relay_map =
                RelayMap::try_from_iter(urls.iter().map(String::as_str)).map_err(|e| {
                    Error::from_reason(format!("Failed to construct custom RelayMap: {e}"))
                })?;
            let ep = Endpoint::builder(presets::Minimal)
                .secret_key(secret_key)
                .relay_mode(RelayMode::Custom(relay_map))
                .alpns(alpns)
                .bind()
                .await
                .map_err(|e| {
                    Error::from_reason(format!("Failed to bind custom-relay iroh endpoint: {e}"))
                })?;
            let _ = tokio::time::timeout(Duration::from_secs(5), ep.online()).await;
            ep
        }
    };
    Ok(endpoint)
}

#[napi]
pub struct NativeIrohServer {
    secret_key_hex: String,
    alpn: String,
    relay_mode: ParsedRelayMode,
    max_frame_bytes: usize,
    allow_any_peer: bool,
    allowed_peers: Arc<RwLock<HashSet<String>>>,
    pending_conns: Arc<RwLock<HashMap<u32, PendingConn>>>,
    active_conns: Arc<RwLock<HashMap<u32, ActiveConn>>>,
    tunnel: TunnelServerState,
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    accept_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    callback: Arc<Mutex<Option<Arc<ServerTsfn>>>>,
    next_conn_id: Arc<AtomicU32>,
    stopping: Arc<AtomicBool>,
}

#[napi]
impl NativeIrohServer {
    #[napi(constructor)]
    pub fn new(options: NativeServerOptions) -> Result<Self> {
        let relay_mode = parse_relay_mode(options.relay_mode.as_deref(), options.relay_urls)?;
        let max_frame_bytes = options
            .max_frame_bytes
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_FRAME_BYTES);
        if max_frame_bytes == 0 {
            return Err(Error::from_reason("maxFrameBytes must be > 0"));
        }

        let mut initial_peers = HashSet::new();
        if let Some(peers) = options.allowed_peer_ids {
            for p in peers {
                let norm = normalize_peer_id(&p);
                if !norm.is_empty() {
                    initial_peers.insert(norm);
                }
            }
        }

        let tunnel_enabled = options.tunnel_enabled.unwrap_or(false);
        let tunnel_alpn = options
            .tunnel_alpn
            .unwrap_or_else(|| TCP_TUNNEL_ALPN.to_string());
        let alpn = options.alpn.unwrap_or_else(|| DEFAULT_ALPN.to_string());
        if tunnel_enabled && tunnel_alpn == alpn {
            return Err(Error::from_reason(
                "tunnelAlpn must be distinct from control alpn",
            ));
        }
        let max_streams_per_peer = options
            .tunnel_max_streams_per_peer
            .unwrap_or(DEFAULT_MAX_STREAMS_PER_PEER) as usize;
        if max_streams_per_peer == 0 {
            return Err(Error::from_reason("tunnelMaxStreamsPerPeer must be > 0"));
        }
        let idle_timeout_ms = options
            .tunnel_idle_timeout_ms
            .map(|v| v as u64)
            .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS);
        if idle_timeout_ms == 0 {
            return Err(Error::from_reason("tunnelIdleTimeoutMs must be > 0"));
        }
        let mut initial_targets = HashMap::new();
        if let Some(entries) = options.peer_tunnel_targets {
            for entry in entries {
                let norm = normalize_peer_id(&entry.endpoint_id);
                if norm.is_empty() {
                    return Err(Error::from_reason(
                        "peerTunnelTargets endpointId must not be empty",
                    ));
                }
                let port = validate_tunnel_port(entry.target_port)?;
                initial_targets.insert(norm, port);
            }
        }

        Ok(Self {
            secret_key_hex: options.secret_key_hex,
            alpn,
            relay_mode,
            max_frame_bytes,
            allow_any_peer: options.allow_any_peer.unwrap_or(false),
            allowed_peers: Arc::new(RwLock::new(initial_peers)),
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
            callback: Arc::new(Mutex::new(None)),
            next_conn_id: Arc::new(AtomicU32::new(1)),
            stopping: Arc::new(AtomicBool::new(false)),
        })
    }

    #[napi(ts_args_type = "onEvent: (event: NativeServerEvent) => void")]
    pub fn set_event_handler(&self, on_event: ServerTsfn) -> Result<()> {
        let cb_slot = self.callback.clone();
        let mut guard = cb_slot
            .try_lock()
            .map_err(|_| Error::from_reason("Server callback slot busy"))?;
        *guard = Some(Arc::new(on_event));
        Ok(())
    }

    #[napi]
    pub async fn start(&self) -> Result<NativeServerInfo> {
        {
            let ep_guard = self.endpoint.lock().await;
            if ep_guard.is_some() {
                return Err(Error::from_reason("NativeIrohServer is already started"));
            }
        }
        let tsfn = {
            let cb_guard = self.callback.lock().await;
            cb_guard
                .as_ref()
                .cloned()
                .ok_or_else(|| Error::from_reason("setEventHandler must be called before start()"))?
        };

        self.stopping.store(false, Ordering::SeqCst);
        let mut alpns = vec![self.alpn.as_bytes().to_vec()];
        if self.tunnel.enabled {
            alpns.push(self.tunnel.alpn.as_bytes().to_vec());
        }
        let endpoint = bind_endpoint(&self.secret_key_hex, alpns, &self.relay_mode).await?;

        let addr = endpoint.addr();
        let endpoint_id = addr.id.to_string().to_lowercase();
        let ticket = encode_ticket_from_addr(&addr, &self.alpn).map_err(Error::from_reason)?;
        let tunnel_ticket = if self.tunnel.enabled {
            Some(encode_ticket_from_addr(&addr, &self.tunnel.alpn).map_err(Error::from_reason)?)
        } else {
            None
        };

        {
            let mut ep_guard = self.endpoint.lock().await;
            if self.stopping.load(Ordering::SeqCst) || ep_guard.is_some() {
                drop(ep_guard);
                endpoint.close().await;
                return Err(Error::from_reason(
                    "NativeIrohServer stopped or already started during startup",
                ));
            }
            *ep_guard = Some(endpoint.clone());
        }

        let allowed_peers = self.allowed_peers.clone();
        let allow_any_peer = self.allow_any_peer;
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
                let allowed_peers = allowed_peers.clone();
                let pending_conns = pending_conns.clone();
                let active_conns = active_conns.clone();
                let tunnel_state = tunnel_state.clone_shared();
                let next_conn_id = next_conn_id.clone();
                let stopping = stopping.clone();
                let tsfn = tsfn.clone();

                tokio::spawn(async move {
                    let conn = match incoming.await {
                        Ok(c) => c,
                        Err(_) => return,
                    };

                    let remote_id = conn.remote_id().to_string().to_lowercase();
                    let conn_id = next_conn_id.fetch_add(1, Ordering::Relaxed);

                    if tunnel_state.enabled && conn.alpn() == tunnel_state.alpn.as_bytes() {
                        handle_tunnel_connection(
                            conn,
                            conn_id,
                            remote_id,
                            allow_any_peer,
                            allowed_peers,
                            stopping,
                            tunnel_state,
                        )
                        .await;
                        return;
                    }

                    // Phase 1: Atomically check allowlist & register as pending BEFORE accept_bi()
                    // Strict lock order: allowed_peers -> pending_conns -> active_conns
                    {
                        let allowed = allowed_peers.read().await;
                        if !allow_any_peer && !allowed.contains(&remote_id) {
                            if conn.close_reason().is_none() {
                                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_NOT_ALLOWED");
                            }
                            return;
                        }
                        let mut pending = pending_conns.write().await;
                        if stopping.load(Ordering::SeqCst) {
                            if conn.close_reason().is_none() {
                                conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
                            }
                            return;
                        }
                        pending.insert(
                            conn_id,
                            PendingConn {
                                remote_id: remote_id.clone(),
                                conn: conn.clone(),
                            },
                        );
                    }

                    let (mut send_stream, mut recv_stream) = match conn.accept_bi().await {
                        Ok(pair) => pair,
                        Err(_) => {
                            pending_conns.write().await.remove(&conn_id);
                            if conn.close_reason().is_none() {
                                conn.close(CLOSE_CODE_NORMAL.into(), b"STREAM_ACCEPT_FAILED");
                            }
                            return;
                        }
                    };

                    let (send_tx, mut send_rx) = mpsc::channel::<WriterCommand>(256);

                    // Phase 2: Re-check allowlist & pending state atomically while promoting to active_conns
                    // Eliminates revokePeer TOCTOU window across accept_bi().await.
                    {
                        let allowed = allowed_peers.read().await;
                        let was_pending = pending_conns.write().await.remove(&conn_id).is_some();
                        let mut conns = active_conns.write().await;
                        if stopping.load(Ordering::SeqCst) {
                            if conn.close_reason().is_none() {
                                conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
                            }
                            return;
                        }
                        if !was_pending
                            || conn.close_reason().is_some()
                            || (!allow_any_peer && !allowed.contains(&remote_id))
                        {
                            if conn.close_reason().is_none() {
                                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED");
                            }
                            return;
                        }
                        conns.insert(
                            conn_id,
                            ActiveConn {
                                remote_id: remote_id.clone(),
                                conn: conn.clone(),
                                send_tx,
                            },
                        );
                    }

                    tsfn.call(
                        NativeServerEvent {
                            kind: "connected".to_string(),
                            conn_id,
                            remote_endpoint_id: Some(remote_id),
                            payload: None,
                            reason: None,
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );

                    let writer_conn = conn.clone();
                    let writer_task = tokio::spawn(async move {
                        let mut finished = false;
                        while let Some(cmd) = send_rx.recv().await {
                            match cmd {
                                WriterCommand::Frame { payload, ack } => {
                                    match write_frame(&mut send_stream, &payload, max_frame_bytes).await {
                                        Ok(()) => {
                                            let _ = ack.send(Ok(()));
                                        }
                                        Err(err) => {
                                            let msg = err.to_string();
                                            let code = match err {
                                                crate::framing::FrameIoError::TooLarge(_) => CLOSE_CODE_MSG_TOO_BIG,
                                                _ => 1007,
                                            };
                                            if writer_conn.close_reason().is_none() {
                                                writer_conn.close(
                                                    code.into(),
                                                    &truncate_close_reason(&msg),
                                                );
                                            }
                                            let _ = ack.send(Err(msg));
                                            break;
                                        }
                                    }
                                }
                                WriterCommand::FlushAndFinish { ack } => {
                                    let _ = send_stream.finish();
                                    finished = true;
                                    let _ = tokio::time::timeout(
                                        CLOSE_DRAIN_TIMEOUT,
                                        send_stream.stopped(),
                                    )
                                    .await;
                                    let _ = ack.send(());
                                    break;
                                }
                            }
                        }
                        if !finished {
                            let _ = send_stream.finish();
                        }
                    });

                    let close_reason = loop {
                        match read_frame(&mut recv_stream, max_frame_bytes).await {
                            Ok(payload) => {
                                tsfn.call(
                                    NativeServerEvent {
                                        kind: "frame".to_string(),
                                        conn_id,
                                        remote_endpoint_id: None,
                                        payload: Some(payload),
                                        reason: None,
                                    },
                                    ThreadsafeFunctionCallMode::NonBlocking,
                                );
                            }
                            Err(err) => {
                                break resolve_reader_close_reason(&conn, err).await;
                            }
                        }
                    };

                    writer_task.abort();
                    {
                        let mut conns = active_conns.write().await;
                        conns.remove(&conn_id);
                    }
                    tsfn.call(
                        NativeServerEvent {
                            kind: "closed".to_string(),
                            conn_id,
                            remote_endpoint_id: None,
                            payload: None,
                            reason: Some(close_reason),
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                });
            }
        });

        {
            let mut task_guard = self.accept_task.lock().await;
            *task_guard = Some(handle);
        }

        Ok(NativeServerInfo {
            endpoint_id,
            ticket,
            tunnel_ticket,
        })
    }

    #[napi]
    pub async fn allow_peer(&self, endpoint_id: String) -> Result<()> {
        let norm = normalize_peer_id(&endpoint_id);
        if norm.is_empty() {
            return Err(Error::from_reason("endpointId must not be empty"));
        }
        self.allowed_peers.write().await.insert(norm);
        Ok(())
    }

    #[napi]
    pub async fn set_peer_tunnel_target(&self, endpoint_id: String, target_port: u32) -> Result<()> {
        let norm = normalize_peer_id(&endpoint_id);
        if norm.is_empty() {
            return Err(Error::from_reason("endpointId must not be empty"));
        }
        let port = validate_tunnel_port(target_port)?;
        let mut tunnel_to_close: Vec<TunnelConnEntry> = Vec::new();
        let mut handles_to_abort = Vec::new();
        {
            let mut targets = self.tunnel.peer_targets.write().await;
            let prev = targets.insert(norm.clone(), port);
            if prev.is_some() && prev != Some(port) {
                let mut tconns = self.tunnel.conns.write().await;
                let ids: Vec<u32> = tconns
                    .iter()
                    .filter(|(_, c)| c.remote_id == norm)
                    .map(|(id, _)| *id)
                    .collect();
                for id in ids {
                    if let Some(entry) = tconns.remove(&id) {
                        tunnel_to_close.push(entry);
                    }
                }
                handles_to_abort = self.tunnel.abort_peer_streams(&norm);
            }
        }
        for entry in &tunnel_to_close {
            if entry.conn.close_reason().is_none() {
                entry
                    .conn
                    .close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_CHANGED");
            }
        }
        for h in handles_to_abort {
            h.abort();
        }
        Ok(())
    }

    #[napi]
    pub async fn clear_peer_tunnel_target(&self, endpoint_id: String) -> Result<()> {
        let norm = normalize_peer_id(&endpoint_id);
        let mut tunnel_to_close: Vec<TunnelConnEntry> = Vec::new();
        let handles_to_abort;
        {
            let mut targets = self.tunnel.peer_targets.write().await;
            targets.remove(&norm);
            let mut tconns = self.tunnel.conns.write().await;
            let ids: Vec<u32> = tconns
                .iter()
                .filter(|(_, c)| c.remote_id == norm)
                .map(|(id, _)| *id)
                .collect();
            for id in ids {
                if let Some(entry) = tconns.remove(&id) {
                    tunnel_to_close.push(entry);
                }
            }
            handles_to_abort = self.tunnel.abort_peer_streams(&norm);
        }
        for entry in &tunnel_to_close {
            if entry.conn.close_reason().is_none() {
                entry
                    .conn
                    .close(CLOSE_CODE_FORBIDDEN.into(), b"TUNNEL_TARGET_REVOKED");
            }
        }
        for h in handles_to_abort {
            h.abort();
        }
        Ok(())
    }

    #[napi]
    pub async fn get_peer_tunnel_target(&self, endpoint_id: String) -> Result<Option<u32>> {
        let norm = normalize_peer_id(&endpoint_id);
        Ok(self
            .tunnel
            .peer_targets
            .read()
            .await
            .get(&norm)
            .copied()
            .map(|p| p as u32))
    }

    #[napi]
    pub async fn get_active_tunnel_stream_count(&self, endpoint_id: String) -> Result<u32> {
        let norm = normalize_peer_id(&endpoint_id);
        Ok(self.tunnel.active_stream_count(&norm) as u32)
    }

    #[napi]
    pub async fn revoke_peer(&self, endpoint_id: String) -> Result<()> {
        let norm = normalize_peer_id(&endpoint_id);
        let mut pending_to_close: Vec<PendingConn> = Vec::new();
        let mut active_to_close: Vec<ActiveConn> = Vec::new();
        let mut tunnel_to_close: Vec<TunnelConnEntry> = Vec::new();
        let handles_to_abort;
        {
            // Strict lock order: allowed_peers -> peer_targets -> pending_conns -> active_conns -> tunnel.conns -> tunnel.streams_state
            let mut allowed = self.allowed_peers.write().await;
            allowed.remove(&norm);

            {
                let mut targets = self.tunnel.peer_targets.write().await;
                targets.remove(&norm);
            }

            {
                let mut pending = self.pending_conns.write().await;
                let pending_ids: Vec<u32> = pending
                    .iter()
                    .filter(|(_, c)| c.remote_id == norm)
                    .map(|(id, _)| *id)
                    .collect();
                for id in pending_ids {
                    if let Some(entry) = pending.remove(&id) {
                        pending_to_close.push(entry);
                    }
                }
            }

            {
                let mut conns = self.active_conns.write().await;
                let active_ids: Vec<u32> = conns
                    .iter()
                    .filter(|(_, c)| c.remote_id == norm)
                    .map(|(id, _)| *id)
                    .collect();
                for id in active_ids {
                    if let Some(entry) = conns.remove(&id) {
                        active_to_close.push(entry);
                    }
                }
            }

            {
                let mut tconns = self.tunnel.conns.write().await;
                let tunnel_ids: Vec<u32> = tconns
                    .iter()
                    .filter(|(_, c)| c.remote_id == norm)
                    .map(|(id, _)| *id)
                    .collect();
                for id in tunnel_ids {
                    if let Some(entry) = tconns.remove(&id) {
                        tunnel_to_close.push(entry);
                    }
                }
                handles_to_abort = self.tunnel.abort_peer_streams(&norm);
            }
        }
        // Close QUIC connections BEFORE dropping send_tx so peers see PEER_REVOKED immediately
        for entry in &pending_to_close {
            if entry.conn.close_reason().is_none() {
                entry.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED");
            }
        }
        for entry in &active_to_close {
            if entry.conn.close_reason().is_none() {
                entry.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED");
            }
        }
        for entry in &tunnel_to_close {
            if entry.conn.close_reason().is_none() {
                entry.conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_REVOKED");
            }
        }
        for h in handles_to_abort {
            h.abort();
        }
        drop(pending_to_close);
        drop(active_to_close);
        drop(tunnel_to_close);
        Ok(())
    }

    #[napi]
    pub async fn list_allowed_peers(&self) -> Result<Vec<String>> {
        let set = self.allowed_peers.read().await;
        let mut out: Vec<String> = set.iter().cloned().collect();
        out.sort();
        Ok(out)
    }

    #[napi]
    pub async fn send_frame(&self, conn_id: u32, payload: String) -> Result<()> {
        if payload.is_empty() {
            return Err(Error::from_reason("Frame payload must not be empty"));
        }
        if payload.len() > self.max_frame_bytes {
            return Err(Error::from_reason(format!(
                "Outgoing frame exceeds maxFrameBytes ({})",
                self.max_frame_bytes
            )));
        }
        let tx = {
            let conns = self.active_conns.read().await;
            conns.get(&conn_id).map(|c| c.send_tx.clone())
        };
        let tx = tx.ok_or_else(|| Error::from_reason(format!("Connection {conn_id} is closed")))?;
        let (ack_tx, ack_rx) = oneshot::channel();
        tx.send(WriterCommand::Frame {
            payload,
            ack: ack_tx,
        })
        .await
        .map_err(|_| Error::from_reason(format!("Connection {conn_id} writer closed")))?;
        ack_rx
            .await
            .map_err(|_| Error::from_reason(format!("Connection {conn_id} writer terminated")))?
            .map_err(Error::from_reason)?;
        Ok(())
    }

    #[napi]
    pub async fn close_connection(&self, conn_id: u32, code: u32, reason: String) -> Result<()> {
        let removed = self.active_conns.write().await.remove(&conn_id);
        if let Some(entry) = removed {
            let (ack_tx, ack_rx) = oneshot::channel();
            if entry
                .send_tx
                .send(WriterCommand::FlushAndFinish { ack: ack_tx })
                .await
                .is_ok()
            {
                let _ = tokio::time::timeout(
                    CLOSE_DRAIN_TIMEOUT + Duration::from_millis(100),
                    ack_rx,
                )
                .await;
            }
            if entry.conn.close_reason().is_none() {
                entry.conn.close(code.into(), &truncate_close_reason(&reason));
            }
        }
        Ok(())
    }

    #[napi]
    pub async fn stop(&self) -> Result<()> {
        self.stopping.store(true, Ordering::SeqCst);

        if let Some(task) = self.accept_task.lock().await.take() {
            task.abort();
        }

        let pending: Vec<PendingConn> = self
            .pending_conns
            .write()
            .await
            .drain()
            .map(|(_, v)| v)
            .collect();
        for entry in &pending {
            if entry.conn.close_reason().is_none() {
                entry.conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
            }
        }
        drop(pending);

        let conns: Vec<ActiveConn> = self
            .active_conns
            .write()
            .await
            .drain()
            .map(|(_, v)| v)
            .collect();
        for entry in &conns {
            if entry.conn.close_reason().is_none() {
                entry.conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
            }
        }
        drop(conns);

        let tunnel_conns: Vec<TunnelConnEntry> = self
            .tunnel
            .conns
            .write()
            .await
            .drain()
            .map(|(_, v)| v)
            .collect();
        let handles_to_abort = self.tunnel.abort_all_streams();
        for entry in &tunnel_conns {
            if entry.conn.close_reason().is_none() {
                entry
                    .conn
                    .close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
            }
        }
        for h in handles_to_abort {
            h.abort();
        }
        drop(tunnel_conns);

        if let Some(ep) = self.endpoint.lock().await.take() {
            ep.close().await;
        }

        let _ = self.callback.lock().await.take();
        Ok(())
    }
}

#[napi]
pub struct NativeIrohClient {
    secret_key_hex: String,
    ticket: String,
    relay_mode: ParsedRelayMode,
    max_frame_bytes: usize,
    callback: Arc<Mutex<Option<Arc<ClientTsfn>>>>,
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    connection: Arc<Mutex<Option<Connection>>>,
    send_tx: Arc<Mutex<Option<mpsc::Sender<WriterCommand>>>>,
    writer_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    reader_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    closing: Arc<AtomicBool>,
}

#[napi]
impl NativeIrohClient {
    #[napi(constructor)]
    pub fn new(options: NativeClientOptions) -> Result<Self> {
        let relay_mode = parse_relay_mode(options.relay_mode.as_deref(), options.relay_urls)?;
        let max_frame_bytes = options
            .max_frame_bytes
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_FRAME_BYTES);
        if max_frame_bytes == 0 {
            return Err(Error::from_reason("maxFrameBytes must be > 0"));
        }
        Ok(Self {
            secret_key_hex: options.secret_key_hex,
            ticket: options.ticket,
            relay_mode,
            max_frame_bytes,
            callback: Arc::new(Mutex::new(None)),
            endpoint: Arc::new(Mutex::new(None)),
            connection: Arc::new(Mutex::new(None)),
            send_tx: Arc::new(Mutex::new(None)),
            writer_task: Arc::new(Mutex::new(None)),
            reader_task: Arc::new(Mutex::new(None)),
            closing: Arc::new(AtomicBool::new(false)),
        })
    }

    #[napi(ts_args_type = "onEvent: (event: NativeClientEvent) => void")]
    pub fn set_event_handler(&self, on_event: ClientTsfn) -> Result<()> {
        let mut guard = self
            .callback
            .try_lock()
            .map_err(|_| Error::from_reason("Client callback slot busy"))?;
        *guard = Some(Arc::new(on_event));
        Ok(())
    }

    #[napi]
    pub async fn connect(&self) -> Result<NativeClientInfo> {
        {
            if self.connection.lock().await.is_some() {
                return Err(Error::from_reason("NativeIrohClient is already connected"));
            }
        }
        let tsfn = {
            let cb_guard = self.callback.lock().await;
            cb_guard
                .as_ref()
                .cloned()
                .ok_or_else(|| Error::from_reason("setEventHandler must be called before connect()"))?
        };

        self.closing.store(false, Ordering::SeqCst);

        let ticket_data = decode_ticket(&self.ticket).map_err(Error::from_reason)?;
        let (relay_disabled, custom_relay_urls) = match &self.relay_mode {
            ParsedRelayMode::Default => (false, None),
            ParsedRelayMode::Disabled => (true, None),
            ParsedRelayMode::Custom(urls) => (false, Some(urls.as_slice())),
        };
        let (addr, alpn) = ticket_to_endpoint_addr(&ticket_data, relay_disabled, custom_relay_urls)
            .map_err(Error::from_reason)?;
        let remote_endpoint_id = addr.id.to_string().to_lowercase();

        let endpoint =
            bind_endpoint(&self.secret_key_hex, vec![alpn.clone()], &self.relay_mode).await?;
        if self.closing.load(Ordering::SeqCst) {
            endpoint.close().await;
            return Err(Error::from_reason("NativeIrohClient closed during connect"));
        }
        let local_endpoint_id = endpoint.addr().id.to_string().to_lowercase();

        let conn = match endpoint.connect(addr, &alpn).await {
            Ok(c) => c,
            Err(e) => {
                endpoint.close().await;
                return Err(Error::from_reason(format!("iroh connect failed: {e}")));
            }
        };
        if self.closing.load(Ordering::SeqCst) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"CLOSED_DURING_CONNECT");
            }
            endpoint.close().await;
            return Err(Error::from_reason("NativeIrohClient closed during connect"));
        }

        let (mut send_stream, mut recv_stream) = match conn.open_bi().await {
            Ok(pair) => pair,
            Err(e) => {
                if conn.close_reason().is_none() {
                    conn.close(CLOSE_CODE_NORMAL.into(), b"OPEN_BI_FAILED");
                }
                endpoint.close().await;
                return Err(Error::from_reason(format!("iroh open_bi failed: {e}")));
            }
        };
        if self.closing.load(Ordering::SeqCst) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"CLOSED_DURING_CONNECT");
            }
            endpoint.close().await;
            return Err(Error::from_reason("NativeIrohClient closed during connect"));
        }

        let max_frame_bytes = self.max_frame_bytes;
        let (send_tx, mut send_rx) = mpsc::channel::<WriterCommand>(256);

        let writer_conn = conn.clone();
        let writer_handle = tokio::spawn(async move {
            let mut finished = false;
            while let Some(cmd) = send_rx.recv().await {
                match cmd {
                    WriterCommand::Frame { payload, ack } => {
                        match write_frame(&mut send_stream, &payload, max_frame_bytes).await {
                            Ok(()) => {
                                let _ = ack.send(Ok(()));
                            }
                            Err(err) => {
                                let msg = err.to_string();
                                let code = match err {
                                    crate::framing::FrameIoError::TooLarge(_) => CLOSE_CODE_MSG_TOO_BIG,
                                    _ => 1007,
                                };
                                if writer_conn.close_reason().is_none() {
                                    writer_conn.close(
                                        code.into(),
                                        &truncate_close_reason(&msg),
                                    );
                                }
                                let _ = ack.send(Err(msg));
                                break;
                            }
                        }
                    }
                    WriterCommand::FlushAndFinish { ack } => {
                        let _ = send_stream.finish();
                        finished = true;
                        let _ = tokio::time::timeout(
                            CLOSE_DRAIN_TIMEOUT,
                            send_stream.stopped(),
                        )
                        .await;
                        let _ = ack.send(());
                        break;
                    }
                }
            }
            if !finished {
                let _ = send_stream.finish();
            }
        });

        let reader_conn = conn.clone();
        *self.endpoint.lock().await = Some(endpoint);
        *self.connection.lock().await = Some(conn);
        *self.send_tx.lock().await = Some(send_tx);
        *self.writer_task.lock().await = Some(writer_handle);

        let conn_slot = self.connection.clone();
        let tx_slot = self.send_tx.clone();
        let writer_slot = self.writer_task.clone();
        let reader_handle = tokio::spawn(async move {
            let close_reason = loop {
                match read_frame(&mut recv_stream, max_frame_bytes).await {
                    Ok(payload) => {
                        tsfn.call(
                            NativeClientEvent {
                                kind: "frame".to_string(),
                                payload: Some(payload),
                                reason: None,
                            },
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                    Err(err) => {
                        break resolve_reader_close_reason(&reader_conn, err).await;
                    }
                }
            };
            let _ = conn_slot.lock().await.take();
            let _ = tx_slot.lock().await.take();
            if let Some(w) = writer_slot.lock().await.take() {
                w.abort();
            }
            tsfn.call(
                NativeClientEvent {
                    kind: "closed".to_string(),
                    payload: None,
                    reason: Some(close_reason),
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        });

        *self.reader_task.lock().await = Some(reader_handle);

        Ok(NativeClientInfo {
            local_endpoint_id,
            remote_endpoint_id,
        })
    }

    #[napi]
    pub async fn send_frame(&self, payload: String) -> Result<()> {
        if payload.is_empty() {
            return Err(Error::from_reason("Frame payload must not be empty"));
        }
        if payload.len() > self.max_frame_bytes {
            return Err(Error::from_reason(format!(
                "Outgoing frame exceeds maxFrameBytes ({})",
                self.max_frame_bytes
            )));
        }
        let tx = self.send_tx.lock().await.clone();
        let tx = tx.ok_or_else(|| Error::from_reason("NativeIrohClient is not connected"))?;
        let (ack_tx, ack_rx) = oneshot::channel();
        tx.send(WriterCommand::Frame {
            payload,
            ack: ack_tx,
        })
        .await
        .map_err(|_| Error::from_reason("Client writer channel closed"))?;
        ack_rx
            .await
            .map_err(|_| Error::from_reason("Client writer terminated"))?
            .map_err(Error::from_reason)?;
        Ok(())
    }

    #[napi]
    pub async fn close(&self, code: Option<u32>, reason: Option<String>) -> Result<()> {
        self.closing.store(true, Ordering::SeqCst);
        if let Some(tx) = self.send_tx.lock().await.take() {
            let (ack_tx, ack_rx) = oneshot::channel();
            if tx
                .send(WriterCommand::FlushAndFinish { ack: ack_tx })
                .await
                .is_ok()
            {
                let _ = tokio::time::timeout(
                    CLOSE_DRAIN_TIMEOUT + Duration::from_millis(100),
                    ack_rx,
                )
                .await;
            }
        }
        if let Some(conn) = self.connection.lock().await.take() {
            if conn.close_reason().is_none() {
                let close_code = code.unwrap_or(CLOSE_CODE_NORMAL);
                let close_reason = reason.unwrap_or_else(|| "normal closure".to_string());
                conn.close(close_code.into(), &truncate_close_reason(&close_reason));
            }
        }
        if let Some(task) = self.writer_task.lock().await.take() {
            task.abort();
        }
        if let Some(task) = self.reader_task.lock().await.take() {
            task.abort();
        }
        if let Some(ep) = self.endpoint.lock().await.take() {
            ep.close().await;
        }
        let _ = self.callback.lock().await.take();
        Ok(())
    }
}
