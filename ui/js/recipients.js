// The To, Cc and Bcc fields: each address is a chip, with suggestions while
// typing and a picker with all contacts.

import { api } from "./api.js";
import { $, $$, html, on, put } from "./dom.js";
import { avatar, icon } from "./format.js";

export const FIELDS = [["to", "To"], ["cc", "Cc"], ["bcc", "Bcc"]];
const VALID = /^[^\s@<>,;"]+@[^\s@<>,;"]+$/;
const label = (field) => FIELDS.find(([f]) => f === field)[1];

// ---- text <-> addresses ------------------------------------------------------

/** "Name <a@b>" for one address, quoting names that need it. */
export function formatAddr({ name, email }) {
  const n = (name ?? "").replace(/["\r\n]/g, "").trim();
  return !n || n === email ? email : /[,;<>@]/.test(n) ? `"${n}" <${email}>` : `${n} <${email}>`;
}

function parseOne(text) {
  const t = text.trim();
  const m = t.match(/^(.*)<([^<>]*)>$/s);
  const email = (m ? m[2] : t).replace(/^mailto:/i, "").trim();
  return VALID.test(email) ? { name: m ? m[1].trim().replace(/^"|"$/g, "").trim() : "", email } : null;
}

/** Splits a typed or pasted list into addresses and the text that isn't one. */
export function parseAddrs(text) {
  const parts = [];
  let cur = "", quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    if (!quoted && /[,;\n\t]/.test(c)) { parts.push([cur, c]); cur = ""; } else cur += c;
  }
  parts.push([cur, ""]);
  const found = [], rest = [];
  let before = null; // "Souza" of an unquoted "Souza, Ana <ana@x>"
  for (const [p, sep] of parts) {
    const a = parseOne(p);
    if (a) {
      if (before && p.includes("<")) { a.name = `${before}, ${a.name}`.replace(/, $/, ""); rest.pop(); }
      found.push(a);
    } else if (p.trim()) rest.push(p.trim());
    before = !a && sep === "," && p.trim() && !p.includes("@") ? p.trim() : null;
  }
  return { found, rest: rest.join(", ") };
}

// ---- state -------------------------------------------------------------------

let R = { to: [], cc: [], bcc: [] };
let changed = () => {};
const row = (field) => $(`#compose .rcpt[data-field=${field}]`);
const input = (field) => $(`#compose .rcpt[data-field=${field}] input`);
const fieldOf = (el) => el.closest(".rcpt").dataset.field;

/** Fills the fields from address lists; `onChange` hears of every edit. */
export function setRecipients(init, onChange) {
  R = { to: [], cc: [], bcc: [] };
  changed = onChange;
  for (const [f] of FIELDS) {
    const { found, rest } = parseAddrs(init[f] ?? "");
    for (const a of found) if (!R[f].some((x) => same(x, a))) R[f].push(a);
    input(f).value = rest;
    if (f !== "to" && (R[f].length || rest)) showField(f, false);
    renderChips(f);
  }
}

/** A field as text, with whatever is still being typed. */
export const recipientsText = (field) => [...R[field].map(formatAddr), input(field).value.trim()].filter(Boolean).join(", ");
export const recipientCount = () => R.to.length + R.cc.length + R.bcc.length;

/** Turns finished text into chips; returns the first field with leftovers. */
export function commitAll() {
  let bad = null;
  for (const [f] of FIELDS) {
    commit(f);
    if (input(f).value.trim()) bad ??= f;
  }
  return bad;
}

export function showField(field, focus = true) {
  row(field).hidden = false;
  const b = $(`#compose [data-click=rcpt-show][data-field=${field}]`);
  if (b) b.hidden = true;
  if (focus) input(field).focus();
}
export const focusField = (field) => { showField(field, true); };

const same = (a, b) => a.email.toLowerCase() === b.email.toLowerCase();

/** Adds an address; one that's in another field moves here. */
function add(field, addr) {
  for (const [f] of FIELDS) {
    const i = R[f].findIndex((x) => same(x, addr));
    if (i < 0) continue;
    if (f === field) return;
    addr = { ...addr, name: addr.name || R[f][i].name };
    R[f].splice(i, 1);
    renderChips(f);
  }
  R[field].push(addr);
  renderChips(field);
  changed();
}
function remove(field, i) {
  R[field].splice(i, 1);
  renderChips(field);
  changed();
}

function commit(field) {
  const el = input(field);
  if (!el.value.trim()) return;
  const { found, rest } = parseAddrs(el.value);
  if (!found.length) return;
  el.value = rest;
  for (const a of found) add(field, a);
}

// ---- drawing -----------------------------------------------------------------

export function recipientRows() {
  return FIELDS.map(([f, l]) => html`
    <div class="rcpt" data-field="${f}" ${f === "to" ? "" : "hidden"}>
      <button type="button" class="rcpt-label" title="Choose from your contacts" data-click="rcpt-pick">${l}</button>
      <div class="rcpt-box" data-click="rcpt-focus">
        <span class="chips"></span>
        <input type="text" placeholder=" " inputmode="email" enterkeyhint="enter" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
          data-click="rcpt-open" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="suggest-${f}" aria-label="${l}"
          data-input="rcpt" data-keydown="rcpt" />
      </div>
      ${f === "to" ? html`<span class="rcpt-more">${FIELDS.slice(1).map(([x, y]) => html`<button type="button" class="linkish" data-click="rcpt-show" data-field="${x}" title="${y} (Ctrl+Shift+${y[0]})">${y}</button>`)}</span>` : ""}
      <ul class="suggest" id="suggest-${f}" role="listbox" aria-label="Suggestions" hidden></ul>
    </div>`);
}

function renderChips(field) {
  put($(".chips", row(field)), html`${R[field].map((a, i) => {
    const odd = !/\.[^.]+$/.test(a.email.split("@")[1]);
    return html`<span class="rc ${odd ? "odd" : ""}" data-i="${i}" title="${formatAddr(a)}${odd ? " (is the address complete?)" : ""}">
      <button type="button" class="rc-name ellipsis" tabindex="-1" data-click="rcpt-edit">${a.name || a.email}</button><button
        type="button" class="rc-x" tabindex="-1" aria-label="Remove ${a.name || a.email}" data-click="rcpt-remove">${icon("close", 12)}</button></span>`;
  })}`);
}

// ---- suggestions -------------------------------------------------------------

const G = { field: null, list: [], at: -1, text: "", seq: 0 };
let timer;
const MAX_LISTED = 50; // without typing; the picker has the rest

function closeSuggest() {
  clearTimeout(timer);
  G.seq++;
  for (const ul of $$("#compose .suggest")) ul.hidden = true;
  for (const i of $$("#compose .rcpt input")) { i.setAttribute("aria-expanded", "false"); i.removeAttribute("aria-activedescendant"); }
  Object.assign(G, { field: null, list: [], at: -1, text: "" });
}

/** Looks up what's typed and shows it; resolves once it's on screen. */
async function suggest(field, evenEmpty = false) {
  clearTimeout(timer);
  const text = input(field).value.trim();
  if ((!text && !evenEmpty) || parseOne(text)) return closeSuggest();
  const seq = ++G.seq;
  // Nothing typed: the people written to most, then everyone else.
  const [found, all] = await Promise.all([
    api.suggestAddresses(text).catch(() => []),
    text ? [] : api.listContacts("").catch(() => []),
  ]);
  if (seq !== G.seq || !row(field)) return;
  const taken = new Set(FIELDS.flatMap(([f]) => R[f]).map((a) => a.email.toLowerCase()));
  const list = [...found.map(([name, email]) => ({ name, email })), ...all.flatMap((c) => c.emails.map((email) => ({ name: c.name, email })))]
    .filter((a) => { const k = a.email.toLowerCase(); return !taken.has(k) && taken.add(k); }).slice(0, MAX_LISTED);
  Object.assign(G, { field, list, at: list.length && text ? 0 : -1, text });
  renderSuggest();
}

/** The start of each word that matches what's typed, in bold. */
function marked(s) {
  const plain = (t) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const typed = plain(G.text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return s.normalize("NFC").split(/([\p{L}\p{N}]+)/u).map((w) => {
    const hit = typed.filter((t) => plain(w).startsWith(t)).sort((x, y) => y.length - x.length)[0];
    return hit ? html`<b>${w.slice(0, hit.length)}</b>${w.slice(hit.length)}` : w;
  });
}

function renderSuggest() {
  const ul = $(`#suggest-${G.field}`), el = input(G.field);
  if (!G.list.length) {
    ul.hidden = !G.text;
    el.setAttribute("aria-expanded", "false");
    return put(ul, G.text ? html`<li class="none muted small">Nobody in your contacts matches. You can type the whole address.</li>` : "");
  }
  put(ul, html`${G.list.map((a, i) => html`<li id="sg-${i}" role="option" aria-selected="${i === G.at}" class="${i === G.at ? "on" : ""}" data-click="rcpt-take" data-i="${i}">
      ${avatar(a.name || a.email, 28)}<span class="who"><span class="ellipsis">${marked(a.name || a.email)}</span>${a.name && a.name !== a.email ? html`<span class="muted small ellipsis">${marked(a.email)}</span>` : ""}</span></li>`)}${G.text ? "" : html`<li class="none"><button type="button" class="linkish" data-click="rcpt-pick">Search all contacts…</button></li>`}`);
  ul.hidden = false;
  el.setAttribute("aria-expanded", "true");
  if (G.at >= 0) { el.setAttribute("aria-activedescendant", `sg-${G.at}`); ul.children[G.at].scrollIntoView({ block: "nearest" }); }
}

function take(i) {
  const field = G.field, a = G.list[i];
  if (!a) return;
  const browsing = !G.text;
  input(field).value = "";
  closeSuggest();
  add(field, a);
  changed();
  input(field).focus();
  if (browsing) suggest(field, true); // stays open, to choose several
}

// ---- events ------------------------------------------------------------------

on("input", "rcpt", (el, e) => {
  const field = fieldOf(el);
  $("#compose .rc.sel")?.classList.remove("sel");
  // Android keyboards don't report which key was pressed: go by the text.
  if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop" || /[,;]\s*$/.test(el.value) || (/\s$/.test(el.value) && parseOne(el.value))) commit(field);
  clearTimeout(timer);
  G.seq++; // an answer on its way is for older text
  if (!el.value.trim()) return closeSuggest();
  timer = setTimeout(() => suggest(field), 80);
});

// Pasted lines (a column of a spreadsheet) would be joined by the input.
document.addEventListener("paste", (e) => {
  const el = e.target.closest?.("#compose .rcpt input");
  const text = e.clipboardData?.getData("text/plain") ?? "";
  if (!el || !/[\n\t]/.test(text.trim())) return;
  e.preventDefault();
  closeSuggest();
  el.value = `${el.value} ${text.trim().replace(/[\r\n\t]+/g, "; ")}`.trim();
  commit(fieldOf(el));
  changed();
});

on("keydown", "rcpt", async (el, e) => {
  if (e.isComposing) return;
  const field = fieldOf(el);
  const open = G.field === field && G.list.length > 0;
  const text = el.value.trim();
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!open) return suggest(field, true);
    const n = G.list.length, step = e.key === "ArrowDown" ? 1 : -1;
    G.at = G.at < 0 ? (step > 0 ? 0 : n - 1) : (G.at + step + n) % n;
    renderSuggest();
  } else if (e.key === "Escape" && !$(`#suggest-${field}`).hidden) {
    e.preventDefault(); // only the list closes, not the message
    closeSuggest();
  } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    if (parseOne(text)) { commit(field); return closeSuggest(); }
    if (!text && G.at < 0) return;
    // Typed faster than the lookup: wait for the answer to this text.
    if (!open || G.text !== text) await suggest(field);
    if (el.value.trim() === text) take(Math.max(G.at, 0));
  } else if (e.key === "Tab" && !e.shiftKey && open && G.at >= 0 && G.text === text) {
    e.preventDefault();
    take(G.at);
  } else if (["Backspace", "Delete", "ArrowLeft", "ArrowRight"].includes(e.key) && el.selectionStart === 0 && el.selectionEnd === 0 && R[field].length) {
    // The first Backspace or Left marks the last address. Then the arrows go
    // along the addresses, with Ctrl they move the marked one, and Backspace
    // or Delete removes it.
    const chips = $$(".rc", row(field)), n = chips.length;
    const at = chips.findIndex((c) => c.classList.contains("sel"));
    const mark = (i) => { $("#compose .rc.sel")?.classList.remove("sel"); $$(".rc", row(field))[i]?.classList.add("sel"); };
    const step = e.key === "ArrowLeft" ? -1 : 1;
    if (at < 0 && (e.key === "Delete" || e.key === "ArrowRight")) return;
    e.preventDefault();
    if (at < 0) mark(n - 1);
    else if (e.key === "Backspace" || e.key === "Delete") remove(field, at);
    else if (!e.ctrlKey && !e.metaKey) { if (at + step >= 0) mark(at + step); }
    else if (at + step >= 0 && at + step < n) { move(field, at, field, step < 0 ? at - 1 : at + 2); mark(at + step); }
  }
});

document.addEventListener("focusout", (e) => {
  const el = e.target.closest?.("#compose .rcpt input");
  if (!el) return;
  $("#compose .rc.sel")?.classList.remove("sel");
  commit(fieldOf(el));
  closeSuggest();
});
// Pressing on a suggestion keeps the field focused (or the list would close
// before the click).
document.addEventListener("mousedown", (e) => { if (e.target.closest?.("#compose .suggest")) e.preventDefault(); });

on("click", "rcpt-take", (el) => take(+el.dataset.i));
on("click", "rcpt-focus", (el, e) => { if (e.target === el || e.target.classList.contains("chips")) openList(fieldOf(el)); });
on("click", "rcpt-open", (el) => openList(fieldOf(el)));
on("click", "rcpt-show", (el) => { showField(el.dataset.field); openList(el.dataset.field); });
function openList(field) {
  input(field).focus();
  if (G.field !== field || $(`#suggest-${field}`).hidden) suggest(field, true);
}
on("click", "rcpt-remove", (el) => { const f = fieldOf(el); remove(f, +el.closest(".rc").dataset.i); input(f).focus(); });
on("click", "rcpt-edit", (el) => {
  const field = fieldOf(el), i = +el.closest(".rc").dataset.i, box = input(field);
  commit(field);
  const [a] = R[field].splice(i, 1);
  renderChips(field);
  // Text that wasn't an address yet stays, before the one being edited.
  box.value = [box.value.trim(), formatAddr(a)].filter(Boolean).join(", ");
  changed();
  box.focus();
});

// ---- putting addresses in order ------------------------------------------------

/** Moves an address to a place in a field: `at` counts the chips on screen. */
function move(from, i, to, at) {
  if (from === to && at > i) at--;
  if (from === to && at === i) return;
  const [a] = R[from].splice(i, 1);
  R[to].splice(at, 0, a);
  showField(to, false);
  renderChips(from);
  renderChips(to);
  changed();
}

// Dragged with pointer events, not the browser's drag and drop, which touch
// screens don't have. A finger has to hold the chip first: moving at once
// scrolls.
let D = null; // {field, addr, id, x, y, on, ghost, to, at}

document.addEventListener("pointerdown", (e) => {
  const chip = e.target.closest?.("#compose .rc");
  if (!chip || e.button !== 0 || e.target.closest(".rc-x")) return;
  endDrag();
  const field = fieldOf(chip);
  D = { field, addr: R[field][+chip.dataset.i], id: e.pointerId, x: e.clientX, y: e.clientY, touch: e.pointerType !== "mouse" };
  if (D.touch) D.hold = setTimeout(startDrag, 300);
});

function startDrag() {
  // (Looked up again: leaving the text field may have drawn the chips anew.)
  const chip = $$(".rc", row(D.field))[R[D.field].indexOf(D.addr)];
  if (!chip) return endDrag();
  closeSuggest();
  D.on = true;
  D.ghost = chip.cloneNode(true);
  D.ghost.classList.add("ghost");
  $("#compose .compose").append(D.ghost);
  chip.classList.add("lifted");
  dragTo(D.x, D.y);
}

function dragTo(x, y) {
  D.ghost.style.left = `${x}px`;
  D.ghost.style.top = `${y}px`;
  clearMarks();
  D.to = null;
  const el = document.elementFromPoint(x, y);
  // The Cc and Bcc links stand for fields that aren't open yet.
  const link = el?.closest("#compose [data-click=rcpt-show]");
  if (link) { D.to = link.dataset.field; D.at = R[D.to].length; return link.classList.add("drop"); }
  const r = el?.closest("#compose .rcpt");
  if (!r) return;
  D.to = r.dataset.field;
  const chips = $$(".rc", r);
  // The first chip after the pointer, in reading order.
  const next = chips.findIndex((c) => { const b = c.getBoundingClientRect(); return y < b.top || (y <= b.bottom && x < b.left + b.width / 2); });
  D.at = next < 0 ? chips.length : next;
  if (next >= 0) chips[next].classList.add("ins-before");
  else if (chips.length) chips.at(-1).classList.add("ins-after");
  $(".rcpt-box", r).classList.add("drop");
}

const clearMarks = () => $$("#compose .drop, #compose .ins-before, #compose .ins-after").forEach((el) => el.classList.remove("drop", "ins-before", "ins-after"));

function endDrag() {
  if (!D) return;
  clearTimeout(D.hold);
  D.ghost?.remove();
  clearMarks();
  $("#compose .rc.lifted")?.classList.remove("lifted");
  D = null;
}

document.addEventListener("pointermove", (e) => {
  if (e.pointerId !== D?.id) return;
  if (!D.on) {
    if (Math.hypot(e.clientX - D.x, e.clientY - D.y) < 5) return;
    if (D.touch) return endDrag();
    startDrag();
    if (!D) return;
  }
  dragTo(e.clientX, e.clientY);
});
// Once a chip is held, the finger moves it instead of scrolling.
document.addEventListener("touchmove", (e) => { if (D?.on) e.preventDefault(); }, { passive: false });
document.addEventListener("contextmenu", (e) => { if (D?.on) e.preventDefault(); });
document.addEventListener("pointercancel", endDrag);
let swallow = false; // the click that ends a drag isn't one
document.addEventListener("pointerup", (e) => {
  if (e.pointerId !== D?.id) return;
  const { on: moved, field, addr, to, at } = D;
  endDrag();
  if (!moved) return;
  swallow = true;
  setTimeout(() => { swallow = false; }, 50);
  const i = R[field].indexOf(addr);
  if (to && i >= 0) move(field, i, to, at);
});
document.addEventListener("click", (e) => { if (swallow) { swallow = false; e.preventDefault(); e.stopPropagation(); } }, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && D?.on) { e.preventDefault(); e.stopPropagation(); endDrag(); } }, true);

// ---- choosing from the contacts ------------------------------------------------

const P = { field: "to", query: "", people: [], often: [], seq: 0 };
const MAX_ROWS = 200;

on("click", "rcpt-pick", async (el) => {
  const field = fieldOf(el);
  commit(field);
  Object.assign(P, { field, query: "", people: [], often: [] });
  put("#modal", html`
    <div class="modal-backdrop" data-click="modal-backdrop">
      <div class="modal picker" role="dialog" aria-label="Choose from your contacts">
        <header>Choose from your contacts<button class="icon-btn" aria-label="Close" data-click="modal-close">${icon("close")}</button></header>
        <div class="picker-top">
          <input type="search" placeholder="Name, address or organization" aria-label="Search contacts" data-input="pick-search" />
          <div class="muted small" id="picker-sum" aria-live="polite"></div>
        </div>
        <div class="content" id="picker-list"><p class="muted">Loading…</p></div>
        <footer><button class="btn primary" data-click="modal-close">Done</button></footer>
      </div>
    </div>`);
  if (matchMedia("(pointer: fine)").matches) $("#modal [data-input=pick-search]").focus();
  loadPeople();
});

async function loadPeople() {
  const seq = ++P.seq;
  const [all, often] = await Promise.all([
    api.listContacts(P.query).catch(() => []),
    P.query ? [] : api.suggestAddresses("").catch(() => []),
  ]);
  if (seq !== P.seq) return;
  P.often = often.map(([name, email]) => ({ name, email }));
  P.people = all.flatMap((c) => c.emails.map((email) => ({ name: c.name, email })));
  renderPeople();
}

function renderPeople() {
  if (!$("#picker-list")) return;
  const who = (a) => html`<li><button type="button" class="person" data-click="pick-toggle" data-name="${a.name}" data-email="${a.email}" data-field="${P.field}" title="Add to ${label(P.field)}">
      ${avatar(a.name || a.email, 32)}<span class="who"><strong class="ellipsis">${a.name || a.email}</strong>${a.name && a.name !== a.email ? html`<span class="muted small ellipsis">${a.email}</span>` : ""}</span></button>
    <span class="pick-fields">${FIELDS.map(([f, l]) => {
      const isIn = R[f].some((x) => same(x, a));
      return html`<button type="button" class="btn ${isIn ? "on" : ""}" aria-pressed="${isIn}" data-click="pick-toggle" data-name="${a.name}" data-email="${a.email}" data-field="${f}">${l}</button>`;
    })}</span></li>`;
  const shown = P.people.slice(0, MAX_ROWS);
  put("#picker-list", html`
    ${P.often.length ? html`<h3>You write to most</h3><ul class="people">${P.often.map(who)}</ul><h3>Everyone</h3>` : ""}
    ${shown.length ? html`<ul class="people">${shown.map(who)}</ul>` : html`<p class="muted">Nobody matches.</p>`}
    ${P.people.length > shown.length ? html`<p class="muted small">Showing ${shown.length} of ${P.people.length}: search to find the others.</p>` : ""}`);
  put("#picker-sum", FIELDS.filter(([f]) => R[f].length).map(([f, l]) => `${l}: ${R[f].length}`).join(" · ") || "Nobody chosen yet");
}

let pickTimer;
on("input", "pick-search", (el) => {
  P.query = el.value.trim();
  clearTimeout(pickTimer);
  pickTimer = setTimeout(loadPeople, 120);
});
on("click", "pick-toggle", (el) => {
  const { field, name, email } = el.dataset;
  const i = R[field].findIndex((x) => same(x, { email }));
  if (i >= 0) remove(field, i);
  else { showField(field, false); add(field, { name: name === email ? "" : name, email }); }
  const top = $("#picker-list").scrollTop;
  renderPeople();
  $("#picker-list").scrollTop = top;
});
