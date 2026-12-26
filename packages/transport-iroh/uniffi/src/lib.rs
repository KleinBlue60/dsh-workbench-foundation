use std::sync::{Arc, OnceLock};

use iroh::SecretKey;
use tokio::runtime::Runtime;
use workbench_iroh_core::{
    parse_relay_mode, parse_secret_key_hex, submit_pairing_proof, IrohTunnelClient,
    TunnelClientConfig, TunnelClientEvent, TunnelClientEventSink,
};

uniffi::setup_scaffolding!();

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("wb-iroh-mobile")
            .build()
            .expect("failed to initialize tokio runtime for workbench-iroh-uniffi")
    })
}

/// Initializes iroh's Android JNI DNS context so `iroh` resolves DNS records reliably on Android.
/// Call once from `Application.onCreate` or `TunnelForegroundService.onCreate` with `applicationContext`.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_dev_workbench_irohshell_IrohBridge_nativeInitAndroidContext(
    env: jni::JNIEnv,
    _class: jni::objects::JClass,
    app_context: jni::objects::JObject,
) {
    let Ok(vm) = env.get_java_vm() else {
        return;
    };
    let Ok(global_ctx) = env.new_global_ref(app_context) else {
        return;
    };
    let vm_ptr = vm.get_java_vm_pointer() as *mut std::ffi::c_void;
    let ctx_ptr = global_ctx.as_raw() as *mut std::ffi::c_void;
    // Leak global ref intentionally so the JVM ApplicationContext remains valid for process lifetime.
    std::mem::forget(global_ctx);
    unsafe {
        iroh::dns::install_android_jni_context(vm_ptr, ctx_ptr);
    }
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum AndroidIrohError {
    #[error("Invalid configuration: {message}")]
    InvalidConfig { message: String },
    #[error("Transport error: {message}")]
    Transport { message: String },
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct AndroidTunnelInfo {
    pub local_endpoint_id: String,
    pub remote_endpoint_id: String,
    pub local_host: String,
    pub local_port: u32,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct AndroidPathInfo {
    pub path_kind: String,
    pub rtt_ms: f64,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct AndroidPairingResult {
    pub ok: bool,
    pub code: String,
    pub endpoint_id: Option<String>,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct AndroidTunnelEvent {
    pub kind: String,
    pub attempt: Option<u32>,
    pub reason: Option<String>,
}

#[uniffi::export(callback_interface)]
pub trait AndroidTunnelListener: Send + Sync {
    fn on_event(&self, event: AndroidTunnelEvent);
}

struct BridgeSink {
    listener: Arc<dyn AndroidTunnelListener>,
}

impl TunnelClientEventSink for BridgeSink {
    fn on_event(&self, event: TunnelClientEvent) {
        self.listener.on_event(AndroidTunnelEvent {
            kind: event.kind,
            attempt: event.attempt,
            reason: event.reason,
        });
    }
}

#[uniffi::export]
pub fn generate_secret_key_hex() -> String {
    let key = SecretKey::generate(&mut rand::rng());
    hex::encode(key.to_bytes())
}

#[uniffi::export]
pub fn derive_endpoint_id(secret_key_hex: String) -> Result<String, AndroidIrohError> {
    let key = parse_secret_key_hex(&secret_key_hex)
        .map_err(|message| AndroidIrohError::InvalidConfig { message })?;
    Ok(key.public().to_string().to_lowercase())
}

#[uniffi::export]
pub fn pair_with_gateway(
    secret_key_hex: String,
    pairing_ticket: String,
    token: String,
    label: Option<String>,
    relay_mode: Option<String>,
    relay_urls: Option<Vec<String>>,
) -> Result<AndroidPairingResult, AndroidIrohError> {
    let parsed_relay = parse_relay_mode(relay_mode.as_deref(), relay_urls)
        .map_err(|message| AndroidIrohError::InvalidConfig { message })?;
    let resp = runtime()
        .block_on(submit_pairing_proof(
            &secret_key_hex,
            &pairing_ticket,
            &token,
            label,
            &parsed_relay,
        ))
        .map_err(|message| AndroidIrohError::Transport { message })?;
    Ok(AndroidPairingResult {
        ok: resp.ok,
        code: resp.code,
        endpoint_id: resp.endpoint_id,
    })
}

#[derive(uniffi::Object)]
pub struct AndroidIrohTunnel {
    inner: IrohTunnelClient,
}

#[uniffi::export]
impl AndroidIrohTunnel {
    /// Creates a loopback-only Android `iroh` tunnel client pinned to `127.0.0.1:<local_port>`
    /// (so WebView/Custom Tabs preserves `window.isSecureContext === true` and 30-day session cookies).
    #[uniffi::constructor]
    pub fn new(
        secret_key_hex: String,
        ticket: String,
        local_port: u32,
        relay_mode: Option<String>,
        relay_urls: Option<Vec<String>>,
    ) -> Result<Arc<Self>, AndroidIrohError> {
        let inner = IrohTunnelClient::new(TunnelClientConfig {
            secret_key_hex,
            ticket,
            local_host: Some("127.0.0.1".to_string()),
            local_port: Some(local_port),
            relay_mode,
            relay_urls,
            reconnect: Some(true),
            reconnect_initial_delay_ms: Some(250),
            reconnect_max_delay_ms: Some(5_000),
            max_reconnect_attempts: None,
            idle_timeout_ms: Some(300_000),
            max_concurrent_streams: Some(64),
            stop_on_forbidden: Some(true),
        })
        .map_err(|message| AndroidIrohError::InvalidConfig { message })?;
        Ok(Arc::new(Self { inner }))
    }

    pub fn set_listener(
        &self,
        listener: Box<dyn AndroidTunnelListener>,
    ) -> Result<(), AndroidIrohError> {
        let sink = Arc::new(BridgeSink {
            listener: Arc::from(listener),
        });
        self.inner
            .set_event_sink(sink)
            .map_err(|message| AndroidIrohError::Transport { message })
    }

    pub fn start(&self) -> Result<AndroidTunnelInfo, AndroidIrohError> {
        let info = runtime()
            .block_on(self.inner.start())
            .map_err(|message| AndroidIrohError::Transport { message })?;
        Ok(AndroidTunnelInfo {
            local_endpoint_id: info.local_endpoint_id,
            remote_endpoint_id: info.remote_endpoint_id,
            local_host: info.local_host,
            local_port: info.local_port,
        })
    }

    /// Invoked from Android `ConnectivityManager.NetworkCallback` on WiFi <-> 5G handoff.
    pub fn network_change(&self) {
        runtime().block_on(self.inner.network_change());
    }

    pub fn is_connected(&self) -> bool {
        runtime().block_on(self.inner.is_connected())
    }

    pub fn path_info(&self) -> Option<AndroidPathInfo> {
        runtime()
            .block_on(self.inner.get_path_info())
            .map(|p| AndroidPathInfo {
                path_kind: p.path_kind,
                rtt_ms: p.rtt_ms,
            })
    }

    pub fn stop(&self) {
        runtime().block_on(self.inner.stop());
    }
}
