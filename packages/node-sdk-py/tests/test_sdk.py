"""Unit & asyncio integration tests for zero-dependency workbench_node_sdk."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import struct
import sys
import unittest
from pathlib import Path
from typing import Any

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from workbench_node_sdk import (  # noqa: E402
    PROTOCOL_VERSION,
    WORKBENCH_WS_SUBPROTOCOL,
    DeviceNode,
    StdioTransport,
    TransportChannel,
    WsClientTransport,
    canonicalize_json_jcs,
    validate_node_manifest,
    validate_wire_frame,
)
from workbench_node_sdk.transport_ws import WS_GUID, mask_ws_payload  # noqa: E402


def make_manifest(node_id: str = "py-arm-sim") -> dict[str, Any]:
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "nodeId": node_id,
        "name": "Python Sim Arm",
        "version": "0.2.0",
        "trustTier": "remote-node",
        "provides": [
            {
                "id": "arm.status",
                "kind": "command",
                "description": "Read status",
                "exposeToAgent": True,
                "sideEffects": "read",
            },
            {
                "id": "arm.estop",
                "kind": "command",
                "description": "Emergency stop",
                "exposeToAgent": True,
                "sideEffects": "physical",
            },
            {
                "id": "arm.telemetry",
                "kind": "stream",
                "description": "50Hz telemetry",
            },
        ],
    }


def _pack_server_frame(opcode: int, payload: bytes, fin: bool = True) -> bytes:
    b1 = (0x80 if fin else 0x00) | (opcode & 0x0F)
    length = len(payload)
    if length < 126:
        return bytes([b1, length]) + payload
    if length < 65536:
        return bytes([b1, 126]) + struct.pack("!H", length) + payload
    return bytes([b1, 127]) + struct.pack("!Q", length) + payload


async def _read_client_ws_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    b1, b2 = await reader.readexactly(2)
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    mask_key = await reader.readexactly(4) if masked else b""
    payload = await reader.readexactly(length) if length > 0 else b""
    if masked and payload:
        payload = mask_ws_payload(payload, mask_key)
    return opcode, payload


class _MockMemoryTransport(TransportChannel):
    kind = "mock"

    def __init__(self, send_delay_s: float = 0.0) -> None:
        self.inbox: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self.sent: list[tuple[dict[str, Any], str]] = []
        self._send_delay_s = send_delay_s
        self._closed = False
        self.send_gate: asyncio.Event | None = None

    @property
    def is_closed(self) -> bool:
        return self._closed

    async def send(self, frame: dict[str, Any], priority: str = "control") -> None:  # type: ignore[override]
        if self._closed:
            raise ConnectionError("closed")
        if self.send_gate is not None:
            await self.send_gate.wait()
        if self._send_delay_s > 0:
            await asyncio.sleep(self._send_delay_s)
        self.sent.append((frame, priority))

    async def recv(self) -> dict[str, Any] | None:
        return await self.inbox.get()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        await self.inbox.put(None)


class ProtocolAndStdioTests(unittest.IsolatedAsyncioTestCase):
    def test_protocol_validation_and_rfc8785_jcs(self) -> None:
        ok, err = validate_node_manifest(make_manifest())
        self.assertTrue(ok, err)
        self.assertFalse(validate_wire_frame({"type": "ping", "ts": float("nan")})[0])
        self.assertFalse(validate_wire_frame({"type": "stream:ctrl", "channelId": "c", "streamId": "s", "action": "open", "maxHz": 0})[0])
        self.assertTrue(validate_wire_frame({"type": "stream:ctrl", "channelId": "c", "streamId": "s", "action": "open", "targetNodeId": "arm-1", "maxHz": 20})[0])

        jcs_a = canonicalize_json_jcs({"b": 1, "a": {"d": True, "c": -0.0}, "arr": [3, "hi\n", None]})
        jcs_b = canonicalize_json_jcs({"arr": [3, "hi\n", None], "a": {"c": 0, "d": True}, "b": 1})
        self.assertEqual(jcs_a, jcs_b)
        self.assertEqual(jcs_a, '{"a":{"c":0,"d":true},"arr":[3,"hi\\n",null],"b":1}')

        # UTF-16 code unit ordering: U+E000 > U+1F600 (surrogate 0xD83D < 0xE000)
        self.assertEqual(
            canonicalize_json_jcs({"\uE000": 1, "\U0001F600": 2, "a": 3}),
            '{"a":3,"\U0001F600":2,"\uE000":1}',
        )
        with self.assertRaisesRegex(ValueError, "JCS_INVALID_NUMBER"):
            canonicalize_json_jcs({"x": float("inf")})

    async def test_stdio_transport_bytesio_mock_and_defensive_setmode(self) -> None:
        in_lines = (
            b"not-valid-json\n"
            + (json.dumps({"type": "ping", "ts": 1234}) + "\n").encode("utf-8")
            + (json.dumps({"type": "bogus"}) + "\n").encode("utf-8")
            + (json.dumps({"type": "pong", "ts": 5678}) + "\n").encode("utf-8")
        )
        in_buf = io.BytesIO(in_lines)
        out_buf = io.BytesIO()
        err_buf = io.StringIO()

        transport = StdioTransport(input_stream=in_buf, output_stream=out_buf, error_stream=err_buf)
        await transport.open()

        f1 = await transport.recv()
        f2 = await transport.recv()
        f3 = await transport.recv()
        self.assertEqual(f1, {"type": "ping", "ts": 1234})
        self.assertEqual(f2, {"type": "pong", "ts": 5678})
        self.assertIsNone(f3)
        self.assertIn("invalid JSON", err_buf.getvalue())

        # Fresh open transport to test send()
        out_buf2 = io.BytesIO()
        transport2 = StdioTransport(input_stream=io.BytesIO(b""), output_stream=out_buf2, error_stream=io.StringIO())
        await transport2.send({"type": "pong", "ts": 99})
        self.assertEqual(json.loads(out_buf2.getvalue().decode("utf-8").strip()), {"type": "pong", "ts": 99})
        await transport2.close()

    async def test_stdio_oversized_line_drains_without_corrupting_next_frame(self) -> None:
        valid_1 = {"type": "ping", "ts": 1001}
        valid_2 = {"type": "pong", "ts": 2002}
        oversized = b'{"type":"ping","pad":"' + (b"x" * 4096) + b'"}\n'

        # 1. Sync BinaryIO path (win32 / BytesIO): oversized line followed immediately by valid frame
        err_sync = io.StringIO()
        sync_transport = StdioTransport(
            input_stream=io.BytesIO(oversized + (json.dumps(valid_1) + "\n").encode("utf-8")),
            output_stream=io.BytesIO(),
            error_stream=err_sync,
            max_line_bytes=1024,
        )
        await sync_transport.open()
        self.assertEqual(await sync_transport.recv(), valid_1)
        self.assertIsNone(await sync_transport.recv())
        self.assertIn("exceeds max_line_bytes", err_sync.getvalue())

        # 2. POSIX StreamReader path: single-buffer AND multi-chunk oversized lines followed by valid frames
        err_posix = io.StringIO()
        posix_transport = StdioTransport(
            input_stream=io.BytesIO(b""),
            output_stream=io.BytesIO(),
            error_stream=err_posix,
            max_line_bytes=1024,
        )
        reader = asyncio.StreamReader(limit=1025)
        posix_transport._posix_reader = reader
        posix_transport._opened = True

        # Case A: oversized line + newline + next valid frame already in buffer together
        reader.feed_data(oversized + (json.dumps(valid_1) + "\n").encode("utf-8"))
        self.assertEqual(await posix_transport.recv(), valid_1)

        # Case B: multi-chunk oversized line exceeding limit multiple times, final chunk carries next valid frame
        async def feed_chunked() -> None:
            reader.feed_data(b"a" * 2000)
            await asyncio.sleep(0.005)
            reader.feed_data(b"b" * 2000)
            await asyncio.sleep(0.005)
            reader.feed_data((b"c" * 300) + b"\n" + (json.dumps(valid_2) + "\n").encode("utf-8"))
            # Case C: oversized trailing line at EOF with no newline
            reader.feed_data(b"z" * 2000)
            reader.feed_eof()

        feeder = asyncio.create_task(feed_chunked())
        self.assertEqual(await posix_transport.recv(), valid_2)
        self.assertIsNone(await posix_transport.recv())
        await feeder
        self.assertIn("exceeds max_line_bytes", err_posix.getvalue())


class WsClientTransportTests(unittest.IsolatedAsyncioTestCase):
    def test_rejects_query_token_and_vectorized_mask(self) -> None:
        with self.assertRaisesRegex(ValueError, "TOKEN_IN_QUERY_FORBIDDEN"):
            WsClientTransport("ws://127.0.0.1:9999/ws?token=leaked")

        key = b"\x12\x34\x56\x78"
        for size in (0, 1, 2, 3, 4, 5, 125, 126, 127, 4099):
            raw = bytes((i * 37) % 256 for i in range(size))
            masked = mask_ws_payload(raw, key)
            expected = bytes(b ^ key[i % 4] for i, b in enumerate(raw))
            self.assertEqual(masked, expected)
            self.assertEqual(mask_ws_payload(masked, key), raw)

    async def test_ws_subprotocol_fragmentation_interleaved_ping_and_oom_guard(self) -> None:
        seen_headers: dict[str, str] = {}
        server_got_pong = asyncio.Event()
        pong_payload_box: list[bytes] = []
        mode = "normal"

        async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                raw_hdr = await reader.readuntil(b"\r\n\r\n")
                lines = raw_hdr[:-4].decode("iso-8859-1").split("\r\n")
                hdrs: dict[str, str] = {}
                for line in lines[1:]:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        hdrs[k.strip().lower()] = v.strip()
                seen_headers.clear()
                seen_headers.update(hdrs)
                sec_key = hdrs["sec-websocket-key"]
                accept = base64.b64encode(hashlib.sha1((sec_key + WS_GUID).encode("ascii")).digest()).decode("ascii")
                resp = (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n"
                    f"Sec-WebSocket-Protocol: {WORKBENCH_WS_SUBPROTOCOL}\r\n\r\n"
                ).encode("ascii")
                writer.write(resp)
                await writer.drain()

                if mode == "oom":
                    # Declare a 10 MiB frame header WITHOUT sending 10 MiB payload!
                    huge_header = bytes([0x81, 127]) + struct.pack("!Q", 10 * 1024 * 1024)
                    writer.write(huge_header)
                    await writer.drain()
                    await asyncio.sleep(0.05)
                    return

                # Send fragmented text message with an interleaved Ping frame in the middle!
                full_json = json.dumps({"type": "pong", "ts": 424242}, separators=(",", ":")).encode("utf-8")
                mid = len(full_json) // 2
                writer.write(_pack_server_frame(0x1, full_json[:mid], fin=False))
                writer.write(_pack_server_frame(0x9, b"hb-ping", fin=True))
                writer.write(_pack_server_frame(0x0, full_json[mid:], fin=True))
                await writer.drain()

                # Client MUST answer Ping with Pong echoing "hb-ping"
                op, pl = await _read_client_ws_frame(reader)
                if op == 0xA:
                    pong_payload_box.append(pl)
                    server_got_pong.set()

                # Read client JSON send
                op2, pl2 = await _read_client_ws_frame(reader)
                if op2 == 0x1:
                    writer.write(_pack_server_frame(0x1, pl2, fin=True))
                    await writer.drain()

                writer.write(_pack_server_frame(0x8, struct.pack("!H", 1000), fin=True))
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(handle_client, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            client = WsClientTransport(
                f"ws://127.0.0.1:{port}/ws",
                auth_token="secret-xyz",
                use_subprotocol_auth=True,
                max_payload_bytes=4096,
            )
            await client.open()
            self.assertEqual(client.negotiated_protocol, WORKBENCH_WS_SUBPROTOCOL)
            self.assertEqual(
                seen_headers.get("sec-websocket-protocol"),
                f"{WORKBENCH_WS_SUBPROTOCOL}, wb-token.secret-xyz",
            )

            # Reassembled fragmented frame succeeds & interleaved ping was answered
            frame = await client.recv()
            self.assertEqual(frame, {"type": "pong", "ts": 424242})
            await asyncio.wait_for(server_got_pong.wait(), timeout=2.0)
            self.assertEqual(pong_payload_box, [b"hb-ping"])

            # Send + echo + clean close
            await client.send({"type": "ping", "ts": 777})
            echoed = await client.recv()
            self.assertEqual(echoed, {"type": "ping", "ts": 777})
            self.assertIsNone(await client.recv())
            await client.close()

            # Pre-allocation OOM guard rejects 10 MiB header immediately against 1024-byte cap
            mode = "oom"
            oom_client = WsClientTransport(
                f"ws://127.0.0.1:{port}/ws",
                auth_token="secret-xyz",
                use_subprotocol_auth=True,
                max_payload_bytes=1024,
            )
            await oom_client.open()
            with self.assertRaisesRegex(ValueError, "WS_PAYLOAD_TOO_LARGE"):
                await oom_client.recv()
            await oom_client.close()
        finally:
            server.close()
            await server.wait_closed()


class DeviceNodeAsyncioTests(unittest.IsolatedAsyncioTestCase):
    async def test_three_tasks_priority_writer_and_local_watchdog_timeout(self) -> None:
        mock_clock_s = [100.0]
        watchdog_fired = asyncio.Event()

        node = DeviceNode(
            make_manifest("py-arm-1"),
            watchdog_timeout_ms=120,
            on_watchdog_timeout=lambda: watchdog_fired.set(),
            stream_ring_size=4,
            clock=lambda: mock_clock_s[0],
        )
        node.handle_command("arm.status", lambda _p: {"ok": True, "estop": False})

        transport = _MockMemoryTransport()
        # Queue handshake ack
        await transport.inbox.put({"type": "hello:ack", "ok": True, "protocolVersion": PROTOCOL_VERSION})

        await node.connect(transport)
        self.assertIsInstance(node.reader_task, asyncio.Task)
        self.assertIsInstance(node.writer_task, asyncio.Task)
        self.assertIsInstance(node.watchdog_heartbeat_task, asyncio.Task)

        # Pause writer on frame #1 so we can fill stream_ring (maxlen=4) with frames #2..#25
        # AND enqueue a Priority-0 rpc:res while the writer is busy!
        gate = asyncio.Event()
        transport.send_gate = gate
        transport.sent.clear()

        node.send_stream("ch", "arm.telemetry", {"seq": 1})
        await asyncio.sleep(0.01)  # writer pops seq=1 and blocks at send_gate
        for seq in range(2, 26):
            node.send_stream("ch", "arm.telemetry", {"seq": seq})
        await transport.inbox.put({"type": "rpc:req", "id": "r1", "method": "arm.status", "params": {}})
        await asyncio.sleep(0.02)

        # Release writer: once in-flight seq=1 finishes, Priority-0 rpc:res MUST drain strictly
        # ahead of ALL buffered stream_ring frames (seq 22..25), and older frames (2..21) are dropped!
        gate.set()
        await asyncio.sleep(0.04)

        after_inflight = transport.sent[1:]
        rpc_idx = next(i for i, (f, _) in enumerate(after_inflight) if f["type"] == "rpc:res")
        queued_streams = [f for f, _ in after_inflight if f["type"] == "stream:data"]
        first_queued_stream_idx = next(i for i, (f, _) in enumerate(after_inflight) if f["type"] == "stream:data")
        self.assertLess(rpc_idx, first_queued_stream_idx)
        self.assertEqual([f["seq"] for f in queued_streams], [22, 23, 24, 25])

        # Advance virtual clock past watchdog_timeout_ms=120ms without gateway pong -> local timeout fires!
        mock_clock_s[0] += 0.15
        await asyncio.wait_for(watchdog_fired.wait(), timeout=2.0)

        await node.disconnect()
        self.assertIsNone(node.reader_task)
        self.assertIsNone(node.writer_task)
        self.assertIsNone(node.watchdog_heartbeat_task)

    async def test_writer_loop_error_closes_transport_and_unblocks_reader(self) -> None:
        class _FailOnSecondSendTransport(_MockMemoryTransport):
            def __init__(self) -> None:
                super().__init__()
                self.send_count = 0

            async def send(self, frame: dict[str, Any], priority: str = "control") -> None:  # type: ignore[override]
                self.send_count += 1
                if self.send_count >= 2:
                    raise ConnectionResetError("broken pipe")
                await super().send(frame, priority)

        node = DeviceNode(make_manifest("py-arm-err"))
        transport = _FailOnSecondSendTransport()
        await transport.inbox.put({"type": "hello:ack", "ok": True, "protocolVersion": PROTOCOL_VERSION})

        await node.connect(transport)
        self.assertIsNotNone(node.reader_task)
        self.assertIsNotNone(node.writer_task)

        # Trigger a writer error via invoke(); writer MUST close transport so reader unblocks without hanging
        with self.assertRaisesRegex(ConnectionError, "Transport writer closed"):
            await node.invoke("other-node", "ping", timeout_s=2.0)

        assert node.reader_task is not None
        assert node.writer_task is not None
        await asyncio.wait_for(asyncio.gather(node.writer_task, node.reader_task), timeout=1.0)
        self.assertTrue(transport.is_closed)
        self.assertFalse(node.connected)
        await node.disconnect()


if __name__ == "__main__":
    unittest.main()
