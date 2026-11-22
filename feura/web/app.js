// feura web UI. No framework and no innerHTML with dynamic text: everything the
// model or a tool produced is inserted as text nodes, so it cannot inject markup
// or trigger requests (an approval can only come from a real button click).
"use strict";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

const state = { view: "chat", convId: null, run: null, live: null, status: null, pollTimer: null };

async function api(path, options = {}) {
  const init = { method: options.method || "GET", headers: { "X-Feura-Request": "1" }, credentials: "same-origin" };
  if (options.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  if (options.raw !== undefined) init.body = options.raw;
  const response = await fetch(path, init);
  let data = null;
  try { data = await response.json(); } catch (_) { /* non-JSON error page */ }
  if (!response.ok) throw new Error((data && data.error) || `Request failed (HTTP ${response.status})`);
  return data;
}

// ---- safe Markdown subset ----------------------------------------------------

function inline(parent, text) {
  const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[source:[^\]\n]+\])|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/g;
  let last = 0, match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) parent.append(text.slice(last, match.index));
    const token = match[0];
    if (match[1]) parent.append(el("code", "", token.slice(1, -1)));
    else if (match[2]) parent.append(el("strong", "", token.slice(2, -2)));
    else if (match[3]) parent.append(el("span", "cite", token.slice(1, -1)));
    else {
      const split = token.lastIndexOf("](");
      const link = el("a", "", token.slice(1, split));
      link.href = token.slice(split + 2, -1);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      parent.append(link);
    }
    last = match.index + token.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

function renderMarkdown(target, source) {
  target.replaceChildren();
  const lines = (source || "").split("\n");
  let i = 0, list = null, para = [];
  const flush = () => {
    if (para.length) { const p = el("p"); inline(p, para.join("\n")); target.append(p); para = []; }
  };
  while (i < lines.length) {
    const line = lines[i];
    if (line.trimStart().startsWith("```")) {
      flush(); list = null;
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) code.push(lines[i++]);
      i++;
      const pre = el("pre"); pre.append(el("code", "", code.join("\n"))); target.append(pre);
      continue;
    }
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) { flush(); list = null; const h = el("h3"); inline(h, heading[1]); target.append(h); }
    else if (bullet) {
      flush();
      const ordered = /^\s*\d/.test(line);
      if (!list || list.tagName !== (ordered ? "OL" : "UL")) { list = el(ordered ? "ol" : "ul"); target.append(list); }
      const li = el("li"); inline(li, bullet[1]); list.append(li);
    } else if (!line.trim()) { flush(); list = null; }
    else { list = null; para.push(line); }
    i++;
  }
  flush();
}

// ---- timeline pieces -----------------------------------------------------------

const STATUS_WORDS = {
  ok: "done", running: "running", waiting: "waiting for you", error: "failed", timeout: "timed out",
  blocked: "blocked by policy", denied: "you denied this", invalid: "invalid call", cancelled: "stopped",
  failed: "failed", interrupted: "interrupted", stopped: "stopped", pending: "pending", not_run: "not run",
};
const DECISIONS = {
  auto_allowed: "ran without asking (allowed by policy)", approved: "you approved this",
  approved_by_grant: "allowed by your earlier choice for this chat", denied: "you denied this",
  blocked: "blocked by policy", invalid: "rejected before running",
};

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["command", "path", "url", "query", "pattern", "source", "note"]) {
    if (typeof args[key] === "string") return args[key];
  }
  if (Array.isArray(args.tasks)) return `${args.tasks.length} tasks`;
  return JSON.stringify(args);
}

function actionRow(info) {
  const row = el("details", "action");
  row.dataset.callId = info.call_id;
  const summary = el("summary");
  summary.append(el("span", "tool-name", info.tool), el("span", "what", summarizeArgs(info.args)), el("span", "status-word"));
  const body = el("dl", "body");
  row.append(summary, body);
  row._args = info.args;
  updateAction(row, info);
  return row;
}

function updateAction(row, info) {
  const status = info.status || row.dataset.status || "pending";
  row.dataset.status = status;
  let word = STATUS_WORDS[status] || status;
  if (info.duration_ms) word += ` in ${info.duration_ms < 1000 ? info.duration_ms + " ms" : (info.duration_ms / 1000).toFixed(1) + " s"}`;
  row.querySelector(".status-word").textContent = word;
  Object.assign(row, { _summary: info.summary ?? row._summary, _output: info.output ?? row._output,
                       _decision: info.decision ?? row._decision, _reason: info.reason ?? row._reason });
  const body = row.querySelector(".body");
  body.replaceChildren();
  const add = (label, value, pre) => {
    if (!value) return;
    body.append(el("dt", "", label));
    const dd = el("dd");
    if (pre) dd.append(el("pre", "", value)); else dd.textContent = value;
    body.append(dd);
  };
  add("Arguments", JSON.stringify(row._args, null, 2), true);
  add("Permission", (DECISIONS[row._decision] || row._decision || "") + (row._reason ? ` (${row._reason})` : ""));
  add("Result", row._summary);
  add("Output", row._output, true);
}

function holdCard(approval) {
  const card = el("div", "hold");
  card.dataset.approvalId = approval.approval_id;
  const inner = el("div", "hold-inner");
  inner.append(el("p", "hold-title", "Waiting for your approval"));
  inner.append(el("p", "", `The assistant wants to ${approval.reason}.`));
  if (approval.details && approval.details.length) {
    const list = el("ul");
    approval.details.forEach((d) => list.append(el("li", "", `This ${d}.`)));
    inner.append(list);
  }
  const shown = approval.args && typeof approval.args.command === "string"
    ? approval.args.command : JSON.stringify(approval.args, null, 2);
  inner.append(el("pre", "", `${approval.tool}\n${shown}`));
  const buttons = el("div", "buttons");
  const decide = async (decision, scope) => {
    buttons.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try { await api(`/api/approvals/${approval.approval_id}`, { method: "POST", body: { decision, scope } }); }
    catch (err) { inner.append(el("p", "bad", err.message)); }
  };
  const once = el("button", "primary", "Approve once");
  once.addEventListener("click", () => decide("approve", "once"));
  buttons.append(once);
  if (approval.can_remember) {
    const chat = el("button", "", "Allow for this chat");
    chat.title = "Do not ask again for this exact action in this chat (until feura restarts)";
    chat.addEventListener("click", () => decide("approve", "conversation"));
    buttons.append(chat);
  }
  const deny = el("button", "deny", "Deny");
  deny.addEventListener("click", () => decide("deny", "once"));
  buttons.append(deny);
  inner.append(buttons);
  card.append(inner);
  return card;
}

function assistantBlock(text, thinking) {
  const wrap = el("div", "msg-assistant");
  if (thinking) wrap.append(thinkingBlock(thinking));
  const body = el("div", "md");
  renderMarkdown(body, text);
  wrap.append(body);
  return wrap;
}

function thinkingBlock(text) {
  const details = el("details", "thinking");
  details.append(el("summary", "", "Model reasoning"), el("div", "", text));
  return details;
}

const RUN_WORDS = {
  failed: "This request failed", cancelled: "You stopped this request", interrupted: "This request was interrupted",
  limit_reached: "This request stopped at a limit", stopped: "This request was stopped", refused: "The model declined this request",
};

function runEnd(run) {
  const failed = run.status !== "completed";
  if (!failed && !run.files_changed) return null;
  const box = el("div", failed ? "run-end" : "run-end plain");
  const label = failed ? `${RUN_WORDS[run.status] || run.status}${run.reason ? ": " + run.reason : ""}.` : "";
  const count = typeof run.files_changed === "number" ? run.files_changed : (run.files_changed || []).length;
  box.append(el("span", "", (label + (count ? ` ${count} file change${count === 1 ? "" : "s"} can be undone.` : "")).trim()));
  if (count) {
    const undo = el("button", "", "Undo file changes");
    undo.addEventListener("click", async () => {
      undo.disabled = true;
      try {
        const data = await api(`/api/runs/${run.id || run.run_id}/revert`, { method: "POST", body: {} });
        const bad = data.results.filter((r) => !r.ok);
        box.querySelector("span").textContent = bad.length
          ? `Undo finished with ${bad.length} problem(s): ${bad.map((r) => r.path + " - " + r.detail).join("; ")}`
          : `Undid ${data.results.length} change(s).`;
        undo.remove();
      } catch (err) { box.querySelector("span").textContent = `Undo failed: ${err.message}`; undo.disabled = false; }
    });
    box.append(undo);
  }
  return box;
}

function scrollDown(force) {
  const tl = $("timeline");
  if (force || tl.scrollHeight - tl.scrollTop - tl.clientHeight < 240) tl.scrollTop = tl.scrollHeight;
}

// ---- conversation rendering ----------------------------------------------------

function welcome() {
  const box = el("div", "welcome");
  const logo = el("img", "welcome-logo");
  logo.src = "/static/icon.png";
  logo.alt = "feura";
  logo.width = 76;
  logo.height = 76;
  box.append(logo, el("h2", "", "What should we work on?"));
  box.append(el("p", "", "The assistant can read and edit files in your workspace, run sandboxed commands, search the web and look things up in documents you import."));
  const list = el("ul");
  ["Reading and reversible edits in the workspace happen right away.",
   "Deleting, installing, network commands and anything outside the workspace wait for your approval.",
   "Every action is listed here with what really happened."].forEach((t) => list.append(el("li", "", t)));
  box.append(list);
  return box;
}

function renderTasks(items) {
  const list = $("tasks");
  list.replaceChildren();
  if (!items || !items.length) { list.append(el("li", "empty", "No plan yet for this chat.")); return; }
  items.forEach((item) => { const li = el("li", "", item.text); li.dataset.status = item.status; list.append(li); });
}

async function openConversation(id) {
  state.convId = id;
  showView("chat");
  const data = await api(`/api/conversations/${id}`);
  if (state.convId !== id) return;
  $("viewTitle").textContent = data.conversation.title;
  renderTasks(data.conversation.tasks);
  $("grantState").textContent = data.grants.length
    ? `${data.grants.length} action(s) are allowed without asking in this chat.` : "";
  const tl = $("timeline");
  tl.replaceChildren();
  const actions = new Map(data.actions.map((a) => [a.call_id, a]));
  const runs = new Map(data.runs.map((r) => [r.id, r]));
  const activeId = data.active_run ? data.active_run.id : null;
  if (!data.messages.length) tl.append(welcome());
  if (data.conversation.has_summary) tl.append(el("p", "notice", "Earlier messages were summarised to fit the model's context. They are still shown here."));
  let lastRun = null;
  const closeRun = () => {
    if (lastRun && lastRun !== activeId && runs.has(lastRun)) { const end = runEnd(runs.get(lastRun)); if (end) tl.append(end); }
  };
  for (const m of data.messages) {
    if (m.run_id !== lastRun) { closeRun(); lastRun = m.run_id; }
    if (m.role === "user") { if (m.kind !== "notice") tl.append(el("div", "msg-user", m.content)); continue; }
    if (m.run_id === activeId) continue;            // rebuilt from the live event stream
    if (m.role !== "assistant") continue;
    if (m.content || m.thinking) tl.append(assistantBlock(m.content, m.thinking));
    for (const call of m.tool_calls) {
      const a = actions.get(call.id);
      let args = {};
      try { args = a ? JSON.parse(a.args) : {}; } catch (_) { args = {}; }
      tl.append(actionRow({ call_id: call.id, tool: call.name, args, status: a ? a.status : "not_run",
        summary: a && a.summary, output: a && a.output_preview, decision: a && a.decision,
        reason: a && a.decision_reason, duration_ms: a && a.duration_ms }));
    }
  }
  closeRun();
  scrollDown(true);
  setBusy(false);
  if (activeId) followRun(activeId, -1);
  refreshChatList();
}

function setBusy(busy) {
  $("send").hidden = busy;
  $("stop").hidden = !busy;
  $("input").disabled = false;
}

// ---- live run ------------------------------------------------------------------

async function followRun(runId, after) {
  const convId = state.convId;
  state.run = runId;
  state.live = null;
  setBusy(true);
  let seq = after;
  try {
    const response = await fetch(`/api/runs/${runId}/events?after=${after}`, { headers: { "X-Feura-Request": "1" }, credentials: "same-origin" });
    if (!response.ok) throw new Error(`event stream unavailable (HTTP ${response.status})`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        if (!frame.startsWith("data: ")) continue;
        const event = JSON.parse(frame.slice(6));
        if (typeof event.seq === "number") seq = event.seq;
        if (state.convId === convId) handleEvent(event);
      }
    }
  } catch (err) {
    if (state.convId === convId) $("timeline").append(el("p", "notice warning", `Lost the live connection: ${err.message}. Reloading the conversation.`));
  }
  if (state.run === runId) { state.run = null; setBusy(false); }
  if (state.convId === convId) { await openConversation(convId); loadStatus(); }
}

function liveBlock() {
  if (!state.live) {
    const wrap = el("div", "msg-assistant");
    const body = el("div", "md streaming");
    wrap.append(body);
    $("timeline").append(wrap);
    state.live = { wrap, body, text: "", thinking: "", thinkEl: null, pending: false };
  }
  return state.live;
}

function handleEvent(event) {
  const tl = $("timeline");
  const find = (callId) => tl.querySelector(`.action[data-call-id="${CSS.escape(callId)}"]`);
  switch (event.type) {
    case "assistant_delta": {
      const live = liveBlock();
      live.text += event.text;
      if (!live.pending) {
        live.pending = true;
        requestAnimationFrame(() => { live.pending = false; renderMarkdown(live.body, live.text); scrollDown(); });
      }
      break;
    }
    case "thinking_delta": {
      const live = liveBlock();
      live.thinking += event.text;
      if (!live.thinkEl) { live.thinkEl = thinkingBlock(""); live.wrap.prepend(live.thinkEl); }
      live.thinkEl.lastChild.textContent = live.thinking;
      break;
    }
    case "assistant_message": {
      const live = state.live;
      if (live) {
        live.body.classList.remove("streaming");
        renderMarkdown(live.body, event.text || "");
        if (!event.text && !live.thinking) live.wrap.remove();
      } else if (event.text) tl.append(assistantBlock(event.text, event.thinking));
      state.live = null;
      break;
    }
    case "tool_call":
      if (state.live) { state.live.body.classList.remove("streaming"); state.live = null; }
      tl.append(actionRow({ call_id: event.call_id, tool: event.tool, args: event.args, reason: event.reason,
        status: event.action === "ask" ? "waiting" : event.action === "deny" ? "blocked" : "running" }));
      break;
    case "approval_required": {
      const row = find(event.call_id);
      const card = holdCard(event);
      if (row) row.after(card); else tl.append(card);
      card.querySelector("button").focus({ preventScroll: true });
      refreshChatList();
      break;
    }
    case "approval_resolved": {
      const card = tl.querySelector(`.hold[data-approval-id="${CSS.escape(event.approval_id)}"]`);
      if (card) card.remove();
      break;
    }
    case "tool_started": { const row = find(event.call_id); if (row) updateAction(row, { status: "running" }); break; }
    case "tool_result": {
      const row = find(event.call_id);
      if (row) updateAction(row, event);
      else tl.append(actionRow({ ...event, args: {} }));
      break;
    }
    case "tasks": renderTasks(event.items); break;
    case "title": $("viewTitle").textContent = event.title; refreshChatList(); break;
    case "notice": tl.append(el("p", `notice ${event.level === "warning" ? "warning" : ""}`, event.message)); break;
    case "compaction": tl.append(el("p", "notice", `Context management: ${event.stage} (about ${event.before} to ${event.after} tokens).`)); break;
    case "usage": showUsage(event); break;
    case "run_finished": {
      if (state.live) { state.live.body.classList.remove("streaming"); state.live = null; }
      tl.querySelectorAll(".hold").forEach((h) => h.remove());
      break;
    }
    default: break;
  }
  scrollDown();
}

function showUsage(event) {
  if (!event.context_window) return;
  const share = Math.min(1, (event.context_used || 0) / event.context_window);
  const fill = $("meterFill");
  fill.style.width = `${Math.round(share * 100)}%`;
  fill.classList.toggle("high", share > 0.75);
  $("meterText").textContent = `${event.estimated ? "About " : ""}${event.context_used} of ${event.context_window} tokens in the last request.`;
}

// ---- lists, status, pages --------------------------------------------------------

async function refreshChatList() {
  const data = await api("/api/conversations");
  const list = $("chatList");
  list.replaceChildren();
  for (const conv of data.conversations) {
    const li = el("li");
    if (conv.active) { const dot = el("span", "dot"); dot.title = conv.waiting ? "Waiting for your approval" : "Working"; li.append(dot); }
    const open = el("button", "open", conv.title);
    if (conv.id === state.convId && state.view === "chat") open.setAttribute("aria-current", "true");
    open.addEventListener("click", () => { closeDrawers(); openConversation(conv.id); });
    const del = el("button", "del", "Delete");
    del.setAttribute("aria-label", `Delete conversation ${conv.title}`);
    del.addEventListener("click", async () => {
      if (!confirm(`Delete "${conv.title}"? This removes its messages and action records.`)) return;
      try { await api(`/api/conversations/${conv.id}`, { method: "DELETE" }); } catch (err) { alert(err.message); return; }
      if (state.convId === conv.id) await newChat(); else refreshChatList();
    });
    li.append(open, del);
    list.append(li);
  }
  return data.conversations;
}

async function newChat() {
  const conv = await api("/api/conversations", { method: "POST", body: {} });
  await openConversation(conv.id);
  $("input").focus();
}

async function loadStatus() {
  let s;
  try { s = await api("/api/status"); } catch (err) { $("barState").textContent = err.message; $("barState").className = "bar-state bad"; return; }
  state.status = s;
  const p = s.provider || {};
  const bar = $("barState");
  bar.textContent = p.ok ? `${p.model} ready` : "Model not ready";
  bar.className = p.ok ? "bar-state" : "bar-state bad";
  const model = $("modelState");
  model.replaceChildren(el("span", p.ok ? "good" : "bad", p.ok ? "Ready" : "Not ready"),
    document.createTextNode(` ${p.name}${p.model ? " / " + p.model : ""}. ${p.detail || ""}${p.local === false ? " This provider is a cloud service: your messages leave this computer." : ""}`));
  const select = $("providerSelect");
  select.replaceChildren();
  s.providers.forEach((prov) => {
    const option = el("option", "", prov.usable ? `${prov.name} (${prov.model})` : `${prov.name}: ${prov.reason}`);
    option.value = prov.name; option.disabled = !prov.usable; option.selected = prov.active;
    select.append(option);
  });
  const sb = s.sandbox;
  $("sandboxState").replaceChildren(
    el("span", sb.network_isolated && sb.filesystem_isolated ? "good" : "", sb.backend),
    document.createTextNode(`. ${sb.description}`));
  $("workspacePath").textContent = s.workspace;
}

async function loadDocuments() {
  const data = await api("/api/knowledge");
  const e = data.embeddings;
  $("embedState").textContent = !e.enabled ? "Semantic search is off in the config; keyword search is used."
    : e.available ? `Semantic search uses the local embedding model ${e.model}; keyword search always runs as well.`
    : `Semantic search is unavailable${e.error ? " (" + e.error + ")" : ""}; keyword search is used.`;
  const list = $("importList");
  list.replaceChildren();
  if (!data.imports.length) list.append(el("p", "hint", "Nothing imported yet."));
  let busy = false;
  for (const item of data.imports) {
    if (["pending", "indexing", "indexed"].includes(item.status)) busy = true;
    const box = el("div", "item");
    box.dataset.status = item.status;
    const head = el("div", "head");
    head.append(el("strong", "", item.label));
    const refresh = el("button", "", "Re-index");
    refresh.addEventListener("click", async () => { await api(`/api/knowledge/${item.id}/refresh`, { method: "POST", body: {} }); loadDocuments(); });
    const remove = el("button", "", "Remove");
    remove.addEventListener("click", async () => {
      if (!confirm(`Remove "${item.label}" from the index? The original files are not touched.`)) return;
      await api(`/api/knowledge/${item.id}`, { method: "DELETE" }); loadDocuments();
    });
    head.append(refresh, remove);
    box.append(head, el("p", "path", item.root));
    const words = { pending: "Queued", indexing: "Indexing", indexed: "Preparing semantic search", ready: "Ready", error: "Failed" };
    box.append(el("p", "", `${words[item.status] || item.status}${item.progress ? ": " + item.progress : ""}. ${item.n_docs} file(s), ${item.n_chunks} passage(s), ${item.n_embedded} with semantic vectors.`));
    if (item.error) box.append(el("p", "err", item.error));
    if (item.failed.length) {
      const details = el("details");
      details.append(el("summary", "err", `${item.n_failed} file(s) could not be indexed`));
      item.failed.forEach((f) => details.append(el("p", "", `${f.rel_path}: ${f.error}`)));
      box.append(details);
    }
    list.append(box);
  }
  clearTimeout(state.pollTimer);
  if (busy && state.view === "documents") state.pollTimer = setTimeout(loadDocuments, 1200);
}

async function loadMemory() {
  const data = await api("/api/memory");
  const list = $("memoryList");
  list.replaceChildren();
  if (!data.notes.length) list.append(el("p", "hint", "No notes yet."));
  for (const note of data.notes) {
    const box = el("div", "item");
    const head = el("div", "head");
    head.append(el("strong", "", note.text));
    const remove = el("button", "", "Delete");
    remove.addEventListener("click", async () => { await api(`/api/memory/${note.id}`, { method: "DELETE" }); loadMemory(); });
    head.append(remove);
    box.append(head, el("p", "hint", `Saved by ${note.origin === "user" ? "you" : "the assistant"} on ${new Date(note.created_at * 1000).toLocaleString()}`));
    list.append(box);
  }
}

async function loadActivity() {
  const data = await api("/api/actions?limit=300");
  const table = $("activityTable");
  table.replaceChildren();
  const head = el("tr");
  ["Time", "Tool", "Arguments", "Permission", "Outcome", "Took"].forEach((h) => head.append(el("th", "", h)));
  table.append(head);
  for (const a of data.actions) {
    const tr = el("tr");
    tr.append(el("td", "", new Date(a.ts * 1000).toLocaleString()), el("td", "", a.tool));
    tr.append(el("td", "args", a.args.length > 300 ? a.args.slice(0, 300) + "…" : a.args));
    tr.append(el("td", "", DECISIONS[a.decision] || a.decision || ""));
    tr.append(el("td", a.status === "ok" ? "" : "bad", `${STATUS_WORDS[a.status] || a.status}${a.summary ? ": " + a.summary : ""}`));
    tr.append(el("td", "", a.duration_ms ? `${a.duration_ms} ms` : ""));
    table.append(tr);
  }
  if (!data.actions.length) table.append(el("caption", "hint", "No actions recorded yet."));
}

const VIEWS = { chat: "viewChat", documents: "viewDocuments", memory: "viewMemory", activity: "viewActivity" };
const TITLES = { documents: "Documents", memory: "Memory", activity: "Activity log" };

function showView(view) {
  state.view = view;
  for (const [name, id] of Object.entries(VIEWS)) $(id).hidden = name !== view;
  document.querySelectorAll(".rail-nav button").forEach((b) => b.setAttribute("aria-current", String(b.dataset.view === view)));
  if (view !== "chat") { $("viewTitle").textContent = TITLES[view]; refreshChatList(); }
  if (view === "documents") loadDocuments();
  if (view === "memory") loadMemory();
  if (view === "activity") loadActivity();
}

function closeDrawers() { $("app").classList.remove("rail-open", "side-open"); }

// ---- wiring --------------------------------------------------------------------

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("input");
  const text = input.value.trim();
  if (!text || state.run) return;
  const tl = $("timeline");
  try {
    if (!state.convId) { const conv = await api("/api/conversations", { method: "POST", body: {} }); state.convId = conv.id; }
    const data = await api(`/api/conversations/${state.convId}/messages`, { method: "POST", body: { text } });
    tl.querySelectorAll(".welcome").forEach((w) => w.remove());
    tl.append(el("div", "msg-user", text));
    input.value = ""; input.style.height = "auto";
    scrollDown(true);
    followRun(data.run_id, -1);
  } catch (err) {
    tl.append(el("p", "notice warning", `Could not send: ${err.message}`));
    scrollDown(true);
  }
});
$("input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); $("composer").requestSubmit(); }
});
$("input").addEventListener("input", () => { const t = $("input"); t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, 190)}px`; });
$("stop").addEventListener("click", async () => {
  if (!state.run) return;
  try { await api(`/api/runs/${state.run}/cancel`, { method: "POST", body: {} }); } catch (err) { alert(err.message); }
});
$("newChat").addEventListener("click", () => { closeDrawers(); newChat(); });
document.querySelectorAll(".rail-nav button").forEach((b) => b.addEventListener("click", () => { closeDrawers(); showView(b.dataset.view); }));
$("railOpen").addEventListener("click", () => $("app").classList.add("rail-open"));
$("railClose").addEventListener("click", closeDrawers);
$("sideToggle").addEventListener("click", () => $("app").classList.toggle("side-open"));
$("providerSelect").addEventListener("change", async (event) => {
  try { await api("/api/settings/provider", { method: "POST", body: { name: event.target.value } }); } catch (err) { alert(err.message); }
  loadStatus();
});
$("importForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const path = $("importPath").value.trim();
  if (!path) return;
  try { await api("/api/knowledge/import", { method: "POST", body: { path } }); $("importPath").value = ""; }
  catch (err) { alert(`Import failed: ${err.message}`); }
  loadDocuments();
});
async function uploadFiles(files) {
  for (const file of files) {
    try { await api(`/api/knowledge/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", raw: file }); }
    catch (err) { alert(`Could not add ${file.name}: ${err.message}`); }
  }
  loadDocuments();
}
$("fileInput").addEventListener("change", (event) => { uploadFiles([...event.target.files]); event.target.value = ""; });
const drop = $("drop");
drop.addEventListener("dragover", (event) => { event.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (event) => { event.preventDefault(); drop.classList.remove("over"); uploadFiles([...event.dataTransfer.files]); });
$("searchForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const out = $("searchResults");
  out.replaceChildren();
  try {
    const data = await api("/api/knowledge/search", { method: "POST", body: { query: $("searchQuery").value } });
    out.append(el("p", "hint", data.hits.length ? `${data.hits.length} passage(s), ${data.mode} search.` : "No passages matched."));
    data.hits.forEach((hit) => { const box = el("div", "item"); box.append(el("span", "cite", `source: ${hit.citation}`), el("blockquote", "", hit.text)); out.append(box); });
  } catch (err) { out.append(el("p", "bad", err.message)); }
});
$("memoryForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("memoryText").value.trim();
  if (!text) return;
  try { await api("/api/memory", { method: "POST", body: { text } }); $("memoryText").value = ""; } catch (err) { alert(err.message); }
  loadMemory();
});

(async function start() {
  try {
    await loadStatus();
    const conversations = await refreshChatList();
    if (conversations.length) await openConversation(conversations[0].id); else await newChat();
    if (state.status && state.status.interrupted_runs) {
      $("timeline").append(el("p", "notice warning", `${state.status.interrupted_runs} request(s) were interrupted when feura last stopped. They are marked in their conversations.`));
    }
  } catch (err) {
    $("timeline").append(el("p", "notice warning", `feura could not load: ${err.message}`));
  }
  setInterval(loadStatus, 20000);
})();
