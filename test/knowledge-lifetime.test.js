// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Engine } = require("../src/engine.js");
const { KnowledgeSend } = require("../src/knowledge-send.js");
const { GatewayClient } = require("../src/gateway.js");
const { RunRegistry } = require("../src/runs.js");
const { ChatStore } = require("../src/store.js");

const load = /** @type {any} */ (Module)._load;
const windowStub = { showInputBox: async () => "" };
/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? { workspace: { isTrusted: true }, window: windowStub } : load.call(this, request, ...rest);
};
const { SolderPanel } = require("../src/panel.js");
/** @type {any} */ (Module)._load = load;

// Start at the run boundary with a validated note. Keep the real per-run
// engine, host, admission, history and reload paths, with no editor or socket.
/** @param {import("node:test").TestContext} t @param {boolean} assist */
function setup(t, assist) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kl-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const store = new ChatStore(root);
  const chat = { ...Engine.newChat(), home: root, model: "model-a" };
  const gateway = /** @type {any} */ (new GatewayClient({ endpoint: "http://localhost/", apiKey: "" }));
  const recipient = JSON.stringify({ model: chat.model, endpoint: gateway.endpoint, assist });
  const settings = { model: chat.model, assistModels: assist ? [chat.model] : [], compactAt: 100000,
    maxRounds: 3, modelAllowed: () => true };
  const change = { shown: "sample.txt", backup: "before" };
  /** @type {any[]} */
  const reviewed = [], undone = [], receipts = [], events = [];
  const tools = {
    review: (/** @type {any} */ c) => reviewed.push(c), undo: (/** @type {any} */ c) => undone.push(c),
    undoStatus: () => "", undoLocks: () => [], needsApproval: () => null, approvalStamp: () => "", settleEdits: () => [],
  };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    chat, store, tools, toolsFor: () => tools, client: () => gateway, settings: () => settings,
    promptContext: () => ({ workspace: root }), drafts: new Map(), awayDone: [], unreadChats: new Map(),
    runs: new RunRegistry(), post() {}, onEvent: (/** @type {any} */ e) => events.push(e),
    knowledge: { pending: new Map(), gate() {}, forSend() {}, choices: () => [{ binding: root }] },
    knowledgeRecipient: () => recipient, noteResult: (/** @type {any[]} */ ...args) => receipts.push(args),
    pathLock: { withPaths: (/** @type {any} */ _, /** @type {Function} */ fn) => fn() },
  });
  const ask = (personalNote = false) => {
    const run = panel.beginRun(panel.chat);
    run.engine.host.runTool = async () => ({ output: "ok", summary: "Edited sample", change });
    if (personalNote) run.note = new KnowledgeSend(panel, run, { knowledge: "chip" }, { recipient, binding: root });
    return panel.executeRun(run, () => run.engine.ask(run.note?.chat ?? run.chat, personalNote ? "second" : "first",
      { personalNote, context: personalNote ? "note-content" : "" }));
  };
  return { panel, store, chat, gateway, settings, ask, events, receipts, reviewed, undone, change, reload: () => new ChatStore(root) };
}

for (const menu of [false, true]) {
  test((menu ? "Menu" : "Direct") + " Rename cannot restore a chat deleted during the dialog", { timeout: 15000 }, async t => {
    const { panel, chat, store, reload } = setup(t, false);
    Object.assign(panel, { errors: new Map(), preview: {}, useChat() {}, _resetPostedLive() {} });
    chat.messages.push({ role: "user", content: "first" });
    await store.save(chat);
    const opened = Promise.withResolvers(), input = Promise.withResolvers();
    t.mock.method(windowStub, "showInputBox", () => { opened.resolve(); return input.promise; });
    const job = panel.onMessage(menu ? { type: "chatAction", action: "rename", id: chat.id } : { type: "rename" });
    await opened.promise;
    if (menu) panel.chat = Engine.newChat();
    assert.ok(reload().remove(chat.id));
    input.resolve("Stale rename");
    await job;
    assert.equal(reload().load(chat.id), null);
    assert.notEqual(panel.chat.id, chat.id);
    assert.equal(panel.chat.title, "New chat");
  });
}

for (const assist of [false, true]) {
  const lane = assist ? "Assist" : "Tool";
  test(lane + " does not announce or restore an automatic title after peer deletion", { timeout: 15000 }, async t => {
    const { panel, store, chat, gateway, events, reload } = setup(t, assist);
    chat.messages.push({ role: "user", content: "first" }, { role: "assistant", content: "answer" });
    await store.save(chat);
    const saved = Promise.withResolvers(), save = store.save.bind(store);
    t.mock.method(store, "save", async (/** @type {any} */ c) => {
      assert.ok(reload().remove(chat.id));
      await save(c);
      saved.resolve();
    });
    gateway.reply = async () => ({ content: "Delayed name", usage: { total_tokens: 17 } });
    panel.createEngine(null)._title(chat);
    await saved.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!events.some(e => e.type === "titled"));
    assert.equal(reload().load(chat.id), null);
  });

  for (const late of ["title", "usage", "title and usage", "menu rename", "direct rename", "peer rename"]) {
    if (assist && late !== "title and usage") continue;
    test(lane + " keeps admitted history and saved Review and Undo after late " + late, { timeout: 15000 }, async t => {
      const { panel, store, chat, gateway, ask, reload, reviewed, undone, change, receipts, events } = setup(t, assist);
      const pending = Promise.withResolvers(), title = Promise.withResolvers(), saved = Promise.withResolvers();
      t.after(() => title.resolve({ content: "" }));
      const input = Promise.withResolvers(), opened = Promise.withResolvers();
      t.mock.method(windowStub, "showInputBox", () => { opened.resolve(); return input.promise; });
      let renaming;
      let calls = 0;
      gateway.reply = async (/** @type {any} */ request) => {
        if (calls === 2 && (late === "menu rename" || late === "direct rename")) {
          renaming = panel.onMessage(late === "direct rename" ? { type: "rename" }
            : { type: "chatAction", action: "rename", id: chat.id });
          await opened.promise;
        }
        request.beforeSend();
        request.beforeAttempt?.();
        request.onDispatch?.();
        if (++calls === 2) { pending.resolve(request.messages); return title.promise; }
        if (calls === 3) {
          const args = { path: change.shown, content: "new" };
          return assist ? { content: "```tool\n" + JSON.stringify({ tool: "write_file", ...args }) + "\n```", calls: [] }
            : { content: "", calls: [{ id: "edit", name: "write_file", arguments: JSON.stringify(args) }] };
        }
        return { content: "Done.", calls: [] };
      };
      await ask();
      assert.doesNotMatch(JSON.stringify(await pending.promise), /note-content/);
      await ask(true);
      assert.deepEqual(receipts, [[chat.id, "chip", true]]);
      assert.equal(calls, 4);
      const before = store.read(chat.id);
      assert.equal(before.messages.length, 6);
      assert.match(before.messages[2].content, /note-content/);
      if (renaming) {
        if (late === "direct rename") panel.chat = Engine.newChat();
        input.resolve("My title");
        await renaming;
        const disk = reload().load(chat.id);
        assert.deepEqual(disk.messages, before.messages);
        assert.equal(disk.title, "My title");
        if (late === "direct rename") assert.equal(panel.chat.title, "New chat");
      }
      if (late === "peer rename") {
        const peer = reload(), copy = peer.load(chat.id);
        await peer.save(Object.assign(copy, { title: "My title", titleSource: "user", pinned: true }));
      }
      if (late === "usage") {
        panel.chat.title = "My title";
        panel.chat.titleSource = "user";
        await store.save(panel.chat);
        panel.chat = Engine.newChat(); // The late write still belongs to the now-background chat.
      }
      const save = store.save.bind(store);
      t.mock.method(store, "save", async (/** @type {any} */ c) => {
        await save(c);
        saved.resolve();
      });
      title.resolve({ content: "Delayed name", ...(late === "title" ? {} : { usage: { total_tokens: 17 } }) });
      await saved.promise;
      await new Promise(resolve => setImmediate(resolve)); // Include any titled event after the checkpoint.
      const reader = reload();
      const after = reader.load(chat.id);
      assert.deepEqual(after.messages, before.messages);
      const manual = late === "usage" || late.endsWith("rename");
      assert.deepEqual([after.title, after.titleSource], manual ? ["My title", "user"] : ["Delayed name", "auto"]);
      if (late === "peer rename") assert.equal(after.pinned, true);
      if (manual) assert.ok(!events.some(e => e.type === "titled"));
      const field = assist ? "assistTokens" : "tokens";
      assert.equal(after.usage[field], (before.usage[field] || 0) + (late === "title" ? 0 : 17));
      panel.store = reader;
      panel.chat = after;
      const step = { id: after.messages[4].tool_call_id, at: 4, chatId: after.id, itemsKey: panel.itemsKey() };
      await panel.onMessage({ type: "review", ...step });
      await panel.onMessage({ type: "undo", ...step });
      assert.deepEqual(reviewed, [change]);
      assert.deepEqual(undone, [change]);
      assert.equal(reload().load(chat.id).messages[4].meta.undone, true);
    });
  }

  for (const outcome of ["retry", "late title", "other save", "stop", "denied", "write failure", "changed file"]) {
    if (assist && outcome !== "retry") continue;
    test(lane + " 503 while saving an admitted turn: " + outcome, { timeout: 15000 }, async t => {
      const { panel, store, chat, gateway, settings, ask, reload, events, receipts } = setup(t, assist);
      const title = Promise.withResolvers();
      if (outcome === "late title") {
        const previous = gateway.reply;
        const started = Promise.withResolvers();
        gateway.reply = async () => { started.resolve(); return title.promise; };
        chat.messages.push({ role: "user", content: "first" }, { role: "assistant", content: "Done." });
        panel.createEngine(null)._title(chat);
        await started.promise;
        gateway.reply = previous;
        await store.save(chat);
      }
      const writing = Promise.withResolvers(), release = Promise.withResolvers();
      const waiting = Promise.withResolvers(), finished = Promise.withResolvers();
      const write = store.write.bind(store);
      let first = true;
      t.mock.method(store, "write", async (/** @type {any} */ c) => {
        if (c === chat) return write(c);
        if (!first) {
          if (outcome === "other save") await finished.promise;
          return write(c);
        }
        first = false;
        writing.resolve();
        await release.promise;
        if (outcome === "write failure") throw new Error("Checkpoint failed");
        await write(c);
        if (outcome === "changed file") fs.appendFileSync(store.file(chat.id), "\n");
      });
      // Observe the retry barrier itself. No timer guess about when the
      // gateway will finish processing the 503 and its Retry-After.
      const reply = gateway.reply.bind(gateway);
      gateway.reply = (/** @type {any} */ request) => reply({ ...request, beforeRetry: () => {
        const checkpoint = request.beforeRetry();
        waiting.resolve();
        return checkpoint;
      } }).finally(() => finished.resolve());
      /** @type {string[]} */
      const bodies = [];
      t.mock.method(require("node:http"), "request", () => {
        const req = Object.assign(new EventEmitter(), {
          setTimeout() {}, destroy() {},
          end(/** @type {Buffer} */ body) {
            const busy = !bodies.length;
            bodies.push(String(body));
            const data = { choices: [{ delta: { content: "Done." }, finish_reason: "stop" }], usage: { total_tokens: 41 } };
            const res = Readable.from([Buffer.from(busy ? "{}" : "data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n")]);
            req.emit("finish");
            req.emit("response", Object.assign(res, { statusCode: busy ? 503 : 200,
              headers: { "content-type": "text/event-stream", "retry-after": "0.001" } }));
          },
        });
        return req;
      });
      const job = ask(true);
      let other;
      try {
        await writing.promise;
        assert.equal(await Promise.race([waiting.promise.then(() => true), finished.promise.then(() => false)]), true,
          "gateway reached the retry barrier before returning");
        assert.ok(store.saving.has(chat.id));
        assert.equal(bodies.length, 1);
        if (outcome === "other save") other = store.save(panel.chat);
        if (outcome === "late title") {
          const queued = Promise.withResolvers();
          const save = store.save.bind(store);
          t.mock.method(store, "save", (/** @type {any} */ c) => { queued.resolve(); return save(c); });
          title.resolve({ content: "Late name", usage: { total_tokens: 17 } });
          await queued.promise;
        }
        if (outcome === "denied") settings.modelAllowed = () => false;
        if (outcome === "stop") {
          panel.runs.get(chat.id).engine.stop();
          await finished.promise;
        }
      } finally {
        release.resolve();
        await Promise.all([job, other]);
      }
      assert.equal(events.filter(e => e.type === "retrying").length, 1);
      assert.deepEqual(receipts, [[chat.id, "chip", true]]);
      const retried = outcome === "retry" || outcome === "late title";
      assert.equal(bodies.length, retried ? 2 : 1);
      assert.match(bodies[0], /note-content/);
      const after = reload().load(chat.id);
      assert.match(after.messages.find((/** @type {any} */ m) => m.meta?.personalNote).content, /note-content/);
      if (retried) {
        assert.equal(bodies[1], bodies[0]);
        assert.equal(events.filter(e => e.type === "usage").length, outcome === "late title" ? 2 : 1);
        if (outcome === "late title") assert.equal(after.title, "Late name");
        assert.equal(panel.chat.messages.at(-1).content, "Done.");
      } else {
        assert.ok(events.some(e => e.type === (outcome === "stop" ? "stopped" : "error")));
        if (outcome === "write failure") assert.equal(events.find(e => e.type === "error").message, "Checkpoint failed");
      }
    });
  }
}
