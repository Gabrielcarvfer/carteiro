// Interface tests: drives ui/ in headless Chromium against the mock backend
// (ui/js/mock.js) and checks the features end to end, on a desktop-sized and
// a phone-sized window. No packages needed: Node 22+ and a Chromium build.
//
//   node scripts/ui-test.mjs /path/to/chrome [desktop|phone] [writing|others]
//
// (Everything one after the other, or just one size, or one part of it, so
// runs can go in parallel.)
// Serves ui/ itself on a free local port; exits non-zero on any failure.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const chrome = process.argv[2] ?? process.env.CHROME;
if (!chrome) { console.error("usage: node scripts/ui-test.mjs /path/to/chrome"); process.exit(2); }
const root = join(import.meta.dirname, "..", "ui");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };
const server = createServer(async (req, res) => {
  let name = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (name.endsWith("/")) name += "index.html";
  const path = normalize(join(root, name));
  if (!path.startsWith(root)) return res.writeHead(403).end();
  try {
    const body = await readFile(path);
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.on("listening", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const port = 9400 + Math.floor(Math.random() * 400);
const proc = spawn(chrome, ["--headless", "--disable-gpu", `--remote-debugging-port=${port}`, "--user-data-dir=" + join(process.env.TMPDIR ?? "/tmp", `carteiro-ui-test-${port}`), "about:blank"], { stdio: "ignore" });
let targets;
for (let i = 0; i < 50 && !targets; i++) {
  await new Promise((r) => setTimeout(r, 200));
  targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null);
}
const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = {}; const errors = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) pending[d.id]?.(d); if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const js = async (e) => {
  const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) throw new Error(`${e}\n  ${r.result.exceptionDetails.exception?.description}`);
  return r.result.result.value;
};
const click = (sel) => js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)}); el.click(); })()`);
const clickText = (sel, text) => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.includes(${JSON.stringify(text)})); if (!el) throw new Error("no " + ${JSON.stringify(sel)} + " with " + ${JSON.stringify(text)}); el.click(); })()`);
await send("Runtime.enable");

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.message ?? e).split("\n").join("\n     ")}`); }
}
function expect(cond, what) { if (!cond) throw new Error(what); }
async function page(width, height, mobile) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await send("Page.navigate", { url });
  await sleep(1500);
}

// Composing, recipients, drafts and attachments.
async function writingTests(label, w, h, mobile) {
  await page(w, h, mobile);
  const press = async (key, mods = 0, code = { Enter: 13, Tab: 9, Backspace: 8, Escape: 27, ArrowDown: 40 }[key] ?? key.toUpperCase().charCodeAt(0)) => {
    const text = key === "Enter" ? { text: "\r" } : {};
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, windowsVirtualKeyCode: code, modifiers: mods, ...(mods ? {} : text) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code, modifiers: mods });
    await sleep(60);
  };
  const type = async (t) => { await send("Input.insertText", { text: t }); await sleep(300); };
  const chips = (f) => js(`[...document.querySelectorAll("#compose .rcpt[data-field=${f}] .rc")].map((c) => c.title)`);
  const focus = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).focus()`);
  const compose = async () => { await js(`document.querySelector(${mobile ? `".fab"` : `"[data-click=compose].new"`}).click()`); await sleep(200); };
  const openDrafts = async () => { await js(`document.querySelector(".folder[data-name=Drafts]").click()`); await sleep(400); };
  const toastText = () => js(`document.querySelector("#toast").textContent`);
  const files = (sel, list) => js(`(() => { const d = new DataTransfer(); for (const [n, s] of ${JSON.stringify(list)}) d.items.add(new File([new Uint8Array(s)], n)); const el = document.querySelector(${JSON.stringify(sel)}); el.files = d.files; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);

  await test("compose: addresses become chips, from suggestions, typing and pasting", async () => {
    await compose();
    expect(await js(`document.activeElement.closest(".rcpt")?.dataset.field`) === "to", "To isn't focused");
    await type("mar");
    expect(await js(`document.querySelector("#suggest-to li.on b")?.textContent`) === "Mar", "no highlighted suggestion");
    await press("Enter");
    // Faster than the lookup: Enter waits for it.
    await send("Input.insertText", { text: "bru" }); await press("Enter"); await sleep(300);
    await type("new@person.example,");
    let to = await chips("to");
    expect(to.length === 3 && to[0].startsWith("Marta Ribeiro <") && to[1].startsWith("Bruno Lima <") && to[2] === "new@person.example", `chips: ${to}`);
    await press("Backspace");
    expect((await chips("to")).length === 3, "one Backspace must only mark the address");
    await press("Backspace");
    expect((await chips("to")).length === 2, "second Backspace removes it");
    await click("[data-click=rcpt-show][data-field=cc]"); await sleep(50);
    await js(`(() => { const d = new DataTransfer(); d.setData("text/plain", 'Souza, Ana <ana@example.com>\\n"Lee, Bo" <bo@x.example>; zed@x.example'); document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true })); })()`);
    const cc = await chips("cc");
    expect(cc.join("|") === '"Souza, Ana" <ana@example.com>|"Lee, Bo" <bo@x.example>|zed@x.example', `pasted: ${cc.join("|")}`);
  });
  await test("compose: Escape closes the suggestions, not the message; tapping one adds it", async () => {
    await focus("#compose .rcpt[data-field=cc] input");
    await type("zoe"); await press("Escape");
    expect(await js(`!!document.querySelector(".compose") && document.querySelector("#suggest-cc").hidden`), "message closed, or list still open");
    await js(`document.activeElement.value = ""`); await type("zoe");
    const [x, y] = await js(`(() => { const r = document.querySelector("#suggest-cc li").getBoundingClientRect(); return [r.left + 30, r.top + r.height / 2]; })()`);
    for (const t of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type: t, x, y, button: "left", clickCount: 1 });
    await sleep(150);
    expect((await chips("cc")).some((c) => c.startsWith("Zoe Martins")), "not added");
  });
  await test("compose: choose people from the contacts; one address sits in one field", async () => {
    await click(".rcpt[data-field=to] [data-click=rcpt-pick]"); await sleep(300);
    expect(await js(`document.querySelector("#picker-list h3").textContent`) === "You write to most", "frequent people missing");
    await js(`(() => { const i = document.querySelector("[data-input=pick-search]"); i.value = "zoe"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`); await sleep(400);
    await click("#picker-list .pick-fields [data-field=bcc]"); await sleep(50);
    expect((await chips("bcc")).length === 1 && !(await chips("cc")).some((c) => c.startsWith("Zoe")), "not moved from Cc to Bcc");
    await press("Escape");
    expect(await js(`!!document.querySelector(".compose") && !document.querySelector("#modal").childElementCount`), "Escape should close only the picker");
  });
  await test("compose: fits the window without sideways scrolling", async () => {
    const r = await js(`(() => { const c = document.querySelector(".compose"), f = c.querySelector("footer").getBoundingClientRect(); return [c.scrollWidth - c.clientWidth, f.bottom <= innerHeight + 1, c.querySelector("textarea").clientHeight]; })()`);
    expect(r[0] <= 0 && r[1] && r[2] > 80, `overflow ${r}`);
  });
  await test("drafts: saved while typing, kept on closing, opened again as they were", async () => {
    await js(`window.__draftSaves = []`);
    await focus("#compose [name=subject]"); await type("Trip");
    await focus("#compose [name=body]"); await type("Hello there"); await sleep(1200);
    expect(await js(`window.__draftSaves.length >= 1 && window.__draftSaves.every((u) => !u)`), "no autosave on this device");
    expect(/^Draft saved/.test(await js(`document.querySelector("#compose-status").textContent`)), "status not shown");
    await focus("#compose .rcpt[data-field=to] input"); await type("half-ty");
    await files("#compose [name=att-file]", [["notes.txt", 1500], ["run.exe", 10]]); await sleep(500);
    expect(await js(`document.querySelectorAll(".compose-files .att").length`) === 2, "files not added");
    await click("[data-click=att-remove][data-i='1']");
    await press("Escape"); await sleep(50); // (closes the suggestions first, if open)
    await js(`document.querySelector("[data-click=compose-close]")?.click()`); await sleep(500);
    expect(await js(`!document.querySelector(".compose")`), "still open");
    expect(await toastText() === "Saved to Drafts" && await js(`window.__draftSaves.at(-1) === true`), "not saved to the server on closing");
    await openDrafts();
    const item = await js(`document.querySelector("#threads .item .who").textContent.trim()`);
    expect(item.startsWith("Draft") && item.includes("Marta Ribeiro"), `listed as: ${item}`);
    await click("#threads .item"); await sleep(400);
    expect((await chips("to")).length === 2 && (await chips("cc")).length === 3 && (await chips("bcc")).length === 1, "recipients lost");
    expect(await js(`document.querySelector("#compose .rcpt[data-field=to] input").value`) === "half-ty", "half-typed address lost");
    expect(await js(`document.querySelector("#compose [name=body]").value`) === "Hello there", "text lost");
    expect(await js(`document.querySelector(".compose-files .att").textContent.includes("notes.txt")`), "attachment lost");
    // Nothing changed: closing doesn't save it again.
    await js(`window.__draftSaves = []`); await click("[data-click=compose-close]"); await sleep(300);
    expect(await js(`window.__draftSaves.length`) === 0, "saved without a change");
  });
  await test("sending: checks addresses, comes back if it fails, leaves no draft behind", async () => {
    await click("#threads .item"); await sleep(400);
    await click("[data-click=send]"); await sleep(100);
    expect(/half-ty.*isn't an email/.test(await js(`document.querySelector("#compose .error").textContent`)), "bad address not refused");
    await js(`document.querySelector("#compose .rcpt[data-field=to] input").value = ""`);
    await js(`window.__sendFails = "server said no"`);
    await click("[data-click=send]"); await sleep(600);
    expect(/server said no/.test(await js(`document.querySelector("#compose .error")?.textContent ?? ""`)), "message didn't come back");
    expect(await js(`document.querySelector("#compose [name=body]").value`) === "Hello there", "text lost after failing");
    await js(`delete window.__sendFails`);
    await press("Enter", 2); await sleep(600);
    const m = await js(`window.__sent?.[0]`);
    expect(m && m.files.join() === "notes.txt" && m.to.includes("bruno@example.com") && m.bcc.includes("zoe@example.org"), `sent: ${JSON.stringify(m)}`);
    expect(await js(`document.querySelectorAll("#threads .item").length`) === 0, "draft still listed");
  });
  await test("no subject asks first; an untouched or empty message leaves no draft", async () => {
    await js(`window.__draftSaves = []`);
    await compose(); await press("Escape"); await sleep(200);
    expect(await js(`!document.querySelector(".compose") && window.__draftSaves.length === 0`), "empty message saved");
    await compose(); await type("ana@example.com,"); await click("[data-click=send]"); await sleep(100);
    expect(/without a subject/.test(await js(`document.querySelector(".ask p")?.textContent ?? ""`)), "not asked");
    await click(".ask [data-ask=no]"); await sleep(50);
    expect(await js(`document.activeElement.name`) === "subject", "subject not focused");
    await click("[data-click=compose-discard]"); await sleep(50); await click(".ask [data-ask=yes]"); await sleep(400);
    expect(await js(`document.querySelectorAll("#threads .item").length`) === 0, "discarded draft still listed");
  });
  await test("replying: a draft stays in its conversation, and starting another keeps it", async () => {
    await page(w, h, mobile);
    await clickText(".item", "Q3 planning"); await sleep(700);
    await click(".quick-reply [data-click=reply]"); await sleep(200);
    await click("[data-click=compose-close]"); await sleep(300);
    expect(await js(`!window.__draftSaves`), "an untouched reply was saved");
    await click(".quick-reply [data-click=reply]"); await sleep(200);
    expect(await js(`document.activeElement.name === "body" && document.activeElement.selectionStart === 0`), "cursor not above the quote");
    await type("On my way");
    await js(`document.querySelector("[data-click=compose]").click()`); await sleep(600);
    expect(await js(`document.querySelector("#compose [name=body]").value`) === "", "a new message should be empty");
    await click("[data-click=compose-close]"); await sleep(400);
    expect(await js(`document.querySelector(".draft-card .small")?.textContent.startsWith("On my way")`), "reply lost, or not shown in its conversation");
    await click(".draft-card [data-click=draft-open]"); await sleep(400);
    await click("[data-click=send]"); await sleep(600);
    expect(await js(`window.__sent[0].reply_to_message`) === 3, "no longer a reply");
    expect(await js(`!document.querySelector(".draft-card")`), "draft card stayed after sending");
  });
  await test("forwarding takes the files along, except dangerous ones", async () => {
    await js(`document.querySelector("#msg-3 [data-click=forward], .quick-reply [data-click=forward]").click()`); await sleep(500);
    expect(await js(`document.querySelectorAll(".compose-files .att").length`) === 2, "files not brought along");
    await click("[data-click=compose-close]"); await sleep(300);
    expect(await js(`!document.querySelector(".draft-card")`) && await toastText() !== "Saved to Drafts", "untouched forward saved as a draft");
  });
  if (!mobile) await test("the compose window minimizes, and drops take files", async () => {
    await compose(); await type("x");
    await click("[data-click=compose-min]"); await sleep(50);
    expect(await js(`document.querySelector(".compose").offsetHeight`) < 70, "not minimized");
    await click(".compose header .title"); await sleep(50);
    expect(await js(`document.querySelector(".compose").offsetHeight`) > 300, "not restored");
    await js(`(() => { const d = new DataTransfer(); d.items.add(new File(["hi"], "drop.txt")); document.querySelector("#compose .rcpt-box").dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true })); })()`); await sleep(300);
    expect(await js(`document.querySelector(".compose-files").textContent.includes("drop.txt")`), "dropped file not attached");
  });
  await test("recipients: clicking a field lists people, and stays open to choose several", async () => {
    await page(w, h, mobile); await compose();
    const n = () => js(`document.querySelectorAll("#suggest-to:not([hidden]) li[data-i]").length`);
    expect(await n() === 0, "list open before a click");
    await click("#compose .rcpt[data-field=to] input"); await sleep(250);
    const before = await n();
    expect(before > 4, `only ${before} people listed`);
    for (let i = 0; i < 3; i++) { await click("#suggest-to li"); await sleep(250); }
    expect((await chips("to")).length === 3 && await n() === before - 3, "list closed, or chosen people still listed");
  });
  await test("recipients: bubbles can be put in another order and field", async () => {
    await press("Escape");
    const at = (f, i, dx) => js(`(() => { const r = document.querySelectorAll("#compose .rcpt[data-field=${f}] .rc")[${i}].getBoundingClientRect(); return [r.left + r.width * ${dx}, r.top + r.height / 2]; })()`);
    const drag = async ([x, y], [X, Y]) => {
      const go = (type, x, y) => mobile
        ? send("Input.dispatchTouchEvent", { type: { down: "touchStart", move: "touchMove", up: "touchEnd" }[type], touchPoints: type === "up" ? [] : [{ x, y }] })
        : send("Input.dispatchMouseEvent", { type: { down: "mousePressed", move: "mouseMoved", up: "mouseReleased" }[type], x, y, button: "left", buttons: type === "up" ? 0 : 1, clickCount: 1 });
      await go("down", x, y); if (mobile) await sleep(400);
      await go("move", (x + X) / 2, (y + Y) / 2); await go("move", X, Y); await sleep(50);
      await go("up", X, Y); await sleep(150);
    };
    const [a, b, c] = await chips("to");
    await drag(await at("to", 2, 0.3), await at("to", 0, 0.1));
    expect((await chips("to")).join("|") === [c, a, b].join("|"), `after dragging: ${await chips("to")}`);
    expect(await js(`!document.querySelector(".rc.ghost, .rc.lifted, .ins-before") && document.querySelector("#compose .rcpt[data-field=to] input").value === ""`), "leftovers, or opened for editing");
    await drag(await at("to", 0, 0.3), await js(`(() => { const r = document.querySelector("[data-click=rcpt-show][data-field=cc]").getBoundingClientRect(); return [r.left + 5, r.top + 5]; })()`));
    expect((await chips("cc")).join() === c && (await chips("to")).length === 2, "not moved to Cc");
    await focus("#compose .rcpt[data-field=to] input");
    await press("ArrowLeft", 0, 37); await press("ArrowLeft", 2, 37);
    expect((await chips("to")).join("|") === [b, a].join("|"), "Ctrl+Left didn't move it");
    await js(`document.querySelector("[data-click=compose-close]").click()`); await sleep(400); await openDrafts();
    await click("#threads .item"); await sleep(400);
    expect((await chips("to")).join("|") === [b, a].join("|"), "order not kept in the draft");
    await click("#compose .rcpt[data-field=to] input"); await sleep(300);
    if (process.env.SHOTS) await (await import("node:fs/promises")).writeFile(`${process.env.SHOTS}/${label}-list.png`, Buffer.from((await send("Page.captureScreenshot", {})).result.data, "base64"));
    await press("Escape"); await click("[data-click=compose-close]"); await sleep(200);
  });
  await test("mailto links fill in a message", async () => {
    const m = await js(`import("./js/compose.js").then((c) => c.mailtoFields("mailto:a+b@x.example,c%40x.example?subject=Hi%20you&cc=d@x.example&body=1%0D%0A2"))`);
    expect(m.to === "a+b@x.example,c@x.example" && m.subject === "Hi you" && m.cc === "d@x.example" && m.body === "1\n2", JSON.stringify(m));
  });
}

const part = process.argv[4];
for (const [label, w, h, mobile] of [["desktop", 1280, 860, false], ["phone", 390, 844, true]]) {
  if (process.argv[3] && process.argv[3] !== label) continue;
  console.log(`# ${label}`);
  if (part === "writing") { await writingTests(label, w, h, mobile); continue; }

  await page(w, h, mobile);
  await test("flag in an open conversation changes at once", async () => {
    await clickText(".item", "Q3 planning"); await sleep(800);
    await click("[data-click=conv][data-kind=flag]"); await sleep(100);
    expect(await js(`!!document.querySelector("[data-click=conv][data-kind=unflag]")`), "flag button didn't switch");
  });
  await test("reply buttons have space below them", async () => {
    expect(await js(`parseFloat(getComputedStyle(document.querySelector(".quick-reply")).marginBottom)`) >= 12, "no spacing");
  });
  await test("invitation card: answer, then send it", async () => {
    expect(await js(`!!document.querySelector(".invite")`), "no invitation card");
    expect(await js(`document.querySelector(".invite [data-click=send-rsvp]").disabled`), "send enabled before an answer");
    await click(".invite [data-v=maybe]"); await sleep(300);
    expect(await js(`document.querySelector(".invite .rsvp .on")?.textContent`) === "Maybe", "answer not shown");
    await click(".invite [data-click=send-rsvp]"); await sleep(400);
    expect(/sent to the organizer/.test(await js(`document.querySelector(".toast")?.textContent ?? ""`)), "no confirmation");
  });
  await test("tapping an .ics attachment asks before doing anything", async () => {
    await clickText(".att", "invite.ics"); await sleep(500);
    const opts = await js(`[...document.querySelectorAll(".ask [data-ask]")].map((b) => b.textContent)`);
    expect(opts.includes("Add to calendar") && opts.includes("Save the file to Downloads"), `options: ${opts}`);
    expect(await js(`!!document.querySelector(".ask .ics-list")`), "event not described");
    await click(".ask [data-ask=add]"); await sleep(900);
    expect(await js(`!document.querySelector("#calendar").hidden`), "calendar not shown after adding");
  });

  await page(w, h, mobile);
  const unreadOf = (text) => js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes(${JSON.stringify(text)}))?.classList.contains("unread")`);
  const rect = (text) => js(`(() => { const r = [...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes(${JSON.stringify(text)})).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.width]; })()`);
  const touch = (type, x, y) => send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  // A finger tap on the element matching `sel` (and containing `text`).
  const tap = async (sel, text = "", index = 0) => {
    const [x, y] = await js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((x) => x.textContent.includes(${JSON.stringify(text)}))[${index}]; if (!el) throw new Error("nothing to tap: ${sel.replace(/"/g, "'")} ${text}"); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await touch("touchStart", x, y); await sleep(40); await touch("touchEnd"); await sleep(250);
  };
  await test("read and unread show at once, in the list and the conversation", async () => {
    expect(await unreadOf("Build failed"), "test message should start unread");
    await js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes("Build failed")).querySelector("[data-kind=read]").click()`);
    expect(!(await unreadOf("Build failed")), "list didn't update at once");
    await clickText(".item", "Brand refresh"); await sleep(600);
    await click("[data-click=conv][data-kind=unread]"); await sleep(50);
    expect(await js(`!!document.querySelector("[data-click=conv][data-kind=read]")`), "conversation button didn't switch");
    expect(await unreadOf("Brand refresh"), "list not marked unread at once");
  });
  if (mobile) {
    await page(w, h, mobile);
    await test("press and hold picks; taps add more; delete them together", async () => {
      const before = await js(`document.querySelectorAll("#threads .item").length`);
      const [x, y] = await rect("Cloud Storage");
      await touch("touchStart", x, y); await sleep(700);
      const during = await js(`document.querySelectorAll("#threads .item.picked").length`);
      await touch("touchEnd"); await sleep(400);
      expect(await js(`document.querySelectorAll("#threads .item.picked").length`) === 1, `hold didn't pick (while held: ${during})`);
      expect(await js(`!document.querySelector("#pick-bar").hidden`), "no selection bar");
      await tap("#threads .item", "Pedro Alves");
      await tap("#threads .item", "Lisbon Air");
      expect(await js(`document.querySelector(".pick-count").textContent`) === "3 selected", "taps didn't add");
      await tap("#threads .item", "Lisbon Air");
      expect(await js(`document.querySelector(".pick-count").textContent`) === "2 selected", "tap didn't remove");
      await tap("#pick-bar [data-kind=delete]"); await sleep(400);
      expect(await js(`document.querySelectorAll("#threads .item").length`) === before - 2, "not deleted together");
      expect(await js(`document.querySelector("#pick-bar").hidden`), "bar stayed");
    });
    const swipe = async (x, y, dx, dy = 0) => {
      await touch("touchStart", x, y);
      for (let i = 1; i <= 8; i++) { await touch("touchMove", x + (dx * i) / 8, y + (dy * i) / 8); await sleep(16); }
      await touch("touchEnd"); await sleep(350);
    };
    await test("swipe left opens a tray of actions; a button acts", async () => {
      await page(w, h, mobile);
      const [x, y, width] = await rect("Mum");
      expect(!(await unreadOf("Mum")), "test message should start read");
      const scrollBefore = await js(`document.querySelector("#threads").scrollTop`);
      await swipe(x, y, -width * 0.5, 30);
      expect(await js(`document.querySelector("#threads").scrollTop`) === scrollBefore, "the list scrolled during a sideways swipe");
      const tray = await js(`[...document.querySelectorAll("#threads .item.tray-open .tray-btn")].map((b) => b.textContent.trim())`);
      expect(tray.join("|") === "Unread|Flag|Archive|Delete", `tray: ${tray}`);
      expect(/translateX\(-/.test(await js(`document.querySelector("#threads .item.tray-open .item-body").style.transform`)), "row didn't slide sideways");
      expect(await js(`!document.querySelector("#reader .pane h1")`), "a swipe opened the conversation");
      await tap("#threads .item.tray-open .tray-btn[data-kind=unread]");
      expect(await unreadOf("Mum"), "Unread button didn't act");
      expect(await js(`!document.querySelector("#threads .item.tray-open")`), "tray stayed open");
    });
    await test("a tap elsewhere closes the tray without opening anything", async () => {
      const [x, y, width] = await rect("Mum");
      await swipe(x, y, -width * 0.5);
      await tap("#threads .item", "Mum");
      expect(await js(`!document.querySelector("#threads .item.tray-open")`), "tray stayed open");
      expect(await js(`!document.querySelector("#reader .pane h1")`), "the tap opened the conversation");
    });
    await test("swipe right picks; check boxes show; taps add more", async () => {
      const [x, y, width] = await rect("Pedro Alves");
      await swipe(x, y, width * 0.4);
      expect(await js(`document.querySelectorAll("#threads .item.picked").length`) === 1, "swipe right didn't pick");
      expect(await js(`document.querySelectorAll("#threads .pick-box").length`) === await js(`document.querySelectorAll("#threads .item").length`), "no check box on every row");
      await tap("#threads .item", "Mum");
      expect(await js(`document.querySelector(".pick-count").textContent`) === "2 selected", "tap didn't add");
      await tap("[data-click=pick-clear]");
      expect(await js(`!document.querySelector("#threads .pick-box")`), "check boxes stayed");
    });
    await test("picking a conversation ticks each of its messages; untick one", async () => {
      await page(w, h, mobile);
      const [x, y] = await rect("Q3 planning");
      await touch("touchStart", x, y); await sleep(700); await touch("touchEnd"); await sleep(600);
      const boxes = () => js(`[...document.querySelectorAll("#threads .child .pick-box")].map((b) => b.getAttribute("aria-checked"))`);
      expect((await boxes()).join() === "true,true,true", `children: ${await boxes()}`);
      await tap("#threads .child", "", 1);
      expect((await boxes()).join() === "true,false,true", `after untick: ${await boxes()}`);
      expect(await js(`document.querySelector("#threads .item.sel, #threads .item [aria-checked=mixed]") !== null`), "conversation not shown as partly picked");
      expect(await js(`document.querySelector(".pick-count").textContent`) === "2 messages", await js(`document.querySelector(".pick-count").textContent`));
      await tap("#threads .child", "", 1);
      expect(await js(`document.querySelector(".pick-count").textContent`) === "1 selected", "re-ticking didn't make it whole again");
    });
  } else {
    await test("Ctrl-click picks several; flag them together", async () => {
      await page(w, h, mobile);
      for (const t of ["Cloud Storage", "Lisbon Air"]) await js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes(${JSON.stringify(t)})).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }))`);
      await sleep(100);
      expect(await js(`document.querySelector(".pick-count").textContent`) === "2 selected", "ctrl-click didn't pick");
      await click("#pick-bar [data-kind=flag]"); await sleep(300);
      expect(await js(`[...document.querySelectorAll("#threads .item")].filter((x) => /Cloud Storage|Lisbon Air/.test(x.textContent) && x.querySelector(".flagged")).length`) === 2, "not flagged together");
    });
  }

  await page(w, h, mobile);
  await test("opening a search result shows the message that matched", async () => {
    await js(`(() => { const i = [...document.querySelectorAll("[data-input=search]")].find((x) => x.offsetParent); i.value = "has:pdf 2pm"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await sleep(500);
    await clickText(".item", "Q3 planning"); await sleep(800);
    const hits = await js(`[...document.querySelectorAll("#reader .card.hit")].map((c) => c.id)`);
    expect(hits.length === 1, `hits: ${hits}`);
    expect(await js(`!!document.querySelector("#reader .card.hit .hit-tag")`), "no marker");
    expect(await js(`[...document.querySelectorAll("#reader .card.hit .att.hit")].map((x) => x.textContent).join()`).then((t) => t.includes("agenda.pdf")), "matching attachment not highlighted");
    expect(await js(`document.querySelectorAll("#reader .card.collapsed").length`) === 2, "other messages should stay closed");
  });

  await page(w, h, mobile);
  await test("saving an attachment says so at once, once; a second save asks", async () => {
    await clickText(".item", "Q3 planning"); await sleep(800);
    const chip = `[...document.querySelectorAll("#reader .att")].find((x) => x.textContent.includes("agenda.pdf"))`;
    await js(`${chip}.click()`); await sleep(50);
    expect(await js(`${chip}.classList.contains("busy") && ${chip}.textContent.includes("checking and saving")`), "no feedback while saving");
    await js(`${chip}.click()`); await sleep(320);
    const spinner = `[...document.querySelectorAll("[data-click=activity]")].find((b) => b.offsetParent)`;
    expect(await js(`!!${spinner}`), "no spinner while saving");
    await js(`${spinner}.click()`); await sleep(50);
    expect(/agenda\.pdf/.test(await js(`document.querySelector("#activity:not([hidden])")?.textContent ?? ""`)), "the panel doesn't list the task");
    await sleep(700);
    expect(await js(`!${spinner} && document.querySelector("#activity").hidden`), "spinner or panel stayed after the task ended");
    expect(await js(`window.__saves`) === 1, `saved ${await js("window.__saves")} times`);
    expect(await js(`${chip}.textContent.includes("saved")`), "not shown as saved");
    await js(`${chip}.click()`); await sleep(200);
    expect(/Already saved to/.test(await js(`document.querySelector(".ask p")?.textContent ?? ""`)), "no question before saving again");
    await click(".ask [data-ask='']"); await sleep(100);
    expect(await js(`window.__saves`) === 1, "saved again after Cancel");
  });

  await page(w, h, mobile);
  await test("scrolling to the end asks for older mail", async () => {
    await js(`(() => { const el = document.querySelector("#threads"); el.style.height = "200px"; el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); })()`);
    await sleep(500);
    expect(await js(`!document.querySelector("#threads .older-row")`), "loading row stayed");
    expect(await js(`document.querySelectorAll("#threads .item").length`) > 0, "list emptied");
  });

  await page(w, h, mobile);
  await test("cancelled meetings stay, struck through", async () => {
    await click("[data-mode=calendar]"); await sleep(900);
    const el = `[...document.querySelectorAll("#calendar [data-click=cal-open]")].find((b) => b.textContent.includes("Team offsite"))`;
    expect(await js(`${el}?.classList.contains("cancelled")`), "not shown as cancelled");
    await js(`${el}.click()`); await sleep(400);
    expect(await js(`document.querySelector("#modal .cancelled-tag")?.textContent`) === "Cancelled", "editor doesn't say cancelled");
    await sleep(200);
    const links = await js(`[...document.querySelectorAll("#modal .ev-source strong")].map((x) => x.textContent)`);
    expect(links.join() === "Invitation,Cancellation", `links to the mail: ${links}`);
    await js(`document.querySelectorAll("#modal .ev-source")[1].click()`); await sleep(900);
    expect(await js(`!document.querySelector("#reader .card.focus")?.id.endsWith("-2") === false`), "the cancellation email isn't the one opened");
    expect(await js(`document.querySelector("#calendar").hidden`), "didn't switch to mail");
  });
  await test("small month marks days with events", async () => {
    await click("[data-mode=calendar]"); await sleep(1000);
    expect(await js(`document.querySelectorAll(".mini-grid .busy").length`) > 0, "no marked days");
  });
  await test("remove one date of a series, then the whole series", async () => {
    await clickText("button", "Month"); await sleep(700);
    const count = () => js(`[...document.querySelectorAll("[data-click=cal-open]")].filter((b) => b.textContent.includes("Weekly design review")).length`);
    const before = await count();
    expect(before >= 2, `series not shown (${before})`);
    await clickText("[data-click=cal-open]", "Weekly design review"); await sleep(400);
    await click("[data-click=ev-delete]"); await sleep(300);
    await click(".ask [data-ask=one]"); await sleep(700);
    expect(await count() === before - 1, "one date not removed");
    await clickText("[data-click=cal-open]", "Weekly design review"); await sleep(400);
    await click("[data-click=ev-delete]"); await sleep(300);
    await click(".ask [data-ask=all]"); await sleep(700);
    expect(await count() === 0, "series not removed");
  });

  await page(w, h, mobile);
  await test("contacts: letter jump and deleting any contact", async () => {
    await click("[data-mode=contacts]"); await sleep(800);
    await click(".ct-letter"); await sleep(300);
    expect(await js(`document.querySelectorAll(".ct-jumper .on").length`) > 0, "no letters to jump to");
    await click(".ct-jumper .on[data-letter=B]"); await sleep(300);
    expect(await js(`!document.querySelector(".ct-jumper")`), "jumper didn't close");
    const n = await js(`document.querySelectorAll(".ct-item").length`);
    await clickText(".ct-item", "Bob Stone"); await sleep(300); // a synced, read-only contact
    await click("[data-click=ct-delete]"); await sleep(300);
    expect(/won't come back/.test(await js(`document.querySelector(".ask p").textContent`)), "synced deletion not explained");
    await click(".ask [data-ask=yes]"); await sleep(500);
    expect(await js(`document.querySelectorAll(".ct-item").length`) === n - 1, "not deleted");
  });
  await test("contacts: a contact's conversations, opened in mail", async () => {
    await page(w, h, mobile);
    await click("[data-mode=contacts]"); await sleep(800);
    await clickText(".ct-item", "Ana Souza"); await sleep(600);
    const rows = await js(`[...document.querySelectorAll(".ct-thread")].map((b) => b.textContent.replace(/\\s+/g, " ").trim())`);
    expect(rows.length >= 1 && rows.some((r) => r.includes("Q3 planning")), `conversations: ${rows}`);
    expect(await js(`!document.querySelector(".ct-threads")?.textContent.includes("Loading")`), "still loading");
    const bar = await js(`(() => { const r = document.querySelector(".ct-detail .toolbar").getBoundingClientRect(), d = document.querySelector(".ct-detail").getBoundingClientRect(); return [r.left - d.left, d.right - r.right]; })()`);
    expect(Math.abs(bar[0]) < 1 && Math.abs(bar[1]) < 1, `contact bar doesn't span the width: gaps ${bar}`);
    await click(".ct-thread"); await sleep(1000);
    expect(await js(`document.querySelector("[data-mode=mail]").classList.contains("on") || document.body.dataset.mode === "mail" || !document.querySelector("#contacts")?.offsetParent`), "didn't switch to mail");
    expect(/Q3 planning/.test(await js(`document.querySelector("#reader").textContent`)), "conversation not opened");
    // Back returns to Ana, not to the inbox; Back again closes Ana.
    await js(`window.carteiroBack()`); await sleep(1000);
    expect(await js(`!document.querySelector("#contacts").hidden`), "Back didn't return to contacts");
    expect(await js(`document.querySelector(".ct-card h1")?.textContent`) === "Ana Souza", "contact not open after Back");
    expect(await js(`!document.querySelector(".app").classList.contains("has-sel")`), "conversation still open");
    await js(`window.carteiroBack()`); await sleep(600);
    expect(await js(`!document.querySelector(".ct-card")`), "second Back didn't close the contact");
    // A conversation opened in mail itself still goes back to the list.
    await click("[data-mode=mail]"); await sleep(600);
    await js(`document.querySelector("#threads [data-click=thread]").click()`); await sleep(800);
    await js(`window.carteiroBack()`); await sleep(600);
    expect(await js(`document.querySelector("#contacts").hidden`), "Back from a mail conversation left mail");
  });

  await test("holding a message's header lists its people; each opens their contact", async () => {
    await page(w, h, mobile);
    await js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes("Q3 planning")).click()`); await sleep(1200);
    const head = "#reader article.card:not(.collapsed) .msg-head .who";
    const [x, y] = await js(`(() => { const r = document.querySelector(${JSON.stringify(head)}).getBoundingClientRect(); return [r.left + 20, r.top + 8]; })()`);
    const hold = async () => {
      if (mobile) { await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await sleep(700); await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
      else { await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }); await sleep(700); await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }); }
      await sleep(400);
    };
    const openCards = () => js(`document.querySelectorAll("#reader article.card:not(.collapsed)").length`);
    const before = await openCards();
    await hold();
    const groups = await js(`[...document.querySelectorAll(".people-sheet h3")].map((h) => h.textContent)`);
    expect(JSON.stringify(groups) === '["From","To","Cc"]', `groups: ${groups}`);
    expect(await openCards() === before, "holding folded the message");
    const people = await js(`[...document.querySelectorAll(".people-sheet .person")].map((b) => b.dataset.email)`);
    expect(people.join() === "ana@example.com,demo@example.com,bruno@example.com,facilities@example.org", `people: ${people}`);
    // Someone not in contacts: a new contact, filled in.
    await click(".people-sheet [data-email='facilities@example.org']"); await sleep(600);
    expect(await js(`document.querySelector("#modal [name=emails]")?.value`) === "facilities@example.org", "new contact not filled in");
    await click("#modal [data-click=modal-close]"); await sleep(300);
    // A contact: opened; Back returns to the email.
    await hold();
    await click(".people-sheet [data-email='ana@example.com']"); await sleep(1200);
    expect(await js(`!document.querySelector("#contacts").hidden && document.querySelector(".ct-card h1")?.textContent === "Ana Souza"`), "Ana's contact not opened");
    await js(`window.carteiroBack()`); await sleep(1000);
    expect(await js(`document.querySelector("#contacts").hidden && /Q3 planning/.test(document.querySelector("#reader").textContent)`), "Back didn't return to the email");
    // The same list from the message's ⋯ menu.
    await click("#reader article.card:not(.collapsed) [data-click=msg-menu]"); await sleep(300);
    await click("#reader .menu [data-click=people]"); await sleep(400);
    expect(await js(`document.querySelectorAll(".people-sheet .person").length`) === 4, "⋯ menu didn't list the people");
    await click("#modal [data-click=modal-close]"); await sleep(300);
    // A quick tap still folds it.
    await click(head); await sleep(400);
    expect(await openCards() === before - 1, "a quick tap no longer folds");
  });
  await test("a saved attachment can be opened; long paths wrap", async () => {
    await page(w, h, mobile);
    await js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes("Q3 planning")).click()`); await sleep(1200);
    await click("[data-click=save-att][data-index='0']"); await sleep(1500);
    await click("[data-click=save-att][data-index='0']"); await sleep(400);
    const buttons = await js(`[...document.querySelectorAll(".ask [data-ask]")].map((b) => b.textContent.trim())`);
    expect(buttons[0] === "Open" && buttons.includes("Save another copy"), `choices: ${buttons}`);
    const fits = await js(`(() => { const p = document.querySelector(".ask p"); return p.scrollWidth <= p.clientWidth + 1 && getComputedStyle(p).overflowWrap === "anywhere"; })()`);
    expect(fits, "the path runs past the dialog");
    await click(".ask [data-ask=open]"); await sleep(300);
    const opened = await js(`window.__opened ?? []`);
    expect(opened.length === 1 && /comments_0\.pdf$/.test(opened[0]), `opened: ${opened}`);
    expect(await js(`!document.querySelector(".ask")`), "dialog closed");
  });
  await test("find in a conversation: Ctrl+F or the button, opens matching messages, steps", async () => {
    await page(w, h, mobile);
    await js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes("Q3 planning")).click()`); await sleep(1200);
    const collapsedBefore = await js(`document.querySelectorAll("#reader article.card.collapsed").length`);
    if (mobile) await click("#reader [data-click=find-open]");
    else await js(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }))`);
    await sleep(300);
    expect(await js(`!document.querySelector("#reader .findbar").hidden && document.activeElement?.matches("#reader .findbar input")`), "find bar not open and focused");
    await js(`(() => { const i = document.querySelector("#reader .findbar input"); i.value = "thursday"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`); await sleep(900);
    const r = await js(`({ count: document.querySelector("#reader .find-count")?.textContent, hits: document.querySelectorAll("#reader mark.find-hit").length, current: document.querySelectorAll("#reader mark.find-hit.current").length })`);
    expect(collapsedBefore > 0, "test needs a collapsed message");
    expect(r.hits === 2 && r.current === 1 && r.count === "1 of 2", `two Thursdays, in collapsed messages: ${JSON.stringify(r)}`);
    await js(`document.querySelector("#reader .findbar input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`); await sleep(200);
    expect(await js(`document.querySelector("#reader .find-count").textContent`) === "2 of 2", "Enter goes to the next");
    await js(`document.querySelector("#reader .findbar input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }))`); await sleep(200);
    expect(await js(`document.querySelector("#reader .find-count").textContent`) === "1 of 2", "Shift+Enter goes back");
    await js(`(() => { const i = document.querySelector("#reader .findbar input"); i.value = "zebra"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`); await sleep(500);
    expect(await js(`document.querySelector("#reader .find-count").textContent`) === "No matches", "no matches said");
    await js(`document.querySelector("#reader .findbar input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`); await sleep(200);
    expect(await js(`document.querySelector("#reader .findbar").hidden && !document.querySelector("#reader mark.find-hit")`), "Esc closes and clears");
  });
  await test("find reaches inside HTML mail; dark mode darkens its frame", async () => {
    await page(w, h, mobile);
    await js(`localStorage.setItem("carteiro.theme", "dark")`);
    await page(w, h, mobile);
    await js(`[...document.querySelectorAll("#threads .item")].find((x) => x.textContent.includes("Porto")).click()`); await sleep(1200);
    for (let i = 0; i < 3 && await js(`!!document.querySelector("#reader article.card.collapsed")`); i++) { await js(`document.querySelector("#reader article.card.collapsed .msg-head").click()`); await sleep(800); }
    expect(await js(`document.querySelector("#reader iframe.mailbody")?.classList.contains("dark")`), "the mail frame isn't darkened");
    expect(await js(`getComputedStyle(document.querySelector("#reader iframe.mailbody")).filter.includes("invert")`), "no invert on the frame");
    await click("#reader [data-click=find-open]"); await sleep(200);
    await js(`(() => { const i = document.querySelector("#reader .findbar input"); i.value = "passport"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`); await sleep(900);
    const inFrame = await js(`[...document.querySelectorAll("#reader iframe.mailbody")].reduce((n, f) => n + f.contentDocument.querySelectorAll("mark.find-hit").length, 0)`);
    expect(inFrame === 1, `match inside the mail's frame: ${inFrame}`);
    expect(await js(`document.querySelector("#reader .find-count").textContent`) === "1 of 1", "counted");
    await js(`localStorage.removeItem("carteiro.theme")`);
  });
  await test("calendar: opening it doesn't reread every invitation; the sync button does", async () => {
    await page(w, h, mobile);
    await js(`window.__calendarSyncs = []`);
    await click("[data-mode=calendar]"); await sleep(1000);
    expect(JSON.stringify(await js(`window.__calendarSyncs`)) === "[false]", `opening: ${JSON.stringify(await js(`window.__calendarSyncs`))}`);
    await click("[data-click=cal-sync]"); await sleep(1000);
    expect(JSON.stringify(await js(`window.__calendarSyncs`)) === "[false,true]", `button: ${JSON.stringify(await js(`window.__calendarSyncs`))}`);
  });
  await page(w, h, mobile);
  await test("settings: four sections, swiped and tapped", async () => {
    await js(`document.querySelector("[data-click=settings]").click()`); await sleep(1000);
    const titles = await js(`[...document.querySelectorAll("#modal .pivot-titles button")].map((b) => b.textContent)`);
    expect(titles.join("|") === "general|security & privacy|your data|about", `titles: ${titles}`);
    await js(`(() => { const p = document.querySelector("#modal .pivots"); p.scrollTo({ left: p.clientWidth, behavior: "instant" }); })()`); await sleep(400);
    expect(await js(`document.querySelector("#modal .pivot-titles .on").textContent`) === "security & privacy", "swipe didn't change section");
    await click("[data-click=pivot][data-k=about]"); await sleep(800);
    expect(await js(`document.querySelector("#modal .pivot-titles .on").textContent`) === "about", "tap didn't change section");
    expect(await js(`!document.querySelector("#modal [name=g-id]")`), "OAuth fields still there");
    expect(await js(`document.querySelectorAll("#modal [name=work-day]:checked").length`) === 5, "working days not Mon-Fri");
  });
  await test("settings: arrows and swipes wrap around", async () => {
    const on = () => js(`document.querySelector("#modal .pivot-titles .on").textContent`);
    await click("[data-click=pivot][data-k=about]"); await sleep(800);
    await js(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`); await sleep(800);
    expect(await on() === "general", `right from the last: ${await on()}`);
    await js(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))`); await sleep(800);
    expect(await on() === "about", `left from the first: ${await on()}`);
    if (!mobile) return;
    const [x, y, wd] = await js(`(() => { const r = document.querySelector("#modal .pivots").getBoundingClientRect(); return [r.left + r.width / 2, r.top + 120, r.width]; })()`);
    const swipe = async (dx) => {
      await touch("touchStart", x, y);
      for (let i = 1; i <= 8; i++) { await touch("touchMove", x + (dx * i) / 8, y); await sleep(16); }
      await touch("touchEnd"); await sleep(900);
    };
    await swipe(-wd * 0.6);
    expect(await on() === "general", `swipe past the last: ${await on()}`);
    await swipe(wd * 0.6);
    expect(await on() === "about", `swipe back from the first: ${await on()}`);
  });
  await test("commands sent before the app is ready wait for it", async () => {
    const r = await js(`(async () => {
      const { invokeWhenReady } = await import("./js/api.js");
      const noWait = async () => {};
      let calls = 0;
      const early = async () => { if (++calls < 4) throw "state not managed for field \`state\` on command \`list_accounts\`"; return ["ok"]; };
      const value = await invokeWhenReady("list_accounts", {}, early, noWait);
      let other = null;
      try { await invokeWhenReady("x", {}, async () => { throw "wrong password"; }, noWait); } catch (e) { other = String(e); }
      let tries = 0, gaveUp = null;
      try { await invokeWhenReady("x", {}, async () => { tries++; throw "state not managed"; }, noWait); } catch (e) { gaveUp = String(e); }
      return { value, calls, other, tries, gaveUp };
    })()`);
    expect(JSON.stringify(r.value) === '["ok"]' && r.calls === 4, `retried until ready: ${JSON.stringify(r)}`);
    expect(r.other === "wrong password", "other errors aren't retried");
    expect(/state not managed/.test(r.gaveUp) && r.tries > 10 && r.tries < 200, `gives up after half a minute: ${r.tries} tries`);
  });
  await test("settings: closing the window is a choice, tray by default", async () => {
    if (mobile) return; // phones have no tray: the choice isn't shown
    await click("[data-click=pivot][data-k=general]"); await sleep(800);
    const saved = () => js(`import("./js/api.js").then(({ api }) => api.getSettings()).then((s) => s.close_to_tray)`);
    expect(await js(`document.querySelector("#modal [name=close-action][value=tray]").checked`), "tray isn't the default");
    expect(await saved() === true, "default not saved as tray");
    await click("#modal [name=close-action][value=quit]"); await sleep(400);
    expect(await saved() === false, "choosing Quit wasn't saved");
    await click("#modal [name=close-action][value=tray]"); await sleep(400);
    expect(await saved() === true, "choosing the tray again wasn't saved");
  });
  await test("settings: about has the logo and links, text sizes are roomy", async () => {
    await click("[data-click=pivot][data-k=about]"); await sleep(800);
    expect(await js(`!!document.querySelector("#modal .about-head img[src='logo.svg']")?.naturalWidth`), "no logo");
    const urls = await js(`[...document.querySelectorAll("#modal .about [data-click=open-url]")].map((b) => b.dataset.url)`);
    expect(urls.includes("https://github.com/Gabrielcarvfer/carteiro"), `no repository link: ${urls.slice(0, 6)}`);
    expect(urls.some((u) => u.endsWith("/issues")), "no issues link");
    const pad = await js(`(() => { const s = getComputedStyle(document.querySelector("#modal .text-size .day span")); return [parseFloat(s.paddingLeft), parseFloat(s.paddingTop)]; })()`);
    expect(pad[0] >= 16 && pad[1] >= 8, `text size buttons cramped: ${pad}`);
  });
  await test("sign-in buttons hidden when the build has no app IDs", async () => {
    expect(await js(`document.body.classList.contains("no-google") && document.body.classList.contains("no-microsoft")`), "not hidden");
  });
  if (part !== "others") await writingTests(label, w, h, mobile);
}

if (errors.length) { failed++; console.log(`FAIL page errors:\n     ${errors.join("\n     ")}`); }
proc.kill();
server.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
