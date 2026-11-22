"""Local HTTP API and static UI (Starlette).

Security model: the server binds to loopback and trusts exactly one party,
the person at the browser. A random session key is printed at start-up inside
the launch URL; visiting it sets an HttpOnly, SameSite=Strict cookie. Every
/api request must carry that cookie, an expected Host header (blocks DNS
rebinding) and, for state-changing methods, a same-origin Origin plus a custom
header (blocks cross-site form posts). The key lives only in memory, so
neither model output nor a sandboxed command can read it to approve actions.
"""

from __future__ import annotations

import asyncio
import filecmp
import hmac
import json
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from . import __version__, integrations, jobs
from .agent import Harness, HarnessError
from .api import extra_routes, task_state
from .inbox import routes as inbox_routes
from .checklist import count_tasks, toggle_task
from .providers import ProviderError
from .rag.ingest import IngestError, load_chunks

WEB_DIR = Path(__file__).parent / "web"
COOKIE = "feura_session"

NO_SESSION_PAGE = """<!doctype html><meta charset="utf-8"><title>feura</title>
<body style="font-family:system-ui;max-width:34rem;margin:15vh auto;line-height:1.5;padding:0 1rem">
<h1 style="font-size:1.3rem">Open feura from its launch link</h1>
<p>This page needs the session key that feura printed in its terminal window when it started
(a link ending in <code>?k=…</code>). Open that link once in this browser and the page will work.</p>
</body>"""


def error(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


def create_app(harness: Harness, *, token: str | None = None, allowed_hosts: set[str] | None = None) -> Starlette:
    token = token or secrets.token_urlsafe(24)
    port = harness.config.server.port
    hosts = allowed_hosts or {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}
    health_cache: dict = {"at": 0.0, "value": None}

    # ---- request guard -----------------------------------------------------------

    def guard(request: Request, *, mutating: bool) -> Response | None:
        host = request.headers.get("host", "")
        if host not in hosts:
            return error("unexpected Host header", 403)
        if not hmac.compare_digest(request.cookies.get(COOKIE, ""), token):
            return error("no valid session; open the launch link printed in the feura terminal", 401)
        site = request.headers.get("sec-fetch-site")
        if site and site not in ("same-origin", "none"):
            return error("cross-site requests are not accepted", 403)
        if mutating:
            origin = request.headers.get("origin")
            if origin and origin not in {f"http://{h}" for h in hosts}:
                return error("cross-origin requests are not accepted", 403)
            if request.headers.get("x-feura-request") != "1":
                return error("missing X-Feura-Request header", 403)
        return None

    def api(handler, *, mutating: bool = False):
        async def wrapped(request: Request) -> Response:
            denied = guard(request, mutating=mutating)
            if denied is not None:
                return denied
            try:
                return await handler(request)
            except HarnessError as exc:
                return error(str(exc), exc.status)
            except ProviderError as exc:
                return error(harness.redactor.redact(str(exc)), 503)
            except (ValueError, KeyError) as exc:
                return error(f"bad request: {exc}", 400)
        return wrapped

    async def body(request: Request) -> dict:
        try:
            data = await request.json()
        except Exception as exc:  # noqa: BLE001
            raise ValueError("request body must be JSON") from exc
        if not isinstance(data, dict):
            raise ValueError("request body must be a JSON object")
        return data

    # ---- pages -------------------------------------------------------------------

    async def index(request: Request) -> Response:
        if request.headers.get("host", "") not in hosts:
            return error("unexpected Host header", 403)
        key = request.query_params.get("k")
        if key is not None:
            if not hmac.compare_digest(key, token):
                return HTMLResponse(NO_SESSION_PAGE, status_code=401)
            response = RedirectResponse("/", status_code=303)
            response.set_cookie(COOKIE, token, httponly=True, samesite="strict", path="/")
            return response
        if not hmac.compare_digest(request.cookies.get(COOKIE, ""), token):
            return HTMLResponse(NO_SESSION_PAGE, status_code=401)
        return FileResponse(WEB_DIR / "index.html", headers={
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
                                       "connect-src 'self'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        })

    # ---- status and settings -----------------------------------------------------

    async def status(request: Request) -> Response:
        now = time.time()
        if health_cache["value"] is None or now - health_cache["at"] > 8 or request.query_params.get("fresh"):
            try:
                provider = harness.provider()
                health = await provider.health()
                health.update(name=provider.name, model=provider.model, local=provider.is_local,
                              context_window=provider.cfg.context_window)
            except ProviderError as exc:
                health = {"ok": False, "detail": str(exc), "name": harness.active_provider, "model": "", "local": True}
            health["detail"] = harness.redactor.redact(str(health.get("detail", "")))
            health.pop("models", None)
            health_cache.update(at=now, value=health)
        embedder = harness.embedder()
        providers = []
        for name, cfg in harness.config.providers.items():
            usable, reason = harness.config.provider_state(name)
            providers.append({"name": name, "type": cfg.type, "model": cfg.model, "usable": usable, "reason": reason,
                              "active": name == harness.active_provider})
        return JSONResponse({
            "version": __version__,
            "provider": health_cache["value"],
            "providers": providers,
            "workspace": str(harness.workspace),
            "sandbox": harness.sandbox.info(),
            "permissions": harness.config.permissions.model_dump(),
            "web": {"enabled": harness.config.web.enabled, "search_backend": harness.config.web.search_backend},
            "embeddings": {
                "enabled": harness.config.embeddings.enabled, "model": harness.config.embeddings.model,
                "available": bool(embedder and embedder.available), "error": embedder.error if embedder else "",
            },
            "knowledge": harness.knowledge.stats(),
            "limits": harness.config.agent.model_dump(),
            "interrupted_runs": harness.interrupted,
            "role": harness.role,
            "email_connected": bool(integrations.email_account(harness.store)),
        })

    async def set_provider(request: Request) -> Response:
        data = await body(request)
        harness.set_active_provider(str(data.get("name", "")))
        health_cache["value"] = None
        return JSONResponse({"active": harness.active_provider})

    # ---- conversations -----------------------------------------------------------

    async def list_conversations(request: Request) -> Response:
        items = harness.store.list_conversations()
        for item in items:
            run = harness.active.get(item["id"])
            job = jobs.latest(harness.store, item["id"])
            item["state"] = job["state"] if job else "completed"
            item["active"] = bool(run) or item["state"] in ("queued", "running")
            item["waiting"] = item["state"] in jobs.WAITING
        return JSONResponse({"conversations": items})

    async def create_conversation(request: Request) -> Response:
        return JSONResponse(harness.store.create_conversation(str(harness.workspace)))

    async def get_conversation(request: Request) -> Response:
        cid = request.path_params["cid"]
        conv = harness.store.get_conversation(cid)
        if conv is None:
            return error("conversation not found", 404)
        messages = []
        for row in harness.store.message_rows(cid):
            messages.append({
                "id": row["id"], "role": row["role"], "run_id": row["run_id"], "kind": row["kind"],
                "content": row["content"] if row["role"] != "tool" else "",
                "thinking": row["thinking"] or "", "created_at": row["created_at"],
                "tool_calls": [{"id": c["id"], "name": c["name"]} for c in json.loads(row["tool_calls"] or "[]")],
                "summarised": row["id"] <= conv["summary_upto"],
            })
        runs = harness.store.list_runs(cid)
        for run in runs:
            changes = harness.checkpoints.changes(run["id"])
            run["files_changed"] = len({c["path"] for c in changes if not c["reverted_at"]})
        active = harness.active.get(cid)
        return JSONResponse({
            "conversation": {"id": conv["id"], "title": conv["title"], "tasks": json.loads(conv["tasks"] or "[]"),
                             "has_summary": bool(conv["summary"]), "summary": conv["summary"] or ""},
            "messages": messages,
            "actions": harness.store.list_actions(cid),
            "runs": runs,
            "active_run": {"id": active.id, "status": active.status} if active else None,
            "grants": harness.approvals.grants_for(cid),
            **task_state(harness, cid, conv),
        })

    async def rename_conversation(request: Request) -> Response:
        data = await body(request)
        title = " ".join(str(data.get("title", "")).split())[:120]
        if not title:
            return error("title is empty")
        harness.store.update_conversation(request.path_params["cid"], title=title)
        return JSONResponse({"ok": True})

    async def delete_conversation(request: Request) -> Response:
        cid = request.path_params["cid"]
        if cid in harness.active:
            return error("stop the running request before deleting this conversation", 409)
        harness.store.delete_conversation(cid)
        harness.approvals.revoke_grants(cid)
        return JSONResponse({"ok": True})

    async def revoke_grants(request: Request) -> Response:
        harness.approvals.revoke_grants(request.path_params["cid"])
        return JSONResponse({"ok": True})

    async def set_task_state(request: Request) -> Response:
        """Tick or untick one checklist item inside a stored reply."""
        data = await body(request)
        row = harness.store.get_message(int(request.path_params["mid"]))
        if row is None or row["role"] != "assistant":
            return error("message not found", 404)
        cid = row["conversation_id"]
        if cid in harness.active:
            return error("wait for the current request to finish before changing this checklist", 409)
        try:
            content = toggle_task(row["content"], int(data["index"]), bool(data["checked"]))
        except IndexError:
            return error("checklist item not found", 404)
        if content != row["content"]:
            conv = harness.store.get_conversation(cid)
            harness.store.update_message_content(row["id"], content)
            # The stored reply changed, so the prompt prefix did too: new epoch.
            harness.store.update_conversation(cid, epoch=(conv["epoch"] if conv else 0) + 1)
        done, total = count_tasks(content)
        return JSONResponse({"done": done, "total": total})

    async def attach_file(request: Request) -> Response:
        """Save a file the user attached to a message into workspace/attachments."""
        raw = Path(request.query_params.get("name", "").replace("\\", "/")).name
        name = re.sub(r'[\x00-\x1f<>:"/\\|?*\[\]]', "_", raw).strip(" .")[:120] or "attachment"
        folder = harness.workspace / "attachments"
        folder.mkdir(parents=True, exist_ok=True)
        limit = harness.config.knowledge.max_file_mb * 1024 * 1024
        incoming = folder / f".{uuid.uuid4().hex}.part"
        size = 0
        with open(incoming, "wb") as handle:
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    break
                handle.write(chunk)
        if size > limit or size == 0:
            incoming.unlink(missing_ok=True)
            if size == 0:
                return error("the file is empty")
            return error(f"file is larger than {harness.config.knowledge.max_file_mb} MB", 413)
        # Attaching the same file again reuses it; a different file with the
        # same name gets a numbered name so nothing is overwritten.
        target = folder / name
        counter = 2
        while target.exists() and not filecmp.cmp(incoming, target, shallow=False):
            target = folder / f"{Path(name).stem} ({counter}){Path(name).suffix}"
            counter += 1
        incoming.replace(target)
        readable = target
        if target.suffix.lower() in (".pdf", ".docx"):
            # The model reads text, so keep an extracted copy next to the original.
            try:
                chunks = await asyncio.to_thread(load_chunks, target, 10 ** 9, 0)
            except IngestError as exc:
                target.unlink(missing_ok=True)
                return error(f"could not read {target.name}: {exc}", 422)
            readable = target.with_name(target.name + ".txt")
            readable.write_text("\n\n".join(f"[{c.locator}]\n{c.text}" for c in chunks), encoding="utf-8")
        else:
            with open(target, "rb") as handle:
                head = handle.read(8192)
            if b"\x00" in head:                 # closed first: Windows cannot delete an open file
                target.unlink(missing_ok=True)
                return error("this looks like a binary file; attach text, Markdown, code, PDF or Word files", 415)
        return JSONResponse({"name": target.name, "path": readable.relative_to(harness.workspace).as_posix(), "size": size})

    # ---- runs --------------------------------------------------------------------

    async def run_events(request: Request) -> Response:
        run = harness.runs.get(request.path_params["rid"])
        if run is None:
            return error("run not found (it may have finished before a restart)", 404)
        try:
            after = int(request.query_params.get("after", "-1"))
        except ValueError:
            after = -1

        async def stream():
            async for event in run.subscribe(after):
                yield f"data: {json.dumps(event, default=str)}\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    async def cancel_run(request: Request) -> Response:
        run = harness.runs.get(request.path_params["rid"])
        if run is None:
            return error("run not found", 404)
        return JSONResponse({"cancelled": run.cancel()})

    async def revert_run(request: Request) -> Response:
        rid = request.path_params["rid"]
        record = harness.store.get_run(rid)
        if record is None:
            return error("run not found", 404)
        if rid in harness.runs and not harness.runs[rid].finished:
            return error("the request is still running; stop it first", 409)
        results = await asyncio.to_thread(harness.checkpoints.revert, rid)
        harness.log_action({"conversation_id": record["conversation_id"], "run_id": rid, "tool": "(user) undo file changes",
                            "decision": "user", "status": "ok" if all(r["ok"] for r in results) else "error",
                            "summary": f"{sum(r['ok'] for r in results)}/{len(results)} changes undone"})
        return JSONResponse({"results": results})

    async def resolve_approval(request: Request) -> Response:
        data = await body(request)
        decision = data.get("decision")
        if decision not in ("approve", "deny"):
            return error("decision must be 'approve' or 'deny'")
        scope = "conversation" if data.get("scope") == "conversation" else "once"
        pending = harness.approvals.resolve(request.path_params["aid"], decision, scope)
        if pending is None:
            return error("this approval request is no longer pending", 404)
        return JSONResponse({"ok": True})

    # ---- knowledge ---------------------------------------------------------------

    async def index_job(import_id: int) -> None:
        kb = harness.knowledge
        try:
            await asyncio.to_thread(kb.index_import, import_id)
            item = kb.get_import(import_id)
            if item and item["status"] == "indexed":
                embedder = harness.embedder()
                if embedder is not None and embedder.available:
                    await kb.embed_missing(import_id, embedder)
                kb._set(import_id, status="ready", progress="")
        except asyncio.CancelledError:
            kb._set(import_id, status="error", error="import was interrupted", progress="")
            raise
        except Exception as exc:  # noqa: BLE001 - shown to the user on the data screen
            kb._set(import_id, status="error", error=f"{type(exc).__name__}: {exc}", progress="")

    async def knowledge_list(request: Request) -> Response:
        embedder = harness.embedder()
        return JSONResponse({
            "imports": harness.knowledge.list_imports(),
            "stats": harness.knowledge.stats(),
            "embeddings": {"enabled": harness.config.embeddings.enabled, "model": harness.config.embeddings.model,
                           "available": bool(embedder and embedder.available), "error": embedder.error if embedder else ""},
        })

    async def knowledge_import(request: Request) -> Response:
        data = await body(request)
        raw = str(data.get("path", "")).strip().strip('"')
        if not raw:
            return error("path is empty")
        path = Path(raw).expanduser()
        if not path.is_absolute():
            path = harness.workspace / path
        path = path.resolve()
        if not path.exists():
            return error(f"path not found: {path}", 404)
        if path == harness.home or harness.home in path.parents:
            return error("feura's own data directory cannot be imported")
        import_id = harness.knowledge.create_import(path, "folder" if path.is_dir() else "file")
        harness.spawn(index_job(import_id))
        return JSONResponse({"import_id": import_id})

    async def knowledge_upload(request: Request) -> Response:
        name = re.sub(r"[^\w.\- ]", "_", Path(request.query_params.get("name", "upload.txt")).name)[:120] or "upload.txt"
        limit = harness.config.knowledge.max_file_mb * 1024 * 1024
        folder = harness.home / "uploads" / uuid.uuid4().hex[:12]
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / name
        size = 0
        with open(target, "wb") as handle:
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    handle.close()
                    target.unlink(missing_ok=True)
                    folder.rmdir()
                    return error(f"file is larger than {harness.config.knowledge.max_file_mb} MB", 413)
                handle.write(chunk)
        import_id = harness.knowledge.create_import(target, "upload", name)
        harness.spawn(index_job(import_id))
        return JSONResponse({"import_id": import_id})

    async def knowledge_refresh(request: Request) -> Response:
        import_id = int(request.path_params["iid"])
        if harness.knowledge.get_import(import_id) is None:
            return error("import not found", 404)
        harness.spawn(index_job(import_id))
        return JSONResponse({"ok": True})

    async def knowledge_delete(request: Request) -> Response:
        deleted = await asyncio.to_thread(harness.knowledge.delete_import, int(request.path_params["iid"]))
        return JSONResponse({"ok": True}) if deleted else error("import not found", 404)

    async def knowledge_search(request: Request) -> Response:
        data = await body(request)
        query = str(data.get("query", "")).strip()
        if not query:
            return error("query is empty")
        hits, mode = await harness.knowledge.search(query, int(data.get("top_k", 5)), harness.embedder())
        return JSONResponse({"mode": mode, "hits": [
            {"citation": h["citation"], "path": h["path"], "text": h["text"][:700], "score": h["score"]} for h in hits]})

    # ---- memory and log ----------------------------------------------------------

    async def memory_list(request: Request) -> Response:
        return JSONResponse({"workspace": str(harness.workspace), "notes": harness.store.list_memory(str(harness.workspace))})

    async def memory_add(request: Request) -> Response:
        data = await body(request)
        text = " ".join(str(data.get("text", "")).split())[:600]
        if not text:
            return error("note is empty")
        note_id = harness.store.add_memory(str(harness.workspace), text, "user")
        return JSONResponse({"id": note_id})

    async def memory_delete(request: Request) -> Response:
        ok = harness.store.delete_memory(int(request.path_params["mid"]))
        return JSONResponse({"ok": True}) if ok else error("note not found", 404)

    async def actions(request: Request) -> Response:
        limit = min(1000, int(request.query_params.get("limit", "300")))
        return JSONResponse({"actions": harness.store.list_actions(None, limit)})

    @asynccontextmanager
    async def lifespan(app):
        # The worker loop: keeps leases, continues jobs that were interrupted,
        # fires schedules and watches folders, with or without a browser open.
        worker = asyncio.get_running_loop().create_task(harness.work(harness.config.server.worker_interval))
        try:
            yield
        finally:
            worker.cancel()
            await harness.aclose()

    routes = [
        Route("/", index),
        Route("/api/status", api(status)),
        Route("/api/settings/provider", api(set_provider, mutating=True), methods=["POST"]),
        Route("/api/conversations", api(list_conversations), methods=["GET"]),
        Route("/api/conversations", api(create_conversation, mutating=True), methods=["POST"]),
        Route("/api/conversations/{cid}", api(get_conversation), methods=["GET"]),
        Route("/api/conversations/{cid}", api(rename_conversation, mutating=True), methods=["PATCH"]),
        Route("/api/conversations/{cid}", api(delete_conversation, mutating=True), methods=["DELETE"]),
        Route("/api/conversations/{cid}/grants", api(revoke_grants, mutating=True), methods=["DELETE"]),
        Route("/api/messages/{mid:int}/tasks", api(set_task_state, mutating=True), methods=["PATCH"]),
        Route("/api/attachments", api(attach_file, mutating=True), methods=["POST"]),
        Route("/api/runs/{rid}/events", api(run_events), methods=["GET"]),
        Route("/api/runs/{rid}/cancel", api(cancel_run, mutating=True), methods=["POST"]),
        Route("/api/runs/{rid}/revert", api(revert_run, mutating=True), methods=["POST"]),
        Route("/api/approvals/{aid}", api(resolve_approval, mutating=True), methods=["POST"]),
        Route("/api/knowledge", api(knowledge_list), methods=["GET"]),
        Route("/api/knowledge/import", api(knowledge_import, mutating=True), methods=["POST"]),
        Route("/api/knowledge/upload", api(knowledge_upload, mutating=True), methods=["POST"]),
        Route("/api/knowledge/search", api(knowledge_search, mutating=True), methods=["POST"]),
        Route("/api/knowledge/{iid:int}/refresh", api(knowledge_refresh, mutating=True), methods=["POST"]),
        Route("/api/knowledge/{iid:int}", api(knowledge_delete, mutating=True), methods=["DELETE"]),
        Route("/api/memory", api(memory_list), methods=["GET"]),
        Route("/api/memory", api(memory_add, mutating=True), methods=["POST"]),
        Route("/api/memory/{mid:int}", api(memory_delete, mutating=True), methods=["DELETE"]),
        Route("/api/actions", api(actions), methods=["GET"]),
        *extra_routes(harness, api, body, error, token, hosts, COOKIE),
        *inbox_routes(harness, api, body, error),
        Mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static"),
    ]
    app = Starlette(routes=routes, lifespan=lifespan)
    app.state.token = token
    app.state.harness = harness
    return app
