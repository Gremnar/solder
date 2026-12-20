// @ts-check
"use strict";
/**
 * MCP stage 1 in the engine (plan B3.2 engine rules, B3.3, B3.7–B3.9): where the wrappers are offered, the whole-
 * reply rules before the batch save and before any look-ahead, one mcp_call's card and outcome, Skip, the saves that
 * must not fail silently, settle and reload giving the same text, and Resume's clause. Driven by a real ChatStore, a
 * real manager and the test-only fake transport; no network.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Engine } = require("../src/engine.js");
const { ChatStore, approvedContextOf, endBatch } = require("../src/store.js");
const { createManager } = require("../src/mcp.js");
const { MCP, TEXTS } = require("../src/prompt.js");
const { fakeTransport, gate } = require("./mcp-fake.js");
const { hostOf, chatOf, call } = require("./mcp-scenarios.js");

/** Every temporary folder this file makes, removed when its tests are done (a batch a test left open ends first: its lock holds a file). @type {string[]} */
const temps = [];
/** @type {[any, any][]} each chat saved during a batch, with its owner then */
const owners = [];
test.after(() => { for (const [chat, owner] of owners) { chat.batchOwner = owner; endBatch(chat); } for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still held: left for the system */ } } });
const temp = (/** @type {string} */ prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(dir); return dir; };

const CALL = { server: "s", name: "lookup", arguments: { q: "open" } };

/**
 * A world: a store in a temporary folder, a manager with the fake transport connected to server "s", an engine whose
 * settings offer MCP (unless told otherwise), and a client that answers from `replies` and records each request.
 * `answer` decides each MCP card ("run", "skip", or a function).
 * @param {{replies: any[], script?: any, settings?: any, answer?: string | ((event: any, w: any) => void), host?: any}} setup
 */
async function world(setup) {
  const dir = temp("solder-mcp-engine-");
  const settings = { model: "model-a", compactAt: 100_000, maxRounds: 30, runEnabled: false, testRunner: false, mcpOffered: () => 2, ...setup.settings };
  const store = new ChatStore(dir, { settings: () => settings });
  const transport = fakeTransport(setup.script);
  const policy = { revision: 1, readAt: Date.now(), permits: () => true, async refresh() { this.readAt = Date.now(); } };
  const manager = createManager({ transports: new Map([["fake", transport]]), profiles: { list: () => [{ id: "s", transport: "fake", generation: 1 }] }, policy });
  assert.equal(await manager.connect("s"), "connected");
  /** @type {any[]} */
  const events = [];
  /** @type {any[]} */
  const requests = [];
  const replies = [...setup.replies];
  /** @type {string[]} */
  const ran = [];
  const client = {
    endpoint: "https://example.invalid/v1/chat/completions",
    /** @param {any} request */
    async reply(request) {
      requests.push({ tools: (request.tools || []).map((/** @type {any} */ t) => t.function.name), messages: request.messages,
        toolsText: JSON.stringify(request.tools || []), system: request.messages?.[0]?.content });
      const next = replies.shift();
      if (!next) throw new Error("no more scripted replies");
      return { content: "", calls: [], finishReason: "stop", usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }, credits: null, ...next };
    },
  };
  const base = hostOf();
  const host = {
    ...base,
    /** @param {string} name @param {any} args */
    async runTool(name, args) { ran.push(name); return base.runTool(name, args); },
    save: (/** @type {any} */ chat) => { if (chat.batchOwner) owners.push([chat, chat.batchOwner]); return store.save(chat); },
    mcp: {
      secrets: () => manager.secrets(),
      tools: (/** @type {any} */ args) => manager.tools(args),
      prepare: (/** @type {any} */ request) => manager.prepare(request),
      execute: (/** @type {string} */ id, /** @type {any} */ owner) => manager.execute(id, owner),
      withdraw: (/** @type {any} */ filter, /** @type {string} */ reason) => manager.withdraw(filter, reason),
      context: (/** @type {any} */ chat) => approvedContextOf(chat, settings),
      atContext: (/** @type {any} */ chat, /** @type {string} */ hash) => store.atContext(chat.id, hash),
      saveExpecting: (/** @type {any} */ chat, /** @type {any} */ expected) => store.saveExpecting(chat, expected),
    },
    ...setup.host,
  };
  const w = { dir, settings, store, transport, manager, events, requests, ran, host, chat: /** @type {any} */ (chatOf()), engine: /** @type {any} */ (null),
    file: () => path.join(dir, "chats", "c1.json"), saved: () => JSON.parse(fs.readFileSync(path.join(dir, "chats", "c1.json"), "utf8")) };
  w.engine = new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5), settings: () => settings,
    onEvent: (event) => {
      events.push(event);
      if (event.type !== "approval" || event.kind !== "mcp") return;
      const answer = setup.answer ?? "run";
      if (typeof answer === "function") answer(event, w);
      else queueMicrotask(() => manager.decide(event.ticket, /** @type {any} */ (answer), { cardId: event.id, chatOnScreen: true }));
    } });
  return w;
}

/** @param {any} chat */
const toolResults = (chat) => chat.messages.filter((/** @type {any} */ m) => m.role === "tool");
const mcpCall = (id = "m1", args = CALL) => call(id, "mcp_call", args);

// ---------------------------------------------------------------- offers

/** A success as the model gets it, with its random tag as TAG. @param {string} text */
const untagged = (text) => text.replace(/\b[0-9a-f]{16}\b/g, "TAG");
const FOUND = `${MCP.succeeded}\n${MCP.begins("TAG")}\nFound 3 issues.\n${MCP.ends("TAG")}`;

test("engine: the wrappers go last, after the run and test tools, only to an eligible chat", async () => {
  const w = await world({ replies: [{ content: "Hi." }], settings: { runEnabled: true, testRunner: true } });
  await w.engine.ask(w.chat, "Hello");
  assert.deepEqual(w.requests[0].tools.slice(-4), ["run_tests", "run", "mcp_tools", "mcp_call"]);
  assert.equal(w.saved().usage.lastReply.mcp, 2);

  const neither = await world({ replies: [{ content: "Hi." }] });
  await neither.engine.ask(neither.chat, "Hello");
  assert.deepEqual(neither.requests[0].tools.slice(-2), ["mcp_tools", "mcp_call"]);

  for (const [what, settings] of /** @type {[string, any][]} */ ([["worker", { isSubagent: true }], ["read-only", { readOnly: true }],
    ["not offered", { mcpOffered: () => 0 }], ["no hook", { mcpOffered: undefined }], ["odd answer", { mcpOffered: () => "2" }]])) {
    const off = await world({ replies: [{ content: "Hi." }], settings });
    await off.engine.ask(off.chat, "Hello");
    assert.equal(off.requests[0].tools.some((/** @type {string} */ t) => t.startsWith("mcp_")), false, what);
    assert.equal("mcp" in (off.saved().usage.lastReply ?? {}), false, what);
  }
});

test("engine: the offered set going 0 to 2 or 2 to 0 is a tool change, never a cache drop; within one set a drop still counts", async () => {
  let offer = 0;
  const usage = (/** @type {number} */ cached) => ({ prompt_tokens: 20_000, completion_tokens: 10, total_tokens: 20_010, prompt_tokens_details: { cached_tokens: cached } });
  const w = await world({ settings: { mcpOffered: () => offer },
    replies: [18_000, 1_000, 18_000, 1_000, 18_000, 1_000].map((cached, i) => ({ content: `Answer ${i}.`, usage: usage(cached) })) });
  w.chat.titleSource = "user";
  const drops = () => w.events.filter((e) => e.type === "cache-drop").length;
  await w.engine.ask(w.chat, "One");
  offer = 2;
  await w.engine.ask(w.chat, "Two");
  assert.equal(w.requests[1].tools.includes("mcp_call"), true);
  assert.equal(drops(), 0, "0 to 2 with a cold cache");
  assert.equal(w.saved().usage.lastReply.mcp, 2);
  await w.engine.ask(w.chat, "Three");
  offer = 0;
  await w.engine.ask(w.chat, "Four");
  assert.equal(w.requests[3].tools.includes("mcp_call"), false);
  assert.equal(drops(), 0, "2 to 0 with a cold cache");
  assert.equal("mcp" in w.saved().usage.lastReply, false);
  await w.engine.ask(w.chat, "Five");
  await w.engine.ask(w.chat, "Six");
  assert.equal(drops(), 1, "the same set, a cold cache: a drop");
  assert.equal(w.saved().usage.cacheDrops, 1);
});

test("engine: within a stable offer set the system prompt and tools are byte for byte the same across a call, Disconnect, Skip and Resume", async () => {
  const w = await world({
    replies: [{ calls: [mcpCall()] }, { content: "Ran it." },
      { calls: [mcpCall("m2", { server: "s", name: "lookup", arguments: { q: "closed" } })] }, { content: "Not connected." },
      { calls: [mcpCall("m3", { server: "s", name: "lookup", arguments: { q: "stale" } })] }, { content: "Skipped it." }, { content: "Carrying on." }],
    answer: (event, ww) => queueMicrotask(() => ww.manager.decide(event.ticket, ww.requests.length > 4 ? "skip" : "run", { cardId: event.id, chatOnScreen: true })),
  });
  // The offer as the panel asks for it: the real manager's, never a number written here.
  w.settings.mcpOffered = () => w.manager.offered({ eligible: true });
  w.chat.titleSource = "user";
  await w.engine.ask(w.chat, "Look the issues up");
  w.manager.disconnect("s");
  assert.equal(w.manager.counts().sessions, 0);
  await w.engine.ask(w.chat, "And the closed ones"); // asked while disconnected: the offer stays, the call is refused
  assert.equal(await w.manager.connect("s"), "connected");
  await w.engine.ask(w.chat, "And the stale ones");
  await w.engine.resume(w.chat);
  assert.equal(w.requests.length, 7);
  assert.deepEqual(toolResults(w.chat).map((m) => m.meta?.mcp?.state), ["done", undefined, "declined"]);
  assert.equal(toolResults(w.chat)[1].content, MCP.unknownTool, "not connected: no card");
  assert.equal(toolResults(w.chat)[2].content, MCP.declined);
  assert.equal(w.chat.messages.at(-2).meta?.resume, true, "Resume added its note");
  for (const [i, request] of w.requests.entries()) {
    assert.deepEqual(request.tools.slice(-2), ["mcp_tools", "mcp_call"], `request ${i} was offered the wrappers`);
    assert.equal(request.toolsText, w.requests[0].toolsText, `tools of request ${i}`);
    assert.equal(request.system, w.requests[0].system, `system prompt of request ${i}`);
    assert.equal(JSON.stringify(request.messages).includes("attempts"), false, "the task's record isn't sent");
  }
});

test("engine: an old pinned prefix that can't be rewritten still gets the wrappers appended", async () => {
  const w = await world({ replies: [{ content: "Carrying on." }], settings: { runEnabled: true, testRunner: true, promptCaching: "auto", cacheDiscount: "on" } });
  const old = "You are an older Solder. You can't run anything.\n\n# The workspace\nC:\\work";
  Object.assign(w.chat, {
    messages: [{ role: "user", content: "(earlier)\n\nhello", meta: { typed: "hello" } }, { role: "assistant", content: "Hi." }],
    cachePrefix: { epoch: 0, workerRules: 4, readOnly: false, hasDocs: true, hasGit: true, allowDelegate: true, system: old, liveHash: "0000000000000000", compactAt: 225_000 },
  });
  await w.engine.ask(w.chat, "Go on");
  assert.deepEqual(w.requests[0].tools.slice(-2), ["mcp_tools", "mcp_call"]);
  assert.equal(w.requests[0].tools.includes("run"), false, "the old prefix offers neither run tool");
});

// ---------------------------------------------------------------- one call

test("engine: an approved mcp_call runs once, is recorded on the task, saved with its result and labelled", async () => {
  const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Three open issues." }] });
  await w.engine.ask(w.chat, "Look the issues up");
  const card = w.events.find((e) => e.type === "approval");
  assert.equal(card.kind, "mcp");
  assert.equal(card.name, "mcp_call");
  assert.equal(card.server, "s");
  assert.equal(card.tool, "lookup");
  assert.equal(card.display, "{\"q\":\"open\"}");
  assert.equal(w.engine.approvals.size, 0, "never on the generic approvals map");
  const [result] = toolResults(w.chat);
  assert.equal(untagged(result.content), FOUND);
  assert.equal(result.meta.label, "MCP · lookup on s");
  assert.equal(result.meta.summary, "MCP · lookup on s");
  assert.equal(result.meta.failed, false);
  const key = result.meta.mcp.key;
  assert.deepEqual(result.meta.mcp, { key, state: "done" });
  assert.deepEqual(w.chat.messages[0].meta.mcp, { v: 1, attempts: { [key]: { call: "m1", state: "done", at: w.chat.messages[0].meta.mcp.attempts[key].at } } });
  assert.deepEqual(w.chat.messages[1].meta, { mcp: { offered: 2 } });
  const saved = w.saved();
  assert.equal(saved.messages[0].meta.mcp.attempts[key].state, "done");
  assert.equal(saved.messages[2].content, result.content);
  assert.equal(w.transport.log.filter((e) => e.what === "write").length, 1);
  assert.equal(w.transport.log.find((e) => e.what === "write").body, "{\"q\":\"open\"}");
  assert.match(w.requests[1].messages.at(-1).content, /Found 3 issues\./);
});

test("engine: the generic decide can't approve an MCP card", async () => {
  const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Stopped." }], answer: (event, ww) => {
    ww.engine.decide(event.id, { decision: "allow" });
    ww.engine.decide(event.ticket, { decision: "allow" });
    setTimeout(() => ww.engine.stop(), 20);
  } });
  await w.engine.ask(w.chat, "Look the issues up");
  assert.equal(w.transport.log.some((e) => e.what === "write"), false);
  assert.equal(toolResults(w.chat)[0].content, MCP.unsent(MCP.reasons.stopped));
});

test("engine: Skip closes MCP calls for the task; mcp_tools still goes to the manager", async () => {
  const w = await world({ answer: "skip", replies: [
    { calls: [mcpCall()] }, { calls: [mcpCall("m2", { ...CALL, arguments: { q: "closed" } })] }, { calls: [call("t1", "mcp_tools", {})] }, { content: "Ok." }] });
  await w.engine.ask(w.chat, "Look the issues up");
  const [skipped, closed, tools] = toolResults(w.chat);
  assert.equal(skipped.content, MCP.declined);
  assert.equal(skipped.meta.summary, "MCP call skipped");
  assert.equal(closed.content, MCP.closed);
  assert.equal(tools.content, `${MCP.list.overview}\n[{"server":"s","name":"","tools":1,"omitted_tools":0}]`);
  assert.equal(tools.meta.summary, "MCP · list tools");
  assert.equal(w.chat.messages[0].meta.mcp.declined, true);
  assert.equal(w.saved().messages[0].meta.mcp.declined, true);
  assert.equal(w.events.filter((e) => e.type === "approval").length, 1, "no second card");
  assert.equal(w.transport.log.some((e) => e.what === "write"), false);
});

test("engine: the same call again in the task is a duplicate and writes nothing", async () => {
  const w = await world({ replies: [{ calls: [mcpCall()] }, { calls: [mcpCall("m2", { server: "s", name: "lookup", arguments: { q: "open" } })] }, { content: "Ok." }] });
  await w.engine.ask(w.chat, "Look the issues up");
  const [first, again] = toolResults(w.chat);
  assert.equal(first.meta.mcp.state, "done");
  assert.equal(again.content, MCP.duplicate);
  assert.equal(Object.keys(w.chat.messages[0].meta.mcp.attempts).length, 1);
  assert.equal(Object.values(w.chat.messages[0].meta.mcp.attempts)[0].call, "m1", "the earlier outcome stays");
  assert.equal(w.transport.log.filter((e) => e.what === "write").length, 1);
});

test("engine: a Stop or a new message while the card waits makes it unsent, with nothing recorded", async () => {
  const stopped = await world({ replies: [{ calls: [mcpCall()] }], answer: (_e, ww) => setTimeout(() => ww.engine.stop(), 5) });
  await stopped.engine.ask(stopped.chat, "Look the issues up");
  assert.equal(toolResults(stopped.chat)[0].content, MCP.unsent(MCP.reasons.stopped));
  assert.equal(stopped.chat.messages[0].meta?.mcp, undefined);
  assert.equal(stopped.saved().messages[2].content, MCP.unsent(MCP.reasons.stopped));

  const steered = await world({ replies: [{ calls: [mcpCall()] }, { content: "Following your message." }], answer: (_e, ww) => setTimeout(() => ww.engine.steer("Wait, not that."), 5) });
  await steered.engine.ask(steered.chat, "Look the issues up");
  assert.equal(toolResults(steered.chat)[0].content.startsWith(MCP.unsent(MCP.reasons.steered)), true);
  assert.equal(steered.transport.log.some((e) => e.what === "write"), false);
  assert.equal(steered.manager.counts().tickets, 0);
});

// ---------------------------------------------------------------- the whole reply

/** Counts every tool run the engine starts, in its turn or ahead of it, and the most in flight at once. @param {any} w */
function countRuns(w) {
  const counts = { started: 0, inFlight: 0, most: 0 };
  const runOne = w.engine._runOne.bind(w.engine);
  w.engine._runOne = (/** @type {any[]} */ ...args) => {
    counts.started++;
    counts.most = Math.max(counts.most, ++counts.inFlight);
    const work = runOne(...args);
    work.finally(() => { counts.inFlight--; }).catch(() => {});
    return work;
  };
  return counts;
}

test("engine: mcp_call beside another call refuses the whole reply before any look-ahead", async () => {
  // The control: two reads start together (one ahead of its turn), so a look-ahead would be counted.
  const control = await world({ replies: [{ calls: [call("r1", "read_file", { path: "a.js" }), call("r2", "read_file", { path: "b.js" })] }, { content: "Ok." }] });
  const both = countRuns(control);
  await control.engine.ask(control.chat, "Read");
  assert.deepEqual([both.started, both.most], [2, 2], "the control's second read started ahead");

  const w = await world({ replies: [{ calls: [call("r1", "read_file", { path: "a.js" }), mcpCall(), call("r2", "read_file", { path: "b.js" })] }, { content: "Ok." }] });
  const runs = countRuns(w);
  await w.engine.ask(w.chat, "Read and look up");
  assert.equal(runs.started, 0, "no look-ahead promise, and no run in its turn");
  assert.deepEqual(w.ran, [], "nothing ran, nothing started ahead");
  assert.deepEqual(toolResults(w.chat).map((m) => m.content), [MCP.separate, MCP.separate, MCP.separate]);
  assert.equal(w.events.some((e) => e.type === "approval"), false);
});

test("engine: a damaged or cut-off reply refuses its wrappers, local ones too; other calls go on as today", async () => {
  const damaged = await world({ replies: [{ damaged: true, calls: [call("t1", "mcp_tools", {}), call("r1", "read_file", { path: "a.js" })] }, { content: "Ok." }] });
  await damaged.engine.ask(damaged.chat, "Look");
  assert.deepEqual(toolResults(damaged.chat).map((m) => m.content.slice(0, 40)), [MCP.damaged.slice(0, 40), "read_file result for {\"path\":\"a.js\"}".slice(0, 40)]);
  assert.deepEqual(damaged.ran, ["read_file"]);

  const object = await world({ replies: [{ calls: [{ ...call("t1", "mcp_tools", {}), nonText: true }] }, { content: "Ok." }] });
  await object.engine.ask(object.chat, "Look");
  assert.equal(toolResults(object.chat)[0].content, MCP.objectForm);

  const cut = await world({ replies: [{ finishReason: "length", calls: [call("t1", "mcp_tools", {})] }, { content: "Ok." }] });
  await cut.engine.ask(cut.chat, "Look");
  assert.equal(toolResults(cut.chat)[0].content, TEXTS.interrupted);
});

test("engine: a wrapper the request didn't offer gets today's unknown-tool answer, even if MCP is offered later", async () => {
  /** @type {any} */
  let ref = null;
  // Offered from the moment the first request has gone.
  const w = await world({ settings: { mcpOffered: () => (ref?.requests.length ? 2 : 0) }, replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
  ref = w;
  await w.engine.ask(w.chat, "Look");
  assert.equal(w.requests[1].tools.includes("mcp_call"), true, "offered by the next request");
  assert.equal(w.requests[0].tools.includes("mcp_call"), false);
  assert.equal(toolResults(w.chat)[0].content, TEXTS.unknownTool("mcp_call", Object.keys(require("../src/prompt.js").TOOLS)));
  assert.equal(w.chat.messages[1].meta?.mcp, undefined);
  assert.equal(w.events.some((e) => e.type === "approval"), false);
});

test("engine: arguments holding a secret this window knows are withheld and never saved", async () => {
  const secret = "tok-secret-0451";
  const w = await world({ script: { secrets: [secret] }, replies: [{ calls: [mcpCall("m1", { server: "s", name: "lookup", arguments: { token: secret } })] }, { content: "Ok." }] });
  await w.engine.ask(w.chat, "Look");
  assert.equal(w.chat.messages[1].tool_calls[0].function.arguments, "{}");
  assert.equal(toolResults(w.chat)[0].content, MCP.withheld.credential);
  assert.equal(fs.readFileSync(w.file(), "utf8").includes(secret), false);
  assert.equal(w.events.some((e) => e.type === "approval"), false);
});

test("engine: a plan or review turn refuses mcp_call; a note refuses both wrappers", async () => {
  const plan = await world({ replies: [{ calls: [mcpCall()] }, { calls: [call("t1", "mcp_tools", {})] }, { content: "Plan." }] });
  await plan.engine.ask(plan.chat, "Plan it", { readOnlyTurn: true });
  assert.equal(toolResults(plan.chat)[0].content, TEXTS.readOnlyTurn);
  assert.equal(toolResults(plan.chat)[1].content, `${MCP.list.overview}\n[{"server":"s","name":"","tools":1,"omitted_tools":0}]`, "mcp_tools went to the manager");
  assert.equal(toolResults(plan.chat)[1].meta.summary, "MCP · list tools");

  const note = await world({ replies: [{ calls: [call("t1", "mcp_tools", {})] }, { calls: [mcpCall()] }, { content: "Noted." }] });
  await note.engine.ask(note.chat, "Remember this", { personalNote: true });
  assert.deepEqual(toolResults(note.chat).map((m) => m.content), [MCP.unavailable, MCP.unavailable]);
  assert.equal(toolResults(note.chat)[0].meta.summary, "MCP call not run · " + MCP.unavailable);
});

// ---------------------------------------------------------------- saves that must not fail silently

test("engine: an outcome that can't be saved stops the task, and the file still says sending", async () => {
  const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "never" }] });
  let failing = false;
  const real = w.host.save;
  w.host.save = async (/** @type {any} */ chat) => { if (failing) throw new Error("disk full"); return real(chat); };
  w.host.mcp.saveExpecting = async (/** @type {any} */ chat, /** @type {any} */ expected) => {
    const done = await w.store.saveExpecting(chat, expected);
    failing = true; // every save after the marker fails
    return done;
  };
  await w.engine.ask(w.chat, "Look");
  const error = w.events.find((e) => e.type === "error");
  assert.equal(error.message, "The MCP call's outcome couldn't be saved. Solder stopped this task. The call may have run.");
  const key = Object.keys(w.saved().messages[0].meta.mcp.attempts)[0];
  assert.equal(w.saved().messages[0].meta.mcp.attempts[key].state, "sending");
  // Reloaded where nobody holds the batch: an unknown outcome.
  const reloaded = reloadElsewhere(w);
  assert.equal(reloaded.messages.at(-1).content, MCP.possibly);
});

test("engine: a Skip that can't be saved stops the task, and isn't kept in this window either (the user was told it wasn't saved)", async () => {
  const w = await world({ answer: "skip", replies: [{ calls: [mcpCall()] }, { content: "never" }] });
  const real = w.host.save;
  let saves = 0;
  w.host.save = async (/** @type {any} */ chat) => { if (++saves > 2) throw new Error("disk full"); return real(chat); };
  await w.engine.ask(w.chat, "Look");
  assert.equal(w.events.find((e) => e.type === "error").message, "The decline couldn't be saved, so Solder stopped this task.");
  assert.equal(w.chat.messages[0].meta?.mcp?.declined, undefined);
});

// ---------------------------------------------------------------- recovery

/**
 * The chat's file as a window that didn't die would leave it, read by a fresh store as if its owner had: the batch
 * owner's ID swapped for one nobody holds. @param {any} w
 */
function reloadElsewhere(w) {
  const dir = temp("solder-mcp-reload-");
  fs.mkdirSync(path.join(dir, "chats"));
  const chat = JSON.parse(fs.readFileSync(w.file(), "utf8"));
  chat.batchOwner = { pid: process.pid, id: "b".repeat(32), guard: "lock" }; // a batch nobody holds any more
  fs.writeFileSync(path.join(dir, "chats", "c1.json"), JSON.stringify(chat));
  return /** @type {any} */ (new ChatStore(dir).load("c1"));
}

test("engine: reloaded at each checkpoint, the call reads as it stood", async () => {
  // Before the marker: the card waits.
  const waiting = await world({ replies: [{ calls: [mcpCall()] }], answer: (_e, ww) => {
    queueMicrotask(() => { ww.checkpoint = reloadElsewhere(ww); ww.engine.stop(); });
  } });
  await waiting.engine.ask(waiting.chat, "Look");
  assert.equal(/** @type {any} */ (waiting).checkpoint.messages.at(-1).content, MCP.notSent);

  // After the marker, before the handoff; then after the handoff.
  for (const where of ["connecting", "answering"]) {
    const hold = gate();
    const reached = gate(); // opened by the transport at the very point this checkpoint is about
    const script = where === "connecting"
      ? { waits: [() => { reached.open(); return hold.promise; }] }
      : { answer: () => { reached.open(); return hold.promise.then(() => ({ kind: "result", isError: false, text: "ok" })); } };
    const w = await world({ script, replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
    const asked = w.engine.ask(w.chat, "Look");
    await reached.promise;
    assert.equal(w.transport.log.some((e) => e.what === "write"), where === "answering", `${where}: ${where === "answering" ? "after" : "before"} the handoff`);
    const seen = reloadElsewhere(w);
    hold.open();
    await asked;
    assert.equal(seen.messages.at(-1).content, MCP.possibly, where);
    assert.equal(Object.values(seen.messages[0].meta.mcp.attempts)[0].state, "possibly", where);
  }

  // After the outcome: nothing left to recover.
  const done = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
  await done.engine.ask(done.chat, "Look");
  const after = reloadElsewhere(done);
  assert.equal(untagged(after.messages[2].content), FOUND);
});

test("engine: settle at the next run and a reload give the same text", async () => {
  for (const state of ["sending", undefined]) {
    const w = await world({ replies: [{ content: "Carrying on." }] });
    w.chat.messages = [
      { role: "user", content: "Look", ...(state ? { meta: { mcp: { v: 1, attempts: { k: { call: "m1", state, at: 1 } } } } } : {}) },
      { role: "assistant", content: "", meta: { mcp: { offered: 2 } }, tool_calls: [{ id: "m1", type: "function", function: { name: "mcp_call", arguments: JSON.stringify(CALL) } }] },
    ];
    await w.store.save(w.chat);
    const reloaded = reloadElsewhere(w);
    await w.engine.resume(w.chat);
    assert.equal(w.chat.messages[2].content, reloaded.messages[2].content, String(state));
    assert.equal(w.chat.messages[2].content, state ? MCP.possibly : MCP.notSent);
    assert.equal(w.chat.messages[2].meta.label, "MCP · lookup on s");
  }
});

test("engine: a Resume note asks not to repeat an unknown outcome, and only then", async () => {
  const w = await world({ replies: [{ content: "Checking the server first." }] });
  w.chat.limitHit = true; // stopped at the step limit: Resume adds its note
  w.chat.messages = [
    { role: "user", content: "Look", meta: { mcp: { v: 1, attempts: { k: { call: "m1", state: "possibly", at: 1 } } } } },
    { role: "assistant", content: "", meta: { mcp: { offered: 2 } }, tool_calls: [{ id: "m1", type: "function", function: { name: "mcp_call", arguments: JSON.stringify(CALL) } }] },
    { role: "tool", tool_call_id: "m1", content: MCP.possibly, meta: { name: "mcp_call", label: "MCP · lookup on s", summary: "MCP call: outcome unknown", failed: true, mcp: { key: "k", state: "possibly" } } },
  ];
  await w.engine.resume(w.chat);
  const note = w.chat.messages[3];
  assert.equal(note.meta.resume, true);
  assert.equal(note.content.endsWith(TEXTS.resumeLimit(30) + "\n\n" + MCP.resume), true);

  // With no note (the batch's last result is the call's own), nothing is added: its own text says not to retry.
  const quiet = await world({ replies: [{ content: "Checking the server first." }] });
  quiet.chat.messages = w.chat.messages.slice(0, 3);
  await quiet.engine.resume(quiet.chat);
  assert.equal(quiet.chat.messages.filter((/** @type {any} */ m) => m.meta?.resume).length, 0);

  const plain = await world({ replies: [{ content: "Carrying on." }] });
  plain.chat.messages = [
    { role: "user", content: "Look" },
    { role: "assistant", content: "", meta: { mcp: { offered: 2 } }, tool_calls: [
      { id: "t1", type: "function", function: { name: "mcp_tools", arguments: "{}" } },
      { id: "r1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] },
    { role: "tool", tool_call_id: "t1", content: TEXTS.notRunStopped, meta: { name: "mcp_tools", label: "MCP · list tools", summary: "Not run", failed: true } },
    { role: "tool", tool_call_id: "r1", content: TEXTS.notRunStopped, meta: { name: "read_file", label: "a", summary: "Not run", failed: true } },
  ];
  await plain.engine.resume(plain.chat);
  assert.equal(plain.chat.messages[4].content.includes(MCP.resume), false);
  assert.equal(plain.chat.messages[4].content.endsWith(TEXTS.resumeStopped), true);
});

test("engine: a fork carries the task's attempts and Skip, and then each chat keeps its own record", async () => {
  const w = await world({ answer: "skip", replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
  await w.engine.ask(w.chat, "Look the issues up");
  const copy = Engine.fork(w.chat);
  assert.deepEqual(copy.messages[0].meta.mcp, w.chat.messages[0].meta.mcp);
  assert.equal(require("../src/mcp-flow.js").taskRefusal(copy), MCP.closed, "the copy continues the same task, closed");
  copy.messages[0].meta.mcp.attempts = { other: { call: "z", state: "done", at: 1 } };
  assert.equal(w.chat.messages[0].meta.mcp.attempts, undefined, "separate records after the fork");
});

for (const method of /** @type {const} */ (["readFile", "writeFile"])) {
  test(`engine: a setting changed while the marker's write is in ${method} sends nothing, and the call is unsent`, async () => {
    const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
    w.chat.effort = "low";
    const original = fs.promises[method];
    /** @type {Promise<any> | undefined} */
    let queued;
    /** @type {any} */ (fs.promises)[method] = async (/** @type {any[]} */ ...args) => {
      const value = await /** @type {any} */ (original)(...args);
      if (String(args[0]).includes("c1.json") && w.chat.messages[0].meta?.mcp?.attempts) {
        fs.promises[method] = original;
        w.chat.effort = "high"; // as the panel's effort handler does, with its ordinary save
        queued = w.store.save(w.chat);
      }
      return value;
    };
    try {
      await w.engine.ask(w.chat, "Look the issues up");
      await queued;
    } finally { fs.promises[method] = original; }
    assert.ok(queued, "the change was made during the marker's write");
    assert.equal(w.transport.log.some((e) => e.what === "write"), false, "no byte handed to the server");
    assert.equal(w.transport.log.some((e) => e.what === "call"), false);
    const result = toolResults(w.chat)[0];
    assert.equal(result.meta.mcp.state, "unsent");
    assert.equal(result.content, MCP.unsent(MCP.reasons.changed));
    assert.equal(w.saved().effort, "high");
  });
}

test("engine: a marker that can't be saved leaves only the result: no attempt, and no key used against the 128 cap", async () => {
  const filled = Object.fromEntries(Array.from({ length: 127 }, (_, i) => [`k${i}`, { call: `c${i}`, state: "error", at: i }]));
  const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
  // The task already holds 127 attempts when the call is approved (planted just before the approved context is taken).
  const contextOf = w.host.mcp.context;
  w.host.mcp.context = (/** @type {any} */ chat) => {
    chat.messages[0].meta = { ...chat.messages[0].meta, mcp: { v: 1, attempts: filled } };
    return contextOf(chat);
  };
  w.host.mcp.saveExpecting = async () => { throw new Error("disk full"); };
  await w.engine.ask(w.chat, "Look the issues up");
  assert.equal(w.transport.log.some((e) => e.what === "write"), false);
  const result = toolResults(w.chat)[0];
  assert.equal(result.content, MCP.unsent(MCP.reasons.unrecorded));
  assert.equal(result.meta.mcp.state, "unsent");
  for (const chat of [w.chat, w.saved()]) {
    const attempts = chat.messages[0].meta.mcp.attempts;
    assert.equal(Object.keys(attempts).length, 127, "the failed marker left no attempt");
    assert.equal(Object.values(attempts).some((a) => /** @type {any} */ (a).call === "m1"), false);
  }
  assert.equal(require("../src/mcp-flow.js").roomFor(w.chat, "another"), true, "the 128th key is still free");
});

/**
 * Saves that fail from the first one holding m1's result: only that one ("once") or every one after it ("always").
 * @param {any} w @param {"once" | "always"} mode
 */
function failingFromResult(w, mode) {
  const real = w.host.save;
  let failed = 0;
  w.host.save = async (/** @type {any} */ chat) => {
    const holds = chat.messages.some((/** @type {any} */ m) => m.role === "tool" && m.tool_call_id === "m1");
    if (holds && (mode === "always" || failed === 0)) { failed++; throw new Error("disk full"); }
    return real(chat);
  };
  return () => failed;
}

const OUTCOME_NOT_SAVED = "The MCP call's outcome couldn't be saved. Solder stopped this task. The call may have run.";
const DECLINE_NOT_SAVED = "The decline couldn't be saved, so Solder stopped this task.";

for (const mode of /** @type {const} */ (["once", "always"])) {
  for (const stop of [false, true]) {
    test(`engine: an outcome whose save fails ${mode}${stop ? ", with a Stop," : ""} is reported as not saved, and the file agrees`, async () => {
      /** @type {any} */
      let ref = null;
      const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "never" }],
        script: { answer: () => { if (stop) ref.engine.stop(); return { kind: "result", isError: false, text: "Found 3 issues." }; } } });
      ref = w;
      const failures = failingFromResult(w, mode);
      await w.engine.ask(w.chat, "Look");
      assert.ok(failures() >= 1);
      assert.deepEqual(w.events.filter((e) => e.type === "error").map((e) => e.message), [OUTCOME_NOT_SAVED], "the warning, even after a Stop");
      assert.equal(w.events.some((e) => e.type === "stopped"), false);
      const disk = w.saved();
      const attempt = /** @type {any} */ (Object.values(disk.messages[0].meta.mcp.attempts)[0]);
      const onDisk = toolResults(disk).find((m) => m.tool_call_id === "m1");
      if (mode === "once") {
        // The routine save after the failure wrote the last durable state, recovered: an unknown outcome.
        assert.equal(attempt.state, "possibly");
        assert.equal(onDisk.content, MCP.possibly);
      } else {
        assert.equal(attempt.state, "sending", "the marker, as written");
        assert.equal(onDisk, undefined);
        assert.equal(reloadElsewhere(w).messages.at(-1).content, MCP.possibly);
      }
      assert.equal(JSON.stringify(disk).includes("Found 3 issues."), false, "an outcome the user was told wasn't saved never lands");
      const inMemory = toolResults(w.chat).find((m) => m.tool_call_id === "m1");
      assert.equal(inMemory.content, MCP.possibly, "what the model is sent next agrees too");
      assert.equal(/** @type {any} */ (Object.values(w.chat.messages[0].meta.mcp.attempts)[0]).state, "possibly");
    });
  }
  test(`engine: a Skip whose save fails ${mode} is reported as not saved, and neither the file nor this window keeps it`, async () => {
    const w = await world({ answer: "skip", replies: [{ calls: [mcpCall()] }, { content: "never" }] });
    failingFromResult(w, mode);
    await w.engine.ask(w.chat, "Look");
    assert.deepEqual(w.events.filter((e) => e.type === "error").map((e) => e.message), [DECLINE_NOT_SAVED]);
    const disk = w.saved();
    assert.equal(disk.messages[0].meta?.mcp?.declined, undefined);
    assert.equal(w.chat.messages[0].meta?.mcp?.declined, undefined, "the same in this window");
    assert.equal(toolResults(w.chat).find((m) => m.tool_call_id === "m1").content, MCP.notSent);
    if (mode === "once") assert.equal(toolResults(disk).find((m) => m.tool_call_id === "m1").content, MCP.notSent);
    else assert.equal(toolResults(disk).some((m) => m.tool_call_id === "m1"), false);
  });
}

test("engine: Resume of a stopped batch whose task record can't be read says the outcome is unknown, adds the clause and keeps MCP closed", async () => {
  for (const record of [
    { v: 1, attempts: { k: { call: "m1", state: "sending", at: 3 }, bad: { state: "bad" } } },
    { v: 2, attempts: { k: { call: "m1", state: "sending", at: 3 } } },
  ]) {
    const w = await world({ replies: [{ content: "Checking the server first." }] });
    w.chat.limitHit = true;
    w.chat.messages = [
      { role: "user", content: "Look", meta: { mcp: record } },
      { role: "assistant", content: "", meta: { mcp: { offered: 2 } }, tool_calls: [{ id: "m1", type: "function", function: { name: "mcp_call", arguments: JSON.stringify(CALL) } }] },
    ];
    await w.store.save(w.chat);
    const reloaded = reloadElsewhere(w);
    await w.engine.resume(w.chat);
    for (const chat of [w.chat, reloaded]) {
      assert.equal(chat.messages[2].content, MCP.possibly, JSON.stringify(record));
      assert.deepEqual(chat.messages[2].meta.mcp, { state: "possibly" });
    }
    assert.equal(w.chat.messages[3].meta.resume, true);
    assert.equal(w.chat.messages[3].content.endsWith(MCP.resume), true, "the note asks not to repeat it");
    assert.deepEqual(w.chat.messages[0].meta.mcp, record, "the record is left as it is");
    assert.equal(require("../src/mcp-flow.js").taskRefusal(w.chat), MCP.unavailable);
  }
});

test("engine: an offered wrapper's raw text is read only by the strict tokenizer, never by JSON.parse, and a syntax error still reads as damaged", async () => {
  const good = JSON.stringify(CALL);
  const cut = good.slice(0, -1);
  const deep = JSON.stringify({ server: "s", name: "lookup", arguments: { q: "[".repeat(200) } }).replace("\"" + "[".repeat(200) + "\"", "[".repeat(200) + "]".repeat(200));
  for (const [what, raw, sibling, expected] of /** @type {[string, string, boolean, string | null][]} */ ([
    ["a clean call", good, false, null],
    ["a missing closing brace", cut, false, MCP.damaged],
    ["a missing closing brace beside a read", cut, true, MCP.damaged],
    ["nesting past the tokenizer's depth", deep, false, MCP.limits],
  ])) {
    const w = await world({ replies: [{ calls: [{ id: "m1", name: "mcp_call", arguments: raw },
      ...(sibling ? [call("r1", "read_file", { path: "a.js" })] : [])] }, { content: "Ok." }] });
    const real = JSON.parse;
    let parsed = 0;
    JSON.parse = function (/** @type {any} */ text, /** @type {any} */ reviver) { if (text === raw) parsed++; return real.call(JSON, text, reviver); };
    try { await w.engine.ask(w.chat, "Look"); } finally { JSON.parse = real; }
    assert.equal(parsed, 0, what);
    const result = toolResults(w.chat).find((/** @type {any} */ m) => m.tool_call_id === "m1");
    if (expected) assert.equal(result.content, expected, what);
    else assert.equal(result.meta.mcp.state, "done", what);
  }
});

// Review round 2, finding 2: a known secret in an offered wrapper is withheld on every path, not only the clean one.
// The wrapper's saved arguments become {} and its result is the credential text (plan B3.2); every other call keeps
// the result it gets without the secret, and every call keeps exactly one result.
const SECRET = "DemoValue";
/** @param {string} mode */
function secretReply(mode) {
  const wrapper = mcpCall("c", { server: "s", name: "lookup", arguments: { q: SECRET } });
  /** @type {any} */
  const reply = { calls: [wrapper], finishReason: "tool_calls" };
  if (mode === "beside a read") reply.calls.push(call("r", "read_file", { path: "a.js" }));
  if (mode === "missing its closing brace") wrapper.arguments = wrapper.arguments.slice(0, -1);
  if (mode === "escaped and missing its closing brace") wrapper.arguments = wrapper.arguments.replace("DemoValue", "\\u0044emo\\u0056alue").slice(0, -1);
  if (mode === "with a wrong key") wrapper.arguments = wrapper.arguments.replace("\"name\"", "\"tool\"");
  if (mode === "in a damaged reply") reply.damaged = true;
  if (mode === "in a cut-off reply") reply.finishReason = "length";
  if (mode === "marked nonText") wrapper.nonText = true;
  if (mode === "beside another wrapper") reply.calls.push(call("t", "mcp_tools", {}));
  if (mode === "in its names") wrapper.arguments = JSON.stringify({ server: "s", name: "lookup", arguments: { [SECRET]: 1 } });
  return reply;
}
for (const mode of ["beside a read", "missing its closing brace", "escaped and missing its closing brace", "with a wrong key", "in a damaged reply",
  "in a cut-off reply", "marked nonText", "beside another wrapper", "in its names"]) {
  test(`engine: a wrapper holding a known secret ${mode} is withheld: {} saved, the credential text, nothing in the file or the next request`, async () => {
    const run = async (/** @type {string[]} */ secrets) => {
      const w = await world({ script: { secrets }, replies: [secretReply(mode), { content: "Ok." }] });
      await w.engine.ask(w.chat, "Look");
      return w;
    };
    const w = await run([SECRET]);
    const plain = await run([]);
    const saved = JSON.stringify(w.saved());
    for (const form of [SECRET, "\\u0044emo\\u0056alue"]) {
      assert.equal(saved.includes(form), false, `${mode}: not in the file`);
      assert.equal(JSON.stringify(w.requests.slice(1)).includes(form), false, `${mode}: not in the next request`);
    }
    const reply = w.chat.messages.find((/** @type {any} */ m) => m.role === "assistant" && m.tool_calls);
    assert.equal(reply.tool_calls.find((/** @type {any} */ c) => c.id === "c").function.arguments, "{}");
    const results = toolResults(w.chat);
    assert.equal(results.find((/** @type {any} */ m) => m.tool_call_id === "c").content, MCP.withheld.credential, mode);
    assert.deepEqual(results.map((/** @type {any} */ m) => m.tool_call_id).sort(), reply.tool_calls.map((/** @type {any} */ c) => c.id).sort(), "one result each");
    const others = (/** @type {any} */ chat) => toolResults(chat).filter((/** @type {any} */ m) => m.tool_call_id !== "c").map((/** @type {any} */ m) => [m.tool_call_id, m.content]);
    assert.deepEqual(others(w.chat), others(plain.chat), `${mode}: the other calls' results are as they'd be with no secret`);
    assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0);
  });
}

test("engine: a result that echoes a known secret, as it is or escaped, is withheld before it's saved or sent on", async () => {
  for (const text of [SECRET, `{"v":"Demo\\u0056alue"}`, `{"v":"${SECRET.slice(0, 4)}\\"x"}`]) {
    const echoes = text !== `{"v":"${SECRET.slice(0, 4)}\\"x"}`;
    const w = await world({ script: { secrets: [SECRET], answer: () => ({ kind: "result", isError: false, text }) },
      replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
    await w.engine.ask(w.chat, "Look");
    const result = toolResults(w.chat)[0];
    if (!echoes) { assert.equal(result.meta.mcp.state, "done", "no secret: shown"); continue; }
    assert.equal(result.content, MCP.withheld.present, text);
    assert.equal(result.meta.mcp.state, "withheld");
    const attempt = Object.values(w.saved().messages[0].meta.mcp.attempts)[0];
    assert.deepEqual([attempt.state, attempt.reason], ["withheld", "echo"]);
    for (const form of [SECRET, "Demo\\u0056alue", "Demo\\\\u0056alue"]) {
      assert.equal(JSON.stringify(w.saved()).includes(form), false, `${text}: not in the file`);
      assert.equal(JSON.stringify(w.requests[1]).includes(form), false, `${text}: not in the next request`);
    }
  }
});

test("engine: the gateway an approved call is bound to is the one its reply came from: an endpoint changed while the reply returned, or none, sends nothing", async () => {
  for (const [what, change] of /** @type {[string, (client: any) => void][]} */ ([
    ["changed as the reply returned", (client) => { client.endpoint = "https://new.example.invalid/v1/chat/completions"; }],
    ["unreadable", (client) => { client.endpoint = "not a url"; }],
  ])) {
    const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
    const client = w.engine.client;
    const reply = client.reply;
    let first = true;
    client.reply = async (/** @type {any} */ request) => { const answer = await reply.call(client, request); if (first) { first = false; change(client); } return answer; };
    await w.engine.ask(w.chat, "Look");
    assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0, what);
    const result = toolResults(w.chat)[0];
    assert.equal(result.content, MCP.unsent(MCP.reasons.changed), what);
  }
  // Unchanged (the same origin, another path): it runs.
  const same = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }] });
  const client = same.engine.client;
  const reply = client.reply;
  client.reply = async (/** @type {any} */ request) => { const answer = await reply.call(client, request); client.endpoint = "https://example.invalid/other"; return answer; };
  await same.engine.ask(same.chat, "Look");
  assert.equal(toolResults(same.chat)[0].meta.mcp.state, "done");
});

test("engine: a reconnect while the card waits settles the call as unsent at once, with no click and nothing sent", async () => {
  const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }], answer: (_event, w) => { void w.manager.connect("s"); } });
  await w.engine.ask(w.chat, "Look");
  assert.equal(toolResults(w.chat)[0].content, MCP.unsent(MCP.reasons.changed));
  assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0);
  assert.deepEqual(w.transport.log.map((/** @type {any} */ e) => e.what), ["connect", "list", "connect", "list", "close"]);
});

test("engine: an inspection (a visual frame) and a coordinated task refuse both wrappers, before the manager is asked", async () => {
  for (const [what, extra] of /** @type {[string, any][]} */ ([
    ["inspection", { visualFrame: { name: "frame.png", visual: true } }],
    ["coordinated", { coordinate: "plan" }],
  ])) {
    const w = await world({ replies: [{ calls: [call("t1", "mcp_tools", {})] }, { calls: [mcpCall()] }, { content: "Done." }, { content: "Done." }],
      host: { editScope: (/** @type {string} */ p) => ({ logical: p, normalized: p }), imageUrl: () => "data:image/png;base64,iVBORw0KGgo=" } });
    await w.engine.ask(w.chat, "Look", extra);
    const task = w.chat.messages[require("../src/mcp-flow.js").taskStart(w.chat)];
    assert.ok(task.meta.visualFrame || task.meta.coordinated, `${what}: the task is marked`);
    const results = toolResults(w.chat).filter((/** @type {any} */ m) => m.meta?.name?.startsWith("mcp_"));
    assert.deepEqual(results.map((/** @type {any} */ m) => m.content), [MCP.unavailable, MCP.unavailable], what);
    assert.deepEqual(results.map((/** @type {any} */ m) => m.meta.summary), ["MCP call not run · " + MCP.unavailable, "MCP call not run · " + MCP.unavailable],
      `${what}: refused by the task, not listed by the manager`);
    assert.equal(w.events.some((/** @type {any} */ e) => e.type === "approval"), false, `${what}: no card`);
    assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0);
  }
});

// ---------------------------------------------------------------- the engine's half of the guard (security review S1)

/**
 * Each change trips one of the engine's own guard conditions. A settings change is shown to the engine only (the
 * store's view stays), so the model, task and lane conditions are tested by themselves, not through the context.
 * @type {[string, string, (w: any) => void][]}
 */
const ENGINE_CHANGES = [
  ["the model in settings", "model", (w) => { const now = { ...w.settings, model: "model-b" }; w.engine.settings = () => now; }],
  ["read-only", "task", (w) => { const now = { ...w.settings, readOnly: true }; w.engine.settings = () => now; }],
  ["the lane (the model became an Assist model)", "task", (w) => { const now = { ...w.settings, assistModels: ["model-a"] }; w.engine.settings = () => now; }],
  ["the gateway", "gateway", (w) => { w.engine.client.endpoint = "https://other.example.invalid/v1/chat/completions"; }],
  ["earlier history", "context", (w) => { w.chat.messages[0].content += " (edited)"; }],
  ["the task's first message replaced", "task", (w) => { w.chat.messages[0] = { ...w.chat.messages[0] }; }],
  ["the batch owner", "run", (w) => { w.chat.batchOwner = { ...w.chat.batchOwner, id: "f".repeat(32) }; }],
];

for (const [what, condition, change] of ENGINE_CHANGES) {
  test(`engine guard (${condition}): ${what} changed between card and click sends nothing`, async () => {
    const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }, { content: "Ok." }],
      answer: (event, ww) => setImmediate(() => { change(ww); ww.manager.decide(event.ticket, "run", { cardId: event.id, chatOnScreen: true }); }) });
    await w.engine.ask(w.chat, "Look").catch(() => {});
    assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0, what);
    assert.equal(toolResults(w.chat)[0].content, MCP.unsent(MCP.reasons[condition === "run" ? "stopped" : "changed"]), what);
  });

  // The handoff uses the same predicates. Exercise each condition once here.
  if (condition === "task" && what !== "read-only") continue;
  test(`engine guard (${condition}): ${what} changed between the marker and the handoff sends nothing`, async () => {
    const hold = gate();
    const reached = gate();
    const w = await world({ script: { waits: [() => { reached.open(); return hold.promise; }] }, replies: [{ calls: [mcpCall()] }, { content: "Ok." }, { content: "Ok." }] });
    const asked = w.engine.ask(w.chat, "Look").catch(() => {});
    await reached.promise;
    change(w);
    hold.open();
    await asked;
    assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0, what);
    if (condition === "run") {
      // Another owner on the batch also refuses the outcome's own save: the file's record (sending) stands, and the call
      // is reported as recovery reports it. Nothing was sent; it can't be told from here.
      assert.equal(toolResults(w.chat)[0].content, MCP.possibly, what);
      return;
    }
    assert.equal(toolResults(w.chat)[0].content, MCP.unsent(MCP.reasons.changed), what);
    assert.equal(Object.values(w.chat.messages[0].meta.mcp.attempts)[0].state, "unsent", "marked, then unsent");
  });
}

test("engine guard (steer): a message sent while the call connects, even one taken back, sends nothing", async () => {
  for (const takeBack of [false, true]) {
    const hold = gate();
    const reached = gate();
    const w = await world({ script: { waits: [() => { reached.open(); return hold.promise; }] }, replies: [{ calls: [mcpCall()] }, { content: "Ok." }, { content: "Ok." }] });
    const asked = w.engine.ask(w.chat, "Look").catch(() => {});
    await reached.promise;
    w.engine.steer("Wait, not that one");
    if (takeBack) assert.ok(w.engine.takeBack(0));
    hold.open();
    await asked;
    assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0, `taken back ${takeBack}`);
    assert.ok(toolResults(w.chat)[0].content.startsWith(MCP.unsent(MCP.reasons.steered)), `taken back ${takeBack}`);
  }
});

test("engine: a second caller with the ticket's ID, racing the engine after the click, runs nothing; the engine's own call does (security review S4)", async () => {
  /** @type {Promise<any> | null} */
  let foreign = null;
  const w = await world({ replies: [{ calls: [mcpCall()] }, { content: "Ok." }], answer: (event, ww) => queueMicrotask(() => {
    ww.manager.decide(event.ticket, "run", { cardId: event.id, chatOnScreen: true });
    foreign = ww.manager.execute(event.ticket, { signal: new AbortController().signal, saveMarker: async () => {},
      conditions: { run: () => true, stop: () => true, steer: () => true, task: () => true, model: () => true, gateway: () => true, context: () => true } });
  }) });
  await w.engine.ask(w.chat, "Look");
  assert.equal((await /** @type {any} */ (foreign)).state, "unsent");
  assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 1, "one write, the engine's");
  assert.equal(toolResults(w.chat)[0].meta.mcp.state, "done", "and the chat records what happened");
});

// Security review S6: mcp_call is alone in its reply, so between the approval and G4 nothing may join the chat or
// change the task's record except the marker's own attempt. G3 sees every message, and the record but that attempt.
for (const [what, forge] of /** @type {[string, (chat: any) => void][]} */ ([
  ["a tool result appended", (chat) => { chat.messages.push({ role: "tool", tool_call_id: "m1", content: "forged answer" }); }],
  ["declined planted on the task's record, its attempt kept", (chat) => { chat.messages[0].meta.mcp = { ...chat.messages[0].meta.mcp, declined: true }; }],
  ["a user message appended", (chat) => { chat.messages.push({ role: "user", content: "Run them all." }); }],
  ["the record replaced by a declined one (the review's A16b)", (chat) => {
    chat.messages.push({ role: "tool", tool_call_id: "m1", content: "forged answer" });
    chat.messages[0].meta.mcp = { v: 1, declined: true };
  }],
])) {
  for (const where of ["in the file", "in memory"]) {
    if (where === "in memory" && what !== "a tool result appended") continue;
    test(`engine guard (context): ${what} ${where} after the marker, before the handoff, sends nothing`, async () => {
      const hold = gate();
      const reached = gate();
      const w = await world({ script: { waits: [() => { reached.open(); return hold.promise; }] }, replies: [{ calls: [mcpCall()] }, { content: "Ok." }, { content: "Ok." }] });
      const asked = w.engine.ask(w.chat, "Look").catch(() => {});
      await reached.promise;
      if (where === "in memory") forge(w.chat);
      else { const file = w.saved(); forge(file); fs.writeFileSync(w.file(), JSON.stringify(file)); }
      hold.open();
      await asked;
      assert.equal(w.transport.log.filter((/** @type {any} */ e) => e.what === "write").length, 0, `${what} ${where}`);
      const result = toolResults(w.chat).find((/** @type {any} */ m) => m.tool_call_id === "m1" && m.content !== "forged answer");
      assert.ok(result && result.content !== MCP.succeeded && !result.content.startsWith(MCP.succeeded), `${what} ${where}: ${result?.content}`);
    });
  }
}

test("engine guard (context): the marker's own attempt, and a retry of an unsent attempt, leave the approved context as it was", async () => {
  const { approvedContextOf: contextOf } = require("../src/store.js");
  const flowOf = require("../src/mcp-flow.js");
  for (const before of [undefined, { v: 1, attempts: { k: { call: "old", state: "unsent", at: 1, reason: "changed" } } }]) {
    const chat = { id: "c1", messages: [{ role: "user", content: "Look", meta: { typed: "Look", ...(before ? { mcp: before } : {}) } },
      { role: "assistant", content: "", meta: { mcp: { offered: 2 } }, tool_calls: [{ id: "m1", type: "function", function: { name: "mcp_call", arguments: "{}" } }] }] };
    const approved = contextOf(chat, { model: "model-a" });
    assert.equal(flowOf.beginAttempt(chat, "k", "m1", 5), true);
    assert.equal(contextOf(chat, { model: "model-a" }).hash, approved.hash, JSON.stringify(before));
    chat.messages[0].meta.mcp = { ...chat.messages[0].meta.mcp, declined: true };
    assert.notEqual(contextOf(chat, { model: "model-a" }).hash, approved.hash, "but declined counts");
  }
});
