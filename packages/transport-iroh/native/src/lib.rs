mod tunnel;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use workbench_iroh_core::{
    parse_priority, ClientEvent, ClientEventSink, ConnectionPathInfo, IrohClient, IrohClientConfig,
    IrohServer, IrohServerConfig, PendingPairingRecord, ServerEvent, ServerEventSink,
    TunnelTargetConfig,
};

use crate::tunnel::NativeTunnelTargetEntry;

const MAX_INFLIGHT_TELEMETRY_CALLBACKS: usize = 64;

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
pub struct NativePendingPairing {
    pub endpoint_id: String,
    pub label: Option<String>,
    pub received_at_ms: f64,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativePathInfo {
    pub path_kind: String,
    pub rtt_ms: f64,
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

type ServerTsfn =
    ThreadsafeFunction<NativeServerEvent, (), NativeServerEvent, Status, false, true>;
type ClientTsfn =
    ThreadsafeFunction<NativeClientEvent, (), NativeClientEvent, Status, false, true>;

fn to_native_path(info: ConnectionPathInfo) -> NativePathInfo {
    NativePathInfo {
        path_kind: info.path_kind,
        rtt_ms: info.rtt_ms,
    }
}

fn to_native_pending(rec: PendingPairingRecord) -> NativePendingPairing {
    NativePendingPairing {
        endpoint_id: rec.endpoint_id,
        label: rec.label,
        received_at_ms: rec.received_at_ms as f64,
    }
}

struct NapiServerSink {
    tsfn: ServerTsfn,
    telemetry_inflight: Arc<AtomicUsize>,
}

impl ServerEventSink for NapiServerSink {
    fn on_control_event(&self, event: ServerEvent) {
        self.tsfn.call(
            NativeServerEvent {
                kind: event.kind,
                conn_id: event.conn_id,
                remote_endpoint_id: event.remote_endpoint_id,
                payload: event.payload,
                reason: event.reason,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }

    fn on_telemetry_event(&self, event: ServerEvent) {
        // Bounded telemetry delivery: never lets 500fps bursts starve control/estop frames
        let cur = self.telemetry_inflight.fetch_add(1, Ordering::Relaxed);
        if cur >= MAX_INFLIGHT_TELEMETRY_CALLBACKS {
            self.telemetry_inflight.fetch_sub(1, Ordering::Relaxed);
            return;
        }
        let counter = self.telemetry_inflight.clone();
        let status = self.tsfn.call_with_return_value(
            NativeServerEvent {
                kind: event.kind,
                conn_id: event.conn_id,
                remote_endpoint_id: event.remote_endpoint_id,
                payload: event.payload,
                reason: event.reason,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
            move |_res, _env| {
                counter.fetch_sub(1, Ordering::Relaxed);
                Ok(())
            },
        );
        if status != Status::Ok {
            self.telemetry_inflight.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

struct NapiClientSink {
    tsfn: ClientTsfn,
    telemetry_inflight: Arc<AtomicUsize>,
}

impl ClientEventSink for NapiClientSink {
    fn on_control_event(&self, event: ClientEvent) {
        self.tsfn.call(
            NativeClientEvent {
                kind: event.kind,
                payload: event.payload,
                reason: event.reason,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }

    fn on_telemetry_event(&self, event: ClientEvent) {
        let cur = self.telemetry_inflight.fetch_add(1, Ordering::Relaxed);
        if cur >= MAX_INFLIGHT_TELEMETRY_CALLBACKS {
            self.telemetry_inflight.fetch_sub(1, Ordering::Relaxed);
            return;
        }
        let counter = self.telemetry_inflight.clone();
        let status = self.tsfn.call_with_return_value(
            NativeClientEvent {
                kind: event.kind,
                payload: event.payload,
                reason: event.reason,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
            move |_res, _env| {
                counter.fetch_sub(1, Ordering::Relaxed);
                Ok(())
            },
        );
        if status != Status::Ok {
            self.telemetry_inflight.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

#[napi]
pub struct NativeIrohServer {
    inner: IrohServer,
}

#[napi]
impl NativeIrohServer {
    #[napi(constructor)]
    pub fn new(options: NativeServerOptions) -> Result<Self> {
        let peer_tunnel_targets = options.peer_tunnel_targets.map(|list| {
            list.into_iter()
                .map(|e| TunnelTargetConfig {
                    endpoint_id: e.endpoint_id,
                    target_port: e.target_port,
                })
                .collect()
        });
        let inner = IrohServer::new(IrohServerConfig {
            secret_key_hex: options.secret_key_hex,
            alpn: options.alpn,
            relay_mode: options.relay_mode,
            relay_urls: options.relay_urls,
            allowed_peer_ids: options.allowed_peer_ids,
            allow_any_peer: options.allow_any_peer,
            max_frame_bytes: options.max_frame_bytes,
            tunnel_enabled: options.tunnel_enabled,
            tunnel_alpn: options.tunnel_alpn,
            tunnel_max_streams_per_peer: options.tunnel_max_streams_per_peer,
            tunnel_idle_timeout_ms: options.tunnel_idle_timeout_ms,
            peer_tunnel_targets,
        })
        .map_err(Error::from_reason)?;
        Ok(Self { inner })
    }

    #[napi(ts_args_type = "onEvent: (event: NativeServerEvent) => void")]
    pub fn set_event_handler(&self, on_event: ServerTsfn) -> Result<()> {
        let sink = Arc::new(NapiServerSink {
            tsfn: on_event,
            telemetry_inflight: Arc::new(AtomicUsize::new(0)),
        });
        self.inner.set_event_sink(sink).map_err(Error::from_reason)
    }

    #[napi]
    pub async fn start(&self) -> Result<NativeServerInfo> {
        let info = self.inner.start().await.map_err(Error::from_reason)?;
        Ok(NativeServerInfo {
            endpoint_id: info.endpoint_id,
            ticket: info.ticket,
            tunnel_ticket: info.tunnel_ticket,
        })
    }

    #[napi]
    pub async fn allow_peer(&self, endpoint_id: String) -> Result<()> {
        self.inner
            .allow_peer(&endpoint_id)
            .await
            .map_err(Error::from_reason)
    }

    #[napi]
    pub async fn revoke_peer(&self, endpoint_id: String) -> Result<()> {
        self.inner.revoke_peer(&endpoint_id).await;
        Ok(())
    }

    #[napi]
    pub async fn list_allowed_peers(&self) -> Result<Vec<String>> {
        Ok(self.inner.list_allowed_peers().await)
    }

    #[napi]
    pub async fn open_pairing_window(&self, token: String, ttl_ms: Option<u32>) -> Result<String> {
        let ttl = ttl_ms.unwrap_or(60_000) as u64;
        self.inner
            .open_pairing_window(token, ttl)
            .await
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn close_pairing_window(&self) -> Result<()> {
        self.inner.close_pairing_window();
        Ok(())
    }

    #[napi]
    pub fn list_pending_pairings(&self) -> Result<Vec<NativePendingPairing>> {
        Ok(self
            .inner
            .list_pending_pairings()
            .into_iter()
            .map(to_native_pending)
            .collect())
    }

    #[napi]
    pub async fn get_connection_path_info(&self, conn_id: u32) -> Result<Option<NativePathInfo>> {
        Ok(self
            .inner
            .get_connection_path_info(conn_id)
            .await
            .map(to_native_path))
    }

    #[napi]
    pub async fn set_peer_tunnel_target(&self, endpoint_id: String, target_port: u32) -> Result<()> {
        self.inner
            .set_peer_tunnel_target(&endpoint_id, target_port)
            .await
            .map_err(Error::from_reason)
    }

    #[napi]
    pub async fn clear_peer_tunnel_target(&self, endpoint_id: String) -> Result<()> {
        self.inner.clear_peer_tunnel_target(&endpoint_id).await;
        Ok(())
    }

    #[napi]
    pub async fn get_peer_tunnel_target(&self, endpoint_id: String) -> Result<Option<u32>> {
        Ok(self.inner.get_peer_tunnel_target(&endpoint_id).await)
    }

    #[napi]
    pub async fn get_active_tunnel_stream_count(&self, endpoint_id: String) -> Result<u32> {
        Ok(self.inner.get_active_tunnel_stream_count(&endpoint_id))
    }

    #[napi]
    pub async fn send_frame(
        &self,
        conn_id: u32,
        payload: String,
        priority: Option<String>,
    ) -> Result<()> {
        let prio = parse_priority(priority.as_deref()).map_err(Error::from_reason)?;
        self.inner
            .send_frame(conn_id, payload, prio)
            .await
            .map_err(Error::from_reason)
    }

    #[napi]
    pub async fn close_connection(&self, conn_id: u32, code: u32, reason: String) -> Result<()> {
        self.inner.close_connection(conn_id, code, &reason).await;
        Ok(())
    }

    #[napi]
    pub async fn stop(&self) -> Result<()> {
        self.inner.stop().await;
        Ok(())
    }
}

#[napi]
pub struct NativeIrohClient {
    inner: IrohClient,
}

#[napi]
impl NativeIrohClient {
    #[napi(constructor)]
    pub fn new(options: NativeClientOptions) -> Result<Self> {
        let inner = IrohClient::new(IrohClientConfig {
            secret_key_hex: options.secret_key_hex,
            ticket: options.ticket,
            relay_mode: options.relay_mode,
            relay_urls: options.relay_urls,
            max_frame_bytes: options.max_frame_bytes,
        })
        .map_err(Error::from_reason)?;
        Ok(Self { inner })
    }

    #[napi(ts_args_type = "onEvent: (event: NativeClientEvent) => void")]
    pub fn set_event_handler(&self, on_event: ClientTsfn) -> Result<()> {
        let sink = Arc::new(NapiClientSink {
            tsfn: on_event,
            telemetry_inflight: Arc::new(AtomicUsize::new(0)),
        });
        self.inner.set_event_sink(sink).map_err(Error::from_reason)
    }

    #[napi]
    pub async fn connect(&self) -> Result<NativeClientInfo> {
        let info = self.inner.connect().await.map_err(Error::from_reason)?;
        Ok(NativeClientInfo {
            local_endpoint_id: info.local_endpoint_id,
            remote_endpoint_id: info.remote_endpoint_id,
        })
    }

    #[napi]
    pub async fn send_frame(&self, payload: String, priority: Option<String>) -> Result<()> {
        let prio = parse_priority(priority.as_deref()).map_err(Error::from_reason)?;
        self.inner
            .send_frame(payload, prio)
            .await
            .map_err(Error::from_reason)
    }

    #[napi]
    pub async fn get_path_info(&self) -> Result<Option<NativePathInfo>> {
        Ok(self.inner.get_path_info().await.map(to_native_path))
    }

    #[napi]
    pub async fn network_change(&self) -> Result<()> {
        self.inner.network_change().await;
        Ok(())
    }

    #[napi]
    pub async fn close(&self, code: Option<u32>, reason: Option<String>) -> Result<()> {
        self.inner.close(code, reason).await;
        Ok(())
    }
}
