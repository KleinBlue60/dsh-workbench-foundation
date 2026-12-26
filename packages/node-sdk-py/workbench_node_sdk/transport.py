"""Abstract asyncio transport channel interface for Workbench Protocol v2."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any, Literal

FramePriority = Literal["control", "telemetry"]


class TransportChannel(ABC):
    """Bidirectional wire-frame transport for DeviceNode."""

    kind: str = "abstract"

    @property
    @abstractmethod
    def is_closed(self) -> bool:
        """Whether the transport has been closed."""

    async def open(self) -> None:
        """Optional lifecycle hook invoked before sending or receiving frames."""

    @abstractmethod
    async def send(self, frame: dict[str, Any], priority: FramePriority = "control") -> None:
        """Send a validated wire frame with control or telemetry priority."""

    @abstractmethod
    async def recv(self) -> dict[str, Any] | None:
        """Receive the next validated wire frame, or None on clean EOF/close."""

    @abstractmethod
    async def close(self) -> None:
        """Close the transport cleanly and release resources."""
