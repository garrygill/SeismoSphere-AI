"""Durable jobs: lifecycle, following a job, surviving a lost worker, questions, Stop and Pause."""

import json
import os

import pytest

from conftest import run, tool_messages
from feura import jobs
from support import actions_of, crash, job_in, pending, settle, until
from test_server import H, client_for, events_of


def write(path, text="x"):
    return {"name": "write_file", "arguments": {"path": path, "content": text}}


def delete(path):
    return {"name": "delete_path", "arguments": {"path": path}}


def test_a_task_runs_as_one_job_that_can_be_followed_and_is_idempotent(make_harness):
    h, _ = make_harness([{"text": "Hello there."}])

    async def scenario():
        async with client_for(h) as c:
            first = (await c.post("/api/tasks", json={"text": "say hello", "idempotency_key": "tap-1"}, headers=H)).json()
            again = (await c.post("/api/tasks", json={"text": "say hello", "idempotency_key": "tap-1"}, headers=H)).json()
            assert first["duplicate"] is False and again["duplicate"] is True
            assert again["conversation_id"] == first["conversation_id"] and again["job_id"] == first["job_id"]
            assert len(h.store.list_conversations()) == 1                      # a double tap made one task
            assert h.store.one("SELECT COUNT(*) AS n FROM jobs")["n"] == 1

            events = events_of((await c.get(f"/api/jobs/{first['job_id']}/events")).text)   # ends by itself
            kinds = [e["type"] for e in events]
            assert kinds[0] == "run_started" and kinds[-1] == "run_finished"
            assert [e["state"] for e in events if e["type"] == "job_state"][-1] == "completed"
            assert "assistant_delta" not in kinds                              # only durable events are replayed
            assert events[0]["job_id"] == first["job_id"] and events[0]["location"] == "device" and events[0]["resumed"] is False
            later = events_of((await c.get(f"/api/jobs/{first['job_id']}/events?after={events[1]['seq']}")).text)
            assert [e["seq"] for e in later] == [e["seq"] for e in events[2:]]   # a reconnecting page misses nothing

            job = jobs.get(h.store, first["job_id"])
            assert job["state"] == "completed" and job["finished_at"] and job["owner"] is None and job["attempts"] == 1
            detail = (await c.get(f"/api/conversations/{first['conversation_id']}")).json()
            assert detail["job"]["state"] == "completed" and [j["id"] for j in detail["jobs"]] == [first["job_id"]]
            assert detail["jobs"][0]["message_id"] == detail["messages"][0]["id"]
            assert detail["messages"][-1]["content"] == "Hello there."
            assert detail["execution"] == {"mode": "device", "cloud_consent": False, "device_online": True, "cloud_online": False}

            assert (await c.get("/api/jobs/j_missing/events")).status_code == 404
            empty = await c.post("/api/tasks", json={"text": "   "}, headers=H)
            assert empty.status_code == 400 and len(h.store.list_conversations()) == 1    # no empty task left behind
            assert (await c.post("/api/tasks", json={"text": "x"})).status_code == 403    # needs the session header

    run(scenario())


def test_a_pending_approval_survives_a_restart_and_resumes_the_same_job(make_harness):
    h1, _ = make_harness([{"tool_calls": [write("log.txt", "step one\n")]}, {"tool_calls": [delete("junk.txt")]}])
    (h1.workspace / "junk.txt").write_text("junk")

    async def scenario():
        conv = h1.store.create_conversation(str(h1.workspace))
        job_id = h1.submit(conv["id"], "log it, then delete junk.txt")["job_id"]
        await job_in(h1, job_id, "waiting_approval")
        await crash(h1)
        assert jobs.get(h1.store, job_id)["state"] == "waiting_approval"        # the question outlives the worker
        stored = h1.store.query("SELECT * FROM decisions WHERE job_id=?", (job_id,))
        assert [(d["kind"], d["status"]) for d in stored] == [("approval", "pending")]

        h2, p2 = make_harness([{"text": "Removed junk.txt."}])
        assert h2.worker_id != h1.worker_id
        async with client_for(h2) as c:
            detail = (await c.get(f"/api/conversations/{conv['id']}")).json()
            assert detail["job"]["id"] == job_id and detail["job"]["state"] == "waiting_approval"
            card = detail["pending_approvals"][0]
            assert card["tool"] == "delete_path" and card["args"] == {"path": "junk.txt"} and card["live"] is False
            await h2.tick()                                                    # nothing may start without the answer
            assert conv["id"] not in h2.active and (h2.workspace / "junk.txt").exists()
            wrong = await c.post(f"/api/decisions/{card['decision_id']}", json={"decision": "approve", "seen": "0" * 16}, headers=H)
            assert wrong.status_code == 409 and (h2.workspace / "junk.txt").exists()   # approval names what was on screen
            ok = await c.post(f"/api/decisions/{card['decision_id']}", json={"decision": "approve", "seen": card["digest"]}, headers=H)
            assert ok.status_code == 200
            await settle(h2, conv["id"])
            assert (await c.post(f"/api/decisions/{card['decision_id']}", json={"decision": "approve"}, headers=H)).status_code == 404

        job = jobs.get(h2.store, job_id)
        assert job["state"] == "completed" and job["attempts"] == 2 and job["location"] == "device"
        assert not (h2.workspace / "junk.txt").exists()
        assert (h2.workspace / "log.txt").read_text() == "step one\n"
        assert len(actions_of(h2, conv["id"], "write_file")) == 1                # the finished step was not repeated
        assert len(p2.requests) == 1                                           # only the remaining model step ran
        assert [m.role for m in h2.store.get_messages(conv["id"])] == ["user", "assistant", "tool", "assistant", "tool", "assistant"]
        runs = h2.store.list_runs(conv["id"])
        assert [r["status"] for r in runs] == ["interrupted", "completed"] and {r["job_id"] for r in runs} == {job_id}
        notices = [e["message"] for _, e in jobs.events_after(h2.store, job_id, 0) if e["type"] == "notice"]
        assert "Continued on this PC from the last saved step." in notices

    run(scenario())


@pytest.mark.skipif(os.name == "nt", reason="uses POSIX shell syntax (&&, and >> writing plain text)")
def test_a_command_interrupted_mid_run_is_not_run_again(make_harness):
    h1, _ = make_harness([{"tool_calls": [{"name": "run_command", "arguments": {"command": "echo ran >> count.txt && sleep 20"}}]}])

    async def scenario():
        conv = h1.store.create_conversation(str(h1.workspace))
        job_id = h1.submit(conv["id"], "run the counter")["job_id"]
        card = (await until(lambda: pending(h1, conv["id"])))[0]
        assert h1.answer_decision(card["decision_id"], {"decision": "approve"})
        await until(lambda: (h1.workspace / "count.txt").exists())             # the command is running
        await crash(h1)
        assert jobs.get(h1.store, job_id)["state"] == "running"                 # nobody settled it

        h2, p2 = make_harness([{"text": "I could not confirm that the command finished."}])
        await h2.tick()                                                        # the new worker finds the orphaned job
        assert h2.active[conv["id"]].job_id == job_id
        await settle(h2, conv["id"])
        assert jobs.get(h2.store, job_id)["state"] == "completed"
        assert (h2.workspace / "count.txt").read_text() == "ran\n"              # exactly once
        result = tool_messages(h2, conv["id"])[-1]
        assert "[status: interrupted]" in result.content and "It was not run again" in result.content
        assert actions_of(h2, conv["id"], "run_command")[-1]["decision"] == "not_repeated"
        assert "It was not run again" in p2.requests[-1]["messages"][-1].content   # the model is told, and says so
        assert not pending(h2, conv["id"])

    run(scenario())


def test_a_question_is_stored_and_its_answer_resumes_the_same_job(make_harness):
    ask = {"tool_calls": [{"name": "ask_user", "arguments": {"question": "Which day works for the review?",
                                                             "options": ["Thursday", "Friday"]}}]}
    h, p = make_harness([ask, {"text": "Booked the review for Friday."}])

    async def scenario():
        async with client_for(h) as c:
            task = (await c.post("/api/tasks", json={"text": "book the review"}, headers=H)).json()
            await job_in(h, task["job_id"], "waiting_input")
            detail = (await c.get(f"/api/conversations/{task['conversation_id']}")).json()
            card = detail["pending_approvals"][0]
            assert card["kind"] == "question" and card["live"] is True
            assert card["payload"] == {"question": "Which day works for the review?", "options": ["Thursday", "Friday"]}
            history = (await c.get("/api/history?filter=waiting")).json()["tasks"]
            assert [t["id"] for t in history] == [task["conversation_id"]] and history[0]["waiting"].startswith("Needs your answer")
            assert (await c.post(f"/api/decisions/{card['decision_id']}", json={"text": "   "}, headers=H)).status_code == 400
            assert (await c.post(f"/api/decisions/{card['decision_id']}", json={"text": "Friday"}, headers=H)).status_code == 200
            await settle(h, task["conversation_id"])
        job = jobs.get(h.store, task["job_id"])
        assert job["state"] == "completed" and job["attempts"] == 1
        assert "The user answered: Friday" in tool_messages(h, task["conversation_id"])[0].content
        assert "The user answered: Friday" in p.requests[-1]["messages"][-1].content
        row = h.store.one("SELECT * FROM decisions WHERE job_id=?", (task["job_id"],))
        assert row["status"] == "answered" and json.loads(row["answer"]) == {"text": "Friday"}
        assert h.store.one("SELECT COUNT(*) AS n FROM notifications WHERE kind='needs_you'")["n"] == 1

    run(scenario())


def test_a_question_asked_before_a_restart_is_answered_after_it(make_harness):
    ask = {"tool_calls": [{"name": "ask_user", "arguments": {"question": "Which day works for the review?"}}]}
    h1, _ = make_harness([ask])

    async def scenario():
        conv = h1.store.create_conversation(str(h1.workspace))
        job_id = h1.submit(conv["id"], "book the review")["job_id"]
        await job_in(h1, job_id, "waiting_input")
        await crash(h1)
        h2, p2 = make_harness([{"text": "Booked the review for Friday."}])
        async with client_for(h2) as c:
            card = (await c.get(f"/api/conversations/{conv['id']}")).json()["pending_approvals"][0]
            assert card["kind"] == "question" and card["live"] is False
            assert (await c.post(f"/api/decisions/{card['decision_id']}", json={"text": "Friday"}, headers=H)).status_code == 200
            await settle(h2, conv["id"])
        job = jobs.get(h2.store, job_id)
        assert job["state"] == "completed" and job["attempts"] == 2
        assert "The user answered: Friday" in tool_messages(h2, conv["id"])[0].content
        assert h2.store.one("SELECT COUNT(*) AS n FROM decisions WHERE job_id=?", (job_id,))["n"] == 1   # asked once
        assert len(p2.requests) == 1

    run(scenario())


SLOW_STEPS = [
    {"text": "Working on one.", "delay": 0.02, "chunk": 4, "tool_calls": [write("f1.txt")]},
    {"text": "Working on two.", "delay": 0.02, "chunk": 4, "tool_calls": [write("f2.txt")]},
    {"text": "Working on three.", "delay": 0.02, "chunk": 4, "tool_calls": [write("f3.txt")]},
    {"text": "All three files are written."},
]


def test_stop_prevents_every_later_tool_call(make_harness):
    h, p = make_harness(SLOW_STEPS)

    async def scenario():
        async with client_for(h) as c:
            task = (await c.post("/api/tasks", json={"text": "write three files"}, headers=H)).json()
            await until(lambda: (h.workspace / "f1.txt").exists())
            stopped = (await c.post(f"/api/jobs/{task['job_id']}/stop", json={}, headers=H)).json()
            assert stopped["ok"] is True
            await settle(h, task["conversation_id"])
            events = events_of((await c.get(f"/api/jobs/{task['job_id']}/events")).text)
            assert events[-1]["type"] == "run_finished" and events[-1]["status"] == "cancelled"
            assert (await c.post(f"/api/jobs/{task['job_id']}/stop", json={}, headers=H)).json()["ok"] is False
            assert (await c.post(f"/api/jobs/{task['job_id']}/explode", json={}, headers=H)).status_code == 400
        job = jobs.get(h.store, task["job_id"])
        assert job["state"] == "cancelled" and job["reason"] == "stopped by the user"
        assert not (h.workspace / "f2.txt").exists() and not (h.workspace / "f3.txt").exists()
        assert len(actions_of(h, task["conversation_id"], "write_file")) == 1
        assert len(p.requests) <= 2
        await h.tick()                                                         # a stopped job is never picked up again
        assert task["conversation_id"] not in h.active

    run(scenario())


def test_pause_then_resume_continues_the_same_job(make_harness):
    h, p = make_harness(SLOW_STEPS)

    async def scenario():
        async with client_for(h) as c:
            task = (await c.post("/api/tasks", json={"text": "write three files"}, headers=H)).json()
            cid, job_id = task["conversation_id"], task["job_id"]
            await until(lambda: (h.workspace / "f1.txt").exists())
            assert (await c.post(f"/api/jobs/{job_id}/pause", json={}, headers=H)).json()["ok"] is True
            await settle(h, cid)
            paused = jobs.get(h.store, job_id)
            assert paused["state"] == "paused" and paused["reason"] == "paused by you" and paused["owner"] is None
            assert not (h.workspace / "f3.txt").exists()                       # it stopped after the step in progress
            written = len(actions_of(h, cid, "write_file"))
            await h.tick()
            assert cid not in h.active                                         # a paused job waits for the user
            stream = events_of((await c.get(f"/api/jobs/{job_id}/events")).text)   # the stream ends while paused
            assert [e["state"] for e in stream if e["type"] == "job_state"][-1] == "paused"

            resumed = (await c.post(f"/api/jobs/{job_id}/resume", json={}, headers=H)).json()
            assert resumed["ok"] is True
            await settle(h, cid)
        job = jobs.get(h.store, job_id)
        assert job["state"] == "completed" and job["attempts"] == 2
        assert all((h.workspace / f"f{n}.txt").exists() for n in (1, 2, 3))
        paths = [json.loads(a["args"])["path"] for a in actions_of(h, cid, "write_file")]
        assert sorted(paths) == ["f1.txt", "f2.txt", "f3.txt"] and written in (1, 2)   # no step ran twice
        assert h.store.one("SELECT COUNT(*) AS n FROM jobs WHERE conversation_id=?", (cid,))["n"] == 1

    run(scenario())
