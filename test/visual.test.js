// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = /** @type {any} */ (require("node:module"));
const { WIDTH, HEIGHT, frameBytes, readVisual, selected, imageSupport, routeKey } = require("../src/visual.js");
const { GatewayClient } = require("../src/gateway.js");
const { Engine } = require("../src/engine.js");
const { png } = require("./png.js");

const editor = /** @type {any} */ ({
  workspace: { isTrusted: true, textDocuments: [] }, env: {},
  commands: { executeCommand: async () => {} }, window: { showWarningMessage: async () => undefined },
});
const load = Module._load;
Module._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? editor : load.call(this, request, ...rest);
};
const { VisualPreview, destination, visualRequest } = require("../src/visual-preview.js");
const { savedTextHash } = require("../src/tools.js");
Module._load = load;

const endpoint = "https://example.invalid/v1/chat/completions", model = "model-a";
const route = routeKey(endpoint, model);
const bytes = png(WIDTH, HEIGHT, () => [255, 0, 0]);
const url = "data:image/png;base64," + bytes.toString("base64");

test("trusted local sources offer inspection alongside Preview, with distinct Live toolbar priorities", () => {
  const menus = require("../package.json").contributes.menus;
  const source = menus["editor/context"].find(entry => entry.command === "solder.preview.inspect");
  assert.equal(source?.group, "1_solder@3");
  assert.match(source?.when || "", /resourceScheme == file.*html\?\|svg.*isWorkspaceTrusted/);
  const toolbar = menus["editor/title"].filter(entry => entry.when.includes("activeWebviewPanelId") && entry.command.startsWith("solder.preview."));
  assert.deepEqual(toolbar.map(entry => entry.command.slice("solder.preview.".length)),
    ["sendErrors", "inspect", "selection", "reload", "openSource", "openInBrowser"]);
  assert.equal(new Set(toolbar.map(entry => entry.group)).size, toolbar.length);
});

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  // TEMP may use an 8.3 alias on Windows. Static Preview requires the original path.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "vs-"));
  const root = path.join(dir, "ws");
  fs.mkdirSync(root);
  const full = path.join(root, "test.html");
  fs.writeFileSync(full, "<p>hello</p>");
  const chat = Engine.newChat();
  chat.model = model;
  const run = /** @type {any} */ ({ chat, engine: { stop() {} } });
  const owner = /** @type {any} */ ({
    chat, attachments: [], settings: () => ({}), onAssistModel: () => false, isChatBusy: () => false,
    models: [{ id: model, route }], runs: { get: () => run }, client: () => ({ endpoint }),
    store: { atKnownRevision: () => true }, folderOf: () => "", projects: { has: () => false },
    tools: { roots: () => [root], base: () => root, shown: () => "test.html", scratchPath: () => "" },
    imagesFolder: () => path.join(dir, "images"), post() {}, focusInput() {},
  });
  owner.drafts = new Map([[chat.id, owner.attachments]]);
  let n = 0;
  const view = new VisualPreview(owner, full, () => String(++n), 10);
  view.panel = /** @type {any} */ ({ visible: true, webview: { html: "" } });
  t.after(() => {
    view.dispose();
    editor.workspace.isTrusted = true;
    editor.workspace.textDocuments = [];
    editor.env.remoteName = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const render = async () => {
    const pending = view.render(view.source());
    view.receive({ type: "frame", token: view.frame?.token, url });
    return await pending;
  };
  return { owner, view, run, dir, root, full, render };
}

test("Preview uses a full workspace path even if the temporary folder has a short alias", t => {
  const { dir, root, full } = fixture(t);
  const supplied = path.join(os.tmpdir(), path.basename(dir), "ws");
  const file = path.join(supplied, "test.html");
  assert.equal(fs.realpathSync.native(file), full);
  assert.equal(readVisual(full, [root]).text, "<p>hello</p>");
  if (path.relative(root, supplied)) assert.throws(() => readVisual(file, [supplied]));
  // Exercise rejection on hosts where TEMP already uses its full name too.
  assert.throws(() => readVisual(root + path.sep + "." + path.sep + "test.html", [root]));
});

test("a saved local file only, including the resolved entry and its parents", t => {
  const { view, dir, root, full } = fixture(t);
  const other = path.join(dir, "outside.html");
  fs.writeFileSync(other, "outside");
  assert.equal(view.source().text, "<p>hello</p>");
  for (const file of [other, root + path.sep + ".." + path.sep + "outside.html", full + ":alternate.html",
    full + ".js", "//invalid/path.html"]) assert.throws(() => readVisual(file, [root]));
  const linked = path.join(root, "link");
  fs.symlinkSync(dir, linked, "junction");
  assert.throws(() => readVisual(path.join(linked, "outside.html"), [root]));
  fs.unlinkSync(linked);
  fs.linkSync(other, path.join(root, "alias.html"));
  assert.throws(() => readVisual(path.join(root, "alias.html"), [root]));
  fs.writeFileSync(full, "x".repeat(512001));
  assert.throws(() => view.source(), /512 KB/);
  fs.writeFileSync(full, Buffer.from([0xff,0xff]));
  assert.throws(() => view.source());
});

test("trust, dirty buffers, remote hosts and switched chats fail closed", t => {
  const { view, owner, full } = fixture(t);
  editor.workspace.isTrusted = false;
  assert.throws(() => view.source());
  editor.workspace.isTrusted = true;
  editor.env.remoteName = "remote";
  assert.throws(() => view.source());
  editor.env.remoteName = undefined;
  editor.workspace.textDocuments = [{ isDirty: true, uri: { scheme: "file", fsPath: full } }];
  assert.throws(() => view.source(), /Save/);
  editor.workspace.textDocuments = [];
  owner.chat = Engine.newChat();
  assert.throws(() => view.source());
});

test("bounded canvas, selection and inert markup", async t => {
  assert.deepEqual(frameBytes(url), bytes);
  const corrupt = Buffer.from(bytes);
  corrupt[48] ^= 1;
  assert.throws(() => frameBytes("data:image/png;base64," + corrupt.toString("base64")));
  for (const invalid of ["", "data:image/png;base64," + "A".repeat(1400000), url.replace("png","jpeg"),
    url.slice(0,-10), "data:image/png;base64," + png(1,1,() => [1,2,3]).toString("base64")]) assert.throws(() => frameBytes(invalid));
  assert.equal(selected({ rect: [0,0,8,8], text: "  test " }), "(0, 0) 8×8 / 1024×768\ntest");
  for (const rect of [[1,1,1024,1],[1,1,1,768],[0,1,0,1],[-1,1,1,1],[1.5,2,2,2]]) assert.throws(() => selected({ rect }));
  assert.throws(() => selected({ text: "x".repeat(2001) }));
  const { view, full, render } = fixture(t);
  fs.writeFileSync(full, '</script><script>alert("hostile")</script>');
  await render();
  const html = view.panel?.webview.html || "";
  assert.doesNotMatch(html, /hostile|unsafe-eval|http-equiv="refresh"/);
  assert.match(html, /default-src 'none'.*connect-src 'none'.*script-src 'nonce-/);
  assert.equal(html.match(/<script /g)?.length, 1);
});

test("gateway capability observation uses the existing listing and denies negative evidence", async t => {
  const { owner } = fixture(t);
  const client = new GatewayClient({ endpoint, apiKey: "" });
  const records = [{ id: model, input_modalities: ["text","image"] }, { id: "model-b", capabilities: { vision: false } }];
  /** @type {any} */ (client)._request = async () => ({ status: 200, text: JSON.stringify({ data: records }) });
  const support = new Map();
  assert.deepEqual(await client.models(undefined, (id, item) => support.set(id, imageSupport(item))), [model, "model-b"]);
  assert.equal(support.get(model), true);
  assert.equal(support.get("model-b"), false);
  assert.equal(imageSupport({ vision: true, architecture: { input_modalities: ["text"] } }), false);
  assert.equal(destination(owner, owner.chat).known, false);
  owner.models[0].vision = false;
  assert.throws(() => destination(owner, owner.chat));
  owner.models[0].vision = true;
  owner.onAssistModel = () => true;
  assert.throws(() => destination(owner, owner.chat));
  owner.onAssistModel = () => false;
  owner.settings = () => ({ modelAllowed: () => false });
  assert.throws(() => destination(owner, owner.chat));
  owner.settings = () => ({ modelLocked: true, model: "model-b" });
  assert.throws(() => destination(owner, owner.chat));
});

test("stale or duplicate replies, cancellation and a changed source cannot mint an inspection", async t => {
  const { view, render, owner, full } = fixture(t);
  const prior = await render();
  const controller = new AbortController();
  const pending = view.render(view.source(), controller.signal);
  view.receive({ type: "frame", token: prior.token, url });
  assert.equal(view.frame?.bytes, undefined);
  const token = view.frame?.token;
  controller.abort();
  await assert.rejects(pending);
  view.receive({ type: "frame", token, url });
  assert.equal(view.frame, null);
  const frame = await render();
  view.receive({ type: "failed", token: frame.token });
  assert.equal(view.frame, frame);
  view.consent = async () => { fs.writeFileSync(full, "<p>later</p>"); return true; };
  await assert.rejects(view.stage(frame, { type: "inspect" }), /changed/);
  assert.equal(owner.attachments.length, 0);
  await assert.rejects(view.stage(prior, { type: "inspect" }), /changed/);
});

test("selection appends a removable draft chip, never a send or a path grant", async t => {
  const { owner, view, render } = fixture(t);
  const frame = await render();
  owner.attachments.push({ kind: "paste", text: "existing" });
  owner.onAssistModel = () => true;
  await view.stage(frame, { type: "draft", text: "/new", rect: [10,20,30,40] });
  assert.equal(owner.attachments[0].text, "existing");
  const selection = owner.attachments[1];
  assert.equal(selection.kind, "paste");
  assert.equal(selection.visual, true);
  assert.match(selection.text, /^test.html\n.*\n\/new$/);
  assert.ok(!selection.full && !view.grant && !owner.chat.messages.length);
});

test("inspection is one shot, tied to source, model and endpoint through retries", async t => {
  const { view, owner, run, render, full } = fixture(t);
  view.consent = async () => true;
  await view.stage(await render(), { type: "inspect" });
  const chip = owner.attachments[0];
  view.validate(chip);
  owner.chat.model = "model-b";
  assert.throws(() => view.validate(chip));
  owner.chat.model = model;
  view.start(run);
  assert.throws(() => view.validate(chip));
  const request = { model, visualTurn: true, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] };
  const guarded = visualRequest(owner, run, { endpoint }, request);
  guarded.beforeSend();
  const client = new GatewayClient({ endpoint, apiKey: "" });
  let calls = 0;
  /** @type {any} */ (client)._waitCooldown = async () => { owner.client = () => ({ endpoint: endpoint + "/other" }); };
  /** @type {any} */ (client)._streamOnce = async () => { calls++; };
  await assert.rejects(client.reply(guarded));
  assert.equal(calls, 0);
  owner.client = () => ({ endpoint });
  fs.writeFileSync(full, "externally changed");
  assert.throws(guarded.beforeSend);
  const signal = new AbortController().signal;
  await assert.rejects(view.inspectChanges([{ path: full, after: savedTextHash("different") }], signal));
  assert.equal(await view.inspectChanges([{ path: "unrelated" }], signal), null);
  for (let i = 0; i < 3; i++) view.remember(bytes);
  await assert.rejects(view.inspectChanges([{ path: full }], signal), /Four/);
  assert.throws(() => view.budget(4800001));
});

test("switching the active chat while consent is pending or after staging never transfers an image", async t => {
  const { view, owner, render } = fixture(t);
  const frame = await render();
  const chat = owner.chat;
  view.consent = async () => { owner.chat = Engine.newChat(); return true; };
  await assert.rejects(view.stage(frame, { type: "inspect" }));
  assert.equal(owner.attachments.length, 0);
  owner.chat = chat;
  owner.attachments.push({ kind: "paste", text: "existing" });
  view.consent = async () => true;
  await view.stage(frame, { type: "inspect" });
  const chip = owner.attachments[1];
  assert.equal(chip.kind, "image");
  owner.chat = Engine.newChat();
  view.dispose();
  assert.deepEqual(owner.attachments, [{ kind: "paste", text: "existing" }]);
  assert.throws(() => view.validate(chip));
});

test("Stop during reinspection retains the parent change and sends no follow-up", async () => {
  const chat = Engine.newChat();
  let sends = 0;
  const events = [];
  const engine = new Engine({
    settings: () => ({ model, maxRounds: 3, compactAt: 100000 }),
    client: { reply: async () => {
      sends++;
      return { content: "", calls: [{ id: "w", name: "write_file", arguments: '{"path":"a.html","content":"ok"}' }] };
    } },
    host: { systemPrompt: async () => "system", save: async () => {}, needsApproval: () => null,
      runTool: async () => ({ output: "ok", summary: "ok", change: { path: "a.html" } }),
      inspectChanges: async changes => {
        assert.equal(changes[0].path, "a.html");
        engine.stop();
        return { content: "image", image: { file: "test.png" } };
      } },
    onEvent: event => events.push(event.type),
  });
  await engine.ask(chat, "edit");
  assert.equal(sends, 1);
  assert.equal(chat.messages.at(-1)?.meta.change.path, "a.html");
  assert.ok(events.includes("stopped"));
});

test("drive root and scratch containment follow platform case rules without prefix matching", t => {
  const { owner, root, full, view } = fixture(t);
  const mixed = process.platform === "win32" ? root.toUpperCase() : root;
  assert.equal(readVisual(full, [path.parse(full).root]).text, view.source().text);
  assert.equal(readVisual(full, [mixed]).text, view.source().text);
  assert.throws(() => readVisual(full, [root.slice(0, -1)]));
  owner.tools.roots = () => [];
  owner.tools.scratchPath = () => mixed;
  assert.equal(view.source().text, "<p>hello</p>");
  owner.tools.scratchPath = () => path.join(root, "other");
  assert.throws(() => view.source());
});

test("drive and filename case match the edited file, copying it does not spend a frame", async t => {
  const { view, owner, run, render, full } = fixture(t);
  view.consent = async () => true;
  const frame = await render();
  await view.stage(frame, { type: "inspect" });
  view.start(run);
  owner.attachments.length = 0;
  const signal = new AbortController().signal;
  assert.equal(await view.inspectChanges([{ from: full, path: full + ".copy", copied: true }], signal), null);
  assert.equal(view.urls.size, 1);
  assert.equal(view.frame, frame);
  const changed = process.platform === "win32" ? full.toUpperCase() : full;
  fs.writeFileSync(full, "<p>green</p>");
  const pending = view.inspectChanges([{ path: changed, after: savedTextHash("<p>green</p>") }], signal);
  view.receive({ type: "frame", token: view.frame?.token, url });
  assert.equal((await pending)?.image.name, "test.html #2");
  assert.equal(view.urls.size, 2);
  assert.notEqual(view.frame, frame);
});

test("late controls warn after cancellation, then work with a fresh frame", async t => {
  const { view, owner, render } = fixture(t);
  const alerts = /** @type {string[]} */ ([]);
  const warn = editor.window.showWarningMessage;
  t.after(() => { editor.window.showWarningMessage = warn; });
  editor.window.showWarningMessage = (/** @type {string} */ text) => alerts.push(text);
  const controller = new AbortController();
  const pending = view.render(view.source(), controller.signal);
  const token = view.frame?.token;
  controller.abort();
  await assert.rejects(pending);
  view.receive({ type: "frame", token, url });
  for (const type of ["draft", "inspect"]) view.receive({ type, token, text: "stale" });
  assert.equal(alerts.length, 2);
  assert.equal(owner.attachments.length, 0);
  const fresh = await render();
  view.receive({ type: "draft", token: fresh.token, text: "fresh" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.attachments[0].text, "test.html\nfresh");
});

test("duplicate listing records combine evidence with an explicit denial taking priority", () => {
  assert.equal(imageSupport({}, true), true);
  assert.equal(imageSupport({ vision: true }, false), false);
  assert.equal(imageSupport({ vision: false }, true), false);
  assert.equal(imageSupport({}), undefined);
});

test("Preview guards compose once per attempt and no side request can borrow a frame", async t => {
  const { view, owner, run, render } = fixture(t);
  view.consent = async () => true;
  await view.stage(await render(), { type: "inspect" });
  view.start(run);
  const client = new GatewayClient({ endpoint, apiKey: "" });
  const messages = [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }];
  assert.throws(() => visualRequest(owner, run, client, { model, messages }), /changed/);
  assert.throws(() => visualRequest(owner, run, client, { model, visualTurn: true, messages: [] }), /changed/);
  const side = { model, messages: [{ role: "user", content: "ordinary text" }] };
  assert.equal(visualRequest(owner, run, client, side), side);
  let checks = 0, attempts = 0;
  const request = visualRequest(owner, run, client, { model, messages, visualTurn: true, beforeSend() {
    checks++;
    owner.chat.project = "changed";
  } });
  assert.equal(checks, 0);
  /** @type {any} */ (client)._streamOnce = async () => { attempts++; };
  await assert.rejects(client.reply(request), /changed/);
  assert.equal(checks, 1);
  assert.equal(attempts, 0);
});
