"""Scripted provider for tests and offline demos.

It replays a fixed list of steps so harness behaviour (approvals, limits,
cancellation, error recovery) can be tested deterministically. It is never part
of the default configuration and it does not pretend to be a model.

A step is a dict with any of:
  text        visible answer text
  thinking    reasoning text
  tool_calls  list of {"name", "arguments", "id"?}
  delay       seconds to sleep between streamed chunks
  error       raise ProviderError(message) instead of answering
  retryable   mark that error as transient
A step may also be a callable ``(messages) -> dict`` to react to tool results.
"""

from __future__ import annotations

import asyncio
import json
import zlib
from pathlib import Path
from typing import AsyncIterator

from ..types import StreamEvent, ToolCall
from .base import Provider, ProviderError
from .textcalls import new_call_id


class MockProvider(Provider):
    kind = "mock"

    def __init__(self, name, cfg, api_key=None, script=None) -> None:
        super().__init__(name, cfg, api_key)
        self.model = cfg.model or "scripted"
        steps = script
        if steps is None and (cfg.options or {}).get("script"):
            steps = json.loads(Path(cfg.options["script"]).read_text(encoding="utf-8"))
        self.script: list = list(steps or [])
        self.loop_script = bool((cfg.options or {}).get("loop"))
        self.requests: list[dict] = []   # every request the harness made, for assertions
        self._index = 0

    @property
    def is_local(self) -> bool:
        return True

    async def stream_chat(self, *, system, messages, tools, max_tokens, epoch=0) -> AsyncIterator[StreamEvent]:
        self.requests.append({"system": system, "messages": list(messages), "tools": tools, "max_tokens": max_tokens, "epoch": epoch})
        if self._index >= len(self.script) and self.loop_script and self.script:
            self._index = 0
        if self._index < len(self.script):
            step = self.script[self._index]
            self._index += 1
        else:
            step = {"text": "(scripted provider: no more steps)"}
        if callable(step):
            step = step(messages)
        if step.get("error"):
            raise ProviderError(step["error"], retryable=bool(step.get("retryable")))
        delay = float(step.get("delay", 0))
        if step.get("thinking"):
            yield StreamEvent("thinking", text=step["thinking"])
        text = step.get("text", "")
        chunk = max(1, int(step.get("chunk", 12)))
        for i in range(0, len(text), chunk):
            if delay:
                await asyncio.sleep(delay)
            yield StreamEvent("text", text=text[i:i + chunk])
        calls = step.get("tool_calls") or []
        for tc in calls:
            yield StreamEvent("tool_call", call=ToolCall(id=tc.get("id") or new_call_id(), name=tc["name"], arguments=tc.get("arguments", {})))
        yield StreamEvent("usage", input_tokens=step.get("input_tokens"), output_tokens=step.get("output_tokens"))
        yield StreamEvent("done", stop_reason=step.get("stop_reason") or ("tool_calls" if calls else "stop"))

    async def embed(self, texts, model):
        # Deterministic bag-of-characters vectors: enough to exercise the
        # vector path in tests without a model.
        out = []
        for text in texts:
            vec = [0.0] * 32
            for token in text.lower().split():
                vec[zlib.crc32(token.encode()) % 32] += 1.0
            out.append(vec)
        return out

    async def health(self) -> dict:
        return {"ok": True, "detail": "scripted test provider (not a model)"}
