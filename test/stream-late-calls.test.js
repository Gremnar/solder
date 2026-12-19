// @ts-check
"use strict";
// A tool call that arrives after the reply said it was finished is refused, never run, and never sent again.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { GatewayClient, ChatStream } = require("../src/gateway.js");
const { Engine } = require("../src/engine.js");

/** @param {any} delta @param {string | null} [finish] @param {any} [more] */
const event = (delta, finish = null, more = {}) => "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...more }) + "\n\n";
const write = (/** @type {string} */ id, /** @type {any} */ args) => ({ tool_calls: [{ index: 0, id, type: "function", function: { name: "write_file", arguments: JSON.stringify(args) } }] });
const usage = "data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) + "\n\n";
const DONE = "data: [DONE]\n\n";

/**
 * Answers every request with the next list of SSE pieces: `split` writes them one at a time with a pause between
 * (separate TCP chunks), otherwise all at once (coalesced). @param {string[][]} script @param {boolean} split
 */
function gateway(script, split) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      requests++;
      const pieces = script.shift() ?? [];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (!split) { res.end(pieces.join("")); return; }
      for (const piece of pieces) { res.write(piece); await new Promise((r) => setTimeout(r, 15)); }
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = /** @type {any} */ (server.address());
    resolve({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, requests: () => requests,
      stop() { server.closeAllConnections(); server.close(); } });
  }));
}

/** An engine over a real client, with a host that records what it was asked to run. @param {string} endpoint */
function setup(endpoint) {
  /** @type {any[]} */
  const ran = [];
  /** @type {any[]} */
  const events = [];
  const client = new GatewayClient({ endpoint, apiKey: "", maxRetries: 2 });
  const engine = new Engine({ client, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    host: { async systemPrompt() { return "SYSTEM"; }, async save() {}, needsApproval() { return null; },
      async runTool(/** @type {string} */ name, /** @type {any} */ args) { ran.push({ name, args }); return { output: "ok", summary: "ok" }; } },
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 5 }),
    onEvent: (/** @type {any} */ e) => events.push(e) });
  return { engine, ran, events };
}

for (const split of [true, false]) {
  const how = split ? "split across chunks" : "coalesced in one chunk";

  test(`a write_file call after a stop finish (${how}) is refused, not run, not resent; the words and usage are kept`, async () => {
    const gw = /** @type {any} */ (await gateway([[event({ content: "finished" }, "stop"), event(write("t1", { path: "x.txt", content: "late" })), usage, DONE]], split));
    try {
      const { engine, ran, events } = setup(gw.endpoint);
      const chat = Engine.newChat();
      chat.titleSource = "user";
      await engine.ask(chat, "hello");
      assert.deepEqual(ran, [], "the late call never reached the host");
      assert.equal(gw.requests(), 1, "nothing was sent again");
      const error = events.find((e) => e.type === "error");
      assert.ok(error, "the reply fails");
      assert.match(error.message, /after finishing/);
      assert.equal(chat.messages.at(-1).role, "assistant");
      assert.equal(chat.messages.at(-1).content, "finished", "the words that came before stay");
      assert.ok(!chat.messages.some((m) => m.tool_calls), "no call is stored");
    } finally { gw.stop(); }
  });

  test(`more arguments for an existing call after its finish (${how}) are refused`, async () => {
    const opening = { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "write_file", arguments: '{"path":"x.txt",' } }] };
    const more = { tool_calls: [{ index: 0, function: { arguments: '"content":"late"}' } }] };
    const gw = /** @type {any} */ (await gateway([[event(opening), event({}, "tool_calls"), event(more), DONE]], split));
    try {
      const { engine, ran, events } = setup(gw.endpoint);
      const chat = Engine.newChat();
      chat.titleSource = "user";
      await engine.ask(chat, "hello");
      assert.deepEqual(ran, []);
      assert.equal(gw.requests(), 1);
      assert.match(events.find((e) => e.type === "error")?.message || "", /after finishing/);
    } finally { gw.stop(); }
  });

  test(`a call in the same event as its finish, then usage, session and empty-delta trailers (${how}), runs once`, async () => {
    const same = "data: " + JSON.stringify({ choices: [{ index: 0, delta: write("t1", { path: "x.txt", content: "ok" }), finish_reason: "tool_calls" }] }) + "\n\n";
    const empty = event({ tool_calls: [] });
    const blank = event({});
    const gw = /** @type {any} */ (await gateway([
      [same, empty, blank, usage, DONE],
      [event({ content: "Done." }, "stop"), usage, DONE],
    ], split));
    try {
      const { engine, ran, events } = setup(gw.endpoint);
      const chat = Engine.newChat();
      chat.titleSource = "user";
      await engine.ask(chat, "hello");
      assert.deepEqual(ran.map((r) => r.name), ["write_file"]);
      assert.ok(!events.some((e) => e.type === "error"), JSON.stringify(events.find((e) => e.type === "error")));
      assert.equal(chat.messages.at(-1).content, "Done.");
      assert.equal(chat.usage.tokens, 20, "both replies' usage trailers counted");
    } finally { gw.stop(); }
  });
}

test("ChatStream: a call after a finish is refused before it changes the calls; usage and session trailers still count", () => {
  const stream = new ChatStream(() => {}, () => {}, "sess");
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }));
  stream.event(JSON.stringify({ choices: [], usage: { total_tokens: 4 } }));
  stream.event(JSON.stringify({ sess: { session: "s1", token: "t1" } }));
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [] }, finish_reason: null }] }));
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "" } }] } }] }));
  assert.throws(() => stream.event(JSON.stringify({ choices: [{ index: 0, delta: write("t9", { path: "y" }) }] })),
    (/** @type {any} */ error) => /after finishing/.test(error.message) && !error.transient);
  assert.equal(stream.calls.size, 0, "the call map was not touched");
  assert.equal(stream.usage.total_tokens, 4);
  assert.equal(stream.session?.fields.session, "s1");
  // A second choice in one event, after the first finished, is after the finish too.
  const coalesced = new ChatStream(() => {});
  assert.throws(() => coalesced.event(JSON.stringify({ choices: [
    { index: 0, delta: { content: "x" }, finish_reason: "stop" }, { index: 0, delta: write("t2", { path: "z" }) }] })), /after finishing/);
  assert.equal(coalesced.calls.size, 0);
});

test("ChatStream: an empty trailing piece after the finish is ignored, even with an empty or null extra_content, as callExtra treats them", () => {
  for (const extra of [{}, null, undefined]) {
    const stream = new ChatStream(() => {});
    stream.event(JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }));
    const piece = { index: 0, id: "", function: { name: "", arguments: "" }, ...(extra === undefined ? {} : { extra_content: extra }) };
    assert.doesNotThrow(() => stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [piece] }, finish_reason: null }] })),
      `extra_content ${JSON.stringify(extra)}`);
    assert.equal(stream.calls.size, 0);
  }
  // A non-empty one still counts as a late call.
  const late = new ChatStream(() => {});
  late.event(JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }));
  assert.throws(() => late.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 0, function: { arguments: "" }, extra_content: { google: { thought_signature: "x" } } }] } }] })), /after finishing/);
});
