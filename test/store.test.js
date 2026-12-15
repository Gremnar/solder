// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore, adoptChats } = require("../src/store.js");
const { Engine } = require("../src/engine.js");

const chat = (/** @type {string} */ id, /** @type {any} */ more = {}) =>
  ({ id, title: id, created: 1, updated: 1, messages: [{ role: "user", content: "hi" }], compaction: null, usage: { tokens: 0 }, ...more });

test("a window lists the chats of its folders, whichever window they were started in", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-"));
  try {
    let roots = ["S:\\repo"];
    const store = new ChatStore(top, { homes: () => roots, homeOf: () => roots[0] });
    await store.save(chat("a1", { updated: 3 }));          // started with the share alone: its home is the share
    roots = ["S:\\repo", "C:\\local"];
    await store.save(chat("b1", { updated: 2, folder: "C:\\local\\lib", home: "C:\\local" }));
    assert.deepEqual(store.list().map((c) => c.id), ["a1", "b1"], "both folders' chats, newest first");
    roots = ["s:\\REPO\\"];
    assert.deepEqual(store.list().map((c) => c.id), ["a1"], "the share alone again: its chat is still there (case and slash aside)");
    roots = [];
    assert.deepEqual(store.list(), [], "no folder open: only chats started with none");
    roots = ["S:\\repo"];
    const loaded = /** @type {any} */ (store.load("a1"));
    loaded.title = "Renamed";
    await store.save(loaded);
    assert.equal(store.list()[0].title, "Renamed", "the list follows a saved change");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("chats from a workspace's own storage (0.1.3 and before) are copied in once, as its main folder's", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-adopt-"));
  try {
    const old = path.join(top, "workspace-storage");
    fs.mkdirSync(path.join(old, "chats"), { recursive: true });
    fs.writeFileSync(path.join(old, "chats", "old1.json"), JSON.stringify(chat("old1", { updated: 5 })));
    fs.writeFileSync(path.join(old, "chats", "junk.json"), "not json");
    const store = new ChatStore(path.join(top, "global"), { homes: () => ["S:\\repo"] });
    assert.equal(adoptChats(old, store, "S:\\repo"), 1);
    assert.deepEqual(store.list().map((c) => c.id), ["old1"]);
    assert.ok(fs.existsSync(path.join(old, "chats", "old1.json")), "the old file stays");
    assert.equal(adoptChats(old, store, "S:\\repo"), 0, "once only");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("saves of one chat made at once all land, the newest last", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-saves-"));
  try {
    const store = new ChatStore(top);
    const chat = { id: "c1", title: "t", created: 1, updated: 1, messages: [{ role: "user", content: "hi" }], compaction: null, usage: { tokens: 0 } };
    const saves = [];
    for (let i = 0; i < 8; i++) { chat.title = "title " + i; saves.push(store.save(chat)); }
    await Promise.all(saves);
    const saved = JSON.parse(fs.readFileSync(path.join(top, "chats", "c1.json"), "utf8"));
    assert.equal(saved.title, "title 7");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("a chat that loses all its turns loses its file: the old conversation isn't back after a reload", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-"));
  try {
    const store = new ChatStore(folder);
    const chat = { id: "abc123", title: "t", updated: 1, messages: [{ role: "user", content: "secret words" }, { role: "assistant", content: "reply" }], usage: { tokens: 0 } };
    await store.save(chat);
    assert.equal(new ChatStore(folder).load("abc123")?.messages.length, 2);
    chat.messages = [];
    await store.save(chat);
    assert.equal(new ChatStore(folder).load("abc123"), null, "a fresh store finds nothing");
    assert.equal(store.list().some((c) => c.id === "abc123"), false);
    // Typed in again (an edited first message, sent): it's saved as ever.
    chat.messages = [{ role: "user", content: "new words" }];
    await store.save(chat);
    assert.equal(new ChatStore(folder).load("abc123")?.messages[0].content, "new words");
    // A save and an emptying one after the other land in that order.
    const first = store.save(chat);
    chat.messages = [];
    await Promise.all([first, store.save(chat)]);
    assert.equal(new ChatStore(folder).load("abc123"), null);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("settings a folder's own .vscode files could set are user settings only", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  const properties = manifest.contributes.configuration.properties;
  const open = Object.entries(properties).filter(([, value]) => !["application", "machine"].includes(/** @type {any} */ (value).scope)).map(([name]) => name);
  assert.deepEqual(open, [], "every Solder setting is the user's (application) or this PC's (machine): none can come from a workspace");
});

/** Two windows over the same storage, and a chat both have open: saved by the first, then loaded by the second. */
async function twoWindows(/** @type {string} */ folder) {
  const a = new ChatStore(folder);
  const b = new ChatStore(folder);
  const mine = { id: "shared1", title: "Fix the build", created: 1, updated: 1, messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }], compaction: null, usage: { tokens: 0 } };
  await a.save(mine);
  const theirs = b.load("shared1");
  return { a, b, mine, theirs, onDisk: () => JSON.parse(fs.readFileSync(path.join(folder, "chats", "shared1.json"), "utf8")),
    files: () => fs.readdirSync(path.join(folder, "chats")).sort() };
}

for (const assist of [false, true]) {
  for (const timing of ["name alone", "with usage", "newer turns"]) {
    test((assist ? "Assist" : "Tool") + " manual peer title wins at the checkpoint: " + timing, { timeout: 15000 }, async t => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "name-"));
      t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
      const { a, b, mine, theirs, onDisk, files } = await twoWindows(folder);
      const ready = Promise.withResolvers(), release = Promise.withResolvers(), saved = Promise.withResolvers();
      const billed = timing !== "name alone", newer = timing === "newer turns";
      let titles = 0, writes = 0;
      const engine = new Engine({
        client: { reply: async () => ({ content: "Automatic title", ...(billed ? { usage: { total_tokens: 17 } } : {}) }) },
        settings: () => ({ model: "model-a", assistModels: assist ? ["model-a"] : [], compactAt: 100000, maxRounds: 2 }),
        host: { systemPrompt: async () => "", needsApproval: () => null, runTool: async () => ({ output: "", summary: "" }),
          save: async c => {
            writes++;
            ready.resolve();
            await release.promise;
            await a.save(c);
            saved.resolve();
          } },
        onEvent: e => { if (e.type === "titled") titles++; },
      });
      engine._title(mine);
      await ready.promise; // The reply has landed. The lock still belongs to neither window.
      Object.assign(theirs, { title: "Explicit name", titleSource: "user", pinned: true, effort: "high" });
      if (newer) {
        theirs.messages.push({ role: "user", content: "three" }, { role: "assistant", content: "four" });
        theirs.usage = { tokens: 53, side: 5, assistTokens: 11, requests: 2 };
      }
      await b.save(theirs);
      release.resolve();
      await saved.promise;
      await new Promise(resolve => setImmediate(resolve));
      const expected = { ...theirs.usage };
      if (billed && assist) expected.assistTokens = (expected.assistTokens || 0) + 17;
      if (billed && !assist) { expected.tokens += 17; expected.side = (expected.side || 0) + 17; }
      for (const current of [mine, onDisk()]) {
        assert.deepEqual([current.title, current.titleSource, current.pinned, current.effort], ["Explicit name", "user", true, "high"]);
        assert.deepEqual(current.messages, theirs.messages);
        assert.deepEqual(current.usage, expected);
      }
      assert.deepEqual([titles, writes], [0, 1]);
      theirs.archived = true;
      await b.save(theirs); // Its next metadata save must neither double-count nor discard the charge.
      assert.deepEqual(onDisk().usage, expected);
      assert.deepEqual(files(), ["shared1.json"]);
    });
  }
}

for (const assist of [false, true]) {
  const lane = assist ? "Assist" : "Tool";
  const field = assist ? "assistTokens" : "tokens";
  for (const changed of ["neither", "local", "peer"]) {
    test(lane + " queued saves after EIO count peer and in-flight usage once, new turns in " + changed, async t => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "save-"));
      t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
      const { a, b, mine, theirs, onDisk, files } = await twoWindows(folder);
      Object.assign(theirs, { title: "Peer name", titleSource: "user", pinned: true });
      theirs.usage[field] = 17;
      if (!assist) theirs.usage.side = 17;
      const extra = { role: "user", content: "newer" };
      if (changed === "peer") theirs.messages.push(extra);
      await b.save(theirs);
      if (changed === "local") mine.messages.push(extra);
      const write = fs.promises.writeFile;
      let attempts = 0;
      t.mock.method(fs.promises, "writeFile", async (file, ...args) => {
        if (file === a.file(mine.id) + "." + process.pid + ".tmp" && ++attempts <= 2) {
          // New local work after serialization must survive the failed write.
          mine.usage[field] += 31;
          throw Object.assign(new Error("Temporary write failed"), { code: "EIO" });
        }
        return write(file, ...args);
      });
      const results = await Promise.allSettled([a.save(mine), a.save(mine), a.save(mine)]);
      assert.deepEqual(results.map(r => r.status), ["rejected", "rejected", "fulfilled"]);
      for (const copy of [mine, onDisk()]) {
        assert.equal(copy.usage[field], 17 + 31 + 31);
        if (!assist) assert.equal(copy.usage.side, 17);
        assert.deepEqual([copy.title, copy.titleSource, copy.pinned], ["Peer name", "user", true]);
        assert.equal(copy.messages.length, changed === "neither" ? 2 : 3);
      }
      assert.deepEqual(files(), ["shared1.json"]);
    });
  }

  test(lane + " engine recovery after a failed first checkpoint keeps the peer charge once", async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "save-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const { a, b, mine, theirs, onDisk } = await twoWindows(folder);
    Object.assign(mine, { title: "Manual name", titleSource: "user" });
    await a.save(mine);
    theirs.usage[field] = 17;
    if (!assist) theirs.usage.side = 17;
    await b.save(theirs);
    let requests = 0, writes = 0;
    const write = a.write.bind(a);
    t.mock.method(a, "write", async c => {
      if (!writes++) throw Object.assign(new Error("Temporary write failed"), { code: "EIO" });
      return write(c);
    });
    const engine = new Engine({
      client: { reply: async () => { requests++; throw new Error("Unexpected request"); } },
      settings: () => ({ model: "model-a", assistModels: assist ? ["model-a"] : [], compactAt: 100000, maxRounds: 2 }),
      host: { systemPrompt: async () => "", needsApproval: () => null, runTool: async () => ({ output: "", summary: "" }),
        save: c => a.save(c) },
      onEvent() {},
    });
    await engine.ask(mine, "next");
    assert.ok(writes >= 2);
    assert.equal(requests, 0);
    const disk = onDisk();
    assert.deepEqual([disk.title, disk.titleSource, disk.messages.length], ["Manual name", "user", 3]);
    assert.deepEqual(disk.usage, theirs.usage);
  });
}

for (const deleted of [false, true]) {
  test("a failed merge respects the next peer " + (deleted ? "deletion" : "turn and charge"), async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "save-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const { a, b, mine, theirs, onDisk, files } = await twoWindows(folder);
    theirs.messages.push({ role: "user", content: "peer" });
    theirs.usage.tokens = 17;
    await b.save(theirs);
    const failed = t.mock.method(a, "write", async () => { throw new Error("Write failed"); });
    await assert.rejects(a.save(mine), /Write failed/);
    failed.mock.restore();
    assert.equal(a.changedElsewhere(mine.id), true, "a failed write did not certify the new revision");
    if (deleted) {
      assert.ok(b.remove(mine.id));
      await a.save(mine);
      assert.deepEqual(files(), []);
      return;
    }
    mine.usage.tokens += 31;
    theirs.usage.tokens += 7;
    theirs.messages.push({ role: "assistant", content: "answer" });
    await b.save(theirs);
    await a.save(mine);
    assert.deepEqual(onDisk().messages, theirs.messages);
    assert.equal(onDisk().usage.tokens, 17 + 31 + 7);
    assert.deepEqual(files(), ["shared1.json"]);
  });
}

test("rename uses the locked bytes even if a peer manual name reuses the stamp", async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "name-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const { a, b, mine, theirs, onDisk } = await twoWindows(folder);
  Object.assign(mine, { title: "Initial", titleSource: "auto" });
  await a.save(mine);
  Object.assign(theirs, { title: "Renamed", titleSource: "user" });
  await b.save(theirs);
  const stat = fs.statSync(a.file(mine.id));
  const known = a.known.get(mine.id);
  assert.ok(known);
  known.stamp = `${stat.mtimeMs}:${stat.size}`;
  mine.title = "Auto again";
  await a.save(mine);
  assert.deepEqual([onDisk().title, onDisk().titleSource], ["Renamed", "user"]);
});

test("two windows, one chat: a window whose copy is behind doesn't write over the other's newer turns", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-two-"));
  try {
    const { a, b, mine, theirs, onDisk, files } = await twoWindows(folder);
    mine.messages.push({ role: "user", content: "three" }, { role: "assistant", content: "four" });
    await a.save(mine);
    // The second window, still holding two messages, pins the chat.
    theirs.pinned = true;
    await b.save(theirs);
    assert.deepEqual([onDisk().messages.length, onDisk().pinned], [4, true], "the pin lands on the chat as it is now");
    assert.equal(theirs.messages.length, 4, "and the window's own copy has the newer turns from then on");
    // The first window didn't see the pin; it renames. Both stay.
    mine.title = "Fix the build, properly";
    mine.titleSource = "user";
    await a.save(mine);
    assert.deepEqual([onDisk().title, onDisk().pinned, onDisk().messages.length], ["Fix the build, properly", true, 4]);
    assert.equal(mine.pinned, true);
    // Each sets the same thing differently: the one that saves last has it, as ever.
    theirs.title = "Mine";
    await b.save(theirs);
    assert.deepEqual([onDisk().title, onDisk().messages.length], ["Mine", 4]);
    assert.deepEqual(files(), ["shared1.json"], "no copy was needed, and no temporary file is left");
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("two windows, one chat: opening it again gives what the other window saved, and its list entry follows", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-two-"));
  try {
    const { a, b, mine, theirs } = await twoWindows(folder);
    assert.equal(b.load("shared1"), theirs, "unchanged: the window's own copy, not read again");
    assert.equal(b.refresh(theirs), "same");
    mine.messages.push({ role: "user", content: "three" });
    mine.title = "Renamed there";
    await a.save(mine);
    b.listed = null; // (a listing holds good for a second)
    assert.equal(b.all().find((chat) => chat.id === "shared1")?.title, "Renamed there");
    assert.equal(b.refresh(theirs), "changed");
    const again = theirs;
    assert.deepEqual([again.messages.length, again.title], [3, "Renamed there"], "the window's one object for the chat has the file's contents");
    assert.equal(b.refresh(theirs), "same");
    assert.equal(b.load("shared1"), theirs, "and no other copy of it exists in the window");
    assert.equal(a.load("shared1"), mine, "the window that saved it keeps its own");
    // A file whose time moved but whose text didn't (a network drive does this) isn't a change.
    fs.utimesSync(path.join(folder, "chats", "shared1.json"), new Date(), new Date(Date.now() + 60_000));
    assert.equal(b.load("shared1"), again);
    again.pinned = true;
    await b.save(again);
    assert.deepEqual(fs.readdirSync(path.join(folder, "chats")), ["shared1.json"]);
    // A chat not saved yet is nobody else's.
    const fresh = { id: "new1", title: "New chat", messages: [], compaction: null, usage: { tokens: 0 } };
    assert.equal(b.refresh(fresh), "same");
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("two windows, one chat: deleted in one, a copy that's only behind doesn't bring it back; turns added since do", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-two-"));
  try {
    let { a, b, theirs, files } = await twoWindows(folder);
    a.remove("shared1");
    theirs.pinned = true;
    await b.save(theirs);
    assert.deepEqual(files(), [], "the stale copy's save didn't recreate the chat");
    assert.equal(b.refresh(theirs), "gone", "and the window is told it's gone");
    assert.equal(b.load("shared1"), null);
    theirs.title = "again";
    await b.save(theirs);
    assert.deepEqual(files(), []);

    ({ a, b, theirs, files } = await twoWindows(folder));
    assert.equal(b.refresh(theirs), "same");
    a.remove("shared1");
    assert.equal(b.refresh(theirs), "gone", "seen before anything is saved, too");
    assert.equal(b.load("shared1"), null);

    ({ a, b, theirs, files } = await twoWindows(folder));
    a.remove("shared1");
    theirs.messages.push({ role: "user", content: "still working here" });
    await b.save(theirs);
    assert.deepEqual(files(), ["shared1.json"], "what was added here exists nowhere else, so it's kept");
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("two windows, one chat: when both added turns, both are kept, the other window's as one copy", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-two-"));
  try {
    const { a, b, mine, theirs, onDisk, files } = await twoWindows(folder);
    mine.messages.push({ role: "user", content: "asked in the first window" });
    mine.assist = { fields: { session: "s1" }, model: "model-a", held: 3 };
    await a.save(mine);
    theirs.messages.push({ role: "user", content: "asked in the second window" });
    theirs.assist = { fields: { session: "s1" }, model: "model-a", held: 3 };
    await b.save(theirs);
    assert.equal(onDisk().messages.at(-1).content, "asked in the second window", "this window's turns are the chat's");
    assert.equal(onDisk().assist.lost, true, "shared server-side Assist session is invalidated on both diverged copies");
    const copies = () => files().filter((name) => name !== "shared1.json").map((name) => JSON.parse(fs.readFileSync(path.join(folder, "chats", name), "utf8")));
    assert.equal(copies().length, 1);
    const copy = copies()[0];
    assert.equal(copy.messages.at(-1).content, "asked in the first window");
    assert.deepEqual([copy.title, copy.titleSource, copy.id !== "shared1"], ["Fix the build (from another window)", "user", true]);
    assert.equal(copy.assist.lost, true, "the copy doesn't carry on the other conversation's gateway session");
    b.listed = null;
    assert.equal(b.all().some((chat) => chat.id === copy.id), true, "the copy is in the list");
    // They go on in both: each window keeps one copy of the other's, written again, never one more each time.
    for (let round = 0; round < 3; round++) {
      mine.messages.push({ role: "assistant", content: "first window, round " + round });
      await a.save(mine);
      theirs.messages.push({ role: "assistant", content: "second window, round " + round });
      await b.save(theirs);
    }
    assert.equal(files().length, 3, "the chat, and one copy from each window");
    assert.equal(copies().some((chat) => chat.messages.at(-1).content === "first window, round 2"), true, "the newest of the other window's turns is in the copy");
    assert.equal(files().every((name) => name.endsWith(".json")), true);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("ChatStore.search matches titles, user/assistant text, and step summaries, skips raw tool output, and refreshes on save", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-search-"));
  try {
    const store = new ChatStore(folder, { homes: () => ["/work"], homeOf: () => "/work" });
    const c1 = { id: "c1", title: "Billing retry bug", updated: 200, home: "/work", messages: [
      { role: "user", content: "Investigate webhook timeout", meta: { typed: "Investigate webhook timeout" } },
      { role: "tool", tool_call_id: "t1", content: "RAW_SECRET_DUMP_ONLY_IN_TOOL_OUTPUT", meta: { summary: "Read billing.js · 40 lines" } },
      { role: "assistant", content: "Fixed the backoff timer in billing.js." },
    ] };
    const c2 = { id: "c2", title: "CSS layout polish", updated: 100, home: "/work", messages: [
      { role: "user", content: "Center the dialog", meta: { typed: "Center the dialog" } },
    ] };
    await store.save(c1);
    await store.save(c2);
    // Title match produces no redundant body snippet.
    assert.deepEqual(store.search("billing", ["c1", "c2"]), [{ id: "c1", snippet: "" }]);
    // Body / step summary match returns snippet; raw tool output is NOT indexed.
    const bodyHit = store.search("backoff", ["c1", "c2"]);
    assert.equal(bodyHit.length, 1);
    assert.equal(bodyHit[0].id, "c1");
    assert.match(bodyHit[0].snippet, /backoff/);
    assert.equal(store.search("billing.js", ["c1", "c2"]).length, 1);
    assert.deepEqual(store.search("RAW_SECRET_DUMP_ONLY_IN_TOOL_OUTPUT", ["c1", "c2"]), []);
    // Multi-term AND across title + body.
    assert.equal(store.search("billing webhook", ["c1", "c2"]).length, 1);
    assert.equal(store.search("billing dialog", ["c1", "c2"]).length, 0);
    // Saving a new message invalidates the cached search entry.
    c2.messages.push({ role: "assistant", content: "Added flexbox centering for modal." });
    await store.save(c2);
    assert.equal(store.search("flexbox", ["c1", "c2"])[0]?.id, "c2");
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("serializeChat produces identical JSON and bodyOf hash in a single pass across compaction states", () => {
  const { serializeChat, bodyOf } = require("../src/store.js");
  const samples = [
    { id: "c1", title: "No compaction", messages: [{ role: "user", content: "hi" }] },
    { id: "c2", title: "Null compaction", compaction: null, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hey" }] },
    { id: "c3", title: "With compaction", effort: "high", compaction: { through: 2, summary: "Recap." }, messages: [{ role: "user", content: "a" }, { role: "tool", tool_call_id: "1", content: "x".repeat(5000) }] },
    { messages: [{ role: "user", content: "only messages" }] },
  ];
  for (const chat of samples) {
    const { text, body } = serializeChat(chat);
    assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(chat)));
    assert.equal(body, bodyOf(chat));
  }
});

test("Phase 4 store: searchAsync cancels obsolete queries, remove evicts searchIndex, and cache respects pinnedIds", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-p4-"));
  try {
    const store = new ChatStore(folder, { homes: () => ["/work"], homeOf: () => "/work" });
    for (let i = 0; i < 30; i++) {
      await store.save({
        id: `chat${i}`,
        title: `Topic ${i}`,
        updated: 1000 + i,
        home: "/work",
        messages: [{ role: "user", content: i === 2 ? "needle-old-chat" : `msg ${i}`, meta: { typed: i === 2 ? "needle-old-chat" : `msg ${i}` } }],
      });
    }
    const ids = Array.from({ length: 30 }, (_, i) => `chat${i}`);
    const hits = await store.searchAsync("needle-old-chat", ids);
    assert.deepEqual(hits.map((h) => h.id), ["chat2"]);

    // Cancellation stops async search immediately.
    let checks = 0;
    const cancelled = await store.searchAsync("topic", ids, { isCancelled: () => ++checks > 2 });
    assert.deepEqual(cancelled, []);

    // Removing a chat also evicts its searchIndex entry.
    store.remove("chat2");
    assert.equal(store.searchIndex.has("chat2"), false);

    // Cache stays bounded (<=24) while never evicting pinnedIds.
    store.pinnedIds = () => ["chat0"];
    for (let i = 0; i < 30; i++) if (i !== 2) store.load(`chat${i}`);
    assert.ok(store.cache.size <= 25, `expected bounded cache, got ${store.cache.size}`);
    assert.equal(store.cache.has("chat0"), true, "pinned active chat stays cached");
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
