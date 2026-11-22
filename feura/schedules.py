"""Recurring work: rules, next-run arithmetic and the server-side scheduler.

A schedule fires from the worker tick, not from the browser, so it runs with
the app closed. Times are kept as a rule in the user's timezone and turned
into an absolute instant for each occurrence, which is what keeps "4:00 PM"
at 4:00 PM across daylight-saving changes.

Missed runs (the worker was off at the due time): ``run_once`` runs a single
catch-up as soon as a worker is back, however many occurrences were missed;
``skip`` drops them and waits for the next one.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone

from .db import Store, new_id

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment,misc]

WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
LATE_AFTER = 120.0   # seconds past due before a run counts as missed
REMIND = "@remind "  # a schedule whose instruction starts with this only notifies; no model runs


def zone(name: str):
    """Timezone by IANA name; UTC when the name is unknown on this machine."""
    if ZoneInfo is not None and name:
        try:
            return ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError, OSError):
            pass
    return timezone.utc


def normalise(rule: dict) -> dict:
    if rule.get("every") == "once":
        from datetime import date
        hour, _, minute = str(rule.get("time", "09:00")).partition(":")
        return {"every": "once", "date": date.fromisoformat(str(rule.get("date", ""))[:10]).isoformat(),
                "time": f"{max(0, min(int(hour or 0), 23)):02d}:{max(0, min(int(minute or 0), 59)):02d}"}
    every = rule.get("every") if rule.get("every") in ("day", "week", "weekdays") else "week"
    weekday = rule.get("weekday", 4)
    if isinstance(weekday, str):
        weekday = next((i for i, d in enumerate(WEEKDAYS) if d.lower().startswith(weekday.lower()[:3])), 4)
    hour, _, minute = str(rule.get("time", "16:00")).partition(":")
    return {"every": every, "weekday": max(0, min(int(weekday), 6)),
            "time": f"{max(0, min(int(hour or 0), 23)):02d}:{max(0, min(int(minute or 0), 59)):02d}"}


def next_run(rule: dict, tz_name: str, after: float) -> float:
    """The first occurrence strictly after *after* (epoch seconds, UTC)."""
    rule = normalise(rule)
    tz = zone(tz_name)
    hour, minute = (int(part) for part in rule["time"].split(":"))
    if rule["every"] == "once":
        year, month, day = (int(part) for part in rule["date"].split("-"))
        instant = datetime(year, month, day, hour, minute, tzinfo=tz).astimezone(timezone.utc).timestamp()
        if instant > after + 0.5:
            return instant
        raise ValueError("that time has already passed")
    start = datetime.fromtimestamp(after, tz)
    for offset in range(0, 15):
        day = (start + timedelta(days=offset)).date()
        if rule["every"] == "week" and day.weekday() != rule["weekday"]:
            continue
        if rule["every"] == "weekdays" and day.weekday() > 4:
            continue
        local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
        # A wall-clock time skipped by a spring-forward shift does not exist;
        # converting through UTC moves it to the first instant after the gap.
        # A time that occurs twice in autumn uses its first occurrence.
        instant = local.astimezone(timezone.utc).timestamp()
        if instant > after + 0.5:
            return instant
    raise ValueError("no next run found")


def describe(rule: dict) -> str:
    rule = normalise(rule)
    hour, minute = (int(part) for part in rule["time"].split(":"))
    clock = f"{(hour % 12) or 12}:{minute:02d} {'AM' if hour < 12 else 'PM'}"
    if rule["every"] == "once":
        from datetime import date
        return f"Once on {date.fromisoformat(rule['date']).strftime('%a %d %b').replace(' 0', ' ')} at {clock}"
    when = {"day": "Every day", "weekdays": "Every weekday", "week": f"Every {WEEKDAYS[rule['weekday']]}"}[rule["every"]]
    return f"{when} at {clock}"


def create(store: Store, conversation_id: str, *, rule: dict, timezone_name: str, instruction: str,
           helper_id: str | None = None, notify: str = "in_app", missed: str = "run_once") -> dict:
    schedule_id = new_id("s_")
    rule = normalise(rule)
    store.insert("schedules", id=schedule_id, conversation_id=conversation_id, helper_id=helper_id, rule=json.dumps(rule),
                 timezone=timezone_name or "UTC", instruction=instruction[:1000], notify=notify,
                 missed=missed if missed in ("run_once", "skip") else "run_once",
                 next_run_at=next_run(rule, timezone_name, time.time()), created_at=time.time())
    return get(store, schedule_id)  # type: ignore[return-value]


def get(store: Store, schedule_id: str) -> dict | None:
    row = store.get("schedules", schedule_id)
    if row:
        row["rule"] = json.loads(row["rule"])
        row["text"] = describe(row["rule"])
        row["reminder"] = row["instruction"].startswith(REMIND)
        row["what"] = row["instruction"][len(REMIND):] if row["reminder"] else row["instruction"]
    return row


def list_for(store: Store, conversation_id: str | None = None) -> list[dict]:
    rows = store.query("SELECT id FROM schedules" + (" WHERE conversation_id=?" if conversation_id else "") + " ORDER BY created_at",
                       (conversation_id,) if conversation_id else ())
    return [get(store, r["id"]) for r in rows]


def update(store: Store, schedule_id: str, **changes) -> dict | None:
    row = get(store, schedule_id)
    if row is None:
        return None
    fields: dict = {}
    rule = normalise(changes["rule"]) if "rule" in changes else row["rule"]
    tz_name = changes.get("timezone", row["timezone"])
    if "rule" in changes or "timezone" in changes:
        fields.update(rule=json.dumps(rule), timezone=tz_name, next_run_at=next_run(rule, tz_name, time.time()))
    for key in ("instruction", "notify", "missed"):
        if key in changes:
            fields[key] = changes[key]
    if "status" in changes and changes["status"] in ("active", "paused"):
        fields["status"] = changes["status"]
        if changes["status"] == "active" and rule["every"] != "once":     # resuming never fires for the time it was paused
            fields["next_run_at"] = next_run(rule, tz_name, time.time())
    store.update("schedules", schedule_id, **fields)
    return get(store, schedule_id)


def delete(store: Store, schedule_id: str) -> bool:
    return store.execute("DELETE FROM schedules WHERE id=?", (schedule_id,)).rowcount > 0


def due(store: Store, now: float | None = None) -> list[dict]:
    now = now or time.time()
    rows = store.query("SELECT id FROM schedules WHERE status='active' AND next_run_at IS NOT NULL AND next_run_at<=? "
                       "ORDER BY next_run_at", (now,))
    return [get(store, r["id"]) for r in rows]


def claim(store: Store, schedule: dict, now: float | None = None) -> str:
    """Take one due occurrence. Returns "run", "skip" or "" (someone else took it).

    The compare-and-set on ``next_run_at`` means two workers can never both
    fire the same occurrence.
    """
    now = now or time.time()
    if schedule["rule"]["every"] == "once":
        # A one-time occurrence is used up by whoever takes it: the row itself is the claim.
        taken = store.execute("DELETE FROM schedules WHERE id=? AND next_run_at=? AND status='active'",
                              (schedule["id"], schedule["next_run_at"])).rowcount
        return "run" if taken == 1 else ""
    upcoming = next_run(schedule["rule"], schedule["timezone"], now)
    late = now - schedule["next_run_at"] > LATE_AFTER
    action = "skip" if late and schedule["missed"] == "skip" else "run"
    fields = (upcoming, now if action == "run" else schedule["last_run_at"],
              "skipped a missed run" if action == "skip" else ("ran late (catch-up for a missed run)" if late else "ran on time"),
              schedule["id"], schedule["next_run_at"])
    changed = store.execute("UPDATE schedules SET next_run_at=?, last_run_at=?, last_outcome=? "
                            "WHERE id=? AND next_run_at=? AND status='active'", fields).rowcount
    return action if changed == 1 else ""
