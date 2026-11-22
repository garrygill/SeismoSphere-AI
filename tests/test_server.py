"""HTTP API: session guard, full approval flow over HTTP, knowledge and memory."""

import asyncio
import json

import httpx2 as httpx

from conftest import run
from feura.server import COOKIE, create_app

BASE = "http://127.0.0.1:8765"
TOKEN = "test-session-key"
H = {"X-Feura-Request": "1"}


def client_for(harness, *, cookie=True, base=BASE):
    app = create_app(harness, token=TOKEN)
    cookies = {COOKIE: TOKEN} if cookie else None
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=base, cookies=cookies, timeout=30)


def events_of(text):
    return [json.loads(line[6:]) for line in text.split("\n\n") if line.startswith("data: ")]


def test_session_guard(make_harness):
    h, _ = make_harness()

    async def scenario():
        async with client_for(h, cookie=False) as anon:
            assert (await anon.get("/api/status")).status_code == 401
            assert (await anon.get("/")).status_code == 401
            assert (await anon.get("/?k=wrong")).status_code == 401
            ok = await anon.get(f"/?k={TOKEN}")
            assert ok.status_code == 303 and "httponly" in ok.headers["set-cookie"].lower()
            assert "samesite=strict" in ok.headers["set-cookie"].lower()
            assert TOKEN not in (await anon.get("/static/app.js")).text
        async with client_for(h) as c:
            assert (await c.get("/api/status")).status_code == 200
            page = await c.get("/")
            assert page.status_code == 200 and TOKEN not in page.text
            assert "script-src 'self'" in page.headers["content-security-policy"]
            # state-changing calls need the custom header and a same-origin Origin
            assert (await c.post("/api/conversations", json={})).status_code == 403
            assert (await c.post("/api/conversations", json={}, headers={**H, "Origin": "https://evil.example"})).status_code == 403
            assert (await c.post("/api/conversations", json={}, headers={**H, "Sec-Fetch-Site": "cross-site"})).status_code == 403
            assert (await c.post("/api/conversations", json={}, headers={**H, "Origin": BASE})).status_code == 200
        async with client_for(h, base="http://attacker.example:8765") as rebind:
            assert (await rebind.get("/api/status")).status_code == 403     # DNS rebinding: wrong Host
            assert (await rebind.get("/")).status_code == 403

    run(scenario())


def test_full_flow_with_approval_over_http(make_harness):
    h, _ = make_harness([
        {"text": "I will remove it.", "tool_calls": [{"name": "delete_path", "arguments": {"path": "junk.txt"}}]},
        {"text": "Removed junk.txt."},
    ])
    (h.workspace / "junk.txt").write_text("junk")

    async def scenario():
        async with client_for(h) as c:
            conv = (await c.post("/api/conversations", json={}, headers=H)).json()
            started = await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "delete junk.txt"}, headers=H)
            run_id = started.json()["run_id"]
            assert (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "again"}, headers=H)).status_code == 409

            for _ in range(300):
                detail = (await c.get(f"/api/conversations/{conv['id']}")).json()
                if detail["pending_approvals"]:
                    break
                await asyncio.sleep(0.01)
            pending = detail["pending_approvals"][0]
            assert detail["active_run"]["status"] == "waiting_approval"
            assert pending["tool"] == "delete_path" and pending["risk"] == "destructive" and not pending["can_remember"]
            assert (h.workspace / "junk.txt").exists()

            aid = pending["approval_id"]
            assert (await c.post(f"/api/approvals/{aid}", json={"decision": "approve"})).status_code == 403   # no header
            assert (await c.post(f"/api/approvals/{aid}", json={"decision": "maybe"}, headers=H)).status_code == 400
            assert (await c.post("/api/approvals/guess", json={"decision": "approve"}, headers=H)).status_code == 404
            assert (h.workspace / "junk.txt").exists()
            assert (await c.post(f"/api/approvals/{aid}", json={"decision": "approve"}, headers=H)).status_code == 200

            stream = await c.get(f"/api/runs/{run_id}/events")
            events = events_of(stream.text)
            kinds = [e["type"] for e in events]
            assert kinds[0] == "run_started" and kinds[-1] == "run_finished" and "approval_required" in kinds
            assert events[-1]["status"] == "completed"
            assert not (h.workspace / "junk.txt").exists()

            detail = (await c.get(f"/api/conversations/{conv['id']}")).json()
            assert [m["role"] for m in detail["messages"]] == ["user", "assistant", "tool", "assistant"]
            assert detail["actions"][0]["decision"] == "approved" and detail["runs"][0]["files_changed"] == 1
            assert detail["active_run"] is None

            undone = (await c.post(f"/api/runs/{run_id}/revert", json={}, headers=H)).json()
            assert undone["results"][0]["ok"] and (h.workspace / "junk.txt").read_text() == "junk"
            log = (await c.get("/api/actions")).json()["actions"]
            assert log[0]["tool"] == "delete_path"

    run(scenario())


def test_cancel_over_http(make_harness):
    h, _ = make_harness([{"text": "slow " * 400, "delay": 0.02, "chunk": 5}])

    async def scenario():
        async with client_for(h) as c:
            conv = (await c.post("/api/conversations", json={}, headers=H)).json()
            run_id = (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "go"}, headers=H)).json()["run_id"]
            await asyncio.sleep(0.2)
            assert (await c.post(f"/api/runs/{run_id}/cancel", json={}, headers=H)).json()["cancelled"] is True
            events = events_of((await c.get(f"/api/runs/{run_id}/events")).text)
            assert events[-1]["type"] == "run_finished" and events[-1]["status"] == "cancelled"
            assert (await c.get(f"/api/conversations/{conv['id']}")).json()["runs"][0]["status"] == "cancelled"
            assert (await c.delete(f"/api/conversations/{conv['id']}", headers=H)).status_code == 200
            assert (await c.get(f"/api/conversations/{conv['id']}")).status_code == 404

    run(scenario())


def test_knowledge_and_memory_endpoints(make_harness, tmp_path):
    h, _ = make_harness()
    folder = tmp_path / "docs"
    folder.mkdir()
    (folder / "pump.md").write_text("The Kestrel pump warranty lasts 18 months.\n")

    async def wait_ready(c):
        for _ in range(300):
            data = (await c.get("/api/knowledge")).json()
            if data["imports"] and all(i["status"] in ("ready", "error") for i in data["imports"]):
                return data
            await asyncio.sleep(0.02)
        raise AssertionError("import did not finish")

    async def scenario():
        async with client_for(h) as c:
            assert (await c.post("/api/knowledge/import", json={"path": str(tmp_path / "nope")}, headers=H)).status_code == 404
            assert (await c.post("/api/knowledge/import", json={"path": str(h.home)}, headers=H)).status_code == 400
            assert (await c.post("/api/knowledge/import", json={"path": str(folder)}, headers=H)).status_code == 200
            up = await c.post("/api/knowledge/upload?name=../../evil name.txt", content=b"Uploaded note about zebra finches.\n", headers=H)
            assert up.status_code == 200
            data = await wait_ready(c)
            assert {i["kind"] for i in data["imports"]} == {"folder", "upload"}
            assert all(i["status"] == "ready" for i in data["imports"])
            upload = next(i for i in data["imports"] if i["kind"] == "upload")
            assert str(h.home / "uploads") in upload["root"] and ".." not in upload["root"]

            found = (await c.post("/api/knowledge/search", json={"query": "pump warranty"}, headers=H)).json()
            assert found["mode"] == "keyword" and found["hits"][0]["citation"] == "docs/pump.md, lines 1"
            (folder / "pump.md").write_text("The Kestrel pump warranty lasts 24 months.\n")
            folder_id = next(i["id"] for i in data["imports"] if i["kind"] == "folder")
            await c.post(f"/api/knowledge/{folder_id}/refresh", json={}, headers=H)
            await asyncio.sleep(0.3)
            await wait_ready(c)
            found = (await c.post("/api/knowledge/search", json={"query": "pump warranty"}, headers=H)).json()
            assert "24 months" in found["hits"][0]["text"]

            assert (await c.delete(f"/api/knowledge/{upload['id']}", headers=H)).status_code == 200
            assert not (h.home / "uploads").exists() or not any((h.home / "uploads").iterdir())
            assert (await c.delete(f"/api/knowledge/{folder_id}", headers=H)).status_code == 200
            assert (await c.get("/api/knowledge")).json()["stats"]["chunks"] == 0

            note = (await c.post("/api/memory", json={"text": "Prefer tabs"}, headers=H)).json()
            assert (await c.get("/api/memory")).json()["notes"][0]["origin"] == "user"
            assert (await c.delete(f"/api/memory/{note['id']}", headers=H)).status_code == 200
            assert (await c.get("/api/memory")).json()["notes"] == []

            status = (await c.get("/api/status")).json()
            assert status["provider"]["ok"] and status["sandbox"]["backend"]
            cloud = {p["name"]: p for p in status["providers"]}
            assert not cloud["anthropic"]["usable"] and not cloud["openai"]["usable"]
            assert (await c.post("/api/settings/provider", json={"name": "anthropic"}, headers=H)).status_code == 400
        await h.aclose()

    run(scenario())
