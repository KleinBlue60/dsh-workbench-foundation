"""Line-delimited JSON (NDJSON) asyncio TransportChannel over stdin/stdout binary buffers."""

from __future__ import annotations

import asyncio
import io
import json
import os
import sys
from typing import Any, BinaryIO

from .protocol import validate_wire_frame
from .transport import FramePriority, TransportChannel

DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024


class StdioTransport(TransportChannel):
    """NDJSON transport over sys.stdin.buffer / sys.stdout.buffer (or injected BinaryIO mocks).

    - Uses `asyncio.to_thread` on win32 (and non-pipe streams like io.BytesIO) to avoid
      ProactorEventLoop pipe restrictions.
    - Uses `loop.connect_read_pipe` on POSIX real pipes.
    - Wraps Windows `msvcrt.setmode` defensively in try/except so io.BytesIO mocks work cleanly.
    - Writes all diagnostics strictly to stderr, keeping stdout pure protocol frames.
    """

    kind = "stdio"

    def __init__(
        self,
        input_stream: BinaryIO | None = None,
        output_stream: BinaryIO | None = None,
        error_stream: Any | None = None,
        max_line_bytes: int = DEFAULT_MAX_LINE_BYTES,
    ) -> None:
        self._in_stream: BinaryIO = input_stream if input_stream is not None else sys.stdin.buffer
        self._out_stream: BinaryIO = output_stream if output_stream is not None else sys.stdout.buffer
        self._err_stream = error_stream if error_stream is not None else sys.stderr
        self._max_line_bytes = max(1024, max_line_bytes)
        self._write_lock = asyncio.Lock()
        self._closed = False
        self._posix_reader: asyncio.StreamReader | None = None
        self._posix_transport: asyncio.ReadTransport | None = None
        self._opened = False

        if sys.platform == "win32":
            self._try_set_win32_binary_mode(self._in_stream)
            self._try_set_win32_binary_mode(self._out_stream)

    @staticmethod
    def _try_set_win32_binary_mode(stream: BinaryIO) -> None:
        try:
            import msvcrt  # type: ignore[import-not-found]

            fd = stream.fileno()
            msvcrt.setmode(fd, os.O_BINARY)
        except (AttributeError, OSError, io.UnsupportedOperation):
            pass

    @property
    def is_closed(self) -> bool:
        return self._closed

    def _log_error(self, message: str) -> None:
        try:
            self._err_stream.write(f"[StdioTransport] {message}\n")
            self._err_stream.flush()
        except Exception:
            pass

    async def open(self) -> None:
        if self._opened or self._closed:
            return
        self._opened = True
        if sys.platform != "win32":
            try:
                _ = self._in_stream.fileno()
            except (AttributeError, OSError, io.UnsupportedOperation):
                return
            try:
                loop = asyncio.get_running_loop()
                reader = asyncio.StreamReader(limit=self._max_line_bytes + 1)
                protocol = asyncio.StreamReaderProtocol(reader)
                transport, _ = await loop.connect_read_pipe(lambda: protocol, self._in_stream)
                self._posix_reader = reader
                self._posix_transport = transport
            except (AttributeError, OSError, io.UnsupportedOperation, NotImplementedError):
                self._posix_reader = None
                self._posix_transport = None

    def _read_bounded_line_sync(self) -> bytes:
        line = self._in_stream.readline(self._max_line_bytes + 1)
        if not line:
            return b""
        if len(line) > self._max_line_bytes and not line.endswith(b"\n"):
            while True:
                discard = self._in_stream.readline(65_536)
                if not discard or discard.endswith(b"\n"):
                    break
            return b"__OVERSIZED__"
        if len(line) > self._max_line_bytes:
            return b"__OVERSIZED__"
        return line

    async def _read_raw_line(self) -> bytes:
        if self._posix_reader is not None:
            reader = self._posix_reader
            try:
                raw = await reader.readuntil(b"\n")
            except asyncio.IncompleteReadError as exc:
                raw = exc.partial
                if not raw:
                    return b""
            except asyncio.LimitOverrunError as exc:
                # Drain only bytes belonging to the oversized line so subsequent frames stay intact.
                await reader.readexactly(exc.consumed)
                while True:
                    try:
                        await reader.readuntil(b"\n")
                        break
                    except asyncio.LimitOverrunError as drain_exc:
                        await reader.readexactly(drain_exc.consumed)
                    except asyncio.IncompleteReadError:
                        break
                return b"__OVERSIZED__"
            if len(raw) > self._max_line_bytes:
                return b"__OVERSIZED__"
            return raw
        return await asyncio.to_thread(self._read_bounded_line_sync)

    async def recv(self) -> dict[str, Any] | None:
        if not self._opened:
            await self.open()
        while not self._closed:
            raw = await self._read_raw_line()
            if not raw:
                self._closed = True
                return None
            if raw == b"__OVERSIZED__":
                self._log_error(f"line exceeds max_line_bytes ({self._max_line_bytes}); skipped")
                continue
            try:
                text = raw.decode("utf-8").strip()
            except UnicodeDecodeError as exc:
                self._log_error(f"invalid UTF-8 line: {exc}")
                continue
            if not text:
                continue
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError as exc:
                self._log_error(f"invalid JSON frame: {exc}")
                continue
            ok, err = validate_wire_frame(parsed)
            if not ok:
                self._log_error(f"invalid wire frame: {err}")
                continue
            return parsed
        return None

    def _write_sync(self, payload: bytes) -> None:
        self._out_stream.write(payload)
        self._out_stream.flush()

    async def send(self, frame: dict[str, Any], priority: FramePriority = "control") -> None:
        _ = priority
        if self._closed:
            raise ConnectionError("StdioTransport is closed")
        encoded = (json.dumps(frame, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
        if len(encoded) > self._max_line_bytes:
            raise ValueError(f"Outgoing frame exceeds max_line_bytes ({self._max_line_bytes})")
        async with self._write_lock:
            if self._closed:
                raise ConnectionError("StdioTransport is closed")
            await asyncio.to_thread(self._write_sync, encoded)

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._posix_transport is not None:
            try:
                self._posix_transport.close()
            except Exception:
                pass
            self._posix_transport = None
            self._posix_reader = None
