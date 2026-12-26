use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::Connection;
use iroh::{Endpoint, EndpointAddr};
use tokio::net::TcpListener;
use tokio::sync::{Notify, RwLock, Semaphore};
use tokio::task::JoinHandle;

use crate::framing::{CLOSE_CODE_GOING_AWAY, CLOSE_CODE_NORMAL};
use crate::pump::pump_bidirectional;
use crate::tunnel_client::{
    is_terminal_auth_close_reason, ClientStreamGuard, ClientStreamHandles, TunnelClientEvent,
    TunnelClientEventSink, DEFAULT_MAX_FORBIDDEN_RETRIES,
};
use crate::tunnel_server::TUNNEL_STREAM_VERSION;

const TUNNEL_CONNECT_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) struct AcceptLoopArgs {
    pub listener: TcpListener,
    pub active_conn: Arc<RwLock<Option<Connection>>>,
    pub conn_ready: Arc<Notify>,
    pub drop_notify: Arc<Notify>,
    pub stop_notify: Arc<Notify>,
    pub stopping: Arc<AtomicBool>,
    pub client_streams: Arc<StdMutex<ClientStreamHandles>>,
    pub next_stream_id: Arc<AtomicU64>,
    pub idle_timeout: Duration,
    pub max_concurrent_streams: usize,
}

pub(crate) fn spawn_accept_loop(args: AcceptLoopArgs) -> JoinHandle<()> {
    let stream_sem = Arc::new(Semaphore::new(args.max_concurrent_streams));
    tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                res = args.listener.accept() => res,
                _ = args.stop_notify.notified() => break,
            };
            let (tcp, _) = match accepted {
                Ok(pair) => pair,
                Err(_) => break,
            };
            let Ok(permit) = stream_sem.clone().try_acquire_owned() else {
                drop(tcp);
                continue;
            };
            let active_conn = args.active_conn.clone();
            let conn_ready = args.conn_ready.clone();
            let drop_notify = args.drop_notify.clone();
            let stopping = args.stopping.clone();
            let client_streams = args.client_streams.clone();
            let stream_id = args.next_stream_id.fetch_add(1, Ordering::Relaxed);
            let idle_timeout = args.idle_timeout;

            let stream_handle = tokio::spawn(async move {
                let _permit = permit;
                let _guard = ClientStreamGuard {
                    map: client_streams,
                    id: stream_id,
                };
                let Some(conn) = wait_for_connection(
                    &active_conn,
                    &conn_ready,
                    &stopping,
                    TUNNEL_CONNECT_WAIT_TIMEOUT,
                )
                .await
                else {
                    return;
                };
                let (mut send_stream, recv_stream) = match conn.open_bi().await {
                    Ok(pair) => pair,
                    Err(_) => {
                        if conn.close_reason().is_some() {
                            let is_current = active_conn
                                .read()
                                .await
                                .as_ref()
                                .map(|c| c.stable_id() == conn.stable_id())
                                .unwrap_or(false);
                            if is_current {
                                drop_notify.notify_one();
                            }
                        }
                        return;
                    }
                };
                if send_stream.write_all(&[TUNNEL_STREAM_VERSION]).await.is_err() {
                    let _ = send_stream.reset(CLOSE_CODE_NORMAL.into());
                    return;
                }
                pump_bidirectional(send_stream, recv_stream, tcp, idle_timeout).await;
            });

            let abort_h = stream_handle.abort_handle();
            let mut map = args.client_streams.lock().unwrap_or_else(|e| e.into_inner());
            if args.stopping.load(Ordering::SeqCst) {
                abort_h.abort();
            } else {
                map.handles.insert(stream_id, abort_h);
            }
        }
    })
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

pub(crate) struct ReconnectSupervisorArgs {
    pub endpoint: Endpoint,
    pub addr: EndpointAddr,
    pub alpn: Vec<u8>,
    pub initial_conn: Connection,
    pub active_conn: Arc<RwLock<Option<Connection>>>,
    pub conn_ready: Arc<Notify>,
    pub drop_notify: Arc<Notify>,
    pub stop_notify: Arc<Notify>,
    pub stopping: Arc<AtomicBool>,
    pub reconnect: bool,
    pub initial_delay: Duration,
    pub max_delay: Duration,
    pub max_attempts: Option<u32>,
    pub stop_on_forbidden: bool,
    pub sink: Option<Arc<dyn TunnelClientEventSink>>,
}

pub(crate) fn spawn_reconnect_supervisor(args: ReconnectSupervisorArgs) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut current_conn = args.initial_conn;
        let mut connected_at = tokio::time::Instant::now();
        let mut delay = args.initial_delay;
        let mut consecutive_forbidden: u32 = 0;

        loop {
            let closed_reason = tokio::select! {
                reason = current_conn.closed() => reason.to_string(),
                _ = args.drop_notify.notified() => {
                    if let Some(existing) = current_conn.close_reason() {
                        existing.to_string()
                    } else {
                        continue;
                    }
                }
                _ = args.stop_notify.notified() => break,
            };

            {
                let mut slot = args.active_conn.write().await;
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
            if args.stopping.load(Ordering::SeqCst) {
                break;
            }

            if connected_at.elapsed() >= Duration::from_secs(2) {
                delay = args.initial_delay;
                consecutive_forbidden = 0;
            } else {
                delay = delay.saturating_mul(2).min(args.max_delay);
            }

            let is_forbidden = is_terminal_auth_close_reason(&closed_reason);
            if is_forbidden {
                consecutive_forbidden = consecutive_forbidden.saturating_add(1);
            } else {
                consecutive_forbidden = 0;
            }

            let should_stop_forbidden = is_forbidden
                && (args.stop_on_forbidden || consecutive_forbidden > DEFAULT_MAX_FORBIDDEN_RETRIES);

            if !args.reconnect || should_stop_forbidden {
                if let Some(cb) = args.sink.as_ref() {
                    cb.on_event(TunnelClientEvent {
                        kind: "stopped".to_string(),
                        attempt: None,
                        reason: Some(closed_reason),
                    });
                }
                break;
            }

            let mut attempt: u32 = 0;
            let reconnected = loop {
                if args.stopping.load(Ordering::SeqCst) {
                    break None;
                }
                if let Some(limit) = args.max_attempts {
                    if attempt >= limit {
                        if let Some(cb) = args.sink.as_ref() {
                            cb.on_event(TunnelClientEvent {
                                kind: "stopped".to_string(),
                                attempt: Some(attempt),
                                reason: Some(format!(
                                    "Max reconnect attempts ({limit}) reached: {closed_reason}"
                                )),
                            });
                        }
                        break None;
                    }
                }
                attempt = attempt.saturating_add(1);
                if let Some(cb) = args.sink.as_ref() {
                    cb.on_event(TunnelClientEvent {
                        kind: "reconnecting".to_string(),
                        attempt: Some(attempt),
                        reason: Some(closed_reason.clone()),
                    });
                }

                tokio::select! {
                    _ = tokio::time::sleep(delay) => {},
                    _ = args.stop_notify.notified() => break None,
                }
                if args.stopping.load(Ordering::SeqCst) {
                    break None;
                }

                match args.endpoint.connect(args.addr.clone(), &args.alpn).await {
                    Ok(next_conn) => break Some(next_conn),
                    Err(e) => {
                        let err_str = e.to_string();
                        if is_terminal_auth_close_reason(&err_str) {
                            consecutive_forbidden = consecutive_forbidden.saturating_add(1);
                            if args.stop_on_forbidden
                                || consecutive_forbidden > DEFAULT_MAX_FORBIDDEN_RETRIES
                            {
                                if let Some(cb) = args.sink.as_ref() {
                                    cb.on_event(TunnelClientEvent {
                                        kind: "stopped".to_string(),
                                        attempt: Some(attempt),
                                        reason: Some(err_str),
                                    });
                                }
                                break None;
                            }
                        }
                        if let Some(cb) = args.sink.as_ref() {
                            cb.on_event(TunnelClientEvent {
                                kind: "error".to_string(),
                                attempt: Some(attempt),
                                reason: Some(err_str),
                            });
                        }
                        delay = delay.saturating_mul(2).min(args.max_delay);
                    }
                }
            };

            let Some(next_conn) = reconnected else {
                break;
            };
            if args.stopping.load(Ordering::SeqCst) {
                if next_conn.close_reason().is_none() {
                    next_conn.close(CLOSE_CODE_NORMAL.into(), b"CLIENT_STOPPED");
                }
                break;
            }
            *args.active_conn.write().await = Some(next_conn.clone());
            args.conn_ready.notify_waiters();
            if let Some(cb) = args.sink.as_ref() {
                cb.on_event(TunnelClientEvent {
                    kind: "connected".to_string(),
                    attempt: Some(attempt),
                    reason: None,
                });
            }
            connected_at = tokio::time::Instant::now();
            current_conn = next_conn;
        }
    })
}
