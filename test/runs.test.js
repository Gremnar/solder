// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { PathLock, RunRegistry, normalizeLockPath, pathsOverlap } = require("../src/runs.js");
const { CacheDiscount } = require("../src/engine.js");

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

test("PathLock serializes identical and ancestor/descendant paths while running disjoint paths concurrently", async () => {
  const lock = new PathLock();
  const root = path.resolve("repo-lock-test");
  const fileA = path.join(root, "dir", "a.js");
  const fileB = path.join(root, "other", "b.js");
  const dir = path.join(root, "dir");

  const events = [];
  let inDir = 0;
  let maxInDir = 0;
  let overlapDisjoint = false;
  let aActive = false;

  await Promise.all([
    lock.withPaths([fileA], async () => {
      aActive = true;
      inDir++; maxInDir = Math.max(maxInDir, inDir);
      events.push("a:start");
      await tick(35);
      events.push("a:end");
      inDir--;
      aActive = false;
    }),
    lock.withPaths([fileB], async () => {
      await tick(5);
      if (aActive) overlapDisjoint = true;
      events.push("b");
    }),
    lock.withPaths([dir], async () => {
      inDir++; maxInDir = Math.max(maxInDir, inDir);
      events.push("dir:start");
      await tick(10);
      events.push("dir:end");
      inDir--;
    }),
  ]);

  assert.equal(maxInDir, 1, `expected ancestor dir and child file not to overlap: ${events.join(", ")}`);
  assert.equal(overlapDisjoint, true, "expected unrelated paths to execute concurrently");
  assert.ok(events.indexOf("a:end") < events.indexOf("dir:start"));
});

test("PathLock handles opposite-direction two-path moves without deadlocking and releases on throw", async () => {
  const lock = new PathLock();
  const root = path.resolve("repo-move-test");
  const a = path.join(root, "a.txt");
  const b = path.join(root, "b.txt");
  const trace = [];

  await assert.rejects(
    lock.withPaths([a, b], async () => {
      trace.push("ab:throw");
      await tick(10);
      throw new Error("boom");
    }),
    /boom/,
  );

  await Promise.all([
    lock.withPaths([a, b], async () => {
      trace.push("ab:start");
      await tick(20);
      trace.push("ab:end");
    }),
    lock.withPaths([b, a], async () => {
      trace.push("ba:start");
      await tick(10);
      trace.push("ba:end");
    }),
  ]);

  assert.deepEqual(trace, ["ab:throw", "ab:start", "ab:end", "ba:start", "ba:end"]);
  assert.equal(pathsOverlap(normalizeLockPath(path.join(root, "ab")), normalizeLockPath(path.join(root, "a"))), false);
});

test("RunRegistry enforces maxRuns on Tool-lane runs only, lets Assist run uncapped, and flags billed overlap", () => {
  const runs = new RunRegistry({ maxRuns: 4 });
  const stopped = [];
  const makeEngine = (id) => ({ stop: () => stopped.push(id) });

  const t1 = runs.add({ id: "t1", chat: { id: "t1" }, engine: makeEngine("t1"), tools: {}, counted: true });
  assert.equal(t1.billedOverlap, false);
  const a1 = runs.add({ id: "a1", chat: { id: "a1" }, engine: makeEngine("a1"), tools: {}, counted: false });
  assert.equal(t1.billedOverlap, false, "an Assist run must not mark a sole Tool run as billed-overlapped");
  assert.equal(a1.billedOverlap, false);
  assert.equal(runs.countedSize(), 1);
  assert.equal(runs.size, 2);

  const t2 = runs.add({ id: "t2", chat: { id: "t2" }, engine: makeEngine("t2"), tools: {}, counted: true });
  assert.equal(t1.billedOverlap, true);
  assert.equal(t2.billedOverlap, true);
  runs.add({ id: "t3", chat: { id: "t3" }, engine: makeEngine("t3"), tools: {}, counted: true });
  runs.add({ id: "t4", chat: { id: "t4" }, engine: makeEngine("t4"), tools: {}, counted: true });

  assert.equal(runs.canStart("t5", true), false, "fifth Tool-lane run is refused at maxRuns=4");
  assert.throws(() => runs.add({ id: "t5", chat: { id: "t5" }, engine: makeEngine("t5"), tools: {}, counted: true }), /At most 4/);
  assert.equal(runs.canStart("a2", false), true, "Assist runs do not count toward the Tool-lane concurrency cap");
  runs.add({ id: "a2", chat: { id: "a2" }, engine: makeEngine("a2"), tools: {}, counted: false });
  assert.equal(runs.canStart("a2", false), false, "the same chat cannot run twice at once");

  assert.equal(runs.delete("t1", { wrong: true }), false, "delete with mismatched entry keeps the newer run");
  assert.equal(runs.delete("t1", t1), true);
  assert.equal(runs.canStart("t5", true), true);

  runs.stopAll();
  assert.equal(stopped.length, 5);
});

test("CacheDiscount.resetStretch drops the active streamed anchor while preserving established discount state", () => {
  const saved = { value: /** @type {"on"} */ ("on"), asOf: "2026-01-01T00:00:00Z", how: "saved", share: 0.75 };
  const discount = new CacheDiscount(saved);
  discount.record(10_000, 8_000, { bucket: "tokens", remaining: 900_000 }, 10_000);
  assert.ok(discount.anchor !== null);
  discount.resetStretch();
  assert.equal(discount.anchor, null);
  assert.deepEqual(discount.state, saved);
});

test("a blocked multi-path operation cannot be overtaken, and Stop removes its reservation immediately", async () => {
  const lock = new PathLock();
  const ac = new AbortController();
  const entered = [];
  await lock.withPaths(["a"], async () => {
    const waiting = lock.withPaths(["a", "b"], () => entered.push("ab"), ac.signal);
    const later = lock.withPaths(["b"], () => entered.push("b"));
    await Promise.resolve();
    assert.deepEqual(entered, []);
    ac.abort();
    await assert.rejects(waiting, { name: "AbortError" });
    await later;
    assert.deepEqual(entered, ["b"]);
  });
  await lock.withPaths(["a", "b"], () => entered.push("both"));
  assert.deepEqual(entered, ["b", "both"]);
});
