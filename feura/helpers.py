"""Helpers: small named assistants working for one task.

A Helper has its own run history but belongs to a parent task. It gets only
the tools its assignment needs, and any permission it holds is a clipped copy
of the parent task's grant: when that grant ends, so does the Helper's.
"""

from __future__ import annotations

import json
import time
import zlib

from . import artifacts, grants as grant_rules, jobs, schedules
from .db import new_id

# What a Helper may use unless its agreement says otherwise: it can look,
# ask and report, and keep the task's results up to date. No terminal, no
# file changes, no sending.
BASE_TOOLS = ["read_file", "list_dir", "find_files", "search_text", "search_knowledge", "ask_user", "update_checklist",
              "save_document", "web_search", "web_fetch"]


def create(harness, parent_id: str, name: str, instruction: str, *, mode: str = "job", agreement: dict | None = None,
           status: str = "active", tools: list[str] | None = None) -> dict:
    store = harness.store
    helper_id = new_id("h_")
    conv = store.create_conversation(str(harness.workspace), title=name[:80])
    parent = store.get_conversation(parent_id) or {}
    store.update_conversation(conv["id"], kind="helper", parent_id=parent_id, helper_id=helper_id,
                              execution=parent.get("execution", "device"), cloud_consent=parent.get("cloud_consent", 0))
    store.insert("helpers", id=helper_id, parent_id=parent_id, conversation_id=conv["id"], name=name[:80],
                 instruction=instruction[:2000], status=status, shape=zlib.crc32(name.encode()) % 6, mode=mode,
                 agreement=json.dumps(agreement or {"tools": tools or BASE_TOOLS}), created_at=time.time())
    return get(harness, helper_id)  # type: ignore[return-value]


def get(harness, helper_id: str) -> dict | None:
    store = harness.store
    row = store.get("helpers", helper_id)
    if row is None:
        return None
    row["agreement"] = json.loads(row["agreement"] or "{}")
    job = jobs.latest(store, row["conversation_id"])
    row["job_state"] = job["state"] if job else ""
    row["job_id"] = job["id"] if job else None
    row["schedules"] = schedules.list_for(store, row["conversation_id"])
    row["next_run_at"] = min((s["next_run_at"] for s in row["schedules"] if s["status"] == "active"), default=None)
    grant = grant_rules.get(store, row["grant_id"])
    row["permission"] = None
    if grant:
        in_force, why = grant_rules.usable(store, grant)
        row["permission"] = {"id": grant["id"], "in_force": in_force, "why": why, "lines": grant_rules.describe(grant["scope"]),
                             "expires_at": grant["expires_at"]}
    return row


def list_for(harness, parent_id: str | None = None, include_ended: bool = False) -> list[dict]:
    sql = "SELECT id FROM helpers WHERE 1=1"
    params: list = []
    if parent_id:
        sql += " AND parent_id=?"
        params.append(parent_id)
    if not include_ended:
        sql += " AND status<>'ended'"
    rows = harness.store.query(sql + " ORDER BY created_at", params)
    return [get(harness, r["id"]) for r in rows]


def tools_for(helper: dict) -> list[str]:
    return list(helper["agreement"].get("tools") or BASE_TOOLS)


def describe_task(harness, parent_id: str) -> str:
    """What a Helper is told about the task it belongs to (current results included)."""
    store = harness.store
    parent = store.get_conversation(parent_id)
    if not parent:
        return ""
    lines = [f"You are working for the task \"{parent['title']}\"."]
    rows = store.query("SELECT id, kind, title FROM artifacts WHERE conversation_id=? ORDER BY updated_at DESC LIMIT 4", (parent_id,))
    for row in rows:
        lines.append(f"Its {row['kind']} \"{row['title']}\":\n[[artifact:{row['id']}]]")
    return "\n\n".join(lines)


def run(harness, helper_id: str, *, trigger: str = "helper", note: str = "", event_id: str | None = None,
        context: bool = True, trial: bool = False) -> dict | None:
    """Give the Helper its job now. Returns the submit result, or None when
    the Helper is not active (paused and ended Helpers never start work)."""
    helper = get(harness, helper_id)
    if helper is None or (helper["status"] != "active" and not (trial and helper["status"] == "draft")):
        return None
    if harness.store.get_meta("helpers_paused") == "1" and not trial:
        return None       # "Pause all Helpers"
    text = f"Your standing instruction: {helper['instruction']}\n\n{note}".strip()
    if context:
        text += "\n\n" + describe_task(harness, helper["parent_id"])
    return harness.submit(helper["conversation_id"], text.strip(), trigger=trigger, helper_id=helper_id,
                          grant_id=helper["grant_id"], event_id=event_id)


def set_status(harness, helper_id: str, status: str) -> dict | None:
    """Pause, resume or end a Helper. Ending (or turning off) invalidates its
    permission, pauses its schedules and stops queued and running work."""
    store = harness.store
    helper = get(harness, helper_id)
    if helper is None or status not in ("active", "paused", "ended"):
        return None
    store.update("helpers", helper_id, status=status)
    job = jobs.latest(store, helper["conversation_id"])
    open_job = job if job and job["state"] not in jobs.TERMINAL else None
    if status == "paused" and open_job:
        harness.pause_job(open_job["id"])
    if status == "ended":
        if open_job:
            harness.stop_job(open_job["id"])
        store.execute("UPDATE events SET status='cancelled', outcome='the Helper was turned off', processed_at=? "
                      "WHERE helper_id=? AND status IN ('new','running')", (time.time(), helper_id))
    if status == "ended":
        if helper["grant_id"]:
            grant_rules.set_status(store, helper["grant_id"], "revoked")
        store.execute("UPDATE schedules SET status='paused' WHERE conversation_id=?", (helper["conversation_id"],))
    elif helper["grant_id"]:
        grant = grant_rules.get(store, helper["grant_id"])
        if grant and grant["status"] != "revoked":
            grant_rules.set_status(store, helper["grant_id"], "active" if status == "active" else "paused")
    if status == "active" and open_job and open_job["state"] == "paused":
        harness.resume_job(open_job["id"])
    return get(harness, helper_id)


def give_permission(harness, helper_id: str, scope: dict, summary: str = "") -> dict | None:
    """Attach a permission to a Helper, clipped to its parent task's grant when there is one."""
    store = harness.store
    helper = get(harness, helper_id)
    if helper is None:
        return None
    parent_job = jobs.latest(store, helper["parent_id"])
    parent_grant = grant_rules.get(store, parent_job["grant_id"]) if parent_job and parent_job["grant_id"] else None
    if parent_grant and grant_rules.usable(store, parent_grant)[0]:
        scope = grant_rules.clip(scope, parent_grant["scope"])
    if helper["grant_id"]:
        grant_rules.set_status(store, helper["grant_id"], "revoked")
    grant = grant_rules.create(store, helper["conversation_id"], summary or helper["instruction"], scope, helper_id=helper_id,
                               parent_id=parent_grant["id"] if parent_grant else None)
    store.update("helpers", helper_id, grant_id=grant["id"])
    return get(harness, helper_id)


def on_settled(harness, run, job_state) -> None:
    """When a Helper's job ends, keep its last result and tell the user.
    A scheduled run of a plain task is reported the same way."""
    if job_state not in ("completed", "failed"):
        return
    store = harness.store
    if not run.helper_id:
        job = jobs.get(store, run.job_id) if run.job_id else None
        if job and job["trigger"] == "schedule":
            said = store.one("SELECT content FROM messages WHERE conversation_id=? AND role='assistant' AND content<>'' "
                             "ORDER BY id DESC LIMIT 1", (run.cid,))
            text = " ".join(artifacts.MARKER.sub("", said["content"]).split()) if said else ""
            harness.notify(run.cid, "schedule", (f"Scheduled run did not finish: {run.reason}" if job_state == "failed"
                                                 else f"Scheduled run: {text}")[:300])
        return
    helper = store.get("helpers", run.helper_id)
    if helper is None:
        return
    last = store.one("SELECT content FROM messages WHERE conversation_id=? AND role='assistant' AND content<>'' "
                     "ORDER BY id DESC LIMIT 1", (run.cid,))
    result = artifacts.MARKER.sub("", last["content"]).strip() if last else ""
    if job_state == "failed":
        result = f"Could not finish: {run.reason}"
    store.update("helpers", run.helper_id, last_result=result[:2000], last_run_at=time.time())
    job = jobs.get(store, run.job_id) if run.job_id else None
    quiet = bool(job and job["trigger"] in ("event", "trial"))      # event outcomes are reported by Proactive Mode
    if result and not quiet:
        harness.notify(helper["parent_id"], "helper", f"{helper['name']}: {result[:300]}", helper_id=run.helper_id)


async def scheduler_tick(harness) -> None:
    """Fire due schedules. Runs on every worker tick, browser open or not."""
    store = harness.store
    for schedule in schedules.due(store):
        conv = store.get_conversation(schedule["conversation_id"])
        if conv is None or not harness.runs_here(conv):
            continue                                  # another worker is responsible for this task
        action = schedules.claim(store, schedule)
        if action != "run":
            continue
        if schedule["instruction"].startswith(schedules.REMIND):
            # A reminder is the user's own words coming back at the time they chose. No model is involved.
            harness.notify(None if conv.get("kind") == "system" else conv["id"], "reminder",
                           f"Reminder: {schedule['instruction'][len(schedules.REMIND):]}")
            continue
        try:
            if schedule["helper_id"]:
                note, context = schedule["instruction"], True
                if note == "@summary":
                    from . import proactive
                    helper = get(harness, schedule["helper_id"])
                    note, context = (proactive.summary_note(harness, helper) if helper else ""), False
                out = run(harness, schedule["helper_id"], trigger="schedule", note=note, context=context)
                if out is None:
                    helper = store.get("helpers", schedule["helper_id"])
                    if helper and helper["status"] == "active" and store.get_meta("helpers_paused") != "1":
                        # It is only busy: try again shortly rather than dropping this occurrence.
                        store.update("schedules", schedule["id"], next_run_at=time.time() + 300,
                                     last_outcome="delayed: the Helper was busy")
                    else:
                        store.update("schedules", schedule["id"], last_outcome="not run: the Helper is paused or turned off")
            else:
                harness.submit(schedule["conversation_id"], schedule["instruction"], trigger="schedule")
        except Exception as exc:  # noqa: BLE001 - a busy task or a missing provider is recorded, not fatal
            store.update("schedules", schedule["id"], last_outcome=f"not run: {exc}"[:200])
