"""Zero-dependency stdlib asyncio RFC 6455 WebSocket client transport for Workbench Protocol v2."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import socket
import ssl
import struct
import urllib.parse
from typing import Any

from .protocol import WORKBENCH_WS_SUBPROTOCOL, validate_wire_frame
from .transport import FramePriority, TransportChannel

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
DEFAULT_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024
MAX_HTTP_HEADER_BYTES = 32 * 1024


def mask_ws_payload(payload: bytes, mask_key: bytes) -> bytes:
    """Vectorized RFC 6455 XOR masking using arbitrary-precision int.from_bytes."""
    length = len(payload)
    if length == 0:
        return b""
    rem = length & 3
    full_len = length - rem
    if full_len:
        repeated = mask_key * (full_len >> 2)
        head = (int.from_bytes(payload[:full_len], "big") ^ int.from_bytes(repeated, "big")).to_bytes(full_len, "big")
    else:
        head = b""
    return head + bytes(payload[full_len + i] ^ mask_key[i] for i in range(rem)) if rem else head


def _format_host_header(host: str, port: int, is_tls: bool) -> str:
    host_lit = f"[{host}]" if ":" in host and not host.startswith("[") else host
    return host_lit if port == (443 if is_tls else 80) else f"{host_lit}:{port}"


class WsClientTransport(TransportChannel):
    """Pure stdlib asyncio RFC 6455 WebSocket client (ws/wss, TCP_NODELAY, fragmentation, OOM guard)."""

    kind = "websocket"

    def __init__(
        self,
        url: str,
        auth_token: str | None = None,
        *,
        use_subprotocol_auth: bool = False,
        max_payload_bytes: int = DEFAULT_MAX_PAYLOAD_BYTES,
        connect_timeout_s: float = 10.0,
        origin: str | None = None,
        ssl_context: ssl.SSLContext | None = None,
    ) -> None:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("ws", "wss"):
            raise ValueError(f"Unsupported WebSocket scheme: {parsed.scheme!r}")
        if "token" in urllib.parse.parse_qs(parsed.query, keep_blank_values=True):
            raise ValueError("TOKEN_IN_QUERY_FORBIDDEN: pass auth_token via parameter, never URL query")

        self._is_tls = parsed.scheme == "wss"
        self._host = parsed.hostname or "127.0.0.1"
        self._port = parsed.port or (443 if self._is_tls else 80)
        path = parsed.path or "/"
        self._target = f"{path}?{parsed.query}" if parsed.query else path
        self._auth_token = auth_token
        self._use_subprotocol_auth = use_subprotocol_auth
        self._max_payload_bytes = max(128, max_payload_bytes)
        self._connect_timeout_s = connect_timeout_s
        self._origin = origin
        self._ssl_context = ssl_context

        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._write_lock = asyncio.Lock()
        self._closed = False
        self._negotiated_protocol: str | None = None

    @property
    def is_closed(self) -> bool:
        return self._closed

    @property
    def negotiated_protocol(self) -> str | None:
        return self._negotiated_protocol

    async def open(self) -> None:
        if self._writer is not None and not self._closed:
            return
        ssl_arg = (self._ssl_context or ssl.create_default_context()) if self._is_tls else None
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(self._host, self._port, ssl=ssl_arg),
            timeout=self._connect_timeout_s,
        )
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
        self._reader, self._writer, self._closed = reader, writer, False
        try:
            await asyncio.wait_for(self._perform_handshake(), timeout=self._connect_timeout_s)
        except Exception:
            await self.close()
            raise

    async def _perform_handshake(self) -> None:
        assert self._reader is not None and self._writer is not None
        sec_key = base64.b64encode(os.urandom(16)).decode("ascii")
        headers = [
            f"GET {self._target} HTTP/1.1",
            f"Host: {_format_host_header(self._host, self._port, self._is_tls)}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {sec_key}",
            "Sec-WebSocket-Version: 13",
        ]
        if self._origin:
            headers.append(f"Origin: {self._origin}")
        if self._auth_token:
            if self._use_subprotocol_auth:
                headers.append(f"Sec-WebSocket-Protocol: {WORKBENCH_WS_SUBPROTOCOL}, wb-token.{self._auth_token}")
            else:
                headers.append(f"Authorization: Bearer {self._auth_token}")
                headers.append(f"Sec-WebSocket-Protocol: {WORKBENCH_WS_SUBPROTOCOL}")

        self._writer.write(("\r\n".join(headers) + "\r\n\r\n").encode("ascii"))
        await self._writer.drain()

        raw_hdr = await self._reader.readuntil(b"\r\n\r\n")
        if len(raw_hdr) > MAX_HTTP_HEADER_BYTES:
            raise ConnectionError("WebSocket handshake response headers too large")
        lines = raw_hdr[:-4].decode("iso-8859-1").split("\r\n")
        if not lines or " 101 " not in lines[0]:
            raise ConnectionError(f"WebSocket upgrade rejected: {lines[0] if lines else ''}")

        resp_headers = {
            k.strip().lower(): v.strip()
            for line in lines[1:]
            if ":" in line
            for k, v in (line.split(":", 1),)
        }
        expected_accept = base64.b64encode(hashlib.sha1((sec_key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        if resp_headers.get("sec-websocket-accept") != expected_accept:
            raise ConnectionError("Invalid Sec-WebSocket-Accept header")

        negotiated = resp_headers.get("sec-websocket-protocol")
        if negotiated is not None:
            if negotiated.startswith("wb-token."):
                raise ConnectionError("Server echoed secret wb-token subprotocol")
            if self._use_subprotocol_auth and negotiated != WORKBENCH_WS_SUBPROTOCOL:
                raise ConnectionError(f"Unexpected negotiated subprotocol: {negotiated!r}")
        elif self._use_subprotocol_auth:
            raise ConnectionError("Server failed to negotiate workbench.v2 subprotocol")
        self._negotiated_protocol = negotiated

    async def _send_raw_frame(self, opcode: int, payload: bytes) -> None:
        if self._closed or self._writer is None:
            raise ConnectionError("WsClientTransport is not open")
        mask_key = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask_key)
        wire = bytes(header) + mask_ws_payload(payload, mask_key)
        async with self._write_lock:
            if self._closed or self._writer is None:
                raise ConnectionError("WsClientTransport is closed")
            self._writer.write(wire)
            await self._writer.drain()

    async def _abort(self, code: int, reason: str, err: str) -> None:
        try:
            await self._send_raw_frame(0x8, struct.pack("!H", code) + reason.encode("utf-8")[:120])
        except Exception:
            pass
        await self.close()
        raise ValueError(err)

    async def send(self, frame: dict[str, Any], priority: FramePriority = "control") -> None:
        _ = priority
        raw = json.dumps(frame, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(raw) > self._max_payload_bytes:
            raise ValueError(f"WS_PAYLOAD_TOO_LARGE: outgoing frame exceeds {self._max_payload_bytes} bytes")
        await self._send_raw_frame(0x1, raw)

    async def recv(self) -> dict[str, Any] | None:
        if self._closed or self._reader is None:
            return None
        fragments: list[bytes] = []
        accumulated = 0
        in_frag = False

        while not self._closed:
            try:
                head = await self._reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                await self.close()
                return None

            b1, b2 = head[0], head[1]
            fin, rsv, opcode = bool(b1 & 0x80), b1 & 0x70, b1 & 0x0F
            masked, length = bool(b2 & 0x80), b2 & 0x7F
            if rsv != 0:
                await self._abort(1002, "reserved bits", "WS_PROTOCOL_ERROR: non-zero RSV bits")
            is_control = opcode >= 0x8
            if is_control and (not fin or length > 125):
                await self._abort(1002, "invalid control", "WS_PROTOCOL_ERROR: invalid control frame")

            try:
                if length == 126:
                    length = struct.unpack("!H", await self._reader.readexactly(2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", await self._reader.readexactly(8))[0]
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                await self.close()
                return None

            # Pre-allocation OOM guard before allocating/reading frame body
            if length > self._max_payload_bytes or (not is_control and accumulated + length > self._max_payload_bytes):
                await self._abort(1009, "payload too big", f"WS_PAYLOAD_TOO_LARGE: {length} > {self._max_payload_bytes}")

            try:
                mask_key = await self._reader.readexactly(4) if masked else b""
                payload = await self._reader.readexactly(length) if length > 0 else b""
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                await self.close()
                return None
            if masked and payload:
                payload = mask_ws_payload(payload, mask_key)

            if opcode == 0x8:
                try:
                    await self._send_raw_frame(0x8, payload[:2] if len(payload) >= 2 else b"")
                except Exception:
                    pass
                await self.close()
                return None
            if opcode == 0x9:
                await self._send_raw_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            if opcode == 0x2:
                await self._abort(1007, "binary forbidden", "INVALID_JSON: binary WebSocket frames are not allowed")
            if opcode == 0x1:
                if in_frag:
                    await self._abort(1002, "unexpected text", "WS_PROTOCOL_ERROR: unexpected opcode 0x1")
                if fin:
                    return await self._decode_and_validate(payload)
                in_frag, fragments, accumulated = True, [payload], len(payload)
                continue
            if opcode == 0x0:
                if not in_frag:
                    await self._abort(1002, "unexpected cont", "WS_PROTOCOL_ERROR: unexpected continuation")
                fragments.append(payload)
                accumulated += len(payload)
                if fin:
                    full = b"".join(fragments)
                    fragments.clear()
                    in_frag, accumulated = False, 0
                    return await self._decode_and_validate(full)
                continue
            await self._abort(1002, "bad opcode", f"WS_PROTOCOL_ERROR: unsupported opcode {opcode}")
        return None

    async def _decode_and_validate(self, payload: bytes) -> dict[str, Any]:
        try:
            parsed = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            await self._abort(1007, "malformed json", f"INVALID_JSON: {exc}")
        ok, err = validate_wire_frame(parsed)
        if not ok:
            await self._abort(1008, "invalid frame", f"INVALID_FRAME: {err}")
        return parsed

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        writer, self._writer, self._reader = self._writer, None, None
        if writer is not None:
            try:
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), timeout=1.0)
            except Exception:
                pass
