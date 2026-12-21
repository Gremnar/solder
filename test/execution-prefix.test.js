// @ts-check
"use strict";
// run and run_tests are offered by the chat, not the task: a /plan or review, a decline, a note, an inspection or
// coordinated work leaves the system prompt and tools byte for byte as they were, so the provider's cached prefix
// holds. Whether a call may start is still decided per task, and refused with that task's own words.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine } = require("../src/engine.js");
const { RUN, TESTS, TEXTS, systemPrompt, runSystem } = require("../src/prompt.js");

const runCall = (/** @type {string} */ id) => ({ id, name: "run", arguments: JSON.stringify({ command: "npm test" }) });
const testCall = (/** @type {string} */ id) => ({ id, name: "run_tests", arguments: JSON.stringify({ files: ["unit.test.cjs"] }) });

function cachedChat() {
  /** @type {any[]} */
  const requests = [];
  /** @type {any[][]} */
  let script = [];
  let decision = "allow";
  const launches = /** @type {string[]} */ ([]);
  const cards = /** @type {string[]} */ ([]);
  /** @type {Engine} */
  const engine = new Engine({
    client: { async reply(/** @type {any} */ req) {
      requests.push(req);
      const calls = script.shift() || [];
      return { calls, content: calls.length ? "" : "ok", finishReason: calls.length ? "tool_calls" : "stop",
        usage: { prompt_tokens: 50_000, completion_tokens: 10, total_tokens: 50_010, prompt_tokens_details: { cached_tokens: 48_000 } } };
    } },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: "C:\\work\\app" }),
      save: async () => {}, needsApproval: () => null,
      runTool: async () => ({ output: "ok", summary: "ok" }),
      prepareCommand: () => ({ command: "npm test", cwd: "C:\\work\\app", allowed: false, repeatable: true,
        execute: async () => { launches.push("run"); return { output: "Command · exit 0\nNo output.", summary: "ran" }; } }),
      prepareTests: () => ({ command: "node --test ./unit.test.cjs", cwd: "C:\\work\\app", allowed: false,
        execute: async () => { launches.push("tests"); return { output: "1 passed", summary: "1 passed" }; } }),
    },
    retryDelays: [0, 0], now: () => new Date(2026, 11, 19, 10, 0),
    settings: () => ({ model: "model-a", compactAt: 225_000, maxRounds: 20, cacheDiscount: "on", runEnabled: true, testRunner: true }),
    onEvent: (e) => { if (e.type === "approval") { cards.push(e.name); setImmediate(() => engine.decide(e.id, { decision })); } },
  });
  const chat = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "Prefix" };
  /** Ask, with the calls each request of the turn makes. @param {string} text @param {any[][]} calls @param {any} [extra] */
  const turn = async (text, calls, extra = {}) => {
    const from = chat.messages.length;
    script = calls;
    await engine.ask(chat, text, extra);
    return chat.messages.slice(from).filter((/** @type {any} */ m) => m.role === "tool").map((/** @type {any} */ m) => m.content);
  };
  return { engine, chat, requests, launches, cards, turn, decide: (/** @type {string} */ d) => { decision = d; } };
}

test("system prompt and tools are byte-identical across normal, /plan, decline, note, inspection and coordinated turns", async () => {
  const c = cachedChat();
  const refusals = /** @type {Record<string, string[]>} */ ({});
  refusals.normal = await c.turn("Explain src/app.js", [[]]);
  refusals.plan = await c.turn("/plan add a cache", [[runCall("p1")], [testCall("p2")], []], { readOnlyTurn: true });
  refusals.doIt = await c.turn("Do it", [[]]);
  c.decide("decline");
  refusals.declined = await c.turn("Run the tests", [[runCall("d1")], [runCall("d2")], [testCall("d3")], []]);
  c.decide("allow");
  refusals.next = await c.turn("Next task", [[]]);
  refusals.note = await c.turn("Remember this", [[runCall("n1")], []], { personalNote: true });
  refusals.inspection = await c.turn("Look at the screen", [[testCall("i1")], []], { visualFrame: { visual: true, name: "frame.png" } });
  refusals.coordinated = await c.turn("Coordinate the fix", [[runCall("c1")], []], { coordinate: "plan" });

  const main = c.requests;
  assert.ok(main.length >= 13, `${main.length} requests`);
  const system = main[0].messages[0].content, tools = JSON.stringify(main[0].tools);
  assert.equal(system, runSystem(systemPrompt({ workspace: "C:\\work\\app" }), true), "run and run_tests are offered");
  main.forEach((req, i) => {
    assert.equal(req.messages[0].content, system, `request ${i}: the system prompt changed`);
    assert.equal(JSON.stringify(req.tools), tools, `request ${i}: the tools changed`);
  });

  // Refused at run time, each with its task's own words; never "changed", and nothing started.
  assert.deepEqual(refusals.plan, [TEXTS.readOnlyTurn, TEXTS.readOnlyTurn]);
  assert.deepEqual(refusals.declined, [RUN.declined(), RUN.declined(), TESTS.declined]);
  assert.deepEqual(refusals.note, [RUN.unavailable]);
  assert.deepEqual(refusals.inspection, [TESTS.unavailable]);
  assert.deepEqual(refusals.coordinated, [RUN.unavailable]);
  assert.deepEqual(c.cards, ["run", "run", "run_tests"], "declining one run does not block subsequent approval cards");
  assert.deepEqual(c.launches, []);
});

test("a new task after a decline may run again, on the same prefix", async () => {
  const c = cachedChat();
  c.decide("decline");
  await c.turn("Run the tests", [[runCall("d1")], []]);
  c.decide("allow");
  const results = await c.turn("Now run them", [[runCall("r1")], []]);
  assert.deepEqual(c.cards, ["run", "run"]);
  assert.deepEqual(c.launches, ["run"]);
  assert.match(results[0], /^Command · exit 0/);
  assert.equal(new Set(c.requests.map((r) => r.messages[0].content + JSON.stringify(r.tools))).size, 1);
});

test("what decides the offer is still the chat: read-only mode, a worker and the Assist lane offer neither", async () => {
  const { pinnedPrefixOf } = require("../src/engine.js");
  const chat = { ...Engine.newChat(), messages: [{ role: "user", content: "x", meta: { readOnlyTurn: true, personalNote: true, runDeclined: true } }] };
  const base = { model: "model-a", compactAt: 100_000, runEnabled: true, testRunner: true };
  const names = (/** @type {any} */ s) => pinnedPrefixOf(chat, systemPrompt({ workspace: "w" }), s).tools.map((/** @type {any} */ t) => t.function.name);
  assert.deepEqual(names(base).slice(-2), ["run_tests", "run"], "a task that may not run still has them offered");
  for (const off of [{ readOnly: true }, { isSubagent: true }, { toolModels: "^tools-" }, { runEnabled: false, testRunner: false }]) {
    const got = names({ ...base, ...off });
    assert.ok(!got.includes("run") && !got.includes("run_tests"), JSON.stringify(off));
  }
});
