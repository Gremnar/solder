// @ts-check
"use strict";
/**
 * MCP stage 1 (plan B3.2, gateway): each call carries a sticky `nonText` when any arguments fragment is there but isn't
 * a string (null included), the reply carries `damaged` when a call or piece isn't a plain object, or its function,
 * name or index is there but isn't a plain object, text or a whole number from 0 (null included), when an index or an
 * id conflicts, or when a call ends with no name, by the same rules on the streaming and whole-reply paths; and a path
 * preview is worked out only once a call's name is done and is one of the file tools. Both flags appear only when
 * true, so a clean reply looks exactly as it did, and calls are rebuilt as they always were.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { ChatStream, GatewayClient } = require("../src/gateway.js");

/**
 * Feeds stream events (each a list of tool-call pieces), finishing with tool_calls, and returns the reply and every
 * preview seen. @param {any[][]} events @param {{content?: string}} [more]
 */
function streamed(events, more = {}) {
  /** @type {{name: string, chars: number, path: string}[][]} */
  const previews = [];
  const stream = new ChatStream(() => {}, (calls) => previews.push(calls));
  if (more.content) stream.event(JSON.stringify({ choices: [{ index: 0, delta: { content: more.content } }] }));
  events.forEach((pieces, n) => stream.event(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: pieces },
    ...(n === events.length - 1 ? { finish_reason: "tool_calls" } : {}) }] })));
  assert.equal(stream.event("[DONE]"), true);
  return { reply: /** @type {any} */ (stream.finish()), previews };
}

/** A whole (stream: false) answer with these tool calls. @param {any[]} toolCalls */
async function whole(toolCalls) {
  const client = new GatewayClient({ endpoint: "https://example.invalid/v1/chat/completions", apiKey: "" });
  /** @type {any} */ (client)._request = async () => ({ status: 200, headers: {},
    text: JSON.stringify({ choices: [{ message: { content: "Done.", tool_calls: toolCalls }, finish_reason: "tool_calls" }] }) });
  return /** @type {any} */ (await /** @type {any} */ (client)._wholeOnce(Buffer.from("{}"), undefined, ""));
}

test("gateway: a clean reply carries neither flag, so it looks as it did", () => {
  const { reply } = streamed([[{ index: 0, id: "a", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } }]]);
  assert.equal("damaged" in reply, false);
  assert.deepEqual(reply.calls, [{ id: "a", name: "read_file", arguments: "{\"path\":\"a.js\"}", extra: undefined }]);
});

test("gateway: an arguments fragment that isn't a string marks its call nonText, for good", () => {
  const object = streamed([[{ index: 0, id: "a", function: { name: "mcp_call", arguments: { server: "s", name: "t", arguments: {} } } }]]);
  assert.equal(object.reply.calls[0].nonText, true);
  // Existing tools keep today's handling: an object is written out as JSON.
  assert.equal(object.reply.calls[0].arguments, "{\"server\":\"s\",\"name\":\"t\",\"arguments\":{}}");
  assert.equal("damaged" in object.reply, false);

  const mixed = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{\"server\":" } }],
    [{ index: 0, function: { arguments: ["s"] } }], [{ index: 0, function: { arguments: "}" } }]]);
  assert.equal(mixed.reply.calls[0].nonText, true, "an array among strings, then text again: still marked");

  const number = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{}" } }], [{ index: 0, function: { arguments: 5 } }]]);
  assert.equal(number.reply.calls[0].nonText, true);
  assert.equal(number.reply.calls[0].arguments, "{}", "a number is still ignored, as today");

  const flag = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: true } }]]);
  assert.equal(flag.reply.calls[0].nonText, true);

  const both = streamed([[{ index: 0, id: "a", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } },
    { index: 1, id: "b", function: { name: "mcp_tools", arguments: {} } }]]);
  assert.equal("nonText" in both.reply.calls[0], false, "only the call that had one");
  assert.equal(both.reply.calls[1].nonText, true);
});

test("gateway: an explicit null is a supplied non-string: null arguments mark the call nonText, a null name damages the reply; rebuilt as before", () => {
  const args = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: null } }], [{ index: 0, function: { arguments: "{}" } }]]);
  assert.equal(args.reply.calls[0].nonText, true);
  assert.equal("damaged" in args.reply, false);
  assert.equal(args.reply.calls[0].arguments, "{}", "nothing added for the null, as before");
  const name = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{" } }], [{ index: 0, function: { name: null, arguments: "}" } }]]);
  assert.equal(name.reply.damaged, true);
  assert.deepEqual(name.reply.calls.map((/** @type {any} */ c) => [c.name, c.arguments]), [["mcp_tools", "{}"]], "the call itself as before");
});

/**
 * One table for both paths (review round 2, finding 7): each case as stream pieces and as a whole reply's calls, the
 * flags both must give, and the calls each path rebuilt before this change, which must not move (id, name, arguments;
 * "call_*" is a generated id). Only the flags changed.
 */
const p = () => ({ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{}" } });
const q = () => ({ index: 1, id: "b", function: { name: "read_file", arguments: "{}" } });
const w = (/** @type {string} */ id, /** @type {any} */ name, /** @type {any} */ args, more = {}) => ({ id, type: "function", function: { name, arguments: args }, ...more });
const AGREE = /** @type {[string, any[][], any[], boolean, boolean, any[], any[]][]} */ ([
  // name, stream pieces, whole calls, damaged, nonText (call 0), stream calls before, whole calls before
  ["clean", [[p(), q()]], [w("a", "mcp_tools", "{}"), w("b", "read_file", "{}")], false, false,
    [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]], [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]]],
  ["two calls with one id", [[p(), { ...q(), id: "a" }]], [w("a", "mcp_tools", "{}"), w("a", "read_file", "{}")], true, false,
    [["a", "mcp_tools", "{}"], ["a", "read_file", "{}"]], [["a", "mcp_tools", "{}"], ["a", "read_file", "{}"]]],
  ["null arguments", [[{ ...p(), function: { name: "mcp_tools", arguments: null } }]], [w("a", "mcp_tools", null)], false, true,
    [["a", "mcp_tools", ""]], [["a", "mcp_tools", "{}"]]],
  ["null name", [[p()], [{ index: 0, function: { name: null, arguments: "" } }]], [w("a", null, "{}")], true, false,
    [["a", "mcp_tools", "{}"]], [["a", "", "{}"]]],
  ["negative index", [[p(), { ...q(), index: -1 }]], [w("a", "mcp_tools", "{}", { index: 0 }), w("b", "read_file", "{}", { index: -1 })], true, false,
    [["b", "read_file", "{}"], ["a", "mcp_tools", "{}"]], [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]]],
  ["null index", [[{ ...p(), index: null }]], [w("a", "mcp_tools", "{}", { index: null })], true, false,
    [["a", "mcp_tools", "{}"]], [["a", "mcp_tools", "{}"]]],
  ["an array as a piece", [[p(), q()], [[]]], [w("a", "mcp_tools", "{}"), []], true, false,
    [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]], [["a", "mcp_tools", "{}"], ["call_*", "", "{}"]]],
  ["an array as function", [[p()], [{ index: 0, function: [] }]], [{ id: "a", function: [] }], true, false,
    [["a", "mcp_tools", "{}"]], [["a", "", "{}"]]],
  ["null function", [[p()], [{ index: 0, function: null }]], [{ id: "a", function: null }], true, false,
    [["a", "mcp_tools", "{}"]], [["a", "", "{}"]]],
  ["a string as a piece", [[p()], ["bad"]], [w("a", "mcp_tools", "{}"), "bad"], true, false,
    [["a", "mcp_tools", "{}"]], [["a", "mcp_tools", "{}"]]],
  ["one index, two ids", [[p(), { ...q(), index: 0 }]], [w("a", "mcp_tools", "{}", { index: 0 }), w("b", "read_file", "{}", { index: 0 })], true, false,
    [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]], [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]]],
  ["object arguments", [[{ ...p(), function: { name: "mcp_tools", arguments: {} } }]], [w("a", "mcp_tools", {})], false, true,
    [["a", "mcp_tools", "{}"]], [["a", "mcp_tools", "{}"]]],
  ["distinct indexes", [[p(), q()]], [w("a", "mcp_tools", "{}", { index: 0 }), w("b", "read_file", "{}", { index: 1 })], false, false,
    [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]], [["a", "mcp_tools", "{}"], ["b", "read_file", "{}"]]],
]);
for (const [what, events, calls, damaged, nonText, streamBefore, wholeBefore] of AGREE) {
  test(`gateway: both paths agree on ${what} (damaged ${damaged}, nonText ${nonText}), and rebuild the calls as before`, async () => {
    const shown = (/** @type {any} */ reply) => reply.calls.map((/** @type {any} */ c) => [c.id.startsWith("call_") ? "call_*" : c.id, c.name, c.arguments]);
    const stream = streamed(events).reply;
    const answer = await whole(calls);
    for (const [path, reply, before] of /** @type {[string, any, any[]][]} */ ([["stream", stream, streamBefore], ["whole", answer, wholeBefore]])) {
      assert.equal(reply.damaged === true, damaged, `${path}: damaged`);
      assert.equal(reply.damaged === undefined || reply.damaged === true, true, `${path}: the flag appears only when true`);
      assert.equal(reply.calls[0].nonText === true, nonText, `${path}: nonText`);
      assert.deepEqual(shown(reply), before, `${path}: rebuilt as before`);
    }
  });
}

test("gateway: a piece skipped as malformed damages the reply", () => {
  for (const bad of [null, "x", 5, true]) {
    const { reply } = streamed([[bad, { index: 0, id: "a", function: { name: "mcp_tools", arguments: "{}" } }]]);
    assert.equal(reply.damaged, true, JSON.stringify(bad));
    assert.equal(reply.calls.length, 1);
  }
  const fn = streamed([[{ index: 0, id: "a", function: "mcp_tools" }], [{ index: 0, function: { name: "mcp_tools", arguments: "{}" } }]]);
  assert.equal(fn.reply.damaged, true, "a function that isn't an object");
});

test("gateway: a name fragment that isn't a string damages the reply", () => {
  for (const name of [5, {}, ["mcp_tools"], false]) {
    const { reply } = streamed([[{ index: 0, id: "a", function: { name: "mcp_", arguments: "" } }],
      [{ index: 0, function: { name, arguments: "{}" } }]]);
    assert.equal(reply.damaged, true, JSON.stringify(name));
  }
});

test("gateway: a piece whose index or id conflicts damages the reply", () => {
  // Two calls both numbered 0 with different ids: still told apart as today, but the reply is marked.
  const colliding = streamed([[{ index: 0, id: "a", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }],
    [{ index: 0, id: "b", function: { name: "mcp_tools", arguments: "{}" } }]]);
  assert.deepEqual(colliding.reply.calls.map((/** @type {any} */ c) => [c.id, c.name]), [["a", "read_file"], ["b", "mcp_tools"]]);
  assert.equal(colliding.reply.damaged, true);

  const otherId = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{" } }],
    [{ index: 0, id: "b", function: { arguments: "}" } }]]);
  assert.equal(otherId.reply.calls.length, 1, "more of the call at 0, kept as today");
  assert.equal(otherId.reply.calls[0].id, "a");
  assert.equal(otherId.reply.damaged, true);

  for (const index of ["0", 1.5, -1]) {
    const { reply } = streamed([[{ index, id: "a", function: { name: "mcp_tools", arguments: "{}" } }]]);
    assert.equal(reply.damaged, true, JSON.stringify(index));
  }

  // Several whole calls with no index stay separate, as today, and that is no conflict.
  const unnumbered = streamed([[{ id: "a", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } },
    { id: "b", function: { name: "mcp_tools", arguments: "{}" } }]]);
  assert.equal(unnumbered.reply.calls.length, 2);
  assert.equal("damaged" in unnumbered.reply, false);

  // The same id again at its own index is the same call.
  const same = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{" } }],
    [{ index: 0, id: "a", function: { arguments: "}" } }]]);
  assert.equal("damaged" in same.reply, false);
});

test("gateway: a call that ends with no name damages the reply", () => {
  const { reply } = streamed([[{ index: 0, id: "a", function: { name: "mcp_tools", arguments: "{}" } },
    { index: 1, id: "b", function: { name: "  ", arguments: "{}" } }]]);
  assert.equal(reply.damaged, true);
  assert.equal(reply.calls[1].name, "");
});

test("gateway: no preview before a call's name is done, none for wrappers or unknown names, file tools as today", () => {
  const split = streamed([[{ index: 0, id: "a", function: { name: "edit_" } }], [{ index: 0, function: { name: "file" } }],
    [{ index: 0, function: { arguments: "{\"path\":\"src/a.js\",\"old\":\"x\"" } }], [{ index: 0, function: { arguments: ",\"new\":\"y\"}" } }]]);
  assert.deepEqual(split.previews.map((p) => [p[0].name, p[0].path]),
    [["edit_", ""], ["edit_file", ""], ["edit_file", "src/a.js"], ["edit_file", "src/a.js"]]);

  // A name still arriving alongside its arguments: no path is kept for the half name.
  const early = streamed([[{ index: 0, id: "a", function: { name: "read_", arguments: "{\"path\":\"b.js\"" } }],
    [{ index: 0, function: { name: "file", arguments: "}" } }]]);
  assert.deepEqual(early.previews.map((p) => p[0].path), ["", "b.js"]);

  for (const name of ["mcp_call", "mcp_tools", "read_files", "run"]) {
    const { previews } = streamed([[{ index: 0, id: "a", function: { name, arguments: "{\"path\":\"secret.txt\",\"to\":\"x\"}" } }]]);
    assert.deepEqual(previews.map((p) => p[0].path), [""], name);
  }

  const files = ["read_file", "symbols", "search", "find_files", "changes", "edit_file", "write_file", "move_item", "remove_item", "problems"];
  for (const name of files) {
    const { previews } = streamed([[{ index: 0, id: "a", function: { name, arguments: "{\"path\":\"c.js\"}" } }]]);
    assert.deepEqual(previews.map((p) => p[0].path), ["c.js"], name);
  }
  const moved = streamed([[{ index: 0, id: "a", function: { name: "move_item", arguments: "{\"to\":\"d.js\",\"from\":\"c.js\"}" } }]]);
  assert.deepEqual(moved.previews.map((p) => p[0].path), ["d.js"]);
});

test("gateway: the whole-reply path marks nonText and damage the same way", async () => {
  const clean = await whole([{ id: "a", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }]);
  assert.equal("damaged" in clean, false);
  assert.deepEqual(clean.calls, [{ id: "a", name: "read_file", arguments: "{\"path\":\"a\"}" }]);

  const object = await whole([{ id: "a", function: { name: "mcp_tools", arguments: { server: "s" } } }]);
  assert.equal(object.calls[0].nonText, true);
  assert.equal(object.calls[0].arguments, "{\"server\":\"s\"}");
  assert.equal("damaged" in object, false);

  const absent = await whole([{ id: "a", function: { name: "mcp_tools" } }, { id: "b", function: { name: "mcp_tools", arguments: null } }]);
  assert.equal("nonText" in absent.calls[0], false, "absent arguments are none");
  assert.equal(absent.calls[1].nonText, true, "null arguments are a supplied non-string");

  assert.equal((await whole([null, { id: "a", function: { name: "mcp_tools", arguments: "{}" } }])).damaged, true);
  assert.equal((await whole([{ id: "a", function: { name: 5, arguments: "{}" } }])).damaged, true);
  assert.equal((await whole([{ id: "a", function: { name: " ", arguments: "{}" } }])).damaged, true);
  assert.equal((await whole([{ id: "a", function: "mcp_tools" }])).damaged, true);
});
