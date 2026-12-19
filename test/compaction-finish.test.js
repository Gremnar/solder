// @ts-check
"use strict";
// A summary that didn't end normally never replaces the turns it was asked to cover.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine } = require("../src/engine.js");
const { Cancelled } = require("../src/gateway.js");

/** Scripted gateway: each reply() takes the next answer (an object, or a function of the request). @param {any[]} script */
function fakeClient(script) {
  /** @type {any[]} */
  const sent = [];
  return {
    sent,
    /** @param {any} request */
    async reply(request) {
      sent.push(request);
      const next = script.shift();
      if (!next) throw new Error("no more scripted replies");
      const value = typeof next === "function" ? next(request) : next;
      if (value instanceof Error) throw value;
      return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...value };
    },
  };
}

function fakeHost() {
  return { async systemPrompt() { return "SYSTEM"; }, needsApproval() { return null; },
    async runTool() { return { output: "ok", summary: "ok" }; }, async save() {} };
}

/** @param {any} client @param {any[]} events @param {any} [settings] */
function engine(client, events, settings = {}) {
  /** @type {Engine} */
  const e = new Engine({ client, host: fakeHost(), retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30, ...settings }),
    onEvent: (/** @type {any} */ event) => { events.push(event); } });
  return e;
}

/** A chat with an earlier recap, a long tool result after it and an answer: what a failed summary must leave alone. */
function chatWithRecap() {
  const chat = Engine.newChat();
  chat.titleSource = "user";
  chat.messages.push(
    { role: "user", content: "start", meta: { typed: "start" } }, { role: "assistant", content: "started" },
    { role: "user", content: "protect x", meta: { typed: "protect x" } },
    { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } }] },
    { role: "tool", tool_call_id: "a", content: "a".repeat(8100) + "keep", meta: { name: "read_file", label: "x", summary: "Read x" } },
    { role: "assistant", content: "read it" });
  chat.compaction = { through: 2, summary: "OLD RECAP" };
  return chat;
}

const abnormal = [
  ["length", { content: "partial summary", finishReason: "length" }],
  ["max_output_tokens", { content: "partial summary", finishReason: "max_output_tokens" }],
  ["error", { content: "partial summary", finishReason: "error" }],
  ["content_filter", { content: "partial summary", finishReason: "content_filter" }],
  ["a missing finish", { content: "partial summary", finishReason: "" }],
  ["an undefined finish", { content: "partial summary", finishReason: undefined }],
  ["stray tool calls", { content: "partial summary", finishReason: "stop", calls: [{ id: "c", name: "read_file", arguments: "{}" }] }],
  ["a tool-call finish without calls", { content: "partial summary", finishReason: "tool_calls" }],
];

for (const [why, answer] of abnormal) {
  test(`/compact: a summary with ${why} leaves the recap and the turns as they were, says so, and is counted once`, async () => {
    const chat = chatWithRecap();
    const before = JSON.parse(JSON.stringify({ messages: chat.messages, compaction: chat.compaction }));
    const events = /** @type {any[]} */ ([]);
    const client = fakeClient([{ ...answer, usage: { total_tokens: 37 } }]);
    const result = await engine(client, events).compactNow(chat);
    assert.equal(result, "failed");
    assert.deepEqual(chat.compaction, before.compaction, "the previous recap stays");
    assert.deepEqual(chat.messages, before.messages, "nothing pruned");
    assert.equal(chat.usage.side, 37, "the summary request is counted once");
    const failed = events.filter((e) => e.type === "compaction-failed");
    assert.equal(failed.length, 1, "the failed compaction is surfaced");
    assert.ok(failed[0].message, "with why");
    assert.ok(!events.some((e) => e.type === "compacted"));
  });
}

for (const finishReason of ["stop", "STOP", "end_turn", "stop_sequence", "completed", "eos"]) {
  test(`/compact: a summary that finished with ${finishReason} is used`, async () => {
    const chat = chatWithRecap();
    const events = /** @type {any[]} */ ([]);
    const result = await engine(fakeClient([{ content: "NEW RECAP", finishReason }]), events).compactNow(chat);
    assert.equal(result, "done");
    assert.deepEqual(chat.compaction, { through: 6, summary: "NEW RECAP" });
  });
}

test("automatic compaction: a cut-off summary is surfaced, nothing is pruned, and the turn goes on with the originals", async () => {
  const chat = Engine.newChat();
  chat.titleSource = "user";
  for (let i = 0; i < 6; i++) chat.messages.push({ role: "user", content: "q".repeat(4000), meta: { typed: "q" } }, { role: "assistant", content: "a" + i });
  const before = JSON.parse(JSON.stringify(chat.messages));
  const events = /** @type {any[]} */ ([]);
  const client = fakeClient([{ content: "half a summ", finishReason: "length", usage: { total_tokens: 21 } }, { content: "answer" }]);
  await engine(client, events, { compactAt: 5000 }).ask(chat, "my new question");
  assert.equal(chat.compaction, null);
  assert.ok(events.some((e) => e.type === "compaction-failed"));
  assert.deepEqual(chat.messages.slice(0, before.length), before, "the earlier turns are kept whole");
  assert.equal(chat.messages.at(-1).content, "answer");
  // The answer's request carried every original turn.
  assert.equal(client.sent[1].messages.filter((/** @type {any} */ m) => m.role === "assistant").length, 6);
  assert.equal(chat.usage.side, 21);
});

test("warm compaction: a cut-off warm summary falls back to the cold one; a cut-off cold one fails; each counted once", async () => {
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const events = /** @type {any[]} */ ([]);
  const client = fakeClient([
    { content: "Answer 1.", usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } },
    { content: "warm but cut", finishReason: "length", usage: { total_tokens: 100 } },
    { content: "cold but cut", finishReason: "max_tokens", usage: { total_tokens: 50 } },
  ]);
  const e = engine(client, events, { compactAt: 225_000, cacheDiscount: "on" });
  await e.ask(chat, "first question");
  const before = JSON.parse(JSON.stringify(chat.messages));
  assert.equal(await e.compactNow(chat), "failed");
  assert.equal(client.sent.length, 3, "warm, then cold");
  assert.ok(client.sent[1].tools?.length, "the first summary request was the warm one");
  assert.equal(chat.compaction, null);
  assert.deepEqual(chat.messages, before);
  assert.equal(chat.usage.side, 150, "both summary requests counted, once each");
});

test("a free Assist twin's cut-off summary isn't used: the chat's own model writes it, and the twin's tokens are counted once", async () => {
  const chat = chatWithRecap();
  chat.model = "model-a-tools";
  const events = /** @type {any[]} */ ([]);
  const client = fakeClient([
    { content: "twin but cut", finishReason: "length", usage: { total_tokens: 40 } },
    { content: "OWN RECAP", finishReason: "stop", usage: { total_tokens: 60 } },
  ]);
  const e = engine(client, events, { model: "model-a-tools", toolModels: "-tools$", assistTwinOf: () => "model-a" });
  assert.equal(await e.compactNow(chat), "done");
  assert.deepEqual(client.sent.map((r) => r.model), ["model-a", "model-a-tools"]);
  assert.equal(chat.compaction?.summary, "OWN RECAP");
  assert.equal(chat.usage.assistTokens, 40, "the twin's reply counted once, as free");
  assert.equal(chat.usage.side, 60);
});

test("an Assist chat's own cut-off summary leaves it as it was", async () => {
  const chat = chatWithRecap();
  chat.model = "assist-a";
  const before = JSON.parse(JSON.stringify({ messages: chat.messages, compaction: chat.compaction }));
  const events = /** @type {any[]} */ ([]);
  const client = fakeClient([{ content: "partial", finishReason: "content_filter", usage: { total_tokens: 12 } }]);
  const e = engine(client, events, { model: "assist-a", assistModels: ["assist-a"] });
  assert.equal(await e.compactNow(chat), "failed");
  assert.deepEqual({ messages: chat.messages, compaction: chat.compaction }, before);
  assert.equal(chat.usage.assistTokens, 12);
  assert.ok(events.some((x) => x.type === "compaction-failed"));
});

test("a summary that arrives after Stop isn't used, and is counted once", async () => {
  const chat = chatWithRecap();
  const before = JSON.parse(JSON.stringify({ messages: chat.messages, compaction: chat.compaction }));
  const events = /** @type {any[]} */ ([]);
  /** @type {Engine} */
  let e;
  const client = fakeClient([() => { e.stop(); return { content: "COMPLETE RECAP", finishReason: "stop", usage: { total_tokens: 33 } }; }]);
  e = engine(client, events);
  assert.equal(await e.compactNow(chat), "stopped");
  assert.deepEqual({ messages: chat.messages, compaction: chat.compaction }, before);
  assert.equal(chat.usage.side, 33);
  assert.ok(events.some((x) => x.type === "stopped"));
  assert.ok(!events.some((x) => x.type === "compacted"));
});

test("a Stop while a free twin's summary is on its way still stops the compaction", async () => {
  const chat = chatWithRecap();
  chat.model = "model-a-tools";
  const events = /** @type {any[]} */ ([]);
  /** @type {Engine} */
  let e;
  const client = fakeClient([() => { e.stop(); throw new Cancelled(); }]);
  e = engine(client, events, { model: "model-a-tools", toolModels: "-tools$", assistTwinOf: () => "model-a" });
  assert.equal(await e.compactNow(chat), "stopped");
  assert.equal(client.sent.length, 1);
  assert.equal(chat.compaction?.summary, "OLD RECAP");
});
