// @ts-check
"use strict";
// Every way of not getting a chat's lock waits a bounded time between tries, gives up at the deadline, and says why.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const tempFolder = require("./temp-folder.js");
const path = require("node:path");
const { ChatStore, acquireFileLock } = require("../src/store.js");

const fresh = () => tempFolder("solder-lock-");
const denied = (/** @type {string} */ code) => Object.assign(new Error(code + ": injected"), { code });

/** A lock file another process left long ago (its age makes it stale). @param {string} lock */
function staleLock(lock) {
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: "old", at: 1 }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
}

/**
 * Replace one fs.promises function for files ending in `suffix` while `fault()` is true, counting the calls it fails.
 * @param {"rm" | "stat" | "open" | "readFile"} name @param {string} suffix @param {() => any} fault
 */
function inject(name, suffix, fault) {
  const real = /** @type {any} */ (fs.promises)[name];
  const state = { attempts: 0, restore() { /** @type {any} */ (fs.promises)[name] = real; } };
  /** @type {any} */ (fs.promises)[name] = async (/** @type {any} */ file, /** @type {any[]} */ ...rest) => {
    const error = String(file).endsWith(suffix) ? fault() : null;
    if (error) { state.attempts++; throw error; }
    return real.call(fs.promises, file, ...rest);
  };
  return state;
}

test("a stale lock that can't be removed: bounded tries, a timeout near the deadline naming the I/O error", async () => {
  const lock = path.join(fresh(), "a1.json.lock");
  staleLock(lock);
  const rm = inject("rm", ".lock", () => denied("EPERM"));
  try {
    const began = Date.now();
    await assert.rejects(acquireFileLock(lock.slice(0, -5), { waitMs: 250 }), (/** @type {any} */ error) => {
      assert.equal(error.code, "EBUSY");
      assert.match(error.message, /EPERM/);
      assert.equal(error.cause?.code, "EPERM");
      return true;
    });
    const took = Date.now() - began;
    assert.ok(took >= 240 && took < 1500, `gave up at the deadline (${took} ms)`);
    assert.ok(rm.attempts >= 2 && rm.attempts <= 30, `bounded tries (${rm.attempts})`);
  } finally { rm.restore(); }
  assert.ok(fs.existsSync(lock), "the other lock is left as it was");
});

test("a lock that keeps vanishing between open and stat is retried quickly a few times, then with waits", async () => {
  const target = path.join(fresh(), "a1.json");
  fs.writeFileSync(target + ".lock", "{}");
  const stat = inject("stat", ".lock", () => denied("ENOENT"));
  try {
    const began = Date.now();
    await assert.rejects(acquireFileLock(target, { waitMs: 200 }), (/** @type {any} */ error) => error.code === "EBUSY");
    assert.ok(Date.now() - began < 1500);
    // Three quick tries then a wait, over 200 ms: a few dozen at most (before, thousands).
    assert.ok(stat.attempts <= 60, `bounded tries (${stat.attempts})`);
  } finally { stat.restore(); }
});

test("a lock that can't be looked at (stat denied) waits and times out with that error", async () => {
  const target = path.join(fresh(), "a1.json");
  fs.writeFileSync(target + ".lock", "{}");
  const stat = inject("stat", ".lock", () => denied("EACCES"));
  try {
    await assert.rejects(acquireFileLock(target, { waitMs: 200 }), (/** @type {any} */ error) => error.code === "EBUSY" && /EACCES/.test(error.message));
    assert.ok(stat.attempts <= 40, `bounded tries (${stat.attempts})`);
  } finally { stat.restore(); }
});

test("a lock that can't be created for a moment (EPERM on open) is tried again; a lasting one times out naming it", async () => {
  const target = path.join(fresh(), "a1.json");
  let fail = 3;
  const open = inject("open", ".lock", () => (fail-- > 0 ? denied("EPERM") : null));
  try {
    const release = await acquireFileLock(target, { waitMs: 1000 });
    assert.ok(fs.existsSync(target + ".lock"));
    release();
    assert.ok(!fs.existsSync(target + ".lock"));
  } finally { open.restore(); }
  const lasting = inject("open", ".lock", () => denied("EPERM"));
  try {
    await assert.rejects(acquireFileLock(target, { waitMs: 200 }), (/** @type {any} */ error) => error.code === "EBUSY" && error.cause?.code === "EPERM");
    assert.ok(lasting.attempts <= 30, `bounded tries (${lasting.attempts})`);
  } finally { lasting.restore(); }
  // Anything else (a folder that isn't there) is reported at once.
  await assert.rejects(acquireFileLock(path.join(fresh(), "missing", "a1.json"), { waitMs: 5000 }), (/** @type {any} */ error) => error.code === "ENOENT");
});

test("a save blocked by a stale lock that can't be removed fails near the deadline, leaves the file, and saves once it can", async () => {
  const store = new ChatStore(fresh());
  const chat = { id: "a1", title: "test", created: 1, updated: 1, compaction: null, usage: { tokens: 0 }, messages: [{ role: "user", content: "first" }] };
  await store.save(chat);
  const file = store.file("a1");
  const before = fs.readFileSync(file, "utf8");
  staleLock(file + ".lock");
  const rm = inject("rm", ".lock", () => denied("EPERM"));
  chat.messages.push({ role: "assistant", content: "second" });
  const began = Date.now();
  try {
    await assert.rejects(store.save(chat), (/** @type {any} */ error) => error.code === "EBUSY" && /EPERM/.test(error.message));
  } finally { rm.restore(); }
  const took = Date.now() - began;
  assert.ok(took >= 2900 && took < 6000, `failed at the deadline (${took} ms)`);
  assert.ok(rm.attempts <= 200, `bounded tries (${rm.attempts})`);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the file is unchanged");
  await store.save(chat);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).messages.at(-1).content, "second");
  assert.ok(!fs.existsSync(file + ".lock"));
});

test("#17: ChatStore.remove recovers a stale lock with existing semantics while protecting an active writer", async () => {
  const { spawn } = require("node:child_process");
  const dir = fresh();
  const store = new ChatStore(dir);
  const chat = { id: "d1", title: "del", created: 1, updated: 1, compaction: null, usage: { tokens: 0 }, messages: [{ role: "user", content: "first" }] };
  await store.save(chat);
  const file = store.file("d1");
  const lock = file + ".lock";

  // 1. Stale 30s-old lock from a dead process: recovered and chat deleted.
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: "dead", at: Date.now() - 30_000 }));
  const old = new Date(Date.now() - 30_000);
  fs.utimesSync(lock, old, old);
  const rev = store.revision(store.load("d1"));
  assert.equal(store.remove("d1", { revision: rev }), true);
  assert.ok(!fs.existsSync(file), "chat deleted after stale lock recovery");
  assert.ok(!fs.existsSync(lock), "lock cleaned up after delete");

  // 2. Active writer in another live process (even with a 30s-old mtime): NEVER inferred abandoned from age alone.
  const chat2 = { id: "d2", title: "live", created: 1, updated: 1, compaction: null, usage: { tokens: 0 }, messages: [{ role: "user", content: "keep" }] };
  await store.save(chat2);
  const file2 = store.file("d2");
  const lock2 = file2 + ".lock";
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore", windowsHide: true });
  try {
    assert.ok(child.pid);
    const livePayload = JSON.stringify({ pid: child.pid, token: "live-writer", at: Date.now() - 30_000 });
    fs.writeFileSync(lock2, livePayload);
    fs.utimesSync(lock2, old, old);
    assert.equal(store.remove("d2"), false, "delete refuses while another live process holds the lock");
    assert.ok(fs.existsSync(file2), "chat file preserved");
    assert.equal(fs.readFileSync(lock2, "utf8"), livePayload, "active writer's lock preserved untouched");
  } finally {
    child.kill();
    await new Promise((r) => child.once("exit", r));
  }

  // Once that process exits, the same leftover lock is dead and remove() recovers it.
  assert.equal(store.remove("d2"), true, "delete recovers once writer process has exited");
  assert.ok(!fs.existsSync(file2));
  assert.ok(!fs.existsSync(lock2));
});
