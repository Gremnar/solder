// @ts-check
"use strict";
// A chat whose file is damaged inside its messages is still listed (its head and end read fine) but can't be opened:
// it doesn't keep Solder from opening the next chat at startup, and it can be deleted from the list.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));

const dialogs = {
  /** @type {{text: string, answer: (pick?: string) => void}[]} */ asked: [],
  /** @type {string[]} */ told: [],
};
const api = /** @type {any} */ ({
  Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) }, FileType: { File: 1, Directory: 2 }, env: {},
  window: {
    showWarningMessage: (/** @type {string} */ text, /** @type {any} */ options) => options?.modal
      ? new Promise((answer) => dialogs.asked.push({ text, answer }))
      : (dialogs.told.push(text), Promise.resolve(undefined)),
    showInformationMessage: (/** @type {string} */ text) => { dialogs.told.push(text); return Promise.resolve(undefined); },
  },
  workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [], getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d }) },
});
const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
const { ChatStore } = require("../src/store.js");
const { Engine } = require("../src/engine.js");
Module._load = load;

/** @param {string} id @param {number} updated */
const make = (id, updated) => ({ id, title: "chat " + id, created: updated, updated, compaction: null, usage: { tokens: 0 },
  messages: [{ role: "user", content: "first" }, { role: "assistant", content: "reply" }] });

/** A folder with a readable chat (good1) and a newer one damaged inside its messages (bad1), seen by a fresh store. */
async function folder() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-unreadable-"));
  const writer = new ChatStore(top);
  await writer.save(make("good1", 1000));
  await writer.save(make("bad1", 2000));
  const file = writer.file("bad1");
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.includes('"role":"assistant"'));
  fs.writeFileSync(file, text.replace('"role":"assistant"', '"role":"assistant",,'));
  const store = new ChatStore(top);
  return { store, file };
}

/** A panel with what opening and deleting need. @param {ChatStore} store */
function panelOver(store) {
  const cleaned = /** @type {string[]} */ ([]);
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    store, chat: Engine.newChat(), runs: new Map(), unreadChats: new Set(), errors: new Map(), lastAnswers: new Map(),
    isChatBusy: () => false, syncChat: () => "same", post() {}, useChat() {}, _resetPostedLive() {}, _removeAwayDone() {},
    forgetGrants() {}, forgetDraft() {},
    tools: { removeBackups: (/** @type {string} */ id) => cleaned.push("backups " + id), removeScratch: (/** @type {string} */ id) => cleaned.push("scratch " + id) },
  });
  return { panel, cleaned };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the damaged chat is listed first but doesn't open; startup opens the next readable chat instead", async () => {
  const { store } = await folder();
  const listed = store.list();
  assert.deepEqual(listed.map((c) => c.id), ["bad1", "good1"], "listed, newest first");
  assert.equal(store.load("bad1"), null, "but it can't be opened");
  assert.equal(store.unreadable("bad1"), true);
  assert.equal(store.unreadable("good1"), false);
  assert.equal(store.unreadable("nothere"), false, "a chat with no file isn't damaged, just gone");
  const { panel } = panelOver(store);
  assert.equal(panel.firstReadableChat()?.id, "good1");
  assert.equal(panel.firstReadableChat("good1"), null, "none left to open");
});

test("an archived chat isn't opened at startup, readable or not", async () => {
  const { store } = await folder();
  const good = store.load("good1");
  good.archived = true;
  await store.save(good);
  assert.equal(panelOver(store).panel.firstReadableChat(), null);
});

test("deleting the damaged chat from the list: asked first, then its file and what was kept for it go", async () => {
  dialogs.asked.length = 0;
  dialogs.told.length = 0;
  const { store, file } = await folder();
  const { panel, cleaned } = panelOver(store);
  let done = panel.chatAction("delete", "bad1");
  await settle();
  assert.equal(dialogs.asked.length, 1);
  assert.match(dialogs.asked[0].text, /can't read the chat "chat bad1"/);
  dialogs.asked[0].answer(undefined);
  await done;
  assert.ok(fs.existsSync(file), "a no leaves it");
  done = panel.chatAction("delete", "bad1");
  await settle();
  dialogs.asked[1].answer("Delete");
  await done;
  assert.ok(!fs.existsSync(file), "deleted");
  assert.deepEqual(store.list().map((c) => c.id), ["good1"]);
  assert.deepEqual(cleaned, ["backups bad1", "scratch bad1"]);
  assert.ok(fs.existsSync(store.file("good1")), "the readable chat is untouched");
});

test("a damaged chat another window writes properly while the question is open isn't deleted", async () => {
  dialogs.asked.length = 0;
  dialogs.told.length = 0;
  const { store, file } = await folder();
  const { panel, cleaned } = panelOver(store);
  const done = panel.chatAction("delete", "bad1");
  await settle();
  fs.writeFileSync(file, JSON.stringify(make("bad1", 3000)));
  dialogs.asked[0].answer("Delete");
  await done;
  assert.ok(fs.existsSync(file), "readable again: kept");
  assert.deepEqual(cleaned, []);
  assert.ok(dialogs.told.some((t) => /can be read again/.test(t)), JSON.stringify(dialogs.told));
});

test("a damaged chat whose file can't be read or locked when deleting isn't deleted, and says so", async (t) => {
  for (const fault of ["read", "lock"]) {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { store, file } = await folder();
    const { panel, cleaned } = panelOver(store);
    const done = panel.chatAction("delete", "bad1");
    await settle();
    // Busy once the question is answered (a virus scanner or backup holding it, say).
    const read = fs.readFileSync, open = fs.openSync;
    const busy = () => { throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); };
    const readMock = t.mock.method(fs, "readFileSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) =>
      fault === "read" && p === file ? busy() : read(p, ...rest));
    const openMock = t.mock.method(fs, "openSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) =>
      fault === "lock" && p === file + ".lock" ? busy() : open(p, ...rest));
    dialogs.asked[0].answer("Delete");
    await done;
    readMock.mock.restore();
    openMock.mock.restore();
    assert.ok(fs.existsSync(file), fault);
    assert.ok(!fs.existsSync(file + ".lock"), fault);
    assert.deepEqual(cleaned, [], fault);
    assert.deepEqual(store.list().map((c) => c.id), ["bad1", "good1"], fault);
    assert.ok(dialogs.told.some((m) => /couldn't delete the chat "chat bad1" \(EBUSY\)/.test(m)), JSON.stringify(dialogs.told));
  }
});

test("a chat whose file can't be read when deleting isn't deleted, and says so", async (t) => {
  dialogs.asked.length = 0;
  dialogs.told.length = 0;
  const { store } = await folder();
  const { panel, cleaned } = panelOver(store);
  const chat = store.load("good1");
  const file = store.file("good1");
  const asking = panel.askDelete(chat);
  await settle();
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
    if (p === file) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return read(p, ...rest);
  });
  dialogs.asked[0].answer("Delete");
  assert.equal(await asking, false);
  mock.mock.restore();
  assert.ok(fs.existsSync(file));
  assert.deepEqual(cleaned, []);
  assert.ok(dialogs.told.some((m) => /couldn't delete the chat "chat good1" \(EACCES\)/.test(m)), JSON.stringify(dialogs.told));
});

test("clicking the damaged chat says why it won't open and how to remove it", async () => {
  dialogs.asked.length = 0;
  dialogs.told.length = 0;
  const { store } = await folder();
  const { panel } = panelOver(store);
  const before = panel.chat;
  await panel.handleMessage({ type: "open", id: "bad1" });
  assert.equal(panel.chat, before);
  assert.ok(dialogs.told.some((t) => /can't read this chat/.test(t) && /delete it from the chats list/i.test(t)), JSON.stringify(dialogs.told));
});

test("store: removing only while unreadable leaves a chat that reads again", async () => {
  const { store, file } = await folder();
  fs.writeFileSync(file, JSON.stringify(make("bad1", 3000)));
  assert.equal(store.remove("bad1", { unreadable: true }), "changed");
  assert.ok(fs.existsSync(file));
  fs.writeFileSync(file, "{ damaged");
  assert.equal(store.remove("bad1", { unreadable: true }), true);
  assert.ok(!fs.existsSync(file));
});
