use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::Connection;
use tokio::net::TcpStream;
use tokio::sync::RwLock;
use tokio::task::AbortHandle;

use crate::framing::{CLOSE_CODE_FORBIDDEN, CLOSE_CODE_GOING_AWAY, CLOSE_CODE_NORMAL};
use crate::pump::pump_bidirectional;

pub const TCP_TUNNEL_ALPN: &str = "workbench/tcp-tunnel/v1";
pub const TUNNEL_STREAM_VERSION: u8 = 0x01;
pub const DEFAULT_MAX_STREAMS_PER_PEER: u32 = 64;
pub const DEFAULT_MAX_CONNS_PER_PEER: usize = 8;
pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 300_000;
pub const CLOSE_CODE_IDLE_TIMEOUT: u32 = 408;
pub const CLOSE_CODE_TOO_MANY_STREAMS: u32 = 429;

const STREAM_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

pub fn validate_tunnel_port(port: u32) -> Result<u16, String> {
    if port == 0 || port > u16::MAX as u32 {
        return Err(format!(
            "INVALID_TUNNEL_PORT: port must be between 1 and 65535, got {port}"
        ));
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
    pub handles: HashMap<String, HashMap<u64, (u32, AbortHandle)>>,
    pub generations: HashMap<String, u64>,
}

pub struct TunnelServerState {
    pub enabled: bool,
    pub alpn: String,
    pub max_streams_per_peer: usize,
    pub max_conns_per_peer: usize,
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
            max_conns_per_peer: DEFAULT_MAX_CONNS_PER_PEER,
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
            max_conns_per_peer: self.max_conns_per_peer,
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
            Some(map) => map.into_values().map(|(_, h)| h).collect(),
            None => Vec::new(),
        }
    }

    pub fn abort_conn_streams(&self, peer_id: &str, conn_id: u32) -> Vec<AbortHandle> {
        let mut state = self
            .streams_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(peer_map) = state.handles.get_mut(peer_id) else {
            return Vec::new();
        };
        let matching_ids: Vec<u64> = peer_map
            .iter()
            .filter(|(_, (cid, _))| *cid == conn_id)
            .map(|(sid, _)| *sid)
            .collect();
        let mut out = Vec::with_capacity(matching_ids.len());
        for sid in matching_ids {
            if let Some((_, h)) = peer_map.remove(&sid) {
                out.push(h);
            }
        }
        if peer_map.is_empty() {
            state.handles.remove(peer_id);
        }
        out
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
                out.extend(map.into_values().map(|(_, h)| h));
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

    fn register_abort_handle(
        &self,
        peer_id: &str,
        conn_id: u32,
        stream_id: u64,
        gen: u64,
        handle: AbortHandle,
    ) {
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
            .insert(stream_id, (conn_id, handle));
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
        let peer_conn_count = conns.values().filter(|c| c.remote_id == remote_id).count();
        if peer_conn_count >= tunnel.max_conns_per_peer {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_TOO_MANY_STREAMS.into(), b"TOO_MANY_CONNECTIONS");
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

        tunnel.register_abort_handle(&remote_id, conn_id, stream_id, gen, handle.abort_handle());
    }

    // Abort in-flight streams owned by this connection when accept_bi() exits
    for h in tunnel.abort_conn_streams(&remote_id, conn_id) {
        h.abort();
    }
    tunnel.conns.write().await.remove(&conn_id);
}
