// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { WorkerThreads } = require("../src/worker-threads.js");

const scope = (/** @type {string} */ name, same = name) => ({
  logical: [path.resolve(name)], normalized: [path.resolve(same)], shown: [name],
});

/** @param {any} t */
function sessions(t) {
  const pool = new WorkerThreads();
  t.after(() => pool.clear());
  const parent = { id: "one", messages: /** @type {any[]} */ ([]) };
  const tools = { workerVersion: (/** @type {string} */ shown) => ({ shown, full: path.resolve(shown), stamp: "v1", bytes: 10 }) };
  const ctx = { parent, tools, bind: () => "stable", callId: "step" };
  const observe = (/** @type {any} */ a, name = "one.js") => a.observe("read_file", { path: name },
    { observed: { path: name } }, tools.workerVersion(name));
  /** @param {ReturnType<typeof scope>|null} [edit] */
  function complete(edit = null) {
    ctx.callId = "step-" + parent.messages.length;
    const a = pool.start(ctx, undefined, edit);
    assert.ok(a);
    observe(a);
    const id = a.finish({ messages: [] }, "reader", "Understand the module");
    assert.ok(id);
    parent.messages.push({ role: "tool", tool_call_id: ctx.callId, meta: { worker: id } });
    return id;
  }
  return { pool, ctx, complete, observe };
}

test("An editor must fit one pair of original path names and cannot turn into a scout", t => {
  const { pool, ctx, complete } = sessions(t);
  const root = scope("source", "target");
  root.logical.push(path.resolve("other"));
  root.normalized.push(path.resolve("elsewhere"));
  root.shown.push("other");
  const id = complete(root);
  assert.ok(pool.match(ctx, id, scope("source/a", "target/a")));
  assert.equal(pool.match(ctx, id, scope("source/a", "elsewhere/a")), null);
  assert.equal(pool.match(ctx, id, scope("source2", "target")), null);
  assert.equal(pool.match(ctx, id, null), null);
  assert.ok(!pool.roster(ctx, true, false).includes(id));
  assert.ok(pool.roster(ctx, false, false).includes(id));
});

test("A continuation is consumed once and cannot survive a revoked connection", t => {
  const { pool, ctx, complete } = sessions(t);
  const id = complete();
  assert.ok(!pool.roster(ctx, true, true).includes(id));
  assert.ok(pool.roster(ctx, true, false).includes(id));
  assert.equal(pool.match(ctx, id, scope("one.js")), null);
  const a = pool.start(ctx, id, null);
  assert.ok(a?.chat);
  assert.equal(pool.start(ctx, id, null), null);
  assert.ok(a.valid());
  pool.clear();
  assert.equal(a.valid(), false);
  assert.equal(a.finish(a.chat, "reader", "Update"), "");
  assert.equal(pool.entries.size, 0);
});

test("Per-chat and per-window bounds evict oldest completed workers", t => {
  const { pool, ctx, complete } = sessions(t);
  const first = complete(), next = complete();
  for (let i = 0; i < 5; i++) complete();
  assert.equal(pool.entries.size, 6);
  assert.equal(pool.entries.has(first), false);
  assert.equal(pool.entries.has(next), true);
  for (let i = 0; i < 19; i++) {
    ctx.parent.id = String(i);
    complete();
  }
  assert.equal(pool.entries.size, 24);
  assert.equal(pool.entries.has(next), false);
  pool.clear(ctx.parent.id);
  assert.equal(pool.entries.size, 23);
  assert.match(pool.roster(ctx, false, false), /No previous worker/);
});

for (const kind of ["empty", "changed read", "docs search", "failed operation", "too many files", "oversize"]) {
  test("No receipt for " + kind, t => {
    const { pool, ctx, observe } = sessions(t);
    const a = pool.start(ctx, undefined, null);
    assert.ok(a);
    if (kind !== "empty") observe(a);
    if (kind === "changed read") a.observe("read_file", { path: "one.js" }, { observed: { path: "one.js" } },
      { ...ctx.tools.workerVersion("one.js"), stamp: "older" });
    if (kind === "docs search") a.observe("search", { docs: true }, {}, null);
    if (kind === "failed operation") a.observe("read_file", {}, { failed: true }, null);
    if (kind === "too many files") for (let i = 0; i < 24; i++) observe(a, i + ".js");
    const chat = { messages: kind === "oversize" ? ["x".repeat(160000)] : [] };
    assert.equal(a.finish(chat, "reader", "Check"), "");
    assert.equal(pool.entries.size, 0);
  });
}

test("Workspace queries support versioned evidence without replaying stale results", t => {
  const { pool, ctx, observe } = sessions(t);
  const queries = ["search", "find_files", "symbols", "problems", "changes"];
  for (const withFile of [false, true]) {
    const a = pool.start(ctx, undefined, null);
    assert.ok(a);
    for (const name of queries) a.observe(name, {}, {}, null);
    if (withFile) observe(a);
    const messages = queries.map(name => ({ role: "tool", content: "stale query", meta: { name, keep: "stale query" } }));
    const id = a.finish({ messages }, "reader", "Review");
    if (withFile) {
      assert.ok(id);
      assert.doesNotMatch(JSON.stringify(pool.entries.get(id)?.chat), /stale query/);
      assert.ok(messages.every(m => /Rerun/.test(m.content)));
    } else assert.equal(id, "");
  }
});

test("A committed move retires only its own evidence and does not cancel the final report", t => {
  const { pool, ctx, observe, complete } = sessions(t);
  const edit = scope(".");
  const a = pool.start(ctx, complete(edit), edit);
  assert.ok(a);
  observe(a, "other.js");
  a.committed({ moved: true, from: path.resolve("one.js"), path: path.resolve("two.js") });
  assert.deepEqual([...a.files.keys()], ["other.js"]);
  assert.ok(a.valid());
  assert.equal(a.finish(a.chat, "editor", "Move"), "");
  const version = ctx.tools.workerVersion;
  ctx.tools.workerVersion = name => ({ ...version(name), stamp: "v2" });
  assert.equal(a.valid(), false);
});

for (const action of ["delete", "undo", "compact"]) {
  test("Only the affected thread is retired when earlier history changes via " + action, t => {
    const { pool, ctx, complete } = sessions(t);
    const id = complete();
    const other = complete();
    ctx.callId = "continued";
    const a = pool.start(ctx, id, null);
    assert.ok(a?.chat);
    assert.equal(a.finish(a.chat, "reader", "Follow up"), id);
    ctx.parent.messages.push({ role: "tool", tool_call_id: ctx.callId, meta: { worker: id } });
    assert.ok(pool.match(ctx, id, null));
    if (action === "delete") ctx.parent.messages.shift();
    if (action === "undo") ctx.parent.messages[0].meta.changes = [{ undone: true }];
    if (action === "compact") Object.assign(ctx.parent, { compaction: { through: 1 } });
    pool.prune(ctx.parent);
    assert.equal(pool.entries.has(id), false);
    assert.ok(pool.match(ctx, other, null));
  });
}

test("A full list budget keeps a verified map and still reports a new worker", t => {
  const { pool, ctx, complete } = sessions(t);
  const ids = Array.from({ length: 6 }, () => complete());
  const prior = new Map();
  let size = 0, held = 0;
  for (let i = 0; i < 35; i++) {
    ctx.parent.messages.push({ role: "user", content: "Task " + i });
    prior.clear();
    const text = pool.roster(ctx, false, false, prior);
    assert.equal([...prior.values()].join("").length, size);
    size += text.length;
    assert.ok(size <= 16_000);
    if (!text) {
      held++;
      const latest = prior.get(Math.max(...prior.keys()));
      for (const id of ids) assert.ok(latest.includes(id));
    }
    const id = ids[i % ids.length];
    ctx.callId = "return-" + i;
    const a = pool.start(ctx, id, null);
    assert.ok(a?.chat);
    assert.equal(a.finish(a.chat, "reader", "Round " + i + " on the module"), id);
    ctx.parent.messages.push({ role: "tool", tool_call_id: ctx.callId, meta: { worker: id } });
  }
  assert.ok(held > 5);
  const added = complete();
  const evicted = ids.find(id => !pool.entries.has(id));
  assert.ok(evicted);
  ctx.parent.messages.push({ role: "user", content: "New assignment" });
  prior.clear();
  const fresh = pool.roster(ctx, false, false, prior);
  assert.ok(fresh.includes(added));
  assert.ok(!(fresh + [...prior.values()].join("")).includes(evicted));
});

test("Removing an unrelated last turn preserves earlier eligible lists only", t => {
  const { pool, ctx, complete } = sessions(t);
  const id = complete();
  const prior = new Map();
  ctx.parent.messages.push({ role: "user", content: "Check" });
  const first = pool.roster(ctx, false, false, prior);
  assert.ok(first.includes(id));
  const index = ctx.parent.messages.length;
  ctx.parent.messages.push({ role: "user", content: "Later" });
  pool.roster(ctx, false, false, new Map());
  ctx.parent.messages.splice(index);
  pool.prune(ctx.parent, index);
  ctx.parent.messages.push({ role: "user", content: "A different task" });
  prior.clear();
  assert.equal(pool.roster(ctx, false, false, prior), "");
  assert.deepEqual([...prior], [[1, first]]);
});

test("A new pair joining a full list budget gets one durable update without evicting a worker", t => {
  const { pool, ctx, complete } = sessions(t);
  const ids = Array.from({ length: 4 }, () => complete());
  const prior = new Map();
  let saturated = false;
  for (let i = 0; i < 50; i++) {
    ctx.parent.messages.push({ role: "user", content: "Pass " + i });
    prior.clear();
    if (!pool.roster(ctx, false, false, prior)) { saturated = true; break; }
    const id = ids[i % ids.length];
    ctx.callId = "step-" + ctx.parent.messages.length;
    const a = pool.start(ctx, id, null);
    assert.ok(a?.chat);
    assert.equal(a.finish(a.chat, "reader", "Iteration " + i), id);
    ctx.parent.messages.push({ role: "tool", tool_call_id: ctx.callId, meta: { worker: id } });
  }
  assert.ok(saturated);
  const first = Math.min(...prior.keys()), oldest = prior.get(first);
  ids.push(complete(), complete());
  const at = ctx.parent.messages.length;
  ctx.parent.messages.push({ role: "user", content: "All six" });
  prior.clear();
  const update = pool.roster(ctx, false, false, prior);
  for (const id of ids) assert.ok(update.includes(id));
  assert.equal(prior.get(first), oldest);
  const expected = new Map(prior);
  expected.set(at, update);
  for (let step = 0; step < 5; step++) {
    ctx.parent.messages.push({ role: "user", content: "Next " + step });
    prior.clear();
    assert.equal(pool.roster(ctx, false, false, prior), "");
    assert.deepEqual(prior, expected);
    assert.ok([...prior.values()].join("").length <= 16_000);
  }
});
