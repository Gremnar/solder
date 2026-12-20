// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { uri, api, removeTurn, ChatStore, fixture, write, job, reply, iterative } = require("./run-fixture.js");

for (const property of ["personalNote", "visualFrame", "coordinated"]) {
  test("Carry on cannot import private worker context on a " + property + " task", async t => {
    const { ask, edits, chat, host, parents, next, engine, requests } = iterative(t);
    const [first] = await ask(edits);
    const job = { ...edits[0], task: "Write blue extra", resume: first.meta.worker };
    chat.messages.push({ role: "user", content: "Use only this turn", meta: { [property]: true } });
    assert.ok(!host.canResumeWorker(chat, job));
    next.jobs = [job];
    await engine.resume(chat);
    assert.equal(requests.length, 4);
    assert.doesNotMatch(JSON.stringify(parents.at(-1)?.messages || []), /Current workers for this chat/);
  });
}

test("A receipt released during this request's compaction is absent from the worker list", async t => {
  const { ask, edits, parents, chat, engine, requests } = iterative(t);
  const [first] = await ask(edits);
  const through = chat.messages.length;
  engine._compactIfDue = async () => {
    chat.compaction = { through, summary: "Earlier steps" };
    return "done";
  };
  await ask([{ ...edits[0], task: "Write blue extra", resume: first.meta.worker }]);
  assert.equal(requests.length, 4);
  assert.ok(!JSON.stringify(parents.at(-1).messages).includes(first.meta.worker));
});

test("A long cached chat keeps one stable worker list when no jobs change", async t => {
  const { ask, edits, parents, chat, storage } = iterative(t);
  await ask(edits);
  let previous = [];
  for (let pass = 0; pass < 12; pass++) {
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    await ask([]);
    const current = parents.at(-1).messages;
    assert.deepEqual(current.slice(0, previous.length), previous);
    assert.equal(JSON.stringify(current).split("Current workers for this chat").length, 2);
    previous = current;
  }
});

test("An identical follow-up reaches both private histories without mixing their contents", async t => {
  const { ask, reads, requests, next, seed } = iterative(t);
  seed();
  const first = await ask(reads);
  next.child = () => reply([]);
  const results = await ask(reads.map((row, i) => ({ ...row, resume: first[i].meta.worker, task: "Cite the line." })));
  assert.equal(requests.length, 6);
  assert.deepEqual(results.map((/** @type {any} */ r) => r.meta.worker), first.map((/** @type {any} */ r) => r.meta.worker));
  for (const r of requests.slice(-2)) {
    const text = JSON.stringify(r.messages);
    assert.notEqual(text.includes("Secret red"), text.includes("Secret blue"));
  }
});

test("A repeat in the same parent task shares one worker prompt cap and a new task gets a new cap", async t => {
  const { ask, panel, host, edits, chat, requests, ctx } = iterative(t);
  const first = await ask(edits);
  for (const m of first) panel.subagents.threads.entries.get(m.meta.worker).chat.workerBudget.used = 249999;
  const next = edits.map((job, i) => ({ ...job, resume: first[i].meta.worker, task: job.task + " extra" }));
  const limited = await host.runTool("delegate", next[0], { ...ctx, callId: "second-round" });
  assert.equal(limited.failed, true);
  assert.match(limited.output, /worker prompt budget/);
  assert.equal(requests.length, 4);
  assert.equal(chat.usage.subagentTokens, 44);
  const [another] = await ask([next[1]]);
  assert.equal(another.meta.failed, false);
  assert.equal(requests.length, 6);
  assert.equal(chat.usage.subagentTokens, 66);
  assert.equal(panel.subagents.threads.entries.get(first[1].meta.worker).chat.workerBudget.used, 18);
  assert.doesNotMatch(JSON.stringify(chat), /workerBudget/);
});

test("Windows accepts the worker's applied edit through another case spelling of the same file", { skip: process.platform !== "win32" }, t => {
  const { run, a } = fixture(t);
  const file = path.join(a, "Mixed.txt");
  fs.writeFileSync(file, "before");
  const version = run.tools.workerVersion("Mixed.txt");
  assert.ok(version);
  /** @type {any[]} */ (api.workspace.textDocuments).push({ uri: uri(file), fileName: file, isDirty: true });
  t.after(() => { api.workspace.textDocuments.length = 0; });
  assert.equal(run.tools.workerVersion("Mixed.txt"), null);
  assert.equal(run.tools.workerVersion("Mixed.txt", undefined, path.join(a, "mixed.txt")).stamp, version.stamp);
  assert.equal(run.tools.workerVersion("Mixed.txt", undefined, path.join(a, "other.txt")), null);
});

test("Losing the window pool gives a cached chat one stable notice across store reloads", async t => {
  const { ask, reads, seed, panel, chat, storage, parents } = iterative(t);
  seed();
  await ask(reads);
  await ask([]);
  assert.match(JSON.stringify(parents.at(-1).messages), /Current workers for this chat/);
  panel.subagents.threads.clear();
  let prior = [];
  for (let pass = 0; pass < 8; pass++) {
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    await ask([]);
    const current = parents.at(-1).messages;
    assert.deepEqual(current.slice(0, prior.length), prior);
    assert.equal(JSON.stringify(current).split("No previous worker").length, 2);
    assert.doesNotMatch(JSON.stringify(current), /Current workers for this chat/);
    assert.doesNotMatch(JSON.stringify(chat), /No previous worker/);
    prior = current;
  }
});

test("Carry on preserves the worker list on the initiating message", async t => {
  const { ask, reads, seed, chat, storage, parents, engine } = iterative(t);
  seed();
  await ask(reads);
  await ask([]);
  const prior = parents.at(-1).messages;
  assert.match(prior.at(-1).content, /Current workers for this chat/);
  Object.assign(chat, new ChatStore(storage).read(chat.id));
  await engine.resume(chat);
  const current = parents.at(-1).messages;
  assert.ok(current.length > prior.length);
  assert.deepEqual(current.slice(0, prior.length), prior);
  assert.equal(JSON.stringify(current).split("Current workers for this chat").length, 2);
});

for (const cache of ["on", "off"]) {
  test("A successful new pair removes evicted IDs from the very next parent request, cache " + cache, async t => {
    const { ask, reads, seed, panel, followups } = iterative(t, cache);
    seed();
    for (let step = 0; step < 3; step++) await ask(reads);
    const prior = [...panel.subagents.threads.entries.keys()];
    assert.equal(prior.length, 6);
    const next = await ask(reads);
    assert.ok(next.every((/** @type {any} */ m) => m.meta.worker));
    const users = followups.at(-1).messages.filter((/** @type {any} */ m) => m.role === "user");
    const listed = JSON.stringify(users);
    for (const id of prior) assert.equal(listed.includes(id), panel.subagents.threads.entries.has(id));
    for (const m of next) assert.ok(listed.includes(m.meta.worker));
  });

  test("Deleting an older turn never transfers a cap to a new task at the same index, cache " + cache, async t => {
    const { ask, reads, seed, chat, panel, storage, requests } = iterative(t, cache);
    seed();
    await ask(reads);
    const second = await ask(reads);
    const id = second[0].meta.worker;
    panel.subagents.threads.entries.get(id).chat.workerBudget.used = 249999;
    assert.ok(removeTurn(chat, 0));
    await panel.store.save(chat);
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    const [third] = await ask([{ ...reads[0], resume: id }]);
    assert.equal(third.meta.worker, id, third.content);
    assert.equal(requests.length, 10);
    assert.equal(panel.subagents.threads.entries.get(id).chat.workerBudget.used, 18);
  });
}

test("Paid worker compaction and the ordinary continuation count once in parent diagnostics", async t => {
  const { ask, reads, seed, chat, panel, requests, next } = iterative(t);
  seed();
  const [first] = await ask(reads);
  const id = first.meta.worker;
  const child = panel.subagents.threads.entries.get(id).chat;
  child.messages[0].content += "x".repeat(20000);
  child.cachePrefix.compactAt = 2000;
  next.child = () => reply([]);
  const [second] = await ask([{ ...reads[0], resume: id }]);
  assert.equal(second.meta.worker, id, second.content);
  assert.ok(child.compaction?.through);
  assert.equal(requests.length, 6);
  assert.equal(chat.usage.workerRuns, 3);
  assert.equal(chat.usage.workerResumes, 1);
  assert.equal(chat.usage.workerRequests, 6);
  assert.equal(chat.usage.workerPrompt, 54);
  assert.equal(chat.usage.workerCached, 18);
  assert.equal(chat.usage.subagentTokens, 66);
  assert.equal(chat.usage.tokens, 66);
});

test("Even a summary that consumes the rest of a returning worker's guard is attributed once", async t => {
  const { ask, reads, seed, chat, panel, requests } = iterative(t);
  seed();
  const [first] = await ask(reads);
  const id = first.meta.worker;
  const child = panel.subagents.threads.entries.get(id).chat;
  child.messages[0].content += "x".repeat(20000);
  child.cachePrefix.compactAt = 2000;
  panel._client.reply = async (/** @type {any} */ req) => {
    req.beforeSend();
    requests.push(req);
    // Actual use can exceed the preflight estimate. No ordinary reply fits.
    return { ...reply([]), usage: { prompt_tokens: 250000, completion_tokens: 2, cached_tokens: 190000 } };
  };
  const [second] = await ask([{ ...reads[0], resume: id }]);
  assert.match(second.content, /worker prompt budget/);
  assert.ok(child.compaction?.through);
  assert.equal(requests.length, 5);
  assert.equal(chat.usage.workerRuns, 3);
  assert.equal(chat.usage.workerResumes, 1);
  assert.equal(chat.usage.workerRequests, 5);
  assert.equal(chat.usage.workerPrompt, 250036);
  assert.equal(chat.usage.workerCached, 190012);
  assert.equal(chat.usage.subagentTokens, 250046);
  assert.equal(chat.usage.tokens, 250046);
});

test("A worker leaves room for a useful reply when choosing how to summarize", async t => {
  const { ask, reads, seed, panel, requests, next, host, ctx } = iterative(t);
  seed();
  const first = await ask(reads);
  next.child = () => reply([]);
  const { estimate, estimateMessages } = require("../src/engine.js");
  let allowance = 250000;
  for (const [i, receipt] of first.entries()) {
    const resume = receipt.meta.worker;
    const child = panel.subagents.threads.entries.get(resume).chat;
    child.messages[0].content += "x".repeat(60000);
    child.cachePrefix.compactAt = 2000;
    child.tokenRatio = 1;
    child.workerBudget.used = 250000 - allowance;
    const at = requests.length;
    const result = await host.runTool("delegate", { ...reads[i], resume }, { ...ctx, callId: "summarize" + i });
    assert.equal(result.worker, resume, result.output);
    assert.equal(requests.length - at, 2);
    const summary = requests[at];
    if (!i) {
      assert.ok(summary.tools?.length);
      // Give the second worker just over the price of an equivalent warm
      // summary. It needs the shorter transcript to leave room for the reply.
      allowance = estimateMessages(summary.messages) + estimate(JSON.stringify(summary.tools)) + 200;
    } else {
      assert.ok(!summary.tools?.length);
      assert.ok(estimateMessages(summary.messages) < allowance / 2);
    }
  }
});

for (const cache of ["on", "off"]) {
  test("A later receipt cannot restore worker history from a deleted turn, cache " + cache, async t => {
    const { ask, reads, seed, panel, storage, chat, requests, parents } = iterative(t, cache);
    seed();
    const marker = "HISTORY_FROM_REMOVED_USER";
    const [one] = await ask([{ ...reads[0], task: "Read blue " + marker }, reads[1]]);
    const resume = one.meta.worker;
    assert.ok(resume);
    const [two] = await ask([{ ...reads[0], resume, task: "Read blue second" }]);
    assert.equal(two.meta.worker, resume);
    const n = requests.length;
    assert.ok(removeTurn(chat, 0));
    await panel.store.save(chat);
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    assert.ok(!JSON.stringify(chat).includes(marker));
    const [three] = await ask([{ ...reads[0], resume, task: "Read blue third" }]);
    assert.equal(requests.length, n);
    assert.ok(three.meta.failed);
    assert.ok(!JSON.stringify(parents.at(-1).messages).includes(marker));
    assert.equal(panel.subagents.threads.entries.has(resume), false);
  });

  test("A file changed during a fresh pair retires the earlier worker before the next request, cache " + cache, async t => {
    const { ask, reads, seed, next, a, followups, panel } = iterative(t, cache);
    seed();
    const [one] = await ask(reads);
    const resume = one.meta.worker;
    assert.ok(resume);
    const choose = next.child;
    let changed = false;
    next.child = req => {
      if (!changed) {
        fs.writeFileSync(path.join(a, "blue.txt"), "New data");
        changed = true;
      }
      return choose(req);
    };
    const results = await ask(reads.map(r => ({ ...r, task: r.task + " from scratch" })));
    assert.ok(results.every((/** @type {any} */ m) => m.meta.worker));
    const users = followups.at(-1).messages.filter((/** @type {any} */ m) => m.role === "user");
    const listed = JSON.stringify(users);
    assert.ok(!listed.includes(resume));
    assert.equal(panel.subagents.threads.entries.has(resume), false);
    for (const m of results) assert.ok(listed.includes(m.meta.worker));
  });
}

test("A refused proposal can preserve a warm list without reopening the current task", async t => {
  const { ask, reads, seed, host, chat, requests, parents, followups } = iterative(t);
  seed();
  const [one] = await ask(reads);
  const job = { ...reads[0], resume: one.meta.worker };
  await ask([]);
  assert.equal(host.canResumeWorker(chat, job), true);
  const n = requests.length;
  const [refused] = await ask([reads[0]]);
  assert.ok(refused.meta.failed);
  assert.equal(host.canResumeWorker(chat, job), false);
  const before = parents.at(-1).messages;
  const after = followups.at(-1).messages;
  assert.match(JSON.stringify(before), /Current workers for this chat/);
  assert.deepEqual(after.slice(0, before.length), before);
  await ask([]);
  assert.equal(requests.length, n);
  assert.equal(host.canResumeWorker(chat, job), true);
  assert.deepEqual(parents.at(-1).messages.slice(0, after.length), after);
});

test("A refusal after a successful resume keeps that task's original warm list", async t => {
  const { ask, reads, seed, host, chat, requests, engine, followups } = iterative(t);
  seed();
  const [first] = await ask(reads);
  const job = { ...reads[0], task: "Read blue again", resume: first.meta.worker };
  const prior = engine.client.reply;
  let attempted = false;
  engine.client.reply = async req => {
    const result = await prior(req);
    if (attempted || req.messages.at(-1).role !== "tool") return result;
    attempted = true;
    return reply([{ name: "delegate", id: "lone", arguments: JSON.stringify(reads[1]) }]);
  };
  const n = requests.length;
  const [returned, refused] = await ask([job]);
  assert.equal(returned.meta.worker, job.resume);
  assert.ok(refused.meta.failed);
  assert.equal(host.canResumeWorker(chat, job), false);
  assert.equal(requests.length, n + 2);
  const before = followups.at(-2).messages;
  const after = followups.at(-1).messages;
  assert.match(JSON.stringify(before), /Current workers for this chat/);
  assert.deepEqual(after.slice(0, before.length), before);
  await ask([]);
  assert.equal(host.canResumeWorker(chat, job), true);
});

for (const plan of [false, true]) {
  test("A current worker list replaces the same-turn empty notice after " + (plan ? "a plan" : "pool loss"), async t => {
    const { ask, seed, reads, edits, panel, engine, parents, followups } = iterative(t);
    if (plan) await ask(edits);
    else {
      seed();
      await ask(reads);
      panel.subagents.threads.clear();
      const prior = engine.client.reply;
      engine.client.reply = async req => {
        const result = await prior(req);
        if (req.messages.at(-1).role === "user" && result.calls?.length) {
          result.calls.push(write);
        }
        return result;
      };
    }
    const options = { readOnlyTurn: plan };
    const jobs = plan ? [...reads, { role: "green", mode: "edit", task: "Write green", paths: ["green.txt"] }] : reads;
    const [one, two] = await ask(jobs, options);
    assert.ok(one.meta.worker && two.meta.worker);
    const initial = parents.at(-1).messages.at(-1).content;
    assert.match(initial, /No previous worker/);
    const after = followups.at(-1).messages;
    const current = after.findLast((/** @type {any} */ m) => m.role === "user").content;
    assert.match(current, /Current workers for this chat/);
    assert.doesNotMatch(current, /No previous worker/);
    for (const receipt of [one, two]) assert.ok(current.includes(receipt.meta.worker));
    await ask([], options);
    assert.deepEqual(parents.at(-1).messages.slice(0, after.length), after);
  });
}
