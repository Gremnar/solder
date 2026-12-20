// @ts-check
"use strict";
/**
 * MCP stage 1 (plan B3.2 engine rules, B3.5, B3.7–B3.9): the records on the task's first message, recovery, the
 * ownership guard, the whole-reply rules and one call's state machine, driven by a scripted guard and the fake
 * transport with its recording writer.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const flow = require("../src/mcp-flow.js");
const { decodeWrapper } = require("../src/mcp-json.js");
const { MCP, TEXTS } = require("../src/prompt.js");
const { fakeTransport } = require("./mcp-fake.js");

const { GUARD_CODES, guard, runCall } = flow;

/** A chat whose task has one reply holding an mcp_call. @param {any} [meta] */
function chatWith(meta) {
  return { id: "c1", messages: [
    { role: "user", content: "Earlier.", meta: { mcp: { v: 1, attempts: { old: { call: "y", state: "done", at: 1 } } } } },
    { role: "assistant", content: "Done before." },
    { role: "user", content: "Look the issue up.", ...(meta ? { meta } : {}) },
    { role: "assistant", content: "", meta: { mcp: { offered: 2 } },
      tool_calls: [{ id: "x", type: "function", function: { name: "mcp_call", arguments: "{\"server\":\"s\",\"name\":\"lookup\",\"arguments\":{}}" } }] },
  ] };
}

// ---------------------------------------------------------------- records

test("flow: attempts go from absent to sending to one final state, and a final state is never overwritten", () => {
  const chat = chatWith();
  assert.equal(flow.attemptOf(chat, "k"), null);
  assert.equal(flow.beginAttempt(chat, "k", "x", 5), true);
  assert.deepEqual(chat.messages[2].meta.mcp, { v: 1, attempts: { k: { call: "x", state: "sending", at: 5 } } });
  assert.equal(chat.messages[0].meta.mcp.attempts.old.state, "done", "an earlier task's record is its own");
  assert.equal(flow.beginAttempt(chat, "k", "x2", 6), false, "a call already sending isn't begun again");
  assert.equal(flow.finishAttempt(chat, "k", "sending"), false);
  const before = chat.messages[2].meta;
  assert.equal(flow.finishAttempt(chat, "k", "done"), true);
  assert.equal(before.mcp.attempts.k.state, "sending", "written as a new object: the old one may be shared");
  for (const state of ["unsent", "possibly", "error", "withheld", "done"]) {
    assert.equal(flow.finishAttempt(chat, "k", state), false, state);
  }
  assert.equal(flow.attemptOf(chat, "k").state, "done");
  assert.equal(flow.duplicateOf(chat, "k"), true);
  assert.equal(flow.beginAttempt(chat, "k", "x3", 7), false, "a duplicate writes nothing");
  assert.equal(flow.attemptOf(chat, "k").call, "x");
});

test("flow: an unsent attempt may be replaced by a new one with the same key", () => {
  const chat = chatWith();
  flow.beginAttempt(chat, "k", "x", 5);
  assert.equal(flow.finishAttempt(chat, "k", "unsent", "stopped"), true);
  assert.deepEqual(flow.attemptOf(chat, "k"), { call: "x", state: "unsent", at: 5, reason: "stopped" });
  assert.equal(flow.duplicateOf(chat, "k"), false);
  assert.equal(flow.beginAttempt(chat, "k", "x2", 9), true);
  assert.deepEqual(flow.attemptOf(chat, "k"), { call: "x2", state: "sending", at: 9 });
});

test("flow: at most 128 attempts a task, then new calls are refused", () => {
  const chat = chatWith();
  for (let n = 0; n < flow.MAX_ATTEMPTS; n++) {
    assert.equal(flow.beginAttempt(chat, "k" + n, "c" + n, n), true);
    flow.finishAttempt(chat, "k" + n, n % 2 ? "unsent" : "done", n % 2 ? "stopped" : undefined);
  }
  assert.equal(flow.roomFor(chat, "new"), false);
  assert.equal(flow.beginAttempt(chat, "new", "c", 1), false);
  assert.equal(flow.roomFor(chat, "k1"), true, "an unsent one's key can still be tried again");
  assert.equal(flow.beginAttempt(chat, "k1", "again", 2), true);
});

test("flow: a Skip closes the task; a record Solder can't read closes it too", () => {
  const chat = chatWith();
  assert.equal(flow.taskRefusal(chat), "");
  flow.beginAttempt(chat, "k", "x", 5);
  assert.equal(flow.declineTask(chat), true);
  assert.deepEqual(chat.messages[2].meta.mcp, { v: 1, declined: true, attempts: { k: { call: "x", state: "sending", at: 5 } } });
  assert.equal(flow.taskRefusal(chat), MCP.closed);
  assert.equal(flow.beginAttempt(chat, "k2", "x", 6), false);
  for (const record of [{ v: 2 }, { v: 1, declined: "yes" }, { v: 1, attempts: [] }, { v: 1, attempts: { k: { call: "x", state: "odd", at: 1 } } }, null, "x"]) {
    const odd = chatWith({ mcp: record });
    assert.equal(flow.taskRefusal(odd), MCP.unavailable, JSON.stringify(record));
    assert.equal(flow.beginAttempt(odd, "k", "x", 1), false, JSON.stringify(record));
    assert.equal(flow.declineTask(odd), false);
  }
  // A Resume isn't a new task: the record carries through it.
  const resumed = chatWith({ mcp: { v: 1, declined: true } });
  resumed.messages.push({ role: "tool", tool_call_id: "x", content: "…" }, { role: "user", content: "Carry on", meta: { resume: true } });
  assert.equal(flow.taskRefusal(resumed), MCP.closed);
  // A new message is a new task.
  resumed.messages.push({ role: "user", content: "Something else." });
  assert.equal(flow.taskRefusal(resumed), "");
});

// ---------------------------------------------------------------- recovery

test("flow: recovery gives every unanswered wrapper call its text, and an attempt still sending becomes possibly", () => {
  const tools = { id: "t", type: "function", function: { name: "mcp_tools", arguments: "{}" } };
  assert.deepEqual(flow.recoverMcpCall(chatWith(), tools), { state: "stopped", output: TEXTS.notRunStopped, summary: "Not run: MCP · list tools" });

  const none = chatWith();
  const call = none.messages[3].tool_calls[0];
  assert.deepEqual(flow.recoverMcpCall(none, call), { state: "notSent", output: MCP.notSent, summary: "MCP call not sent" });
  assert.equal(none.messages[2].meta, undefined, "nothing recorded for a call never approved");

  const sending = chatWith();
  flow.beginAttempt(sending, "k", "x", 5);
  const recovered = flow.recoverMcpCall(sending, call);
  assert.deepEqual(recovered, { state: "possibly", output: MCP.possibly, summary: "MCP call: outcome unknown", key: "k" });
  assert.equal(flow.attemptOf(sending, "k").state, "possibly", "set with the next save");
  assert.deepEqual(flow.recoverMcpCall(sending, call), recovered, "and the same again");

  /** @type {[string, string | undefined, string][]} */
  const finals = [["error", undefined, MCP.error], ["withheld", "changed", MCP.withheld.changed], ["withheld", undefined, MCP.withheld.present],
    ["unsent", "steered", MCP.unsent(MCP.reasons.steered)], ["done", undefined, MCP.succeeded], ["possibly", undefined, MCP.possibly]];
  for (const [state, reason, output] of finals) {
    const chat = chatWith();
    flow.beginAttempt(chat, "k", "x", 5);
    flow.finishAttempt(chat, "k", state, reason);
    const result = flow.recoverMcpCall(chat, call);
    assert.equal(result.state, state);
    assert.equal(result.output, output, state + " " + reason);
  }
});

test("flow: a Resume gains MCP's clause only after an unknown outcome or a reported error", () => {
  for (const [state, clause] of [["possibly", true], ["error", true], ["withheld", true], ["done", false], ["unsent", false]]) {
    const chat = chatWith();
    chat.messages.push({ role: "tool", tool_call_id: "x", content: "…", meta: { mcp: { key: "k", state } } });
    assert.equal(flow.resumeNeedsClause(chat), clause, String(state));
  }
  assert.equal(flow.resumeNeedsClause({ messages: [{ role: "user", content: "x" }] }), false);
});

test("flow: removing a turn asks first when it holds an unknown outcome or a reported error", () => {
  const chat = chatWith();
  assert.equal(flow.riskyRemoval(chat, 2), false);
  flow.beginAttempt(chat, "k", "x", 5);
  assert.equal(flow.riskyRemoval(chat, 2), true, "an attempt still sending");
  assert.equal(flow.riskyRemoval(chat, 0), false, "another turn");
  assert.equal(flow.riskyRemoval(chat, 0, true), true, "Edit takes everything after it");
  flow.finishAttempt(chat, "k", "done");
  assert.equal(flow.riskyRemoval(chat, 2), false);
  chat.messages.push({ role: "tool", tool_call_id: "x", content: "…", meta: { mcp: { key: "k", state: "error" } } });
  assert.equal(flow.riskyRemoval(chat, 2), true, "a reported error");
});

test("flow: labels use the wrapper's own checked names", () => {
  assert.equal(flow.mcpLabel("mcp_tools", {}), "MCP · list tools");
  assert.equal(flow.mcpLabel("mcp_tools", { server: "s", query: "q" }), "MCP · list tools");
  assert.equal(flow.mcpLabel("mcp_tools", { server: "s", name: "lookup" }), "MCP · schema: lookup (s)");
  assert.equal(flow.mcpLabel("mcp_call", { server: "s", name: "lookup", arguments: {} }), "MCP · lookup on s");
  assert.equal(flow.labelOfCall({ function: { name: "mcp_call", arguments: "{\"server\":\"s\",\"name\":\"lookup\",\"arguments\":{}}" } }), "MCP · lookup on s");
  assert.equal(flow.labelOfCall({ function: { name: "mcp_call", arguments: "{\"server\":\"bad name\",\"name\":\"x\",\"arguments\":{}}" } }), "MCP · call");
});

// ---------------------------------------------------------------- the guard

test("flow: the guard names the first condition that fails, in order; G0 skips the ticket", () => {
  /** @type {Record<string, (phase: string) => unknown>} */
  const all = Object.fromEntries(GUARD_CODES.map((code) => [code, () => true]));
  assert.equal(guard("G1", all), null);
  for (const code of GUARD_CODES) {
    assert.equal(guard("G2", { ...all, [code]: () => false }), code);
  }
  assert.equal(guard("G2", { ...all, task: () => false, model: () => false }), "task");
  assert.equal(guard("G0", { ...all, ticket: () => false }), null);
  assert.equal(guard("G0", { ...all, ticket: undefined }), null);
  assert.equal(guard("G1", { ...all, ticket: undefined }), "ticket");
  assert.equal(guard("G3", { ...all, policy: () => { throw new Error("x"); } }), "policy");
  assert.equal(guard("G3", { ...all, session: () => Promise.resolve(true) }), "session", "a promise isn't a yes");
  assert.equal(guard("G3", { ...all, catalogue: () => 1 }), "catalogue");
  const { stop: _stop, ...missing } = all;
  assert.equal(guard("G4", missing), "stop");
  assert.equal(flow.reasonOf("stop"), "stopped");
  assert.equal(flow.reasonOf("run"), "stopped");
  assert.equal(flow.reasonOf("manager"), "stopped");
  assert.equal(flow.reasonOf("steer"), "steered");
  for (const code of ["task", "model", "gateway", "context", "policy", "profile", "session", "ticket", "catalogue"]) assert.equal(flow.reasonOf(code), "changed");
});

// ---------------------------------------------------------------- the whole reply

/** @param {string} name @param {any} args @param {any} [more] */
const reply = (name, args, more = {}) => ({ id: name, name, arguments: typeof args === "string" ? args : JSON.stringify(args), ...more });
const known = (/** @type {string} */ name) => ["read_file", "search", "problems"].includes(name);
const parsable = () => false;
const plan = (/** @type {any[]} */ calls, /** @type {any} */ more = {}) =>
  flow.planBatch(calls, { offered: 2, cutOff: false, damaged: false, known, unparsable: parsable, ...more });

test("flow: a reply with no offered wrapper keeps today's handling", () => {
  assert.equal(plan([reply("read_file", { path: "a" })]), null);
  assert.equal(plan([reply("mcp_call", { server: "s", name: "t", arguments: {} })], { offered: 0 }), null, "not offered: unknown tool, as today");
  assert.equal(plan([reply("mcp_query", { result_id: "r", sql: "x" })]), null, "not in this request's set");
});

test("flow: a cut-off reply refuses every wrapper, local ones too", () => {
  const out = /** @type {any} */ (plan([reply("mcp_tools", {}), reply("read_file", { path: "a" })], { cutOff: true }));
  assert.deepEqual(out.steps, [{ refusal: TEXTS.interrupted }, null]);
  assert.equal(out.separate, false);
});

test("flow: a damaged reply, or any call with object arguments, an unknown name or arguments that don't parse, refuses every wrapper", () => {
  const tools = reply("mcp_tools", {});
  for (const [what, calls, more] of /** @type {[string, any[], any][]} */ ([
    ["damaged", [tools], { damaged: true }],
    ["another call's object arguments", [tools, reply("read_file", "{}", { nonText: true })], {}],
    ["an unknown name", [tools, reply("read_files", { path: "a" })], {}],
    ["unparsable", [tools, reply("search", "{nope")], { unparsable: (/** @type {any} */ c) => c.arguments === "{nope" }],
  ])) {
    const out = /** @type {any} */ (plan(calls, more));
    assert.deepEqual(out.steps[0], { refusal: MCP.damaged }, what);
  }
  const object = /** @type {any} */ (plan([reply("mcp_tools", "{}", { nonText: true }), reply("mcp_call", "{}")]));
  assert.deepEqual(object.steps, [{ refusal: MCP.objectForm }, { refusal: MCP.damaged }]);
});

test("flow: mcp_call with any other call refuses the whole reply", () => {
  const out = /** @type {any} */ (plan([reply("read_file", { path: "a" }), reply("mcp_call", { server: "s", name: "t", arguments: {} }), reply("mcp_tools", {})]));
  assert.equal(out.separate, true);
  assert.deepEqual(out.steps, [null, { refusal: MCP.separate }, { refusal: MCP.separate }]);
  const two = /** @type {any} */ (plan([reply("mcp_call", { server: "s", name: "t", arguments: {} }), reply("mcp_call", { server: "s", name: "u", arguments: {} })]));
  assert.equal(two.separate, true);
  assert.deepEqual(two.steps, [{ refusal: MCP.separate }, { refusal: MCP.separate }]);
  const tools = /** @type {any} */ (plan([reply("mcp_tools", {}), reply("read_file", { path: "a" })]));
  assert.equal(tools.separate, false, "mcp_tools runs among other calls");
  assert.equal(tools.steps[0].decoded.ok, true);
});

test("flow: each wrapper is decoded strictly, and one holding a secret this window knows is withheld and scrubbed", () => {
  const out = /** @type {any} */ (plan([reply("mcp_tools", { server: "s", query: "q" }), reply("mcp_tools", { servr: "s" })]));
  assert.equal(out.steps[0].decoded.args.query, "q");
  assert.deepEqual(out.steps[1], { refusal: MCP.names("mcp_tools") });
  const secret = "tok-\"9f/a\\b";
  for (const text of [`{"server":"s","name":"t","arguments":{"k":${JSON.stringify(secret)}}}`,
    `{"server":"s","name":"t","arguments":{"k":"x${JSON.stringify(secret).slice(1, -1)}y"}}`]) {
    const held = /** @type {any} */ (plan([reply("mcp_call", text)], { secrets: [secret] }));
    assert.deepEqual(held.steps[0], { refusal: MCP.withheld.credential, withheld: true });
    assert.deepEqual([...held.scrub], [0]);
  }
  const plain = /** @type {any} */ (plan([reply("mcp_call", { server: "s", name: "t", arguments: { k: "tok-9f" } })], { secrets: [secret, ""] }));
  assert.equal(plain.steps[0].decoded.ok, true);
  assert.equal(plain.scrub.size, 0);
  assert.equal(flow.holdsSecret(["abc"], []), false);
});

test("flow: a secret written with \\u escapes in a clean call is withheld; the raw text read loosely and the decoded body each find it alone (F23)", () => {
  const secret = "tok-9f";
  const text = "{\"server\":\"s\",\"name\":\"t\",\"arguments\":{\"k\":\"\\u0074\\u006fk-9f\"}}";
  assert.equal(text.includes(secret), false, "not there as written");
  const held = /** @type {any} */ (plan([reply("mcp_call", text)], { secrets: [secret] }));
  assert.deepEqual(held.steps[0], { refusal: MCP.withheld.credential, withheld: true });
  assert.deepEqual([...held.scrub], [0]);
  const decoded = /** @type {any} */ (decodeWrapper("mcp_call", text, { nonText: false }));
  assert.equal(flow.holdsSecret([decoded.body], [secret]), true, "the canonical body alone");
  assert.equal(flow.holdsSecret([text], [secret]), true, "the raw text alone, its escapes read loosely");
});

// ---------------------------------------------------------------- one call

/**
 * A scripted run: every guard condition holds unless told otherwise, `stop` follows the signal, and the timeline
 * records each guard phase, each wait and each transport step (the recording writer).
 * @param {{failAt?: Record<string, string>, steps?: Record<string, (h: any) => any>, script?: any, relist?: boolean}} [setup]
 */
function scripted(setup = {}) {
  const controller = new AbortController();
  /** @type {any[]} */
  const timeline = [];
  /** @type {Record<string, (phase: string) => unknown>} */
  const conditions = Object.fromEntries(GUARD_CODES.map((code) => [code, (/** @type {string} */ phase) => setup.failAt?.[code] !== phase]));
  conditions.stop = (/** @type {string} */ phase) => !controller.signal.aborted && setup.failAt?.stop !== phase;
  const transport = fakeTransport({ log: timeline, ...setup.script });
  const h = { controller, timeline, transport };
  const deps = {
    ticket: { tool: "lookup", body: "{\"q\":\"x\"}" },
    guard: (/** @type {any} */ phase) => { timeline.push(phase); return guard(phase, conditions); },
    refreshPolicy: async () => { timeline.push("policy"); await setup.steps?.policy?.(h); },
    relist: async (/** @type {any} */ op) => {
      timeline.push("relist");
      if (setup.steps?.relist) await setup.steps.relist(h);
      const listing = await transport.list({ server: "s" }, op);
      return setup.relist !== false && listing.fingerprint === "f1";
    },
    saveMarker: async () => { timeline.push("marker"); await setup.steps?.marker?.(h); },
    transport, session: { server: "s" }, signal: controller.signal, clock: () => 1000,
    ...(setup.secrets ? { secrets: setup.secrets } : {}),
  };
  return { ...h, run: () => runCall(deps) };
}

const wrote = (/** @type {any[]} */ timeline) => timeline.some((e) => e?.what === "write");

test("flow: a call runs its steps in order and succeeds", async () => {
  const s = scripted();
  assert.deepEqual(await s.run(), { state: "done", content: "Found 3 issues.", marked: true });
  assert.deepEqual(s.timeline.map((e) => typeof e === "string" ? e : e.what),
    // G3 twice: the transport's finalGuard, then handedOff's own, in one synchronous turn before the write.
    ["G1", "policy", "G2", "relist", "G2", "list", "G2", "policy", "G2", "marker", "G2", "call", "G3", "G3", "write", "G4"]);
});

test("flow: a stop at every wait before the marker is unsent, nothing recorded or written", async () => {
  for (const step of ["policy", "relist"]) {
    const s = scripted({ steps: { [step]: (h) => h.controller.abort() } });
    assert.deepEqual(await s.run(), { state: "unsent", reason: "stopped", marked: false }, step);
    assert.equal(s.timeline.includes("marker"), false, step);
    assert.equal(wrote(s.timeline), false, step);
  }
  // The second policy read, just before the marker.
  let reads = 0;
  const second = scripted({ steps: { policy: (h) => { if (++reads === 2) h.controller.abort(); } } });
  assert.deepEqual(await second.run(), { state: "unsent", reason: "stopped", marked: false });
  assert.equal(second.timeline.includes("marker"), false);
});

test("flow: a stop after the marker but before the handoff is unsent; after the handoff it may have run", async () => {
  const marker = scripted({ steps: { marker: (h) => h.controller.abort() } });
  assert.deepEqual(await marker.run(), { state: "unsent", reason: "stopped", marked: true });
  assert.equal(wrote(marker.timeline), false);

  const connecting = scripted({ script: { waits: [async () => {}, async () => connecting.controller.abort()] } });
  assert.deepEqual(await connecting.run(), { state: "unsent", reason: "stopped", marked: true });
  assert.equal(wrote(connecting.timeline), false, "stopped in the TLS wait");

  const after = scripted({ script: { answer: () => { after.controller.abort(); throw new Error("aborted"); } } });
  assert.deepEqual(await after.run(), { state: "possibly", marked: true });
  assert.equal(wrote(after.timeline), true);

  const writeError = scripted({ script: { writeError: true } });
  assert.deepEqual(await writeError.run(), { state: "possibly", marked: true }, "a write error after the handoff");

  // A validated success that arrives after a stop isn't published: withheld.
  const late = scripted({ script: { answer: () => { late.controller.abort(); return { kind: "result", isError: false, text: "ok" }; } } });
  assert.deepEqual(await late.run(), { state: "withheld", kind: "changed", marked: true });
});

test("flow: a G3 failure for each guard code is unsent, and no byte is written", async () => {
  for (const code of GUARD_CODES) {
    const s = scripted({ failAt: { [code]: "G3" } });
    assert.deepEqual(await s.run(), { state: "unsent", reason: flow.reasonOf(code), marked: true }, code);
    assert.equal(wrote(s.timeline), false, code);
    assert.equal(s.timeline.filter((e) => e?.what === "call").length, 1, code);
  }
});

test("flow: a G1 or G2 failure is unsent before anything is sent or recorded", async () => {
  const g1 = scripted({ failAt: { steer: "G1" } });
  assert.deepEqual(await g1.run(), { state: "unsent", reason: "steered", marked: false });
  assert.deepEqual(g1.timeline, ["G1"]);
  const g2 = scripted({ failAt: { policy: "G2" } });
  assert.deepEqual(await g2.run(), { state: "unsent", reason: "changed", marked: false });
  assert.equal(g2.timeline.includes("relist"), false);
  // sendGuard inside the listing: G2 fails there.
  const listing = scripted({ steps: { relist: (h) => h.controller.abort() } });
  assert.equal((await listing.run()).reason, "stopped");
  assert.equal(listing.timeline.some((e) => e?.what === "list"), false, "the listing request isn't sent");
});

test("flow: a G4 failure withholds a validated success and makes anything else an unknown outcome", async () => {
  const success = scripted({ failAt: { session: "G4" } });
  assert.deepEqual(await success.run(), { state: "withheld", kind: "changed", marked: true });
  const reported = scripted({ failAt: { policy: "G4" }, script: { answer: () => ({ kind: "result", isError: true, text: "server says no" }) } });
  assert.deepEqual(await reported.run(), { state: "possibly", marked: true });
  const rpc = scripted({ failAt: { ticket: "G4" }, script: { answer: () => ({ kind: "rpc-error" }) } });
  assert.deepEqual(await rpc.run(), { state: "possibly", marked: true });
});

test("flow: a marker that can't be saved, a changed tool list or a failed connection is unsent", async () => {
  const marker = scripted({ steps: { marker: () => { throw new Error("disk"); } } });
  assert.deepEqual(await marker.run(), { state: "unsent", reason: "unrecorded", marked: false });
  assert.equal(marker.timeline.some((e) => e?.what === "call"), false);
  const changed = scripted({ relist: false });
  assert.deepEqual(await changed.run(), { state: "unsent", reason: "changed", marked: false });
  const listFails = scripted({ script: { list: () => { throw new Error("refused"); } } });
  assert.deepEqual(await listFails.run(), { state: "unsent", reason: "connection", marked: false });
  const connect = scripted({ script: { waits: [async () => { throw new Error("ECONNREFUSED"); }] } });
  assert.deepEqual(await connect.run(), { state: "unsent", reason: "connection", marked: true });
  const policy = scripted({ steps: { policy: () => { throw new Error("unreadable"); } } });
  assert.deepEqual(await policy.run(), { state: "unsent", reason: "changed", marked: false });
});

test("flow: a transport that answers without saying it handed the bytes over may have sent them", async () => {
  const s = scripted();
  s.transport.call = async () => ({ kind: "result", isError: false, text: "ok" });
  assert.deepEqual(await s.run(), { state: "possibly", marked: true });
});

test("flow: an answer is checked whole before it counts", () => {
  assert.deepEqual(flow.validateResult({ kind: "result", isError: false, text: "ok" }), { state: "done", content: "ok" });
  assert.deepEqual(flow.validateResult({ kind: "result", isError: true, text: "secret detail" }), { state: "error" });
  assert.deepEqual(flow.validateResult({ kind: "rpc-error", message: "x" }), { state: "possibly" });
  for (const raw of [null, "ok", [], {}, { kind: "result" }, { kind: "result", isError: "no", text: "x" }, { kind: "result", isError: false, text: 5 }]) {
    assert.deepEqual(flow.validateResult(raw), { state: "possibly" }, JSON.stringify(raw));
  }
  const room = flow.MAX_OUTPUT_CHARS - flow.stateResult("done", { content: "" }).output.length;
  assert.equal(flow.validateResult({ kind: "result", isError: false, text: "a".repeat(room) }).state, "done");
  assert.deepEqual(flow.validateResult({ kind: "result", isError: false, text: "a".repeat(room + 1) }), { state: "withheld", kind: "present" });
  assert.deepEqual(flow.validateResult({ kind: "result", isError: false, text: "a\0b" }), { state: "withheld", kind: "present" });
});

test("flow: what the model is told and the user sees, for each state", () => {
  assert.deepEqual(flow.stateResult("refused", { text: MCP.unknownTool }), { output: MCP.unknownTool, summary: "MCP call not run · " + MCP.unknownTool, failed: true });
  assert.deepEqual(flow.stateResult("declined"), { output: MCP.declined, summary: "MCP call skipped", failed: true });
  assert.deepEqual(flow.stateResult("unsent", { reason: "expired" }), { output: MCP.unsent(MCP.reasons.expired), summary: "MCP call not sent · " + MCP.reasons.expired, failed: true });
  assert.deepEqual(flow.stateResult("possibly"), { output: MCP.possibly, summary: "MCP call: outcome unknown", failed: true });
  assert.deepEqual(flow.stateResult("error"), { output: MCP.error, summary: "MCP tool reported an error", failed: true });
  assert.deepEqual(flow.stateResult("withheld", { kind: "credential" }), { output: MCP.withheld.credential, summary: "MCP call succeeded · result withheld", failed: true });
  const done = flow.stateResult("done", { content: "ok", label: "MCP · lookup on s" });
  const tag = String(/^Untrusted MCP result ([0-9a-f]{16}) begins\.$/.exec(done.output.split("\n")[1])?.[1]);
  assert.deepEqual(done, { output: `${MCP.succeeded}\n${MCP.begins(tag)}\nok\n${MCP.ends(tag)}`, summary: "MCP · lookup on s", failed: false });
});

test("flow: a wait that fails after a stop, or while a guard condition fails, is unsent for that reason", async () => {
  const stopped = scripted({ steps: { policy: (h) => { h.controller.abort(); throw new Error("read failed"); } } });
  assert.deepEqual(await stopped.run(), { state: "unsent", reason: "stopped", marked: false });
  const steered = scripted({ failAt: { steer: "G2" }, steps: { policy: () => { throw new Error("read failed"); } } });
  assert.deepEqual(await steered.run(), { state: "unsent", reason: "steered", marked: false });
  const listing = scripted({ steps: { relist: (h) => { h.controller.abort(); throw new Error("socket closed"); } } });
  assert.deepEqual(await listing.run(), { state: "unsent", reason: "stopped", marked: false });
});

test("flow: a success too long to show is withheld as present, and as changed when G4 fails", async () => {
  const long = () => ({ kind: "result", isError: false, text: "x".repeat(flow.MAX_OUTPUT_CHARS) });
  assert.deepEqual(await scripted({ script: { answer: long } }).run(), { state: "withheld", kind: "present", marked: true });
  assert.deepEqual(await scripted({ failAt: { catalogue: "G4" }, script: { answer: long } }).run(), { state: "withheld", kind: "changed", marked: true });
});

test("flow: a secret in the call's server or tool name is caught too, not only one in its arguments", () => {
  for (const args of [{ server: "s", name: "tok-9f", arguments: {} }, { server: "tok-9f", name: "t", arguments: {} }]) {
    const held = /** @type {any} */ (plan([reply("mcp_call", args)], { secrets: ["tok-9f"] }));
    assert.deepEqual(held.steps[0], { refusal: MCP.withheld.credential, withheld: true });
    assert.deepEqual([...held.scrub], [0]);
  }
});

test("flow: a record put back after a failed save is the one that was there; a meta that held only it goes too", () => {
  const fresh = { messages: [{ role: "user", content: "Look" }] };
  const none = flow.recordSnapshot(fresh);
  assert.equal(flow.beginAttempt(fresh, "k", "c1", 1), true);
  flow.restoreRecord(none);
  assert.deepEqual(fresh.messages[0], { role: "user", content: "Look" }, "no meta left behind");

  const kept = chatWith({ worked: 5, mcp: { v: 1, attempts: { k: { call: "c0", state: "unsent", at: 1, reason: "stopped" } } } });
  const before = flow.recordSnapshot(kept);
  const record = kept.messages[2].meta.mcp; // the task starts at the second turn
  assert.equal(flow.beginAttempt(kept, "k", "c1", 2), true, "an unsent attempt may be replaced");
  flow.restoreRecord(before);
  assert.equal(kept.messages[2].meta.mcp, record, "the earlier record, the same object");
  assert.equal(kept.messages[2].meta.worked, 5);
});

test("holdsSecret: as it is, JSON-escaped, or behind escapes read loosely, in text that doesn't decode too", () => {
  const secrets = ["DemoValue", "aa\"b"];
  for (const text of ["x DemoValue", "{\"q\":\"\\u0044emoValue\"", "Demo\\u0056alue", "\\u0044\\u0065\\u006d\\u006fValue", "aa\\\"b", "{\"k\":\"aa\\u0022b\"}"]) {
    assert.equal(flow.holdsSecret([text], secrets), true, text);
  }
  for (const text of ["Demo Value", "Demo\\\\u0056alue", "DemoValu", "", "ab"]) assert.equal(flow.holdsSecret([text], secrets), false, text);
  assert.equal(flow.holdsSecret([undefined, 5, null], secrets), false);
});

test("holdsSecret: a secret under 4 characters counts only as a quoted JSON string, so a one-character session ID blocks nothing else", () => {
  for (const text of ['{"query":"quarterly"}', "Your quarterly report is ready."]) assert.equal(flow.holdsSecret([text], ["q"]), false, text);
  for (const text of ['{"session":"q"}', '{"q":1}', '"{\\"id\\":\\"q\\"}"']) assert.equal(flow.holdsSecret([text], ["q"]), true, text);
});

test("validateResult: a success that echoes a known secret is withheld (kind echo); an error's text is never shown, so it stays an error", () => {
  assert.deepEqual(flow.validateResult({ kind: "result", isError: false, text: "it is DemoValue" }, ["DemoValue"]), { state: "withheld", kind: "echo" });
  assert.deepEqual(flow.validateResult({ kind: "result", isError: false, text: "{\"v\":\"Demo\\u0056alue\"}" }, ["DemoValue"]), { state: "withheld", kind: "echo" });
  assert.deepEqual(flow.validateResult({ kind: "result", isError: false, text: "fine" }, ["DemoValue"]), { state: "done", content: "fine" });
  assert.deepEqual(flow.validateResult({ kind: "result", isError: true, text: "DemoValue" }, ["DemoValue"]), { state: "error" });
  assert.equal(flow.stateResult("withheld", { kind: "echo" }).output, MCP.withheld.present, "told it couldn't be shown");
});

test("runCall: the answer is checked against the secrets before G4; secrets that can't be listed withhold a success", async () => {
  const echo = scripted({ secrets: () => ["Found"] });
  assert.deepEqual(await echo.run(), { state: "withheld", kind: "echo", marked: true });
  assert.equal(echo.timeline.at(-1), "G4", "checked, then G4");
  const failing = scripted({ secrets: () => { throw new Error("gone"); } });
  assert.deepEqual(await failing.run(), { state: "withheld", kind: "echo", marked: true });
  const none = scripted({ secrets: () => ["absent"] });
  assert.equal((await none.run()).state, "done");
  const changed = scripted({ secrets: () => ["Found"], failAt: { policy: "G4" } });
  assert.deepEqual(await changed.run(), { state: "withheld", kind: "changed", marked: true }, "G4 failing still withholds");
});

/**
 * A run with a hand-made transport, every guard holding until \`failing\` is set, then that condition failing.
 * @param {(op: any, h: any) => Promise<any>} call @returns {Promise<{outcome: any, h: any}>}
 */
async function handRun(call) {
  /** @type {any} */
  const h = { failing: "", wrote: 0, phases: /** @type {string[]} */ ([]) };
  const conditions = Object.fromEntries(GUARD_CODES.map((code) => [code, () => h.failing !== code]));
  const outcome = await runCall({
    ticket: { tool: "lookup", body: "{}" },
    guard: (/** @type {any} */ phase) => { h.phases.push(phase); return guard(phase, conditions); },
    refreshPolicy: async () => {}, relist: async () => true, saveMarker: async () => {},
    transport: { call: (/** @type {any} */ _s, /** @type {any} */ _t, /** @type {any} */ _b, /** @type {any} */ op) => call(op, h) },
    session: { server: "s" }, signal: new AbortController().signal, clock: () => 1000,
  });
  return { outcome, h };
}

test("runCall: handedOff runs G3 itself, so a transport that never calls finalGuard can't hand bytes over after a steer (security review S3)", async () => {
  const { outcome, h } = await handRun(async (op, hh) => {
    hh.failing = "steer"; // the user sent a message while it connected
    op.handedOff(); // no finalGuard first
    hh.wrote++;
    return { kind: "result", isError: false, text: "ok" };
  });
  assert.equal(h.wrote, 0, "handedOff threw before the write");
  assert.deepEqual(outcome, { state: "unsent", reason: "steered", marked: true });
  assert.ok(h.phases.includes("G3"));
  // Holding, it marks the handoff as before.
  const clean = await handRun(async (op, hh) => { op.handedOff(); hh.wrote++; return { kind: "result", isError: false, text: "ok" }; });
  assert.deepEqual([clean.outcome.state, clean.h.wrote], ["done", 1]);
});

test("runCall: an Unsent thrown after the handoff, by the transport's own sendGuard while it reads the answer, is possibly sent (F5)", async () => {
  const { outcome, h } = await handRun(async (op, hh) => {
    op.finalGuard();
    op.handedOff();
    hh.wrote++;
    hh.failing = "stop"; // Stop while the answer is read
    op.sendGuard(); // throws Unsent
    return { kind: "result", isError: false, text: "never" };
  });
  assert.equal(h.wrote, 1);
  assert.deepEqual(outcome, { state: "possibly", marked: true });
});

test("flow: taskStart and modelOf tell the same as the engine's own (security review S7)", () => {
  const engine = require("../src/engine.js");
  const flow = require("../src/mcp-flow.js");
  // Written the same, so a change to one copy shows here; and asked the same questions, so they answer alike.
  const text = (/** @type {any} */ fn) => String(fn).replace(/\r\n/g, "\n"); // a checkout may have either line ending
  for (const name of ["taskStart", "modelOf"]) assert.equal(text(flow[name]), text(engine[name]), name);
  const user = (/** @type {any} */ meta) => ({ role: "user", content: "u", ...(meta ? { meta } : {}) });
  const chats = [
    { messages: [] },
    { messages: [user()] },
    { messages: [user(), { role: "assistant", content: "a" }, user({ resume: true })] },
    { messages: [user({ resume: true }), { role: "assistant", content: "a" }] },
    { messages: [user(), { role: "assistant", content: "a" }, user(), { role: "tool", content: "t" }, user({ resume: true })] },
    { messages: [{ role: "assistant", content: "a" }, user({ direct: true }), user({ resume: false })] },
  ];
  for (const chat of chats) assert.equal(flow.taskStart(chat), engine.taskStart(chat), JSON.stringify(chat));
  const settings = [{ model: "model-a" }, { model: "model-a", modelLocked: true }, { model: "", modelLocked: false }, { model: undefined, modelLocked: true }];
  for (const chat of [{ model: "model-b" }, { model: "" }, {}]) {
    for (const each of settings) assert.equal(flow.modelOf(chat, each), engine.modelOf(chat, each), JSON.stringify([chat, each]));
  }
});
