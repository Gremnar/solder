// @ts-check
"use strict";
// Real panel Send, Engine, gateway validation and ChatStore. No socket or editor.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { commitLine } = require("./memory-input.js");
const { Engine } = require("../src/engine.js");
const { snapshot, digest } = require("../src/knowledge.js");
const { KnowledgeUI } = require("../src/knowledge-ui.js");
const { ChatStore } = require("../src/store.js");
const { ProjectList, createProject } = require("../src/projects.js");
const { GatewayClient, GatewayError } = require("../src/gateway.js");
const { RunRegistry } = require("../src/runs.js");
const { unzip, EmbedBudget } = require("../src/docs.js");
const { png } = require("./png.js");
const { routeKey } = require("../src/visual.js");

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
const { SolderPanel } = require("../src/panel.js");
const { automaticMemory, policy } = require("../src/config.js");
const { VisualPreview } = require("../src/visual-preview.js");
/** @type {any} */ (Module)._load = load;

const marker = "private-finding-725";

/** Real state construction, no transport. */
function receiptPanel() {
  const chat = { ...Engine.newChat(), model: "model-a" };
  const posted = /** @type {any[]} */ ([]);
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    chat, runs: new Map(), noteReceipts: new Map(), drafts: new Map(), errors: new Map(), lastAnswers: new Map(),
    draftReceipts: new Map(), submitting: new Set(), preview: {},
    view: { visible: true, webview: { postMessage(/** @type {any} */ m) { posted.push(m); return false; } } },
    knowledge: { pending: new Map() }, setup: {}, settingsScreen: {}, projects: { paths: () => [] },
    tools: { root: () => "synthetic", roots: () => ["synthetic"] }, models: [], _itemsCache: {}, settings: () => ({ model: "model-a", compactAt: 100000 }),
    updateStatusBar() {}, itemsKey: () => "1", items: () => ({ items: [] }), scopedChats: () => [],
    projectsState: () => null, elsewhere: () => null, pet: () => null,
    send() { assert.fail("delivery must never resend"); },
  });
  return { panel, chatId: chat.id, posted };
}

for (const sent of [false, true]) test("lost note result replays the current state without a second Send, sent " + sent, async t => {
  const { panel, chatId, posted } = receiptPanel();
  const delivery = t.mock.method(panel, "postReceipt");
  const handle = "note";
  panel.view.webview.postMessage = (/** @type {any} */ m) => {
    posted.push(m);
    if (posted.length === 1) return Promise.reject(new Error("lost result"));
    return Promise.resolve(posted.length > 2);
  };
  panel.noteResult(chatId, handle, sent);
  panel.knowledge.pending.set(chatId, { chip: { id: "new" } });
  await delivery.mock.calls[0].result;
  assert.deepEqual(posted.map(m => m.type), ["noteResult", "state", "state"]);
  assert.deepEqual(posted[2].noteReceipts, [{ chatId, handle, sent, target: chatId }]);
  assert.equal(posted[2].attachments[0].id, "new");
  assert.deepEqual(posted[2].chat.items, [], "retry includes items lost with the first state");
  await panel.onMessage({ type: "send", knowledge: handle, chatId });
  assert.equal(posted.length, 4);
  assert.deepEqual(posted[3], posted[0]);
});

for (const accepted of [false, true]) test("lost draft outcome unblocks Send without resubmission, accepted " + accepted, async t => {
  const { panel, chatId, posted } = receiptPanel();
  const delivery = t.mock.method(panel, "postReceipt");
  const handle = t.mock.method(panel, "handleMessage", async () => accepted);
  panel.view.webview.postMessage = (/** @type {any} */ m) => {
    posted.push(m);
    if (posted.length === 1) throw new Error("delivery failed");
    return true;
  };
  const request = { type: "send", chatId, draftId: "draft", text: "inspect" };
  await panel.onMessage(request);
  await delivery.mock.calls[0].result;
  assert.deepEqual(posted.map(m => m.type), ["draftResult", "state"]);
  assert.deepEqual(posted[1].draftReceipts, [{ type: "draftResult", draftId: "draft", chatId, accepted }]);
  assert.deepEqual(posted[1].submitting, []);
  await panel.onMessage(request);
  assert.equal(handle.mock.callCount(), 1);
  assert.deepEqual(posted[2], posted[0]);
});

test("receipt recovery stops after two failed state posts or a view change", async () => {
  for (const mode of ["offline", "hidden", "replaced"]) {
    const { panel, posted } = receiptPanel();
    const result = panel.postReceipt({ type: "noteResult" });
    if (mode === "hidden") panel.view.visible = false;
    if (mode === "replaced") panel.view = { ...panel.view };
    await result;
    assert.equal(posted.length, mode === "offline" ? 3 : 1);
  }
});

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

for (const assist of [false, true]) {
  const lane = assist ? "Assist" : "Tool";
  for (const change of ["project", "listed project move", "model", "policy", "endpoint", "forget", "switch", "reload", "stop", "deletion", "history"]) {
    test(lane + " never saves or sends a rejected personal turn after " + change, async (t) => {
      const move = change === "listed project move";
      const s = await setup(t, assist, move);
      const { chat, store, other, project, panel, gateway, settings, scope, note, ui, handle, sent } = s;
      if (move) {
        assert.ok(panel.projects.has(chat.project) && panel.projects.has(project));
        assert.notEqual(chat.project, project);
        assert.equal(scope.root, fs.realpathSync.native(chat.project));
      }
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
        if (move) {
          const peer = Object.assign(Object.create(SolderPanel.prototype), {
            store: other, chat: foreign, projects: new ProjectList(panel.projects.file), runs: new RunRegistry(), preview: {},
            tools: { roots: () => [chat.home], root: () => chat.home, rootOf: () => chat.home }, useChat() {}, post() {},
          });
          await peer.moveChatToProject(chat.id, project);
        }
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
      if (move) {
        assert.equal(JSON.parse(String(store.text(chat.id))).project, project);
        assert.equal(panel.chat.project, project);
        const [destination] = ui.choices();
        assert.notEqual(destination.key, scope.key);
        assert.deepEqual(ui.store.list(destination), []);
        assert.deepEqual(ui.store.list(scope), [note]);
      }
      if (change === "policy") {
        settings.modelAllowed = () => true;
        ui.store.forget(scope, note);
        await s.run(/** @type {any} */ ({ type: "send", text: "ordinary" }));
        assert.ok(sent.length);
        assert.doesNotMatch(JSON.stringify(sent), /private-finding|rejected-draft-17/);
      }
    });
  }

  for (const outcome of ["dispatch", "denied", "stop", "rename", "recipient", "history", "deletion"]) {
    test(lane + " naming during note preflight waits for " + outcome, { timeout: 15000 }, async t => {
      const { panel, chat, gateway, store, other, settings, sent, handle, run, events } = await setup(t, assist);
      const reply = Promise.withResolvers(), started = Promise.withResolvers(), arrived = Promise.withResolvers();
      const finished = Promise.withResolvers(), engine = panel.createEngine(null);
      const clientReply = gateway.reply, apply = engine.host.updateTitle;
      gateway.reply = (/** @type {any} */ request) => { started.resolve(request.messages); return reply.promise; };
      engine.host.updateTitle = async (/** @type {any[]} */ ...args) => {
        arrived.resolve();
        try { await apply(...args); finished.resolve(); } catch (error) { finished.reject(error); }
      };
      engine._title(chat);
      assert.doesNotMatch(JSON.stringify(await started.promise), /private-finding/);
      gateway.reply = clientReply;
      const original = JSON.stringify(chat);
      let staged;
      gateway._waitCooldown = async () => {
        reply.resolve({ content: "Delayed name", usage: { total_tokens: 17 } });
        await arrived.promise;
        staged = JSON.stringify(chat);
        if (outcome === "denied") settings.modelAllowed = () => false;
        if (outcome === "stop") panel.runs.get(chat.id).engine.stop();
        if (outcome === "deletion") other.remove(chat.id);
        if (["rename", "recipient", "history"].includes(outcome)) {
          const peer = other.load(chat.id);
          if (outcome === "rename") Object.assign(peer, { title: "Peer name", titleSource: "user" });
          if (outcome === "recipient") peer.model = "model-b";
          if (outcome === "history") peer.messages.push({ role: "user", content: "newer" });
          await other.save(peer);
        }
      };
      await run();
      await finished.promise;
      await store.saving.get(chat.id);
      const dispatched = outcome === "dispatch";
      assert.equal(sent.length, dispatched ? 1 : 0);
      assert.equal(panel.noteReceipts.get(handle).sent, dispatched);
      assert.equal(staged, original);
      const after = other.load(chat.id);
      if (outcome === "deletion") {
        assert.equal(after, null);
        assert.notEqual(panel.chat.id, chat.id);
        return;
      }
      assert.equal(after.title, outcome === "rename" ? "Peer name" : "Delayed name");
      assert.equal(after.titleSource, outcome === "rename" ? "user" : "auto");
      assert.equal(after.model, outcome === "recipient" ? "model-b" : "model-a");
      if (outcome === "history") assert.equal(after.messages.at(-1).content, "newer");
      assert.equal(JSON.stringify(after).includes(marker), dispatched);
      assert.equal(after.messages.length, dispatched ? 4 : outcome === "history" ? 3 : 2);
      assert.equal(events.filter(e => e.type === "usage").length, dispatched ? 2 : 1);
      if (!assist) assert.equal(after.usage.side, 17);
      if (!dispatched || !assist) assert.equal(after.usage[assist ? "assistTokens" : "tokens"], 17);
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

/** A real note and Preview grant. Only the canvas and consent are synthetic.
 * @param {import("node:test").TestContext} t */
async function combined(t) {
  const s = await setup(t, false);
  const { panel, chat, gateway } = s;
  const file = path.join(chat.home, "card.html");
  fs.writeFileSync(file, "<p>card</p>");
  panel.models = [{ id: chat.model, vision: true, route: routeKey(gateway.endpoint, chat.model) }];
  Object.assign(panel.tools, { shown: () => "card.html", scratchPath: () => "", base: () => chat.home });
  panel.focusInput = () => {};
  api.commands = { executeCommand() {} };
  let id = 0;
  const view = panel.preview.visual = new VisualPreview(panel, file, () => "chip-" + ++id, 10);
  view.consent = async () => true;
  const frame = { token: "frame", hash: view.source().hash, bytes: png(1024, 768, () => [25, 50, 75]), finish() {} };
  view.frame = frame;
  panel.attachPaste("ordinary attachment");
  await view.stage(frame, { type: "inspect", text: "marked passage" });
  const visualIds = panel.attachments.filter((/** @type {any} */ a) => a.visual).map((/** @type {any} */ a) => a.id);
  assert.equal(visualIds.length, 2);
  return { ...s, view, message: { ...s.request, visualIds } };
}

test("offscreen deletion keeps the Preview selection and retires the inspection before admission", async t => {
  const { panel, chat, message, store, other, sent, handle, view } = await combined(t);
  const stale = { ...message, composer: panel.composerVersion(panel.settings()) };
  assert.ok(view.grant);
  const neighbor = panel.chat = Engine.newChat();
  panel.attachPaste("neighbor paste");
  assert.ok(other.remove(chat.id));
  await panel.receiveMessage(panel.view, stale);
  await panel.receiveMessage(panel.view, stale);
  const receipt = panel.noteReceipts.get(handle);
  assert.ok(!receipt.sent && receipt.target !== chat.id && receipt.target !== neighbor.id);
  assert.equal(panel.chat, neighbor);
  assert.equal(panel.attachments[0].text, "neighbor paste");
  const chips = panel.drafts.get(receipt.target);
  assert.equal(chips.length, 2);
  assert.equal(chips[0].text, "ordinary attachment");
  assert.match(chips[1].text, /marked passage/);
  assert.ok(!chips.some(a => a.kind === "image"));
  assert.ok(!view.grant && !view.urls.size);
  assert.ok(panel.chatById(receipt.target));
  assert.equal(store.text(chat.id), null);
  assert.equal(store.text(receipt.target), null);
  assert.equal(sent.length, 0);
});

test("a changed ordinary chip blocks the displayed note and Preview until a fresh explicit Send", async t => {
  const { panel, chat, message, sent, store, ui, handle, view } = await combined(t);
  const stale = { ...message, composer: panel.composerVersion(panel.settings()) };
  panel.attachPaste("last change");
  const chips = panel.attachments.slice();
  await panel.receiveMessage(panel.view, stale);
  assert.equal(panel.noteReceipts.get(handle)?.sent, false);
  const knowledge = ui.pending.get(chat.id).chip.id;
  assert.notEqual(knowledge, handle);
  await panel.receiveMessage(panel.view, stale);
  assert.equal(ui.pending.get(chat.id).chip.id, knowledge);
  assert.deepEqual(panel.attachments, chips);
  assert.ok(view.grant);
  assert.equal(sent.length, 0);
  assert.ok(!String(store.text(chat.id)).includes(marker));

  const fresh = { ...message, knowledge, composer: panel.composerVersion(panel.settings()) };
  await panel.receiveMessage(panel.view, fresh);
  for (const call of panel.executeRun.mock.calls) await call.result;
  await store.saving.get(chat.id);
  await panel.receiveMessage(panel.view, fresh);
  assert.equal(panel.noteReceipts.get(knowledge)?.sent, true);
  assert.equal(sent.length, 1);
  for (const part of [marker, "marked passage", "last change", "data:image/png"])
    assert.ok(JSON.stringify(sent).includes(part), part);
  assert.doesNotMatch(String(store.text(chat.id)), /data:image/);
  assert.equal(view.urls.size, 0);
});

for (const fail of ["none", "route", "note", "visual", "model", "policy", "stale chip"]) {
  test("joint note and Preview admission, " + fail, async t => {
    const { gateway, panel, ui, note, scope, chat, view, message, run, sent, posted, store, settings } = await combined(t);
    if (fail === "stale chip") message.visualIds.pop();
    gateway._waitCooldown = async () => {
      if (fail === "route") panel.client = () => ({ endpoint: gateway.endpoint });
      if (fail === "note") ui.store.forget(scope, note);
      if (fail === "visual") panel.models[0].vision = false;
      if (fail === "model") chat.model = "model-b";
      if (fail === "policy") settings.modelAllowed = () => false;
    };
    await run(message);
    const ok = fail === "none";
    assert.equal(sent.length, Number(ok), JSON.stringify(posted));
    assert.deepEqual(posted.filter(m => m.type === "noteResult").map(m => m.sent), [ok]);
    assert.ok(!posted.some(m => m.type === "draftResult" || m.type === "restore"));
    assert.equal(view.urls.size, 0);
    assert.equal(String(store.text(chat.id)).includes(marker), ok);
    assert.doesNotMatch(String(store.text(chat.id)), /data:image/);
    assert.ok(!fs.existsSync(panel.imagesFolder()));
    if (ok) {
      for (const text of [marker, "data:image/png", "ordinary attachment", "marked passage"])
        assert.ok(JSON.stringify(sent).includes(text), text);
      assert.equal(panel.attachments.length, 0);
      assert.equal(view.chat, panel.chat);
    } else {
      assert.equal(panel.attachments[0].text, "ordinary attachment");
      assert.ok(panel.attachments.some((/** @type {any} */ a) => a.text?.includes("marked passage")));
      if (!view.grant) assert.ok(!panel.attachments.some((/** @type {any} */ a) => a.kind === "image"));
    }
  });
}

for (const change of ["stable", "revoked", "retry", "revoked on retry"]) {
  test("background naming during joint note and Preview cooldown, " + change, { timeout: 15000 }, async t => {
    const { gateway, panel, message, sent, posted, run, chat, store, view } = await combined(t);
    const host = panel.host();
    /** @type {Promise<void> | undefined} */
    let naming;
    const retry = change.endsWith("retry");
    gateway._waitCooldown = async () => {
      if (sent.length !== Number(retry)) return;
      naming = host.updateTitle(chat.id, async (/** @type {any} */ target) => {
        target.title = "Previous question";
        target.titleSource = "auto";
        await store.save(target);
      });
      if (change.startsWith("revoked")) panel.models[0].vision = false;
    };
    const stream = gateway._streamOnce;
    gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
      const result = await stream(...args);
      if (retry && sent.length === 1)
        throw Object.assign(new GatewayError("busy", { status: 503, transient: true }), { retryAfterMs: 1 });
      return result;
    };
    await run(message);
    assert.ok(naming);
    await naming;
    assert.equal(sent.length, change === "revoked" ? 0 : change === "retry" ? 2 : 1);
    assert.deepEqual(posted.filter(m => m.type === "noteResult").map(m => m.sent), [sent.length > 0]);
    const disk = store.read(chat.id);
    assert.equal(disk.title, "Previous question");
    assert.equal(disk.messages.filter((/** @type {any} */ m) => m.meta?.personalNote).length, Number(sent.length > 0));
    assert.equal(JSON.stringify(disk).includes(marker), sent.length > 0);
    assert.doesNotMatch(JSON.stringify(disk), /data:image/);
    assert.equal(view.urls.size, 0);
  });
}

test("joint note and Preview retry rechecks support and never repeats the receipt", async t => {
  for (const revoke of [false, true]) {
    const { gateway, panel, message, sent, posted, run, chat, store } = await combined(t);
    const stream = gateway._streamOnce;
    gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
      const result = await stream(...args);
      if (sent.length > 1) return result;
      await store.saving.get(chat.id);
      if (revoke) panel.models[0].vision = false;
      throw Object.assign(new GatewayError("busy", { status: 503, transient: true }), { retryAfterMs: 1 });
    };
    await run(message);
    assert.equal(sent.length, revoke ? 1 : 2);
    assert.deepEqual(posted.filter(m => m.type === "noteResult").map(m => m.sent), [true]);
  }
});

test("Edit through a chat switch keeps the pending note, selection and both ordinary attachments on the source", async t => {
  const { panel, ui, chat, view, message, posted, store, sent, handle } = await combined(t);
  chat.messages[0].meta = { typed: "original question", attachments: [{ kind: "paste", text: "earlier paste", lines: 1 }] };
  await store.save(chat);
  const save = store.save.bind(store);
  const barrier = Promise.withResolvers();
  t.mock.method(store, "save", async (...args) => { await barrier.promise; return save(...args); });
  const edit = panel.changeMessage(true, 0);
  assert.ok(panel.editing.has(chat.id));
  await panel.onMessage({ type: "new" });
  const other = panel.chat;
  panel.attachPaste("other draft");
  barrier.resolve();
  await edit;
  assert.equal(panel.chat, other);
  assert.equal(panel.attachments.length, 1);
  assert.equal(panel.attachments[0].text, "other draft");
  assert.ok(!ui.pending.has(other.id));
  assert.equal(view.grant, null);
  const reply = posted.find(m => m.type === "editText");
  assert.equal(reply.chatId, chat.id);
  assert.equal(reply.text, "original question");
  assert.ok(!JSON.stringify(posted).includes(marker));
  await panel.onMessage({ type: "draftReceived", receipt: reply.receipt, chatId: other.id });
  assert.ok(panel.draftReplies.has(reply.receipt));
  await panel.onMessage({ type: "open", id: chat.id });
  assert.equal(panel.chat.id, chat.id);
  assert.deepEqual(panel.attachments.map((/** @type {any} */ a) => a.text),
    ["earlier paste", "ordinary attachment", "card.html\nmarked passage"]);
  assert.equal(ui.pending.get(chat.id).chip.id, handle);
  await panel.onMessage({ type: "draftReceived", receipt: reply.receipt, chatId: chat.id });
  assert.equal(panel.draftReplies.size, 0);
  await panel.onMessage(message); // queued Send still names the revoked inspection
  assert.equal(panel.noteReceipts.get(handle).sent, false);
  assert.equal(sent.length, 0);
  assert.equal(panel.attachments.length, 3);
});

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

test("command after another window deletes a chat redirects both receipts to the same fresh draft", async t => {
  const s = await setup(t, false);
  s.panel.attachPaste("kept");
  assert.ok(s.other.remove(s.chat.id));
  await s.panel.onMessage({ type: "command", name: "coordinate", arg: "align", chatId: s.chat.id, draftId: "question" });
  assert.equal(s.sent.length, 0);
  assert.notEqual(s.panel.chat.id, s.chat.id);
  assert.equal(s.panel.attachments[0].text, "kept");
  assert.equal(s.panel.noteReceipts.get(s.handle).target, s.panel.chat.id);
  assert.deepEqual(s.posted.at(-1), { type: "draftResult", draftId: "question", chatId: s.chat.id,
    accepted: false, target: s.panel.chat.id });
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

test("whole project ZIP skips the overlapping profile's note database and sidecars, preserving namesakes", async (t) => {
  const { panel, ui, sent } = await setup(t, false);
  // A listed project can contain the profile while the open workspace does not.
  const profile = path.dirname(ui.store.file);
  const folder = path.dirname(profile);
  createProject(folder);
  panel.projects.add(folder);
  panel.projectNames = new Map();
  panel.projectsView = {};
  assert.ok(fs.readFileSync(ui.store.file).includes(marker));
  const names = ["knowledge.sqlite", "knowledge.sqlite-wal", "knowledge.sqlite-shm", "knowledge.sqlite-journal"];
  for (const name of names) {
    if (name !== "knowledge.sqlite") fs.writeFileSync(path.join(profile, name), marker);
    fs.writeFileSync(path.join(folder, name), "project " + name);
  }

  const target = path.join(folder, "export.zip");
  const result = await panel.exportProject(folder, "all", target);
  assert.ok(result, panel.projectsView.notice);
  assert.deepEqual(result.skipped, []);
  const files = unzip(fs.readFileSync(target), () => true);
  assert.equal(files.size, result.files);
  const prefix = path.basename(folder) + "/";
  for (const name of names) {
    assert.equal(files.has(prefix + path.basename(profile) + "/" + name), false, name);
    assert.equal(files.get(prefix + name)?.toString(), "project " + name);
  }
  for (const [name, bytes] of files) assert.equal(bytes.includes(marker), false, name);
  assert.equal(sent.length, 0);
});

test("both panel exports omit private history after Forget and a new unsent note, without changing either", async (t) => {
  const { panel, ui, scope, note, chat, store, run, sent } = await setup(t, false, false, "bundle/.solder/profile");
  await run();
  assert.equal(sent.length, 1);
  ui.store.forget(scope, note);
  assert.deepEqual(ui.store.list(scope), []);
  const pending = ui.store.save(scope, { kind: "Decision", text: "unsent-private-731", source: null });
  await ui.actions(scope, pending);
  const history = String(store.text(chat.id));
  assert.ok(history.includes(marker));
  assert.ok(fs.readFileSync(ui.store.file).includes(pending.text));

  const profile = path.dirname(ui.store.file);
  const metadata = path.dirname(profile), folder = path.dirname(metadata);
  createProject(folder);
  panel.projects.add(folder);
  panel.projectNames = new Map();
  panel.projectsView = {};
  const legacy = path.join(metadata, "legacy");
  const scratch = path.join(metadata, "custom-scratch");
  panel.context.storageUri = { scheme: "file", fsPath: legacy };
  panel.tools.scratchRoot = () => scratch;
  const privateText = "private-export-327";
  for (const place of ["backups/b", "images/image.png", "pastes/p", "scratch/temp", "docs/docs.sqlite",
    "knowledge.sqlite-wal", "knowledge.sqlite-shm", "knowledge.sqlite-journal", "unknown-future-file"]) {
    const file = path.join(profile, place);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, privateText);
  }
  for (const dir of [legacy, scratch]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "chat.json"), privateText);
  }
  fs.writeFileSync(path.join(folder, "source.js"), "project code");
  fs.writeFileSync(path.join(folder, "AGENTS.md"), "project rules");
  fs.mkdirSync(path.join(metadata, "profile-copy"));
  fs.writeFileSync(path.join(metadata, "profile-copy", "projects.json"), "project list");
  for (const mode of ["own", "all"]) {
    const target = path.join(path.dirname(folder), mode + ".zip");
    const result = await panel.exportProject(folder, mode, target);
    assert.ok(result, panel.projectsView.notice);
    assert.deepEqual(result.skipped, []);
    const files = unzip(fs.readFileSync(target), () => true);
    assert.deepEqual([...files.keys()].sort(), ["bundle/.solder/profile-copy/projects.json", "bundle/.solder/project.json",
      "bundle/AGENTS.md", ...(mode === "all" ? ["bundle/source.js"] : [])]);
    assert.equal(files.get("bundle/.solder/profile-copy/projects.json")?.toString(), "project list");
    for (const [name, bytes] of files) {
      for (const canary of [marker, pending.text, privateText]) assert.equal(bytes.includes(canary), false, name);
    }
  }
  assert.equal(store.text(chat.id), history);
  assert.equal(ui.pending.get(chat.id)?.id, pending.id);
  assert.equal(sent.length, 1);
});

test("the panel refuses a project or destination inside storage without replacing anything", async (t) => {
  const { panel, ui, project, chat, store } = await setup(t, false);
  const profile = path.dirname(ui.store.file);
  const nested = path.join(profile, "nested");
  fs.mkdirSync(nested);
  createProject(nested);
  panel.projects.add(nested);
  panel.projectNames = new Map();
  panel.projectsView = {};
  const target = path.join(project, "archive.zip");
  fs.writeFileSync(target, "previous");
  const history = store.text(chat.id);
  assert.equal(await panel.exportProject(nested, "all", target), null);
  assert.match(panel.projectsView.notice, /outside Solder's private storage/);
  assert.equal(fs.readFileSync(target, "utf8"), "previous");
  assert.equal(await panel.exportProject(project, "own", store.file(chat.id)), null);
  assert.match(panel.projectsView.notice, /outside Solder's private storage/);
  assert.equal(store.text(chat.id), history);
});

// The composer sends presence only. The real bridge handles switches and restores.
const { composer } = require("./composer.js");

/** @param {import("node:test").TestContext} t */
async function navigation(t) {
  const f = await setup(t, false);
  f.store.homes = () => [f.chat.home];
  f.store.homeOf = () => f.chat.home;
  const other = Engine.newChat();
  other.messages.push({ role: "user", content: "neighbor" });
  await f.store.save(other);
  const c = composer(f.panel);
  const listed = (/** @type {string} */ id) => f.panel.scopedChats().find((/** @type {any} */ item) => item.id === id);
  return { ...f, c, listed, neighbor: other.id };
}

test("draft navigation keeps text and chip-only chats reachable without writing history", async t => {
  const { panel, c, listed, neighbor, store, sent } = await navigation(t);
  await c.open();
  const fresh = panel.chat.id;
  await c.type("unsent text");
  await c.open(neighbor);
  assert.equal(c.input.value, "");
  assert.match(listed(fresh).title, /Draft/);
  assert.doesNotMatch(JSON.stringify([c.posted, listed(fresh)]), /unsent text/);
  await c.type("separate");
  await c.open(fresh);
  assert.equal(c.input.value, "unsent text");
  await c.type("");
  panel.attachPaste("only chip");
  await c.open(neighbor);
  assert.equal(c.input.value, "separate");
  assert.ok(listed(fresh));
  await c.open(fresh);
  panel.removeAttachment(panel.attachments[0].id);
  for (let i = 0; i < 6; i++) await c.open();
  assert.ok(!listed(fresh) && !store.text(fresh));
  assert.equal(panel.draftChats.size, 0);
  assert.ok(panel.drafts.size <= 1);
  assert.equal(sent.length, 0);
});

test("draft navigation preserves a Delete of the last turn, then retires an empty draft", async t => {
  const { panel, chat, c, listed, neighbor, store, sent } = await navigation(t);
  t.mock.method(api.window, "showWarningMessage", async () => "Delete");
  await c.type("remaining");
  panel.attachPaste("keep this");
  await panel.onMessage({ type: "deleteMessage", chatId: chat.id, index: 0 });
  await c.open(neighbor);
  assert.ok(listed(chat.id) && !store.text(chat.id));
  assert.equal(c.input.value, "");
  await c.open(chat.id);
  assert.equal(c.input.value, "remaining");
  assert.equal(panel.attachments[0].text, "keep this");
  await c.type("");
  panel.removeAttachment(panel.attachments[0].id);
  assert.ok(listed(chat.id), "the pending note alone keeps it listed");
  panel.removeAttachment(panel.knowledge.pending.get(chat.id).chip.id);
  await c.open(neighbor);
  assert.ok(!listed(chat.id));
  assert.equal(sent.length, 0);
});

for (const note of [true, false]) for (const sending of [true, false]) {
  test("draft navigation after peer deletion, note " + note + ", sending " + sending, async t => {
    const { panel, c, handle, chat, other, neighbor, listed, store, sent } = await navigation(t);
    if (!note) panel.removeAttachment(handle);
    panel.attachPaste("my chip");
    await c.type("recover me");
    const submit = sending ? c.click() : null;
    if (sending) await c.type("later typing");
    assert.ok(other.remove(chat.id));
    if (sending) await panel.onMessage(submit);
    else { assert.equal(panel.syncChat(), "gone"); c.sync(); }
    await c.flush();
    const id = panel.chat.id;
    assert.notEqual(id, neighbor);
    assert.notEqual(id, chat.id);
    await c.open(neighbor);
    assert.equal(c.input.value, "");
    assert.equal(panel.attachments.length, 0);
    assert.ok(listed(id) && !listed(chat.id));
    assert.ok(!store.text(chat.id) && !store.text(id));
    await c.open(id);
    assert.match(c.input.value, sending ? /^recover me\n+later typing$/ : /^recover me$/);
    assert.equal(panel.attachments.length, 1);
    assert.equal(panel.attachments[0].text, "my chip");
    assert.equal(panel.knowledge.pending.size, 0);
    assert.equal(sent.length, 0);
  });
}

test("draft navigation recovers a rejected first note Send and type-ahead after switching", async t => {
  const { c, panel, gateway, ui, note, run, neighbor, listed, store, sent } = await navigation(t);
  await c.open();
  const id = panel.chat.id;
  await ui.actions(ui.choices()[0], note);
  c.sync();
  await c.type("question");
  const paused = Promise.withResolvers(), gate = Promise.withResolvers();
  gateway._waitCooldown = async () => { paused.resolve(); await gate.promise; };
  const pending = run(c.click());
  await paused.promise;
  await c.type("type-ahead");
  await c.open(neighbor);
  const during = listed(id);
  gate.resolve();
  await pending;
  assert.ok(during);
  await c.flush();
  assert.equal(c.input.value, "");
  assert.ok(listed(id) && !store.text(id));
  await c.open(id);
  assert.equal(c.input.value, "question\ntype-ahead");
  assert.ok(!panel.knowledge.pending.has(id));
  assert.equal(sent.length, 0);
});

test("draft navigation keeps a late picker on the empty source and drops a cancelled picker", async t => {
  const { panel, c, chat, listed, neighbor, sent } = await navigation(t);
  const full = path.join(chat.home, "note.txt");
  panel.tools.root = () => "";
  fs.writeFileSync(full, "file content");
  for (const cancel of [true, false]) {
    await c.open();
    const source = panel.chat.id;
    const picker = Promise.withResolvers();
    api.window.showOpenDialog = () => picker.promise;
    t.after(() => { delete api.window.showOpenDialog; });
    const pending = panel.attachFiles();
    await c.open(neighbor);
    picker.resolve(cancel ? undefined : [{ fsPath: full }]);
    await pending;
    assert.equal(!!listed(source), !cancel);
    assert.equal(panel.attachments.length, 0);
    if (!cancel) {
      await c.open(source);
      assert.equal(panel.attachments[0].text, "file content");
    }
  }
  assert.equal(sent.length, 0);
});

test("draft navigation replays a focus redirect for text alone, exactly once", async t => {
  const { panel, c, chat, handle, other, neighbor, listed, sent } = await navigation(t);
  panel.removeAttachment(handle);
  await c.type("only text");
  const post = panel.view.webview.postMessage;
  panel.view.webview.postMessage = () => false;
  assert.ok(other.remove(chat.id));
  assert.equal(panel.syncChat(), "gone");
  const target = panel.chat.id;
  assert.notEqual(target, neighbor);
  panel.view.webview.postMessage = post;
  c.sync();
  panel.replayDraftReplies();
  panel.replayDraftReplies();
  await c.flush();
  assert.equal(c.input.value, "only text");
  await c.open(neighbor);
  assert.ok(listed(target));
  assert.equal(c.input.value, "");
  await c.open(target);
  await c.type("");
  assert.ok(!listed(target));
  assert.equal(sent.length, 0);
});

for (const beforeSwitch of [true, false]) {
  test("offscreen deletion during a note wait recovers once, deleted before switch " + beforeSwitch, async t => {
    const { panel, chat, handle, c, gateway, run, neighbor, store, other, listed, sent } = await navigation(t);
    panel.attachPaste("source paste");
    await c.type("submitted");
    const message = c.click();
    const paused = Promise.withResolvers(), release = Promise.withResolvers();
    gateway._waitCooldown = async () => { paused.resolve(); await release.promise; };
    const job = run(message);
    await Promise.race([paused.promise, job.then(() => assert.fail("missed cooldown"))]);
    await c.type("source typing");
    if (beforeSwitch) {
      assert.ok(other.remove(chat.id));
      assert.equal(panel.syncChat(), "same");
    }
    await c.open(neighbor);
    await c.type("neighbor typing");
    panel.attachPaste("neighbor paste");
    const active = panel.chat, history = store.text(neighbor);
    if (!beforeSwitch) assert.ok(other.remove(chat.id));
    release.resolve();
    await job;
    const receipt = panel.noteReceipts.get(handle);
    assert.equal(receipt.sent, false);
    const id = receipt.target;
    assert.ok(id !== chat.id && id !== neighbor);
    await panel.receiveMessage(panel.view, message);
    await c.flush();
    assert.equal(panel.chat, active);
    assert.equal(c.input.value, "neighbor typing");
    assert.deepEqual(panel.attachments.map(a => a.text), ["neighbor paste"]);
    assert.equal(store.text(neighbor), history);
    assert.ok(listed(id)?.draft && !listed(chat.id));
    assert.equal(panel.draftChats.size, 1);
    assert.ok(!panel.knowledge.pending.has(chat.id) && !panel.drafts.has(chat.id));
    await c.open(id);
    assert.equal(c.input.value, "submitted\nsource typing");
    assert.deepEqual(panel.attachments.map(a => a.text), ["source paste"]);
    assert.equal(panel.chat.messages.length, 0);
    assert.equal(store.text(chat.id), null);
    assert.equal(store.text(id), null);
    assert.equal(sent.length, 0);
  });
}

test("offscreen deletion before ordinary admission preserves a missed Edit handoff and ignores duplicate receipts", async t => {
  const { panel, chat, c, handle, neighbor, other, store, sent, listed } = await navigation(t);
  panel.removeAttachment(handle);
  panel.attachPaste("source paste");
  await c.type("submitted");
  const message = c.click();
  await c.type("later");
  await c.open(neighbor);
  await c.type("stay here");
  const post = panel.view.webview.postMessage;
  panel.view.webview.postMessage = () => false;
  panel.deliverDraftReply({ type: "editText", chatId: chat.id, text: "editing" });
  panel.view.webview.postMessage = post;
  assert.ok(other.remove(chat.id));
  assert.equal(panel.chatById(chat.id), null, "a stale Open already saw the deletion");
  await panel.receiveMessage(panel.view, message);
  const receipt = panel.draftReceipts.get(JSON.stringify([chat.id, message.draftId]));
  assert.equal(receipt.accepted, false);
  const id = receipt.target;
  assert.ok(id && id !== neighbor && id !== chat.id);
  panel.replayDraftReplies();
  await panel.receiveMessage(panel.view, message);
  await c.flush();
  assert.equal(panel.draftReplies.size, 0);
  assert.equal(panel.chat.id, neighbor);
  assert.equal(c.input.value, "stay here");
  assert.equal(panel.attachments.length, 0);
  assert.ok(listed(id)?.draft && !listed(chat.id));
  await c.open(id);
  assert.equal(c.input.value, "submitted\n\nediting\n\nlater");
  assert.equal(panel.attachments[0].text, "source paste");
  assert.equal(store.text(chat.id), null);
  assert.equal(store.text(id), null);
  assert.equal(sent.length, 0);
});

test("offscreen deletion keeps a text-only draft reachable across queued presence and a repeated note result", async t => {
  const { panel, chat, handle, c, neighbor, other, sent, listed } = await navigation(t);
  await c.type("only text");
  const message = c.click();
  await c.open(neighbor);
  assert.ok(other.remove(chat.id));
  await panel.receiveMessage(panel.view, message);
  const target = panel.noteReceipts.get(handle).target;
  assert.notEqual(target, chat.id);
  // A presence report already in transit can still name the deleted source.
  await panel.onMessage({ type: "draftPresence", ids: [chat.id] });
  panel.scopedChats();
  await c.flush();
  await panel.receiveMessage(panel.view, message);
  assert.ok(listed(target)?.draft);
  await c.open(target);
  assert.equal(c.input.value, "only text");
  await c.type("");
  assert.ok(!listed(target));
  assert.equal(sent.length, 0);
});

test("offscreen deletion requires a known file and a confirmed peer removal", async t => {
  const { chat, store, other, panel, neighbor, c, sent } = await navigation(t);
  await c.open(neighbor);
  assert.equal(panel.recoverOffscreen(Engine.newChat().id), undefined);
  const peer = other.load(chat.id);
  peer.model = "model-b";
  await other.save(peer);
  assert.equal(panel.recoverOffscreen(chat.id), undefined);
  const stat = t.mock.method(fs, "statSync", () => { throw Object.assign(new Error("drive unavailable"), { code: "EACCES" }); });
  try { assert.equal(panel.recoverOffscreen(chat.id), undefined); }
  finally { stat.mock.restore(); }
  assert.equal(store.remove(chat.id), true);
  assert.equal(panel.recoverOffscreen(chat.id), undefined);
  assert.equal(panel.chat.id, neighbor);
  assert.equal(panel.draftChats?.size || 0, 0);
  assert.equal(sent.length, 0);
});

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

test("desktop user-data storage needs matching local host paths and keeps the existing scope", async t => {
  const id = "gremnar.solder";
  const { panel, scope, ui } = await setup(t, false, false, path.join("User", "globalStorage", id));
  const global = ui.storage;
  const profile = path.dirname(path.dirname(global));
  const workspace = path.join(profile, "workspaceStorage", "workspace", id);
  const file = (/** @type {string} */ fsPath) => ({ scheme: "file", fsPath });
  const ctx = panel.context = {
    extension: { id }, extensionUri: file(profile), storageUri: file(workspace),
    globalStorageUri: { scheme: "vscode-userdata", fsPath: global }, globalStoragePath: global,
  };
  const desktop = { ...api, env: { appHost: "desktop", uiKind: 1 }, UIKind: { Desktop: 1 },
    workspace: { ...api.workspace, workspaceFolders: [{ uri: file(scope.root) }] } };
  const choices = (context = ctx, host = desktop) => new KnowledgeUI(host, { ...panel, context }, () => {}).choices(panel.chat, true);
  assert.equal(choices()[0].binding, scope.binding);
  for (const change of [
    { globalStoragePath: profile }, { storageUri: file(path.join(profile, "other", id)) },
    { storageUri: undefined }, { extension: { id: "other.extension" } },
    ...[{ scheme: "virtual" }, { authority: "other" }, { query: "other" }, { fsPath: "relative" }]
      .map(fields => ({ globalStorageUri: { ...ctx.globalStorageUri, ...fields } })),
  ]) assert.throws(() => choices({ ...ctx, ...change }), /local/);
  for (const host of [
    { ...desktop, env: { ...desktop.env, remoteName: "remote" } },
    { ...desktop, env: { ...desktop.env, appHost: "web" } },
    { ...desktop, workspace: { ...desktop.workspace, isTrusted: false } },
    { ...desktop, workspace: { ...desktop.workspace, workspaceFolders: [{ uri: { scheme: "virtual" } }] } },
  ]) assert.throws(() => choices(ctx, host), /local/);
  const redirected = path.join(path.dirname(profile), "linked");
  fs.symlinkSync(profile, redirected, "junction");
  const alias = path.join(redirected, "globalStorage", id);
  assert.throws(() => choices({ ...ctx, storageUri: file(path.join(redirected, "workspaceStorage", "workspace", id)),
    globalStorageUri: { ...ctx.globalStorageUri, fsPath: alias }, globalStoragePath: alias }), /local/);
});

test("desktop shares keep grants, decisions and pending notes bound to the current target", { skip: process.platform !== "win32" }, async t => {
  const { panel, chat, settings, memory, ui, ask, fresh, browse } = await memorySetup(t);
  // A disposable folder stands in for a drive. Even the file IDs stay identical on remap.
  const drive = chat.home, server = "storage.invalid", share = "\\\\" + server + "\\one\\ws";
  const native = fs.realpathSync.native, stat = fs.statSync;
  let target = share;
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ file) => {
    if (file === "q:\\") return target;
    if (file === drive || file.startsWith(drive + "\\")) {
      if (!target) throw new Error("offline");
      return "\\\\?\\UNC\\" + target.slice(2) + file.slice(drive.length);
    }
    if (file.startsWith("\\\\")) return file;
    return native(file);
  });
  t.mock.method(fs, "statSync", (/** @type {string} */ file, /** @type {any} */ options) =>
    stat(file === "q:\\" ? drive : file.startsWith("\\\\") ? drive + file.slice(share.length) : file, options));
  const desktop = ui.api = { ...api, UIKind: { Desktop: 1 }, env: { appHost: "desktop", uiKind: 1 },
    workspace: { ...api.workspace }, window: { ...api.window, showWarningMessage: () => "Enable" } };
  const open = (root = drive, authority = "") => {
    panel.tools.roots = () => [root];
    desktop.workspace.workspaceFolders = [{ uri: { scheme: "file", authority, fsPath: root } }];
    Object.assign(fresh(""), { home: root, folder: "origin" });
  };
  open("q:\\");
  panel.chat.folder = "";
  assert.equal((await browse()).folder, "Q:\\");
  open();
  const page = await browse();
  assert.ok(!page.ready && page.token);
  assert.ok((await browse({ token: page.token, action: "toggle" })).ready);
  await ask("Use tabs for ledger exports.", "Decision|ledger-format|Ledger exports use tabs.");
  open(share, server);
  assert.equal(memory.page.brain(settings).mode, "ready");
  assert.equal((await browse()).items[0].text, "Ledger exports use tabs.");
  open(share, "other.invalid");
  assert.match((await browse()).error, /trusted/);
  open();
  assert.match(await ask("Check ledger exports."), /Ledger exports use tabs/);
  const [scope] = ui.choices();
  const file = path.join(drive, "origin", "notes.md");
  fs.writeFileSync(file, "example");
  const note = ui.store.save(scope, { kind: "Finding", text: marker, source: snapshot(scope, file, 1) });
  desktop.window.showWarningMessage = () => "Attach";
  await ui.actions(scope, note);
  const handle = ui.pending.get(panel.chat.id).chip.id;
  const send = () => ui.forSend(panel.chat.id, handle);
  assert.equal(send().text, marker);
  desktop.workspace.textDocuments = [{ isDirty: true, uri: { scheme: "file", fsPath: file } }];
  assert.throws(send, /source/);
  desktop.workspace.textDocuments = [];
  await ask("Use pipes for ledger exports.", "Decision|ledger-format|Ledger exports use pipes.", async () => {
    target = "\\\\" + server + "\\two\\ws";
  });
  assert.throws(send, /changed/);
  assert.deepEqual(ui.store.list(ui.choices()[0]), []);
  assert.ok(!(await browse()).levels[0].on);
  target = "";
  assert.match((await browse()).error, /reconnect/);
  target = share;
  assert.equal((await browse()).items[0].text, "Ledger exports use tabs.");
});

test("Personal keeps a folder pause across master and level changes without granting another gateway", async t => {
  const { memory, settings, scope, browse, sent } = await memorySetup(t);
  memory.ui.api = { ...api, window: { ...api.window, showWarningMessage: () => "Enable" } };
  const profile = { key: "personal" };
  const personal = async (action = "") => {
    const page = await browse({ personal: true });
    return action ? browse({ personal: true, token: page.token, action }) : page;
  };
  await personal("toggle");
  const state = memory.read(profile);
  memory.write(profile, state, { next: { kind: "Decision", topic: "format", text: "Use short replies.", updated: Date.now(), source: null } });
  const paused = await personal("pause");
  assert.equal(paused.blocked, "Paused here");
  assert.deepEqual(paused.items, []);
  settings.automaticMemory = false;
  const off = await personal();
  assert.ok(off.excluded && !off.ready && !off.blocked && off.items.length === 1);
  assert.equal(memory.read(profile).grant, state.grant);
  endpoint = base + "other";
  try {
    for (const enabled of [false, true]) {
      settings.automaticMemory = enabled;
      const changed = await personal();
      assert.equal(changed.blocked, "Gateway changed");
      assert.deepEqual(changed.items, []);
    }
  } finally { endpoint = base; }
  assert.equal((await personal()).blocked, "Paused here");
  const levelOff = await personal("toggle");
  assert.ok(!levelOff.levels[1].on && levelOff.excluded && !levelOff.blocked && levelOff.items.length === 1);
  const resumed = await personal("toggle");
  assert.ok(resumed.excluded && !resumed.ready && !resumed.items.length && memory.read(scope).exclude);
  assert.equal(sent.length, 0);
});

test("a second memory action while Correct is open preserves the committed refresh", async t => {
  const { memory, scope, browse } = await memorySetup(t);
  const pending = Promise.withResolvers();
  const confirm = t.mock.fn();
  memory.ui.api = { ...api, window: { ...api.window, showInputBox: () => pending.promise, showWarningMessage: confirm } };
  memory.write(scope, memory.read(scope), { next: { kind: "Decision", topic: "format", text: "Use tabs.", updated: Date.now(), source: null } });
  const { token } = await browse({ seq: 1 });
  const first = browse({ seq: 2, action: "correct", token, index: 0 });
  const second = await browse({ seq: 3, action: "forget", token, index: 0 });
  pending.resolve("Use commas.");
  const result = await first;
  assert.equal(second, undefined);
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(result.seq, 3);
  assert.equal(result.notice, "Corrected");
  assert.equal(result.items[0].text, "Use commas.");
});

test("the brain stays paused until the last sent private note is successfully deleted", async t => {
  const { panel, memory, settings, store } = await memorySetup(t);
  panel.setup = panel.settingsScreen = {};
  const chat = panel.chat;
  for (const text of ["first", "second"]) chat.messages.push({ role: "user", content: text, meta: { personalNote: true } }, { role: "assistant", content: "OK" });
  await store.save(chat);
  t.mock.method(api.window, "showWarningMessage", async () => "Delete");
  const status = () => memory.page.brain(settings).mode;
  assert.equal(status(), "paused");
  await panel.changeMessage(false, 2);
  assert.equal(status(), "paused");
  const save = t.mock.method(store, "save", async () => { throw new Error("save failed"); });
  await assert.rejects(panel.changeMessage(false, 0), /save failed/);
  assert.equal(status(), "paused");
  save.mock.restore();
  await panel.changeMessage(false, 0);
  assert.equal(status(), "ready");
});

test("Memory browses one scoped page, rechecks prompts and keeps inspection and Forget when off", async t => {
  const { memory, scope, settings, sent, project, fresh, browse } = await memorySetup(t);
  const state = memory.read(scope);
  for (let i = 0; i < 14; i++) memory.write(scope, state, { next: {
    topic: "ledger-" + i, text: "Export format " + i, updated: Date.now() + i, kind: "Decision", source: null,
  } });
  const recent = await browse();
  assert.equal(recent.items.length, 10);
  assert.ok(recent.more);
  assert.equal(recent.items[0].topic, "ledger-13");
  assert.ok(!JSON.stringify(recent).includes(marker));
  assert.equal((await browse({ offset: 10 })).items.length, 4);
  assert.deepEqual((await browse({ personal: true })).items, []);
  const search = await browse({ query: "FORMAT 5" });
  assert.deepEqual(search.items.map((/** @type {any} */ i) => i.topic), ["ledger-5"]);
  const correct = (/** @type {any} */ page) => browse({ action: "correct", index: 0, token: page.token });
  const input = t.mock.fn(() => {
    const old = memory.read(scope).facts.find(f => f.topic === "ledger-5");
    assert.ok(old);
    memory.write(scope, state, { old, next: { ...old, text: "Peer correction", updated: Date.now() + 100 } });
    return "Lost race";
  });
  memory.ui.api = { ...api, window: { ...api.window, showInputBox: input } };
  assert.match((await correct(search)).error, /changed/);
  const peer = await browse();
  assert.equal(peer.items[0].text, "Peer correction");
  input.mock.mockImplementation(() => { endpoint = base + "other"; return "Wrong recipient"; });
  assert.match((await correct(peer)).error, /changed/);
  assert.deepEqual((await browse()).items, []);
  endpoint = base;
  input.mock.mockImplementation(() => "Corrected entry");
  const edited = await correct(await browse());
  assert.ok(edited.items[0].pinned && edited.items[0].text === "Corrected entry");
  settings.automaticMemory = false;
  const off = await browse();
  const index = off.items.findIndex((/** @type {any} */ i) => i.pinned);
  assert.ok(index >= 0);
  const forget = (/** @type {any} */ page) => browse({ action: "forget", token: page.token, index });
  const confirm = t.mock.fn(() => undefined);
  memory.ui.api.window.showWarningMessage = confirm;
  const cancelled = await forget(off);
  assert.ok(cancelled.items[index].pinned);
  confirm.mock.mockImplementation(() => "Forget");
  assert.equal((await forget(cancelled)).notice, "Removed");
  assert.equal(memory.read(scope).facts.length, 13);
  fresh(project);
  assert.deepEqual((await browse()).items, []);
  assert.equal(sent.length, 0);
});

test("the brain signals dispatched reads and committed changes only in the current chat", async t => {
  const { panel, settings, memory, posted, ask, fresh, scope } = await memorySetup(t);
  panel.setup = panel.settingsScreen = {};
  panel.view.visible = true;
  const actions = () => posted.filter(m => m.type === "memoryActivity").map(m => m.action);
  assert.equal(memory.page.brain(settings).mode, "ready");
  await ask("Use tabs for ledger exports.", "Decision|ledger-format|Ledger exports use tabs.");
  const chip = () => panel.items().items.findLast((/** @type {any} */ item) => item.kind === "user")?.recall;
  assert.deepEqual(actions(), ["Saved"]);
  assert.equal(chip(), "Memory · Saved to project");
  await ask("Use commas for ledger exports.", "Decision|ledger-format|Ledger exports use commas.");
  assert.deepEqual(actions(), ["Saved", "Read", "Corrected"]);
  assert.equal(chip(), "Memory · 1 recalled · Updated project memory");
  await ask("We no longer use commas for ledger exports.", "Remove|ledger-format");
  assert.deepEqual(actions().slice(-2), ["Read", "Removed"]);
  await ask("Use tabs for ledger exports.", "Decision|ledger-format|Ledger exports use tabs.");
  const before = memory.read(scope);
  posted.length = 0;
  await ask("Use pipes for ledger exports.", "Decision|ledger-format|Ledger exports use pipes.",
    () => memory.write(scope, before, { old: before.facts[0] }));
  assert.deepEqual(actions(), ["Read"]);
  await ask("Use tabs for ledger exports.", "Decision|ledger-format|Ledger exports use tabs.", () => { fresh(); });
  assert.deepEqual(actions(), ["Read"]);
});

test("automatic memory ignores workspace values and obeys the effective policy", t => {
  let globalValue;
  t.mock.method(api.workspace, "getConfiguration", () => ({
    get: () => true, inspect: () => ({ globalValue, workspaceValue: true, workspaceFolderValue: true }),
  }));
  t.after(() => policy.apply(new Map(), ""));
  assert.equal(automaticMemory(), false);
  globalValue = true;
  assert.equal(automaticMemory(), true);
  for (const value of [0, 2, "bad"]) {
    policy.apply(new Map([["automaticmemory", value]]), "");
    assert.equal(automaticMemory(), false);
    assert.ok(policy.locked("automaticMemory"));
  }
  policy.apply(new Map(), "unreadable");
  assert.equal(automaticMemory(), false);
  globalValue = false;
  policy.apply(new Map([["automaticmemory", 1]]), "");
  assert.equal(automaticMemory(), true);
  policy.apply(new Map(), "");
  assert.equal(automaticMemory(), false);
});

test("the master switch pauses both approved levels, expires open actions and preserves local control", async t => {
  const { panel, ui, memory, settings, scope, ask, fresh, pick, requests } = await meaningSetup(t);
  const master = (/** @type {boolean} */ on) => { settings.automaticMemory = on; panel.memoryChanged(); };
  await pick(true, "toggle", "Enable");
  await ask("I prefer compact interfaces.", "Personal|interface");
  await ask("Use LDAP for domain accounts.", "Decision|ldap-queries|Use LDAP for domain accounts.");
  await pick(false, "meaning", "Enable meaning");
  const q = "Check interfaces and domain accounts.";
  const off = /memory_(?:search|read|commit)|SOLDER_MEMORY|compact interfaces|Use LDAP/;
  const read = t.mock.method(memory, "read");
  for (const assist of [false, true]) {
    Object.assign(settings, { assistModels: assist ? ["model-a"] : [], assistSessionBlock: "block" });
    fresh();
    master(false);
    const count = read.mock.callCount(), n = requests.length;
    assert.doesNotMatch(await ask(q), off);
    assert.equal(read.mock.callCount(), count);
    assert.equal(requests.length, n);
    assert.equal(panel.chat.messages[0].meta.recall, undefined);
    master(true);
    const on = await ask(q);
    assert.match(on, /compact interfaces/);
    assert.match(on, /Use LDAP/);
    assert.equal((await ask(q)).includes("session_id"), assist);
    master(false);
    assert.ok(panel.items().items.every((/** @type {any} */ item) => !item.recall));
    assert.doesNotMatch(await ask(q), /session_id|SOLDER_MEMORY|memory_read|compact interfaces|Use LDAP/);
    master(true);
    assert.match(await ask(q), /Use LDAP/);
    assert.equal(panel.chat.messages[0].meta.typed, q);
  }
  fresh();
  await ask("Use groups for domain accounts.", "Decision|ldap-queries|Use groups for domain accounts.", async () => {
    master(false); master(true);
  });
  assert.match(memory.read(scope).facts[0].text, /LDAP/);
  const choose = ui.api.window.showInformationMessage;
  ui.api.window.showInformationMessage = () => { master(false); master(true); return "Forget"; };
  await assert.rejects(pick(false, "ldap-queries"), /changed/);
  ui.api.window.showInformationMessage = choose;
  master(false);
  await pick(true, "interface", "Forget");
  assert.equal(memory.read({ key: "personal" }).facts.length, 0);
  await pick(true, "toggle");
  await pick(false, "toggle");
  master(true);
  fresh();
  assert.doesNotMatch(await ask(q), off);
  assert.match(memory.read(scope).facts[0].text, /LDAP/);
});

test("turning memory off aborts meaning search, freezes review and invalidates an earlier request", async t => {
  const { panel, memory, settings, scope, ask, pick, gateway, run, sent, fresh } = await meaningSetup(t);
  settings.assistModels = ["model-b"];
  panel.models = [{ id: "model-b" }];
  panel.listedClient = gateway;
  const master = (/** @type {boolean} */ on) => { settings.automaticMemory = on; panel.memoryChanged(); };
  await ask("Use LDAP for domain accounts.", "Decision|ldap-queries|Use LDAP for domain accounts.");
  await pick(false, "review", "model-b", "Confirm unbilled");
  await pick(false, "meaning", "Enable meaning");
  let aborted = false;
  panel.tools.embedder = async (/** @type {string} */ _m, /** @type {string[]} */ input, /** @type {AbortSignal} */ signal) => {
    master(false); master(true);
    aborted = signal.aborted;
    return { vectors: input.map(() => [1, 0]), tokens: 1 };
  };
  fresh();
  assert.doesNotMatch(await ask("Check domain accounts."), /LDAP|memory_read/);
  assert.ok(aborted);
  assert.equal(memory.read(scope).turns, 0);
  await pick(false, "meaning");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const review = t.mock.method(memory, "review");
  await ask("Use tabs for exports.");
  for (let i = 0; i < 4; i++) await ask("Check the build.");
  assert.ok(memory.pending);
  master(false);
  await ask("Use commas for exports.");
  assert.equal(memory.read(scope).turns, 5);
  master(true);
  t.mock.timers.tick(2000);
  assert.equal(review.mock.callCount(), 0);
  const count = sent.length;
  gateway._waitCooldown = async () => { master(false); master(true); };
  await run({ type: "send", chatId: panel.chat.id, text: "Check domain accounts." });
  assert.equal(sent.length, count, "never send prepared context after off and back on");
  assert.equal(memory.read(scope).turns, 5);
});

// Real serialized requests, native and text operations. No socket or VS Code.
for (const assist of [false, true]) test("memory operations and revocable recall on " + (assist ? "Assist" : "Tool"), async t => {
  const { panel, memory, settings, gateway, run, fresh, scope, project, sent, store, events } = await memorySetup(t);
  const pick = memoryControls(panel.knowledge);
  await pick(true, "toggle", "Enable");
  Object.assign(settings, { maxRounds: 10, assistModels: assist ? ["model-a"] : [], assistSessionBlock: "session" });
  const serialize = gateway._streamOnce;
  const wire = () => sent.at(-1).messages.map((/** @type {any} */ m) => m.content).join("\n");
  const count = (/** @type {string} */ text) => wire().split(text).length - 1;
  let ref = "";
  const step = async (/** @type {string} */ question, /** @type {any[]} */ script = []) => {
    const before = sent.length;
    const firstEvent = events.length;
    gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
      await serialize(...args);
      const p = sent.at(-1);
      if (assist) assert.ok(!p.tools && p.messages.length === 1 && p.messages[0].role === "user");
      else {
        const steered = panel.chat.messages.some((/** @type {any} */ m) => m.meta?.steer);
        const names = p.tools.map((/** @type {any} */ d) => d.function.name).filter((/** @type {string} */ n) => n.startsWith("memory_"));
        assert.deepEqual(names, !settings.automaticMemory ? [] : steered ? ["memory_search", "memory_read"] : ["memory_search", "memory_read", "memory_commit"]);
      }
      const reply = script.shift()?.();
      const session = assist ? { fields: { session_id: "held" } } : null;
      if (!reply || typeof reply === "string") return { content: reply || "Done.", calls: [], finishReason: "stop", session };
      if (assist) {
        const content = "SOLDER_MEMORY|" + JSON.stringify(reply);
        args[1](content.slice(0, 6));
        args[1](content.slice(6));
        return { content, calls: [], finishReason: "stop", session };
      }
      const { tool, ...input } = reply;
      return { content: "", calls: [{ id: "same", name: tool, arguments: JSON.stringify(input), extra: { signature: "opaque-test" } }], finishReason: "tool_calls" };
    };
    await run({ type: "send", chatId: panel.chat.id, text: question });
    const errors = events.slice(firstEvent).filter(e => e.type === "error");
    if (settings.automaticMemory) assert.deepEqual(errors, []);
    else {
      assert.match(errors[0]?.message, /unavailable memory/);
      assert.equal(sent.length, before + 1);
    }
    assert.equal(script.length, 0);
    assert.ok(sent.length > before);
    assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY|memory_(?:search|read|commit)|opaque-test|private-finding/);
    assert.doesNotMatch(events.filter(e => e.type === "delta").map(e => e.text).join(""), /SOLDER_MEMORY/);
  };
  const personal = "I prefer compact interfaces.", local = "This project uses spacious interfaces.";
  const changed = "Use roomy spacing for interfaces.", topic = "interface-style", question = "Which interface style applies?";
  const create = (/** @type {string} */ level, /** @type {string|undefined} */ text = undefined) => ({ tool: "memory_commit", scope: level, action: "create", topic, text });
  const read = () => ({ tool: "memory_read", topic, scope: "project" });
  const replace = () => ({ tool: "memory_commit", scope: "project", action: "replace", ref, text: changed });
  const getRef = () => {
    const row = wire().split("\n").find((/** @type {string} */ l) => l.startsWith('[{"topic":'));
    ref = JSON.parse(row)[0].ref;
    assert.ok(ref);
  };
  settings.automaticMemory = false; panel.memoryChanged();
  await step(local, [() => create("project", local)]);
  assert.equal(memory.read(scope).facts.length, 0, "an unsolicited operation never runs or enters history");
  settings.automaticMemory = true; panel.memoryChanged();
  fresh();
  await step(personal, [() => create("personal")]);
  assert.match(wire(), /Staged/);
  await step(local, [() => create("project", local)]);
  assert.match(wire(), /Personal saved/);
  fresh(project);
  await step(question);
  assert.equal(count(personal), 1);
  fresh();
  await step(question);
  assert.equal(count(local), 1);
  assert.equal(count(personal), 0);
  assert.doesNotMatch(store.text(panel.chat.id) || "", /spacious interfaces/);
  await step(question);
  assert.equal(count(local), assist ? 0 : 1);
  assert.equal(!!sent.at(-1).session_id, assist);
  fresh();
  await step("One suggestion was " + local + " Is that the saved interface style?", [read]);
  assert.equal(count(local), 2, "one quote and one complete row shared by automatic recall and explicit read");
  assert.equal(count('"topic":"interface-style"'), 1);
  fresh();
  const before = memory.read(scope).facts[0];
  await step("Switch to roomy spacing instead.", [
    () => {
      assert.equal(count(local), 0);
      return { tool: "memory_search", scope: "project", query: "interface-style" };
    },
    () => {
      assert.equal(count(local), 1);
      if (!assist) {
        const messages = sent.at(-1).messages;
        assert.equal(messages.at(-2).tool_calls[0].extra_content.signature, "opaque-test");
        assert.ok(messages.at(-1).content.includes(local), "a lookup leaves the earlier prompt prefix intact");
        assert.ok(!messages.find((/** @type {any} */ m) => m.role === "user").content.includes(local));
      }
      getRef();
      return { tool: "memory_read", scope: "project", ref };
    },
    () => { assert.equal(count(local), 1); return replace(); },
    () => { assert.match(wire(), /Staged/); return replace(); },
    () => { assert.match(wire(), /Staged/); return { ...replace(), action: "retire", text: undefined }; },
    () => { assert.match(wire(), /already staged/); },
  ]);
  const after = memory.read(scope).facts[0];
  assert.equal(after.id, before.id);
  assert.notEqual(after.rev, before.rev);
  assert.equal(after.text, changed);
  await step(question, [replace]);
  assert.match(wire(), /Conflict/);
  assert.equal(count(changed), 1);
  assert.equal(count(local), 0);
  await step(changed, [() => create("project", changed)]);
  assert.match(wire(), /No change/);
  assert.equal(memory.read(scope).facts[0].rev, after.rev);
  await step("Drop the local layout requirement.", [read, () => {
    getRef();
    return { tool: "memory_commit", scope: "project", action: "retire", ref };
  }]);
  assert.match(wire(), /Staged/);
  assert.equal(memory.read(scope).facts.length, 0);
  for (const folder of [scope.folder, project]) {
    fresh(folder);
    await step(question);
    assert.equal(count(personal), 1);
    assert.equal(count(changed), 0);
  }
  fresh();
  await step(question, [() => create("project", local)]);
  assert.match(wire(), /Skipped/);
  assert.equal(memory.read(scope).facts.length, 0, "a neutral question cannot restore a retired rule");
  fresh();
  const steer = "Wait, check the manifest instead.";
  const engine = () => panel.runs.get(panel.chat.id).engine;
  const start = sent.length;
  await step(local, [() => create("project", local), () => {
    engine().steer(steer, { context: "From the selection", chips: ["selection"] });
    return read();
  }]);
  assert.equal(sent.length, start + 3);
  assert.equal(count(steer), 1);
  assert.equal(count("From the selection"), 1);
  assert.equal(events.filter(e => e.type === "steer-sent").length, 1);
  assert.equal(panel.chat.messages[1].meta.typed, steer);
  assert.equal(memory.read(scope).facts.length, 0, "a queued steer invalidates the staged change");
  fresh();
  await step(question, [() => { engine().steer("Check spacing too."); return read(); }, () => {
    assert.equal(count(personal), 1, "a steer keeps current authorized recall");
    assert.equal(count("Check spacing too."), 1);
    return { tool: "memory_read", scope: "personal", topic };
  }, () => {
    assert.equal(count(personal), 1);
    return create("project", local);
  }]);
  assert.match(wire(), /lookups only/i);
  assert.match(panel.chat.messages[0].meta.recall.change, /Not saved/);
  assert.equal(memory.read(scope).facts.length, 0);
  fresh();
  await step(local, [() => create("project", local), () => {
    assert.match(wire(), /Staged/);
    settings.automaticMemory = false; panel.memoryChanged();
    settings.automaticMemory = true; panel.memoryChanged();
  }]);
  assert.equal(memory.read(scope).facts.length, 0, "reactivation cannot complete a prior staged change");
  fresh();
  await step(local, [() => create("project", local), () => {
    engine().steer(steer);
    engine().stop();
    return read();
  }]);
  assert.ok(events.some(e => e.type === "steer-unsent" && !e.send && e.text === steer));
  assert.match(panel.chat.messages[0].meta.recall.change, /stopped/);
  assert.equal(memory.read(scope).facts.length, 0, "Stop discards a pending edit");
  fresh();
  gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await serialize(...args);
    const content = "Cut." + commitLine(sent.at(-1).messages, "Decision|interface-style|" + local);
    args[1](content.slice(0, 8));
    args[1](content.slice(8));
    return { content, calls: [], finishReason: "length" };
  };
  await run({ type: "send", text: local, chatId: panel.chat.id });
  assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY|memory_commit/);
  assert.equal(memory.read(scope).facts.length, 0, "cut replies cannot authorize a commit");
  assert.match(panel.chat.messages[0].meta.recall.change, /cut off/);

  fresh();
  await step(local, [() => ({ ...create("project", local), path: null, ref: null })]);
  const qualified = "This project uses spacious interfaces only for the kiosk.";
  const narrow = () => { getRef(); return { ...replace(), text: qualified }; };
  await step("Only for it.", [read, narrow]);
  assert.match(wire(), /Skipped/);
  await step("Only for the kiosk.", [read, narrow]);
  const peer = memory.read(scope);
  const old = peer.facts[0];
  assert.equal(old.text, qualified);
  fresh();
  await step("Switch to roomy spacing for interfaces.", [read, () => {
    getRef();
    memory.write(scope, peer, { old, next: { ...old, text: "Use small interfaces.", pinned: true } });
    return replace();
  }, () => {
    assert.match(wire(), /Conflict.*Continue without updating/);
    return read();
  }]);
  assert.match(wire(), /Conflict.*Continue without updating/);
  assert.equal(count(local), 0);
  assert.equal(memory.read(scope).facts[0].text, "Use small interfaces.");
  fresh();
  const ci = "CI uses Go for checks.";
  await step(ci, [() => ({ ...create("project", ci), topic: "build-checks" })]);
  fresh();
  const search = (/** @type {string} */ query, scope = "project") => ({ tool: "memory_search", query, scope });
  await step("Investigate.", [() => search("CI", "personal"), () => {
    assert.equal(count(ci), 0);
    return search("CI");
  }, () => {
    assert.equal(count(ci), 1);
    return search("Go");
  }]);
  assert.equal(count(ci), 1);

  fresh();
  const inline = "The marker is `SOLDER_MEMORY|` followed by JSON.";
  const first = events.length;
  gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await serialize(...args);
    args[1](inline.slice(0, 21)); args[1](inline.slice(21));
    return { content: inline, calls: [], finishReason: "stop" };
  };
  await run({ type: "send", chatId: panel.chat.id, text: "Explain the marker." });
  assert.equal(panel.chat.messages.at(-1).content, inline);
  assert.equal(events.slice(first).filter(e => e.type === "delta").map(e => e.text).join(""), inline);
});

test("a named reversal, a replacement and a narrower scope require fresh, specific evidence", async t => {
  const { panel, memory, scope, ask, fresh } = await memorySetup(t);
  await memoryControls(panel.knowledge)(true, "toggle", "Enable");
  const personal = { key: "personal" };
  for (const q of ["I prefer compact interfaces. Kiosk only.", "I prefer kiosk-only compact interfaces.", "Looks good. I prefer compact interfaces."]) {
    await ask(q, "Personal|interface");
    assert.equal(memory.read(personal).facts.length, 0);
  }
  await ask("I only use Windows PowerShell 5.1.", "Personal|powershell");
  await ask("I prefer compact interfaces.", "Personal|interface");
  assert.equal(memory.read(personal).facts.length, 2);
  for (const q of ["Drop the compact interfaces preference.", "Across all my projects, drop that preference."]) {
    await ask(q, "RemovePersonal|interface");
    assert.equal(memory.read(personal).facts.length, 2);
  }
  await ask("Across all my projects, drop the compact interfaces preference.", "RemovePersonal|interface");
  assert.deepEqual(memory.read(personal).facts.map(f => f.topic), ["powershell"]);

  const vitest = "Use Vitest for unit tests.";
  const runner = "Decision|vitest-runner|";
  await ask("We use `Vitest` for unit tests\nadd one for parseRow", runner + vitest);
  const old = memory.read(scope).facts[0];
  assert.equal(old.text, vitest);
  for (const q of ["`We no longer use Vitest.`", "Drop the deployment runner. Check unit tests.",
    "Drop that rule. Check the unit runner.", "We no longer use Vitest. Use node:test instead."]) {
    fresh();
    await ask(q, "Remove|vitest-runner");
    assert.equal(memory.read(scope).facts[0].rev, old.rev);
  }
  await ask("We no longer use Vitest. Use node:test instead.", runner + "Use node:test for unit tests.");
  const current = memory.read(scope).facts[0];
  assert.equal(current.text, "Use node:test for unit tests.");
  for (const q of ["Should we stop using node:test?", "I propose we drop node:test.", "We should stop using node:test.",
    "Consider retiring node:test.", "We no longer use node:test. Use Vitest instead. Should we delete the test config?"]) {
    await ask(q, "Remove|vitest-runner");
    assert.equal(memory.read(scope).facts[0]?.rev, current.rev, q);
  }
  await ask("Looks good. We no longer use node:test. Should we delete the test config?", "Remove|vitest-runner");
  assert.equal(memory.read(scope).facts.length, 0);
  const ledger = "Decision|ledger-exports|";
  const tabs = "Use tabs for ledger exports.", commas = "Use commas for ledger exports.";
  for (const q of ["I propose we use tabs for ledger exports.", "Bob thinks ledger exports should use tabs.",
    "Reply to Bob:\n> Use tabs for ledger exports.", "Lint error:\nUse tabs for ledger exports.",
    "> Draft. Use tabs for ledger exports.", "~~~\nUse tabs for ledger exports.\n~~~",
    "Bob wrote: use tabs for ledger exports.", "Pat wants us to use tabs for ledger exports.",
    "error: use tabs for ledger exports.", "Decision:\nUse tabs for ledger exports.\nUse spaces for reports.",
    "Explain this commit message.\nSwitch ledger exports to tabs",
    "Check ledger exports. Use tabs for reports.", "If this works, use tabs for ledger exports.",
    "Use commas for ledger exports, not tabs.", "Looks good. Use tabs for ledger exports. Kiosk only."]) {
    await ask(q, ledger + tabs);
    assert.equal(memory.read(scope).facts.length, 0, q);
  }
  await ask("Looks good. From now on use tabs for ledger exports.", ledger + tabs);
  assert.equal(memory.read(scope).facts[0].text, tabs);
  const replacement = "We no longer use tabs for ledger exports, we use commas.";
  await ask(replacement, "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts[0].text, tabs);
  await ask(replacement, ledger + commas);
  assert.equal(memory.read(scope).facts[0].text, commas);
  await ask("Change ledger exports to use tabs, not commas.", ledger + tabs);
  assert.equal(memory.read(scope).facts[0].text, tabs);
  for (const q of ["Drop the ledger exports table.", "We dropped the ledger exports feature.",
    "Drop the ledger export rule. Now use commas.",
    "Commit message:\nDrop the ledger export rule."]) {
    assert.match(await ask(q, "Remove|ledger-exports"), /Use tabs for ledger exports/);
    assert.equal(memory.read(scope).facts[0]?.text, tabs, q);
  }
  await ask("Drop the old ledger export rule. Now fix the failing test.", "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts.length, 0);
  await ask("Decision: use tabs for ledger exports.", ledger + tabs);
  assert.equal(memory.read(scope).facts[0].text, tabs);
  await ask("Rule: ledger exports must use commas.", ledger + commas);
  assert.equal(memory.read(scope).facts[0].text, commas);
  for (const reason of ["it's still needed.", "it's outdated. Use tabs instead."]) {
    await ask("Forget the ledger export rule, " + reason, "Remove|ledger-exports");
    assert.equal(memory.read(scope).facts[0]?.text, commas);
  }
  await ask("Forget the ledger export rule, it's outdated.", "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts.length, 0);
  const utc = "All timestamps should be in UTC.";
  await ask(utc, "Decision|timestamps|" + utc);
  assert.equal(memory.read(scope).facts[0].text, utc);
  const local = "Use compact interfaces only for the kiosk.";
  await ask("Use compact interfaces only for the kiosk, not the desktop app.", "Decision|ui-density|" + local);
  assert.equal(memory.read(scope).facts[0].text, local);
});

test("receipt, summary and stale source are independent from exact outbound context", async t => {
  const { panel, memory, settings, gateway, run, sent, fresh, scope, store, events } = await memorySetup(t);
  const file = path.join(scope.folder, "rows.txt");
  fs.writeFileSync(file, "notes");
  const fact = "Ledger exports use semicolons.", finding = "Ledger exports include timestamps.";
  memory.write(scope, memory.read(scope), { next: { topic: "ledger-format", kind: "Decision", text: fact, source: null, updated: 1 } });
  memory.write(scope, memory.read(scope), { next: { topic: "ledger-notes", kind: "Finding", text: finding, source: snapshot(scope, file, 1), updated: 2 } });
  const send = () => run({ type: "send", text: "Check ledger exports.", chatId: panel.chat.id });
  const count = (/** @type {string} */ value) => JSON.stringify(sent.at(-1)).split(value).length - 1;
  const stream = gateway._streamOnce;
  for (const assist of [false, true]) {
    settings.assistModels = assist ? ["model-a"] : [];
    fresh();
    gateway.checkRoute = () => { throw new Error("cancel before transport"); };
    const start = sent.length;
    await send();
    assert.equal(sent.length, start);
    assert.equal(panel.chat.messages[0].meta.recall.matches.length, 2);
    delete gateway.checkRoute;
    gateway._streamOnce = async (/** @type {any[]} */ ...args) => ({ ...await stream(...args), content: fact, finishReason: "stop" });
    await send();
    assert.equal(count(fact), 1);
    gateway._streamOnce = stream;
    await send();
    assert.equal(count(fact), 2, "one quote and one authoritative row with scope and version");
    gateway._streamOnce = gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
      sent.push(JSON.parse(String(body)));
      return { content: "Short recap.", calls: [], finishReason: "stop" };
    };
    const task = panel.beginRun(panel.chat);
    await panel.executeRun(task, () => task.engine.compactNow(panel.chat));
    assert.equal(panel.chat.compaction?.summary, "Short recap.");
    assert.equal(count(finding), 0);
    assert.equal(count("memory_commit"), 0);
    gateway._streamOnce = stream;
    await send();
    assert.equal(count("Short recap."), 1);
    assert.equal(count(fact), 1, "pre-cut quote and receipt no longer count");
    assert.equal(count(finding), 1);
  }
  settings.assistModels = [];
  settings.maxRounds = 3; // Mixed call, retry of the read, then the answer.
  fresh();
  panel.toolsFor = () => ({ needsApproval: () => null, approvalStamp: () => null });
  const host = panel.host.bind(panel);
  panel.host = (/** @type {any} */ r) => Object.assign(host(r), {
    runTool: async () => { fs.writeFileSync(file, "changed"); return { output: "other", summary: "Read" }; },
    settleEdits: async () => [],
  });
  const start = sent.length;
  gateway._streamOnce = async (/** @type {any[]} */ ...args) => {
    await stream(...args);
    const read = { id: "read", name: "read_file", arguments: '{"path":"other.txt"}' };
    if (sent.length === start + 1) return { content: "", finishReason: "tool_calls",
      calls: [read, { id: "lookup", name: "memory_search", arguments: '{"query":"ledger"}' }] };
    return sent.length === start + 2 ? { content: "", calls: [read], finishReason: "tool_calls" } :
      { content: "Done." + commitLine(sent.at(-1).messages, "Decision|ledger-format|Ledger exports use pipes."), calls: [], finishReason: "stop" };
  };
  await run({ type: "send", text: "Use pipes for ledger exports.", chatId: panel.chat.id });
  assert.equal(sent.length, start + 3);
  assert.match(JSON.stringify(sent.at(-2)), /Nothing ran.*memory call alone/);
  assert.ok(JSON.stringify(sent.at(-2)).includes(finding), "the mixed read did not run");
  assert.equal(count(finding), 0);
  assert.equal(count(fact), 1);
  assert.ok(sent.at(-1).messages.at(-1).content.includes(fact));
  assert.ok(!panel.chat.messages.some((/** @type {any} */ m) => m.content.includes(fact)));
  assert.equal(memory.read(scope).facts[0].text, "Ledger exports use pipes.");
  assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY|include timestamps|semicolons/);
  assert.equal(events.filter(e => e.type === "error").length, 2);
});

test("automatic learning and fresh recall across lanes, scope, correction and Forget", async t => {
  const { memory, panel, scope, project, ask, fresh, settings, store, ui, events } = await memorySetup(t);
  const fact = "Ledger exports use semicolons.";
  assert.doesNotMatch(await ask("Use semicolons for ledger exports.", "Decision|ledger-exports|" + fact), /private-finding/);
  assert.equal(memory.read(scope).facts[0]?.text, fact);
  assert.equal(events.filter(e => e.type === "delta").map(e => e.text).join(""), "Done.");
  assert.doesNotMatch(store.text(panel.chat.id) || "", /SOLDER_MEMORY/);
  fresh(project);
  assert.doesNotMatch(await ask("Implement ledger exports."), /semicolons|SOLDER_MEMORY/);
  const b = fresh();
  settings.assistModels = ["model-a"];
  Object.assign(settings, { assistSessionBlock: "session" });
  assert.doesNotMatch(await ask("Fix the login form."), /semicolons/);
  const wire = await ask("Use commas for ledger exports.", "Decision|ledger-exports|Ledger exports use commas.");
  assert.match(wire, /semicolons/);
  assert.doesNotMatch(wire, /private-finding/);
  assert.equal(memory.read(scope).facts.length, 1);
  assert.doesNotMatch(store.text(b.id) || "", /semicolons|SOLDER_MEMORY/);
  assert.match(await ask("Check ledger exports."), /Ledger exports use commas/);
  const forgotten = memory.read(scope);
  memory.write(scope, forgotten, { old: forgotten.facts[0] });
  assert.doesNotMatch(await ask("Check ledger exports."), /session_id|Ledger exports use commas/);
  assert.equal(ui.store.list(scope)[0].text, marker);
  await ask("Check ledger exports.", "Decision|ledger-exports|Ledger exports probably use commas.");
  await ask("Check ledger exports.", "Finding|ledger-exports|Ledger exports use commas.|unread.md");
  await ask("Check ledger exports.", "Decision|ledger-exports|Ledger exports owned by name@example.test.");
  await ask("Check ledger exports.", "Decision|ledger-exports|Ledger exports require " + "a7Vr5YXh".repeat(6));
  assert.deepEqual(memory.read(scope).facts, []);
  const script = "Use Invoke-ActiveDirectorySlowConnectionSync from src/services/active-directory/ldap-queries.ps1 for slow connections.";
  await ask("Use this script for slow connections.", "Decision|active-directory-slow-connection-ldap|" + script);
  assert.equal(memory.read(scope).facts[0]?.text, script);
});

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

test("upgrade, reopen, repair and index both memory levels beyond 40 without losing early or late observations", async t => {
  const { panel, ui, scope, memory, fresh, ask, requests, pick } = await meaningSetup(t, () => [0, 1]);
  const personal = { key: "personal" };
  const endpoint = memory.route(panel.chat).endpoint;
  const meaning = memory.search.config(endpoint)?.grant;
  ui.store.withDB(db => {
    db.exec("DELETE FROM memory_settings; CREATE TABLE automatic(scope TEXT PRIMARY KEY,rev TEXT,turns INTEGER,data BLOB) STRICT");
    for (const key of [scope.key, personal.key]) {
      const prefix = key === scope.key ? "local" : "profile";
      const facts = Array.from({ length: 40 }, (_, i) => ({ topic: prefix + i, kind: "Decision", source: null,
        text: "Use " + prefix + i + " for samples.", updated: 1 + i, pinned: !i }));
      const data = Buffer.from(JSON.stringify({ endpoint, meaning, grant: prefix, facts }));
      db.prepare("INSERT INTO automatic VALUES (?,?,?,?)").run(key, "old-" + digest(data), 3, data);
    }
  });
  const reopened = new KnowledgeUI(api, panel, () => {}).memory;
  assert.equal(reopened.read(scope).turns, 3);
  assert.ok(reopened.read(personal).facts.at(-1)?.pinned);
  await ask("Use TSV for invoicing.", "Decision|invoicing|Invoices use TSV.");
  await ask("I prefer explanations with short examples.", "Personal|examples");
  assert.equal(memory.read(scope).facts.length, 41);
  assert.equal(memory.read(personal).facts.length, 41);
  fresh();
  assert.match(await ask("Check local0 and profile0."), /local0 for samples/);
  assert.match(await ask("Check invoicing and examples."), /Invoices use TSV/);
  assert.deepEqual(requests.map(a => a.length), [33, 33, 19, 1]);
  assert.equal(new Set(requests.flatMap(a => a.slice(1))).size, 82);
  await pick(true, "profile0", "Correct", "I prefer compact interfaces with short comments.");
  await ask("I prefer concise explanations with short examples.", "Personal|examples");
  assert.match(reopened.read(personal).facts[0].text, /concise explanations/);
  await ask("I prefer short replies.", "Personal|replies");
  await ask("Use CRLF for scripts.", "Decision|scripts|Scripts require CRLF.");
  assert.equal(reopened.read(personal).facts.length, 42);
  assert.equal(reopened.read(scope).facts.length, 42);
  const damaged = memory.read(scope).facts[2];
  ui.store.withDB(db => db.prepare("UPDATE memory_items SET data=x'00' WHERE scope=? AND id=?").run(scope.key, damaged.id || ""));
  assert.equal(memory.read(scope).damaged.length, 1);
  fresh();
  assert.match(await ask("Check the invoicing choice."), /Invoices use TSV/);
  await pick(false, "damaged", "Forget");
  await pick(false, "toggle");
  assert.equal(memory.read(scope).damaged.length, 0);
  assert.equal(memory.read(scope).endpoint, "");
  assert.equal(ui.store.list(scope)[0].text, marker);
});

test("active maintenance needs a specific reversal and honors user edits, scope and late Forget", async t => {
  const { ask, scope, fresh, panel, memory, pick, project } = await meaningSetup(t);
  await pick(true, "toggle", "Enable");
  await ask("I prefer compact interfaces.", "Personal|interface");
  await ask("Ledger exports use tabs.", "Decision|ledger-exports|Ledger exports use tabs.");
  const initial = memory.read(scope).facts[0];
  fresh();
  await ask("Check ledger exports.", "Remove|ledger-exports");
  assert.match(panel.chat.messages[0].meta.recall.change, /Skipped/);
  await ask("Ledger exports now use commas.", "Decision|ledger-exports|Ledger exports use commas.");
  const corrected = memory.read(scope).facts[0];
  assert.equal(corrected.id, initial.id);
  assert.notEqual(corrected.rev, initial.rev);
  await ask("We no longer use compact interfaces here.", "RemovePersonal|interface");
  await ask("Across my workspace I no longer prefer compact interfaces.", "RemovePersonal|interface");
  assert.equal(memory.read({ key: "personal" }).facts.length, 1);
  fresh(project);
  assert.match(await ask("Which interfaces?"), /compact interfaces/);
  await ask("Across my work I no longer prefer compact interfaces.", "RemovePersonal|interface");
  assert.equal(memory.read({ key: "personal" }).facts.length, 0);
  for (const prefix of ["Across all of my projects", "Across all my workspaces"]) {
    await ask(prefix + " I use Windows PowerShell 5.1.", "Personal|powershell");
    fresh();
    await ask(prefix + " I no longer use Windows PowerShell 5.1.", "RemovePersonal|powershell");
    assert.equal(panel.chat.messages[0].meta.recall.change, "Personal removed");
    assert.equal(memory.read({ key: "personal" }).facts.length, 0);
  }
  await ask("Ledger imports use UTF-8.", "Decision|ledger-imports|Ledger imports use UTF-8.");
  for (const text of [
    "We no longer use ledger imports.", "We no longer use commas for ledger imports.", "Drop the ledger rule.",
    "Forget the ledger rule, it's outdated.",
    'The old doc says "We no longer use ledger exports." Check whether that is accurate.',
    "Suppose we stopped using ledger exports. What would break?", "For example, we retired ledger exports.",
    "We have not retired ledger exports.", "Have we retired ledger exports?",
  ]) {
    fresh();
    assert.match(await ask(text, "Remove|ledger-exports"), /Ledger exports use commas/);
    assert.match(panel.chat.messages[0].meta.recall.change, /Skipped/);
    assert.ok(memory.read(scope).facts.some(f => f.rev === corrected.rev), text);
  }
  fresh();
  await ask("We no longer use commas for ledger exports, use pipes instead.",
    "Decision|ledger-exports|Ledger exports use pipes.");
  assert.equal(memory.read(scope).facts.find(f => f.id === corrected.id)?.text, "Ledger exports use pipes.");
  fresh();
  await ask("We no longer use pipes for ledger exports.", "Remove|ledger-exports");
  assert.equal(panel.chat.messages[0].meta.recall.change, "Project removed");
  assert.deepEqual(memory.read(scope).facts.map(f => f.topic), ["ledger-imports"]);
  await pick(false, "ledger-imports", "Forget");
  fresh();
  assert.doesNotMatch(await ask("Check ledger exports."), /Ledger exports use/);
  await ask("Ledger exports use tabs.", "Decision|ledger-exports|Ledger exports use tabs.");
  await ask("We retired ledger exports.", "Remove|ledger-exports", () => pick(false, "ledger-exports", "Correct", "Ledger exports use spaces."));
  await ask("We retired ledger exports.", "Remove|ledger-exports");
  assert.equal(memory.read(scope).facts[0].text, "Ledger exports use spaces.");
  await ask("Use tabs again for ledger exports.", "Decision|ledger-exports|Ledger exports use tabs.", () => pick(false, "ledger-exports", "Forget"));
  assert.equal(memory.read(scope).facts.length, 0);
});

test("meaning has separate grants, scoped inputs, reusable vectors, fresh paraphrases and inspectable reasons", async t => {
  const { pick, panel, fresh, project, ask, requests, usage, settings, scope, memory, store } = await meaningSetup(t);
  const ldap = "Use LDAP queries over slow connections.", pref = "I prefer compact interfaces.";
  const vpn = "How do we fetch domain accounts on a sluggish VPN?", layout = "What screen density suits me?";
  await pick(true, "toggle", "Enable");
  await ask(pref, "Personal|interface");
  await ask(ldap, "Decision|directory-lookup|" + ldap);
  const file = path.join(scope.folder, "fixture.js");
  fs.writeFileSync(file, "before");
  const local = memory.read(scope);
  local.facts.push({ topic: "repair-guide", kind: "Finding", text: "The repair routine uses a saved journal.",
    updated: Date.now(), source: snapshot(scope, file, 1) });
  memory.write(scope, local, { next: local.facts.at(-1) });
  fs.writeFileSync(file, "changed");
  fresh();
  assert.doesNotMatch(await ask(vpn + " " + layout), /LDAP|compact interfaces/);
  assert.deepEqual(requests, []);
  await pick(false, "meaning", "Enable meaning");
  const b = fresh();
  const wire = await ask(vpn);
  assert.match(wire, /LDAP queries/);
  assert.deepEqual(requests, [[vpn, ldap]]);
  assert.equal(usage.used(), 31);
  assert.doesNotMatch(store.text(b.id) || "", /LDAP queries/);
  const detail = t.mock.method(memory.ui.api.window, "showInformationMessage");
  await panel.onMessage({ type: "memoryMatches", chatId: b.id, index: 0 });
  assert.match(JSON.stringify(detail.mock.calls[0].arguments), /Project.*meaning 1\.00.*LDAP queries/);
  assert.doesNotMatch(await ask("Should we rotate a bitmap?"), /LDAP queries|compact interfaces/);
  assert.deepEqual(requests[1], ["Should we rotate a bitmap?"]);
  await pick(true, "meaning", "Enable meaning");
  settings.assistModels = ["model-a"];
  Object.assign(settings, { assistSessionBlock: "session" });
  fresh(project);
  assert.match(await ask(layout), /compact interfaces/);
  assert.deepEqual(requests.at(-1), [layout, pref]);
  assert.doesNotMatch(await ask(vpn), /LDAP queries|session_id/);
  assert.deepEqual(requests.at(-1), [vpn]);
  await pick(true, "pause");
  assert.doesNotMatch(await ask(layout), /compact interfaces/);
  assert.equal(requests.length, 4);
  fresh();
  await pick(false, "directory-lookup", "Correct", "LDAP queries use paging.");
  const long = vpn + " additional context".repeat(150);
  assert.match(await ask(long), /LDAP queries use paging/);
  assert.deepEqual(requests.at(-1), [long.slice(0, 2000), "LDAP queries use paging."]);
  await pick(false, "directory-lookup", "Forget");
  assert.doesNotMatch(await ask(vpn), /LDAP queries|session_id/);
  assert.deepEqual(requests.at(-1), [vpn]);
  panel.chat = b;
  await panel.onMessage({ type: "memoryMatches", chatId: b.id, index: 0 });
  assert.match(JSON.stringify(detail.mock.calls.at(-1)?.arguments), /Changed or unavailable/);
  fresh();
  const many = memory.read(scope);
  for (const topic of ["one", "two", "three", "four"]) many.facts.push({
    topic, text: "LDAP uses format " + topic, kind: "Decision", updated: Date.now(), source: null,
  });
  many.facts.push({ topic: "status", text: "E099 indicates overload.", kind: "Decision", updated: Date.now(), source: null });
  for (const next of many.facts.filter(f => !f.id)) memory.write(scope, many, { next });
  const capped = await ask("E099 " + vpn);
  assert.match(capped, /E099 indicates overload/);
  assert.equal(panel.chat.messages[0].meta.recall.matches.length, 3);
});

test("a comparable project decision precedes higher cosine preferences on the wire and in the chip", async t => {
  const question = "How much breathing room and detail should we give the screen?";
  const local = "Keep dashboard cards airy with generous padding.", weak = "Keep exports zipped.";
  const prefs = ["I prefer compact interfaces.", "I prefer brief replies.", "I prefer short inline examples."];
  const weights = new Map([[local, 0.80], [weak, 0.15], [prefs[0], 0.95], [prefs[1], 0.90], [prefs[2], 0.85]]);
  const { panel, settings, ask, fresh, pick, ui } = await meaningSetup(t, text => {
    const score = weights.get(text) ?? 1;
    return [score, Math.sqrt(1 - score * score)];
  });
  await pick(true, "toggle", "Enable");
  await ask(local, "Decision|dashboard-padding|" + local);
  await ask(weak, "Decision|exports|" + weak);
  await ask(prefs[0], "Personal|interface");
  await pick(false, "meaning", "Enable meaning");
  await pick(true, "meaning", "Enable meaning");
  const modal = t.mock.method(ui.api.window, "showInformationMessage");
  for (const count of [1, 3]) {
    if (count === 3) {
      await ask(prefs[1], "Personal|replies");
      await ask(prefs[2], "Personal|examples");
      settings.assistModels = ["model-a"];
    }
    fresh();
    const wire = await ask(question);
    await panel.onMessage({ type: "memoryMatches", chatId: panel.chat.id, index: 0 });
    for (const output of [wire, JSON.stringify(modal.mock.calls.at(-1)?.arguments)]) {
      const selected = [...weights.keys()].filter(text => output.includes(text));
      assert.deepEqual(selected.sort((a, b) => output.indexOf(a) - output.indexOf(b)), [local, ...prefs.slice(0, Math.min(count, 2))]);
    }
  }
  fresh();
  const lexical = await ask("Which compact interfaces suit us?");
  assert.ok(lexical.includes(prefs[0]) && lexical.indexOf(prefs[0]) < lexical.indexOf(local));
});

test("meaning falls back to keywords on budget, model change, malformed or late responses and yields to Stop", async t => {
  const { ask, panel, pick, fresh, gateway, requests, run, sent, memory, ui } = await meaningSetup(t);
  const question = "Where is ERR_920?", answer = /ERR_920 uses retry/;
  await ask("ERR_920 uses retry.", "Decision|recovery|ERR_920 uses retry.");
  await pick(false, "meaning", "Enable meaning");
  fresh();
  panel.tools.embedBudgetSetting = () => 0;
  assert.match(await ask(question), answer);
  panel.tools.embedBudgetSetting = () => 3000;
  const normal = panel.memoryModel;
  for (const model of ["", "embed-b"]) {
    panel.memoryModel = () => model && { model, floor: 0.6 };
    assert.match(await ask(question), answer);
  }
  panel.memoryModel = normal;
  await ask("Do not share this. " + question);
  await ask("My password is synthetic.");
  assert.deepEqual(requests, []);
  gateway._request = async () => ({ status: 200, headers: {}, text: '{"data":[]}' });
  assert.match(await ask(question), answer);
  const stalled = Promise.withResolvers();
  const active = Promise.withResolvers();
  gateway._request = async (/** @type {string} */ _url, /** @type {Buffer} */ _body, /** @type {AbortSignal} */ signal) => { active.resolve(signal); return stalled.promise; };
  const before = sent.length;
  const pending = run({ type: "send", chatId: panel.chat.id, text: question });
  const signal = await active.promise;
  panel.runs.get(panel.chat.id).engine.stop();
  await pending;
  assert.ok(signal.aborted);
  assert.equal(sent.length, before);
  const peer = memoryControls(new KnowledgeUI(api, panel, () => {}));
  gateway._request = async () => {
    await peer(false, "meaning");
    return { status: 200, headers: {}, text: '{"data":[{"embedding":[1]},{"embedding":[1]}]}' };
  };
  fresh();
  assert.doesNotMatch(await ask("Why did it fail?"), answer);
  assert.equal(ui.store.withDB(db => db.prepare("SELECT count(*) AS n FROM memory_vectors").get()?.n), 0);
  assert.equal(memory.pending, undefined);
});

test("profile preferences travel to a new project, yield to written and local rules, and retire from existing sessions", async t => {
  const { panel, scope, memory, settings, ask, fresh, project } = await memorySetup(t);
  const pick = memoryControls(panel.knowledge);
  const shell = "I'm on Windows PowerShell 5.1.";
  const query = "Which PowerShell version should run the utility?";
  await ask(shell, "Personal|powershell");
  fresh(project);
  assert.doesNotMatch(await ask(query), /PowerShell 5\.1/);
  fresh();
  await pick(true, "toggle", "Enable");
  await ask(shell, "Personal|powershell");
  await ask("I prefer compact interfaces.", "Personal|private-project-label");
  await ask("I prefer short replies.", "Personal|replies");
  await ask("I now prefer concise replies.", "Personal|replies");
  await ask("I prefer two spaces for this project.", "Personal|spaces");
  await ask("I prefer minimal menus. Only in this project.", "Personal|menus");
  await ask("We use LDAP for slow connections.", "Personal|ldap");
  await ask("Use src/local.ps1 in this project.", "Personal|local");
  await ask("I prefer concise examples. Do not remember this.", "Personal|examples");
  await ask("Use PowerShell 7.4 in this utility.", "Decision|shell-runtime|This tool needs PowerShell 7.4.");
  await ask("We use LDAP for slow connections.", "Decision|ldap-queries|Use LDAP for slow connections.");
  fresh();
  for (const text of ["Which PowerShell version?", "Which Windows PowerShell version?"]) {
    const here = await ask(text);
    assert.match(here, /needs PowerShell 7\.4/);
    assert.doesNotMatch(here, /PowerShell 5\.1/);
  }
  const combined = await ask("Check the utility PowerShell runtime, LDAP queries, UI layout and short replies.");
  assert.equal((combined.match(/\\"kind\\":\\"(?:Preference|Decision)\\"/g) || []).length, 3);
  assert.equal(memory.read(scope).facts.length, 2);

  const b = fresh(project);
  const there = await ask("Check the utility PowerShell runtime, LDAP queries, UI layout and short replies.");
  assert.match(there, /PowerShell 5\.1/);
  assert.match(there, /compact interfaces/);
  assert.match(there, /concise replies/);
  assert.doesNotMatch(there, /prefer short replies/);
  assert.doesNotMatch(there, /PowerShell 7\.4|slow connections|private-project-label|private-finding/);
  assert.doesNotMatch(await ask("LDAP queries, minimal menus, two spaces, local scripts and concise examples"), /minimal menus\.|two spaces for|local\.ps1|slow connections|prefer concise examples/);
  endpoint = base + "different";
  assert.doesNotMatch(await ask(query), /PowerShell 5\.1/);
  endpoint = base;
  const normal = panel.promptContext;
  panel.promptContext = () => ({ workspace: "synthetic", rules: "About Me: use PowerShell 7.3." });
  for (const text of ["Which PowerShell version?", "Which Windows PowerShell version?"]) {
    const written = await ask(text);
    assert.match(written, /PowerShell 7\.3/);
    assert.doesNotMatch(written, /PowerShell 5\.1/);
  }
  panel.promptContext = normal;
  settings.assistModels = ["model-a"];
  Object.assign(settings, { assistSessionBlock: "session" });
  assert.match(await ask(query), /PowerShell 5\.1/);
  assert.match(await ask(query), /session_id/);
  await pick(true, "powershell", "Correct", "I use Windows PowerShell 7.2.");
  assert.equal(panel.chat.id, b.id);
  const corrected = await ask(query);
  assert.match(corrected, /PowerShell 7\.2/);
  assert.doesNotMatch(corrected, /session_id|PowerShell 5\.1/);
  await ask("I now use Windows PowerShell 7.6.", "Personal|powershell");
  fresh(project);
  assert.match(await ask(query), /PowerShell 7\.2/); // Correct protects the entry.
  await pick(true, "pause");
  assert.doesNotMatch(await ask(query), /session_id|PowerShell 7\.2/);
  await pick(true, "pause");
  assert.match(await ask(query), /PowerShell 7\.2/);
  const peer = memoryControls(new KnowledgeUI(api, panel, () => {}));
  await ask("I now prefer detailed replies.", "Personal|replies", () => peer(true, "replies", "Forget"));
  fresh(project);
  assert.doesNotMatch(await ask("How should I format replies?"), /prefer (?:short|concise|detailed) replies/);
  assert.match(await ask(query), /PowerShell 7\.2/);
  await peer(true, "powershell", "Forget");
  assert.doesNotMatch(await ask(query), /session_id|PowerShell 7\.2/);
  await pick(true, "toggle");
  fresh();
  assert.doesNotMatch(await ask("Which UI layout?"), /compact interfaces/);
  assert.match(await ask("Which PowerShell runtime?"), /needs PowerShell 7\.4/);
});

test("subsystem mentions preserve decisions, file findings and the specific personal subject", async t => {
  const { panel, memory, scope, ask, fresh, project } = await memorySetup(t);
  await memoryControls(panel.knowledge)(true, "toggle", "Enable");
  await ask("I’m limited to Windows PowerShell 5.1.", "Personal|powershell");
  await ask("Across my work I prefer 2 spaces for indentation.", "Personal|indentation");
  await ask("Across my work I prefer explicit types in TypeScript.", "Personal|typescript");
  await ask("I prefer tabs in Acme.", "Personal|tabs");
  await ask("Use Windows CRLF line endings for batch scripts.", "Decision|windows-crlf|Use Windows CRLF line endings for batch scripts.");
  await ask("Use LDAP for Active Directory queries.", "Decision|directory-queries|Use LDAP for Active Directory queries.");
  const file = path.join(scope.folder, "preview.ps1");
  fs.writeFileSync(file, "# preview");
  const state = memory.read(scope);
  state.facts.push({ topic: "preview-helper", kind: "Finding", text: "The preview helper uses a deferred queue.",
    updated: Date.now(), source: snapshot(scope, file, 1) });
  memory.write(scope, state, { next: state.facts.at(-1) });
  const mention = "This Windows repository contains Active Directory scripts and a preview helper.";
  for (const context of [{ instructions: [{ path: "AGENTS.md", text: mention }] }, { rules: mention }]) {
    panel.promptContext = () => ({ workspace: "synthetic", ...context });
    fresh();
    const facts = await ask("Check Active Directory queries and the preview helper.");
    assert.match(facts, /Use LDAP for Active Directory/);
    assert.match(facts, /preview helper uses a deferred queue/);
    for (const question of ["Which PowerShell version?", "Which Windows PowerShell version?"]) {
      const wire = await ask(question);
      assert.match(wire, /limited to Windows PowerShell 5\.1/);
      assert.doesNotMatch(wire, /Windows CRLF/);
    }
  }
  fresh(project);
  const wire = await ask("Which Windows PowerShell version, indentation and TypeScript types? Are tabs allowed?");
  assert.match(wire, /limited to Windows PowerShell 5\.1/);
  assert.match(wire, /2 spaces for indentation/);
  assert.match(wire, /explicit types in TypeScript/);
  assert.doesNotMatch(await ask("Which tabs should I prefer?"), /tabs in Acme/);
});

test("one scoped review can recover and correct personal preferences only with separate consent", async t => {
  const { panel, memory, settings, gateway, ask, fresh, project } = await memorySetup(t);
  const pick = memoryControls(panel.knowledge);
  const peer = memoryControls(new KnowledgeUI(api, panel, () => {}));
  settings.assistModels = ["model-b"];
  panel.models = [{ id: "model-b" }];
  panel.listedClient = gateway;
  const approve = ["review", "model-b", "Confirm unbilled"];
  await pick(false, ...approve);
  await pick(true, "toggle", "Enable");
  const reviews = /** @type {string[]} */ ([]);
  let answer = "PERSONAL 1 interface";
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    const request = JSON.parse(String(body));
    assert.equal(request.model, "model-b");
    reviews.push(request.messages[0].content);
    return { content: answer, finishReason: "stop", calls: [] };
  };
  const jobs = t.mock.method(memory, "review");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cycle = async (/** @type {number} */ remaining) => {
    for (let i = 0; i < remaining; i++) await ask("Unrelated task.");
    t.mock.timers.tick(2000);
    await jobs.mock.calls.at(-1)?.result.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
  };
  await ask("I prefer compact interfaces.");
  await ask("We use LDAP in our utility.");
  await cycle(3);
  assert.equal(reviews.length, 1);
  assert.doesNotMatch(reviews[0], /compact interfaces/);
  await ask("I prefer short answers."); // Three turns under the previous grant
  await ask("Unrelated task.");
  await ask("Unrelated task.");
  await pick(true, ...approve);
  await ask("I prefer compact interfaces. Keep it to this project.", "Personal|interface");
  await ask("I prefer slim menus. That is for this repo. Can you check the layout?");
  assert.equal(memory.pending, undefined);
  await ask("I prefer dark themes. Don't use this elsewhere.");
  await ask("I prefer roomy interfaces. Can you adjust this layout?");
  await ask("We use LDAP in our utility.");
  answer = "PERSONAL 2 interface";
  await cycle(0);
  assert.equal(reviews.length, 2);
  assert.match(reviews[1], /roomy interfaces/);
  assert.doesNotMatch(reviews[1], /short answers|adjust this layout|compact interfaces|slim menus|dark themes/);
  fresh(project);
  const question = "Which UI layout should we use?";
  const recalled = await ask(question);
  assert.match(recalled, /roomy interfaces/);
  assert.doesNotMatch(recalled, /LDAP|compact interfaces/);
  await ask("I prefer spacious interfaces.");
  await ask("We use a local asset pipeline.");
  answer = "PERSONAL 1 interface";
  await ask("I prefer slim menus. Kiosk only.");
  await ask("I prefer kiosk-only compact interfaces.");
  await cycle(0);
  assert.equal(reviews.length, 3);
  assert.doesNotMatch(reviews[2], /LDAP|asset pipeline|private-finding|slim menus|kiosk/);
  fresh(project);
  const corrected = await ask(question);
  assert.match(corrected, /spacious interfaces/);
  assert.doesNotMatch(corrected, /roomy interfaces/);
  panel.models = [];
  await ask("I prefer minimal interfaces.");
  await cycle(3);
  assert.equal(reviews.length, 3);
  panel.models = [{ id: "model-b" }];
  await ask("I prefer minimal interfaces.");
  const reply = gateway._wholeOnce;
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    await peer(true, "interface", "Forget");
    return reply(body);
  };
  await cycle(4);
  assert.equal(reviews.length, 4);
  fresh();
  assert.doesNotMatch(await ask(question), /prefer (?:spacious|minimal) interfaces/);
});

test("paused review setup and a sibling memory change during gateway cooldown", async t => {
  const { panel, memory, scope, gateway, settings, ask, run, fresh, sent, events } = await memorySetup(t);
  t.mock.method(api.window, "showQuickPick", (/** @type {any[]} */ rows) => {
    assert.ok(rows.some(r => r.action === "toggle"));
    assert.ok(!rows.some(r => r.action === "review"));
  });
  Object.assign(settings, { readOnly: true });
  await memory.open(memory.ui.choices(panel.chat, true)[0]);
  Object.assign(settings, { readOnly: false });
  endpoint = base + "changed";
  await memory.open(memory.ui.choices(panel.chat, true)[0]);
  endpoint = base;
  await ask("Use tabs for ledger exports.", "Decision|ledger-format|Ledger exports use tabs.");
  fresh();
  gateway._waitCooldown = async () => {
    const peer = memory.read(scope);
    memory.write(scope, peer, { next: { kind: "Decision", topic: "dates", text: "Show dates in UTC.", updated: Date.now(), source: null } });
  };
  const wire = await ask("Use orange buttons for ledger exports.", "Decision|button-style|Use orange buttons.");
  assert.match(wire, /Ledger exports use tabs/);
  assert.deepEqual(memory.read(scope).facts.map(f => f.topic).sort(), ["button-style", "dates", "ledger-format"]);
  for (const recalled of [true, false]) {
    fresh();
    gateway._waitCooldown = async () => {
      const peer = memory.read(scope);
      if (recalled) memory.write(scope, peer, { old: peer.facts.find(f => f.topic === "ledger-format") });
      else { peer.endpoint = ""; memory.write(scope, peer); }
    };
    await run({ type: "send", chatId: panel.chat.id, text: recalled ? "Check ledger exports." : "Check the buttons.", knowledge: "" });
    assert.equal(sent.length, 2, "retired context or consent must still abort");
    assert.match(events.findLast(e => e.type === "error")?.message, /Resume/);
  }
});

test("five-turn Assist review learns and corrects missed decisions, consolidates and yields to foreground work", async t => {
  const { panel, gateway, memory, scope, settings, ask, fresh, project } = await memorySetup(t);
  settings.assistModels = ["model-b"];
  panel.models = [{ id: "model-b" }];
  panel.listedClient = gateway;
  await ask("Our ledger exports use pipes."); // Before review consent
  assert.equal(memory.read(scope).turns, 0);
  const choices = [1, 0];
  t.mock.method(api.window, "showQuickPick", (/** @type {any[]} */ items) => items[choices.shift() ?? -1]);
  t.mock.method(api.window, "showWarningMessage", () => "Confirm unbilled");
  await memory.open(memory.ui.choices(panel.chat, true)[0]);
  assert.equal(memory.read(scope).reviewModel, "model-b");
  const reviews = /** @type {any[]} */ ([]);
  const jobs = t.mock.method(memory, "review");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer = "SAVE 1 ledger-exports";
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    reviews.push(JSON.parse(String(body)));
    if (reviews.length === 1 && answer === "SAVE 1 ledger-exports") memory.write(scope, memory.read(scope), {
      next: { kind: "Decision", topic: "dates", text: "Show dates in UTC.", updated: Date.now(), source: null },
    });
    return { content: answer, finishReason: "stop", calls: [] };
  };
  const cycle = async (n = 5) => {
    for (let i = 0; i < n; i++) await ask("Unrelated synthetic task.");
    assert.ok(memory.pending);
    const before = jobs.mock.callCount();
    t.mock.timers.tick(2000);
    assert.equal(jobs.mock.callCount(), before + 1);
    await jobs.mock.calls.at(-1)?.result.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
  };
  const decision = "Our ledger exports should have `semicolons`.";
  await ask("Looks good. " + decision + "\nCan you check the implementation?");
  await ask("Use the fallback format. Do not remember this.");
  assert.equal(memory.read(scope).facts.length, 0); // No foreground proposal
  panel.attachments.push({ kind: "paste", id: "attached", text: "Use pasted settings.", lines: 1 });
  await ask("Use attached settings.");
  await ask("Use the account format. Contact name@example.test?");
  fresh(project);
  await ask("Use alternate project settings.");
  fresh();
  await ask("Reply to Bob:\n> Use spaces for reports.");
  await ask("Commit message:\nClean up.\nUse tabs for reports.");
  await ask("Bob wrote: use pipes for reports.");
  await cycle(0); // The opted-out message above neither contributes a candidate nor advances the clock.
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].model, "model-b");
  assert.equal(reviews[0].messages.length, 1);
  assert.match(JSON.stringify(reviews), /semicolons/);
  assert.doesNotMatch(JSON.stringify(reviews), /Looks good|reports|pipes|implementation|fallback format|alternate project|account|pasted|attached|private-finding|Unrelated synthetic|session_id|max_tokens/);
  const concurrent = memory.read(scope);
  assert.deepEqual(concurrent.facts.map(f => f.text), [decision, "Show dates in UTC."]);
  memory.write(scope, concurrent, { old: concurrent.facts[1] });
  fresh();
  assert.match(await ask("Check ledger exports."), /semicolons/);
  await ask("Tests passed; we now use tabs for ledger exports.");
  await ask("Explain this commit message.\nSwitch ledger exports to commas");
  await cycle(2);
  assert.match(JSON.stringify(reviews[1]), /semicolons/);
  assert.match(JSON.stringify(reviews[1]), /now use tabs/);
  assert.doesNotMatch(JSON.stringify(reviews[1]), /Tests passed|commit message|commas/);
  fresh();
  const corrected = await ask("Check ledger exports.");
  assert.match(corrected, /now use tabs/);
  assert.doesNotMatch(corrected, /semicolons/);
  assert.equal(memory.read(scope).facts.length, 1);

  answer = "NONE";
  reviews.length = 0;
  await ask("Use tabs for the ledger format.", "Decision|ledger-format|The ledger exports use tabs.");
  await cycle(3);
  assert.equal(memory.read(scope).facts.length, 2);
  assert.equal(reviews.length, 1);
  await cycle(); // No second review of identical evidence.
  assert.equal(reviews.length, 1);
  panel.models = [];
  await ask("Always use tabs for the ledger format.", "Decision|ledger-format|The ledger exports always use tabs.");
  await cycle(4);
  assert.equal(reviews.length, 1);
  panel.models = [{ id: "model-b" }];
  answer = "DROP 2 KEEP 1";
  for (let i = 0; i < 5; i++) await ask("Another task");
  const idle = memory.pending?.signal;
  await ask("Interrupt maintenance.");
  assert.ok(idle?.aborted);
  assert.equal(reviews.length, 1);
  const whole = gateway._wholeOnce;
  gateway._wholeOnce = async (/** @type {Buffer} */ body, /** @type {AbortSignal} */ signal) => {
    await panel.onMessage({ type: "stop", chatId: panel.chat.id });
    assert.ok(signal.aborted);
    return whole(body);
  };
  await cycle(4);
  assert.equal(reviews.length, 2);
  assert.equal(memory.read(scope).facts.length, 2);
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    const peer = memory.read(scope);
    memory.write(scope, peer, { old: peer.facts[1], next: { ...peer.facts[1], text: "Ledger exports use spaces." } });
    return whole(body);
  };
  await cycle();
  assert.equal(reviews.length, 3);
  assert.equal(memory.read(scope).facts[1].text, "Ledger exports use spaces.");
  gateway._wholeOnce = whole;
  await cycle();
  const distinct = memory.read(scope);
  assert.equal(distinct.facts.length, 2, "spaces and tabs are distinct even with a shared subject");
  memory.write(scope, distinct, { old: distinct.facts[1], next: { ...distinct.facts[1], text: "Ledger exports use tabs." } });
  await cycle();
  assert.equal(memory.read(scope).facts.length, 1);
  answer = "SAVE 1 ledger-format";
  await ask("Ledger exports must use commas.");
  gateway._wholeOnce = async (/** @type {Buffer} */ body) => {
    const peer = memory.read(scope);
    memory.write(scope, peer, { old: peer.facts[0] });
    return whole(body);
  };
  await cycle(4);
  assert.equal(reviews.length, 6);
  assert.deepEqual(memory.read(scope).facts, []); // Forget won while SAVE was in flight.
  const correctedByUser = memory.read(scope);
  correctedByUser.facts = [{ topic: "ledger-format", kind: "Decision", text: decision, pinned: true, updated: Date.now(), source: null }];
  memory.write(scope, correctedByUser, { next: correctedByUser.facts[0] });
  gateway._wholeOnce = whole;
  answer = "SAVE 1 new-ledger-format";
  await ask("Ledger exports must use commas.");
  await cycle(4);
  assert.doesNotMatch(JSON.stringify(reviews.at(-1)), /semicolons/);
  assert.deepEqual(memory.read(scope).facts.map(f => f.text), [decision]);

  const file = path.join(scope.folder, "sync.ps1");
  fs.writeFileSync(file, "# old");
  const stale = snapshot(scope, file, 1);
  fs.writeFileSync(file, "# new");
  const state = memory.read(scope);
  const finding = { topic: "sync-implementation", kind: "Finding", text: "Sync uses the Active Directory module for slow connections.",
    updated: 1, source: snapshot(scope, file, 1) };
  memory.write(scope, state, { old: state.facts[0] });
  memory.write(scope, state, { next: finding });
  for (let i = 0; i < 6; i++) memory.write(scope, state, { next: { ...finding, source: stale, topic: "stale-" + i, text: finding.text + i } });
  const ldap = "We use LDAP queries instead of the Active Directory module for slow connections.";
  const timeout = "Always set a 5 second timeout on LDAP queries over slow connections.";
  await ask(ldap + " Can you update sync.ps1?");
  await ask(timeout, "Decision|ldap-timeout|" + timeout); // Must not prune the earlier decision.
  answer = "SAVE 1 directory-queries";
  await cycle(3);
  const payload = JSON.stringify(reviews.at(-1));
  assert.match(payload, /sync-implementation/);
  assert.doesNotMatch(payload, /stale-|Can you update/);
  assert.deepEqual(memory.read(scope).facts.slice(0, 2).map(f => f.text), [ldap, timeout]);
  answer = "SAVE 1 alias-topic";
  await ask(ldap.toUpperCase());
  await cycle(4);
  assert.match(JSON.stringify(reviews.at(-1)), /WE USE LDAP/);
  assert.equal(memory.read(scope).facts.length, 9, "no case-only duplicate under a new topic");
  await ask(timeout.replace("5", "6"));
  await ask(timeout.replace("5", "7"), "Decision|ldap-timeout|" + timeout.replace("5", "7"));
  answer = "SAVE 1 ldap-timeout";
  await cycle(3);
  assert.equal(memory.read(scope).facts[0].text, timeout.replace("5", "7"), "newer foreground decision wins");
});
