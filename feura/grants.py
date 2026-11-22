"""Task-scoped permission to act without asking each time.

Assisted execution is the default: anything beyond routine work stops and asks.
A grant is the user's explicit, edited and saved statement of what one task
(or one Helper inside it) may do unprompted. It is checked in application code
immediately before every side effect, on every attempt and for every Helper,
and nothing but the user's own "Allow and start" creates or widens one.
"""

from __future__ import annotations

import fnmatch
import json
import time
from pathlib import PurePosixPath

from .db import Store, new_id

DEFAULT_SCOPE: dict = {
    "files": {"write": True, "delete": False, "paths": ["."]},
    "commands": [],                      # exact commands or patterns such as "pytest*"
    "web": {"fetch": True},
    "email": {"send": False, "account": "", "recipients": []},
    "checklists": [],                    # artifact ids a Helper may update
    "limits": {"minutes": 30, "actions": 25},
    "location": "device",                # device | cloud | fallback
    "stop": "Stop when the request is done or when anything outside this permission is needed.",
}
NEVER_COVERED_COMMAND_RISKS = {"destructive", "system", "publish", "install"}


def normalise(scope: dict | None) -> dict:
    """Fill in defaults and coerce types so a stored scope is always complete."""
    scope = scope or {}
    out = json.loads(json.dumps(DEFAULT_SCOPE))
    files = scope.get("files") or {}
    out["files"] = {"write": bool(files.get("write", True)), "delete": bool(files.get("delete", False)),
                    "paths": [str(p).strip() or "." for p in files.get("paths", ["."])][:20] or ["."]}
    out["commands"] = [str(c).strip() for c in scope.get("commands", []) if str(c).strip()][:30]
    out["web"] = {"fetch": bool((scope.get("web") or {}).get("fetch", True))}
    email = scope.get("email") or {}
    out["email"] = {"send": bool(email.get("send", False)), "account": str(email.get("account", "")),
                    "recipients": sorted({str(r).strip().lower() for r in email.get("recipients", []) if str(r).strip()})[:50]}
    out["checklists"] = [str(a) for a in scope.get("checklists", [])][:20]
    limits = scope.get("limits") or {}
    out["limits"] = {"minutes": max(1, min(int(limits.get("minutes", 30)), 60 * 24 * 365)),
                     "actions": max(1, min(int(limits.get("actions", 25)), 10000))}
    out["location"] = scope.get("location") if scope.get("location") in ("device", "cloud", "fallback") else "device"
    out["stop"] = str(scope.get("stop") or DEFAULT_SCOPE["stop"])[:400]
    return out


def clip(child: dict, parent: dict) -> dict:
    """A Helper's scope can never exceed the task grant it lives inside."""
    child, parent = normalise(child), normalise(parent)
    out = normalise(child)
    out["files"]["write"] = child["files"]["write"] and parent["files"]["write"]
    out["files"]["delete"] = child["files"]["delete"] and parent["files"]["delete"]
    out["files"]["paths"] = [p for p in child["files"]["paths"] if _path_allowed(p, parent["files"]["paths"])]
    if not out["files"]["paths"]:
        # Nothing the Helper asked for lies inside the task's permission. An empty
        # list would be read as "the whole workspace", so file changes are off instead.
        out["files"]["write"] = out["files"]["delete"] = False
    out["commands"] = [c for c in child["commands"] if any(fnmatch.fnmatchcase(c, pat) for pat in parent["commands"])]
    out["web"]["fetch"] = child["web"]["fetch"] and parent["web"]["fetch"]
    out["email"]["send"] = child["email"]["send"] and parent["email"]["send"]
    out["email"]["recipients"] = [r for r in child["email"]["recipients"] if r in parent["email"]["recipients"]]
    out["limits"] = {k: min(child["limits"][k], parent["limits"][k]) for k in ("minutes", "actions")}
    return out


def create(store: Store, conversation_id: str, summary: str, scope: dict, *, helper_id: str | None = None,
           parent_id: str | None = None) -> dict:
    scope = normalise(scope)
    now = time.time()
    grant_id = new_id("g_")
    store.insert("grants", id=grant_id, conversation_id=conversation_id, helper_id=helper_id, parent_id=parent_id,
                 summary=summary[:500], scope=json.dumps(scope), used=json.dumps({"actions": 0}), created_at=now,
                 expires_at=now + scope["limits"]["minutes"] * 60)
    return get(store, grant_id)  # type: ignore[return-value]


def get(store: Store, grant_id: str | None) -> dict | None:
    if not grant_id:
        return None
    row = store.get("grants", grant_id)
    if row:
        row["scope"] = json.loads(row["scope"])
        row["used"] = json.loads(row["used"] or "{}")
    return row


def usable(store: Store, grant: dict | None) -> tuple[bool, str]:
    """Is this grant, and every grant it depends on, still in force?"""
    seen = 0
    while grant is not None and seen < 5:
        if grant["status"] == "revoked":
            return False, "the permission was revoked"
        if grant["status"] == "paused":
            return False, "the permission is paused"
        if grant["expires_at"] and time.time() > grant["expires_at"]:
            return False, "the permission expired"
        if grant["used"].get("actions", 0) >= grant["scope"]["limits"]["actions"]:
            return False, "the permission's action limit was reached"
        if not grant["parent_id"]:
            return True, ""
        grant = get(store, grant["parent_id"])
        if grant is None:
            return False, "the task's permission no longer exists"
        seen += 1
    return False, "there is no permission"


def _path_allowed(path: str, prefixes: list[str]) -> bool:
    clean = PurePosixPath(str(path).replace("\\", "/"))
    if clean.is_absolute() or ".." in clean.parts:
        return False
    for prefix in prefixes:
        base = PurePosixPath(prefix.replace("\\", "/"))
        if str(base) in (".", "") or clean == base or base in clean.parents:
            return True
    return False


def covers(scope: dict, tool: str, args: dict, risk: str) -> tuple[bool, str]:
    """Does *scope* allow this exact action? Returns (covered, what is missing)."""
    if tool in ("write_file", "edit_file", "move_path"):
        targets = [args.get("path")] if tool != "move_path" else [args.get("source"), args.get("destination")]
        if risk in ("sensitive", "outside_workspace"):
            return False, "a file outside what this permission covers"
        if not scope["files"]["write"]:
            return False, "changing files"
        if not all(_path_allowed(str(t or ""), scope["files"]["paths"]) for t in targets):
            return False, f"the path {targets[-1]}"
        return True, ""
    if tool == "delete_path":
        if scope["files"]["delete"] and _path_allowed(str(args.get("path", "")), scope["files"]["paths"]) \
                and risk not in ("sensitive", "outside_workspace"):
            return True, ""
        return False, f"deleting {args.get('path')}"
    if tool == "run_command":
        command = " ".join(str(args.get("command", "")).split())
        for pattern in scope["commands"]:
            exact = command == " ".join(pattern.split())
            if exact or (fnmatch.fnmatchcase(command, pattern) and risk not in NEVER_COVERED_COMMAND_RISKS):
                return True, ""
        return False, f"the command {command[:80]}"
    if tool == "web_fetch":
        return (True, "") if scope["web"]["fetch"] else (False, "fetching web pages")
    if tool == "send_email":
        email = scope["email"]
        if not email["send"]:
            return False, "sending email"
        if email["account"] and args.get("account") and args["account"] != email["account"]:
            return False, f"the account {args['account']}"
        new = sorted({str(r).strip().lower() for r in args.get("to", [])} - set(email["recipients"]))
        if new:
            return False, f"a new recipient: {', '.join(new)}"
        return True, ""
    if tool == "update_checklist":
        if args.get("artifact") in scope["checklists"]:
            return True, ""
        return False, "updating that checklist"
    return False, f"using {tool}"


def extend(store: Store, grant: dict, tool: str, args: dict) -> None:
    """Add exactly the item the user just allowed (a recipient, a command, a path)."""
    scope = grant["scope"]
    if tool == "run_command":
        scope["commands"].append(" ".join(str(args.get("command", "")).split()))
    elif tool == "send_email":
        scope["email"]["send"] = True
        scope["email"]["recipients"] = sorted(set(scope["email"]["recipients"]) | {str(r).strip().lower() for r in args.get("to", [])})
    elif tool == "delete_path":
        scope["files"]["delete"] = True
        if not _path_allowed(str(args.get("path", "")), scope["files"]["paths"]):
            scope["files"]["paths"].append(str(args.get("path")))
    elif tool in ("write_file", "edit_file", "move_path"):
        scope["files"]["write"] = True
        scope["files"]["paths"].append(str(args.get("path") or args.get("destination") or "."))
    elif tool == "web_fetch":
        scope["web"]["fetch"] = True
    elif tool == "update_checklist" and args.get("artifact"):
        scope["checklists"].append(args["artifact"])
    store.update("grants", grant["id"], scope=json.dumps(normalise(scope)))


def count_action(store: Store, grant: dict) -> None:
    used = dict(grant["used"])
    used["actions"] = used.get("actions", 0) + 1
    grant["used"] = used
    store.update("grants", grant["id"], used=json.dumps(used))


def set_status(store: Store, grant_id: str, status: str) -> None:
    fields: dict = {"status": status}
    if status == "revoked":
        fields["revoked_at"] = time.time()
    store.update("grants", grant_id, **fields)


def describe(scope: dict) -> list[str]:
    """The scope as short plain sentences, for the permission sheet and Settings."""
    lines = []
    files = scope["files"]
    if files["write"]:
        where = "the workspace" if files["paths"] == ["."] else ", ".join(files["paths"])
        lines.append(f"Create and edit files in {where}" + (" and delete them" if files["delete"] else ""))
    if scope["commands"]:
        lines.append("Run: " + ", ".join(scope["commands"]))
    if scope["web"]["fetch"]:
        lines.append("Read web pages")
    if scope["email"]["send"]:
        lines.append("Send email to " + (", ".join(scope["email"]["recipients"]) or "nobody yet"))
    if scope["checklists"]:
        lines.append(f"Update {len(scope['checklists'])} checklist(s)")
    limits = scope["limits"]
    lines.append(f"At most {limits['actions']} actions, for {limits['minutes']} minutes")
    return lines
