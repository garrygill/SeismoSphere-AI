"""Approval broker: the only path by which an "ask" decision becomes "yes".

A pending approval is resolved exclusively by ``resolve()``, which the HTTP
layer calls after authenticating the *user's* browser session. There is no
tool, argument or text the model can produce that reaches this code; approval
ids are random and are never placed in the model's context.
"""

from __future__ import annotations

import asyncio
import secrets
import time
from dataclasses import dataclass, field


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
    created_at: float = field(default_factory=time.time)
    future: asyncio.Future | None = None

    def public(self) -> dict:
        return {
            "approval_id": self.id, "conversation_id": self.conversation_id, "run_id": self.run_id,
            "call_id": self.call_id, "tool": self.tool, "args": self.args, "reason": self.reason,
            "risk": self.risk, "details": self.details, "can_remember": self.grant_key is not None,
            "created_at": self.created_at,
        }


class ApprovalBroker:
    def __init__(self) -> None:
        self._pending: dict[str, PendingApproval] = {}
        # conversation id -> grant keys the user chose to remember (memory only)
        self._grants: dict[str, set[str]] = {}

    def has_grant(self, conversation_id: str, grant_key: str | None) -> bool:
        return bool(grant_key) and grant_key in self._grants.get(conversation_id, set())

    def create(self, **fields) -> PendingApproval:
        pending = PendingApproval(id=secrets.token_urlsafe(18), **fields)
        pending.future = asyncio.get_running_loop().create_future()
        self._pending[pending.id] = pending
        return pending

    def resolve(self, approval_id: str, decision: str, scope: str = "once") -> PendingApproval | None:
        """Record the user's decision. Returns None for unknown/expired ids."""
        pending = self._pending.pop(approval_id, None)
        if pending is None or pending.future is None or pending.future.done():
            return None
        approved = decision == "approve"
        if approved and scope == "conversation" and pending.grant_key:
            self._grants.setdefault(pending.conversation_id, set()).add(pending.grant_key)
        else:
            scope = "once"
        pending.future.set_result({"approved": approved, "scope": scope})
        return pending

    def discard(self, approval_id: str) -> None:
        pending = self._pending.pop(approval_id, None)
        if pending and pending.future and not pending.future.done():
            pending.future.cancel()

    def pending_for(self, conversation_id: str) -> list[dict]:
        return [p.public() for p in self._pending.values() if p.conversation_id == conversation_id]

    def grants_for(self, conversation_id: str) -> list[str]:
        return sorted(self._grants.get(conversation_id, set()))

    def revoke_grants(self, conversation_id: str) -> None:
        self._grants.pop(conversation_id, None)
