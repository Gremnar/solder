// @ts-check
"use strict";
// Real panel Send, Engine, gateway validation and ChatStore. No socket or editor.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { knowledgeSendFixture } = require("./memory-input.js");
const { Engine } = require("../src/engine.js");
const { snapshot } = require("../src/knowledge.js");
const { KnowledgeUI } = require("../src/knowledge-ui.js");
const { ProjectList, createProject } = require("../src/projects.js");
const { GatewayError } = require("../src/gateway.js");
const { RunRegistry } = require("../src/runs.js");
const { unzip } = require("../src/docs.js");
const { png } = require("./png.js");
const { routeKey } = require("../src/visual.js");

const fixture = knowledgeSendFixture();
const { base, marker, api, SolderPanel, automaticMemory, policy, VisualPreview, setup, memorySetup, meaningSetup } = fixture;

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
        if (change === "endpoint") fixture.endpoint = base + "changed";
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
  let target = share, missingName = true;
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ file) => {
    if (file === "q:\\") return target;
    if (file === drive || file.startsWith(drive + "\\")) {
      if (!target) throw new Error("offline");
      if (missingName && file === path.join(drive, "origin")) throw Object.assign(new Error("no final name"), { code: "ENOENT" });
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
  // The readable working folder sometimes has a final name, sometimes only its parent does.
  missingName = false;
  // A focus refresh reached the host, but its reply hasn't reached the Enable button yet.
  await browse({ token: page.token });
  assert.ok((await browse({ token: page.token, action: "toggle" })).ready);
  missingName = true;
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
  // A listed project has a separate scope. Only its marker has a native final name.
  open();
  panel.chat.project = path.join(drive, "origin");
  const project = await browse();
  assert.ok(project.token && !project.ready && !project.items.length);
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
  fixture.endpoint = base + "other";
  try {
    for (const enabled of [false, true]) {
      settings.automaticMemory = enabled;
      const changed = await personal();
      assert.equal(changed.blocked, "Gateway changed");
      assert.deepEqual(changed.items, []);
    }
  } finally { fixture.endpoint = base; }
  assert.equal((await personal()).blocked, "Paused here");
  const levelOff = await personal("toggle");
  assert.ok(!levelOff.levels[1].on && levelOff.excluded && !levelOff.blocked && levelOff.items.length === 1);
  const resumed = await personal("toggle");
  assert.ok(resumed.excluded && !resumed.ready && !resumed.items.length && memory.read(scope).exclude);
  assert.equal(sent.length, 0);
});

test("a focus refresh during Enable waits for the answer and updates the visible page", async t => {
  const { memory, browse } = await memorySetup(t);
  for (const answer of [undefined, "Enable"]) {
    const pending = Promise.withResolvers();
    memory.ui.api = { ...api, window: { ...api.window, showWarningMessage: () => pending.promise } };
    const { token } = await browse({ personal: true, seq: 1 });
    const first = browse({ personal: true, token, action: "toggle", seq: 2 });
    const refresh = await browse({ personal: true, token, seq: 3 });
    pending.resolve(answer);
    const result = await first;
    assert.equal(refresh, undefined);
    assert.equal(result.seq, 3);
    assert.equal(result.ready, !!answer);
    assert.equal(!!memory.read({ key: "personal" }).endpoint, !!answer);
  }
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
  assert.equal((await browse({ token: recent.token, offset: 10 })).items.length, 4);
  assert.match((await browse({ token: recent.token, action: "forget", index: 0 })).error, /changed/);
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
  input.mock.mockImplementation(() => { fixture.endpoint = base + "other"; return "Wrong recipient"; });
  assert.match((await correct(peer)).error, /changed/);
  assert.deepEqual((await browse()).items, []);
  fixture.endpoint = base;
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
