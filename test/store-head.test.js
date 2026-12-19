// @ts-check
"use strict";
// The chat list reads each file's start, before its messages, and the whole file whenever the start isn't plainly
// what serializeChat writes. What it lists is the same either way.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore, serializeChat } = require("../src/store.js");

/** A window over the folder that counts the whole-file reads its list makes. @param {string} top */
function counted(top) {
  const store = new ChatStore(top);
  /** @type {string[]} */
  const reads = [];
  const read = store.read.bind(store);
  store.read = (/** @type {string} */ id) => { reads.push(id); return read(id); };
  return { store, reads };
}

/** Long enough that its messages run well past the first read. @param {number} turns */
const turns = (turns) => Array.from({ length: turns }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ` + "x".repeat(2000) }));
const current = (/** @type {string} */ id, /** @type {any} */ more = {}) =>
  ({ id, title: id, created: 1, updated: 5, home: "C:\\work", usage: { tokens: 3 }, messages: turns(60), compaction: null, ...more });
const file = (/** @type {string} */ top, /** @type {string} */ id) => path.join(top, "chats", id + ".json");
const write = (/** @type {string} */ top, /** @type {string} */ id, /** @type {string | Buffer} */ text) => fs.writeFileSync(file(top, id), text);
/** What a list entry is made from a whole chat, as it was before. @param {any} chat */
const entry = (chat) => ({ id: chat.id, title: chat.title, updated: chat.updated, pinned: !!chat.pinned, archived: !!chat.archived,
  home: chat.home ?? "", project: typeof chat.project === "string" ? chat.project : "" });
const listed = (/** @type {ChatStore} */ store, /** @type {string} */ id) => store.all().find((summary) => summary.id === id);

function folder() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-head-"));
  fs.mkdirSync(path.join(top, "chats"), { recursive: true });
  return top;
}

test("saved chats are listed from the start of their files, without reading their messages", async () => {
  const top = folder();
  try {
    const writer = new ChatStore(top);
    const chats = [
      current("plain1"),
      current("pinned1", { pinned: true, archived: true, project: "C:\\proj", updated: 9, model: "model-a", notes: "keep going" }),
      current("summed1", { compaction: { summary: "Earlier: \"messages\": [ ] }", upTo: 4 }, updated: 7 }),
      current("nohome1", { home: "" }),
    ];
    for (const chat of chats) await writer.save(structuredClone(chat));
    const { store, reads } = counted(top);
    for (const chat of chats) assert.deepEqual(listed(store, chat.id), entry(chat), chat.id);
    assert.deepEqual(reads, [], "no file was read whole");
    // A summary long enough that its start is beyond the first look at the end.
    const long = current("long2", { compaction: { through: 30, summary: "s".repeat(60_000) } });
    write(top, "long2", serializeChat(long).text);
    store.listed = null;
    assert.deepEqual(listed(store, "long2"), entry(long));
    assert.deepEqual(reads, []);
    // Too long to look for at all, or a chat written with no compaction field (nothing tells it ended): read whole.
    const huge = current("huge1", { compaction: { through: 30, summary: "s".repeat(200_000) } });
    write(top, "huge1", serializeChat(huge).text);
    const bare = current("bare1");
    delete bare.compaction;
    write(top, "bare1", serializeChat(bare).text);
    store.listed = null;
    assert.deepEqual(listed(store, "huge1"), entry(huge));
    assert.deepEqual(listed(store, "bare1"), entry(bare));
    assert.deepEqual(reads.sort(), ["bare1", "huge1"]);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("a chat written by 0.3.26 or earlier (usage and home after its messages) is read whole, with its pin, archive and project", () => {
  const top = folder();
  try {
    // How those versions built and saved a chat: newChat's order, then whatever was set on it later, as JSON.stringify.
    const legacy = /** @type {any} */ ({ id: "old1", title: "Old chat", created: 1, updated: 4, messages: turns(3), compaction: null, usage: { tokens: 0 } });
    legacy.home = "C:\\work";
    legacy.pinned = true;
    legacy.archived = true;
    legacy.project = "C:\\proj";
    write(top, "old1", JSON.stringify(legacy));
    // A fork in those versions: the same order, spread.
    const fork = { ...legacy, id: "old2", title: "Old chat (fork)", usage: { tokens: 0 }, titleSource: "user" };
    write(top, "old2", JSON.stringify(fork));
    // Home before the messages but usage after: still not what serializeChat writes.
    write(top, "old3", JSON.stringify({ id: "old3", title: "t", home: "C:\\work", updated: 2, messages: [], compaction: null, usage: {}, pinned: true }));
    const { store, reads } = counted(top);
    assert.deepEqual(listed(store, "old1"), entry(legacy));
    assert.deepEqual(listed(store, "old2"), entry(fork));
    assert.equal(listed(store, "old3")?.pinned, true, "a pin set after the messages is kept");
    assert.deepEqual(reads.sort(), ["old1", "old2", "old3"]);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("a title with quotes, backslashes, braces and \"messages\": in it is read from the start exactly", () => {
  const top = folder();
  try {
    const titles = [
      'Fix "messages": [1] {a} in C:\\path\\ now',
      'ends in a backslash \\',
      '\\"messages\\":[',
      '","messages":[],"x":"',
      'é ✓ 😀 ü — "q"',
    ];
    const chats = titles.map((title, i) => current("title" + i, { title }));
    // Outer fields that hold "messages" a level down, and one long enough (in multi-byte characters) that the start
    // is read in more than one piece.
    chats.push(current("nested1", { assist: { messages: 3, fields: { "messages": [1] } }, notes: "ü😀\"messages\":[".repeat(2500) }));
    for (const chat of chats) write(top, chat.id, serializeChat(chat).text);
    const { store, reads } = counted(top);
    for (const chat of chats) assert.deepEqual(listed(store, chat.id), entry(chat), chat.title.slice(0, 40));
    assert.deepEqual(reads, []);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("the copy kept when two windows both added turns is listed from its start", async () => {
  const top = folder();
  try {
    const a = new ChatStore(top);
    const b = new ChatStore(top);
    const mine = { id: "shared1", title: "Fix the build", created: 1, updated: 1, messages: [{ role: "user", content: "one" }], compaction: null, usage: { tokens: 0 } };
    await a.save(mine);
    const theirs = /** @type {any} */ (b.load("shared1"));
    mine.messages.push({ role: "user", content: "asked in the first window" });
    await a.save(mine);
    theirs.messages.push({ role: "user", content: "asked in the second window" });
    await b.save(theirs);
    const names = fs.readdirSync(path.join(top, "chats")).filter((name) => name !== "shared1.json");
    assert.equal(names.length, 1, "one copy");
    const copy = JSON.parse(fs.readFileSync(path.join(top, "chats", names[0]), "utf8"));
    const { store, reads } = counted(top);
    assert.deepEqual(listed(store, copy.id), entry(copy));
    assert.equal(listed(store, copy.id)?.title, "Fix the build (from another window)");
    assert.deepEqual(listed(store, "shared1"), entry(JSON.parse(fs.readFileSync(file(top, "shared1"), "utf8"))));
    assert.deepEqual(reads, []);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("a file cut short is left out of the list, as before, wherever it was cut", async () => {
  const top = folder();
  try {
    const whole = serializeChat(current("cut0")).text;
    const at = whole.indexOf('"messages":[');
    const cuts = {
      inMessages: whole.slice(0, at + 30_000),
      atMessages: whole.slice(0, at + '"messages":['.length),
      afterAMessage: whole.slice(0, whole.indexOf("},", at) + 1), // ends with a brace, as a whole one might
      afterAnArray: serializeChat(current("cut0", { messages: [{ role: "assistant", content: "", tool_calls: [{ id: "c1" }] }, ...turns(2)] })).text
        .replace(/("tool_calls":\[\{"id":"c1"\}\]\}).*$/s, "$1"), // ends in ]}, as a chat with no compaction does
      inCompaction: (() => { const t = serializeChat(current("cut0", { compaction: { through: 2, summary: "s".repeat(9000) } })).text; return t.slice(0, t.length - 3000); })(),
      compactionNoEnd: whole.slice(0, -1), // the last brace lost
      inHead: whole.slice(0, 20),
      empty: "",
      zeroed: Buffer.concat([Buffer.from(whole.slice(0, at + 5000)), Buffer.alloc(4096)]), // what a sync client leaves
    };
    for (const [name, text] of Object.entries(cuts)) {
      write(top, "cut0", text);
      const { store, reads } = counted(top);
      assert.equal(listed(store, "cut0"), undefined, name);
      assert.deepEqual(reads, ["cut0"], `${name}: the whole file was tried`);
    }
    // The window that has the chat open keeps listing its own copy, as before.
    const own = new ChatStore(top);
    await own.save(current("cut1", { title: "Open here" }));
    own.load("cut1");
    const text = fs.readFileSync(file(top, "cut1"), "utf8");
    write(top, "cut1", text.slice(0, text.length - 4000));
    own.listed = null;
    assert.equal(listed(own, "cut1")?.title, "Open here");
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});

test("anything else unusual is read whole, and listed as it was before", () => {
  const top = folder();
  try {
    const cases = {
      // Named for one chat, holding another: listed by what it holds, as before.
      named: { id: "named1", text: serializeChat(current("other1")).text, entry: entry(current("other1")) },
      noUsage: { id: "nouse1", text: serializeChat((({ usage, ...rest }) => rest)(current("nouse1"))).text, entry: entry(current("nouse1")) },
      noHome: { id: "nohome2", text: serializeChat((({ home, ...rest }) => rest)(current("nohome2"))).text, entry: entry({ ...current("nohome2"), home: undefined }) },
      usageList: { id: "uselist1", text: serializeChat(current("uselist1", { usage: [] })).text, entry: entry(current("uselist1")) },
      longStart: { id: "long1", text: serializeChat(current("long1", { notes: "n".repeat(300_000) })).text, entry: entry(current("long1")) },
      pretty: { id: "pretty1", text: JSON.stringify(JSON.parse(serializeChat(current("pretty1")).text), null, 2), entry: entry(current("pretty1")) },
      trailingLine: { id: "line1", text: serializeChat(current("line1")).text + "\r\n", entry: entry(current("line1")) },
      notAList: { id: "obj1", text: serializeChat(current("obj1", { messages: { 0: "hi" } })).text, entry: undefined },
      anArray: { id: "arr1", text: JSON.stringify([current("arr1")]), entry: undefined },
      marked: { id: "bom1", text: "\uFEFF" + serializeChat(current("bom1")).text, entry: undefined },
      messagesFirst: { id: "first1", text: JSON.stringify({ messages: [], id: "first1", home: "", usage: {}, title: "t", updated: 1 }), entry: entry({ id: "first1", home: "", title: "t", updated: 1 }) },
    };
    for (const [name, { id, text }] of Object.entries(cases)) write(top, id, text);
    const { store, reads } = counted(top);
    for (const [name, { id, entry: wanted }] of Object.entries(cases)) {
      const found = store.all().find((summary) => summary.id === (name === "named" ? "other1" : id));
      assert.deepEqual(found, wanted, name);
    }
    // The trailing line break passes the end check but nothing else differs: it is read from its start.
    assert.deepEqual(reads.sort(), Object.entries(cases).filter(([name]) => name !== "trailingLine").map(([, { id }]) => id).sort());
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});
