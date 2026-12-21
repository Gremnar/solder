// @ts-check
"use strict";
// A failed or retried request leaves nothing on the turn's signal, and a failed notification or "Go back" never
// becomes an unhandled rejection.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { getEventListeners } = require("node:events");
const Module = /** @type {any} */ (require("node:module"));

const api = /** @type {any} */ ({
  Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) }, FileType: { File: 1, Directory: 2 }, env: {},
  window: { state: { focused: false }, showInformationMessage: async () => undefined, showWarningMessage: async () => undefined },
  commands: { executeCommand: async () => undefined },
  workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [], getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d }) },
});
const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
const { GatewayClient } = require("../src/gateway.js");
Module._load = load;

/** A gateway answering each request with the next handler. @param {((res: any) => void)[]} script */
function gateway(script) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => (script.shift() ?? ((r) => { r.writeHead(500); r.end(); }))(res));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = /** @type {any} */ (server.address());
    resolve({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, stop() { server.closeAllConnections(); server.close(); } });
  }));
}
const malformed = (/** @type {any} */ res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end('data: {"choices":[{"index":0,"delta":{"content":"words"}}]}\n\ndata: bad\n\n'); };
const busy = (/** @type {any} */ res) => { res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" }); res.end("{}"); };
const fine = (/** @type {any} */ res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); };
const ask = (/** @type {GatewayClient} */ client, /** @type {AbortSignal} */ signal) =>
  client.reply({ model: "model-a", messages: [{ role: "user", content: "hi" }], signal });

test("six failed streams on one signal leave no abort listeners on it", async () => {
  const gw = /** @type {any} */ (await gateway(Array(6).fill(malformed)));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 0 });
    const controller = new AbortController();
    for (let i = 0; i < 6; i++) await assert.rejects(ask(client, controller.signal));
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    controller.abort(); // nothing left to fire
  } finally { gw.stop(); }
});

test("retry waits that ran their course leave no abort listeners; a success after them neither", async () => {
  const gw = /** @type {any} */ (await gateway([busy, busy, fine]));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 2 });
    const controller = new AbortController();
    const reply = await ask(client, controller.signal);
    assert.equal(reply.content, "ok");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally { gw.stop(); }
});

test("a retry wait whose signal is already aborted ends at once with Cancelled, not after the wait", async () => {
  const slow = (/** @type {any} */ res) => { res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "5" }); res.end("{}"); };
  const gw = /** @type {any} */ (await gateway([slow, fine]));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 2 });
    const controller = new AbortController();
    const started = Date.now();
    // Stop pressed as the retry is announced: the signal is aborted before the wait begins.
    await assert.rejects(client.reply({ model: "model-b", messages: [{ role: "user", content: "hi" }], signal: controller.signal,
      onRetry: () => controller.abort() }), (/** @type {any} */ error) => error?.constructor?.name === "Cancelled");
    assert.ok(Date.now() - started < 2000, `returned after ${Date.now() - started} ms`);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally { gw.stop(); }
});

test("failed whole answers (embeddings) leave no abort listeners either", async () => {
  const bad = (/** @type {any} */ res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("not json"); };
  const gw = /** @type {any} */ (await gateway([bad, bad, bad]));
  try {
    const client = new GatewayClient({ endpoint: gw.endpoint, apiKey: "", maxRetries: 0 });
    const controller = new AbortController();
    for (let i = 0; i < 3; i++) await assert.rejects(client.embed({ model: "embed-a", input: ["a"], signal: controller.signal }));
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally { gw.stop(); }
});

/** Count unhandled rejections while `fn` runs and a moment after. @param {() => any} fn */
async function unhandledDuring(fn) {
  /** @type {any[]} */
  const seen = [];
  const listener = (/** @type {any} */ reason) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await fn();
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally { process.off("unhandledRejection", listener); }
  return seen;
}

/** A panel showing chat "b" while chat "a" waits on an approval. */
function panelAway() {
  const run = /** @type {any} */ ({ id: "a", chat: { id: "a", title: "Chat A" }, approvals: [], interactive: true });
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    _chat: { id: "b" }, chat: { id: "b" }, runs: new Map([["a", run]]), log: { event() {} }, post() {}, view: { visible: false },
  });
  return { panel, run };
}

test("a notification that fails to show is no unhandled rejection, and the approval stays waiting", async () => {
  const { panel, run } = panelAway();
  const real = api.window.showInformationMessage;
  api.window.showInformationMessage = async () => { throw new Error("notification rejected"); };
  try {
    const seen = await unhandledDuring(() => panel.onEvent({ type: "approval", id: "call-a" }, run));
    assert.deepEqual(seen.map(String), []);
    assert.deepEqual(run.approvals.map((/** @type {any} */ a) => a.id), ["call-a"]);
  } finally { api.window.showInformationMessage = real; }
});

test("\"Go back\" whose opening fails is no unhandled rejection", async () => {
  const { panel, run } = panelAway();
  const real = api.window.showInformationMessage;
  api.window.showInformationMessage = async () => "Go back";
  panel.onMessage = async () => { throw new Error("open rejected"); };
  try {
    const seen = await unhandledDuring(() => panel.onEvent({ type: "approval", id: "call-b" }, run));
    assert.deepEqual(seen.map(String), []);
    assert.equal(run.approvals.length, 1);
  } finally { api.window.showInformationMessage = real; }
});

test("\"Open Solder\" from a notification while away: a failing focus or open is no unhandled rejection", async () => {
  const { panel } = panelAway();
  panel.isAwayForNotify = () => true;
  const realShow = api.window.showInformationMessage, realRun = api.commands.executeCommand, realGet = api.workspace.getConfiguration;
  api.workspace.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ d) => k === "notifyWhenAway" ? true : d });
  api.window.showInformationMessage = async () => "Open Solder";
  api.commands.executeCommand = async () => { throw new Error("focus rejected"); };
  panel.onMessage = async () => { throw new Error("open rejected"); };
  try {
    const seen = await unhandledDuring(() => panel.notifyAway("done", "a", "Chat A"));
    assert.deepEqual(seen.map(String), []);
  } finally {
    api.window.showInformationMessage = realShow; api.commands.executeCommand = realRun; api.workspace.getConfiguration = realGet;
  }
});
