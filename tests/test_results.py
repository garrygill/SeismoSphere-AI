"""Results kept with a task: editable checklists and documents with reviewable edits and versions."""

from conftest import run
from feura import artifacts
from support import settle
from test_server import H, client_for, events_of

CHECKLIST = "# Meeting checklist\n\n- [ ] Confirm the launch date\n- [ ] Send the revised timeline\n- [ ] Schedule the next check-in\n"
REVISED = ("Here is the list with the venue added.\n\n# Meeting checklist\n\n- [ ] Confirm the launch date\n"
           "- [ ] Send the revised timeline\n- [ ] Schedule the next check-in\n- [ ] Book the venue\n")


def save(title, content, note=""):
    return {"tool_calls": [{"name": "save_document", "arguments": {"title": title, "content": content, "note": note}}]}


async def ask(c, h, cid, text):
    started = (await c.post(f"/api/conversations/{cid}/messages", json={"text": text}, headers=H)).json()
    await settle(h, cid)
    return started


def test_a_checklist_can_be_edited_extended_and_downloaded(make_harness):
    h, _ = make_harness([{"text": CHECKLIST}])

    async def scenario():
        async with client_for(h) as c:
            task = (await c.post("/api/tasks", json={"text": "make a meeting checklist"}, headers=H)).json()
            await settle(h, task["conversation_id"])
            saved = (await c.get(f"/api/conversations/{task['conversation_id']}")).json()["artifacts"][0]
            base = f"/api/artifacts/{saved['id']}"
            assert saved["kind"] == "checklist" and saved["version"] == 1 and saved["proposal"] is None
            assert all(i["by"] == "feura" and i["user_edited_at"] is None for i in saved["content"])

            edited = (await c.patch(f"{base}/items/i1", json={"text": "  Confirm the   launch date with Dana "}, headers=H)).json()
            assert edited["item"]["text"] == "Confirm the launch date with Dana" and edited["item"]["user_edited_at"]
            assert edited["artifact"]["content"][0]["text"] == "Confirm the launch date with Dana"
            assert (await c.patch(f"{base}/items/i1", json={"text": "   "}, headers=H)).status_code == 400
            owned = (await c.patch(f"{base}/items/i2", json={"owner": "Sam", "due": "Friday", "done": True}, headers=H)).json()["item"]
            assert (owned["owner"], owned["due"], owned["done"]) == ("Sam", "Friday", True)

            added = (await c.post(f"{base}/items", json={"text": "Book the room"}, headers=H)).json()
            assert added["item"]["id"] == "i4" and added["item"]["by"] == "user" and added["item"]["done"] is False
            assert (await c.post(f"{base}/items", json={"text": " "}, headers=H)).status_code == 400
            removed = await c.request("DELETE", f"{base}/items/i3", headers=H)
            assert [i["id"] for i in removed.json()["artifact"]["content"]] == ["i1", "i2", "i4"]
            assert (await c.request("DELETE", f"{base}/items/i3", headers=H)).status_code == 404
            assert (await c.request("DELETE", f"{base}/items/i1")).status_code == 403          # needs the session header

            stored = artifacts.get(h.store, saved["id"])                         # what the database holds now
            assert [(i["id"], i["text"], i["done"]) for i in stored["content"]] == [
                ("i1", "Confirm the launch date with Dana", False), ("i2", "Send the revised timeline", True),
                ("i4", "Book the room", False)]
            fetched = (await c.get(base)).json()
            assert fetched["content"] == stored["content"]
            file = await c.get(f"{base}/download")
            assert file.headers["content-disposition"] == 'attachment; filename="Meeting checklist.md"'
            assert file.headers["content-type"].startswith("text/markdown")
            assert file.text == ("# Meeting checklist\n\n- [ ] Confirm the launch date with Dana\n"
                                 "- [x] Send the revised timeline (owner: Sam) (due: Friday)\n- [ ] Book the room\n")
            assert (await c.get("/api/artifacts/a_missing")).status_code == 404
            listed = (await c.get("/api/checklists")).json()["checklists"]
            assert [(x["id"], x["title"]) for x in listed] == [(saved["id"], "Meeting checklist")]

    run(scenario())


def test_a_revised_checklist_keeps_ticks_and_earlier_versions(make_harness):
    h, provider = make_harness([{"text": CHECKLIST}, {"text": REVISED}, {"text": "Two items are open."}])

    async def scenario():
        async with client_for(h) as c:
            task = (await c.post("/api/tasks", json={"text": "make a meeting checklist"}, headers=H)).json()
            cid = task["conversation_id"]
            await settle(h, cid)
            first = (await c.get(f"/api/conversations/{cid}")).json()
            aid = first["artifacts"][0]["id"]
            assert first["messages"][-1]["content"] == f"[[artifact:{aid}#1]]"
            await c.patch(f"/api/artifacts/{aid}/items/i2", json={"done": True}, headers=H)

            await ask(c, h, cid, "add booking the venue")                         # the follow-up revises, it does not replace
            second = (await c.get(f"/api/conversations/{cid}")).json()
            assert len(second["artifacts"]) == 1 and second["artifacts"][0]["version"] == 2
            current = second["artifacts"][0]["content"]
            assert [i["text"] for i in current] == ["Confirm the launch date", "Send the revised timeline",
                                                   "Schedule the next check-in", "Book the venue"]
            assert [i["done"] for i in current] == [False, True, False, False]   # the tick survived the revision
            assert second["messages"][-1]["content"] == f"Here is the list with the venue added.\n\n[[artifact:{aid}#2]]"
            assert [v["version"] for v in second["artifacts"][0]["versions"]] == [1, 2]

            earlier = (await c.get(f"/api/artifacts/{aid}?version=1")).json()     # the original is still there
            assert earlier["version"] == 1 and earlier["current"] == 2 and len(earlier["content"]) == 3
            assert (await c.get(f"/api/artifacts/{aid}?version=7")).status_code == 404

            await ask(c, h, cid, "what is still open?")
            seen = [m.content for m in provider.requests[-1]["messages"] if m.role == "assistant"]
            assert "- [x] Send the revised timeline" in seen[-1] and "- [ ] Book the venue" in seen[-1]
            assert "an earlier version of the checklist" in seen[0] and "- [ ]" not in seen[0]   # shown in full once
            assert all("[[artifact:" not in text for text in seen)

            restored = (await c.post(f"/api/artifacts/{aid}/restore", json={"version": 1}, headers=H)).json()["artifact"]
            assert restored["version"] == 3 and len(restored["content"]) == 3
            assert restored["versions"][-1]["note"] == "restored version 1" and restored["versions"][-1]["author"] == "user"
            assert (await c.post(f"/api/artifacts/{aid}/restore", json={"version": 42}, headers=H)).status_code == 404

    run(scenario())


def test_an_edit_to_a_document_is_reviewed_before_it_replaces_the_original(make_harness):
    march = "The launch is planned for March.\nWe are on track."
    april = "The launch is planned for April.\nWe are on track."
    may = "The launch is planned for May.\nWe are on track."
    h, _ = make_harness([
        save("Launch update", march), {"text": "I saved the update."},
        save("Launch update", april, "moved the date to April"), {"text": "I suggested an edit."},
        save("Launch update", may, "moved the date to May"), {"text": "I suggested another edit."},
        save("Launch update", may + "\nMore soon.", "added a closing line"), {"text": "And one more."},
        save("Launch update", "Rewritten from scratch.", "a different idea"), {"text": "Replaced my suggestion."},
    ])

    async def scenario():
        async with client_for(h) as c:
            task = (await c.post("/api/tasks", json={"text": "write a launch update"}, headers=H)).json()
            cid = task["conversation_id"]
            await settle(h, cid)
            events = events_of((await c.get(f"/api/jobs/{task['job_id']}/events")).text)
            created = [e for e in events if e["type"] == "artifact"][0]
            assert created["kind"] == "document" and created["change"] == "created"
            doc = (await c.get(f"/api/conversations/{cid}")).json()["artifacts"][0]
            aid, base = doc["id"], f"/api/artifacts/{doc['id']}"
            assert (doc["title"], doc["content"], doc["version"], doc["proposal"]) == ("Launch update", march, 1, None)

            await ask(c, h, cid, "move the date to April")
            doc = (await c.get(base)).json()
            assert doc["content"] == march and doc["version"] == 1                # nothing changed yet
            proposal = doc["proposal"]
            assert proposal["version"] == 2 and proposal["content"] == april and proposal["note"] == "moved the date to April"
            assert {"op": "del", "text": "March."} in proposal["diff"] and {"op": "add", "text": "April."} in proposal["diff"]
            assert "".join(d["text"] for d in proposal["diff"] if d["op"] != "add") == march    # Original
            assert "".join(d["text"] for d in proposal["diff"] if d["op"] != "del") == april    # Suggested

            stale = await c.post(f"{base}/proposal", json={"apply": True, "version": 1}, headers=H)
            assert stale.status_code == 409 and artifacts.get(h.store, aid)["content"] == march
            applied = (await c.post(f"{base}/proposal", json={"apply": True, "version": 2}, headers=H)).json()["artifact"]
            assert applied["content"] == april and applied["version"] == 2 and applied["proposal"] is None
            assert [(v["version"], v["status"]) for v in applied["versions"]] == [(1, "applied"), (2, "applied")]
            assert (await c.post(f"{base}/proposal", json={"apply": True}, headers=H)).status_code == 404

            await ask(c, h, cid, "actually May")
            assert (await c.get(base)).json()["proposal"]["version"] == 3
            kept = (await c.post(f"{base}/proposal", json={"apply": False, "version": 3}, headers=H)).json()["artifact"]
            assert kept["content"] == april and kept["version"] == 2 and kept["proposal"] is None    # Keep original
            assert [(v["version"], v["status"]) for v in kept["versions"]][-1] == (3, "declined")

            await ask(c, h, cid, "add a closing line")                            # a suggestion left unanswered...
            await ask(c, h, cid, "try a different idea")                          # ...is replaced by the next one
            doc = (await c.get(base)).json()
            assert doc["proposal"]["version"] == 5 and doc["proposal"]["content"] == "Rewritten from scratch."
            assert [(v["version"], v["status"]) for v in doc["versions"]][-2:] == [(4, "declined"), (5, "proposed")]
            assert doc["content"] == april

            earlier = (await c.get(f"{base}?version=1")).json()
            assert earlier["content"] == march and earlier["current"] == 2
            restored = (await c.post(f"{base}/restore", json={"version": 1}, headers=H)).json()["artifact"]
            assert restored["content"] == march and restored["version"] == 6     # undo: the first version, as a new one
            mine = (await c.put(base, json={"content": march + "\nThanks, everyone."}, headers=H)).json()["artifact"]
            assert mine["content"].endswith("Thanks, everyone.") and mine["versions"][-1]["author"] == "user"
            assert (await c.put(base, json={"content": "  "}, headers=H)).status_code == 400
            file = await c.get(f"{base}/download")
            assert file.text == march + "\nThanks, everyone." and 'filename="Launch update.md"' in file.headers["content-disposition"]
            assert artifacts.version_content(h.store, aid, 2) == april            # every earlier version is still stored
            assert len((await c.get(f"/api/conversations/{cid}")).json()["artifacts"]) == 1

    run(scenario())


def test_word_differences_mark_only_what_changed():
    before, after = "Send the report on Monday morning.", "Send the final report on Tuesday morning."
    diff = artifacts.diff_words(before, after)
    assert [(d["op"], d["text"].strip()) for d in diff if d["op"] != "same"] == [("add", "final"), ("del", "Monday"), ("add", "Tuesday")]
    assert "".join(d["text"] for d in diff if d["op"] != "add") == before
    assert "".join(d["text"] for d in diff if d["op"] != "del") == after
    assert artifacts.diff_words("same text", "same text") == [{"op": "same", "text": "same text"}]
    assert artifacts.diff_words("", "new") == [{"op": "add", "text": "new"}]
