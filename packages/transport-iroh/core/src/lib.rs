pub mod client;
pub mod endpoint;
pub mod framing;
pub mod pair;
pub mod pump;
pub mod server;
mod server_session;
pub mod stream_io;
pub mod ticket;
pub mod tunnel_client;
pub mod tunnel_reconnect;
pub mod tunnel_server;

pub use client::{ClientEvent, ClientEventSink, ClientInfo, IrohClient, IrohClientConfig};
pub use endpoint::{
    bind_endpoint, build_quic_transport_config, inspect_connection_path, normalize_peer_id,
    parse_relay_mode, ConnectionPathInfo, ParsedRelayMode, PeerAllowlistHook,
};
pub use framing::{
    decode_datagram_frame, encode_datagram_frame, extract_stream_seq, parse_priority, read_frame,
    truncate_close_reason, write_frame, FrameIoError, FramePriority, CLOSE_CODE_FORBIDDEN,
    CLOSE_CODE_GOING_AWAY, CLOSE_CODE_MSG_TOO_BIG, CLOSE_CODE_NORMAL, DEFAULT_MAX_FRAME_BYTES,
};
pub use pair::{
    handle_pairing_connection, submit_pairing_proof, PairingRequestFrame, PairingResponseFrame,
    PairingWindowState, PendingPairingRecord, DEFAULT_PAIRING_WINDOW_SECS,
    MAX_PAIRING_ATTEMPTS_PER_WINDOW, MAX_PAIRING_FRAME_BYTES, PAIRING_ALPN,
};
pub use pump::pump_bidirectional;
pub use server::{
    IrohServer, IrohServerConfig, ServerEvent, ServerEventSink, ServerInfo, TunnelTargetConfig,
};
pub use ticket::{
    decode_ticket, encode_ticket_from_addr, parse_secret_key_hex, prioritize_addrs,
    ticket_to_endpoint_addr, IrohTicketData, DEFAULT_ALPN, MAX_TICKET_ADDRS,
};
pub use tunnel_client::{
    is_terminal_auth_close_reason, IrohTunnelClient, TunnelClientConfig, TunnelClientEvent,
    TunnelClientEventSink, TunnelClientInfo, DEFAULT_MAX_CLIENT_TUNNEL_STREAMS,
    DEFAULT_MAX_FORBIDDEN_RETRIES,
};
pub use tunnel_server::{
    handle_tunnel_connection, validate_tunnel_port, TunnelConnEntry, TunnelServerState,
    CLOSE_CODE_IDLE_TIMEOUT, CLOSE_CODE_TOO_MANY_STREAMS, DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_MAX_CONNS_PER_PEER, DEFAULT_MAX_STREAMS_PER_PEER, TCP_TUNNEL_ALPN,
    TUNNEL_STREAM_VERSION,
};
