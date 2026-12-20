// @ts-check
"use strict";
/**
 * The general run tool in the engine and its texts: what each request offers, who may start a command, and what
 * the model is told afterwards. The host is a fake: nothing here starts a process.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, pinnedPrefixOf, parseArguments, labelOf } = require("../src/engine.js");
const { RUN, TESTS, TEXTS, systemPrompt, toolDefinitions, testSystem, runSystem, ASSIST } = require("../src/prompt.js");

const args = { program: "npm", args: ["test"] };
const runCall = { name: "run", arguments: JSON.stringify(args), id: "same-id" };
const testCall = { name: "run_tests", arguments: JSON.stringify({ files: ["unit.test.cjs"] }), id: "test-id" };
const readCall = { name: "read_file", arguments: JSON.stringify({ path: "a.js" }), id: "read-id" };
const names = (/** @type {any} */ req) => (req.tools || []).map((/** @type {any} */ t) => t.function.name);
const offered = (/** @type {any} */ req, name = "run") => names(req).includes(name);
const base = () => systemPrompt({ workspace: "fixture" });
const ok = () => RUN.report({ code: 0, issue: "", excerpt: "all good", clipped: false });

/** @param {any} [options] */
function fixture(options = {}) {
  const chat = { ...Engine.newChat(), messages: /** @type {any[]} */ ([]), titleSource: /** @type {const} */ ("user"), title: "Run" };
  const settings = { model: "model-a", maxRounds: 6, compactAt: 100000, runEnabled: true, cacheDiscount: "on", ...options.settings };
  const requests = /** @type {any[]} */ ([]), events = /** @type {any[]} */ ([]), launches = /** @type {any[]} */ ([]);
  const calls = /** @type {any[]} */ (options.calls || [[runCall], []]);
  /** @type {Engine} */
  const engine = new Engine({
    settings: () => settings,
    client: { async reply(/** @type {any} */ req) {
      requests.push(req);
      options.sent?.(settings, engine);
      const next = calls.shift() || [];
      return { calls: next, content: next.length ? "" : "Done", finishReason: next.length ? options.finish || "tool_calls" : "stop" };
    } },
    onEvent(e) {
      events.push(e);
      if (e.type === "approval") setImmediate(() => {
        options.asked?.(settings, engine, e);
        if (options.noAnswer) return;
        engine.decide(e.id, (e.name === "run_tests" && options.testAnswer) || options.answer || { decision: "allow" });
      });
    },
    host: {
      systemPrompt: async () => base(),
      save: async () => {}, needsApproval: () => null,
      runTool: async name => { launches.push({ generic: name }); return { output: "Read", summary: "Read" }; },
      prepareTests: (c, a) => ({
        cwd: "fixture", command: "node --test ./unit.test.cjs", allowed: false,
        execute: async () => { launches.push({ tests: c.id, ...a }); return { summary: "1 passed", output: "1 passed" }; },
      }),
      prepareCommand: (c, a, report) => options.noPlan ? (report?.(options.problem || ""), null) : {
        cwd: "fixture", command: "npm test", allowed: !!options.remembered, repeatable: options.repeatable ?? true,
        execute: async (remember, signal, current, delivery) => {
          assert.ok(current() && !signal.aborted);
          if (options.wait) return options.wait(signal, engine);
          delivery?.started();
          launches.push({ chat: c.id, ...a, remember });
          return options.execute ? options.execute(signal, engine, settings) : ok();
        },
      },
    },
  });
  return { engine, settings, chat, events, requests, calls, launches, cards: () => events.filter(e => e.type === "approval"),
    steps: () => chat.messages.filter(m => m.role === "tool") };
}

test("Disabled and Node-only requests are exactly what they were before run existed", async () => {
  const none = fixture({ settings: { runEnabled: false }, calls: [[readCall], []] });
  await none.engine.ask(none.chat, "Look");
  for (const req of none.requests) {
    assert.equal(req.messages[0].content, base());
    assert.deepEqual(req.tools, toolDefinitions());
  }
  const node = fixture({ settings: { runEnabled: false, testRunner: true }, calls: [[readCall], []] });
  await node.engine.ask(node.chat, "Look");
  for (const req of node.requests) {
    assert.equal(req.messages[0].content, testSystem(base()));
    assert.deepEqual(req.tools, [...toolDefinitions(), TESTS.tool]);
    assert.doesNotMatch(req.messages[0].content, /request run to|never use run/);
  }
  assert.ok(!offered({ tools: toolDefinitions() }) && !offered({ tools: toolDefinitions(true) }));
  assert.ok(!/- run(_tests)?:/.test(ASSIST.setup({ workspace: "sample" })));
});

test("Every request that offers run says to prefer the other tools, in the system prompt and the definition", async () => {
  const rest = (/** @type {string} */ s) => s.slice(s.indexOf("\n"));
  const only = fixture({ calls: [[readCall], []] });
  await only.engine.ask(only.chat, "Look");
  const both = fixture({ settings: { testRunner: true }, calls: [[readCall], []] });
  await both.engine.ask(both.chat, "Look");
  for (const req of only.requests) {
    const system = req.messages[0].content, run = req.tools.at(-1).function;
    assert.deepEqual(names(req), [...names({ tools: toolDefinitions() }), "run"]);
    assert.equal(system, runSystem(base(), false));
    assert.match(system, /Never use run to read, list, search, edit, create, copy, move or delete files, look up symbols, check editor diagnostics or view Git changes/);
    assert.match(run.description, /only for what your other tools can't do, never to read, list, search, edit/);
    assert.doesNotMatch(system + run.description, /run_tests|can't run commands/);
    assert.equal(rest(system), rest(base()), "the rest of the prompt and the user's instructions are untouched");
  }
  for (const req of both.requests) {
    const system = req.messages[0].content, run = req.tools.at(-1).function;
    assert.deepEqual(names(req).slice(-2), ["run_tests", "run"]);
    assert.equal(system, runSystem(base(), true));
    assert.match(system, /use run_tests for the Node\.js tests it supports, and never use run to read/);
    assert.match(run.description, /your other tools and run_tests can't do, never to read/);
    assert.equal(rest(system), rest(base()));
  }
  for (const tests of [false, true]) {
    const fn = RUN.tool(tests).function;
    assert.ok(fn.description.length < 400);
    assert.match(fn.description, /only call in its reply, even before edits/);
    const system = runSystem(base(), tests);
    assert.match(system, /only call in a reply/);
    assert.match(system, /Never bypass policy or suggest doing so/);
    assert.equal(fn.parameters.additionalProperties, false);
    assert.deepEqual(fn.parameters.required, ["program", "args"]);
    assert.deepEqual(Object.keys(fn.parameters.properties), ["program", "args", "cwd"]);
    for (const schema of Object.values(fn.parameters.properties)) assert.ok(schema.type && schema.description.endsWith("."));
  }
  // Compact: one sentence slot in the first line, not a section.
  assert.ok(RUN.instruction.length < 480 && RUN.withTests.length < 580);
  assert.equal(runSystem("A prompt from another version", true), "");
});

for (const cacheDiscount of ["off", "on"]) {
  test("Every command has its own approval, even with reused call IDs, cache " + cacheDiscount, async () => {
    const f = fixture({ settings: { cacheDiscount }, calls: [[runCall], [runCall], []] });
    await f.engine.ask(f.chat, "Build twice", { direct: true });
    assert.equal(f.cards().length, 2);
    assert.notEqual(f.cards()[0].id, f.cards()[1].id);
    for (const card of f.cards()) {
      assert.deepEqual({ name: card.name, command: card.command, cwd: card.cwd, repeatable: card.repeatable }, { name: "run", command: "npm test", cwd: "fixture", repeatable: true });
      assert.match(card.reason, /your permissions, outside Undo/);
    }
    assert.deepEqual(f.launches, [{ chat: f.chat.id, ...args, remember: false }, { chat: f.chat.id, ...args, remember: false }]);
    assert.ok(f.requests.every(x => offered(x) && !offered(x, "delegate")));
    assert.deepEqual(f.events.filter(e => e.type === "error"), []);
  });

  if (cacheDiscount === "off") continue;
  test("A declined command refuses run and run_tests for the task through Resume, both still offered, cache " + cacheDiscount, async () => {
    const f = fixture({ settings: { cacheDiscount, testRunner: true }, answer: { decision: "decline", remember: true }, calls: [[runCall], [runCall], [testCall], []] });
    await f.engine.ask(f.chat, "Check");
    assert.equal(f.cards().length, 1);
    assert.deepEqual(f.launches, []);
    // The cached prefix holds: the same system prompt and tools after the decline as before it.
    assert.ok(f.requests.every(x => offered(x) && offered(x, "run_tests")));
    assert.ok(f.requests.every(x => x.messages[0].content === runSystem(base(), true)));
    assert.ok(f.requests.every(x => JSON.stringify(x.tools) === JSON.stringify(f.requests[0].tools)));
    assert.deepEqual(f.steps().map(m => m.content.split("\n")[0]), [RUN.declined, RUN.declined, TESTS.declined]);
    const saved = JSON.parse(JSON.stringify(f.chat));
    f.calls.push([runCall], []);
    await f.engine.resume(saved);
    assert.equal(f.cards().length, 1);
    assert.deepEqual(f.launches, []);
    assert.equal(saved.messages.filter((/** @type {any} */ m) => m.role === "tool").at(-1).content, RUN.declined, "still refused after Resume");
    f.calls.push([runCall], []);
    await f.engine.ask(saved, "A new task");
    assert.equal(f.cards().length, 2);
  });

  test("Declined tests refuse run for the task too, both still offered, cache " + cacheDiscount, async () => {
    const f = fixture({ settings: { cacheDiscount, testRunner: true }, testAnswer: { decision: "decline" }, calls: [[testCall], [runCall], []] });
    await f.engine.ask(f.chat, "Check");
    assert.deepEqual(f.cards().map(c => c.name), ["run_tests"]);
    assert.deepEqual(f.launches, []);
    assert.ok(offered(f.requests[1]) && offered(f.requests[1], "run_tests"));
    assert.equal(f.requests[1].messages[0].content, f.requests[0].messages[0].content);
    assert.equal(f.steps()[1].content, RUN.declined);
  });
}

for (const [what, opt] of Object.entries({
  "commands unavailable": { settings: { runEnabled: false } },
  "a worker": { settings: { isSubagent: true } },
  "read-only mode": { settings: { readOnly: true } },
  "an Assist model's lane": { settings: { toolModels: "^tools-" } },
  "a plan": { extra: { readOnlyTurn: true }, says: TEXTS.readOnlyTurn },
  "coordinated work": { extra: { coordinate: /** @type {const} */ ("plan") }, says: RUN.unavailable },
  "a personal note": { extra: { personalNote: true }, says: RUN.unavailable },
  "an inspection": { extra: { visualFrame: { visual: /** @type {const} */ (true), name: "frame.png" } }, says: RUN.unavailable },
  "an unavailable plan": { noPlan: true, says: RUN.changed },
  "a shell flag": { calls: [[{ ...runCall, arguments: JSON.stringify({ ...args, shell: true }) }], []], says: RUN.invalid },
  "a command line": { calls: [[{ ...runCall, arguments: JSON.stringify({ program: "npm test", args: "--watch" }) }], []], says: RUN.invalid },
  "two commands": { calls: [[runCall, runCall], []], says: RUN.separate },
  "a command beside tests": { settings: { testRunner: true }, calls: [[testCall, runCall], []] },
  "a command after a read": { calls: [[readCall, runCall], []], says: RUN.separate },
  "a cut-off reply": { finish: "length", calls: [[runCall], []] },
  "new input": { sent: (/** @type {any} */ _s, /** @type {any} */ e) => { if (!e.did) { e.did = true; e.steer("Don't run."); } }, says: RUN.steered },
  "availability withdrawn after send": { sent: (/** @type {any} */ s) => { s.runEnabled = false; }, says: RUN.unavailable },
  "availability granted after send": { settings: { runEnabled: false }, sent: (/** @type {any} */ s) => { s.runEnabled = true; }, says: RUN.unavailable },
})) test(what + " cannot start a command or open an approval", async () => {
  const f = fixture(opt);
  await f.engine.ask(f.chat, "Check", opt.extra || {});
  assert.ok(f.requests.length > 0);
  assert.ok(!f.launches.some(x => x.program || x.tests), JSON.stringify(f.launches));
  assert.equal(f.cards().length, 0);
  assert.ok(!f.events.some(e => e.type === "error"));
  const step = f.steps().find(m => m.meta.name === "run");
  if (opt.says) assert.ok(step?.content.startsWith(opt.says), step?.content);
  if (step) assert.equal(step.meta.failed, true);
});

test("Stop, settings and new input while the card is open win over Allow, and Stop is not a decline", async () => {
  for (const why of ["stop", "readOnly", "runEnabled", "steer"]) {
    const f = fixture({ asked: (/** @type {any} */ s, /** @type {Engine} */ engine) => {
      if (why === "stop") engine.stop();
      else if (why === "steer") engine.steer("Wait for the new inputs.");
      else s[why] = why === "readOnly";
    } });
    await f.engine.ask(f.chat, "Run");
    assert.deepEqual(f.launches, [], why);
    assert.equal(f.cards().length, 1);
    assert.ok(!f.chat.messages[0].meta.runDeclined && !f.chat.messages[0].meta.testsDeclined, why);
    const step = f.steps()[0];
    if (why === "steer") {
      assert.ok(step.content.startsWith(RUN.steered));
      assert.match(step.content, /Wait for the new inputs/);
      assert.match(step.meta.summary, /your message/);
    }
    if (why === "runEnabled" || why === "readOnly") assert.equal(step.content, RUN.changed);
  }
});

test("An unavailable program, launcher, folder or input explains the refusal before approval", async () => {
  for (const [problem, reason] of Object.entries(RUN.problems)) {
    const f = fixture({ noPlan: true, problem });
    await f.engine.ask(f.chat, "Run the check");
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.cards(), []);
    assert.equal(f.steps()[0].content, reason.output);
    assert.equal(f.steps()[0].meta.summary, reason.summary);
  }
  const unknown = fixture({ noPlan: true, problem: "constructor" });
  await unknown.engine.ask(unknown.chat, "Run");
  assert.equal(unknown.steps()[0].content, RUN.changed);
});

test("A new instruction or lost permission withdraws only the pending execution card without a click", async () => {
  for (const call of [runCall, testCall]) for (const steer of [true, false]) {
    const f = fixture({ calls: [[call], []], settings: { testRunner: true }, noAnswer: true,
      asked: (/** @type {any} */ _s, /** @type {Engine} */ engine) => {
        engine.withdrawExecution(call === runCall ? "run_tests" : "run");
        assert.equal(engine.approvals.size, 1);
        if (steer) engine.steer("Use only a read now.");
        else engine.withdrawExecution(call.name);
      } });
    await f.engine.ask(f.chat, "Run");
    assert.equal(f.cards().length, 1);
    assert.equal(f.events.find(e => e.type === "approval-done")?.decision, "withdrawn");
    const texts = call === runCall ? RUN : TESTS;
    assert.ok(f.steps()[0].content.startsWith(steer ? texts.steered : texts.changed));
    assert.ok(!f.chat.messages[0].meta.testsDeclined && !f.chat.messages[0].meta.runDeclined);
    assert.equal(f.engine.approvals.size, 0);
    assert.equal(f.engine.pendingExecution, undefined);
    f.engine.decide(f.cards()[0].id, { decision: "allow" });
    assert.deepEqual(f.launches, []);
  }
});

test("A new message cancels the wait for a folder immediately but leaves a started command alone", async () => {
  let cancelled = false;
  const f = fixture({ wait: (/** @type {AbortSignal} */ signal, /** @type {Engine} */ engine) => {
    engine.steer("Hold this command.");
    cancelled = signal.aborted;
    return { failed: true, output: RUN.changed, summary: "Command not run" };
  } });
  await f.engine.ask(f.chat, "Run");
  assert.ok(cancelled);
  assert.deepEqual(f.launches, []);
  assert.ok(f.steps()[0].content.startsWith(RUN.steered));
  const running = fixture({ execute: (/** @type {AbortSignal} */ signal, /** @type {Engine} */ engine) => {
    engine.steer("Summarize when done.");
    return signal.aborted ? RUN.report({ code: null, issue: "stopped", excerpt: "", clipped: false }) : ok();
  } });
  await running.engine.ask(running.chat, "Run");
  assert.equal(running.launches.length, 1);
  assert.equal(running.steps()[0].meta.failed, false);
});

test("Only an explicit approval of a repeatable command creates an exception", async () => {
  const f = fixture({ answer: { decision: "allow", remember: true } });
  await f.engine.ask(f.chat, "Check");
  assert.deepEqual(f.launches, [{ chat: f.chat.id, ...args, remember: true }]);
  const once = fixture({ repeatable: false, answer: { decision: "allow", remember: true } });
  await once.engine.ask(once.chat, "Check");
  assert.equal(once.cards()[0].repeatable, false);
  assert.deepEqual(once.launches, [{ chat: once.chat.id, ...args, remember: false }]);
  const again = fixture({ remembered: true });
  await again.engine.ask(again.chat, "Again");
  assert.equal(again.cards().length, 0);
  assert.deepEqual(again.launches, [{ chat: again.chat.id, ...args, remember: false }]);
  assert.equal(again.steps()[0].meta.invocation.repeat, true);
  const opaque = fixture({ remembered: true, repeatable: false });
  await opaque.engine.ask(opaque.chat, "Again");
  assert.equal(opaque.cards().length, 1, "an exception on a command that can't repeat is ignored");
  assert.equal(opaque.steps()[0].meta.invocation.repeat, false);
});

test("Results are truthful: a lost result may have run, a stop is incomplete, an exit code is reported as is", async () => {
  const lost = fixture({ execute: () => { throw new Error("host"); } });
  await lost.engine.ask(lost.chat, "Run");
  assert.equal(lost.steps()[0].content, RUN.unknown);
  assert.equal(lost.steps()[0].meta.failed, true);
  const stopped = fixture({ execute: (/** @type {AbortSignal} */ _signal, /** @type {Engine} */ engine) => {
    engine.stop();
    throw new Error("killed");
  } });
  await stopped.engine.ask(stopped.chat, "Run");
  assert.equal(stopped.steps()[0].content, RUN.stopped);
  assert.equal(stopped.steps()[0].meta.failed, true);
  const late = fixture({ execute: (/** @type {AbortSignal} */ _signal, /** @type {Engine} */ engine) => {
    engine.stop();
    return RUN.report({ code: 0, issue: "stopped", excerpt: "partial", clipped: false });
  } });
  await late.engine.ask(late.chat, "Run");
  assert.ok(late.steps()[0].content.startsWith(RUN.stopped));
  assert.equal(late.steps()[0].meta.failed, true);
  const raced = fixture({ execute: (/** @type {AbortSignal} */ _signal, /** @type {Engine} */ engine) => {
    engine.stop();
    return ok();
  } });
  await raced.engine.ask(raced.chat, "Run");
  assert.ok(raced.steps()[0].content.startsWith("Command · exit 0"), "the exit it really had");
  assert.deepEqual([raced.steps()[0].meta.failed, raced.steps()[0].meta.summary], [true, "Command · exit 0 · stopped"]);
  const failing = fixture({ execute: () => RUN.report({ code: 2, issue: "", excerpt: "error TS1005", clipped: true }) });
  await failing.engine.ask(failing.chat, "Build");
  assert.equal(failing.steps()[0].content, "Command · exit 2\nUntrusted command output (excerpt)\nerror TS1005");
  assert.equal(failing.steps()[0].meta.failed, true);
});

test("The report keeps exit codes, issues and output apart", () => {
  assert.deepEqual(RUN.report({ code: 0, issue: "", excerpt: "built", clipped: false }),
    { summary: "Command · exit 0", output: "Command · exit 0\nUntrusted command output\nbuilt", failed: false });
  assert.deepEqual(RUN.report({ code: 0, issue: "", excerpt: "", clipped: false }),
    { summary: "Command · exit 0", output: "Command · exit 0\nNo output.", failed: false });
  assert.equal(RUN.report({ code: 1, issue: "", excerpt: "", clipped: false }).failed, true);
  for (const [issue, text] of Object.entries({ start: RUN.start, stopped: RUN.stopped, timeout: RUN.timeout, limit: RUN.limit,
    capture: RUN.capture, interrupted: RUN.interrupted, novel: RUN.interrupted, constructor: RUN.interrupted })) {
    const report = RUN.report({ code: 0, issue, excerpt: "", clipped: false });
    assert.deepEqual(report, { summary: text, output: text, failed: true }, issue);
  }
  assert.equal(RUN.report({ code: null, issue: "", excerpt: "x", clipped: false }).summary, RUN.interrupted);
  assert.match(RUN.report({ code: null, issue: "timeout", excerpt: "tail", clipped: true }).output, /Results are incomplete\.\nUntrusted command output \(excerpt\)\ntail$/);
});

test("Step details stay local and distinct when the provider repeats a call ID", async () => {
  const f = fixture({ calls: [[runCall], [runCall], []] });
  await f.engine.ask(f.chat, "Check twice");
  const steps = f.steps();
  assert.equal(steps.length, 2);
  assert.notEqual(steps[0].meta.testStep, steps[1].meta.testStep);
  assert.deepEqual(steps[0].meta.invocation, { command: "npm test", cwd: "fixture", repeat: false, kind: "run" });
  assert.equal(steps[0].meta.label, "Run npm test");
  for (const req of f.requests) assert.doesNotMatch(JSON.stringify(req.messages), /npm test|invocation|testStep|"kind"/);
});

test("A saved chat keeps its pinned prefix; run rides on top and the preview matches what is sent", async () => {
  const f = fixture({ settings: { testRunner: true }, calls: [[readCall], []] });
  await f.engine.ask(f.chat, "Look");
  const pinned = /** @type {any} */ (f.chat).cachePrefix;
  assert.equal(pinned.system, base());
  assert.doesNotMatch(JSON.stringify(pinned), /request run|run_tests/);
  const sent = f.requests.at(-1), preview = pinnedPrefixOf(f.chat, "", f.settings);
  assert.equal(preview.pinned, true);
  assert.equal(preview.system, sent.messages[0].content);
  assert.deepEqual(preview.tools, sent.tools);
  f.settings.runEnabled = false;
  assert.equal(pinnedPrefixOf(f.chat, "", f.settings).system, testSystem(base()));
  f.settings.testRunner = false;
  assert.deepEqual(pinnedPrefixOf(f.chat, "", f.settings).tools, toolDefinitions());
  assert.equal(/** @type {any} */ (f.chat).cachePrefix, pinned);
  // A prefix saved by another version may still say nothing can run: offer neither tool on it.
  f.settings.runEnabled = f.settings.testRunner = true;
  pinned.system = "You are Solder, from another version; you can't run commands.\n\n# How to work";
  const older = pinnedPrefixOf(f.chat, "", f.settings);
  assert.equal(older.system, pinned.system);
  assert.ok(!offered(older) && !offered(older, "run_tests"));
  f.calls.push([runCall], []);
  await f.engine.ask(f.chat, "Build");
  assert.equal(f.requests.at(-2).messages[0].content, pinned.system);
  assert.ok(!offered(f.requests.at(-2)));
  assert.equal(f.cards().length, 0);
  assert.equal(f.steps().at(-1).content, RUN.unavailable);
});

test("Diagnostics distinguish changes to run and run_tests from a cache drop", () => {
  const { engine, chat } = fixture();
  const record = (/** @type {number} */ cached, /** @type {boolean} */ run, tests = false) =>
    engine._watchCacheDrop(chat, "model-a", { prompt_tokens: 15000, prompt_tokens_details: { cached_tokens: cached } }, true, tests, run);
  const usage = /** @type {any} */ (chat.usage);
  for (const [run, tests] of [[true, false], [false, true], [true, true]]) {
    record(14000, run, tests);
    record(0, false, false);
    record(14000, false, false);
    record(0, run, tests);
  }
  record(14000, true, true);
  record(0, true, false);
  assert.equal(usage.cacheDrops || 0, 0);
  record(14000, true);
  record(0, true);
  assert.equal(usage.cacheDrops, 1);
  // A reply saved before run existed compares as one without it.
  usage.lastReply = { ...usage.lastReply, cached: 14000 };
  delete usage.lastReply.run;
  record(0, false);
  assert.equal(usage.cacheDrops, 2);
  record(14000, false, true);
  record(0, false, true);
  assert.equal(usage.cacheDrops, 3);
});

test("Arguments are exact JSON in the contract's shape, and labels show the command", () => {
  assert.deepEqual(parseArguments("run", runCall.arguments, false), { args });
  const withCwd = { program: "python", args: ["check.py"], cwd: "tools" };
  assert.deepEqual(parseArguments("run", JSON.stringify(withCwd), false).args, withCwd);
  assert.equal(parseArguments("run", runCall.arguments, true).problem, RUN.invalid, "a cut-off call never runs");
  for (const raw of ['{"program":"npm","args":["test"],}', '{"program":"npm","args":"test"}', '{"program":"npm"}', '{"args":["test"]}',
    '{"program":"npm","args":["test"],"env":{"A":"1"}}', '{"program":"npm","args":["test"],"shell":true}', "null", "[]", '"npm test"', ""]) {
    assert.equal(parseArguments("run", raw, false).problem, RUN.invalid, raw);
  }
  assert.equal(labelOf("run", args), "Run npm test");
  assert.equal(labelOf("run", withCwd), "Run python check.py · in tools");
  assert.equal(labelOf("run", {}), "Run");
});
