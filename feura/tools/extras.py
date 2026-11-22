"""Knowledge search, project memory and task tracking tools."""

from __future__ import annotations

import json
from typing import Literal

from pydantic import Field

from ..permissions import Decision
from .base import Tool, ToolArgs, ToolError, ToolResult


class SearchKnowledgeArgs(ToolArgs):
    query: str = Field(description="What to look for in the user's imported documents.")
    top_k: int = Field(5, ge=1, le=12, description="Number of passages to return.")


class SearchKnowledge(Tool):
    name = "search_knowledge"
    description = ("Search the documents and code the user imported (PDF, Word, text, Markdown, repositories). "
                   "Returns passages with a source reference. Cite the source reference when you use a passage.")
    Args = SearchKnowledgeArgs
    timeout = 60

    def check(self, args, ctx):
        return Decision.allow("read from the user's imported documents", "read")

    async def run(self, args, ctx):
        if ctx.knowledge is None:
            raise ToolError("the document index is not available")
        hits, mode = await ctx.knowledge.search(args.query, args.top_k, ctx.embed)
        if not hits:
            return ToolResult(True, f"No passages matched '{args.query}' in the imported documents ({mode} search).",
                              summary="0 passages")
        blocks = []
        for hit in hits:
            blocks.append(f"[source: {hit['citation']}]\n{hit['text']}")
        refs = ", ".join(sorted({h["citation"] for h in hits}))
        text = (f"{len(hits)} passages ({mode} search). Cite as [source: <file>, <location>].\n\n"
                + "\n\n---\n\n".join(blocks))
        return ToolResult(True, text, summary=f"{len(hits)} passages: {refs}"[:300], untrusted=True,
                          origin="imported documents", data={"hits": [{k: h[k] for k in ("citation", "path", "score")} for h in hits],
                                                             "mode": mode})


class RememberArgs(ToolArgs):
    note: str = Field(min_length=3, max_length=600, description="A durable fact or preference about this project or user.")


class Remember(Tool):
    name = "remember"
    description = ("Save a short note to project memory so it is available in future conversations "
                   "(conventions, preferences, decisions). The user can review and delete notes.")
    Args = RememberArgs

    def check(self, args, ctx):
        return Decision.allow("save a note to local project memory", "write")

    async def run(self, args, ctx):
        note = " ".join(args.note.split())
        ctx.store.add_memory(str(ctx.engine.workspace), note, "assistant", ctx.conversation_id)
        return ToolResult(True, f"saved to project memory: {note}", summary="saved a memory note")


class TaskItem(ToolArgs):
    text: str = Field(min_length=1, max_length=300, description="Short description of the step.")
    status: Literal["pending", "in_progress", "done"] = Field("pending", description="pending, in_progress or done.")


class UpdateTasksArgs(ToolArgs):
    tasks: list[TaskItem] = Field(description="The complete task list, replacing the previous one.", max_length=30)


class UpdateTasks(Tool):
    name = "update_tasks"
    description = ("Plan and track multi-step work: send the full task list with a status for each step. "
                   "Call it when you start a task with several steps and again whenever a step changes status.")
    Args = UpdateTasksArgs

    def check(self, args, ctx):
        return Decision.allow("update the visible task list", "read")

    async def run(self, args, ctx):
        items = [item.model_dump() for item in args.tasks]
        ctx.store.update_conversation(ctx.conversation_id, tasks=json.dumps(items))
        ctx.emit({"type": "tasks", "items": items})
        marks = {"pending": "[ ]", "in_progress": "[~]", "done": "[x]"}
        text = "\n".join(f"{marks[i['status']]} {i['text']}" for i in items) or "(no tasks)"
        done = sum(1 for i in items if i["status"] == "done")
        return ToolResult(True, f"task list updated:\n{text}", summary=f"{done}/{len(items)} tasks done")
