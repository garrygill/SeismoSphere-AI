<img src="docs/logo.png" alt="feura logo" width="96">

# feura

A local AI assistant with an agent harness: it chats, plans, reads and edits files, runs
sandboxed terminal commands, searches the web and answers from documents you import,
and it asks before doing anything risky. It runs on your own PC with an open-weight
model; no paid API is required.

![The home screen with a request being written](docs/home.png)

![The result: the request, then a checklist that can be ticked off](docs/checklist.png)

## What this is and is not

- It is a harness (tool loop, permissions, memory, retrieval, UI) around a downloadable
  open-weight model. It is comparable in function to tools like Claude Code, not a copy
  of one: no proprietary model weights, hidden instructions or training data are
  included, and none could be.
- A 9B model on a 12 GB card is much weaker than a frontier cloud model. Expect it to
  handle focused tasks (edit this file, run these tests, find this in my documents) and
  to need more guidance on long, open-ended work.
- Your documents are used by **retrieval**: they are indexed on your disk and looked
  up at question time. The model is **not trained** on them and its weights never change.

## Quick start (Windows 10/11)

1. Install **Python 3.11 or newer** from <https://www.python.org/downloads/> (tick
   "Add python.exe to PATH"). Tested with Python 3.13.
2. Install **Ollama** from <https://ollama.com/download> (it uses your NVIDIA GPU
   automatically; keep your NVIDIA driver current).
3. Open PowerShell in this folder and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
   ```

   This creates `.venv`, installs the dependencies, downloads the two models
   (`qwen3.5:9b` for chat, `nomic-embed-text` for semantic search; about 7 GB) and runs
   `feura doctor`, which checks the installation against your real model.
4. Start it:

   ```powershell
   .\run.bat
   ```

   feura prints a link such as `http://127.0.0.1:8765/?k=…` and opens it in your
   browser. The `k=` part is this session's key; the page does not work without it.

To work on a specific project: `.\run.bat --workspace C:\Users\you\projects\myrepo`.

Manual equivalent of the setup script:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
ollama pull qwen3.5:9b
ollama pull nomic-embed-text
.\.venv\Scripts\python.exe -m feura doctor
.\.venv\Scripts\python.exe -m feura serve
```

Recommended Ollama settings for a 12 GB card (set as Windows user environment
variables, then restart Ollama): `OLLAMA_FLASH_ATTENTION=1` and
`OLLAMA_KV_CACHE_TYPE=q8_0` (halves context memory). feura sends the context size
itself (`context_window` in the config), so `OLLAMA_CONTEXT_LENGTH` is not needed.
After the first chat, run `ollama ps`: it should say `100% GPU`. If it shows a CPU
share, lower `context_window`.

## Model choice

Default: **`qwen3.5:9b`** (Qwen3.5 9B, Q4_K_M quantization, about 6.6 GB) through Ollama.

| Option | Why / why not |
|---|---|
| `qwen3.5:9b` (default) | Newest small Qwen, tool calling and reasoning support, small enough to leave several GB of the 12 GB card for context. Ollama's own coding-agent guide uses `qwen3.5` as its local example. |
| `qwen3:14b` (fallback) | Larger (about 9.3 GB), Apache-2.0, but leaves room for only about 8k context on 12 GB and tops out at 40k. Use `context_window = 8192`. |
| `qwen3:8b` | Safe, small, older; use if 9B is too slow. |
| `gpt-oss:20b`, Mistral Small / Devstral 24B, Qwen3-Coder 30B | Do not fit 12 GB VRAM at usable quantization. |
| `gemma4:12b` | Fits, but open Ollama parser bugs were reported to drop tool calls; revisit later. |

The default context is 16384 tokens, which is conservative. If `ollama ps` still shows
100% GPU, raise `context_window` to 32768 for longer tasks.

How each fact was checked (2026-11-22), so you know what to trust:

| Fact | Status |
|---|---|
| Qwen3.5 exists; 9B/4B/2B released 2026-03-02 | Read on the QwenLM GitHub README |
| Ollama's agent guide uses `qwen3.5` locally and asks for a large context | Read in Ollama's docs on GitHub |
| Q4_K_M GGUF builds of Qwen3.5 2B/4B/9B are distributed | Read from the Docker Hub registry (`ai/qwen3.5` tag list) |
| Ollama tags `qwen3.5:9b` (also `latest`, listed as 6.6 to 7.6 GB) and `qwen3.5:9b-q4_K_M` (6.6 GB) exist | Read on ollama.com (`/library/qwen3.5/tags`) |
| Tool-calling, thinking and vision badges | Read on the same page |
| `nomic-embed-text` exists, 274 MB | Read on ollama.com (`/library/nomic-embed-text/tags`) |
| License is Apache-2.0 | Search snippets only, **not confirmed on a primary page** |
| Memory fit on an RTX 3060 | Estimate, not measured (no GPU in the build environment) |

Because the last two could not be confirmed remotely, and a web page says nothing about
what was actually downloaded, `feura doctor` checks on your machine: it prints the
parameter size, quantization and license line that your local Ollama reports for the
model, checks that it advertises the `tools` capability and performs a live tool-call
round trip. Run `ollama show qwen3.5:9b --license` to
read the full license before any commercial use.

## Using it

The interface is one quiet column: a writing line, your request, the reply.

- **Ask**: write a request on the line and press Enter or **Send**. The sentence you
  wrote moves up to become the *Your request* line of the result, so you can follow it.
- **Attach file** puts a file chip inside your sentence ("Turn `Meeting notes.txt` into
  a checklist"). The file is saved to the workspace's `attachments` folder and the
  assistant reads it from there; PDF and Word files are converted to text first.
- **While it works** a status line says what the assistant is actually doing ("Reading
  meeting notes…", "Running pytest…") with a **Stop** control. Replies are shown whole
  when they are ready rather than typed out. A reply that arrives at once skips the
  status line.
- **Checklists**: a to-do list in a reply is saved as a checklist you can tick, edit, add
  to, copy and download. It survives a restart and the assistant sees its current state
  on your next request. A revised list keeps your ticks; the earlier version stays
  visible, read-only, where it was.
- **Documents and edits**: longer writing is saved as a document. When you ask for a
  change, the suggestion appears as *Original* next to *Suggested* with the changed
  words marked. **Apply edit**, **Keep original**, or ask for something else on the line
  below. *Undo last change* brings the previous version back; no version is deleted.
- **Questions**: when one missing fact matters, Feura asks one question and continues
  the same request with your answer, also after a restart.
- **Run autonomously** (under the writing line) opens a short sheet: the exact task, what
  it may do (files, commands, web, email recipients), where it runs, limits and when it
  stops. **Allow and start** gives that one task permission. Anything outside it pauses
  that step and asks. The task shows the permission with **Pause** and **Revoke**.
- **Helpers**: *Add a Helper* on a task creates a small named assistant for one job
  (shown as a black puff with two eyes). A Helper can read the task and ask you
  questions; it cannot change files, run commands or send anything. Open it to change
  its job, schedule it, pause or end it.
- **Schedule**: an editable sentence ("Every Friday at 4:00 PM, remind me about
  unfinished checklist items") with a time zone and the next actual run shown before
  you save. Schedules run in the background worker, with the browser closed. If feura
  is not running at the time, the run happens once when it is back, or is skipped,
  as you chose.
- **Give to Feura**: drop or attach an email file (`.eml`), paste a link, or paste a
  long piece of selected text. It becomes a chip in the sentence; select the chip to
  see exactly what Feura received. Sharing something is context only; it never permits
  sending, publishing or contacting anyone.
- **A Helper that watches a folder** (on a checklist: *Keep up to date from a folder*):
  "When I add meeting notes to *Meeting notes*, update *My checklist* with new action
  items." It starts switched off. You review the agreement and press **Activate
  Helper**. Each change records which file and passage it came from, can be undone, and
  *Pause all Helpers* is in Settings.
- **Follow up** on the line beneath the result; it continues the same conversation.
- **Steps**: under a reply, "3 steps" opens the list of tool calls with their real
  status, arguments, permission decision and output. Steps that did not succeed are
  called out in the summary.
- **Approvals**: when an action needs permission, the request stops at a card that
  shows exactly what will run. *Approve once*, *Allow for this chat* (offered only for
  repeatable, non-destructive actions; forgotten when feura restarts) or *Deny*.
- **If something fails** your request stays on screen with the reason and a **Retry**
  button; retrying does not duplicate the request.
- **Undo file changes**: every file the assistant writes, edits, moves or deletes is
  checkpointed first. A request that changed files gets an undo control.
- **History** (top right) lists your tasks with their state and last result, with search
  and filters for running, waiting and completed. The home screen offers the most
  recent ones under *Pick up where you left off*.
- **Settings** (gear icon) shows connected accounts, devices, cloud execution, active
  permissions, Helpers and schedules, notifications, appearance, the model, sandbox and
  workspace, and leads to:
  - **Documents**: import a folder, a repository or single files (PDF, Word `.docx`,
    text, Markdown, source code). *Re-index* picks up changed and deleted files;
    *Remove* deletes the index entries (your original files are never touched).
  - **Memory**: short notes about the workspace, given to the model at the start of
    each new chat. A `FEURA.md` file in the workspace root is included as project notes.
  - **Activity log**: every attempted action with decision, outcome and duration. The
    same records are appended to `logs\actions.jsonl` in the data folder.

- **Inbox** (Ideas › *Sort my inbox*, or Settings): Feura reads your mail and sorts it
  into *Needs you today*, *Deadlines*, *Money* and *Can wait*, with one exact line on
  top ("2 need you today, 1 deadline on Friday. 14 can wait."). It only reads: the
  mailbox is opened read-only, and nothing is marked, moved, deleted or sent. Each row
  shows the passage it was sorted on and can be moved to another group. From a row you
  can **Draft a reply** (a draft you send yourself), **Sum up** a long thread, **Add to
  calendar** (downloads a calendar entry for the deadline) or **Remind me**. You can
  also add `.eml` files by hand without connecting anything. With a mailbox connected
  you can let Feura check by itself and give you the line each morning.
- **Reminders**: "Remind me tomorrow at 9 to call the dentist" sets a real one-time
  reminder. It shows on the home screen under *For you*, in Settings › Notifications,
  and as a desktop notification if you allow that (only while Feura is open in a tab).
- **Ideas** on the home screen, in four groups: *For you* (what actually needs you
  now), *Start here*, *Your day*, *Research and decisions*. **Use** puts an editable
  sentence on the writing line; **Hide** removes an idea and another takes its place.
- **Themes** (Settings › Appearance): **Day** is the original black-on-white page,
  **Evening** is warm paper with a golden sun going down behind two hills, **Night** is
  the same page with the lights off. **Automatic** (the default) follows this
  computer's clock: day from 6 AM, evening from 5 PM, night from 8 PM. Pick one to keep
  it whatever the time. The choice is saved with your data, so another browser shows
  the same theme.

Motion is limited to what changes (the sentence in flight, short fades, the checkmark)
and is switched off entirely when your system asks for reduced motion.

Data folder: `%LOCALAPPDATA%\feura` (config, database, logs, checkpoints, uploads).
Default workspace: `%LOCALAPPDATA%\feura\workspace`.

### Email

Settings › *Connect an email account* takes your mail server (SMTP) address, port, user
name and an app password. feura signs in once to check them; the password is stored in
`secrets.env` in the data folder and is never given to the model. Until an account is
connected Feura only writes drafts, labelled **Draft**. With an account, every message
is shown to you first (from, to, subject, body, attachments) unless that task was given
permission to send to those recipients. "Sent" appears only with the mail server's
confirmation. No mail server was available in the build environment: the adapter is
tested against a local stand-in only.

### Connecting a mailbox

The inbox reads mail over IMAP with an **app password** (not your normal password):

- **Gmail**: turn on 2-Step Verification, then create an app password in your Google
  Account under Security. Server `imap.gmail.com`, port 993.
- **iCloud Mail**: create an app-specific password at account.apple.com. Server
  `imap.mail.me.com`, port 993.
- **Outlook / Microsoft 365**: Microsoft usually refuses passwords from mail apps and
  requires Microsoft sign-in, which feura does not have. It works only where an
  organisation still allows app passwords.
- **Sign in with Google / Microsoft** (no app password) is not built: it needs an
  application registered with Google or Microsoft and its client ID.

None of this was tried against a real mail server from the build environment. The
adapter is tested against a stand-in that records every command, which is how "read
only" is checked. Emails are sorted by the model one at a time, as fenced data, with a
single permitted result; a date or quoted passage that is not really in the email is
dropped. An email can therefore at worst land in the wrong group.

### Closing the browser, restarts and the cloud worker

A request is stored before any work starts, and every step is saved as it finishes.
Closing the browser changes nothing. If feura itself stops mid-request, the request
continues from the last saved step when it starts again; a step that had begun and may
have had an effect (a command, an email) is not repeated without asking you.

Each task runs in one of three ways (the link under the task): *this device only*,
*cloud only*, or *prefer this device, continue in the cloud*. The cloud options need
your explicit permission to copy that task's files and conversation.

**There is no hosted cloud service.** A "cloud worker" is a second feura process that
you start yourself on the same data folder:

    python -m feura worker --cloud

It sees only the files copied for a task, never your workspace or terminal. If a step
needs something on the PC, it saves progress and the task shows, for example, "Waiting
for your PC to access Budget.xlsx". While the PC is off there is also no web page to
look at, because the PC serves it; you see what happened when it is back.

## Permissions

Decisions are made by application code before a tool runs (`feura/permissions.py`),
from resolved paths and a command classifier. Nothing the model writes can change them.

| Action | Default |
|---|---|
| Read, list, search files inside the workspace | Runs |
| Create or edit files inside the workspace (checkpointed) | Runs |
| Move/rename inside the workspace without overwriting | Runs |
| Allow-listed read-only commands (`dir`, `git status`, `git diff`, `python --version` …) | Runs |
| Web search; fetching a URL you typed or that came from search results or a fetched page | Runs |
| Fetching a URL the model made up | Asks |
| Delete anything; overwrite by moving | Asks every time |
| Any other terminal command: running programs, installs, network, `git push`, publishing, system or account changes | Asks, with the reason shown |
| Anything outside the workspace; files that usually hold secrets (`.env`, keys); `.git` internals | Asks |
| feura's own data folder, its control API, its program files; catastrophic commands (`format`, `rm -rf /` …) | Always blocked |

Other safeguards:

- Tool arguments are validated against a schema; unknown fields (for example
  `"approved": true`) reject the call.
- An approval can only come from your browser session. The session key is random, kept
  in memory, set as an HttpOnly SameSite=Strict cookie, and requests are checked for
  Host, Origin and a custom header, so another website cannot approve for you.
- File contents, command output, web pages and retrieved passages are passed to the
  model inside a marked "untrusted content" block, and the model is told not to follow
  instructions found there. That reduces prompt injection but does not eliminate it;
  the permission gate is what actually limits the damage.
- Web fetches refuse loopback, private and link-local addresses.
- Logs and the UI mask API keys, tokens, private keys and `password=`-style values.
- `mode = "readonly"` in the config blocks all writes and non-read-only commands.

### Terminal sandbox

| Backend | Isolation | When |
|---|---|---|
| `docker` | No network, read-only root filesystem, only the workspace mounted, memory/CPU/process limits, no capabilities | Used automatically when Docker Desktop is running and the image is present (`docker pull python:3.12-slim`). Commands then run in Linux (`sh`). |
| `restricted` | Windows Job Object (memory and process limits, whole process tree killed on timeout/cancel), scrubbed environment with no secrets, private profile and temp folder, no stdin | Default without Docker. **Not a filesystem or network jail**: that is why every command that is not provably read-only needs your approval. |

If the Job Object cannot be created, commands are refused rather than run unprotected
(override with `sandbox.allow_degraded = true`). For the strongest isolation install
Docker Desktop; with it you may set `terminal_auto_allow = "sandboxed"` to let
unclassified commands (for example `pytest`) run without a prompt, while deletes,
installs, network and publishing commands still ask.

## Configuration

Edit `%LOCALAPPDATA%\feura\config.toml` (created on first start; see
`config.example.toml`) and restart. API keys never go in this file: set an environment
variable, or put `NAME=value` lines in `secrets.env` in the same folder.

Use a different local model:

```toml
[providers.ollama]
model = "qwen3:14b"
context_window = 8192
```

Use llama.cpp's `llama-server` or LM Studio (any OpenAI-compatible local server):

```toml
active_provider = "llamacpp"

[providers.llamacpp]
type = "openai_compat"
enabled = true
base_url = "http://127.0.0.1:8080/v1"
model = "local-model"
```

Optional cloud providers stay off until you enable them **and** the key variable is set.
When one is active, your messages and tool results are sent to that company.

```toml
[providers.anthropic]
enabled = true          # also: pip install anthropic, and set ANTHROPIC_API_KEY
model = "claude-opus-5-5"

[providers.openai]
enabled = true          # also set OPENAI_API_KEY
model = "<model id>"
```

The Claude adapter uses the official SDK with adaptive thinking and, by default,
`refusal_fallback = true`: if a safety classifier declines a request, the API re-runs
it on a fallback model. Set it to `false` to turn that off.

Web search uses DuckDuckGo's HTML page by default (no key, but unofficial and may break
or rate-limit). Alternatives: `search_backend = "searxng"` with `searxng_url`, or
`"brave"` with `BRAVE_API_KEY`. `[web] enabled = false` removes the web tools.

Limits (`[agent]`): `max_steps` (model calls per request, 30), `max_tool_calls` (80),
`max_run_seconds` (1800), `tool_timeout_seconds` (120).

## Your data, retrieval and fine-tuning

Imported files are split into passages that keep their location (PDF page, line range,
paragraph range). Search combines keyword search (SQLite FTS5) with semantic search
when the embedding model is available, and falls back to keyword search alone when it
is not (the Documents page says which is active). Answers cite passages like
`[source: handbook.pdf, p. 3]`.

Not supported: scanned PDFs (no OCR), legacy `.doc`, spreadsheets, images.

Fine-tuning is not implemented. Full pre-training is out of the question on this PC.
LoRA fine-tuning of a 7–9B model in 4-bit is feasible on 12 GB VRAM, but it only helps
to change *style or task format*, needs a few hundred or more good examples of your
own, and is easiest under WSL2. For "know my documents", retrieval is the right tool.
Consider LoRA only after you have used the assistant long enough to collect examples
of answers you corrected.

## How it works

```
feura/
  agent.py        run loop: model step -> validate -> permission -> approval -> execute -> record
  permissions.py  path rules and terminal command classifier (allow / ask / deny)
  approvals.py    pending approvals; resolved only by the authenticated UI
  context.py      frozen system prompt, token estimates, compaction (elide, then summarise)
  checklist.py    task items in a reply: counting and ticking
  checkpoints.py  snapshots that make file changes undoable
  sandbox/        restricted (Job Object / POSIX) and Docker backends
  tools/          files, terminal, web, knowledge search, memory, task list
  providers/      ollama, openai_compat, anthropic, mock (scripted, for tests)
  rag/            document loading, chunking, hybrid search
  db.py           SQLite: conversations, messages, runs, action log, memory, index
  server.py       local HTTP API with session guard; web/ is the UI (no build step)
```

Long conversations: when the prompt nears the context budget, old tool output is
shortened first, then earlier turns are replaced by a model-written summary (your
messages are kept verbatim in it). The full history stays visible in the UI.

## Dependencies

Runtime (`requirements.txt`): starlette, uvicorn, httpx2, pydantic, numpy, pypdf,
python-docx, and on Windows tzdata (time zones for schedules). Optional: `anthropic` (only for the Claude provider). Tests: pytest.
External programs: Ollama (default model runtime); Docker Desktop (optional sandbox).
The UI uses no JavaScript libraries. Its two typefaces, Inter and Newsreader (both SIL Open
Font License 1.1), are bundled in `feura/web/fonts`, so nothing is fetched from the internet.

## What was tested

Everything below ran on Linux (Python 3.13, CPU only), not on Windows and not on a GPU.

- `python -m pytest`: **259 tests pass**. They drive the real harness with a scripted
  provider and cover:
  approval enforcement (denied actions do not run, nothing runs while pending, guessed
  approval ids fail, self-approval attempts via arguments or text fail), workspace
  boundaries (traversal, absolute paths, symlinks, the data folder), command
  classification, cancellation during streaming / approval / a running command (process
  tree killed), timeouts, tool failures and recovery, step and loop limits, provider
  errors, compaction, redaction, persistence across restart, undo, document import with
  page/line citations plus update and delete, web fetch policy and SSRF blocking, the
  HTTP session guard, and provider adapters against canned responses. For the task
  engine: job states, resuming after a worker is lost, stored approvals and questions,
  task permission (covered, out of scope, revoked, expired, not shared between tasks),
  operations and receipts with "outcome unknown" handling, Helpers and their restricted
  tools, schedules across daylight-saving changes, missed runs and double-claim
  protection, capture of files, links, text and email with idempotent submission, and
  Proactive Mode (matching, unrelated, duplicate and revised files, conflicts with your
  own edits, questions, revoked or expired permission with queued work, restart, undo).
- `tests/test_handoff_processes.py` starts the server and a cloud worker as real
  processes, kills the server mid-task and checks: the cloud worker continues the same
  job exactly once; a device-only task waits and says why; a step that needs the PC is
  parked and later finished by the PC once.
- Browser test (`tests/browser/ui_test.js`, Chromium): 77 checks against the real server
  at desktop width, phone width and with reduced motion. It measures the send-to-result
  sequence (every word and the file chip start where they sat in the composer and land
  on the real request line, 220 ms, no scaling, header fixed), and covers a short
  request, a wrapped request with an attachment, an instant reply (no loading line, not
  held back by the animation), a slow reply, a failed run and a failed submission with
  Retry, duplicate-submit protection, checklist ticking and persistence, follow-ups,
  approvals, Stop, undo and screen-reader announcements.
- Second browser test (`tests/browser/flows_test.js`): 64 checks for comparing and
  applying an edit, Helpers and schedules, a task with permission (out-of-scope pause,
  revoke), Give to Feura (email file, share target, pasted link, preview, cancel),
  Proactive Mode (activate, matching and unrelated files, duplicates, pause all, undo,
  turn off), History and Settings, at phone width, by keyboard only and with reduced
  motion. `docs/STATUS.md` maps these to what is a screen, a tested path, or not built.
- Inbox test (`tests/browser/inbox_test.js`): 25 checks. Four real email files become
  four groups and one exact line; the passage each was sorted on; calendar entry,
  reminder, draft reply (nothing sent); ideas (use, hide, replacement, remembered);
  "For you" from real state; a reminder and "plan my day" through the writing line;
  honest connection states; phone width.
- Theme test (`tests/browser/theme_test.js`): 21 checks. Automatic picks day, evening
  and night by the hour; each theme's text contrast is measured (in the evening theme
  also over the sun, the hills and the lowest sky); a chosen theme applies at once,
  survives a reload and reaches another browser; phone width and reduced motion.
- The Claude adapter was exercised against the real `anthropic` SDK with a mocked
  transport (request shape and stream parsing), not against the live API.

**Not tested**

- **No real local model was run.** The build environment has no GPU and could not
  download a model runtime. The Ollama and OpenAI-compatible adapters are verified
  only against canned responses shaped like the documented APIs. `feura doctor`
  performs the live check on your machine; treat a failure there as a bug to report.
- **Nothing was run on Windows.** The Job Object launcher's structure layout and its
  fail-closed path are tested, but the Win32 calls, PowerShell wrapper and Windows path
  handling were written without a Windows machine.
- The Docker sandbox was checked only by inspecting the generated `docker run` command.
- Live web search against DuckDuckGo (parser tested on a hand-written fixture).
- Real cloud APIs.
- **A real mail server.** Sending is tested against a local SMTP stand-in, and reading
  (the inbox) against a stand-in for IMAP. No Gmail, iCloud or Outlook account was used.
- **A deployed cloud worker.** The cloud role was run as a second local process only.
- **Sharing from a phone.** The share-target handler is tested over HTTP; it was not
  tried on a device, and there is no native iOS or Android app.

## Limitations

- Without Docker, an *approved* command can do anything your Windows account can.
  Read the approval card.
- The command classifier decides what is "read-only" from the text of the command. It
  is conservative (anything unrecognised asks), but it is a heuristic, not a proof.
- Small models make mistakes: malformed tool calls, wrong edits, premature "done". The
  harness reports failures truthfully and supports undo, but it cannot make the model
  smarter.
- Prompt injection from web pages or files can still mislead the model within what it
  is allowed to do without asking (reading workspace files, editing them, web search).
- One workspace per running instance; single user; binds to loopback only.
- No hosted service: cloud execution is a second process you run, notifications appear
  only inside the app, and there are no native share-sheet integrations.
- A Helper that watches a folder notices files only while the PC process is running.
- The inbox reads one mailbox. It has no calendar connection (deadlines are offered as
  a calendar file to open) and cannot read pictures, so photos of documents and
  screenshots are not understood.
- Sorting quality depends on the model. Rows show why they were sorted and can be moved.
- Hard links and some Windows path edge cases are not specially detected.
- Token counts are estimates until the model reports real numbers.

## Troubleshooting

- *"Model not ready"*: start Ollama, run `ollama pull qwen3.5:9b`, then
  `python -m feura doctor`.
- *Tool-call round trip fails in doctor*: update Ollama; try `think = false`
  (the default) or the `qwen3:8b` fallback.
- *Slow answers*: check `ollama ps` for `100% GPU`; lower `context_window`.
- *"Open feura from its launch link"*: use the full link printed in the terminal.
- *Commands refused with a sandbox error*: see the message; either install Docker
  Desktop or set `sandbox.allow_degraded = true`.

Run the tests: `python -m pip install -r requirements-dev.txt` then `python -m pytest`.
