use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use iroh::{EndpointAddr, EndpointId, RelayUrl, SecretKey, TransportAddr};
use serde::{Deserialize, Serialize};

pub const DEFAULT_ALPN: &str = "workbench/v2";
/// Cap serialized IP addresses to <= 4 prioritized entries so the base64url ticket
/// comfortably fits within a QR V20-M payload budget (666 bytes).
pub const MAX_TICKET_ADDRS: usize = 4;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

fn is_cgnat_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (o[1] & 0b1100_0000) == 64
}

fn is_link_local_v6(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xffc0) == 0xfe80
}

fn is_ula_v6(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xfe00) == 0xfc00
}

fn addr_priority_rank(sock: &SocketAddr) -> u8 {
    match sock.ip() {
        IpAddr::V4(v4) => {
            if v4.is_unspecified() || v4.is_multicast() || v4.is_broadcast() {
                9
            } else if v4.is_link_local() {
                8
            } else if v4.is_loopback() {
                4
            } else if is_cgnat_v4(v4) {
                6
            } else if v4.is_private() {
                1
            } else {
                0 // Global unicast IPv4
            }
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_multicast() {
                9
            } else if is_link_local_v6(v6) {
                7
            } else if v6.is_loopback() {
                5
            } else if is_ula_v6(v6) {
                3
            } else {
                2 // Global unicast IPv6
            }
        }
    }
}

/// Deduplicates, prioritizes, and caps socket addresses to at most `MAX_TICKET_ADDRS` (4)
/// while preserving one loopback address if present so offline loopback connections stay reachable.
pub fn prioritize_addrs(addrs: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut unique: Vec<SocketAddr> = Vec::with_capacity(addrs.len());
    for &sock in addrs {
        if !unique.contains(&sock) {
            unique.push(sock);
        }
    }
    unique.sort_by_key(|sock| (addr_priority_rank(sock), sock.to_string()));
    if unique.len() <= MAX_TICKET_ADDRS {
        return unique;
    }

    let first_loopback = unique.iter().copied().find(|s| s.ip().is_loopback());
    let mut selected: Vec<SocketAddr> = unique.into_iter().take(MAX_TICKET_ADDRS).collect();
    if let Some(lb) = first_loopback {
        if !selected.iter().any(|s| s.ip().is_loopback()) {
            selected[MAX_TICKET_ADDRS - 1] = lb;
        }
    }
    selected
}

pub fn encode_ticket_from_addr(addr: &EndpointAddr, alpn: &str) -> Result<String, String> {
    let mut relay_urls = Vec::new();
    let mut raw_socks = Vec::new();
    for t in &addr.addrs {
        match t {
            TransportAddr::Relay(url) => {
                let s = url.to_string();
                if !relay_urls.contains(&s) && relay_urls.len() < 2 {
                    relay_urls.push(s);
                }
            }
            TransportAddr::Ip(sock) => raw_socks.push(*sock),
            _ => {}
        }
    }

    let addrs = prioritize_addrs(&raw_socks)
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let payload = IrohTicketData {
        v: 1,
        endpoint_id: addr.id.to_string(),
        alpn: alpn.to_string(),
        relay_urls,
        addrs,
    };
    let json =
        serde_json::to_vec(&payload).map_err(|e| format!("Failed to serialize ticket: {e}"))?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prioritizes_and_caps_addrs_for_qr_v20_budget() {
        let many: Vec<SocketAddr> = vec![
            "[fe80::1]:5000".parse().unwrap(),
            "[fe80::2]:5000".parse().unwrap(),
            "169.254.1.2:5000".parse().unwrap(),
            "127.0.0.1:5000".parse().unwrap(),
            "192.168.1.10:5000".parse().unwrap(),
            "10.0.0.5:5000".parse().unwrap(),
            "203.0.113.9:5000".parse().unwrap(),
            "[2001:db8:85a3::8a2e:370:7334]:5000".parse().unwrap(),
            "172.16.0.9:5000".parse().unwrap(),
            "192.168.1.10:5000".parse().unwrap(), // duplicate
        ];

        let capped = prioritize_addrs(&many);
        assert_eq!(capped.len(), MAX_TICKET_ADDRS);
        // Global IPv4 first, private IPv4 next, and loopback preserved
        assert_eq!(capped[0], "203.0.113.9:5000".parse::<SocketAddr>().unwrap());
        assert!(capped.iter().any(|a| a.ip().is_loopback()));

        let secret = SecretKey::from_bytes(&[7u8; 32]);
        let mut ep_addr = EndpointAddr::new(secret.public());
        ep_addr = ep_addr.with_relay_url("https://relay.example.com".parse().unwrap());
        for s in many {
            ep_addr = ep_addr.with_ip_addr(s);
        }
        let encoded = encode_ticket_from_addr(&ep_addr, "workbench/tcp-tunnel/v1").unwrap();
        assert!(
            encoded.len() <= 666,
            "ticket len {} exceeded V20-M 666B QR cap",
            encoded.len()
        );
        let decoded = decode_ticket(&encoded).unwrap();
        assert!(decoded.addrs.len() <= MAX_TICKET_ADDRS);
        assert_eq!(decoded.alpn, "workbench/tcp-tunnel/v1");
    }
}
