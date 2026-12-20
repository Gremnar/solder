// @ts-check
"use strict";
/**
 * MCP stage 1 (plan B3.4): the approved context, the expected-context write and the synchronous context check, with
 * two real ChatStores over one folder, as two windows. Only the attempt marker is written this way: the save must
 * refuse, writing nothing, when anything but a title, a pin, an archive flag or usage changed underneath.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore, beginBatch, endBatch, approvedContextOf, ContextChanged } = require("../src/store.js");

/** Every temporary folder this file makes, removed when its tests are done. @type {string[]} */
const temps = [];
test.after(() => { for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still held: left for the system */ } } });
const temp = (/** @type {string} */ prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(dir); return dir; };

const settings = { model: "model-a" };

/** Two windows' stores over one folder, and a chat in a batch the first window owns, saved by it. */
async function twoWindows() {
  const dir = temp("solder-mcp-store-");
  const first = new ChatStore(dir, { settings: () => settings });
  const peer = new ChatStore(dir, { settings: () => settings });
  /** @type {any} */
  const chat = { id: "sample", title: "Example", titleSource: "auto", created: 1, updated: 2, usage: { tokens: 10 },
    effort: "low", folder: "", messages: [{ role: "user", content: "Look the issue up." }] };
  await first.save(chat);
  beginBatch(chat);
  chat.messages.push({ role: "assistant", content: "", meta: { mcp: { offered: 2 } },
    tool_calls: [{ id: "x", type: "function", function: { name: "mcp_call", arguments: "{\"server\":\"s\",\"name\":\"t\",\"arguments\":{}}" } }] });
  await first.save(chat);
  const file = path.join(dir, "chats", "sample.json");
  return { dir, first, peer, chat, file, expected: approvedContextOf(chat, settings), done: () => endBatch(chat) };
}

/** The attempt, as the marker records it on the task's message. @param {any} chat */
function mark(chat) {
  chat.messages[0].meta = { ...chat.messages[0].meta, mcp: { v: 1, attempts: { k1: { call: "x", state: "sending", at: 5 } } } };
}

/** Rewrite the chat's file as another window's code would, bypassing its store. @param {string} file @param {(c: any) => void} change */
function rewrite(file, change) {
  const chat = JSON.parse(fs.readFileSync(file, "utf8"));
  change(chat);
  fs.writeFileSync(file, JSON.stringify(chat));
}

/** @param {string} reason */
const changed = (reason) => (/** @type {any} */ error) => {
  assert.ok(error instanceof ContextChanged, String(error));
  assert.equal(error.reason, reason);
  return true;
};

test("store: the approved context names the model, the settings, the owner, the task marker and what was said", async () => {
  const w = await twoWindows();
  try {
    const context = w.expected;
    assert.ok(Object.isFrozen(context));
    assert.equal(context.model, "model-a");
    assert.equal(context.effort, "low");
    assert.equal(context.owner, w.chat.batchOwner.id);
    assert.equal(context.marker, 0);
    assert.match(context.hash, /^[0-9a-f]{64}$/);
    // The organisation's lock decides the model.
    assert.equal(approvedContextOf({ ...w.chat, model: "model-b" }, { model: "model-a", modelLocked: true }).model, "model-a");
    assert.equal(approvedContextOf({ ...w.chat, model: "model-b" }, settings).model, "model-b");
    // The marker's own MCP record isn't part of it: writing the attempt leaves the context as it was.
    mark(w.chat);
    assert.equal(approvedContextOf(w.chat, settings).hash, context.hash);
    // Every message is part of it (security review S6): mcp_call is alone in its reply, so a result after it is forged.
    const later = { ...w.chat, messages: [...w.chat.messages, { role: "tool", tool_call_id: "x", content: "ok" }] };
    assert.notEqual(approvedContextOf(later, settings).hash, context.hash);
    const edited = { ...w.chat, messages: [{ role: "user", content: "Something else." }, w.chat.messages[1]] };
    assert.notEqual(approvedContextOf(edited, settings).hash, context.hash);
    for (const [name, value] of [["effort", "high"], ["folder", "C:\\work"], ["project", "p"], ["notes", "n"], ["pasteUnasked", true]]) {
      assert.notEqual(approvedContextOf({ ...w.chat, [name]: value }, settings).hash, context.hash, String(name));
    }
    for (const [name, value] of [["title", "Other"], ["pinned", true], ["archived", true], ["titledAt", 9], ["usage", { tokens: 99 }]]) {
      assert.equal(approvedContextOf({ ...w.chat, [name]: value }, settings).hash, context.hash, String(name));
    }
  } finally { w.done(); }
});

test("store: a model another window saved makes the marker's write throw, and nothing is written", async () => {
  const w = await twoWindows();
  try {
    // The recheck: a strict save would have merged model-b, and atKnownRevision passed for it.
    const theirs = /** @type {any} */ (w.peer.load(w.chat.id));
    theirs.model = "model-b";
    await w.peer.save(theirs, { strict: true });
    const before = fs.readFileSync(w.file, "utf8");
    mark(w.chat);
    await assert.rejects(w.first.saveExpecting(w.chat, w.expected), changed("model"));
    assert.equal(fs.readFileSync(w.file, "utf8"), before);
    assert.equal(w.chat.model, undefined, "nothing merged into the window's copy");
    assert.equal(w.first.atContext(w.chat.id, w.expected.hash), false);
  } finally { w.done(); }
});

test("store: a title, a pin, an archive flag and usage from another window merge, and the attempt is written", async () => {
  const w = await twoWindows();
  try {
    const theirs = /** @type {any} */ (w.peer.load(w.chat.id));
    Object.assign(theirs, { title: "Named", titleSource: "user", titledAt: 7, pinned: true, archived: true });
    theirs.usage = { ...theirs.usage, side: 40, tokens: 15 };
    await w.peer.save(theirs, { strict: true });
    mark(w.chat);
    const { contextHash } = await w.first.saveExpecting(w.chat, w.expected);
    assert.equal(contextHash, w.expected.hash);
    const saved = JSON.parse(fs.readFileSync(w.file, "utf8"));
    assert.deepEqual(saved.messages[0].meta.mcp.attempts.k1, { call: "x", state: "sending", at: 5 });
    assert.equal(saved.title, "Named");
    assert.equal(saved.titleSource, "user");
    assert.equal(saved.titledAt, 7);
    assert.equal(saved.pinned, true);
    assert.equal(saved.archived, true);
    assert.equal(saved.usage.side, 40);
    assert.equal(saved.usage.tokens, 15);
    assert.equal(w.chat.title, "Named", "merged into the window's copy too");
    assert.equal(saved.batchOwner.id, w.chat.batchOwner.id);
    assert.equal(w.first.atContext(w.chat.id, contextHash), true);
  } finally { w.done(); }
});

test("store: a title set in this window is kept over another window's automatic one", async () => {
  const w = await twoWindows();
  try {
    const theirs = /** @type {any} */ (w.peer.load(w.chat.id));
    theirs.title = "Automatic";
    await w.peer.save(theirs, { strict: true });
    w.chat.title = "Mine";
    w.chat.titleSource = "user";
    mark(w.chat);
    await w.first.saveExpecting(w.chat, w.expected);
    assert.equal(JSON.parse(fs.readFileSync(w.file, "utf8")).title, "Mine");
  } finally { w.done(); }
});

test("store: every other setting another window saved rejects the write", async () => {
  for (const [name, value, reason] of [["model", "model-b", "model"], ["effort", "high", "settings"], ["folder", "C:\\work", "settings"],
    ["project", "p", "settings"], ["notes", "n", "settings"], ["pasteUnasked", true, "settings"]]) {
    const w = await twoWindows();
    try {
      const theirs = /** @type {any} */ (w.peer.load(w.chat.id));
      theirs[/** @type {string} */ (name)] = value;
      await w.peer.save(theirs, { strict: true });
      const before = fs.readFileSync(w.file, "utf8");
      mark(w.chat);
      await assert.rejects(w.first.saveExpecting(w.chat, w.expected), changed(/** @type {string} */ (reason)), String(name));
      assert.equal(fs.readFileSync(w.file, "utf8"), before, String(name));
      assert.equal(w.chat[/** @type {string} */ (name)], name === "effort" ? "low" : name === "folder" ? "" : undefined, String(name));
    } finally { w.done(); }
  }
});

test("store: a turn added, removed or changed elsewhere, a new owner or a deleted file rejects the write", async () => {
  /** @type {[string, (c: any) => void, string][]} */
  const cases = [
    ["a turn added after the reply", (c) => c.messages.push({ role: "user", content: "More." }), "turns"],
    ["a result added after the reply", (c) => c.messages.push({ role: "tool", tool_call_id: "x", content: "ok" }), "turns"],
    ["a turn removed", (c) => c.messages.splice(0, 1), "turns"],
    ["a word changed", (c) => { c.messages[0].content = "Look something else up."; }, "turns"],
    ["the reply changed", (c) => { c.messages[1].tool_calls[0].function.arguments = "{}"; }, "turns"],
    ["a summary added", (c) => { c.compaction = { through: 1, summary: "s" }; }, "turns"],
    ["another owner", (c) => { c.batchOwner = { pid: 1, id: "f".repeat(32) }; }, "owner"],
  ];
  for (const [what, change, reason] of cases) {
    const w = await twoWindows();
    try {
      rewrite(w.file, change);
      const before = fs.readFileSync(w.file, "utf8");
      mark(w.chat);
      await assert.rejects(w.first.saveExpecting(w.chat, w.expected), changed(reason), what);
      assert.equal(fs.readFileSync(w.file, "utf8"), before, what);
      // Every change counts at the guard too, a result after the reply included (security review S6).
      assert.equal(w.first.atContext(w.chat.id, w.expected.hash), false, what);
    } finally { w.done(); }
  }
  const gone = await twoWindows();
  try {
    fs.rmSync(gone.file);
    mark(gone.chat);
    await assert.rejects(gone.first.saveExpecting(gone.chat, gone.expected), changed("deleted"));
    assert.equal(fs.existsSync(gone.file), false, "not brought back");
    assert.equal(gone.first.atContext(gone.chat.id, gone.expected.hash), false);
  } finally { gone.done(); }
});

test("store: a change in this window's own copy rejects the write too", async () => {
  /** @type {[string, (c: any) => void, string][]} */
  const cases = [
    ["the model", (c) => { c.model = "model-b"; }, "model"],
    ["the effort", (c) => { c.effort = "high"; }, "settings"],
    ["a word", (c) => { c.messages[0].content = "Other."; }, "turns"],
    ["a new task", (c) => c.messages.push({ role: "user", content: "Next." }), "turns"],
  ];
  for (const [what, change, reason] of cases) {
    const w = await twoWindows();
    try {
      const before = fs.readFileSync(w.file, "utf8");
      change(w.chat);
      mark(w.chat);
      await assert.rejects(w.first.saveExpecting(w.chat, w.expected), changed(reason), what);
      assert.equal(fs.readFileSync(w.file, "utf8"), before, what);
    } finally { w.done(); }
  }
  const w = await twoWindows();
  try {
    w.first.removed.add(w.chat.id); // deleted in this window (a running chat's delete waits for its batch)
    await assert.rejects(w.first.saveExpecting(w.chat, w.expected), changed("deleted"));
  } finally { w.done(); }
});

test("store: the marker's write waits for this window's save in progress and for the chat's lock", async () => {
  const w = await twoWindows();
  try {
    w.chat.title = "Saved first";
    const plain = w.first.save(w.chat);
    mark(w.chat);
    const marked = w.first.saveExpecting(w.chat, w.expected);
    await plain;
    await marked;
    const lock = w.file + ".lock";
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "held", at: Date.now() }));
    w.chat.messages[0].meta.mcp.attempts.k1.state = "unsent";
    const waiting = w.first.saveExpecting(w.chat, w.expected);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(JSON.parse(fs.readFileSync(w.file, "utf8")).messages[0].meta.mcp.attempts.k1.state, "sending", "not while the lock is held");
    fs.rmSync(lock);
    await waiting;
    assert.equal(JSON.parse(fs.readFileSync(w.file, "utf8")).messages[0].meta.mcp.attempts.k1.state, "unsent");
  } finally { w.done(); }
});

test("store: atContext after this window's writes and another's", async () => {
  const w = await twoWindows();
  try {
    const id = w.chat.id;
    assert.equal(w.first.atContext(id, w.expected.hash), true);
    assert.equal(w.first.atContext(id, "0".repeat(64)), false);
    mark(w.chat);
    const { contextHash } = await w.first.saveExpecting(w.chat, w.expected);
    assert.equal(w.first.atContext(id, contextHash), true, "after its own marker");
    // This window's own pending save doesn't fail it unless it changes the context.
    w.chat.title = "Renamed here";
    const pending = w.first.save(w.chat);
    assert.equal(w.first.atContext(id, contextHash), true, "while its own save is pending");
    await pending;
    assert.equal(w.first.atContext(id, contextHash), true, "after its own cosmetic save");
    // Another window's cosmetic write passes; its model doesn't.
    const theirs = /** @type {any} */ (w.peer.load(id));
    theirs.pinned = true;
    await w.peer.save(theirs, { strict: true });
    assert.equal(w.first.atContext(id, contextHash), true, "after another window's pin");
    theirs.model = "model-b";
    await w.peer.save(theirs, { strict: true });
    assert.equal(w.first.atContext(id, contextHash), false, "after another window's model");
  } finally { w.done(); }
  const own = await twoWindows();
  try {
    own.chat.model = "model-b";
    assert.equal(own.first.atContext(own.chat.id, own.expected.hash), false, "a change in memory");
  } finally { own.done(); }
  const gone = await twoWindows();
  try {
    assert.equal(gone.first.atContext("nothing", gone.expected.hash), false, "a chat it doesn't hold");
    fs.rmSync(gone.file);
    assert.equal(gone.first.atContext(gone.chat.id, gone.expected.hash), false, "its file missing");
  } finally { gone.done(); }
  const removed = await twoWindows();
  try {
    removed.first.removed.add(removed.chat.id);
    assert.equal(removed.first.atContext(removed.chat.id, removed.expected.hash), false, "removed in this window");
  } finally { removed.done(); }
});

/**
 * Change the chat in this window the moment an fs.promises call on its file completes, before the awaiting code goes
 * on (what the effort handler does while the marker's write waits). @param {"readFile" | "writeFile"} method @param {() => void} change
 */
function onceAfter(method, change) {
  const original = fs.promises[method];
  /** @type {any} */ (fs.promises)[method] = async (/** @type {any[]} */ ...args) => {
    const value = await /** @type {any} */ (original)(...args);
    if (String(args[0]).includes("sample.json")) { fs.promises[method] = original; change(); }
    return value;
  };
  return () => { fs.promises[method] = original; };
}

test("store: a setting changed while the marker's write reads the file is caught before anything is serialised", async () => {
  const w = await twoWindows();
  const restore = onceAfter("readFile", () => { w.chat.effort = "high"; });
  try {
    const before = fs.readFileSync(w.file, "utf8");
    mark(w.chat);
    await assert.rejects(w.first.saveExpecting(w.chat, w.expected), changed("settings"));
    assert.equal(fs.readFileSync(w.file, "utf8"), before, "nothing written");
    assert.equal(w.first.atContext(w.chat.id, w.expected.hash), false);
  } finally { restore(); w.done(); }
});

test("store: a setting changed while the marker is being written leaves the approved hash, which then no longer holds", async () => {
  const w = await twoWindows();
  const restore = onceAfter("writeFile", () => { w.chat.effort = "high"; });
  try {
    mark(w.chat);
    const written = await w.first.saveExpecting(w.chat, w.expected);
    assert.equal(written.contextHash, w.expected.hash, "the hash describes the snapshot that was serialised");
    assert.equal(JSON.parse(fs.readFileSync(w.file, "utf8")).effort, "low", "the snapshot is the approved context");
    assert.equal(w.first.atContext(w.chat.id, w.expected.hash), false, "this window's copy changed after it");
    assert.notEqual(approvedContextOf(w.chat, settings).hash, written.contextHash);
  } finally { restore(); w.done(); }
});
