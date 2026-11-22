// feura web UI. No framework, no innerHTML with dynamic text: everything the
// model or a tool produced is inserted as text nodes, so it cannot inject
// markup or trigger requests (an approval can only come from a real click).
"use strict";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

// Timings of the send-to-result sequence (milliseconds).
const FLIGHT_MS = 220;        // the sentence travelling to "Your request"
const LEAVE_MS = 140;         // composer chrome and home content fading out
const STATUS_DELAY_MS = 300;  // a reply faster than this never shows a loading line
const EASE_OUT = "cubic-bezier(.22, .61, .36, 1)";
const MAX_FLYING = 160;       // longer requests switch directly

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const state = { view: "home", convId: null, pending: false, session: 0, abort: null, status: null, usage: null,
                savedRange: null, pollTimer: null, turn: null, give: null, autonomy: null,
                task: null, artifacts: new Map(), searchTimer: null };

const field = $("field");
const composer = $("composer");
const sendButton = $("send");

// ---- small helpers ---------------------------------------------------------------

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
  if (!response.ok) throw new Error((data && data.error) || `the server answered HTTP ${response.status}`);
  return data;
}

// Screen-reader announcements. Focus is never moved to deliver them.
function announce(text, urgent) {
  const region = $(urgent ? "alert" : "live");
  region.textContent = "";
  window.setTimeout(() => { region.textContent = text; }, 30);
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  ghost: [["path", { class: "body", d: "M12 3.4c4.9 0 8.6 3.3 8.6 7.7 0 4.5-3.8 7.9-8.6 7.9-1 0-2-.15-2.9-.42l-3.3 2c-.75.45-1.66-.2-1.5-1.05l.62-3.5c-.95-1.4-1.52-3.1-1.52-4.93 0-4.4 3.7-7.7 8.6-7.7z" }],
          ["circle", { class: "eye", cx: "10.1", cy: "10.6", r: "1.25" }], ["circle", { class: "eye", cx: "14.3", cy: "10.2", r: "1.25" }]],
  file: [["path", { d: "M7 3.5h6.5L18 8v11.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" }], ["path", { d: "M13.5 3.5V8H18" }]],
  arrow: [["path", { d: "M7 17 17 7M9 7h8v8" }]],
  share: [["path", { d: "M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.2 1.2" }], ["path", { d: "M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.2-1.2" }]],
  list: [["path", { d: "M3.5 6.5l1.6 1.6L8 5M3.5 12.5l1.6 1.6L8 11M3.5 18.5l1.6 1.6L8 17M11.5 6.5h9M11.5 12.5h9M11.5 18.5h9" }]],
};

function icon(name, extra) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `icon ${name}${extra ? " " + extra : ""}`);
  for (const [tag, attrs] of ICONS[name]) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}

function actionButton(label, cls) {
  const button = el("button", cls || "row-action", label);
  button.type = "button";
  button.append(icon("arrow"));
  return button;
}

// ---- a request: words and attachment chips ------------------------------------------

// An attached file travels inside the sentence as [[file:PATH|NAME]]; an item
// given to Feura (an email, link, selected text or file) as [[share:ID|NAME]].
const MARKER = /\[\[(file|share):([^|\]\n]+)\|([^\]\n]+)\]\]/g;

function parseRequest(text) {
  const tokens = [];
  const pushText = (part) => {
    for (const piece of part.split(/(\s+)/)) {
      if (!piece) continue;
      tokens.push(/^\s+$/.test(piece) ? { kind: "space", text: piece } : { kind: "word", text: piece });
    }
  };
  let last = 0;
  let match;
  MARKER.lastIndex = 0;
  while ((match = MARKER.exec(text)) !== null) {
    pushText(text.slice(last, match.index));
    tokens.push({ kind: "chip", type: match[1], path: match[2], name: match[3] });
    last = match.index + match[0].length;
  }
  pushText(text.slice(last));
  return tokens;
}

function chipNode(path, name, type) {
  const chip = el("span", "chip");
  chip.dataset.path = path;
  chip.dataset.name = name;
  chip.dataset.type = type || "file";
  chip.append(icon(type === "share" ? "share" : "file"), el("span", "name", name));
  if (type === "share") {
    // A shared item can always be looked at: the chip opens exactly what was shared.
    chip.classList.add("opens");
    chip.tabIndex = 0;
    chip.setAttribute("role", "button");
    chip.setAttribute("aria-label", `Show what was shared: ${name}`);
    const open = (event) => {
      if (event.target.closest(".chip-remove")) return;
      event.preventDefault();
      previewShare(path, chip);
    };
    chip.addEventListener("click", open);
    chip.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") open(event); });
  }
  return chip;
}

// Render a request and return the elements that take part in the flight
// (each word and each chip), in reading order.
function renderRequest(target, text) {
  const moving = [];
  for (const token of parseRequest(text)) {
    if (token.kind === "space") { target.append(token.text); continue; }
    const node = token.kind === "chip" ? chipNode(token.path, token.name, token.type) : el("span", "w", token.text);
    target.append(node);
    moving.push(node);
  }
  return moving;
}

// ---- safe Markdown subset, with interactive checklists ---------------------------------

const TASK = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/;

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

function updateCount(list) {
  const boxes = [...list.querySelectorAll("input")];
  const done = boxes.filter((box) => box.checked).length;
  list.countLine.textContent = `${done} of ${boxes.length} complete`;
  return `${done} of ${boxes.length} complete`;
}

function taskItem(list, mark, text, index, messageId) {
  const item = el("li");
  const label = el("label", "check");
  const input = el("input", "sr-only");
  input.type = "checkbox";
  input.checked = mark !== " ";
  input.disabled = !messageId;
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
  inline(body, text);
  label.append(input, box, body);
  item.append(label);
  input.addEventListener("change", async () => {
    announce(updateCount(list));                       // the count changes at once; saving follows
    try {
      await api(`/api/messages/${messageId}/tasks`, { method: "PATCH", body: { index, checked: input.checked } });
    } catch (err) {
      input.checked = !input.checked;
      updateCount(list);
      list.countLine.textContent += `. That change was not saved: ${err.message}.`;
      announce(`That change was not saved: ${err.message}`, true);
    }
  });
  return item;
}

const ARTIFACT_LINE = /^\s*\[\[artifact:([a-z0-9_]+)(?:#(\d+))?\]\]\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function renderMarkdown(target, source, messageId) {
  target.replaceChildren();
  const lines = (source || "").split("\n");
  let i = 0, list = null, checklist = null, para = [], taskIndex = 0;
  const flush = () => {
    if (!para.length) return;
    const text = para.join("\n");
    // A draft is labelled as one: it is text Feura wrote, not something it sent.
    const p = /^\**draft\**:?$/i.test(text.trim()) ? el("p", "tag", "Draft") : el("p");
    if (!p.classList.contains("tag")) inline(p, text);
    target.append(p);
    para = [];
  };
  const closeChecklist = () => { if (checklist) { updateCount(checklist); checklist = null; } };
  while (i < lines.length) {
    const line = lines[i];
    if (line.trimStart().startsWith("```")) {
      flush(); list = null; closeChecklist();
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        if (TASK.test(lines[i])) taskIndex++;            // keep numbering in step with the server
        code.push(lines[i++]);
      }
      i++;
      const pre = el("pre"); pre.append(el("code", "", code.join("\n"))); target.append(pre);
      continue;
    }
    const saved = ARTIFACT_LINE.exec(line);
    if (saved) {                                         // a saved result: checklist or document
      flush(); list = null; closeChecklist();
      target.append(artifactSlot(saved[1], saved[2]));
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      flush(); list = null; closeChecklist();
      const wrap = el("div", "table-wrap");
      const table = el("table", "grid");
      const head = el("tr");
      tableCells(line).forEach((cell) => { const th = el("th"); inline(th, cell); head.append(th); });
      table.append(head);
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const row = el("tr");
        tableCells(lines[i]).forEach((cell) => { const td = el("td"); inline(td, cell); row.append(td); });
        table.append(row);
        i++;
      }
      wrap.append(table);
      target.append(wrap);
      continue;
    }
    const task = TASK.exec(line);
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (task) {
      flush(); list = null;
      if (!checklist) {
        checklist = el("ul", "checklist");
        checklist.countLine = el("p", "count");
        target.append(checklist, checklist.countLine);
      }
      checklist.append(taskItem(checklist, task[1], task[2], taskIndex++, messageId));
    } else if (heading) {
      flush(); list = null; closeChecklist();
      const h = el(heading[1].length === 1 ? "h2" : heading[1].length === 2 ? "h3" : "h4");
      inline(h, heading[2]);
      target.append(h);
    } else if (quote) {
      flush(); list = null; closeChecklist();
      const last = target.lastElementChild;
      const box = last && last.tagName === "BLOCKQUOTE" ? last : el("blockquote", "quote");
      if (box !== last) target.append(box);
      if (box.childNodes.length) box.append("\n");
      inline(box, quote[1]);
    } else if (bullet) {
      flush(); closeChecklist();
      const ordered = /^\s*\d/.test(line);
      if (!list || list.tagName !== (ordered ? "OL" : "UL")) { list = el(ordered ? "ol" : "ul"); target.append(list); }
      const li = el("li"); inline(li, bullet[1]); list.append(li);
    } else if (!line.trim()) { flush(); list = null; }
    else { list = null; closeChecklist(); para.push(line); }
    i++;
  }
  flush();
  closeChecklist();
}

// ---- composer ---------------------------------------------------------------------

function setEditable(on) {
  field.setAttribute("contenteditable", on ? "plaintext-only" : "false");
  if (on && field.contentEditable !== "plaintext-only") field.setAttribute("contenteditable", "true");
  field.tabIndex = on ? 0 : -1;
}

function composerNote(text, problem) {
  const note = $("composerNote");
  note.textContent = text || "";
  note.classList.toggle("problem", Boolean(problem));
}

// The typed sentence as text (chips become markers) plus the on-screen box of
// every word and chip, which is where the flight starts.
function readField() {
  field.normalize();
  let text = "";
  const rects = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const value = child.nodeValue.replace(/ /g, " ");
        const words = /\S+/g;
        let match;
        while ((match = words.exec(value)) !== null) {
          const range = document.createRange();
          range.setStart(child, match.index);
          range.setEnd(child, match.index + match[0].length);
          rects.push(range.getBoundingClientRect());
        }
        text += value;
      } else if (child.classList && child.classList.contains("chip")) {
        rects.push(child.getBoundingClientRect());
        text += `[[${child.dataset.type || "file"}:${child.dataset.path}|${child.dataset.name}]]`;
      } else if (child.nodeName === "BR") {
        text += "\n";
      } else {
        if (text && !text.endsWith("\n")) text += "\n";
        walk(child);
      }
    }
  };
  walk(field);
  return { text: text.trim(), rects };
}

function caretRange() {
  const selection = window.getSelection();
  let range = selection.rangeCount ? selection.getRangeAt(0) : null;
  if (!range || !field.contains(range.commonAncestorContainer)) range = state.savedRange;
  if (!range || !field.contains(range.commonAncestorContainer)) {
    range = document.createRange();
    range.selectNodeContents(field);
    range.collapse(false);
  }
  return range;
}

function insertAtCaret(nodes) {
  const range = caretRange();
  range.deleteContents();
  let lastNode = null;
  for (const node of nodes) { range.insertNode(node); range.setStartAfter(node); range.collapse(true); lastNode = node; }
  const selection = window.getSelection();
  const after = document.createRange();
  after.setStartAfter(lastNode);
  after.collapse(true);
  selection.removeAllRanges();
  selection.addRange(after);
  state.savedRange = after.cloneRange();
}

// A chip on the writing line: part of the sentence, and removable.
function composerChip(attachment) {
  const chip = chipNode(attachment.path, attachment.name, attachment.type);
  chip.setAttribute("contenteditable", "false");
  // Removable by keyboard (Backspace, like any character) and by this button.
  const remove = el("button", "chip-remove", "×");
  remove.type = "button";
  remove.setAttribute("aria-label", `Remove ${attachment.name}`);
  remove.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    removeChip(chip);
  });
  chip.append(remove);
  return chip;
}

function insertChip(attachment) {
  const range = caretRange();
  const before = document.createRange();
  before.selectNodeContents(field);
  before.setEnd(range.startContainer, range.startOffset);
  const chip = composerChip(attachment);
  const nodes = [chip, document.createTextNode(" ")];
  if (/\S$/.test(before.toString())) nodes.unshift(document.createTextNode(" "));
  field.focus({ preventScroll: true });
  insertAtCaret(nodes);
}

function removeChip(chip) {
  const name = chip.dataset.name;
  if (chip.dataset.type === "share" && (!state.give || state.give.id !== chip.dataset.path)) {
    api(`/api/shares/${chip.dataset.path}`, { method: "DELETE" }).catch(() => {});   // nothing was sent: forget it
  }
  chip.remove();
  if (!field.textContent.trim() && !field.querySelector(".chip")) field.replaceChildren();
  field.focus({ preventScroll: true });
  composerNote(`${name} removed.`);
  announce(`${name} removed`);
}

const SHARE_NOTES = {
  link: "Link added", email_link: "Link to an email added", text: "Selected text added", email: "Full email added",
  email_excerpt: "Selected text from an email added", image: "Image added", file: "File added",
};

// Keep something the user gave (a link, pasted text, an email file) as a shared item.
async function captureShare(request, label) {
  composerNote(`Adding ${label}…`);
  try {
    const data = await api(request.path, request.options);
    insertChip({ path: data.share.id, name: data.share.title, type: "share" });
    const note = SHARE_NOTES[data.share.kind] || "Added";
    composerNote(`${note}. Select it to see exactly what Feura received.`);
    announce(note);
    return data.share;
  } catch (err) {
    composerNote(`${label} was not added: ${err.message}.`, true);
    announce(`${label} was not added: ${err.message}`, true);
    return null;
  }
}

async function attachFiles(files) {
  for (const file of files) {
    if (/\.eml$/i.test(file.name) || /^image\//.test(file.type)) {
      await captureShare({ path: `/api/shares/file?name=${encodeURIComponent(file.name)}`, options: { method: "POST", raw: file } }, file.name);
      continue;
    }
    composerNote(`Attaching ${file.name}…`);
    try {
      const attachment = await api(`/api/attachments?name=${encodeURIComponent(file.name)}`, { method: "POST", raw: file });
      insertChip(attachment);
      composerNote("");
      announce(`${attachment.name} attached`);
    } catch (err) {
      composerNote(`${file.name} was not attached: ${err.message}.`, true);
      announce(`${file.name} was not attached: ${err.message}`, true);
    }
  }
}

function placeComposer(where) {
  $(where === "home" ? "homeSlot" : "chatSlot").append(composer);
  field.dataset.placeholder = where === "home" ? "Ask a question or describe a task…" : "Ask Feura to change or add something…";
  field.setAttribute("aria-label", where === "home" ? "Your request" : "Follow-up request");
  field.setAttribute("aria-placeholder", field.dataset.placeholder);
}

// ---- the flight ---------------------------------------------------------------------

function fadeCopy(node, rect, scrolled) {
  if (!rect.width || !rect.height) return;
  node.removeAttribute("id");
  node.querySelectorAll("[id]").forEach((child) => child.removeAttribute("id"));
  node.classList.add("ghost-out");
  node.classList.remove("appear");
  Object.assign(node.style, { left: `${rect.left}px`, top: `${rect.top - scrolled}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  $("flight").append(node);
  const done = () => node.remove();
  node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: "ease-out", fill: "forwards" }).finished.then(done, done);
}

// Move each word and chip from where it sat in the composer to where it now
// sits under "Your request". Words are moved one by one, so a sentence that
// wraps differently at its destination still lands exactly, and nothing scales.
function fly(firstRects, moving, scrolled) {
  if (reduced() || !firstRects || firstRects.length !== moving.length || moving.length > MAX_FLYING) return Promise.resolve();
  const layer = $("flight");
  const holders = [];
  const finished = moving.map((target, index) => {
    const from = firstRects[index];
    const to = target.getBoundingClientRect();
    const startLeft = from.left;
    const startTop = from.top - scrolled;
    const holder = el("span", "fly sentence");
    const copy = target.cloneNode(true);
    holder.append(copy);
    layer.append(holder);
    holder.style.left = `${startLeft}px`;
    holder.style.top = `${startTop}px`;
    const placed = copy.getBoundingClientRect();           // line boxes differ: align the glyphs, not the holder
    holder.style.left = `${startLeft + (startLeft - placed.left)}px`;
    holder.style.top = `${startTop + (startTop - placed.top)}px`;
    target.classList.add("in-flight");
    holders.push(holder);
    return holder.animate(
      [{ transform: "translate(0, 0)" }, { transform: `translate(${to.left - startLeft}px, ${to.top - startTop}px)` }],
      { duration: FLIGHT_MS, easing: EASE_OUT, fill: "forwards" }).finished;
  });
  const land = () => {
    moving.forEach((target) => target.classList.remove("in-flight"));
    holders.forEach((holder) => holder.remove());
  };
  return Promise.all(finished).then(land, land);
}

// ---- turns --------------------------------------------------------------------------

const STATE_WORDS = {
  ok: "done", running: "running", waiting: "waiting for you", error: "failed", timeout: "timed out",
  blocked: "blocked by policy", denied: "you said no", invalid: "invalid call", cancelled: "stopped",
  failed: "failed", interrupted: "interrupted", stopped: "stopped", pending: "pending", not_run: "not run",
  unknown: "outcome unknown",
};
const DECISIONS = {
  auto_allowed: "ran without asking (allowed by policy)", approved: "you approved this",
  approved_by_grant: "allowed by your earlier choice for this chat", denied: "you said no",
  blocked: "blocked by policy", invalid: "rejected before running",
  allowed_by_permission: "covered by the permission you gave this task", confirmed_earlier: "already done; not repeated",
  confirmed_by_user: "you confirmed it went through", held: "not repeated: the outcome could not be confirmed",
  not_repeated: "not repeated after an interruption",
};
const RUN_WORDS = {
  failed: "This request failed", cancelled: "You stopped this request", interrupted: "This request was interrupted",
  limit_reached: "This request stopped at a limit", stopped: "This request was stopped", refused: "The model declined this request",
  paused: "Paused",
};
const JOB_WORDS = {
  queued: "Queued…", running: "Working…", waiting_input: "Waiting for your answer", waiting_approval: "Waiting for your approval",
  waiting_device: "Waiting for your PC", paused: "Paused",
};
const SETTLED = new Set(["completed", "failed", "cancelled", "paused"]);
const BAD_STATES = new Set(["error", "timeout", "blocked", "denied", "invalid", "failed", "interrupted", "cancelled", "stopped", "unknown"]);

function addTurn(text, fresh) {
  const root = el("article", "turn");
  const label = el("p", "label", "Your request");
  const request = el("p", "request sentence");
  const moving = renderRequest(request, text);
  const reply = el("div", "reply");
  const speaker = el("p", "speaker");
  speaker.append(icon("ghost"), "Feura");
  speaker.hidden = true;
  const blocks = el("div", "blocks");
  const results = el("div", "results");
  const status = el("p", "status");
  const statusText = el("span", "text");
  const pause = el("button", "pause", "Pause");
  pause.type = "button";
  const stop = el("button", "stop", "Stop");
  stop.type = "button";
  status.append(icon("ghost"), statusText, pause, stop);
  status.hidden = true;
  const steps = el("details", "steps");
  const stepsSummary = el("summary");
  const plan = el("ul", "plan");
  steps.append(stepsSummary, plan);
  steps.hidden = true;
  const outcome = el("div", "outcome");
  outcome.hidden = true;
  reply.append(speaker, blocks, results, status, steps, outcome);
  root.append(label, request, reply);
  if (fresh && !reduced()) label.classList.add("appear");
  const key = fresh ? (window.crypto.randomUUID ? window.crypto.randomUUID() : `k${Date.now()}${Math.random()}`) : null;
  const turn = { root, request, moving, speaker, blocks, results, status, statusText, steps, stepsSummary, plan, outcome, text,
                 unsent: Boolean(fresh), pending: false, shown: false, wanted: "", timer: null, rows: new Map(), jobId: null,
                 jobState: "", key, send: null, replayUntil: 0, pendingIds: new Set(), pause, stop };
  const control = (button, what) => button.addEventListener("click", async () => {
    if (!turn.jobId) return;
    button.disabled = true;
    try { await api(`/api/jobs/${turn.jobId}/${what}`, { method: "POST", body: {} }); }
    catch (err) { announce(`Could not ${what}: ${err.message}`, true); }
    button.disabled = false;
  });
  control(stop, "stop");
  control(pause, "pause");
  $("turns").append(root);
  return turn;
}

function showStatus(turn) {
  if (!turn.pending || turn.shown) return;
  turn.shown = true;
  turn.statusText.textContent = turn.wanted;
  turn.status.hidden = false;
  if (!reduced()) {
    turn.status.classList.add("appear");
    turn.status.querySelector(".ghost").classList.add("blink");   // one blink as it starts working
  }
  announce(turn.wanted);
  turn.status.scrollIntoView({ block: "nearest" });
}

function setStatus(turn, text) {
  if (!turn.pending || text === turn.wanted) return;
  turn.wanted = text;
  if (turn.shown) { turn.statusText.textContent = text; announce(text); }
}

function hideStatus(turn) {
  window.clearTimeout(turn.timer);
  turn.status.hidden = true;
  turn.shown = false;
  turn.wanted = "";
}

function thinkingBlock(text) {
  const details = el("details", "thinking");
  details.append(el("summary", "", "Model reasoning"), el("div", "", text));
  return details;
}

function addBlock(turn, message, live) {
  const block = el("div", "block");
  if (message.thinking) block.append(thinkingBlock(message.thinking));
  const body = el("div");
  renderMarkdown(body, message.text, message.id);
  block.append(body);
  if (live && !reduced()) block.classList.add("appear");
  turn.speaker.hidden = false;
  turn.blocks.append(block);
  if (live) {
    const heading = body.querySelector("h2, h3");
    const summary = heading ? heading.textContent : (message.text || "").trim().slice(0, 90);
    announce(`Feura replied: ${summary}`);
    block.scrollIntoView({ block: "nearest" });
  }
  return block;
}

function addNote(turn, text, warning) {
  turn.blocks.append(el("p", warning ? "note warning" : "note", text));
}

function fileLabel(path) {
  const name = String(path || "").split(/[\\/]/).pop() || "the file";
  if (!/^attachments[\\/]/.test(String(path))) return name;
  const bare = name.replace(/\.txt$/i, "").replace(/\.(pdf|docx|md|markdown|csv|json|log)$/i, "") || name;
  return /^[A-Z][a-z]/.test(bare) ? bare[0].toLowerCase() + bare.slice(1) : bare;   // "Meeting notes.txt" -> "meeting notes"
}

// Status text comes from what the agent is actually doing.
function describe(tool, args) {
  const a = args || {};
  const short = (value, max) => (String(value).length > max ? `${String(value).slice(0, max)}…` : String(value));
  switch (tool) {
    case "read_file": return `Reading ${fileLabel(a.path)}…`;
    case "write_file": return `Writing ${fileLabel(a.path)}…`;
    case "edit_file": return `Editing ${fileLabel(a.path)}…`;
    case "delete_path": return `Deleting ${fileLabel(a.path)}…`;
    case "move_path": return `Moving ${fileLabel(a.source)}…`;
    case "list_dir": case "find_files": case "search_text": return "Looking through the workspace…";
    case "run_command": return `Running ${short(a.command || "a command", 44)}…`;
    case "web_search": return `Searching the web for “${short(a.query || "", 44)}”…`;
    case "web_fetch": { try { return `Reading ${new URL(a.url).hostname}…`; } catch (_) { return "Reading a web page…"; } }
    case "search_knowledge": return "Searching your documents…";
    case "remember": return "Saving a note…";
    case "update_tasks": return "Planning the steps…";
    default: return `Using ${tool}…`;
  }
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["command", "path", "url", "query", "pattern", "source", "note"]) {
    if (typeof args[key] === "string") return args[key];
  }
  if (Array.isArray(args.tasks)) return `${args.tasks.length} tasks`;
  return JSON.stringify(args);
}

function refreshSteps(turn) {
  const total = turn.rows.size;
  turn.steps.hidden = total === 0 && !turn.plan.childElementCount;
  const bad = [...turn.rows.values()].filter((row) => BAD_STATES.has(row.dataset.state)).length;
  let text = `${total} step${total === 1 ? "" : "s"}`;
  if (bad) text += `, ${bad} did not succeed`;
  turn.stepsSummary.textContent = text;
}

function updateStep(row, info) {
  const stateName = info.status || row.dataset.state || "pending";
  row.dataset.state = stateName;
  if (BAD_STATES.has(stateName)) row.dataset.bad = "true"; else delete row.dataset.bad;
  let word = STATE_WORDS[stateName] || stateName;
  if (info.duration_ms) word += ` in ${info.duration_ms < 1000 ? info.duration_ms + " ms" : (info.duration_ms / 1000).toFixed(1) + " s"}`;
  row.querySelector(".state").textContent = word;
  Object.assign(row, { _summary: info.summary ?? row._summary, _output: info.output ?? row._output,
                       _decision: info.decision ?? row._decision, _reason: info.reason ?? row._reason });
  const body = row.querySelector("dl");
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

function addStep(turn, info) {
  const row = el("details", "step");
  const summary = el("summary");
  summary.append(el("span", "tool", info.tool), el("span", "what", summarizeArgs(info.args)), el("span", "state"));
  row.append(summary, el("dl"));
  row._args = info.args;
  turn.steps.append(row);
  turn.rows.set(info.call_id, row);
  updateStep(row, info);
  refreshSteps(turn);
  return row;
}

function renderPlan(turn, items) {
  turn.plan.replaceChildren();
  (items || []).forEach((item) => { const li = el("li", "", item.text); li.dataset.status = item.status; turn.plan.append(li); });
  refreshSteps(turn);
}

// What a request ended with, when that needs saying: a failure with Retry, a
// pause with Resume, or file changes that can be undone.
function setOutcome(turn, run, canRetry) {
  const box = turn.outcome;
  box.replaceChildren();
  const problem = run.status !== "completed";
  const changed = typeof run.files_changed === "number" ? run.files_changed : (run.files_changed || []).length;
  box.hidden = !problem && !changed;
  if (box.hidden) return;
  box.className = problem ? "outcome problem" : "outcome";
  let text = "";
  if (problem) {
    const reason = run.reason && run.status !== "cancelled" ? `: ${run.reason}` : "";
    text = run.message || `${RUN_WORDS[run.status] || run.status}${reason}.`;
  }
  if (changed) text += ` ${changed} file change${changed === 1 ? "" : "s"} can be undone.`;
  const message = el("span", "message", text.trim());
  box.append(message);
  if (problem && canRetry && run.status === "paused" && turn.jobId) {
    const resume = el("button", "retry", "Resume");
    resume.type = "button";
    resume.addEventListener("click", () => resumeTurn(turn));
    box.append(resume);
  } else if (problem && canRetry && ["failed", "interrupted", "cancelled", "stopped", "unsent"].includes(run.status)) {
    const retry = el("button", "retry", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => retryTurn(turn));
    box.append(retry);
  }
  if (changed && run.id) {
    const undo = el("button", "plain-button", "Undo file changes");
    undo.type = "button";
    undo.addEventListener("click", async () => {
      undo.disabled = true;
      try {
        const data = await api(`/api/runs/${run.id}/revert`, { method: "POST", body: {} });
        const bad = data.results.filter((r) => !r.ok);
        message.textContent = bad.length
          ? `Undo finished with ${bad.length} problem(s): ${bad.map((r) => r.path + " - " + r.detail).join("; ")}`
          : `Undid ${data.results.length} change(s).`;
        undo.remove();
      } catch (err) { message.textContent = `Undo failed: ${err.message}`; undo.disabled = false; }
    });
    box.append(undo);
  }
}

// ---- sending -------------------------------------------------------------------------

function beginPending() {
  state.pending = true;
  sendButton.classList.add("pressed");      // subtle pressed state
  sendButton.disabled = true;
  setEditable(false);                        // no caret while the request is out
}

function endPending() {
  state.pending = false;
  sendButton.classList.remove("pressed");
  sendButton.disabled = false;
  setEditable(true);
  $("chatSlot").style.minHeight = "";
  if (state.view !== "chat") return;
  placeComposer("chat");
  const wasHidden = composer.hidden;
  composer.hidden = false;
  if (wasHidden && !reduced()) {
    composer.classList.add("appear");
    composer.addEventListener("animationend", () => composer.classList.remove("appear"), { once: true });
  }
  const active = document.activeElement;
  if (!active || active === document.body || composer.contains(active)) field.focus({ preventScroll: true });
}

// Enter and the Send button both arrive here through the form's submit event.
// Enter and the Send button both arrive here through the form's submit event.
function submit() {
  if (state.pending) return;                 // one request at a time
  const read = readField();
  if (!read.text) return;
  beginPending();
  composerNote("");
  field.replaceChildren();                   // the sentence lifts off the writing line
  const fromHome = state.view === "home";
  const leaving = (fromHome ? [$("homeTitle"), composer, $("recent"), $("giveInfo")] : [composer])
    .filter((node) => node && !node.hidden)
    .map((node) => ({ rect: node.getBoundingClientRect(), copy: reduced() ? null : node.cloneNode(true) }));
  const scrollBefore = window.scrollY;
  const give = state.give;
  const scope = state.autonomy;              // set only by "Allow and start" in the permission sheet
  state.give = null;
  state.autonomy = null;
  closeSheet();

  if (fromHome) { $("turns").replaceChildren(); $("taskMeta").replaceChildren(); state.convId = null; showView("chat"); }
  // Hold the writing line's space while it is away, so the page never jumps under the sentence in flight.
  else $("chatSlot").style.minHeight = `${composer.offsetHeight + parseFloat(window.getComputedStyle(composer).marginTop)}px`;
  composer.hidden = true;
  const turn = addTurn(read.text, true);
  if (give && read.text.includes(`[[share:${give.id}|`)) {
    // One shared item, one task: the server returns the same task if this is sent twice.
    turn.send = async () => {
      const data = await api(`/api/shares/${give.id}/send`, { method: "POST", body: { text: read.text } });
      state.convId = data.conversation_id;
      return data;
    };
  } else if (scope) {
    turn.send = async () => {
      if (!state.convId) state.convId = (await api("/api/conversations", { method: "POST", body: {} })).id;
      return api(`/api/conversations/${state.convId}/permission`,
        { method: "POST", body: { text: read.text, scope, confirm: "allow_and_start" } });
    };
  }
  turn.root.scrollIntoView({ block: "nearest" });
  const scrolled = window.scrollY - scrollBefore;

  leaving.forEach((item) => { if (item.copy) fadeCopy(item.copy, item.rect, scrolled); });
  fly(read.rects, turn.moving, scrolled);     // not awaited: a fast reply is never held back
  dispatch(turn);
}

async function dispatch(turn, resume) {
  const session = state.session;
  state.turn = turn;
  turn.pending = true;
  turn.outcome.hidden = true;
  turn.wanted = "Thinking…";
  turn.timer = window.setTimeout(() => showStatus(turn), STATUS_DELAY_MS);
  if (!resume) announce("Request sent");
  try {
    let data;
    if (resume) {
      await api(`/api/jobs/${turn.jobId}/resume`, { method: "POST", body: {} });
      data = { job_id: turn.jobId, after: turn.lastSeq || 0 };
    } else if (turn.unsent && turn.send) {
      data = await turn.send();
    } else if (turn.unsent && !state.convId) {
      data = await api("/api/tasks", { method: "POST", body: { text: turn.text, idempotency_key: turn.key } });
      state.convId = data.conversation_id;
    } else if (turn.unsent) {
      data = await api(`/api/conversations/${state.convId}/messages`, { method: "POST", body: { text: turn.text, idempotency_key: turn.key } });
    } else {
      data = await api(`/api/conversations/${state.convId}/retry`, { method: "POST", body: {} });
    }
    turn.unsent = false;
    await followJob(data.job_id, turn, data.after || 0);
  } catch (err) {
    if (session === state.session && err.name !== "AbortError") {
      // The request and its attachment stay on screen exactly as sent.
      const message = turn.unsent ? `Your request was not sent: ${err.message}.` : `The connection was lost: ${err.message}.`;
      setOutcome(turn, { status: "unsent", message }, true);
      announce(message, true);
    }
  } finally {
    turn.pending = false;
    hideStatus(turn);
    if (session === state.session) { endPending(); refreshTask(); }
  }
}

function retryTurn(turn) {
  if (state.pending) return;
  beginPending();
  composer.hidden = true;
  dispatch(turn);
}

function resumeTurn(turn) {
  if (state.pending) return;
  beginPending();
  composer.hidden = true;
  dispatch(turn, true);
}

// Follow a job wherever it is being worked on: this PC or a cloud worker.
async function followJob(jobId, turn, after) {
  turn.jobId = jobId;
  state.abort = new AbortController();
  const response = await fetch(`/api/jobs/${jobId}/events?after=${after}`,
    { headers: { "X-Feura-Request": "1" }, credentials: "same-origin", signal: state.abort.signal });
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
      if (frame.startsWith("data: ")) handleEvent(turn, JSON.parse(frame.slice(6)));
    }
  }
}

function handleEvent(turn, event) {
  if (typeof event.seq === "number" && event.type !== "ping") turn.lastSeq = event.seq;
  const live = !(turn.replayUntil && event.seq <= turn.replayUntil);     // false while rebuilding a reopened task
  switch (event.type) {
    case "title": document.title = `${event.title} · feura`; break;
    case "step_started": if (!turn.wanted) setStatus(turn, "Thinking…"); break;
    case "thinking_delta": setStatus(turn, "Thinking…"); break;
    case "assistant_delta": setStatus(turn, "Writing…"); break;     // the reply is shown whole when it is complete
    case "phase": setStatus(turn, event.phase === "writing" ? "Writing…" : "Thinking…"); break;
    case "assistant_message":
      if (event.text || event.thinking) addBlock(turn, { id: event.message_id, text: event.text, thinking: event.thinking }, live);
      break;
    case "tool_call":
      addStep(turn, { call_id: event.call_id, tool: event.tool, args: event.args, reason: event.reason,
        status: event.action === "ask" ? "waiting" : event.action === "deny" ? "blocked" : "running" });
      if (event.action === "allow") setStatus(turn, describe(event.tool, event.args));
      break;
    case "approval_required": {
      if (!live && !turn.pendingIds.has(event.decision_id)) break;          // answered before this page was opened
      const card = decisionCard(event);
      if (live && !reduced()) card.classList.add("appear");
      turn.blocks.append(card);
      const words = event.kind === "question" ? "Waiting for your answer" : "Waiting for your approval";
      setStatus(turn, words);
      showStatus(turn);
      if (live) {
        announce(event.kind === "question" ? `Feura asks: ${event.reason}` : `Approval needed: Feura wants to ${event.reason}`, true);
        card.scrollIntoView({ block: "nearest" });
      }
      break;
    }
    case "approval_resolved": {
      const card = turn.blocks.querySelector(`.hold[data-approval-id="${CSS.escape(event.approval_id)}"]`);
      if (card) card.remove();
      setStatus(turn, "Working…");
      break;
    }
    case "tool_started": {
      const row = turn.rows.get(event.call_id);
      if (row) { updateStep(row, { status: "running" }); setStatus(turn, describe(event.tool, row._args)); }
      break;
    }
    case "tool_result": {
      const row = turn.rows.get(event.call_id);
      if (row) updateStep(row, event); else addStep(turn, { ...event, args: {} });
      refreshSteps(turn);
      if (event.data && event.data.receipt) addReceipt(turn, event.tool, event.data.receipt, event.status);
      break;
    }
    case "artifact": refreshArtifact(event.artifact_id, turn, live); break;
    case "helper": refreshTask(); break;
    case "tasks": renderPlan(turn, event.items); break;
    case "notice": addNote(turn, event.message, event.level === "warning"); break;
    case "compaction": addNote(turn, `Context management: ${event.stage} (about ${event.before} to ${event.after} tokens).`); break;
    case "usage": state.usage = event; showUsage(); break;
    case "waiting_device":
      setStatus(turn, event.text);
      showStatus(turn);
      waitingForDevice(turn, event);
      break;
    case "job_state": {
      turn.jobState = event.state;
      turn.pause.hidden = !["running", "queued"].includes(event.state);
      if (SETTLED.has(event.state)) {
        // Also reached when the job ended somewhere else (another worker, or Stop while nothing was running here).
        if (!turn.settledByRun) settle(turn, { status: event.state, reason: event.reason }, live);
      } else if (event.state !== "running" || !turn.wanted) {
        setStatus(turn, event.state === "waiting_device" && event.reason ? event.reason : JOB_WORDS[event.state] || "Working…");
      }
      break;
    }
    case "run_started": turn.settledByRun = false; break;
    case "run_finished": {
      if (["interrupted", "handed_over", "waiting_device"].includes(event.status)) {
        // This attempt ended but the job did not: another worker continues it from the last saved step.
        if (event.status === "interrupted") setStatus(turn, "Waiting for a worker to continue…");
        break;
      }
      turn.settledByRun = true;
      settle(turn, { id: event.run_id, status: event.status, reason: event.reason, files_changed: event.files_changed }, live);
      break;
    }
    default: break;
  }
}

function settle(turn, run, live) {
  turn.pending = false;
  hideStatus(turn);
  turn.blocks.querySelectorAll(".hold, .waiting-device").forEach((card) => card.remove());
  setOutcome(turn, run, true);
  if (live && run.status !== "completed") announce(`${RUN_WORDS[run.status] || run.status}${run.reason ? ": " + run.reason : ""}`, true);
}

// ---- views ---------------------------------------------------------------------------

const VIEWS = { home: "viewHome", chat: "viewChat", history: "viewHistory", settings: "viewSettings",
                documents: "viewDocuments", memory: "viewMemory", activity: "viewActivity", helper: "viewHelper",
                proactive: "viewProactive", inbox: "viewInbox" };

function showView(view) {
  state.view = view;
  for (const [name, id] of Object.entries(VIEWS)) $(id).hidden = name !== view;
  if (view === "history") loadHistory();
  if (view === "settings") { loadStatus(); loadSettings(); }
  if (view === "documents") loadDocuments();
  if (view === "memory") loadMemory();
  if (view === "activity") loadActivity();
  if (view !== "chat" && view !== "home") window.scrollTo(0, 0);
}

// Leave whatever was on screen; a request still running continues on the server.
function detach() {
  state.session += 1;
  if (state.abort) state.abort.abort();
  state.abort = null;
  state.pending = false;
  sendButton.classList.remove("pressed");
  sendButton.disabled = false;
  setEditable(true);
  composer.hidden = false;
  $("flight").replaceChildren();
  closeSheet();
  $("taskMeta").replaceChildren();
}

async function goHome() {
  detach();
  state.convId = null;
  state.give = null;
  document.title = "feura";
  $("homeTitle").textContent = "Talk to Feura";
  $("giveInfo").hidden = true;
  field.replaceChildren();
  placeComposer("home");
  showView("home");
  field.focus({ preventScroll: true });
  try {
    const data = await api("/api/conversations");
    const list = $("recentList");
    list.replaceChildren();
    const recent = data.conversations.filter((c) => c.title !== "New chat").slice(0, 3);
    const words = { queued: "View progress", running: "View progress", waiting_input: "Answer", waiting_approval: "Review",
                    waiting_device: "View", paused: "Resume" };
    for (const conv of recent) {
      const li = el("li");
      li.append(icon(/list|checklist|to-?do/i.test(conv.title) ? "list" : "file"), el("span", "row-title", conv.title));
      const open = actionButton(words[conv.state] || "Open");
      open.setAttribute("aria-label", `Open ${conv.title}`);
      open.addEventListener("click", () => openConversation(conv.id));
      li.append(open);
      list.append(li);
    }
    $("recent").hidden = recent.length === 0;
    // Someone who has not used Feura yet sees what a request can look like.
    field.dataset.placeholder = recent.length ? "Ask a question or describe a task…"
      : "For example: turn my meeting notes into a checklist…";
    $("navHistory").classList.toggle("has-dot", data.conversations.some((c) => c.waiting));
  } catch (err) { $("recent").hidden = true; }
  loadIdeas(undefined, true);
}

function jobOutcome(job, runs) {
  const mine = runs.filter((run) => run.job_id === job.id);
  const last = mine[mine.length - 1];
  const kept = ["failed", "refused", "limit_reached", "stopped", "cancelled"];
  let status = job.state;
  if (job.state === "failed" && last && kept.includes(last.status)) status = last.status;
  return { id: last ? last.id : null, status, reason: job.reason || (last && last.reason) || "",
           files_changed: mine.reduce((sum, run) => sum + (run.files_changed || 0), 0) };
}

async function openConversation(id) {
  detach();
  state.convId = id;
  state.give = null;
  placeComposer("chat");
  $("turns").replaceChildren();              // never show another task's content while this one loads
  showView("chat");
  const session = state.session;
  const data = await api(`/api/conversations/${id}`);
  if (session !== state.session) return;
  state.task = data;
  state.artifacts = new Map((data.artifacts || []).map((a) => [a.id, a]));
  document.title = `${data.conversation.title} · feura`;
  $("turns").replaceChildren();
  const actions = new Map(data.actions.map((a) => [a.call_id, a]));
  const jobOfRun = new Map(data.runs.map((run) => [run.id, run.job_id]));
  const liveJob = data.job && !SETTLED.has(data.job.state) ? data.job : null;
  const turnOfRun = new Map();
  const turnOfMessage = new Map();
  let turn = null;
  for (const m of data.messages) {
    if (m.role === "user") {
      if (m.kind === "notice") { if (turn && m.run_id) turnOfRun.set(m.run_id, turn); continue; }
      turn = addTurn(m.content, false);
      turn.startedAt = m.created_at;
      turnOfMessage.set(m.id, turn);
    }
    if (!turn) turn = addTurn("", false);
    if (m.run_id) turnOfRun.set(m.run_id, turn);
    // The job still in progress is rebuilt from its saved events instead.
    if (m.role !== "assistant" || (liveJob && jobOfRun.get(m.run_id) === liveJob.id)) continue;
    if (m.content || m.thinking) addBlock(turn, { id: m.id, text: m.content, thinking: m.thinking }, false);
    for (const call of m.tool_calls) {
      const a = actions.get(call.id);
      let args = {};
      try { args = a ? JSON.parse(a.args) : {}; } catch (_) { args = {}; }
      addStep(turn, { call_id: call.id, tool: call.name, args, status: a ? a.status : "not_run", summary: a && a.summary,
        output: a && a.output_preview, decision: a && a.decision, reason: a && a.decision_reason, duration_ms: a && a.duration_ms });
    }
  }
  const turns = [...new Set([...turnOfMessage.values(), ...(turn ? [turn] : [])])];
  let liveTurn = null;
  for (const job of data.jobs || []) {
    const owner = turnOfMessage.get(job.message_id) || turn;
    if (!owner) continue;
    owner.jobId = job.id;
    owner.jobState = job.state;
    owner.lastSeq = job.last_event;
    if (liveJob && job.id === liveJob.id) { liveTurn = owner; owner.outcome.hidden = true; continue; }
    setOutcome(owner, jobOutcome(job, data.runs), owner === turn);
  }
  // Requests from before jobs existed report how their last attempt ended.
  const lastRun = new Map();
  let current = null;
  for (const run of data.runs) {
    if (run.job_id) continue;
    current = turnOfRun.get(run.id) || current;
    if (current) lastRun.set(current, run);
  }
  for (const [owner, run] of lastRun) setOutcome(owner, run, owner === turn && !liveJob);
  // Results that no reply points at appear under the request that produced them.
  for (const artifact of data.artifacts || []) {
    if (document.querySelector(`.artifact[data-artifact="${CSS.escape(artifact.id)}"]`)) continue;
    const owner = [...turns].reverse().find((t) => (t.startedAt || 0) <= artifact.created_at) || turn;
    if (owner) { owner.speaker.hidden = false; owner.results.append(artifactSlot(artifact.id)); }
  }
  for (const op of data.operations || []) {
    if (turn && op.status === "confirmed" && op.receipt) addReceipt(turn, op.tool, op.receipt, "ok");
  }
  if (turn) renderPlan(turn, data.conversation.tasks);
  renderTaskMeta();
  if (liveJob && liveTurn) {
    beginPending();
    composer.hidden = true;
    liveTurn.unsent = false;
    liveTurn.pending = true;
    liveTurn.replayUntil = liveTurn.lastSeq || 0;
    liveTurn.pendingIds = new Set((data.pending_approvals || []).map((p) => p.decision_id));
    liveTurn.wanted = (data.job.wait && data.job.state !== "running") ? data.job.wait : (JOB_WORDS[data.job.state] || "Working…");
    showStatus(liveTurn);
    followJob(liveJob.id, liveTurn, 0)
      .catch((err) => { if (err.name !== "AbortError") addNote(liveTurn, `Lost the live connection: ${err.message}.`, true); })
      .finally(() => { liveTurn.pending = false; hideStatus(liveTurn); if (session === state.session) { endPending(); refreshTask(); } });
  } else {
    composer.hidden = false;
  }
  window.scrollTo(0, document.documentElement.scrollHeight);
}


function showUsage() {
  const usage = state.usage;
  if (!usage || !usage.context_window) return;
  $("meterText").textContent = `${usage.estimated ? "About " : ""}${usage.context_used} of ${usage.context_window} tokens of context were used by the last request.`;
}

async function loadStatus() {
  let s;
  try { s = await api("/api/status"); } catch (err) { $("modelState").textContent = err.message; return; }
  state.status = s;
  const p = s.provider || {};
  $("modelState").textContent = `${p.ok ? "Ready" : "Not ready"}: ${p.name}${p.model ? " / " + p.model : ""}. ${p.detail || ""}`
    + (p.local === false ? " This provider is a cloud service: your messages leave this computer." : "");
  const select = $("providerSelect");
  select.replaceChildren();
  s.providers.forEach((prov) => {
    const option = el("option", "", prov.usable ? `${prov.name} (${prov.model})` : `${prov.name}: ${prov.reason}`);
    option.value = prov.name; option.disabled = !prov.usable; option.selected = prov.active;
    select.append(option);
  });
  $("sandboxState").textContent = `${s.sandbox.backend}. ${s.sandbox.description}`;
  $("workspacePath").textContent = s.workspace;
  showUsage();
}

async function loadDocuments() {
  const data = await api("/api/knowledge");
  const e = data.embeddings;
  $("embedState").textContent = !e.enabled ? "Semantic search is off in the config; keyword search is used."
    : e.available ? `Semantic search uses the local embedding model ${e.model}; keyword search always runs as well.`
    : `Semantic search is unavailable${e.error ? " (" + e.error + ")" : ""}; keyword search is used.`;
  const list = $("importList");
  list.replaceChildren();
  if (!data.imports.length) list.append(el("p", "quiet", "Nothing imported yet."));
  let busy = false;
  for (const item of data.imports) {
    if (["pending", "indexing", "indexed"].includes(item.status)) busy = true;
    const box = el("div", "item");
    box.dataset.status = item.status;
    const head = el("div", "head");
    head.append(el("strong", "", item.label));
    const refresh = el("button", "plain-button", "Re-index");
    refresh.addEventListener("click", async () => { await api(`/api/knowledge/${item.id}/refresh`, { method: "POST", body: {} }); loadDocuments(); });
    const remove = el("button", "plain-button", "Remove");
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Remove "${item.label}" from the index? The original files are not touched.`)) return;
      await api(`/api/knowledge/${item.id}`, { method: "DELETE" }); loadDocuments();
    });
    head.append(refresh, remove);
    box.append(head, el("p", "mono", item.root));
    const words = { pending: "Queued", indexing: "Indexing", indexed: "Preparing semantic search", ready: "Ready", error: "Failed" };
    box.append(el("p", "", `${words[item.status] || item.status}${item.progress ? ": " + item.progress : ""}. ${item.n_docs} file(s), ${item.n_chunks} passage(s), ${item.n_embedded} with semantic vectors.`));
    if (item.error) box.append(el("p", "problem", item.error));
    if (item.failed.length) {
      const details = el("details");
      details.append(el("summary", "problem", `${item.n_failed} file(s) could not be indexed`));
      item.failed.forEach((f) => details.append(el("p", "", `${f.rel_path}: ${f.error}`)));
      box.append(details);
    }
    list.append(box);
  }
  window.clearTimeout(state.pollTimer);
  if (busy && state.view === "documents") state.pollTimer = window.setTimeout(loadDocuments, 1200);
}

async function loadMemory() {
  const data = await api("/api/memory");
  const list = $("memoryList");
  list.replaceChildren();
  if (!data.notes.length) list.append(el("p", "quiet", "No notes yet."));
  for (const note of data.notes) {
    const li = el("li");
    const title = el("span", "row-title", note.text);
    title.append(el("small", "", `Saved by ${note.origin === "user" ? "you" : "the assistant"} on ${new Date(note.created_at * 1000).toLocaleString()}`));
    const remove = el("button", "row-action minor", "Delete");
    remove.type = "button";
    remove.addEventListener("click", async () => { await api(`/api/memory/${note.id}`, { method: "DELETE" }); loadMemory(); });
    li.append(title, remove);
    list.append(li);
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
    tr.append(el("td", a.status === "ok" ? "" : "bad", `${STATE_WORDS[a.status] || a.status}${a.summary ? ": " + a.summary : ""}`));
    tr.append(el("td", "", a.duration_ms ? `${a.duration_ms} ms` : ""));
    table.append(tr);
  }
  if (!data.actions.length) table.append(el("caption", "quiet", "No actions recorded yet."));
}

// ---- wiring --------------------------------------------------------------------------

composer.addEventListener("submit", (event) => { event.preventDefault(); submit(); });
field.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  if (event.shiftKey) insertAtCaret([document.createTextNode("\n")]);
  else composer.requestSubmit();
});
field.addEventListener("paste", (event) => {
  event.preventDefault();
  const files = [...(event.clipboardData.files || [])];
  if (files.length) { attachFiles(files); return; }
  const text = event.clipboardData.getData("text/plain");
  if (!text) return;
  const trimmed = text.trim();
  if (/^https?:\/\/\S+$/.test(trimmed)) {
    // A pasted link becomes a shared item, so the task keeps where it came from.
    captureShare({ path: "/api/shares", options: { method: "POST", body: { url: trimmed } } }, "the link")
      .then((share) => { if (!share) insertAtCaret([document.createTextNode(text)]); });
  } else if (trimmed.length > 400 || trimmed.split("\n").length > 4) {
    captureShare({ path: "/api/shares", options: { method: "POST", body: { kind: "text", text: trimmed } } }, "the selected text")
      .then((share) => { if (!share) insertAtCaret([document.createTextNode(text)]); });
  } else {
    insertAtCaret([document.createTextNode(text)]);
  }
});
field.addEventListener("input", () => {
  if (!field.textContent && !field.querySelector(".chip")) field.replaceChildren();   // keep the placeholder honest
});
document.addEventListener("selectionchange", () => {
  const selection = window.getSelection();
  if (selection.rangeCount && field.contains(selection.anchorNode)) state.savedRange = selection.getRangeAt(0).cloneRange();
});
field.addEventListener("dragover", (event) => event.preventDefault());
field.addEventListener("drop", (event) => {
  event.preventDefault();
  if (event.dataTransfer.files.length) attachFiles([...event.dataTransfer.files]);
});
$("attach").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", (event) => { attachFiles([...event.target.files]); event.target.value = ""; });

$("homeLink").addEventListener("click", goHome);
$("navHistory").addEventListener("click", () => showView("history"));
$("navSettings").addEventListener("click", () => showView("settings"));
document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
document.querySelectorAll("[data-back]").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.back) showView(b.dataset.back);
  else if (state.convId) showView("chat");
  else showView("home");
}));
$("providerSelect").addEventListener("change", async (event) => {
  try { await api("/api/settings/provider", { method: "POST", body: { name: event.target.value } }); } catch (err) { window.alert(err.message); }
  loadStatus();
});
$("importForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const path = $("importPath").value.trim();
  if (!path) return;
  try { await api("/api/knowledge/import", { method: "POST", body: { path } }); $("importPath").value = ""; }
  catch (err) { window.alert(`Import failed: ${err.message}`); }
  loadDocuments();
});
$("docInput").addEventListener("change", async (event) => {
  for (const file of [...event.target.files]) {
    try { await api(`/api/knowledge/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", raw: file }); }
    catch (err) { window.alert(`Could not add ${file.name}: ${err.message}`); }
  }
  event.target.value = "";
  loadDocuments();
});
$("searchForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const out = $("searchResults");
  out.replaceChildren();
  try {
    const data = await api("/api/knowledge/search", { method: "POST", body: { query: $("searchQuery").value } });
    out.append(el("p", "quiet", data.hits.length ? `${data.hits.length} passage(s), ${data.mode} search.` : "No passages matched."));
    data.hits.forEach((hit) => { const box = el("div", "item"); box.append(el("span", "cite", `source: ${hit.citation}`), el("blockquote", "", hit.text)); out.append(box); });
  } catch (err) { out.append(el("p", "problem", err.message)); }
});
$("memoryForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("memoryText").value.trim();
  if (!text) return;
  try { await api("/api/memory", { method: "POST", body: { text } }); $("memoryText").value = ""; } catch (err) { window.alert(err.message); }
  loadMemory();
});

// Anything dropped on the page goes to the writing line.
document.addEventListener("dragover", (event) => { if (state.view === "home" || state.view === "chat") event.preventDefault(); });
document.addEventListener("drop", (event) => {
  if (event.defaultPrevented || !(state.view === "home" || state.view === "chat")) return;
  event.preventDefault();
  if (event.dataTransfer.files.length) attachFiles([...event.dataTransfer.files]);
});

async function start() {
  setEditable(true);
  try {
    const params = new URLSearchParams(window.location.search);
    const given = params.get("give");
    if (given) window.history.replaceState(null, "", "/");
    const waiting = await api("/api/shares/pending");         // also claims items shared before sign-in
    const share = waiting.shares.find((s) => s.id === given) || (given ? null : waiting.shares.find((s) => (waiting.claimed || []).includes(s.id)));
    if (share) { await showGive(share); loadStatus(); return; }
    const data = await api("/api/conversations");
    const running = data.conversations.find((c) => c.active);
    if (running) await openConversation(running.id); else await goHome();
    loadStatus();
  } catch (err) {
    composerNote(`feura could not load: ${err.message}`, true);
  }
}
window.addEventListener("load", start);
