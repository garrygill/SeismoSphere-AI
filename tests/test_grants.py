"""Task permissions (autonomous mode): what a grant covers, what pauses for consent, how it ends."""

import json
import time

from conftest import run, tool_messages
from feura import grants, jobs
from support import actions_of, job_in, pending, settle, until
from test_server import H, client_for


def delete(path):
    return {"name": "delete_path", "arguments": {"path": path}}


def command(text):
    return {"name": "run_command", "arguments": {"command": text}}


def make_files(h, *paths):
    for path in paths:
        target = h.workspace / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("x")


def allow(c, cid, text, scope, **extra):
    return c.post(f"/api/conversations/{cid}/permission",
                  json={"confirm": "allow_and_start", "text": text, "scope": scope, **extra}, headers=H)


async def answer(c, h, cid, decision, scope="once"):
    card = (await until(lambda: pending(h, cid)))[0]
    reply = await c.post(f"/api/decisions/{card['decision_id']}", json={"decision": decision, "scope": scope}, headers=H)
    assert reply.status_code == 200
    await until(lambda: not any(p["decision_id"] == card["decision_id"] for p in pending(h, cid)))
    return card


TMP_ONLY = {"files": {"write": True, "delete": True, "paths": ["tmp"]}, "limits": {"minutes": 10, "actions": 5}}
PY = 'python3 -c "print(1)"'


def test_a_permission_runs_what_it_covers_and_asks_only_for_what_is_outside_it(make_harness):
    h, _ = make_harness([
        {"tool_calls": [delete("tmp/a.txt")]},      # covered
        {"tool_calls": [delete("keep/b.txt")]},     # outside: the user skips it
        {"tool_calls": [delete("keep/c.txt")]},     # outside: allowed once
        {"tool_calls": [delete("keep/d.txt")]},     # outside again: once did not widen the permission
        {"tool_calls": [command(PY)]},              # outside: allowed and added
        {"tool_calls": [command(PY)]},              # now covered
        {"text": "Cleaned up."},
    ])
    make_files(h, "tmp/a.txt", "keep/b.txt", "keep/c.txt", "keep/d.txt")

    async def scenario():
        async with client_for(h) as c:
            conv = (await c.post("/api/conversations", json={}, headers=H)).json()
            cid = conv["id"]
            unconfirmed = await c.post(f"/api/conversations/{cid}/permission", json={"text": "Clean up tmp", "scope": TMP_ONLY}, headers=H)
            assert unconfirmed.status_code == 400
            assert h.store.one("SELECT COUNT(*) AS n FROM grants")["n"] == 0 and jobs.latest(h.store, cid) is None
            assert (await allow(c, cid, "", TMP_ONLY)).status_code == 400          # no task to run

            started = (await allow(c, cid, "Clean up tmp", TMP_ONLY)).json()
            gid, job_id = started["permission"]["id"], started["job_id"]
            assert started["permission"]["in_force"] and started["permission"]["summary"] == "Clean up tmp"
            assert jobs.get(h.store, job_id)["grant_id"] == gid

            first = await answer(c, h, cid, "deny")                               # keep/b.txt: Skip
            assert first["kind"] == "scope" and first["tool"] == "delete_path" and first["args"] == {"path": "keep/b.txt"}
            assert first["payload"] == {"missing": "deleting keep/b.txt", "grant_id": gid}
            assert not (h.workspace / "tmp/a.txt").exists()                        # the covered step did not wait
            assert jobs.get(h.store, job_id)["state"] in ("waiting_approval", "running")

            second = await answer(c, h, cid, "approve")                           # keep/c.txt: Allow once
            assert second["args"] == {"path": "keep/c.txt"} and second["kind"] == "scope"
            third = await answer(c, h, cid, "deny")                               # keep/d.txt is asked about again
            assert third["args"] == {"path": "keep/d.txt"}
            assert grants.get(h.store, gid)["scope"]["files"]["paths"] == ["tmp"]  # "once" changed nothing

            fourth = await answer(c, h, cid, "approve", "extend")                 # the command: allow and add
            assert fourth["tool"] == "run_command" and fourth["payload"]["missing"].startswith("the command python3")
            await settle(h, cid)
            detail = (await c.get(f"/api/conversations/{cid}")).json()

        assert jobs.get(h.store, job_id)["state"] == "completed"
        assert (h.workspace / "keep/b.txt").exists() and (h.workspace / "keep/d.txt").exists()
        assert not (h.workspace / "keep/c.txt").exists()
        deletes = {json.loads(a["args"])["path"]: (a["decision"], a["approval_scope"], a["status"])
                   for a in actions_of(h, cid, "delete_path")}
        assert deletes == {"tmp/a.txt": ("allowed_by_permission", "task", "ok"), "keep/b.txt": ("denied", "", "denied"),
                           "keep/c.txt": ("approved", "once", "ok"), "keep/d.txt": ("denied", "", "denied")}
        assert "The user skipped this action" in tool_messages(h, cid)[1].content
        runs = [(a["decision"], a["approval_scope"]) for a in actions_of(h, cid, "run_command")]
        assert runs == [("approved", "extend"), ("allowed_by_permission", "task")]
        grant = grants.get(h.store, gid)
        assert grant["scope"]["commands"] == [PY] and grant["used"] == {"actions": 2}   # two steps ran on the permission
        assert detail["permission"]["id"] == gid and any(line.startswith("Run: python3") for line in detail["permission"]["lines"])
        assert h.store.one("SELECT COUNT(*) AS n FROM decisions WHERE kind='scope'")["n"] == 4

    run(scenario())


SLOW_DELETES = [
    {"text": "Removing the first one.", "delay": 0.02, "chunk": 4, "tool_calls": [delete("tmp/f1.txt")]},
    {"text": "Removing the second one.", "delay": 0.02, "chunk": 4, "tool_calls": [delete("tmp/f2.txt")]},
    {"text": "Removing the third one.", "delay": 0.02, "chunk": 4, "tool_calls": [delete("tmp/f3.txt")]},
    {"text": "Finished."},
]


def test_revoking_a_permission_prevents_every_further_action(make_harness):
    h, _ = make_harness(SLOW_DELETES)
    make_files(h, "tmp/f1.txt", "tmp/f2.txt", "tmp/f3.txt")

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            started = (await allow(c, cid, "Empty tmp", TMP_ONLY)).json()
            gid, job_id = started["permission"]["id"], started["job_id"]
            await until(lambda: not (h.workspace / "tmp/f1.txt").exists())
            listed = (await c.get("/api/permissions")).json()["permissions"]
            assert [p["id"] for p in listed] == [gid] and listed[0]["task"] == "Empty tmp"

            revoked = (await c.post(f"/api/grants/{gid}/revoke", json={}, headers=H)).json()["permission"]
            assert revoked["status"] == "revoked" and revoked["in_force"] is False and revoked["why"] == "the permission was revoked"
            await settle(h, cid)
            job = jobs.get(h.store, job_id)
            assert job["state"] == "paused"
            assert (h.workspace / "tmp/f2.txt").exists() and (h.workspace / "tmp/f3.txt").exists()
            assert not pending(h, cid)
            assert [a["decision"] for a in actions_of(h, cid, "delete_path")].count("allowed_by_permission") == 1
            assert (await c.get("/api/permissions")).json()["permissions"] == []
            assert (await c.post(f"/api/grants/{gid}/resume", json={}, headers=H)).status_code == 409   # revoked is final
            assert (await c.post(f"/api/grants/{gid}/shred", json={}, headers=H)).status_code == 404

            # Continuing is possible, but only step by step: every action now needs its own approval.
            assert (await c.post(f"/api/jobs/{job_id}/resume", json={}, headers=H)).json()["ok"] is True
            assert jobs.get(h.store, job_id)["grant_id"] is None
            asked = []
            while cid in h.active:
                cards = pending(h, cid)
                if cards:
                    asked.append(cards[0])
                    await answer(c, h, cid, "deny")
                else:
                    await until(lambda: pending(h, cid) or cid not in h.active)
        assert asked and all(card["kind"] == "approval" and card["tool"] == "delete_path" for card in asked)
        assert jobs.get(h.store, job_id)["state"] == "completed"
        assert (h.workspace / "tmp/f2.txt").exists() and (h.workspace / "tmp/f3.txt").exists()
        assert [a["decision"] for a in actions_of(h, cid, "delete_path")].count("allowed_by_permission") == 1

    run(scenario())


def test_an_expired_permission_stops_the_job_with_a_clear_reason(make_harness):
    h, p = make_harness([{"text": "Looking around before removing it.", "delay": 0.03, "chunk": 3, "tool_calls": [delete("tmp/a.txt")]},
                         {"text": "I stopped because the permission ran out."}])
    make_files(h, "tmp/a.txt")

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            started = (await allow(c, cid, "Empty tmp", TMP_ONLY)).json()
            gid, job_id = started["permission"]["id"], started["job_id"]
            await until(lambda: len(p.requests) == 1)                              # the model is busy with its first step
            h.store.update("grants", gid, expires_at=time.time() - 1)
            await settle(h, cid)
            job = jobs.get(h.store, job_id)
            assert job["state"] == "paused" and job["reason"] == "stopped because the permission expired"
            assert (h.workspace / "tmp/a.txt").exists() and not pending(h, cid)
            assert "Not run: the permission expired" in tool_messages(h, cid)[0].content
            assert actions_of(h, cid, "delete_path")[0]["status"] == "blocked"
            detail = (await c.get(f"/api/conversations/{cid}")).json()
            assert detail["permission"]["in_force"] is False and detail["permission"]["why"] == "the permission expired"
            assert detail["job"]["state"] == "paused"
            assert (await c.get("/api/permissions")).json()["permissions"] == []   # not an active permission any more

            again = (await c.post(f"/api/conversations/{cid}/retry", json={}, headers=H)).json()
            assert again["job_id"] == job_id                                       # the same job goes on, without the grant
            await settle(h, cid)
        assert jobs.get(h.store, job_id)["state"] == "completed" and jobs.get(h.store, job_id)["grant_id"] is None
        assert (h.workspace / "tmp/a.txt").exists()

    run(scenario())


def test_the_action_limit_of_a_permission_is_enforced(make_harness):
    h, _ = make_harness([{"tool_calls": [delete("tmp/a.txt")]}, {"tool_calls": [delete("tmp/b.txt")]}, {"text": "unused"}])
    make_files(h, "tmp/a.txt", "tmp/b.txt")

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            scope = {"files": {"write": True, "delete": True, "paths": ["tmp"]}, "limits": {"minutes": 10, "actions": 1}}
            job_id = (await allow(c, cid, "Empty tmp", scope)).json()["job_id"]
            await settle(h, cid)
        job = jobs.get(h.store, job_id)
        assert job["state"] == "paused" and job["reason"] == "stopped because the permission's action limit was reached"
        assert not (h.workspace / "tmp/a.txt").exists() and (h.workspace / "tmp/b.txt").exists()

    run(scenario())


def test_a_permission_belongs_to_one_task_and_one_request(make_harness):
    h, _ = make_harness([
        {"tool_calls": [delete("tmp/a.txt")]}, {"text": "A is done."},
        {"tool_calls": [delete("tmp/b.txt")]}, {"text": "B left it alone."},
        {"tool_calls": [delete("tmp/c.txt")]}, {"text": "A left it alone."},
    ])
    make_files(h, "tmp/a.txt", "tmp/b.txt", "tmp/c.txt")

    async def scenario():
        async with client_for(h) as c:
            task_a = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            await allow(c, task_a, "Delete tmp/a.txt", TMP_ONLY)
            await settle(h, task_a)
            assert not (h.workspace / "tmp/a.txt").exists()

            other = (await c.post("/api/tasks", json={"text": "delete tmp/b.txt"}, headers=H)).json()
            card = await answer(c, h, other["conversation_id"], "deny")           # another task: asks as usual
            assert card["kind"] == "approval" and jobs.get(h.store, other["job_id"])["grant_id"] is None
            await settle(h, other["conversation_id"])
            assert (await c.get(f"/api/conversations/{other['conversation_id']}")).json()["permission"] is None

            follow = (await c.post(f"/api/conversations/{task_a}/messages", json={"text": "now delete tmp/c.txt"}, headers=H)).json()
            card = await answer(c, h, task_a, "deny")                             # a new request in the same task: asks too
            assert card["kind"] == "approval" and jobs.get(h.store, follow["job_id"])["grant_id"] is None
            await settle(h, task_a)
        assert (h.workspace / "tmp/b.txt").exists() and (h.workspace / "tmp/c.txt").exists()
        rows = h.store.query("SELECT conversation_id FROM grants")
        assert [r["conversation_id"] for r in rows] == [task_a]
        used = [a["decision"] for a in h.store.list_actions(None) if a["tool"] == "delete_path"]
        assert sorted(used) == ["allowed_by_permission", "denied", "denied"]

    run(scenario())


def test_pausing_a_permission_holds_the_job_until_it_is_resumed(make_harness):
    h, _ = make_harness(SLOW_DELETES)
    make_files(h, "tmp/f1.txt", "tmp/f2.txt", "tmp/f3.txt")

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            started = (await allow(c, cid, "Empty tmp", TMP_ONLY)).json()
            gid, job_id = started["permission"]["id"], started["job_id"]
            await until(lambda: not (h.workspace / "tmp/f1.txt").exists())
            paused = (await c.post(f"/api/grants/{gid}/pause", json={}, headers=H)).json()["permission"]
            assert paused["status"] == "paused" and paused["in_force"] is False
            await job_in(h, job_id, "paused")
            await settle(h, cid)
            assert jobs.get(h.store, job_id)["reason"] == "stopped because the permission is paused"
            left = sorted(p.name for p in (h.workspace / "tmp").iterdir())
            assert "f3.txt" in left and not pending(h, cid)

            assert (await c.post(f"/api/grants/{gid}/resume", json={}, headers=H)).json()["permission"]["in_force"] is True
            # Resuming the permission also resumes the work it had paused: no second button to press.
            assert jobs.get(h.store, job_id)["state"] in ("queued", "running", "completed")
            assert jobs.get(h.store, job_id)["grant_id"] == gid                    # a paused permission stays attached
            await settle(h, cid)
        assert jobs.get(h.store, job_id)["state"] == "completed"
        assert not (h.workspace / "tmp/f3.txt").exists()
        assert {a["decision"] for a in actions_of(h, cid, "delete_path") if a["status"] == "ok"} == {"allowed_by_permission"}

    run(scenario())
