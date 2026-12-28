// @ts-check
"use strict";
// Compact scripted choices in the SQLite and editor fixtures. Pick the
// version from the actual outbound rows, without access to the store.
/** @param {any[]} messages @param {string} choice */
function commitLine(messages, choice) {
  const [kind, topic, text, file] = choice.split("|");
  const scope = kind.endsWith("Personal") ? "personal" : "project";
  const rows = messages.flatMap(m => String(m.content).split("\n").filter(line => line.startsWith('[{"topic":')).flatMap(line => JSON.parse(line)));
  const old = rows.find(r => r.scope === scope && (r.topic === topic || (file && r.path === file && r.text === text)));
  const retire = kind.startsWith("Remove");
  const args = { tool: "memory_commit", scope, action: retire ? "retire" : old ? "replace" : "create",
    ...(old ? { ref: old.ref } : { topic }), ...(retire && text ? { path: old?.path, evidence: text } : retire ? {} : { text, path: file }) };
  return "\nSOLDER_MEMORY|" + JSON.stringify(args);
}
module.exports = { commitLine, knowledgeSendFixture };

/** @type {ReturnType<typeof createKnowledgeSendFixture> | undefined} */
let cachedFixture;

/** Lazy per-process fixture shared by knowledge-send and knowledge-send-memory tests.
 * Keeping imports inside the factory avoids touching vscode/Module._load when this helper
 * is imported from VS Code checks or discovered directly by node --test. */
function knowledgeSendFixture() {
  return (cachedFixture ??= createKnowledgeSendFixture());
}

function createKnowledgeSendFixture() {
  const assert = require("node:assert/strict");
  const { EventEmitter, once } = require("node:events");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const Module = require("node:module");
  const { Engine } = require("../src/engine.js");
  const { KnowledgeUI } = require("../src/knowledge-ui.js");
  const { ChatStore } = require("../src/store.js");
  const { ProjectList, createProject } = require("../src/projects.js");
  const { GatewayClient } = require("../src/gateway.js");
  const { RunRegistry } = require("../src/runs.js");
  const { EmbedBudget } = require("../src/docs.js");

  const load = /** @type {any} */ (Module)._load;
  const base = "http://localhost/";
  let endpoint = base;
  const api = /** @type {any} */ ({
    env: {}, workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({
      get: (/** @type {string} */ key, /** @type {any} */ fallback) => key === "endpoint" ? endpoint : fallback,
    }) },
    ProgressLocation: { Notification: 1 },
    window: {
      showInformationMessage() {}, showWarningMessage: async () => "Attach", showQuickPick: async (/** @type {any[]} */ rows) => rows[1],
      withProgress: (/** @type {any} */ _options, /** @type {any} */ task) => task({ report() {} }, { onCancellationRequested() {} }),
    },
  });
  /** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
    return request === "vscode" ? api : load.call(this, request, ...rest);
  };
  let SolderPanel, automaticMemory, policy, VisualPreview;
  try {
    ({ SolderPanel } = require("../src/panel.js"));
    ({ automaticMemory, policy } = require("../src/config.js"));
    ({ VisualPreview } = require("../src/visual-preview.js"));
  } finally {
    /** @type {any} */ (Module)._load = load;
  }

  const marker = "private-finding-725";

  /** @param {import("node:test").TestContext} t @param {boolean} assist */
  async function setup(t, assist, inProject = false, profile = "store") {
    endpoint = base;
    // TEMP may use an 8.3 alias on Windows. Static Preview requires the original path.
    const top = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "kn-"));
    t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));
    const root = path.join(top, "ws"), storage = path.join(top, profile);
    fs.mkdirSync(root);
    const store = new ChatStore(storage);
    const other = new ChatStore(storage);
    const chat = /** @type {any} */ (Engine.newChat());
    chat.model = "model-a";
    chat.home = root;
    chat.messages.push({ role: "user", content: "first" }, { role: "assistant", content: "answer" });
    const projects = new ProjectList(path.join(storage, "projects.json"));
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    createProject(project);
    projects.add(project);
    if (inProject) {
      chat.folder = "origin";
      chat.project = path.join(root, chat.folder);
      fs.mkdirSync(chat.project);
      createProject(chat.project);
      projects.add(chat.project);
    }
    await store.save(chat);
    const receipts = new EventEmitter();
    /** @type {any[]} */
    const sent = [], posted = [], events = [];
    const gateway = /** @type {any} */ (new GatewayClient({ endpoint, apiKey: "" }));
    gateway._wholeOnce = async (/** @type {Buffer} */ body) => { sent.push(JSON.parse(String(body))); return { content: "Title", calls: [] }; };
    gateway._streamOnce = async (/** @type {Buffer} */ body, /** @type {any[]} */ ...args) => {
      args.at(-1)?.();
      sent.push(JSON.parse(String(body)));
      return { content: "Done.", calls: [] };
    };
    const settings = { automaticMemory: false, model: "model-a", modelAllowed: (/** @type {string} */ _id) => true, maxRounds: 2,
      compactAt: 100000, cacheDiscount: "on", assistModels: assist ? ["model-a", "model-b"] : [] };
    const panel = Object.assign(Object.create(SolderPanel.prototype), {
      store, projects, chat, context: { globalStorageUri: { scheme: "file", fsPath: storage } },
      preview: {},
      tools: { roots: () => [root], attached: new Set() }, toolsFor: () => ({}), useChat() {},
      folderMissing: () => false, settings: () => settings, scratchNoteFor: () => "", client: () => gateway,
      view: { webview: { postMessage(/** @type {any} */ m) {
        posted.push(m);
        if (m.type === "noteResult") receipts.emit(m.handle, m);
      } } },
      promptContext: () => ({ workspace: root }), errors: new Map(), awayDone: [], unreadChats: new Map(),
      draftReceipts: new Map(), submitting: new Set(),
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
    const execute = t.mock.method(panel, "executeRun");
    const run = async (message = request) => {
      // A synchronous rejection has no run. A dispatch can post its receipt
      // before completion, while a late rejection posts it after the run ends.
      const id = message.chatId || panel.chat.id;
      const send = async () => {
        const receipt = message.knowledge ? once(receipts, message.knowledge) : null;
        const before = execute.mock.callCount();
        await panel.onMessage(message);
        for (const call of execute.mock.calls.slice(before)) await call.result;
        if (receipt) assert.equal((await receipt)[0].chatId, id);
        assert.equal(panel.runs.size, 0);
        await store.saving.get(id);
      };
      const deadline = Promise.withResolvers();
      const timer = setTimeout(() => deadline.reject(new Error("Timed out waiting for Send completion and receipt")), 30_000);
      try { await Promise.race([send(), deadline.promise]); }
      finally { clearTimeout(timer); }
    };
    return { panel, scope, note, project, chat, ui, gateway, sent, posted, settings, store, other, handle, request, run, events };
  }

  /** @param {import("node:test").TestContext} t */
  async function memorySetup(t) {
    const s = await setup(t, false, true);
    s.settings.automaticMemory = true;
    const { panel, ui, scope, chat, gateway, sent, run, settings, posted } = s;
    ui.pending.clear();
    const memory = ui.memory;
    t.after(() => memory.cancel());
    const initial = memory.read(scope);
    initial.endpoint = memory.route(chat).endpoint;
    memory.write(scope, initial);
    const fresh = (project = chat.project) => {
      panel.chat = { ...Engine.newChat(), home: chat.home, model: chat.model, project, folder: project, titleSource: "user" };
      return panel.chat;
    };
    fresh();
    const stream = gateway._streamOnce;
    const ask = async (/** @type {string} */ text, line = "", /** @type {(() => Promise<void>) | undefined} */ after = undefined) => {
      gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
        const result = await stream(...args);
        await after?.();
        const content = "Done." + (line ? commitLine(sent.at(-1).messages, line) : "");
        args[1](content.slice(0, 12));
        args[1](content.slice(12));
        return { ...result, finishReason: "stop", content, session: { fields: { session_id: "synthetic" } } };
      };
      const before = sent.length;
      await run({ type: "send", text, chatId: panel.chat.id });
      assert.equal(sent.length, before + 1);
      return JSON.stringify(sent.at(-1));
    };
    const browse = async (extra = {}) => {
      panel.setup ??= {};
      panel.settingsScreen ??= { view: {}, _activeTab: "memory" };
      const brain = memory.page.brain(settings);
      const before = posted.length;
      await panel.onMessage({ type: "memoryPage", chatId: panel.chat.id, context: brain.context, personal: false, ...extra });
      return posted[before];
    };
    return { ...s, ask, fresh, memory, browse };
  }

  /** Drive the same native controls as Project knowledge, using synthetic picker answers.
   * @param {KnowledgeUI} ui */
  function memoryControls(ui) {
    const { memory, panel } = ui;
    const steps = /** @type {any[]} */ ([]);
    ui.api = { ...api, window: {
      showQuickPick(/** @type {any[]} */ items) {
        const choice = steps.shift();
        return items.find((/** @type {any} */ item) => (item.action || item) === choice);
      },
      showWarningMessage: () => steps.shift(), showInformationMessage: () => steps.shift(), showInputBox: () => steps.shift(),
    } };
    return async (/** @type {boolean} */ personal, /** @type {string[]} */ ...actions) => {
      steps.push(...actions);
      await memory.open(ui.choices(panel.chat, true)[0], personal);
      assert.deepEqual(steps, []);
    };
  }

  /** A synthetic vector space with one axis per related group and an orthogonal distractor.
   * Assert on serialized gateway requests. This tests ranking and routing, not a particular model's quality.
   * @param {import("node:test").TestContext} t @param {(text:string)=>number[]} [embed] */
  async function meaningSetup(t, embed) {
    const s = await memorySetup(t);
    const { panel, gateway } = s;
    const requests = /** @type {string[][]} */ ([]);
    const usage = new EmbedBudget(path.join(panel.context.globalStorageUri.fsPath, "budget.json"));
    panel.memoryModel = () => ({ model: "embed-a", floor: 0.6 });
    gateway.embeddingsEndpoint = base + "embeddings";
    Object.assign(panel.tools, {
      embedFree: () => false, embedBudget: () => usage, embedBudgetSetting: () => 250000, embedRateSetting: () => 0,
      embedder: (/** @type {string} */ model, /** @type {string[]} */ input, /** @type {AbortSignal} */ signal, /** @type {boolean} */ once) => gateway.embed({ model, input, signal, once }),
    });
    const axes = [/ldap|domain accounts/i, /interfaces|screen density/i, /repair|broken/i];
    gateway._request = async (/** @type {string} */ url, /** @type {Buffer} */ body) => {
      const { model, input } = JSON.parse(String(body));
      assert.equal(url, base + "embeddings");
      assert.equal(model, "embed-a");
      requests.push(input);
      const data = input.map((/** @type {string} */ text, /** @type {number} */ index) => ({
        index, embedding: embed ? embed(text) : [...axes.map(pattern => Number(pattern.test(text))), 0.1],
      }));
      return { status: 200, headers: {}, text: JSON.stringify({ data: data.reverse(), usage: { prompt_tokens: 31 } }) };
    };
    return { ...s, pick: memoryControls(panel.knowledge), requests, usage };
  }

  return {
    base, marker, api, SolderPanel, automaticMemory, policy, VisualPreview,
    setup, memorySetup, memoryControls, meaningSetup,
    get endpoint() { return endpoint; },
    set endpoint(value) { endpoint = value; },
  };
}
