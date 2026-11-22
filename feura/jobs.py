"""Durable jobs and worker leases.

A *job* is one request being carried out for a task. It outlives the browser
and the process doing the work: its history, decisions and receipts are in the
database, and a worker only holds a short lease on it. If the worker
disappears, the lease runs out and another eligible worker continues from the
last stored step. Claiming is a single conditional UPDATE, so two workers can
never both own a job.
"""

from __future__ import annotations

import json
import time

from .db import Store, new_id

LEASE_SECONDS = 20.0
ONLINE_SECONDS = 12.0
TERMINAL = {"completed", "failed", "cancelled"}
WAITING = {"waiting_input", "waiting_approval", "waiting_device", "paused"}
CLAIMABLE = ("queued", "running", "waiting_device")


def register_worker(store: Store, worker_id: str, role: str, name: str) -> None:
    now = time.time()
    store.execute("INSERT OR REPLACE INTO workers(id,role,name,started_at,last_seen) VALUES(?,?,?,?,?)",
                  (worker_id, role, name, now, now))


def heartbeat(store: Store, worker_id: str) -> None:
    store.execute("UPDATE workers SET last_seen=? WHERE id=?", (time.time(), worker_id))


def retire_worker(store: Store, worker_id: str) -> None:
    store.execute("UPDATE workers SET last_seen=0 WHERE id=?", (worker_id,))
    store.execute("UPDATE jobs SET lease_until=0 WHERE owner=?", (worker_id,))


def workers(store: Store) -> list[dict]:
    now = time.time()
    rows = store.query("SELECT * FROM workers ORDER BY last_seen DESC LIMIT 20")
    for row in rows:
        row["online"] = now - row["last_seen"] < ONLINE_SECONDS
    return rows


def role_online(store: Store, role: str) -> bool:
    return any(w["online"] for w in workers(store) if w["role"] == role)


def create(store: Store, conversation_id: str, *, state: str = "queued", trigger: str = "user",
           owner: str | None = None, location: str = "", helper_id: str | None = None,
           grant_id: str | None = None, event_id: str | None = None, idempotency_key: str | None = None) -> tuple[str, bool]:
    """Create a job. Returns (job id, created). A repeated idempotency key
    returns the job made the first time instead of a second one."""
    if idempotency_key:
        existing = store.one("SELECT id FROM jobs WHERE idempotency_key=?", (idempotency_key,))
        if existing:
            return existing["id"], False
    job_id = new_id("j_")
    now = time.time()
    store.insert("jobs", id=job_id, conversation_id=conversation_id, state=state, trigger=trigger, owner=owner,
                 location=location, lease_until=now + LEASE_SECONDS if owner else 0, attempts=1 if owner else 0,
                 helper_id=helper_id, grant_id=grant_id, event_id=event_id, idempotency_key=idempotency_key,
                 created_at=now, updated_at=now)
    return job_id, True


def get(store: Store, job_id: str) -> dict | None:
    return store.get("jobs", job_id)


def latest(store: Store, conversation_id: str) -> dict | None:
    return store.one("SELECT * FROM jobs WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", (conversation_id,))


def claim(store: Store, job_id: str, worker_id: str, location: str) -> bool:
    """Take ownership if nobody holds a live lease. Atomic."""
    now = time.time()
    marks = ",".join("?" for _ in CLAIMABLE)
    changed = store.execute(
        f"UPDATE jobs SET owner=?, location=?, lease_until=?, attempts=attempts+1, state='running', needs='', updated_at=? "
        f"WHERE id=? AND state IN ({marks}) AND (owner IS NULL OR owner=? OR lease_until<?)",
        (worker_id, location, now + LEASE_SECONDS, now, job_id, *CLAIMABLE, worker_id, now)).rowcount
    return changed == 1


def renew(store: Store, job_id: str, worker_id: str) -> bool:
    now = time.time()
    return store.execute("UPDATE jobs SET lease_until=? WHERE id=? AND owner=?", (now + LEASE_SECONDS, job_id, worker_id)).rowcount == 1


def owned_by(store: Store, job_id: str, worker_id: str) -> bool:
    row = store.one("SELECT owner FROM jobs WHERE id=?", (job_id,))
    return bool(row) and row["owner"] == worker_id


def set_state(store: Store, job_id: str, state: str, *, reason: str = "", needs: dict | None = None,
              release: bool = False) -> None:
    fields: dict = {"state": state, "reason": reason, "needs": json.dumps(needs) if needs else "", "updated_at": time.time()}
    if state in TERMINAL:
        fields["finished_at"] = time.time()
    if release or state in TERMINAL:
        fields["owner"] = None
        fields["lease_until"] = 0
    store.update("jobs", job_id, **fields)


def add_event(store: Store, job_id: str, event: dict) -> int:
    return store.insert("job_events", job_id=job_id, data=json.dumps(event, default=str))


def events_after(store: Store, job_id: str, after: int) -> list[tuple[int, dict]]:
    rows = store.query("SELECT id, data FROM job_events WHERE job_id=? AND id>? ORDER BY id", (job_id, after))
    return [(row["id"], json.loads(row["data"])) for row in rows]


def claimable(store: Store, role: str) -> list[dict]:
    """Jobs this kind of worker may pick up right now.

    The device works on tasks set to this device or to "prefer this device".
    A cloud worker takes cloud-only tasks, and "prefer this device" tasks only
    when the user allowed cloud fallback and no device is online.
    """
    now = time.time()
    marks = ",".join("?" for _ in CLAIMABLE)
    rows = store.query(
        f"SELECT j.*, c.execution, c.cloud_consent FROM jobs j JOIN conversations c ON c.id=j.conversation_id "
        f"WHERE j.state IN ({marks}) AND (j.owner IS NULL OR j.lease_until<?) ORDER BY j.created_at", (*CLAIMABLE, now))
    if role == "device":
        return [r for r in rows if r["execution"] in ("device", "fallback") or r["state"] == "waiting_device"]
    device_up = role_online(store, "device")
    eligible = []
    for row in rows:
        if row["state"] == "waiting_device":
            continue                        # only the user's PC can supply what is missing
        if row["execution"] == "cloud" or (row["execution"] == "fallback" and row["cloud_consent"] and not device_up):
            eligible.append(row)
    return eligible


def describe_wait(store: Store, job: dict, conversation: dict) -> str:
    """Plain-language reason a job is not moving, for the task page."""
    state = job["state"]
    needs = json.loads(job["needs"]) if job["needs"] else {}
    if state == "waiting_device":
        return needs.get("text") or "Waiting for your PC."
    if state in ("queued", "running") and (job["owner"] is None or job["lease_until"] < time.time()):
        execution = conversation.get("execution", "device")
        if execution == "cloud":
            return "Waiting for a cloud worker. None is connected." if not role_online(store, "cloud") else "Queued for the cloud worker."
        if not role_online(store, "device"):
            if execution == "fallback" and conversation.get("cloud_consent"):
                return "Your PC is offline. Waiting for a cloud worker to continue." if not role_online(store, "cloud") else "Continuing in the cloud."
            return "Waiting for your PC. This task is set to run on this device only."
        return "Queued."
    return job["reason"]
