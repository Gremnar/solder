// @ts-check
"use strict";
// Reaching the gateway (name lookup, connection, TLS handshake) has its own time limit: the quiet timer only starts
// once a socket has connected. A healthy long stream is not cut short, and a request that went out is never resent.
const test = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns");
const http = require("node:http");
const net = require("node:net");
const { GatewayClient, GatewayError, Cancelled } = require("../src/gateway.js");

const ask = (/** @type {GatewayClient} */ client, /** @type {any} */ more = {}) =>
  client.reply({ model: "model-a", messages: [{ role: "user", content: "hi" }], ...more });

/** Name lookups never answer until restored. */
function stallLookups() {
  const real = dns.lookup;
  /** @type {any} */ (dns).lookup = () => {};
  return () => { /** @type {any} */ (dns).lookup = real; };
}

const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;

test("a name lookup that never answers is given up after the connection limit, and may be tried again", async () => {
  const restore = stallLookups();
  try {
    const client = new GatewayClient({ endpoint: "http://localhost:1/v1/chat/completions", apiKey: "", maxRetries: 0, connectMs: 120 });
    const began = Date.now();
    await assert.rejects(ask(client), (/** @type {any} */ error) => {
      assert.ok(error instanceof GatewayError && !(error instanceof Cancelled), String(error));
      assert.match(error.message, /couldn't connect/i);
      assert.equal(error.transient, true);
      assert.equal(error.uncertain, false, "nothing went out, so it's safe to send again");
      return true;
    });
    assert.ok(Date.now() - began < 1000, `gave up in time (${Date.now() - began} ms)`);
  } finally { restore(); }
});

test("the same limit covers requests answered whole (models, embeddings, side requests)", async () => {
  const restore = stallLookups();
  try {
    const client = new GatewayClient({ endpoint: "http://localhost:1/v1/chat/completions", apiKey: "", maxRetries: 0, connectMs: 120 });
    const began = Date.now();
    await assert.rejects(client.models(), (/** @type {any} */ e) => /couldn't connect/i.test(e.message));
    await assert.rejects(client.embed({ model: "embed-a", input: ["a"] }), (/** @type {any} */ e) => /couldn't connect/i.test(e.message));
    await assert.rejects(ask(client, { stream: false, assist: true }), (/** @type {any} */ e) => /couldn't connect/i.test(e.message));
    assert.ok(Date.now() - began < 2000);
  } finally { restore(); }
});

test("a TLS handshake that never finishes is given up after the connection limit, not the quiet time", async () => {
  /** @type {net.Socket[]} */
  const held = [];
  const server = net.createServer((socket) => { held.push(socket); socket.on("data", () => {}); }); // takes the hello, never answers
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
  try {
    const { port } = /** @type {any} */ (server.address());
    const client = new GatewayClient({ endpoint: `https://127.0.0.1:${port}/v1/chat/completions`, apiKey: "", maxRetries: 0, quietMs: 60_000, connectMs: 150 });
    const began = Date.now();
    await assert.rejects(ask(client), (/** @type {any} */ e) => /couldn't connect/i.test(e.message) && e.uncertain === false);
    assert.ok(Date.now() - began < 1500, `gave up in time (${Date.now() - began} ms)`);
  } finally { for (const s of held) s.destroy(); server.close(); }
});

test("Stop while connecting ends it at once and leaves no timer behind", async () => {
  const restore = stallLookups();
  try {
    const before = timers();
    const client = new GatewayClient({ endpoint: "http://localhost:1/v1/chat/completions", apiKey: "", maxRetries: 0, connectMs: 30_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(ask(client, { signal: controller.signal }), (/** @type {any} */ e) => e instanceof Cancelled);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(timers() <= before, `no connection timer left (${timers()} > ${before})`);
  } finally { restore(); }
});

test("a healthy stream that takes longer than the connection limit, sent twice over a reused socket, is never cut short", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (let i = 0; i < 6; i++) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "w" + i + " " } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 60));
      }
      res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
  try {
    const { port } = /** @type {any} */ (server.address());
    const client = new GatewayClient({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, apiKey: "", maxRetries: 0, connectMs: 100 });
    const first = await ask(client);
    assert.match(first.content, /w5/);
    const second = await ask(client);
    assert.match(second.content, /w5/);
  } finally { server.closeAllConnections(); server.close(); }
});

test("a request that went out and then goes quiet is uncertain, and not sent again", async () => {
  let seen = 0;
  const server = http.createServer((req) => { seen++; req.resume(); }); // reads it, never answers
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
  try {
    const { port } = /** @type {any} */ (server.address());
    const client = new GatewayClient({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, apiKey: "", maxRetries: 2, quietMs: 250, connectMs: 100 });
    await assert.rejects(ask(client), (/** @type {any} */ e) => /quiet/.test(e.message) && e.uncertain === true);
    assert.equal(seen, 1, "not resent");
  } finally { server.closeAllConnections(); server.close(); }
});
