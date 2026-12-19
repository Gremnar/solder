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

test("store: a chat whose last save here didn't land is deleted at once; a change elsewhere on top is still refused", async () => {
  const { a, b, mine, theirs } = await twoWindows();
  // A turn added here whose save didn't land (the lock given up on, a full disk): this window's copy is ahead of its file.
  mine.messages.push({ role: "user", content: "unsaved" });
  assert.equal(a.remove("a1", { revision: a.revision(mine), seen: a.seen("a1") }), true);
  assert.ok(!fs.existsSync(a.file("a1")));
  // Again, with another window adding a turn after the question: asked again.
  const other = await twoWindows();
  other.mine.messages.push({ role: "user", content: "unsaved" });
  const shown = other.a.revision(other.mine), seen = other.a.seen("a1");
  other.theirs.messages.push({ role: "user", content: "later" });
  await other.b.save(other.theirs);
  assert.equal(other.a.remove("a1", { revision: shown, seen }), "changed");
  assert.ok(fs.existsSync(other.a.file("a1")));
  assert.equal(typeof b.seen, "function");
  assert.equal(theirs.messages.length, 2);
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

  test(`panel (${route}): a chat whose last save here didn't land is deleted after one question, with nothing said about another window`, { timeout: 5000 }, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, mine } = await twoWindows();
    const { panel, cleaned } = panelOver(a, mine);
    mine.messages.push({ role: "user", content: "unsaved" });
    const done = start(panel);
    await settle();
    dialogs.asked[0].answer("Delete");
    await done;
    assert.equal(dialogs.asked.length, 1);
    assert.ok(!fs.existsSync(a.file("a1")));
    assert.deepEqual(cleaned, ["backups a1", "scratch a1"]);
    assert.ok(!dialogs.told.some((t) => /another window/i.test(t)), JSON.stringify(dialogs.told));
  });

  test(`panel (${route}): a chat whose last save here didn't land, changed elsewhere while the question is open: asked again`, { timeout: 5000 }, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, b, mine, theirs } = await twoWindows();
    const { panel, cleaned } = panelOver(a, mine);
    mine.messages.push({ role: "user", content: "unsaved" });
    const done = start(panel);
    await settle();
    theirs.messages.push({ role: "user", content: "later" });
    await b.save(theirs);
    dialogs.asked[0].answer("Delete");
    await settle();
    assert.ok(fs.existsSync(a.file("a1")), "not deleted unseen");
    assert.deepEqual(cleaned, []);
    assert.equal(dialogs.asked.length, 2, "asked again");
    assert.match(dialogs.asked[1].text, /changed in another window/);
    assert.equal(mine.messages.at(-1).content, "later", "the panel's chat shows the other window's turn");
    dialogs.asked[1].answer("Delete");
    await done;
    assert.ok(!fs.existsSync(a.file("a1")), "deleted once confirmed again");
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

// ------------------------------------------------------------------- an edit that leaves the file's stamp alone --
// The file's stamp (time and size) can come out the same after another window's edit: a same-size change within the
// time's resolution, or a copy that keeps times. Confirming a delete again still has to show the chat as it is now.

const PINNED = new Date(1_700_000_000_000);
/** Window A holding the chat at a pinned stamp, then window B's same-size edit leaving the stamp as it was. */
async function sameStampEdit() {
  const w = await twoWindows();
  fs.utimesSync(w.a.file("a1"), PINNED, PINNED);
  w.a.revision(w.mine); // A has now seen the file at this stamp
  return {
    ...w,
    async edit() {
      w.theirs.messages[0].content = "other"; // as long as "first"
      await w.b.save(w.theirs);
      fs.utimesSync(w.a.file("a1"), PINNED, PINNED);
    },
  };
}

test("store: a same-stamp edit elsewhere is seen when the delete is confirmed again", { timeout: 5000 }, async () => {
  const { a, mine, edit } = await sameStampEdit();
  const shown = a.revision(mine);
  const stamp = fs.statSync(a.file("a1"));
  await edit();
  const after = fs.statSync(a.file("a1"));
  assert.deepEqual([after.mtimeMs, after.size], [stamp.mtimeMs, stamp.size], "the stamp is as it was");
  assert.equal(a.remove("a1", { revision: shown }), "changed");
  const again = a.revision(mine);
  assert.equal(mine.messages[0].content, "other", "brought up to date");
  assert.equal(a.remove("a1", { revision: again }), true);
});

test("store: a same-stamp edit elsewhere is seen when the chat's interrupted batch is filled in on confirming", { timeout: 5000 }, async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-delete-"));
  const id = "1".repeat(32);
  const chat = { ...make(), messages: [{ role: "user", content: "first" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] }],
    batchOwner: { pid: process.pid, id, guard: "lock" } };
  fs.mkdirSync(path.join(top, "chats"), { recursive: true });
  const file = path.join(top, "chats", "a1.json");
  fs.writeFileSync(file, JSON.stringify(chat));
  // Another window's batch is running when this window opens the chat (its marker can't be read as a database, so it
  // isn't known to be abandoned), and this window has seen the file's stamp.
  const marker = path.join(top, "chats", id + ".batch");
  fs.writeFileSync(marker, "held ".repeat(40));
  const a = new ChatStore(top);
  const mine = a.load("a1");
  assert.equal(mine.batchOwner?.id, id);
  fs.utimesSync(file, PINNED, PINNED);
  a.revision(mine);
  // That window stops (its batch is never finished) after a same-size edit that leaves the stamp as it was.
  fs.writeFileSync(file, JSON.stringify({ ...chat, messages: [{ role: "user", content: "other" }, chat.messages[1]] }));
  fs.utimesSync(file, PINNED, PINNED);
  fs.rmSync(marker);
  const shown = a.revision(mine);
  assert.equal(mine.messages[0].content, "other", "read again, not only filled in");
  assert.equal(mine.messages.length, 3, "with the interrupted call's result");
  assert.equal(mine.batchOwner, undefined);
  assert.equal(a.remove("a1", { revision: shown }), true);
});

test("store: a forced refresh that fills in an interrupted batch says the chat changed, with its file as it was", { timeout: 5000 }, () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-delete-"));
  const id = "2".repeat(32);
  const chat = { ...make(), messages: [{ role: "user", content: "first" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] }],
    batchOwner: { pid: process.pid, id, guard: "lock" } };
  fs.mkdirSync(path.join(top, "chats"), { recursive: true });
  const file = path.join(top, "chats", "a1.json");
  fs.writeFileSync(file, JSON.stringify(chat));
  const marker = path.join(top, "chats", id + ".batch");
  fs.writeFileSync(marker, "held ".repeat(40));
  const a = new ChatStore(top);
  const mine = a.load("a1");
  fs.utimesSync(file, PINNED, PINNED);
  a.revision(mine);
  // The other window's batch stops unfinished, and its file stays as this window last read it.
  fs.rmSync(marker);
  assert.equal(a.refresh(mine, { force: true }), "changed");
  assert.equal(mine.messages.length, 3, "with the interrupted call's result");
  assert.equal(mine.batchOwner, undefined);
  assert.equal(a.refresh(mine, { force: true }), "same");
});

test("store: revision is null once the chat's file was deleted elsewhere", { timeout: 5000 }, async () => {
  const { a, b, mine } = await twoWindows();
  assert.equal(b.remove("a1"), true);
  assert.equal(a.revision(mine), null);
});

for (const route of ["the chat's menu", "the chats list"]) {
  /** @param {any} panel */
  const start = (panel) => route === "the chat's menu" ? panel.handleMessage({ type: "delete" }) : panel.chatAction("delete", "a1");

  test(`panel (${route}): a same-stamp edit while the question is open is shown before asking again, then deleted`, { timeout: 5000 }, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, mine, edit } = await sameStampEdit();
    const { panel, cleaned } = panelOver(a, mine);
    /** @type {{key: string, first: string, asked: number}[]} */
    const posts = [];
    panel.runs = new Map();
    panel._itemsExtra = "";
    panel.post = () => posts.push({ key: panel.itemsKey(), first: panel.chat.messages[0]?.content, asked: dialogs.asked.length });
    const keyBefore = panel.itemsKey();
    const done = start(panel);
    await settle();
    await edit();
    dialogs.asked[0].answer("Delete");
    await settle();
    assert.ok(fs.existsSync(a.file("a1")), "not deleted unseen");
    assert.deepEqual(cleaned, []);
    assert.equal(dialogs.asked.length, 2, "asked again");
    assert.equal(mine.messages[0].content, "other", "the panel's chat is the chat as it is now");
    const shown = posts.find((p) => p.asked === 1);
    assert.ok(shown, "the panel was redrawn before the second question");
    assert.equal(shown.first, "other");
    assert.notEqual(shown.key, keyBefore, "with its transcript sent again");
    dialogs.asked[1].answer("Delete");
    await done;
    assert.ok(!fs.existsSync(a.file("a1")), "deleted once confirmed again");
    assert.deepEqual(cleaned, ["backups a1", "scratch a1"]);
    assert.ok(!dialogs.told.some((t) => /keeps changing/.test(t)));
  });

  test(`panel (${route}): a chat deleted elsewhere after a change isn't asked about again; the panel moves on`, { timeout: 5000 }, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, b, mine, theirs } = await twoWindows();
    const { panel, cleaned } = panelOver(a, mine);
    let posted = 0;
    panel.post = () => { posted++; };
    // Window B adds a turn while the question is open, then deletes the chat just after this window's try is refused.
    const remove = a.remove.bind(a);
    a.remove = (/** @type {string} */ id, /** @type {any} */ options) => {
      const result = remove(id, options);
      if (result === "changed") b.remove("a1");
      return result;
    };
    const done = start(panel);
    await settle();
    theirs.messages.push({ role: "user", content: "later" });
    await b.save(theirs);
    dialogs.asked[0].answer("Delete");
    await done;
    assert.equal(dialogs.asked.length, 1, "not asked again about a chat that's gone");
    assert.ok(!fs.existsSync(a.file("a1")));
    assert.ok(dialogs.told.some((t) => /deleted in another window/.test(t)), JSON.stringify(dialogs.told));
    assert.deepEqual(cleaned, ["backups a1", "scratch a1"], "what this window kept for it is cleaned up");
    assert.notEqual(panel.chat, mine, "the panel no longer shows it");
    assert.ok(posted > 0);
  });

  test(`panel (${route}): a chat already deleted elsewhere isn't asked about at all`, { timeout: 5000 }, async () => {
    dialogs.asked.length = 0;
    dialogs.told.length = 0;
    const { a, b, mine } = await twoWindows();
    const { panel, cleaned } = panelOver(a, mine);
    b.remove("a1");
    await start(panel);
    assert.equal(dialogs.asked.length, 0);
    assert.ok(dialogs.told.some((t) => /deleted in another window/.test(t)));
    // The chat's menu finds it gone before it gets here (its syncChat moves the panel on); the list asks the store.
    if (route === "the chats list") {
      assert.deepEqual(cleaned, ["backups a1", "scratch a1"]);
      assert.notEqual(panel.chat, mine);
    }
  });
}
