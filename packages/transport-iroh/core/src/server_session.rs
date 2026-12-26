use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use iroh::endpoint::Connection;
use tokio::sync::{mpsc, Notify, RwLock};

use crate::endpoint::normalize_peer_id;
use crate::framing::{
    read_frame, FramePriority, CLOSE_CODE_FORBIDDEN, CLOSE_CODE_GOING_AWAY, CLOSE_CODE_NORMAL,
};
use crate::pair::{handle_pairing_connection, PairingWindowState, PAIRING_ALPN};
use crate::server::{ActiveConn, PendingConn, ServerEvent, ServerEventSink};
use crate::stream_io::{
    resolve_reader_close_reason, spawn_datagram_reader, spawn_priority_writer, WriterCommand,
    CONTROL_CHANNEL_CAP,
};
use crate::tunnel_server::{handle_tunnel_connection, TunnelServerState};

pub(crate) struct IncomingDispatchContext {
    pub allow_any_peer: bool,
    pub allowed_peers: Arc<RwLock<HashSet<String>>>,
    pub pairing_state: Arc<PairingWindowState>,
    pub pending_conns: Arc<RwLock<HashMap<u32, PendingConn>>>,
    pub active_conns: Arc<RwLock<HashMap<u32, ActiveConn>>>,
    pub tunnel_state: TunnelServerState,
    pub stopping: Arc<AtomicBool>,
    pub max_frame_bytes: usize,
    pub sink: Arc<dyn ServerEventSink>,
}

pub(crate) async fn handle_incoming_connection(
    conn: Connection,
    conn_id: u32,
    ctx: IncomingDispatchContext,
) {
    let remote_id = normalize_peer_id(&conn.remote_id().to_string());
    if conn.alpn() == PAIRING_ALPN.as_bytes() {
        handle_pairing_connection(conn, remote_id, ctx.pairing_state).await;
        return;
    }
    if ctx.tunnel_state.enabled && conn.alpn() == ctx.tunnel_state.alpn.as_bytes() {
        handle_tunnel_connection(
            conn,
            conn_id,
            remote_id,
            ctx.allow_any_peer,
            ctx.allowed_peers,
            ctx.stopping,
            ctx.tunnel_state,
        )
        .await;
        return;
    }

    // Strict lock order: allowed_peers -> pending_conns -> active_conns
    {
        let allowed = ctx.allowed_peers.read().await;
        if !ctx.allow_any_peer && !allowed.contains(&remote_id) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_FORBIDDEN.into(), b"PEER_NOT_ALLOWED");
            }
            return;
        }
        let mut pending = ctx.pending_conns.write().await;
        if ctx.stopping.load(Ordering::SeqCst) {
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

    let (send_stream, mut recv_stream) = match conn.accept_bi().await {
        Ok(pair) => pair,
        Err(_) => {
            ctx.pending_conns.write().await.remove(&conn_id);
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"STREAM_ACCEPT_FAILED");
            }
            return;
        }
    };
    let _ = send_stream.set_priority(10);

    let (control_tx, control_rx) = mpsc::channel::<WriterCommand>(CONTROL_CHANNEL_CAP);
    let telemetry_queue = Arc::new(StdMutex::new(VecDeque::<String>::new()));
    let telemetry_notify = Arc::new(Notify::new());

    {
        let allowed = ctx.allowed_peers.read().await;
        let was_pending = ctx.pending_conns.write().await.remove(&conn_id).is_some();
        let mut conns = ctx.active_conns.write().await;
        if ctx.stopping.load(Ordering::SeqCst) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_GOING_AWAY.into(), b"SERVER_STOPPED");
            }
            return;
        }
        if !was_pending
            || conn.close_reason().is_some()
            || (!ctx.allow_any_peer && !allowed.contains(&remote_id))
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
                control_tx,
                telemetry_queue: telemetry_queue.clone(),
                telemetry_notify: telemetry_notify.clone(),
            },
        );
    }

    ctx.sink.on_control_event(ServerEvent {
        kind: "connected".to_string(),
        conn_id,
        remote_endpoint_id: Some(remote_id),
        payload: None,
        reason: None,
        priority: FramePriority::Control,
    });

    let writer_task = spawn_priority_writer(
        conn.clone(),
        send_stream,
        control_rx,
        telemetry_queue,
        telemetry_notify,
        ctx.max_frame_bytes,
    );
    let dgram_sink = ctx.sink.clone();
    let dgram_task = spawn_datagram_reader(conn.clone(), ctx.max_frame_bytes, move |payload| {
        dgram_sink.on_telemetry_event(ServerEvent {
            kind: "frame".to_string(),
            conn_id,
            remote_endpoint_id: None,
            payload: Some(payload),
            reason: None,
            priority: FramePriority::Telemetry,
        });
    });

    let close_reason = loop {
        match read_frame(&mut recv_stream, ctx.max_frame_bytes).await {
            Ok(payload) => ctx.sink.on_control_event(ServerEvent {
                kind: "frame".to_string(),
                conn_id,
                remote_endpoint_id: None,
                payload: Some(payload),
                reason: None,
                priority: FramePriority::Control,
            }),
            Err(err) => break resolve_reader_close_reason(&conn, err).await,
        }
    };

    dgram_task.abort();
    writer_task.abort();
    ctx.active_conns.write().await.remove(&conn_id);
    ctx.sink.on_control_event(ServerEvent {
        kind: "closed".to_string(),
        conn_id,
        remote_endpoint_id: None,
        payload: None,
        reason: Some(close_reason),
        priority: FramePriority::Control,
    });
}
