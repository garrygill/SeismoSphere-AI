"""Recover tool calls and reasoning that a model wrote into plain text.

Local models sometimes emit ``<tool_call>{json}</tool_call>`` or
``<think>...</think>`` in their text channel when the serving runtime does not
parse them. The splitter separates those while streaming, so the UI never
shows raw protocol text and the harness still gets a structured call. Anything
recovered this way goes through the same validation and permission checks as a
native tool call.
"""

from __future__ import annotations

import json
import re
import uuid

from ..types import ToolCall

_TAGS = {"<think>": "thinking", "<tool_call>": "call"}
_CLOSE = {"thinking": "</think>", "call": "</tool_call>"}
_MAX_TAG = max(len(t) for t in list(_TAGS) + list(_CLOSE.values()))


def new_call_id() -> str:
    return "call_" + uuid.uuid4().hex[:12]


def _parse_call(raw: str) -> ToolCall | None:
    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", raw).strip()
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    if isinstance(data.get("function"), dict):  # {"function": {"name":..,"arguments":..}}
        data = data["function"]
    name = data.get("name")
    if not isinstance(name, str) or not name:
        return None
    args = data.get("arguments", data.get("parameters", {}))
    return ToolCall(id=new_call_id(), name=name, arguments=args)


class StreamSplitter:
    """Incrementally split streamed text into visible text, thinking and calls."""

    def __init__(self) -> None:
        self._buf = ""
        self._mode = "text"
        self._call_buf = ""
        self.calls: list[ToolCall] = []
        self.unparsed_calls: list[str] = []

    def feed(self, delta: str) -> list[tuple[str, str]]:
        """Return ``[(kind, text)]`` with kind in {"text", "thinking"}."""
        self._buf += delta
        out: list[tuple[str, str]] = []
        while True:
            if self._mode == "text":
                positions = [(self._buf.find(tag), tag) for tag in _TAGS]
                positions = [(p, t) for p, t in positions if p != -1]
                if positions:
                    pos, tag = min(positions)
                    if pos:
                        out.append(("text", self._buf[:pos]))
                    self._buf = self._buf[pos + len(tag):]
                    self._mode = _TAGS[tag]
                    continue
                keep = self._partial_tail(self._buf, list(_TAGS))
                emit = self._buf[: len(self._buf) - keep]
                if emit:
                    out.append(("text", emit))
                self._buf = self._buf[len(self._buf) - keep:] if keep else ""
                return out
            close = _CLOSE[self._mode]
            pos = self._buf.find(close)
            if pos != -1:
                body = self._buf[:pos]
                self._buf = self._buf[pos + len(close):]
                self._consume(body, out, final=True)
                self._mode = "text"
                continue
            keep = self._partial_tail(self._buf, [close])
            body = self._buf[: len(self._buf) - keep]
            self._buf = self._buf[len(self._buf) - keep:] if keep else ""
            self._consume(body, out, final=False)
            return out

    def _consume(self, body: str, out: list[tuple[str, str]], *, final: bool) -> None:
        if self._mode == "thinking":
            if body:
                out.append(("thinking", body))
            return
        self._call_buf += body
        if final:
            self._finish_call()

    def _finish_call(self) -> None:
        raw, self._call_buf = self._call_buf, ""
        if not raw.strip():
            return
        call = _parse_call(raw)
        if call:
            self.calls.append(call)
        else:
            self.unparsed_calls.append(raw.strip())

    @staticmethod
    def _partial_tail(buf: str, tags: list[str]) -> int:
        """Length of a buffer suffix that could be the start of one of *tags*."""
        for size in range(min(len(buf), _MAX_TAG - 1), 0, -1):
            tail = buf[-size:]
            if any(tag.startswith(tail) for tag in tags):
                return size
        return 0

    def finish(self) -> list[tuple[str, str]]:
        """Flush at end of stream; an unterminated block is closed implicitly."""
        out: list[tuple[str, str]] = []
        rest, self._buf = self._buf, ""
        if self._mode == "text":
            if rest:
                out.append(("text", rest))
        elif self._mode == "thinking":
            if rest:
                out.append(("thinking", rest))
        else:
            self._call_buf += rest
            self._finish_call()
        self._mode = "text"
        return out


def bare_json_call(text: str, tool_names: set[str]) -> ToolCall | None:
    """A whole reply that is just ``{"name": <known tool>, "arguments": {...}}``."""
    stripped = text.strip()
    if not stripped or stripped[0] not in "{`":
        return None
    call = _parse_call(stripped)
    if call and call.name in tool_names:
        return call
    return None
