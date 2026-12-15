// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Engine } = require("../src/engine.js");
const { KnowledgeSend } = require("../src/knowledge-send.js");
const { GatewayClient } = require("../src/gateway.js");
const { RunRegistry } = require("../src/runs.js");
const { ChatStore } = require("../src/store.js");

const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? { workspace: { isTrusted: true }, window: {} } : load.call(this, request, ...rest);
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

for (const assist of [false, true]) {
  const lane = assist ? "Assist" : "Tool";
  for (const late of ["title", "usage", "title and usage"]) {
    test(lane + " keeps admitted history and saved Review and Undo after late " + late, { timeout: 15000 }, async t => {
      const { panel, store, chat, gateway, ask, reload, reviewed, undone, change, receipts } = setup(t, assist);
      const pending = Promise.withResolvers(), title = Promise.withResolvers(), saved = Promise.withResolvers();
      let calls = 0;
      gateway.reply = async (/** @type {any} */ request) => {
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
      if (late === "usage") {
        panel.chat.title = "My title";
        panel.chat.titleSource = "user";
        await store.save(panel.chat);
        panel.chat = Engine.newChat(); // The late write still belongs to the now-background chat.
      }
      const save = store.save.bind(store);
      t.mock.method(store, "save", async (/** @type {any} */ c) => {
        await save(c);
        if (late === "usage" || c.title === "Delayed name") saved.resolve();
      });
      title.resolve({ content: "Delayed name", ...(late === "title" ? {} : { usage: { total_tokens: 17 } }) });
      await saved.promise;
      const reader = reload();
      const after = reader.load(chat.id);
      assert.deepEqual(after.messages, before.messages);
      assert.equal(after.title, late === "usage" ? "My title" : "Delayed name");
      const field = assist ? "assistTokens" : "tokens";
      assert.equal(after.usage[field], (before.usage[field] || 0) + (late === "title" ? 0 : 17));
      panel.store = reader;
      panel.chat = after;
      const id = after.messages[4].tool_call_id;
      await panel.onMessage({ type: "review", id });
      await panel.onMessage({ type: "undo", id });
      assert.deepEqual(reviewed, [change]);
      assert.deepEqual(undone, [change]);
      assert.equal(reload().load(chat.id).messages[4].meta.undone, true);
    });
  }
}
