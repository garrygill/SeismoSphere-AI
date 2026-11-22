// feura web UI, part two: results, decisions, permissions, Helpers, schedules,
// History, Settings, Give to Feura and Proactive Mode. Loaded after app.js and
// sharing its helpers. Same rule as there: dynamic text is only ever inserted
// as text nodes, and nothing is shown as done until the server says it is.
"use strict";

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

function button(label, cls, handler) {
  const node = el("button", cls || "plain-button", label);
  node.type = "button";
  if (handler) {
    node.addEventListener("click", async (event) => {
      node.disabled = true;
      try { await handler(event); }
      catch (err) { announce(err.message, true); flag(node, err.message); }
      finally { node.disabled = false; }
    });
  }
  return node;
}

// Show a problem next to the control that caused it.
function flag(node, message) {
  const holder = node.closest(".buttons, .sheet, .item, li, form, section") || node.parentElement;
  let note = holder.querySelector(":scope > .problem-note");
  if (!note) { note = el("p", "problem-note"); holder.append(note); }
  note.textContent = message;
}

function when(seconds, zone) {
  if (!seconds) return "";
  const options = { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  if (zone) options.timeZone = zone;
  try { return new Date(seconds * 1000).toLocaleString([], options); }
  catch (_) { return new Date(seconds * 1000).toLocaleString(); }
}

function clock(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
}

function labelled(text, control) {
  const label = el("label", "pair");
  label.append(el("span", "pair-label", text), control);
  return label;
}

function choice(options, value) {
  const select = el("select");
  for (const [key, text] of options) {
    const option = el("option", "", text);
    option.value = key;
    option.selected = String(key) === String(value);
    select.append(option);
  }
  return select;
}

function textInput(value, placeholder, cls) {
  const input = el("input", cls || "");
  input.type = "text";
  input.value = value || "";
  if (placeholder) input.placeholder = placeholder;
  input.autocomplete = "off";
  return input;
}

// A Helper: a small solid black puff with two white oval eyes. The outline is
// scalloped, and each Helper's scallops differ slightly so they can be told apart.
function puff(shape) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "puff");
  const bumps = 7 + (Number(shape) || 0) % 5;
  const turn = ((Number(shape) || 0) % 3) * 0.21;
  const radius = 8.3;
  const points = [];
  for (let i = 0; i < bumps; i++) {
    const angle = turn + (i / bumps) * Math.PI * 2;
    points.push([12 + radius * Math.cos(angle), 12.2 + radius * Math.sin(angle)]);
  }
  const chord = 2 * radius * Math.sin(Math.PI / bumps);
  const arc = (chord * 0.6).toFixed(2);
  let d = `M${points[0][0].toFixed(2)} ${points[0][1].toFixed(2)}`;
  for (let i = 1; i <= bumps; i++) {
    const [x, y] = points[i % bumps];
    d += `A${arc} ${arc} 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)}`;
  }
  const body = document.createElementNS(SVG_NS, "path");
  body.setAttribute("d", `${d}Z`);
  body.setAttribute("class", "puff-body");
  svg.append(body);
  for (const cx of [9.7, 14.3]) {
    const eye = document.createElementNS(SVG_NS, "ellipse");
    eye.setAttribute("cx", cx); eye.setAttribute("cy", "11.6"); eye.setAttribute("rx", "1.2"); eye.setAttribute("ry", "1.85");
    eye.setAttribute("class", "puff-eye");
    svg.append(eye);
  }
  return svg;
}

async function copyText(text, node) {
  try {
    await navigator.clipboard.writeText(text);
    announce("Copied");
    if (node) { const old = node.textContent; node.textContent = "Copied"; window.setTimeout(() => { node.textContent = old; }, 1400); }
  } catch (_) { announce("Copying is not available in this browser", true); }
}

// ---- results: checklists and documents ---------------------------------------------------

function artifactSlot(id, version) {
  const slot = el("div", "artifact");
  slot.dataset.artifact = id;
  if (version) slot.dataset.version = version;
  const known = state.artifacts.get(id);
  if (known) fillArtifact(slot, known, false);
  else api(`/api/artifacts/${id}`).then((a) => { state.artifacts.set(id, a); fillArtifact(slot, a, false); })
    .catch(() => { slot.append(el("p", "note", "This result is no longer available.")); });
  return slot;
}

async function refreshArtifact(id, turn, live) {
  let artifact;
  try { artifact = await api(`/api/artifacts/${id}`); } catch (_) { return; }
  state.artifacts.set(id, artifact);
  let slots = [...document.querySelectorAll(`.artifact[data-artifact="${CSS.escape(id)}"]`)];
  if (!slots.length && turn) {
    const slot = el("div", "artifact");
    slot.dataset.artifact = id;
    turn.speaker.hidden = false;
    turn.results.append(slot);
    slots = [slot];
  }
  slots.forEach((slot) => fillArtifact(slot, artifact, live));
}

function fillArtifact(slot, artifact, live, accepted) {
  const hadFocus = slot.contains(document.activeElement) ? document.activeElement.dataset.keep : null;
  slot.replaceChildren();
  const wanted = Number(slot.dataset.version || 0);
  if (wanted && wanted < artifact.version) { earlierVersion(slot, artifact, wanted); return; }
  if (artifact.kind === "checklist") checklistView(slot, artifact);
  else documentView(slot, artifact, accepted);
  if (live && !reduced()) { slot.classList.add("appear"); slot.addEventListener("animationend", () => slot.classList.remove("appear"), { once: true }); }
  if (hadFocus) { const again = slot.querySelector(`[data-keep="${CSS.escape(hadFocus)}"]`); if (again) again.focus({ preventScroll: true }); }
}

// A reply that was later revised keeps showing the version it produced, read-only.
const earlierVersions = new Map();
async function earlierVersion(slot, artifact, version) {
  const key = `${artifact.id}#${version}`;
  slot.append(el("p", "label", "Earlier version (the current one is further down)"));
  try {
    if (!earlierVersions.has(key)) earlierVersions.set(key, await api(`/api/artifacts/${artifact.id}?version=${version}`));
  } catch (_) { slot.append(el("p", "note", "This version is no longer available.")); return; }
  if (Number(slot.dataset.version) !== version || slot.childElementCount > 1) return;      // re-rendered meanwhile
  const old = { ...artifact, content: earlierVersions.get(key).content, proposal: null };
  if (artifact.kind === "checklist") checklistView(slot, old, true);
  else documentView(slot, old, null, true);
}

function resultTools(artifact, textOf) {
  const tools = el("p", "tools");
  const copy = button("Copy", "plain-button minor", () => copyText(textOf(), copy));
  const download = el("a", "plain-button minor", "Download");
  download.href = `/api/artifacts/${artifact.id}/download`;
  download.setAttribute("download", "");
  tools.append(copy, download);
  return tools;
}

function checklistView(slot, artifact, readOnly) {
  const save = async (path, options) => {
    const data = await api(`/api/artifacts/${artifact.id}${path}`, options);
    state.artifacts.set(artifact.id, data.artifact);
    document.querySelectorAll(`.artifact[data-artifact="${CSS.escape(artifact.id)}"]`).forEach((s) => fillArtifact(s, data.artifact, false));
  };
  slot.append(el("h2", "result-title", artifact.title));
  const list = el("ul", "checklist");
  const count = el("p", "count");
  const recount = () => {
    const boxes = [...list.querySelectorAll("input[type=checkbox]")];
    const text = `${boxes.filter((b) => b.checked).length} of ${boxes.length} complete`;
    count.textContent = text;
    return text;
  };
  for (const item of artifact.content) {
    const row = el("li");
    const label = el("label", "check");
    const input = el("input", "sr-only");
    input.type = "checkbox";
    input.checked = Boolean(item.done);
    input.disabled = Boolean(readOnly);
    input.dataset.keep = `${item.id}:box`;
    const box = el("span", "box");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M3.2 8.6l3.1 3.1 6.5-7");
    path.setAttribute("pathLength", "1");
    svg.append(path);
    box.append(svg);
    const body = el("span", "text");
    inline(body, item.text);
    const facts = [item.owner && `Owner: ${item.owner}`, item.due && `Due: ${item.due}`].filter(Boolean).join(" · ");
    if (facts) body.append(el("small", "facts", facts));
    label.append(input, box, body);
    input.addEventListener("change", async () => {
      announce(recount());                               // the count changes at once; saving follows
      try {
        const data = await api(`/api/artifacts/${artifact.id}/items/${item.id}`, { method: "PATCH", body: { done: input.checked } });
        state.artifacts.set(artifact.id, data.artifact);
      } catch (err) {
        input.checked = !input.checked;
        count.textContent = `${recount()}. That change was not saved: ${err.message}.`;
        announce(`That change was not saved: ${err.message}`, true);
      }
    });
    const tools = el("span", "row-tools");
    const edit = button("Edit", "plain-button minor", () => {
      const editor = textInput(item.text, "", "edit-line");
      editor.setAttribute("aria-label", "Edit this item");
      editor.dataset.keep = `${item.id}:edit`;
      const done = async (keep) => {
        if (!keep || !editor.value.trim() || editor.value.trim() === item.text) { fillArtifact(slot, state.artifacts.get(artifact.id) || artifact, false); return; }
        try { await save(`/items/${item.id}`, { method: "PATCH", body: { text: editor.value } }); announce("Item changed"); }
        catch (err) { flag(editor, `Not saved: ${err.message}`); }
      };
      editor.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); done(true); }
        if (event.key === "Escape") { event.preventDefault(); done(false); }
      });
      editor.addEventListener("blur", () => done(true));
      row.replaceChildren(editor);
      editor.focus();
      editor.select();
    });
    edit.setAttribute("aria-label", `Edit: ${item.text}`);
    const remove = button("Remove", "plain-button minor", async () => { await save(`/items/${item.id}`, { method: "DELETE" }); announce("Item removed"); });
    remove.setAttribute("aria-label", `Remove: ${item.text}`);
    tools.append(edit, remove);
    row.append(label);
    if (!readOnly) row.append(tools);
    if (item.source && (item.source.quote || item.source.path)) {
      // Where this item came from, so "why is this here?" has an answer.
      const from = el("details", "source");
      const name = String(item.source.path || "the source").split("/").pop();
      from.append(el("summary", "", `From ${name}`));
      if (item.source.quote) from.append(el("blockquote", "quote", item.source.quote));
      row.append(from);
    }
    list.append(row);
  }
  const adder = el("form", "add-line");
  const input = textInput("", "Add an item…");
  input.setAttribute("aria-label", `Add an item to ${artifact.title}`);
  input.dataset.keep = "add";
  adder.append(input, button("Add", "plain-button"));
  adder.lastChild.type = "submit";
  adder.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    try { await save("/items", { method: "POST", body: { text: input.value } }); announce("Item added"); }
    catch (err) { flag(input, `Not added: ${err.message}`); }
  });
  slot.append(list);
  if (!readOnly) slot.append(adder);
  slot.append(count);
  recount();
  if (readOnly) return;
  const tools = resultTools(artifact, () => artifact.content.map((i) => `- [${i.done ? "x" : " "}] ${i.text}`).join("\n"));
  tools.append(button("Keep up to date from a folder", "plain-button minor", () => openProactive({ checklist: artifact.id })));
  slot.append(tools);
}

function diffInto(target, ops, side) {
  ops = ops.slice();
  if (ops.length && ops[0].op === "same") ops[0] = { op: "same", text: ops[0].text.replace(/^\s*#{1,3}\s[^\n]*\n+/, "") };   // the shared heading
  for (const op of ops) {
    if (op.op === "same") target.append(op.text);
    else if (op.op === "del" && side === "before") target.append(el("del", "", op.text));
    else if (op.op === "add" && side === "after") target.append(el("mark", "", op.text));
  }
}

function documentView(slot, artifact, accepted, readOnly) {
  // A document that opens with its own heading already shows its title.
  if (!/^\s*#{1,3}\s/.test(artifact.content || "") || accepted) slot.append(el("h2", "result-title", artifact.title));
  const body = el("div", "block doc");
  if (accepted && !reduced()) {
    // The words that were just accepted are marked for a moment, then it reads as plain text.
    const p = el("p", "pre-line");
    for (const [index, op] of accepted.entries()) {
      if (op.op === "same") p.append(index ? op.text : op.text.replace(/^\s*#{1,3}\s[^\n]*\n+/, ""));
      else if (op.op === "add") p.append(el("mark", "accepted", op.text));
    }
    body.append(p);
    window.setTimeout(() => { if (body.isConnected) renderMarkdown(body, artifact.content); }, 1300);
  } else {
    renderMarkdown(body, artifact.content);
  }
  slot.append(body);
  if (readOnly) return;
  const proposal = artifact.proposal;
  if (proposal) slot.append(reviewCard(slot, artifact, proposal));
  const tools = resultTools(artifact, () => artifact.content);
  const applied = artifact.versions.filter((v) => v.status === "applied" && v.version < artifact.version);
  if (applied.length) {
    const previous = applied[applied.length - 1];
    tools.append(button("Undo last change", "plain-button minor", async () => {
      const data = await api(`/api/artifacts/${artifact.id}/restore`, { method: "POST", body: { version: previous.version } });
      state.artifacts.set(artifact.id, data.artifact);
      fillArtifact(slot, data.artifact, false);
      announce("The previous version is back. Nothing was lost: the later version is still kept.");
    }));
    tools.append(el("span", "quiet", `Version ${artifact.version} of ${artifact.versions.length}`));
  }
  slot.append(tools);
}

// Original and suggestion side by side, with the changed words marked.
function reviewCard(slot, artifact, proposal) {
  const card = el("section", "review");
  card.setAttribute("aria-label", "Suggested edit");
  const columns = el("div", "columns");
  for (const [title, side] of [["Original", "before"], ["Suggested", "after"]]) {
    const column = el("div", "column");
    const text = el("p", "pre-line");
    diffInto(text, proposal.diff, side);
    column.append(el("h3", "", title), text);
    columns.append(column);
  }
  card.append(columns);
  if (proposal.note) card.append(el("p", "quiet", proposal.note));
  const buttons = el("div", "buttons");
  const decide = async (apply) => {
    const data = await api(`/api/artifacts/${artifact.id}/proposal`, { method: "POST", body: { apply, version: proposal.version } });
    state.artifacts.set(artifact.id, data.artifact);
    fillArtifact(slot, data.artifact, false, apply ? proposal.diff : null);
    announce(apply ? "Edit applied" : "Original kept");
  };
  const apply = button("Apply edit", "send", () => decide(true));
  buttons.append(apply, button("Keep original", "plain-button", () => decide(false)));
  card.append(buttons, el("p", "quiet", "Or ask for a different change on the line below."));
  return card;
}

function addReceipt(turn, tool, receipt, status) {
  if (!receipt || tool !== "send_email" || status !== "ok") return;
  const key = receipt.message_id || JSON.stringify(receipt);
  if ([...turn.results.querySelectorAll(".receipt")].some((r) => r.dataset.key === key)) return;
  const box = el("div", "receipt");
  box.dataset.key = key;
  const lines = el("p");
  lines.append(el("span", "tag", "Sent"),
    ` to ${(receipt.accepted || []).join(", ")}. Confirmed by ${receipt.provider || "the mail server"}${receipt.at ? " at " + receipt.at : ""}.`);
  box.append(lines);
  if (receipt.refused && receipt.refused.length) box.append(el("p", "note warning", `Not accepted for: ${receipt.refused.join(", ")}.`));
  turn.results.append(box);
}

function waitingForDevice(turn, event) {
  turn.blocks.querySelectorAll(".waiting-device").forEach((card) => card.remove());
  const card = el("div", "hold waiting-device");
  card.append(el("h3", "", event.text),
    el("p", "", "A cloud worker cannot reach files, programs or sign-ins that only exist on your PC. Your progress is saved."),
    el("p", "", "This task continues by itself when your PC is back online. If it needs a file, you can also attach it to a follow-up."));
  turn.blocks.append(card);
}

// ---- decisions only the user can make ---------------------------------------------------------

function decisionCard(decision) {
  const card = el("div", "hold");
  card.dataset.approvalId = decision.decision_id || decision.approval_id;
  const id = card.dataset.approvalId;
  const buttons = el("div", "buttons");
  const answer = async (body) => {
    await api(`/api/decisions/${id}`, { method: "POST", body });
    card.querySelectorAll("button, input").forEach((b) => { b.disabled = true; });
    card.classList.add("answered");
    if (!document.querySelector("#turns").contains(card)) { card.replaceChildren(el("p", "note", "Answered.")); }
  };
  const args = decision.args || {};
  if (decision.kind === "question") {
    card.append(el("h3", "", "Feura needs one answer"), el("p", "", (decision.payload && decision.payload.question) || decision.reason));
    for (const option of (decision.payload && decision.payload.options) || []) {
      buttons.append(button(option, "plain-button option", () => answer({ text: option })));
    }
    const form = el("form", "add-line");
    const input = textInput("", "Type your answer…");
    input.setAttribute("aria-label", "Your answer");
    const send = button("Answer", "send");
    send.type = "submit";
    form.append(input, send);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      try { await answer({ text: input.value }); } catch (err) { flag(input, err.message); }
    });
    if (buttons.childElementCount) card.append(buttons);
    card.append(form);
    return card;
  }
  if (decision.kind === "uncertain") {
    const summary = (decision.payload && decision.payload.summary) || "an action";
    card.append(el("h3", "", "This may already have happened"),
      el("p", "", `Feura was interrupted while doing this: ${summary}. It could not confirm whether it went through, so it has not tried again.`));
    buttons.append(button("It went through", "send", () => answer({ choice: "done" })),
      button("Do it again", "plain-button", () => answer({ choice: "retry" })),
      button("Leave it", "plain-button deny", () => answer({ choice: "skip" })));
    card.append(buttons);
    return card;
  }
  const scoped = decision.kind === "scope";
  const helper = Boolean(decision.helper_id);
  card.append(el("h3", "", scoped ? "This step is outside the permission you gave" : "Waiting for your approval"));
  card.append(el("p", "", scoped
    ? `${helper ? "This Helper" : "Feura"} wants to ${decision.reason}. That needs ${(decision.payload && decision.payload.missing) || "more than you allowed"}. Only this step is paused.`
    : `${helper ? "This Helper" : "Feura"} wants to ${decision.reason}.`));
  if (decision.tool === "send_email") {
    // An outside action is shown exactly as it will go out. Approving covers this version only.
    const from = (decision.details || []).find((d) => d.startsWith("from: "));
    const sheet = el("dl", "preview-fields");
    const row = (name, value) => { if (value) { sheet.append(el("dt", "", name), el("dd", "", value)); } };
    row("From", from ? from.slice(6) : args.from);
    row("To", (args.to || []).join(", "));
    row("Cc", (args.cc || []).join(", "));
    row("Subject", args.subject);
    row("Attachments", (args.attachments || []).join(", "));
    card.append(sheet, el("pre", "", args.body || ""));
  } else if (decision.tool === "update_checklist") {
    const list = el("ul");
    (args.items || []).forEach((item) => {
      const extra = [item.owner && `owner ${item.owner}`, item.due && `due ${item.due}`].filter(Boolean).join(", ");
      list.append(el("li", "", `${item.replaces ? "Update" : "Add"}: ${item.text}${extra ? ` (${extra})` : ""}`));
    });
    card.append(list);
    if (args.why) card.append(el("p", "quiet", `Why: ${args.why}`));
  } else {
    if (decision.details && decision.details.length) {
      const list = el("ul");
      decision.details.forEach((detail) => list.append(el("li", "", `This ${detail}.`)));
      card.append(list);
    }
    const shown = typeof args.command === "string" ? args.command : JSON.stringify(args, null, 2);
    card.append(el("pre", "", `${decision.tool}\n${shown}`));
  }
  const decide = (choice, scope) => answer({ decision: choice, scope, seen: decision.digest });
  if (scoped) {
    buttons.append(button("Allow once", "send", () => decide("approve", "once")),
      button(helper ? "Change Helper permissions" : "Add to this task's permission", "plain-button", () => decide("approve", "extend")),
      button("Skip", "plain-button deny", () => decide("deny", "once")));
  } else {
    buttons.append(button(decision.tool === "send_email" ? "Send this" : "Approve once", "send", () => decide("approve", "once")));
    if (decision.can_remember) {
      const chat = button("Allow for this chat", "plain-button", () => decide("approve", "conversation"));
      chat.title = "Do not ask again for this exact action in this chat (until feura restarts)";
      buttons.append(chat);
    }
    buttons.append(button(decision.tool === "send_email" ? "Do not send" : "Deny", "plain-button deny", () => decide("deny", "once")));
  }
  card.append(buttons);
  return card;
}

// ---- the task: permission, where it runs, Helpers, schedules ------------------------------------

async function refreshTask() {
  if (!state.convId || state.view !== "chat") return;
  const cid = state.convId;
  try {
    const data = await api(`/api/conversations/${cid}`);
    if (cid !== state.convId) return;
    state.task = data;
    for (const artifact of data.artifacts || []) {
      // A Helper may have changed a result while this page was open: show it, unless someone is editing there.
      const known = state.artifacts.get(artifact.id);
      state.artifacts.set(artifact.id, artifact);
      if (!known || known.updated_at === artifact.updated_at) continue;
      document.querySelectorAll(`.artifact[data-artifact="${CSS.escape(artifact.id)}"]`).forEach((slot) => {
        if (!slot.querySelector(".edit-line") && !(slot.contains(document.activeElement) && document.activeElement.value)) fillArtifact(slot, artifact, false);
      });
    }
    const box = $("taskMeta");
    if (!box.querySelector(".sheet")) renderTaskMeta();          // an open form is left alone
  } catch (_) { /* the page keeps what it has */ }
}

function helperWords(helper) {
  if (helper.status === "draft") return "Not active yet";
  if (helper.status === "paused") return "Paused";
  if (helper.job_state === "waiting_input") return "Needs your answer";
  if (helper.job_state === "waiting_approval") return "Needs your approval";
  if (helper.mode === "standing") {
    const folder = (helper.agreement && helper.agreement.folder) || "a folder";
    const checked = helper.last_checked_at ? ` · Last checked ${clock(helper.last_checked_at)}` : "";
    return `is on · Watching ${folder}${checked}`;
  }
  if (["running", "queued"].includes(helper.job_state)) return `Working: ${helper.instruction}`;
  if (helper.next_run_at) return `Next run ${when(helper.next_run_at)}`;
  return helper.last_result ? "Done" : "Waiting to be run";
}

function helperLine(helper) {
  const row = el("li", "helper-line");
  const text = el("span", "row-title");
  text.append(el("strong", "", helper.name), ` ${helperWords(helper)}`);
  if (helper.mode === "standing" && helper.status === "active") row.classList.add("on");
  const open = actionButton("Open");
  open.setAttribute("aria-label", `Open ${helper.name}`);
  open.addEventListener("click", () => openHelper(helper.id));
  row.append(puff(helper.shape), text, open);
  return row;
}

function scheduleRow(schedule, after) {
  const row = el("li");
  const title = el("span", "row-title", `${schedule.text}: ${schedule.what || schedule.instruction}`);
  const state_ = schedule.status === "paused" ? "Paused. It will not run." : `Next run ${when(schedule.next_run_at, schedule.timezone)} (${schedule.timezone})`;
  title.append(el("small", "", state_ + (schedule.last_outcome ? ` · Last time: ${schedule.last_outcome}` : "")));
  const toggle = button(schedule.status === "paused" ? "Resume" : "Pause", "row-action", async () => {
    await api(`/api/schedules/${schedule.id}`, { method: "PATCH", body: { status: schedule.status === "paused" ? "active" : "paused" } });
    after();
  });
  const remove = button("Delete", "row-action minor", async () => {
    if (!window.confirm("Delete this schedule?")) return;
    await api(`/api/schedules/${schedule.id}`, { method: "DELETE" });
    after();
  });
  row.append(title, toggle, remove);
  return row;
}

function renderTaskMeta() {
  const box = $("taskMeta");
  box.replaceChildren();
  const task = state.task;
  if (!task || state.view !== "chat") return;
  const permission = task.permission;
  if (permission && permission.status !== "revoked") {
    const line = el("div", "perm");
    const words = permission.in_force ? "This task runs with your permission" : `Permission no longer in force: ${permission.why}`;
    const until = permission.in_force ? ` · ${permission.used} of ${permission.scope.limits.actions} actions used · until ${clock(permission.expires_at)}` : "";
    const details = el("details");
    details.append(el("summary", "", `${words}${until}`));
    const list = el("ul");
    permission.lines.forEach((text) => list.append(el("li", "", text)));
    list.append(el("li", "", `Task: ${permission.summary}`), el("li", "", permission.scope.stop));
    details.append(list);
    line.append(details);
    const act = async (what) => { await api(`/api/grants/${permission.id}/${what}`, { method: "POST", body: {} }); await refreshTask(); };
    if (permission.status === "paused") line.append(button("Resume permission", "plain-button", () => act("resume")));
    else if (permission.in_force) line.append(button("Pause permission", "plain-button", () => act("pause")));
    line.append(button("Revoke", "plain-button", () => act("revoke")));
    box.append(line);
  }
  const helpers = task.helpers || [];
  if (helpers.length) {
    const list = el("ul", "rows helpers");
    helpers.forEach((helper) => list.append(helperLine(helper)));
    box.append(list);
  }
  const schedules = (task.schedules || []).filter((s) => !s.helper_id);
  if (schedules.length) {
    const list = el("ul", "rows");
    schedules.forEach((schedule) => list.append(scheduleRow(schedule, refreshTask)));
    box.append(list);
  }
  const links = el("p", "task-links");
  const panel = el("div", "panel");
  const execution = task.execution || { mode: "device" };
  const where = { device: "Runs on this device only", cloud: "Runs in the cloud only", fallback: "Prefers this device, continues in the cloud" }[execution.mode];
  links.append(
    button("Add a Helper", "plain-button minor", () => helperForm(panel)),
    button("Schedule", "plain-button minor", () => scheduleEditor(panel, { cid: state.convId, after: refreshTask })),
    button(where, "plain-button minor", () => executionForm(panel, execution)));
  box.append(links, panel);
  // Helpers work on their own: keep their lines (and what they changed) current while this task is open.
  window.clearTimeout(state.metaTimer);
  const busy = helpers.some((h) => h.status === "active" && (h.mode === "standing" || ["queued", "running", "waiting_input", "waiting_approval"].includes(h.job_state)));
  if (busy) state.metaTimer = window.setTimeout(() => { if (!state.pending) refreshTask(); else renderTaskMetaLater(); }, 3000);
}

function renderTaskMetaLater() {
  window.clearTimeout(state.metaTimer);
  state.metaTimer = window.setTimeout(() => { if (state.view === "chat") refreshTask(); }, 3000);
}

function helperForm(panel) {
  panel.replaceChildren();
  const form = el("form", "sheet");
  form.append(el("h3", "", "Add a Helper"),
    el("p", "quiet", "A Helper does one job for this task. It can read the task's files and results and ask you questions. It cannot change files, run commands or send anything."));
  const name = textInput("Follow-up Helper", "Name");
  const job = textInput("", "For example: check which checklist items are still open and list them");
  const run = el("input"); run.type = "checkbox"; run.checked = true;
  const runLabel = el("label", "tick"); runLabel.append(run, " Run it once now");
  const buttons = el("div", "buttons");
  const create = button("Create Helper", "send");
  create.type = "submit";
  buttons.append(create, button("Cancel", "plain-button", () => panel.replaceChildren()));
  form.append(labelled("Name", name), labelled("Its job", job), runLabel, buttons);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const data = await api(`/api/conversations/${state.convId}/helpers`,
        { method: "POST", body: { name: name.value, instruction: job.value, run_now: run.checked } });
      panel.replaceChildren();
      announce(`${data.helper.name} created`);
      await refreshTask();
    } catch (err) { flag(create, err.message); }
  });
  panel.append(form);
  job.focus();
}

function executionForm(panel, execution) {
  panel.replaceChildren();
  const form = el("form", "sheet");
  form.append(el("h3", "", "Where this task runs"));
  const options = [["device", "This device only", "Nothing leaves this PC. If the PC is off, the task waits."],
    ["cloud", "Cloud only", "A cloud worker does the work. It cannot reach files or programs on this PC."],
    ["fallback", "Prefer this device, continue in the cloud", "If this PC disconnects, a cloud worker continues from the last saved step."]];
  const radios = options.map(([value, title, hint]) => {
    const input = el("input"); input.type = "radio"; input.name = "execution"; input.value = value; input.checked = execution.mode === value;
    const label = el("label", "tick"); label.append(input, ` ${title}`, el("small", "", hint));
    form.append(label);
    return input;
  });
  const consentBox = el("div", "consent");
  const consent = el("input"); consent.type = "checkbox"; consent.checked = Boolean(execution.cloud_consent);
  const consentLabel = el("label", "tick"); consentLabel.append(consent, " I allow this task's files and conversation to be copied to cloud storage");
  const needs = el("p", "quiet");
  consentBox.append(needs, consentLabel);
  form.append(consentBox);
  const picked = () => radios.find((r) => r.checked).value;
  const update = async () => {
    consentBox.hidden = picked() === "device";
    if (consentBox.hidden) return;
    try {
      const info = await api(`/api/conversations/${state.convId}/execution`);
      needs.textContent = `Cloud work needs: ${info.files.length ? info.files.join(", ") + ", and " : ""}${info.session.join(", ")}. `
        + `It never gets: ${info.not_included.join(", ")}. `
        + (info.cloud_online ? "A cloud worker is connected." : "No cloud worker is connected right now, so cloud work will wait until one is.");
    } catch (err) { needs.textContent = err.message; }
  };
  radios.forEach((r) => r.addEventListener("change", update));
  const buttons = el("div", "buttons");
  const save = button("Save", "send");
  save.type = "submit";
  buttons.append(save, button("Cancel", "plain-button", () => panel.replaceChildren()));
  form.append(buttons);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api(`/api/conversations/${state.convId}/execution`, { method: "PATCH", body: { execution: picked(), cloud_consent: consent.checked } });
      panel.replaceChildren();
      await refreshTask();
    } catch (err) { flag(save, err.message); }
  });
  panel.append(form);
  update();
}

// ---- the permission sheet ("Run autonomously") -----------------------------------------------------

function closeSheet() {
  const sheet = $("sheet");
  if (sheet) { sheet.hidden = true; sheet.replaceChildren(); }
  const toggle = $("autonomy");
  if (toggle) toggle.setAttribute("aria-expanded", "false");
}

async function openSheet() {
  const sheet = $("sheet");
  if (!sheet.hidden) { closeSheet(); return; }
  let info;
  try { info = await api("/api/permission/preview", { method: "POST", body: { scope: {} } }); }
  catch (err) { composerNote(err.message, true); return; }
  sheet.replaceChildren();
  sheet.hidden = false;
  $("autonomy").setAttribute("aria-expanded", "true");
  sheet.append(el("h3", "", "Run autonomously"),
    el("p", "quiet", "Feura will do the task on the writing line without asking at each step, inside what you allow here. It applies to this one task. Anything outside it pauses that step and asks you."));
  const task = el("p", "sheet-task");
  const showTask = () => { task.textContent = `Task: ${readField().text.replace(MARKER, (m, t, p, name) => name) || "(write the task on the line above)"}`; };
  showTask();
  field.addEventListener("input", showTask);
  const check = (text, on, disabled) => {
    const input = el("input"); input.type = "checkbox"; input.checked = on; input.disabled = Boolean(disabled);
    const label = el("label", "tick"); label.append(input, ` ${text}`);
    return [label, input];
  };
  const [writeLabel, write] = check("Create and edit files in", true);
  const paths = textInput(".", "folder inside the workspace", "short");
  paths.setAttribute("aria-label", "Folder Feura may change (a path inside the workspace; . means all of it)");
  writeLabel.append(" ", paths, el("small", "", `Workspace: ${info.workspace}`));
  const [deleteLabel, del] = check("Delete files there", false);
  const [webLabel, web] = check("Read web pages", true);
  const [runLabel, run] = check("Run these commands:", false);
  const commands = textInput("", "for example: pytest*, git status", "wide");
  commands.setAttribute("aria-label", "Commands Feura may run, separated by commas");
  runLabel.append(" ", commands);
  const [mailLabel, mail] = check(info.email_account ? `Send email from ${info.email_account} to:` : "Send email (no account is connected; connect one in Settings)", false, !info.email_account);
  const recipients = textInput("", "addresses, separated by commas", "wide");
  recipients.setAttribute("aria-label", "People Feura may email");
  if (info.email_account) mailLabel.append(" ", recipients);
  const location = choice([["device", "This device only"], ["cloud", "Cloud only"], ["fallback", "Prefer this device, continue in the cloud"]], "device");
  const consentNote = el("p", "quiet");
  consentNote.hidden = true;
  const [consentLabel, consent] = check("I allow this task's files and conversation to be copied to cloud storage", false);
  consentLabel.hidden = true;
  location.addEventListener("change", () => {
    const cloud = location.value !== "device";
    consentLabel.hidden = !cloud;
    consentNote.hidden = !cloud;
    consentNote.textContent = cloud ? "Cloud work gets the files attached to this task and its conversation. It cannot reach other files, the terminal or sign-ins on this PC. "
      + (info.cloud_online ? "A cloud worker is connected." : "No cloud worker is connected right now; the task will wait for one.") : "";
  });
  const actions = textInput("25", "", "tiny"); actions.inputMode = "numeric"; actions.setAttribute("aria-label", "Most actions");
  const minutes = textInput("30", "", "tiny"); minutes.inputMode = "numeric"; minutes.setAttribute("aria-label", "Most minutes");
  const limits = el("p", "limits");
  limits.append("Stop after ", actions, " actions or ", minutes, " minutes, whichever comes first.");
  const stop = textInput("Stop when the request is done or when anything outside this permission is needed.", "", "wide");
  const buttons = el("div", "buttons");
  const allow = button("Allow and start", "send", async () => {
    if (!readField().text) { flag(allow, "Write the task on the line above first."); return; }
    if (location.value !== "device" && !consent.checked) { flag(allow, "Cloud work needs your permission to copy this task's files. Tick the box or choose this device."); return; }
    const list = (input) => input.value.split(",").map((s) => s.trim()).filter(Boolean);
    state.autonomy = {
      files: { write: write.checked, delete: write.checked && del.checked, paths: list(paths).length ? list(paths) : ["."] },
      commands: run.checked ? list(commands) : [],
      web: { fetch: web.checked },
      email: { send: mail.checked && Boolean(info.email_account), recipients: mail.checked ? list(recipients) : [] },
      limits: { actions: Number(actions.value) || 25, minutes: Number(minutes.value) || 30 },
      location: location.value,
      stop: stop.value,
    };
    field.removeEventListener("input", showTask);
    composer.requestSubmit();
  });
  buttons.append(allow, button("Cancel", "plain-button", () => { field.removeEventListener("input", showTask); closeSheet(); }));
  sheet.append(task, el("h4", "", "May do"), writeLabel, deleteLabel, webLabel, runLabel, mailLabel,
    el("h4", "", "Where it runs"), location, consentNote, consentLabel,
    el("h4", "", "Limits"), limits, labelled("Stops when", stop), buttons);
  sheet.scrollIntoView({ block: "nearest" });
}

// ---- schedules -------------------------------------------------------------------------------------

function zones() {
  let mine = "UTC";
  try { mine = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch (_) { /* keep UTC */ }
  let all = [];
  try { all = Intl.supportedValuesOf("timeZone"); } catch (_) { all = []; }
  if (!all.includes(mine)) all.unshift(mine);
  if (!all.includes("UTC")) all.push("UTC");
  return { mine, all };
}

// "Every [Friday] at [4:00 PM], [remind me about unfinished checklist items]."
function scheduleEditor(panel, options) {
  panel.replaceChildren();
  const existing = options.existing;
  const form = el("form", "sheet");
  form.append(el("h3", "", existing ? "Change schedule" : "Schedule a task"));
  const rule = existing ? existing.rule : { every: "week", weekday: 4, time: "16:00" };
  const dayValue = rule.every === "week" ? String(rule.weekday) : rule.every;
  const day = choice([["day", "day"], ["weekdays", "weekday"], ...DAYS.map((name, index) => [String(index), name])], dayValue);
  day.setAttribute("aria-label", "Which day");
  const time = el("input"); time.type = "time"; time.value = rule.time; time.setAttribute("aria-label", "At what time");
  const what = textInput(existing ? existing.instruction : (options.instruction || "remind me about unfinished checklist items"), "what should happen", "wide");
  what.setAttribute("aria-label", "What should happen");
  const sentence = el("p", "sentence schedule-sentence");
  sentence.append("Every ", day, " at ", time, ", ", what, ".");
  const zone = zones();
  const timezone = choice(zone.all.map((name) => [name, name]), existing ? existing.timezone : zone.mine);
  const missed = choice([["run_once", "run it once when Feura is back"], ["skip", "skip it"]], existing ? existing.missed : "run_once");
  const next = el("p", "next-run", "");
  next.setAttribute("aria-live", "polite");
  const currentRule = () => (["day", "weekdays"].includes(day.value) ? { every: day.value, time: time.value } : { every: "week", weekday: Number(day.value), time: time.value });
  const preview = async () => {
    try {
      const data = await api("/api/schedules/preview", { method: "POST", body: { rule: currentRule(), timezone: timezone.value } });
      next.textContent = `Next run: ${when(data.next_run_at, data.timezone)} (${data.timezone})`
        + (data.timezone_known ? "" : ". This computer does not know that time zone, so UTC is used.");
    } catch (err) { next.textContent = `Could not work out the next run: ${err.message}`; }
  };
  [day, time, timezone].forEach((node) => node.addEventListener("change", preview));
  const buttons = el("div", "buttons");
  const save = button(existing ? "Save changes" : "Save schedule", "send");
  save.type = "submit";
  buttons.append(save, button("Cancel", "plain-button", () => panel.replaceChildren()));
  form.append(sentence, next,
    labelled("Linked to", el("span", "", options.helperName ? `the Helper ${options.helperName}` : "this task")),
    labelled("Time zone", timezone),
    labelled("If Feura is not running then", missed),
    labelled("Tell me", el("span", "", "in Feura, under Settings › Notifications (the only destination set up in this build)")),
    buttons);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = { rule: currentRule(), timezone: timezone.value, instruction: what.value, missed: missed.value, helper_id: options.helperId || null };
    try {
      if (existing) await api(`/api/schedules/${existing.id}`, { method: "PATCH", body });
      else await api(`/api/conversations/${options.cid}/schedules`, { method: "POST", body });
      panel.replaceChildren();
      announce("Schedule saved");
      await options.after();
    } catch (err) { flag(save, err.message); }
  });
  panel.append(form);
  preview();
  day.focus();
}

// ---- a Helper ------------------------------------------------------------------------------------------

async function openHelper(id) {
  if (state.view === "chat" || state.view === "home") detach();
  showView("helper");
  const view = $("helperBody");
  view.replaceChildren(el("p", "quiet", "Loading…"));
  let helper, activity = { changes: [], events: [] };
  try {
    helper = (await api(`/api/helpers/${id}`)).helper;
    if (helper.mode === "standing") activity = await api(`/api/helpers/${id}/activity`);
  } catch (err) { view.replaceChildren(el("p", "problem", err.message)); return; }
  const reload = () => openHelper(id);
  view.replaceChildren();
  // A Helper that is on keeps working by itself: keep what is shown current, unless someone is typing here.
  window.clearTimeout(state.helperTimer);
  if (helper.status === "active") {
    state.helperTimer = window.setTimeout(() => {
      const busy = view.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
      if (state.view === "helper" && !busy && !view.querySelector("details[open], .sheet")) reload();
    }, 5000);
  }
  $("helperBack").onclick = () => { if (helper.parent_id) openConversation(helper.parent_id); else showView("settings"); };
  const title = el("h1", "display helper-title");
  title.append(puff(helper.shape), helper.name);
  view.append(title);
  const standing = helper.mode === "standing";
  const line = el("p", "helper-status");
  if (standing && helper.watch) {
    const words = { on: `${helper.name} is on · Watching ${helper.watch.folder}${helper.watch.last_checked_at ? " · Last checked " + clock(helper.watch.last_checked_at) : ""}`,
      paused: helper.watch.text || `${helper.name} is paused`, off: helper.status === "draft" ? `${helper.name} is off. Nothing runs until you activate it.` : `${helper.name} is turned off`,
      waiting_device: helper.watch.text }[helper.watch.state];
    if (helper.watch.state === "on") line.classList.add("on");
    line.textContent = words + (helper.watch.queued ? ` · ${helper.watch.queued} file(s) waiting` : "");
  } else {
    line.textContent = `${helperWords(helper)} · for the task “${helper.task}”`;
  }
  view.append(line);

  for (const pending of helper.pending || []) view.append(decisionCard(pending));

  view.append(el("h2", "section-title", standing ? "Standing instruction" : "Purpose"), el("p", "sentence", helper.instruction));
  const change = el("form", "inline-form");
  const changeLine = el("div", "line");
  const input = textInput("", "Change what this Helper does…");
  input.setAttribute("aria-label", "New instruction for this Helper");
  const saveChange = button("Change", "send");
  saveChange.type = "submit";
  changeLine.append(input, saveChange);
  change.append(changeLine);
  change.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    try { await api(`/api/helpers/${id}`, { method: "PATCH", body: { instruction: input.value } }); announce("Instruction changed"); reload(); }
    catch (err) { flag(saveChange, err.message); }
  });
  view.append(change);

  if (standing && helper.terms) view.append(agreementView(helper, reload));

  const facts = el("dl", "facts-list");
  const fact = (name, value) => { if (value) facts.append(el("dt", "", name), el("dd", "", value)); };
  fact("Status", { draft: "Not active", active: "Active", paused: "Paused", ended: "Turned off" }[helper.status]);
  fact("Last result", helper.last_result ? `${helper.last_result}${helper.last_run_at ? " (" + when(helper.last_run_at) + ")" : ""}` : "Nothing yet");
  fact("Next run", helper.next_run_at ? when(helper.next_run_at) : (standing ? "When a file is added or changed" : "Not scheduled"));
  if (helper.permission) fact("Permission", `${helper.permission.in_force ? "In force" : "Not in force: " + helper.permission.why}. ${helper.permission.lines.join(". ")}.`);
  else fact("Permission", standing ? "None yet. Activating the Helper creates it." : "None. It asks you before anything that needs approval.");
  fact("Tools", ((helper.agreement && helper.agreement.tools) || []).join(", "));
  view.append(el("h2", "section-title", "Now"), facts);

  const panel = el("div", "panel");
  const plain = (helper.schedules || []).filter((s) => s.instruction !== "@summary");
  const list = el("ul", "rows");
  (helper.schedules || []).forEach((s) => list.append(scheduleRow({ ...s, instruction: s.instruction === "@summary" ? "give me one summary" : s.instruction }, reload)));
  view.append(el("h2", "section-title", "Schedule"));
  if (list.childElementCount) view.append(list);
  else view.append(el("p", "quiet", "No schedule."));
  if (!standing && helper.status !== "ended") {
    view.append(button(plain.length ? "Add another schedule" : "Schedule this Helper", "plain-button",
      () => scheduleEditor(panel, { cid: helper.parent_id, helperId: id, helperName: helper.name, instruction: "run this Helper", after: reload })));
  }
  view.append(panel);

  if (standing) {
    view.append(el("h2", "section-title", "What it did"));
    if (!activity.changes.length && !activity.events.length) view.append(el("p", "quiet", "Nothing yet."));
    const changes = el("ul", "rows tall");
    for (const item of activity.changes) {
      const row = el("li");
      const text = el("span", "row-title", item.summary);
      text.append(el("small", "", `${when(item.at)}${item.status === "undone" ? " · Undone" : ""}`));
      const why = el("p", "quiet why");
      why.hidden = true;
      why.textContent = item.why || "No reason was recorded.";
      row.append(text, button("Why did Feura do this?", "row-action minor", () => { why.hidden = !why.hidden; }));
      if (item.can_undo) {
        row.append(button("Undo", "row-action", async () => {
          const result = await api(`/api/operations/${item.id}/undo`, { method: "POST", body: {} });
          announce(`Undone. ${result.left_because_you_edited ? result.left_because_you_edited + " item(s) you edited were left alone." : ""}`);
          reload();
        }));
      }
      row.append(why);
      changes.append(row);
    }
    if (changes.childElementCount) view.append(changes);
    const seen = el("ul", "rows tall");
    for (const event of activity.events) {
      const row = el("li");
      const text = el("span", "row-title", event.name || "A file");
      const words = { new: "Waiting", running: "Working on it", done: "Updated the checklist", ignored: "Nothing to do", superseded: "Replaced by a newer version",
        cancelled: "Not handled", failed: "Failed", own_write: "Feura's own change, ignored", conflict: "Your edit was kept" }[event.status] || event.status;
      text.append(el("small", "", `${words}${event.outcome ? ": " + event.outcome : ""} · ${when(event.created_at)}`));
      row.append(text);
      seen.append(row);
    }
    if (seen.childElementCount) view.append(el("h3", "sub-title", "Files it noticed"), seen);
  }

  const buttons = el("div", "buttons end");
  const set = (status) => async () => { await api(`/api/helpers/${id}`, { method: "PATCH", body: { status } }); reload(); };
  if (helper.status === "active") {
    if (!standing) buttons.append(button("Run now", "send", async () => { await api(`/api/helpers/${id}/run`, { method: "POST", body: {} }); reload(); }));
    buttons.append(button("Pause", "plain-button", set("paused")));
  }
  if (helper.status === "paused") buttons.append(button("Resume", "send", set("active")));
  if (helper.status !== "ended") {
    buttons.append(button(standing ? "Turn off" : "End Helper", "plain-button deny", async () => {
      if (!window.confirm(`${standing ? "Turn off" : "End"} ${helper.name}? Its permission ends and queued work stops.`)) return;
      await set("ended")();
    }));
  }
  view.append(buttons);
}

// The agreement of a standing Helper: what it may do, where, within which limits.
function agreementView(helper, reload) {
  const box = el("section", "agreement");
  const terms = helper.terms;
  const a = helper.agreement;
  box.append(el("h2", "section-title", "Agreement"));
  const list = el("dl", "facts-list");
  const term = (name, value) => list.append(el("dt", "", name), el("dd", "", Array.isArray(value) ? value.join(" ") : value));
  term("Goal and trigger", `${terms.goal} ${terms.trigger}`);
  term("Sources and destinations", [...terms.sources, ...terms.destinations]);
  term("Allowed", terms.allowed);
  term("Not allowed", `${terms.not_allowed.join(", ")}.`);
  term("Where it runs", terms.execution);
  term("Limits", terms.limits);
  term("Notifications", terms.notifications);
  box.append(list);
  if (helper.status === "ended") return box;

  const edit = el("details", "edit-terms");
  edit.append(el("summary", "", "Edit the agreement"));
  const execution = choice([["device", "This device only"], ["cloud", "Cloud only"], ["fallback", "Prefer this device, continue in the cloud"]], a.execution);
  const perHour = textInput(String(a.limits.per_hour), "", "tiny");
  const total = textInput(String(a.limits.actions), "", "tiny");
  const days = textInput(String(a.limits.days), "", "tiny");
  const notify = choice([["immediate", "each time something changes"], ["digest", "in one summary"], ["needed", "only when I am needed"]], a.notify);
  const ask = el("input"); ask.type = "checkbox"; ask.checked = a.ask_when_unclear;
  const askLabel = el("label", "tick"); askLabel.append(ask, " Ask me if an owner or deadline is unclear");
  const summaryDay = choice([["", "no summary"], ...DAYS.map((name, index) => [String(index), name])], a.summary ? String(a.summary.weekday) : "");
  const limits = el("p", "limits");
  limits.append("At most ", perHour, " files an hour and ", total, " changes in total; ends after ", days, " days.");
  const save = button("Save changes", "plain-button", async () => {
    const agreement = { execution: execution.value, notify: notify.value, ask_when_unclear: ask.checked,
      limits: { per_hour: Number(perHour.value) || 12, actions: Number(total.value) || 200, days: Number(days.value) || 30, retries: a.limits.retries },
      summary: summaryDay.value === "" ? null : { weekday: Number(summaryDay.value), time: (a.summary && a.summary.time) || "16:00" } };
    await api(`/api/helpers/${helper.id}/agreement`, { method: "PATCH", body: { agreement } });
    announce(helper.status === "active" ? "Agreement changed. The Helper now works under the new terms." : "Agreement changed");
    reload();
  });
  edit.append(labelled("Where it runs", execution), limits, labelled("Tell me", notify), askLabel, labelled("Summary on", summaryDay), save);
  box.append(edit);

  if (helper.status === "draft" || helper.status === "active") {
    const files = el("select");
    files.setAttribute("aria-label", "A file to try the Helper on");
    api(`/api/workspace/files?folder=${encodeURIComponent(a.folder)}`).then((data) => {
      if (!data.files.length) { const o = el("option", "", "No files in the folder yet"); o.value = ""; files.append(o); }
      data.files.forEach((path) => { const o = el("option", "", path.split("/").pop()); o.value = path; files.append(o); });
    }).catch(() => {});
    const tryLine = el("p", "limits");
    tryLine.append(button("Try on one item", "plain-button", async () => {
      if (!files.value) { flag(files, "Add a file to the folder first."); return; }
      await api(`/api/helpers/${helper.id}/try`, { method: "POST", body: { path: files.value } });
      announce("Trying it. Any change it proposes is shown for your approval first.");
      window.setTimeout(reload, 900);
    }), " ", files);
    box.append(tryLine);
    const upload = el("input"); upload.type = "file"; upload.setAttribute("aria-label", `Add a file to ${a.folder}`);
    upload.addEventListener("change", async () => {
      for (const file of [...upload.files]) {
        try { await api(`/api/helpers/${helper.id}/files?name=${encodeURIComponent(file.name)}`, { method: "POST", raw: file }); announce(`${file.name} added to ${a.folder}`); }
        catch (err) { flag(upload, `${file.name} was not added: ${err.message}`); }
      }
      upload.value = "";
      window.setTimeout(reload, 600);
    });
    box.append(labelled(`Add a file to ${a.folder}`, upload));
  }
  if (helper.status === "draft") {
    const buttons = el("div", "buttons");
    buttons.append(button("Activate Helper", "send", async () => {
      await api(`/api/helpers/${helper.id}/activate`, { method: "POST", body: { confirm: "activate_helper" } });
      announce(`${helper.name} is on`);
      reload();
    }));
    box.append(buttons, el("p", "quiet", "Nothing runs until you activate it. Choosing a folder or connecting an account does not turn anything on."));
  }
  return box;
}

// ---- Proactive Mode: a Helper with a standing goal ----------------------------------------------------------

async function openProactive(prefill) {
  if (state.view === "chat" || state.view === "home") detach();
  showView("proactive");
  const view = $("proactiveBody");
  view.replaceChildren(el("p", "quiet", "Loading…"));
  let folders, lists;
  try { [folders, lists] = await Promise.all([api("/api/workspace/folders"), api("/api/checklists")]); }
  catch (err) { view.replaceChildren(el("p", "problem", err.message)); return; }
  view.replaceChildren();
  if (!lists.checklists.length) {
    view.append(el("p", "", "A standing Helper keeps a checklist up to date, and you have no checklist yet. Ask Feura to make one first, for example “Turn these notes into a checklist”."));
    return;
  }
  const folder = textInput(folders.folders.includes("Meeting notes") ? "Meeting notes" : "Meeting notes", "a folder in the workspace", "short");
  folder.setAttribute("aria-label", "Folder to watch, inside the Feura workspace");
  folder.setAttribute("list", "folderOptions");
  const options = el("datalist"); options.id = "folderOptions";
  folders.folders.forEach((name) => { const o = el("option"); o.value = name; options.append(o); });
  const checklist = choice(lists.checklists.map((c) => [c.id, `${c.title} (${c.task})`]), (prefill && prefill.checklist) || lists.checklists[0].id);
  checklist.setAttribute("aria-label", "Checklist to update");
  const ask = el("input"); ask.type = "checkbox"; ask.checked = true; ask.setAttribute("aria-label", "Ask me if an owner or deadline is unclear");
  const day = choice([["", "no day"], ...DAYS.map((name, index) => [String(index), name])], "4");
  day.setAttribute("aria-label", "Day of the weekly summary");
  const sentence = el("p", "sentence schedule-sentence");
  sentence.append("When I add meeting notes to ", folder, options, ", update ", checklist, " with new action items. ",
    ask, " Ask me if an owner or deadline is unclear. Give me one summary on ", day, ".");
  const name = textInput("Meeting Helper", "Name");
  const buttons = el("div", "buttons");
  const review = button("Review agreement", "send", async () => {
    const title = checklist.options[checklist.selectedIndex].textContent.replace(/ \(.*\)$/, "");
    const goal = `When I add meeting notes to ${folder.value}, update ${title} with new action items.`
      + (ask.checked ? " Ask me if an owner or deadline is unclear." : "") + (day.value !== "" ? ` Give me one summary on ${DAYS[Number(day.value)]}.` : "");
    const agreement = { goal, folder: folder.value, checklist: checklist.value, ask_when_unclear: ask.checked,
      summary: day.value === "" ? null : { weekday: Number(day.value), time: "16:00" }, timezone: zones().mine };
    const data = await api("/api/proactive", { method: "POST", body: { agreement, name: name.value } });
    openHelper(data.helper.id);
  });
  buttons.append(review, button("Cancel", "plain-button", () => showView("settings")));
  view.append(sentence, labelled("Helper name", name),
    el("p", "quiet", `The folder is inside the Feura workspace (${folders.workspace}). It is created if it does not exist. The next step shows exactly what this Helper may do; nothing is switched on here.`),
    buttons);
  folder.focus();
}

// ---- History ---------------------------------------------------------------------------------------------------

const STATE_LABELS = { queued: "Queued", running: "Working now", waiting_input: "Waiting for your answer", waiting_approval: "Waiting for your approval",
  waiting_device: "Waiting for your PC", paused: "Paused", completed: "", failed: "Failed", cancelled: "Stopped" };

async function loadHistory() {
  const list = $("historyList");
  const filter = document.querySelector("#historyFilters [aria-pressed=true]").dataset.filter;
  const query = $("historySearch").value.trim();
  let data;
  try { data = await api(`/api/history?filter=${encodeURIComponent(filter)}&q=${encodeURIComponent(query)}`); }
  catch (err) { list.replaceChildren(el("p", "problem", err.message)); return; }
  list.replaceChildren();
  const items = data.tasks.filter((task) => task.title !== "New chat" || task.state !== "completed");
  if (!items.length) {
    list.append(el("p", "quiet", query || filter ? "No task matches." : "Nothing yet. Your requests will be listed here."));
  }
  for (const task of items) {
    const li = el("li");
    const title = el("span", "row-title", task.title);
    const label = STATE_LABELS[task.state] || "";
    const detail = task.waiting || task.result;
    title.append(el("small", "", [label, detail, when(task.updated_at)].filter(Boolean).join(" · ")));
    if (["waiting_input", "waiting_approval", "waiting_device", "paused"].includes(task.state)) li.classList.add("needs-you");
    const open = actionButton(task.state === "waiting_input" ? "Answer" : task.state === "waiting_approval" ? "Review" : "Open");
    open.setAttribute("aria-label", `Open ${task.title}`);
    open.addEventListener("click", () => openConversation(task.id));
    const remove = el("button", "row-action minor", "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", `Delete ${task.title}`);
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Delete "${task.title}"? This removes its messages, results and action records.`)) return;
      try { await api(`/api/conversations/${task.id}`, { method: "DELETE" }); } catch (err) { window.alert(err.message); }
      loadHistory();
    });
    li.append(title, open, remove);
    list.append(li);
  }
  announce(`${items.length} task${items.length === 1 ? "" : "s"} listed`);
}

// ---- Settings ---------------------------------------------------------------------------------------------------

function settingsSection(parent, title, lede) {
  const section = el("section", "settings-section");
  section.append(el("h2", "section-title", title));
  if (lede) section.append(el("p", "quiet", lede));
  parent.append(section);
  return section;
}

async function loadSettings() {
  const root = $("settingsMore");
  let data;
  try {
    const [accounts, devices, permissions, helpers, schedules, notes, prefs] = await Promise.all([
      api("/api/integrations"), api("/api/devices"), api("/api/permissions"), api("/api/helpers"), api("/api/schedules"),
      api("/api/notifications"), api("/api/preferences")]);
    data = { accounts, devices, permissions, helpers, schedules, notes, prefs, inbox: await api("/api/inbox") };
  } catch (err) { root.replaceChildren(el("p", "problem", err.message)); return; }
  root.replaceChildren();

  // Connected tools and accounts
  const connected = settingsSection(root, "Connected tools and accounts",
    "Connecting an account lets Feura offer to use it. It never gives a task permission to act: each message is shown to you first unless you allowed that task to send to those people.");
  const accountList = el("ul", "rows");
  for (const account of data.accounts.accounts) {
    const row = el("li");
    const title = el("span", "row-title", account.name);
    title.append(el("small", "", `Email · ${account.state} · ${account.config.host}:${account.config.port}`));
    row.append(title,
      button("Test", "row-action", async () => { const r = await api(`/api/integrations/${encodeURIComponent(account.id)}/test`, { method: "POST", body: {} }); flag(row.lastChild, r.ok ? `Signed in: ${r.detail}` : `Sign-in failed: ${r.detail}`); }),
      button("Disconnect", "row-action minor", async () => { await api(`/api/integrations/${encodeURIComponent(account.id)}`, { method: "DELETE" }); loadSettings(); }));
    accountList.append(row);
  }
  if (!data.accounts.accounts.length) {
    const row = el("li");
    const title = el("span", "row-title", "Email");
    title.append(el("small", "", "Not connected. Feura writes drafts but cannot send."));
    row.append(title);
    accountList.append(row);
  }
  const inboxRow = el("li");
  const inboxTitle = el("span", "row-title", "Inbox (read only)");
  inboxTitle.append(el("small", "", data.inbox.mailbox ? `${data.inbox.mailbox.address} · ${data.inbox.mailbox.state}` : "Not connected. You can still add email files by hand."));
  const openIt = actionButton("Open");
  openIt.addEventListener("click", openInbox);
  inboxRow.append(inboxTitle, openIt);
  accountList.append(inboxRow);
  connected.append(accountList);
  const mailPanel = el("div", "panel");
  connected.append(button("Connect an email account", "plain-button", () => {
    mailPanel.replaceChildren();
    const form = el("form", "sheet");
    const address = textInput("", "you@example.com");
    const host = textInput("", "smtp.example.com");
    const port = textInput("587", "", "tiny");
    const user = textInput("", "same as the address if left empty");
    const password = el("input"); password.type = "password"; password.autocomplete = "off";
    const security = choice([["starttls", "STARTTLS (usually port 587)"], ["ssl", "SSL/TLS (usually port 465)"]], "starttls");
    const go = button("Connect", "send");
    go.type = "submit";
    const buttons = el("div", "buttons");
    buttons.append(go, button("Cancel", "plain-button", () => mailPanel.replaceChildren()));
    form.append(el("h3", "", "Connect email (SMTP)"),
      el("p", "quiet", "Feura signs in once to check these details. The password is kept in this computer's feura data folder (secrets.env), never shown again and never given to the model."),
      labelled("Email address", address), labelled("Mail server", host), labelled("Port", port), labelled("Security", security),
      labelled("User name", user), labelled("App password", password), buttons);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await api("/api/integrations/email", { method: "POST", body: { address: address.value, host: host.value, port: Number(port.value) || 587,
          security: security.value, username: user.value, password: password.value } });
        announce("Email connected");
        loadSettings();
      } catch (err) { flag(go, err.message); }
    });
    mailPanel.append(form);
    address.focus();
  }), mailPanel);

  // Devices and cloud execution
  const devices = settingsSection(root, "Devices");
  const deviceList = el("ul", "rows");
  for (const worker of data.devices.workers) {
    const row = el("li");
    const title = el("span", "row-title", worker.name + (worker.this ? " (this one)" : ""));
    title.append(el("small", "", `${worker.role === "cloud" ? "Cloud worker" : "Your PC"} · ${worker.online ? "Online" : "Offline, last seen " + when(worker.last_seen)}`));
    row.append(title);
    deviceList.append(row);
  }
  devices.append(deviceList);
  const cloud = settingsSection(root, "Cloud execution");
  cloud.append(el("p", "", data.devices.cloud.online ? "A cloud worker is connected. Tasks you allow can continue there when this PC disconnects."
    : data.devices.cloud.ever_connected ? "No cloud worker is connected right now. Tasks set to continue in the cloud wait until one is."
      : "Not set up. No cloud worker has ever connected, so every task runs on this PC."),
    el("p", "quiet", data.devices.cloud.note),
    el("p", "quiet", "You choose where each task runs on the task itself. Cloud work always needs your permission to copy that task's files."));

  // Active permissions
  const perms = settingsSection(root, "Active permissions");
  const permList = el("ul", "rows tall");
  for (const p of data.permissions.permissions) {
    const row = el("li");
    const title = el("span", "row-title", p.task);
    title.append(el("small", "", `${p.status === "paused" ? "Paused. " : ""}${p.lines.join(". ")}. Until ${when(p.expires_at)}.`));
    row.append(title,
      button("Open", "row-action", () => (p.helper_id ? openHelper(p.helper_id) : openConversation(p.task_id))),
      button("Revoke", "row-action minor", async () => { await api(`/api/grants/${p.id}/revoke`, { method: "POST", body: {} }); loadSettings(); }));
    permList.append(row);
  }
  if (permList.childElementCount) perms.append(permList);
  else perms.append(el("p", "quiet", "Nothing has standing permission. Feura asks before each action that needs approval."));

  // Helpers and schedules
  const helpersBox = settingsSection(root, "Helpers and schedules");
  const pauseAll = button(data.helpers.all_paused ? "Resume all Helpers" : "Pause all Helpers", "plain-button", async () => {
    await api("/api/helpers/pause-all", { method: "POST", body: { paused: !data.helpers.all_paused } });
    loadSettings();
  });
  if (data.helpers.all_paused) helpersBox.append(el("p", "", "All Helpers are paused. Nothing they do will start until you resume them."));
  const helperList = el("ul", "rows helpers");
  data.helpers.helpers.forEach((helper) => helperList.append(helperLine(helper)));
  if (helperList.childElementCount) helpersBox.append(helperList);
  else helpersBox.append(el("p", "quiet", "No Helpers yet. Add one from a task, or create one that watches a folder."));
  const scheduleList = el("ul", "rows tall");
  data.schedules.schedules.forEach((schedule) => scheduleList.append(scheduleRow(schedule, loadSettings)));
  if (scheduleList.childElementCount) helpersBox.append(scheduleList);
  const helperButtons = el("div", "buttons");
  helperButtons.append(button("New Helper that watches a folder", "plain-button", () => openProactive()), pauseAll);
  helpersBox.append(helperButtons);

  // Notifications
  const notes = settingsSection(root, "Notifications",
    "Feura lists what needs you, reminders and what Helpers reported here. Email and phone notifications are not set up in this build.");
  if (window.Notification) {
    const allowed = Notification.permission === "granted";
    const desk = button(allowed ? "Desktop notifications are on while Feura is open" : "Show desktop notifications while Feura is open", "plain-button", async () => {
      const answer = await Notification.requestPermission();
      flag(desk, answer === "granted" ? "On. They appear only while Feura is open in a browser tab." : "Your browser did not allow notifications for this page.");
    });
    desk.disabled = allowed;
    notes.append(desk);
  }
  const noteList = el("ul", "rows tall");
  for (const note of data.notes.notifications.slice(0, 12)) {
    const row = el("li");
    const title = el("span", "row-title", note.text);
    title.append(el("small", "", `${when(note.created_at)}${note.read_at ? "" : " · New"}`));
    row.append(title);
    if (note.conversation_id) row.append(button("Open", "row-action", () => openConversation(note.conversation_id)));
    noteList.append(row);
  }
  if (noteList.childElementCount) notes.append(noteList);
  else notes.append(el("p", "quiet", "Nothing so far."));
  if (data.notes.unread) api("/api/notifications/read", { method: "POST", body: {} }).catch(() => {});

  // Appearance
  const look = settingsSection(root, "Appearance");
  const size = choice([["standard", "Standard text"], ["large", "Larger text"]], data.prefs.appearance || "standard");
  size.addEventListener("change", async () => {
    document.documentElement.dataset.size = size.value;
    try { await api("/api/preferences", { method: "PUT", body: { appearance: size.value } }); } catch (err) { flag(size, err.message); }
  });
  const theme = choice([["auto", "Automatic (follows the time of day)"], ["day", "Day"], ["evening", "Evening (golden sun)"], ["night", "Night"]],
    window.feuraTheme.choice());
  const themeNow = el("p", "quiet");
  const describeTheme = () => {
    const names = { day: "the day theme", evening: "the evening theme, with the golden sun", night: "the night theme" };
    themeNow.textContent = theme.value === "auto"
      ? `Now showing ${names[window.feuraTheme.current()]}. Automatic uses this computer's clock: day from 6 AM, evening from 5 PM, night from 8 PM.`
      : `Always ${names[theme.value]}, whatever the time.`;
  };
  theme.addEventListener("change", async () => {
    window.feuraTheme.set(theme.value);                 // applied at once; saving follows
    describeTheme();
    announce(`Theme: ${theme.options[theme.selectedIndex].textContent}`);
    try { await api("/api/preferences", { method: "PUT", body: { theme: theme.value } }); } catch (err) { flag(theme, `Not saved: ${err.message}`); }
  });
  describeTheme();
  look.append(labelled("Theme", theme), themeNow, labelled("Text size", size));
}

async function applyPreferences() {
  try {
    const prefs = await api("/api/preferences");
    document.documentElement.dataset.size = prefs.appearance || "standard";
    // Reminders and the morning line are worked out in the user's own time zone.
    if (!prefs.timezone) api("/api/preferences", { method: "PUT", body: { timezone: zones().mine } }).catch(() => {});
    // The saved choice wins over what this browser remembered (it may have been changed elsewhere).
    if (prefs.theme && prefs.theme !== window.feuraTheme.choice()) window.feuraTheme.set(prefs.theme);
  } catch (_) { /* defaults */ }
}

// ---- Give to Feura ---------------------------------------------------------------------------------------------------

// Start a task from something that was shared: "Handle [Proposal review.eml]."
async function showGive(share, lead) {
  detach();
  state.convId = null;
  state.give = share;
  document.title = "Give to Feura · feura";
  $("homeTitle").textContent = "Give to Feura";
  placeComposer("home");
  showView("home");
  $("recent").hidden = true;
  $("ideas").hidden = true;
  field.replaceChildren(document.createTextNode(lead || "Handle "), composerChip({ path: share.id, name: share.title, type: "share" }),
    document.createTextNode("."));
  const range = document.createRange();
  range.selectNodeContents(field);
  range.collapse(false);
  state.savedRange = range;
  const info = $("giveInfo");
  info.replaceChildren();
  info.hidden = false;
  info.append(el("span", "", `Feura received: ${share.kind_label}. `));
  if (share.missing) info.append(el("strong", "", "Its content is no longer stored; share or upload it again. "));
  if (share.open_original) {
    const link = el("a", "plain-button", "Open original");
    link.href = share.open_original; link.target = "_blank"; link.rel = "noopener noreferrer";
    info.append(link, " ");
  }
  info.append(button("Cancel", "plain-button", async () => {
    await api(`/api/shares/${share.id}`, { method: "DELETE" });
    announce("Cancelled. The shared item was discarded.");
    goHome();
  }));
  info.append(el("small", "", "Sharing gives Feura this item to read. It does not let Feura send, publish, buy or contact anyone."));
  composerNote("Edit the sentence if you want something specific, then press Send.");
  field.focus({ preventScroll: true });
}

async function previewShare(id, anchor) {
  const dialog = $("preview");
  const body = $("previewBody");
  body.replaceChildren(el("p", "quiet", "Loading…"));
  if (!dialog.open) dialog.showModal();
  dialog.onclose = () => { if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true }); };
  let data;
  try { data = (await api(`/api/shares/${id}`)).share; }
  catch (err) { body.replaceChildren(el("p", "problem", `This item cannot be shown: ${err.message}.`)); return; }
  body.replaceChildren();
  body.append(el("p", "label", `${data.kind_label} · exactly what Feura received`), el("h2", "result-title", data.title));
  const mail = data.meta && data.meta.email;
  if (mail) {
    const sheet = el("dl", "preview-fields");
    for (const [name, value] of [["From", mail.from], ["To", mail.to], ["Date", mail.date], ["Subject", mail.subject]]) {
      if (value) sheet.append(el("dt", "", name), el("dd", "", value));
    }
    body.append(sheet);
    if (mail.attachments && mail.attachments.length) {
      body.append(el("p", "note warning", `Attachments named in the email were not shared: ${mail.attachments.map((a) => a.name).join(", ")}. Upload them if Feura should read them.`));
    }
  }
  if (data.missing) body.append(el("p", "note warning", "The content of this item is no longer stored on this computer. Share or upload it again."));
  else if (data.image) { const img = el("img", "shared-image"); img.src = `/api/shares/${id}/raw`; img.alt = data.title; body.append(img); }
  else body.append(el("pre", "shared-text", data.text));
  if (data.open_original) {
    const link = el("a", "plain-button", "Open original");
    link.href = data.open_original; link.target = "_blank"; link.rel = "noopener noreferrer";
    body.append(link);
  }
}

// ---- Inbox: what needs you, what has a date, what is about money, what can wait ---------------------------

async function openInbox() {
  if (state.view === "chat" || state.view === "home") detach();
  showView("inbox");
  const view = $("inboxBody");
  let data;
  try { data = await api("/api/inbox"); } catch (err) { view.replaceChildren(el("p", "problem", err.message)); return; }
  renderInbox(data);
}

function renderInbox(data) {
  const view = $("inboxBody");
  view.replaceChildren();
  window.clearTimeout(state.inboxTimer);
  const again = async (request) => { const next = await request; renderInbox(next.inbox || next); };
  view.append(el("p", "sentence inbox-line", data.line || "Nothing has been sorted yet."));
  const status = el("p", "quiet");
  const box = data.mailbox;
  status.textContent = (box ? `Reading ${box.address}, read only. ${box.connected ? "" : box.state + ". "}` : "No mailbox is connected. ")
    + (data.checked_at ? `Last checked ${clock(data.checked_at)}. ` : "")
    + (data.waiting ? `Sorting ${data.waiting} more… ` : "")
    + (data.unsorted ? `${data.unsorted} could not be sorted and are listed under Can wait. ` : "")
    + (data.problem ? `Problem: ${data.problem}.` : "");
  view.append(status);

  const tools = el("div", "buttons");
  if (box) tools.append(button("Check now", "plain-button", () => again(api("/api/inbox/check", { method: "POST", body: {} }))));
  const files = el("input"); files.type = "file"; files.multiple = true; files.accept = ".eml,message/rfc822"; files.hidden = true;
  files.addEventListener("change", async () => {
    let added = 0;
    for (const file of [...files.files]) {
      try { added += (await api(`/api/inbox/files?name=${encodeURIComponent(file.name)}`, { method: "POST", raw: file })).added ? 1 : 0; }
      catch (err) { flag(tools, `${file.name}: ${err.message}`); }
    }
    announce(`${added} email${added === 1 ? "" : "s"} added`);
    files.value = "";
    again(api("/api/inbox/check", { method: "POST", body: {} }));
  });
  tools.append(button("Add email files", "plain-button", () => files.click()), files);
  if (box && box.connected) {
    tools.append(button(data.enabled ? "Stop checking by itself" : "Check by itself and tell me each morning", "plain-button",
      () => again(api("/api/inbox/settings", { method: "POST", body: { enabled: !data.enabled } }))));
    if (data.enabled) {
      const time = el("input"); time.type = "time"; time.value = data.brief_time; time.setAttribute("aria-label", "Time of the morning line");
      time.addEventListener("change", () => api("/api/inbox/settings", { method: "POST", body: { brief_time: time.value } }).catch((err) => flag(time, err.message)));
      tools.append(labelled("Morning line at", time));
    }
    tools.append(button("Disconnect", "plain-button minor", async () => {
      if (!window.confirm("Disconnect this mailbox? Emails already sorted stay here.")) return;
      await api("/api/inbox/mailbox", { method: "DELETE" });
      openInbox();
    }));
  }
  view.append(tools);
  if (!box) view.append(mailboxForm(data.presets));

  for (const group of data.groups) {
    const head = el("h2", "section-title inbox-group", group.label);
    head.append(el("span", "count-badge", String(group.count)));
    view.append(head);
    if (!group.items.length) { view.append(el("p", "quiet", "Nothing.")); continue; }
    const list = el("ul", "rows tall");
    group.items.forEach((item) => list.append(inboxRow(item, again)));
    view.append(list);
  }
  view.append(el("p", "quiet", "Feura only reads your mail. It never marks, moves, deletes or sends anything here. A reply is always a draft you send yourself."));
  if (data.waiting && state.view === "inbox") {
    state.inboxTimer = window.setTimeout(async () => { if (state.view === "inbox") { try { renderInbox(await api("/api/inbox")); } catch (_) { /* next time */ } } }, 2000);
  }
}

function inboxRow(item, again) {
  const row = el("li");
  const title = el("span", "row-title", item.summary || item.subject);
  const facts = [item.sender.replace(/<.*>/, "").trim() || item.sender, item.subject, item.amount,
    item.due ? `due ${new Date(item.due + "T12:00:00").toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" })}` : "",
    item.status === "unsorted" ? "not sorted" : ""].filter(Boolean);
  title.append(el("small", "", facts.join(" · ")));
  row.append(title);
  const give = (lead) => async () => {
    const data = await api(`/api/inbox/items/${item.id}/share`, { method: "POST", body: {} });
    await showGive(data.share, lead);
  };
  if (item.category !== "wait") row.append(button(item.category === "money" ? "Draft the email" : "Draft a reply", "row-action", give("Draft a reply to ")));
  if (item.thread_size > 2) row.append(button("Sum up", "row-action", give("Sum up what was decided and what is still open in ")));
  if (item.due) {
    const link = el("a", "row-action", "Add to calendar");
    link.href = `/api/inbox/items/${item.id}/event.ics`;
    link.setAttribute("download", "");
    row.append(link);
    row.append(button("Remind me", "row-action", async () => {
      const day = new Date(item.due + "T09:00:00");
      day.setDate(day.getDate() - 1);
      const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
      const data = await api(`/api/inbox/items/${item.id}/remind`, { method: "POST", body: { date: iso, time: "09:00" } });
      flag(row.lastChild, `Reminder set: ${data.schedule.text}.`);
      announce(`Reminder set: ${data.schedule.text}`);
    }));
  }
  row.append(button("Done", "row-action minor", () => again(api(`/api/inbox/items/${item.id}`, { method: "PATCH", body: { status: "done" } }))));
  const more = el("details", "source");
  more.append(el("summary", "", "Why it is here"));
  if (item.quote) more.append(el("blockquote", "quote", item.quote));
  more.append(el("p", "quiet", { rule: "Sorted by a rule: mailing-list mail with nothing about money, dates or signing.", model: "Sorted by the model from the email's text.",
    you: "You put it here." }[item.sorted_by] || "Not sorted; shown here so it is not lost."));
  const move = choice([["", "Move to…"], ["today", "Needs you today"], ["deadline", "Deadlines"], ["money", "Money"], ["wait", "Can wait"]], "");
  move.setAttribute("aria-label", `Move “${item.summary || item.subject}” to another group`);
  move.addEventListener("change", () => { if (move.value) again(api(`/api/inbox/items/${item.id}`, { method: "PATCH", body: { category: move.value } })); });
  more.append(move);
  row.append(more);
  return row;
}

function mailboxForm(presets) {
  const form = el("form", "sheet");
  const kind = choice(Object.entries(presets).map(([key, preset]) => [key, preset.name]), "gmail");
  const note = el("p", "quiet");
  const address = textInput("", "you@example.com");
  const host = textInput(presets.gmail.host, "imap.example.com");
  const port = textInput(String(presets.gmail.port), "", "tiny");
  const user = textInput("", "same as the address if left empty");
  const password = el("input"); password.type = "password"; password.autocomplete = "off";
  const fill = () => { const p = presets[kind.value]; host.value = p.host; port.value = String(p.port); note.textContent = p.note; };
  kind.addEventListener("change", fill);
  fill();
  const go = button("Connect", "send");
  go.type = "submit";
  const buttons = el("div", "buttons");
  buttons.append(go);
  form.append(el("h3", "", "Connect a mailbox to read"),
    el("p", "quiet", "Feura signs in with an app password and only reads. The password stays in this computer's feura data folder and is never given to the model."),
    labelled("Mail service", kind), note, labelled("Email address", address), labelled("Mail server (IMAP)", host), labelled("Port", port),
    labelled("User name", user), labelled("App password", password), buttons);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/api/inbox/mailbox", { method: "POST", body: { address: address.value, host: host.value, port: Number(port.value) || 993,
        username: user.value, password: password.value } });
      announce("Mailbox connected");
      openInbox();
    } catch (err) { flag(go, err.message); }
  });
  return form;
}

// ---- ideas on the home screen ---------------------------------------------------------------------------------

const IDEAS = {
  start: [
    { id: "inbox", title: "Sort my inbox", small: "What needs you today, what has a date, what can wait.", open: "inbox" },
    { id: "notes", title: "Turn notes into a checklist", small: "Attach the notes. You get a list you can tick off.", text: "Turn these notes into a checklist: " },
    { id: "memory", title: "Bring over what another assistant knows", small: "Attach an export or paste your notes. Feura keeps what matters.",
      text: "Go through this and remember the lasting facts about me and how I like things done: " },
    { id: "thought", title: "Save a thought for later", small: "Say it once. Feura reminds you when you choose.", text: "Remind me tomorrow at 9:00 to " },
    { id: "write", title: "Write something and refine it", small: "A letter, an update, a plan. Compare each edit before you accept it.", text: "Write " },
  ],
  day: [
    { id: "plan", title: "Plan my day", small: "Your inbox, reminders and open checklists in one clear order.", text: "Plan my day from my inbox, reminders and open checklists." },
    { id: "file", title: "File a document", small: "Attach it. Feura keeps a summary and remembers its dates.",
      text: "File this document: save a short summary, and remind me a week before any deadline in it: " },
    { id: "thread", title: "Sum up a long thread", small: "What was decided and what is still open.", text: "Sum up what was decided and what is still open in " },
    { id: "follow", title: "Have a Helper follow up", small: "It checks what is still open and tells you.", text: "Create a Helper that checks which of my checklist items are still open and lists them." },
    { id: "prepare", title: "Get ready for a conversation", small: "Attach the emails or notes. You get the points to raise.", text: "Help me prepare for a conversation. From this, list what was agreed, what is open and what I should ask: " },
  ],
  decide: [
    { id: "compare", title: "Compare my options", small: "Say what matters to you. Feura puts them side by side.", text: "Compare these options in a table. What matters to me: " },
    { id: "price", title: "Watch a price", small: "Name the item and your limit. A Helper checks it on a schedule.", web: true,
      text: "Create a Helper that checks the price of (item) at (web page) and tells me when it is under (amount)." },
    { id: "quote", title: "Check a quote", small: "Attach the quote. Feura says what looks fair and what to ask.", text: "Check this quote. Tell me what looks fair, what looks high and what to ask: " },
    { id: "best", title: "Find the best one to buy", small: "Reviews and prices compared, with sources.", web: true,
      text: "Find the best (thing) for me. Compare three options in a table with prices and sources. I care about: " },
    { id: "decide", title: "Think a decision through", small: "The options, what each costs you, and what would change the answer.", text: "Help me decide: " },
  ],
};
const IDEA_GROUPS = [["you", "For you"], ["start", "Start here"], ["day", "Your day"], ["decide", "Research and decisions"]];

function useIdea(idea) {
  if (idea.open === "inbox") { openInbox(); return; }
  field.replaceChildren(document.createTextNode(idea.text));
  const range = document.createRange();
  range.selectNodeContents(field);
  range.collapse(false);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  state.savedRange = range.cloneRange();
  field.focus({ preventScroll: true });
  composer.scrollIntoView({ block: "center" });
  composerNote("Finish the sentence, attach what it needs, then press Send.");
  announce(`${idea.title}: the sentence is on the writing line`);
}

async function loadIdeas(group, fresh) {
  const box = $("ideas");
  const list = $("ideaList");
  let home = { for_you: [], hidden_ideas: [] };
  try { home = await api("/api/home"); } catch (_) { /* ideas still work without it */ }
  state.hiddenIdeas = new Set(home.hidden_ideas || []);
  if (group) state.ideaGroup = group;
  else if (fresh || !state.ideaGroup) {
    // Coming home: what needs you comes first; otherwise stay on the group you last looked at.
    state.ideaGroup = home.for_you.length ? "you" : (state.ideaGroup && state.ideaGroup !== "you" ? state.ideaGroup : "start");
  }
  box.hidden = false;
  const tabs = $("ideaTabs");
  tabs.replaceChildren();
  for (const [key, label] of IDEA_GROUPS) {
    const tab = el("button", "", label);
    tab.type = "button";
    tab.setAttribute("aria-pressed", String(key === state.ideaGroup));
    tab.addEventListener("click", () => loadIdeas(key));
    tabs.append(tab);
  }
  list.replaceChildren();
  if (state.ideaGroup === "you") {
    if (!home.for_you.length) list.append(el("p", "quiet", "Nothing needs you right now. Things that do will be listed here."));
    for (const item of home.for_you) {
      const row = el("li");
      const title = el("span", "row-title", item.text);
      if (item.small) title.append(el("small", "", item.small));
      row.append(title);
      const go = (label, handler) => { const open = actionButton(label); open.addEventListener("click", handler); row.append(open); };
      if (item.kind === "inbox") go("Open", openInbox);
      if (item.kind === "task" || item.kind === "checklist") go(item.kind === "task" ? "Open" : "Continue", () => openConversation(item.id));
      if (item.kind === "note") {
        if (item.conversation_id) go("Open", () => openConversation(item.conversation_id));
        row.append(button("Got it", "row-action minor", async () => { await api(`/api/notifications/${item.id}/read`, { method: "POST", body: {} }); loadIdeas("you"); }));
      }
      list.append(row);
    }
    return;
  }
  const pool = IDEAS[state.ideaGroup].filter((idea) => !state.hiddenIdeas.has(idea.id));
  const webOff = state.status && state.status.web && !state.status.web.enabled;
  for (const idea of pool.slice(0, 3)) {
    const row = el("li");
    const title = el("span", "row-title", idea.title);
    title.append(el("small", "", idea.small + (idea.web && webOff ? " Needs web access, which is off in your settings." : "")));
    const use = actionButton(idea.open ? "Open" : "Use");
    use.setAttribute("aria-label", `${idea.title}: put it on the writing line`);
    use.addEventListener("click", () => useIdea(idea));
    const hide = button("Hide", "row-action minor", async () => {
      state.hiddenIdeas.add(idea.id);
      await api("/api/preferences", { method: "PUT", body: { hidden_ideas: [...state.hiddenIdeas] } });
      announce(pool.length > 3 ? "Hidden. Another idea took its place." : "Hidden.");
      loadIdeas(state.ideaGroup);
    });
    hide.setAttribute("aria-label", `Hide the idea ${idea.title}`);
    row.append(title, use, hide);
    list.append(row);
  }
  const hiddenHere = IDEAS[state.ideaGroup].filter((idea) => state.hiddenIdeas.has(idea.id)).map((idea) => idea.id);
  if (!pool.length) list.append(el("p", "quiet", "You have hidden every idea here."));
  if (hiddenHere.length) {
    list.append(button("Show hidden ideas again", "plain-button minor", async () => {
      hiddenHere.forEach((id) => state.hiddenIdeas.delete(id));
      await api("/api/preferences", { method: "PUT", body: { hidden_ideas: [...state.hiddenIdeas] } });
      loadIdeas(state.ideaGroup);
    }));
  }
}

// ---- reminders reach you while Feura is open ---------------------------------------------------------------------

async function watchNotifications() {
  try {
    const data = await api("/api/notifications");
    const newest = data.notifications.length ? data.notifications[0].id : 0;
    if (state.lastNote !== undefined && window.Notification && Notification.permission === "granted") {
      data.notifications.filter((n) => n.id > state.lastNote && !n.read_at && ["reminder", "brief", "needs_you"].includes(n.kind))
        .reverse().forEach((n) => { try { new Notification("feura", { body: n.text, tag: `feura-${n.id}` }); } catch (_) { /* not available */ } });
    }
    if (state.lastNote !== undefined && newest > state.lastNote && state.view === "home") loadIdeas();
    state.lastNote = newest;
  } catch (_) { /* offline for a moment */ }
}
window.setInterval(watchNotifications, 30000);
watchNotifications();

// ---- wiring for the screens in this file ---------------------------------------------------------------------------------

$("autonomy").addEventListener("click", openSheet);
$("previewClose").addEventListener("click", () => $("preview").close());
$("historySearch").addEventListener("input", () => { window.clearTimeout(state.searchTimer); state.searchTimer = window.setTimeout(loadHistory, 200); });
document.querySelectorAll("#historyFilters button").forEach((node) => node.addEventListener("click", () => {
  document.querySelectorAll("#historyFilters button").forEach((other) => other.setAttribute("aria-pressed", String(other === node)));
  loadHistory();
}));
applyPreferences();
