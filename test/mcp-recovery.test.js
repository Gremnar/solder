// @ts-check
"use strict";
/**
 * MCP stage 1 (plan B3.9): reload recovers an interrupted reply's wrapper calls through recoverMcpCall, the same
 * function the engine's settle and Resume use. A reply that didn't offer wrappers keeps today's recovery.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/store.js");
const { MCP, TEXTS } = require("../src/prompt.js");

/** Every temporary folder this file makes, removed when its tests are done. @type {string[]} */
const temps = [];
test.after(() => { for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still held: left for the system */ } } });
const temp = (/** @type {string} */ prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(dir); return dir; };

const callText = "{\"server\":\"s\",\"name\":\"lookup\",\"arguments\":{}}";

/** A chat file left by a window that died mid-batch, read back by a fresh store. @param {any} chat */
function reload(chat) {
  const dir = temp("solder-mcp-recovery-");
  fs.mkdirSync(path.join(dir, "chats"));
  // A lock-guarded owner whose lock file is gone: nobody holds the batch any more.
  chat.batchOwner = { pid: process.pid, id: "a".repeat(32), guard: "lock" };
  fs.writeFileSync(path.join(dir, "chats", chat.id + ".json"), JSON.stringify(chat));
  return /** @type {any} */ (new ChatStore(dir).load(chat.id));
}

/** @param {any[]} calls @param {any} [marker] @param {boolean} [offered] */
function interrupted(calls, marker, offered = true) {
  return { id: "r1", title: "Example", created: 1, updated: 2, usage: { tokens: 0 }, messages: [
    { role: "user", content: "Look the issue up.", ...(marker !== undefined ? { meta: { mcp: marker } } : {}) },
    { role: "assistant", content: "", ...(offered ? { meta: { mcp: { offered: 2 } } } : {}),
      tool_calls: calls.map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: args } })) },
  ] };
}

test("recovery: an mcp_call whose attempt was sending reloads as an unknown outcome, and its attempt becomes possibly", () => {
  const chat = reload(interrupted([["x", "mcp_call", callText]], { v: 1, attempts: { k: { call: "x", state: "sending", at: 5 } } }));
  const result = chat.messages[2];
  assert.equal(result.role, "tool");
  assert.equal(result.tool_call_id, "x");
  assert.equal(result.content, MCP.possibly);
  assert.deepEqual(result.meta, { name: "mcp_call", label: "MCP · lookup on s", summary: "MCP call: outcome unknown", failed: true,
    interrupted: true, mcp: { key: "k", state: "possibly" } });
  assert.equal(chat.messages[0].meta.mcp.attempts.k.state, "possibly");
  assert.equal(chat.batchOwner, undefined);
});

test("recovery: an mcp_call with no attempt (a card still waiting, say) reloads as not sent; mcp_tools as not run", () => {
  const chat = reload(interrupted([["t", "mcp_tools", "{}"], ["x", "mcp_call", callText]]));
  assert.equal(chat.messages[2].content, TEXTS.notRunStopped);
  assert.deepEqual(chat.messages[2].meta, { name: "mcp_tools", label: "MCP · list tools", summary: "Not run: MCP · list tools", failed: true, interrupted: true });
  assert.equal(chat.messages[3].content, MCP.notSent);
  assert.equal(chat.messages[3].meta.mcp, undefined);
  assert.equal(chat.messages[0].meta, undefined, "nothing recorded");
});

test("recovery: a final state whose result is missing reloads with that state's text", () => {
  const chat = reload(interrupted([["x", "mcp_call", callText]], { v: 1, attempts: { k: { call: "x", state: "error", at: 5 } } }));
  assert.equal(chat.messages[2].content, MCP.error);
  assert.deepEqual(chat.messages[2].meta.mcp, { key: "k", state: "error" });
});

test("recovery: a reply that didn't offer wrappers keeps today's recovery", () => {
  const chat = reload(interrupted([["x", "mcp_call", callText], ["r", "read_file", "{\"path\":\"a\"}"]], undefined, false));
  assert.equal(chat.messages[2].content, TEXTS.unknownOutcome);
  assert.deepEqual(chat.messages[2].meta, { name: "mcp_call", label: "mcp_call", summary: "Interrupted: mcp_call", failed: true, interrupted: true });
  assert.equal(chat.messages[3].content, TEXTS.unknownOutcome);
});

test("recovery: other calls beside wrappers keep today's recovery", () => {
  const chat = reload(interrupted([["t", "mcp_tools", "{}"], ["r", "read_file", "{\"path\":\"a\"}"]]));
  assert.equal(chat.messages[2].content, TEXTS.notRunStopped);
  assert.equal(chat.messages[3].content, TEXTS.unknownOutcome);
  assert.equal(chat.messages[3].meta.summary, "Interrupted: read_file");
});

// Review round 2, finding 5: evidence Solder can't read is uncertain. A record with one damaged entry, another
// version or another shape can't say the call wasn't sent, so the call reloads as an unknown outcome (don't retry),
// the record is left as it is, and the task stays closed for MCP.
const UNREADABLE = [
  ["a damaged entry", { v: 1, attempts: { k: { call: "x", state: "sending", at: 3 }, bad: { state: "bad" } } }],
  ["another version", { v: 2, attempts: { k: { call: "x", state: "sending", at: 3 } } }],
  ["another version, no attempts", { v: 2 }],
  ["a declined that isn't true", { v: 1, declined: "yes" }],
  ["attempts as a list", { v: 1, attempts: [] }],
  ["not an object", "x"],
  ["null", null],
];
for (const [what, record] of UNREADABLE) {
  test(`recovery: an unreadable task record (${what}) reloads the call as an unknown outcome, never as not sent`, () => {
    const { recordOf, taskRefusal } = require("../src/mcp-flow.js");
    const chat = reload(interrupted([["x", "mcp_call", callText]], record));
    const result = chat.messages[2];
    assert.equal(result.content, MCP.possibly, what);
    assert.deepEqual(result.meta, { name: "mcp_call", label: "MCP · lookup on s", summary: "MCP call: outcome unknown", failed: true,
      interrupted: true, mcp: { state: "possibly" } });
    assert.deepEqual(chat.messages[0].meta.mcp, record, "the record isn't rewritten");
    assert.equal(recordOf(chat).readable, false);
    assert.equal(taskRefusal(chat), MCP.unavailable, "the task stays closed for MCP");
  });
}
