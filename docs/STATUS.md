# feura: what exists, what is being built, what is verified

This file is the working inventory for the "finish Feura" work. It is updated as
pieces land. Three levels are kept apart on purpose:

- **UI**: a screen exists and behaves correctly in a browser.
- **Tested path**: the server-side behaviour is exercised by automated tests.
- **Deployed**: a live service is running somewhere. Nothing in this repository is
  deployed; anything that needs a hosted service says so.

## Inventory before this work (commit c1c0f79)

Stack: Python 3.11+, Starlette + uvicorn, SQLite (one file), plain JS/CSS front end,
no build step. One process, one user, bound to loopback.

| Area | State before | Notes |
|---|---|---|
| Routes | Working | 27 JSON/SSE routes: conversations, messages, retry, attachments, runs (events, cancel, revert), approvals, knowledge, memory, actions, status |
| Front end | Working | Home, task/result page with the send-to-result animation, inline file chips, checklist ticking, Retry, History list, Settings (model, sandbox, workspace; documents, memory, activity log behind it) |
| Database | Working | conversations, messages, runs, actions, checkpoints, memory, document index |
| Auth | Working, single user | Random session key in the launch link, HttpOnly cookie, Host/Origin checks. No accounts, no sign-in screen |
| Model adapter | Working | Ollama, OpenAI-compatible, Claude (official SDK), scripted provider for tests. Never run against a real local model in this environment |
| Tools | Working | Files, edits, sandboxed terminal, web search/fetch, document search, memory, plan |
| Permissions | Working, per call | Application-enforced allow/ask/deny; approvals held in memory; "allow for this chat" forgotten on restart |
| Execution | In-process only | A run is an asyncio task inside the server. Stopping the server marks it interrupted; Retry continues from stored history |
| Background workers | Missing | No job queue, no leases, no second worker |
| Scheduler | Missing | |
| Helpers | Missing | |
| Task-scoped autonomy | Missing | Only per-call approval existed |
| Review of edits | Missing | Replies were plain messages; no versions |
| External integrations | Missing | No mail, calendar or storage connectors |
| Cloud execution | Missing | No cloud service, no hosted store, no deployment configuration |
| Native / share targets | Missing | Web only. No iOS/Android app, no browser extension |
| Mocked features | None in the product | The scripted provider is a test double and says so in the UI |

## What is being added

1. Durable jobs: states, worker ownership with leases, resume from stored history,
   persisted decisions (approvals, questions), operation records with receipts.
2. Task-scoped autonomy grants, enforced before every side effect.
3. Results as versioned artifacts (checklist, document), edit proposals with a word diff.
4. Email integration (SMTP adapter, preview, receipt, Draft vs Sent).
5. Helpers, schedules and a server-side scheduler.
6. A cloud worker role with handoff and "waiting for your PC" states.
7. Give to Feura: capture of files, links, selected text and email, idempotent submit.
8. Proactive Mode: standing Helper agreements driven by workspace-folder events.
9. Screens for all of the above in the approved design.

Progress and verification are recorded at the end of this file.
