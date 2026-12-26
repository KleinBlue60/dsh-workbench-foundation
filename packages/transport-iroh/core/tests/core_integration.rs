use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use workbench_iroh_core::{
    decode_ticket, submit_pairing_proof, ClientEvent, ClientEventSink, FramePriority, IrohClient,
    IrohClientConfig, IrohServer, IrohServerConfig, IrohTunnelClient, ParsedRelayMode, ServerEvent,
    ServerEventSink, TunnelClientConfig, TunnelClientEvent, TunnelClientEventSink,
    TunnelTargetConfig, PAIRING_ALPN,
};

struct VecServerSink {
    control: StdMutex<Vec<ServerEvent>>,
    telemetry: StdMutex<Vec<ServerEvent>>,
}

impl VecServerSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            control: StdMutex::new(Vec::new()),
            telemetry: StdMutex::new(Vec::new()),
        })
    }
}

impl ServerEventSink for VecServerSink {
    fn on_control_event(&self, event: ServerEvent) {
        self.control.lock().unwrap().push(event);
    }
    fn on_telemetry_event(&self, event: ServerEvent) {
        self.telemetry.lock().unwrap().push(event);
    }
}

struct VecClientSink {
    control: StdMutex<Vec<ClientEvent>>,
    telemetry: StdMutex<Vec<ClientEvent>>,
}

impl VecClientSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            control: StdMutex::new(Vec::new()),
            telemetry: StdMutex::new(Vec::new()),
        })
    }
}

impl ClientEventSink for VecClientSink {
    fn on_control_event(&self, event: ClientEvent) {
        self.control.lock().unwrap().push(event);
    }
    fn on_telemetry_event(&self, event: ClientEvent) {
        self.telemetry.lock().unwrap().push(event);
    }
}

struct VecTunnelSink {
    events: StdMutex<Vec<TunnelClientEvent>>,
}

impl VecTunnelSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: StdMutex::new(Vec::new()),
        })
    }
}

impl TunnelClientEventSink for VecTunnelSink {
    fn on_event(&self, event: TunnelClientEvent) {
        self.events.lock().unwrap().push(event);
    }
}

fn key_hex(byte: u8) -> String {
    hex::encode([byte; 32])
}

#[tokio::test]
async fn pairing_alpn_records_pending_blocks_replay_and_isolates_business_alpn() {
    let server = IrohServer::new(IrohServerConfig {
        secret_key_hex: key_hex(0x11),
        alpn: None,
        relay_mode: Some("disabled".to_string()),
        relay_urls: None,
        allowed_peer_ids: None,
        allow_any_peer: Some(false),
        max_frame_bytes: None,
        tunnel_enabled: Some(false),
        tunnel_alpn: None,
        tunnel_max_streams_per_peer: None,
        tunnel_idle_timeout_ms: None,
        peer_tunnel_targets: None,
    })
    .unwrap();
    let sink = VecServerSink::new();
    server.set_event_sink(sink.clone()).unwrap();
    let info = server.start().await.unwrap();

    // Ticket addr cap <= 4
    let parsed_ticket = decode_ticket(&info.ticket).unwrap();
    assert!(parsed_ticket.addrs.len() <= 4);

    // Open 60s pairing window on dedicated ALPN workbench/pair/v1
    let pair_ticket = server
        .open_pairing_window("pair-secret-token-99".to_string(), 60_000)
        .await
        .unwrap();
    assert_eq!(decode_ticket(&pair_ticket).unwrap().alpn, PAIRING_ALPN);

    // Submit valid pairing proof from unpaired device
    let device_key = key_hex(0x22);
    let resp = submit_pairing_proof(
        &device_key,
        &pair_ticket,
        "pair-secret-token-99",
        Some("Pixel-Lab".to_string()),
        &ParsedRelayMode::Disabled,
    )
    .await
    .unwrap();
    assert!(resp.ok);
    assert_eq!(resp.code, "PAIRING_PENDING_APPROVAL");
    let device_id = resp.endpoint_id.clone().unwrap();

    // Pending record stored; business ALPN STILL rejects until explicitly approved!
    let pending = server.list_pending_pairings();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].endpoint_id, device_id);
    assert_eq!(pending[0].label.as_deref(), Some("Pixel-Lab"));

    // Replay of pairing token fails because pairing window is closed after single use
    let replay_res = submit_pairing_proof(
        &key_hex(0x33),
        &pair_ticket,
        "pair-secret-token-99",
        None,
        &ParsedRelayMode::Disabled,
    )
    .await;
    assert!(replay_res.is_err() || !replay_res.unwrap().ok);

    // Unapproved device still rejected on business ALPN workbench/v2 (strict 1-RTT + EndpointHooks)
    let client = IrohClient::new(IrohClientConfig {
        secret_key_hex: device_key.clone(),
        ticket: info.ticket.clone(),
        relay_mode: Some("disabled".to_string()),
        relay_urls: None,
        max_frame_bytes: None,
    })
    .unwrap();
    let csink = VecClientSink::new();
    client.set_event_sink(csink.clone()).unwrap();
    let conn_res = client.connect().await;
    if conn_res.is_ok() {
        tokio::time::sleep(Duration::from_millis(120)).await;
        let closed = csink.control.lock().unwrap().iter().any(|e| e.kind == "closed");
        assert!(closed, "unapproved peer must be closed by server");
    }
    client.close(None, None).await;
    assert!(sink.control.lock().unwrap().is_empty());

    // Approve peer -> now business connection succeeds and exposes pathKind & rttMs
    server.allow_peer(&device_id).await.unwrap();
    assert!(server.list_pending_pairings().is_empty());

    let client2 = IrohClient::new(IrohClientConfig {
        secret_key_hex: device_key,
        ticket: info.ticket.clone(),
        relay_mode: Some("disabled".to_string()),
        relay_urls: None,
        max_frame_bytes: None,
    })
    .unwrap();
    let csink2 = VecClientSink::new();
    client2.set_event_sink(csink2.clone()).unwrap();
    client2.connect().await.unwrap();

    let path = client2.get_path_info().await.expect("path info available");
    assert_eq!(path.path_kind, "direct");
    assert!(path.rtt_ms >= 0.0);

    // Send burst of small telemetry (datagram) + critical control frame (arm.estop)
    for seq in 1..=20u64 {
        let payload = format!(
            r#"{{"type":"stream:data","channelId":"c1","streamId":"arm.telemetry","seq":{seq},"encoding":"json","payload":{{"x":{seq}}}}}"#
        );
        client2
            .send_frame(payload, FramePriority::Telemetry)
            .await
            .unwrap();
    }
    client2
        .send_frame(
            r#"{"type":"rpc:req","id":"estop-1","targetNodeId":"arm","method":"arm.estop"}"#
                .to_string(),
            FramePriority::Control,
        )
        .await
        .unwrap();

    // Wait for control frame & at least one telemetry frame on server
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        let has_estop = sink
            .control
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.payload.as_deref().unwrap_or("").contains("arm.estop"));
        let has_telem = !sink.telemetry.lock().unwrap().is_empty()
            || sink
                .control
                .lock()
                .unwrap()
                .iter()
                .any(|e| e.payload.as_deref().unwrap_or("").contains("arm.telemetry"));
        if has_estop && has_telem {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for control + telemetry delivery"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    client2.close(None, None).await;
    server.stop().await;
}

#[tokio::test]
async fn tunnel_full_duplex_simultaneous_transfer_has_zero_deadlock() {
    // Full-duplex TCP server: blasts 512 KiB to client CONCURRENTLY while reading 512 KiB from client
    const BYTES: usize = 512 * 1024;
    let tcp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_port = tcp_listener.local_addr().unwrap().port();

    let backend_task = tokio::spawn(async move {
        let (stream, _) = tcp_listener.accept().await.unwrap();
        let (mut r, mut w) = stream.into_split();
        let write_task = tokio::spawn(async move {
            let chunk = vec![0x5Au8; 16 * 1024];
            let mut sent = 0;
            while sent < BYTES {
                let n = (BYTES - sent).min(chunk.len());
                w.write_all(&chunk[..n]).await.unwrap();
                sent += n;
            }
            w.shutdown().await.unwrap();
        });
        let read_task = tokio::spawn(async move {
            let mut total = 0usize;
            let mut buf = vec![0u8; 16 * 1024];
            loop {
                let n = r.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                assert!(buf[..n].iter().all(|&b| b == 0xA5));
                total += n;
            }
            total
        });
        write_task.await.unwrap();
        read_task.await.unwrap()
    });

    let peer_key = key_hex(0x44);
    let peer_secret = workbench_iroh_core::parse_secret_key_hex(&peer_key).unwrap();
    let peer_id = peer_secret.public().to_string().to_lowercase();

    let server = IrohServer::new(IrohServerConfig {
        secret_key_hex: key_hex(0x55),
        alpn: None,
        relay_mode: Some("disabled".to_string()),
        relay_urls: None,
        allowed_peer_ids: Some(vec![peer_id.clone()]),
        allow_any_peer: Some(false),
        max_frame_bytes: None,
        tunnel_enabled: Some(true),
        tunnel_alpn: None,
        tunnel_max_streams_per_peer: Some(8),
        tunnel_idle_timeout_ms: Some(15_000),
        peer_tunnel_targets: Some(vec![TunnelTargetConfig {
            endpoint_id: peer_id.clone(),
            target_port: backend_port as u32,
        }]),
    })
    .unwrap();
    server.set_event_sink(VecServerSink::new()).unwrap();
    let sinfo = server.start().await.unwrap();

    let client = IrohTunnelClient::new(TunnelClientConfig {
        secret_key_hex: peer_key,
        ticket: sinfo.tunnel_ticket.clone().unwrap(),
        local_host: Some("127.0.0.1".to_string()),
        local_port: Some(0),
        relay_mode: Some("disabled".to_string()),
        relay_urls: None,
        reconnect: Some(true),
        reconnect_initial_delay_ms: Some(50),
        reconnect_max_delay_ms: Some(200),
        max_reconnect_attempts: None,
        idle_timeout_ms: Some(15_000),
        max_concurrent_streams: Some(16),
        stop_on_forbidden: Some(true),
    })
    .unwrap();
    let tsink = VecTunnelSink::new();
    client.set_event_sink(tsink.clone()).unwrap();
    let cinfo = client.start().await.unwrap();

    // Client simultaneously sends 512 KiB of 0xA5 AND reads 512 KiB of 0x5A
    let tcp = TcpStream::connect(("127.0.0.1", cinfo.local_port as u16))
        .await
        .unwrap();
    let (mut cr, mut cw) = tcp.into_split();
    let c_write = tokio::spawn(async move {
        let chunk = vec![0xA5u8; 16 * 1024];
        let mut sent = 0;
        while sent < BYTES {
            let n = (BYTES - sent).min(chunk.len());
            cw.write_all(&chunk[..n]).await.unwrap();
            sent += n;
        }
        cw.shutdown().await.unwrap();
    });
    let c_read = tokio::spawn(async move {
        let mut total = 0usize;
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            let n = cr.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            assert!(buf[..n].iter().all(|&b| b == 0x5A));
            total += n;
        }
        total
    });

    let (server_read_total, client_read_total) = tokio::time::timeout(Duration::from_secs(10), async {
        c_write.await.unwrap();
        let cr_total = c_read.await.unwrap();
        let sr_total = backend_task.await.unwrap();
        (sr_total, cr_total)
    })
    .await
    .expect("full-duplex transfer must complete without half-duplex deadlock");

    assert_eq!(server_read_total, BYTES);
    assert_eq!(client_read_total, BYTES);

    // Revoking peer with stop_on_forbidden=true stops immediately without infinite reconnect
    server.revoke_peer(&peer_id).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        let stopped = tsink
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.kind == "stopped");
        if stopped {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "tunnel client must stop on PEER_REVOKED when stop_on_forbidden=true"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let reconnect_count = tsink
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.kind == "reconnecting")
        .count();
    assert_eq!(reconnect_count, 0, "must not spin reconnecting on PEER_REVOKED");

    client.stop().await;
    server.stop().await;
}
