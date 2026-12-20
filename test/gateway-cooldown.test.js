// @ts-check
"use strict";
// A busy 429 makes every chat on that model wait, including the one that has no retries left.
const test = require("node:test");
const assert = require("node:assert/strict");
const fakeGateway = require("./fake-gateway.js");
const { GatewayClient, Cancelled } = require("../src/gateway.js");

/** A gateway that answers 429 (with `retryAfter` seconds) while `busy()` is true for the model asked, else a reply. */
function gateway(/** @type {(model: string) => string | null} */ busy) {
  return fakeGateway((/** @type {any} */ res, /** @type {any} */ { model }) => {
    const retryAfter = busy(model);
    if (retryAfter !== null) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": retryAfter });
      res.end(JSON.stringify({ error: { message: "slow down" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
}

const ask = (/** @type {GatewayClient} */ client, model = "model-a", /** @type {any} */ more = {}) =>
  client.reply({ model, messages: [{ role: "user", content: "hi" }], ...more });

test("a final 429 with no retries left still makes the next request on that model wait", async () => {
  let refusing = true;
  const gw = /** @type {any} */ (await gateway(() => (refusing ? "0.4" : null)));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 0 });
    await assert.rejects(ask(client), (/** @type {any} */ e) => e.status === 429);
    const refusedAt = gw.seen.at(-1).at;
    assert.equal(gw.seen.length, 1, "no extra attempt");
    refusing = false;
    /** @type {any[]} */
    const waits = [];
    await ask(client, "model-a", { onRetry: (/** @type {any} */ info) => waits.push(info) });
    assert.ok(gw.seen.at(-1).at - refusedAt >= 350, `waited out the cooldown (${gw.seen.at(-1).at - refusedAt} ms)`);
    assert.equal(waits[0]?.status, 429);
  } finally { gw.stop(); }
});

test("a 429 after the retries are used up records the cooldown; another model doesn't wait", async () => {
  const gw = /** @type {any} */ (await gateway((model) => (model === "model-a" ? "0.2" : null)));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 1 });
    await assert.rejects(ask(client), (/** @type {any} */ e) => e.status === 429);
    assert.equal(gw.seen.length, 3, "the usual attempts, none added");
    const began = Date.now();
    await ask(client, "model-b");
    assert.ok(Date.now() - began < 150, "model-b goes at once");
    const controller = new AbortController();
    await assert.rejects(ask(client, "model-a", { signal: controller.signal, onRetry: () => controller.abort() }),
      (/** @type {any} */ e) => e instanceof Cancelled);
    assert.equal(gw.seen.length, 4, "the other model alone went through");
  } finally { gw.stop(); }
});

test("Stop during the cooldown wait sends nothing", async () => {
  const gw = /** @type {any} */ (await gateway(() => "0.5"));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 0 });
    await assert.rejects(ask(client));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(ask(client, "model-a", { signal: controller.signal }), (/** @type {any} */ e) => e instanceof Cancelled);
    assert.equal(gw.seen.length, 1, "the stopped request never went");
  } finally { gw.stop(); }
});

test("a later, longer final 429 extends the cooldown; a shorter one doesn't cut it", async () => {
  // All three requests are already in flight when the first 429 arrives.
  let answered = false;
  const pending = /** @type {any[]} */ ([]);
  const gw = await fakeGateway((/** @type {any} */ res) => {
    if (answered) { res.writeHead(500); res.end(); return; }
    pending.push(res);
    if (pending.length === 3) {
      answered = true;
      for (const delay of ["0.2", "1.5", "0.1"]) {
        const response = pending.shift();
        response.writeHead(429, { "Retry-After": delay });
        response.end("{}");
      }
    }
  });
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 0 });
    await Promise.all([1, 2, 3].map(() => assert.rejects(ask(client), (/** @type {any} */ e) => e.status === 429)));
    const controller = new AbortController();
    let wait = 0;
    await assert.rejects(ask(client, "model-a", { signal: controller.signal,
      onRetry: (/** @type {any} */ info) => { wait = info.waitMs; controller.abort(); } }),
      (/** @type {any} */ e) => e instanceof Cancelled);
    assert.ok(wait > 500, "the longest wait still applies");
  } finally { gw.stop(); }
});

test("a used-up daily allowance (a wait of hours) is not a cooldown: it's reported, and nothing is held", async () => {
  const gw = /** @type {any} */ (await gateway(() => "7200"));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 2 });
    await assert.rejects(ask(client), (/** @type {any} */ e) => e.exhausted === true);
    assert.equal(gw.seen.length, 1);
    await assert.rejects(ask(client, "model-a", { onRetry: () => assert.fail("unexpected cooldown") }),
      (/** @type {any} */ e) => e.exhausted === true);
    assert.equal(gw.seen.length, 2);
  } finally { gw.stop(); }
});
