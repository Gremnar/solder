// @ts-check
"use strict";
// Real panel Send, Engine, gateway validation and ChatStore. No socket or editor.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Engine } = require("../src/engine.js");
const { KnowledgeUI } = require("../src/knowledge-ui.js");
const { ChatStore } = require("../src/store.js");
const { ProjectList, createProject } = require("../src/projects.js");
const { GatewayClient, GatewayError } = require("../src/gateway.js");
const { RunRegistry } = require("../src/runs.js");

const load = /** @type {any} */ (Module)._load;
const base = "http://localhost/";
let endpoint = base;
const api = /** @type {any} */ ({
  env: {}, workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({
    get: (/** @type {string} */ key, /** @type {any} */ fallback) => key === "endpoint" ? endpoint : fallback,
  }) },
  window: { showInformationMessage() {}, showWarningMessage: async () => "Attach", showQuickPick: async (/** @type {any[]} */ rows) => rows[1] },
});
/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? api : load.call(this, request, ...rest);
};
const { SolderPanel } = require("../src/panel.js");
/** @type {any} */ (Module)._load = load;

const marker = "private-finding-725";
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** @param {import("node:test").TestContext} t @param {boolean} assist */
async function setup(t, assist) {
  endpoint = base;
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "kn-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(top, "ws"), storage = path.join(top, "store");
  fs.mkdirSync(root);
  const store = new ChatStore(storage);
  const other = new ChatStore(storage);
  const chat = /** @type {any} */ (Engine.newChat());
  chat.model = "model-a";
  chat.home = root;
  chat.messages.push({ role: "user", content: "first" }, { role: "assistant", content: "answer" });
  await store.save(chat);
  const projects = new ProjectList(path.join(storage, "projects.json"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  createProject(project);
  projects.add(project);
  /** @type {any[]} */
  const sent = [], posted = [], events = [];
  const gateway = /** @type {any} */ (new GatewayClient({ endpoint, apiKey: "" }));
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => { sent.push(JSON.parse(String(body))); return { content: "Title", calls: [] }; };
  gateway._streamOnce = async (/** @type {Buffer} */ body, /** @type {any[]} */ ...args) => {
    args.at(-1)?.();
    sent.push(JSON.parse(String(body)));
    return { content: "Done.", calls: [] };
  };
  const settings = { model: "model-a", modelAllowed: (/** @type {string} */ _id) => true, maxRounds: 2,
    compactAt: 100000, cacheDiscount: "on", assistModels: assist ? ["model-a", "model-b"] : [] };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    store, projects, chat, context: { globalStorageUri: { scheme: "file", fsPath: storage } },
    tools: { roots: () => [root], attached: new Set() }, toolsFor: () => ({}), useChat() {},
    folderMissing: () => false, settings: () => settings, scratchNoteFor: () => "", client: () => gateway,
    view: { webview: { postMessage: (/** @type {any} */ m) => posted.push(m) } },
    promptContext: () => ({ workspace: root }), errors: new Map(), awayDone: [], unreadChats: new Map(),
    noteReceipts: new Map(), runs: new RunRegistry(), drafts: new Map(), _itemsGen: 0, post() {},
    onEvent: (/** @type {any} */ e) => events.push(e),
  });
  const ui = panel.knowledge = new KnowledgeUI(api, panel, () => {});
  const [scope] = ui.choices();
  const note = ui.store.save(scope, { kind: "Finding", text: marker, source: null });
  await ui.actions(scope, note);
  const handle = ui.pending.get(chat.id)?.chip.id;
  assert.ok(handle);
  const request = { type: "send", chatId: chat.id, text: "rejected-draft-17", knowledge: handle };
  const run = async (message = request) => {
    await panel.onMessage(message);
    for (let i = 0; panel.runs.size && i < 5000; i++) await tick();
    assert.equal(panel.runs.size, 0);
    await tick();
    await store.saving.get(chat.id);
  };
  return { panel, scope, note, project, chat, ui, gateway, sent, posted, settings, store, other, handle, request, run, events };
}

for (const assist of [false, true]) {
  const lane = assist ? "Assist" : "Tool";
  for (const change of ["project", "model", "policy", "endpoint", "forget", "switch", "reload", "stop", "deletion", "history"]) {
    test(lane + " never saves or sends a rejected personal turn after " + change, async (t) => {
      const s = await setup(t, assist);
      const { chat, store, other, project, panel, gateway, settings, scope, note, ui, handle, sent } = s;
      const attachment = { id: "kept", kind: "paste", text: "valid", lines: 1 };
      panel.attachments.push(attachment);
      const save = store.save.bind(store);
      let first = true;
      store.save = async (c) => {
        await save(c);
        if (!first) return;
        first = false;
        assert.doesNotMatch(String(store.text(chat.id)), /private-finding|rejected-draft-17/);
        const foreign = other.load(chat.id);
        if (change === "project") { foreign.project = project; await other.save(foreign); }
        if (change === "model") { foreign.model = "model-b"; await other.save(foreign); }
        if (change === "policy") settings.modelAllowed = () => false;
        if (change === "switch") panel.chat = Engine.newChat();
        if (change === "reload") panel.view = { ...panel.view };
        if (change === "stop") panel.runs.get(chat.id).engine.stop();
        if (change === "deletion") other.remove(chat.id);
        if (change === "history") chat.messages.push({ role: "user", content: "concurrent" });
      };
      gateway._waitCooldown = async () => {
        if (change === "endpoint") endpoint = base + "changed";
        if (change === "forget") ui.store.forget(scope, note);
      };
      await s.run();
      assert.equal(first, false);
      assert.equal(sent.length, 0);
      assert.equal(panel.noteReceipts.get(handle).sent, false);
      assert.equal(ui.pending.size, 0);
      const target = panel.noteReceipts.get(handle).target;
      assert.equal(target, change === "deletion" ? panel.chat.id : chat.id);
      assert.deepEqual(panel.drafts.get(target), [attachment]);
      if (change === "deletion") assert.equal(store.text(chat.id), null);
      assert.doesNotMatch(String(store.text(chat.id)), /private-finding|rejected-draft-17/);
      assert.doesNotMatch(JSON.stringify(chat), /private-finding|rejected-draft-17/);
      if (change === "policy") {
        settings.modelAllowed = () => true;
        ui.store.forget(scope, note);
        await s.run(/** @type {any} */ ({ type: "send", text: "ordinary" }));
        assert.ok(sent.length);
        assert.doesNotMatch(JSON.stringify(sent), /private-finding|rejected-draft-17/);
      }
    });
  }

  test(lane + " a personal first turn stays off disk through cooldown and is admitted on dispatch", async (t) => {
    const { panel, scope, ui, note, gateway, store, sent, run } = await setup(t, assist);
    panel.chat = Engine.newChat();
    const id = panel.chat.id;
    const [fresh] = ui.choices();
    assert.equal(fresh.key, scope.key);
    await ui.actions(fresh, note);
    const handle = ui.pending.get(id)?.chip.id;
    assert.ok(handle);
    let staged = false;
    gateway._waitCooldown = async () => {
      assert.equal(store.text(id), null);
      assert.equal(panel.chat.messages.length, 0);
      staged = true;
    };
    await run({ type: "send", text: "First", knowledge: handle, chatId: id });
    await store.saving.get(id);
    assert.equal(staged, true);
    assert.equal(sent.length, 1);
    assert.match(String(store.text(id)), /private-finding/);
    assert.equal(panel.noteReceipts.get(handle).sent, true);
  });

  test(lane + " deliberate dispatch commits once, keeps history and skips automatic naming", async (t) => {
    const s = await setup(t, assist);
    s.chat.messages.splice(0);
    await s.store.save(s.chat);
    await s.run();
    assert.equal(s.sent.length, 1, JSON.stringify(s.events));
    assert.equal(JSON.stringify(s.sent).split(marker).length, 2);
    assert.equal(s.panel.noteReceipts.get(s.handle).sent, true);
    assert.equal(s.ui.pending.size, 0);
    s.ui.store.forget(s.scope, s.note);
    assert.match(String(s.store.text(s.chat.id)), /private-finding/);
    await s.run(/** @type {any} */ ({ type: "send", text: "ordinary" }));
    assert.equal(s.sent.length, 2);
    assert.ok(JSON.stringify(s.sent[1]).includes(marker));
  });
}

test("summarising earlier turns neither exposes nor admits the staged turn", async (t) => {
  const s = await setup(t, false);
  s.settings.compactAt = 8000;
  s.chat.messages[0].content = "old context ".repeat(4000);
  await s.store.save(s.chat);
  const stream = s.gateway._streamOnce;
  s.gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    const result = await stream(...args);
    s.ui.store.forget(s.scope, s.note);
    return result;
  };
  await s.run();
  assert.equal(s.sent.length, 1);
  assert.match(JSON.stringify(s.sent[0]), /old context/);
  assert.doesNotMatch(JSON.stringify(s.sent), /private-finding|rejected-draft-17/);
  assert.equal(s.panel.noteReceipts.get(s.handle).sent, false);
  assert.doesNotMatch(String(s.store.text(s.chat.id)), /private-finding|rejected-draft-17/);
});

test("a cooldown retry rechecks the recipient after a dispatched attempt", async (t) => {
  const s = await setup(t, false);
  const stream = s.gateway._streamOnce;
  s.gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await stream(...args);
    await s.store.saving.get(s.chat.id);
    s.settings.modelAllowed = () => false;
    throw Object.assign(new GatewayError("busy", { status: 429, transient: true }), { retryAfterMs: 1 });
  };
  await s.run();
  assert.equal(s.sent.length, 1);
  assert.ok(s.events.some((e) => e.type === "retrying"));
  assert.match(String(s.store.text(s.chat.id)), /private-finding/);
});

test("deleted chat moves unsent work to a fresh draft, never to a neighboring chat", async (t) => {
  const s = await setup(t, false);
  s.panel.attachments.push({ id: "valid" });
  assert.ok(s.other.remove(s.chat.id));
  await s.run();
  assert.notEqual(s.panel.chat.id, s.chat.id);
  assert.equal(s.sent.length, 0);
  assert.deepEqual(s.panel.attachments, [{ id: "valid" }]);
  assert.equal(s.panel.noteReceipts.get(s.handle).target, s.panel.chat.id);
  assert.equal(s.ui.pending.size, 0);
});

test("deletion while sending after removing a chip keeps the text and attachments in a fresh chat", async (t) => {
  const s = await setup(t, false);
  s.ui.pending.clear();
  s.panel.attachments.push({ id: "valid" });
  assert.ok(s.other.remove(s.chat.id));
  await s.panel.onMessage({ type: "send", text: "Restore this" });
  assert.equal(s.sent.length, 0);
  assert.notEqual(s.panel.chat.id, s.chat.id);
  assert.deepEqual(s.panel.attachments, [{ id: "valid" }]);
  assert.deepEqual(s.posted.at(-1), { type: "restore", text: "Restore this", chatId: s.panel.chat.id, prepend: true });
});

test("busy composer only steers the run it saw, leaving the chip pending for idle Send", async (t) => {
  const s = await setup(t, false);
  const { panel, chat, ui, request, sent, posted } = s;
  const run = panel.beginRun(chat);
  const steer = { type: "send", text: "Adjust", noteSteer: run.noteSteerId, chatId: chat.id };
  await panel.onMessage(steer);
  assert.equal(run.engine.steers.length, 1);
  assert.doesNotMatch(JSON.stringify(run.engine.steers), /private-finding/);
  assert.equal(ui.pending.size, 1);
  panel.runs.delete(chat.id);
  await panel.onMessage(steer);
  assert.equal(sent.length, 0);
  assert.equal(posted.at(-1).text, "Adjust");
  assert.equal(ui.pending.size, 1);
  const next = panel.beginRun(chat);
  await panel.onMessage(request);
  assert.equal(next.engine.steers.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(panel.noteReceipts.get(s.handle).sent, false);
});

test("a stale handle cannot send a replacement note or drop other attachments", async (t) => {
  const s = await setup(t, false);
  const { panel, ui, chat, handle } = s;
  panel.attachments.push({ kind: "paste", id: "keep", text: "valid content", lines: 1 });
  const ref = ui.pending.get(chat.id);
  assert.ok(ref);
  ref.chip.id = "replacement";
  await s.run();
  assert.equal(s.sent.length, 0);
  assert.equal(ui.pending.get(chat.id)?.chip.id, "replacement");
  assert.equal(panel.noteReceipts.get(handle).sent, false);
  assert.equal(panel.attachments[0].id, "keep");
});
