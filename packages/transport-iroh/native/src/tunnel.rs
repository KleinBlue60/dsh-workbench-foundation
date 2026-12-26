use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use workbench_iroh_core::{
    IrohTunnelClient, TunnelClientConfig, TunnelClientEvent, TunnelClientEventSink,
};

use crate::NativePathInfo;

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
    pub max_concurrent_streams: Option<u32>,
    pub stop_on_forbidden: Option<bool>,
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

type TunnelClientTsfn =
    ThreadsafeFunction<NativeTunnelClientEvent, (), NativeTunnelClientEvent, Status, false, true>;

struct NapiTunnelSink {
    tsfn: TunnelClientTsfn,
}

impl TunnelClientEventSink for NapiTunnelSink {
    fn on_event(&self, event: TunnelClientEvent) {
        self.tsfn.call(
            NativeTunnelClientEvent {
                kind: event.kind,
                attempt: event.attempt,
                reason: event.reason,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}

#[napi]
pub struct NativeIrohTunnelClient {
    inner: IrohTunnelClient,
}

#[napi]
impl NativeIrohTunnelClient {
    #[napi(constructor)]
    pub fn new(options: NativeTunnelClientOptions) -> Result<Self> {
        let inner = IrohTunnelClient::new(TunnelClientConfig {
            secret_key_hex: options.secret_key_hex,
            ticket: options.ticket,
            local_host: options.local_host,
            local_port: options.local_port,
            relay_mode: options.relay_mode,
            relay_urls: options.relay_urls,
            reconnect: options.reconnect,
            reconnect_initial_delay_ms: options.reconnect_initial_delay_ms,
            reconnect_max_delay_ms: options.reconnect_max_delay_ms,
            max_reconnect_attempts: options.max_reconnect_attempts,
            idle_timeout_ms: options.idle_timeout_ms,
            max_concurrent_streams: options.max_concurrent_streams,
            stop_on_forbidden: options.stop_on_forbidden,
        })
        .map_err(Error::from_reason)?;
        Ok(Self { inner })
    }

    #[napi(ts_args_type = "onEvent: (event: NativeTunnelClientEvent) => void")]
    pub fn set_event_handler(&self, on_event: TunnelClientTsfn) -> Result<()> {
        let sink = Arc::new(NapiTunnelSink { tsfn: on_event });
        self.inner.set_event_sink(sink).map_err(Error::from_reason)
    }

    #[napi]
    pub async fn start(&self) -> Result<NativeTunnelClientInfo> {
        let info = self.inner.start().await.map_err(Error::from_reason)?;
        Ok(NativeTunnelClientInfo {
            local_endpoint_id: info.local_endpoint_id,
            remote_endpoint_id: info.remote_endpoint_id,
            local_host: info.local_host,
            local_port: info.local_port,
        })
    }

    #[napi]
    pub async fn is_connected(&self) -> Result<bool> {
        Ok(self.inner.is_connected().await)
    }

    #[napi]
    pub async fn get_path_info(&self) -> Result<Option<NativePathInfo>> {
        Ok(self.inner.get_path_info().await.map(|p| NativePathInfo {
            path_kind: p.path_kind,
            rtt_ms: p.rtt_ms,
        }))
    }

    #[napi]
    pub async fn network_change(&self) -> Result<()> {
        self.inner.network_change().await;
        Ok(())
    }

    #[napi]
    pub async fn stop(&self) -> Result<()> {
        self.inner.stop().await;
        Ok(())
    }
}
