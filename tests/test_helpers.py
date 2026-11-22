"""Helpers and schedules: a Helper's limited tools, next-run arithmetic across daylight saving,
the server-side scheduler, missed runs, and how a Helper's authority ends."""

import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from conftest import run, tool_messages
from feura import grants, helpers, jobs, schedules
from support import settle
from test_server import H, client_for

CHECKLIST = "# Meeting checklist\n\n- [ ] Confirm the launch date\n- [ ] Send the revised timeline\n- [ ] Schedule the next check-in\n"
NY = "America/New_York"
FRIDAY_4PM = {"every": "week", "weekday": "Friday", "time": "16:00"}


def local(year, month, day, hour, minute=0, tz=NY):
    return datetime(year, month, day, hour, minute, tzinfo=ZoneInfo(tz)).timestamp()


def utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d %H:%M")


async def new_task(c, h, text="make a meeting checklist"):
    task = (await c.post("/api/tasks", json={"text": text}, headers=H)).json()
    await settle(h, task["conversation_id"])
    return task["conversation_id"]


async def new_helper(c, cid, **extra):
    data = {"name": "Follow-up Helper", "instruction": "Check which checklist items are still open and remind me.", **extra}
    return (await c.post(f"/api/conversations/{cid}/helpers", json=data, headers=H)).json()["helper"]


def test_a_helper_works_for_its_task_with_only_its_own_tools(make_harness):
    h, p = make_harness([
        {"text": CHECKLIST},
        {"tool_calls": [{"name": "run_command", "arguments": {"command": "ls"}}]},      # not one of a Helper's tools
        {"text": "Two items still need a follow-up: the timeline and the check-in."},
    ])

    async def scenario():
        async with client_for(h) as c:
            cid = await new_task(c, h)
            assert (await c.post(f"/api/conversations/{cid}/helpers", json={"name": "Follow-up Helper"}, headers=H)).status_code == 400
            assert (await c.post("/api/conversations/c_missing/helpers", json={"name": "x", "instruction": "y"}, headers=H)).status_code == 404
            helper = await new_helper(c, cid, run_now=True)
            assert helper["status"] == "active" and helper["mode"] == "job" and helper["parent_id"] == cid
            assert helper["task"] == "make a meeting checklist" and 0 <= helper["shape"] < 6
            await settle(h, helper["conversation_id"])
            helper = (await c.get(f"/api/helpers/{helper['id']}")).json()["helper"]
            detail = (await c.get(f"/api/conversations/{cid}")).json()
            history = (await c.get("/api/history")).json()["tasks"]
            listed = (await c.get("/api/helpers")).json()

            assert helper["last_result"] == "Two items still need a follow-up: the timeline and the check-in."
            assert helper["job_state"] == "completed" and helper["last_run_at"] and helper["permission"] is None
            offered = {t["name"] for t in p.requests[1]["tools"]}
            assert offered <= set(helpers.BASE_TOOLS) and {"ask_user", "update_checklist", "read_file"} <= offered
            assert not offered & {"run_command", "write_file", "edit_file", "delete_path", "send_email"}
            blocked = tool_messages(h, helper["conversation_id"])[0]
            assert "[status: blocked]" in blocked.content and "This Helper may not use 'run_command'" in blocked.content
            brief = p.requests[1]["messages"][-1].content                        # what the Helper was told
            assert "Your standing instruction: Check which checklist items are still open" in brief
            assert 'You are working for the task "make a meeting checklist".' in brief
            assert "- [ ] Send the revised timeline" in brief                     # it sees the task's current checklist
            job = jobs.latest(h.store, helper["conversation_id"])
            assert job["helper_id"] == helper["id"] and job["trigger"] == "helper" and job["grant_id"] is None

            assert [x["id"] for x in detail["helpers"]] == [helper["id"]]         # the parent task shows its Helper
            assert [(t["id"], t["helpers"]) for t in history] == [(cid, 1)]       # a Helper is not a task of its own
            assert [x["id"] for x in listed["helpers"]] == [helper["id"]] and listed["all_paused"] is False
            note = h.store.one("SELECT * FROM notifications WHERE kind='helper'")
            assert note["conversation_id"] == cid and note["text"].startswith("Follow-up Helper: Two items still need")

            changed = (await c.patch(f"/api/helpers/{helper['id']}", json={"instruction": "Only remind me on Fridays."}, headers=H)).json()
            assert changed["helper"]["instruction"] == "Only remind me on Fridays."
            assert (await c.patch(f"/api/helpers/{helper['id']}", json={"instruction": "  "}, headers=H)).status_code == 400
            paused = (await c.patch(f"/api/helpers/{helper['id']}", json={"status": "paused"}, headers=H)).json()["helper"]
            assert paused["status"] == "paused"
            assert (await c.post(f"/api/helpers/{helper['id']}/run", json={}, headers=H)).status_code == 409
            assert len(p.requests) == 3                                           # a paused Helper started nothing

    run(scenario())


def test_next_run_keeps_the_local_time_across_daylight_saving():
    daily = {"every": "day", "time": "09:00"}
    # Spring forward in New York: 14 March 2027, 02:00 -> 03:00.
    first = schedules.next_run(daily, NY, local(2027, 3, 12, 12))
    second = schedules.next_run(daily, NY, first)
    assert (utc(first), utc(second)) == ("2027-03-13 14:00", "2027-03-14 13:00")          # 9:00 EST, then 9:00 EDT
    assert second - first == 23 * 3600
    # Fall back: 7 November 2027, 02:00 -> 01:00.
    first = schedules.next_run(daily, NY, local(2027, 11, 5, 12))
    second = schedules.next_run(daily, NY, first)
    assert (utc(first), utc(second)) == ("2027-11-06 13:00", "2027-11-07 14:00") and second - first == 25 * 3600
    # A local time that does not exist that day runs at the first moment after the gap.
    gap = schedules.next_run({"every": "day", "time": "02:30"}, NY, local(2027, 3, 13, 12))
    assert utc(gap) == "2027-03-14 07:30" and datetime.fromtimestamp(gap, ZoneInfo(NY)).strftime("%H:%M %Z") == "03:30 EDT"
    # A local time that happens twice runs once, at its first occurrence.
    twice = schedules.next_run({"every": "day", "time": "01:30"}, NY, local(2027, 11, 6, 12))
    assert utc(twice) == "2027-11-07 05:30" and utc(schedules.next_run({"every": "day", "time": "01:30"}, NY, twice)) == "2027-11-08 06:30"

    friday = schedules.next_run(FRIDAY_4PM, NY, datetime(2026, 11, 22, 12, tzinfo=timezone.utc).timestamp())
    assert datetime.fromtimestamp(friday, ZoneInfo(NY)).strftime("%A %Y-%m-%d %H:%M") == "Friday 2026-11-27 16:00"
    assert schedules.next_run(FRIDAY_4PM, NY, friday) - friday == 7 * 86400              # strictly after: next week
    monday = schedules.next_run({"every": "weekdays", "time": "09:00"}, "UTC", datetime(2026, 11, 27, 18, tzinfo=timezone.utc).timestamp())
    assert utc(monday) == "2026-11-30 09:00"                                             # skips the weekend

    assert schedules.describe(FRIDAY_4PM) == "Every Friday at 4:00 PM"
    assert schedules.describe({"every": "day", "time": "9:00"}) == "Every day at 9:00 AM"
    assert schedules.describe({"every": "weekdays", "time": "12:05"}) == "Every weekday at 12:05 PM"
    assert schedules.describe({"every": "day", "time": "00:15"}) == "Every day at 12:15 AM"
    assert schedules.normalise({"every": "sometimes", "weekday": "tue", "time": "25:99"}) == {"every": "week", "weekday": 1, "time": "23:59"}
    assert schedules.zone("Not/AZone") is timezone.utc                                   # unknown zones fall back, visibly


def test_a_schedule_runs_on_the_server_and_a_paused_one_does_not(make_harness):
    h, p = make_harness([{"text": CHECKLIST}, {"text": "Reminder: two items are unfinished."}, {"text": "Second reminder."}])

    async def scenario():
        async with client_for(h) as c:
            cid = await new_task(c, h)
            helper = await new_helper(c, cid)
            hid, helper_conv = helper["id"], helper["conversation_id"]

            preview = (await c.post("/api/schedules/preview", json={"rule": FRIDAY_4PM, "timezone": NY}, headers=H)).json()
            assert preview["text"] == "Every Friday at 4:00 PM" and preview["timezone"] == NY and preview["timezone_known"] is True
            shown = datetime.fromtimestamp(preview["next_run_at"], ZoneInfo(NY))            # the next actual run, before saving
            assert shown.strftime("%A %H:%M") == "Friday 16:00" and preview["next_run_at"] > time.time()
            unknown = (await c.post("/api/schedules/preview", json={"rule": FRIDAY_4PM, "timezone": "Mars/Base"}, headers=H)).json()
            assert unknown["timezone_known"] is False and unknown["timezone"] == "UTC"

            body = {"helper_id": hid, "rule": FRIDAY_4PM, "timezone": NY, "instruction": "remind me about unfinished checklist items"}
            assert (await c.post(f"/api/conversations/{cid}/schedules", json={**body, "instruction": " "}, headers=H)).status_code == 400
            schedule = (await c.post(f"/api/conversations/{cid}/schedules", json=body, headers=H)).json()["schedule"]
            sid = schedule["id"]
            assert schedule["status"] == "active" and schedule["missed"] == "run_once" and schedule["conversation_id"] == helper_conv
            assert abs(schedule["next_run_at"] - preview["next_run_at"]) < 2 and schedule["text"] == "Every Friday at 4:00 PM"
            assert (await c.get(f"/api/helpers/{hid}")).json()["helper"]["next_run_at"] == schedule["next_run_at"]
            listed = (await c.get("/api/schedules")).json()["schedules"]
            assert [(s["id"], s["task"], s["task_id"]) for s in listed] == [(sid, "Follow-up Helper", cid)]

            await h.tick()                                                        # not due yet
            assert jobs.latest(h.store, helper_conv) is None

            paused = (await c.patch(f"/api/schedules/{sid}", json={"status": "paused"}, headers=H)).json()["schedule"]
            assert paused["status"] == "paused"
            h.store.update("schedules", sid, next_run_at=time.time() - 5)         # its time comes while it is paused
            await h.tick()
            await h.tick()
            assert jobs.latest(h.store, helper_conv) is None and len(p.requests) == 1    # a paused schedule does not execute
            assert schedules.get(h.store, sid)["last_run_at"] is None

            resumed = (await c.patch(f"/api/schedules/{sid}", json={"status": "active"}, headers=H)).json()["schedule"]
            assert resumed["next_run_at"] > time.time()                           # it does not fire for the time it was paused
            await h.tick()
            assert jobs.latest(h.store, helper_conv) is None

            h.store.update("schedules", sid, next_run_at=time.time() - 5)         # now it is due
            await h.tick()
            job = jobs.latest(h.store, helper_conv)
            assert job is not None and job["trigger"] == "schedule" and job["helper_id"] == hid
            await settle(h, helper_conv)
            after = schedules.get(h.store, sid)
            assert after["last_outcome"] == "ran on time" and after["last_run_at"] and after["next_run_at"] > time.time()
            assert "remind me about unfinished checklist items" in p.requests[1]["messages"][-1].content
            assert (await c.get(f"/api/helpers/{hid}")).json()["helper"]["last_result"] == "Reminder: two items are unfinished."
            await h.tick()                                                        # one occurrence, one run
            assert h.store.one("SELECT COUNT(*) AS n FROM jobs WHERE conversation_id=?", (helper_conv,))["n"] == 1

            # A paused Helper does not run even when its schedule is active and due.
            await c.patch(f"/api/helpers/{hid}", json={"status": "paused"}, headers=H)
            h.store.update("schedules", sid, next_run_at=time.time() - 5)
            await h.tick()
            assert h.store.one("SELECT COUNT(*) AS n FROM jobs WHERE conversation_id=?", (helper_conv,))["n"] == 1
            assert schedules.get(h.store, sid)["last_outcome"].startswith("not run: the Helper is paused")

            edited = (await c.patch(f"/api/schedules/{sid}", json={"rule": {"every": "day", "time": "09:30"}, "timezone": "UTC"}, headers=H)).json()["schedule"]
            assert edited["text"] == "Every day at 9:30 AM" and utc(edited["next_run_at"]).endswith("09:30")
            assert (await c.request("DELETE", f"/api/schedules/{sid}", headers=H)).status_code == 200
            assert (await c.get("/api/schedules")).json()["schedules"] == []
            assert (await c.request("DELETE", f"/api/schedules/{sid}", headers=H)).status_code == 404
            assert (await c.patch(f"/api/schedules/{sid}", json={"status": "active"}, headers=H)).status_code == 404

    run(scenario())


def test_a_schedule_on_a_task_adds_a_request_to_that_task(make_harness):
    h, p = make_harness([{"text": CHECKLIST}, {"text": "Still open: all three items."}])

    async def scenario():
        async with client_for(h) as c:
            cid = await new_task(c, h)
            body = {"rule": {"every": "day", "time": "09:00"}, "timezone": "UTC", "instruction": "Remind me about unfinished checklist items."}
            sid = (await c.post(f"/api/conversations/{cid}/schedules", json=body, headers=H)).json()["schedule"]["id"]
            h.store.update("schedules", sid, next_run_at=time.time() - 5)
            await h.tick()
            await settle(h, cid)
            detail = (await c.get(f"/api/conversations/{cid}")).json()
        assert [j["trigger"] for j in detail["jobs"]] == ["user", "schedule"]
        assert [m["content"] for m in detail["messages"] if m["role"] == "user"][-1] == "Remind me about unfinished checklist items."
        assert detail["messages"][-1]["content"] == "Still open: all three items."
        assert detail["schedules"][0]["last_outcome"] == "ran on time"
        assert "- [ ] Confirm the launch date" in p.requests[1]["messages"][1].content     # it works from the saved checklist

    run(scenario())


def test_missed_runs_follow_the_chosen_policy_and_an_occurrence_is_claimed_once(make_harness):
    h, p = make_harness([{"text": "caught up"}])
    store = h.store
    conv = store.create_conversation(str(h.workspace))
    daily = {"every": "day", "time": "09:00"}
    now = time.time()

    catch_up = schedules.create(store, conv["id"], rule=daily, timezone_name="UTC", instruction="daily digest")
    store.update("schedules", catch_up["id"], next_run_at=now - 3 * 86400)        # the PC was off for three days
    due = schedules.due(store)
    assert [s["id"] for s in due] == [catch_up["id"]]
    assert schedules.claim(store, due[0]) == "run"                               # one catch-up run...
    assert schedules.claim(store, due[0]) == ""                                  # ...and a second worker gets nothing
    after = schedules.get(store, catch_up["id"])
    assert after["last_outcome"] == "ran late (catch-up for a missed run)" and after["next_run_at"] > now
    assert schedules.due(store) == []                                            # not once per missed day

    skipping = schedules.create(store, conv["id"], rule=daily, timezone_name="UTC", instruction="daily digest", missed="skip")
    store.update("schedules", skipping["id"], next_run_at=now - 3600)
    assert schedules.claim(store, schedules.get(store, skipping["id"])) == "skip"
    after = schedules.get(store, skipping["id"])
    assert after["last_outcome"] == "skipped a missed run" and after["last_run_at"] is None and after["next_run_at"] > now

    on_time = schedules.create(store, conv["id"], rule=daily, timezone_name="UTC", instruction="daily digest", missed="skip")
    store.update("schedules", on_time["id"], next_run_at=now - 30)                # a few seconds late is not "missed"
    assert schedules.claim(store, schedules.get(store, on_time["id"])) == "run"
    assert schedules.get(store, on_time["id"])["last_outcome"] == "ran on time"

    async def skipped_runs_start_nothing():
        store.update("schedules", skipping["id"], next_run_at=time.time() - 3600)
        await h.tick()
        assert conv["id"] not in h.active and jobs.latest(store, conv["id"]) is None and p.requests == []

    run(skipped_runs_start_nothing())


def test_pause_all_helpers_holds_scheduled_work(make_harness):
    h, p = make_harness([{"text": CHECKLIST}, {"text": "Reminder."}])

    async def scenario():
        async with client_for(h) as c:
            cid = await new_task(c, h)
            helper = await new_helper(c, cid)
            body = {"helper_id": helper["id"], "rule": FRIDAY_4PM, "timezone": "UTC", "instruction": "remind me"}
            sid = (await c.post(f"/api/conversations/{cid}/schedules", json=body, headers=H)).json()["schedule"]["id"]
            assert (await c.post("/api/helpers/pause-all", json={"paused": True}, headers=H)).json() == {"all_paused": True}
            assert (await c.get("/api/helpers")).json()["all_paused"] is True
            h.store.update("schedules", sid, next_run_at=time.time() - 5)
            await h.tick()
            assert jobs.latest(h.store, helper["conversation_id"]) is None and len(p.requests) == 1
            assert (await c.post(f"/api/helpers/{helper['id']}/run", json={}, headers=H)).status_code == 409

            assert (await c.post("/api/helpers/pause-all", json={"paused": False}, headers=H)).json() == {"all_paused": False}
            h.store.update("schedules", sid, next_run_at=time.time() - 5)
            await h.tick()
            await settle(h, helper["conversation_id"])
        assert jobs.latest(h.store, helper["conversation_id"])["state"] == "completed" and len(p.requests) == 2

    run(scenario())


def test_a_helpers_permission_never_exceeds_the_tasks_and_ends_with_it(make_harness):
    h, _ = make_harness([{"text": "Working on the docs."}])
    parent_scope = {"files": {"write": True, "delete": False, "paths": ["docs"]}, "commands": ["pytest*"],
                    "email": {"send": True, "recipients": ["dana@example.test"]}, "limits": {"minutes": 60, "actions": 5}}
    wanted = {"files": {"write": True, "delete": True, "paths": ["docs/guide", "other"]}, "commands": ["pytest -q", "rm -rf build"],
              "email": {"send": True, "recipients": ["dana@example.test", "eve@example.test"]},
              "limits": {"minutes": 9999, "actions": 100}}

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            started = (await c.post(f"/api/conversations/{cid}/permission", headers=H,
                                    json={"confirm": "allow_and_start", "text": "Tidy the docs", "scope": parent_scope})).json()
            await settle(h, cid)
            parent_grant = started["permission"]["id"]
            helper = helpers.create(h, cid, "Docs Helper", "Keep the guide tidy.")
            helper = helpers.give_permission(h, helper["id"], wanted)
            grant = grants.get(h.store, helper["grant_id"])
            assert grant["parent_id"] == parent_grant and grant["helper_id"] == helper["id"]
            assert grant["scope"]["files"] == {"write": True, "delete": False, "paths": ["docs/guide"]}
            assert grant["scope"]["commands"] == ["pytest -q"]
            assert grant["scope"]["email"]["recipients"] == ["dana@example.test"]
            assert grant["scope"]["limits"] == {"minutes": 60, "actions": 5}
            assert helper["permission"]["in_force"] is True
            assert grants.covers(grant["scope"], "write_file", {"path": "docs/guide/intro.md"}, "write") == (True, "")
            assert grants.covers(grant["scope"], "write_file", {"path": "docs/api.md"}, "write")[0] is False
            assert grants.covers(grant["scope"], "delete_path", {"path": "docs/guide/intro.md"}, "destructive")[0] is False

            # Asking only for places the task's permission does not include yields no file access at all.
            stray = helpers.create(h, cid, "Stray Helper", "Work elsewhere.")
            stray = helpers.give_permission(h, stray["id"], {"files": {"write": True, "delete": True, "paths": ["other"]}})
            stray_scope = grants.get(h.store, stray["grant_id"])["scope"]
            assert stray_scope["files"]["write"] is False and stray_scope["files"]["delete"] is False
            assert grants.covers(stray_scope, "write_file", {"path": "anything.txt"}, "write")[0] is False

            await c.post(f"/api/grants/{parent_grant}/revoke", json={}, headers=H)      # the task's permission ends
            assert grants.usable(h.store, grants.get(h.store, helper["grant_id"])) == (False, "the permission was revoked")
            view = (await c.get(f"/api/helpers/{helper['id']}")).json()["helper"]
            assert view["permission"]["in_force"] is False and view["permission"]["why"] == "the permission was revoked"

    run(scenario())


def test_ending_a_helper_revokes_its_permission_and_stops_its_schedules(make_harness):
    h, p = make_harness([{"text": CHECKLIST}])

    async def scenario():
        async with client_for(h) as c:
            cid = await new_task(c, h)
            helper = await new_helper(c, cid)
            hid = helper["id"]
            helpers.give_permission(h, hid, {"web": {"fetch": True}, "limits": {"minutes": 30, "actions": 10}})
            grant_id = helpers.get(h, hid)["grant_id"]
            body = {"helper_id": hid, "rule": FRIDAY_4PM, "timezone": "UTC", "instruction": "remind me"}
            sid = (await c.post(f"/api/conversations/{cid}/schedules", json=body, headers=H)).json()["schedule"]["id"]

            paused = (await c.patch(f"/api/helpers/{hid}", json={"status": "paused"}, headers=H)).json()["helper"]
            assert paused["status"] == "paused" and grants.get(h.store, grant_id)["status"] == "paused"
            active = (await c.patch(f"/api/helpers/{hid}", json={"status": "active"}, headers=H)).json()["helper"]
            assert active["status"] == "active" and grants.get(h.store, grant_id)["status"] == "active"

            ended = (await c.patch(f"/api/helpers/{hid}", json={"status": "ended"}, headers=H)).json()["helper"]
            assert ended["status"] == "ended" and ended["permission"]["in_force"] is False
            assert grants.get(h.store, grant_id)["status"] == "revoked"
            assert schedules.get(h.store, sid)["status"] == "paused"
            h.store.update("schedules", sid, next_run_at=time.time() - 5)
            await h.tick()
            assert jobs.latest(h.store, helper["conversation_id"]) is None and len(p.requests) == 1
            assert (await c.post(f"/api/helpers/{hid}/run", json={}, headers=H)).status_code == 409
            assert (await c.get("/api/helpers")).json()["helpers"] == []         # an ended Helper is gone from the lists
            assert (await c.get(f"/api/conversations/{cid}")).json()["helpers"] == []
            back = await c.patch(f"/api/helpers/{hid}", json={"status": "active"}, headers=H)
            assert back.status_code == 409                                        # an ended Helper stays ended
            assert grants.get(h.store, grant_id)["status"] == "revoked"
            assert h.store.get("helpers", hid)["status"] == "ended"

    run(scenario())
