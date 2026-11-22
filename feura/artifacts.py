"""Results that outlive a single reply: checklists and documents.

A result is an *artifact* with numbered versions. A follow-up revises it by
adding a version, never by overwriting, so the original request and every
earlier version stay available. A change to an existing document arrives as a
*proposal*: the user sees Original and Suggested and decides.

Inside a stored reply an artifact is referenced as ``[[artifact:ID]]``. The UI
renders the live artifact there; the model is shown its current content.
"""

from __future__ import annotations

import difflib
import json
import re
import time

from .checklist import TASK_LINE
from .db import Store, new_id

MARKER = re.compile(r"\[\[artifact:([a-z0-9_]+)(?:#(\d+))?\]\]")
_HEADING = re.compile(r"^#{1,4}\s+(.+?)\s*$")
_TASK = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$")


# ---- storage ---------------------------------------------------------------------

def _touch(store: Store, conversation_id: str) -> None:
    """The model-visible history changed (it embeds the artifact): new prompt epoch."""
    conv = store.get_conversation(conversation_id)
    if conv:
        store.update_conversation(conversation_id, epoch=conv["epoch"] + 1)


def create(store: Store, conversation_id: str, kind: str, title: str, content, author: str = "feura") -> dict:
    artifact_id = new_id("a_")
    now = time.time()
    store.insert("artifacts", id=artifact_id, conversation_id=conversation_id, kind=kind, title=title[:200] or kind.title(),
                 version=1, created_at=now, updated_at=now)
    store.insert("artifact_versions", artifact_id=artifact_id, version=1, content=_dump(kind, content), author=author,
                 created_at=now)
    return get(store, artifact_id)  # type: ignore[return-value]


def _dump(kind: str, content) -> str:
    return json.dumps(content) if kind == "checklist" else str(content)


def _load(kind: str, text: str):
    return json.loads(text) if kind == "checklist" else text


def get(store: Store, artifact_id: str) -> dict | None:
    row = store.get("artifacts", artifact_id)
    if row is None:
        return None
    versions = store.query("SELECT version, author, note, status, created_at, content FROM artifact_versions "
                           "WHERE artifact_id=? ORDER BY version", (artifact_id,))
    current = next((v for v in versions if v["version"] == row["version"]), None)
    row["content"] = _load(row["kind"], current["content"]) if current else ([] if row["kind"] == "checklist" else "")
    proposal = next((v for v in reversed(versions) if v["status"] == "proposed"), None)
    row["proposal"] = None
    if proposal and row["kind"] == "document":
        row["proposal"] = {"version": proposal["version"], "note": proposal["note"], "content": proposal["content"],
                           "diff": diff_words(row["content"], proposal["content"])}
    row["versions"] = [{k: v[k] for k in ("version", "author", "note", "status", "created_at")} for v in versions]
    return row


def version_content(store: Store, artifact_id: str, version: int):
    art = store.get("artifacts", artifact_id)
    row = store.one("SELECT content FROM artifact_versions WHERE artifact_id=? AND version=?", (artifact_id, version))
    return _load(art["kind"], row["content"]) if art and row else None


def find(store: Store, conversation_id: str, kind: str, title: str = "") -> dict | None:
    """The task's artifact of this kind (by title when given, else the latest)."""
    rows = store.query("SELECT id, title FROM artifacts WHERE conversation_id=? AND kind=? ORDER BY updated_at DESC",
                       (conversation_id, kind))
    wanted = " ".join(title.lower().split())
    for row in rows:
        if not wanted or " ".join(row["title"].lower().split()) == wanted:
            return get(store, row["id"])
    return None


def _next_version(store: Store, artifact_id: str) -> int:
    row = store.one("SELECT MAX(version) AS v FROM artifact_versions WHERE artifact_id=?", (artifact_id,))
    return (row["v"] or 0) + 1


def save_version(store: Store, artifact_id: str, content, author: str, note: str = "") -> int:
    """Add a new current version (earlier versions are kept)."""
    art = store.get("artifacts", artifact_id)
    version = _next_version(store, artifact_id)
    now = time.time()
    store.insert("artifact_versions", artifact_id=artifact_id, version=version, content=_dump(art["kind"], content),
                 author=author, note=note[:300], created_at=now)
    store.update("artifacts", artifact_id, version=version, updated_at=now)
    _touch(store, art["conversation_id"])
    return version


def propose(store: Store, artifact_id: str, content: str, author: str, note: str = "") -> int:
    """Suggest a change to a document. Nothing changes until the user applies it."""
    store.execute("UPDATE artifact_versions SET status='declined' WHERE artifact_id=? AND status='proposed'", (artifact_id,))
    version = _next_version(store, artifact_id)
    store.insert("artifact_versions", artifact_id=artifact_id, version=version, content=str(content), author=author,
                 note=note[:300], status="proposed", created_at=time.time())
    return version


def decide(store: Store, artifact_id: str, apply: bool) -> dict | None:
    """Apply edit / Keep original for the open proposal."""
    art = store.get("artifacts", artifact_id)
    row = store.one("SELECT version FROM artifact_versions WHERE artifact_id=? AND status='proposed' ORDER BY version DESC",
                    (artifact_id,))
    if art is None or row is None:
        return None
    if apply:
        store.execute("UPDATE artifact_versions SET status='applied' WHERE artifact_id=? AND version=?", (artifact_id, row["version"]))
        store.update("artifacts", artifact_id, version=row["version"], updated_at=time.time())
        _touch(store, art["conversation_id"])
    else:
        store.execute("UPDATE artifact_versions SET status='declined' WHERE artifact_id=? AND version=?", (artifact_id, row["version"]))
    return get(store, artifact_id)


def restore(store: Store, artifact_id: str, version: int, author: str = "user") -> dict | None:
    content = version_content(store, artifact_id, version)
    if content is None:
        return None
    save_version(store, artifact_id, content, author, note=f"restored version {version}")
    return get(store, artifact_id)


def diff_words(before: str, after: str) -> list[dict]:
    """Word-level difference as [{"op": "same" | "add" | "del", "text": ...}]."""
    a = re.findall(r"\s+|[^\s]+", before or "")
    b = re.findall(r"\s+|[^\s]+", after or "")
    out: list[dict] = []

    def push(op: str, words: list[str]) -> None:
        text = "".join(words)
        if not text:
            return
        if out and out[-1]["op"] == op:
            out[-1]["text"] += text
        else:
            out.append({"op": op, "text": text})

    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            push("same", a[i1:i2])
        else:
            push("del", a[i1:i2])
            push("add", b[j1:j2])
    return out


# ---- checklists ----------------------------------------------------------------------

def new_item(items: list[dict], text: str, **extra) -> dict:
    taken = {item["id"] for item in items}
    number = len(items) + 1
    while f"i{number}" in taken:
        number += 1
    item = {"id": f"i{number}", "text": " ".join(text.split()), "done": False, "owner": "", "due": "", "source": None,
            "by": "feura", "updated_at": time.time(), "user_edited_at": None}
    item.update(extra)
    return item


def from_markdown(text: str) -> tuple[str, list[dict], str] | None:
    """Find the first task list in a reply.

    Returns (title, items, remaining text with the list replaced by a
    placeholder ``{artifact}``), or None when there is no task list.
    """
    lines = text.split("\n")
    first = next((i for i, line in enumerate(lines) if _TASK.match(line)), None)
    if first is None:
        return None
    last = first
    while last + 1 < len(lines) and (_TASK.match(lines[last + 1]) or (
            not lines[last + 1].strip() and last + 2 < len(lines) and _TASK.match(lines[last + 2]))):
        last += 1
    start = first
    title = ""
    probe = first - 1
    while probe >= 0 and not lines[probe].strip():
        probe -= 1
    if probe >= 0 and _HEADING.match(lines[probe]):
        title = _HEADING.match(lines[probe]).group(1)  # type: ignore[union-attr]
        start = probe
    items: list[dict] = []
    for line in lines[first:last + 1]:
        match = _TASK.match(line)
        if match:
            items.append(new_item(items, match.group(2), done=match.group(1) != " "))
    remaining = "\n".join(lines[:start] + ["{artifact}"] + lines[last + 1:]).strip()
    return title or "Checklist", items, remaining


def to_markdown(artifact: dict) -> str:
    """How the model sees an artifact inside the conversation."""
    if artifact["kind"] != "checklist":
        return f'(document "{artifact["title"]}", id {artifact["id"]}, version {artifact["version"]})\n{artifact["content"]}'
    lines = [f'(checklist "{artifact["title"]}", id {artifact["id"]})']
    for item in artifact["content"]:
        extra = "".join(f" ({label}: {item[key]})" for key, label in (("owner", "owner"), ("due", "due")) if item.get(key))
        lines.append(f"- [{'x' if item['done'] else ' '}] {item['text']}{extra}  <!-- {item['id']} -->")
    return "\n".join(lines)


def expand(store: Store, text: str, superseded: set[str] | None = None) -> str:
    """Replace artifact markers with the artifact's current content. Ids in
    ``superseded`` (shown in full later in the conversation) get one line instead."""
    def swap(match: re.Match) -> str:
        artifact = get(store, match.group(1))
        if artifact is None:
            return "(this result was deleted)"
        if superseded and artifact["id"] in superseded:
            return f'(an earlier version of the {artifact["kind"]} "{artifact["title"]}", id {artifact["id"]}; its current version appears later)'
        return to_markdown(artifact)
    return MARKER.sub(swap, text)


def update_item(store: Store, artifact_id: str, item_id: str, *, by_user: bool, **changes) -> dict | None:
    """Change one item in place (a tick or an edit). User edits are stamped so
    a Helper never silently overwrites something newer the user typed."""
    art = get(store, artifact_id)
    if art is None or art["kind"] != "checklist":
        return None
    changed = None
    for item in art["content"]:
        if item["id"] == item_id:
            for key in ("text", "done", "owner", "due", "source"):
                if key in changes and changes[key] is not None:
                    item[key] = changes[key]
            item["updated_at"] = time.time()
            if by_user and any(k in changes for k in ("text", "owner", "due")):
                item["user_edited_at"] = time.time()
            changed = item
            break
    if changed is None:
        return None
    store.execute("UPDATE artifact_versions SET content=? WHERE artifact_id=? AND version=?",
                  (json.dumps(art["content"]), artifact_id, art["version"]))
    store.update("artifacts", artifact_id, updated_at=time.time())
    _touch(store, art["conversation_id"])
    return changed


def add_item(store: Store, artifact_id: str, text: str, *, author: str = "user", **extra) -> dict | None:
    art = get(store, artifact_id)
    if art is None or art["kind"] != "checklist" or not text.strip():
        return None
    item = new_item(art["content"], text, by=author, **extra)
    art["content"].append(item)
    store.execute("UPDATE artifact_versions SET content=? WHERE artifact_id=? AND version=?",
                  (json.dumps(art["content"]), artifact_id, art["version"]))
    store.update("artifacts", artifact_id, updated_at=time.time())
    _touch(store, art["conversation_id"])
    return item


def remove_item(store: Store, artifact_id: str, item_id: str) -> bool:
    art = get(store, artifact_id)
    if art is None or art["kind"] != "checklist":
        return False
    kept = [item for item in art["content"] if item["id"] != item_id]
    if len(kept) == len(art["content"]):
        return False
    store.execute("UPDATE artifact_versions SET content=? WHERE artifact_id=? AND version=?",
                  (json.dumps(kept), artifact_id, art["version"]))
    _touch(store, art["conversation_id"])
    return True


def promote_reply(store: Store, conversation_id: str, text: str) -> str:
    """Turn a task list in a reply into a checklist artifact.

    A list with the same title as an existing checklist in this task becomes
    its next version (ticks on unchanged items are kept). Returns the reply
    with the list replaced by the artifact marker.
    """
    if not TASK_LINE.search(text or ""):
        return text
    found = from_markdown(text)
    if found is None:
        return text
    title, items, remaining = found
    existing = find(store, conversation_id, "checklist", title)
    if existing:
        old = {" ".join(i["text"].lower().split()): i for i in existing["content"]}
        for item in items:
            match = old.get(" ".join(item["text"].lower().split()))
            if match:
                item.update({k: match[k] for k in ("done", "owner", "due", "source", "user_edited_at") if match.get(k)})
        version = save_version(store, existing["id"], items, "feura", note="revised")
        artifact_id = existing["id"]
    else:
        created = create(store, conversation_id, "checklist", title, items)
        artifact_id, version = created["id"], created["version"]
    # The marker names the version this reply produced, so the conversation keeps showing each one.
    return remaining.replace("{artifact}", f"[[artifact:{artifact_id}#{version}]]")
