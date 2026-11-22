"""Provider-neutral message and stream types shared by the harness."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

Role = Literal["user", "assistant", "tool"]


@dataclass
class ToolCall:
    """One structured tool request emitted by the model."""

    id: str
    name: str
    # Arguments as the model produced them. A dict when the provider parsed
    # JSON for us, otherwise the raw string (validated later by the harness).
    arguments: Any

    def to_dict(self) -> dict:
        return {"id": self.id, "name": self.name, "arguments": self.arguments}

    @staticmethod
    def from_dict(d: dict) -> "ToolCall":
        return ToolCall(id=d["id"], name=d["name"], arguments=d.get("arguments"))


@dataclass
class Message:
    """A single conversation message as stored and replayed to the model."""

    role: Role
    content: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str | None = None   # for role == "tool"
    tool_name: str | None = None      # for role == "tool"
    is_error: bool = False            # for role == "tool"
    thinking: str | None = None       # model reasoning, shown in the UI only
    # Provider-specific payload that must be replayed verbatim (for example
    # Anthropic content blocks with signed thinking). Opaque to the harness.
    raw: dict | None = None
    epoch: int = 0                    # compaction epoch the message was created in
    run_id: str | None = None
    id: int | None = None


@dataclass
class StreamEvent:
    """Incremental output from a provider.

    type is one of:
      text      - visible answer text delta (``text``)
      thinking  - reasoning delta (``text``)
      tool_call - one complete tool call (``call``)
      usage     - token accounting (``input_tokens`` / ``output_tokens``)
      done      - end of the response (``stop_reason`` and optional ``raw``)
    """

    type: Literal["text", "thinking", "tool_call", "usage", "done"]
    text: str = ""
    call: ToolCall | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    stop_reason: str = ""
    raw: dict | None = None
    detail: str = ""
