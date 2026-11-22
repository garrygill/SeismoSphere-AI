"""Provider interface: every model backend looks the same to the harness."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import AsyncIterator
from urllib.parse import urlparse

from ..config import ProviderConfig
from ..types import Message, StreamEvent

try:  # httpx2 is the maintained successor; plain httpx has the same surface we use.
    import httpx2 as httpx
except ImportError:  # pragma: no cover - depends on what is installed
    import httpx  # type: ignore[no-redef]

__all__ = ["Provider", "ProviderError", "httpx", "is_local_url"]


class ProviderError(Exception):
    """A model backend failed. ``retryable`` marks transient failures."""

    def __init__(self, message: str, *, retryable: bool = False, status: int | None = None) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.status = status


def is_local_url(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return host in {"localhost", "127.0.0.1", "::1", "host.docker.internal"} or host.endswith(".local")


class Provider(ABC):
    kind = "base"

    def __init__(self, name: str, cfg: ProviderConfig, api_key: str | None = None) -> None:
        self.name = name
        self.cfg = cfg
        self.model = cfg.model
        self._api_key = api_key

    @property
    def is_local(self) -> bool:
        return is_local_url(self.cfg.base_url) if self.cfg.base_url else False

    @abstractmethod
    def stream_chat(
        self,
        *,
        system: str,
        messages: list[Message],
        tools: list[dict],
        max_tokens: int,
        epoch: int = 0,
    ) -> AsyncIterator[StreamEvent]:
        """Stream one model response.

        ``tools`` entries are ``{"name", "description", "parameters"}`` with a
        JSON-schema ``parameters`` object. Implementations yield text/thinking
        deltas, complete tool calls, usage, and finally one ``done`` event.
        ``epoch`` is the conversation's compaction epoch: provider payloads
        recorded in an older epoch must not be replayed verbatim.
        """

    async def embed(self, texts: list[str], model: str) -> list[list[float]]:
        raise ProviderError(f"provider '{self.name}' does not offer embeddings")

    async def health(self) -> dict:
        """Return ``{"ok": bool, "detail": str, ...}`` without raising."""
        return {"ok": True, "detail": "no health check"}

    async def aclose(self) -> None:
        return None
