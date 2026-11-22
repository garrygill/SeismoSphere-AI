"""External actions: preview before sending, receipts, drafts when nothing is connected,
and never repeating an action whose outcome is unknown."""

import json

import pytest

from conftest import run, tool_messages
from feura import integrations, jobs
from support import SmtpStub, crash, job_in, pending, settle, until
from test_server import H, client_for

BODY = "Hi Dana,\nThe budget is ready for your review.\n"
SEND = {"tool_calls": [{"name": "send_email", "arguments": {"to": ["dana@example.test"], "subject": "Budget review", "body": BODY}}]}


@pytest.fixture
def smtp():
    stub = SmtpStub()
    yield stub
    stub.close()


def connect(h, stub):
    return integrations.add_email(h.store, address="me@example.test", host="127.0.0.1", port=stub.port, security="none-no-auth")


def offered(provider, index=0):
    return [t["name"] for t in provider.requests[index]["tools"]]


def test_an_email_is_previewed_sent_only_after_approval_and_leaves_a_receipt(make_harness, smtp):
    h, p = make_harness([SEND, {"text": "Sent the budget email to Dana."}])
    connect(h, smtp)

    async def scenario():
        async with client_for(h) as c:
            assert (await c.get("/api/status")).json()["email_connected"] is True
            task = (await c.post("/api/tasks", json={"text": "email Dana about the budget"}, headers=H)).json()
            cid, job_id = task["conversation_id"], task["job_id"]
            await job_in(h, job_id, "waiting_approval")
            card = (await c.get(f"/api/conversations/{cid}")).json()["pending_approvals"][0]
            # The card shows the exact message: sending account, recipient, subject, body, attachments.
            assert card["tool"] == "send_email" and card["risk"] == "external" and card["kind"] == "approval"
            assert card["args"] == {"from": "default account", "to": ["dana@example.test"], "cc": [], "subject": "Budget review",
                                    "body": BODY, "attachments": []}
            assert card["reason"] == "send an email from me@example.test to dana@example.test"
            assert smtp.messages == []                                            # nothing left before the user said yes
            assert h.store.one("SELECT COUNT(*) AS n FROM operations")["n"] == 0
            ok = await c.post(f"/api/decisions/{card['decision_id']}", json={"decision": "approve", "seen": card["digest"]}, headers=H)
            assert ok.status_code == 200
            await settle(h, cid)
            detail = (await c.get(f"/api/conversations/{cid}")).json()

        assert len(smtp.messages) == 1 and smtp.recipients == ["dana@example.test"]
        assert "Subject: Budget review" in smtp.messages[0] and "The budget is ready for your review." in smtp.messages[0]
        op = h.store.one("SELECT * FROM operations WHERE job_id=?", (job_id,))
        receipt = json.loads(op["receipt"])
        assert op["status"] == "confirmed" and op["tool"] == "send_email" and op["id"].startswith(f"op_{job_id}_")
        assert receipt["accepted"] == ["dana@example.test"] and receipt["refused"] == [] and receipt["provider"] == "127.0.0.1"
        assert receipt["message_id"] == f"<{op['id']}@feura.local>" and f"Message-ID: <{op['id']}@feura.local>" in smtp.messages[0]
        assert detail["operations"][0]["status"] == "confirmed" and detail["operations"][0]["receipt"]["accepted"] == ["dana@example.test"]
        assert "Sent. 127.0.0.1 accepted the message for dana@example.test" in tool_messages(h, cid)[0].content
        assert "send_email" in offered(p) and jobs.get(h.store, job_id)["state"] == "completed"

    run(scenario())


def test_without_a_connected_account_nothing_is_sent_and_the_reply_is_a_draft(make_harness, smtp):
    h, p = make_harness([SEND, {"text": "Draft\n\nHi Dana,\nThe budget is ready for your review."}])

    async def scenario():
        async with client_for(h) as c:
            assert (await c.get("/api/status")).json()["email_connected"] is False
            accounts = (await c.get("/api/integrations")).json()
            assert accounts["accounts"] == [] and accounts["available"][0]["connected"] is False
            task = (await c.post("/api/tasks", json={"text": "email Dana about the budget"}, headers=H)).json()
            await settle(h, task["conversation_id"])
            detail = (await c.get(f"/api/conversations/{task['conversation_id']}")).json()
        cid = task["conversation_id"]
        assert "send_email" not in offered(p)                                    # the model is not even offered it
        blocked = tool_messages(h, cid)[0]
        assert "[status: blocked]" in blocked.content and "no email account is connected" in blocked.content
        assert detail["pending_approvals"] == [] and detail["operations"] == []
        assert h.store.one("SELECT COUNT(*) AS n FROM operations")["n"] == 0 and smtp.messages == []
        assert detail["messages"][-1]["content"].startswith("Draft")
        assert "Say \"sent\" only after send_email returned a receipt" in h.store.get_conversation(cid)["system_prompt"]

    run(scenario())


def test_a_declined_email_is_not_sent(make_harness, smtp):
    h, _ = make_harness([SEND, {"text": "I did not send it."}])
    connect(h, smtp)

    async def scenario():
        conv = h.store.create_conversation(str(h.workspace))
        job_id = h.submit(conv["id"], "email Dana")["job_id"]
        card = (await until(lambda: pending(h, conv["id"])))[0]
        assert h.answer_decision(card["decision_id"], {"decision": "deny"})
        await settle(h, conv["id"])
        assert smtp.messages == [] and h.store.one("SELECT COUNT(*) AS n FROM operations")["n"] == 0
        assert "[status: denied]" in tool_messages(h, conv["id"])[0].content
        assert jobs.get(h.store, job_id)["state"] == "completed"

    run(scenario())


def test_a_send_the_server_never_confirmed_is_reported_as_unknown(make_harness, smtp):
    smtp.mode = "drop"
    h, p = make_harness([SEND, {"text": "I could not confirm whether the email went out."}])
    connect(h, smtp)

    async def scenario():
        conv = h.store.create_conversation(str(h.workspace))
        job_id = h.submit(conv["id"], "email Dana")["job_id"]
        card = (await until(lambda: pending(h, conv["id"])))[0]
        assert h.answer_decision(card["decision_id"], {"decision": "approve"})
        await settle(h, conv["id"])
        op = h.store.one("SELECT * FROM operations WHERE job_id=?", (job_id,))
        assert op["status"] == "unknown" and len(smtp.messages) == 1               # offered once, never retried
        result = tool_messages(h, conv["id"])[0]
        assert result.is_error and "may or may not have been sent" in result.content and "Do NOT send it again" in result.content
        assert "may or may not have been sent" in p.requests[-1]["messages"][-1].content

    run(scenario())


@pytest.mark.parametrize("choice,total_sent,final", [("done", 1, "confirmed"), ("skip", 1, "unknown"), ("retry", 2, "confirmed")])
def test_an_interrupted_send_is_reconciled_before_anything_is_repeated(make_harness, smtp, choice, total_sent, final):
    smtp.mode = "hang"
    h1, _ = make_harness([SEND])
    connect(h1, smtp)

    async def scenario():
        conv = h1.store.create_conversation(str(h1.workspace))
        cid = conv["id"]
        job_id = h1.submit(cid, "email Dana")["job_id"]
        card = (await until(lambda: pending(h1, cid)))[0]
        assert h1.answer_decision(card["decision_id"], {"decision": "approve"})
        await until(lambda: smtp.messages)                                       # the message reached the server...
        await crash(h1)                                                          # ...and the worker died before any answer
        smtp.release.set()
        op = h1.store.one("SELECT * FROM operations WHERE job_id=?", (job_id,))
        assert op["status"] == "started"
        smtp.mode = "ok"

        h2, p2 = make_harness([{"text": "Here is where the email stands."}])
        await h2.tick()
        await job_in(h2, job_id, "waiting_approval")
        assert len(smtp.messages) == 1                                           # not sent again on resume
        async with client_for(h2) as c:
            card = (await c.get(f"/api/conversations/{cid}")).json()["pending_approvals"][0]
            assert card["kind"] == "uncertain" and card["tool"] == "send_email"
            assert card["payload"]["operation"] == op["id"] and "email to dana@example.test" in card["payload"]["summary"]
            assert "127.0.0.1 cannot confirm it" in card["reason"]
            assert h2.store.get("operations", op["id"])["status"] == "unknown"
            assert (await c.post(f"/api/decisions/{card['decision_id']}", json={"choice": "again"}, headers=H)).status_code == 400
            assert (await c.post(f"/api/decisions/{card['decision_id']}", json={"choice": choice}, headers=H)).status_code == 200
            await settle(h2, cid)

        assert len(smtp.messages) == total_sent
        assert h2.store.get("operations", op["id"])["status"] == final
        assert h2.store.one("SELECT COUNT(*) AS n FROM operations WHERE job_id=?", (job_id,))["n"] == 1   # one action, one record
        said = tool_messages(h2, cid)[0].content
        if choice == "done":
            assert "The user confirmed this already went through" in said
            assert json.loads(h2.store.get("operations", op["id"])["receipt"]) == {"confirmed_by": "user"}
        elif choice == "skip":
            assert "[status: unknown]" in said and "chose not to repeat it" in said
        else:
            assert "Sent. 127.0.0.1 accepted the message" in said
            ids = [line for message in smtp.messages for line in message.splitlines() if line.startswith("Message-ID:")]
            assert len(set(ids)) == 1                                            # the same id, so a provider can de-duplicate
        job = jobs.get(h2.store, job_id)
        assert job["state"] == "completed" and job["attempts"] == 2 and len(p2.requests) == 1

    run(scenario())


def test_a_confirmed_send_is_never_repeated_by_a_later_attempt(make_harness, smtp):
    """The worker dies after the server accepted the message but before the
    result was stored. The next attempt sees the receipt and does not send."""
    h1, _ = make_harness([SEND])
    connect(h1, smtp)

    async def scenario():
        conv = h1.store.create_conversation(str(h1.workspace))
        cid = conv["id"]
        job_id = h1.submit(cid, "email Dana")["job_id"]
        card = (await until(lambda: pending(h1, cid)))[0]
        assert h1.answer_decision(card["decision_id"], {"decision": "approve"})
        await until(lambda: tool_messages(h1, cid))
        await settle(h1, cid)
        op = h1.store.one("SELECT * FROM operations WHERE job_id=?", (job_id,))
        assert op["status"] == "confirmed" and len(smtp.messages) == 1
        # Put the job back to where it was just before the result was written.
        h1.store.execute("DELETE FROM messages WHERE conversation_id=? AND role='tool'", (cid,))
        h1.store.execute("DELETE FROM messages WHERE conversation_id=? AND role='assistant' AND tool_calls IS NULL", (cid,))
        jobs.set_state(h1.store, job_id, "running")
        h1.store.update("jobs", job_id, finished_at=None)
        jobs.retire_worker(h1.store, h1.worker_id)

        h2, _ = make_harness([{"text": "The email to Dana was sent."}])
        await h2.tick()
        await settle(h2, cid)
        assert len(smtp.messages) == 1 and not pending(h2, cid)
        assert "This was already completed" in tool_messages(h2, cid)[0].content
        assert jobs.get(h2.store, job_id)["state"] == "completed"

    run(scenario())


def test_a_permission_for_named_recipients_does_not_cover_a_new_one(make_harness, smtp):
    both = {"tool_calls": [{"name": "send_email", "arguments": {"to": ["dana@example.test", "eve@example.test"],
                                                                "subject": "Budget review", "body": BODY}}]}
    h, _ = make_harness([SEND, both, {"text": "Dana has it; Eve was not sent anything."}])
    connect(h, smtp)

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            scope = {"email": {"send": True, "recipients": ["Dana@Example.test"]}, "limits": {"minutes": 10, "actions": 5}}
            started = (await c.post(f"/api/conversations/{cid}/permission", headers=H,
                                    json={"confirm": "allow_and_start", "text": "Send Dana the budget", "scope": scope})).json()
            card = (await until(lambda: pending(h, cid)))[0]
            assert len(smtp.messages) == 1 and smtp.recipients == ["dana@example.test"]   # covered: sent without asking
            assert card["kind"] == "scope" and card["payload"]["missing"] == "a new recipient: eve@example.test"
            assert card["args"]["to"] == ["dana@example.test", "eve@example.test"]
            await c.post(f"/api/decisions/{card['decision_id']}", json={"decision": "deny"}, headers=H)
            await settle(h, cid)
        assert len(smtp.messages) == 1 and "eve@example.test" not in smtp.recipients
        states = [o["status"] for o in h.store.query("SELECT status FROM operations WHERE job_id=? ORDER BY created_at", (started["job_id"],))]
        assert states == ["confirmed"]

    run(scenario())
