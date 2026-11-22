"""Give to Feura: start a task from something the user shared.

A share is an item (file, link, selected text, email) kept exactly as it was
received, plus where it came from. It is context for one task. It carries no
permission: nothing here can send, publish or contact anyone.

Lifecycle: ``pending`` (captured, waiting for the user to press Send or
Cancel) -> ``submitted`` (one task was created from it) or ``discarded``.
Submitting twice returns the first task.
"""

from __future__ import annotations

import email as email_lib
import email.policy
import hashlib
import html
import json
import re
import time
from pathlib import Path

from .db import Store, new_id

MARKER = re.compile(r"\[\[share:([a-z0-9_]+)\|([^\]\n]+)\]\]")
KINDS = {"file": "File", "image": "Image", "link": "Link", "text": "Selected text", "email": "Full email",
         "email_excerpt": "Selected text from an email", "email_link": "Link to an email"}
PENDING_HOURS = 24
MAX_UNCLAIMED = 8
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
_QUOTE_START = re.compile(r"^(On .{5,120} wrote:|-{2,}\s*(Original|Forwarded) [Mm]essage\s*-{2,}|Begin forwarded message:|"
                          r"From: .+\n(Sent|Date): .+)", re.M)


def safe_name(raw: str, fallback: str = "shared item") -> str:
    name = Path(str(raw or "").replace("\\", "/")).name
    return re.sub(r'[\x00-\x1f<>:"/\\|?*\[\]]', "_", name).strip(" .")[:120] or fallback


def _split_quoted(body: str) -> tuple[str, str]:
    """Separate what the sender wrote from quoted or forwarded text."""
    lines = body.replace("\r\n", "\n").split("\n")
    match = _QUOTE_START.search(body.replace("\r\n", "\n"))
    cut = len(lines)
    if match:
        cut = body.replace("\r\n", "\n")[:match.start()].count("\n")
    for index, line in enumerate(lines):
        if line.startswith(">"):
            cut = min(cut, index)
            break
    return "\n".join(lines[:cut]).strip(), "\n".join(lines[cut:]).strip()


def parse_email(raw: bytes) -> dict:
    """Read a .eml file. Returns headers, the sender's own text, quoted or
    forwarded text kept apart, and the names of attachments."""
    message = email_lib.message_from_bytes(raw, policy=email.policy.default)
    body_part = message.get_body(preferencelist=("plain", "html"))
    body = ""
    if body_part is not None:
        try:
            body = body_part.get_content()
        except (LookupError, ValueError):
            body = body_part.get_payload(decode=True).decode("utf-8", "replace")
        if body_part.get_content_type() == "text/html":
            body = html.unescape(re.sub(r"<[^>]+>", "", re.sub(r"(?i)<br\s*/?>|</p>", "\n", body)))
    own, quoted = _split_quoted(body)
    attachments = [{"name": safe_name(part.get_filename() or "attachment"), "type": part.get_content_type(),
                    "size": len(part.get_payload(decode=True) or b"")} for part in message.iter_attachments()]
    return {"subject": str(message.get("subject", "")), "from": str(message.get("from", "")), "to": str(message.get("to", "")),
            "date": str(message.get("date", "")), "message_id": str(message.get("message-id", "")),
            "body": own, "quoted": quoted, "attachments": attachments}


def render_email(mail: dict) -> str:
    """Plain-text form the model reads. Quoted text stays clearly separate."""
    lines = ["Shared email (full message)", f"From: {mail['from']}", f"To: {mail['to']}", f"Date: {mail['date']}",
             f"Subject: {mail['subject']}", "", "--- What the sender wrote ---", mail["body"] or "(empty)"]
    if mail["quoted"]:
        lines += ["", "--- Quoted or forwarded earlier messages (not written in this email) ---", mail["quoted"]]
    if mail["attachments"]:
        lines += ["", "--- Attachments named in the email (their contents were not shared) ---"]
        lines += [f"- {a['name']} ({a['type']}, {a['size']} bytes)" for a in mail["attachments"]]
    return "\n".join(lines)


def _store_text(folder: Path, name: str, text: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:10]
    target = folder / f"{Path(name).stem[:80]}-{digest}.txt"
    if not target.exists():
        target.write_text(text, encoding="utf-8")
    return target


def resolve(share: dict, workspace: Path) -> Path | None:
    """Where a share's content is. Stored relative to the workspace once it belongs to a user."""
    if not share["path"]:
        return None
    path = Path(share["path"])
    return path if path.is_absolute() else workspace / path


def _relative(path: Path | None, workspace: Path | None) -> str:
    if path is None:
        return ""
    if workspace is not None:
        try:
            return path.resolve().relative_to(workspace.resolve()).as_posix()
        except ValueError:
            pass
    return str(path)


def capture(store: Store, folder: Path, *, workspace: Path | None = None, kind: str = "", title: str = "", text: str = "", url: str = "",
            filename: str = "", data: bytes | None = None, meta: dict | None = None, claim: str = "") -> dict:
    """Keep one shared item. ``folder`` is where its content is stored
    (inside the workspace once the user is known, outside it before that)."""
    meta = dict(meta or {})
    url = url.strip()
    if url and not re.match(r"^https?://[^\s]+$", url):
        url = ""
    path: Path | None = None
    if data is not None:
        name = safe_name(filename, "shared file")
        suffix = Path(name).suffix.lower()
        folder.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256(data).hexdigest()[:10]
        original = folder / f"{Path(name).stem[:80]}-{digest}{suffix}"
        if not original.exists():
            original.write_bytes(data)
        meta["original"] = original.name
        meta["size"] = len(data)
        if suffix == ".eml":
            mail = parse_email(data)
            meta["email"] = {k: mail[k] for k in ("subject", "from", "to", "date", "attachments")}
            meta["has_quoted"] = bool(mail["quoted"])
            path, kind, title = _store_text(folder, name, render_email(mail)), "email", title or name
        elif suffix in IMAGE_TYPES:
            path, kind, title = original, "image", title or name
        else:
            path, kind, title = original, "file", title or name
    elif text.strip():
        if kind not in ("email_excerpt", "text"):
            kind = "text"
        label = title or ("Selected text from an email" if kind == "email_excerpt" else "Selected text")
        header = f"Shared {KINDS[kind].lower()}" + (f"\nSource: {url}" if url else "") + (
            f"\nEmail subject: {meta.get('subject')}" if meta.get("subject") else "") + "\n\n"
        path, title = _store_text(folder, label, header + text.strip()), label
        meta["chars"] = len(text.strip())
    elif url:
        kind = "email_link" if kind == "email_link" else "link"
        title = title or url
    else:
        raise ValueError("nothing was shared")
    share_id = new_id("sh_")
    store.insert("shares", id=share_id, kind=kind, title=title[:200], source_url=url, path=_relative(path, workspace),
                 meta=json.dumps(meta), claim=claim, created_at=time.time())
    return get(store, share_id)  # type: ignore[return-value]


def get(store: Store, share_id: str) -> dict | None:
    row = store.get("shares", share_id)
    if row:
        row["meta"] = json.loads(row["meta"] or "{}")
        row["kind_label"] = KINDS.get(row["kind"], row["kind"])
    return row


def preview(store: Store, share: dict, workspace: Path, limit: int = 20000) -> dict:
    """Exactly what was shared, for the user to look at before sending."""
    out = {k: share[k] for k in ("id", "kind", "kind_label", "title", "source_url", "status", "conversation_id", "created_at")}
    out["meta"] = {k: v for k, v in share["meta"].items() if k in ("email", "has_quoted", "size", "chars", "subject")}
    out["text"], out["missing"] = "", False
    out["open_original"] = share["source_url"] if share["source_url"].startswith(("http://", "https://")) else ""
    path = resolve(share, workspace)
    if share["kind"] in ("link", "email_link"):
        out["text"] = share["source_url"]
    elif path is None or not path.is_file():
        out["missing"] = True
    elif share["kind"] == "image":
        out["image"] = True
    else:
        raw = path.read_bytes()[:limit * 4]
        out["text"] = "(This file is not text; Feura can only read text, Markdown, code, PDF and Word files.)" \
            if b"\x00" in raw[:8192] else raw.decode("utf-8", "replace")[:limit]
    return out


def adopt(store: Store, share: dict, workspace: Path) -> dict:
    """Move a share captured before sign-in into the workspace of the user who claimed it."""
    path = resolve(share, workspace)
    folder = workspace / "attachments" / "shared"
    if path is not None and path.is_file() and workspace.resolve() not in path.resolve().parents:
        folder.mkdir(parents=True, exist_ok=True)
        for source in {path, path.with_name(share["meta"].get("original", path.name))}:
            if source.is_file():
                source.replace(folder / source.name)
        store.update("shares", share["id"], path=_relative(folder / path.name, workspace), claim="")
    elif share["claim"]:
        store.update("shares", share["id"], claim="")
    return get(store, share["id"])  # type: ignore[return-value]


def discard(store: Store, share: dict, workspace: Path) -> None:
    """Cancel: forget the item and remove what was stored for it."""
    if share["status"] != "pending":
        return
    path = resolve(share, workspace)
    if path is not None:
        others = store.one("SELECT COUNT(*) AS n FROM shares WHERE path=? AND id<>? AND status<>'discarded'", (share["path"], share["id"]))
        if not others or not others["n"]:
            for target in {path, path.with_name(share["meta"].get("original", path.name))}:
                target.unlink(missing_ok=True)
    store.update("shares", share["id"], status="discarded", path="")


def sweep(store: Store, workspace: Path) -> int:
    """Drop pending shares nobody sent or claimed within a day."""
    cutoff = time.time() - PENDING_HOURS * 3600
    stale = store.query("SELECT id FROM shares WHERE status='pending' AND created_at<?", (cutoff,))
    for row in stale:
        discard(store, get(store, row["id"]), workspace)  # type: ignore[arg-type]
    return len(stale)


def unclaimed_count(store: Store) -> int:
    return store.one("SELECT COUNT(*) AS n FROM shares WHERE status='pending' AND claim<>''")["n"]  # type: ignore[index]


def marker(share: dict) -> str:
    return f"[[share:{share['id']}|{share['title'].replace(']', ')').replace('|', '/')}]]"


def default_instruction(share: dict) -> str:
    return f"Handle {marker(share)}."


def describe_for_model(store: Store, share_id: str, name: str) -> str:
    share = get(store, share_id)
    if share is None or share["status"] == "discarded":
        return f'the shared item "{name}" (no longer available)'
    where = ""
    if share["path"]:
        where = " (not available to this worker)" if Path(share["path"]).is_absolute() else f' (workspace path: "{share["path"]}")'
    origin = f"; original at {share['source_url']}" if share["source_url"] and share["kind"] not in ("link", "email_link") else ""
    if share["kind"] in ("link", "email_link"):
        what = "the shared link to an email message" if share["kind"] == "email_link" else "the shared link"
        return f"{what} {share['source_url']}"
    if share["kind"] == "image":
        return f'the shared image "{name}"{where} (you cannot see images; say so if the request depends on its contents)'
    label = {"email": "the shared email", "email_excerpt": "the selected text shared from an email",
             "text": "the shared selected text", "file": "the shared file"}[share["kind"]]
    return f'{label} "{name}"{where}{origin}'


def expand(store: Store, text: str) -> str:
    return MARKER.sub(lambda m: describe_for_model(store, m.group(1), m.group(2)), text)


def paths_in(store: Store, text: str) -> list[str]:
    """Workspace paths of the shared items a message refers to (for copying to another worker)."""
    out = []
    for match in MARKER.finditer(text or ""):
        share = get(store, match.group(1))
        if share and share["path"] and not Path(share["path"]).is_absolute():
            out.append(share["path"])
            original = share["meta"].get("original")
            if original:
                out.append((Path(share["path"]).parent / original).as_posix())
    return out
