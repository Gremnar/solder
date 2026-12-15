// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/store.js");

const chat = (/** @type {string} */ id, /** @type {any} */ more = {}) =>
  ({ id, title: id, created: 1, updated: 1, messages: [{ role: "user", content: "hi" }], compaction: null, usage: { tokens: 0 }, ...more });
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a chats folder that can't be listed for a moment gives the last good list, and never caches 'no chats'", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-fix-"));
  const real = fs.readdirSync;
  try {
    const store = new ChatStore(top);
    await store.save(chat("a1", { updated: 2 }));
    await store.save(chat("b1", { updated: 1 }));
    assert.deepEqual(store.all().map((c) => c.id), ["a1", "b1"]);
    store.listed = null;
    /** @type {any} */ (fs).readdirSync = () => { throw Object.assign(new Error("gone"), { code: "EIO" }); };
    assert.deepEqual(store.all().map((c) => c.id), ["a1", "b1"], "no throw: the last good list");
    assert.equal(store.listed, null, "the failure isn't cached");
    fs.readdirSync = real;
    await store.save(chat("c1", { updated: 3 }));
    assert.deepEqual(store.all().map((c) => c.id), ["c1", "a1", "b1"], "listed again once it can be");
    // A store that never listed: nothing, rather than a throw.
    const fresh = new ChatStore(top);
    /** @type {any} */ (fs).readdirSync = () => { throw Object.assign(new Error("gone"), { code: "EIO" }); };
    assert.deepEqual(fresh.all(), []);
  } finally { fs.readdirSync = real; fs.rmSync(top, { recursive: true, force: true }); }
});

test("a late save of a chat deleted in this window doesn't bring it back into the window", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-fix-"));
  try {
    const store = new ChatStore(top);
    const c = chat("b1");
    await store.save(c);
    store.remove("b1");
    c.title = "A title that came late";
    await store.save(c);
    assert.equal(store.held("b1"), null);
    assert.equal(store.load("b1"), null);
    assert.equal(fs.existsSync(path.join(top, "chats", "b1.json")), false);
    assert.deepEqual(store.all(), []);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("deleting the last turn keeps turns another window added meanwhile; with none, the file goes as before", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-fix-"));
  try {
    const chats = path.join(top, "chats");
    // Nothing done elsewhere: the file goes.
    const plain = new ChatStore(top);
    const p = chat("p1");
    await plain.save(p);
    p.messages = [];
    await plain.save(p);
    assert.equal(fs.existsSync(path.join(chats, "p1.json")), false, "an ordinary last-turn delete removes the file");

    // Window B added a turn after A last saw the chat; A then deletes its last turn.
    const a = new ChatStore(top);
    const b = new ChatStore(top);
    await a.save(chat("c1", { title: "Work" }));
    const theirs = /** @type {any} */ (b.load("c1"));
    await tick();
    theirs.messages.push({ role: "assistant", content: "B's newer work" });
    await b.save(theirs);
    const mine = /** @type {any} */ (a.held("c1"));
    mine.messages = [];
    await a.save(mine);
    assert.equal(fs.existsSync(path.join(chats, "c1.json")), false, "A's delete stands");
    const kept = fs.readdirSync(chats).filter((name) => name !== "c1.json").map((name) => JSON.parse(fs.readFileSync(path.join(chats, name), "utf8")))
      .find((item) => item.messages.some((/** @type {any} */ m) => m.content === "B's newer work"));
    assert.ok(kept, "B's newer turn is kept, as a copy of the chat");
    assert.match(kept.title, /\(from another window\)$/);

    // A window that knew the chat empty, and another window wrote turns to it since: they become this chat's, not deleted.
    const c = new ChatStore(top);
    const d = new ChatStore(top);
    await c.save(chat("e1"));
    const dc = /** @type {any} */ (d.load("e1"));
    const cc = /** @type {any} */ (c.held("e1"));
    cc.messages = [];
    await c.save(cc);                                     // C deletes its last turn: the file goes
    assert.equal(fs.existsSync(path.join(chats, "e1.json")), false);
    dc.messages.push({ role: "assistant", content: "D went on" });
    await d.save(dc);                                     // D went on in it: written again, as before
    cc.pinned = true;
    await c.save(cc);                                     // C saves its empty copy again (a pin)
    const onDisk = JSON.parse(fs.readFileSync(path.join(chats, "e1.json"), "utf8"));
    assert.equal(onDisk.messages.length, 2, "D's turns stay");
    assert.equal(onDisk.pinned, true, "and what C set is kept on them");
    assert.equal(cc.messages.length, 2, "C's chat now has them");
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("a silent foreign owner's lock survives an old timestamp and releases recovery exactly once despite PID reuse", async () => {
  const { Engine } = require("../src/engine.js");
  const { DatabaseSync } = require("node:sqlite");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "batch-lock-"));
  const store = new ChatStore(top), id = "a".repeat(32);
  const file = path.join(store.folder, id + ".batch");
  const db = new DatabaseSync(file);
  const original = process.kill;
  let closed = false;
  try {
    db.exec("BEGIN EXCLUSIVE");
    fs.utimesSync(file, new Date(0), new Date(0));
    const owner = { pid: process.ppid, id, at: 1, guard: "lock" };
    const assistant = { role: "assistant", content: "", tool_calls: [
      { id: "a", function: { name: "write_file", arguments: "{}" } }
    ], meta: { pendingChanges: { 0: [{ path: "a" }] } } };
    const sample = chat("batch", { batchOwner: owner, messages: [{ role: "user", content: "edit" }, assistant] });
    fs.writeFileSync(store.file(sample.id), JSON.stringify(sample));
    const live = store.load(sample.id);
    assert.equal(live.messages.length, 2);
    assert.equal(store.remove(sample.id), false);
    assert.throws(() => Engine.fork(live), /active batch/);
    process.kill = () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); };
    assert.equal(store.refresh(live), "same");
    db.close();
    closed = true;
    assert.equal(store.refresh(live), "changed");
    assert.equal(live.batchOwner, undefined);
    assert.equal(live.messages.length, 3);
    assert.equal(live.messages[2].meta.change.path, "a");
    assert.equal(store.refresh(live), "same");
    await store.save(live);
    const fresh = new ChatStore(top).load(sample.id);
    assert.equal(fresh.messages.length, 3);
    assert.equal(Engine.fork(fresh).batchOwner, undefined);
    let calls = 0;
    const engine = new Engine({ settings: () => ({ model: "model-a", maxRounds: 1, compactAt: 100000 }),
      client: { reply: async () => { calls++; return { content: "OK", calls: [] }; } },
      host: { systemPrompt: async () => "test", save: async () => {}, needsApproval: () => null }, onEvent() {} });
    fresh.titleSource = "user";
    await engine.resume(fresh);
    assert.equal(calls, 1);
    // Pre-release markers with no guard are not evidence that a reused process owns this chat.
    delete owner.guard;
    fs.writeFileSync(store.file(sample.id), JSON.stringify(sample));
    assert.equal(new ChatStore(top).load(sample.id).messages.length, 3);
  } finally {
    process.kill = original;
    if (!closed) db.close();
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("a foreign delete and an owner pin during diagnostics cannot silently lose later checkpoints", async () => {
  const { Engine } = require("../src/engine.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "batch-pin-"));
  const owner = new ChatStore(top), other = new ChatStore(top);
  const item = Engine.newChat();
  item.titleSource = "user";
  let calls = 0, deletion, forkBlocked = false;
  const writes = [], errors = [];
  const engine = new Engine({ settings: () => ({ model: "model-a", maxRounds: 2, compactAt: 100000 }),
    client: { reply: async () => calls++ ? { content: "done", calls: [] } : { content: "", calls: ["one", "two"].map(file => ({
      name: "write_file", id: file, arguments: JSON.stringify({ path: file, content: "new" }) })) } },
    host: { systemPrompt: async () => "test", save: c => owner.save(c), needsApproval: () => null,
      runTool: async (_name, args, ctx) => {
        const change = { path: args.path };
        writes.push(args.path);
        await ctx.onChange(change);
        if (writes.length === 1) {
          deletion = other.remove(item.id);
          try { Engine.fork(other.load(item.id)); } catch { forkBlocked = true; }
          // An older reader ignoring the lock may still unlink the file.
          fs.unlinkSync(owner.file(item.id));
          item.pinned = true;
          await owner.save(item);
        }
        return { output: "saved", summary: "saved", change };
      } }, onEvent: e => { if (e.type === "error") errors.push(e.message); } });
  try {
    await engine.ask(item, "write");
    assert.equal(deletion, false);
    assert.ok(forkBlocked);
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, ["one", "two"]);
    const durable = new ChatStore(top).load(item.id);
    assert.equal(durable.batchOwner, undefined);
    assert.ok(durable.pinned);
    assert.deepEqual(durable.messages.filter(m => m.role === "tool").map(m => m.meta.change.path), writes);
    assert.equal(Engine.fork(durable).batchOwner, undefined);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("a second writer cannot claim an active id without a baseline or edit a copied live snapshot", async () => {
  const { beginBatch, endBatch } = require("../src/store.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "batch-claim-"));
  const owner = new ChatStore(top), stranger = new ChatStore(top), reader = new ChatStore(top);
  const first = chat("sameid"), next = chat("sameid");
  try {
    beginBatch(first);
    await owner.save(first);
    beginBatch(next);
    await assert.rejects(stranger.save(next), /Another window/);
    const copy = reader.load(first.id);
    copy.pinned = true;
    await reader.save(copy);
    copy.messages.push({ role: "user", content: "competing turn" });
    await assert.rejects(reader.save(copy), /Another window/);
    const durable = JSON.parse(fs.readFileSync(owner.file(first.id), "utf8"));
    assert.equal(durable.batchOwner.id, first.batchOwner.id);
    assert.equal(durable.pinned, true);
    assert.deepEqual(durable.messages, first.messages);
    assert.deepEqual(fs.readdirSync(owner.folder).filter(f => f.endsWith(".json")), ["sameid.json"]);
  } finally {
    endBatch(first);
    endBatch(next);
    fs.rmSync(top, { recursive: true, force: true });
  }
});
