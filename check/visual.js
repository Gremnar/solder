// @ts-nocheck
"use strict";
// Real Chromium webview, real parent edit and Undo. Only the provider, consent and user actions are scripted.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const dir = process.env.SOLDER_CHECK_DIR;
const log = line => fs.appendFileSync(path.join(dir, "visual.log"), line + "\n");
const check = (ok, name) => log((ok ? "PASS " : "FAIL ") + name);
async function until(fn, ms = 14000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !fn()) await new Promise(resolve => setTimeout(resolve, 80));
  if (!fn()) throw new Error("Timed out waiting for " + fn);
}

// Runs inside the real webview. Synthetic pointers need capture emulation, but
// layout, event handlers, overlay geometry and the final draft are all real.
function selectionLayout() {
  const get = id => document.getElementById(id);
  const canvas = get("view"), mark = get("mark"), status = get("status");
  const guide = status.textContent;
  document.body.style.cssText = 'box-sizing:content-box;font:13px "Segoe UI",sans-serif';
  let capture;
  canvas.setPointerCapture = id => { capture = id; };
  canvas.hasPointerCapture = id => capture === id;
  const key = (key, shiftKey = false) => canvas.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, cancelable: true }));
  const widths = [200, 260, 320, 540, 1024, 1400];
  for (const width of widths) {
    const assert = (ok, what) => { if (!ok) throw Error(width + "px " + what); };
    document.body.style.width = width + "px";
    status.textContent = guide;
    const box = canvas.getBoundingClientRect();
    const stable = action => {
      const now = canvas.getBoundingClientRect();
      assert(now.top === box.top && now.left === box.left && now.width === box.width && now.height === box.height,
        action + " moved the canvas by " + (now.top - box.top) + "px");
      assert(status.clientHeight >= status.scrollHeight && status.clientWidth >= status.scrollWidth, action + " clipped status");
    };
    const area = () => {
      const r = mark.getBoundingClientRect();
      return [r.left - box.left, r.top - box.top, r.width, r.height].map(n => Math.round(n * canvas.width / box.width));
    };
    assert(guide.includes("Drag") && guide.includes("Shift") && status.getAttribute("role") === "status"
      && canvas.getAttribute("aria-describedby") === status.id && status.getBoundingClientRect().height, "guidance");
    assert(box.width === Math.min(width, canvas.width), "canvas fit");
    for (const id of ["inspect", "draft"]) {
      const button = get(id).getBoundingClientRect();
      assert(button.width > 20 && button.height > 0 && button.left >= box.left && button.right <= box.left + width, id + " fit");
    }
    for (const direction of [1, -1]) {
      const x = box.left + 100, y = box.top + 60;
      const pointer = (type, dx, dy) => canvas.dispatchEvent(new PointerEvent(type, { isPrimary: true, pointerId: 7,
        button: 0, clientX: x + dx, clientY: y + dy }));
      pointer("pointerdown", 0, 0);
      stable("pointerdown");
      assert(mark.hidden, "new drag clears the old mark");
      pointer("pointermove", 15 * direction, 10 * direction);
      stable("pointermove");
      const r = mark.getBoundingClientRect();
      const near = (a, b) => Math.abs(a - b) <= 1.02; // inclusive canvas pixels
      assert(!mark.hidden && near(r.left, x + Math.min(0, 15 * direction)) && near(r.top, y + Math.min(0, 10 * direction))
        && near(r.width, 15) && near(r.height, 10), "drag geometry " + [r.left - x, r.top - y, r.width, r.height]);
      pointer("lostpointercapture", 0, 0);
    }
    key("Escape");
    stable("Clear");
    assert(mark.hidden, "Escape");
    for (const modifier of ["ctrlKey", "altKey", "metaKey"]) {
      const e = new KeyboardEvent("keydown", { key: "ArrowLeft", [modifier]: true, cancelable: true });
      assert(canvas.dispatchEvent(e) && mark.hidden, modifier + " shortcut intercepted");
    }
    capture = null;
    canvas.style.width = "0";
    canvas.dispatchEvent(new PointerEvent("pointerdown", { isPrimary: true, pointerId: 7, button: 0 }));
    assert(!capture && mark.hidden, "zero-width start");
    canvas.style.width = "";
    canvas.dispatchEvent(new PointerEvent("pointerdown", { isPrimary: true, pointerId: 7, button: 0 }));
    canvas.style.height = "0";
    canvas.dispatchEvent(new PointerEvent("pointermove", { isPrimary: true, pointerId: 7 }));
    assert(mark.hidden && !status.textContent.includes("NaN"), "zero-height move");
    canvas.style.height = "";
    get("draft").click();
    stable("empty draft");
    key("ArrowRight"); key("ArrowDown"); key("ArrowRight", true); key("ArrowUp", true); key("a");
    stable("keyboard");
    assert(!mark.hidden && area().join() === "8,8,136,88", "keyboard area " + area());
    key("Escape");
  }
  key("ArrowRight");
  document.querySelector("details").open = true;
  const passage = get("text");
  if (!passage.readOnly || !get(passage.getAttribute("aria-labelledby"))) throw Error("Unlabelled page text");
  passage.focus();
  if (passage.selectionStart || passage.selectionEnd) throw Error("Page text opens at the end");
  for (const end of [true, false]) {
    const e = new KeyboardEvent("keydown", { key: end ? "End" : "Home", ctrlKey: true, cancelable: true });
    passage.dispatchEvent(e);
    const caret = end ? passage.value.length : 0;
    if (!e.defaultPrevented || document.activeElement !== passage || passage.selectionStart !== caret
      || passage.selectionEnd !== caret) throw Error("Page text lost its caret");
  }
  passage.select();
  if (passage.selectionStart !== 0 || passage.selectionEnd !== passage.value.length
    || !/ColA\s+ColB\s+Save\s+Cancel/.test(passage.value)) throw Error("Page text selection or block separators");
  passage.setSelectionRange(0, passage.value.indexOf("caption") + "caption".length);
  passage.dispatchEvent(new Event("select"));
  canvas.focus();
  if (!status.textContent.includes("Page text included") || !status.textContent.includes("Area at"))
    throw Error("Both selections must stay visible after focus moves");
  key("ArrowRight");
  key("ArrowLeft");
  if (!status.textContent.includes("Page text included") || status.getBoundingClientRect().top < -1)
    throw Error("Keyboard readout went off screen");
  const details = passage.closest("details");
  details.open = false;
  details.dispatchEvent(new Event("toggle"));
  if (status.textContent.includes("Page text included") || !status.textContent.includes("Area at"))
    throw Error("Closing Page text must omit its selection and keep the area");
  details.open = true;
  details.dispatchEvent(new Event("toggle"));
  get("draft").focus();
  if (!status.textContent.includes("Page text included")) throw Error("Pending passage missing at the button");
  get("draft").click();
  return widths;
}

// Sample the model-bound PNG independently of the renderer, reversing all five PNG filters.
function pixel(bytes, x = 0, y = 0) {
  if (bytes[24] !== 8 || bytes[25] !== 6) throw new Error("Unexpected pixel format");
  const data = [];
  for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at) + 12) {
    if (bytes.toString("ascii", at+4, at+8) === "IDAT") data.push(bytes.subarray(at+8, at+8+bytes.readUInt32BE(at)));
  }
  const raw = zlib.inflateSync(Buffer.concat(data)), stride = bytes.readUInt32BE(16)*4+1;
  for (let row = 0; row <= y; row++) {
    const start = row * stride, filter = raw[start];
    for (let i = start + 1; i <= start + 4*(x+1); i++) {
      const a = i > start+4 ? raw[i-4] : 0, b = row ? raw[i-stride] : 0;
      const c = row && i > start+4 ? raw[i-stride-4] : 0;
      const da = Math.abs(b-c), db = Math.abs(a-c), dc = Math.abs(a+b-2*c);
      const paeth = da <= db && da <= dc ? a : db <= dc ? b : c;
      raw[i] += [0, a, b, (a+b)>>1, paeth][filter];
    }
  }
  const p = y * stride + x*4 + 1;
  return raw.subarray(p, p+3).toString("hex");
}

exports.run = async () => {
  log("=== visual");
  let panel;
  const cfg = vscode.workspace.getConfiguration("solder");
  const prior = ["readOnly", "promptCaching"].map(key => [key, cfg.inspect(key)?.globalValue]);
  try {
    const ext = vscode.extensions.getExtension("gremnar.solder");
    await ext.activate();
    check((await vscode.commands.getCommands(true)).includes("solder.preview.inspect"), "inspect command registered");
    const root = ext.extensionPath;
    const { SolderPanel } = require(path.join(root, "src/panel.js"));
    const { routeKey } = require(path.join(root, "src/visual.js"));
    await cfg.update("readOnly", false, vscode.ConfigurationTarget.Global);
    await cfg.update("promptCaching", "on", vscode.ConfigurationTarget.Global);
    panel = new SolderPanel({
      secrets: { get: async () => "", store: async () => {}, delete: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
      subscriptions: [], extension: ext, extensionUri: ext.extensionUri,
      globalStorageUri: vscode.Uri.file(path.join(dir, "gs-visual")),
    });
    panel.refreshModels = async () => {};
    panel.chat.model = "model-a";
    panel.chat.titleSource = "user";
    const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const full = path.join(ws, "visual.html");
    const article = path.join(ws, "article.html");
    fs.writeFileSync(article, "<!doctype html><body><p>Sample passage</p><script>" +
      "getSelection().selectAllChildren(document.querySelector('p'))</script></body>");
    panel.attachPaste("existing draft");
    let loaded = false;
    const clean = panel.preview.onClean;
    panel.preview.onClean = info => { loaded = true; clean(info); };
    await panel.openPreviewFile(article);
    await until(() => loaded || panel.preview.currentErrors());
    panel.preview.onClean = clean;
    await panel.addPreviewSelection();
    check(panel.attachments.length === 2 && panel.attachments[0].text === "existing draft"
      && panel.attachments[1].text.endsWith("article.html\nSample passage") && !panel.chat.messages.length,
      "Live Preview selection appends a contextual draft chip without sending");
    panel.attachments = [];
    const original = "<!doctype html><style>body{margin:0}main{height:100px;background:#d02030}</style><main></main><h1>Heading</h1><p>caption</p>" +
      "<table><tr><th>ColA</th><th>ColB</th></tr></table><button>Save</button><button>Cancel</button>";
    fs.writeFileSync(full, original);
    const requests = [];
    const endpoint = "https://example.invalid/v1/chat/completions";
    panel.models = [{ name: "A", id: "model-a", vision: true, route: routeKey(endpoint, "model-a") }];
    const client1 = { endpoint, reply: async ({ model, messages, beforeSend }) => {
      beforeSend();
      requests.push(messages);
      const images = messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === "image_url") : []);
      const colors = images.map(p => pixel(Buffer.from(p.image_url.url.split(",")[1], "base64")));
      check(model === "model-a" && colors.join() === (requests.length === 1 ? "d02030" : "d02030,209050"),
        "scripted provider sees expected pixels on request " + requests.length + " (" + colors + ")");
      if (requests.length === 1 && colors[0] === "d02030") return { content: "", calls: [
        { id: "edit", name: "edit_file", arguments: JSON.stringify({ path: process.platform === "win32" ? "Visual.html" : "visual.html", old_text: "#d02030", new_text: "#209050" }) },
        { id: "read", name: "read_file", arguments: JSON.stringify({ path: "visual.html" }) },
      ] };
      return { content: "Done", calls: [] };
    } };
    panel.client = () => client1;
    panel.openVisualPreview(full);
    check(!panel.preview._dismissed.has(article.toLowerCase()), "switching Live to Static leaves Live auto-open enabled");
    const view = panel.preview.visual;
    if (!view) throw new Error("Static Preview did not open");
    await until(() => view.frame?.bytes);
    const frame = view.frame;
    check(pixel(frame.bytes) === "d02030", "HTML and CSS render a red rectangle");
    check(!view.panel.webview.options.localResourceRoots.length && !/ColA|<p>caption<\/p>/.test(view.panel.webview.html),
      "static HTML isolated with empty resource roots and no page markup");
    // Append the test to the end of the renderer, after it has registered its handlers.
    let layout;
    const events = [];
    const observer = view.panel.webview.onDidReceiveMessage(msg => {
      if (msg.type === "layout") layout = msg;
      else events.push(msg.type);
    });
    view.panel.webview.html = view.panel.webview.html.replace(/\}\)\(\);\s*<\/script>/, `
      try { api.postMessage({ type: "layout", widths: (${selectionLayout})() }); }
      catch (e) { api.postMessage({ type: "layout", error: e.message }); }
    })();</script>`);
    await until(() => layout);
    observer.dispose();
    if (layout.error) throw Error(layout.error);
    check(layout.widths.join() === "200,260,320,540,1024,1400", "stable drags, zero-size refusal, Clear and keyboard shortcuts at " + layout.widths);
    check(events.join() === "frame,draft" && !view.grant && !requests.length, "only one deliberate draft, no automatic inspection or Send");
    await until(() => panel.attachments.length > 0);
    check(panel.attachments[0].text.includes("(8, 0) 128×96") && !requests.length,
      "keyboard selection uses canvas coordinates and waits for Send");
    check(/Heading\s+caption$/.test(panel.attachments[0].text), "read-only Page text keeps only the selected passage across focus changes");
    panel.attachments = [];
    view.consent = async () => false;
    await view.stage(frame, { type: "inspect" });
    check(!panel.attachments.length && !requests.length, "decline stores no image and sends nothing");
    view.consent = async () => true;
    await view.stage(frame, { type: "inspect", rect: [2,4,60,30], text: "caption" });
    const marked = panel.attachments.map(a => a.id);
    check(marked.length === 2 && panel.attachments[1].text.includes("caption") && !requests.length, "selection and image wait for Send");
    const savedView = panel.view;
    let chips;
    panel.view = { visible: true, webview: { postMessage(msg) { if (msg.type === "state") chips = msg.attachments; return Promise.resolve(true); } } };
    panel.attachments.unshift({ id: "large", kind: "paste", lines: 1, name: "large", text: "x".repeat(panel.inlineLimit()) });
    panel.post();
    check(chips[1].visual && chips[1].image && !chips[1].later && chips[2].visual && chips[2].overLimit && !chips[2].byPath,
      "inspection has no later-turn charge and an oversized selection cannot become a path");
    panel.attachments.shift();
    panel.view = savedView;
    await panel.send({ text: "unrelated" });
    check(!requests.length && panel.attachments.length === 2, "unrelated actions cannot send the inspection");
    await panel.onMessage({ type: "send", text: "Check the color and revise it to green.", chatId: panel.chat.id, visualIds: marked });
    await until(() => !panel.isChatBusy());
    if (panel.error) log("FAIL " + panel.error.message);
    check(requests.length === 2 && JSON.stringify(requests[0]) === JSON.stringify(requests[1].slice(0,requests[0].length)),
      "two requests with append-only prefix");
    check(requests[1]?.slice(-3).map(m => m.role).join() === "tool,tool,user" && view.frame.token !== frame.token,
      "one fresh frame after all tool results");
    check(panel.change("edit")?.backup && !JSON.stringify(panel.chat).includes("data:image/") && !view.urls.size
      && !panel.chat.messages.some(m => m.meta?.images || m.meta?.attachments) && !fs.existsSync(panel.imagesFolder()),
      "parent Review backup retained without durable Preview images or attachment references");
    await panel.undo("edit");
    await until(() => view.frame?.bytes && pixel(view.frame.bytes) === "d02030");
    check(fs.readFileSync(full, "utf8") === original && requests.length === 2, "parent Undo restores red without another request");
    panel.preview.close();
    check(await panel.preview.onFileChanged(full, { bySolder: true, autoOpen: true }), "host close allows later Live auto-open");
    const svg = path.join(ws, "visual.svg");
    fs.writeFileSync(svg, '<svg width="1024" height="768"><rect width="1024" height="768" fill="#0088ee"/></svg>');
    panel.openVisualPreview(svg);
    const next = panel.preview.visual;
    await until(() => next.frame?.bytes);
    check(pixel(next.frame.bytes) === "0088ee", "blue SVG fills the canvas");
    fs.writeFileSync(svg, "<svg><script>throw Error('unsafe')</script></svg>");
    check(!await next.reload() && !next.frame, "unsupported script refuses the frame instead of reusing old pixels");
    check(requests.length === 2, "no auto-send across reloads");

    // Compare known source geometry and colors to the real bytes at the provider boundary.
    let delivery;
    const client2 = { endpoint, reply: async ({ messages, beforeSend }) => {
      beforeSend();
      const images = messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.image_url) : []);
      if (images.length === 1) delivery = Buffer.from(images[0].image_url.url.split(",")[1], "base64");
      return { content: "Checked", calls: [] };
    } };
    panel.client = () => client2;
    async function compare(name, file, source, samples, command) {
      fs.writeFileSync(file, source);
      panel.openVisualPreview(file);
      const v = panel.preview.visual;
      await until(() => v.frame?.bytes);
      v.consent = async () => true;
      await v.stage(v.frame, { type: "inspect" });
      delivery = null;
      await panel.onMessage({ type: "command", name: command, arg: "", draftId: name, chatId: panel.chat.id,
        visualIds: panel.attachments.map(a => a.id) });
      await until(() => !panel.isChatBusy());
      const colors = samples.map(([x,y]) => delivery && pixel(delivery, x,y));
      check(delivery?.equals(v.frame.bytes) && samples.every((sample,i) => sample[2] === colors[i])
        && panel.chat.messages.at(-2)?.meta?.readOnlyTurn, name + " via /" + command + " (" + colors + ")");
    }
    await compare("HTML root attributes, inline background, inert comments and data", full,
      '<!doctype html><html class="dark" dir="rtl" data-theme="night" style="background:#102030">' +
      '<style>/* url(old.png) @import */ body{margin:0}main{height:100px;background:#dd2222}' +
      'html.dark[dir=rtl][data-theme=night] main{background:#00cc44}</style>' +
      '<main one="1" title="See url(doc)" aria-label="url(help)" data-note="url(ref)"></main></html>',
      [[10,10,"00cc44"],[10,500,"102030"]], "plan");
    await compare("Short body background fills viewport", full,
      '<!doctype html><style>body{margin:0;background:#112233}main{height:100px;background:#dd2222}</style><main></main>',
      [[10,10,"dd2222"],[10,500,"112233"]], "review");
    await compare("Portrait SVG keeps both edges", svg,
      '<svg width="1024" height="2048" viewBox="0 0 1024 2048"><rect width="1024" height="2048" fill="#002244"/>' +
      '<rect width="128" height="128" fill="#ff2200"/><rect x="896" y="1920" width="128" height="128" fill="#ff00aa"/></svg>',
      [[320,0,"ff2200"],[703,767,"ff00aa"],[319,0,"ffffff"],[704,767,"ffffff"],[512,384,"002244"]], "plan");
    await compare("Landscape SVG fits and centers", svg,
      '<svg width="2048" height="1024" viewBox="0 0 2048 1024"><rect width="2048" height="1024" fill="#340067"/></svg>',
      [[10,127,"ffffff"],[10,128,"340067"],[10,639,"340067"],[10,640,"ffffff"]], "review");
    await compare("SVG viewBox and local gradient", svg,
      '<svg viewBox="0 0 100 100"><defs><linearGradient id="paint"><stop stop-color="#971230"/></linearGradient></defs>' +
      '<rect width="100" height="100" fill="url(#paint)"/></svg>',
      [[129,1,"971230"],[895,766,"971230"],[120,1,"ffffff"]], "review");
    panel.openVisualPreview(full);
    const htmlView = panel.preview.visual;
    await until(() => htmlView.frame?.bytes);
    for (const [kind, source] of [
      ["root event", '<html onload="throw Error()"><body>x</body></html>'],
      ["root resource", '<html style="background:url(missing.png)"><body>x</body></html>'],
      ["image-set", '<style>body{background:image-set("missing.png" 1x)}</style>'],
      ["external SVG paint", '<svg><rect fill="url(missing.svg#x)"/></svg>'],
      ["embedded image", '<img src="data:image/png;base64,AAAA">'],
    ]) {
      fs.writeFileSync(full, source);
      check(!await htmlView.reload() && !htmlView.frame, kind + " fails closed");
    }
    const card = path.join(ws, "cap.html");
    const colors = ["d02030", "209050", "1040c0", "e0a010", "8020a0"];
    fs.writeFileSync(card, original);
    panel.openVisualPreview(card);
    const cap = panel.preview.visual;
    await until(() => cap.frame?.bytes);
    let attempts = 0;
    const client3 = { endpoint, reply: async ({ messages, beforeSend }) => {
      beforeSend();
      const received = messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.image_url) : [])
        .map(p => pixel(Buffer.from(p.image_url.url.split(",")[1], "base64")));
      const i = attempts++;
      check(received.join() === colors.slice(0,i+1).join(), "authorized frame order " + received.join());
      if (i >= 4) return { content: "Done", calls: [] };
      return { content: "", calls: [{ id: "cap" + i, name: "edit_file", arguments: JSON.stringify({
        path: "cap.html", old_text: "#" + colors[i], new_text: "#" + colors[i+1],
      }) }] };
    } };
    panel.client = () => client3;
    cap.consent = async () => true;
    await cap.stage(cap.frame, { type: "inspect" });
    await panel.onMessage({ type: "send", text: "Check the swatches", chatId: panel.chat.id,
      visualIds: panel.attachments.map(a => a.id) });
    await until(() => !panel.isChatBusy() && cap.frame?.bytes);
    check(attempts === 4 && pixel(cap.frame.bytes) === colors[4] && !cap.urls.size && !cap.grant && panel.change("cap3")?.backup,
      "fourth edit at cap refreshes locally with Undo and no fifth dispatch");
    const token = cap.frame.token;
    await panel.preview.onFileChanged(process.platform === "win32" ? card.toUpperCase() : card);
    await until(() => cap.frame?.bytes && cap.frame.token !== token);
    await cap.stage(cap.frame, { type: "draft", text: "caption" });
    check(attempts === 4 && panel.attachments.length === 1, "case-mixed save reloads with usable controls and no model call");
    panel.attachments = [];
    // Stop exactly when the webview starts decoding an edit. A fresh local frame
    // must replace the abandoned one and accept deliberate selection again.
    const render = cap.render.bind(cap);
    let aborted;
    cap.render = (source, signal) => {
      const pending = render(source, signal);
      if (signal && !aborted) {
        aborted = cap.frame.token;
        panel.onMessage({ type: "stop", chatId: panel.chat.id });
      }
      return pending;
    };
    const client4 = { endpoint, reply: async ({ beforeSend }) => {
      beforeSend();
      attempts++;
      return { content: "", calls: [{ id: "last", name: "edit_file", arguments: JSON.stringify({
        path: "cap.html", old_text: "#8020a0", new_text: "#103090",
      }) }] };
    } };
    panel.client = () => client4;
    await cap.stage(cap.frame, { type: "inspect" });
    await panel.onMessage({ type: "send", text: "Check again", chatId: panel.chat.id, visualIds: panel.attachments.map(a => a.id) });
    await until(() => !panel.isChatBusy() && cap.frame?.bytes);
    cap.receive({ type: "draft", token: cap.frame.token, text: "caption" });
    await until(() => panel.attachments.length > 0);
    check(aborted && attempts === 5 && panel.error?.stopped && panel.change("last")?.backup
      && cap.frame.token !== aborted && pixel(cap.frame.bytes) === "103090" && !cap.urls.size,
      "Stop during rendering keeps Undo, refreshes local controls, sends no follow-up");

    // Switching away from a pinned Static Preview must not mute later Live Preview.
    await panel.onMessage({ type: "new" });
    check(!panel.preview.visual && await panel.preview.onFileChanged(card, { bySolder: true, autoOpen: true }),
      "chat switch leaves auto-open available");
    // Edit a single ordinary message, then switch while the real save is pending.
    const source = panel.chat;
    source.model = "model-a";
    source.folder = "source";
    fs.mkdirSync(path.join(ws, "source"), { recursive: true });
    panel.useChat(source);
    panel.attachPaste("ordinary attachment");
    const ordinary = panel.attachments;
    panel.attachments = [];
    source.messages = [{ role: "user", content: "original", meta: { typed: "original", attachments: ordinary } },
      { role: "assistant", content: "done" }];
    await panel.store.save(source);
    const posted = [];
    panel.view = { visible: true, webview: { postMessage: msg => { posted.push(msg); return Promise.resolve(true); } } };
    const edit = panel.onMessage({ type: "editMessage", chatId: source.id, index: 0 });
    await panel.onMessage({ type: "new" });
    panel.chat.folder = "";
    panel.useChat(panel.chat);
    const current = panel.chat, activeBase = panel.tools.base();
    await edit;
    check(panel.chat === current && panel.tools.base() === activeBase && !panel.attachments.length
      && panel.scopedChats().some(c => c.id === source.id)
      && posted.some(msg => msg.type === "editText" && msg.chatId === source.id && msg.text === "original"),
      "Edit during navigation keeps the original draft reachable and leaves new chat tools alone");
    await panel.onMessage({ type: "open", id: source.id });
    check(panel.chat.id === source.id && !panel.chat.messages.length && panel.attachments[0]?.text === "ordinary attachment",
      "reopening an edited first turn restores its ordinary attachment in the source chat");
  } catch (error) { log("!!! " + error.stack); }
  finally {
    panel?.preview.dispose();
    for (const [key, value] of prior) await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    log("=== end");
  }
};
