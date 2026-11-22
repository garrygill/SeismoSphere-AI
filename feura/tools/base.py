"""Tool plumbing: typed arguments, JSON-schema generation, results."""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from pydantic import BaseModel, ConfigDict, ValidationError

from ..permissions import Decision, PermissionEngine


class ToolArgs(BaseModel):
    """Base for tool arguments: unknown fields are rejected, not ignored."""

    model_config = ConfigDict(extra="forbid")


class ToolError(Exception):
    """An expected tool failure, reported to the model as an error result."""


@dataclass
class ToolResult:
    ok: bool
    content: str                 # text returned to the model
    summary: str = ""            # one line for the UI and the action log
    status: str = ""             # ok | error | timeout (defaults from ``ok``)
    untrusted: bool = False      # content originates outside the harness
    origin: str = ""             # where untrusted content came from
    data: dict | None = None     # structured extras for the UI

    def __post_init__(self) -> None:
        if not self.status:
            self.status = "ok" if self.ok else "error"


@dataclass
class ToolContext:
    config: Any
    store: Any
    workspace: Path
    home: Path
    engine: PermissionEngine
    sandbox: Any
    checkpoints: Any
    redactor: Any
    knowledge: Any
    embed: Callable | None
    conversation_id: str
    run_id: str
    call_id: str = ""
    cancel: threading.Event = field(default_factory=threading.Event)
    # True only after the *user* approved this specific call (or it matched a
    # grant the user created). Set by the harness, never by tool arguments.
    approved: bool = False
    emit: Callable[[dict], None] = lambda event: None


def clean_schema(model: type[BaseModel]) -> dict:
    """Pydantic JSON schema, flattened into the plain form models expect."""
    schema = model.model_json_schema()
    defs = schema.pop("$defs", {})

    def walk(node: Any, in_properties: bool = False) -> Any:
        if isinstance(node, dict):
            if "$ref" in node:
                return walk(dict(defs[node["$ref"].split("/")[-1]]))
            out = {}
            for key, value in node.items():
                if key == "title" and not in_properties:
                    continue
                out[key] = walk(value, in_properties=(key == "properties" and not in_properties))
            return out
        if isinstance(node, list):
            return [walk(v) for v in node]
        return node

    result = walk(schema)
    result.pop("description", None)
    result.setdefault("type", "object")
    result.setdefault("properties", {})
    result["additionalProperties"] = False
    return result


def parse_args(tool: "Tool", raw: Any) -> tuple[ToolArgs | None, str]:
    """Validate model-supplied arguments. Returns (args, error message)."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw) if raw.strip() else {}
        except ValueError as exc:
            return None, f"arguments were not valid JSON ({exc})"
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        return None, "arguments must be a JSON object"
    try:
        return tool.Args.model_validate(raw), ""
    except ValidationError as exc:
        problems = []
        for err in exc.errors()[:6]:
            where = ".".join(str(p) for p in err["loc"]) or "(arguments)"
            problems.append(f"{where}: {err['msg']}")
        return None, "invalid arguments: " + "; ".join(problems)


class Tool:
    name = ""
    description = ""
    Args: type[ToolArgs] = ToolArgs
    timeout: int | None = None

    def spec(self) -> dict:
        return {"name": self.name, "description": self.description, "parameters": clean_schema(self.Args)}

    def check(self, args: Any, ctx: ToolContext) -> Decision:
        """Permission decision for this call. Default: fail closed (ask)."""
        return Decision.ask(f"use the tool '{self.name}'", "execute")

    async def run(self, args: Any, ctx: ToolContext) -> ToolResult:
        raise NotImplementedError

    def display_args(self, args: ToolArgs) -> dict:
        return args.model_dump()


def require(decision: Decision, ctx: ToolContext) -> None:
    """Re-check inside the tool: defence in depth behind the harness gate."""
    if decision.action == "deny":
        raise ToolError(f"blocked by policy: {decision.reason}")
    if decision.action == "ask" and not ctx.approved:
        raise ToolError(f"not approved: {decision.reason}")
