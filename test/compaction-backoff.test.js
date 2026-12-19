// @ts-check
"use strict";
// An automatic summary that failed isn't asked for (and billed) again before every new message: the chat waits until
// it has grown enough for another try to be worth it. And the panel shows the failure long enough to be read.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = /** @type {any} */ (require("node:module"));
const { Engine } = require("../src/engine.js");
const { TEXTS } = require("../src/prompt.js");

const api = /** @type {any} */ ({
  Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) }, FileType: { File: 1, Directory: 2 }, env: {},
  window: { showWarningMessage: async () => undefined, showInformationMessage: async () => undefined },
  workspace: { isTrusted: true, textDocuments: [], workspaceFolders: [], getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d }) },
});
const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
Module._load = load;

/** @param {any} request */
const isSummary = (request) => request.messages.some((/** @type {any} */ m) => m.role === "system" && m.content === TEXTS.compactionSystem)
  || String(request.messages.at(-1)?.content || "").includes(TEXTS.compaction);

/**
 * A gateway whose summaries come back as `summaries` says, in turn ("cut" for one cut off at the output limit, "ok" for
 * a good one); every other request is answered. @param {string[]} summaries
 */
function fakeClient(summaries) {
  /** @type {string[]} */
  const log = [];
  return {
    log,
    /** @param {any} request */
    async reply(request) {
      if (isSummary(request)) {
        const how = summaries.shift() ?? "ok";
        log.push(`summary ${request.model} ${how}`);
        return how === "cut" ? { content: "half a summ", calls: [], finishReason: "length", usage: { total_tokens: 21 } }
          : { content: "RECAP", calls: [], finishReason: "stop", usage: { total_tokens: 21 } };
      }
      log.push(`answer ${request.model}`);
      return { content: "answer", calls: [], finishReason: "stop", usage: { total_tokens: 10 } };
    },
  };
}

const host = () => ({ async systemPrompt() { return "SYSTEM"; }, needsApproval() { return null; },
  async runTool() { return { output: "ok", summary: "ok" }; }, async save() {} });

/**
 * A fresh engine for each message, as the panel makes one per run, sharing what the panel keeps across them.
 * @param {any} client @param {Map<string, any>} holds @param {any[]} events @param {any} [settings]
 */
const engineFor = (client, holds, events, settings = {}) => new Engine({ client, host: host(), retryDelays: [0, 0],
  now: () => new Date(2026, 10, 4, 14, 5), compactHolds: holds,
  settings: () => ({ model: "model-a", compactAt: 5000, maxRounds: 30, ...settings }),
  onEvent: (/** @type {any} */ e) => { events.push(e); } });

/** A chat of about 7,500 tokens as sent: over a 5,000-token threshold by half, and a 7,000-token one by a little. */
function bigChat() {
  const chat = Engine.newChat();
  chat.titleSource = "user";
  for (let i = 0; i < 6; i++) chat.messages.push({ role: "user", content: "q".repeat(4000), meta: { typed: "q" } }, { role: "assistant", content: "a" + i });
  return chat;
}

test("after an automatic summary fails, the next messages don't ask for it again until the chat has grown by a tenth of the threshold", async () => {
  const chat = bigChat();
  const holds = new Map();
  const client = fakeClient(["cut", "ok"]);
  const events = /** @type {any[]} */ ([]);
  const settings = { compactAt: 7000 };
  await engineFor(client, holds, events, settings).ask(chat, "first question");
  assert.deepEqual(client.log, ["summary model-a cut", "answer model-a"]);
  assert.equal(events.filter((e) => e.type === "compaction-failed").length, 1);
  // Small messages near the limit: answered with the whole chat, no summary asked for (or billed).
  client.log.length = 0;
  events.length = 0;
  await engineFor(client, holds, events, settings).ask(chat, "a small follow-up");
  await engineFor(client, holds, events, settings).ask(chat, "and another");
  assert.deepEqual(client.log, ["answer model-a", "answer model-a"]);
  assert.ok(!events.some((e) => e.type === "compacting" || e.type === "compaction-failed"));
  assert.equal(chat.compaction, null);
  // Grown by more than 700 tokens since the failure: tried again, and this time it works.
  client.log.length = 0;
  await engineFor(client, holds, events, settings).ask(chat, "w".repeat(2800));
  assert.deepEqual(client.log, ["summary model-a ok", "answer model-a"]);
  assert.equal(chat.compaction?.summary, "RECAP");
  assert.equal(holds.size, 0, "a summary that worked clears the hold");
});

test("a held chat is tried again on a new message once it's a fifth past the threshold, however often its summaries failed", async () => {
  const chat = bigChat();
  const holds = new Map();
  const client = fakeClient(["cut", "cut", "cut", "cut", "cut"]);
  const events = /** @type {any[]} */ ([]);
  const at = 7300, over = at * 1.2, tenth = at / 10;
  const ask = (/** @type {string} */ text) => engineFor(client, holds, events, { compactAt: at }).ask(chat, text);
  const summaries = () => client.log.filter((l) => l.startsWith("summary")).length;
  const held = () => holds.get(chat.id).tokens;
  await ask("first question");
  assert.ok(held() > at && held() < at + tenth / 2, String(held()));
  await ask("w".repeat(4 * (tenth + 10))); // past the first wait, a tenth grown
  assert.equal(summaries(), 2);
  const second = held();
  assert.ok(second < over - 400, String(second));
  // Short of a fifth past the threshold, and of another tenth grown since: held.
  await ask("w".repeat(4 * 200));
  assert.equal(summaries(), 2);
  // Past a fifth over the threshold, though short of another tenth grown since the last failure: tried again.
  await ask("w".repeat(4 * Math.ceil(over - second - 200 + 40)));
  assert.equal(summaries(), 3);
  assert.ok(held() >= over && held() < second + tenth, String(held()));
  // Past it, every new message tries: the chat isn't left to grow on towards the model's window.
  await ask("a small follow-up");
  await ask("and another");
  assert.equal(summaries(), 5);
});

test("another model's summary tries at once; /compact always tries", async () => {
  const chat = bigChat();
  const holds = new Map();
  const client = fakeClient(["cut", "cut", "cut"]);
  const events = /** @type {any[]} */ ([]);
  await engineFor(client, holds, events, { compactAt: 7000 }).ask(chat, "first question");
  client.log.length = 0;
  await engineFor(client, holds, events, { compactAt: 7000 }).ask(chat, "next");
  assert.deepEqual(client.log, ["answer model-a"]);
  client.log.length = 0;
  // Another model's summary isn't held back by this one's failures.
  await engineFor(client, holds, events, { model: "model-b", compactAt: 7000 }).ask(chat, "next");
  assert.deepEqual(client.log, ["summary model-b cut", "answer model-b"]);
  client.log.length = 0;
  // /compact is asked for by the person: never held.
  assert.equal(await engineFor(client, holds, events, { model: "model-b", compactAt: 7000 }).compactNow(chat), "failed");
  assert.deepEqual(client.log, ["summary model-b cut"]);
});

test("within a task, a failed summary isn't asked for again before the next step until the chat has grown by a fifth of the threshold", async () => {
  const chat = bigChat();
  const client = fakeClient(["cut", "cut"]);
  let answers = 0;
  const reply = client.reply;
  client.reply = async (/** @type {any} */ request) => {
    if (isSummary(request) || answers >= 3) return reply(request);
    client.log.push("answer with a read");
    answers++;
    return { content: "", calls: [{ id: `r${answers}`, name: "read_file", arguments: `{"path":"part${answers}.txt"}` }], finishReason: "tool_calls", usage: { total_tokens: 10 } };
  };
  // Each read adds about 700 tokens: a seventh of the threshold.
  const bigHost = { ...host(), async runTool() { return { output: "z".repeat(2800), summary: "Read a part" }; } };
  const events = /** @type {any[]} */ ([]);
  const e = new Engine({ client, host: bigHost, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "model-a", compactAt: 5000, maxRounds: 30 }), onEvent: (/** @type {any} */ x) => { events.push(x); } });
  await e.ask(chat, "first question");
  // Not before the step after one read; again once two have added more than 1,000 tokens; and after that failure,
  // not before the step after the third read, which is short of another 1,000.
  assert.deepEqual(client.log, ["summary model-a cut", "answer with a read", "answer with a read", "summary model-a cut",
    "answer with a read", "answer model-a"]);
});

test("the panel gives every run's engine the same holds, so they outlast the run", () => {
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    compactHolds: new Map(), host: () => host(), settings: () => ({}), testsOffered: () => false, commandsOffered: () => false,
  });
  const one = panel.createEngine({ id: "c1" }), two = panel.createEngine({ id: "c1" });
  assert.ok(one.compactHolds instanceof Map);
  assert.equal(one.compactHolds, two.compactHolds);
  assert.equal(one.compactHolds, panel.compactHolds);
});

// ------------------------------------------------------------------------------------------- the notice --

const NOTICE = /Couldn't summarise the older part of this chat/;

/** A panel with one run in the open chat, recording what's posted. */
function panelWithRun() {
  const run = { id: "c1", chat: { id: "c1", title: "t" }, live: "", status: "", running: "", approvals: [], interactive: true };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    log: { event() {} }, runs: new Map([["c1", run]]), chat: { id: "c1", title: "t" }, post() {}, postLive() {}, _itemsGen: 0,
    _resetRunLive(/** @type {any} */ r) { r.live = ""; },
  });
  return { panel, run };
}

test("a failed automatic summary's notice isn't replaced by Thinking or the first words at once", (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const { panel, run } = panelWithRun();
  panel.onEvent({ type: "compacting", chat: "c1" }, run);
  panel.onEvent({ type: "compaction-failed", chat: "c1", message: "the summary was cut off at the output limit" }, run);
  panel.onEvent({ type: "thinking", chat: "c1" }, run);
  assert.match(run.status, NOTICE, "still shown while the model thinks");
  now += 1000;
  panel.onEvent({ type: "delta", chat: "c1", text: "Hello" }, run);
  assert.match(run.status, NOTICE, "and as the first words arrive");
  assert.equal(run.live, "Hello");
  now += 5000;
  panel.onEvent({ type: "delta", chat: "c1", text: " there" }, run);
  assert.equal(run.status, "", "gone once it has been up long enough");
  panel.onEvent({ type: "thinking", chat: "c1" }, run);
  assert.equal(run.status, "Thinking…", "the next step thinks as usual");
});

test("a real step replaces the notice at once: a drafted tool call, a retry", (t) => {
  t.mock.method(Date, "now", () => 2_000_000);
  for (const [event, expected] of /** @type {[any, RegExp][]} */ ([
    [{ type: "drafting", calls: [{ name: "read_file", chars: 10, path: "a.js" }] }, /a\.js|Reading|Drafting|read/i],
    [{ type: "retrying", why: "busy", waitMs: 0 }, /Gateway busy/],
  ])) {
    const { panel, run } = panelWithRun();
    panel.onEvent({ type: "compaction-failed", chat: "c1", message: "x" }, run);
    panel.onEvent({ ...event, chat: "c1" }, run);
    assert.doesNotMatch(run.status, NOTICE);
    assert.match(run.status, expected);
  }
});
