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
const { composer } = require("./composer.js");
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

const tick = () => new Promise(resolve => setImmediate(resolve));

/** A file open in the editor, active.js unless named. Selects part of one line; from === to leaves nothing selected.
 * @param {string} root */
function activeFile(root, name = "active.js", lines = ["let sum = 2;", "let total = sum + 1;"]) {
  const doc = { uri: { scheme: "file", fsPath: path.join(root, name) }, version: 1, languageId: "javascript",
    getText: (/** @type {any} */ range) => range ? lines[range.start.line].slice(range.start.character, range.end.character) : lines.join("\n") };
  return (/** @type {number} */ line, /** @type {number} */ from, /** @type {number} */ to) => {
    api.window.activeTextEditor = { document: doc, selection: { isEmpty: from === to, start: { line, character: from }, end: { line, character: to } } };
  };
}

test("Reload panel keeps the selection chip off for the same editor and selection, and the next Send leaves the selection out", async t => {
  const { panel, chat, root, ask, submit } = await open(t);
  panel.attachments = [];
  panel.tools.shown = () => "active.js";
  panel.noteView = 0;
  const select = activeFile(root);
  select(0, 0, 12);
  const post = panel.view.webview.postMessage;
  let ui = composer(panel);
  panel.postEditor();
  await ui.type("follow-up");
  ui.toggle("selection");
  // An Edit's text comes back to the box, and none of the webview's acknowledgements reaches the host.
  panel.deliverDraftReply({ type: "editText", chatId: chat.id, text: "original" });
  const warning = api.window.showWarningMessage;
  api.window.showWarningMessage = async () => "Reload panel";
  t.after(() => { api.window.showWarningMessage = warning; });
  let loads = 0;
  panel._media = /** @type {any} */ ({ fsPath: "media" });
  panel.html = () => `<page ${++loads}>`;
  for (let i = 0; i < 2; i++) {
    const held = ui.click();
    assert.equal(held.selection, false);
    await submit(held);
    await tick();
    assert.equal(ask.mock.callCount(), 0, "Send waits for the returned text");
  }
  assert.equal(loads, 1, "Reload panel loaded the page again");
  // The new page starts from what the old one saved, says it's ready, and gets the editor and the returned text.
  const kept = ui.saved();
  ui.dispose();
  panel.view.webview.postMessage = post;
  ui = composer(panel, kept);
  await panel.onMessage({ type: "ready" });
  await ui.flush();
  const message = ui.click();
  assert.equal(message.selection, false, "the selection chip is still off");
  await submit(message);
  assert.equal(ask.mock.callCount(), 1);
  const [, text, extra] = ask.mock.calls[0].arguments;
  assert.equal(text, "original\n\nfollow-up");
  assert.doesNotMatch(extra.context, /let sum = 2;/);
  assert.match(extra.context, /active\.js/, "the open file's name goes, as its chip is on");
});

for (const [name, before, chip, after, kept] of /** @type {[string, number[], string, number[], boolean][]} */ ([
  ["keeps the selection chip off for the same selection", [0, 0, 12], "selection", [0, 0, 12], true],
  ["keeps the file chip off", [0, 0, 0], "file", [1, 0, 0], true],
  ["turns the selection chip on again once the selection moved", [0, 0, 12], "selection", [1, 4, 9], false],
  ["turns the selection chip on again for the same lines with other columns", [0, 0, 12], "selection", [0, 4, 9], false],
])) test(`a new page ${name}, and the next Send's context follows it`, async t => {
  const { panel, root, ask, submit } = await open(t);
  panel.attachments = [];
  panel.tools.shown = () => "active.js";
  const select = activeFile(root);
  select(before[0], before[1], before[2]);
  const post = panel.view.webview.postMessage;
  let ui = composer(panel);
  panel.postEditor();
  await ui.type("check this");
  ui.toggle(chip);
  // VS Code loads the page again, as after a window reload, from what the old page saved. The editor may have moved.
  const stored = ui.saved();
  ui.dispose();
  select(after[0], after[1], after[2]);
  panel.view.webview.postMessage = post;
  ui = composer(panel, stored);
  await panel.onMessage({ type: "ready" });
  await ui.flush();
  await submit(ui.click());
  assert.equal(ask.mock.callCount(), 1);
  const { context } = ask.mock.calls[0].arguments[2];
  if (chip === "file") assert.doesNotMatch(context, /active\.js/, "the open file's name stays out");
  else if (kept) assert.doesNotMatch(context, /let sum/, "the selection stays out");
  else assert.match(context, after[0] ? /```javascript\ntotal\n```/ : /```javascript\nsum =\n```/, "a new selection's chip is on, as always");
});

/** The selection chip turned off on one page for active.js's first line, then a new page made from what that page
 * saved. `before` runs before the new page says it's ready and `after` once it has; then Send. Gives what was sent.
 * @param {import("node:test").TestContext} t @param {{before?: Function, after?: Function, chip?: string}} [steps] */
async function turnedOff(t, { before = () => {}, after = () => {}, chip = "selection" } = {}) {
  const { panel, root, ask, submit } = await open(t);
  panel.attachments = [];
  panel.tools.shown = (/** @type {string} */ full) => path.basename(full);
  const select = activeFile(root);
  select(0, 0, 12);
  const post = panel.view.webview.postMessage;
  let ui = composer(panel);
  panel.postEditor();
  await ui.type("check this");
  ui.toggle(chip);
  const stored = ui.saved();
  ui.dispose();
  panel.view.webview.postMessage = post;
  await before(select);
  ui = composer(panel, stored);
  await panel.onMessage({ type: "ready" });
  await ui.flush();
  await after(select, ui, panel);
  const message = ui.click();
  await submit(message);
  assert.equal(ask.mock.callCount(), 1);
  return { message, context: ask.mock.calls[0].arguments[2].context };
}

const reselect = (/** @type {Function} */ select, /** @type {any} */ _ui, /** @type {any} */ panel) => { select(0, 0, 12); panel.postEditor(); };

for (const [name, before, after, kept] of /** @type {[string, Function, Function, boolean][]} */ ([
  ["no editor", () => { delete api.window.activeTextEditor; }, reselect, true],
  ["only a caret", (/** @type {Function} */ select) => select(0, 3, 3), reselect, true],
  ["only a caret, and the file chip clicked meanwhile", (/** @type {Function} */ select) => select(0, 3, 3),
    (/** @type {Function} */ select, /** @type {any} */ ui, /** @type {any} */ panel) => { ui.toggle("file"); reselect(select, ui, panel); }, true],
  ["no editor, and Add to chat meanwhile", () => { delete api.window.activeTextEditor; },
    (/** @type {Function} */ select, /** @type {any} */ ui, /** @type {any} */ panel) => {
      panel.view.webview.postMessage({ type: "attachSelection" });
      reselect(select, ui, panel);
    }, false],
])) test(`a new page whose first editor event has ${name} keeps the turned-off choice for when the same selection comes${kept ? "" : ", unless chosen again"}`, async t => {
  const { message, context } = await turnedOff(t, { before, after });
  assert.equal(message.selection, !kept);
  if (kept) assert.doesNotMatch(context, /let sum/, "the selection stays out");
  else assert.match(context, /let sum = 2;/, "Add to chat turned it on");
  if (name.includes("file chip")) assert.doesNotMatch(context, /active\.js/, "the file chip's own click counts");
});

test("a new page keeps the selection chip off when the same file comes back written in another case", async t => {
  const { message, context } = await turnedOff(t, {
    before: (/** @type {Function} */ select) => {
      select(0, 0, 12);
      const uri = api.window.activeTextEditor.document.uri;
      uri.fsPath = path.join(path.dirname(uri.fsPath).toUpperCase(), "ACTIVE.js");
    },
  });
  assert.equal(message.selection, false);
  assert.doesNotMatch(context, /let sum/, "the selection stays out");
});

test("a selection's name is the same for one file in another case and differs for another file; Send's editor check still tells the spellings apart", async t => {
  const { panel, root, ask, request, last, submit } = await open(t);
  const doc = { uri: { scheme: "file", fsPath: path.join(root, "active.js") }, version: 1 };
  api.window.activeTextEditor = { document: doc, selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 7 } } };
  const at = (/** @type {string} */ full) => { doc.uri = { scheme: "file", fsPath: full }; panel.postEditor(); return last("editor"); };
  const first = at(path.join(root, "active.js"));
  const again = at(path.join(root.toUpperCase(), "ACTIVE.JS"));
  assert.notEqual(again.version, first.version, "a new editor event");
  assert.ok(first.place);
  assert.equal(again.place, first.place);
  assert.notEqual(at(path.join(root, "other.js")).place, first.place);
  // A click made while the editor showed one spelling isn't taken once it shows another.
  const { version } = at(path.join(root, "active.js"));
  doc.uri = { scheme: "file", fsPath: path.join(root, "ACTIVE.js") };
  await submit({ ...request(), selection: true, editorVersion: version });
  assert.equal(last("draftResult").accepted, false);
  assert.equal(ask.mock.callCount(), 0);
});

for (const [name, moves, kept, sent] of /** @type {[string, Function, boolean, RegExp | null][]} */ ([
  ["the same lines in another file", (/** @type {any} */ s) => s.other(0, 0, 12), false, /let tax = 7;/],
  ["other columns on the same lines", (/** @type {any} */ s) => s.active(0, 4, 9), false, /```javascript\nsum =\n```/],
  ["another selection, then the first again", (/** @type {any} */ s) => { s.active(1, 4, 9); s.active(0, 0, 12); }, false, /let sum = 2;/],
  ["only a caret, then the first again", (/** @type {any} */ s) => { s.active(0, 3, 3); s.active(0, 0, 12); }, true, null],
])) for (const reload of [false, true]) test(`turned off, then ${name}: the selection chip is ${kept ? "still off" : "on"}${reload ? " after a reload too" : ""}`, async t => {
  const { panel, root, ask, submit } = await open(t);
  panel.attachments = [];
  panel.tools.shown = (/** @type {string} */ full) => path.basename(full);
  const editors = { active: activeFile(root), other: activeFile(root, "other.js", ["let tax = 7;"]) };
  const s = Object.fromEntries(Object.entries(editors).map(([key, select]) =>
    [key, (/** @type {number} */ line, /** @type {number} */ from, /** @type {number} */ to) => { select(line, from, to); panel.postEditor(); }]));
  editors.active(0, 0, 12);
  const post = panel.view.webview.postMessage;
  let ui = composer(panel);
  panel.postEditor();
  await ui.type("check this");
  ui.toggle("selection");
  moves(s);
  if (reload) {
    const stored = ui.saved();
    ui.dispose();
    panel.view.webview.postMessage = post;
    ui = composer(panel, stored);
    await panel.onMessage({ type: "ready" });
    await ui.flush();
  }
  const message = ui.click();
  await submit(message);
  assert.equal(ask.mock.callCount(), 1);
  const { context } = ask.mock.calls[0].arguments[2];
  assert.equal(message.selection, !kept);
  if (kept) assert.doesNotMatch(context, /let sum|let tax/, "only the selection turned off stays out");
  else assert.match(context, /** @type {RegExp} */ (sent), "a different selection starts on");
});

test("an editor that isn't a file's, whose text never goes, shows no chip, and a selection turned off stays off through one", async t => {
  const { panel, root, ask, submit, last } = await open(t);
  panel.attachments = [];
  panel.tools.shown = (/** @type {string} */ full) => path.basename(full);
  const select = activeFile(root);
  select(0, 0, 12);
  const ui = composer(panel);
  panel.postEditor();
  await ui.type("check this");
  assert.match(ui.chips(), /data-chip="selection"/);
  ui.toggle("selection");
  for (const name of ["Untitled-1", "Untitled-2"]) {
    const doc = { uri: { scheme: "untitled", fsPath: name, toString: () => "untitled:" + name }, version: 1, languageId: "plaintext", getText: () => "scratch words" };
    api.window.activeTextEditor = { document: doc, selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } };
    panel.postEditor();
    const { file, selection, place } = last("editor");
    assert.deepEqual({ file, selection, place }, { file: "", selection: "", place: "" }, name);
    assert.doesNotMatch(ui.chips(), /data-chip/, name);
  }
  select(0, 0, 12);
  panel.postEditor();
  const message = ui.click();
  await submit(message);
  assert.equal(ask.mock.callCount(), 1);
  assert.equal(message.selection, false);
  assert.doesNotMatch(ask.mock.calls[0].arguments[2].context, /let sum|scratch/);
});

// Add to chat takes the editor's selection, waits for the panel to have focus, and then tells the page.
for (const [name, steps, kept, sent] of /** @type {[string, Function, boolean, RegExp | null][]} */ ([
  ["Add to chat waits for the panel while another file's selection is turned off",
    async (/** @type {any} */ s) => { const add = s.add(); s.other(0, 0, 12); s.ui.toggle("selection"); await s.focus(add); }, true, null],
  ["Add to chat waits for the panel while its own selection is turned off",
    async (/** @type {any} */ s) => { const add = s.add(); s.ui.toggle("selection"); await s.focus(add); }, true, null],
  ["its selection is turned off, then Add to chat waits for the panel",
    async (/** @type {any} */ s) => { s.ui.toggle("selection"); const add = s.add(); await s.focus(add); }, false, /let sum = 2;/],
  ["Add to chat arrives, then its selection is turned off",
    async (/** @type {any} */ s) => { const add = s.add(); await s.focus(add); s.ui.toggle("selection"); }, true, null],
  ["Add to chat waits for the panel while another file's selection is made",
    async (/** @type {any} */ s) => { const add = s.add(); s.other(0, 0, 12); await s.focus(add); }, false, /let tax = 7;/],
])) for (const reload of [false, true]) test(`${name}: the selection chip is ${kept ? "off" : "on"}${reload ? " after a reload too" : ""}`, async t => {
  const { panel, root, ask, submit, last } = await open(t);
  panel.attachments = [];
  panel.tools.shown = (/** @type {string} */ full) => path.basename(full);
  const editors = { active: activeFile(root), other: activeFile(root, "other.js", ["let tax = 7;"]) };
  const move = (/** @type {Function} */ select) => (/** @type {number} */ line, /** @type {number} */ from, /** @type {number} */ to) => {
    select(line, from, to);
    panel.postEditor();
  };
  editors.active(0, 0, 12);
  const post = panel.view.webview.postMessage;
  let ui = composer(panel);
  panel.postEditor();
  const started = last("editor");
  await ui.type("check this");
  /** @type {Function[]} */
  const focused = [];
  api.commands = { executeCommand: () => new Promise(resolve => focused.push(resolve)) };
  t.after(() => { delete api.commands; });
  const s = {
    get ui() { return ui; }, other: move(editors.other),
    add: () => panel.fromEditor("add"),
    focus: async (/** @type {Promise<void>} */ add) => { focused.shift()?.(); await add; },
  };
  await steps(s);
  const added = last("attachSelection");
  if (reload) {
    const stored = ui.saved();
    ui.dispose();
    panel.view.webview.postMessage = post;
    ui = composer(panel, stored);
    await panel.onMessage({ type: "ready" });
    await ui.flush();
  }
  const message = ui.click();
  await submit(message);
  assert.equal(ask.mock.callCount(), 1);
  const { context } = ask.mock.calls[0].arguments[2];
  assert.equal(message.selection, !kept);
  if (kept) assert.doesNotMatch(context, /let sum|let tax/, "the selection turned off stays out");
  else assert.match(context, /** @type {RegExp} */ (sent));
  assert.ok(started.place);
  assert.equal(added.place, started.place, "the Add names the selection it started on");
});

for (const lost of ["delivery", "acknowledgement"]) test(`a chat deleted elsewhere: the new chat's Send waits for the draft it takes over, with its first ${lost} late`, async t => {
  const { panel, peer, chat, ask, submit } = await open(t);
  panel.unreadChats = new Map();
  panel.awayDone = [];
  panel.attachments[0].name = "Pasted";
  const ui = composer(panel);
  panel.deliverDraftReply({ type: "editText", chatId: chat.id, text: "include earlier text" });
  await ui.flush();
  assert.equal(panel.draftReplies.size, 0);
  const post = panel.view.webview.postMessage;
  let dropped = 0;
  panel.view.webview.postMessage = (/** @type {any} */ m) => {
    if (lost === "delivery" && m.type === "moveDraft" && !dropped++) return false;
    return post(m);
  };
  // Deleted in another window: the draft and the paste move to a new chat, and the receipt still names the old one.
  assert.ok(peer.remove(chat.id));
  assert.equal(panel.syncChat(), "gone");
  const target = panel.chat.id;
  assert.notEqual(target, chat.id);
  panel.post();
  if (lost === "delivery") await ui.flush();
  const [move] = panel.draftReplies.values();
  assert.equal(move.type, "moveDraft");
  assert.equal(move.chatId, chat.id);
  assert.equal(move.target, target);
  // Typed and sent in the new chat, without passing the webview's messages on.
  ui.input.value += (ui.input.value ? " " : "") + "new text";
  ui.input.emit("input");
  await submit(ui.click());
  assert.equal(ask.mock.callCount(), 0, "nothing goes before the returned text is in the box");
  await ui.flush();
  assert.equal(panel.draftReplies.size, 0, "the receipt is settled by the old chat's name");
  await submit(ui.click());
  assert.equal(ask.mock.callCount(), 1);
  const [, text, extra] = ask.mock.calls[0].arguments;
  // Each once. After a late delivery the returned text follows what was typed, as when an Edit's text arrives late.
  assert.equal(text.split("include earlier text").length, 2, "the returned text goes once");
  assert.equal(text.split("new text").length, 2, "what was typed goes once");
  assert.match(extra.context, /current attachment/);
});

test("path-only file chip accepts edits and caret moves in the same file, while real file switches and selection edits still reject", async t => {
  const { panel, root, ask, request, last, submit } = await open(t);
  panel.tools.shown = (/** @type {string} */ full) => path.basename(full);
  const docA = { uri: { scheme: "file", fsPath: path.join(root, "calc.ts") }, version: 1, languageId: "typescript", getText: () => "let x = 1;" };
  const docB = { uri: { scheme: "file", fsPath: path.join(root, "other.ts") }, version: 1, languageId: "typescript", getText: () => "let y = 2;" };
  const caret = { isEmpty: true, start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  api.window.activeTextEditor = { document: docA, selection: caret };
  panel.postEditor();
  const ver = last("editor").version;

  // Content edit and caret move in the same file (file chip only, no selection): first Send succeeds.
  docA.version++;
  caret.start.line = 3;
  caret.end.line = 3;
  await submit({ ...request(), file: true, selection: false, editorVersion: ver });
  assert.equal(last("draftResult").accepted, true);
  assert.equal(ask.mock.callCount(), 1);
  assert.match(ask.mock.calls[0].arguments[2].context, /calc\.ts/);

  // Switching to a different active file before the webview sees the new editor event still rejects.
  api.window.activeTextEditor = { document: docB, selection: caret };
  await submit({ ...request(), file: true, selection: false, editorVersion: ver });
  assert.equal(last("draftResult").accepted, false);
  assert.equal(ask.mock.callCount(), 1);

  // Closing the active editor also rejects a stale file-chip send.
  const verB = last("editor").version;
  delete api.window.activeTextEditor;
  await submit({ ...request(), file: true, selection: false, editorVersion: verB });
  assert.equal(last("draftResult").accepted, false);
  assert.equal(ask.mock.callCount(), 1);
});

test("busy-run progress churn keeps a mid-turn steer valid, while genuine changes still reject", async t => {
  const { panel, chat, root, last, request, submit, settings } = await open(t);
  const steer = t.mock.fn();
  const activeRun = { id: chat.id, chat, approvals: [], engine: { steer, steers: [] }, tools: { attached: new Set() } };
  panel.runs.set(chat.id, activeRun);
  panel.post();

  // Simulate tool-call progress churn during an active run (as happens while prose fade-in defers state).
  const req = request();
  chat.messages.push({ role: "assistant", content: "Checking…", tool_calls: [{ id: "tc1", function: { name: "read_file", arguments: "{}" } }] });
  panel._itemsGen++;
  await submit(req);
  assert.equal(last("draftResult").accepted, true);
  assert.equal(steer.mock.callCount(), 1);

  // Genuine changes during the same active run must still rotate composerVersion and reject.
  for (const mutate of [
    () => { panel.attachments.push({ id: "term-err", kind: "paste", text: "error output", lines: 2 }); },
    () => { chat.folder = "sub"; },
    () => { Object.assign(settings, { readOnly: true }); },
    () => { panel.runs.delete(chat.id); },
  ]) {
    panel.post();
    const stale = request();
    mutate();
    await submit(stale);
    assert.equal(last("draftResult").accepted, false);
    assert.notEqual(last("state").composer, stale.composer);
  }
  assert.equal(steer.mock.callCount(), 1);
  // Restore activeRun and verify a simultaneous chat switch rejects without steering the wrong chat.
  panel.runs.set(chat.id, activeRun);
  panel.post();
  const beforeSwitch = request();
  const other = Object.assign(Engine.newChat(), { model: "model-a", title: "Other", titleSource: "user" });
  panel.chat = other;
  await submit(beforeSwitch);
  assert.equal(last("draftResult").accepted, false);
  assert.equal(steer.mock.callCount(), 1);
  assert.ok(root);
});
