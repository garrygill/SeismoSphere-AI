"""HTTP routes for tasks as durable jobs: decisions, permissions, results,
Helpers, schedules, capture ("Give to Feura"), Proactive Mode and settings.

Every route here goes through the same guard as the rest of the API (session
cookie, Host and Origin checks, custom header for anything that changes
state). The one exception is ``POST /share``, the Web Share Target: it can
arrive before sign-in, so it only ever stores a pending item bound to a
cookie and never starts work.
"""

from __future__ import annotations

import asyncio
import email
import email.policy
import hmac
import json
import mimetypes
import secrets
import time
from pathlib import Path
from urllib.parse import parse_qs

from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from starlette.routing import Route

from . import artifacts, grants as grant_rules, helpers, integrations, jobs, proactive, schedules, shares
from .agent import Harness, HarnessError
from .approvals import digest_of
from .context import display_text

SHARE_COOKIE = "feura_share"
SHARE_SAVED_PAGE = """<!doctype html><meta charset="utf-8"><title>feura</title>
<body style="font-family:system-ui;max-width:34rem;margin:15vh auto;line-height:1.5;padding:0 1rem">
<h1 style="font-size:1.3rem">Saved for Feura</h1>
<p>What you shared is kept on this computer. Open feura from its launch link in this browser
(the link ending in <code>?k=…</code> printed in its terminal window) and it will be waiting for you.
Nothing has been done with it yet.</p></body>"""


def args_digest(payload: dict) -> str:
    """Fingerprint of exactly what an approval card shows. The answer must name it."""
    return digest_of(payload.get("tool"), payload.get("args"), payload.get("payload"))


def parse_form(content_type: str, raw: bytes) -> tuple[dict, list[tuple[str, bytes]]]:
    """Fields and files of a form post (multipart or urlencoded), using only the standard library."""
    if "multipart/form-data" not in content_type:
        return {k: v[0] for k, v in parse_qs(raw.decode("utf-8", "replace")).items()}, []
    message = email.message_from_bytes(b"MIME-Version: 1.0\r\nContent-Type: " + content_type.encode("latin-1") + b"\r\n\r\n" + raw,
                                       policy=email.policy.HTTP)
    fields: dict = {}
    files: list[tuple[str, bytes]] = []
    for part in message.iter_parts():
        name = part.get_param("name", header="content-disposition")
        payload = part.get_payload(decode=True) or b""
        if part.get_filename():
            files.append((part.get_filename(), payload))
        elif name:
            fields[str(name)] = payload.decode("utf-8", "replace")
    return fields, files


def last_result(store, cid: str) -> str:
    row = store.one("SELECT content FROM messages WHERE conversation_id=? AND role='assistant' AND content<>'' "
                    "ORDER BY id DESC LIMIT 1", (cid,))
    text = artifacts.MARKER.sub("", display_text(row["content"])) if row else ""
    return " ".join(text.split())[:220]


def permission_view(store, grant: dict | None) -> dict | None:
    if grant is None:
        return None
    in_force, why = grant_rules.usable(store, grant)
    return {"id": grant["id"], "status": grant["status"], "in_force": in_force, "why": why, "summary": grant["summary"],
            "scope": grant["scope"], "lines": grant_rules.describe(grant["scope"]), "used": grant["used"],
            "created_at": grant["created_at"], "expires_at": grant["expires_at"], "helper_id": grant["helper_id"],
            "conversation_id": grant["conversation_id"]}


def task_grant(store, cid: str) -> dict | None:
    row = store.one("SELECT id FROM grants WHERE conversation_id=? AND helper_id IS NULL ORDER BY created_at DESC LIMIT 1", (cid,))
    return grant_rules.get(store, row["id"]) if row else None


def task_state(harness: Harness, cid: str, conv: dict) -> dict:
    """Everything the task page needs beyond the messages: so reopening a
    task restores its results, Helpers, permission and execution state."""
    store = harness.store
    job = jobs.latest(store, cid)
    rows = store.query("SELECT id, state, reason, message_id, trigger, location, grant_id, attempts, created_at, finished_at "
                       "FROM jobs WHERE conversation_id=? ORDER BY created_at", (cid,))
    for row in rows:
        last = store.one("SELECT MAX(id) AS n FROM job_events WHERE job_id=?", (row["id"],))
        row["last_event"] = (last["n"] or 0) if last else 0
    found = [artifacts.get(store, r["id"]) for r in store.query(
        "SELECT id FROM artifacts WHERE conversation_id=? ORDER BY created_at", (cid,))]
    operations = []
    for op in store.query("SELECT * FROM operations WHERE conversation_id=? AND tool<>'update_checklist' ORDER BY created_at", (cid,)):
        operations.append({"id": op["id"], "call_id": op["call_id"], "tool": op["tool"], "summary": op["summary"],
                           "status": op["status"], "receipt": json.loads(op["receipt"] or "{}"), "at": op["updated_at"]})
    pending = harness.approvals.pending_for(cid)
    for item in pending:
        item["digest"] = args_digest(item)
    return {
        "job": ({**{k: job[k] for k in ("id", "state", "reason", "trigger", "location", "grant_id", "attempts")},
                 "wait": jobs.describe_wait(store, job, conv), "needs": json.loads(job["needs"]) if job["needs"] else None}
                if job else None),
        "jobs": rows,
        "artifacts": found,
        "helpers": helpers.list_for(harness, cid),
        "permission": permission_view(store, task_grant(store, cid)),
        "execution": {"mode": conv.get("execution") or "device", "cloud_consent": bool(conv.get("cloud_consent")),
                      "device_online": jobs.role_online(store, "device"), "cloud_online": jobs.role_online(store, "cloud")},
        "schedules": schedules.list_for(store, cid),
        "operations": operations,
        "pending_approvals": pending,
    }


def extra_routes(harness: Harness, api, body, error, token: str, hosts: set[str], cookie: str) -> list[Route]:
    store = harness.store

    def need(row, what: str = "not found"):
        if row is None:
            raise HarnessError(what, 404)
        return row

    def sse(generator) -> StreamingResponse:
        async def stream():
            async for event in generator:
                yield f"data: {json.dumps(event, default=str)}\n\n"
        return StreamingResponse(stream(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    def apply_execution(cid: str, data: dict) -> None:
        """Where a task may run. Cloud work needs the user's explicit yes."""
        mode = data.get("execution")
        if mode is None:
            return
        if mode not in ("device", "cloud", "fallback"):
            raise ValueError("execution must be device, cloud or fallback")
        consent = bool(data.get("cloud_consent"))
        if mode != "device" and not consent:
            raise HarnessError("running in the cloud needs your explicit permission", 400)
        store.update_conversation(cid, execution=mode, cloud_consent=1 if consent and mode != "device" else 0)

    # ---- tasks and jobs ------------------------------------------------------------

    async def create_task(request: Request) -> Response:
        """Create a task and start it in one step. Safe to repeat with the same key."""
        data = await body(request)
        key = str(data.get("idempotency_key") or "")[:80] or None
        if key:
            existing = store.one("SELECT id, conversation_id FROM jobs WHERE idempotency_key=?", (key,))
            if existing:
                return JSONResponse({"conversation_id": existing["conversation_id"], "job_id": existing["id"], "duplicate": True})
        conv = store.create_conversation(str(harness.workspace))
        try:
            apply_execution(conv["id"], data)
            out = harness.submit(conv["id"], str(data.get("text", "")), idempotency_key=key)
        except Exception:
            store.delete_conversation(conv["id"])
            raise
        return JSONResponse({"conversation_id": conv["id"], "job_id": out["job_id"], "run_id": out["run"].id if out["run"] else None,
                             "duplicate": False})

    async def post_message(request: Request) -> Response:
        data = await body(request)
        out = harness.submit(request.path_params["cid"], str(data.get("text", "")),
                             idempotency_key=str(data.get("idempotency_key") or "")[:80] or None)
        return JSONResponse({"job_id": out["job_id"], "run_id": out["run"].id if out["run"] else None, "duplicate": out["duplicate"]})

    async def retry_last(request: Request) -> Response:
        out = harness.submit(request.path_params["cid"], "", retry=True)
        return JSONResponse({"job_id": out["job_id"], "run_id": out["run"].id if out["run"] else None})

    async def job_events(request: Request) -> Response:
        job_id = request.path_params["jid"]
        need(jobs.get(store, job_id), "job not found")
        try:
            after = int(request.query_params.get("after", "0"))
        except ValueError:
            after = 0
        return sse(harness.job_events(job_id, after))

    async def job_control(request: Request) -> Response:
        job_id, what = request.path_params["jid"], request.path_params["what"]
        need(jobs.get(store, job_id), "job not found")
        done = {"stop": harness.stop_job, "pause": harness.pause_job, "resume": harness.resume_job}[what](job_id)
        job = jobs.get(store, job_id)
        return JSONResponse({"ok": bool(done), "state": job["state"] if job else None})

    async def set_execution(request: Request) -> Response:
        cid = request.path_params["cid"]
        conv = need(store.get_conversation(cid), "task not found")
        data = await body(request)
        apply_execution(cid, data)
        copied = harness.sync_to_cloud(cid)
        conv = store.get_conversation(cid) or conv
        # A job that was waiting for a worker may now be allowed to run elsewhere (or here).
        job = jobs.latest(store, cid)
        if job and job["state"] in ("queued", "running") and harness.runs_here(conv):
            harness.attempt(job["id"])
        return JSONResponse({"execution": conv["execution"], "cloud_consent": bool(conv["cloud_consent"]), "copied": copied})

    async def execution_preview(request: Request) -> Response:
        """What choosing cloud work for this task would upload."""
        from .context import ATTACHMENT
        cid = request.path_params["cid"]
        need(store.get_conversation(cid), "task not found")
        files = []
        for row in store.message_rows(cid):
            content = row["content"] or ""
            files += [m.group(2) for m in ATTACHMENT.finditer(content)] + [m.group(2) for m in shares.MARKER.finditer(content)]
        return JSONResponse({"files": sorted(set(files)), "session": ["this task's conversation, plan and results",
                                                                     "the permission you give this task"],
                             "not_included": ["other files on your PC", "the terminal on your PC", "your connected accounts' passwords"],
                             "cloud_online": jobs.role_online(store, "cloud")})

    # ---- decisions -----------------------------------------------------------------

    async def decide(request: Request) -> Response:
        data = await body(request)
        decision_id = request.path_params["did"]
        row = need(store.get("decisions", decision_id), "this question is no longer open")
        if row["status"] != "pending":
            return error("this question is no longer open", 404)
        stored = json.loads(row["payload"] or "{}")
        if row["kind"] in ("approval", "scope"):
            if data.get("decision") not in ("approve", "deny"):
                return error("decision must be 'approve' or 'deny'")
            # Approval covers the version that was on screen, nothing else.
            if data.get("seen") and not hmac.compare_digest(str(data["seen"]), args_digest(stored)):
                return error("what you approved is not what is waiting; reload and look again", 409)
            scope = data.get("scope") if data.get("scope") in ("conversation", "extend") else "once"
            answer = {"decision": data["decision"], "scope": scope}
        elif row["kind"] == "question":
            text = " ".join(str(data.get("text", "")).split())[:2000]
            if not text:
                return error("the answer is empty")
            answer = {"text": text}
        else:
            if data.get("choice") not in ("done", "retry", "skip"):
                return error("choice must be done, retry or skip")
            answer = {"choice": data["choice"]}
        if not harness.answer_decision(decision_id, answer):
            return error("this question is no longer open", 404)
        return JSONResponse({"ok": True})

    # ---- task permission (autonomous mode) --------------------------------------------

    async def permission_preview(request: Request) -> Response:
        data = await body(request)
        scope = grant_rules.normalise(data.get("scope"))
        account = integrations.email_account(store)
        return JSONResponse({"scope": scope, "lines": grant_rules.describe(scope),
                             "email_account": account["name"] if account else None,
                             "workspace": str(harness.workspace),
                             "cloud_online": jobs.role_online(store, "cloud")})

    async def allow_and_start(request: Request) -> Response:
        """"Allow and start": a permission for exactly this task, then the task."""
        cid = request.path_params["cid"]
        need(store.get_conversation(cid), "task not found")
        data = await body(request)
        if data.get("confirm") != "allow_and_start":
            return error("the permission was not confirmed")
        text = str(data.get("text", "")).strip()
        scope = grant_rules.normalise(data.get("scope"))
        retry = bool(data.get("retry")) and not text
        if not text and not retry:
            return error("there is no task to run")
        apply_execution(cid, {"execution": scope["location"], "cloud_consent": scope["location"] != "device"})
        previous = task_grant(store, cid)
        if previous and previous["status"] != "revoked":
            grant_rules.set_status(store, previous["id"], "revoked")
        summary = text or display_text(next((r["content"] for r in reversed(store.message_rows(cid))
                                            if r["role"] == "user" and r["kind"] != "notice"), ""))
        grant = grant_rules.create(store, cid, " ".join(display_text(summary).split())[:400], scope)
        try:
            out = harness.submit(cid, text, retry=retry, grant_id=grant["id"])
        except Exception:
            grant_rules.set_status(store, grant["id"], "revoked")
            raise
        if out["job_id"]:
            store.update("jobs", out["job_id"], grant_id=grant["id"])
        return JSONResponse({"job_id": out["job_id"], "run_id": out["run"].id if out["run"] else None,
                             "permission": permission_view(store, grant_rules.get(store, grant["id"]))})

    async def grant_control(request: Request) -> Response:
        grant = need(grant_rules.get(store, request.path_params["gid"]), "permission not found")
        what = request.path_params["what"]
        if what not in ("pause", "resume", "revoke"):
            return error("unknown action", 404)
        if what == "revoke":
            grant_rules.set_status(store, grant["id"], "revoked")
            # Work under this permission stops before its next action.
            for job in store.query("SELECT id FROM jobs WHERE grant_id=? AND state NOT IN ('completed','failed','cancelled')", (grant["id"],)):
                harness.pause_job(job["id"])
            if grant["helper_id"]:
                helpers.set_status(harness, grant["helper_id"], "ended")
        elif grant["status"] == "revoked":
            return error("this permission was revoked; give a new one to continue", 409)
        else:
            grant_rules.set_status(store, grant["id"], "paused" if what == "pause" else "active")
            if what == "resume":                          # the work this pause stopped goes on
                for job in store.query("SELECT id FROM jobs WHERE grant_id=? AND state='paused'", (grant["id"],)):
                    harness.resume_job(job["id"])
        return JSONResponse({"permission": permission_view(store, grant_rules.get(store, grant["id"]))})

    async def list_permissions(request: Request) -> Response:
        out = []
        for row in store.query("SELECT id FROM grants WHERE status<>'revoked' ORDER BY created_at DESC LIMIT 100"):
            view = permission_view(store, grant_rules.get(store, row["id"]))
            if view is None or (not view["in_force"] and view["status"] == "active"):
                continue                                 # expired or used up: no longer an active permission
            conv = store.get_conversation(view["conversation_id"]) or {}
            helper = store.get("helpers", view["helper_id"]) if view["helper_id"] else None
            view["task"] = (helper["name"] if helper else conv.get("title")) or "Task"
            view["task_id"] = helper["parent_id"] if helper else view["conversation_id"]
            out.append(view)
        return JSONResponse({"permissions": out})

    # ---- results (artifacts) -----------------------------------------------------------

    def artifact_or_404(request: Request) -> dict:
        return need(artifacts.get(store, request.path_params["aid"]), "result not found")

    async def get_artifact(request: Request) -> Response:
        artifact = artifact_or_404(request)
        wanted = request.query_params.get("version")
        if wanted:                                       # an earlier version, exactly as it was
            content = artifacts.version_content(store, artifact["id"], int(wanted))
            if content is None:
                return error("that version does not exist", 404)
            return JSONResponse({"id": artifact["id"], "kind": artifact["kind"], "title": artifact["title"],
                                 "version": int(wanted), "current": artifact["version"], "content": content})
        return JSONResponse(artifact)

    async def edit_item(request: Request) -> Response:
        artifact = artifact_or_404(request)
        data = await body(request)
        changes = {k: data[k] for k in ("done", "text", "owner", "due") if k in data}
        if "done" in changes:
            changes["done"] = bool(changes["done"])
        for key in ("text", "owner", "due"):
            if key in changes:
                changes[key] = " ".join(str(changes[key]).split())[:300]
        if changes.get("text") == "":
            return error("the item is empty")
        item = artifacts.update_item(store, artifact["id"], request.path_params["item"], by_user=True, **changes)
        if item is None:
            return error("checklist item not found", 404)
        return JSONResponse({"item": item, "artifact": artifacts.get(store, artifact["id"])})

    async def add_item(request: Request) -> Response:
        artifact = artifact_or_404(request)
        text = " ".join(str((await body(request)).get("text", "")).split())[:300]
        if not text or artifact["kind"] != "checklist":
            return error("the item is empty")
        item = artifacts.add_item(store, artifact["id"], text)
        return JSONResponse({"item": item, "artifact": artifacts.get(store, artifact["id"])})

    async def remove_item(request: Request) -> Response:
        artifact = artifact_or_404(request)
        if not artifacts.remove_item(store, artifact["id"], request.path_params["item"]):
            return error("checklist item not found", 404)
        return JSONResponse({"artifact": artifacts.get(store, artifact["id"])})

    async def decide_proposal(request: Request) -> Response:
        artifact = artifact_or_404(request)
        data = await body(request)
        proposal = artifact.get("proposal")
        if not proposal:
            return error("there is no suggested edit waiting", 404)
        if data.get("version") is not None and int(data["version"]) != proposal["version"]:
            return error("a newer suggestion replaced the one you were looking at", 409)
        return JSONResponse({"artifact": artifacts.decide(store, artifact["id"], bool(data.get("apply")))})

    async def save_content(request: Request) -> Response:
        artifact = artifact_or_404(request)
        content = str((await body(request)).get("content", ""))
        if artifact["kind"] != "document" or not content.strip():
            return error("the document is empty")
        artifacts.save_version(store, artifact["id"], content, "user", note="edited by you")
        return JSONResponse({"artifact": artifacts.get(store, artifact["id"])})

    async def restore_version(request: Request) -> Response:
        artifact = artifact_or_404(request)
        restored = artifacts.restore(store, artifact["id"], int((await body(request)).get("version", 0)))
        return JSONResponse({"artifact": restored}) if restored else error("that version does not exist", 404)

    async def download_artifact(request: Request) -> Response:
        artifact = artifact_or_404(request)
        if artifact["kind"] == "checklist":
            lines = [f"# {artifact['title']}", ""]
            for item in artifact["content"]:
                extra = "".join(f" ({label}: {item[key]})" for key, label in (("owner", "owner"), ("due", "due")) if item.get(key))
                lines.append(f"- [{'x' if item['done'] else ' '}] {item['text']}{extra}")
            text = "\n".join(lines) + "\n"
        else:
            text = artifact["content"]
        name = "".join(c if c.isalnum() or c in " -_" else "_" for c in artifact["title"]).strip()[:60] or "result"
        return Response(text, media_type="text/markdown; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{name}.md"', "Cache-Control": "no-store"})

    async def list_checklists(request: Request) -> Response:
        rows = store.query("SELECT a.id, a.title, a.conversation_id, c.title AS task FROM artifacts a JOIN conversations c "
                           "ON c.id=a.conversation_id WHERE a.kind='checklist' AND c.kind='task' ORDER BY a.updated_at DESC LIMIT 100")
        return JSONResponse({"checklists": rows})

    # ---- Helpers -----------------------------------------------------------------------

    def helper_view(helper: dict) -> dict:
        view = dict(helper)
        if helper["mode"] == "standing":
            view["watch"] = proactive.watch_state(harness, helper)
            view["terms"] = proactive.describe(harness, helper["agreement"])
        view["pending"] = [dict(p, digest=args_digest(p)) for p in harness.approvals.pending_for(helper["conversation_id"])]
        parent = store.get_conversation(helper["parent_id"]) or {}
        view["task"] = parent.get("title", "")
        return view

    def helper_or_404(request: Request) -> dict:
        return need(helpers.get(harness, request.path_params["hid"]), "Helper not found")

    async def list_helpers(request: Request) -> Response:
        return JSONResponse({"helpers": [helper_view(h) for h in helpers.list_for(harness)],
                             "all_paused": store.get_meta("helpers_paused") == "1"})

    async def create_helper(request: Request) -> Response:
        cid = request.path_params["cid"]
        need(store.get_conversation(cid), "task not found")
        data = await body(request)
        name = " ".join(str(data.get("name", "")).split())[:80]
        instruction = " ".join(str(data.get("instruction", "")).split())[:2000]
        if not name or not instruction:
            return error("a Helper needs a name and a job")
        helper = helpers.create(harness, cid, name, instruction)
        if data.get("run_now"):
            helpers.run(harness, helper["id"])
        return JSONResponse({"helper": helper_view(helpers.get(harness, helper["id"]))})

    async def get_helper(request: Request) -> Response:
        return JSONResponse({"helper": helper_view(helper_or_404(request))})

    async def update_helper(request: Request) -> Response:
        helper = helper_or_404(request)
        data = await body(request)
        fields = {}
        if "instruction" in data:
            fields["instruction"] = " ".join(str(data["instruction"]).split())[:2000]
            if not fields["instruction"]:
                return error("the instruction is empty")
        if "name" in data and str(data["name"]).strip():
            fields["name"] = " ".join(str(data["name"]).split())[:80]
        if fields:
            store.update("helpers", helper["id"], **fields)
            if "instruction" in fields and helper["mode"] == "standing":
                proactive.update_agreement(harness, helper["id"], {"goal": fields["instruction"]})
        if data.get("status") in ("active", "paused") and helper["status"] == "ended":
            return error("this Helper was ended; create a new one", 409)
        if data.get("status") in ("active", "paused", "ended"):
            if helper["mode"] == "standing" and data["status"] == "active" and helper["status"] == "draft":
                return error("use Activate Helper to turn this Helper on", 409)
            helpers.set_status(harness, helper["id"], data["status"])
        return JSONResponse({"helper": helper_view(helpers.get(harness, helper["id"]))})

    async def run_helper(request: Request) -> Response:
        helper = helper_or_404(request)
        out = helpers.run(harness, helper["id"])
        if out is None:
            return error("this Helper is paused or ended", 409)
        return JSONResponse({"job_id": out["job_id"]})

    async def pause_all(request: Request) -> Response:
        paused = bool((await body(request)).get("paused"))
        store.set_meta("helpers_paused", "1" if paused else "0")
        for helper in helpers.list_for(harness):
            job = jobs.latest(store, helper["conversation_id"])
            if paused and job and job["state"] not in jobs.TERMINAL:
                harness.pause_job(job["id"])
            elif not paused and job and job["state"] == "paused" and helper["status"] == "active":
                harness.resume_job(job["id"])              # what "pause all" interrupted goes on
        return JSONResponse({"all_paused": paused})

    # ---- Proactive Mode ------------------------------------------------------------------

    async def proactive_preview(request: Request) -> Response:
        agreement = proactive.normalise((await body(request)).get("agreement"))
        return JSONResponse({"agreement": agreement, "terms": proactive.describe(harness, agreement)})

    async def proactive_create(request: Request) -> Response:
        data = await body(request)
        helper = proactive.create_draft(harness, data.get("agreement") or {}, " ".join(str(data.get("name", "")).split())[:80])
        return JSONResponse({"helper": helper_view(helper)})

    async def proactive_update(request: Request) -> Response:
        helper = helper_or_404(request)
        updated = proactive.update_agreement(harness, helper["id"], (await body(request)).get("agreement") or {})
        return JSONResponse({"helper": helper_view(updated)})

    async def proactive_activate(request: Request) -> Response:
        helper = helper_or_404(request)
        if (await body(request)).get("confirm") != "activate_helper":
            return error("the Helper was not activated: confirmation missing")
        return JSONResponse({"helper": helper_view(proactive.activate(harness, helper["id"]))})

    async def proactive_try(request: Request) -> Response:
        helper = helper_or_404(request)
        return JSONResponse(proactive.try_item(harness, helper["id"], str((await body(request)).get("path", ""))))

    async def proactive_activity(request: Request) -> Response:
        helper = helper_or_404(request)
        events = store.query("SELECT id, status, outcome, payload, created_at, processed_at, job_id FROM events WHERE helper_id=? "
                             "AND status<>'baseline' ORDER BY created_at DESC LIMIT 40", (helper["id"],))
        for event in events:
            event["name"] = json.loads(event.pop("payload") or "{}").get("name", "")
        return JSONResponse({"changes": proactive.activity(harness, helper["id"]), "events": events})

    async def proactive_upload(request: Request) -> Response:
        """Add a file to the folder a Helper watches (a real file in the workspace)."""
        helper = helper_or_404(request)
        if helper["mode"] != "standing":
            return error("this Helper does not watch a folder")
        folder = proactive._folder(harness, helper["agreement"])
        folder.mkdir(parents=True, exist_ok=True)
        name = shares.safe_name(request.query_params.get("name", ""), "notes.txt")
        if Path(name).suffix.lower() not in proactive.WATCHED_TYPES:
            return error("add a text, Markdown, Word or PDF file", 415)
        data = await request.body()
        if not data or len(data) > harness.config.knowledge.max_file_mb * 1024 * 1024:
            return error("the file is empty or too large", 413)
        (folder / name).write_bytes(data)
        return JSONResponse({"name": name, "path": (folder / name).relative_to(harness.device_workspace.resolve()).as_posix()})

    async def undo_operation(request: Request) -> Response:
        return JSONResponse(proactive.undo(harness, request.path_params["oid"]))

    async def workspace_folders(request: Request) -> Response:
        root = harness.device_workspace
        found = []
        for path in sorted(root.rglob("*")):
            if len(found) >= 200:
                break
            relative = path.relative_to(root)
            if path.is_dir() and not any(part.startswith(".") for part in relative.parts) and len(relative.parts) <= 3:
                found.append(relative.as_posix())
        return JSONResponse({"workspace": str(root), "folders": found})

    async def folder_files(request: Request) -> Response:
        root = harness.device_workspace.resolve()
        folder = (root / request.query_params.get("folder", "")).resolve()
        if folder != root and root not in folder.parents:
            return error("that folder is outside the workspace", 403)
        files = [p.relative_to(root).as_posix() for p in sorted(folder.glob("*"))
                 if p.is_file() and p.suffix.lower() in proactive.WATCHED_TYPES][:100] if folder.is_dir() else []
        return JSONResponse({"files": files})

    # ---- schedules -----------------------------------------------------------------------

    async def schedule_preview(request: Request) -> Response:
        data = await body(request)
        rule = schedules.normalise(data.get("rule") or {})
        tz_name = str(data.get("timezone") or "UTC")
        known = schedules.zone(tz_name) is not schedules.timezone.utc or tz_name.upper() == "UTC"
        return JSONResponse({"rule": rule, "text": schedules.describe(rule), "timezone": tz_name if known else "UTC",
                             "timezone_known": known, "next_run_at": schedules.next_run(rule, tz_name, time.time())})

    async def create_schedule(request: Request) -> Response:
        cid = request.path_params["cid"]
        need(store.get_conversation(cid), "task not found")
        data = await body(request)
        instruction = " ".join(str(data.get("instruction", "")).split())[:1000]
        if not instruction:
            return error("say what should happen on this schedule")
        helper_id = data.get("helper_id") or None
        target = cid
        if helper_id:
            helper = need(helpers.get(harness, helper_id), "Helper not found")
            target = helper["conversation_id"]
        schedule = schedules.create(store, target, rule=data.get("rule") or {}, timezone_name=str(data.get("timezone") or "UTC"),
                                    instruction=instruction, helper_id=helper_id, notify=str(data.get("notify") or "in_app"),
                                    missed=str(data.get("missed") or "run_once"))
        return JSONResponse({"schedule": schedule})

    async def update_schedule(request: Request) -> Response:
        data = await body(request)
        changes = {k: data[k] for k in ("rule", "timezone", "instruction", "notify", "missed", "status") if k in data}
        schedule = schedules.update(store, request.path_params["sid"], **changes)
        return JSONResponse({"schedule": schedule}) if schedule else error("schedule not found", 404)

    async def delete_schedule(request: Request) -> Response:
        return JSONResponse({"ok": True}) if schedules.delete(store, request.path_params["sid"]) else error("schedule not found", 404)

    async def list_schedules(request: Request) -> Response:
        out = []
        for schedule in schedules.list_for(store):
            if schedule["instruction"] == proactive.SUMMARY_MARK:
                schedule["instruction"] = "Give me one summary"
            conv = store.get_conversation(schedule["conversation_id"]) or {}
            helper = store.get("helpers", schedule["helper_id"]) if schedule["helper_id"] else None
            schedule["task"] = helper["name"] if helper else conv.get("title", "")
            schedule["task_id"] = helper["parent_id"] if helper else schedule["conversation_id"]
            out.append(schedule)
        return JSONResponse({"schedules": out})

    # ---- connected accounts, devices, notifications, preferences ---------------------------------

    async def list_integrations(request: Request) -> Response:
        accounts = integrations.list_all(store)
        return JSONResponse({"accounts": accounts, "available": [
            {"kind": "email", "name": "Email (SMTP)", "connected": bool(accounts),
             "needs": "Your mail server's address, port, user name and an app password."}]})

    async def add_email(request: Request) -> Response:
        data = await body(request)
        address, host = str(data.get("address", "")).strip(), str(data.get("host", "")).strip()
        if "@" not in address or not host:
            return error("enter the email address and the mail server")
        account = integrations.add_email(store, address=address, host=host, port=int(data.get("port") or 587),
                                         security=str(data.get("security") or "starttls"),
                                         username=str(data.get("username") or address))
        integrations.save_secret(harness.home, account["config"]["secret"], str(data.get("password", "")))
        harness.redactor.add_secret(str(data.get("password", "")))
        ok, detail = await asyncio.to_thread(integrations.test_email, integrations.get(store, account["id"]))
        if not ok:
            integrations.remove(store, harness.home, account["id"])
            return error(f"could not sign in to {host}: {detail}. Nothing was saved.", 422)
        return JSONResponse({"account": integrations.get(store, account["id"]), "detail": detail})

    async def test_integration(request: Request) -> Response:
        account = need(integrations.get(store, request.path_params["iid"]), "account not found")
        ok, detail = await asyncio.to_thread(integrations.test_email, account)
        return JSONResponse({"ok": ok, "detail": detail})

    async def remove_integration(request: Request) -> Response:
        if not integrations.remove(store, harness.home, request.path_params["iid"]):
            return error("account not found", 404)
        return JSONResponse({"ok": True})

    async def devices(request: Request) -> Response:
        workers = jobs.workers(store)
        cloud = [w for w in workers if w["role"] == "cloud"]
        return JSONResponse({
            "workers": [{"id": w["id"], "role": w["role"], "name": w["name"], "online": w["online"], "last_seen": w["last_seen"],
                         "this": w["id"] == harness.worker_id} for w in workers],
            "cloud": {"online": any(w["online"] for w in cloud), "ever_connected": bool(cloud),
                      "note": "A cloud worker is a second feura process that shares this data folder and is started with "
                              "\"python -m feura worker --cloud\". No hosted cloud service is deployed with this build."},
        })

    async def notifications(request: Request) -> Response:
        rows = store.query("SELECT * FROM notifications ORDER BY id DESC LIMIT 50")
        return JSONResponse({"notifications": rows, "unread": sum(1 for r in rows if not r["read_at"])})

    async def read_notifications(request: Request) -> Response:
        store.execute("UPDATE notifications SET read_at=? WHERE read_at IS NULL", (time.time(),))
        return JSONResponse({"ok": True})

    async def get_preferences(request: Request) -> Response:
        return JSONResponse(json.loads(store.get_meta("preferences") or "{}"))

    async def set_preferences(request: Request) -> Response:
        data = await body(request)
        prefs = json.loads(store.get_meta("preferences") or "{}")
        for key in ("timezone", "notify", "appearance", "execution"):
            if key in data:
                prefs[key] = str(data[key])[:80]
        if "hidden_ideas" in data:
            prefs["hidden_ideas"] = [str(item)[:40] for item in list(data["hidden_ideas"])[:60]]
        if "theme" in data:
            if data["theme"] not in ("auto", "day", "evening", "night"):
                return error("theme must be auto, day, evening or night")
            prefs["theme"] = data["theme"]
        store.set_meta("preferences", json.dumps(prefs))
        return JSONResponse(prefs)

    # ---- history ---------------------------------------------------------------------------

    async def history(request: Request) -> Response:
        query = " ".join(request.query_params.get("q", "").split())[:100].lower()
        wanted = request.query_params.get("filter", "")
        groups = {"running": {"queued", "running"}, "waiting": set(jobs.WAITING), "completed": {"completed"}}
        items = []
        for conv in store.list_conversations():
            job = jobs.latest(store, conv["id"])
            state = job["state"] if job else "completed"
            # A Helper of this task that is waiting for the user makes the task one that needs them.
            helper_waits = store.one("SELECT COUNT(*) AS n FROM jobs j JOIN conversations c ON c.id=j.conversation_id "
                                     "WHERE c.parent_id=? AND c.kind='helper' AND j.state IN ('waiting_input','waiting_approval')",
                                     (conv["id"],))["n"]
            if wanted in groups and state not in groups[wanted] and not (wanted == "waiting" and helper_waits):
                continue
            if query and query not in conv["title"].lower() and not store.one(
                    "SELECT 1 AS x FROM messages WHERE conversation_id=? AND role IN ('user','assistant') AND kind='' "
                    "AND LOWER(content) LIKE ? LIMIT 1", (conv["id"], f"%{query}%")):
                continue
            full = store.get_conversation(conv["id"]) or conv
            waiting = jobs.describe_wait(store, job, full) if job and state in jobs.WAITING | {"queued"} else ""
            if job and state in ("waiting_approval", "waiting_input"):
                pending = harness.approvals.pending_for(conv["id"])
                waiting = ("Needs your answer: " if state == "waiting_input" else "Needs your approval: ") + (
                    pending[0].get("reason", "") if pending else "")
            if helper_waits and not waiting:
                waiting = "A Helper needs your answer"
                state = "waiting_input" if state == "completed" else state
            items.append({"id": conv["id"], "title": conv["title"], "state": state, "updated_at": conv["updated_at"],
                          "result": last_result(store, conv["id"]), "waiting": waiting,
                          "helpers": store.one("SELECT COUNT(*) AS n FROM helpers WHERE parent_id=? AND status IN ('active','paused')",
                                               (conv["id"],))["n"]})
        return JSONResponse({"tasks": items})

    # ---- Give to Feura -----------------------------------------------------------------------

    share_folder = harness.device_workspace / "attachments" / "shared"
    pending_folder = harness.home / "pending-shares"
    max_bytes = harness.config.knowledge.max_file_mb * 1024 * 1024

    def share_or_404(request: Request) -> dict:
        share = need(shares.get(store, request.path_params["sid"]), "shared item not found")
        if share["claim"]:
            raise HarnessError("shared item not found", 404)       # not yet bound to this user
        return share

    async def capture_share(request: Request) -> Response:
        data = await body(request)
        share = shares.capture(store, share_folder, workspace=harness.device_workspace, kind=str(data.get("kind", "")),
                               title=" ".join(str(data.get("title", "")).split())[:200], text=str(data.get("text", ""))[:400000],
                               url=str(data.get("url", "")), meta={k: str(v)[:300] for k, v in (data.get("meta") or {}).items()})
        return JSONResponse({"share": shares.preview(store, share, harness.device_workspace), "marker": shares.marker(share)})

    async def capture_file(request: Request) -> Response:
        data = await request.body()
        if not data:
            return error("the file is empty")
        if len(data) > max_bytes:
            return error(f"file is larger than {harness.config.knowledge.max_file_mb} MB", 413)
        share = shares.capture(store, share_folder, workspace=harness.device_workspace,
                               filename=request.query_params.get("name", ""), data=data)
        if share["kind"] == "file" and Path(share["path"]).suffix.lower() in (".pdf", ".docx"):
            readable = await asyncio.to_thread(proactive._readable, harness, share["path"])
            store.update("shares", share["id"], path=readable)
            share = shares.get(store, share["id"])
        return JSONResponse({"share": shares.preview(store, share, harness.device_workspace), "marker": shares.marker(share)})

    async def get_share(request: Request) -> Response:
        share = share_or_404(request)
        return JSONResponse({"share": shares.preview(store, share, harness.device_workspace), "marker": shares.marker(share),
                             "instruction": shares.default_instruction(share)})

    async def share_raw(request: Request) -> Response:
        share = share_or_404(request)
        path = shares.resolve(share, harness.device_workspace)
        if path is None or not path.is_file():
            return error("this item is no longer stored", 404)
        if share["kind"] != "image":
            return error("only images are served as files", 415)
        return Response(path.read_bytes(), media_type=mimetypes.guess_type(path.name)[0] or "application/octet-stream",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                                 "Content-Security-Policy": "default-src 'none'"})

    async def cancel_share(request: Request) -> Response:
        share = share_or_404(request)
        if share["status"] == "submitted":
            return error("this item already started a task", 409)
        shares.discard(store, share, harness.device_workspace)
        return JSONResponse({"ok": True})

    async def send_share(request: Request) -> Response:
        """Create exactly one task from a shared item, however often this is called."""
        share = share_or_404(request)
        if share["status"] == "submitted":
            job = jobs.latest(store, share["conversation_id"])
            return JSONResponse({"conversation_id": share["conversation_id"], "job_id": job["id"] if job else None, "duplicate": True})
        if share["status"] != "pending":
            return error("this shared item was cancelled", 410)
        data = await body(request)
        text = str(data.get("text", "")).strip() or shares.default_instruction(share)
        if f"[[share:{share['id']}|" not in text:
            text = f"{text} {shares.marker(share)}"
        conv = store.create_conversation(str(harness.workspace))
        try:
            apply_execution(conv["id"], data)
            if share["source_url"]:
                store.add_seen_urls(conv["id"], [share["source_url"]])
            out = harness.submit(conv["id"], text, trigger="share", idempotency_key=f"share:{share['id']}")
        except Exception:
            store.delete_conversation(conv["id"])      # the item stays pending: Send can be pressed again
            raise
        task_id = conv["id"]
        if out["duplicate"]:
            # An earlier Send already created the task but never got to record it
            # (the process stopped in between). Use that task; do not leave a second one.
            store.delete_conversation(conv["id"])
            task_id = jobs.get(store, out["job_id"])["conversation_id"]
        store.update("shares", share["id"], status="submitted", conversation_id=task_id)
        return JSONResponse({"conversation_id": task_id, "job_id": out["job_id"], "duplicate": bool(out["duplicate"])})

    async def pending_shares(request: Request) -> Response:
        """Items captured for this user that have not been sent or cancelled.
        Also claims items shared to this browser before it was signed in."""
        claim = request.cookies.get(SHARE_COOKIE, "")
        claimed = []
        if claim:
            for row in store.query("SELECT id FROM shares WHERE claim=? AND status='pending'", (claim,)):
                claimed.append(row["id"])
                shares.adopt(store, shares.get(store, row["id"]), harness.device_workspace)   # type: ignore[arg-type]
        rows = store.query("SELECT id FROM shares WHERE status='pending' AND claim='' AND created_at>? ORDER BY created_at DESC LIMIT 10",
                           (time.time() - shares.PENDING_HOURS * 3600,))
        response = JSONResponse({"shares": [shares.preview(store, shares.get(store, r["id"]), harness.device_workspace)  # type: ignore[arg-type]
                                            for r in rows], "claimed": claimed})
        if claim:
            response.delete_cookie(SHARE_COOKIE, path="/")
        return response

    async def share_target(request: Request) -> Response:
        """Web Share Target (an installed web app receiving a share from the
        operating system). Stores a pending item only; starts nothing."""
        if request.headers.get("host", "") not in hosts:
            return error("unexpected Host header", 403)
        if request.headers.get("sec-fetch-site", "none") not in ("same-origin", "none"):
            return error("cross-site requests are not accepted", 403)
        origin = request.headers.get("origin")
        if origin and origin not in {f"http://{h}" for h in hosts}:
            return error("cross-origin requests are not accepted", 403)
        raw = await request.body()
        if len(raw) > max_bytes + 65536:
            return error("what you shared is too large", 413)
        fields, files = parse_form(request.headers.get("content-type", ""), raw)
        signed_in = hmac.compare_digest(request.cookies.get(cookie, ""), token)
        claim = "" if signed_in else (request.cookies.get(SHARE_COOKIE) or secrets.token_urlsafe(24))
        if not signed_in and shares.unclaimed_count(store) >= shares.MAX_UNCLAIMED:
            return error("too many items are waiting; open feura first", 429)
        folder = share_folder if signed_in else pending_folder
        workspace = harness.device_workspace if signed_in else None
        url, text, title = fields.get("url", "").strip(), fields.get("text", "").strip(), fields.get("title", "").strip()
        if not url and text.startswith(("http://", "https://")) and " " not in text and "\n" not in text:
            url, text = text, ""                         # many apps put the link in "text"
        try:
            if files:
                name, data = files[0]
                share = shares.capture(store, folder, workspace=workspace, filename=name, data=data, title="", url=url, claim=claim)
            else:
                share = shares.capture(store, folder, workspace=workspace, title=title if (text or not url) else title or url,
                                       text=text, url=url, claim=claim)
        except ValueError:
            return error("nothing was shared", 400)
        if signed_in:
            return RedirectResponse(f"/?give={share['id']}", status_code=303)
        response = HTMLResponse(SHARE_SAVED_PAGE, status_code=202)
        response.set_cookie(SHARE_COOKIE, claim, httponly=True, samesite="strict", path="/", max_age=shares.PENDING_HOURS * 3600)
        return response

    async def manifest(request: Request) -> Response:
        return JSONResponse({
            "name": "feura", "short_name": "feura", "start_url": "/", "display": "standalone",
            "background_color": "#ffffff", "theme_color": "#ffffff",
            "icons": [{"src": "/static/favicon.png", "sizes": "64x64", "type": "image/png"}],
            "share_target": {"action": "/share", "method": "POST", "enctype": "multipart/form-data",
                             "params": {"title": "title", "text": "text", "url": "url",
                                        "files": [{"name": "files", "accept": ["text/*", "message/rfc822", ".eml", ".pdf", ".docx", "image/*"]}]}},
        }, media_type="application/manifest+json")

    def get(path, handler):
        return Route(path, api(handler), methods=["GET"])

    def post(path, handler, method="POST"):
        return Route(path, api(handler, mutating=True), methods=[method])

    return [
        post("/api/tasks", create_task),
        post("/api/conversations/{cid}/messages", post_message),
        post("/api/conversations/{cid}/retry", retry_last),
        get("/api/jobs/{jid}/events", job_events),
        post("/api/jobs/{jid}/{what:str}", job_control),
        post("/api/conversations/{cid}/execution", set_execution, "PATCH"),
        get("/api/conversations/{cid}/execution", execution_preview),
        post("/api/decisions/{did}", decide),
        post("/api/permission/preview", permission_preview),
        post("/api/conversations/{cid}/permission", allow_and_start),
        post("/api/grants/{gid}/{what:str}", grant_control),
        get("/api/permissions", list_permissions),
        get("/api/checklists", list_checklists),
        get("/api/artifacts/{aid}", get_artifact),
        post("/api/artifacts/{aid}", save_content, "PUT"),
        get("/api/artifacts/{aid}/download", download_artifact),
        post("/api/artifacts/{aid}/items", add_item),
        post("/api/artifacts/{aid}/items/{item}", edit_item, "PATCH"),
        post("/api/artifacts/{aid}/items/{item}", remove_item, "DELETE"),
        post("/api/artifacts/{aid}/proposal", decide_proposal),
        post("/api/artifacts/{aid}/restore", restore_version),
        get("/api/helpers", list_helpers),
        post("/api/helpers/pause-all", pause_all),
        post("/api/conversations/{cid}/helpers", create_helper),
        get("/api/helpers/{hid}", get_helper),
        post("/api/helpers/{hid}", update_helper, "PATCH"),
        post("/api/helpers/{hid}/run", run_helper),
        post("/api/helpers/{hid}/agreement", proactive_update, "PATCH"),
        post("/api/helpers/{hid}/activate", proactive_activate),
        post("/api/helpers/{hid}/try", proactive_try),
        get("/api/helpers/{hid}/activity", proactive_activity),
        post("/api/helpers/{hid}/files", proactive_upload),
        post("/api/proactive/preview", proactive_preview),
        post("/api/proactive", proactive_create),
        post("/api/operations/{oid}/undo", undo_operation),
        get("/api/workspace/folders", workspace_folders),
        get("/api/workspace/files", folder_files),
        post("/api/schedules/preview", schedule_preview),
        get("/api/schedules", list_schedules),
        post("/api/conversations/{cid}/schedules", create_schedule),
        post("/api/schedules/{sid}", update_schedule, "PATCH"),
        post("/api/schedules/{sid}", delete_schedule, "DELETE"),
        get("/api/integrations", list_integrations),
        post("/api/integrations/email", add_email),
        post("/api/integrations/{iid}/test", test_integration),
        post("/api/integrations/{iid}", remove_integration, "DELETE"),
        get("/api/devices", devices),
        get("/api/notifications", notifications),
        post("/api/notifications/read", read_notifications),
        get("/api/preferences", get_preferences),
        post("/api/preferences", set_preferences, "PUT"),
        get("/api/history", history),
        get("/api/shares/pending", pending_shares),
        post("/api/shares", capture_share),
        post("/api/shares/file", capture_file),
        get("/api/shares/{sid}", get_share),
        get("/api/shares/{sid}/raw", share_raw),
        post("/api/shares/{sid}", cancel_share, "DELETE"),
        post("/api/shares/{sid}/send", send_share),
        Route("/share", share_target, methods=["POST"]),
        Route("/manifest.webmanifest", manifest, methods=["GET"]),
    ]
