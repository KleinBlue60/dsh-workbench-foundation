"""Asyncio Workbench Protocol v2 DeviceNode with 3 independent tasks and priority scheduling."""

from __future__ import annotations

import asyncio
import inspect
import time
import uuid
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Any

from .protocol import validate_node_manifest
from .transport import TransportChannel

CommandHandler = Callable[[Any], Any | Awaitable[Any]]
StreamControlHandler = Callable[[dict[str, Any]], Any | Awaitable[Any]]
WatchdogTimeoutHandler = Callable[[], Any | Awaitable[Any]]


class DeviceNode:
    """Asyncio device node with 3 independent tasks: reader, priority writer, and local watchdog."""

    def __init__(
        self,
        manifest: dict[str, Any],
        *,
        auth_token: str | None = None,
        handshake_timeout_s: float = 10.0,
        watchdog_timeout_ms: int | None = None,
        on_watchdog_timeout: WatchdogTimeoutHandler | None = None,
        stream_ring_size: int = 4,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        ok, err = validate_node_manifest(manifest)
        if not ok:
            raise ValueError(f"Invalid manifest: {err}")
        self.manifest = manifest
        self._auth_token = auth_token
        self._handshake_timeout_s = handshake_timeout_s
        self._watchdog_timeout_ms = watchdog_timeout_ms
        self._on_watchdog_timeout = on_watchdog_timeout
        self._clock = clock

        self._commands: dict[str, CommandHandler] = {}
        self._stream_ctrl_handler: StreamControlHandler | None = None
        self._state_versions: dict[str, int] = {}
        self._state_values: dict[str, Any] = {}
        self._event_seqs: dict[str, int] = {}
        self._stream_seqs: dict[tuple[str, str], int] = {}
        self._pending_rpcs: dict[str, asyncio.Future[Any]] = {}

        self.control_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.stream_ring: deque[dict[str, Any]] = deque(maxlen=max(1, stream_ring_size))
        self._write_wakeup = asyncio.Event()
        self._stop_event = asyncio.Event()

        self._transport: TransportChannel | None = None
        self._last_pong_mono = 0.0
        self._watchdog_tripped = False
        self._bg_rpc_tasks: set[asyncio.Task[Any]] = set()

        self.reader_task: asyncio.Task[None] | None = None
        self.writer_task: asyncio.Task[None] | None = None
        self.watchdog_heartbeat_task: asyncio.Task[None] | None = None

    def handle_command(self, method: str, handler: CommandHandler) -> DeviceNode:
        self._commands[method] = handler
        return self

    def on_stream_control(self, handler: StreamControlHandler) -> DeviceNode:
        self._stream_ctrl_handler = handler
        return self

    @property
    def connected(self) -> bool:
        return self._transport is not None and not self._transport.is_closed and not self._stop_event.is_set()

    def _enqueue_control(self, frame: dict[str, Any]) -> None:
        self.control_queue.put_nowait(frame)
        self._write_wakeup.set()

    async def connect(self, transport: TransportChannel) -> None:
        if self._transport is not None:
            raise RuntimeError("DeviceNode is already connected")
        await transport.open()
        self._transport = transport
        self._stop_event.clear()
        self._watchdog_tripped = False

        hello: dict[str, Any] = {"type": "hello", "manifest": self.manifest}
        if self._auth_token is not None:
            hello["authToken"] = self._auth_token
        try:
            await transport.send(hello, priority="control")
            ack = await asyncio.wait_for(transport.recv(), timeout=self._handshake_timeout_s)
            if not ack or ack.get("type") != "hello:ack" or not ack.get("ok"):
                err_msg = (ack or {}).get("error", {}).get("message", "Handshake rejected")
                raise ConnectionError(f"Handshake failed: {err_msg}")
        except Exception:
            self._transport = None
            await transport.close()
            raise

        self._last_pong_mono = self._clock()
        self.reader_task = asyncio.create_task(self._reader_loop(), name="wb-node-reader")
        self.writer_task = asyncio.create_task(self._writer_loop(), name="wb-node-writer")
        self.watchdog_heartbeat_task = asyncio.create_task(self._watchdog_loop(), name="wb-node-watchdog")

    async def _writer_loop(self) -> None:
        transport = self._transport
        assert transport is not None
        try:
            while not self._stop_event.is_set():
                # Drain ALL Priority-0 control frames ahead of bounded Priority-1 stream_ring
                while not self.control_queue.empty():
                    await transport.send(self.control_queue.get_nowait(), priority="control")
                if self.stream_ring:
                    await transport.send(self.stream_ring.popleft(), priority="telemetry")
                    continue
                self._write_wakeup.clear()
                if not self.control_queue.empty() or self.stream_ring:
                    continue
                await self._write_wakeup.wait()
        except asyncio.CancelledError:
            raise
        except Exception:
            self._stop_event.set()
            self._reject_all_pending(ConnectionError("Transport writer closed"))
            try:
                await transport.close()
            except Exception:
                pass

    async def _reader_loop(self) -> None:
        assert self._transport is not None
        try:
            while not self._stop_event.is_set():
                frame = await self._transport.recv()
                if frame is None:
                    break
                await self._handle_incoming_frame(frame)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            self._stop_event.set()
            self._write_wakeup.set()
            self._reject_all_pending(ConnectionError("Transport closed"))

    async def _watchdog_loop(self) -> None:
        if self._watchdog_timeout_ms is None:
            await self._stop_event.wait()
            return
        timeout_s = max(0.03, self._watchdog_timeout_ms / 1000.0)
        probe_s = max(0.015, timeout_s / 3.0)
        while not self._stop_event.is_set():
            await asyncio.sleep(probe_s)
            if self._stop_event.is_set():
                break
            elapsed_ms = (self._clock() - self._last_pong_mono) * 1000.0
            if elapsed_ms > self._watchdog_timeout_ms:
                if not self._watchdog_tripped:
                    self._watchdog_tripped = True
                    if self._on_watchdog_timeout is not None:
                        try:
                            res = self._on_watchdog_timeout()
                            if inspect.isawaitable(res):
                                await res
                        except Exception:
                            pass
                continue
            self._enqueue_control({"type": "ping", "ts": int(time.time() * 1000)})

    async def _handle_incoming_frame(self, frame: dict[str, Any]) -> None:
        ftype = frame.get("type")
        if ftype == "ping":
            self._enqueue_control({"type": "pong", "ts": frame.get("ts", 0)})
            return
        if ftype == "pong":
            self._last_pong_mono = self._clock()
            return
        if ftype == "rpc:req":
            task = asyncio.create_task(self._execute_rpc(frame))
            self._bg_rpc_tasks.add(task)
            task.add_done_callback(self._bg_rpc_tasks.discard)
            return
        if ftype == "rpc:res":
            req_id = frame.get("id")
            fut = self._pending_rpcs.pop(req_id, None) if isinstance(req_id, str) else None
            if fut is None or fut.done():
                return
            if frame.get("ok"):
                fut.set_result(frame.get("data"))
            else:
                err = frame.get("error") or {}
                fut.set_exception(RuntimeError(f"{err.get('code', 'RPC_ERROR')}: {err.get('message', 'failed')}"))
            return
        if ftype == "state:sub":
            if frame.get("nodeId") == self.manifest["nodeId"] and frame.get("key") in self._state_values:
                key = str(frame["key"])
                self._enqueue_control({
                    "type": "state:snapshot", "nodeId": self.manifest["nodeId"],
                    "key": key, "version": self._state_versions.get(key, 0), "data": self._state_values[key],
                })
            return
        if ftype == "stream:ctrl" and self._stream_ctrl_handler is not None:
            try:
                res = self._stream_ctrl_handler(frame)
                if inspect.isawaitable(res):
                    await res
            except Exception:
                pass

    async def _execute_rpc(self, frame: dict[str, Any]) -> None:
        req_id, method = frame["id"], frame["method"]
        handler = self._commands.get(method)
        if handler is None:
            self._enqueue_control({
                "type": "rpc:res", "id": req_id, "ok": False,
                "error": {"code": "METHOD_NOT_FOUND", "message": f"Unknown command: {method}"},
            })
            return
        try:
            res = handler(frame.get("params"))
            data = await res if inspect.isawaitable(res) else res
            self._enqueue_control({"type": "rpc:res", "id": req_id, "ok": True, "data": data})
        except Exception as exc:
            self._enqueue_control({
                "type": "rpc:res", "id": req_id, "ok": False,
                "error": {"code": "EXECUTION_ERROR", "message": str(exc)},
            })

    async def publish_state(self, key: str, data: Any) -> int:
        if not self.connected:
            raise ConnectionError("DeviceNode is not connected")
        next_ver = self._state_versions.get(key, 0) + 1
        self._state_versions[key] = next_ver
        self._state_values[key] = data
        self._enqueue_control({
            "type": "state:snapshot" if next_ver == 1 else "state:patch",
            "nodeId": self.manifest["nodeId"], "key": key, "version": next_ver, "data": data,
        })
        return next_ver

    async def publish_event(
        self, channel_id: str, topic: str, payload: Any = None, idempotency_key: str | None = None
    ) -> int:
        if not self.connected:
            raise ConnectionError("DeviceNode is not connected")
        next_seq = self._event_seqs.get(channel_id, 0) + 1
        self._event_seqs[channel_id] = next_seq
        self._enqueue_control({
            "type": "event:pub",
            "envelope": {
                "channelId": channel_id, "seq": next_seq,
                "idempotencyKey": idempotency_key or str(uuid.uuid4()),
                "topic": topic, "sourceNodeId": self.manifest["nodeId"],
                "ts": int(time.time() * 1000), "payload": payload,
            },
        })
        return next_seq

    def send_stream(self, channel_id: str, stream_id: str, payload: Any, encoding: str = "json") -> int:
        if not self.connected:
            raise ConnectionError("DeviceNode is not connected")
        key = (channel_id, stream_id)
        next_seq = self._stream_seqs.get(key, 0) + 1
        self._stream_seqs[key] = next_seq
        self.stream_ring.append({
            "type": "stream:data", "channelId": channel_id, "streamId": stream_id,
            "seq": next_seq, "encoding": encoding, "payload": payload,
        })
        self._write_wakeup.set()
        return next_seq

    async def invoke(self, target_node_id: str, method: str, params: Any = None, timeout_s: float = 10.0) -> Any:
        if not self.connected:
            raise ConnectionError("DeviceNode is not connected")
        req_id = str(uuid.uuid4())
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending_rpcs[req_id] = fut
        self._enqueue_control({
            "type": "rpc:req", "id": req_id, "targetNodeId": target_node_id, "method": method, "params": params,
        })
        try:
            return await asyncio.wait_for(fut, timeout=timeout_s)
        finally:
            self._pending_rpcs.pop(req_id, None)

    def _reject_all_pending(self, exc: Exception) -> None:
        for req_id, fut in list(self._pending_rpcs.items()):
            self._pending_rpcs.pop(req_id, None)
            if not fut.done():
                fut.set_exception(exc)

    async def disconnect(self) -> None:
        self._stop_event.set()
        self._write_wakeup.set()
        tasks = [
            t for t in (self.reader_task, self.writer_task, self.watchdog_heartbeat_task, *self._bg_rpc_tasks)
            if t is not None and not t.done()
        ]
        for t in tasks:
            t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self.reader_task = self.writer_task = self.watchdog_heartbeat_task = None
        self._bg_rpc_tasks.clear()
        self._reject_all_pending(ConnectionError("DeviceNode disconnected"))
        transport, self._transport = self._transport, None
        if transport is not None:
            await transport.close()
