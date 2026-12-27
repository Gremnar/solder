// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, pinnedPrefixOf, parseArguments } = require("../src/engine.js");
const { TESTS, TEXTS, systemPrompt, toolDefinitions, ASSIST } = require("../src/prompt.js");

const args = { files: ["unit.test.cjs"] };
const runCall = { name: "run_tests", arguments: JSON.stringify(args), id: "same-id" };
const offered = (/** @type {any} */ req) => !!req.tools?.some((/** @type {any} */ t) => t.function.name === "run_tests");

/** @param {any} [options] */
function fixture(options = {}) {
  const chat = Object.assign(Engine.newChat(), { titleSource: "user", title: "Test" });
  const settings = { model: "model-a", maxRounds: 6, compactAt: 100000, testRunner: true, cacheDiscount: "on", ...options.settings };
  const requests = /** @type {any[]} */ ([]), events = /** @type {any[]} */ ([]), launches = /** @type {any[]} */ ([]);
  const calls = /** @type {any[]} */ (options.calls || [[runCall], []]);
  const engine = new Engine({
    settings: () => settings,
    client: { async reply(req) {
      requests.push(req);
      options.sent?.(settings, engine);
      const next = calls.shift() || [];
      return { calls: next, content: next.length ? "" : "Done", finishReason: next.length ? options.finish || "tool_calls" : "stop" };
    } },
    onEvent(e) {
      events.push(e);
      if (e.type === "approval") setImmediate(() => {
        options.asked?.(settings, engine, e);
        engine.decide(e.id, options.answer || { decision: "allow" });
      });
    },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: "fixture" }),
      save: async () => {}, needsApproval: () => null,
      runTool: async name => { launches.push({ generic: name }); return { output: "Read", summary: "Read" }; },
      prepareTests: (c, a) => options.noPlan ? null : {
        cwd: "fixture", command: "node --test ./unit.test.cjs", allowed: !!options.remembered,
        execute: async (remember, signal, current) => {
          assert.ok(current() && !signal.aborted);
          launches.push({ chat: c.id, ...a, remember });
          return { summary: "1 passed", output: "1 passed" };
        },
      },
    },
  });
  return { engine, settings, chat, events, requests, calls, launches, cards: () => events.filter(e => e.type === "approval") };
}

test("The fixed test command is absent by default, including Assist text definitions", () => {
  assert.ok(!offered({ tools: toolDefinitions() }));
  assert.ok(!ASSIST.setup({ workspace: "sample" }).includes("run_tests"));
  assert.deepEqual(parseArguments("run_tests", runCall.arguments, false).args, args);
  assert.deepEqual(parseArguments("run_tests", JSON.stringify({ files: ["test\\unit.test.cjs", "./sub/b.spec.js"], scratch: null }), false),
    { args: { files: ["test/unit.test.cjs", "sub/b.spec.js"] } });
  assert.equal(parseArguments("run_tests", runCall.arguments, true).problem, TEXTS.cutOff);
  for (const [raw, detail] of [
    ['{"files":"unit.test.cjs"}', /invalid files/],
    ['{"files":["unit.test.cjs"],}', /not valid JSON/],
    ['{"paths":["unit.test.cjs"]}', /unexpected field: paths/],
    ['{"files":["unit.test.cjs"],"remember":true}', /unexpected field: remember/],
    ['{"files":["unit.test.cjs"],"args":["extra"]}', /unexpected field: args/],
    ['{"files":["unit.test.cjs"],"scratch":"yes"}', /invalid scratch/],
    ['null', /JSON object/],
  ]) {
    const parsed = parseArguments("run_tests", raw, false);
    assert.ok(parsed.problem.startsWith(TESTS.invalid), raw);
    assert.match(parsed.problem, detail, raw);
  }
});

for (const cacheDiscount of ["off", "on"]) {
  test("Every test call has an independent approval, even with reused IDs and cache " + cacheDiscount, async () => {
    const f = fixture({ settings: { cacheDiscount }, calls: [[runCall], [runCall], []] });
    await f.engine.ask(f.chat, "Run twice", { direct: true });
    assert.equal(f.cards().length, 2);
    assert.notEqual(f.cards()[0].id, f.cards()[1].id);
    assert.equal(f.launches.length, 2);
    assert.ok(f.launches.every(x => x.remember === false && !x.generic));
    assert.ok(f.requests.every(x => offered(x) && !x.tools.some((/** @type {any} */ t) => t.function.name === "delegate")));
    assert.match(f.requests[0].messages[0].content, /request run_tests/);
    assert.doesNotMatch(JSON.stringify(f.chat.cachePrefix || {}), /run_tests/);
    const preview = pinnedPrefixOf(f.chat, systemPrompt({ workspace: "fixture" }), f.settings);
    assert.ok(offered(preview));
    f.settings.testRunner = false;
    assert.ok(!offered(pinnedPrefixOf(f.chat, "", f.settings)));
    assert.deepEqual(f.events.filter(e => e.type === "error"), []);
  });

  test("A decline blocks re-prompting and survives Resume, cache " + cacheDiscount, async () => {
    const f = fixture({ settings: { cacheDiscount }, answer: { decision: "decline", remember: true }, calls: [[runCall], [runCall], []] });
    await f.engine.ask(f.chat, "Check");
    assert.equal(f.cards().length, 1);
    assert.equal(f.launches.length, 0);
    // Still offered, so the cached prefix holds; asked for again, it's refused with the decline's own words.
    assert.ok(offered(f.requests[1]));
    assert.equal(f.requests[1].messages[0].content, f.requests[0].messages[0].content);
    assert.deepEqual(f.chat.messages.filter((/** @type {any} */ m) => m.role === "tool").map((/** @type {any} */ m) => m.content), [TESTS.declined, TESTS.declined]);
    const saved = JSON.parse(JSON.stringify(f.chat));
    f.calls.push([runCall], []);
    await f.engine.resume(saved);
    assert.equal(f.cards().length, 1);
    assert.equal(f.launches.length, 0);
    f.calls.push([runCall], []);
    await f.engine.ask(saved, "Try a new task");
    assert.equal(f.cards().length, 2);
  });
}

for (const [what, opt] of Object.entries({
  "missing program": { settings: { testRunner: false } },
  "worker": { settings: { isSubagent: true } },
  "read-only": { settings: { readOnly: true } },
  "plan": { plan: true },
  "unavailable plan": { noPlan: true },
  "hand-edited arguments": { calls: [[{ ...runCall, arguments: JSON.stringify({ ...args, shell: true }) }]] },
  "combined calls": { calls: [[runCall, runCall], []] },
  "cut off": { finish: "length" },
  "steering": { sent: (/** @type {any} */ _s, /** @type {any} */ e) => { if (!e.did) { e.did = true; e.steer("Don't run."); } } },
  "permission switched off": { sent: (/** @type {any} */ s) => { s.testRunner = false; } },
  "permission switched on after send": { settings: { testRunner: false }, sent: (/** @type {any} */ s) => { s.testRunner = true; } },
})) test(what + " cannot start tests or open an approval", async () => {
  const f = fixture(opt);
  await f.engine.ask(f.chat, "Check", { readOnlyTurn: !!opt.plan });
  assert.ok(f.requests.length > 0);
  assert.deepEqual(f.launches, []);
  assert.equal(f.cards().length, 0);
  assert.ok(!f.events.some(e => e.type === "error"));
});

test("Stop and policy changes while a test card is visible win over Allow", async () => {
  for (const why of ["stop", "readOnly", "testRunner"]) {
    const f = fixture({ asked: (/** @type {any} */ s, /** @type {Engine} */ engine) => {
      if (why === "stop") engine.stop();
      else s[why] = why === "readOnly";
    } });
    await f.engine.ask(f.chat, "Run");
    assert.deepEqual(f.launches, []);
    assert.equal(f.cards().length, 1);
  }
});

test("Only an explicit approval can create a command exception", async () => {
  const f = fixture({ answer: { decision: "allow", remember: true } });
  await f.engine.ask(f.chat, "Check");
  assert.deepEqual(f.launches, [{ chat: f.chat.id, ...args, remember: true }]);
  assert.equal(f.cards().length, 1);
  const g = fixture({ remembered: true });
  await g.engine.ask(g.chat, "Again");
  assert.deepEqual(g.launches, [{ chat: g.chat.id, ...args, remember: false }]);
  assert.equal(g.cards().length, 0);
});

test("Step details are local and stay distinct when the provider repeats a call ID", async () => {
  const f = fixture({ calls: [[runCall], [runCall], []] });
  await f.engine.ask(f.chat, "Check twice");
  const steps = f.chat.messages.filter(m => m.role === "tool");
  assert.equal(steps.length, 2);
  assert.notEqual(steps[0].meta.testStep, steps[1].meta.testStep);
  assert.equal(steps[0].meta.invocation.command, "node --test ./unit.test.cjs");
  assert.equal(steps[0].meta.invocation.cwd, "fixture");
  for (const req of f.requests) assert.doesNotMatch(JSON.stringify(req.messages), /node --test|invocation|testStep/);
});

test("Diagnostics distinguish changes to the available test tools from a cache drop", () => {
  const { engine, chat } = fixture();
  const record = (/** @type {number} */ cached, /** @type {boolean} */ tests) =>
    engine._watchCacheDrop(chat, "model-a", { prompt_tokens: 15000, prompt_tokens_details: { cached_tokens: cached } }, true, tests);
  const usage = /** @type {any} */ (chat.usage);
  record(14000, true);
  record(0, false);
  record(14000, false);
  record(0, true);
  assert.equal(usage.cacheDrops || 0, 0);
  record(14000, true);
  record(0, true);
  assert.equal(usage.cacheDrops, 1);
});

test("New input during a card takes priority over Allow and explains the skip", async () => {
  const f = fixture({ asked: (/** @type {any} */ _s, /** @type {Engine} */ engine) => engine.steer("Wait for the new inputs.") });
  await f.engine.ask(f.chat, "Run");
  assert.equal(f.cards().length, 1);
  assert.deepEqual(f.launches, []);
  const step = f.chat.messages.find(m => m.role === "tool");
  assert.ok(step?.content.startsWith(TESTS.steered));
  assert.match(step?.content || "", /Wait for the new inputs/);
  assert.match(step?.meta.summary || "", /your message/);
  assert.match(TESTS.tool.function.description, /no writes or child processes/);
  assert.match(f.cards()[0].reason, /no writes or child processes/);
});

test("Cut-off run_tests calls report TEXTS.cutOff when offered, stay distinct from unavailable, stopped, and malformed", async () => {
  const stepOf = (/** @type {any} */ f) => f.chat.messages.find((/** @type {any} */ m) => m.role === "tool");

  // 1. Offered + finishReason:"length" with incomplete JSON -> TEXTS.cutOff, 0 launches, 0 approvals.
  const inc = fixture({ finish: "length", calls: [[{ ...runCall, arguments: '{"files":["test/a' }], []] });
  await inc.engine.ask(inc.chat, "Check");
  assert.equal(inc.launches.length, 0);
  assert.equal(inc.cards().length, 0);
  assert.equal(stepOf(inc)?.content, TEXTS.cutOff);

  // 2. Offered + finishReason:"length" with syntactically valid JSON -> still TEXTS.cutOff, 0 launches, 0 approvals.
  const validCut = fixture({ finish: "length", calls: [[runCall], []] });
  await validCut.engine.ask(validCut.chat, "Check");
  assert.equal(validCut.launches.length, 0);
  assert.equal(validCut.cards().length, 0);
  assert.equal(stepOf(validCut)?.content, TEXTS.cutOff);

  // 3. Contrasting controls: never offered, disabled after send, plan turn, stopped, malformed on complete reply.
  const unoffered = fixture({ settings: { testRunner: false }, finish: "length", calls: [[{ ...runCall, arguments: '{"files":["test/a' }], []] });
  await unoffered.engine.ask(unoffered.chat, "Check");
  assert.equal(stepOf(unoffered)?.content, TESTS.unavailable);

  const disabledAfter = fixture({ finish: "length", sent: (/** @type {any} */ s) => { s.testRunner = false; }, calls: [[{ ...runCall, arguments: '{"files":["test/a' }], []] });
  await disabledAfter.engine.ask(disabledAfter.chat, "Check");
  assert.equal(stepOf(disabledAfter)?.content, TESTS.unavailable);

  const planCut = fixture({ finish: "length", calls: [[{ ...runCall, arguments: '{"files":["test/a' }], []] });
  await planCut.engine.ask(planCut.chat, "Plan", { readOnlyTurn: true });
  assert.equal(stepOf(planCut)?.content, TEXTS.readOnlyTurn);

  const stoppedCut = fixture({ finish: "length", sent: (/** @type {any} */ _s, /** @type {Engine} */ e) => e.stop(), calls: [[{ ...runCall, arguments: '{"files":["test/a' }], []] });
  await stoppedCut.engine.ask(stoppedCut.chat, "Check");
  assert.equal(stepOf(stoppedCut)?.content, TEXTS.notRunStopped);

  const malformed = fixture({ calls: [[{ ...runCall, arguments: '{"files":["test/a' }], []] });
  await malformed.engine.ask(malformed.chat, "Check");
  assert.ok(stepOf(malformed)?.content.startsWith(TESTS.invalid));
  assert.match(stepOf(malformed)?.content || "", /not valid JSON/);
});
