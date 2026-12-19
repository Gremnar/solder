// @ts-check
"use strict";
// Stop on the Assist lane while the gateway's session holds the chat. Stopped before the request left, the session is
// as it was, and Resume sends it once. Stopped once it may have arrived (handed to the connection, or words came back),
// whether the session kept it can't be told: nothing goes by itself, and the next request you make carries the
// conversation over rather than saying it again in the old session. A dropped connection still carries on by itself
// once in the session, with only what's new.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine } = require("../src/engine.js");
const { Cancelled, GatewayError } = require("../src/gateway.js");
const { ASSIST, TEXTS } = require("../src/prompt.js");

const READ_A = 'Let me look.\n\n```tool\n{"tool": "read_file", "path": "a.js"}\n```';

/** @typedef {(req: any, engine: Engine) => Promise<any>} Step */
/** A reply that comes back whole, in session `id`. @returns {Step} */
const answer = (content = "answer", id = "s1") => async () => ({ content, session: { fields: { session: id, token: "t" } }, usage: {}, calls: [], finishReason: "stop" });
/** Stop while the request waits to go (a rate-limit wait, say): it never reaches the connection. @type {Step} */
const stopBeforeSend = async (req, engine) => { engine.stop(); throw new Cancelled(); };
/** Stop just after it was handed to the connection, before any words came back. @type {Step} */
const stopAfterHandoff = async (req, engine) => { req.onDispatch?.(); engine.stop(); throw new Cancelled(); };
/** Stop after the first words of the reply. @type {Step} */
const stopAfterWords = async (req, engine) => { req.onDispatch?.(); req.onText("partial words"); engine.stop(); throw new Cancelled(); };
/** The connection drops after the first words. @type {Step} */
const drop = async (req) => {
  req.onDispatch?.();
  req.onText("partial words");
  throw new GatewayError("The gateway's stream ended before it finished. What came through has been kept.", { transient: true, uncertain: true });
};

/** An engine on a scripted Assist gateway: the n-th request does steps[n] (a whole answer when there's none). @param {Step[]} steps */
function scripted(steps, { stopInTool = false } = {}) {
  /** @type {{session: string | null, text: string}[]} */
  const sent = [];
  /** @type {Engine} */
  let engine;
  const client = { reply: async (/** @type {any} */ req) => {
    sent.push({ session: req.session?.fields?.session ?? null, text: String(req.messages.at(-1).content) });
    return (steps[sent.length - 1] || answer("done", "s9"))(req, engine);
  } };
  /** @type {string[]} */
  const ran = [];
  const host = {
    async save() {},
    async systemPrompt() { return "SYSTEM"; },
    async assistContext() { return { workspace: "C:\\w" }; },
    needsApproval: () => null,
    async runTool(/** @type {string} */ name, /** @type {any} */ args) {
      ran.push(name);
      if (stopInTool) engine.stop();
      return { output: "1\tconst cart = [];", summary: "Read " + args.path };
    },
  };
  engine = new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 11, 18, 10, 0),
    settings: () => ({ model: "model-a", toolModels: "-tools$", assistSessionBlock: "test_session", maxRounds: 10, compactAt: 100_000 }),
    onEvent: () => {} });
  // A named chat: no title request goes beside the task.
  const chat = { ...Engine.newChat(), titleSource: "user" };
  return { engine, chat, sent, ran };
}

const times = (/** @type {string} */ text, /** @type {string} */ what) => text.split(what).length - 1;
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test("Stop before the request leaves: the session is kept, and Resume sends the message once, in it", async () => {
  const { engine, chat, sent } = scripted([answer(), stopBeforeSend, answer("done")]);
  await engine.ask(chat, "first");
  await engine.ask(chat, "next task");
  await settle();
  assert.equal(sent.length, 2, "nothing went by itself after the Stop");
  assert.equal(chat.assist.lost, undefined);
  assert.equal(chat.assist.fields.session, "s1");
  await engine.resume(chat);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].session, "s1", "still the same session");
  assert.equal(times(sent[2].text, "next task"), 1, "the message the session never got, once");
  assert.equal(chat.messages.at(-1).content, "done");
});

for (const [when, step] of /** @type {[string, Step][]} */ ([["after it was handed over", stopAfterHandoff], ["after the first words", stopAfterWords]])) {
  test(`Stop ${when}: nothing goes by itself, and Resume carries the conversation over instead of sending it again in the session`, async () => {
    const { engine, chat, sent } = scripted([answer(), step, answer("done", "s2")]);
    await engine.ask(chat, "first");
    await engine.ask(chat, "next task");
    await settle();
    assert.equal(sent.length, 2, "nothing went by itself after the Stop");
    assert.equal(sent[1].session, "s1");
    assert.equal(chat.assist.lost, true, "the session is given up");
    assert.equal(chat.assist.why, "stopped");
    await engine.resume(chat);
    assert.equal(sent.length, 3);
    assert.equal(sent[2].session, null, "a new session, not the old one");
    assert.ok(sent[2].text.includes(ASSIST.carryOverLead), "the conversation carried over");
    assert.equal(times(sent[2].text, "next task"), 1);
    assert.ok(sent[2].text.includes("first"), "with what came before");
    if (step === stopAfterWords) {
      assert.ok(sent[2].text.includes("partial words"), "and the words that came back");
      assert.ok(sent[2].text.includes(TEXTS.resume), "asked to carry on");
    }
    assert.equal(chat.assist.lost, undefined);
    assert.equal(chat.assist.fields.session, "s2", "the new session holds it from here");
    assert.equal(chat.assist.held, chat.messages.length);
  });
}

test("Stop after the first words, then a new message typed instead of Resume: carried over too", async () => {
  const { engine, chat, sent } = scripted([answer(), stopAfterWords, answer("done", "s2")]);
  await engine.ask(chat, "first");
  await engine.ask(chat, "next task");
  await engine.ask(chat, "something else");
  assert.equal(sent.length, 3);
  assert.equal(sent[2].session, null);
  assert.ok(sent[2].text.includes(ASSIST.carryOverLead));
  assert.equal(times(sent[2].text, "next task"), 1);
  assert.ok(sent[2].text.includes("something else"));
});

test("Stop while a requested tool runs: its results never left, so Resume sends them in the session, and nothing before them again", async () => {
  const { engine, chat, sent, ran } = scripted([answer(READ_A), answer("a.js holds the cart.")], { stopInTool: true });
  await engine.ask(chat, "What's in a.js?");
  await settle();
  assert.deepEqual(ran, ["read_file"]);
  assert.equal(sent.length, 1, "the results didn't go by themselves");
  assert.equal(chat.assist.lost, undefined, "the session is kept");
  await engine.resume(chat);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].session, "s1");
  assert.ok(sent[1].text.includes("read_file a.js"), "the results");
  assert.equal(times(sent[1].text, "What's in a.js?"), 0, "not the request the session already has");
  assert.equal(chat.messages.at(-1).content, "a.js holds the cart.");
});

test("Stop after the first words of the reply to tool results: carried over, the results and the request once each", async () => {
  const { engine, chat, sent } = scripted([answer(READ_A), stopAfterWords, answer("a.js holds the cart.", "s2")]);
  await engine.ask(chat, "What's in a.js?");
  await settle();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].session, "s1", "the results went in the session");
  assert.equal(chat.assist.lost, true);
  await engine.resume(chat);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].session, null);
  assert.ok(sent[2].text.includes(ASSIST.carryOverLead));
  assert.equal(times(sent[2].text, "What's in a.js?"), 1);
  assert.equal(times(sent[2].text, "const cart"), 1, "the result once");
});

test("a dropped connection carries on by itself once, in the session, with only the note to carry on", async () => {
  const { engine, chat, sent } = scripted([answer(), drop, answer("done")]);
  await engine.ask(chat, "first");
  await engine.ask(chat, "next task");
  assert.equal(sent.length, 3, "one carry-on, by itself");
  assert.equal(sent[2].session, "s1", "in the same session");
  assert.equal(times(sent[2].text, "next task"), 0, "not the message the session already has");
  assert.ok(sent[2].text.includes(TEXTS.resume));
  assert.equal(chat.assist.lost, undefined);
  assert.equal(chat.messages.at(-1).content, "done");
});

test("a personal note's send still tells the engine when its request was handed over", async () => {
  const { KnowledgeSend } = require("../src/knowledge-send.js");
  // Only what reply reads: the recipient it was prepared for, and its checks (passing here).
  const note = /** @type {any} */ (Object.assign(Object.create(KnowledgeSend.prototype), {
    recipient: JSON.stringify({ model: "model-a", endpoint: "http://gateway.invalid/", assist: true }), sent: false,
    panel: { store: { saving: new Map() } }, check() {}, chat: { id: "c1" },
  }));
  const order = /** @type {string[]} */ ([]);
  note.dispatched = () => { order.push("note"); note.sent = true; };
  const client = { endpoint: "http://gateway.invalid/", reply: async (/** @type {any} */ req) => { req.onDispatch?.(); return { content: "ok" }; } };
  await note.reply(client, { model: "model-a", assist: true, messages: [{ role: "user", content: "hi" }], onDispatch: () => order.push("engine") });
  assert.deepEqual(order, ["engine", "note"]);
});
