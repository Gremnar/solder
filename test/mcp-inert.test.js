// @ts-check
"use strict";
/**
 * A window with no MCP server saved sends exactly the requests it sent before MCP's HTTP transport was registered:
 * no MCP tools offered, and no MCP fields in a request or the saved chat.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { createManager } = require("../src/mcp.js");
const { createHttpTransport } = require("../src/mcp-http.js");
const { fakeClient, hostOf, engineOf, chatOf, call } = require("./mcp-scenarios.js");

/** Two turns of a writable Tool chat offered run: a read, then an approved command. @param {any} manager the window's, or null before */
async function session(manager) {
  const client = fakeClient([
    { content: "Looking.", calls: [call("a1", "read_file", { path: "src/a.js" }), call("a2", "search", { query: "total" })] },
    { content: "It adds them." },
    { content: "", calls: [call("r1", "run", { program: "npm", args: ["test"] })] },
    { content: "It passes." },
  ]);
  const prepareCommand = () => ({ command: "npm test", cwd: "C:\\work", allowed: true, repeatable: true,
    execute: async () => ({ output: "Command · exit 0\nNo output.", summary: "Command · exit 0" }) });
  const mcp = manager && { secrets: () => manager.secrets(), tools: (/** @type {any} */ a) => manager.tools(a), prepare: (/** @type {any} */ r) => manager.prepare(r),
    execute: (/** @type {string} */ id, /** @type {any} */ o) => manager.execute(id, o), withdraw: (/** @type {any} */ f, /** @type {string} */ r) => manager.withdraw(f, r) };
  const settings = { runEnabled: true, testRunner: false, ...(manager?.capable() ? { mcpOffered: () => manager.offered({ eligible: true }) } : {}) };
  const engine = engineOf(client, hostOf({ extra: { prepareCommand, ...(mcp ? { mcp } : {}) } }), settings);
  const chat = chatOf();
  await engine.ask(chat, "What does a.js do?");
  await engine.ask(chat, "Run the tests");
  return { sent: client.sent, chat };
}

test("a window with no MCP server saved sends exactly the requests it sent before: no MCP tools, no MCP fields", async () => {
  const before = await session(null);
  const transport = createHttpTransport({ settings: () => ({ allowedPublic: "", allowLoopback: false }) });
  const manager = createManager({ transports: new Map([["http", transport]]), profiles: { list: () => [] },
    policy: { revision: 1, get readAt() { return Date.now(); }, permits: () => true, refresh: async () => {} } });
  const now = await session(manager);
  assert.equal(manager.capable(), true);
  assert.equal(now.sent.length, 4);
  assert.deepEqual(now.sent, before.sent);
  assert.ok(now.sent.every((text) => !/mcp/i.test(text)));
  // The same chat, apart from timings and the random ID of a command's step.
  const steady = (/** @type {any} */ chat) => JSON.stringify(chat, (key, value) => ["updated", "worked", "ms", "testStep"].includes(key) ? undefined : value);
  assert.equal(steady(now.chat), steady(before.chat));
  assert.ok(!/mcp/i.test(JSON.stringify(now.chat)));
  manager.dispose();
});
