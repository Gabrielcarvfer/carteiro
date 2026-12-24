// The compose window. What's written is saved as a draft while typing, so
// closing it (or the app, or a crash) never loses anything.

import { api, listen } from "./api.js";
import { $, ask, html, on, put } from "./dom.js";
import { bytes, icon } from "./format.js";
import { commitAll, focusField, FIELDS, recipientCount, recipientRows, recipientsText, setRecipients } from "./recipients.js";
import { S, toast, withTask } from "./app.js";

const BIG = 25 * 1048576; // what most mail servers take, at most
const PIECE = 3 << 20;

/** The message being written, or null. */
let C = null;
export const composing = () => !!C && !C.min;

// Saved, sent or deleted drafts: the lists and the open conversation follow.
const draftsChanged = () => document.dispatchEvent(new Event("drafts-changed"));
listen("drafts-changed", draftsChanged);

/**
 * Opens a message to write. `init`: to, cc, bcc (address lists), subject,
 * body, account_id, reply_to_message, reply_account_id (whose mail holds the
 * replied-to message), attachments (files already added), forward (a message's
 * {id, attachments} to bring along), draft_id, note, focus.
 */
export function openCompose(init = {}) {
  if (C) closeCompose(); // saved as a draft
  const from = init.account_id ?? S.account?.id;
  C = {
    from, draftId: init.draft_id ?? null,
    replyTo: init.reply_to_message ?? null, replyAccount: init.reply_account_id ?? null,
    files: [...(init.attachments ?? [])], adding: 0,
    saved: null, uploaded: true, chain: Promise.resolve(), timer: null, min: false,
  };
  const c = C;
  put("#compose", html`
    <div class="compose" role="dialog" aria-label="New message">
      <header data-click="compose-restore">
        <button class="icon-btn" aria-label="Close (it's kept in Drafts)" title="Close; it's kept in Drafts (Esc)" data-click="compose-close">${icon("close")}</button>
        <div class="title"><div class="ellipsis" id="compose-title"></div><div class="muted small ellipsis" id="compose-status" aria-live="polite"></div></div>
        <button class="icon-btn wide-only" title="Minimize" aria-label="Minimize" data-click="compose-min">${icon("minus")}</button>
        <button class="icon-btn wide-only" title="Larger or smaller window" aria-label="Larger or smaller window" data-click="compose-max">${icon("expand")}</button>
        <button class="btn primary" title="Send (Ctrl+Enter)" data-click="send">${icon("sent", 15)} Send</button>
      </header>
      <div class="error" role="alert" hidden></div>
      <div class="fields">
        ${S.accounts.length > 1 ? html`<label><span>From</span><select name="from">
          ${S.accounts.map((a) => html`<option value="${a.id}" ${a.id === from ? "selected" : ""}>${a.name} &lt;${a.email}&gt;</option>`)}
        </select></label>` : ""}
        ${recipientRows()}
        <label><span>Subject</span><input name="subject" value="${(init.subject ?? "").replace(/[\r\n]+/g, " ")}" autocomplete="off" /></label>
      </div>
      <div class="compose-files" hidden></div>
      <textarea name="body" aria-label="Message" placeholder="Write your message"></textarea>
      <footer>
        <button class="btn" title="Attach files (or drop or paste them here)" data-click="att-add">${icon("clip", 15)} Attach</button>
        <input type="file" name="att-file" multiple hidden data-change="att-file" />
        <span class="spacer"></span>
        <button class="btn" title="Save as a draft (Ctrl+S)" data-click="draft-save">${icon("drafts", 15)} Save draft</button>
        <button class="icon-btn" title="Discard" aria-label="Discard this message" data-click="compose-discard">${icon("trash")}</button>
      </footer>
      <div class="drop-hint">Drop files to attach them</div>
    </div>`);
  // (.value keeps a first empty line, which HTML would drop)
  $("#compose textarea").value = init.body ?? "";
  setRecipients(init, edited);
  c.saved = JSON.stringify(collect(c));
  renderFiles();
  renderHead();
  status(init.note ?? (c.draftId ? "Draft" : ""));
  focusStart(init);
  if (init.forward) bringAttachments(c, init.forward);
}

function focusStart(init) {
  const ta = $("#compose textarea");
  if (init.reply_to_message || init.draft_id) {
    if (!recipientCount()) return focusField("to");
    ta.focus();
    const at = init.draft_id && !init.reply_to_message ? ta.value.length : 0;
    ta.setSelectionRange(at, at);
    ta.scrollTop = 0;
  } else if (init.to && init.subject) ta.focus();
  else if (init.to) $("#compose [name=subject]").focus();
  else focusField("to");
}

/** Opens a draft from the Drafts folder. */
export async function openDraft(accountId, id) {
  if (C && C.draftId === id) return restore();
  let d;
  try {
    d = await withTask("draft", "Opening the draft", () => api.loadDraft(accountId, id));
  } catch (e) {
    toast(String(e));
    return draftsChanged();
  }
  openCompose({
    ...d, account_id: accountId, reply_account_id: accountId,
    // Formatting written elsewhere can't be edited here: that draft stays
    // as it is, and this becomes a new one.
    draft_id: d.partial ? null : id,
    note: d.partial ? "Copied as plain text; the formatted draft stays in Drafts" : undefined,
  });
}

/** What's in the window, as the app stores and sends it. */
function collect(c) {
  const el = $("#compose [name=from]");
  const from = el ? +el.value : c.from;
  return {
    from,
    draft: {
      ...Object.fromEntries(FIELDS.map(([f]) => [f, recipientsText(f)])),
      subject: $("#compose [name=subject]").value,
      body: $("#compose [name=body]").value,
      // Threading headers come from the mail of the account holding the parent.
      reply_to_message: c.replyAccount == null || c.replyAccount === from ? c.replyTo : null,
      files: c.files.map((f) => f.id),
    },
  };
}
const isBlank = (d) => !d.to && !d.cc && !d.bcc && !d.subject.trim() && !d.body.trim() && !d.files.length;

function status(text) { const el = $("#compose-status"); if (el) el.textContent = text; }
function renderHead() { $("#compose-title").textContent = $("#compose [name=subject]").value.trim() || "New message"; }
function showError(text) {
  const err = $("#compose .error");
  if (!err) return toast(text);
  err.textContent = text;
  err.hidden = !text;
}

// ---- saving ------------------------------------------------------------------

/** Something changed: save it shortly (less often when files make it heavy). */
function edited() {
  const c = C;
  if (!c) return;
  renderHead();
  if (JSON.stringify(collect(c)) === c.saved) return;
  c.since ??= Date.now();
  clearTimeout(c.timer);
  const heavy = c.files.reduce((n, f) => n + f.size, 0) > 2 * 1048576;
  // While typing without a pause, still every now and then.
  const wait = Math.min(heavy ? 5000 : 1000, Math.max(0, c.since + (heavy ? 30000 : 8000) - Date.now()));
  c.timer = setTimeout(() => save(c).catch(() => {}), wait);
}

/**
 * Saves the draft (`upload`: on the server too). What to save is read at
 * once, so the window may close meanwhile; saves run one after the other.
 */
function save(c, upload = false, data = collect(c)) {
  clearTimeout(c.timer);
  c.since = null;
  const snap = JSON.stringify(data);
  const run = async () => {
    if (snap === c.saved && !(upload && !c.uploaded)) return;
    if (C === c) status("Saving…");
    try {
      c.draftId = await api.saveDraft(data.from, data.draft, c.draftId, upload);
    } catch (e) {
      if (C === c) status(`Couldn't save the draft: ${e}`);
      throw e;
    }
    c.saved = snap;
    c.uploaded = upload;
    if (C === c) status(`Draft saved ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  };
  return (c.chain = c.chain.catch(() => {}).then(run));
}

/** Reopens a message that couldn't be saved or sent, unless another is open. */
function reopen(c, data, error) {
  if (C) return toast(`${error} (“${data.draft.subject || "no subject"}” is in Drafts)`);
  openCompose({
    ...data.draft, account_id: data.from, reply_account_id: c.replyAccount,
    attachments: c.files, draft_id: c.draftId,
  });
  if (!c.draftId) C.saved = null; // never stored: anything counts as a change
  C.uploaded = c.uploaded;
  C.replyTo = c.replyTo;
  showError(error);
}

/** Closes the window, keeping what was written in Drafts. */
export async function closeCompose() {
  const c = C;
  if (!c) return;
  commitAll();
  const data = collect(c);
  const same = JSON.stringify(data) === c.saved;
  C = null;
  clearTimeout(c.timer);
  put("#compose", "");
  if (isBlank(data.draft)) return dropDraft(c);
  if (same && c.uploaded) return c.adding && !c.forward ? finishAdding(c, data) : undefined;
  try {
    if (c.adding) return await finishAdding(c, data);
    await save(c, true, data);
    toast("Saved to Drafts");
  } catch (e) {
    reopen(c, data, `Couldn't save the draft: ${e}`);
  }
  draftsChanged();
}

// Closed while files were still being added: they belong in the draft too.
async function finishAdding(c, data) {
  await Promise.allSettled([c.addingDone]);
  data.draft.files = c.files.map((f) => f.id);
  await save(c, true, data);
  toast("Saved to Drafts");
  draftsChanged();
}

async function dropDraft(c) {
  await c.chain.catch(() => {});
  if (c.draftId == null) return;
  try { await api.remove(JSON.parse(c.saved).from, [c.draftId]); } catch (e) { toast(String(e)); }
  draftsChanged();
}

async function discard() {
  const c = C;
  if (!c) return;
  if (!isBlank(collect(c).draft) && !(await ask("Discard this message?", "Discard"))) return;
  if (C !== c) return;
  C = null;
  clearTimeout(c.timer);
  put("#compose", "");
  await dropDraft(c);
}

// ---- sending -----------------------------------------------------------------

async function send() {
  const c = C;
  if (!c || c.asking) return;
  restore();
  showError("");
  const bad = commitAll();
  if (bad) {
    focusField(bad);
    return showError(`“${$(`#compose .rcpt[data-field=${bad}] input`).value.trim()}” isn't an email address`);
  }
  if (!recipientCount()) { focusField("to"); return showError("Add at least one recipient"); }
  if (c.adding) return showError("Wait until the files have been added");
  if (!$("#compose [name=subject]").value.trim()) {
    c.asking = true;
    const ok = await ask("Send without a subject?", "Send anyway", false);
    c.asking = false;
    if (C !== c) return;
    if (!ok) return $("#compose [name=subject]").focus();
  }
  // The window closes at once; if sending fails, it comes back.
  const data = collect(c);
  C = null;
  clearTimeout(c.timer);
  put("#compose", "");
  toast("Sending…");
  try {
    await save(c, false, data).catch(() => {}); // kept if the app stops now
    const result = await withTask("send", "Sending your message", () => api.send(data.from, data.draft, c.draftId));
    toast(result === "queued" ? "You're offline: saved to Outbox, will send automatically" : "Sent");
  } catch (e) {
    reopen(c, data, `Not sent: ${e}`);
  }
  draftsChanged();
}

// ---- attachments -------------------------------------------------------------

function renderFiles() {
  const c = C, box = $("#compose .compose-files");
  if (!c || !box) return;
  const total = c.files.reduce((n, f) => n + f.size, 0);
  box.hidden = !c.files.length && !c.adding;
  put(box, html`${c.files.map((f, i) => html`<span class="att ${f.danger ? "danger" : ""}" title="${f.danger ? `Mail servers may refuse it: ${f.danger}` : f.name}">
      ${icon(f.danger ? "junk" : "clip", 14)}<span class="ellipsis">${f.name}</span><span class="muted small">${bytes(f.size)}</span>
      <button type="button" class="rc-x" aria-label="Remove ${f.name}" data-click="att-remove" data-i="${i}">${icon("close", 12)}</button></span>`)}
    ${c.adding ? html`<span class="att"><span class="spinner"></span> Adding ${c.adding === 1 ? "a file" : `${c.adding} files`}…</span>` : ""}
    ${total > BIG ? html`<p class="small error">${bytes(total)} in all: many mail servers refuse more than 25 MB.</p>` : ""}`);
}

/** Runs `add` (resolving to an attachment) for each item, in order. */
function addEach(c, items, add) {
  c.adding += items.length;
  renderFiles();
  const work = async () => {
    for (const item of items) {
      try {
        const file = await add(item);
        // A forward's own files aren't something you wrote: no draft yet.
        const untouched = c.forward && C === c && c.draftId == null && JSON.stringify(collect(c)) === c.saved;
        c.files.push(file);
        if (untouched) c.saved = JSON.stringify(collect(c));
      } catch (e) { if (C === c) showError(`Couldn't attach ${item.name}: ${e}`); else toast(`Couldn't attach ${item.name}: ${e}`); }
      c.adding--;
      if (C === c) { renderFiles(); edited(); }
    }
  };
  return (c.addingDone = Promise.allSettled([c.addingDone]).then(work));
}

function attachFiles(files) {
  if (!C || !files.length) return;
  C.forward = false; // from here on it's yours
  restore();
  showError("");
  return addEach(C, [...files], async (file) => {
    let got = null;
    for (let at = 0; at === 0 || at < file.size; at += PIECE) {
      const piece = new Uint8Array(await file.slice(at, at + PIECE).arrayBuffer());
      let bin = "";
      for (let i = 0; i < piece.length; i += 0x8000) bin += String.fromCharCode(...piece.subarray(i, i + 0x8000));
      got = await api.attachPiece(got?.id ?? null, file.name || "file", file.type, btoa(bin));
    }
    return got;
  });
}

/** Forwarding takes the message's files along, once ClamAV has passed them. */
function bringAttachments(c, m) {
  const items = m.attachments.map((a, index) => ({ name: a.name, index }));
  c.forward = true;
  if (items.length) addEach(c, items, (a) => api.attachFromMessage(m.id, a.index));
}

on("click", "att-add", () => $("#compose [name=att-file]").click());
on("change", "att-file", (el) => { attachFiles([...el.files]); el.value = ""; });
on("click", "att-remove", (el) => { C.files.splice(+el.dataset.i, 1); renderFiles(); edited(); });
const hasFiles = (e) => e.dataTransfer?.types.includes("Files");
// (On the whole page: a file dropped beside the window must not replace the
// app.)
document.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $(".compose")?.classList.toggle("dropping", !!e.target.closest?.("#compose"));
});
document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) $(".compose")?.classList.remove("dropping"); });
document.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $(".compose")?.classList.remove("dropping");
  if (e.target.closest?.("#compose")) attachFiles([...e.dataTransfer.files]);
});
document.addEventListener("paste", (e) => {
  // Copied text can carry a picture of itself (spreadsheets): that's text.
  if (!e.target.closest?.("#compose") || !e.clipboardData?.files.length || e.clipboardData.types.includes("text/plain")) return;
  e.preventDefault();
  attachFiles([...e.clipboardData.files]);
});

// ---- the window --------------------------------------------------------------

function restore() {
  if (!C) return;
  C.min = false;
  $(".compose").classList.remove("min");
}
on("click", "compose-restore", (el, e) => { if (C?.min && !e.target.closest("button")) { restore(); $("#compose textarea").focus(); } });
on("click", "compose-min", () => {
  if (C.min) return restore();
  C.min = true;
  $(".compose").classList.add("min");
  document.activeElement?.blur();
});
on("click", "compose-max", () => { restore(); $(".compose").classList.toggle("max"); });
on("click", "compose-close", () => closeCompose());
on("click", "compose-discard", discard);
on("click", "draft-save", saveNow);
on("click", "send", send);

function saveNow() {
  const c = C;
  if (!c || isBlank(collect(c).draft)) return;
  save(c, true).then(draftsChanged, () => {});
}

for (const ev of ["input", "change"]) document.addEventListener(ev, (e) => { if (e.target.closest?.("#compose")) { $("#compose .error").hidden = true; edited(); } });
document.addEventListener("keydown", (e) => {
  if (!composing() || !(e.ctrlKey || e.metaKey) || e.altKey || $("#modal").childElementCount || $(".ask-backdrop")) return;
  const key = e.key.toLowerCase();
  if (key === "enter") send();
  else if (key === "s" && !e.shiftKey) saveNow();
  else if (e.shiftKey && (key === "c" || key === "b")) focusField(key === "c" ? "cc" : "bcc");
  else return;
  e.preventDefault();
});
// Leaving the app (Android may end it any time after): save at once.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && C && JSON.stringify(collect(C)) !== C.saved && !isBlank(collect(C).draft)) save(C).catch(() => {});
});

/** What a mailto: link asks for. */
export function mailtoFields(link) {
  // "+" is itself in a mailto link, not a space.
  const u = new URL(link.replaceAll("+", "%2B"));
  const get = (k) => [...u.searchParams].filter(([n]) => n.toLowerCase() === k).map(([, v]) => v);
  const list = (k) => get(k).join(", ");
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch {}
  return { to: [path, ...get("to")].filter(Boolean).join(", "), cc: list("cc"), bcc: list("bcc"), subject: get("subject")[0] ?? "", body: get("body").join("\n").replace(/\r\n/g, "\n") };
}
