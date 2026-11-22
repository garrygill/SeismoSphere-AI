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

Instead of a list, the script can be ``{"rules": [{"when": "text", "steps": [...]}]}``.
The first rule whose ``when`` occurs in the latest user message is used (an
empty ``when`` matches everything), and its steps are played in order within
that request. Rule steps additionally understand:
  delay_before  seconds of silence before the reply starts (a slow model)
  times         with ``error``: fail this many times, then move on (for retry)
  "{attachment}" inside tool-call arguments: the path of the attached file
  "{checklist}"  inside tool-call arguments: the id of the checklist shown in the request
  "{in_days:N}"  anywhere in a step: the date N days from today (YYYY-MM-DD)
"""

from __future__ import annotations

import asyncio
import json
import re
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
        self.rules: list | None = None
        if isinstance(steps, dict):
            self.rules = list(steps.get("rules", []))
            steps = []
        self._failures: dict[tuple[int, int], int] = {}
        self.script: list = list(steps or [])
        self.loop_script = bool((cfg.options or {}).get("loop"))
        self.requests: list[dict] = []   # every request the harness made, for assertions
        self._index = 0

    @property
    def is_local(self) -> bool:
        return True

    async def stream_chat(self, *, system, messages, tools, max_tokens, epoch=0) -> AsyncIterator[StreamEvent]:
        self.requests.append({"system": system, "messages": list(messages), "tools": tools, "max_tokens": max_tokens, "epoch": epoch})
        if self.rules is not None:
            step = self._rule_step(system, messages)
            if step.get("delay_before"):
                await asyncio.sleep(float(step["delay_before"]))
        elif self._index >= len(self.script) and self.loop_script and self.script:
            self._index = 0
        if self.rules is not None:
            pass
        elif self._index < len(self.script):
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

    def _rule_step(self, system: str, messages) -> dict:
        from ..context import NOTICE_PREFIX, SUMMARIZER_SYSTEM
        if system == SUMMARIZER_SYSTEM:
            return {"text": "Goal: (scripted summary). Done: earlier steps. State: continuing."}
        last = max((i for i, m in enumerate(messages) if m.role == "user" and not m.content.startswith(NOTICE_PREFIX)),
                   default=-1)
        request = messages[last].content if last >= 0 else ""
        position = sum(1 for m in messages[last + 1:] if m.role == "assistant")
        for rule_index, rule in enumerate(self.rules or []):
            if str(rule.get("when", "")).lower() not in request.lower():
                continue
            pending = []
            for step_index, step in enumerate(rule.get("steps", [])):
                key = (rule_index, step_index)
                if step.get("error") and "times" in step and self._failures.get(key, 0) >= int(step["times"]):
                    continue                                   # this failure has been used up
                pending.append((key, step))
            if position >= len(pending):
                return {"text": "(scripted provider: no more steps for this request)"}
            key, step = pending[position]
            if step.get("error"):
                self._failures[key] = self._failures.get(key, 0) + 1
            found = re.search(r'workspace path: "([^"]+)"', request)
            if found and step.get("tool_calls"):
                step = json.loads(json.dumps(step).replace("{attachment}", found.group(1).replace('"', '\\"')))
            if "{in_days:" in json.dumps(step):               # "{in_days:5}": the date five days from today
                import datetime
                step = json.loads(re.sub(r"\{in_days:(\d+)\}", lambda m: (datetime.date.today() + datetime.timedelta(
                    days=int(m.group(1)))).isoformat(), json.dumps(step)))
            listed = re.search(r'\(checklist "[^"]*", id ([a-z0-9_]+)\)', request)
            if listed and step.get("tool_calls"):          # "{checklist}": the checklist the request shows
                step = json.loads(json.dumps(step).replace("{checklist}", listed.group(1)))
            return step
        return {"text": "(scripted provider: no rule matches this request)"}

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
