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
      requests.push(req);
      options.onReply?.(settings);
      const calls = (replies.shift() || []).map(({ tool, ...args }, i) => ({
        name: tool || "delegate", arguments: JSON.stringify(args), id: "step-" + requests.length + "-" + i,
      }));
      return { content: calls.length ? "" : "Finished", calls, usage: options.usage?.shift(),
        finishReason: calls.length ? (options.cut ? "length" : options.finish || "tool_calls") : "stop" };
    } },
    host: {
      save: async () => {}, needsApproval: (name, args) => name === "edit_file" && args.path === "guarded.js" ? "protected" : null,
      systemPrompt: async c => systemPrompt({ workspace: "fixture", allowDelegate: offersDelegation(c, settings) }),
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

for (const n of [27000, 27001, 28000, 29000]) for (const group of [pair, [edit, other]]) {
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
