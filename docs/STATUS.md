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

## What was added

| Area | What exists now | Level |
|---|---|---|
| Durable jobs | A request is a job with states (queued, running, waiting for input, waiting for approval, waiting for your PC, paused, completed, failed, cancelled). One worker owns it through a 20 second lease; history is the checkpoint; a restart or another worker continues the same job without repeating finished steps | Tested path |
| Decisions | Approvals, questions (`ask_user`) and "did this go through?" are stored. They survive a restart; the answer resumes the same job. An approval names the fingerprint of what was on screen | Tested path + UI |
| Task permission | "Run autonomously" opens a sheet with the exact task, allowed actions, files/accounts, where it runs, limits and a stopping condition. "Allow and start" creates a grant for that one job. Coverage is checked before every side effect, including retries and Helpers; out-of-scope steps pause and ask; Pause, Stop, Revoke | Tested path + UI |
| Operations | External actions get a stable id and a receipt. After an interruption a started action is reconciled or put to the user (it went through / do it again / leave it); never replayed blindly | Tested path |
| Results | Checklists and documents are versioned artifacts. Checklists are editable (tick, edit, add, remove). A revised document is a suggestion shown as Original / Suggested with changed words marked; Apply edit, Keep original, Undo last change, Copy, Download. Tables render | Tested path + UI |
| Email | SMTP adapter with setup form, sign-in test, preview card (from, to, subject, body, attachments), receipt, "Draft" vs "Sent". Shown as "Not connected" until configured | Tested path against a local SMTP stub. **No real mail server was used** |
| Helpers | A Helper belongs to a task, has its own restricted tools, a line in the task, a detail page, pause / resume / end. Feura can propose one (`create_helper`, asks first) | Tested path + UI |
| Schedules | Editable sentence, time zone, missed-run policy, next actual run shown before saving; pause, resume, delete. The scheduler runs in the worker loop, not the browser. Daylight saving handled by converting each occurrence from local time | Tested path + UI |
| Worker roles | `feura serve` is the PC worker. `feura worker --cloud` is a second process on the same data folder that sees only files copied for a task. Three choices per task: this device only, cloud only, prefer this device and continue in the cloud (needs explicit consent) | Tested path (two real processes). **Not deployed: no hosted cloud service exists** |
| Give to Feura | A file, link, selected text or email becomes a shared item with a chip; the chip previews exactly what was received; one task per item however often Send is pressed; Cancel discards. Web Share Target manifest and `/share` handler | Tested path + UI on desktop web. **Share target not tested on a real device; no native iOS/Android target exists** |
| Proactive Mode | A Helper with a standing agreement watches a folder in the Feura workspace. Starts off; "Activate Helper" is the only thing that creates its permission; Try on one item; deduplicated events; grouped rapid edits; undo; "Why did Feura do this?"; Pause all Helpers | Tested path + UI |
| History | Real tasks with state and last result; search; filters for running, waiting, completed | UI + tested path |
| Settings | Connected tools and accounts, devices, cloud execution, active permissions, Helpers and schedules, notifications, appearance | UI |
| Inbox | Read-only IMAP adapter (Gmail and iCloud by app password; Outlook described as usually needing Microsoft sign-in). Sorting into four groups by a rule or by the model (fenced, one permitted result, validated). One exact summary line, optional morning line, Draft a reply, Sum up, Add to calendar (.ics), Remind me, Move, Done. Email files can be added by hand | Tested path + UI. **No real mailbox was used.** OAuth sign-in with Google/Microsoft is not built |
| Reminders | One-time reminders from the writing line (`set_reminder`) or an inbox row. Fire once as a notification, no model involved. Optional desktop notifications while a tab is open | Tested path + UI |
| Ideas | Four groups on Home; "For you" is built from real state (inbox, waiting tasks, reminders, open checklist items); hide and replace, remembered on the server | UI + tested path |
| Themes | Day (the original page), Evening (golden sun scene), Night; Automatic follows the clock (6:00 / 17:00 / 20:00). Saved on the server | UI + tested path. The hours are fixed: there is no location, so no real sunset time |

## What is not there

- **No deployed cloud worker.** Cloud execution is a worker role you start yourself against the same data
  folder. A hosted service would need a shared database or sync, user accounts and file upload; none of that
  is built. With only this PC running, tasks set to "cloud only" wait and say so.
- **The web UI is served by the PC process.** While the PC is off the browser cannot show a task that a cloud
  worker is continuing; you see the result, with "Continued in the cloud after your device disconnected.",
  when the PC is back.
- **No native apps.** There is no iOS or Android project, so there is no iPhone share-sheet entry point; that
  needs an iOS app target with a Share Extension. There is no browser extension either. The Web Share Target
  only works where a browser supports it for an installed web app (Chrome on Android), over a secure origin
  that the phone can reach; a loopback app on a PC is not that.
- **Notifications are in the app only** (Settings › Notifications). No email, push or phone notifications.
- **Single user.** One person, one session key. "Bound to the right account" for a share received before
  sign-in means bound to the browser that shared it, by cookie.
- **Images** can be shared and previewed, but no model path for reading images was verified. So "send a photo of a
  document" or "turn a screenshot into an event" is not offered.
- **No calendar account.** A deadline can be downloaded as a calendar entry; nothing is written to a calendar.
- **Mail sign-in with Google or Microsoft** needs an application registered with them (a client ID). Until then the
  inbox works with app passwords where the provider allows them.
- **Spending limits** do not apply: nothing here can pay for anything. Limits are time, action counts and rate.
- Still true from before: no real local model and no Windows run were possible in the build environment.

## Verification

Run on Linux, Python 3.13, with the scripted model. Numbers are from the last run before the commit that
contains this file.

- `python -m pytest`: see the count in the README. Includes `tests/test_handoff_processes.py`, which starts the
  server and a cloud worker as real processes, kills the server mid-task and checks that the cloud worker
  continues the same job once, that a device-only task waits and says why, and that a step needing the PC is
  parked and finished by the PC exactly once.
- `tests/browser/ui_test.js`: 77 checks (send-to-result sequence, checklist, retry, approvals; desktop, phone,
  reduced motion).
- `tests/browser/flows_test.js`: 64 checks (compare and apply an edit, undo, reopen from History; Helper,
  schedule preview, pause; permission sheet, out-of-scope pause, revoke; a question answered after a reload; where a task runs with consent; a failed email connection; Give to Feura by file, share target
  and pasted link, preview, cancel; Proactive Mode activate, matching file, unrelated file, duplicate, pause
  all, undo, turn off; phone, keyboard only, reduced motion).

- `tests/browser/inbox_test.js`: 25 checks (ideas, inbox sorting from email files, follow-up actions, reminders,
  plan my day, honest connection states, phone).
- `tests/browser/theme_test.js`: 21 checks (automatic choice by hour, measured contrast per theme, saving, another
  browser, phone, reduced motion).

Acceptance scenarios from the brief:

| # | Scenario | Result |
|---|---|---|
| 1 | Attach notes, get a checklist, tick, refresh, continue | Pass (browser) |
| 2 | Ask for an edit, compare, apply, follow up in the same task | Pass (browser) |
| 3 | Follow-up Helper, schedule, preview next run, pause; paused schedule does not run | Pass (browser for the screens; unit test for "does not run") |
| 4 | One autonomous task: permitted steps run, out-of-scope pauses, revocation stops new actions | Pass (browser; unit tests for revocation mid-run) |
| 5 | Cloud-eligible run, PC disconnects, cloud resumes the same job once; PC reconnects, nothing duplicated | Pass with two real processes. Not shown in the browser while the PC is off (see above) |
| 6 | Same with a local-only step and with fallback disabled: progress kept, waiting explained | Pass with two real processes |
| 7 | Phone, keyboard only, reduced motion; failure, retry, cancel, expired permission, worker restart | Pass (browser for the first five; unit tests for expiry and restart) |
