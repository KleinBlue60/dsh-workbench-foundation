use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use iroh::endpoint::{RecvStream, SendStream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::watch;

use crate::framing::CLOSE_CODE_NORMAL;
use crate::tunnel_server::CLOSE_CODE_IDLE_TIMEOUT;

const STREAM_PUMP_BUF_SIZE: usize = 32 * 1024;

/// True full-duplex TCP <-> QUIC stream pump using TWO concurrent directional futures
/// (`tokio::join!`) sharing an `Arc<AtomicU64>` last-activity timestamp + idle watcher.
/// Eliminates half-duplex deadlock when one direction's write backpressures and removes no-op `flush()`.
pub async fn pump_bidirectional(
    mut quic_send: SendStream,
    mut quic_recv: RecvStream,
    tcp: TcpStream,
    idle_timeout: Duration,
) {
    let _ = tcp.set_nodelay(true);
    let (mut tcp_read, mut tcp_write) = tcp.into_split();
    let started = tokio::time::Instant::now();
    let last_activity_ms = Arc::new(AtomicU64::new(0));
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let (done_tx, mut done_rx) = watch::channel(false);
    let timed_out = Arc::new(AtomicBool::new(false));

    let record_activity = |ts: &AtomicU64| {
        let elapsed = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        ts.store(elapsed, Ordering::Relaxed);
    };

    // Direction 1: QUIC -> TCP (runs concurrently with Direction 2)
    let last_c2s = last_activity_ms.clone();
    let cancel_tx_c2s = cancel_tx.clone();
    let mut cancel_rx_c2s = cancel_rx.clone();
    let c2s = async move {
        let mut buf = vec![0u8; STREAM_PUMP_BUF_SIZE];
        loop {
            let read_res = tokio::select! {
                res = quic_recv.read(&mut buf) => res,
                _ = cancel_rx_c2s.wait_for(|&v| v) => break,
            };
            match read_res {
                Ok(Some(n)) if n > 0 => {
                    record_activity(&last_c2s);
                    let write_res = tokio::select! {
                        res = tcp_write.write_all(&buf[..n]) => res,
                        _ = cancel_rx_c2s.wait_for(|&v| v) => break,
                    };
                    if write_res.is_err() {
                        let _ = tcp_write.shutdown().await;
                        let _ = cancel_tx_c2s.send(true);
                        break;
                    }
                    record_activity(&last_c2s);
                }
                Ok(Some(_)) => {}
                Ok(None) => {
                    let _ = tcp_write.shutdown().await;
                    break;
                }
                Err(_) => {
                    let _ = tcp_write.shutdown().await;
                    let _ = cancel_tx_c2s.send(true);
                    break;
                }
            }
        }
        quic_recv
    };

    // Direction 2: TCP -> QUIC (runs concurrently with Direction 1; zero no-op flush())
    let last_s2c = last_activity_ms.clone();
    let cancel_tx_s2c = cancel_tx.clone();
    let mut cancel_rx_s2c = cancel_rx.clone();
    let s2c = async move {
        let mut buf = vec![0u8; STREAM_PUMP_BUF_SIZE];
        loop {
            let read_res = tokio::select! {
                res = tcp_read.read(&mut buf) => res,
                _ = cancel_rx_s2c.wait_for(|&v| v) => break,
            };
            match read_res {
                Ok(0) => {
                    let _ = quic_send.finish();
                    break;
                }
                Ok(n) => {
                    record_activity(&last_s2c);
                    let write_res = tokio::select! {
                        res = quic_send.write_all(&buf[..n]) => res,
                        _ = cancel_rx_s2c.wait_for(|&v| v) => break,
                    };
                    if write_res.is_err() {
                        let _ = quic_send.reset(CLOSE_CODE_NORMAL.into());
                        let _ = cancel_tx_s2c.send(true);
                        break;
                    }
                    record_activity(&last_s2c);
                }
                Err(_) => {
                    let _ = quic_send.finish();
                    let _ = cancel_tx_s2c.send(true);
                    break;
                }
            }
        }
        quic_send
    };

    // Inline idle timeout watcher (polled via tokio::join! so external abort drops it immediately
    // with zero detached Tokio task leaks).
    let last_w = last_activity_ms.clone();
    let cancel_tx_w = cancel_tx.clone();
    let timed_out_w = timed_out.clone();
    let pumps = async move {
        let res = tokio::join!(c2s, s2c);
        let _ = done_tx.send(true);
        res
    };
    let watcher = async move {
        let timeout_ms = idle_timeout.as_millis().max(1).min(u64::MAX as u128) as u64;
        loop {
            let now_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            let last_ms = last_w.load(Ordering::Relaxed);
            let idle_for = now_ms.saturating_sub(last_ms);
            if idle_for >= timeout_ms {
                timed_out_w.store(true, Ordering::SeqCst);
                let _ = cancel_tx_w.send(true);
                break;
            }
            let sleep_ms = (timeout_ms - idle_for).min(5_000).max(1);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                _ = done_rx.wait_for(|&v| v) => break,
            }
        }
    };

    let ((mut quic_recv, mut quic_send), ()) = tokio::join!(pumps, watcher);
    if timed_out.load(Ordering::SeqCst) {
        let _ = quic_send.reset(CLOSE_CODE_IDLE_TIMEOUT.into());
        let _ = quic_recv.stop(CLOSE_CODE_IDLE_TIMEOUT.into());
    }
}
