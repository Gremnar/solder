// @ts-check
"use strict";
// Chats from a workspace's own storage (0.1.3 and before) are marked moved only once every one of them is safely in
// the store; a copy that fails is tried again; a chat already in the store is never written over.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore, adoptChats } = require("../src/store.js");

const chat = (/** @type {string} */ id, /** @type {any} */ more = {}) =>
  ({ id, title: "chat " + id, created: 1, updated: 1, compaction: null, usage: { tokens: 0 }, messages: [{ role: "user", content: "hi " + id }], ...more });

function setup() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-adopt-"));
  const old = path.join(top, "workspace-storage");
  const from = path.join(old, "chats");
  fs.mkdirSync(from, { recursive: true });
  fs.writeFileSync(path.join(from, "a1.json"), JSON.stringify(chat("a1")));
  fs.writeFileSync(path.join(from, "b2.json"), JSON.stringify(chat("b2")));
  const store = new ChatStore(path.join(top, "global"), { homes: () => ["S:\\repo"] });
  const marker = path.join(from, "moved.txt");
  const leftovers = () => fs.readdirSync(store.folder).filter((n) => n.endsWith(".tmp"));
  return { old, from, store, marker, leftovers };
}

/** Make fs[name] throw `error` for paths matching `match`, until restored. @param {"writeFileSync"|"readFileSync"|"linkSync"|"renameSync"} name */
function inject(name, /** @type {(p: string) => boolean} */ match, /** @type {() => any} */ error) {
  const real = /** @type {any} */ (fs)[name];
  /** @type {any} */ (fs)[name] = function (/** @type {any} */ file, /** @type {any[]} */ ...rest) {
    if (match(String(file))) { const e = error(); if (e) throw e; }
    return real.call(fs, file, ...rest);
  };
  return () => { /** @type {any} */ (fs)[name] = real; };
}
const code = (/** @type {string} */ c) => Object.assign(new Error(c + ": injected"), { code: c });

test("a copy that can't be written: no marker, the old file stays, and the next start copies it", () => {
  const { old, from, store, marker, leftovers } = setup();
  const restore = inject("writeFileSync", (p) => p.includes(`${path.sep}global${path.sep}`) && p.includes("a1.json"), () => code("EIO"));
  try { assert.equal(adoptChats(old, store, "S:\\repo"), 1, "the other chat is copied"); } finally { restore(); }
  assert.ok(!fs.existsSync(marker), "not marked moved");
  assert.ok(fs.existsSync(path.join(from, "a1.json")));
  assert.ok(!fs.existsSync(store.file("a1")));
  assert.deepEqual(leftovers(), []);
  assert.equal(adoptChats(old, store, "S:\\repo"), 1, "retried");
  assert.equal(JSON.parse(fs.readFileSync(store.file("a1"), "utf8")).home, "S:\\repo");
  assert.ok(fs.existsSync(marker), "marked once all are in");
  assert.equal(adoptChats(old, store, "S:\\repo"), 0);
});

test("a full disk partway through a copy leaves no partial chat and no marker", () => {
  const { old, store, marker, leftovers } = setup();
  const real = fs.writeFileSync;
  const restore = inject("writeFileSync", (p) => p.includes(`${path.sep}global${path.sep}`), () => null);
  // Write half, then fail, as a full disk does.
  /** @type {any} */ (fs).writeFileSync = function (/** @type {any} */ file, /** @type {any} */ data, /** @type {any[]} */ ...rest) {
    if (String(file).includes(`${path.sep}global${path.sep}`) && String(file).includes("b2.json")) {
      real.call(fs, file, String(data).slice(0, 10), ...rest);
      throw code("ENOSPC");
    }
    return real.call(fs, file, data, ...rest);
  };
  try { adoptChats(old, store, "S:\\repo"); } finally { /** @type {any} */ (fs).writeFileSync = real; restore(); }
  assert.ok(!fs.existsSync(store.file("b2")), "no half-written chat in the store");
  assert.deepEqual(leftovers(), []);
  assert.ok(!fs.existsSync(marker));
  adoptChats(old, store, "S:\\repo");
  assert.equal(JSON.parse(fs.readFileSync(store.file("b2"), "utf8")).id, "b2");
  assert.ok(fs.existsSync(marker));
});

test("a copy that doesn't read back the same isn't put in place", () => {
  const { old, store, marker } = setup();
  const real = fs.readFileSync;
  /** @type {any} */ (fs).readFileSync = function (/** @type {any} */ file, /** @type {any[]} */ ...rest) {
    const text = real.call(fs, file, ...rest);
    return String(file).endsWith(".tmp") && String(file).includes("a1.json") ? String(text).slice(0, -2) : text;
  };
  try { adoptChats(old, store, "S:\\repo"); } finally { /** @type {any} */ (fs).readFileSync = real; }
  assert.ok(!fs.existsSync(store.file("a1")));
  assert.ok(!fs.existsSync(marker));
});

test("a half-written chat left by an interrupted copy is replaced by a whole one, and kept aside", () => {
  const { old, store, marker } = setup();
  fs.writeFileSync(store.file("a1"), '{"id":"a1","messages":[{"role":"us');
  adoptChats(old, store, "S:\\repo");
  assert.equal(JSON.parse(fs.readFileSync(store.file("a1"), "utf8")).messages[0].content, "hi a1");
  const aside = fs.readdirSync(store.folder).filter((n) => n.startsWith("a1.json.") && n.endsWith(".unreadable"));
  assert.equal(aside.length, 1, "the unreadable file is kept, out of the list");
  assert.ok(fs.existsSync(marker));
});

test("a chat already in the store is never written over", () => {
  const { old, store, marker } = setup();
  const newer = JSON.stringify(chat("a1", { title: "newer", messages: [{ role: "user", content: "kept" }] }));
  fs.writeFileSync(store.file("a1"), newer);
  assert.equal(adoptChats(old, store, "S:\\repo"), 1);
  assert.equal(fs.readFileSync(store.file("a1"), "utf8"), newer);
  assert.ok(fs.existsSync(marker), "it counts as in");
});

test("a chat that appears in the store while it's being copied in isn't written over", () => {
  const { old, store } = setup();
  const theirs = JSON.stringify(chat("a1", { title: "theirs" }));
  const restore = inject("linkSync", (p) => p.includes("a1.json"), () => { fs.writeFileSync(store.file("a1"), theirs); return null; });
  try { adoptChats(old, store, "S:\\repo"); } finally { restore(); }
  assert.equal(fs.readFileSync(store.file("a1"), "utf8"), theirs);
});

test("where hard links aren't supported, the copy is moved in instead", () => {
  const { old, store, marker, leftovers } = setup();
  const restore = inject("linkSync", () => true, () => code("EPERM"));
  try { assert.equal(adoptChats(old, store, "S:\\repo"), 2); } finally { restore(); }
  assert.equal(JSON.parse(fs.readFileSync(store.file("a1"), "utf8")).id, "a1");
  assert.deepEqual(leftovers(), []);
  assert.ok(fs.existsSync(marker));
});

test("files that aren't chats are left out for good, and don't hold back the marker", () => {
  const { old, from, store, marker } = setup();
  fs.writeFileSync(path.join(from, "junk.json"), "not json");
  fs.writeFileSync(path.join(from, "list.json"), "[1,2]");
  fs.writeFileSync(path.join(from, "nomsgs.json"), '{"id":"x"}');
  assert.equal(adoptChats(old, store, "S:\\repo"), 2);
  assert.ok(fs.existsSync(marker));
  assert.ok(!fs.existsSync(store.file("junk")));
});
