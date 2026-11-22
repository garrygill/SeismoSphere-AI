"""Attachments, checklist state, retry and the rule-based scripted provider."""

import asyncio

import pytest

from conftest import drive, make_pdf, of_type, run
from feura.checklist import count_tasks, toggle_task
from feura.context import display_text, expand_attachments
from test_server import H, client_for, events_of

MARKER = "Turn [[file:attachments/Meeting notes.txt|Meeting notes.txt]] into a checklist."
CHECKLIST = "# Meeting checklist\n\n- [ ] Confirm the launch date\n- [ ] Send the revised timeline\n- [ ] Schedule the next check-in\n"
RULES = {"rules": [
    {"when": "checklist", "steps": [
        {"tool_calls": [{"name": "read_file", "arguments": {"path": "{attachment}"}}]},
        {"text": CHECKLIST},
    ]},
    {"when": "flaky", "steps": [{"error": "connection refused", "times": 1}, {"text": "Worked on the second try."}]},
    {"when": "", "steps": [{"text": "Default answer."}]},
]}


def test_checklist_helpers():
    assert count_tasks(CHECKLIST) == (0, 3)
    ticked = toggle_task(CHECKLIST, 1, True)
    assert "- [x] Send the revised timeline" in ticked and count_tasks(ticked) == (1, 3)
    assert toggle_task(ticked, 1, False) == CHECKLIST
    assert toggle_task(ticked, 1, True) == ticked                       # idempotent
    with pytest.raises(IndexError):
        toggle_task(CHECKLIST, 3, True)
    assert count_tasks("no tasks here\n- plain bullet") == (0, 0)


def test_attachment_marker_forms():
    assert display_text(MARKER) == "Turn Meeting notes.txt into a checklist."
    assert expand_attachments(MARKER) == ('Turn the attached file "Meeting notes.txt" (workspace path: '
                                          '"attachments/Meeting notes.txt") into a checklist.')
    assert expand_attachments("no marker [here]") == "no marker [here]"


def test_attached_file_is_read_by_the_agent(make_harness):
    h, provider = make_harness(RULES)
    (h.workspace / "attachments").mkdir()
    (h.workspace / "attachments" / "Meeting notes.txt").write_text("Launch date TBD. Timeline changed.\n")
    conv = h.store.create_conversation(str(h.workspace))
    run_obj, events = run(drive(h, conv["id"], MARKER))
    assert run_obj.status == "completed" and not of_type(events, "approval_required")
    call = of_type(events, "tool_call")[0]
    assert call["tool"] == "read_file" and call["args"]["path"] == "attachments/Meeting notes.txt"
    assert of_type(events, "tool_result")[0]["ok"]
    assert "Launch date TBD" in provider.requests[-1]["messages"][-1].content       # the model saw the real file
    assert 'the attached file "Meeting notes.txt"' in provider.requests[0]["messages"][-1].content
    stored = h.store.get_messages(conv["id"])
    assert stored[0].content == MARKER                                               # the marker itself is what is stored
    assert h.store.get_conversation(conv["id"])["title"] == "Turn Meeting notes.txt into a checklist."
    assert of_type(events, "assistant_message")[-1]["text"] == CHECKLIST
    assert "task items" in h.store.get_conversation(conv["id"])["system_prompt"]


def test_attach_endpoint(make_harness):
    h, _ = make_harness()

    async def scenario():
        async with client_for(h) as c:
            ok = await c.post("/api/attachments?name=Meeting notes.txt", content=b"Agenda\n- launch\n", headers=H)
            assert ok.status_code == 200 and ok.json() == {"name": "Meeting notes.txt", "path": "attachments/Meeting notes.txt", "size": 16}
            assert (h.workspace / "attachments" / "Meeting notes.txt").read_text() == "Agenda\n- launch\n"
            same = (await c.post("/api/attachments?name=Meeting notes.txt", content=b"Agenda\n- launch\n", headers=H)).json()
            assert same["name"] == "Meeting notes.txt"                               # identical file: reused
            again = (await c.post("/api/attachments?name=Meeting notes.txt", content=b"second", headers=H)).json()
            assert again["name"] == "Meeting notes (2).txt"                          # different content: never overwrites
            assert sorted(p.name for p in (h.workspace / "attachments").iterdir()) == ["Meeting notes (2).txt", "Meeting notes.txt"]
            odd = (await c.post("/api/attachments?name=../../evil[1]|x.txt", content=b"hi", headers=H)).json()
            assert odd["path"].startswith("attachments/") and not any(ch in odd["name"] for ch in "[]|/\\")
            pdf = await c.post("/api/attachments?name=report.pdf", content=make_pdf(["First page text.", "Second page."]), headers=H)
            assert pdf.json()["name"] == "report.pdf" and pdf.json()["path"] == "attachments/report.pdf.txt"
            extracted = (h.workspace / "attachments" / "report.pdf.txt").read_text()
            assert "[p. 1]" in extracted and "Second page." in extracted
            assert (await c.post("/api/attachments?name=photo.png", content=b"\x89PNG\x00\x00data", headers=H)).status_code == 415
            assert not (h.workspace / "attachments" / "photo.png").exists()
            assert (await c.post("/api/attachments?name=empty.txt", content=b"", headers=H)).status_code == 400
            scanned = await c.post("/api/attachments?name=scan.pdf", content=make_pdf([""]), headers=H)
            assert scanned.status_code == 422 and "OCR" in scanned.json()["error"]
            assert (await c.post("/api/attachments?name=a.txt", content=b"x")).status_code == 403   # needs the session header

    run(scenario())


def test_checklist_state_is_stored_and_reaches_the_model(make_harness):
    h, provider = make_harness(RULES)
    (h.workspace / "attachments").mkdir()
    (h.workspace / "attachments" / "Meeting notes.txt").write_text("notes\n")

    async def scenario():
        async with client_for(h) as c:
            conv = (await c.post("/api/conversations", json={}, headers=H)).json()
            started = (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": MARKER}, headers=H)).json()
            await c.get(f"/api/runs/{started['run_id']}/events")
            detail = (await c.get(f"/api/conversations/{conv['id']}")).json()
            reply = [m for m in detail["messages"] if m["role"] == "assistant"][-1]
            assert reply["content"] == CHECKLIST
            epoch = h.store.get_conversation(conv["id"])["epoch"]

            done = await c.patch(f"/api/messages/{reply['id']}/tasks", json={"index": 1, "checked": True}, headers=H)
            assert done.json() == {"done": 1, "total": 3}
            assert "- [x] Send the revised timeline" in h.store.get_message(reply["id"])["content"]
            assert h.store.get_conversation(conv["id"])["epoch"] == epoch + 1        # edited history: new epoch
            assert (await c.patch(f"/api/messages/{reply['id']}/tasks", json={"index": 9, "checked": True}, headers=H)).status_code == 404
            user_id = detail["messages"][0]["id"]
            assert (await c.patch(f"/api/messages/{user_id}/tasks", json={"index": 0, "checked": True}, headers=H)).status_code == 404
            assert (await c.patch(f"/api/messages/{reply['id']}/tasks", json={"index": 0, "checked": True})).status_code == 403

            follow = (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "what is left?"}, headers=H)).json()
            await c.get(f"/api/runs/{follow['run_id']}/events")
            seen = [m.content for m in provider.requests[-1]["messages"] if m.role == "assistant"][-1]
            assert "- [x] Send the revised timeline" in seen                          # the model sees the ticked item
            reloaded = (await c.get(f"/api/conversations/{conv['id']}")).json()
            assert "- [x] Send" in [m for m in reloaded["messages"] if m["id"] == reply["id"]][0]["content"]

    run(scenario())


def test_checklist_cannot_change_while_a_request_is_running(make_harness):
    h, _ = make_harness([{"text": CHECKLIST}, {"text": "slow " * 60, "delay": 0.03, "chunk": 5}])

    async def scenario():
        async with client_for(h) as c:
            conv = (await c.post("/api/conversations", json={}, headers=H)).json()
            first = (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "make a list"}, headers=H)).json()
            await c.get(f"/api/runs/{first['run_id']}/events")
            reply = [m for m in (await c.get(f"/api/conversations/{conv['id']}")).json()["messages"] if m["role"] == "assistant"][0]
            second = (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "talk"}, headers=H)).json()
            busy = await c.patch(f"/api/messages/{reply['id']}/tasks", json={"index": 0, "checked": True}, headers=H)
            assert busy.status_code == 409 and "- [ ] Confirm" in h.store.get_message(reply["id"])["content"]
            await c.post(f"/api/runs/{second['run_id']}/cancel", json={}, headers=H)
            await c.get(f"/api/runs/{second['run_id']}/events")

    run(scenario())


def test_retry_reuses_the_request_instead_of_duplicating_it(make_harness):
    h, provider = make_harness(RULES)

    async def scenario():
        async with client_for(h) as c:
            conv = (await c.post("/api/conversations", json={}, headers=H)).json()
            assert (await c.post(f"/api/conversations/{conv['id']}/retry", json={}, headers=H)).status_code == 400   # nothing yet
            started = (await c.post(f"/api/conversations/{conv['id']}/messages", json={"text": "a flaky request"}, headers=H)).json()
            failed = events_of((await c.get(f"/api/runs/{started['run_id']}/events")).text)[-1]
            assert failed["status"] == "failed" and "connection refused" in failed["reason"]
            again = await c.post(f"/api/conversations/{conv['id']}/retry", json={}, headers=H)
            assert again.status_code == 200
            done = events_of((await c.get(f"/api/runs/{again.json()['run_id']}/events")).text)
            assert done[-1]["status"] == "completed"
            detail = (await c.get(f"/api/conversations/{conv['id']}")).json()
            assert [m["role"] for m in detail["messages"]] == ["user", "assistant"]   # one request, one answer
            assert detail["messages"][1]["content"] == "Worked on the second try."
            assert [r["status"] for r in detail["runs"]] == ["failed", "completed"]

    run(scenario())


def test_retry_after_a_partial_answer_adds_a_continue_notice(make_harness):
    h, provider = make_harness([{"text": "word " * 80, "delay": 0.02, "chunk": 5}, {"text": "Finished properly."}])
    conv = h.store.create_conversation(str(h.workspace))

    def stop_early(event, run_obj):
        if event["type"] == "assistant_delta" and len(run_obj.events) > 10:
            run_obj.cancel()

    first, _ = run(drive(h, conv["id"], "write a lot", on_event=stop_early))
    assert first.status == "cancelled"

    async def retry():
        run_obj = h.start_run(conv["id"], "", retry=True)
        await asyncio.wait_for(run_obj.task, 20)
        return run_obj

    second = run(retry())
    assert second.status == "completed"
    roles = [(m.role, m.content[:14]) for m in h.store.get_messages(conv["id"])]
    assert [r for r, _ in roles] == ["user", "assistant", "user", "assistant"]
    assert roles[2][1].startswith("[feura notice")                                   # harness note, not a user message
    assert provider.requests[-1]["messages"][-1].role == "user"                       # never ends on an assistant turn


def test_attachment_names_with_parentheses_still_resolve(make_harness):
    h, provider = make_harness(RULES)
    (h.workspace / "attachments").mkdir()
    (h.workspace / "attachments" / "Meeting notes (2).txt").write_text("second copy\n")
    conv = h.store.create_conversation(str(h.workspace))
    _, events = run(drive(h, conv["id"], "Turn [[file:attachments/Meeting notes (2).txt|Meeting notes (2).txt]] into a checklist."))
    result = of_type(events, "tool_result")[0]
    assert result["ok"] and of_type(events, "tool_call")[0]["args"]["path"] == "attachments/Meeting notes (2).txt"
