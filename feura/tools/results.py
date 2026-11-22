"""Tools for asking the user, saving results and acting through connected accounts."""

from __future__ import annotations

import asyncio

from pydantic import Field

from .. import artifacts, grants as grant_rules, integrations
from ..permissions import Decision
from .base import Tool, ToolArgs, ToolError, ToolResult, require


class AskUserArgs(ToolArgs):
    question: str = Field(min_length=3, max_length=400, description="One focused question for the user.")
    options: list[str] = Field(default_factory=list, max_length=5, description="Optional short answer choices.")


class AskUser(Tool):
    name = "ask_user"
    description = ("Ask the user ONE focused question and wait for the answer. Use it only when missing "
                   "information would materially change the result. Do the unambiguous work first.")
    Args = AskUserArgs

    def check(self, args, ctx):
        return Decision.allow("ask the user a question", "read")

    async def run(self, args, ctx):
        if ctx.ask is None:
            raise ToolError("questions are not available here")
        answer = await ctx.ask(args.question, args.options)
        return ToolResult(True, f"The user answered: {answer}", summary=f"asked: {args.question[:80]}",
                          data={"question": args.question, "answer": answer})


class SaveDocumentArgs(ToolArgs):
    title: str = Field(min_length=1, max_length=120, description="Short title of the document.")
    content: str = Field(min_length=1, description="The complete document text in Markdown.")
    note: str = Field("", max_length=200, description="One line saying what changed, when revising.")


class SaveDocument(Tool):
    name = "save_document"
    description = ("Save a document you wrote for the user (a draft, letter, update, summary) so it is kept with "
                   "versions. If a document with this title already exists in the task, your text is shown to the "
                   "user as a suggested edit next to the original, and they decide whether to apply it.")
    Args = SaveDocumentArgs

    def check(self, args, ctx):
        return Decision.allow("save a document in this task", "write")

    def display_args(self, args):
        text = args.content
        return {"title": args.title, "note": args.note,
                "content": text if len(text) <= 1500 else text[:1500] + f"\n… ({len(text)} chars total)"}

    async def run(self, args, ctx):
        store = ctx.store
        task_id = _task_id(ctx)
        existing = artifacts.find(store, task_id, "document", args.title) or (
            artifacts.find(store, task_id, "document") if args.note else None)
        if existing is None:
            created = artifacts.create(store, task_id, "document", args.title, args.content, _author(ctx))
            ctx.emit({"type": "artifact", "artifact_id": created["id"], "kind": "document", "change": "created"})
            return ToolResult(True, f"Saved as document \"{created['title']}\" (id {created['id']}). It is shown to the "
                                    f"user; do not repeat its full text in your reply. Refer to it as [[artifact:{created['id']}]].",
                              summary=f"saved document: {created['title']}", data={"artifact": created["id"]})
        if existing["content"].strip() == args.content.strip():
            return ToolResult(True, "The document already has exactly this text; nothing changed.", summary="no change")
        version = artifacts.propose(store, existing["id"], args.content, _author(ctx), args.note)
        ctx.emit({"type": "artifact", "artifact_id": existing["id"], "kind": "document", "change": "proposed"})
        return ToolResult(True, f"Your revision of \"{existing['title']}\" is shown to the user as a suggested edit "
                                f"(version {version}) next to the original. It is NOT applied yet: the user chooses "
                                f"Apply edit or Keep original. Say that briefly; do not repeat the text.",
                          summary=f"suggested an edit to: {existing['title']}",
                          data={"artifact": existing["id"], "proposed": version})


class ChecklistChange(ToolArgs):
    text: str = Field(min_length=1, max_length=300, description="The action item.")
    owner: str = Field("", max_length=80, description="Who does it, if the source says so. Empty if unclear.")
    due: str = Field("", max_length=80, description="Deadline, if the source gives one. Empty if unclear.")
    source_quote: str = Field("", max_length=400, description="The exact passage in the source this item comes from.")
    replaces: str = Field("", max_length=20, description="Id of an existing item this updates (e.g. i3). Empty to add.")


class UpdateChecklistArgs(ToolArgs):
    artifact: str = Field(description="Id of the checklist to update.")
    items: list[ChecklistChange] = Field(min_length=1, max_length=30, description="Items to add or update.")
    source: str = Field("", max_length=300, description="Workspace path of the file these items come from.")
    why: str = Field(min_length=5, max_length=300, description="One sentence: why these changes follow from the source.")


class UpdateChecklist(Tool):
    name = "update_checklist"
    description = ("Add or update items in an existing checklist, each linked to the passage it came from. "
                   "Never changes an item the user edited more recently; that is reported as a conflict instead.")
    Args = UpdateChecklistArgs

    def check(self, args, ctx):
        artifact = artifacts.get(ctx.store, args.artifact)
        if artifact is None or artifact["kind"] != "checklist":
            return Decision.deny("there is no checklist with that id")
        if artifact["conversation_id"] == ctx.conversation_id and not ctx.helper_id:
            return Decision.allow("update this task's own checklist", "write")
        return Decision.ask(f"update the checklist \"{artifact['title']}\"", "write",
                            details=[f"add or change: {i.text}" for i in args.items[:6]])

    async def run(self, args, ctx):
        require(self.check(args, ctx), ctx)
        outcome = artifacts_update(ctx, args)
        ctx.emit({"type": "artifact", "artifact_id": args.artifact, "kind": "checklist", "change": "updated"})
        return outcome


def artifacts_update(ctx, args) -> ToolResult:
    """Apply checklist changes with conflict detection and an operation record."""
    import json
    import time
    store = ctx.store
    artifact = artifacts.get(store, args.artifact)
    before = json.dumps(artifact["content"])
    items = artifact["content"]
    by_id = {i["id"]: i for i in items}
    by_text = {" ".join(i["text"].lower().split()): i for i in items}
    author = _author(ctx)
    added, updated, conflicts, unchanged = [], [], [], []
    for change in args.items:
        source = {"path": args.source, "quote": change.source_quote} if (args.source or change.source_quote) else None
        target = by_id.get(change.replaces) or by_text.get(" ".join(change.text.lower().split()))
        if target is None:
            item = artifacts.new_item(items, change.text, owner=change.owner, due=change.due, source=source, by=author)
            items.append(item)
            by_id[item["id"]] = item
            added.append(item)
            continue
        wanted = {k: v for k, v in (("text", " ".join(change.text.split())), ("owner", change.owner), ("due", change.due))
                  if v and v != target.get(k)}
        if not wanted:
            unchanged.append(target)
            continue
        helper_last = target.get("updated_at") or 0
        if target.get("user_edited_at") and target["user_edited_at"] >= helper_last - 0.001 and target.get("by") != "user" \
                and any(target.get(k) for k in wanted):
            conflicts.append({"item": target["id"], "current": {k: target.get(k) for k in wanted}, "suggested": wanted})
            continue
        target.update(wanted)
        target["updated_at"] = time.time()
        if source:
            target["source"] = source
        updated.append(target)
    if added or updated:
        store.execute("UPDATE artifact_versions SET content=? WHERE artifact_id=? AND version=?",
                      (json.dumps(items), artifact["id"], artifact["version"]))
        store.update("artifacts", artifact["id"], updated_at=time.time())
        artifacts._touch(store, artifact["conversation_id"])
        now = time.time()
        summary = "; ".join([f"added “{i['text']}”" for i in added] + [f"updated “{i['text']}”" for i in updated])
        store.execute("INSERT OR REPLACE INTO operations(id,conversation_id,job_id,call_id,helper_id,tool,provider,summary,"
                      "why,status,receipt,undo,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                      (ctx.op_id or f"op_{ctx.run_id}_{ctx.call_id}", artifact["conversation_id"], ctx.job_id, ctx.call_id,
                       ctx.helper_id, "update_checklist", "feura checklist", summary[:400], args.why, "confirmed",
                       json.dumps({"artifact": artifact["id"], "added": [i["id"] for i in added],
                                   "updated": [i["id"] for i in updated], "source": args.source}),
                       json.dumps({"artifact": artifact["id"], "version": artifact["version"], "content": json.loads(before)}),
                       now, now))
    lines = []
    if added:
        lines.append("Added: " + "; ".join(f"{i['text']} ({i['id']})" for i in added))
    if updated:
        lines.append("Updated: " + "; ".join(f"{i['text']} ({i['id']})" for i in updated))
    if unchanged:
        lines.append(f"Already up to date: {len(unchanged)} item(s).")
    if conflicts and ctx.harness is not None:
        # The user's newer edit wins, and they are told that something wanted to change it.
        for conflict in conflicts:
            wanted = ", ".join(f"{key} to “{value}”" for key, value in conflict["suggested"].items())
            ctx.harness.notify(artifact["conversation_id"], "conflict",
                               f"Your edit was kept: “{by_id[conflict['item']]['text']}”. "
                               f"{'A Helper' if ctx.helper_id else 'Feura'} wanted to change {wanted}"
                               f"{' from ' + args.source if args.source else ''}, but you changed this item more recently.",
                               helper_id=ctx.helper_id)
    if conflicts:
        lines.append("NOT changed because the user edited them more recently: "
                     + "; ".join(f"{c['item']} (kept {c['current']}, you suggested {c['suggested']})" for c in conflicts)
                     + ". Tell the user about this conflict; do not try again.")
    return ToolResult(True, "\n".join(lines) or "Nothing to change.",
                      summary=f"{len(added)} added, {len(updated)} updated" + (f", {len(conflicts)} conflict(s)" if conflicts else ""),
                      data={"artifact": artifact["id"], "added": [i["id"] for i in added], "updated": [i["id"] for i in updated],
                            "conflicts": conflicts, "why": args.why})


class SendEmailArgs(ToolArgs):
    to: list[str] = Field(min_length=1, max_length=20, description="Recipient addresses.")
    subject: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, description="Plain-text body.")
    cc: list[str] = Field(default_factory=list, max_length=20)
    attachments: list[str] = Field(default_factory=list, max_length=10, description="Workspace paths of files to attach.")
    account: str = Field("", description="Which connected account to send from. Empty = the default one.")


class SendEmail(Tool):
    name = "send_email"
    description = ("Send an email from the user's connected account. The user sees the exact message and approves "
                   "it unless this task already has permission for these recipients. If no account is connected "
                   "this tool refuses: then give the user the text as a draft, clearly labelled Draft.")
    Args = SendEmailArgs
    external = True
    timeout = 90

    def provider_name(self, ctx):
        account = integrations.email_account(ctx.store)
        return account["config"]["host"] if account else "the mail server"

    def describe(self, args) -> str:
        return f"email to {', '.join(args.to)}: “{args.subject}”"

    def check(self, args, ctx):
        account = integrations.email_account(ctx.store, args.account)
        if account is None:
            return Decision.deny("no email account is connected (the user can connect one in Settings); "
                                 "give them the message as a draft instead")
        for path in args.attachments:
            decision, _ = ctx.engine.check_read(path, what="attach")
            if decision.action != "allow":
                return decision
        return Decision.ask(f"send an email from {account['name']} to {', '.join(args.to)}", "external",
                            details=[f"from: {account['name']}", f"subject: {args.subject}"])

    def display_args(self, args):
        return {"from": args.account or "default account", "to": args.to, "cc": args.cc, "subject": args.subject,
                "body": args.body, "attachments": args.attachments}

    async def run(self, args, ctx):
        require(self.check(args, ctx), ctx)
        account = integrations.email_account(ctx.store, args.account)
        files = []
        for path in args.attachments:
            info = ctx.engine.resolve(path)
            if not info.path.is_file():
                raise ToolError(f"attachment not found: {path}")
            files.append(info.path)
        try:
            receipt = await asyncio.to_thread(integrations.send_email, account, to=args.to, cc=args.cc, subject=args.subject,
                                              body=args.body, attachments=files, operation_id=ctx.op_id)
        except integrations.SendOutcome as exc:
            if exc.uncertain:
                return ToolResult(False, f"The email may or may not have been sent: {exc}. Do NOT send it again; "
                                         f"tell the user the outcome is unconfirmed.", summary=f"outcome unknown: {exc}",
                                  data={"uncertain": True})
            return ToolResult(False, f"The email was NOT sent: {exc}.", summary=f"not sent: {exc}")
        refused = f" Refused: {', '.join(receipt['refused'])}." if receipt["refused"] else ""
        return ToolResult(True, f"Sent. {receipt['provider']} accepted the message for {', '.join(receipt['accepted'])} "
                                f"at {receipt['at']}.{refused}",
                          summary=f"sent to {', '.join(receipt['accepted'])}, confirmed by {receipt['provider']}",
                          data={"receipt": receipt})


def _task_id(ctx) -> str:
    """Results belong to the task; a Helper saves into its parent task."""
    conv = ctx.store.get_conversation(ctx.conversation_id)
    return conv["parent_id"] if conv and conv.get("parent_id") else ctx.conversation_id


def _author(ctx) -> str:
    return f"helper:{ctx.helper_id}" if ctx.helper_id else "feura"


class CreateHelperArgs(ToolArgs):
    name: str = Field(min_length=2, max_length=60, description="Short name, e.g. Follow-up Helper.")
    job: str = Field(min_length=8, max_length=600, description="The one job this Helper does for the task.")


class CreateHelper(Tool):
    name = "create_helper"
    description = ("Create a Helper: a small assistant that does one recurring or follow-up job for this task. "
                   "The user is asked first. A Helper can read the task and its results and ask questions; "
                   "it cannot change files, run commands or send anything.")
    Args = CreateHelperArgs

    def check(self, args, ctx):
        if ctx.helper_id:
            return Decision.deny("a Helper cannot create Helpers")
        return Decision.ask(f"create a Helper named \"{args.name}\"", "write", details=[f"will: {args.job}"])

    async def run(self, args, ctx):
        require(self.check(args, ctx), ctx)
        from .. import helpers
        helper = helpers.create(ctx.harness, ctx.conversation_id, args.name, args.job)
        ctx.emit({"type": "helper", "helper_id": helper["id"], "change": "created"})
        return ToolResult(True, f"Created the Helper \"{helper['name']}\". It has not run yet: the user can run or "
                                f"schedule it from the task. Tell them that.", summary=f"created Helper: {helper['name']}",
                          data={"helper": helper["id"]})


class SetReminderArgs(ToolArgs):
    text: str = Field(min_length=3, max_length=300, description="What to remind the user of, in their own words.")
    date: str = Field(description="The day, as YYYY-MM-DD.")
    time: str = Field("09:00", description="The time of day, 24-hour HH:MM.")


class SetReminder(Tool):
    name = "set_reminder"
    description = ("Remind the user of something at a date and time; they get a notification then. Use it when "
                   "they say \"remind me\" or want to save a thought for later.")
    Args = SetReminderArgs

    def check(self, args, ctx):
        if ctx.helper_id:
            return Decision.deny("a Helper cannot set reminders")
        return Decision.allow("set a reminder for the user", "write")

    async def run(self, args, ctx):
        require(self.check(args, ctx), ctx)
        from .. import inbox
        try:
            schedule = inbox.remind(ctx.harness, args.text, args.date, args.time, ctx.conversation_id)
        except ValueError as exc:
            raise ToolError(f"the reminder was not set: {exc}. Give a future day as YYYY-MM-DD and a time as HH:MM.") from exc
        ctx.emit({"type": "helper", "change": "reminder"})
        return ToolResult(True, f"Reminder set: {schedule['text']} ({schedule['timezone']}): {schedule['what']}. "
                                f"Tell the user exactly this day and time.",
                          summary=f"reminder set: {schedule['text']}", data={"schedule": schedule["id"]})


class LookAtMyDayArgs(ToolArgs):
    pass


class LookAtMyDay(Tool):
    name = "look_at_my_day"
    description = ("See what is on the user's plate: their sorted inbox, deadlines, reminders and open checklist "
                   "items. Read-only. Use it when asked to plan their day or say what needs them.")
    Args = LookAtMyDayArgs

    def check(self, args, ctx):
        return Decision.allow("look at the user's inbox summary, reminders and checklists", "read")

    async def run(self, args, ctx):
        import time
        from .. import inbox, schedules
        store = ctx.store
        seen = inbox.overview(store)
        lines = [f"Inbox: {seen['line'] or 'nothing has been sorted yet'}"]
        for group in seen["groups"][:3]:
            for item in group["items"][:8]:
                extra = "".join(f" ({label} {item[key]})" for key, label in (("due", "due"), ("amount", "amount")) if item.get(key))
                lines.append(f"- [{group['label']}] {item['summary'] or item['subject']}{extra}, from {item['sender']}")
        soon = [s for s in schedules.list_for(store) if s["status"] == "active" and s["next_run_at"]
                and s["next_run_at"] < time.time() + 7 * 86400 and s["instruction"] != "@summary"]
        lines.append("Reminders and schedules in the next week:" if soon else "No reminders or schedules in the next week.")
        lines += [f"- {s['text']}: {s['what']}" for s in sorted(soon, key=lambda s: s["next_run_at"])[:10]]
        rows = store.query("SELECT a.id FROM artifacts a JOIN conversations c ON c.id=a.conversation_id "
                           "WHERE a.kind='checklist' AND c.kind='task' ORDER BY a.updated_at DESC LIMIT 5")
        for row in rows:
            listed = artifacts.get(store, row["id"])
            open_items = [i for i in listed["content"] if not i["done"]]
            if open_items:
                lines.append(f"Open in the checklist \"{listed['title']}\":")
                lines += [f"- {i['text']}" + (f" (due {i['due']})" if i.get("due") else "") for i in open_items[:8]]
        return ToolResult(True, "\n".join(lines), summary="looked at the inbox, reminders and checklists",
                          untrusted=True, origin="the user's inbox summary and lists")


RESULT_TOOLS = [AskUser, SaveDocument, UpdateChecklist, SendEmail, CreateHelper, SetReminder, LookAtMyDay]
__all__ = ["RESULT_TOOLS", "grant_rules"]
