use std::net::SocketAddr;
use std::str::FromStr;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use iroh::{EndpointAddr, EndpointId, RelayUrl, SecretKey, TransportAddr};
use serde::{Deserialize, Serialize};

pub const DEFAULT_ALPN: &str = "workbench/v2";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrohTicketData {
    pub v: u8,
    pub endpoint_id: String,
    pub alpn: String,
    #[serde(default)]
    pub relay_urls: Vec<String>,
    #[serde(default)]
    pub addrs: Vec<String>,
}

pub fn parse_secret_key_hex(secret_key_hex: &str) -> Result<SecretKey, String> {
    let trimmed = secret_key_hex.trim();
    let bytes = hex::decode(trimmed).map_err(|e| format!("Invalid secretKeyHex: {e}"))?;
    let key_bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "secretKeyHex must decode to exactly 32 bytes".to_string())?;
    Ok(SecretKey::from_bytes(&key_bytes))
}

pub fn encode_ticket_from_addr(addr: &EndpointAddr, alpn: &str) -> Result<String, String> {
    let mut relay_urls = Vec::new();
    let mut addrs = Vec::new();
    for t in &addr.addrs {
        match t {
            TransportAddr::Relay(url) => relay_urls.push(url.to_string()),
            TransportAddr::Ip(sock) => addrs.push(sock.to_string()),
            _ => {}
        }
    }

    let payload = IrohTicketData {
        v: 1,
        endpoint_id: addr.id.to_string(),
        alpn: alpn.to_string(),
        relay_urls,
        addrs,
    };
    let json = serde_json::to_vec(&payload).map_err(|e| format!("Failed to serialize ticket: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(json))
}

pub fn decode_ticket(ticket: &str) -> Result<IrohTicketData, String> {
    let trimmed = ticket.trim();
    if trimmed.is_empty() {
        return Err("Ticket must not be empty".to_string());
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(trimmed)
        .map_err(|e| format!("Invalid base64url ticket: {e}"))?;
    let data: IrohTicketData =
        serde_json::from_slice(&decoded).map_err(|e| format!("Invalid ticket JSON: {e}"))?;
    if data.v != 1 {
        return Err(format!("Unsupported ticket version: {}", data.v));
    }
    if data.endpoint_id.trim().is_empty() {
        return Err("Ticket missing endpointId".to_string());
    }
    if data.alpn.trim().is_empty() {
        return Err("Ticket missing alpn".to_string());
    }
    Ok(data)
}

pub fn ticket_to_endpoint_addr(
    data: &IrohTicketData,
    relay_disabled: bool,
    custom_relay_urls: Option<&[String]>,
) -> Result<(EndpointAddr, Vec<u8>), String> {
    let id = EndpointId::from_str(data.endpoint_id.trim())
        .map_err(|e| format!("Invalid endpointId in ticket: {e}"))?;
    let mut addr = EndpointAddr::new(id);
    if !relay_disabled {
        if let Some(custom_urls) = custom_relay_urls {
            // Fail-closed: never dial arbitrary untrusted relay URLs embedded in the ticket
            for raw_url in custom_urls {
                let url = RelayUrl::from_str(raw_url)
                    .map_err(|e| format!("Invalid custom relayUrl '{raw_url}': {e}"))?;
                addr = addr.with_relay_url(url);
            }
        } else {
            for raw_url in &data.relay_urls {
                if let Ok(url) = RelayUrl::from_str(raw_url) {
                    addr = addr.with_relay_url(url);
                }
            }
        }
    }
    for raw_sock in &data.addrs {
        if let Ok(sock) = SocketAddr::from_str(raw_sock) {
            addr = addr.with_ip_addr(sock);
        }
    }
    Ok((addr, data.alpn.as_bytes().to_vec()))
}
