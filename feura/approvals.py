"""Decisions only the user can make: approvals, questions, unclear outcomes.

A pending decision is answered exclusively through ``resolve()``/``answer()``,
which the HTTP layer calls after authenticating the *user's* browser session.
There is no tool, argument or text the model can produce that reaches this
code; decision ids are random and are never placed in the model's context.

Every decision is also written to the database. If the process stops while a
question is open, the question is still there after a restart and the answer
resumes the same job.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
import time
from dataclasses import dataclass, field


def digest_of(tool, args, payload) -> str:
    """Fingerprint of exactly what a decision card shows. Approving names it,
    so an approval can only apply to the version that was on screen."""
    shown = {"tool": tool, "args": args, "payload": payload}
    return hashlib.sha256(json.dumps(shown, sort_keys=True, default=str).encode()).hexdigest()[:16]


@dataclass
class PendingApproval:
    id: str
    conversation_id: str
    run_id: str
    call_id: str
    tool: str
    args: dict
    reason: str
    risk: str
    details: list[str]
    grant_key: str | None
    kind: str = "approval"          # approval | scope | question | uncertain
    payload: dict = field(default_factory=dict)
    job_id: str | None = None
    helper_id: str | None = None
    created_at: float = field(default_factory=time.time)
    future: asyncio.Future | None = None

    def public(self) -> dict:
        return {
            "approval_id": self.id, "decision_id": self.id, "kind": self.kind, "conversation_id": self.conversation_id,
            "run_id": self.run_id, "job_id": self.job_id, "helper_id": self.helper_id, "call_id": self.call_id,
            "tool": self.tool, "args": self.args, "reason": self.reason, "risk": self.risk, "details": self.details,
            "can_remember": self.grant_key is not None, "payload": self.payload, "created_at": self.created_at,
            "digest": digest_of(self.tool, self.args, self.payload),
        }


class ApprovalBroker:
    def __init__(self, store=None) -> None:
        self.store = store
        self._pending: dict[str, PendingApproval] = {}
        # conversation id -> grant keys the user chose to remember (memory only)
        self._grants: dict[str, set[str]] = {}

    def has_grant(self, conversation_id: str, grant_key: str | None) -> bool:
        return bool(grant_key) and grant_key in self._grants.get(conversation_id, set())

    def create(self, **fields) -> PendingApproval:
        pending = PendingApproval(id=secrets.token_urlsafe(18), **fields)
        pending.future = asyncio.get_running_loop().create_future()
        self._pending[pending.id] = pending
        if self.store is not None:
            self.store.insert("decisions", id=pending.id, conversation_id=pending.conversation_id, job_id=pending.job_id,
                              run_id=pending.run_id, call_id=pending.call_id, helper_id=pending.helper_id,
                              kind=pending.kind, payload=json.dumps(pending.public(), default=str),
                              created_at=pending.created_at)
        return pending

    def adopt(self, row: dict, run_id: str) -> PendingApproval:
        """Re-arm a stored, still unanswered decision after a restart or handoff."""
        data = json.loads(row["payload"] or "{}")
        pending = PendingApproval(
            id=row["id"], conversation_id=row["conversation_id"], run_id=run_id, call_id=row["call_id"] or "",
            tool=data.get("tool", ""), args=data.get("args", {}), reason=data.get("reason", ""), risk=data.get("risk", ""),
            details=data.get("details", []), grant_key="kept" if data.get("can_remember") else None, kind=row["kind"],
            payload=data.get("payload", {}), job_id=row["job_id"], helper_id=row["helper_id"], created_at=row["created_at"])
        pending.future = asyncio.get_running_loop().create_future()
        self._pending[pending.id] = pending
        return pending

    def answer(self, decision_id: str, answer: dict) -> PendingApproval | None:
        """Record the user's answer for a decision that a live run is waiting on."""
        pending = self._pending.pop(decision_id, None)
        if pending is None or pending.future is None or pending.future.done():
            return None
        if self.store is not None:
            self.store.update("decisions", decision_id, status="answered", answer=json.dumps(answer), answered_at=time.time())
        pending.future.set_result(answer)
        return pending

    def resolve(self, approval_id: str, decision: str, scope: str = "once") -> PendingApproval | None:
        """Approve or deny an action. Returns None for unknown/expired ids."""
        pending = self._pending.get(approval_id)
        if pending is None:
            return None
        approved = decision == "approve"
        if approved and scope == "conversation" and pending.grant_key and pending.kind == "approval":
            self._grants.setdefault(pending.conversation_id, set()).add(pending.grant_key)
        elif scope != "extend":
            scope = "once"
        return self.answer(approval_id, {"approved": approved, "scope": scope})

    def discard(self, approval_id: str, *, keep_stored: bool = False) -> None:
        """Stop waiting. ``keep_stored`` leaves the question open in the
        database (the process is stopping; the job will ask again on resume)."""
        pending = self._pending.pop(approval_id, None)
        if pending and pending.future and not pending.future.done():
            pending.future.cancel()
            if self.store is not None and not keep_stored:
                self.store.execute("UPDATE decisions SET status='withdrawn' WHERE id=? AND status='pending'", (approval_id,))

    def pending_for(self, conversation_id: str) -> list[dict]:
        if self.store is None:
            return [p.public() for p in self._pending.values() if p.conversation_id == conversation_id]
        rows = self.store.query("SELECT * FROM decisions WHERE conversation_id=? AND status='pending' ORDER BY created_at",
                                (conversation_id,))
        out = []
        for row in rows:
            data = json.loads(row["payload"] or "{}")
            data.update(decision_id=row["id"], approval_id=row["id"], kind=row["kind"], live=row["id"] in self._pending)
            out.append(data)
        return out

    def grants_for(self, conversation_id: str) -> list[str]:
        return sorted(self._grants.get(conversation_id, set()))

    def revoke_grants(self, conversation_id: str) -> None:
        self._grants.pop(conversation_id, None)
