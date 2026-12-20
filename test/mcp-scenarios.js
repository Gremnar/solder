// @ts-check
"use strict";
/**
 * Scripted sessions for the MCP inertness tests (test/mcp-inert.test.js, plan B2). Each scenario runs the real engine
 * with a fake gateway and records every request it sends, as JSON text, so the test can compare them byte for byte
 * with the golden copies recorded from the commit stage 1a was built on. Also the path previews a stream of tool-call
 * pieces gives, piece by piece. No vscode, no network, no clock: the time and every id are fixed.
 *
 * The golden file (test/mcp-inert.golden.json) was written by calling record() on the commit being recorded from, from
 * a script outside the repository. Nothing in the repository writes it.
 */
const { Engine } = require("../src/engine.js");
const { ChatStream } = require("../src/gateway.js");
const { systemPrompt, SUBAGENT, WORKFLOWS } = require("../src/prompt.js");

/** What a request carried, in a fixed field order: what the gateway is given to send. @param {any} request */
function requestText(request) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of ["model", "assist", "session", "sessionBlock", "stream", "effort", "messages", "tools"]) {
    if (request[key] !== undefined) out[key] = request[key];
  }
  return JSON.stringify(out);
}

/** @param {any[]} script replies, in order */
function fakeClient(script) {
  /** @type {string[]} */
  const sent = [];
  return {
    sent,
    /** @param {any} request */
    async reply(request) {
      sent.push(requestText(request));
      const next = script.shift();
      if (!next) throw new Error("no more scripted replies");
      if (next.content) request.onText?.(next.content);
      return { content: "", calls: [], finishReason: "stop", usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        credits: null, ...next };
    },
  };
}

const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) => ({ id, name, arguments: JSON.stringify(args) });

/** A chat with fixed ids and times, named by the user (so no title request goes out). @param {any} [extra] */
function chatOf(extra = {}) {
  return { id: "c1", title: "Scenario", titleSource: "user", created: 1, updated: 1, messages: [], compaction: null, usage: { tokens: 0 }, ...extra };
}

const SYSTEM = systemPrompt({ workspace: "C:\\work", os: "Windows", instructions: [{ path: "AGENTS.md", text: "Be brief." }], rules: "RULE" });

/** @param {{system?: string, extra?: any}} [options] */
function hostOf({ system = SYSTEM, extra = {} } = {}) {
  return {
    async systemPrompt() { return system; },
    needsApproval() { return null; },
    /** @param {string} name @param {any} args */
    async runTool(name, args) {
      if (name === "write_file") return { output: `Wrote ${args.path}`, summary: `Wrote ${args.path}`, change: { path: args.path, id: "k1" } };
      return { output: `${name} result for ${JSON.stringify(args)}`, summary: `${name} done` };
    },
    async save() {},
    ...extra,
  };
}

/** @param {any} client @param {any} host @param {any} settings */
function engineOf(client, host, settings) {
  return new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 30, ...settings }), onEvent: () => {} });
}

/** Each scenario: what it sets up and does; resolves to the requests it sent. */
const SCENARIOS = {
  /** A writable Tool chat offered neither run nor run_tests: two turns, reads, then a change. */
  async toolNeither() {
    const client = fakeClient([
      { content: "Looking.", calls: [call("a1", "read_file", { path: "src/a.js" }), call("a2", "search", { query: "total" })] },
      { content: "It adds them." },
      { content: "", calls: [call("b1", "write_file", { path: "src/b.js", content: "x\n" })] },
      { content: "Written." },
    ]);
    const chat = chatOf();
    const e = engineOf(client, hostOf(), { runEnabled: false, testRunner: false });
    await e.ask(chat, "What does a.js do?");
    await e.ask(chat, "Now write b.js");
    return client.sent;
  },
  /** The same chat offered run and run_tests: one approved command, already allowed. */
  async toolRunTests() {
    const client = fakeClient([
      { content: "", calls: [call("r1", "run", { program: "npm", args: ["test"] })] },
      { content: "It passes." },
    ]);
    const chat = chatOf();
    const host = hostOf({ extra: {
      prepareCommand: () => ({ command: "npm test", cwd: "C:\\work", allowed: true, repeatable: true,
        execute: async () => ({ output: "Command · exit 0\nNo output.", summary: "Command · exit 0" }) }),
    } });
    await engineOf(client, host, { runEnabled: true, testRunner: true }).ask(chat, "Run the tests");
    return client.sent;
  },
  /** A chat whose pinned prefix was saved by another version: its first line can't be rewritten, so nothing extra goes. */
  async oldPinnedPrefix() {
    const client = fakeClient([{ content: "Carrying on." }]);
    const old = "You are an older Solder. You can't run anything.\n\n# The workspace\nC:\\work";
    const chat = chatOf({
      messages: [{ role: "user", content: "(earlier)\n\nhello", meta: { typed: "hello" } }, { role: "assistant", content: "Hi." }],
      cachePrefix: { epoch: 0, workerRules: 4, readOnly: false, hasDocs: true, hasGit: true, allowDelegate: true, system: old,
        liveHash: "0000000000000000", compactAt: 225_000 },
    });
    await engineOf(client, hostOf(), { runEnabled: true, testRunner: true, promptCaching: "auto", cacheDiscount: "on" }).ask(chat, "Go on");
    return client.sent;
  },
  /** /plan: a turn that may only look; a change it asks for is refused, run stays offered. */
  async planTurn() {
    const client = fakeClient([
      { content: "", calls: [call("p1", "read_file", { path: "src/a.js" }), call("p2", "write_file", { path: "src/a.js", content: "y" })] },
      { content: "Plan: change a.js." },
    ]);
    const chat = chatOf();
    await engineOf(client, hostOf(), { runEnabled: true, testRunner: true }).ask(chat, WORKFLOWS.planTask("Add a flag"),
      { readOnlyTurn: true, typed: "/plan Add a flag" });
    return client.sent;
  },
  /** A review turn: read-only too. */
  async reviewTurn() {
    const client = fakeClient([{ content: "", calls: [call("v1", "changes", { base: "main" })] }, { content: "Looks fine." }]);
    const chat = chatOf();
    await engineOf(client, hostOf(), { runEnabled: true, testRunner: true }).ask(chat, WORKFLOWS.reviewBase("main"),
      { readOnlyTurn: true, typed: "/review main" });
    return client.sent;
  },
  /** A personal note. */
  async noteTurn() {
    const client = fakeClient([{ content: "Noted." }]);
    const chat = chatOf();
    await engineOf(client, hostOf(), { runEnabled: true, testRunner: true }).ask(chat, "I prefer tabs.", { personalNote: true });
    return client.sent;
  },
  /** A visual inspection: the frame goes with the message. */
  async inspectionTurn() {
    const client = fakeClient([{ content: "The page looks right." }]);
    const chat = chatOf();
    const host = hostOf({ extra: { imageUrl: () => "data:image/png;base64,iVBORw0KGgo=" } });
    await engineOf(client, host, { runEnabled: true, testRunner: true }).ask(chat, "Check the page",
      { visualFrame: { visual: true, name: "frame.png" } });
    return client.sent;
  },
  /** A coordinated turn (/coordinate): answered directly. */
  async coordinatedTurn() {
    const client = fakeClient([{ content: "I'll do it directly." }]);
    const chat = chatOf();
    const host = hostOf({ extra: { editScope: (/** @type {string[]} */ paths) => ({ logical: paths, normalized: paths }) } });
    await engineOf(client, host, { runEnabled: true, testRunner: true }).ask(chat, "Split the work", { coordinate: "plan" });
    return client.sent;
  },
  /** An Assist chat: plain text, two turns. */
  async assistChat() {
    const client = fakeClient([{ content: "Hello there." }, { content: "More, then." }]);
    const chat = chatOf({ model: "model-assist" });
    const host = hostOf({ extra: { assistContext: async () => ({ workspace: "C:\\work" }) } });
    const e = engineOf(client, host, { assistModels: ["model-assist"] });
    await e.ask(chat, "hello");
    await e.ask(chat, "and?");
    return client.sent;
  },
  /** A worker's chat: no delegate, its own system prompt. */
  async workerChat() {
    const client = fakeClient([{ content: "", calls: [call("w1", "read_file", { path: "src/a.js" })] }, { content: "Report: fine." }]);
    const chat = chatOf();
    const system = systemPrompt({ workspace: "C:\\work", allowDelegate: false, subagentPrompt: SUBAGENT.readSystem });
    await engineOf(client, hostOf({ system }), { isSubagent: true, allowDelegate: false, runEnabled: true, testRunner: true }).ask(chat, "Inspect a.js");
    return client.sent;
  },
};

/** Recorded streams of tool-call pieces (each entry: one event's data), for the path previews. */
const STREAMS = {
  readFragmented: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s1", type: "function", function: { name: "read_file", arguments: "" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"pa" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "th\":\"src/a.js\"" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ",\"start_line\":1}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
  editNameInPieces: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s2", type: "function", function: { name: "edit_" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "file" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":\"src\\\\b.js\",\"old_text\":\"a\"," } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"new_text\":\"b\"}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
  writeContentFirst: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s3", type: "function", function: { name: "write_file", arguments: "{\"content\":\"\\\"path\\\": \\\"no\\\"\"," } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"path\":\"src/c.js\"}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
  moveTo: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s4", type: "function", function: { name: "move_item", arguments: "{\"from\":\"a.js\"," } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"to\":\"lib/a.js\"}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
  objectArguments: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s5", type: "function", function: { name: "read_file", arguments: { path: "src/d.js" } } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
  collidingIndices: [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s6", type: "function", function: { name: "read_file", arguments: "{\"path\":\"x.js\"}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s7", type: "function", function: { name: "remove_item", arguments: "{\"path\":\"y.js\"}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
  searchAndProblems: [
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: "s8", type: "function", function: { name: "search", arguments: "{\"query\":\"q\",\"path\":\"src\"}" } },
      { index: 1, id: "s9", type: "function", function: { name: "problems", arguments: "{\"path\":\"src/e.js\"}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ],
};

/** The previews a stream gives, after each piece: JSON text per piece. @param {any[]} events */
function previewsOf(events) {
  /** @type {string[]} */
  const seen = [];
  const stream = new ChatStream(() => {}, (calls) => { seen.push(JSON.stringify(calls)); });
  for (const event of events) stream.event(JSON.stringify(event));
  return seen;
}

async function record() {
  /** @type {Record<string, string[]>} */
  const requests = {};
  for (const [name, run] of Object.entries(SCENARIOS)) requests[name] = await run();
  /** @type {Record<string, string[]>} */
  const previews = {};
  for (const [name, events] of Object.entries(STREAMS)) previews[name] = previewsOf(events);
  return { requests, previews };
}

module.exports = { SCENARIOS, STREAMS, previewsOf, record, requestText, fakeClient, hostOf, engineOf, chatOf, call, SYSTEM };
