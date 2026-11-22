"""Tool registry."""

from __future__ import annotations

from ..config import Config
from .base import Tool, ToolContext, ToolError, ToolResult, parse_args
from .extras import Remember, SearchKnowledge, UpdateTasks
from .files import FILE_TOOLS
from .results import RESULT_TOOLS
from .terminal import RunCommand
from .web import WebFetch, WebSearch


def build_tools(config: Config) -> dict[str, Tool]:
    """Instantiate the tools enabled by the configuration (stable order)."""
    classes = [*FILE_TOOLS, RunCommand]
    if config.web.enabled:
        classes += [WebSearch, WebFetch]
    classes += [SearchKnowledge, Remember, UpdateTasks, *RESULT_TOOLS]
    return {cls.name: cls() for cls in classes}


__all__ = ["Tool", "ToolContext", "ToolError", "ToolResult", "build_tools", "parse_args"]
