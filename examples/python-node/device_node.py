#!/usr/bin/env python3
"""
Zero-dependency Python 3 standard-library RFC 6455 WebSocket Device Node
implementing Workbench Protocol v2 (4-channel capability bus).
"""

import argparse
import base64
import hashlib
import json
import os
import socket
import struct
import sys
import time
import urllib.parse

PROTOCOL_VERSION = "2.0.0"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class SimpleWsClient:
    def __init__(self, url: str, token: str, timeout: float = 10.0) -> None:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("ws",):
            raise ValueError(f"Unsupported scheme: {parsed.scheme}")
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or 80
        self.path = parsed.path or "/"
        if parsed.query:
            self.path = f"{self.path}?{parsed.query}"
        self.token = token
        self.sock = socket.create_connection((self.host, self.port), timeout=timeout)
        self.sock.settimeout(None)
        self._buf = bytearray()
        self._handshake()

    def _handshake(self) -> None:
        raw_key = os.urandom(16)
        sec_key = base64.b64encode(raw_key).decode("ascii")
        req_lines = [
            f"GET {self.path} HTTP/1.1",
            f"Host: {self.host}:{self.port}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {sec_key}",
            "Sec-WebSocket-Version: 13",
            f"Authorization: Bearer {self.token}",
            "",
            "",
        ]
        self.sock.sendall("\r\n".join(req_lines).encode("ascii"))

        while b"\r\n\r\n" not in self._buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("Connection closed during WebSocket upgrade")
            self._buf.extend(chunk)

        sep_idx = self._buf.index(b"\r\n\r\n")
        header_bytes = bytes(self._buf[:sep_idx])
        del self._buf[: sep_idx + 4]

        header_text = header_bytes.decode("iso-8859-1")
        lines = header_text.split("\r\n")
        status_line = lines[0] if lines else ""
        if " 101 " not in status_line:
            raise ConnectionError(f"WebSocket upgrade rejected: {status_line}")

        expected_accept = base64.b64encode(
            hashlib.sha1((sec_key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if headers.get("sec-websocket-accept") != expected_accept:
            raise ConnectionError("Invalid Sec-WebSocket-Accept header")

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise EOFError("WebSocket connection closed")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def send_frame(self, opcode: int, payload: bytes) -> None:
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
        masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send_json(self, obj: dict) -> None:
        raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self.send_frame(0x1, raw)

    def recv_json(self):
        while True:
            b1, b2 = self._read_exact(2)
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask_key = self._read_exact(4) if masked else b""
            payload = self._read_exact(length)
            if masked:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

            if opcode == 0x8:  # close
                return None
            if opcode == 0x9:  # ping -> pong
                self.send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode == 0x1:  # text
                return json.loads(payload.decode("utf-8"))

    def close(self) -> None:
        try:
            self.send_frame(0x8, b"")
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


def build_manifest(node_id: str) -> dict:
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "nodeId": node_id,
        "name": "Python Sensor Device Node",
        "version": "0.2.0",
        "trustTier": "remote-node",
        "provides": [
            {
                "id": "sensor.read",
                "kind": "command",
                "description": "Read current temperature telemetry from Python device node.",
                "exposeToAgent": True,
                "sideEffects": "read",
            },
            {
                "id": "sensor.calibrate",
                "kind": "command",
                "description": "Physical actuator calibration (never exposed to LLM agent).",
                "exposeToAgent": False,
                "sideEffects": "physical",
            },
            {
                "id": "sensor.status",
                "kind": "state",
                "description": "Current sensor readiness state.",
            },
            {
                "id": "sensor.telemetry",
                "kind": "stream",
                "description": "Live sensor readings stream.",
            },
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--node-id", default="py-sensor-node")
    parser.add_argument("--probe-unauthorized", action="store_true")
    args = parser.parse_args()

    client = SimpleWsClient(args.url, args.token)
    try:
        client.send_json(
            {
                "type": "hello",
                "manifest": build_manifest(args.node_id),
                "authToken": args.token,
            }
        )
        ack = client.recv_json()
        if not ack or ack.get("type") != "hello:ack" or not ack.get("ok"):
            print(f"[py-node] handshake failed: {ack}", file=sys.stderr, flush=True)
            return 1

        client.send_json(
            {
                "type": "state:snapshot",
                "nodeId": args.node_id,
                "key": "sensor.status",
                "version": 1,
                "data": {"ready": True, "runtime": "python"},
            }
        )
        client.send_json(
            {
                "type": "stream:data",
                "channelId": "sensor-ch",
                "streamId": "sensor.telemetry",
                "seq": 1,
                "encoding": "json",
                "payload": {"tempC": 24.5, "ts": int(time.time() * 1000)},
            }
        )

        if args.probe_unauthorized:
            client.send_json(
                {
                    "type": "rpc:req",
                    "id": "py-unauth-probe-1",
                    "targetNodeId": "host-owner",
                    "method": "host.secret_op",
                    "params": {},
                }
            )

        print("READY", flush=True)

        while True:
            frame = client.recv_json()
            if frame is None:
                break
            ftype = frame.get("type")
            if ftype == "ping":
                client.send_json({"type": "pong", "ts": frame.get("ts", 0)})
            elif ftype == "rpc:res" and frame.get("id") == "py-unauth-probe-1":
                print(f"PROBE_RES:{json.dumps(frame, separators=(',', ':'))}", flush=True)
            elif ftype == "rpc:req":
                req_id = frame.get("id")
                method = frame.get("method")
                if method == "sensor.read":
                    client.send_json(
                        {
                            "type": "rpc:res",
                            "id": req_id,
                            "ok": True,
                            "data": {"tempC": 24.5, "unit": "C", "runtime": "python"},
                        }
                    )
                elif method == "sensor.calibrate":
                    client.send_json(
                        {
                            "type": "rpc:res",
                            "id": req_id,
                            "ok": True,
                            "data": {"calibrated": True},
                        }
                    )
                else:
                    client.send_json(
                        {
                            "type": "rpc:res",
                            "id": req_id,
                            "ok": False,
                            "error": {
                                "code": "METHOD_NOT_FOUND",
                                "message": f"Unknown method: {method}",
                            },
                        }
                    )
    finally:
        client.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
