"""Markdown task lists ("- [ ] item") inside a stored reply.

The UI renders them as checkboxes. Ticking one edits the stored reply itself,
so the state survives a reload and the model sees the up-to-date list on the
next request.
"""

from __future__ import annotations

import re

TASK_LINE = re.compile(r"^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s+)", re.M)


def count_tasks(text: str) -> tuple[int, int]:
    """Return (done, total) for the task items in *text*."""
    marks = [m.group(2) for m in TASK_LINE.finditer(text or "")]
    return sum(1 for mark in marks if mark != " "), len(marks)


def toggle_task(text: str, index: int, checked: bool) -> str:
    """Set the *index*-th task item (0-based) to checked/unchecked."""
    matches = list(TASK_LINE.finditer(text or ""))
    if index < 0 or index >= len(matches):
        raise IndexError(index)
    match = matches[index]
    return text[: match.start(2)] + ("x" if checked else " ") + text[match.end(2):]
