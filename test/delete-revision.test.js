// @ts-check
"use strict";
// Deleting a chat is bound to what was shown when you said yes: turns another window added while the question was
// open are never deleted unseen.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));

/** What the dialogs do: a warning resolves when the test says so; information messages are recorded. */
const dialogs = {
  /** @type {{text: string, answer: (pick?: string) => void}[]} */ asked: [],
  /** @type {string[]} */ told: [],
};
const api = /** @type {any} */ ({
  Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) }, FileType: { File: 1, Directory: 2 }, env: {},
  window: {
    showWarningMessage: (/** @type {string} */ text) => new Promise((answer) => dialogs.asked.push({ text, answer })),
    showInformationMessage: (/** @type {string} */ text) => { dialogs.told.push(text); return Promise.resolve(undefined); },
  },
  workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [], getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d }) },
});
const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
const { ChatStore, beginBatch, endBatch, bodyOf } = require("../src/store.js");
Module._load = load;

const make = () => ({ id: "a1", title: "test", created: 1, updated: 1, compaction: null, usage: { tokens: 0 },
  messages: [{ role: "user", content: "first" }, { role: "assistant", content: "reply" }] });

/** Two windows' stores over one folder, with the chat saved by the first and open in both. */
async function twoWindows() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-delete-"));
  const a = new ChatStore(top), b = new ChatStore(top);
  await a.save(make());
  return { a, b, mine: a.load("a1"), theirs: b.load("a1") };
}

// ------------------------------------------------------------------------------------------------- the store --

test("store: a chat unchanged since it was shown is deleted", async () => {
  const { a, mine } = await twoWindows();
  assert.equal(a.remove("a1", { revision: a.revision(mine) }), true);
  assert.ok(!fs.existsSync(a.file("a1")));
});

test("store: turns added elsewhere after it was shown: not deleted, and the next look shows them", async () => {
  const { a, b, mine, theirs } = await twoWindows();
  const shown = a.revision(mine);
  theirs.messages.push({ role: "user", content: "later" });
  await b.save(theirs);
  assert.equal(a.remove("a1", { revision: shown }), "changed");
  assert.equal(JSON.parse(fs.readFileSync(a.file("a1"), "utf8")).messages.at(-1).content, "later", "the new turn is on disk");
  assert.ok(!fs.existsSync(a.file("a1") + ".lock"), "the lock is released");
  assert.ok(!a.removed.has("a1"));
  const again = a.revision(mine);
  assert.equal(mine.messages.at(-1).content, "later", "brought up to date");
  assert.equal(a.remove("a1", { revision: again }), true);
});

test("store: a new title alone (an automatic one arriving) doesn't stop the delete", async () => {
  const { a, b, mine, theirs } = await twoWindows();
  const shown = a.revision(mine);
  theirs.title = "A better title";
  theirs.titleSource = "auto";
  await b.save(theirs);
  assert.equal(a.remove("a1", { revision: shown }), true);
});

test("store: a chat whose last batch was interrupted is deleted without asking again (its recovered results match)", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-delete-"));
  const chat = { ...make(), messages: [{ role: "user", content: "go" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] }],
    batchOwner: { pid: process.pid, id: "0".repeat(32), guard: "lock" } };
  fs.mkdirSync(path.join(top, "chats"), { recursive: true });
  fs.writeFileSync(path.join(top, "chats", "a1.json"), JSON.stringify(chat));
  const a = new ChatStore(top);
  const shown = a.load("a1");
  assert.equal(shown.messages.length, 3, "the interrupted call is shown with a recovered result");
  assert.equal(a.remove("a1", { revision: a.revision(shown) }), true);
});

test("store: a chat another window is working on is still refused", async () => {
  const { a, b, mine, theirs } = await twoWindows();
  const shown = a.revision(mine);
  beginBatch(theirs);
  try {
    await b.save(theirs);
    assert.equal(a.remove("a1", { revision: shown }), false);
    assert.ok(fs.existsSync(a.file("a1")));
  } finally { endBatch(theirs); }
});

test("store: a delete without a revision is as before", async () => {
  const { a, b, theirs } = await twoWindows();
  theirs.messages.push({ role: "user", content: "later" });
  await b.save(theirs);
  assert.equal(a.remove("a1"), true);
  assert.equal(typeof bodyOf, "function");
});

// ------------------------------------------------------------------------------------------------- the panel --

/** A panel with just what deleting needs, over window A's store. @param {ChatStore} store @param {any} chat */
function panelOver(store, chat) {
  const cleaned = /** @type {string[]} */ ([]);
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    store, chat, runs: new Map(), unreadChats: new Set(), errors: new Map(), lastAnswers: new Map(),
    isChatBusy: () => false, syncChat: () => store.refresh(chat), chatById: (/** @type {string} */ id) => id === chat.id ? chat : store.load(id),
    post() {}, useChat() {}, _resetPostedLive() {}, _removeAwayDone() {}, forgetGrants() {}, forgetDraft() {},
    tools: { removeBackups: (/** @type {string} */ id) => cleaned.push("backups " + id), removeScratch: (/** @type {string} */ id) => cleaned.push("scratch " + id) },
  });
  return { panel, cleaned };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

for (const route of ["the chat's menu", "the chats list"]) {
  /** @param {any} panel */
  const start = (panel) => route === "the chat's menu" ? panel.handleMessage({ type: "delete" }) : panel.chatAction("delete", "a1");

  test(`panel (${route}): a turn added elsewhere while the question is open: asked again with the chat as it is now`, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, b, mine, theirs } = await twoWindows();
    const { panel, cleaned } = panelOver(a, mine);
    const done = start(panel);
    await settle();
    assert.equal(dialogs.asked.length, 1);
    theirs.messages.push({ role: "user", content: "later" });
    await b.save(theirs);
    dialogs.asked[0].answer("Delete");
    await settle();
    assert.ok(fs.existsSync(a.file("a1")), "not deleted unseen");
    assert.deepEqual(cleaned, [], "nothing cleaned up on refusal");
    assert.equal(dialogs.asked.length, 2, "asked again");
    assert.match(dialogs.asked[1].text, /changed in another window/);
    assert.equal(mine.messages.at(-1).content, "later", "the panel's chat shows the new turn");
    dialogs.asked[1].answer("Delete");
    await done;
    assert.ok(!fs.existsSync(a.file("a1")), "deleted once confirmed again");
    assert.deepEqual(cleaned, ["backups a1", "scratch a1"]);
  });

  test(`panel (${route}): an unchanged chat is deleted after one question; a no leaves it`, async () => {
    dialogs.asked.length = 0;
    const { a, mine } = await twoWindows();
    const { panel } = panelOver(a, mine);
    let done = start(panel);
    await settle();
    dialogs.asked[0].answer(undefined);
    await done;
    assert.ok(fs.existsSync(a.file("a1")));
    done = start(panel);
    await settle();
    dialogs.asked[1].answer("Delete");
    await done;
    assert.equal(dialogs.asked.length, 2);
    assert.ok(!fs.existsSync(a.file("a1")));
  });

  test(`panel (${route}): a new title alone while the question is open doesn't ask again`, async () => {
    dialogs.asked.length = 0;
    const { a, b, mine, theirs } = await twoWindows();
    const { panel } = panelOver(a, mine);
    const done = start(panel);
    await settle();
    theirs.title = "Automatic title";
    theirs.titleSource = "auto";
    await b.save(theirs);
    dialogs.asked[0].answer("Delete");
    await done;
    assert.equal(dialogs.asked.length, 1);
    assert.ok(!fs.existsSync(a.file("a1")));
  });

  test(`panel (${route}): a batch started elsewhere while the question is open is refused, as before`, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, b, mine, theirs } = await twoWindows();
    const { panel, cleaned } = panelOver(a, mine);
    const done = start(panel);
    await settle();
    beginBatch(theirs);
    try {
      await b.save(theirs);
      dialogs.asked[0].answer("Delete");
      await done;
    } finally { endBatch(theirs); }
    assert.ok(fs.existsSync(a.file("a1")));
    assert.deepEqual(cleaned, []);
    assert.ok(dialogs.told.some((t) => /Another window is using this chat/.test(t)));
  });
}
