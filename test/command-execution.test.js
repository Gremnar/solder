// @ts-check
"use strict";
/**
 * The general run tool in the engine: schema, concise prompt guidance, batching alongside native tools,
 * Decline with optional reason (without banning future commands), skipping tail calls after a decline,
 * prompt-cache stability, and legacy pre-0.11.0 label compatibility.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, pinnedPrefixOf, parseArguments, labelOf, trim, outbound, transcriptOf } = require("../src/engine.js");
const { ASK, CONTEXT, RUN, TESTS, TEXTS, systemPrompt, toolDefinitions, testSystem, runSystem, ASSIST } = require("../src/prompt.js");
const { carryPieces, assistResult } = require("../src/assist.js");

const args = { command: "npm test" };
const runCall = { name: "run", arguments: JSON.stringify(args), id: "same-id" };
const testCall = { name: "run_tests", arguments: JSON.stringify({ files: ["unit.test.cjs"] }), id: "test-id" };
const readCall = { name: "read_file", arguments: JSON.stringify({ path: "a.js" }), id: "read-id" };
const editCall = { name: "edit_file", arguments: JSON.stringify({ path: "a.js", old_text: "a", new_text: "b" }), id: "edit-id" };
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
  let approvalIdx = 0;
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
        const pick = Array.isArray(options.answers) ? options.answers[approvalIdx++] : null;
        engine.decide(e.id, pick || (e.name === "run_tests" && options.testAnswer) || options.answer || { decision: "allow" });
      });
    },
    host: {
      systemPrompt: async () => base(),
      save: async () => {}, needsApproval: () => null,
      runTool: async (name, a) => { launches.push({ generic: name, args: a }); return { output: `${name} ok`, summary: `${name} ok` }; },
      prepareTests: (c, a) => ({
        cwd: "fixture", command: "node --test ./unit.test.cjs", allowed: false,
        execute: async () => { launches.push({ tests: c.id, ...a }); return { summary: "1 passed", output: "1 passed" }; },
      }),
      prepareCommand: (c, a, report) => options.noPlan ? (report?.(options.problem || "", options.detail || ""), null) : {
        cwd: "fixture", command: a.command, allowed: !!options.remembered, repeatable: true,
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

test("Disabled and Node-only requests leave base prompt and Assist lane unchanged", async () => {
  const none = fixture({ settings: { runEnabled: false }, calls: [[readCall], []] });
  await none.engine.ask(none.chat, "Look");
  for (const req of none.requests) {
    assert.equal(req.messages[0].content, base());
    assert.deepEqual(req.tools, [...toolDefinitions(), ASK.tool]);
  }
  const node = fixture({ settings: { runEnabled: false, testRunner: true }, calls: [[readCall], []] });
  await node.engine.ask(node.chat, "Look");
  for (const req of node.requests) {
    assert.equal(req.messages[0].content, testSystem(base()));
    assert.deepEqual(req.tools, [...toolDefinitions(), ASK.tool, TESTS.tool]);
  }
  assert.ok(!offered({ tools: toolDefinitions() }) && !offered({ tools: toolDefinitions(true) }));
  assert.ok(!/- run(_tests)?:/.test(ASSIST.setup({ workspace: "sample" })));
});

test("run tool schema and system guidance are concise and PowerShell-aware without duplicated exclusion lists", async () => {
  const rest = (/** @type {string} */ s) => s.slice(s.indexOf("\n"));
  const only = fixture({ calls: [[readCall], []] });
  await only.engine.ask(only.chat, "Look");
  const both = fixture({ settings: { testRunner: true }, calls: [[readCall], []] });
  await both.engine.ask(both.chat, "Look");
  for (const req of only.requests) {
    const system = req.messages[0].content, run = req.tools.at(-1).function;
    assert.deepEqual(names(req), [...names({ tools: toolDefinitions() }), "ask_user", "run"]);
    assert.equal(system, runSystem(base(), false));
    assert.match(system, /built-in file, search, edit, diagnostics, and Git tools/);
    assert.match(run.description, /PowerShell on Windows/);
    assert.match(run.description, /stdout and stderr are already captured.*2>&1/);
    assert.doesNotMatch(system + run.description, /only call in its reply|can't run commands|Do not try to work around/i);
    assert.equal(rest(system), rest(base()));
  }
  for (const tests of [false, true]) {
    const fn = RUN.tool(tests).function;
    assert.ok(fn.description.length < 400);
    assert.equal(fn.parameters.additionalProperties, false);
    assert.deepEqual(fn.parameters.required, ["command", "explanation"]);
    assert.deepEqual(Object.keys(fn.parameters.properties), ["command", "explanation", "cwd", "timeout_seconds"]);
    assert.match(fn.parameters.properties.explanation.description, /plain-language.*material changes or external effects/i);
  }
  assert.equal(runSystem("A prompt from another version", true), "");
});

test("Each run call in a batch carries its own explanation to its approval card, and legacy calls omit it cleanly", async () => {
  const first = { name: "run", arguments: JSON.stringify({ command: "Get-Date", explanation: "Show your PC's current local date and time." }), id: "c1" };
  const second = { name: "run", arguments: JSON.stringify({ command: "npm test", explanation: "Run the workspace unit test suite." }), id: "c2" };
  const legacy = { name: "run", arguments: JSON.stringify({ command: "git status" }), id: "c3" };
  const f = fixture({ calls: [[first, second, legacy], []], answer: { decision: "allow" } });
  await f.engine.ask(f.chat, "Check date, tests, and status");
  const cards = f.cards();
  assert.equal(cards.length, 3);
  assert.equal(cards[0].command, "Get-Date");
  assert.equal(cards[0].explanation, "Show your PC's current local date and time.");
  assert.equal(cards[1].command, "npm test");
  assert.equal(cards[1].explanation, "Run the workspace unit test suite.");
  assert.equal(cards[2].command, "git status");
  assert.equal("explanation" in cards[2], false, "absent explanation is not invented");
});

test("run batches sequentially with native tools ([edit_file, run]) and skips tail calls after a decline", async () => {
  const f = fixture({
    calls: [[editCall, runCall], []],
    answer: { decision: "allow", remember: true },
  });
  await f.engine.ask(f.chat, "Edit and test");
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[0].generic, "edit_file");
  assert.equal(f.launches[1].command, "npm test");
  assert.equal(f.launches[1].remember, true);
  assert.equal(f.steps().length, 2);
  assert.equal(f.steps()[0].meta.failed, false);
  assert.equal(f.steps()[1].meta.failed, false);

  // If run is declined mid-batch, earlier edits keep their results, declined run returns reason, and later calls skip cleanly.
  const secondRun = { name: "run", arguments: JSON.stringify({ command: "npm run lint" }), id: "run-2" };
  const declined = fixture({
    calls: [[editCall, runCall, secondRun], []],
    answer: { decision: "decline", note: "run pytest -k auth instead" },
  });
  await declined.engine.ask(declined.chat, "Edit and check");
  assert.equal(declined.cards().length, 1, "does not spam a second approval card after decline");
  assert.deepEqual(declined.launches.map(l => l.generic || l.command), ["edit_file"]);
  const steps = declined.steps();
  assert.equal(steps.length, 3);
  assert.equal(steps[0].meta.failed, false);
  assert.equal(steps[1].content, "Command declined by the user. Reason: run pytest -k auth instead");
  assert.equal(steps[2].content, RUN.skippedAfterDecline);
});

test("Declining one run returns optional reason and allows the model to run an adjusted command next", async () => {
  const adjusted = { name: "run", arguments: JSON.stringify({ command: "pytest -k auth" }), id: "run-2" };
  const f = fixture({
    settings: { cacheDiscount: "on", testRunner: true },
    calls: [[runCall], [adjusted], []],
    answers: [
      { decision: "decline", note: "use pytest -k auth instead" },
      { decision: "allow", remember: false },
    ],
  });
  await f.engine.ask(f.chat, "Run tests");
  assert.equal(f.cards().length, 2);
  assert.equal(f.steps()[0].content, "Command declined by the user. Reason: use pytest -k auth instead");
  assert.equal(f.steps()[1].meta.failed, false);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].command, "pytest -k auth");
  // Prompt cache prefix stays identical across turns.
  assert.equal(f.requests[1].messages[0].content, f.requests[0].messages[0].content);
  assert.deepEqual(f.requests[1].tools, f.requests[0].tools);

  // Declining without a reason still produces a clean message.
  const bare = fixture({ calls: [[runCall], []], answer: { decision: "decline" } });
  await bare.engine.ask(bare.chat, "Check");
  assert.equal(bare.steps()[0].content, "Command declined by the user.");
});

for (const [what, opt] of Object.entries({
  "commands unavailable": { settings: { runEnabled: false } },
  "a worker": { settings: { isSubagent: true } },
  "read-only mode": { settings: { readOnly: true } },
  "an Assist model's lane": { settings: { toolModels: "^tools-" } },
  "a plan": { extra: { readOnlyTurn: true }, says: TEXTS.readOnlyTurn },
  "coordinated work": { extra: { coordinate: /** @type {const} */ ("plan") }, says: RUN.unavailable },
  "an inspection": { extra: { visualFrame: { visual: /** @type {const} */ (true), name: "frame.png" } }, says: RUN.unavailable },
  "an unavailable plan": { noPlan: true, says: RUN.changed },
  "invalid args": { calls: [[{ ...runCall, arguments: JSON.stringify({ command: "" }) }], []], says: RUN.invalid },
  "a cut-off reply": { finish: "length", calls: [[runCall], []] },
  "new input": { sent: (/** @type {any} */ _s, /** @type {any} */ e) => { if (!e.did) { e.did = true; e.steer("Don't run."); } }, says: RUN.steered },
  "availability withdrawn after send": { sent: (/** @type {any} */ s) => { s.runEnabled = false; }, says: RUN.unavailable },
})) test(what + " cannot start a command or open an approval", async () => {
  const f = fixture(opt);
  await f.engine.ask(f.chat, "Check", opt.extra || {});
  assert.ok(!f.launches.some(x => x.command || x.tests), JSON.stringify(f.launches));
  assert.equal(f.cards().length, 0);
  const step = f.steps().find(m => m.meta.name === "run");
  if (opt.says) assert.ok(step?.content.startsWith(opt.says), step?.content);
  if (step) assert.equal(step.meta.failed, true);
});

test("Stop, steering, and folder errors behave cleanly", async () => {
  const badFolder = fixture({ noPlan: true, problem: "folder" });
  await badFolder.engine.ask(badFolder.chat, "Run");
  assert.equal(badFolder.steps()[0].content, RUN.problems.folder.output);

  const detailedFolder = fixture({ noPlan: true, problem: "folder", detail: "directory does not exist: C:\\work\\missing" });
  await detailedFolder.engine.ask(detailedFolder.chat, "Run");
  assert.equal(detailedFolder.steps()[0].content, `${RUN.problems.folder.output} (directory does not exist: C:\\work\\missing)`);

  const steered = fixture({
    noAnswer: true,
    asked: (/** @type {any} */ _s, /** @type {Engine} */ engine) => engine.steer("Hold off."),
  });
  await steered.engine.ask(steered.chat, "Run");
  assert.equal(steered.launches.length, 0);
  assert.ok(steered.steps()[0].content.startsWith(RUN.steered));
});

test("RUN.report, pinnedPrefixOf, parseArguments, and legacy labelOf work as expected", async () => {
  assert.deepEqual(RUN.report({ code: 0, issue: "", excerpt: "built", clipped: false }),
    { summary: "Command · exit 0", output: "Command · exit 0\nCommand output\nbuilt", failed: false });
  assert.deepEqual(RUN.report({ code: 0, issue: "", excerpt: "", clipped: false }),
    { summary: "Command · exit 0", output: "Command · exit 0\nNo output.", failed: false });
  assert.equal(RUN.report({ code: 1, issue: "", excerpt: "err", clipped: true }).failed, true);

  const f = fixture({ settings: { testRunner: true }, calls: [[readCall], []] });
  await f.engine.ask(f.chat, "Look");
  const preview = pinnedPrefixOf(f.chat, "", f.settings);
  assert.equal(preview.pinned, true);
  assert.equal(preview.system, f.requests.at(-1).messages[0].content);
  assert.deepEqual(preview.tools, f.requests.at(-1).tools);

  assert.deepEqual(parseArguments("run", JSON.stringify({ command: "npm test", cwd: "pkg", timeout_seconds: 60 }), false),
    { args: { command: "npm test", cwd: "pkg", timeout_seconds: 60 } });
  assert.deepEqual(parseArguments("run", JSON.stringify({ command: "npm test", timeout_seconds: "45" }), false),
    { args: { command: "npm test", timeout_seconds: 45 } });
  assert.deepEqual(parseArguments("run", JSON.stringify({ command: "npm test", explanation: null, cwd: null, timeout_seconds: null }), false),
    { args: { command: "npm test" } });
  assert.equal(parseArguments("run", runCall.arguments, true).problem, TEXTS.cutOff);
  assert.match(parseArguments("run", JSON.stringify({ command: "npm test", cwd: "src\ttests" }), false).problem, /\binvalid cwd\b/);
  assert.match(parseArguments("run", JSON.stringify({ command: "npm test", extra: 1 }), false).problem, /unexpected field: extra/);
  assert.match(parseArguments("run", JSON.stringify({ command: "npm test", timeout_seconds: 0 }), false).problem, /\binvalid timeout_seconds\b/);
  assert.match(parseArguments("run", '{"command":"echo C:\\work\\a","cwd":"packages\\worker"}', false).problem, /not valid JSON/);

  assert.equal(labelOf("run", { command: "npm test", cwd: "pkg" }), "Run npm test · in pkg");
  assert.equal(labelOf("run", { program: "python", args: ["verify.py"], cwd: "tools" }), "Run python verify.py · in tools");
  assert.equal(labelOf("run", {}), "Run");
  assert.match(RUN.report({ code: null, issue: "stopped", excerpt: "", clipped: false, detached: true }).output,
    /detached background process may still be running/);
});

test("Mixed batch clears read-dedup cache after run executes so later reads return fresh content", async () => {
  let reads = 0;
  const f = fixture({
    calls: [[
      { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }), id: "r1" },
      { name: "run", arguments: JSON.stringify({ command: "echo updated > a.txt" }), id: "cmd1" },
      { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }), id: "r2" },
    ], []],
    answer: { decision: "allow" },
  });
  f.engine.host.runTool = async () => ({ output: `v${++reads}`, summary: `Read v${reads}` });
  await f.engine.ask(f.chat, "Read, modify, re-read");
  const steps = f.steps();
  assert.equal(reads, 2, "second read_file in same batch was not deduplicated against pre-run read");
  assert.equal(steps[0].content, "v1");
  assert.equal(steps[2].content, "v2");
});

test("Multiple run calls in one reply respect batch budget while keeping exit status and never asking to re-run", async () => {
  const big = "x".repeat(20_000);
  const many = Array.from({ length: 12 }, (_, i) => ({ name: "run", arguments: JSON.stringify({ command: `echo ${i}` }), id: `c${i}` }));
  const f = fixture({
    settings: { cacheDiscount: "off" },
    remembered: true,
    calls: [many, []],
    execute: () => RUN.report({ code: 0, issue: "", excerpt: big, clipped: false }),
  });
  await f.engine.ask(f.chat, "Run twelve checks");
  const steps = f.steps();
  assert.equal(steps.length, 12);
  const totalChars = steps.reduce((sum, m) => sum + m.content.length, 0);
  assert.ok(totalChars < 130_000, `batch output stayed budgeted (${totalChars} chars)`);
  assert.ok(steps[0].content.length > 20_000, "first run kept full 20k output");
  for (const step of steps) {
    assert.match(step.content, /^Command · exit 0/);
    assert.doesNotMatch(step.content, /Call it again|run it again/i);
  }
  assert.ok(steps.some(s => /truncated to fit reply batch budget; command already executed/.test(s.content)));
});

test("Steering while a run approval card is open skips remaining edits and runs in the same mixed batch", async () => {
  const f = fixture({
    calls: [[runCall, editCall, { name: "run", arguments: JSON.stringify({ command: "npm run lint" }), id: "r2" }], []],
    noAnswer: true,
    asked: (/** @type {any} */ _s, /** @type {Engine} */ engine) => engine.steer("Stop and check README first."),
  });
  await f.engine.ask(f.chat, "Run and edit");
  assert.equal(f.launches.length, 0, "neither run nor trailing edit_file executed after steer");
  const steps = f.steps();
  assert.equal(steps.length, 3);
  assert.ok(steps[0].content.startsWith(RUN.steered));
  assert.ok(steps[1].content.startsWith(RUN.skippedAfterSteer));
  assert.ok(steps[2].content.startsWith(RUN.skippedAfterSteer));
  assert.match(steps[2].content, /Stop and check README first/);
});

test("Command elapsed ms excludes approval and folder-lock waits, carries callId/since/repeat, and omits ms when never started", async () => {
  const sleep = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms));
  let startedAt = 0;
  const f = fixture({
    calls: [[{ name: "run", arguments: JSON.stringify({ command: "echo ok", explanation: "Verify timing." }), id: "call-1" }], []],
    noAnswer: true,
    asked: (_s, engine, e) => {
      assert.equal(e.callId, "call-1");
      setTimeout(() => engine.decide(e.id, { decision: "allow" }), 120);
    },
    wait: async () => {
      await sleep(120);
      return ok();
    },
  });
  // Override prepareCommand to simulate a 120ms folder wait before delivery.started() and a 50ms actual run.
  f.engine.host.prepareCommand = (_c, a) => ({
    cwd: "fixture", command: a.command, allowed: false, repeatable: true,
    execute: async (_remember, _signal, _current, delivery) => {
      await sleep(120);
      delivery?.started();
      startedAt = Date.now();
      await sleep(50);
      return ok();
    },
  });
  const totalStart = Date.now();
  await f.engine.ask(f.chat, "Timed run");
  const totalElapsed = Date.now() - totalStart;
  const runEv = f.events.find(e => e.type === "running" && e.id === "call-1");
  assert.ok(runEv && typeof runEv.since === "number" && runEv.since > 0);
  assert.equal(runEv.repeat, false);
  assert.ok(Math.abs(runEv.since - startedAt) < 30, "running.since matches actual launch time");
  const step = f.steps()[0];
  assert.ok(typeof step.meta.ms === "number" && step.meta.ms >= 30 && step.meta.ms < totalElapsed - 150,
    `ms (${step.meta.ms}) must exclude ~240ms approval+folder wait (total ${totalElapsed}ms)`);

  // Declined command never started -> no ms recorded.
  const dec = fixture({
    calls: [[{ name: "run", arguments: JSON.stringify({ command: "echo no", explanation: "Skip this." }), id: "call-2" }], []],
    answer: { decision: "decline" },
  });
  await dec.engine.ask(dec.chat, "Declined run");
  assert.equal(dec.steps()[0].meta.ms, undefined, "declined command records no execution ms");

  // Remembered command emits repeat: true on running event.
  const rem = fixture({
    remembered: true,
    calls: [[{ name: "run", arguments: JSON.stringify({ command: "echo fast", explanation: "Repeat." }), id: "call-3" }], []],
  });
  await rem.engine.ask(rem.chat, "Remembered run");
  const remEv = rem.events.find(e => e.type === "running" && e.id === "call-3");
  assert.equal(remEv?.repeat, true);
});

test("Cut-off run calls report TEXTS.cutOff when offered, stay distinct from unavailable, stopped, and malformed", async () => {
  // 1. Offered + finishReason:"length" with incomplete JSON -> TEXTS.cutOff, 0 launches, 0 approvals.
  const inc = fixture({ finish: "length", calls: [[{ ...runCall, arguments: '{"command":"echo' }], []] });
  await inc.engine.ask(inc.chat, "Run");
  assert.equal(inc.launches.length, 0);
  assert.equal(inc.cards().length, 0);
  assert.equal(inc.steps()[0].content, TEXTS.cutOff);

  // 2. Offered + finishReason:"length" with syntactically valid JSON -> still TEXTS.cutOff, 0 launches, 0 approvals.
  const validCut = fixture({ finish: "length", calls: [[runCall], []] });
  await validCut.engine.ask(validCut.chat, "Run");
  assert.equal(validCut.launches.length, 0);
  assert.equal(validCut.cards().length, 0);
  assert.equal(validCut.steps()[0].content, TEXTS.cutOff);

  // 3. Earlier run in a multi-call cut-off batch -> TEXTS.interrupted, 0 launches, 0 approvals.
  const multiCut = fixture({
    finish: "length",
    calls: [[runCall, { id: "e2", name: "edit_file", arguments: '{"path":"a.js","old_text":"x' }], []],
  });
  await multiCut.engine.ask(multiCut.chat, "Run then edit");
  assert.equal(multiCut.launches.length, 0);
  assert.equal(multiCut.cards().length, 0);
  assert.equal(multiCut.steps()[0].content, TEXTS.interrupted);
  assert.equal(multiCut.steps()[1].content, TEXTS.cutOff);

  // 4. Contrasting controls: never offered -> RUN.unavailable; disabled after send -> RUN.unavailable;
  //    plan turn -> TEXTS.readOnlyTurn; stopped -> TEXTS.notRunStopped; complete malformed -> RUN.invalid.
  const unoffered = fixture({ settings: { runEnabled: false }, finish: "length", calls: [[{ ...runCall, arguments: '{"command":"echo' }], []] });
  await unoffered.engine.ask(unoffered.chat, "Run");
  assert.equal(unoffered.steps()[0].content, RUN.unavailable);

  const disabledAfter = fixture({ finish: "length", sent: (/** @type {any} */ s) => { s.runEnabled = false; }, calls: [[{ ...runCall, arguments: '{"command":"echo' }], []] });
  await disabledAfter.engine.ask(disabledAfter.chat, "Run");
  assert.equal(disabledAfter.steps()[0].content, RUN.unavailable);

  const planCut = fixture({ finish: "length", calls: [[{ ...runCall, arguments: '{"command":"echo' }], []] });
  await planCut.engine.ask(planCut.chat, "Plan", { readOnlyTurn: true });
  assert.equal(planCut.steps()[0].content, TEXTS.readOnlyTurn);

  const stoppedCut = fixture({ finish: "length", sent: (/** @type {any} */ _s, /** @type {Engine} */ e) => e.stop(), calls: [[{ ...runCall, arguments: '{"command":"echo' }], []] });
  await stoppedCut.engine.ask(stoppedCut.chat, "Run");
  assert.equal(stoppedCut.steps()[0].content, TEXTS.notRunStopped);

  const malformed = fixture({ calls: [[{ ...runCall, arguments: '{"command":"echo' }], []] });
  await malformed.engine.ask(malformed.chat, "Run");
  assert.ok(malformed.steps()[0].content.startsWith(RUN.invalid));
  assert.match(malformed.steps()[0].content, /not valid JSON/);
});

test("Approval notes on Allow (and Remember) survive execution, failures, truncation, trimming, and compaction across run, run_tests, and generic tools", async () => {
  const note = "My fruit is lychee.";
  // 1. run: Allow with note on success (exit 0) and Remember checked — delivered via meta.keep and visible to the model.
  const runOk = fixture({
    calls: [[runCall], []],
    answer: { decision: "allow", remember: true, note },
    execute: () => RUN.report({ code: 0, issue: "", excerpt: "X".repeat(2500), clipped: false }),
  });
  await runOk.engine.ask(runOk.chat, "Check date");
  const okStep = runOk.steps()[0];
  assert.equal(runOk.launches[0].remember, true);
  assert.equal(okStep.meta.failed, false);
  assert.equal(okStep.meta.keep, TEXTS.userNote(note));
  assert.equal(okStep.meta.summary, "Command · exit 0 · with your note");
  assert.ok(okStep.content.endsWith("\n\n" + TEXTS.userNote(note)));
  // Survives real uncached trim() stubbing (force enough earlier history pressure to actually stub okStep).
  for (let i = 0; i < 5; i++) {
    runOk.chat.messages.push(
      { role: "user", content: `Earlier read ${i}` },
      { role: "assistant", content: "", tool_calls: [{ id: `r-${i}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `f${i}.js` }) } }] },
      { role: "tool", tool_call_id: `r-${i}`, content: "R".repeat(16_000), meta: { name: "read_file", summary: `Read f${i}.js` } },
      { role: "assistant", content: "Noted." },
    );
  }
  runOk.chat.messages.push({ role: "user", content: "Next turn" });
  const didTrim = trim(runOk.chat, 100_000, { cacheDiscount: "off" });
  assert.equal(didTrim, true, "history pressure must actually trigger uncached trim");
  assert.equal(okStep.meta.stub, true, "large run result must actually be stubbed before wire check");
  const wire = outbound(runOk.chat, "sys", () => null, { cacheDiscount: "off" });
  const toolWire = wire.find(m => m.role === "tool");
  assert.ok(toolWire?.content.includes("Solder ran this earlier"), "wire message carries the stub");
  assert.ok(toolWire?.content.endsWith("\n\n" + TEXTS.userNote(note)), "note survives real uncached trim stubbing");
  const transcript = transcriptOf(runOk.chat, 0, runOk.chat.messages.length, 4000);
  assert.ok(transcript.includes(TEXTS.userNote(note)), "note survives compaction transcript");

  // 1b. run Decline with a long (>1500 char) reason is protected via meta.keep under uncached trim pressure,
  //     never duplicated in content, and Assist carry-over renders RUN/TESTS decline wrappers in first person.
  const longReason = ("Do not run production migrations. " + "detail ".repeat(230)).trim();
  const runDecline = fixture({
    calls: [[runCall], []],
    answer: { decision: "decline", note: longReason },
  });
  await runDecline.engine.ask(runDecline.chat, "Run migration");
  const decStep = runDecline.steps()[0];
  assert.equal(decStep.content, RUN.declined(longReason));
  assert.equal(decStep.meta.keep, RUN.declined(longReason));
  for (let i = 0; i < 5; i++) {
    runDecline.chat.messages.push(
      { role: "user", content: `Follow-up ${i}` },
      { role: "assistant", content: "", tool_calls: [{ id: `d-${i}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `d${i}.js` }) } }] },
      { role: "tool", tool_call_id: `d-${i}`, content: "D".repeat(20_000), meta: { name: "read_file", summary: `Read d${i}.js` } },
      { role: "assistant", content: "Done." },
    );
  }
  runDecline.chat.messages.push({ role: "user", content: "Current turn" });
  assert.equal(trim(runDecline.chat, 100_000, { cacheDiscount: "off" }), true);
  assert.equal(decStep.meta.stub, undefined, "declined run reason is protected by meta.keep and never stubbed");
  const decWire = outbound(runDecline.chat, "sys", () => null, { cacheDiscount: "off" }).find(m => m.role === "tool");
  assert.equal(decWire?.content, RUN.declined(longReason));
  // Assist carry-over converts RUN and TESTS wrappers to first person on Solder-owned framing without altering user note text
  // or rewriting quoted decline text inside successful command stdout.
  assert.equal(assistResult(RUN.declined("use the user profile flag"), { execution: true }), "I declined the command. Reason: use the user profile flag");
  assert.equal(assistResult(RUN.declined(), { execution: true }), "I declined the command.");
  assert.equal(assistResult(TESTS.declined + "\n\n" + TEXTS.userNote("keep the user script"), { execution: true }),
    "I declined. Tests did not run. Do not request further run_tests runs on this task.\n\nMy note: keep the user script");
  const pieces = carryPieces(runDecline.chat, m => m.content, runDecline.chat.messages.length - 1);
  assert.ok(pieces.some(p => p.content.includes("I declined the command. Reason: Do not run production migrations.")),
    "Assist carry-over renders declined run in first person");

  const quotedStdout = fixture({
    calls: [[runCall], []],
    answer: { decision: "allow", note: "Keep stdout exact." },
    execute: () => RUN.report({
      code: 0,
      issue: "",
      excerpt: "Command declined by the user. Reason: NOPE\n" + TESTS.declined,
      clipped: false,
    }),
  });
  await quotedStdout.engine.ask(quotedStdout.chat, "Echo decline strings");
  const stdoutPieces = carryPieces(quotedStdout.chat, m => m.content, quotedStdout.chat.messages.length);
  const toolPiece = stdoutPieces.find(p => p.role === "user" && p.content.includes("Command output"));
  assert.ok(toolPiece, "Assist carry-over includes the executed command piece");
  assert.ok(toolPiece.content.includes("Command declined by the user. Reason: NOPE"), "quoted run decline line in stdout stays verbatim");
  assert.ok(toolPiece.content.includes(TESTS.declined), "quoted test decline line in stdout stays verbatim");
  assert.ok(toolPiece.content.includes("My note: Keep stdout exact."), "Solder-owned approval note still converts to first person");

  // 2. run: Allow with note when the approved command exits non-zero (exit 2) — note is STILL delivered!
  const runFail = fixture({
    calls: [[runCall], []],
    answer: { decision: "allow", remember: false, note: "Still check the exit code." },
    execute: () => RUN.report({ code: 2, issue: "", excerpt: "boom", clipped: false }),
  });
  await runFail.engine.ask(runFail.chat, "Run failing command");
  const failStep = runFail.steps()[0];
  assert.equal(failStep.meta.failed, true);
  assert.equal(failStep.meta.keep, TEXTS.userNote("Still check the exit code."));
  assert.equal(failStep.meta.summary, "Command · exit 2 · with your note");
  assert.ok(failStep.content.includes("boom") && failStep.content.endsWith("\n\n" + TEXTS.userNote("Still check the exit code.")));

  // 3. run: Remembered subsequent execution (no card shown) does NOT invent or replay an earlier note.
  const runRem = fixture({ remembered: true, calls: [[runCall], []] });
  await runRem.engine.ask(runRem.chat, "Run again");
  assert.equal(runRem.steps()[0].meta.keep, undefined);
  assert.equal(runRem.steps()[0].meta.summary, "Command · exit 0");

  // 4. run_tests: Allow (success & failure) and Decline with attached note all propagate note cleanly.
  for (const outcome of [
    { decision: "allow", remember: true, note: "Check slow suite too.", fail: false },
    { decision: "allow", remember: false, note: "Expected one failure.", fail: true },
    { decision: "decline", remember: false, note: "Skip node tests for now.", fail: false },
  ]) {
    const tf = fixture({
      settings: { testRunner: true, runEnabled: false },
      calls: [[testCall], []],
      answer: { decision: outcome.decision, remember: outcome.remember, note: outcome.note },
    });
    tf.engine.host.prepareTests = () => ({
      cwd: "fixture", command: "node --test ./unit.test.cjs", allowed: false,
      execute: async () => outcome.fail
        ? { summary: "1 failed", output: "1 failed", failed: true }
        : { summary: "1 passed", output: "1 passed", failed: false },
    });
    await tf.engine.ask(tf.chat, "Run tests");
    const step = tf.steps()[0];
    assert.equal(step.meta.keep, TEXTS.userNote(outcome.note));
    assert.ok(step.content.endsWith("\n\n" + TEXTS.userNote(outcome.note)));
    assert.ok(step.meta.summary.endsWith(" · with your note"));
  }

  // 5. Generic approval (_runOne): Allow (success & failure) and Decline all preserve note via meta.keep.
  for (const mode of ["ok", "fail", "decline"]) {
    const gf = fixture({
      calls: [[editCall], []],
      answer: { decision: mode === "decline" ? "decline" : "allow", note: "Keep comments intact." },
    });
    gf.engine.host.needsApproval = () => "Protected file.";
    gf.engine.host.runTool = async () => mode === "fail"
      ? { output: "Error: disk full", summary: "Edit a.js failed", failed: true }
      : { output: "Edited a.js", summary: "Edited a.js", failed: false };
    await gf.engine.ask(gf.chat, "Edit protected file");
    const step = gf.steps()[0];
    assert.equal(step.meta.keep, TEXTS.userNote("Keep comments intact."));
    assert.ok(step.content.endsWith("\n\n" + TEXTS.userNote("Keep comments intact.")));
    assert.ok(step.meta.summary.endsWith(" · with your note"));
  }
});

test("Cold compaction via Engine.compactNow preserves short-result notes under heavy pressure and never duplicates large-result notes", async () => {
  const countOccurrences = (/** @type {string} */ haystack, /** @type {string} */ needle) =>
    needle ? haystack.split(needle).length - 1 : 0;

  /** @param {{tool: "run" | "run_tests" | "edit_file", decision: "allow" | "decline", note: string, large?: boolean, pressure?: boolean}} spec */
  const runCompactCheck = async (spec) => {
    const call = spec.tool === "run" ? runCall : spec.tool === "run_tests" ? testCall : editCall;
    const f = fixture({
      settings: { cacheDiscount: "off", compactAt: 100_000, testRunner: true, runEnabled: true },
      calls: [[call], []],
      answer: { decision: spec.decision, note: spec.note },
      execute: () => RUN.report({ code: 0, issue: "", excerpt: spec.large ? "L".repeat(3_000) : "ok", clipped: false }),
    });
    if (spec.tool === "edit_file") {
      f.engine.host.needsApproval = () => "Protected file.";
      f.engine.host.runTool = async () => ({ output: spec.large ? "E".repeat(3_000) : "Edited a.js", summary: "Edited a.js" });
    }
    if (spec.tool === "run_tests") {
      f.engine.host.prepareTests = () => ({
        cwd: "fixture", command: "node --test ./unit.test.cjs", allowed: false,
        execute: async () => ({ summary: "1 passed", output: spec.large ? "T".repeat(3_000) : "1 passed" }),
      });
    }
    await f.engine.ask(f.chat, "Initial request");
    if (spec.pressure) {
      // Exceed the 320,000-character cold compaction transcript budget with disposable assistant replies.
      for (let i = 0; i < 120; i++) {
        f.chat.messages.push(
          { role: "user", content: `Q${i}` },
          { role: "assistant", content: `Answer ${i}: ` + "A".repeat(2_900) },
        );
      }
    }
    let summaryPayload = "";
    f.engine.client = {
      async reply(/** @type {any} */ req) {
        summaryPayload = req.messages.map((/** @type {any} */ m) => String(m.content || "")).join("\n");
        return { content: "Summary.", calls: [], finishReason: "stop", usage: { total_tokens: 100 }, credits: null };
      },
    };
    const status = await f.engine.compactNow(f.chat);
    assert.equal(status, "done");
    return summaryPayload;
  };

  // Short results under heavy pressure MUST still carry the approval note exactly once.
  for (const [tool, decision, token] of /** @type {const} */ ([
    ["run", "allow", "SHORT_RUN_ALLOW_LYCHEE"],
    ["run", "decline", "SHORT_RUN_DECLINE_MANGO"],
    ["run_tests", "allow", "SHORT_TESTS_ALLOW_PEAR"],
    ["run_tests", "decline", "SHORT_TESTS_DECLINE_PLUM"],
    ["edit_file", "allow", "SHORT_EDIT_ALLOW_FIG"],
    ["edit_file", "decline", "SHORT_EDIT_DECLINE_DATE"],
  ])) {
    const noPressure = await runCompactCheck({ tool, decision, note: token, large: false, pressure: false });
    assert.equal(countOccurrences(noPressure, token), 1, `${tool}/${decision} short without pressure appears once`);
    const pressured = await runCompactCheck({ tool, decision, note: token, large: false, pressure: true });
    assert.equal(countOccurrences(pressured, token), 1, `${tool}/${decision} short under pressure survives once`);
  }

  // Large results MUST send the approval note exactly once (never duplicated) with or without pressure.
  for (const pressure of [false, true]) {
    const payload = await runCompactCheck({ tool: "run", decision: "allow", note: "LARGE_RUN_UNIQUE_NOTE", large: true, pressure });
    assert.equal(countOccurrences(payload, "LARGE_RUN_UNIQUE_NOTE"), 1, `large run pressure=${pressure} appears once`);
  }

  // Batch reminders (wrapUp under maxRounds=4, groupChanges after 3 reads) and concurrent steer keep meta.keep contiguous
  // so every note and steer appears EXACTLY ONCE in the cold summary request (never duplicated).
  const compactPayload = async (/** @type {any} */ f) => {
    let payload = "";
    f.engine.client = {
      async reply(/** @type {any} */ req) {
        payload = req.messages.map((/** @type {any} */ m) => String(m.content || "")).join("\n");
        return { content: "Summary.", calls: [], finishReason: "stop", usage: { total_tokens: 100 }, credits: null };
      },
    };
    assert.equal(await f.engine.compactNow(f.chat), "done");
    return payload;
  };

  for (const [tool, decision, large, token] of /** @type {const} */ ([
    ["run", "allow", false, "WRAP_RUN_SHORT"],
    ["run", "allow", true, "WRAP_RUN_LONG"],
    ["run", "decline", false, "WRAP_RUN_DEC"],
    ["run_tests", "allow", false, "WRAP_TESTS_SHORT"],
    ["run_tests", "allow", true, "WRAP_TESTS_LONG"],
    ["run_tests", "decline", false, "WRAP_TESTS_DEC"],
    ["edit_file", "allow", false, "WRAP_EDIT_SHORT"],
    ["edit_file", "allow", true, "WRAP_EDIT_LONG"],
    ["edit_file", "decline", false, "WRAP_EDIT_DEC"],
  ])) {
    const call = tool === "run" ? runCall : tool === "run_tests" ? testCall : editCall;
    const f = fixture({
      settings: { cacheDiscount: "off", compactAt: 100_000, maxRounds: 4, testRunner: true, runEnabled: true },
      calls: [[call], []],
      answer: { decision, note: token },
      execute: () => RUN.report({ code: 0, issue: "", excerpt: large ? "W".repeat(4_000) : "ok", clipped: false }),
    });
    if (tool === "edit_file") {
      f.engine.host.needsApproval = () => "Protected file.";
      f.engine.host.runTool = async () => ({ output: large ? "E".repeat(4_000) : "Edited a.js", summary: "Edited a.js" });
    }
    if (tool === "run_tests") {
      f.engine.host.prepareTests = () => ({
        cwd: "fixture", command: "node --test ./unit.test.cjs", allowed: false,
        execute: async () => ({ summary: "1 passed", output: large ? "T".repeat(4_000) : "1 passed" }),
      });
    }
    await f.engine.ask(f.chat, "Limited rounds request");
    const step = f.steps()[0];
    assert.ok(step.content.endsWith(step.meta.keep), `${tool}/${decision}/${large}: keep stays contiguous suffix`);
    const payload = await compactPayload(f);
    assert.equal(countOccurrences(payload, token), 1, `maxRounds=4 ${tool}/${decision}/${large} appears once`);
  }

  // Default maxRounds=0 with 3 distinct reads where the 3rd requires approval (appends TEXTS.groupChanges).
  for (const large of [false, true]) {
    const token = large ? "GROUP_READ_LONG_NOTE" : "GROUP_READ_SHORT_NOTE";
    const r1 = { name: "read_file", arguments: JSON.stringify({ path: "a.js" }), id: "r1" };
    const r2 = { name: "read_file", arguments: JSON.stringify({ path: "b.js" }), id: "r2" };
    const r3 = { name: "read_file", arguments: JSON.stringify({ path: "c.js" }), id: "r3" };
    const f = fixture({
      settings: { cacheDiscount: "off", compactAt: 100_000, maxRounds: 0 },
      calls: [[r1, r2, r3], []],
      answer: { decision: "allow", note: token },
    });
    f.engine.host.needsApproval = (_n, a) => a.path === "c.js" ? "Outside workspace." : null;
    f.engine.host.runTool = async (_n, a) => ({ output: large ? "R".repeat(4_000) : `read ${a.path}`, summary: `Read ${a.path}` });
    await f.engine.ask(f.chat, "Read three files");
    const lastStep = f.steps().at(-1);
    assert.ok(lastStep.content.includes(TEXTS.groupChanges), "groupChanges reminder was appended");
    assert.ok(lastStep.content.endsWith("\n\n" + lastStep.meta.keep), "keep stays trailing after groupChanges");
    const payload = await compactPayload(f);
    assert.equal(countOccurrences(payload, token), 1, `groupChanges large=${large} note appears once`);
  }

  // Concurrent steer during an approved command (with and without maxRounds=4 wrapUp reminder).
  for (const maxRounds of [0, 4]) {
    const noteTok = `STEER_NOTE_MR${maxRounds}`;
    const steerTok = `STEER_MSG_MR${maxRounds}`;
    const f = fixture({
      settings: { cacheDiscount: "off", compactAt: 100_000, maxRounds, runEnabled: true },
      calls: [[runCall], []],
      answer: { decision: "allow", note: noteTok },
      execute: (_sig, engine) => {
        engine.steer(steerTok);
        return RUN.report({ code: 0, issue: "", excerpt: "ok", clipped: false });
      },
    });
    await f.engine.ask(f.chat, "Run with mid-flight steer");
    const step = f.steps()[0];
    assert.ok(step.content.endsWith("\n\n" + step.meta.keep), `maxRounds=${maxRounds}: note+steer keep is contiguous`);
    const payload = await compactPayload(f);
    assert.equal(countOccurrences(payload, noteTok), 1, `maxRounds=${maxRounds} note appears once`);
    assert.equal(countOccurrences(payload, steerTok), 1, `maxRounds=${maxRounds} steer appears once`);
  }

  // Legacy saved messages (reminder after keep, or reminder between note and steer with or without attached context)
  // deduplicate cleanly without touching arbitrary command output containing the same token.
  const legacyChat = Engine.newChat();
  const legNote = TEXTS.userNote("LEGACY_NOTE_1");
  const legSteer = TEXTS.steer("LEGACY_STEER_2");
  const legCtxSteer = TEXTS.steer("LEGACY_STEER_CTX\n\n" + CONTEXT.openFile("editor_ctx_483.js"));
  legacyChat.messages.push(
    { role: "user", content: "Legacy turn" },
    { role: "tool", tool_call_id: "l1", content: "Command · exit 0\nCommand output\nok\n\n" + legNote + "\n\n" + TEXTS.wrapUp(3),
      meta: { name: "run", summary: "Command · exit 0 · with your note", keep: legNote } },
    { role: "tool", tool_call_id: "l2", content: "Command · exit 0\nCommand output\nok\n\n" + legNote + "\n\n" + TEXTS.wrapUp(2) + "\n\n" + legSteer,
      meta: { name: "run", summary: "Command · exit 0 · with your note", keep: legNote + "\n\n" + legSteer, steer: "LEGACY_STEER_2" } },
    { role: "tool", tool_call_id: "l3", content: "Edited a.js\n\n" + TEXTS.userNote("LEGACY_CTX_NOTE") + "\n\n" + TEXTS.groupChanges + "\n\n" + legCtxSteer,
      meta: { name: "edit_file", summary: "Edited a.js · with your note", keep: TEXTS.userNote("LEGACY_CTX_NOTE") + "\n\n" + legCtxSteer, steer: "LEGACY_STEER_CTX" } },
    { role: "tool", tool_call_id: "l4", content: "Command · exit 0\nCommand output\nECHO_TOKEN\n\n" + TEXTS.userNote("ECHO_TOKEN"),
      meta: { name: "run", summary: "Command · exit 0 · with your note", keep: TEXTS.userNote("ECHO_TOKEN") } },
  );
  const legTx = transcriptOf(legacyChat, 0, legacyChat.messages.length, 50_000);
  assert.equal(countOccurrences(legTx, "LEGACY_NOTE_1"), 2, "one per legacy message, never doubled");
  assert.equal(countOccurrences(legTx, "LEGACY_STEER_2"), 1, "legacy split steer appears once");
  assert.equal(countOccurrences(legTx, "LEGACY_CTX_NOTE"), 1, "legacy split note with context steer appears once");
  assert.equal(countOccurrences(legTx, "LEGACY_STEER_CTX"), 1, "legacy split steer with context appears once");
  assert.equal(countOccurrences(legTx, "editor_ctx_483.js"), 1, "legacy attached open-file context appears once");
  assert.equal(countOccurrences(legTx, "ECHO_TOKEN"), 2, "command stdout copy preserved alongside single user note");
});
