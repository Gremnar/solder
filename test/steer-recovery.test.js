// @ts-check
"use strict";
// A message typed while a reply works that never goes with a step: back into its own chat's box, once, with what it
// had attached that can still be reviewed. Never sent again by itself. Real panel, Engine, RunRegistry, ChatStore and
// the composer webview in a VM; the model is scripted and nothing leaves the process.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));
const { Engine } = require("../src/engine.js");
const { ChatStore } = require("../src/store.js");
const { RunRegistry } = require("../src/runs.js");
const { GatewayError, Cancelled } = require("../src/gateway.js");
const { composer } = require("./composer.js");

/** @type {string[]} */
const notices = [];
const api = /** @type {any} */ ({
  window: { showInformationMessage: (/** @type {string} */ m) => { notices.push(m); }, showWarningMessage: async () => "Delete" },
  workspace: { textDocuments: [], isTrusted: true, getConfiguration: () => ({ inspect() {}, get: (/** @type {string} */ k, /** @type {any} */ fallback) =>
    k === "endpoint" ? "https://example.invalid/" : k === "readOnly" ? false : fallback }) },
});
const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
Module._load = load;

const STEER = "Use the second total instead";
const SELECTED = ["const a = 1;", "const total = a + 2;"];
const tick = () => new Promise(resolve => setImmediate(resolve));

/** @param {string} root */
function editor(root) {
  return { document: { uri: { scheme: "file", fsPath: path.join(root, "cart.js") }, languageId: "javascript", getText: () => SELECTED.join("\n") },
    selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 1, character: SELECTED[1].length } } };
}

/** @param {import("node:test").TestContext} t */
async function fixture(t) {
  notices.length = 0;
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "steer-"));
  t.after(() => { delete api.window.activeTextEditor; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const store = new ChatStore(path.join(root, "storage"));
  const make = (/** @type {string} */ title) => {
    const chat = Object.assign(Engine.newChat(), { model: "model-a", title, titleSource: "user" });
    chat.messages.push({ role: "user", content: "earlier", meta: { typed: "earlier" } }, { role: "assistant", content: "earlier answer" });
    return chat;
  };
  const a = make("Chat A"), b = make("Chat B");
  await store.save(a);
  await store.save(b);
  fs.writeFileSync(path.join(root, "cart.js"), SELECTED.join("\n") + "\n");
  fs.writeFileSync(path.join(root, "notes.txt"), "keep this\nand this\n");
  /** @type {{request: any, settle: (how: "answer" | "fail") => void}[]} */
  const replies = [];
  let called = Promise.withResolvers();
  const replyFor = (/** @type {any} */ _run, /** @type {any} */ request) => new Promise((resolve, reject) => {
    request.signal?.addEventListener("abort", () => reject(new Cancelled()), { once: true });
    replies.push({ request, settle: how => {
      if (how === "fail") return reject(new GatewayError("The gateway refused the request.", { status: 400 }));
      request.onText?.("Done.");
      resolve({ content: "Done.", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null });
    } });
    called.resolve();
  });
  const host = { async systemPrompt() { return "SYSTEM"; }, needsApproval: () => null,
    async runTool() { return { output: "ok", summary: "ok" }; }, save: (/** @type {any} */ chat) => store.save(chat) };
  const settings = { model: "model-a", compactAt: 100000, maxRounds: 30, allowDelegate: false };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    store, chat: a, runs: new RunRegistry(), drafts: new Map(), errors: new Map(), lastAnswers: new Map(), unreadChats: new Map(),
    awayDone: [], draftReceipts: new Map(), submitting: new Set(), draftReplies: new Map(), editing: new Set(), noteReceipts: new Map(),
    knowledge: { pending: new Map() }, preview: {}, setup: {}, settingsScreen: {}, models: [], _itemsCache: {}, _itemsGen: 0, noteView: 0,
    projects: { paths: () => [], has: () => true }, projectName: () => "Example", log: { event() {}, write() {} },
    tools: { root: () => root, roots: () => [root], attached: new Set(), shown: (/** @type {string} */ full) => path.relative(root, full),
      removeBackups() {}, removeScratch() {} },
    settings: () => settings, updateStatusBar() {}, items: () => ({ items: [] }), scopedChats: () => [], projectsState: () => null,
    elsewhere: () => null, pet: () => null, useChat() {}, folderMissing: () => false, scratchNoteFor: () => "",
    toolsFor: () => ({ attached: new Set() }), host: () => host, replyFor, testsOffered: () => null, commandsOffered: () => false,
    notifyAway() {}, postLive() {}, postEditor() {}, _resetPostedLive() {}, _clearLiveTimer() {},
    view: { visible: true, webview: { postMessage: () => true } },
  });
  // B has a draft of its own, text and an attachment, that nothing here may touch.
  const bAttachment = { id: "b-own", kind: "paste", name: "Pasted", text: "B's paste", lines: 1 };
  panel.drafts.set(b.id, [bAttachment]);
  let ui = composer(panel, { drafts: { [b.id]: "B's words" } });
  /** Every editText the host has posted for a chat, across webviews. @type {any[]} */
  const edits = [];
  const watch = () => {
    const post = panel.view.webview.postMessage;
    panel.view.webview.postMessage = (/** @type {any} */ m) => { if (m.type === "editText") edits.push(m); return post(m); };
  };
  watch();
  const s = {
    root, store, a, b, panel, replies, bAttachment, edits,
    get ui() { return ui; },
    /** A reply in A that is still being written. */
    async start() {
      called = Promise.withResolvers();
      const run = panel.beginRun(a);
      assert.ok(run);
      run.completion = panel.executeRun(run, () => run.engine.ask(a, "first task", {}));
      await called.promise;
      return run;
    },
    /** Typed and sent while it works, with the editor's selection and a file attached; then more typed in A's box. */
    async steer(/** @type {any} */ run) {
      api.window.activeTextEditor = editor(root);
      panel.attachments.push({ id: "notes", kind: "file", full: path.join(root, "notes.txt"), name: "notes.txt", lines: 2,
        text: "keep this\nand this\n" });
      panel.post();
      assert.equal(await panel.onMessage({ type: "send", text: STEER, selection: true }), true);
      assert.equal(run.engine.steers.length, 1);
      assert.deepEqual(panel.drafts.get(a.id) ?? [], [], "what went with the message left the box");
      await ui.type("newer words");
    },
    /** The webview goes away (the side bar closed): nothing reaches it from here on. */
    dispose() {
      ui.dispose();
      panel.view = undefined;
      panel.post = () => {};
    },
    /** A new webview, with what the last one saved, asking for its state. */
    async recreate() {
      const stored = ui.saved();
      ui.dispose();
      panel.view = { visible: true, webview: { postMessage: () => true } };
      ui = composer(panel, stored);
      watch();
      await panel.onMessage({ type: "ready" });
      await ui.flush();
    },
    async show(/** @type {any} */ chat) {
      panel.chat = chat;
      panel.post();
      await ui.flush();
    },
  };
  return s;
}

/** How the reply in A ends, with the steering not delivered. */
const endings = {
  /** Stopped (from whichever chat is open: the Stop names A). */
  async stop(/** @type {any} */ s, /** @type {any} */ run) {
    await s.panel.onMessage({ type: "stop", chatId: s.a.id });
    await run.completion;
  },
  /** The gateway refuses the request: the error stays up with its Resume. */
  async failure(/** @type {any} */ s, /** @type {any} */ run) {
    s.replies[0].settle("fail");
    await run.completion;
  },
  /** Taken back with its ✕ (the click names A), then the reply finishes. */
  async takeBack(/** @type {any} */ s, /** @type {any} */ run) {
    await s.panel.onMessage({ type: "unsteer", index: 0, chatId: s.a.id });
    assert.equal(run.engine.steers.length, 0);
    s.replies[0].settle("answer");
    await run.completion;
  },
  /** The reply ends without another step, so it would go as a message of its own: the run limit refuses it. */
  async admission(/** @type {any} */ s, /** @type {any} */ run, /** @type {import("node:test").TestContext} */ t) {
    t.mock.method(s.panel.runs, "canStart", () => false);
    s.replies[0].settle("answer");
    await run.completion;
    for (let i = 0; i < 4; i++) await tick();
    assert.ok(notices.some(m => /Tool-lane chats can run at once/.test(m)));
  },
  /** As above, admitted by the panel but refused by the engine (another window's batch marker appeared in between). */
  async refused(/** @type {any} */ s, /** @type {any} */ run) {
    const queue = s.panel.sendQueued;
    s.panel.sendQueued = function (/** @type {any} */ target, /** @type {any} */ queued) {
      target.batchOwner = { id: "f".repeat(32), guard: "lock" };
      return queue.call(this, target, queued);
    };
    s.replies[0].settle("answer");
    await run.completion;
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(s.panel.runs.size, 0);
  },
};

/** Where you are when it ends. */
const views = {
  async visible() {},
  async hidden(/** @type {any} */ s) { await s.show(s.b); },
  async disposed(/** @type {any} */ s) { s.dispose(); },
};

for (const [ending, end] of Object.entries(endings)) for (const [view, leave] of Object.entries(views)) {
  test(`steering not delivered (${ending}, A ${view}) comes back once into A's box, B untouched, nothing sent`, async t => {
    const s = await fixture(t);
    const run = await s.start();
    await s.steer(run);
    await leave(s);
    await end(s, run, t);
    await s.ui.flush();
    if (view === "disposed") {
      assert.equal(s.edits.length, 0, "nothing posted to a disposed webview");
      await s.recreate();
    }
    if (view === "hidden") assert.equal(s.ui.input.value, "B's words", "B's box is untouched");
    await s.show(s.a);
    assert.equal(s.ui.input.value, `${STEER}\n\nnewer words`, "before what was typed since, never over it");
    assert.equal(new Set(s.edits.filter(m => m.chatId === s.a.id).map(m => m.receipt)).size, 1, "one recovery");
    assert.ok(s.edits.every(m => m.chatId === s.a.id), "nothing for another chat");
    assert.equal(s.panel.draftReplies.size, 0, "the webview acknowledged it");
    // What it had attached: the selection as it was sent, to review, and the file.
    const back = s.panel.drafts.get(s.a.id) || [];
    assert.deepEqual(back.map((/** @type {any} */ x) => x.name), ["Selection · cart.js:1–2", "notes.txt"]);
    assert.equal(back[0].kind, "paste");
    assert.equal(back[0].text, `cart.js:1–2\n${SELECTED.join("\n")}`);
    assert.equal(back[1].full, path.join(s.root, "notes.txt"));
    assert.deepEqual(s.panel.drafts.get(s.b.id), [s.bAttachment]);
    // Nothing sent again by itself.
    assert.equal(s.replies.length, 1);
    assert.equal(s.panel.runs.size, 0);
    assert.ok(!JSON.stringify(s.a.messages).includes(STEER));
    assert.ok(!JSON.stringify(s.b.messages).includes(STEER));
    assert.deepEqual(notices.filter(m => /not kept|wasn't kept/i.test(m)), [], "nothing had to be dropped");
    // A webview made again (with or without the acknowledgement) restores nothing twice.
    await s.recreate();
    await s.recreate();
    assert.equal(s.ui.input.value, `${STEER}\n\nnewer words`);
    await s.show(s.b);
    assert.equal(s.ui.input.value, "B's words");
  });
}

test("the engine keeps each queued message's record with it, gives it back whole, and never sends it", async () => {
  const sent = /** @type {any[]} */ ([]);
  let e = /** @type {any} */ (null);
  const steps = [
    () => { e.steer("one", { context: "ctx-one", restore: [{ typed: "one", attachments: [{ id: "x", text: "record-only-1" }] }] });
      e.steer("two", { restore: [{ typed: "two", dropped: ["record-only-2"] }] });
      return { content: "", calls: [{ id: "1", name: "problems", arguments: "{}" }] }; },
    () => ({ content: "done" }),
  ];
  e = new Engine({ client: { async reply(/** @type {any} */ request) {
    sent.push(JSON.stringify(request.messages));
    return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 1 }, credits: null, ...steps.shift()?.() };
  } }, host: { async systemPrompt() { return "SYSTEM"; }, needsApproval: () => null, async runTool() { return { output: "ok", summary: "ok" }; }, async save() {} },
  settings: () => ({ model: "m", compactAt: 100000, maxRounds: 30 }), onEvent() {} });
  e.busy = true;
  e.steer("kept", { restore: [{ typed: "kept" }] });
  e.steer("plain");
  assert.deepEqual(e._queued().restore, [{ typed: "kept" }]);
  assert.deepEqual(e.takeBack(0), { text: "kept", context: "", chips: [], restore: [{ typed: "kept" }] });
  assert.equal(e.takeBack(5), null);
  assert.equal(e.unsteer(0), "plain");
  e.busy = false;
  await e.ask(Object.assign(Engine.newChat(), { title: "Named", titleSource: "user" }), "go");
  assert.equal(sent.length, 2);
  assert.match(sent[1], /one/);
  assert.match(sent[1], /ctx-one/);
  assert.doesNotMatch(sent.join(""), /record-only/);
});

test("an unacknowledged recovery replayed to a new webview twice still lands once", async t => {
  const s = await fixture(t);
  const run = await s.start();
  await s.steer(run);
  s.dispose();
  await endings.stop(s, run);
  const stored = s.ui.saved();
  s.panel.view = { visible: true, webview: { postMessage: () => true } };
  const ui = composer(s.panel, stored);
  const lost = [];
  // The first acknowledgement never reaches the host: the edit is posted again on the next ready.
  await s.panel.onMessage({ type: "ready" });
  lost.push(...ui.posted.splice(0));
  assert.ok(lost.some(m => m.type === "draftReceived"));
  assert.equal(s.panel.draftReplies.size, 1);
  await s.panel.onMessage({ type: "ready" });
  await ui.flush();
  assert.equal(s.panel.draftReplies.size, 0);
  assert.equal(ui.input.value, `${STEER}\n\nnewer words`);
});

test("a returned message the webview never takes holds Send in its chat and says why; Reload panel brings it in with the draft kept", async t => {
  const s = await fixture(t);
  const run = await s.start();
  await s.steer(run);
  s.dispose();
  await endings.stop(s, run);
  // A new webview takes the returned text, but its acknowledgements never reach the host.
  const stored = s.ui.saved();
  s.panel.view = { visible: true, webview: { postMessage: () => true } };
  const ui = composer(s.panel, stored);
  await s.panel.onMessage({ type: "ready" });
  assert.equal(s.panel.draftReplies.size, 1);
  assert.equal(ui.input.value, `${STEER}\n\nnewer words`);
  /** @type {{text: string, buttons: string[]}[]} */
  const warned = [];
  let answer = /** @type {string | undefined} */ (undefined);
  const warning = api.window.showWarningMessage;
  api.window.showWarningMessage = async (/** @type {string} */ text, /** @type {string[]} */ ...buttons) => { warned.push({ text, buttons }); return answer; };
  t.after(() => { api.window.showWarningMessage = warning; });
  // Typed without passing the old webview's messages on: none of its acknowledgements arrives.
  const send = async () => {
    ui.input.value += " and send";
    ui.input.emit("input");
    const message = ui.click();
    assert.equal(ui.input.value, "", "the box clears while the host decides");
    await s.panel.receiveMessage(s.panel.view, message);
    await tick();
    return message;
  };
  notices.length = 0;
  const before = s.panel.chat.messages.length;
  await send();
  assert.equal(s.panel.chat.messages.length, before, "nothing was sent");
  assert.match(ui.input.value, /Use the second total instead/, "the draft is back in the box");
  assert.deepEqual(notices, ["Solder is putting a message back in this chat's box. Check the box, then send again."]);
  assert.equal(warned.length, 0);
  // The replay went unanswered too: the webview missed it. Send still waits, and the way forward is offered.
  await send();
  assert.equal(s.panel.chat.messages.length, before);
  assert.match(ui.input.value, /Use the second total instead/);
  assert.equal(notices.length, 1);
  assert.deepEqual(warned, [{ text: "A message Solder put back in this chat's box hasn't arrived, so Send waits for it. "
    + "Reload the panel to bring it in. What's in the box stays.", buttons: ["Reload panel"] }]);
  // Reload panel loads the page again; the new page gets the text once, keeps what the old one saved, and Send works.
  answer = "Reload panel";
  let loads = 0;
  s.panel._media = /** @type {any} */ ({ fsPath: "media" });
  s.panel.html = () => `<page ${++loads}>`;
  const old = s.panel.view;
  await send();
  await tick();
  assert.equal(old.webview.html, "<page 1>");
  const kept = ui.saved();
  ui.dispose();
  s.panel.view = { visible: true, webview: { postMessage: () => true } };
  const fresh = composer(s.panel, kept);
  await s.panel.onMessage({ type: "ready" });
  await fresh.flush();
  assert.equal(s.panel.draftReplies.size, 0);
  assert.equal(fresh.input.value.split(STEER).length, 2, "the returned text is there once");
  assert.match(fresh.input.value, /and send and send and send$/);
  assert.equal(s.panel.checkComposer({ type: "send", chatId: s.a.id, composer: s.panel.composerVersion(s.panel.settings()) }), true);
});

test("deleting a chat drops its held automatic summary, and leaves another chat's", async t => {
  const s = await fixture(t);
  const hold = { attempt: "0:2:2:model-a", model: "model-a", tokens: 120_000 };
  s.panel.compactHolds = new Map([[s.a.id, hold], [s.b.id, { ...hold }]]);
  await s.panel.onMessage({ type: "delete" });
  assert.equal(s.store.text(s.a.id), null);
  assert.deepEqual([...s.panel.compactHolds.keys()], [s.b.id]);
});

test("a chat deleted before its webview comes back keeps nothing, and nothing goes to the next chat", async t => {
  const s = await fixture(t);
  const run = await s.start();
  await s.steer(run);
  s.dispose();
  await endings.stop(s, run);
  assert.equal(s.panel.draftReplies.size, 1);
  assert.equal(s.panel.drafts.get(s.a.id)?.length, 2);
  await s.panel.onMessage({ type: "delete" });
  assert.equal(s.store.text(s.a.id), null);
  assert.equal(s.panel.chat.id, s.b.id);
  assert.equal(s.panel.draftReplies.size, 0);
  assert.equal(s.panel.drafts.get(s.a.id), undefined);
  await s.recreate();
  assert.equal(s.edits.length, 0);
  assert.equal(s.ui.input.value, "B's words");
  assert.deepEqual(s.panel.drafts.get(s.b.id), [s.bAttachment]);
  assert.ok(!JSON.stringify(s.ui.saved()).includes(STEER));
});

test("what can't come back is named: a file gone since, and the open-file chip", async t => {
  const s = await fixture(t);
  const run = await s.start();
  api.window.activeTextEditor = editor(s.root);
  const gone = path.join(s.root, "gone.log");
  fs.writeFileSync(gone, "x\n");
  s.panel.attachments.push({ id: "gone", kind: "path", full: gone, name: "gone.log", lines: 1 });
  assert.equal(await s.panel.onMessage({ type: "send", text: STEER, file: true }), true);
  fs.rmSync(gone);
  await endings.stop(s, run);
  await s.ui.flush();
  assert.equal(s.ui.input.value, STEER);
  assert.deepEqual(s.panel.drafts.get(s.a.id) ?? [], []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /gone\.log/);
  assert.match(notices[0], /cart\.js/);
  assert.equal(s.replies.length, 1);
});

test("an attachment added again since isn't doubled, and a full box keeps the newer ones", async t => {
  const s = await fixture(t);
  const run = await s.start();
  await s.steer(run);
  const again = { id: "again", kind: "file", full: path.join(s.root, "notes.txt"), name: "notes.txt", lines: 2, text: "keep this\nand this\n" };
  s.panel.attachments.push(again);
  for (let i = 0; i < 9; i++) s.panel.attachments.push({ id: "p" + i, kind: "paste", name: "Pasted", text: "p" + i, lines: 1 });
  await endings.stop(s, run);
  const box = s.panel.drafts.get(s.a.id);
  assert.equal(box.length, 10);
  assert.equal(box.filter((/** @type {any} */ x) => x.name === "notes.txt").length, 1);
  assert.equal(box[0], again, "the newer copy stays");
  assert.ok(!box.some((/** @type {any} */ x) => x.name.startsWith("Selection")), "no room left for the selection");
  assert.equal(notices.length, 1);
  assert.match(notices[0], /cart\.js:1–2/);
  assert.equal(s.ui.input.value, `${STEER}\n\nnewer words`);
});

test("F3: a chat deleted after its reply ends, before the queued message goes, sends nothing and starts no run", async t => {
  const s = await fixture(t);
  const run = await s.start();
  await s.steer(run);
  s.replies[0].settle("answer");
  await run.completion;
  // The reply has ended and its queued message waits for the next turn of the event loop: the chat is deleted now.
  assert.equal(s.panel.runs.size, 0);
  await s.panel.onMessage({ type: "delete" });
  assert.ok(s.store.removed.has(s.a.id));
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(s.replies.length, 1, "no request for the deleted chat");
  assert.equal(s.panel.runs.size, 0, "no run for the deleted chat");
  assert.equal(s.store.text(s.a.id), null, "nothing written back");
  assert.equal(s.panel.drafts.get(s.a.id), undefined);
  assert.equal(s.panel.draftReplies.size, 0);
  assert.ok(s.edits.every(m => m.chatId !== s.a.id || m.text !== STEER), "nothing put back into a deleted chat's box");
});

test("F3: sendQueued doesn't try to start a run for a deleted chat", async t => {
  const s = await fixture(t);
  assert.equal(s.store.remove(s.a.id), true);
  const begin = t.mock.method(s.panel, "beginRun");
  await s.panel.sendQueued(s.a, { text: STEER, restore: [{ typed: STEER }] });
  assert.equal(begin.mock.callCount(), 0);
  assert.equal(s.replies.length, 0);
  assert.deepEqual(s.panel.drafts.get(s.a.id) ?? [], []);
  assert.equal(s.panel.draftReplies.size, 0);
});

test("F3: no run starts for a deleted chat, whichever way it's asked for", async t => {
  const s = await fixture(t);
  assert.equal(s.store.remove(s.a.id), true);
  assert.equal(s.panel.beginRun(s.a), null);
  assert.equal(s.panel.beginRun(s.a, { interactive: false }), null);
  assert.equal(s.panel.runs.size, 0);
  assert.equal(notices.filter(m => /was deleted, so it can't run/.test(m)).length, 1, "only the asking one says why");
  // A caller that reaches beginRun without the panel's message check for a chat deleted elsewhere, as /compact does
  // when called directly. A request that slipped through is answered, so nothing waits, and counted.
  s.panel.chat = s.a;
  const compact = s.panel.command("compact", "", {});
  for (let i = 0; i < 6; i++) await tick();
  const asked = s.replies.length;
  for (const reply of s.replies) reply.settle("answer");
  await compact;
  assert.equal(asked, 0, "no request for the deleted chat");
  assert.equal(s.panel.runs.size, 0);
});

test("F3: a deleted chat's steering isn't put back, even when recovered after the delete", async t => {
  const s = await fixture(t);
  assert.equal(s.store.remove(s.a.id), true);
  const attachment = { id: "late", kind: "file", full: path.join(s.root, "notes.txt"), name: "notes.txt", lines: 2, text: "keep this\nand this\n" };
  s.panel.recoverSteering(s.a, { text: STEER, restore: [{ typed: STEER, attachments: [attachment] }] });
  await s.ui.flush();
  assert.deepEqual(s.panel.drafts.get(s.a.id) ?? [], [], "nothing attached to a deleted chat");
  assert.equal(s.panel.draftReplies.size, 0);
  assert.equal(s.edits.filter(m => m.chatId === s.a.id).length, 0);
  await s.show(s.b);
  assert.equal(s.ui.input.value, "B's words");
  assert.deepEqual(s.panel.drafts.get(s.b.id), [s.bAttachment]);
});

test("F3: a chat deleted in another window while \"Summarise, then switch\" is asked gets no summary request", async t => {
  const s = await fixture(t);
  for (let i = 0; i < 6; i++) s.a.messages.push({ role: "user", content: "more " + i, meta: { typed: "more " + i } }, { role: "assistant", content: "answer " + i });
  await s.store.save(s.a);
  s.panel.engine = { switchAdvice: async () => ({ kind: "cold-assist", tokens: 50_000 }) };
  const ask = api.window.showWarningMessage;
  t.after(() => { api.window.showWarningMessage = ask; });
  // The other window deletes the chat's file while the question is open, then the summary is picked here.
  api.window.showWarningMessage = async () => { fs.rmSync(s.store.file(s.a.id)); return "Summarise, then switch"; };
  const switched = s.panel.confirmSwitch(s.a, "model-b");
  for (let i = 0; i < 6; i++) await tick();
  const asked = s.replies.length;
  for (const reply of s.replies) reply.settle("answer");
  assert.equal(await switched, false);
  assert.equal(asked, 0, "no summary request for the deleted chat");
  assert.equal(s.panel.runs.size, 0);
  assert.equal(s.store.text(s.a.id), null, "nothing written back");
});

test("queued follow-up preserves working folder header, path attachment metadata/read grant, and memory eligibility", async t => {
  const s = await fixture(t);
  const outsideDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "steer-out-"));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 4 }));
  const outsideFile = path.join(outsideDir, "spec.txt");
  fs.writeFileSync(outsideFile, "outside spec contents\n");

  // Track toolsFor extraAttached and memory.start calls across queued turns.
  const grantedByChat = /** @type {Map<string, Set<string>>} */ (new Map());
  s.panel.toolsFor = (/** @type {any} */ chat, /** @type {Iterable<string>} */ extra = []) => {
    const attached = s.panel.attachedPaths(chat);
    for (const full of extra) if (full) attached.add(String(full).toLowerCase());
    grantedByChat.set(chat.id, attached);
    return { attached };
  };
  const memoryStarts = /** @type {{chatId: string, text: string}[]} */ ([]);
  let memoryOn = true;
  s.panel.knowledge.memory = {
    cancel() {},
    start(/** @type {any} */ run, /** @type {string} */ text) {
      if (!memoryOn) return undefined;
      memoryStarts.push({ chatId: run.id, text });
      return { started: true };
    },
  };

  const waitFor = async (/** @type {() => boolean} */ cond, ms = 1000) => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    return cond();
  };

  // 1. Plain-text queued follow-up after a mid-run folder switch gets CONTEXT.workingIn AND starts memory.
  const run1 = await s.start();
  s.a.folder = "sub/service";
  assert.equal(await s.panel.onMessage({ type: "send", text: "Follow up in subfolder" }), true);
  s.replies[0].settle("answer");
  await run1.completion;
  assert.ok(await waitFor(() => s.replies.length === 2), "queued follow-up started Run 2");
  const lastUser1 = s.a.messages.findLast((/** @type {any} */ m) => m.role === "user");
  assert.match(lastUser1.content, /sub\/service/, "queued turn includes CONTEXT.workingIn for current folder");
  assert.deepEqual(memoryStarts, [{ chatId: s.a.id, text: "Follow up in subfolder" }]);
  s.replies[1].settle("answer");
  assert.ok(await waitFor(() => s.panel.runs.size === 0));

  // 2. With Memory off, plain-text queued follow-up starts no memory.
  memoryOn = false;
  const run2 = await s.start();
  assert.equal(await s.panel.onMessage({ type: "send", text: "Follow up with memory off" }), true);
  s.replies[2].settle("answer");
  await run2.completion;
  assert.ok(await waitFor(() => s.replies.length === 4));
  assert.equal(memoryStarts.length, 1, "memory off skips memory recall");
  s.replies[3].settle("answer");
  assert.ok(await waitFor(() => s.panel.runs.size === 0));

  // 3. Queued follow-up with an outside-workspace path attachment preserves meta.attachments + read grant without memory or cross-chat leak.
  memoryOn = true;
  const run3 = await s.start();
  s.panel.attachments.push({ id: "p1", kind: "path", full: outsideFile, name: "spec.txt", lines: 200 });
  assert.equal(await s.panel.onMessage({ type: "send", text: "Inspect spec" }), true);
  s.replies[4].settle("answer");
  await run3.completion;
  assert.ok(await waitFor(() => s.replies.length === 6));
  const lastUser3 = s.a.messages.findLast((/** @type {any} */ m) => m.role === "user");
  assert.equal(lastUser3.meta.attachments?.length, 1, "meta.attachments recorded on queued turn");
  assert.equal(lastUser3.meta.attachments[0].full, outsideFile);
  assert.ok(grantedByChat.get(s.a.id)?.has(outsideFile.toLowerCase()), "read grant preserved on Run 2");
  assert.ok(!s.panel.attachedPaths(s.b).has(outsideFile.toLowerCase()), "read grant never leaks to sibling chat");
  assert.equal(memoryStarts.length, 1, "attached queued follow-up skips automatic memory like normal Send");
  s.replies[5].settle("answer");
  assert.ok(await waitFor(() => s.panel.runs.size === 0));

  // 4. Recheck controls: if attached path disappears or project shifts before sendQueued, recover to box without granting or sending;
  //    and a mismatched chatId never crosses chats.
  const run4 = await s.start();
  s.panel.attachments.push({ id: "p2", kind: "path", full: outsideFile, name: "spec.txt", lines: 200 });
  assert.equal(await s.panel.onMessage({ type: "send", text: "Use deleted spec" }), true);
  fs.rmSync(outsideFile);
  s.replies[6].settle("answer");
  await run4.completion;
  assert.ok(await waitFor(() => notices.some(m => /no longer there/.test(m))), "user is told the missing file was not kept");
  assert.equal(s.replies.length, 7, "missing path attachment is not auto-sent");

  await s.panel.sendQueued(s.b, { text: "Cross chat", restore: [{ typed: "Cross chat", chatId: s.a.id, kept: [{ id: "x", kind: "path", full: path.join(s.root, "notes.txt"), name: "notes.txt" }] }] });
  assert.equal(s.replies.length, 7, "mismatched chatId never sends or grants in another chat");
});

test("a queued selection returns to its own draft if the recipient changed before delivery", async t => {
  const s = await fixture(t);
  const run = await s.start();
  api.window.activeTextEditor = editor(s.root);
  assert.equal(await s.panel.onMessage({ type: "send", text: STEER, selection: true }), true);
  s.a.model = "model-b";
  s.replies[0].settle("answer");
  await run.completion;
  await tick();
  await s.ui.flush();
  assert.equal(s.panel.runs.size, 0);
  assert.equal(s.replies.length, 1);
  assert.equal(s.edits.at(-1)?.text, STEER);
  assert.ok(s.panel.attachments.some(a => a.text.includes(SELECTED[0])));
});

test("cache diagnostics distinguish memory tool changes without copying private fields", async t => {
  const s = await fixture(t);
  const run = await s.start();
  const lines = /** @type {string[]} */ ([]);
  s.panel.log.write = (/** @type {string} */ line) => lines.push(line);
  s.panel.onEvent({ type: "cache-drop-explained", reason: "memory-tools", prevMemoryTools: "private-marker",
    memoryTools: "", prompt: 25000, cached: 0, prevPrompt: 24000, prevCached: 23000, idleMs: 1000 }, run);
  s.panel.statusBar = { show() {} };
  Object.assign(s.a.usage, { prompt: 25000, memoryToolCacheDrops: 1 });
  SolderPanel.prototype.updateStatusBar.call(s.panel);
  s.replies[0].settle("answer");
  await run.completion;
  assert.match(lines.join(" "), /cache drop after memory tool change/i);
  assert.match(s.panel.statusBar.tooltip, /1 cache drop after memory tool change/i);
  assert.doesNotMatch(lines.join(" ") + s.panel.statusBar.tooltip, /private-marker/);
});
