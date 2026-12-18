// @ts-check
"use strict";
// Exercise the webview entry point, not the trusted native Send helper.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));
const { Engine } = require("../src/engine.js");
const { ChatStore } = require("../src/store.js");
const load = Module._load;
let endpoint = "";
const api = /** @type {any} */ ({
  window: { showInformationMessage() {}, showWarningMessage() {} },
  workspace: { textDocuments: [], isTrusted: true, asRelativePath: () => "active.js",
    getConfiguration: () => ({ inspect() {}, get: (/** @type {string} */ k, /** @type {any} */ fallback) =>
      k === "endpoint" ? endpoint : k === "readOnly" ? false : fallback }) },
});
Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
Module._load = load;

/** @param {import("node:test").TestContext} t */
async function open(t) {
  endpoint = "https://example.invalid/";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "send-"));
  t.after(() => { delete api.window.activeTextEditor; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const store = new ChatStore(root), peer = new ChatStore(root);
  const chat = Object.assign(Engine.newChat(), { model: "model-a", titleSource: "user" });
  chat.messages.push({ role: "user", content: "original", meta: { typed: "original", attachments: [
    { id: "old", kind: "paste", text: "old attachment", lines: 1 }] } }, { role: "assistant", content: "done" });
  await store.save(chat);
  const settings = { model: "model-a", allowDelegate: true, compactAt: 100000 };
  const posted = /** @type {any[]} */ ([]);
  const ask = t.mock.fn();
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    store, chat, runs: new Map(), drafts: new Map(), errors: new Map(), lastAnswers: new Map(),
    view: { visible: true, webview: { postMessage(/** @type {any} */ m) { posted.push(m); return true; } } },
    draftReceipts: new Map(), submitting: new Set(), draftReplies: new Map(), editing: new Set(),
    knowledge: { pending: new Map() }, noteReceipts: new Map(), preview: {},
    setup: {}, settingsScreen: {}, projects: { paths: () => [], has: () => true }, projectName: () => "Example",
    tools: { root: () => root, roots: () => [root], attached: new Set() }, models: [], _itemsCache: {}, _itemsGen: 0,
    settings: () => settings, updateStatusBar() {}, items: () => ({ items: [] }), scopedChats: () => [],
    projectsState: () => null, elsewhere: () => null, pet: () => null, isChatBusy: () => false, useChat() {},
    folderMissing: () => false, scratchNoteFor: () => "", beginRun: () => ({ chat, engine: { ask } }),
    executeRun: async (/** @type {any} */ _run, /** @type {Function} */ start) => start(),
  });
  panel.attachments = [{ id: "current", kind: "paste", text: "current attachment", lines: 1 }];
  panel.post();
  let id = 0;
  const last = (/** @type {string} */ type) => posted.findLast(m => m.type === type);
  const request = (name = "") => ({ type: name ? "command" : "send", name, text: "align", arg: "align",
    chatId: last("state").chat.id, draftId: String(++id), composer: last("state").composer });
  const submit = (/** @type {any} */ m) => panel.receiveMessage(panel.view, m);
  return { panel, peer, chat, root, posted, ask, last, request, submit, settings };
}

for (const name of ["", "plan", "direct", "coordinate"]) for (const focused of [false, true]) {
  test((name || "Send") + " refuses a peer recipient change, earlier focus refresh " + focused, async t => {
    const { panel, peer, chat, root, ask, last, request, submit } = await open(t);
    const first = request(name);
    assert.ok(first.composer && !first.composer.includes(root));
    const foreign = peer.load(chat.id);
    foreign.model = "model-b";
    foreign.project = path.join(root, "peer");
    await peer.save(foreign);
    if (focused) { assert.equal(panel.syncChat(), "changed"); panel.post(); }
    await submit(first);
    assert.equal(last("draftResult").accepted, false);
    assert.equal(ask.mock.callCount(), 0);
    assert.equal(last("state").model, "model-b");
    assert.notEqual(last("state").composer, first.composer);
    assert.equal(panel.attachments[0].text, "current attachment");
    const fresh = request(name);
    await submit(fresh);
    await submit(fresh);
    assert.equal(last("draftResult").accepted, true);
    assert.equal(ask.mock.callCount(), 1);
    assert.match(ask.mock.calls[0].arguments[2].context, /current attachment/);
  });
}

test("/direct binds a real draft, preserves Edit text and refuses an empty, nested or busy command", async t => {
  const { panel, ask, last, request, submit } = await open(t);
  for (const arg of ["", "/plan inspect", "/review", "/coordinate work", "busy"]) {
    panel.isChatBusy = () => arg === "busy";
    await submit({ ...request("direct"), arg });
    assert.equal(last("draftResult").accepted, false);
    assert.equal(panel.attachments.length, 1);
    assert.equal(ask.mock.callCount(), 0);
  }
  panel.isChatBusy = () => false;
  const command = request("direct");
  await submit(command);
  await submit(command);
  assert.equal(last("draftResult").accepted, true);
  assert.equal(ask.mock.callCount(), 1);
  const [, text, extra] = ask.mock.calls[0].arguments;
  assert.equal(text, "align");
  assert.equal(extra.typed, "/direct align");
  assert.equal(extra.direct, true);
  assert.equal(extra.coordinate, undefined);
  assert.match(extra.context, /current attachment/);
});

test("the actual scope, route, chips and transcript must match even without an intervening post", async t => {
  const { panel, chat, root, ask, last, request, submit, settings } = await open(t);
  for (const change of [
    () => { chat.project = path.join(root, "other"); },
    () => { chat.folder = "changed"; },
    () => { endpoint += "other"; },
    () => { Object.assign(settings, { modelLocked: true, model: "model-b" }); },
    () => { panel.attachments[0].text = "changed in place"; },
    () => { panel.attachments.unshift({ id: "new", kind: "paste", text: "new", lines: 1 }); },
    () => { panel.attachments.reverse(); },
    () => { chat.messages = structuredClone(chat.messages); },
  ]) {
    const stale = request();
    change();
    await submit(stale);
    assert.equal(last("draftResult").accepted, false);
    assert.notEqual(last("state").composer, stale.composer);
  }
  await submit({ ...request(), composer: undefined });
  assert.equal(last("draftResult").accepted, false);
  assert.equal(ask.mock.callCount(), 0);
});

test("an Edit handoff blocks the stale click and any new click before the text is acknowledged", async t => {
  const { panel, chat, ask, last, request, submit } = await open(t);
  const stale = request();
  await panel.changeMessage(true, 0);
  const handoff = last("editText");
  assert.equal(handoff.text, "original");
  for (const attempt of [stale, request()]) {
    await submit(attempt);
    assert.equal(last("draftResult").accepted, false);
    assert.equal(ask.mock.callCount(), 0);
    assert.equal(panel.attachments.length, 2);
  }
  await submit({ type: "draftReceived", receipt: handoff.receipt, chatId: chat.id });
  await submit({ ...stale, draftId: "other" });
  assert.equal(ask.mock.callCount(), 0);
  await submit(request());
  assert.equal(ask.mock.callCount(), 1);
  assert.match(ask.mock.calls[0].arguments[2].context, /old attachment[\s\S]*current attachment/);
});

test("review fork rechecks the original after its save, before creating a new chat", async t => {
  const { panel, chat, ask, last, request, submit } = await open(t);
  panel.countsTowardCap = () => false;
  const save = t.mock.method(panel.store, "save", async () => { chat.model = "model-b"; });
  await submit({ ...request("review"), arg: "fork" });
  assert.equal(save.mock.callCount(), 1);
  assert.equal(panel.chat, chat);
  assert.equal(last("draftResult").accepted, false);
  assert.equal(ask.mock.callCount(), 0);
});

test("stale note Send preserves the chip and binding, settles the old attempt and never auto-shares", async t => {
  const { panel, chat, ask, last, request, submit } = await open(t);
  const ref = { chip: { id: "handle", knowledge: true }, recipient: "original recipient", binding: "original scope" };
  panel.knowledge.pending.set(chat.id, ref);
  panel.post();
  const stale = { ...request(), knowledge: "handle", draftId: undefined };
  panel.attachments.push({ id: "additional", kind: "paste", text: "added", lines: 1 });
  await submit(stale);
  const id = ref.chip.id;
  assert.notEqual(id, "handle");
  assert.equal(last("noteResult").sent, false);
  assert.equal(last("state").attachments[0].id, id);
  assert.equal(last("state").attachments.length, 3);
  await submit(stale);
  assert.equal(ref.chip.id, id);
  assert.equal(ref.recipient, "original recipient");
  assert.equal(ref.binding, "original scope");
  assert.equal(ask.mock.callCount(), 0);
  await submit(request("coordinate"));
  assert.equal(ask.mock.callCount(), 1);
  assert.equal(ask.mock.calls[0].arguments[2].personalNote, undefined);
  assert.equal(panel.knowledge.pending.get(chat.id), ref);
});

test("same displayed lines with changed selection columns or file contents require a new click", async t => {
  const { panel, root, ask, request, last, submit } = await open(t);
  const doc = { uri: { scheme: "file", fsPath: path.join(root, "active.js") }, version: 1 };
  const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } };
  api.window.activeTextEditor = { document: doc, selection: range };
  panel.postEditor();
  for (const change of [() => range.start.character++, () => doc.version++]) {
    const version = last("editor").version;
    change();
    await submit({ ...request(), selection: true, editorVersion: version });
    assert.equal(last("draftResult").accepted, false);
    assert.notEqual(last("editor").version, version);
  }
  assert.equal(ask.mock.callCount(), 0);
});

test("an empty chat with only type-ahead or attachments remains reachable without saving a transcript", async t => {
  const { panel, submit, chat } = await open(t);
  delete panel.scopedChats;
  panel.unreadChats = new Map();
  panel.awayDone = [];
  await submit({ type: "new" });
  const draft = panel.chat;
  await submit({ type: "draftPresence", ids: [draft.id] });
  await submit({ type: "open", id: chat.id });
  assert.ok(panel.scopedChats().some(item => item.id === draft.id && item.draft));
  assert.equal(panel.store.load(draft.id), null);
  await submit({ type: "open", id: draft.id });
  assert.equal(panel.chat, draft);
  panel.attachments = [{ id: "kept", kind: "paste", text: "hello", lines: 1 }];
  await submit({ type: "draftPresence", ids: [] });
  await submit({ type: "open", id: chat.id });
  assert.equal(panel.chatById(draft.id), draft);
  await submit({ type: "open", id: draft.id });
  assert.equal(panel.attachments[0].text, "hello");
  await submit({ type: "removeAttachment", id: "kept" });
  await submit({ type: "open", id: chat.id });
  assert.ok(!panel.scopedChats().some(item => item.id === draft.id));
});

for (const edit of [true, false]) test((edit ? "Edit" : "Delete") + " save failure restores the turn and keeps the next Send clean", async t => {
  const { panel, chat, peer, posted, ask, request, submit } = await open(t);
  t.mock.method(api.window, "showWarningMessage", async () => "Delete");
  const before = structuredClone(chat);
  const chips = structuredClone(panel.attachments);
  const save = t.mock.method(panel.store, "save", async () => { throw new Error("save failed"); });
  await assert.rejects(panel.changeMessage(edit, 0), /save failed/);
  save.mock.restore();
  assert.deepEqual(chat, before);
  assert.deepEqual(peer.load(chat.id).messages, before.messages);
  assert.deepEqual(panel.attachments, chips);
  assert.ok(!posted.some(m => m.type === "editText"));
  panel.post();
  await submit(request());
  assert.equal(ask.mock.callCount(), 1);
  const extra = ask.mock.calls[0].arguments[2];
  assert.match(extra.context, /current attachment/);
  assert.doesNotMatch(extra.context, /old attachment/);
  assert.deepEqual(extra.attachments, chips);
});

test("focus deletion sends the draft and chips to one reachable target before a stale Send arrives", async t => {
  const { panel, peer, chat, ask, last, request, submit } = await open(t);
  panel.unreadChats = new Map();
  panel.awayDone = [];
  delete panel.scopedChats;
  const stale = request();
  assert.ok(peer.remove(chat.id));
  assert.equal(panel.syncChat(), "gone");
  const move = last("moveDraft");
  assert.equal(move.chatId, chat.id);
  assert.equal(move.target, panel.chat.id);
  await submit({ type: "draftReceived", chatId: chat.id, receipt: move.receipt });
  await submit(stale);
  assert.equal(last("draftResult").accepted, false);
  assert.equal(ask.mock.callCount(), 0);
  assert.ok(panel.scopedChats().some(item => item.id === move.target && item.draft));
  assert.equal(panel.attachments.length, 1);
  assert.equal(panel.attachments[0].text, "current attachment");
  assert.ok(!panel.drafts.has(chat.id));
});

test("/coordinate keeps the draft when a second task command conflicts, including after --review", async t => {
  const { panel, last, request, submit, ask } = await open(t);
  for (const arg of ["/direct edit", "--review /DIRECT keep it local", "/plan inspect", "/coordinate task", "--review /review"]) {
    await submit({ ...request("coordinate"), arg });
    assert.equal(last("draftResult").accepted, false);
    assert.equal(ask.mock.callCount(), 0);
    assert.equal(panel.attachments[0].text, "current attachment");
  }
  await submit({ ...request("coordinate"), arg: "--review /directives and /plans need work" });
  assert.equal(last("draftResult").accepted, true);
  assert.equal(ask.mock.callCount(), 1);
  assert.equal(ask.mock.calls[0].arguments[1], "/directives and /plans need work");
});
