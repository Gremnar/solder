// @ts-check
"use strict";
// A chat file another window rewrote with the same size and time (a coarse or time-keeping file system) is still
// told apart by its contents before this window saves over it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/store.js");

const make = () => ({ id: "a1", title: "test", created: 1, updated: 1, compaction: null, usage: { tokens: 0 },
  messages: [{ role: "user", content: "first" }, { role: "assistant", content: "reply" }] });
const FIXED = new Date("2026-01-01T00:00:00Z");

/**
 * Window D holds the chat as saved; window E then changes one word to another of the same length and the file's
 * time is put back, so its stamp is what D last saw.
 */
async function sameStampEdit() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-stamp-"));
  const first = new ChatStore(top);
  await first.save(make());
  const file = first.file("a1");
  fs.utimesSync(file, FIXED, FIXED);
  const d = new ChatStore(top);
  const stale = d.load("a1");
  const e = new ChatStore(top);
  const edit = e.load("a1");
  edit.messages[0].content = "other";
  await e.save(edit);
  fs.utimesSync(file, FIXED, FIXED);
  assert.equal(d.known.get("a1")?.stamp, `${fs.statSync(file).mtimeMs}:${fs.statSync(file).size}`, "the stamps match");
  const onDisk = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const copies = () => fs.readdirSync(d.folder).filter((n) => n.endsWith(".json") && n !== "a1.json")
    .map((n) => JSON.parse(fs.readFileSync(path.join(d.folder, n), "utf8")));
  return { d, stale, file, onDisk, copies };
}

test("a pin from a window whose copy is behind keeps the other window's edit (same stamp)", async () => {
  const { d, stale, onDisk, copies } = await sameStampEdit();
  stale.pinned = true;
  await d.save(stale);
  assert.equal(onDisk().messages[0].content, "other", "the other window's edit survives");
  assert.equal(onDisk().pinned, true, "and the pin is kept");
  assert.equal(stale.messages[0].content, "other", "the window's own object has the edit too");
  assert.deepEqual(copies(), []);
});

test("emptying a chat whose file changed under the same stamp keeps the other window's turns as a copy", async () => {
  const { d, stale, file, copies } = await sameStampEdit();
  stale.messages = [];
  await d.save(stale);
  assert.ok(!fs.existsSync(file), "this window's empty chat has no file");
  const kept = copies();
  assert.equal(kept.length, 1, "the other window's revision is kept");
  assert.equal(kept[0].messages[0].content, "other");
  assert.match(kept[0].title, /from another window/);
});

test("turns added in both windows under the same stamp are both kept", async () => {
  const { d, stale, onDisk, copies } = await sameStampEdit();
  stale.messages.push({ role: "user", content: "mine" });
  await d.save(stale);
  assert.equal(onDisk().messages.at(-1).content, "mine");
  assert.equal(onDisk().messages[0].content, "first");
  const kept = copies();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].messages[0].content, "other", "the other window's turns are a copy");
});

test("ordinary checkpoints with an unchanged file still save at once, with no copies", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-stamp-"));
  const store = new ChatStore(top);
  const chat = make();
  await store.save(chat);
  const file = store.file("a1");
  for (let step = 0; step < 3; step++) {
    fs.utimesSync(file, FIXED, FIXED);
    store.known.get("a1").stamp = `${fs.statSync(file).mtimeMs}:${fs.statSync(file).size}`;
    chat.messages.push({ role: "assistant", content: "step " + step });
    await store.save(chat);
  }
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.messages.slice(2).map((/** @type {any} */ m) => m.content), ["step 0", "step 1", "step 2"]);
  assert.deepEqual(fs.readdirSync(store.folder).filter((n) => n.endsWith(".json")), ["a1.json"]);
});
