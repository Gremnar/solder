// @ts-check
"use strict";
// node --test   (or, with no Node installed: $env:ELECTRON_RUN_AS_NODE=1; & code.exe --test test)
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { GatewayClient, GatewayError } = require("../src/gateway.js");

/** A fake gateway: each request is answered by the next handler in `script`. */
function fakeGateway(script) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      const handler = script.shift();
      if (!handler) { res.writeHead(500); res.end(); return; }
      handler(res);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = /** @type {any} */ (server.address());
    resolve({ server, seen, endpoint: `http://127.0.0.1:${port}/v1/chat/completions` });
  }));
}

const CREDITS = { "x-ratelimit-limit-tokens": "1000000", "x-ratelimit-remaining-tokens": "420000",
  "x-ratelimit-reset-tokens": "3600", "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "99" };

function sse(res, events, { done = true, headers = CREDITS } = {}) {
  res.writeHead(200, { "Content-Type": "text/event-stream", ...headers });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
}

const ask = [{ role: "system", content: "rules" }, { role: "user", content: "hi" }];

test("text streams, usage and credits come back, the payload is shaped like Alloy's", async () => {
  const gw = await fakeGateway([(res) => sse(res, [
    { choices: [{ index: 0, delta: { content: "Hel" } }] },
    { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
  ])]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "k1" });
  const pieces = [];
  const reply = await client.reply({ model: "model-a", messages: ask, tools: [{ type: "function" }],
    effort: "high", onText: (t) => pieces.push(t) });
  gw.server.closeAllConnections();
  gw.server.close();
  assert.equal(reply.content, "Hello");
  assert.deepEqual(pieces, ["Hel", "lo"]);
  assert.equal(reply.usage.total_tokens, 12);
  assert.deepEqual(reply.credits, { bucket: "tokens", limit: 1000000, remaining: 420000, resetSeconds: 3600 });
  const sent = gw.seen[0].body;
  assert.deepEqual(Object.keys(sent), ["model", "messages", "stream", "tools", "tool_choice", "reasoning_effort", "max_tokens"]);
  assert.equal(sent.max_tokens, 32768);
  assert.equal(gw.seen[0].auth, "Bearer k1");
});

test("a whole tool call in one chunk keeps its id and thought signature", async () => {
  const extra = { google: { thought_signature: "sig==" } };
  const gw = await fakeGateway([(res) => sse(res, [
    { choices: [{ index: 0, delta: { content: "Reading it." } }] },
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: "c1", type: "function", extra_content: extra, function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } },
      { index: 1, id: "c2", type: "function", function: { name: "problems", arguments: "{}" } }] },
      finish_reason: "tool_calls" }] },
  ])]);
  const reply = await new GatewayClient({ endpoint: gw.endpoint, apiKey: "" }).reply({ model: "m", messages: ask });
  gw.server.closeAllConnections();
  gw.server.close();
  assert.equal(reply.finishReason, "stop");
  assert.deepEqual(reply.calls, [
    { id: "c1", name: "read_file", arguments: "{\"path\":\"a.js\"}", extra },
    { id: "c2", name: "problems", arguments: "{}", extra: undefined }]);
});

test("a call split over chunks is put back together", async () => {
  const gw = await fakeGateway([(res) => sse(res, [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "x", function: { name: "edit", arguments: "{\"pa" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "th\":\"b\"}" } }] }, finish_reason: "tool_calls" }] },
  ])]);
  const reply = await new GatewayClient({ endpoint: gw.endpoint, apiKey: "" }).reply({ model: "m", messages: ask });
  gw.server.closeAllConnections();
  gw.server.close();
  assert.equal(reply.calls[0].arguments, "{\"path\":\"b\"}");
});

test("a call being written is reported as it grows: its name, its size so far, and its path once it's there", async () => {
  const gw = await fakeGateway([(res) => sse(res, [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "w", function: { name: "write_file", arguments: "{\"path\":\"src\\\\ui\\\\app.ps1\",\"con" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "tent\":\"" + "x".repeat(3000) + "\"}" } }] }, finish_reason: "tool_calls" }] },
  ])]);
  const seen = [];
  await new GatewayClient({ endpoint: gw.endpoint, apiKey: "" }).reply({ model: "m", messages: ask, onCalls: (calls) => seen.push(calls) });
  gw.server.closeAllConnections();
  gw.server.close();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], [{ name: "write_file", chars: 31, path: "src\\ui\\app.ps1" }]);
  assert.ok(seen[1][0].chars > 3000);
});

test("a stream without [DONE] fails, keeping what came", async () => {
  const gw = await fakeGateway([(res) => sse(res, [{ choices: [{ index: 0, delta: { content: "par" } }] }], { done: false })]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.partial, "par");
    assert.ok(error.uncertain);
    return true;
  });
  gw.server.closeAllConnections();
  gw.server.close();
});

test("busy (429 with credits left) is retried; a 502 the model may have seen is not", async () => {
  const gw = await fakeGateway([
    (res) => { res.writeHead(429, { "Retry-After": "0", ...CREDITS }); res.end("{}"); },
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
    (res) => { res.writeHead(502); res.end("<html>proxy</html>"); },
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  assert.equal((await client.reply({ model: "m", messages: ask })).content, "ok");
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.equal(error.status, 502);
    assert.ok(error.uncertain);
    assert.equal(error.message, "The gateway answered HTTP 502.");
    return true;
  });
  assert.equal(gw.seen.length, 3);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("429 with no credits left is the allowance used up: not retried", async () => {
  const gw = await fakeGateway([(res) => {
    res.writeHead(429, { ...CREDITS, "x-ratelimit-remaining-tokens": "0", "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "quota exceeded for key sk-secret at https://gw.example.com/x" } }));
  }]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "sk-secret" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(error.exhausted);
    assert.equal(error.credits.remaining, 0);
    assert.match(error.message, /resets in about 60 minutes/);
    return true;
  });
  assert.equal(gw.seen.length, 1);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("error details are cleaned of the key and addresses", () => {
  const client = new GatewayClient({ endpoint: "https://gw.example.com/v1/chat/completions", apiKey: "sk-secret" });
  const error = client._httpFailure(400, {}, JSON.stringify({ error: { message: "bad key sk-secret for https://gw.example.com/v1 at api.internal.corp:8443" } }));
  assert.equal(error.message, "The gateway answered HTTP 400: bad key [redacted] for [endpoint] at [server]");
});

test("an empty reply is an error; the models list is read from /models", async () => {
  const gw = await fakeGateway([
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] }]),
    (res) => { res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-b" }, { id: "model-a" }, { id: "model-a" }] })); },
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 0 });
  await assert.rejects(client.reply({ model: "m", messages: ask }), /empty reply/);
  assert.deepEqual(await client.models(), ["model-a", "model-b"]);
  assert.equal(gw.seen[1].url, "/v1/models");
  gw.server.closeAllConnections();
  gw.server.close();
});

test("Stop ends a reply that's waiting", async () => {
  const gw = await fakeGateway([(res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": hold\n\n"); }]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(client.reply({ model: "m", messages: ask, signal: stop.signal }), { name: "Cancelled" });
  gw.server.closeAllConnections();
  gw.server.close();
});

const stop = { choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] };

test("an empty reply is billed: never resent here, and its usage comes back with the error", async () => {
  const gw = await fakeGateway([(res) => sse(res, [stop, { choices: [], usage: { total_tokens: 900 } }]), (res) => sse(res, [stop])]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(error.empty && error.uncertain && error.transient);
    assert.equal(error.usage.total_tokens, 900);
    return true;
  });
  assert.equal(gw.seen.length, 1);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("Retry-After over a minute isn't retried; a short bucket at 0 is busy, not used up", async () => {
  const gw = await fakeGateway([
    (res) => { res.writeHead(429, { "Retry-After": "120", ...CREDITS }); res.end("{}"); },
    (res) => { res.writeHead(502, { "Retry-After": "120" }); res.end(); },
    (res) => { res.writeHead(429, { ...CREDITS, "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "0" }); res.end("{}"); },
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(!error.transient && !error.exhausted);
    assert.match(error.message, /try again later/);
    return true;
  });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => !error.transient && error.uncertain);
  assert.equal(gw.seen.length, 2);
  assert.equal((await client.reply({ model: "m", messages: ask })).content, "ok");
  assert.equal(gw.seen.length, 4);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("a reset or a quiet timeout after text keeps the text; so does Stop", async () => {
  const words = (res) => { res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hal" } }] })}\n\n`); };
  const gw = await fakeGateway([(res) => { words(res); setTimeout(() => res.socket.destroy(), 50); }, words, words]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", quietMs: 300 });
  for (const run of [{}, {}, { stop: true }]) {
    const controller = new AbortController();
    const reply = client.reply({ model: "m", messages: ask, signal: controller.signal,
      onText: () => { if (run.stop) setTimeout(() => controller.abort(), 50); } });
    await assert.rejects(reply, (error) => error.partial === "Hal" && (run.stop ? error.name === "Cancelled" : error.uncertain));
  }
  assert.equal(gw.seen.length, 3);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("a stream line that isn't JSON is a clean, uncertain stream failure", async () => {
  const gw = await fakeGateway([(res) => { res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hi" } }] })}\n\ndata: ping\n\n`); }]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.equal(error.name, "GatewayError");
    assert.equal(error.message, "The gateway sent a stream event Solder couldn't read.");
    assert.equal(error.partial, "Hi");
    return true;
  });
  gw.server.closeAllConnections();
  gw.server.close();
});

test("several whole calls in one delta with no index stay separate", async () => {
  const gw = await fakeGateway([(res) => sse(res, [{ choices: [{ index: 0, delta: { tool_calls: [
    { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
    { id: "c2", type: "function", function: { name: "read_file", arguments: '{"path":"b"}' } }] }, finish_reason: "tool_calls" }] }])]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  const reply = await client.reply({ model: "m", messages: ask });
  assert.deepEqual(reply.calls.map((c) => [c.id, c.name, c.arguments]), [["c1", "read_file", '{"path":"a"}'], ["c2", "read_file", '{"path":"b"}']]);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("bare-CR streams finish, even when the server keeps the connection open; CRLF split across chunks too", async () => {
  const event = (content, finish) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, ...(finish ? { finish_reason: "stop" } : {}) }] })}`;
  const gw = await fakeGateway([
    (res) => { res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(event("o", false) + "\r\r"); res.write(event("k", true) + "\r\r"); res.write("data: [DONE]\r\r"); }, // never ends
    (res) => { res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(event("o", false) + "\r"); res.write("\n\r"); res.write("\n" + event("k", true) + "\r\n\r\ndata: [DONE]\r\n\r\n"); res.end(); },
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", quietMs: 2000 });
  assert.equal((await client.reply({ model: "m", messages: ask })).content, "ok");
  assert.equal((await client.reply({ model: "m", messages: ask })).content, "ok");
  gw.server.closeAllConnections();
  gw.server.close();
});

test("a 429 asking to wait hours is the allowance used up, even with no bucket at 0 (as seen in the field)", async () => {
  const gw = await fakeGateway([(res) => {
    res.writeHead(429, { "Retry-After": "18000", "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "daily limit exceeded: 100/100 used. Request an increase at https://gw.example.com/quota" } }));
  }]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(error.exhausted && !error.transient);
    assert.match(error.message, /^The allowance is used up\. It resets in about 5 hours, at \d{1,2}:\d\d [AP]M\. /);
    assert.ok(error.message.endsWith("(The gateway said: daily limit exceeded: 100/100 used. Request an increase at [endpoint])"));
    return true;
  });
  assert.equal(gw.seen.length, 1);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("a 429 whose words say the credit limit or quota is reached is used up, with the limit and reset from the words", async () => {
  const words = "daily credit limit exceeded: 500/500 credits used. Quota reset is in 3h 12m.";
  const gw = await fakeGateway([
    // the wording with a long Retry-After: that wait wins
    (res) => { res.writeHead(429, { "Retry-After": "7200", "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: words } })); },
    // the wording alone: the reset and the limit come from it
    (res) => { res.writeHead(429, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: words } })); },
    // headers at 0, any wording
    (res) => { res.writeHead(429, { ...CREDITS, "x-ratelimit-remaining-tokens": "0", "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "slow down" } })); },
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(error.exhausted && !error.transient);
    assert.match(error.message, /^The allowance is used up \(500 credits\)\. It resets in about 2 hours, at /);
    return true;
  });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => {
    assert.ok(error.exhausted && !error.transient);
    assert.match(error.message, /^The allowance is used up \(500 credits\)\. It resets in about 3 hours, at \d{1,2}:\d\d [AP]M\. \(The gateway said: daily credit limit/);
    assert.deepEqual(error.credits, { bucket: "credits", limit: 500, remaining: 0, resetSeconds: 11520 });
    return true;
  });
  await assert.rejects(client.reply({ model: "m", messages: ask }), (error) => error.exhausted && error.credits.remaining === 0);
  assert.equal(gw.seen.length, 3);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("a busy 429 is still retried, even when it says quota, if it asks for a short wait", async () => {
  const gw = await fakeGateway([
    (res) => { res.writeHead(429, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "too many requests" } })); },
    (res) => { res.writeHead(429, { "Retry-After": "1", "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "quota exceeded for requests per minute" } })); },
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  assert.equal((await client.reply({ model: "m", messages: ask })).content, "ok");
  assert.equal(gw.seen.length, 3);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("the used-up wording alone, with no reset in it: used up, no time given", () => {
  const client = new GatewayClient({ endpoint: "https://gw.example.com/v1/chat/completions", apiKey: "" });
  const error = client._httpFailure(429, {}, JSON.stringify({ error: { message: "Monthly quota reached." } }));
  assert.ok(error.exhausted && !error.transient);
  assert.equal(error.message, "The allowance is used up. (The gateway said: Monthly quota reached.)");
});

test("what's shown as left is the long-window allowance (daily), not a per-minute bucket emptied by the last request", async () => {
  const both = { "x-ratelimit-limit-tokens-minute": "1000000", "x-ratelimit-remaining-tokens-minute": "374000", "x-ratelimit-reset-tokens-minute": "40",
    "x-ratelimit-limit-credits-day": "5000000", "x-ratelimit-remaining-credits-day": "4700000", "x-ratelimit-reset-credits-day": "30000" };
  const gw = await fakeGateway([
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }], { headers: both }),
    // the per-minute bucket at 0: a moment's wait (retried), not "used up"
    (res) => { res.writeHead(429, { ...both, "x-ratelimit-remaining-tokens-minute": "0", "x-ratelimit-reset-tokens-minute": "0" }); res.end("{}"); },
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }], { headers: both }),
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  const reply = await client.reply({ model: "m", messages: ask });
  assert.deepEqual(reply.credits, { bucket: "credits-day", limit: 5_000_000, remaining: 4_700_000, resetSeconds: 30000 });
  const again = await client.reply({ model: "m", messages: ask });
  assert.equal(again.content, "ok");
  assert.equal(again.credits.bucket, "credits-day");
  gw.server.closeAllConnections();
  gw.server.close();
});

test("embeddings: one vector per text, in the order asked (whatever order they come back), and the gateway's token count", async () => {
  let gw;
  gw = await fakeGateway([(res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    const input = gw.seen[0].body.input;
    res.end(JSON.stringify({ data: input.map((_, i) => ({ index: i, embedding: [i, 1, 2] })).reverse(), usage: { prompt_tokens: 7, total_tokens: 7 } }));
  }]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "k" });
  const result = await client.embed({ model: "embed-a", input: ["a", "b", "c"] });
  gw.server.closeAllConnections();
  gw.server.close();
  assert.deepEqual(result.vectors, [[0, 1, 2], [1, 1, 2], [2, 1, 2]]);
  assert.equal(result.tokens, 7);
  assert.equal(gw.seen[0].url, "/v1/embeddings", "next to /chat/completions");
  assert.deepEqual(gw.seen[0].body, { model: "embed-a", input: ["a", "b", "c"] });
});

test("a session block can't rewrite the request: its model, messages, stream, tools or limits are left out of the fields sent back", async () => {
  const { sessionOf } = require("../src/gateway.js");
  // A response (or a chunk) whose session block names the request's own fields: only the real session fields are kept.
  const found = sessionOf({ sess: { session: "s1", token: "t1", model: "other-model", messages: "x", stream: "false",
    tools: "[]", tool_choice: "none", reasoning_effort: "high", max_tokens: "1" } }, "sess");
  assert.deepEqual(found, { block: "sess", fields: { session: "s1", token: "t1" } });
  // And on the wire: the next Assist request still goes to the model asked for, with the session beside it.
  const gw = await fakeGateway([(res) => sse(res, [{ sess: { session: "s1", token: "t1", model: "other-model" },
    choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }])]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
  const first = await client.reply({ model: "model-a", messages: [{ role: "user", content: "hello" }], assist: true, sessionBlock: "sess" });
  assert.deepEqual(/** @type {any} */ (first).session, { block: "sess", fields: { session: "s1", token: "t1" } });
  gw.server.closeAllConnections();
  gw.server.close();
  const again = await fakeGateway([(res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }])]);
  const next = new GatewayClient({ endpoint: again.endpoint, apiKey: "" });
  await next.reply({ model: "model-a", messages: [{ role: "user", content: "more" }], assist: true, sessionBlock: "sess", session: /** @type {any} */ (first).session });
  again.server.closeAllConnections();
  again.server.close();
  const sent = again.seen[0].body;
  assert.equal(sent.model, "model-a");
  assert.deepEqual(Object.keys(sent), ["model", "session", "token", "sess", "messages", "stream"]);
  assert.deepEqual(sent.sess, { session: "s1", token: "t1" });
});

test("fastFail502 skips retry on a dead Assist session's 502 while still retrying 503", async () => {
  const gw = await fakeGateway([
    (res) => { res.writeHead(502); res.end("bad gateway"); },
    (res) => { res.writeHead(503); res.end("busy"); },
    (res) => sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
  ]);
  const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 2 });
  const session = { block: "sess", fields: { session: "s1" } };
  await assert.rejects(
    client.reply({ model: "m", messages: [{ role: "user", content: "hi" }], assist: true, session, sessionBlock: "sess", fastFail502: true }),
    (err) => err instanceof GatewayError && err.status === 502,
  );
  assert.equal(gw.seen.length, 1, "502 failed immediately with 0 retries");
  const ok = await client.reply({ model: "m", messages: [{ role: "user", content: "hi" }], assist: true, session, sessionBlock: "sess", fastFail502: true });
  assert.equal(ok.content, "ok", "503 still retried once and succeeded");
  assert.equal(gw.seen.length, 3);
  gw.server.closeAllConnections();
  gw.server.close();
});

test("allowanceOf captures per-request used headers generically without deployment-specific names", () => {
  const { allowanceOf } = require("../src/gateway.js");
  // Prefix match: tokens-used matches tokens-day bucket.
  const a = allowanceOf({
    "x-ratelimit-limit-tokens-day": "1000000",
    "x-ratelimit-remaining-tokens-day": "950000",
    "x-ratelimit-reset-tokens-day": "3600",
    "x-ratelimit-tokens-used": "1250",
  });
  assert.deepEqual(a, { bucket: "tokens-day", limit: 1000000, remaining: 950000, resetSeconds: 3600, used: 1250 });
  // Exact match: x-ratelimit-used-<bucket> wins over another bucket's used header.
  const b = allowanceOf({
    "x-ratelimit-limit-tokens": "500000",
    "x-ratelimit-remaining-tokens": "490000",
    "x-ratelimit-used-tokens": "420",
    "x-ratelimit-used-requests": "1",
  });
  assert.equal(b?.used, 420);
  // Invalid/non-numeric values are ignored cleanly.
  const c = allowanceOf({
    "x-ratelimit-limit-tokens": "500000",
    "x-ratelimit-remaining-tokens": "490000",
    "x-ratelimit-used-tokens": "abc",
  });
  assert.equal(c?.used, undefined);
});

test("ChatStream._pathOf stays O(N) on large content-first tool arguments and strips internal head on finish", () => {
  const { ChatStream } = require("../src/gateway.js");
  const stream = new ChatStream(() => {}, () => {});
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: '{"content":"' } }] } }] }));
  const start = Date.now();
  const piece = "abcdefghij".repeat(5); // 50 chars * 10,000 = 500 KB
  const chunkEvent = JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: piece } }] } }] });
  for (let i = 0; i < 10_000; i++) stream.event(chunkEvent);
  stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '","path":"out.txt"}' } }] }, finish_reason: "tool_calls" }] }));
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `expected linear-time tool-call streaming (<1000ms), took ${elapsed}ms`);
  const done = stream.finish();
  assert.equal(done.calls.length, 1);
  assert.equal("head" in done.calls[0], false, "internal head buffer stripped on finish");
  assert.equal(done.calls[0].arguments.length, '{"content":"'.length + 500_000 + '","path":"out.txt"}'.length);
});

test("429 uses short-window reset even with partial remaining tokens and allows 1-minute rounding up to 65 s", () => {
  const client = new GatewayClient({ endpoint: "https://gw.example.com/v1/chat/completions", apiKey: "" });
  const partial = client._httpFailure(429, {
    "x-ratelimit-limit-tokens-day": "10000000",
    "x-ratelimit-remaining-tokens-day": "9000000",
    "x-ratelimit-reset-tokens-day": "28800",
    "x-ratelimit-limit-tokens-minute": "500000",
    "x-ratelimit-remaining-tokens-minute": "100000",
    "x-ratelimit-reset-tokens-minute": "38",
  }, JSON.stringify({ error: { message: "Token quota per minute exceeded." } }));
  assert.equal(partial.transient, true);
  assert.equal(partial.exhausted, false);
  assert.equal(/** @type {any} */ (partial).retryAfterMs, 38_000);

  const rounded = client._httpFailure(429, { "retry-after": "62", ...CREDITS }, "{}");
  assert.equal(rounded.transient, true);
  assert.equal(/** @type {any} */ (rounded).retryAfterMs, 62_000);

  // Daily bucket truly at 0 remains exhausted even if a short-window bucket has partial remaining.
  const dailyGone = client._httpFailure(429, {
    "x-ratelimit-limit-tokens-day": "10000000",
    "x-ratelimit-remaining-tokens-day": "0",
    "x-ratelimit-reset-tokens-day": "28800",
    "x-ratelimit-limit-tokens-minute": "500000",
    "x-ratelimit-remaining-tokens-minute": "400000",
    "x-ratelimit-reset-tokens-minute": "30",
  }, JSON.stringify({ error: { message: "Daily quota reached." } }));
  assert.equal(dailyGone.exhausted, true);
});

test("shared per-model 429 cooldown delays sibling requests on the same model without stalling another model", async () => {
  /** @type {Array<{model: string, at: number}>} */
  const hits = [];
  const recordHit = (res) => {
    hits.push({ model: gw.seen[gw.seen.length - 1].body.model, at: Date.now() });
    sse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]);
  };
  const gw = await fakeGateway([recordHit, recordHit]);
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "" });
    const start = Date.now();
    client._noteCooldown("model-a", 220);
    /** @type {any[]} */
    const retriesA = [];
    const retriesB = [];
    await Promise.all([
      client.reply({ model: "model-a", messages: ask, onRetry: (info) => retriesA.push(info) }),
      client.reply({ model: "model-b", messages: ask, onRetry: (info) => retriesB.push(info) }),
    ]);
    assert.equal(retriesB.length, 0, "unrelated model must not wait on model-a cooldown");
    assert.equal(retriesA.length, 1);
    assert.equal(retriesA[0].status, 429);
    assert.equal(retriesA[0].attempt, 0);
    const hitA = hits.find((h) => h.model === "model-a");
    const hitB = hits.find((h) => h.model === "model-b");
    assert.ok(hitA && hitB);
    assert.ok(hitA.at - start >= 180, `expected model-a to wait out cooldown, waited ${hitA.at - start}ms`);
    assert.ok(hitB.at < hitA.at, "expected model-b to hit gateway before model-a's cooldown finished");
  } finally {
    gw.server.closeAllConnections();
    gw.server.close();
  }
});
