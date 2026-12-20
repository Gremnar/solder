// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, allowsDelegation, offersDelegation, pinnedPrefixOf } = require("../src/engine.js");
const { SUBAGENT, TEXTS, systemPrompt } = require("../src/prompt.js");
const { runSubagent } = require("../src/subagents.js");

const a = { role: "Scout A", task: "Trace the producer" };
const b = { role: "Scout B", task: "Trace the consumer" };
const edit = { ...a, mode: "edit", paths: ["a.js", "test.js"] };
const other = { ...edit, paths: ["b.js"] };
const pair = [a, b];
const read = { tool: "read_file", path: "a.js" };

/** Real engine and prefix logic, deterministic replies, metered worker boundary.
 * @param {any[][]} replies @param {any} [options] */
function fixture(replies, options = {}) {
  const settings = { model: "model-a", compactAt: 100000, maxRounds: 8, cacheDiscount: "off", ...options.settings };
  const runs = /** @type {any[]} */ ([]), requests = /** @type {any[]} */ ([]), errors = /** @type {any[]} */ ([]);
  const chat = Object.assign(Engine.newChat(), { titleSource: "user" });
  const engine = new Engine({
    settings: () => settings,
    onEvent(e) {
      if (e.type === "error") errors.push(e.message);
      if (e.type === "approval") setImmediate(() => engine.decide(e.id, { decision: options.onApproval?.() || "decline" }));
    },
    client: { async reply(req) {
      if (options.summarize && (!req.tools || String(req.messages.at(-1)?.content).includes(TEXTS.compaction))) return options.summarize();
      requests.push(req);
      options.onReply?.(settings);
      const calls = (replies.shift() || []).map(({ tool, ...args }, i) => ({
        name: tool || "delegate", arguments: JSON.stringify(args), id: "step-" + requests.length + "-" + i,
      }));
      return { content: calls.length ? "" : "Finished", calls, usage: options.usage?.shift(),
        finishReason: calls.length ? (options.cut ? "length" : options.finish || "tool_calls") : options.finalReason || "stop" };
    } },
    host: {
      save: async () => {}, needsApproval: (name, args) => name === "edit_file" && args.path === "guarded.js" ? "protected" : null,
      systemPrompt: async c => {
        options.onSystem?.(c);
        return systemPrompt({ workspace: "fixture", allowDelegate: offersDelegation(c, settings) });
      },
      changePaths: options.changePaths,
      workerRoster: options.workerRoster,
      canResumeWorker: options.canResumeWorker,
      resolveScope: paths => paths.includes("protected") ? { error: SUBAGENT.needsParentApproval("protected", "rules") } : paths.map(p => {
        if (p === "blocked") throw Error("outside");
        return p === "alias" ? "a.js" : p;
      }),
      async runTool(name, args) {
        runs.push({ name, ...args });
        if (options.handle) return options.handle(name, args);
        await new Promise(r => setImmediate(r));
        return { output: "ok", summary: "done", workerTokens: name === "delegate" ? 41 : 0,
          ...(options.result || {}) };
      },
    },
  });
  return { chat, engine, settings, runs, requests, errors };
}

/** @param {any} req */
function offered(req) {
  return req.tools.some((/** @type {any} */ tool) => tool.function.name === "delegate");
}

for (const [label, jobs] of /** @type {[string, any[]][]} */ ([
  ["solo scout", [a]], ["solo editor", [edit]], ["same scout", [a, a]],
  ["cosmetic labels and unused fields", [a, { ...a, role: "Other", task: " " + a.task + "\r\n", paths: ["b"], depth: 9 }]],
  ["aliased edit ownership", [edit, { ...edit, role: "Other", paths: ["test.js", "alias", "alias"] }]],
  ["two different tasks touching the same file", [edit, { ...other, paths: ["alias"], task: b.task }]],
  ["folder overlaps a file", [{ ...edit, paths: ["src"] }, { ...other, paths: ["src/index.js"] }]],
  ["whitespace task", [a, { ...b, task: "  \n " }]], ["missing task", [a, { role: "Other" }]],
  ["malformed tasks only", [{ role: "A" }, { role: "B" }]],
  ["different kinds", [a, edit]], ["bad mode", [a, { ...b, mode: "run" }]],
  ["unresolved scope", [edit, { ...other, paths: ["blocked"] }]], ["missing ownership", [edit, { ...other, paths: [] }]],
])) {
  test("A proposal with no independent pair starts no workers: " + label, async () => {
    const { engine, chat, runs, requests, errors } = fixture([jobs, pair]);
    await engine.ask(chat, "Check one thing");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs, [], "neither the initial proposal nor a second attempt reaches the host");
    assert.equal(engine.answerTokens, 0);
    assert.deepEqual(requests.map(offered), [true, false, false]);
    assert.equal(chat.messages.filter(m => m.role === "tool").length, jobs.length + 2);
    assert.equal(chat.messages.at(-1)?.content, "Finished");
  });
}

test("A native read cannot start an unpaired scout ahead of admission", async () => {
  const { engine, chat, runs, errors } = fixture([[read, a]]);
  await engine.ask(chat, "Inspect");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.name), ["read_file"]);
});

for (const n of [27000, 27001]) for (const group of [pair, [edit, other]]) {
  test("The first worker waits for the preceding read and space for two reports: " + n + " " + group[0].task + Object.hasOwn(group[0], "paths"), async () => {
    const gate = Promise.withResolvers(), readStarted = Promise.withResolvers();
    const { engine, chat, runs, errors } = fixture([[read, ...group]], {
      settings: { cacheDiscount: "off" },
      handle: async (/** @type {string} */ name) => {
        if (name === "read_file") { readStarted.resolve(); await gate.promise; }
        return { output: "r".repeat(name === "read_file" ? n : 14000), summary: "done" };
      },
    });
    chat.tokenRatio = 2; // 55,000 characters for the batch
    const work = engine.ask(chat, "Inspect");
    try {
      await readStarted.promise;
      await new Promise(r => setImmediate(r));
      assert.deepEqual(runs.map(r => r.name), ["read_file"]);
    } finally { gate.resolve(); await work; }
    assert.deepEqual(errors, []);
    assert.equal(runs.length, n === 27000 ? 3 : 1);
    assert.equal(chat.messages.filter(m => m.role === "tool").length, 3);
  });
}

for (const [label, jobs, overhead] of /** @type {[string, any[], number][]} */ ([
  ["bad scope", [edit, { ...other, paths: ["blocked"] }, other], SUBAGENT.disabled.length],
  ["protected", [edit, { ...other, paths: ["protected"] }, other], SUBAGENT.needsParentApproval("protected", "rules").length],
  ["blank task", [a, { ...b, task: " " }, b], SUBAGENT.disabled.length],
  ["duplicate", [a, { ...a, role: "Alias" }, b], TEXTS.repeat.length],
  ["ignored arguments", [{ ...a, extra: true }, b], 2 + TEXTS.ignored("delegate", ["extra"]).length],
])) test("Reserve space for two reports including " + label, async () => {
  for (const delta of [0, 1]) {
    const { engine, chat, runs, errors } = fixture([[read, ...jobs]], {
      settings: { cacheDiscount: "off" },
      handle: async (/** @type {string} */ name) => ({
        output: "r".repeat(name === "read_file" ? 27000 - overhead + delta : 14000), summary: "done",
      }),
    });
    chat.tokenRatio = 2;
    await engine.ask(chat, "Check");
    assert.deepEqual(errors, []);
    assert.equal(runs.length, delta ? 1 : 3);
    assert.equal(chat.messages.filter(m => m.role === "tool").length, jobs.length + 1);
  }
});

test("A pair of large scout reports cannot leave room for just the first editor", async () => {
  const { engine, chat, runs, errors } = fixture([[a, b, edit, other]], {
    settings: { cacheDiscount: "off" }, result: { output: "r".repeat(13794) },
  });
  chat.tokenRatio = 2;
  await engine.ask(chat, "Inspect");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.role), [a.role, b.role]);
  assert.equal(chat.messages.filter(m => m.content === TEXTS.notRunFull).length, 2);
});

test("A duplicate in an earlier group cannot qualify another isolated assignment", async () => {
  const c = { role: "Third", task: "Trace a third area" };
  for (const jobs of [
    [a, b, read, c, a], [a, b, read, { ...a, role: "Renamed" }, c],
    [edit, other, read, { ...edit, paths: ["alias", "test.js"] }, { ...edit, paths: ["c.js"] }],
  ]) {
    const { engine, chat, runs, errors } = fixture([jobs]);
    await engine.ask(chat, "Inspect");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.map(r => r.name), ["delegate", "delegate", "read_file"]);
    assert.equal(chat.messages.filter(m => m.role === "tool").length, 5);
  }
});

test("Independent reads and disjoint edits run, duplicates account for no work", async () => {
  const { engine, chat, runs, errors } = fixture([[read, a, b, { ...a, role: "Different" }],
    [edit, { ...edit, role: "Copy", paths: ["test.js", "alias"] }, other]]);
  await engine.ask(chat, "Check independent parts");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.task || r.name), ["read_file", a.task, b.task, a.task, a.task]);
  assert.equal(engine.answerTokens, 164);
  const results = chat.messages.filter(m => m.role === "tool");
  assert.equal(results.length, 7);
  assert.equal(results.filter(m => m.content === TEXTS.repeat).length, 2);
  assert.deepEqual(runs.filter(r => r.paths).map(r => r.paths), [edit.paths, other.paths]);
});

for (const cacheDiscount of ["on", "off"]) test("/direct survives cache, recorded Resume and an unexpected tool call, then resets with the next task: " + cacheDiscount, async () => {
  const { engine, chat, settings, runs, requests, errors } = fixture([[], [read, a, b], [], pair, [], pair, []], { settings: { cacheDiscount } });
  await engine.ask(chat, "Ordinary");
  assert.equal(offered(requests[0]), true);
  await engine.ask(chat, "Do it", { direct: true, typed: "/direct Do it", coordinate: "review" });
  const root = chat.messages.filter(m => m.role === "user").at(-1);
  assert.equal(root?.meta.direct, true);
  assert.equal(root?.meta.coordinated, undefined);
  assert.equal(root?.meta.typed, "/direct Do it");
  assert.doesNotMatch(root?.content || "", /\/direct/);
  assert.match(root?.meta.chips[0], /Direct/);
  const saved = JSON.parse(JSON.stringify(chat));
  const prefix = pinnedPrefixOf(saved, "", settings);
  assert.equal(prefix.pinned, cacheDiscount === "on");
  assert.equal(offered(prefix), false);
  await engine.resume(saved);
  assert.deepEqual(runs.map(r => r.name), ["read_file"]);
  for (const req of requests.slice(1)) {
    assert.equal(offered(req), false);
    assert.doesNotMatch(req.messages[0].content, /parallel delegate/);
  }
  assert.equal(requests.length, 5);
  await engine.ask(saved, "Another task");
  assert.equal(offered(requests[5]), true);
  assert.match(requests[5].messages[0].content, /parallel delegate/);
  assert.deepEqual(runs.map(r => r.name), ["read_file", "delegate", "delegate"]);
  assert.deepEqual(errors, []);
});

test("Repeating a completed scouting group under new labels starts no new workers", async () => {
  const { engine, chat, runs, requests, errors } = fixture([pair,
    [{ ...b, role: "Another" }, { ...a, role: "Again" }]]);
  await engine.ask(chat, "Inspect");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
  assert.deepEqual(requests.map(offered), [true, true, false]);
});

for (const result of [{ partial: true }, { failed: true }]) test("A failed or partial group can be retried " + JSON.stringify(result), async () => {
  const { engine, chat, runs, errors } = fixture([pair, pair], { result });
  await engine.ask(chat, "Inspect");
  assert.deepEqual(errors, []);
  assert.equal(runs.length, 4);
});

test("A new task and an intervening edit permit rechecking the same goals", async () => {
  const { engine, chat, runs, errors } = fixture([pair, [edit, other], pair, [], pair]);
  await engine.ask(chat, "Inspect and edit");
  await engine.ask(chat, "Recheck");
  assert.deepEqual(errors, []);
  assert.equal(runs.length, 8);
});

test("One denied automatic batch does not disable future user tasks", async () => {
  const { chat, engine, runs, requests } = fixture([[a], [], pair]);
  await engine.ask(chat, "Tiny");
  await engine.ask(chat, "Broad");
  assert.deepEqual(requests.map(offered), [true, false, true, true]);
  assert.equal(runs.length, 2);
});

test("A refused proposal keeps the pinned schema but denies execution through Resume", async () => {
  const { chat, engine, settings, runs, requests, errors } = fixture([[a], pair, [], pair, [], pair], { settings: { cacheDiscount: "on" } });
  await engine.ask(chat, "Tiny");
  assert.equal(allowsDelegation(chat, settings), false);
  assert.equal(offersDelegation(chat, settings), true);
  const saved = structuredClone(chat);
  await engine.resume(saved);
  assert.equal(runs.length, 0);
  assert.equal(pinnedPrefixOf(saved, "", settings).pinned, true);
  await engine.ask(saved, "Broad");
  assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 7);
  for (const request of requests) {
    assert.equal(offered(request), true);
    assert.deepEqual(request.tools, requests[0].tools);
    assert.equal(request.messages[0].content, requests[0].messages[0].content);
  }
});

for (const cacheDiscount of ["off", "on"]) for (const pause of ["steer", "decline", "disabled"]) {
  test("A skipped pair leaves subsequent proposals eligible: " + pause + ", cache " + cacheDiscount, async () => {
    const guarded = { tool: "edit_file", path: "guarded.js", old_text: "a", new_text: "b" };
    const options = { settings: { cacheDiscount }, onReply: () => {} };
    const { engine, chat, runs, requests, errors, settings } = fixture([
      pause === "decline" ? [guarded, ...pair] : pair, ...(pause === "disabled" ? [] : [pair]), [], pair, [],
    ], options);
    options.onReply = () => {
      if (requests.length !== 1) return;
      if (pause === "steer") engine.steer("Check the tests as well");
      if (pause === "disabled") settings.allowDelegate = false;
    };
    await engine.ask(chat, "Inspect");
    assert.deepEqual(errors, []);
    const first = chat.messages.filter(m => m.role === "tool").slice(0, pause === "decline" ? 3 : 2);
    assert.equal(first.length, pause === "decline" ? 3 : 2);
    assert.ok(first.every(m => m.meta?.failed));
    assert.deepEqual(runs.map(r => r.task), pause === "disabled" ? [] : [a.task, b.task]);
    settings.allowDelegate = true;
    const saved = structuredClone(chat);
    assert.equal(allowsDelegation(saved, settings), true);
    runs.length = 0;
    await engine.resume(saved);
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
  });
}

test("Only persistent refusal retries retire a warm schema, the next ordinary task restores it", async () => {
  const { engine, chat, runs, requests, errors } = fixture([[a], pair, [b], [read], [], pair], { settings: { cacheDiscount: "on" } });
  await engine.ask(chat, "Trace");
  assert.deepEqual(errors, []);
  assert.deepEqual(requests.map(offered), [true, true, true, false, false]);
  assert.doesNotMatch(requests[3].messages[0].content, /parallel delegate/);
  assert.deepEqual(runs.map(r => r.name), ["read_file"]);
  await engine.ask(chat, "Inspect both");
  assert.deepEqual(runs.map(r => r.name), ["read_file", "delegate", "delegate"]);
  assert.equal(offered(requests[5]), true);
});

for (const cacheDiscount of ["on", "off"]) for (const direct of [false, true]) {
  test("Repeated requests for unavailable workers have a bounded, resumable stop: " + cacheDiscount + " " + direct, async () => {
    const script = [[a], pair, pair, pair, pair, pair, pair];
    const { engine, chat, runs, requests, errors } = fixture(script, { settings: { cacheDiscount } });
    await engine.ask(chat, "Inspect", { direct });
    assert.equal(requests.length, 4);
    assert.equal(offered(requests[3]), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /unavailable workers/);
    assert.deepEqual(runs, []);
    assert.equal(chat.messages.filter(m => m.role === "tool").length, 7);
    const saved = structuredClone(chat);
    script.splice(0, script.length, pair, [read], [], pair, []);
    await engine.resume(saved);
    assert.deepEqual(runs.map(r => r.name), ["read_file"]);
    assert.equal(offered(requests[4]), false);
    assert.equal(errors.length, 1);
    await engine.ask(saved, "New task");
    assert.deepEqual(runs.map(r => r.name), ["read_file", "delegate", "delegate"]);
  });
}

for (const cacheDiscount of ["off", "on"]) {
  test("A disabled tool cannot exhaust the round limit and Resume honors current permissions: " + cacheDiscount, async () => {
    const script = [pair, pair, pair, pair, pair, []];
    const { engine, chat, runs, requests, errors, settings } = fixture(script, {
      settings: { cacheDiscount, allowDelegate: false, maxRounds: 50 },
    });
    await engine.ask(chat, "Inspect");
    assert.equal(requests.length, 4);
    assert.ok(requests.every(r => !offered(r)));
    assert.equal(runs.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /unavailable workers/);
    settings.allowDelegate = true;
    await engine.resume(structuredClone(chat));
    assert.equal(offered(requests[4]), true);
    assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
    assert.equal(errors.length, 1);
  });
}

test("Direct progress and steering reset the refusal count", async () => {
  const options = { settings: { cacheDiscount: "on", maxRounds: 15 }, onReply: () => {} };
  const { engine, chat, runs, requests, errors } = fixture([
    [a], pair, [...pair, read], pair, pair, pair, pair, pair, [],
  ], options);
  options.onReply = () => { if (requests.length === 6) engine.steer("Use the output here"); };
  await engine.ask(chat, "Check");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.name), ["read_file"]);
  assert.equal(requests.length, 9);
  assert.ok(requests.every(offered));
  assert.ok(chat.messages.some(m => m.meta?.steer === "Use the output here"));
});

test("An intentional direct switch does not report a cache loss, a real drop still does", async () => {
  const warm = { prompt_tokens: 15000, prompt_tokens_details: { cached_tokens: 14000 } };
  const cold = { prompt_tokens: 15000, prompt_tokens_details: { cached_tokens: 0 } };
  const { engine, chat } = fixture([[], [], [], [], [], []], { settings: { cacheDiscount: "on" }, usage: [warm, cold, warm, cold, warm, cold] });
  await engine.ask(chat, "Warm");
  await engine.ask(chat, "Direct", { direct: true });
  const usage = /** @type {any} */ (chat.usage);
  assert.equal(usage.cacheDrops || 0, 0);
  await engine.ask(chat, "Direct again", { direct: true });
  await engine.ask(chat, "Back to automatic");
  assert.equal(usage.cacheDrops || 0, 0);
  await engine.ask(chat, "Warm");
  await engine.ask(chat, "Same tools");
  assert.equal(usage.cacheDrops, 1);
});

test("Changing permissions while waiting cannot enable an unoffered worker group", async () => {
  const { chat, engine, requests, runs } = fixture([pair], {
    settings: { allowDelegate: false }, onReply: (/** @type {any} */ s) => { s.allowDelegate = true; },
  });
  await engine.ask(chat, "Check");
  assert.equal(offered(requests[0]), false);
  assert.equal(runs.length, 0);
});

test("A filtered proposal cannot launch any of its workers", async () => {
  const { chat, engine, requests, runs } = fixture([pair], { finish: "content_filter" });
  await engine.ask(chat, "Inspect");
  assert.equal(requests.length, 2);
  assert.equal(runs.length, 0);
});

test("The model gets the specific parsing and approval reasons for ineligible assignments", async () => {
  const { chat, engine, runs } = fixture([[a, { role: "missing" }, edit, { ...other, paths: ["protected"] }]]);
  await engine.ask(chat, "Check");
  const results = chat.messages.filter(m => m.role === "tool");
  assert.equal(runs.length, 0);
  assert.equal(results[1].content, TEXTS.missing("delegate", ["task"], []));
  assert.equal(results[3].content, SUBAGENT.needsParentApproval("protected", "rules"));
});

test("A cut-off proposal funds no workers but a complete proposal on Resume can run", async () => {
  const options = { cut: true };
  const { chat, engine, runs, requests, settings } = fixture([pair, [], pair], options);
  await engine.ask(chat, "Inspect");
  assert.equal(requests.length, 2);
  assert.equal(runs.length, 0);
  assert.equal(allowsDelegation(chat, settings), true);
  options.cut = false;
  await engine.resume(chat);
  assert.equal(runs.length, 2);
});

test("Read-only tasks keep independent scouts and cannot admit editors", async () => {
  const { chat, engine, runs, errors } = fixture([pair, [edit, other]]);
  await engine.ask(chat, "Inspect", { readOnlyTurn: true });
  assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
  assert.deepEqual(errors, []);
});

test("The worker itself rejects a blank assignment before any pool or model is needed", async () => {
  const result = await runSubagent(/** @type {any} */ ({ args: { role: "Scout", task: " " } }));
  assert.equal(result.failed, true);
  assert.equal(result.output, TEXTS.missing("delegate", ["task"], []));
  assert.notEqual(result.output, SUBAGENT.disabled);
});

test("An old cached delegation instruction is replaced once, including in the prefix preview", async () => {
  const { chat, engine, settings, requests } = fixture([[], [], []], { settings: { cacheDiscount: "on" } });
  await engine.ask(chat, "First");
  const saved = /** @type {any} */ (chat);
  delete saved.cachePrefix.workerRules;
  saved.cachePrefix.system = "Previous routing instructions";
  assert.equal(pinnedPrefixOf(chat, "", settings).pinned, false);
  await engine.ask(chat, "Second");
  assert.match(requests[1].messages[0].content, /Work directly by default/);
  assert.equal(pinnedPrefixOf(chat, "", settings).pinned, true);
  await engine.ask(chat, "Third");
  assert.equal(requests[2].messages[0].content, requests[1].messages[0].content);
});

test("Neither read-only nor writable chats require workers for a file count", () => {
  for (const readOnly of [false, true]) {
    const system = systemPrompt({ workspace: "fixture", readOnly });
    const tool = require("../src/prompt.js").toolDefinitions(readOnly).find((/** @type {any} */ t) => t.function.name === "delegate");
    assert.match(system, /Work directly by default/);
    assert.match(system, /parallel delegate/);
    assert.doesNotMatch(system + tool.function.description, /Required for audits|reading 4\+ files/);
    assert.equal(system.includes('delegate (mode "edit")'), !readOnly);
  }
});

test("Follow-ups route on the work remaining, with the same guidance in either permission mode", () => {
  for (const readOnly of [false, true]) {
    const system = systemPrompt({ workspace: "fixture", readOnly });
    assert.match(system, /each follow-up.*one batch of reads/);
    assert.match(system, /several steps to reconstruct/);
    assert.match(system, /Honor explicit requests for parallel workers or a specific return/);
    assert.match(system, /call delegate immediately/);
    assert.doesNotMatch(systemPrompt({ workspace: "fixture", readOnly, allowDelegate: false }), /each follow-up/);
  }
});

test("Resume refreshes an unmarked prefix after reloading a tool result", async () => {
  const { chat, engine, settings, requests, errors } = fixture([[read], [], [], []], { settings: { cacheDiscount: "on" } });
  await engine.ask(chat, "Inspect");
  const saved = JSON.parse(JSON.stringify(chat));
  assert.equal(saved.messages.pop().role, "assistant");
  assert.equal(saved.messages.at(-1).role, "tool");
  const current = saved.cachePrefix.system;
  delete saved.cachePrefix.workerRules;
  saved.cachePrefix.system = "Previous routing instructions";
  saved.cachePrefix.liveText = current;
  assert.equal(pinnedPrefixOf(saved, "", settings).pinned, false);
  await engine.resume(saved);
  assert.equal(requests[2].messages[0].content, current);
  assert.equal(offered(requests[2]), true);
  const reopened = JSON.parse(JSON.stringify(saved));
  assert.equal(pinnedPrefixOf(reopened, "", settings).pinned, true);
  await engine.ask(reopened, "Next task");
  assert.equal(requests[3].messages[0].content, current);
  assert.deepEqual(errors, []);
});

for (const revision of [1, 2, 3]) for (const readOnly of [false, true]) {
  test("Resume replaces a saved revision " + revision + " worker rule exactly once, readOnly=" + readOnly, async () => {
    const { chat, engine, settings, requests, errors } = fixture([[read], [], [], []], { settings: { readOnly, cacheDiscount: "on" } });
    await engine.ask(chat, "Inspect");
    const saved = JSON.parse(JSON.stringify(chat));
    assert.equal(saved.messages.pop().role, "assistant");
    assert.equal(saved.messages.at(-1).role, "tool");
    const current = saved.cachePrefix.system;
    saved.cachePrefix.workerRules = revision;
    saved.cachePrefix.system = "Obsolete worker instructions";
    saved.cachePrefix.liveText = current;
    assert.equal(pinnedPrefixOf(saved, "", settings).pinned, false);
    assert.equal(saved.cachePrefix.workerRules, revision);
    await engine.resume(saved);
    assert.equal(requests[2].messages[0].content, current);
    assert.equal(offered(requests[2]), true);
    const next = JSON.parse(JSON.stringify(saved));
    assert.equal(pinnedPrefixOf(next, "", settings).pinned, true);
    const prefix = next.cachePrefix;
    await engine.ask(next, "Next task");
    assert.equal(next.cachePrefix, prefix);
    assert.equal(requests[3].messages[0].content, current);
    assert.deepEqual(errors, []);
  });
}

test("A saved prefix without workers stays usable until the task can use them again", async () => {
  const { chat, engine, settings, requests, errors } = fixture([[], [], []], { settings: { cacheDiscount: "on" } });
  await engine.ask(chat, "Read it", { direct: true });
  const saved = JSON.parse(JSON.stringify(chat));
  delete saved.cachePrefix.workerRules;
  assert.equal(pinnedPrefixOf(saved, "", settings).pinned, true);
  await engine.resume(saved);
  assert.equal(offered(requests[1]), false);
  assert.equal(requests[1].messages[0].content, requests[0].messages[0].content);
  await engine.ask(saved, "Next task");
  assert.equal(offered(requests[2]), true);
  assert.match(requests[2].messages[0].content, /Work directly by default/);
  assert.deepEqual(errors, []);
});

for (const cacheDiscount of ["off", "on"]) {
  for (const pause of ["read", "approval"]) {
    test("Switching to read-only during " + pause + " keeps scouts and later Resume eligible, cache " + cacheDiscount, async () => {
      const guarded = { tool: "edit_file", path: "guarded.js", old_text: "a", new_text: "b" };
      const { chat, engine, settings, runs, errors } = fixture([
        [pause === "read" ? read : guarded, edit, other], pair, [], [edit, other], [],
      ], {
        settings: { cacheDiscount },
        onApproval() { settings.readOnly = true; return "allow"; },
        handle(/** @type {string} */ name) {
          if (name === "read_file") settings.readOnly = true;
          return { summary: "done", output: "ok" };
        },
      });
      await engine.ask(chat, "Inspect and update");
      const skipped = chat.messages.filter(m => m.role === "tool").slice(1, 3);
      assert.equal(skipped.length, 2);
      assert.ok(skipped.every(m => m.meta?.failed && m.content === TEXTS.readOnly));
      assert.equal(settings.readOnly, true);
      assert.equal(allowsDelegation(chat, settings), true);
      assert.deepEqual(runs.filter(r => r.name === "delegate").map(r => r.task), [a.task, b.task]);
      assert.ok(!runs.some(r => r.name === "edit_file"));
      settings.readOnly = false;
      runs.length = 0;
      await engine.resume(structuredClone(chat));
      assert.deepEqual(runs.map(r => r.paths), [edit.paths, other.paths]);
      assert.deepEqual(errors, []);
    });
  }

  test("A full batch preserves refusal reasons and only defers eligible workers, cache " + cacheDiscount, async () => {
    for (const { jobs, expected, retry } of [
      { jobs: [a], expected: SUBAGENT.disabled, retry: false },
      { jobs: [{ role: "Missing" }], expected: TEXTS.missing("delegate", ["task"], []), retry: false },
      { jobs: [edit, { ...other, paths: ["protected"] }], expected: SUBAGENT.needsParentApproval("protected", "rules"), retry: false },
      { jobs: pair, expected: TEXTS.notRunFull, retry: true },
    ]) {
      const { chat, engine, runs, settings, errors } = fixture([[read, { ...read, path: "b.js" }, ...jobs], pair, []], {
        settings: { cacheDiscount },
        handle: (/** @type {string} */ name) => ({ output: name === "read_file" ? "x".repeat(50000) : "done", summary: "ok" }),
      });
      chat.tokenRatio = 2;
      await engine.ask(chat, "Inspect");
      const tools = chat.messages.filter(m => m.role === "tool");
      assert.equal(tools[1 + jobs.length].content, expected);
      assert.equal(allowsDelegation(chat, settings), retry);
      assert.deepEqual(runs.filter(r => r.name === "delegate").map(r => r.task), retry ? [a.task, b.task] : []);
      assert.deepEqual(errors, []);
    }
  });
}

for (const cacheDiscount of ["off", "on"]) {
  for (const mode of ["read", "edit"]) {
    test("A lone deferred " + mode + " job goes direct, but two can retry together, cache " + cacheDiscount, async () => {
      const fit = cacheDiscount === "off" ? 3 : 6;
      for (const pending of [1, 2]) {
        const jobs = Array.from({ length: fit + pending }, (_, i) => ({
          role: "Job " + i, task: "Inspect area " + i, mode,
          ...(mode === "edit" ? { paths: ["area" + i] } : {}),
        }));
        const follow = pending === 1 ? [read] : jobs.slice(fit);
        const { engine, chat, runs, settings, requests, errors } = fixture([jobs, follow, [], pair, []], {
          settings: { cacheDiscount },
          result: { output: "s".repeat(13900) },
        });
        chat.tokenRatio = 2;
        await engine.ask(chat, "Handle separate areas");
        const results = chat.messages.filter(m => m.role === "tool").slice(fit, jobs.length);
        const expected = pending === 1 ? SUBAGENT.disabled : TEXTS.notRunFull;
        assert.equal(results.length, pending);
        assert.ok(results.every(m => m.meta?.failed && m.content === expected));
        assert.equal(requests[1].messages.at(-1).content, expected);
        assert.deepEqual(runs.map(r => r.task || r.name), jobs.slice(0, fit).map(job => job.task)
          .concat(pending === 1 ? ["read_file"] : jobs.slice(fit).map(job => job.task)));
        assert.equal(allowsDelegation(chat, settings), true);
        const restored = structuredClone(chat);
        runs.length = 0;
        await engine.resume(restored);
        assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
        assert.deepEqual(errors, []);
      }
    });
  }

  test("A duplicate after a deferred scout cannot qualify it for a retry, cache " + cacheDiscount, async () => {
    const third = { ...a, task: "Inspect another area" };
    const { engine, chat, runs, errors } = fixture([[read, ...(cacheDiscount === "on" ? [{ ...read, path: "b.js" }] : []),
      a, b, third, { ...third, role: "Other" }], pair, []], {
      settings: { cacheDiscount },
      handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
        output: "x".repeat(name === "delegate" ? 13900 : args.path === "a.js" ? 27000 : 35000), summary: "done",
      }),
    });
    chat.tokenRatio = 2;
    await engine.ask(chat, "Check");
    const tools = chat.messages.filter(m => m.role === "tool");
    assert.equal(tools.at(-4)?.content, SUBAGENT.disabled);
    assert.equal(tools.at(-3)?.content, TEXTS.repeat);
    assert.deepEqual(runs.filter(r => r.name === "delegate").map(r => r.task), [a.task, b.task, a.task, b.task]);
    assert.deepEqual(errors, []);
  });
}

const publish = { tool: "move_item", from: "a.js", to: "live.js" };
const write = (/** @type {string} */ path) => ({ tool: "write_file", path, content: "replacement" });

for (const size of [27000, 27001]) {
  test("A move waits for both editing jobs to fit, size " + size, async () => {
    const { engine, chat, runs, errors } = fixture([[read, edit, other, publish]], {
      handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
        output: name === "read_file" ? "x".repeat(size) : "ok", summary: "done",
        ...(name === "delegate" ? { changes: [{ path: args.paths[0] }] } : {}),
      }),
    });
    chat.tokenRatio = 2;
    await engine.ask(chat, "Prepare both files before moving");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.map(r => r.name), size === 27000
      ? ["read_file", "delegate", "delegate", "move_item"] : ["read_file"]);
    const results = chat.messages.filter(m => m.role === "tool");
    assert.equal(results.length, 4);
    if (size > 27000) assert.equal(results[3].content, TEXTS.notRun);
  });
}

for (const problem of ["refused", "failed", "partial"]) {
  test("An editor that was " + problem + " blocks dependent changes and preserves independent ones", async () => {
    const first = { ...edit, paths: ["a.js", "src"] };
    const group = problem === "refused" ? [first] : [first, other];
    const { engine, chat, runs, errors } = fixture([[
      ...group, write("alias"), { tool: "edit_file", path: "src/child.js", old_text: "a", new_text: "b" },
      write("different.js"), publish, { tool: "remove_item", path: "src" }, read,
    ], [publish]], {
      handle: (/** @type {string} */ name, /** @type {any} */ args) => {
        const affected = name === "delegate" && args.paths.includes("src");
        return { output: "result", summary: "done", failed: affected && problem === "failed", partial: affected && problem === "partial" };
      },
    });
    await engine.ask(chat, "Prepare then publish");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.filter(r => r.name !== "delegate").map(r => r.path || r.name), ["different.js", read.path, "move_item"]);
    const results = chat.messages.filter(m => m.role === "tool").slice(group.length);
    assert.deepEqual(results.map(m => !!m.meta?.failed), [true, true, false, true, true, false, false]);
  });
}

test("A failed editor also blocks a later group that needs its file", async () => {
  const next = { ...edit, task: "Publish the new contents", paths: ["alias"] };
  const { engine, chat, runs, errors } = fixture([[edit, other, read, next, { ...other, paths: ["temp"] }]], {
    handle: (/** @type {string} */ name) => ({ output: "result", summary: "done", failed: name === "delegate" }),
  });
  await engine.ask(chat, "Prepare then publish");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.name), ["delegate", "delegate", "read_file"]);
});

test("A failed scout has no edit dependencies", async () => {
  const { engine, chat, runs } = fixture([[a, write("a.js"), publish]]);
  await engine.ask(chat, "Make the change");
  assert.deepEqual(runs.map(r => r.name), ["write_file", "move_item"]);
});

for (const cacheDiscount of ["on", "off"]) {
  test("Relaxing read-only during a request grants no new edits to that reply, cache " + cacheDiscount, async () => {
    const { engine, chat, settings, requests, runs, errors } = fixture([
      [edit, other, write("c.js"), publish], [edit, other], [],
    ], {
      settings: { cacheDiscount, readOnly: true },
      onReply: (/** @type {any} */ current) => { current.readOnly = false; },
    });
    await engine.ask(chat, "Look first");
    assert.deepEqual(errors, []);
    assert.equal(settings.readOnly, false);
    const tool = requests[0].tools.find((/** @type {any} */ t) => t.function.name === "delegate").function;
    assert.equal(tool.parameters.properties.mode, undefined);
    assert.doesNotMatch(tool.description, /edits|changes/);
    assert.deepEqual(runs.map(r => r.name), ["delegate", "delegate"]);
    const results = chat.messages.filter(m => m.role === "tool");
    assert.equal(results.length, 6);
    assert.ok(results.slice(0, 4).every(m => m.content === TEXTS.readOnly));
    assert.ok(results.slice(4).every(m => !m.meta?.failed));
    assert.equal(allowsDelegation(chat, settings), true);
  });

  for (const turn of [false, true]) {
    test("Repeated read-only editor requests pause without disabling scouts, cache " + cacheDiscount + ", turn " + turn, async () => {
      const { engine, chat, settings, requests, runs, errors } = fixture([
        [edit, other], [edit, other], [edit, other], [edit, other], pair, [],
      ], { settings: { cacheDiscount, readOnly: !turn } });
      await engine.ask(chat, "Look first", { readOnlyTurn: turn });
      assert.equal(requests.length, 4);
      assert.equal(runs.length, 0);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /unavailable workers/);
      assert.equal(allowsDelegation(chat, settings), true);
      await engine.resume(chat);
      assert.deepEqual(runs.map(r => r.task), [a.task, b.task]);
      assert.equal(errors.length, 1);
    });
  }
}

test("A message while editing skips unstarted jobs and the dependent move", async () => {
  const { engine, chat, runs, errors } = fixture([
    [edit, other, { ...other, paths: ["c.js"] }, { ...other, paths: ["d.js"] }, publish], pair,
  ], {
    handle: () => {
      if (runs.length === 1) engine.steer("Pause the other changes");
      return { output: "done", summary: "done" };
    },
  });
  await engine.ask(chat, "Prepare and publish");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.paths || r.task), [edit.paths, a.task, b.task]);
  assert.equal(chat.messages.filter(m => m.meta?.steer === "Pause the other changes").length, 1);
});

for (const finish of ["length", "max_tokens", "error", "truncated", "content_filter", "safety"]) {
  test("An interrupted tool reply does not launch workers or change files: " + finish, async () => {
    const { engine, chat, runs, errors } = fixture([[edit, other, write("d.js"), publish]], { finish });
    await engine.ask(chat, "Update");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs, []);
    const results = chat.messages.filter(m => m.role === "tool");
    assert.equal(results.length, 4);
    assert.ok(results.every(m => m.meta?.failed));
  });
}

test("A saved rule upgrade keeps the compaction threshold of a warm epoch", async () => {
  const { engine, chat, settings, errors } = fixture([[], []], {
    settings: { cacheDiscount: "on", compactAt: 225000, promptCaching: "auto" },
  });
  await engine.ask(chat, "First");
  const saved = JSON.parse(JSON.stringify(chat));
  saved.cachePrefix.workerRules = 1;
  settings.cacheDiscount = "off";
  settings.compactAt = 100000;
  await engine.ask(saved, "Next task");
  assert.deepEqual(errors, []);
  assert.equal(saved.cachePrefix.compactAt, 225000);
});

for (const why of ["old", "readOnly", "docs"]) {
  test("A closed task does not offer workers when its prefix must be rebuilt: " + why, async () => {
    const { engine, chat, settings, runs, requests, errors } = fixture([[a], [], pair, [], pair], {
      settings: { cacheDiscount: "on", hasDocs: false },
    });
    await engine.ask(chat, "One question");
    assert.equal(offered(requests[1]), true);
    const saved = JSON.parse(JSON.stringify(chat));
    if (why === "old") saved.cachePrefix.workerRules = 1;
    if (why === "readOnly") settings.readOnly = true;
    if (why === "docs") settings.hasDocs = true;
    assert.equal(pinnedPrefixOf(saved, "", settings).pinned, false);
    await engine.resume(saved);
    assert.equal(offered(requests[2]), false);
    assert.doesNotMatch(requests[2].messages[0].content, /parallel delegate/);
    assert.equal(runs.length, 0);
    await engine.ask(saved, "Two tasks");
    assert.equal(offered(requests[4]), true);
    assert.equal(runs.length, 2);
    assert.deepEqual(errors, []);
  });
}

for (const paths of [["protected"], [], ["blocked"]]) {
  for (const at of paths[0] === "protected" ? [0, 1, 2] : [1]) {
    test("A refused editor preserves independent work at position " + at + " with " + JSON.stringify(paths), async () => {
      const jobs = [edit, other];
      jobs.splice(at, 0, { ...edit, paths });
      const guarded = { tool: "edit_file", path: "guarded.js", old_text: "a", new_text: "b" };
      let approvals = 0;
      const { chat, engine, runs, errors } = fixture([[...jobs, guarded, read, { ...edit, paths: ["x"] }, { ...other, paths: ["y"] }]], {
        onApproval() { approvals++; return "allow"; },
      });
      await engine.ask(chat, "Make the independent changes");
      assert.deepEqual(errors, []);
      assert.equal(approvals, 1);
      assert.deepEqual(runs.map(r => r.paths || r.path), [edit.paths, other.paths, "guarded.js", read.path, ["x"], ["y"]]);
      const refused = chat.messages.filter(m => m.role === "tool")[at];
      assert.ok(refused.meta?.failed);
      if (paths.includes("protected")) assert.equal(refused.content, SUBAGENT.needsParentApproval("protected", "rules"));
      if (!paths.length) assert.equal(refused.content, SUBAGENT.needsPaths);
    });
  }
}

for (const path of ["a.js", "alias", "src/child.js", "elsewhere", ""]) {
  test("Workers respect an earlier failed direct change to " + JSON.stringify(path), async () => {
    const target = { ...edit, paths: ["a.js", "src"] };
    const { engine, chat, runs, errors } = fixture([[write(path), target, other, publish]], {
      handle: (/** @type {string} */ name) => ({ output: "miss", summary: "miss", failed: name === "write_file" }),
    });
    await engine.ask(chat, "Build on the first change");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.filter(r => r.name === "delegate").map(r => r.paths), path === "elsewhere" ? [target.paths, other.paths] : []);
    assert.ok(!runs.some(r => r.name === "move_item"));
  });
}

test("A protected assignment preserves its reason, blocks its alias and permits a disjoint manual change", async () => {
  const { engine, chat, runs, errors } = fixture([[edit, other, read, { ...edit, paths: ["protected"] }, write("same"), write("third.js")]], {
    changePaths: (/** @type {string[]} */ paths) => paths.flatMap(p => [p, p === "same" ? "protected" : p]),
    handle: (/** @type {string} */ name) => ({ output: "miss", summary: "miss", failed: name === "delegate" }),
  });
  await engine.ask(chat, "Make changes");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.path || r.name), ["delegate", "delegate", read.path, "third.js"]);
  const results = chat.messages.filter(m => m.role === "tool");
  assert.equal(results[3].content, SUBAGENT.needsParentApproval("protected", "rules"));
  assert.ok(results[4].meta?.failed);
});

for (const saved of [false, true]) {
  test("Moving a worker's file requires evidence of a save in that reply, saved " + saved, async () => {
    const { engine, chat, runs, errors } = fixture([[edit, other, publish, write("alias"), write("third.js")]], {
      handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
        output: "Done", summary: "Done",
        changes: name === "delegate" && (saved || args.paths[0] === "b.js") ? [{ path: args.paths[0] }] : [],
      }),
    });
    await engine.ask(chat, "Do the edits then move");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.slice(2).map(r => r.path || r.name), saved ? ["move_item", "alias", "third.js"] : ["third.js"]);
  });
}

for (const finish of ["end_turn", "tool_use", "tool_call", "eos_token", "stop_sequence", "eos", "STOP"]) {
  test("A complete reply can use workers and change a file with " + finish, async () => {
    const { engine, chat, runs, errors } = fixture([[...pair, write("d.js"), publish]], { finish });
    await engine.ask(chat, "Update");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.map(r => r.name), ["delegate", "delegate", "write_file", "move_item"]);
  });
}

test("Compaction on Resume drops both the old worker rule and the tool from a closed task", async () => {
  let arm = false, summaries = 0;
  const { engine, chat, requests, errors } = fixture([[read], [], [a], [], [read], []], {
    settings: { compactAt: 30000, cacheDiscount: "on" },
    handle: () => ({ output: "x".repeat(60000), summary: "big" }),
    onSystem: (/** @type {any} */ c) => { if (arm) { c.tokenRatio = 2.5; arm = false; } },
    summarize() { summaries++; return { content: "Earlier work", calls: [], finishReason: "stop" }; },
  });
  await engine.ask(chat, "Old");
  await engine.ask(chat, "One question");
  assert.ok(chat.messages.filter(m => m.role === "user").at(-1).meta.workersClosed);
  assert.ok(offered(requests.at(-1)));
  const before = requests.length;
  arm = true;
  await engine.resume(chat);
  assert.deepEqual(errors, []);
  assert.equal(summaries, 1);
  assert.ok(chat.compaction?.through);
  assert.ok(requests.length > before);
  for (const req of requests.slice(before)) {
    assert.ok(!offered(req));
    assert.equal(req.messages[0].content, systemPrompt({ workspace: "fixture", allowDelegate: false }));
  }
});

test("An editor saving a companion file cannot authorize a move of the original", async () => {
  for (const updated of [true, false]) {
    const { engine, chat, runs, errors } = fixture([[edit, other, { ...publish, from: "alias" }, { tool: "remove_item", path: "a.js" }], [publish]], {
      handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
        output: "Finished", summary: "Finished",
        changes: name === "delegate" ? args.paths.filter((/** @type {string} */ path) => path !== "a.js" || updated)
          .map((/** @type {string} */ path) => ({ path })) : [],
      }),
    });
    await engine.ask(chat, "Update before moving");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.slice(2).map(r => r.name), updated ? ["move_item", "remove_item", "move_item"] : ["move_item"]);
    assert.equal(runs.at(-1).from, "a.js");
  }
});

test("A move outside a successful worker's scope remains independent", async () => {
  const { engine, chat, runs, errors } = fixture([[edit, other, { ...publish, from: "free.js" }]], {
    handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
      output: "ok", summary: "done", ...(name === "delegate" ? { changes: [{ path: args.paths[0] }] } : {}),
    }),
  });
  await engine.ask(chat, "Update and move the unrelated file");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.name), ["delegate", "delegate", "move_item"]);
});

test("A filtered main reply reports the interruption without calling it a worker reply", async () => {
  const { engine, chat, errors } = fixture([[]], { finalReason: "content_filter" });
  await engine.ask(chat, "Inspect");
  assert.deepEqual(errors, [TEXTS.interrupted]);
});

for (const saved of [true, false]) {
  test("A skipped move protects both endpoints from resets in the same reply, saved " + saved, async () => {
    const files = new Map([["a.js", "original"], ["b.js", "original"]]);
    const { engine, chat, errors, runs } = fixture([[
      edit, other, publish, write("alias"), write("live.js"), write("independent.js"),
    ]], {
      handle: (/** @type {string} */ name, /** @type {any} */ args) => {
        const changes = [];
        if (name === "delegate") {
          for (const path of args.paths) {
            if (!saved && path === "a.js") continue;
            files.set(path, "migrated");
            changes.push({ path });
          }
        } else if (name === "move_item") {
          files.set(args.to, files.get(args.from) || "");
          files.delete(args.from);
        } else files.set(args.path === "alias" ? "a.js" : args.path, "reset");
        return { output: "ok", summary: "done", changes };
      },
    });
    await engine.ask(chat, "Rotate files");
    assert.deepEqual(errors, []);
    assert.equal(files.get("a.js"), saved ? "reset" : "original");
    assert.equal(files.get("live.js"), saved ? "reset" : undefined);
    assert.equal(files.get("test.js"), "migrated");
    assert.equal(files.get("independent.js"), "reset");
    assert.deepEqual(runs.slice(2).map(r => r.name), saved
      ? ["move_item", "write_file", "write_file", "write_file"] : ["write_file"]);
  });
}

for (const target of ["alias", "live.js", "live.js/nested", "independent.js"]) {
  test("A skipped move also protects paths from a subsequent group of editors at " + target, async () => {
    const { engine, chat, errors, runs } = fixture([[
      edit, other, publish, { ...edit, paths: [target], task: "Reset" }, { ...other, paths: ["new.js"] },
    ]], {
      handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
        output: "done", summary: "done", changes: name === "delegate" ? [{ path: args.paths.at(-1) }] : [],
      }),
    });
    await engine.ask(chat, "Migrate before resetting");
    assert.deepEqual(errors, []);
    assert.deepEqual(runs.map(r => r.paths), target === "independent.js"
      ? [edit.paths, other.paths, [target], ["new.js"]] : [edit.paths, other.paths]);
  });
}

test("A skipped removal cannot be followed by a write into the removed directory", async () => {
  const { engine, chat, runs, errors } = fixture([[
    { ...edit, paths: ["src"] }, other, { tool: "remove_item", path: "src" }, write("src/config.js"), write("src2/file.js"),
  ]], {
    handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
      output: "done", summary: "done", changes: name === "delegate" ? [{ path: args.paths[0] === "src" ? "src/a.js" : "b.js" }] : [],
    }),
  });
  await engine.ask(chat, "Record the update before replacing the folder");
  assert.deepEqual(errors, []);
  assert.deepEqual(runs.map(r => r.name === "delegate" ? r.name : r.path), ["delegate", "delegate", "src2/file.js"]);
});

const follow = { ...a, mode: "read", resume: "w123456789a" };
const valid = (/** @type {any} */ _chat, /** @type {any} */ args) => args.resume === follow.resume;

test("Only an authenticated continuation qualifies for a solo worker", async () => {
  for (const resume of ["", "   ", null, "w0123456789", follow.resume]) {
    const { chat, engine, runs, errors } = fixture([[{ ...follow, resume }]], { canResumeWorker: valid });
    await engine.ask(chat, "Continue");
    assert.deepEqual(errors, []);
    if (resume === follow.resume) assert.deepEqual(runs, [{ name: "delegate", ...follow }]);
    else {
      assert.equal(runs.length, 0);
      assert.equal(chat.messages.find(m => m.role === "tool").content, resume?.trim() ? SUBAGENT.expired : SUBAGENT.disabled);
    }
  }
});

test("A solo continuation reserves one report and may retry in a fresh batch", async () => {
  for (const n of [41000, 41001]) {
    const { chat, engine, runs } = fixture([[read, { ...read, path: "b.js" }, follow], ...(n === 41000 ? [] : [[follow]])], {
      canResumeWorker: valid,
      handle: (/** @type {string} */ name, /** @type {any} */ args) => ({
        output: "r".repeat(name === "read_file" ? args.path === read.path ? 20000 : n - 20000 : 14000), summary: "done" }),
    });
    chat.tokenRatio = 2;
    await engine.ask(chat, "Check again");
    assert.equal(runs.filter(r => r.name === "delegate").length, 1);
    const results = chat.messages.filter(m => m.role === "tool");
    assert.equal(results[2].content === TEXTS.notRunFull, n > 41000);
  }
});

test("Mixed fresh and returning editors still reserve both reports and reject overlapping ownership", async () => {
  for (const [n, p, count] of /** @type {[number, string, number][]} */ ([[27000, "b.js", 2], [27001, "b.js", 0], [0, "alias", 0]])) {
    const { chat, engine, runs } = fixture([[read, { ...edit, resume: follow.resume }, { ...other, paths: [p] }]], {
      canResumeWorker: valid,
      handle: (/** @type {string} */ name) => ({ output: "x".repeat(name === "read_file" ? n : 14000), summary: "ok" }),
    });
    chat.tokenRatio = 2;
    await engine.ask(chat, "Update both");
    assert.equal(runs.filter(r => r.name === "delegate").length, count);
  }
});

test("A continuation and a fresh copy of the same scout job cannot both be charged", async () => {
  const { chat, engine, runs } = fixture([[follow, { ...a, role: "Another label" }]], { canResumeWorker: valid });
  await engine.ask(chat, "Check again");
  assert.deepEqual(runs, [{ name: "delegate", ...follow }]);
});

test("Optional blank worker IDs on fresh pairs do not imply a continuation", async () => {
  const { chat, engine, runs } = fixture([[{ ...edit, resume: null }, { ...other, resume: " " }]], { canResumeWorker: valid });
  await engine.ask(chat, "Start both");
  assert.deepEqual(runs, [{ name: "delegate", ...edit }, { name: "delegate", ...other }]);
});

test("The same follow-up for different established scouts uses their respective histories", async () => {
  const otherScout = { ...follow, resume: "w9876543210" };
  for (const calls of [[[follow, otherScout]], [[follow], [otherScout]]]) {
    const { chat, engine, runs } = fixture(calls, { canResumeWorker: () => true });
    await engine.ask(chat, "Give line references for each finding");
    assert.deepEqual(runs, [follow, otherScout].map(job => ({ name: "delegate", ...job })));
  }
});

test("A repeat of the same returning scout across batches stays blocked", async () => {
  const { chat, engine, runs } = fixture([[follow], [follow]], { canResumeWorker: valid });
  await engine.ask(chat, "Check again");
  assert.deepEqual(runs, [{ name: "delegate", ...follow }]);
});

test("The next parent request retires a claimed ID even when the worker completed its current assignment", async () => {
  let active = true;
  const { chat, engine, requests, runs } = fixture([[follow]], {
    workerRoster: () => active ? follow.resume : "inactive",
    canResumeWorker: valid,
    handle() { active = false; return { output: "Answer", summary: "Finished" }; },
  });
  await engine.ask(chat, "Look again");
  assert.equal(runs.length, 1);
  assert.ok(requests[0].messages.at(-1).content.includes(follow.resume));
  assert.ok(!requests[1].messages.findLast((/** @type {any} */ m) => m.role === "user").content.includes(follow.resume));
});

for (const cacheDiscount of ["off", "on"]) {
  test("Switching to /direct rejects two requested worker returns and still permits a direct read, cache " + cacheDiscount, async () => {
    const returning = [{ ...edit, resume: "w1111111111" }, { ...other, resume: "w2222222222" }];
    const { chat, engine, runs, requests, errors } = fixture([[edit, other], [], returning, [read], []], {
      settings: { cacheDiscount, testRunner: true }, canResumeWorker: () => true,
    });
    await engine.ask(chat, "Investigate both modules");
    assert.deepEqual(runs.map(r => r.name), ["delegate", "delegate"]);
    const start = chat.messages.length, sent = requests.length;
    await engine.ask(chat, "Make the next revision here", { direct: true });
    assert.deepEqual(errors, []);
    assert.ok(requests.slice(sent).every(r => !offered(r)));
    assert.deepEqual(runs.slice(2), [{ name: "read_file", path: "a.js" }]);
    const denied = chat.messages.slice(start).filter(m => m.meta?.name === "delegate");
    assert.equal(denied.length, 2);
    assert.ok(denied.every(m => m.meta?.failed && !m.meta?.worker));
    assert.equal(chat.messages.at(-1)?.content, "Finished");
  });
}
