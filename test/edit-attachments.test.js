// @ts-check
"use strict";
// Real panel, engine, serialized gateway requests and on-disk chat stores. Only
// the editor and actual transport are synthetic.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));
const { png } = require("./png.js");
const { Engine } = require("../src/engine.js");
const { keepImage, imageUrl } = require("../src/images.js");

const editor = /** @type {any} */ ({
  workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get: (/** @type {any} */ _, /** @type {any} */ d) => d, inspect: () => ({}) }) },
  window: { showInformationMessage() {}, showWarningMessage: async () => "Edit" },
  commands: { executeCommand: async () => {} }, env: {},
  Uri: { file: (/** @type {string} */ fsPath) => ({ scheme: "file", fsPath }) },
});
/** @param {string} root */
function build(root) {
  const original = Module._load;
  Module._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
    return name === "vscode" ? editor : original.call(this, name, ...rest);
  };
  try {
    return Object.assign({}, ...["panel", "tools", "store", "runs", "gateway", "preview-host"]
      .map(name => require(path.join(root, "src", name + ".js"))));
  } finally { Module._load = original; }
}
const current = build(path.join(__dirname, ".."));
const red = png(1024,768, () => [255,0,0]), green = png(1024,768, () => [0,255,0]);
const answer = { content: "Done", calls: [], finishReason: "stop" };
/** @param {Buffer} bytes */
function url(bytes) { return "data:image/png;base64," + bytes.toString("base64"); }
/** @param {any} payload */
function images(payload) {
  return payload.messages.flatMap((/** @type {any} */ m) => Array.isArray(m.content)
    ? m.content.filter((/** @type {any} */ part) => part.image_url).map((/** @type {any} */ p) => p.image_url.url) : []);
}

/** @param {import("node:test").TestContext} t */
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vt-"));
  t.after(() => { editor.workspace.textDocuments = []; fs.rmSync(dir, { recursive: true, force: true }); });
  const root = path.join(dir, "ws"), other = path.join(dir, "other");
  const p1 = path.join(root, "p1"), p2 = path.join(root, "p2");
  for (const d of [p1,p2,other]) fs.mkdirSync(d, { recursive: true });
  editor.workspace.workspaceFolders = [root,other].map(f => ({ uri: editor.Uri.file(f) }));
  const initial = Object.assign(Engine.newChat(), { model: "model-a", titleSource: "user", project: p1, folder: "p1" });
  /** @param {any} [version] */
  function open(version = current, first = false, model = "model-b") {
    const store = new version.ChatStore(dir);
    const chat = first ? initial : store.load(initial.id);
    assert.ok(chat);
    chat.model = model;
    const endpoint = "https://example.invalid/" + model + "/chat/completions";
    const client = new version.GatewayClient({ endpoint, apiKey: "" });
    const requests = /** @type {any[]} */ ([]), writes = /** @type {any[]} */ ([]), events = /** @type {any[]} */ ([]);
    const tools = Object.assign(Object.create(version.WorkspaceTools.prototype), { scratchPath: () => "", _pendingProblems: new Map(), forChat() { return this; } });
    const panel = Object.assign(Object.create(version.SolderPanel.prototype), {
      chat, store, tools, context: { globalStorageUri: { fsPath: dir } },
      models: [{ id: model, name: model }],
      projects: { has: (/** @type {string} */ f) => [p1,p2].includes(f) },
      draftReceipts: new Map(), submitting: new Set(), _itemsGen: 0,
      knowledge: { pending: new Map() }, noteReceipts: new Map(),
      runs: new version.RunRegistry({ maxRuns: 2 }), drafts: new Map(), errors: new Map(), unreadChats: new Map(), awayDone: [],
      view: { webview: { postMessage: (/** @type {any} */ msg) => writes.push(msg) } },
      post() {}, focusInput() {}, settings: () => ({ model, maxRounds: 6, compactAt: 100000 }), client: () => client,
      scratchNoteFor: () => "", onEvent: (/** @type {any} */ event) => events.push(event), preview: new version.PreviewHost(),
      response: async () => answer,
    });
    client._request = async () => { throw new Error("unexpected transport"); };
    client._wholeOnce = client._streamOnce = async (/** @type {Buffer} */ body) => {
      requests.push(JSON.parse(body.toString("utf8")));
      return panel.response(requests.length);
    };
    panel.host = (/** @type {any} */ run) => {
      const host = version.SolderPanel.prototype.host.call(panel, run);
      host.systemPrompt = async () => "system";
      host.needsApproval = () => null;
      host.approvalStamp = () => "";
      return host;
    };
    panel.executeRun = (/** @type {any} */ run, /** @type {any} */ cb) =>
      panel.pending = version.SolderPanel.prototype.executeRun.call(panel, run, cb);
    panel.useChat(chat);
    let id = 0;
    const fields = () => ({ type: "send", text: "check", chatId: chat.id, draftId: String(++id) });
    const send = async (/** @type {any} */ msg = fields()) => { await panel.onMessage(msg); await panel.pending; };
    return { panel, chat, client, requests, writes, events, fields, send };
  }
  return { ...open(current, true, "model-a"), open, dir };
}

test("valid reattachment repairs substituted ordinary bytes and actually sends the original", async t => {
  const { panel, send, requests } = await fixture(t);
  const folder = panel.imagesFolder();
  const { file } = keepImage(folder, green);
  fs.writeFileSync(path.join(folder, file), red);
  assert.equal(imageUrl(folder, file), null);
  panel.attachImage(url(green));
  assert.equal(panel.attachments.length, 1);
  assert.equal(panel.attachments[0].file, file);
  assert.deepEqual(fs.readFileSync(path.join(folder, file)), green);
  await send();
  assert.deepEqual(images(requests[0]), [url(green)]);
  // Reattachment verifies the file even with a warm URL. It never writes
  // through an alias to some other file in the process of repairing it.
  const alias = path.join(folder, "other.png");
  fs.linkSync(path.join(folder, file), alias);
  fs.writeFileSync(alias, red);
  panel.attachImage(url(green));
  assert.deepEqual(fs.readFileSync(alias), red);
  assert.deepEqual(fs.readFileSync(path.join(folder, file)), green);
  assert.equal(fs.readdirSync(folder).length, 2);
});

test("a failed ordinary image repair leaves the existing entry alone and adds no chip", async t => {
  const { panel } = await fixture(t);
  const folder = panel.imagesFolder();
  const { file } = keepImage(folder, green);
  fs.writeFileSync(path.join(folder, file), red);
  const warnings = /** @type {string[]} */ ([]);
  const notice = editor.window.showInformationMessage;
  editor.window.showInformationMessage = (/** @type {string} */ message) => warnings.push(message);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("storage busy"); });
  try { panel.attachImage(url(green)); }
  finally { editor.window.showInformationMessage = notice; rename.mock.restore(); }
  assert.equal(panel.attachments.length, 0);
  assert.match(warnings[0], /storage busy/);
  assert.deepEqual(fs.readdirSync(folder), [file]);
  assert.deepEqual(fs.readFileSync(path.join(folder, file)), red);
  assert.equal(imageUrl(folder, file), null);
});

test("a real ordinary image still survives Edit and reopen, a substituted file does not", async t => {
  const f = await fixture(t);
  f.panel.attachImage(url(red));
  await f.send();
  const next = f.open();
  await next.send();
  assert.deepEqual(images(next.requests[0]), [url(red)]);
  await next.panel.changeMessage(true, 0);
  assert.equal(next.panel.attachments[0].kind, "image");
  const folder = f.panel.imagesFolder(), kept = keepImage(folder, green);
  fs.writeFileSync(path.join(folder, kept.file), red);
  assert.equal(imageUrl(folder, kept.file), null);
  fs.writeFileSync(path.join(folder, kept.file), Buffer.alloc(6_000_000));
  assert.equal(imageUrl(folder, kept.file), null);
});

for (const earlier of [false, true]) {
  test("Edit save failure leaves the source turn intact and active tools alone, earlier history " + earlier, async t => {
    const f = await fixture(t);
    const { panel, chat, writes } = f;
    if (earlier) await f.send();
    panel.attachImage(url(green));
    await f.send();
    const previous = JSON.stringify(chat);
    const save = panel.store.settle;
    panel.store.settle = async () => { throw new Error("simulated save failure"); };
    const saving = panel.changeMessage(true, earlier ? 2 : 0);
    await panel.onMessage({ type: "new" });
    const folder = panel.tools.folder;
    await assert.rejects(saving, /simulated save failure/);
    panel.store.settle = save;
    assert.equal(panel.tools.folder, folder);
    assert.equal(JSON.stringify(chat), previous);
    assert.equal(panel.store.load(chat.id).messages.length, earlier ? 4 : 2);
    assert.equal(f.open().chat.messages.at(-2).meta.attachments[0].kind, "image");
    assert.ok(!writes.some(m => m.type === "editText"));
    assert.equal(panel.attachments.length, 0);
  });
}

/** Valid, incompressible test images that fit alone but not together. @param {number} seed */
function noisyImage(seed) {
  return png(1024, 915, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return [seed >>> 24, seed >>> 16 & 255, seed >>> 8 & 255];
  });
}

test("Edit refuses oversized image merges before changing history or the draft", async t => {
  const { panel, chat, dir, requests, writes, send, open } = await fixture(t);
  const notice = t.mock.method(editor.window, "showInformationMessage");
  const original = path.join(dir, "original.png"), later = path.join(dir, "later.png");
  fs.writeFileSync(original, noisyImage(1));
  fs.writeFileSync(later, noisyImage(2));
  await panel.attachFiles([editor.Uri.file(original)]);
  await send();
  await panel.attachFiles([editor.Uri.file(later)]);
  panel.attachPaste("existing draft");
  const before = JSON.stringify(chat.messages), chips = JSON.stringify(panel.attachments);
  assert.ok(chat.messages[0].meta.attachments[0].bytes + panel.attachments[0].bytes > 5_000_000);
  await panel.onMessage({ type: "editMessage", chatId: chat.id, index: 0, itemsKey: panel.itemsKey(chat) });
  assert.equal(JSON.stringify(chat.messages), before);
  assert.equal(JSON.stringify(open().chat.messages), before);
  assert.equal(JSON.stringify(panel.attachments), chips);
  chat.messages[0].meta.attachments[0].bytes = 1; // stale metadata cannot bypass the limit
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages.length, 2);
  assert.equal(JSON.stringify(panel.attachments), chips);
  panel.attachments[0].bytes = 1;
  const staleChips = JSON.stringify(panel.attachments);
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages.length, 2);
  assert.equal(JSON.stringify(panel.attachments), staleChips);
  assert.ok(!writes.some(m => m.type === "editText"));
  assert.match(notice.mock.calls.at(-1).arguments[0], /images.*too large/);
  assert.equal(requests.length, 1);
});

test("Edit leaves unavailable images in history and the current draft intact", async t => {
  const { panel, chat, writes } = await fixture(t);
  const notice = t.mock.method(editor.window, "showInformationMessage");
  const image = keepImage(panel.imagesFolder(), green);
  chat.messages.push({ role: "user", content: "question", meta: { attachments: [{ ...image, kind: "image" }] } });
  await panel.store.save(chat);
  fs.unlinkSync(path.join(panel.imagesFolder(), image.file));
  panel.attachPaste("draft");
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages[0].content, "question");
  assert.equal(panel.attachments.length, 1);
  assert.equal(panel.attachments[0].text, "draft");
  assert.ok(!writes.some(m => m.type === "editText"));
  assert.match(notice.mock.calls.at(-1).arguments[0], /unavailable/);
});

test("Edit keeps the newer copy of duplicate files before counting chips and sends each image once", async t => {
  const { panel, chat, dir, requests, send } = await fixture(t);
  const first = path.join(dir, "first.png"), same = path.join(dir, "same.png"), text = path.join(dir, "sample.txt");
  fs.writeFileSync(first, green);
  fs.writeFileSync(same, green);
  fs.writeFileSync(text, "earlier");
  await panel.attachFiles([editor.Uri.file(first), editor.Uri.file(text)]);
  await send();
  fs.writeFileSync(text, "latest");
  await panel.attachFiles([editor.Uri.file(same), editor.Uri.file(text)]);
  for (let i = 0; i < 8; i++) panel.attachPaste("draft " + i);
  const before = JSON.stringify(panel.attachments);
  await panel.changeMessage(true, 0);
  assert.equal(chat.messages.length, 0);
  assert.equal(JSON.stringify(panel.attachments), before);
  assert.equal(panel.attachments[1].text, "latest");
  await send();
  assert.deepEqual(images(requests.at(-1)), [url(green)]);
  assert.equal(chat.messages[0].meta.images.length, 1);
});

for (const fail of [false, true]) {
  test("a file picker settling during Edit sees the combined limit, save failure " + fail, async t => {
    const { panel, chat, dir, requests, send, writes } = await fixture(t);
    const original = noisyImage(3);
    panel.attachImage(url(original));
    await send();
    panel.attachPaste("still here");
    const later = path.join(dir, "later.png"), small = path.join(dir, "small.png");
    fs.writeFileSync(later, noisyImage(4));
    fs.writeFileSync(small, green);
    const notice = t.mock.method(editor.window, "showInformationMessage");
    const picker = Promise.withResolvers();
    editor.window.showOpenDialog = () => picker.promise;
    t.after(() => { delete editor.window.showOpenDialog; });
    const files = panel.attachFiles();
    const gate = Promise.withResolvers();
    const save = panel.store.save.bind(panel.store);
    panel.store.save = async (/** @type {any[]} */ ...args) => {
      await gate.promise;
      if (fail) throw new Error("failed save");
      return save(...args);
    };
    const edited = panel.changeMessage(true, 0);
    picker.resolve([editor.Uri.file(later), editor.Uri.file(small)]);
    await files;
    gate.resolve();
    if (fail) await assert.rejects(edited, /failed save/);
    else await edited;
    assert.equal(writes.some(m => m.type === "editText"), !fail);
    assert.equal(chat.messages.length, fail ? 2 : 0);
    assert.equal(panel.attachments.length, fail ? 2 : 3);
    assert.equal(panel.attachments.at(-2).text, "still here");
    assert.equal(panel.attachments.at(-1).name, "small.png");
    assert.match(notice.mock.calls.at(-1).arguments[0], /later.png.*too large/);
    assert.equal(requests.length, 1);
    if (!fail) {
      await send();
      assert.deepEqual(images(requests.at(-1)), [url(original), url(green)]);
    }
  });
}

for (const duplicate of [true, false]) {
  test("Edit refuses an unavailable draft image before deduplication, duplicate " + duplicate, async t => {
    const { panel, chat, send, writes, requests } = await fixture(t);
    panel.attachImage(url(green));
    await send();
    panel.attachImage(url(duplicate ? green : red), "draft.png");
    panel.attachPaste("keep");
    const folder = panel.imagesFolder();
    const file = path.join(folder, panel.attachments[0].file);
    if (duplicate) fs.unlinkSync(file);
    else fs.writeFileSync(file, green);

    const before = JSON.stringify([panel.attachments, chat.messages]);
    const notice = t.mock.method(editor.window, "showInformationMessage");
    await panel.changeMessage(true, 0);
    assert.equal(JSON.stringify([panel.attachments, chat.messages]), before);
    assert.equal(requests.length, 1);
    assert.ok(!writes.some(m => m.type === "editText"));
    assert.match(notice.mock.calls.at(-1).arguments[0], /draft.*unavailable/);
  });
}

for (const switchChat of [true, false]) {
  test("a picker confirming a reserved image survives Edit rollback, switch " + switchChat, async t => {
    const { panel, dir, chat, send, requests } = await fixture(t);
    const bytes = switchChat ? noisyImage(5) : green;
    panel.attachImage(url(bytes), "saved.png");
    await send();
    panel.attachPaste("keep");
    const picked = path.join(dir, "picked.png");
    fs.writeFileSync(picked, bytes);
    const picker = Promise.withResolvers(), save = Promise.withResolvers();
    editor.window.showOpenDialog = () => picker.promise;
    t.after(() => { delete editor.window.showOpenDialog; });
    const files = panel.attachFiles();
    panel.store.save = () => save.promise;
    const editing = assert.rejects(panel.changeMessage(true, 0), /failed save/);
    if (switchChat) { await panel.onMessage({ type: "new" }); panel.attachPaste("other"); }
    picker.resolve([editor.Uri.file(picked)]);
    await files;
    save.reject(new Error("failed save"));
    await editing;
    if (switchChat) {
      assert.equal(panel.attachments.length, 1);
      assert.equal(panel.attachments[0].text, "other");
      await panel.onMessage({ type: "open", id: chat.id });
    }
    assert.equal(chat.messages.length, 2);
    assert.equal(panel.attachments.length, 2);
    assert.equal(panel.attachments[0].name, "picked.png");
    assert.equal(panel.attachments[1].text, "keep");
    assert.equal(requests.length, 1);
  });
}
