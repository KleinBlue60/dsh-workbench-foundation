use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use iroh::endpoint::Connection;
use iroh::Endpoint;
use tokio::sync::{mpsc, oneshot, Mutex, Notify};
use tokio::task::JoinHandle;

use crate::endpoint::{
    bind_endpoint, inspect_connection_path, parse_relay_mode, ConnectionPathInfo, ParsedRelayMode,
};
use crate::framing::{
    read_frame, truncate_close_reason, FramePriority, CLOSE_CODE_NORMAL, DEFAULT_MAX_FRAME_BYTES,
};
use crate::stream_io::{
    push_telemetry_bounded, resolve_reader_close_reason, spawn_datagram_reader,
    spawn_priority_writer, WriterCommand, CLOSE_DRAIN_TIMEOUT, CONTROL_CHANNEL_CAP,
};
use crate::ticket::{decode_ticket, ticket_to_endpoint_addr};

#[derive(Debug, Clone)]
pub struct IrohClientConfig {
    pub secret_key_hex: String,
    pub ticket: String,
    pub relay_mode: Option<String>,
    pub relay_urls: Option<Vec<String>>,
    pub max_frame_bytes: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct ClientInfo {
    pub local_endpoint_id: String,
    pub remote_endpoint_id: String,
}

#[derive(Debug, Clone)]
pub struct ClientEvent {
    /// `"frame"` | `"closed"`
    pub kind: String,
    pub payload: Option<String>,
    pub reason: Option<String>,
    pub priority: FramePriority,
}

pub trait ClientEventSink: Send + Sync + 'static {
    fn on_control_event(&self, event: ClientEvent);
    fn on_telemetry_event(&self, event: ClientEvent);
}

pub struct IrohClient {
    secret_key_hex: String,
    ticket: String,
    relay_mode: ParsedRelayMode,
    max_frame_bytes: usize,
    sink: Arc<Mutex<Option<Arc<dyn ClientEventSink>>>>,
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    connection: Arc<Mutex<Option<Connection>>>,
    control_tx: Arc<Mutex<Option<mpsc::Sender<WriterCommand>>>>,
    telemetry_queue: Arc<StdMutex<VecDeque<String>>>,
    telemetry_notify: Arc<Notify>,
    writer_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    reader_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    dgram_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    closing: Arc<AtomicBool>,
}

impl IrohClient {
    pub fn new(options: IrohClientConfig) -> Result<Self, String> {
        let relay_mode = parse_relay_mode(options.relay_mode.as_deref(), options.relay_urls)?;
        let max_frame_bytes = options
            .max_frame_bytes
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_FRAME_BYTES);
        if max_frame_bytes == 0 {
            return Err("maxFrameBytes must be > 0".to_string());
        }
        Ok(Self {
            secret_key_hex: options.secret_key_hex,
            ticket: options.ticket,
            relay_mode,
            max_frame_bytes,
            sink: Arc::new(Mutex::new(None)),
            endpoint: Arc::new(Mutex::new(None)),
            connection: Arc::new(Mutex::new(None)),
            control_tx: Arc::new(Mutex::new(None)),
            telemetry_queue: Arc::new(StdMutex::new(VecDeque::new())),
            telemetry_notify: Arc::new(Notify::new()),
            writer_task: Arc::new(Mutex::new(None)),
            reader_task: Arc::new(Mutex::new(None)),
            dgram_task: Arc::new(Mutex::new(None)),
            closing: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn set_event_sink(&self, sink: Arc<dyn ClientEventSink>) -> Result<(), String> {
        let mut guard = self
            .sink
            .try_lock()
            .map_err(|_| "Client callback slot busy".to_string())?;
        *guard = Some(sink);
        Ok(())
    }

    pub async fn connect(&self) -> Result<ClientInfo, String> {
        if self.connection.lock().await.is_some() {
            return Err("IrohClient is already connected".to_string());
        }
        let sink = self
            .sink
            .lock()
            .await
            .as_ref()
            .cloned()
            .ok_or_else(|| "setEventHandler must be called before connect()".to_string())?;

        self.closing.store(false, Ordering::SeqCst);
        self.telemetry_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();

        let ticket_data = decode_ticket(&self.ticket)?;
        let (relay_disabled, custom_relay_urls) = match &self.relay_mode {
            ParsedRelayMode::Default => (false, None),
            ParsedRelayMode::Disabled => (true, None),
            ParsedRelayMode::Custom(urls) => (false, Some(urls.as_slice())),
        };
        let (addr, alpn) = ticket_to_endpoint_addr(&ticket_data, relay_disabled, custom_relay_urls)?;
        let remote_endpoint_id = addr.id.to_string().to_lowercase();

        let endpoint =
            bind_endpoint(&self.secret_key_hex, vec![alpn.clone()], &self.relay_mode, None).await?;
        if self.closing.load(Ordering::SeqCst) {
            endpoint.close().await;
            return Err("IrohClient closed during connect".to_string());
        }
        let local_endpoint_id = endpoint.addr().id.to_string().to_lowercase();

        // Strict 1-RTT connect (never 0-RTT)
        let conn = match endpoint.connect(addr, &alpn).await {
            Ok(c) => c,
            Err(e) => {
                endpoint.close().await;
                return Err(format!("iroh connect failed: {e}"));
            }
        };
        if self.closing.load(Ordering::SeqCst) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"CLOSED_DURING_CONNECT");
            }
            endpoint.close().await;
            return Err("IrohClient closed during connect".to_string());
        }

        let (send_stream, mut recv_stream) = match conn.open_bi().await {
            Ok(pair) => pair,
            Err(e) => {
                if conn.close_reason().is_none() {
                    conn.close(CLOSE_CODE_NORMAL.into(), b"OPEN_BI_FAILED");
                }
                endpoint.close().await;
                return Err(format!("iroh open_bi failed: {e}"));
            }
        };
        let _ = send_stream.set_priority(10);

        if self.closing.load(Ordering::SeqCst) {
            if conn.close_reason().is_none() {
                conn.close(CLOSE_CODE_NORMAL.into(), b"CLOSED_DURING_CONNECT");
            }
            endpoint.close().await;
            return Err("IrohClient closed during connect".to_string());
        }

        let max_frame_bytes = self.max_frame_bytes;
        let (control_tx, control_rx) = mpsc::channel::<WriterCommand>(CONTROL_CHANNEL_CAP);
        let writer_handle = spawn_priority_writer(
            conn.clone(),
            send_stream,
            control_rx,
            self.telemetry_queue.clone(),
            self.telemetry_notify.clone(),
            max_frame_bytes,
        );
        let dgram_sink = sink.clone();
        let dgram_handle = spawn_datagram_reader(conn.clone(), max_frame_bytes, move |payload| {
            dgram_sink.on_telemetry_event(ClientEvent {
                kind: "frame".to_string(),
                payload: Some(payload),
                reason: None,
                priority: FramePriority::Telemetry,
            });
        });

        let reader_conn = conn.clone();
        *self.endpoint.lock().await = Some(endpoint);
        *self.connection.lock().await = Some(conn);
        *self.control_tx.lock().await = Some(control_tx);
        *self.writer_task.lock().await = Some(writer_handle);
        *self.dgram_task.lock().await = Some(dgram_handle);

        let conn_slot = self.connection.clone();
        let tx_slot = self.control_tx.clone();
        let writer_slot = self.writer_task.clone();
        let dgram_slot = self.dgram_task.clone();
        let reader_handle = tokio::spawn(async move {
            let close_reason = loop {
                match read_frame(&mut recv_stream, max_frame_bytes).await {
                    Ok(payload) => sink.on_control_event(ClientEvent {
                        kind: "frame".to_string(),
                        payload: Some(payload),
                        reason: None,
                        priority: FramePriority::Control,
                    }),
                    Err(err) => break resolve_reader_close_reason(&reader_conn, err).await,
                }
            };
            let _ = conn_slot.lock().await.take();
            let _ = tx_slot.lock().await.take();
            if let Some(d) = dgram_slot.lock().await.take() {
                d.abort();
            }
            if let Some(w) = writer_slot.lock().await.take() {
                w.abort();
            }
            sink.on_control_event(ClientEvent {
                kind: "closed".to_string(),
                payload: None,
                reason: Some(close_reason),
                priority: FramePriority::Control,
            });
        });

        *self.reader_task.lock().await = Some(reader_handle);
        Ok(ClientInfo { local_endpoint_id, remote_endpoint_id })
    }

    pub async fn send_frame(&self, payload: String, priority: FramePriority) -> Result<(), String> {
        if payload.is_empty() {
            return Err("Frame payload must not be empty".to_string());
        }
        if payload.len() > self.max_frame_bytes {
            return Err(format!("Outgoing frame exceeds maxFrameBytes ({})", self.max_frame_bytes));
        }
        match priority {
            FramePriority::Telemetry => {
                if self.connection.lock().await.is_none() {
                    return Err("IrohClient is not connected".to_string());
                }
                push_telemetry_bounded(&self.telemetry_queue, &self.telemetry_notify, payload);
                Ok(())
            }
            FramePriority::Control => {
                let tx = self.control_tx.lock().await.clone();
                let tx = tx.ok_or_else(|| "IrohClient is not connected".to_string())?;
                let (ack_tx, ack_rx) = oneshot::channel();
                tx.send(WriterCommand::Frame { payload, ack: ack_tx })
                    .await
                    .map_err(|_| "Client writer channel closed".to_string())?;
                ack_rx
                    .await
                    .map_err(|_| "Client writer terminated".to_string())??;
                Ok(())
            }
        }
    }

    pub async fn get_path_info(&self) -> Option<ConnectionPathInfo> {
        self.connection.lock().await.as_ref().and_then(inspect_connection_path)
    }

    pub async fn network_change(&self) {
        let ep = self.endpoint.lock().await.clone();
        if let Some(endpoint) = ep {
            endpoint.network_change().await;
        }
    }

    pub async fn close(&self, code: Option<u32>, reason: Option<String>) {
        self.closing.store(true, Ordering::SeqCst);
        if let Some(tx) = self.control_tx.lock().await.take() {
            let (ack_tx, ack_rx) = oneshot::channel();
            if tx.send(WriterCommand::FlushAndFinish { ack: ack_tx }).await.is_ok() {
                let _ = tokio::time::timeout(CLOSE_DRAIN_TIMEOUT + Duration::from_millis(100), ack_rx).await;
            }
        }
        if let Some(conn) = self.connection.lock().await.take() {
            if conn.close_reason().is_none() {
                let close_code = code.unwrap_or(CLOSE_CODE_NORMAL);
                let close_reason = reason.unwrap_or_else(|| "normal closure".to_string());
                conn.close(close_code.into(), &truncate_close_reason(&close_reason));
            }
        }
        if let Some(task) = self.dgram_task.lock().await.take() { task.abort(); }
        if let Some(task) = self.writer_task.lock().await.take() { task.abort(); }
        if let Some(task) = self.reader_task.lock().await.take() { task.abort(); }
        if let Some(ep) = self.endpoint.lock().await.take() { ep.close().await; }
        let _ = self.sink.lock().await.take();
    }
}
