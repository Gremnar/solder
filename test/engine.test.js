// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, outbound, trim, parseArguments, transcriptOf, effortOf, tokenReport } = require("../src/engine.js");
const { GatewayError, Cancelled } = require("../src/gateway.js");
const { TEXTS } = require("../src/prompt.js");

/** A fake gateway: each reply() takes the next scripted answer (an object, or a function of the request). */
function fakeClient(script) {
  const sent = [];
  return {
    sent,
    async reply(request) {
      sent.push(JSON.parse(JSON.stringify(request.messages)));
      const next = script.shift();
      if (!next) throw new Error("no more scripted replies");
      const value = typeof next === "function" ? next(request) : next;
      if (value instanceof Error) throw value;
      if (value.content) request.onText?.(value.content);
      return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...value };
    },
  };
}

const call = (id, name, args) => ({ id, name, arguments: JSON.stringify(args) });

function fakeHost({ tools = {}, approval } = {}) {
  const ran = [];
  return {
    ran,
    async systemPrompt() { return "SYSTEM"; },
    needsApproval(name, args) { return name === "write_file" && String(args.path).startsWith("C:") ? "outside" : null; },
    async runTool(name, args) {
      ran.push([name, args]);
      const fn = tools[name];
      return fn ? fn(args) : { output: `${name} ok`, summary: `${name} done` };
    },
    async save() {},
    approval,
  };
}

function engine(client, host, events = [], settings = {}) {
  const e = new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30, ...settings }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "approval" && host.approval) setImmediate(() => e.decide(event.id, host.approval(event)));
    } });
  return e;
}

test("a plain answer: the user message carries the time, the title comes from it", async () => {
  const client = fakeClient([{ content: "Hi there" }]);
  const chat = Engine.newChat();
  const events = [];
  await engine(client, fakeHost(), events).ask(chat, "hello solder");
  assert.equal(chat.title, "hello solder");
  assert.match(chat.messages[0].content, /^\(Wednesday, 4 November 2026, 14:05\)\n\nhello solder$/);
  assert.equal(chat.messages[1].content, "Hi there");
  assert.deepEqual(client.sent[0][0], { role: "system", content: "SYSTEM" });
  assert.ok(events.some((e) => e.type === "done"));
  assert.equal(chat.usage.tokens, 10);
});

test("tool calls run in order, each answered by its id, thought signatures kept", async () => {
  const client = fakeClient([
    { content: "Looking.", calls: [{ ...call("a", "read_file", { path: "x.js" }), extra: { google: { thought_signature: "s" } } },
      call("b", "search", { query: "foo" })] },
    { content: "Done." },
  ]);
  const host = fakeHost();
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "look");
  assert.deepEqual(host.ran.map((r) => r[0]), ["read_file", "search"]);
  const second = client.sent[1];
  assert.equal(second[2].tool_calls[0].extra_content.google.thought_signature, "s");
  assert.deepEqual(second.slice(3).map((m) => [m.role, m.tool_call_id, m.content]),
    [["tool", "a", "read_file ok"], ["tool", "b", "search ok"]]);
});

test("a failed edit stops the later changes to its file; a failed read stops nothing", async () => {
  const client = fakeClient([
    { calls: [call("1", "read_file", { path: "gone" }), call("2", "read_file", { path: "b" }),
      call("3", "edit_file", { path: "b", old_text: "x", new_text: "y" }), call("4", "edit_file", { path: "b", old_text: "z", new_text: "w" })] },
    { content: "ok" },
  ]);
  const host = fakeHost({ tools: {
    read_file: (a) => a.path === "gone" ? { output: "Error: not found", summary: "x", failed: true } : { output: "1\tb", summary: "read" },
    edit_file: () => ({ output: "Error: old_text appears 0 times", summary: "x", failed: true }) } });
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "go");
  assert.deepEqual(host.ran.map((r) => r[0]), ["read_file", "read_file", "edit_file"]);
  const results = chat.messages.filter((m) => m.role === "tool");
  assert.equal(results.length, 4);
  assert.equal(results[3].content, TEXTS.notRunSameFile, "the second edit to the same file was written for the file as the first would have left it");
});

test("a change that fails: other files' changes still run; a move or a removal after it doesn't; a decline stops everything", async () => {
  const edit = (id, file) => call(id, "edit_file", { path: file, old_text: "x", new_text: "y" });
  const failing = (file) => ({ tools: { edit_file: (a) => a.path === file ? { output: "Error: old_text wasn't found in " + file, summary: "x", failed: true } : { output: "Edited.", summary: "Edited" },
    write_file: (a) => a.path === file ? { output: "Error: it's a folder", summary: "x", failed: true } : { output: "Wrote.", summary: "Wrote" } } });
  const run = async (calls, options) => {
    const host = fakeHost(options);
    const chat = Engine.newChat();
    await engine(fakeClient([{ calls }, { content: "ok" }]), host).ask(chat, "go");
    return { ran: host.ran.map(([name, args]) => `${name} ${args.path || args.from}`), said: Object.fromEntries(chat.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content])) };
  };
  // The second of five misses: the other three files are still changed, and a read after it still runs.
  let out = await run([edit("1", "a.js"), edit("2", "b.js"), edit("3", "c.js"), call("r", "read_file", { path: "b.js" }), edit("4", "B.JS"), edit("5", "d.js"), call("w", "write_file", { path: "./b.js", content: "all of it" })], failing("b.js"));
  assert.deepEqual(out.ran, ["edit_file a.js", "edit_file b.js", "edit_file c.js", "read_file b.js", "edit_file d.js"]);
  assert.equal(out.said["4"], TEXTS.notRunSameFile, "the same file, however it's spelt");
  assert.equal(out.said.w, TEXTS.notRunSameFile, "a write over the file that the failed edit was for");
  // Nothing is moved or removed after a change that failed, whichever file it was.
  out = await run([edit("1", "a.js"), call("m", "move_item", { from: "old.js", to: "new.js" }), call("d", "remove_item", { path: "old.js" }), edit("2", "c.js")], failing("a.js"));
  assert.deepEqual(out.ran, ["edit_file a.js", "edit_file c.js"]);
  assert.deepEqual([out.said.m, out.said.d], [TEXTS.notRun, TEXTS.notRun]);
  // A write that fails is the same as an edit that does.
  out = await run([call("w", "write_file", { path: "a.js", content: "x" }), edit("1", "a.js"), edit("2", "c.js")], failing("a.js"));
  assert.deepEqual(out.ran, ["write_file a.js", "edit_file c.js"]);
  // A move that fails stops the rest, as it always did: what follows a move is usually about where things now are.
  out = await run([call("m", "move_item", { from: "a.js", to: "lib/a.js" }), edit("1", "lib/a.js"), edit("2", "c.js")],
    { tools: { move_item: () => ({ output: "Error: something is already there", summary: "x", failed: true }) } });
  assert.deepEqual(out.ran, ["move_item a.js"]);
  assert.deepEqual([out.said["1"], out.said["2"]], [TEXTS.notRun, TEXTS.notRun]);
});

test("a change you decline stops the rest of the reply, other files included", async () => {
  const host = fakeHost({ approval: () => ({ decision: "decline" }) });
  const chat = Engine.newChat();
  await engine(fakeClient([{ calls: [call("w", "write_file", { path: "C:\outside\a.txt", content: "x" }), call("e", "edit_file", { path: "b.js", old_text: "x", new_text: "y" })] }, { content: "ok" }]), host).ask(chat, "go");
  assert.deepEqual(host.ran, [], "neither ran");
  assert.equal(chat.messages.find((m) => m.tool_call_id === "e").content, TEXTS.notRun);
});

test("unknown tools, bad arguments and repeats are answered, and the rest still run", async () => {
  const client = fakeClient([
    { calls: [call("1", "delete_everything", {}), { id: "2", name: "read_file", arguments: "{oops" },
      call("3", "find_files", { glob: "*.js" }), call("4", "find_files", { glob: "*.js" }), call("5", "read_file", { start_line: 3 })] },
    { content: "ok" },
  ]);
  const host = fakeHost();
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "go");
  assert.deepEqual(host.ran.map((r) => r[0]), ["find_files"]);
  const texts = chat.messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.match(texts[0], /There's no tool called delete_everything. The tools are: read_file, symbols, search/);
  assert.equal(texts[1], TEXTS.badArguments);
  assert.equal(texts[3], TEXTS.repeat);
  assert.equal(texts[4], "read_file needs path; it wasn't run.");
});

test("a write outside the workspace asks first: declined with a note, or allowed", async () => {
  const decisions = [{ decision: "decline", note: "keep it in the repo" }, { decision: "allow" }];
  const host = fakeHost({ approval: () => decisions.shift() });
  const client = fakeClient([
    { calls: [call("1", "write_file", { path: "C:/x.txt", content: "a" })] },
    { calls: [call("2", "write_file", { path: "C:/x.txt", content: "a" })] },
    { content: "done" },
  ]);
  const events = [];
  const chat = Engine.newChat();
  await engine(client, host, events).ask(chat, "go");
  const results = chat.messages.filter((m) => m.role === "tool");
  assert.equal(results[0].content, TEXTS.declined + "\n\n" + TEXTS.userNote("keep it in the repo"));
  assert.equal(results[1].content, "write_file ok");
  assert.deepEqual(events.filter((e) => e.type === "approval").map((e) => e.id), ["1", "2"]);
});

test("writing outside the workspace asks", async () => {
  const host = fakeHost({ approval: () => ({ decision: "decline" }) });
  const client = fakeClient([{ calls: [call("1", "write_file", { path: "C:/x.txt", content: "" })] }, { content: "ok" }]);
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "go");
  assert.equal(host.ran.length, 0);
});

test("near the step limit it's told to wrap up; past it, calls are answered and it stops", async () => {
  const client = fakeClient([
    { calls: [call("1", "problems", {})] }, { calls: [call("2", "problems", { path: "a" })] }, { calls: [call("3", "problems", { path: "b" })] },
  ]);
  const events = [];
  const chat = Engine.newChat();
  await engine(client, fakeHost(), events, { maxRounds: 2 }).ask(chat, "go");
  const results = chat.messages.filter((m) => m.role === "tool");
  assert.match(results[0].content, /1 more reply with tool calls left/);
  assert.match(results[1].content, /That was the last reply with tool calls allowed/);
  assert.equal(results[2].content, TEXTS.notRunLimit);
  assert.equal(events.find((e) => e.type === "done").limit, 2);
});

test("a message typed while it works rides along on the next result", async () => {
  let e;
  const client = fakeClient([
    () => { e.steer("also check b.js"); return { calls: [call("1", "read_file", { path: "a.js" })] }; },
    { content: "ok" },
  ]);
  const chat = Engine.newChat();
  e = engine(client, fakeHost());
  await e.ask(chat, "go");
  assert.match(client.sent[1].at(-1).content, /a message from the user while you were working:\n\nalso check b\.js$/);
});

test("an empty reply to a result is sent again once with a note; an uncertain failure is retried once", async () => {
  const empty = Object.assign(new GatewayError("empty", { transient: true }), { empty: true });
  const reset = new GatewayError("reset", { transient: true, uncertain: true });
  const client = fakeClient([{ calls: [call("1", "problems", {})] }, empty, reset, { content: "fine" }]);
  const chat = Engine.newChat();
  await engine(client, fakeHost()).ask(chat, "go");
  assert.ok(client.sent[2].at(-1).content.endsWith(TEXTS.emptyReply));
  assert.equal(chat.messages.at(-1).content, "fine");

  const twice = fakeClient([reset, reset]);
  const events = [];
  const other = Engine.newChat();
  await engine(twice, fakeHost(), events).ask(other, "go");
  assert.equal(twice.sent.length, 2);
  assert.ok(events.find((e) => e.type === "error" && e.resumable));
});

test("text that streamed before a failure is kept; Resume asks it to carry on", async () => {
  const cut = new GatewayError("cut", { transient: true, uncertain: true, partial: "Half an ans" });
  const client = fakeClient([cut, { content: "…wer." }]);
  const chat = Engine.newChat();
  const e = engine(client, fakeHost());
  await e.ask(chat, "go");
  assert.deepEqual(chat.messages.at(-1), { role: "assistant", content: "Half an ans", meta: { incomplete: true } });
  await e.resume(chat);
  assert.equal(client.sent[1].at(-1).role, "user");
  assert.match(client.sent[1].at(-1).content, /Please carry on/);
});

test("Stop mid-batch: what ran is kept, the rest is answered as not run", async () => {
  let e;
  const host = fakeHost({ tools: { read_file: () => { e.stop(); return { output: "1\tx", summary: "read" }; } } });
  const client = fakeClient([{ calls: [call("1", "read_file", { path: "a" }), call("2", "read_file", { path: "b" })] }]);
  const events = [];
  const chat = Engine.newChat();
  e = engine(client, host, events);
  await e.ask(chat, "go");
  const results = chat.messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.deepEqual(results, ["1\tx", TEXTS.notRunStopped]);
  assert.ok(events.some((ev) => ev.type === "stopped"));
});

test("old large results become stand-ins once past the budget, sticky and newest-first", () => {
  const chat = Engine.newChat();
  const big = "x".repeat(60_000); // 15k tokens each
  for (let i = 0; i < 4; i++) {
    chat.messages.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: `c${i}`, content: big, meta: { summary: `read ${i}` } });
  }
  assert.equal(trim(chat, 20_000), true);
  const stubs = chat.messages.filter((m) => m.meta?.stub).map((m) => m.meta.summary);
  assert.deepEqual(stubs, ["read 0", "read 1"]);
  const sent = outbound(chat, "S");
  assert.equal(sent[2].content, TEXTS.stub("read 0"));
  assert.equal(sent[8].content, big);
});

test("compaction: past the limit, the older part is summarised and replayed as a recap", async () => {
  const chat = Engine.newChat();
  for (let i = 0; i < 6; i++) {
    chat.messages.push({ role: "user", content: `question ${i} ` + "q".repeat(4000), meta: { typed: "q" } },
      { role: "assistant", content: `answer ${i}` });
  }
  const client = fakeClient([(req) => {
    assert.match(req.messages[1].content, /^Here's our conversation so far/);
    assert.ok(!req.tools);
    return { content: "SUMMARY" };
  }, { content: "new answer" }]);
  const events = [];
  await engine(client, fakeHost(), events, { compactAt: 5000 }).ask(chat, "next");
  assert.ok(chat.compaction && chat.compaction.summary === "SUMMARY");
  const sent = client.sent[1];
  assert.deepEqual(sent.slice(1, 3), [{ role: "user", content: TEXTS.compaction }, { role: "assistant", content: "SUMMARY" }]);
  assert.equal(sent[3].role, "user");
  assert.match(sent.at(-1).content, /next$/);
  assert.ok(events.some((e) => e.type === "compacted"));
});

test("compaction goes by the server's token count when it reports one, not just characters ÷ 4", async () => {
  const chat = Engine.newChat();
  for (let i = 0; i < 6; i++) {
    chat.messages.push({ role: "user", content: `question ${i} ` + "q".repeat(2000), meta: { typed: "q" } },
      { role: "assistant", content: `answer ${i}` });
  }
  // About 4,500 estimated tokens with the 10 tools: under 5,000, so the first message doesn't compact. Its reply says the
  // prompt was 1.5 times that, so the next one does.
  const client = fakeClient([(req) => ({ content: "first", usage: { prompt_tokens: Math.round(1.5 * (req.messages
    .reduce((sum, m) => sum + Math.ceil(m.content.length / 4) + Math.ceil(JSON.stringify(m.tool_calls || "").length / 4) + 4, 0)
    + Math.ceil(JSON.stringify(req.tools).length / 4))), total_tokens: 10 } }), { content: "SUMMARY" }, { content: "second" }]);
  const e = engine(client, fakeHost(), [], { compactAt: 5000 });
  await e.ask(chat, "one");
  assert.equal(chat.compaction, null);
  assert.ok(Math.abs(chat.tokenRatio - 1.5) < 0.01);
  await e.ask(chat, "two");
  assert.equal(chat.compaction?.summary, "SUMMARY");
});

test("argument checks coerce what's safe", () => {
  assert.deepEqual(parseArguments("read_file", '{"path":"a","start_line":"3"}', false).args, { path: "a", start_line: 3 });
  assert.match(parseArguments("read_file", '{"path":"a","start_line":"x"}', false).problem, /whole number/);
  assert.equal(parseArguments("write_file", '{"path":"a","content":"', true).problem, TEXTS.cutOff);
  assert.equal(parseArguments("edit_file", '{"path":"a","old_text":"x","new_text":""}', false).problem, "");
});

test("an empty reply to a result is resent once, with the note, and no more; a busy error isn't retried here", async () => {
  const empty = () => Object.assign(new GatewayError("empty", { transient: true, uncertain: true }),
    { empty: true, usage: { total_tokens: 50 } });
  const client = fakeClient([{ calls: [call("1", "problems", {})] }, empty(), empty(), empty()]);
  const chat = Engine.newChat();
  const events = [];
  await engine(client, fakeHost(), events).ask(chat, "go");
  assert.equal(client.sent.length, 3);
  assert.ok(client.sent[2].at(-1).content.endsWith(TEXTS.emptyReply));
  assert.equal(chat.usage.tokens, 10 + 50 + 50, "the empty replies were billed, so they're counted");
  assert.ok(events.some((e) => e.type === "error" && e.resumable));

  const busy = fakeClient([new GatewayError("busy", { transient: true, status: 429 })]);
  await engine(busy, fakeHost()).ask(Engine.newChat(), "go");
  assert.equal(busy.sent.length, 1, "the gateway already retried it on its backoff");
});

test("words that reached the panel are kept and never resent, even when the error doesn't carry them", async () => {
  const client = fakeClient([(req) => { req.onText("Half an "); throw new GatewayError("reset", { transient: true, uncertain: true }); }]);
  const chat = Engine.newChat();
  await engine(client, fakeHost()).ask(chat, "go");
  assert.equal(client.sent.length, 1);
  assert.deepEqual(chat.messages.at(-1), { role: "assistant", content: "Half an ", meta: { incomplete: true } });
});

test("Stop while words stream keeps them; Stop at an approval card isn't a decline", async () => {
  let e;
  const client = fakeClient([(req) => { req.onText("Most of it"); e.stop(); throw new Cancelled(); }]);
  const chat = Engine.newChat();
  const events = [];
  e = engine(client, fakeHost(), events);
  await e.ask(chat, "go");
  assert.equal(chat.messages.at(-1).content, "Most of it");
  assert.ok(events.some((x) => x.type === "stopped"));

  const host = fakeHost({ approval: () => { e2.stop(); return { decision: "decline" }; } });
  const writes = fakeClient([{ calls: [call("1", "write_file", { path: "C:/x.txt", content: "x" })] }]);
  const other = Engine.newChat();
  const e2 = engine(writes, host);
  await e2.ask(other, "go");
  assert.equal(other.messages.at(-1).content, TEXTS.notRunStopped);
});

test("a failed summary doesn't lose the message: it's saved first, and the chat goes on uncompacted", async () => {
  const chat = Engine.newChat();
  for (let i = 0; i < 6; i++) chat.messages.push({ role: "user", content: "q".repeat(4000), meta: { typed: "q" } }, { role: "assistant", content: "a" });
  const client = fakeClient([new GatewayError("bad", { status: 400 }), { content: "answer" }]);
  const events = [];
  await engine(client, fakeHost(), events, { compactAt: 5000 }).ask(chat, "my new question");
  assert.ok(events.some((e) => e.type === "compaction-failed"));
  assert.equal(chat.compaction, null);
  assert.match(client.sent[1].at(-1).content, /my new question$/);
  assert.equal(chat.messages.at(-1).content, "answer");
});

test("compaction keeps whole recent turns within a fifth of the limit, and always the new message", async () => {
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "first goal", meta: { typed: "x" } }, { role: "assistant", content: "ok" },
    { role: "user", content: "big turn", meta: { typed: "x" } }, { role: "assistant", content: "b".repeat(30_000) },
    { role: "user", content: "small turn", meta: { typed: "x" } }, { role: "assistant", content: "fine" });
  const client = fakeClient([{ content: "SUMMARY" }, { content: "next answer" }]);
  await engine(client, fakeHost(), [], { compactAt: 6000 }).ask(chat, "new");
  assert.equal(chat.compaction.through, 4, "the big turn is summarised, the small one kept");
  const sent = client.sent[1];
  assert.deepEqual(sent.slice(3).map((m) => m.content.replace(/^\(.*\)\n\n/, "")), ["small turn", "fine", "new"]);
});

test("Resume compacts an over-limit chat first, then asks it to carry on", async () => {
  const chat = Engine.newChat();
  for (let i = 0; i < 6; i++) chat.messages.push({ role: "user", content: "q".repeat(4000), meta: { typed: "q" } }, { role: "assistant", content: "a" });
  const client = fakeClient([{ content: "SUMMARY" }, { content: "carried on" }]);
  await engine(client, fakeHost(), [], { compactAt: 5000 }).resume(chat);
  assert.ok(chat.compaction);
  assert.equal(client.sent[1][2].content, "SUMMARY");
  assert.match(client.sent[1].at(-1).content, /Please carry on/);
});

const readCall = (id) => ({ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: id }) } });

test("the newest reply's results are never cut, however big: the model hasn't seen them yet", () => {
  const chat = Engine.newChat();
  const big = "x".repeat(28_000); // 7k tokens each: 7 of them pass the budget on their own
  chat.messages.push({ role: "assistant", content: "", tool_calls: [readCall("old")] },
    { role: "tool", tool_call_id: "old", content: big, meta: { summary: "read old" } });
  const ids = ["a", "b", "c", "d", "e", "f", "g"];
  chat.messages.push({ role: "assistant", content: "", tool_calls: ids.map(readCall) });
  for (const id of ids) chat.messages.push({ role: "tool", tool_call_id: id, content: big, meta: { summary: `read ${id}` } });
  trim(chat, 20_000);
  assert.deepEqual(chat.messages.filter((m) => m.meta?.stub).map((m) => m.meta.summary), ["read old"]);
});

test("your steer and a folder's AGENTS.md survive their result being cut; a huge result is capped", async () => {
  let e;
  const host = fakeHost({ tools: {
    read_file: (args) => args.path === "a"
      ? (e.steer("keep the API stable"), { output: "A".repeat(50_000), summary: "read a", keep: "This folder's sub/AGENTS.md says: tabs" })
      : { output: (args.path === "big" ? "B".repeat(60_000) : "C".repeat(39_000)), summary: "read " + args.path },
  } });
  const client = fakeClient([{ calls: [call("1", "read_file", { path: "a" })] },
    ...["big", "c", "d", "e"].map((p, i) => ({ calls: [call(String(i + 2), "read_file", { path: p })] })), { content: "done" }]);
  const chat = Engine.newChat();
  e = engine(client, host, [], { compactAt: 20_000 });
  await e.ask(chat, "go");
  const first = client.sent[5].find((m) => m.tool_call_id === "1");
  assert.ok(first.content.startsWith(TEXTS.stub("read a")), "it was cut");
  assert.match(first.content, /sub\/AGENTS\.md says: tabs/);
  assert.match(first.content, /keep the API stable/);
  const second = chat.messages.find((m) => m.tool_call_id === "2");
  assert.ok(second.content.length < 41_000 && /characters of this output are left out/.test(second.content));
});

test("the summary transcript keeps your first goal even when big writes overflow its budget", () => {
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "GOAL: never touch the legacy folder", meta: { typed: "x" } });
  for (let i = 0; i < 5; i++) {
    chat.messages.push({ role: "assistant", content: "Writing. " + "w".repeat(20_000), tool_calls: [{ id: `w${i}`, type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: `f${i}.js`, content: "z".repeat(40_000) }) } }] },
    { role: "tool", tool_call_id: `w${i}`, content: "r".repeat(5000), meta: { summary: "wrote" } });
  }
  const text = transcriptOf(chat, 0, chat.messages.length, 12_000);
  assert.match(text, /^Me: GOAL: never touch the legacy folder/);
  assert.ok(text.length <= 12_100, `${text.length} characters`);
});

test("a change whose text is Solder's old 'left out' note is refused, never run: it isn't text for a file", async () => {
  const note = "[Solder: 59 lines, left out of this copy of the chat to save space. They're in the file; read it if you need them.]";
  const client = fakeClient([
    { calls: [call("e1", "edit_file", { path: "a.ps1", old_text: "real line", new_text: note }), call("w1", "write_file", { path: "b.ps1", content: note })] },
    { content: "Sorry." },
  ]);
  const host = fakeHost();
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "add the block");
  assert.deepEqual(host.ran, [], "neither reached the tools");
  const results = client.sent[1].filter((m) => m.role === "tool").map((m) => m.content);
  assert.equal(results[0], TEXTS.standInArgument);
  // Real text that only mentions Solder goes through.
  const fine = fakeClient([{ calls: [call("e2", "edit_file", { path: "a.md", old_text: "x", new_text: "See [Solder: the docs] for more." })] }, { content: "ok" }]);
  const other = fakeHost();
  await engine(fine, other).ask(Engine.newChat(), "edit");
  assert.equal(other.ran.length, 1);
});

test("earlier tasks' big writes go as they came (some models copied the shortened ones); this task's too, a Resume included", async () => {
  const write = (id) => ({ id, type: "function", function: { name: "write_file",
    arguments: JSON.stringify({ path: id + ".js", content: "line\n".repeat(2000) }) } });
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "write a", meta: { typed: "x" } }, { role: "assistant", content: "", tool_calls: [write("a")] },
    { role: "tool", tool_call_id: "a", content: "Wrote a.js.", meta: {} }, { role: "assistant", content: "Done." },
    { role: "user", content: "write b", meta: { typed: "x" } }, { role: "assistant", content: "", tool_calls: [write("b")] },
    { role: "tool", tool_call_id: "b", content: "Wrote b.js.", meta: {} });
  const sent = outbound(chat, "S");
  // Left out, such a model sent its next write_file the same way, with no content (a round trip lost each time).
  assert.equal(sent[2].tool_calls[0], chat.messages[1].tool_calls[0], "an earlier task's call goes as it came");
  assert.ok(!JSON.stringify(sent).includes("left out"), "nothing says it was left out");
  assert.equal(sent[3].content, "Wrote a.js.");
  assert.equal(sent[6].tool_calls[0], chat.messages[5].tool_calls[0], "this turn's call goes as it came");
  assert.equal(sent[7].content, "Wrote b.js.");
  // After a Resume's "carry on" it's still the same task: its calls stay whole.
  chat.messages.push({ role: "user", content: "carry on", meta: { typed: "Carry on", resume: true } });
  assert.equal(outbound(chat, "S")[6].tool_calls[0], chat.messages[5].tool_calls[0], "the task's own call, whole after a Resume");
  // A call copied from a shortened one lacks a required argument: refused before it runs.
  assert.match(parseArguments("write_file", JSON.stringify({ path: "a.js" }), false).problem || "", /write_file needs content/);

  // A long task: each step adds a big result; past the limit, the earlier turns are summarised mid-task.
  const long = Engine.newChat();
  long.messages.push({ role: "user", content: "old " + "o".repeat(20_000), meta: { typed: "x" } }, { role: "assistant", content: "old answer" });
  const client = fakeClient([{ calls: [call("1", "read_file", { path: "a" })] }, { content: "SUMMARY" }, { content: "done" }]);
  const host = fakeHost({ tools: { read_file: () => ({ output: "x".repeat(12_000), summary: "read" }) } });
  await engine(client, host, [], { compactAt: 7000 }).ask(long, "new task");
  assert.equal(long.compaction?.summary, "SUMMARY");
  assert.equal(long.compaction.through, 2, "only the earlier turn");
  assert.ok(client.sent[2].some((m) => m.tool_call_id === "1"), "this turn's step went on, whole");
});

test("odd calls are answered, never crash or run twice: prototype names, reordered keys, cut off with no arguments", async () => {
  for (const name of ["toString", "constructor", "__proto__"]) assert.match(parseArguments(name, "{}", false).problem, /no tool called/);
  assert.equal(parseArguments("write_file", "", true).problem, TEXTS.cutOff);
  const client = fakeClient([{ calls: [call("1", "toString", {}),
    { id: "2", name: "edit_file", arguments: JSON.stringify({ path: "a", old_text: "x", new_text: "y" }) },
    { id: "3", name: "edit_file", arguments: JSON.stringify({ new_text: "y", old_text: "x", path: "a" }) }] }, { content: "done" }]);
  const host = fakeHost();
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "go");
  assert.equal(host.ran.length, 1, "the reordered repeat didn't run");
  assert.deepEqual(chat.messages.filter((m) => m.role === "tool").map((m) => m.content.slice(0, 12)),
    [TEXTS.unknownTool("toString", []).slice(0, 12), "edit_file ok", TEXTS.repeat.slice(0, 12)]);
});

test("ids reused across turns are made unique, so every call gets its own answer", async () => {
  const client = fakeClient([{ calls: [call("call_0", "problems", {})] }, { calls: [call("call_0", "problems", { path: "b" })] }]);
  const chat = Engine.newChat();
  await engine(client, fakeHost(), [], { maxRounds: 1 }).ask(chat, "go");
  const calls = chat.messages.filter((m) => m.tool_calls).map((m) => m.tool_calls[0].id);
  assert.deepEqual(calls, ["call_0", "call_0_2"]);
  const answers = chat.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(answers, ["call_0", "call_0_2"], "the second, stopped at the limit, is answered too");
});

test("the chat is named by a request of its own after the 1st and 3rd answers; never once you've renamed it", async () => {
  const titled = [];
  const answers = [{ content: "first answer" }, (req) => { titled.push(req); return { content: "**Title:** Cart Rounding Fix." }; },
    { content: "second answer" }, { content: "third answer" }, (req) => { titled.push(req); return { content: "Cart totals and tests" }; },
    { content: "fourth" }, { content: "fifth" }];
  const client = fakeClient(answers);
  const chat = Engine.newChat();
  const events = [];
  const e = engine(client, fakeHost(), events);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  await e.ask(chat, "fix the rounding in cartTotal please"); await settle();
  assert.equal(chat.title, "Cart Rounding Fix");
  assert.equal(titled[0].messages.length, 1, "no history, no system prompt: just the excerpt");
  assert.ok(!titled[0].tools, "no tools");
  assert.match(titled[0].messages[0].content, /^Give a short title[\s\S]*\n\nMe: fix the rounding in cartTotal please\nAssistant: first answer$/);
  assert.ok(events.some((x) => x.type === "titled"));
  await e.ask(chat, "two"); await settle();
  await e.ask(chat, "three"); await settle();
  assert.equal(chat.title, "Cart totals and tests");
  chat.titleSource = "user";
  chat.titledAt = 0;
  await e.ask(chat, "four"); await settle();
  assert.equal(titled.length, 2, "renamed by you: never again");
});

test("each step records how long it took; a queued message can be taken back", async () => {
  const host = fakeHost({ tools: { problems: () => new Promise((resolve) => setTimeout(() => resolve({ output: "ok", summary: "ok" }), 30)) } });
  const client = fakeClient([{ calls: [call("1", "problems", {})] }, { content: "done" }]);
  const chat = Engine.newChat();
  const e = engine(client, host);
  await e.ask(chat, "go");
  assert.ok(chat.messages.find((m) => m.role === "tool").meta.ms >= 25);
  e.steer("one"); e.steer("two");
  assert.equal(e.unsteer(0), "one");
  assert.deepEqual(e.steers.map((s) => s.text), ["two"]);
  assert.equal(e.unsteer(5), "");
});

test("Stop ends the wait for a slow read-only tool at once; a slow edit is let finish", async () => {
  let e;
  const never = new Promise(() => {}); // a search stuck behind a huge index, say
  const host = fakeHost({ tools: { search: () => never } });
  const client = fakeClient([{ calls: [call("1", "search", { query: "x", docs: true })] }]);
  const chat = Engine.newChat();
  const events = [];
  e = engine(client, host, events);
  setTimeout(() => e.stop(), 20);
  await e.ask(chat, "go");
  assert.equal(chat.messages.find((m) => m.role === "tool").content, TEXTS.stoppedRunning);
  assert.ok(events.some((ev) => ev.type === "stopped"));

  let finished = false;
  const slowEdit = fakeHost({ tools: { edit_file: () => new Promise((r) => setTimeout(() => { finished = true; r({ output: "Edited a.", summary: "edit" }); }, 40)) } });
  const edits = fakeClient([{ calls: [call("1", "edit_file", { path: "a", old_text: "x", new_text: "y" })] }]);
  const other = Engine.newChat();
  const e2 = engine(edits, slowEdit);
  setTimeout(() => e2.stop(), 10);
  await e2.ask(other, "go");
  assert.ok(finished);
  assert.equal(other.messages.find((m) => m.role === "tool").content, "Edited a.");
});

test("one reply's results have a total size limit: past it, its other reads wait for the next step", async () => {
  const host = fakeHost({ tools: { read_file: () => ({ output: "x".repeat(39_000), summary: "read" }) } });
  const reads = ["a", "b", "c", "d", "e", "f"].map((p, i) => call(String(i), "read_file", { path: p }));
  const client = fakeClient([{ calls: reads }, { content: "done" }]);
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "read them all");
  const results = chat.messages.filter((m) => m.role === "tool").map((m) => m.content === TEXTS.notRunFull ? "waits" : "read");
  assert.deepEqual(results, ["read", "read", "read", "waits", "waits", "waits"]);
  assert.ok(JSON.stringify(client.sent[1]).length < 140_000, "the next request stays bounded");
});

test("Resume after a stop during a step asks for the stopped step again, not just to carry on", async () => {
  let e;
  const host = fakeHost({ tools: { read_file: () => new Promise(() => {}) } });
  const client = fakeClient([{ calls: [call("1", "read_file", { path: "a" })] }, { content: "carried on" }]);
  const chat = Engine.newChat();
  e = engine(client, host);
  setTimeout(() => e.stop(), 20);
  await e.ask(chat, "go");
  await e.resume(chat);
  assert.match(client.sent[1].at(-1).content, /run again whatever was stopped/);
});

test("compaction doesn't run when what it could summarise is a sliver", async () => {
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "hi", meta: { typed: "hi" } }, { role: "assistant", content: "hello" });
  const client = fakeClient([{ content: "answer" }]);
  const events = [];
  await engine(client, fakeHost(), events, { compactAt: 30_000 }).ask(chat, "z".repeat(140_000));
  assert.ok(!events.some((x) => x.type === "compacting"), "no request spent summarising two short messages");
  assert.equal(client.sent.length, 1);
});

test("results from a task's last two steps stay whole, so reading spread over two steps survives", () => {
  const chat = Engine.newChat();
  const big = "y".repeat(60_000);
  chat.messages.push({ role: "user", content: "read them all", meta: { typed: "x" } });
  for (const step of ["s1", "s2", "s3"]) {
    chat.messages.push({ role: "assistant", content: "", tool_calls: [readCall(step + "a"), readCall(step + "b")] },
      { role: "tool", tool_call_id: step + "a", content: big, meta: { summary: step + "a" } },
      { role: "tool", tool_call_id: step + "b", content: big, meta: { summary: step + "b" } });
  }
  trim(chat, 20_000);
  assert.deepEqual(chat.messages.filter((m) => m.meta?.stub).map((m) => m.meta.summary), ["s1a", "s1b"]);
});

test("this task's results stay whole up to twice the compaction limit; earlier tasks' are cut past the budget", () => {
  const chat = Engine.newChat();
  const big = "y".repeat(80_000); // 20k tokens each
  const task = (/** @type {string} */ name, /** @type {number} */ steps) => {
    chat.messages.push({ role: "user", content: name, meta: { typed: name } });
    for (let i = 0; i < steps; i++) {
      chat.messages.push({ role: "assistant", content: "", tool_calls: [readCall(name + i)] },
        { role: "tool", tool_call_id: name + i, content: big, meta: { summary: name + i } });
    }
  };
  task("old", 2);
  task("now", 9); // 180k tokens: past the 30k budget, under the 200k ceiling (it was cut at 150k before)
  trim(chat, 100_000);
  assert.deepEqual(chat.messages.filter((m) => m.meta?.stub).map((m) => m.meta.summary), ["old0", "old1"]);
  task("runaway", 0);
  for (let i = 0; i < 12; i++) {
    chat.messages.push({ role: "assistant", content: "", tool_calls: [readCall("r" + i)] },
      { role: "tool", tool_call_id: "r" + i, content: big, meta: { summary: "r" + i } });
  }
  trim(chat, 100_000); // 240k tokens in this task: the oldest go, the newest 200k stay
  assert.deepEqual(chat.messages.filter((m) => m.meta?.stub && m.meta.summary.startsWith("r")).map((m) => m.meta.summary), ["r0", "r1"]);
});

test("a message queued while it works keeps its selection, and goes as the next message if no step comes", async () => {
  let e;
  const events = [];
  const client = fakeClient([(req) => { e.steer("also explain this", { context: "(Selected in a.js, lines 1–2:)", chips: ["a.js:1–2"] }); return { content: "first answer" }; }]);
  const chat = Engine.newChat();
  e = engine(client, fakeHost(), events);
  await e.ask(chat, "explain that");
  const unsent = events.find((x) => x.type === "steer-unsent");
  assert.equal(unsent.send, true, "no next step came, so it's sent as the next message");
  assert.equal(unsent.text, "also explain this");
  assert.equal(unsent.context, "(Selected in a.js, lines 1–2:)");
  assert.deepEqual(unsent.chips, ["a.js:1–2"]);
});

test("/compact summarises the whole chat now, small or not, with what you asked it to keep; then nothing's left to do", async () => {
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "rename priceOf", meta: { typed: "rename priceOf" } }, { role: "assistant", content: "Done." });
  const client = fakeClient([(req) => {
    assert.ok(!req.tools, "a summary request has no tools");
    assert.ok(req.messages[1].content.endsWith(TEXTS.compactionFocus("the API names")));
    return { content: "SUMMARY" };
  }, { content: "next answer" }]);
  const events = [];
  const e = engine(client, fakeHost(), events);
  assert.equal(await e.compactNow(chat, "the API names"), "done");
  assert.deepEqual(chat.compaction, { through: 2, summary: "SUMMARY" });
  assert.equal(client.sent.length, 1, "no reply loop after it");
  assert.equal(await e.compactNow(chat), "nothing", "nothing new since: no request");
  assert.equal(client.sent.length, 1);
  await e.ask(chat, "go on");
  assert.deepEqual(client.sent[1].slice(1, 3), [{ role: "user", content: TEXTS.compaction }, { role: "assistant", content: "SUMMARY" }]);
  assert.equal(client.sent[1].length, 4, "the summary, then your new message");
  assert.match(client.sent[1][3].content, /go on$/);
  assert.ok(events.some((x) => x.type === "busy" && x.busy === false));
});

test("/compact that fails leaves the chat as it was", async () => {
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "hi", meta: { typed: "hi" } }, { role: "assistant", content: "hello" });
  const client = fakeClient([() => { throw new GatewayError("The gateway answered HTTP 500.", { status: 500, retryable: false }); }]);
  const events = [];
  assert.equal(await engine(client, fakeHost(), events).compactNow(chat), "failed");
  assert.equal(chat.compaction, null);
  assert.ok(events.some((x) => x.type === "compaction-failed"));
});

test("/fork copies the chat to carry on in: its own id and title, the same history, the original untouched", () => {
  const chat = Engine.newChat();
  chat.title = "Fix the cart";
  chat.model = "model-b";
  chat.messages.push({ role: "user", content: "fix it", meta: { typed: "fix it" } }, { role: "assistant", content: "Fixed." });
  chat.compaction = { through: 0, summary: "S" };
  const copy = Engine.fork(chat);
  assert.notEqual(copy.id, chat.id);
  assert.equal(copy.title, "Fix the cart (fork)");
  assert.equal(copy.titleSource, "user", "not renamed automatically");
  assert.deepEqual(copy.messages, chat.messages);
  assert.equal(copy.model, "model-b");
  assert.deepEqual(copy.forkedFrom, { id: chat.id, title: "Fix the cart" });
  copy.messages.push({ role: "user", content: "more" });
  copy.compaction.summary = "changed";
  assert.equal(chat.messages.length, 2, "a deep copy");
  assert.equal(chat.compaction.summary, "S");
  assert.equal(Engine.fork(copy).title, "Fix the cart (fork)", "a fork of a fork isn't (fork) (fork)");
});

test("several edits in a reply: every file's problems check waits for the end of them, and goes with its last edit that ran", async () => {
  const seen = [];
  const host = fakeHost();
  host.runTool = async (name, args, ctx) => {
    seen.push([name, args.path, ctx.edit]);
    if (args.old_text === "bad") return { output: "Error: old_text wasn't found", summary: "x", failed: true };
    return { output: `${name} ok`, summary: "Edited" };
  };
  host.settleEdits = async (group) => group === "e1" ? [{ path: "src/a.js", text: "\nNew problems in src/a.js", summary: " · 1 new problem" },
    { path: "src/b.js", text: "\nNew problems in src/b.js", summary: " · 2 new problems" }] : [];
  const edit = (id, p, old) => call(id, "edit_file", { path: p, old_text: old, new_text: "y" });
  const client = fakeClient([
    { calls: [edit("e1", "src/a.js", "1"), edit("e2", "src\\A.js", "2"), edit("e3", "src/b.js", "3"), edit("e4", "./src/a.js", "bad")] },
    { content: "ok" },
  ]);
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "edit");
  assert.deepEqual(seen.map(([, p, hint]) => [p, hint]), [
    ["src/a.js", { group: "e1", more: true }], ["src\\A.js", { group: "e1", more: true }],
    ["src/b.js", { group: "e1", more: true }], ["./src/a.js", { group: "e1", more: true }]]);
  // e4 failed: a.js's waiting check goes with its last edit that ran (e2); b.js's goes with its own.
  const e2 = chat.messages.find((m) => m.tool_call_id === "e2");
  assert.match(e2.content, /New problems in src\/a\.js$/);
  assert.equal(e2.meta.summary, "Edited · 1 new problem");
  const e3 = chat.messages.find((m) => m.tool_call_id === "e3");
  assert.match(e3.content, /New problems in src\/b\.js$/);
  assert.equal(e3.meta.summary, "Edited · 2 new problems");
  assert.ok(!/New problems/.test(chat.messages.find((m) => m.tool_call_id === "e1").content), "said once a file, not after each of its edits");

  // An edit by itself in a reply is checked at once, as ever.
  seen.length = 0;
  await engine(fakeClient([{ calls: [edit("s1", "src/a.js", "1"), call("r", "read_file", { path: "src/a.js" })] }, { content: "ok" }]), host).ask(Engine.newChat(), "edit");
  assert.deepEqual(seen[0][2], { group: "s1", more: false });
});

test("a reply's calls all run, reads and changes alike, up to a guard no task meets (50)", async () => {
  const reads = (n, from = 0) => Array.from({ length: n }, (_, i) => call(`r${from + i}`, "read_file", { path: `f${from + i}.js` }));
  const edits = (n) => Array.from({ length: n }, (_, i) => call(`e${i}`, "edit_file", { path: `g${i}.js`, old_text: "a", new_text: "b" }));
  const run = async (calls) => {
    const host = fakeHost();
    await engine(fakeClient([{ calls }, { content: "ok" }]), host).ask(Engine.newChat(), "go");
    return host.ran.length;
  };
  assert.equal(await run(reads(12)), 12);
  assert.equal(await run(edits(20)), 20, "a refactor's twenty edits run in one step");
  assert.equal(await run([...reads(6), ...edits(15), ...reads(4, 10)]), 25, "mixed, in the order sent");
  assert.equal(await run(edits(50)), 50);
  assert.equal(await run(edits(53)), 50, "past the guard, the rest are refused");
  const chat = Engine.newChat();
  await engine(fakeClient([{ calls: edits(52) }, { content: "ok" }]), fakeHost()).ask(chat, "go");
  assert.equal(chat.messages.find((m) => m.tool_call_id === "e49").meta.failed, false, "the fiftieth ran");
  for (const id of ["e50", "e51"]) assert.match(chat.messages.find((m) => m.tool_call_id === id).content, /^Not run: Solder runs up to 50 calls from one reply\. Send it again/);
  // A change that fails doesn't stop the changes to other files.
  const stops = fakeHost();
  const run3 = stops.runTool;
  stops.runTool = async (name, args, ctx) => args.path === "g2.js" ? { output: "Error: no match", summary: "failed", failed: true } : run3.call(stops, name, args, ctx);
  const halted = Engine.newChat();
  await engine(fakeClient([{ calls: edits(20) }, { content: "ok" }]), stops).ask(halted, "go");
  assert.equal(halted.messages.filter((m) => m.role === "tool" && !m.meta.failed).length, 19, "one of twenty missed, and the other nineteen files were still changed");
  assert.equal(halted.messages.filter((m) => m.role === "tool" && /^Not run/.test(m.content)).length, 0);
});

test("argument problems: every missing one at once, and ones a tool doesn't take are named", async () => {
  const chat = Engine.newChat();
  const host = fakeHost();
  const client = fakeClient([
    { calls: [call("x1", "edit_file", { target_file: "a.js", before: "a", after: "b" }), call("x2", "read_file", { path: "a.js", offset: 3 })] },
    { calls: [call("x3", "read_file", { path: "a.js", offset: 3, limit: 9 })] },
    { content: "ok" },
  ]);
  await engine(client, host).ask(chat, "go");
  const text = (id) => chat.messages.find((m) => m.tool_call_id === id).content;
  assert.equal(text("x1"), "edit_file needs path, old_text and new_text; it wasn't run. It doesn't take target_file, before and after.");
  assert.match(text("x3"), /read_file ok\n\n\(read_file doesn't take offset and limit, so they were left out\.\)$/);
  assert.match(text("x2"), /\(read_file doesn't take offset, so it was left out\.\)$/);
  assert.deepEqual(host.ran.map(([name]) => name), ["read_file", "read_file"], "the edit didn't run");
});

test("a call's small slips are forgiven on the Tool lane as on the Assist lane: other agents' argument names, a trailing comma, a Windows path", async () => {
  const chat = Engine.newChat();
  const host = fakeHost();
  const client = fakeClient([
    { calls: [
      call("a1", "edit_file", { file_path: "a.js", old_string: "a", new_string: "b" }),
      { id: "a2", name: "read_file", arguments: '{"path": "src/app.js", "start_line": 3,}' },
      { id: "a3", name: "read_file", arguments: String.raw`{"path": "C:\Scripts\Deploy\win.ps1"}` },
      { id: "a4", name: "write_file", arguments: '{"path": "notes.txt", "content": "line one\nline two"}' },
      call("a5", "search", { query: "oldName", pattern: "*.js" }),
      call("a6", "edit_file", { path: "b.js", file_path: "ignored.js", old_text: "a", new_text: "b" }),
    ] },
    { calls: [{ id: "a7", name: "read_file", arguments: '{"path": ' }] },
    { content: "ok" },
  ]);
  await engine(client, host).ask(chat, "go");
  const ran = Object.fromEntries(host.ran.map(([name, args], n) => [`a${n + 1}`, [name, args]]));
  assert.deepEqual(ran.a1, ["edit_file", { path: "a.js", old_text: "a", new_text: "b" }]);
  assert.deepEqual(ran.a2, ["read_file", { path: "src/app.js", start_line: 3 }], "a trailing comma");
  assert.deepEqual(ran.a3, ["read_file", { path: "C:\\Scripts\\Deploy\\win.ps1" }], "a Windows path with single backslashes");
  assert.deepEqual(ran.a4, ["write_file", { path: "notes.txt", content: "line one\nline two" }], "a real line break inside a string");
  assert.deepEqual(ran.a5, ["search", { query: "oldName", glob: "*.js" }], "an alias goes to the argument that's missing");
  assert.equal(ran.a6[1].path, "b.js", "the tool's own name wins when both are given");
  assert.match(chat.messages.find((m) => m.tool_call_id === "a6").content, /doesn't take file_path, so it was left out/);
  assert.equal(host.ran.length, 6);
  assert.equal(chat.messages.find((m) => m.tool_call_id === "a7").meta.failed, true, "what can't be read at all is still refused");
  // What's sent back to the model is the call as it wrote it (a provider may check it against its own record).
  assert.equal(chat.messages.find((m) => m.tool_calls)?.tool_calls[1].function.arguments, '{"path": "src/app.js", "start_line": 3,}');
});

test("a failed summary isn't asked for again before every step of the same task", async () => {
  const chat = Engine.newChat();
  for (let i = 0; i < 6; i++) chat.messages.push({ role: "user", content: "q".repeat(4000), meta: { typed: "q" } }, { role: "assistant", content: "a" });
  const client = fakeClient([new GatewayError("bad", { status: 400 }), { calls: [call("r1", "read_file", { path: "a.js" })] },
    { calls: [call("r2", "read_file", { path: "b.js" })] }, { content: "answer" }]);
  await engine(client, fakeHost(), [], { compactAt: 5000 }).ask(chat, "my new question");
  assert.equal(client.sent.filter((messages) => messages[0].content === TEXTS.compactionSystem).length, 1);
  assert.equal(chat.messages.at(-1).content, "answer");
});

test("Resume's \"carry on\" keeps the task's results protected (it's the same task)", () => {
  const big = "x".repeat(80_000);
  const chat = Engine.newChat();
  chat.messages.push(
    { role: "user", content: "do the thing", meta: { typed: "do the thing" } },
    { role: "assistant", content: "", tool_calls: [{ id: "r1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } }] },
    { role: "tool", tool_call_id: "r1", content: big, meta: { name: "read_file", summary: "Read a.js" } },
    { role: "assistant", content: "", tool_calls: [{ id: "r2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"b.js\"}" } }] },
    { role: "tool", tool_call_id: "r2", content: big, meta: { name: "read_file", summary: "Read b.js" } },
    { role: "assistant", content: "I read them." },
    { role: "user", content: "carry on", meta: { typed: "Carry on", resume: true } },
    { role: "assistant", content: "", tool_calls: [{ id: "r3", type: "function", function: { name: "read_file", arguments: "{\"path\":\"c.js\"}" } }] },
    { role: "tool", tool_call_id: "r3", content: "small", meta: { name: "read_file", summary: "Read c.js" } });
  trim(chat, 100_000);
  assert.ok(!chat.messages[2].meta.stub && !chat.messages[4].meta.stub, "the reads before the carry-on are this task's, and stay whole");
});

test("where the tokens went: every request's prompt tokens shared out by kind, side requests apart, repeat reads counted", async () => {
  const { breakdown, repeatReads, tokenReport } = require("../src/engine.js");
  const file = "x".repeat(4000);
  const signature = { google: { thought_signature: "S".repeat(400) } };
  const usage = (prompt, out) => ({ prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out, completion_tokens_details: { reasoning_tokens: 5 } });
  const client = fakeClient([
    { calls: [{ ...call("a", "read_file", { path: "src/a.js" }), extra: signature }], usage: usage(100, 20) },
    { calls: [call("b", "read_file", { path: ".\\SRC\\a.js", start_line: 3, end_line: 9 }), call("c", "read_file", { path: "src/b.js" })], usage: usage(1200, 20) },
    { calls: [call("d", "edit_file", { path: "src/a.js", old_text: "x", new_text: "y" })], usage: usage(2400, 20) },
    { calls: [call("e", "read_file", { path: "src/a.js" })], usage: usage(2500, 20) },
    { content: "Done.", usage: usage(3600, 30) },
    { content: "A title", usage: usage(40, 4) },
  ]);
  const host = fakeHost({ tools: {
    read_file: (args) => ({ output: file, summary: args.start_line ? "Read src/a.js · lines 3–9 of 120" : "Read · 120 lines", ...(args.path === "src/b.js" ? { keep: "KEEP".repeat(50) } : {}) }),
    edit_file: () => ({ output: "Edited.", summary: "Edited src/a.js" }),
  } });
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "fix a");
  await new Promise((resolve) => setTimeout(resolve, 20)); // the title, on its own
  const u = chat.usage;
  assert.deepEqual([u.requests, u.prompt, u.output, u.thinking, u.side], [5, 9800, 110, 25, 44]);
  assert.equal(u.tokens, 9800 + 110 + 44);
  assert.ok(Math.abs(Object.values(u.by).reduce((sum, x) => sum + x, 0) - 9800) < 1e-6, "every prompt token is attributed to something");
  assert.ok(u.by.results > u.by.system && u.by.results > 0.8 * 9800 * 0.5, "the re-sent results are the big part");
  assert.ok(u.by.signatures > 0 && u.by.kept > 0 && u.by.calls > 0 && u.by.user > 0 && u.by.tools > 0);

  const now = breakdown(chat, "SYSTEM", [{ type: "function" }]);
  assert.equal(now.system, 6);
  // e read all of a again, so the two earlier copies of it (a whole, b its lines 3–9) were cut: b.js and e are whole.
  assert.equal(now.results, 2 * 4000 + "Edited.".length + 2); // and the blank line before what's kept
  assert.deepEqual(["a", "b", "c", "e"].map((id) => !!chat.messages.find((m) => m.tool_call_id === id).meta.superseded), [true, true, false, false]);
  assert.equal(now.kept, 200);
  assert.equal(now.signatures, JSON.stringify(signature).length);

  // b re-read lines of a that were still whole in the chat; e read a again after an edit (fair); c was new.
  // 4,000 characters at this chat's token ratio (which goes by the size of what was sent, the tools' definitions included,
  // so it isn't a number to write down here: it moved every time a tool's description did).
  const again = repeatReads(chat);
  assert.deepEqual({ ...again, againTokens: 0 }, { reads: 4, again: 1, againTokens: 0, afterCut: 0 });
  assert.equal(again.againTokens, Math.round(1000 * (chat.tokenRatio || 1)));
  // (a copy cut because it was read again was whole when that happened: it still counts as a repeat.)
  delete chat.messages.find((m) => m.tool_call_id === "a").meta.superseded; // cut for space instead, before b read it again
  assert.deepEqual(repeatReads(chat), { reads: 4, again: 0, againTokens: 0, afterCut: 1 });

  const report = tokenReport(chat, "SYSTEM", [{ type: "function" }]).join("\n");
  assert.match(report, /5 requests · 9,800 in · 110 out \(25 of it thinking\) · 44 on summaries and titles/);
  assert.match(report, /tool results\s+[\d,]+\s+\d+%/);
  assert.match(report, /The next request as it stands, about [\d,]+ tokens:/);
  assert.match(report, /Results in the chat: 3 whole, 2 cut to stand-ins/);
  assert.match(report, /Reads: 4 · none repeated while the first was still in the chat · 1 again after the first read was cut\./);
  assert.doesNotMatch(report, /src|a\.js|xxxx/, "numbers only: no paths, no text");
  // An older chat: nothing recorded by kind.
  assert.match(tokenReport({ ...Engine.newChat(), usage: { tokens: 5000 } }, "S", []).join("\n"), /not recorded \(its 5,000 tokens/);
});

test("at the step limit: no nudge, the turn ends paused, and Resume says there's a fresh allowance", async () => {
  // It wraps up as told at the limit, with work left: not nudged (you're asked instead), and paused.
  const client = fakeClient([
    { calls: [call("r1", "read_file", { path: "a.js" })] },
    { calls: [call("r2", "read_file", { path: "b.js" })] },
    { content: "A is fixed; B is still to do." },
    { content: "A title" }, // the chat's title, asked for after its first answer
    (req) => {
      assert.equal(req.messages.at(-1).content.split("\n\n").pop(), TEXTS.resumeLimit(2));
      return { content: "Carrying on with B." };
    },
  ]);
  const events = [];
  const chat = Engine.newChat();
  const e = engine(client, fakeHost(), events, { maxRounds: 2 });
  await e.ask(chat, "fix a and b");
  await new Promise((resolve) => setTimeout(resolve, 10)); // the title, on its own
  assert.ok(!chat.messages.some((m) => m.meta?.nudge), "no nudge at the limit");
  assert.equal(events.filter((x) => x.type === "done").at(-1).limit, 2, "it ends paused at the limit");
  assert.equal(chat.limitHit, true);
  await e.resume(chat);
  assert.ok(chat.messages.some((m) => m.meta?.typed === "Carry on" && m.content.endsWith(TEXTS.resumeLimit(2))), "Resume's note says the allowance is reset");
  assert.ok(!events.some((x) => x.type === "error"), "a fresh allowance: no errors");
  assert.equal(chat.limitHit, undefined);
  // A new message after a pause starts afresh: nothing about the limit.
  chat.limitHit = true;
  const fresh = fakeClient([{ content: "ok" }]);
  await engine(fresh, fakeHost(), [], { maxRounds: 2 }).ask(chat, "something else");
  assert.equal(chat.limitHit, undefined);

  // It makes calls anyway after the last allowed reply: those are refused, and Resume still says the allowance is reset.
  const pushy = fakeClient([
    { calls: [call("1", "problems", {})] }, { calls: [call("2", "problems", { path: "a" })] }, { calls: [call("3", "problems", { path: "b" })] },
    (req) => { assert.equal(req.messages.at(-1).content.split("\n\n").pop(), TEXTS.resumeLimit(2)); return { content: "done" }; },
  ]);
  const other = Engine.newChat();
  const p = engine(pushy, fakeHost(), [], { maxRounds: 2 });
  await p.ask(other, "go");
  assert.equal(other.messages.filter((m) => m.role === "tool").at(-1).content, TEXTS.notRunLimit);
  await p.resume(other);
  assert.equal(other.messages.at(-1).content, "done");
});

test("Resume never summarises the task it resumes, however big: only the turns before it", async () => {
  const big = "x".repeat(60_000);
  const read = (id) => [{ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{\"path\":\"big.log\"}" } }] },
    { role: "tool", tool_call_id: id, content: big, meta: { name: "read_file", summary: "Read big.log" } }];
  // One turn, far past the limit, paused: Resume carries on with everything it read.
  const single = Engine.newChat();
  single.messages.push({ role: "user", content: "read all of big.log", meta: { typed: "read all of big.log" } }, ...read("r1"), ...read("r2"), ...read("r3"));
  const client = fakeClient([{ content: "Here's what it says." }]);
  await engine(client, fakeHost(), [], { compactAt: 30_000 }).resume(single);
  assert.equal(single.compaction, null, "nothing was summarised");
  assert.ok(!client.sent.some((messages) => String(messages.at(-1).content).startsWith(TEXTS.compactionTranscript)), "no summary was asked for");
  assert.ok(client.sent[0].some((m) => m.role === "tool" && m.content === big), "what it read is still there");
  // With an earlier turn: that one is summarised, the resumed task is kept whole.
  const two = Engine.newChat();
  two.messages.push({ role: "user", content: "earlier " + "e".repeat(80_000), meta: { typed: "earlier" } }, { role: "assistant", content: "earlier answer" },
    { role: "user", content: "read all of big.log", meta: { typed: "read all of big.log" } }, ...read("r1"), ...read("r2"));
  const second = fakeClient([{ content: "SUMMARY" }, { content: "Done." }]);
  await engine(second, fakeHost(), [], { compactAt: 30_000 }).resume(two);
  assert.equal(two.compaction?.through, 2, "summarised up to the task's own message, not past it");
  assert.ok(second.sent[1].some((m) => m.role === "tool" && m.content === big), "the task's reads go on whole");
});

test("a message queued while a reply fails isn't sent by itself: it goes back to you, and the error stays to act on", async () => {
  const events = [];
  /** @type {any} */
  let e;
  const client = fakeClient([
    () => ({ calls: [call("1", "read_file", { path: "a.js" })] }),
    () => { e.steer("also look at b.js"); return Object.assign(new GatewayError("The allowance is used up.", { status: 429 }), { exhausted: true }); },
  ]);
  e = engine(client, fakeHost(), events);
  const chat = Engine.newChat();
  await e.ask(chat, "read a.js");
  const unsent = events.find((event) => event.type === "steer-unsent");
  assert.equal(events.some((event) => event.type === "error"), true);
  assert.deepEqual([unsent?.text, unsent?.send], ["also look at b.js", false], "not sent at once into the same failure");
  // A reply that just ends (no failure, no Stop) still sends it as the next message.
  const calm = [];
  /** @type {any} */
  let e2;
  e2 = engine(fakeClient([() => { e2.steer("and b.js"); return { content: "Done." }; }]), fakeHost(), calm);
  await e2.ask(Engine.newChat(), "read a.js");
  assert.equal(calm.find((event) => event.type === "steer-unsent")?.send, true);
});

test("read-only mode turned on while a reply's calls run stops the changes still to come, and one waiting for your Allow", async () => {
  let readOnly = false;
  const host = fakeHost({ tools: { read_file: () => { readOnly = true; return { output: "text", summary: "read" }; } } });
  const client = fakeClient([
    { calls: [call("1", "read_file", { path: "a.js" }), call("2", "write_file", { path: "b.js", content: "x" })] },
    { content: "Couldn't." },
  ]);
  const e = new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30, readOnly }), onEvent() {} });
  const chat = Engine.newChat();
  await e.ask(chat, "read then write");
  assert.deepEqual(host.ran.map(([name]) => name), ["read_file"], "the write that followed never ran");
  assert.equal(chat.messages.find((m) => m.tool_call_id === "2")?.content, TEXTS.readOnly);

  // Asked about first (outside the workspace), and read-only mode arrives before you click Allow.
  let later = false;
  const asking = fakeHost();
  /** @type {any} */
  let e2;
  e2 = new Engine({ client: fakeClient([{ calls: [call("1", "write_file", { path: "C:\\out.txt", content: "x" })] }, { content: "Couldn't." }]), host: asking, retryDelays: [0, 0],
    now: () => new Date(2026, 10, 4, 14, 5), settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30, readOnly: later }),
    onEvent: (event) => { if (event.type === "approval") { later = true; setImmediate(() => e2.decide(event.id, { decision: "allow" })); } } });
  const second = Engine.newChat();
  await e2.ask(second, "write outside");
  assert.deepEqual(asking.ran, [], "Allow doesn't run it once read-only mode is on");
  assert.equal(second.messages.find((m) => m.tool_call_id === "1")?.content, TEXTS.readOnly);
});

test("a file read again in a task: the older copy is cut to a line that points at the newer one, and nothing else is", async () => {
  const { supersedeReads } = require("../src/engine.js");
  const body = (/** @type {string} */ mark) => mark.repeat(3000);
  const reads = [];
  const host = fakeHost({ tools: {
    read_file: (args) => {
      reads.push(args);
      if (args.path === "skill.md") return { output: body("s"), summary: "Read the skill", keep: "KEPT" };
      if (args.path === "small.js") return { output: "tiny", summary: "Read small.js · 1 line" };
      return { output: body(String(reads.length)), summary: args.start_line ? `Read ${args.path} · lines ${args.start_line}–${args.end_line} of 400` : `Read ${args.path} · 400 lines` };
    },
    edit_file: () => ({ output: "Edited.", summary: "Edited a.js" }),
  } });
  const client = fakeClient([
    { calls: [call("1", "read_file", { path: "a.js", start_line: 10, end_line: 50 }), call("2", "read_file", { path: "b.js" }), call("3", "read_file", { path: "skill.md" }), call("4", "read_file", { path: "small.js" })] },
    { calls: [call("5", "read_file", { path: "a.js", start_line: 40, end_line: 90 })] }, // overlaps the first, doesn't cover it
    { calls: [call("6", "edit_file", { path: "a.js", old_text: "x", new_text: "y" })] },
    { calls: [call("7", "read_file", { path: "a.js" }), call("8", "read_file", { path: "skill.md" }), call("9", "read_file", { path: "small.js" })] }, // all of a again
    { content: "Done." },
  ]);
  const chat = Engine.newChat();
  await engine(client, host).ask(chat, "work on a");
  const of = (/** @type {string} */ id) => chat.messages.find((m) => m.tool_call_id === id);
  assert.deepEqual(["1", "2", "3", "4", "5", "7", "8", "9"].map((id) => !!of(id).meta.superseded), [true, false, false, false, true, false, false, false],
    "both partial reads of a.js went once all of it was read again; b.js, the skill (it carries what's kept) and the tiny file stay");
  // What the model was sent at each step: an overlap that doesn't cover leaves the older read alone.
  const sent = (/** @type {number} */ step, /** @type {string} */ id) => client.sent[step].find((m) => m.tool_call_id === id)?.content;
  assert.equal(sent(2, "1"), body("1"), "after the second read (lines 40–90), the first (10–50) is still whole");
  assert.equal(sent(4, "1"), TEXTS.superseded("Read a.js · lines 10–50 of 400"));
  assert.equal(sent(4, "5"), TEXTS.superseded("Read a.js · lines 40–90 of 400"));
  assert.equal(sent(4, "7"), body("6"), "the newer copy (the sixth read) is whole");
  assert.doesNotMatch(TEXTS.superseded("x"), /read it again/i, "it doesn't send the model back to read");
  assert.equal(supersedeReads(chat), 0, "nothing more to cut the second time round");

  // Another task re-reading b.js supersedes the stale earlier-turn copy immediately.
  const later = fakeClient([{ calls: [call("10", "read_file", { path: "b.js" })] }, { content: "Done." }]);
  await engine(later, host).ask(chat, "now look at b");
  assert.equal(!!of("2").meta.superseded, true, "stale earlier-turn read of b.js is superseded by the fresh copy");

  // A newer read that came back capped (its middle left out) doesn't hold every line it names: the older stays.
  const capped = Engine.newChat();
  let n = 0;
  const big = fakeHost({ tools: { read_file: () => ({ output: (++n === 1 ? "a" : "b").repeat(n === 1 ? 3000 : 50_000), summary: "Read c.js · 9,000 lines" }) } });
  await engine(fakeClient([{ calls: [call("1", "read_file", { path: "c.js" })] }, { calls: [call("2", "read_file", { path: "./c.js" })] }, { content: "Done." }]), big).ask(capped, "read c twice");
  assert.equal(!!capped.messages.find((m) => m.tool_call_id === "1").meta.superseded, false);
});

test("looks next to each other in a reply run a few at a time; their results stay in the order asked, and a change waits its turn", async () => {
  /** A host whose tools take a while, and which records what ran beside what. */
  const slowHost = (/** @type {Record<string, number>} */ delays = {}, /** @type {Set<string>} */ failing = new Set()) => {
    const host = fakeHost();
    let running = 0;
    const log = { most: 0, order: /** @type {string[]} */ ([]), during: /** @type {Record<string, string[]>} */ ({}) };
    const active = new Set();
    host.runTool = async (name, args) => {
      const id = String(args.path || args.query || args.glob || name);
      host.ran.push([name, args]);
      log.order.push("start " + id);
      log.during[id] = [...active];
      active.add(id);
      running++;
      log.most = Math.max(log.most, running);
      await new Promise((resolve) => setTimeout(resolve, delays[id] ?? 20));
      running--;
      active.delete(id);
      log.order.push("end " + id);
      return failing.has(id) ? { output: "Error: gone", summary: "failed", failed: true } : { output: `${id} ok`, summary: `${name} done` };
    };
    return Object.assign(host, { log });
  };
  const read = (/** @type {string} */ file) => call("c-" + file, "read_file", { path: file });
  const ids = (/** @type {any} */ chat) => chat.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);

  // Sixteen reads: eight at a time, never more; the first asked takes longest, and is still answered first.
  let host = slowHost({ "f0.js": 60 });
  let chat = Engine.newChat();
  await engine(fakeClient([{ calls: Array.from({ length: 16 }, (_, i) => read(`f${i}.js`)) }, { content: "ok" }]), host).ask(chat, "go");
  assert.equal(host.log.most, 8);
  assert.deepEqual(host.log.order.slice(0, 8), Array.from({ length: 8 }, (_, i) => `start f${i}.js`), "started in the order asked");
  assert.deepEqual(ids(chat), Array.from({ length: 16 }, (_, i) => `c-f${i}.js`), "answered in the order asked");
  assert.equal(chat.messages.filter((m) => m.role === "tool" && !m.meta.failed).length, 16);

  // A change between reads: nothing after it starts until it's done, and it doesn't start until the reads before it are.
  host = slowHost();
  chat = Engine.newChat();
  await engine(fakeClient([{ calls: [read("a.js"), read("b.js"), call("e1", "edit_file", { path: "a.js", old_text: "x", new_text: "y" }), read("c.js"), read("d.js")] }, { content: "ok" }]), host).ask(chat, "go");
  const order = host.log.order;
  assert.ok(order.indexOf("end b.js") < order.indexOf("start a.js", 1) || order.filter((line) => line === "start a.js").length === 2);
  const editStart = order.lastIndexOf("start a.js");
  assert.ok(order.indexOf("end a.js") < editStart && order.indexOf("end b.js") < editStart, "the edit waited for the reads before it");
  assert.ok(order.lastIndexOf("end a.js") < order.indexOf("start c.js"), "and the reads after it waited for the edit");
  assert.deepEqual(host.log.during["d.js"], ["c.js"], "which then ran side by side");
  assert.deepEqual(ids(chat), ["c-a.js", "c-b.js", "e1", "c-c.js", "c-d.js"]);

  // A read that fails doesn't stop the ones beside it; nor does a change that fails stop the reads after it.
  host = slowHost({}, new Set(["b.js"]));
  chat = Engine.newChat();
  await engine(fakeClient([{ calls: [read("a.js"), read("b.js"), read("c.js")] }, { content: "ok" }]), host).ask(chat, "go");
  assert.deepEqual(chat.messages.filter((m) => m.role === "tool").map((m) => m.meta.failed), [false, true, false]);
  host = slowHost();
  host.runTool = ((inner) => async (name, args) => name === "edit_file" ? (host.ran.push([name, args]), { output: "Error: no match", summary: "failed", failed: true }) : inner(name, args))(host.runTool);
  chat = Engine.newChat();
  await engine(fakeClient([{ calls: [call("e1", "edit_file", { path: "a.js", old_text: "x", new_text: "y" }), read("c.js"), read("d.js")] }, { content: "ok" }]), host).ask(chat, "go");
  assert.deepEqual(host.ran.map(([name]) => name), ["edit_file", "read_file", "read_file"], "the reads after a failed change still run");

  // The same read twice, and a call that has to be asked about, are never started ahead.
  host = slowHost();
  chat = Engine.newChat();
  await engine(fakeClient([{ calls: [read("a.js"), read("a.js"), read("b.js"), call("p1", "problems", { path: "a.js" }), read("c.js")] }, { content: "ok" }]), host).ask(chat, "go");
  assert.deepEqual(host.ran.map(([name, args]) => `${name} ${args.path}`), ["read_file a.js", "read_file b.js", "problems a.js", "read_file c.js"]);
  assert.match(chat.messages.find((m) => m.role === "tool" && /same call/.test(m.content)).content, /Not run again/);
  assert.deepEqual(host.log.during["a.js"], [], "problems ran by itself (it opens the file to have it checked)");
});

test("Stop while several looks run: each is answered, none is left without a result", async () => {
  const host = fakeHost();
  host.runTool = async (name, args) => { host.ran.push([name, args]); await new Promise((resolve) => setTimeout(resolve, 200)); return { output: "late", summary: "late" }; };
  const chat = Engine.newChat();
  const e = engine(fakeClient([{ calls: Array.from({ length: 10 }, (_, i) => call(`r${i}`, "read_file", { path: `f${i}.js` })) }, { content: "ok" }]), host);
  setTimeout(() => e.stop(), 30);
  await e.ask(chat, "go");
  const results = chat.messages.filter((m) => m.role === "tool");
  assert.equal(results.length, 10, "every call has its answer");
  assert.ok(results.every((m) => m.meta.failed && /stopped|Not run/i.test(m.content)), results.map((m) => m.content.slice(0, 30)).join(" | "));
  assert.ok(host.ran.length <= 8, "no more were started than run at once");
});

test("a turn's working time is kept on its first message: a Resume adds to it, and time waiting on your approval doesn't count", async () => {
  const slow = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const host = fakeHost();
  host.runTool = async (name, args) => { host.ran.push([name, args]); await slow(60); return { output: "ok", summary: "done" }; };
  const chat = Engine.newChat();
  const e = engine(fakeClient([{ calls: [call("r1", "read_file", { path: "a.js" })] }, { content: "first answer" }]), host);
  await e.ask(chat, "go");
  const first = chat.messages[0].meta.worked;
  assert.ok(first >= 55 && first < 2000, `worked ${first} ms`);
  // Resume is the same turn: its time adds to the same total.
  chat.messages.pop();
  const again = engine(fakeClient([{ calls: [call("r2", "read_file", { path: "b.js" })] }, { content: "done" }]), host);
  await again.resume(chat);
  assert.ok(chat.messages[0].meta.worked >= first + 55, `${chat.messages[0].meta.worked} after ${first}`);
  assert.equal(chat.messages.filter((m) => m.meta?.worked).length, 1, "kept once, on the turn's own message");
  // A new message is a new turn, with its own time.
  await engine(fakeClient([{ content: "quick" }]), host).ask(chat, "and this?");
  const second = chat.messages.findLast((m) => m.role === "user" && !m.meta?.resume);
  assert.ok((second.meta.worked || 0) < 500, "a quick turn's own time (none at all when it took under a millisecond)");

  // Waiting on an approval card isn't working.
  const asking = fakeHost({ approval: () => ({ decision: "allow" }) });
  asking.needsApproval = () => "outside";
  const waits = Engine.newChat();
  const waiting = new Engine({ client: fakeClient([{ calls: [call("w", "write_file", { path: "C:/outside/x.txt", content: "x" })] }, { content: "ok" }]), host: asking, retryDelays: [0, 0],
    now: () => new Date(2026, 10, 4, 14, 5), settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30 }),
    onEvent: (event) => { if (event.type === "approval") setTimeout(() => waiting.decide(event.id, { decision: "allow" }), 300); } });
  await waiting.ask(waits, "write it");
  assert.ok((waits.messages[0].meta.worked || 0) < 250, `the 300 ms you took to answer wasn't counted: ${waits.messages[0].meta.worked} ms`);

  // /compact on its own isn't a turn's work.
  const before = chat.messages[0].meta.worked;
  await engine(fakeClient([{ content: "SUMMARY" }]), host).compactNow(chat);
  assert.equal(chat.messages[0].meta.worked, before);
});

test("effort defaults to low (including legacy 'default'), and Tool-lane side calls send low too", async () => {
  assert.equal(effortOf(undefined), "low");
  assert.equal(effortOf("default"), "low");
  assert.equal(effortOf("low"), "low");
  assert.equal(effortOf("medium"), "medium");
  assert.equal(effortOf("high"), "high");
  assert.equal(effortOf("xhigh"), "xhigh");
  assert.equal(effortOf("extreme"), "low");

  const efforts = [];
  const client = {
    async reply(request) {
      efforts.push(request.effort);
      const isTitle = String(request.messages.at(-1)?.content || "").startsWith("Give a short title");
      return { content: isTitle ? "Short title" : "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, credits: null };
    },
  };
  const chat = Engine.newChat();
  const host = fakeHost();
  await engine(client, host, [], { effort: "default" }).ask(chat, "hi");
  await new Promise((r) => setTimeout(r, 20)); // let background _title run
  await engine(client, host, [], { effort: "high" }).compactNow(chat);
  assert.deepEqual(efforts, ["low", "low", "low"], "ask with legacy 'default', background title, and fallback compaction all send low");

  // Explicit medium/high on the chat still goes through on ask.
  const explicit = [];
  await engine({ async reply(request) { explicit.push(request.effort); return { content: "ok", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null }; } },
    host, [], { effort: "medium" }).ask(Engine.newChat(), "think");
  assert.equal(explicit[0], "medium");
});

test("cached_tokens and reasoning_tokens are tracked in usage, reply events, and tokenReport", async () => {
  const events = [];
  const client = fakeClient([
    { content: "one", usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 120 } } },
    { content: "two", usage: { prompt_tokens: 1500, completion_tokens: 100, total_tokens: 1600,
      cached_tokens: 900, completion_tokens_details: { reasoning_tokens: 40 } } },
  ]);
  const chat = Engine.newChat();
  chat.titleSource = "user"; // keep background _title from consuming the second scripted reply
  const e = engine(client, fakeHost(), events);
  await e.ask(chat, "first");
  await e.ask(chat, "second");
  const u = /** @type {any} */ (chat.usage);
  assert.equal(u.prompt, 2500);
  assert.equal(u.cached, 1500);
  assert.equal(u.output, 300);
  assert.equal(u.thinking, 160);
  const replies = events.filter((ev) => ev.type === "reply");
  assert.equal(replies[0].cached, 600);
  assert.equal(replies[0].thinking, 120);
  assert.equal(replies[1].cached, 900);
  assert.equal(replies[1].thinking, 40);
  const report = tokenReport(chat, "SYSTEM", []).join("\n");
  assert.match(report, /2,500 in \(1,500 cached, 60%\) · 300 out \(160 of it thinking\)/);
});

test("settleEdits inserts clean confirmation before any trailing keep block", async () => {
  const host = fakeHost({
    tools: {
      edit_file: (args) => ({ output: `Edited ${args.path}: replaced 1 line with 1, from line 1.`, summary: `Edited ${args.path}`, keep: "FOLDER RULES" }),
    },
  });
  host.settleEdits = async () => [
    { path: "a.ts", text: " No new problems.", summary: "" },
    { path: "b.ts", text: "\n\nNew problems in b.ts now:\n- line 1: bad", summary: " · 1 new problem" },
  ];
  const client = fakeClient([
    { calls: [call("1", "edit_file", { path: "a.ts", old_text: "x", new_text: "y" }), call("2", "edit_file", { path: "b.ts", old_text: "x", new_text: "z" })] },
    { content: "Done." },
  ]);
  const chat = Engine.newChat();
  chat.titleSource = "user";
  await engine(client, host).ask(chat, "edit both");
  const m1 = chat.messages.find((m) => m.tool_call_id === "1");
  const m2 = chat.messages.find((m) => m.tool_call_id === "2");
  assert.equal(m1?.content, "Edited a.ts: replaced 1 line with 1, from line 1. No new problems.\n\nFOLDER RULES");
  assert.equal(m2?.content, "Edited b.ts: replaced 1 line with 1, from line 1.\n\nNew problems in b.ts now:\n- line 1: bad\n\nFOLDER RULES");
  assert.equal(m2?.meta.summary, "Edited b.ts · 1 new problem");
});

test("trim skips short results whose size comes only from meta.keep; forced compactNow keeps Assist untrimmed and preserves transcript snippets", async () => {
  const storedCall = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const skillBody = "Skill: lint\n\n" + "K".repeat(5_000);
  const chat = Engine.newChat();
  chat.messages.push(
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "", tool_calls: [storedCall("s1", "read_file", { path: "skills/lint.md" }), storedCall("r1", "read_file", { path: "big.js" })] },
    { role: "tool", tool_call_id: "s1", content: "Read skill lint.\n\n" + skillBody, meta: { name: "read_file", summary: "Read skill lint", keep: skillBody } },
    { role: "tool", tool_call_id: "r1", content: "B".repeat(160_000), meta: { name: "read_file", summary: "Read big.js · 2000 lines" } },
    { role: "assistant", content: "Done turn 1." },
    { role: "user", content: "turn 2" },
    { role: "assistant", content: "Done turn 2." },
  );
  // trim() stubs the 160k big.js read, but leaves the short skill-read header unstubbed (its length is only meta.keep).
  trim(chat, 100_000);
  assert.equal(chat.messages[2].meta.stub, undefined, "short output + large meta.keep is not stubbed");
  assert.equal(chat.messages[3].meta.stub, true, "large plain result is stubbed");
  // transcriptOf() still includes snippets from ordinary trimmed stubs (not superseded ones) and keeps prior summary under tight budget.
  chat.compaction = { through: 0, summary: "PRIOR-SUMMARY-FOUNDATION" };
  const full = transcriptOf(chat, 0, chat.messages.length, 10_000);
  assert.ok(full.includes("BBBBBB"), "ordinary trimmed stub still feeds snippet to summariser");
  const tight = transcriptOf(chat, 0, chat.messages.length, 3_000);
  assert.ok(tight.includes("PRIOR-SUMMARY-FOUNDATION"), "prior compaction summary survives budget slicing");

  // Forced compactNow on an Assist chat does NOT mutate meta.stub on Assist results.
  const assistChat = Engine.newChat();
  assistChat.model = "assist-a";
  assistChat.messages.push(
    { role: "user", content: "read it" },
    { role: "assistant", content: "", tool_calls: [storedCall("a1", "read_file", { path: "huge.js" })] },
    { role: "tool", tool_call_id: "a1", content: "SECRET_FACT " + "X".repeat(160_000), meta: { name: "read_file", summary: "Read huge.js" } },
    { role: "assistant", content: "Read." },
  );
  let promptSeen = "";
  const client = {
    async reply(req) {
      promptSeen = String(req.messages.at(-1)?.content || "");
      return { content: "Condensed recap.", calls: [], finishReason: "stop", usage: { total_tokens: 50 }, credits: null };
    },
  };
  await engine(client, fakeHost(), [], { assistModels: ["assist-a"] }).compactNow(assistChat);
  assert.equal(assistChat.messages[2].meta.stub, undefined, "forced /compact never mutates Assist chat stubs");
  assert.ok(promptSeen.includes("SECRET_FACT"), "summariser received actual result content");
});

test("Phase 7: earlier-turn extra_content stripping, mid-turn Assist folding, expanded supersedeReads, implicit thinking, and compaction caps", async () => {
  const { supersedeReads, breakdown, tokenReport } = require("../src/engine.js");
  const sig = { google: { thought_signature: "SIG".repeat(120) } };
  const stored = (id, name, args, extra) => ({ id, type: "function", ...(extra ? { extra_content: extra } : {}), function: { name, arguments: JSON.stringify(args) } });

  // 1. Completed earlier turns strip extra_content in outbound() and breakdown(); active turn keeps extra_content.
  const sigChat = Engine.newChat();
  sigChat.messages.push(
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "", tool_calls: [stored("c1", "read_file", { path: "a.js" }, sig)] },
    { role: "tool", tool_call_id: "c1", content: "1\ta", meta: { name: "read_file", summary: "Read a.js · 1 line" } },
    { role: "assistant", content: "Done 1." },
    { role: "user", content: "turn 2" },
    { role: "assistant", content: "", tool_calls: [stored("c2", "read_file", { path: "b.js" }, sig)] },
    { role: "tool", tool_call_id: "c2", content: "1\tb", meta: { name: "read_file", summary: "Read b.js · 1 line" } },
  );
  const sent = outbound(sigChat, "SYS");
  const turn1Call = sent.find((m) => m.tool_calls?.some((c) => c.id === "c1"))?.tool_calls[0];
  const turn2Call = sent.find((m) => m.tool_calls?.some((c) => c.id === "c2"))?.tool_calls[0];
  assert.equal(turn1Call?.extra_content, undefined, "completed earlier turn strips extra_content");
  assert.deepEqual(turn2Call?.extra_content, sig, "active turn preserves extra_content");
  assert.equal(breakdown(sigChat, "SYS", []).signatures, JSON.stringify(sig).length, "breakdown counts only active-turn signature");

  // 2. Mid-turn Assist -> Tool switch folds signature-less Assist calls into plain assistant/user text (avoiding HTTP 400).
  const midChat = Engine.newChat();
  midChat.messages.push(
    { role: "user", content: "old turn" },
    { role: "assistant", content: "", meta: { lane: "assist" }, tool_calls: [stored("a0", "read_file", { path: "old.js" })] },
    { role: "tool", tool_call_id: "a0", content: "old", meta: { name: "read_file", summary: "Read old.js" } },
    { role: "assistant", content: "Done old." },
    { role: "user", content: "current turn" },
    { role: "assistant", content: "Checking.", meta: { lane: "assist", raw: 'Checking.\n```tool\n{"tool":"read_file","path":"cur.js"}\n```' }, tool_calls: [stored("a1", "read_file", { path: "cur.js" })] },
    { role: "tool", tool_call_id: "a1", content: "1\tconst cur = 1;", meta: { name: "read_file", summary: "Read cur.js · 1 line" } },
    { role: "user", content: "Carry on", meta: { resume: true } },
  );
  const midOut = outbound(midChat, "SYS");
  assert.ok(midOut.some((m) => m.tool_calls?.some((c) => c.id === "a0")), "completed earlier Assist turn keeps native tool_calls");
  assert.ok(!midOut.some((m) => m.tool_calls?.some((c) => c.id === "a1")), "mid-turn Assist call is folded out of tool_calls");
  assert.equal(midOut.at(-1)?.role, "user", "folded tool result + resume merge cleanly into one user message");
  assert.ok(String(midOut.at(-1)?.content).includes("const cur = 1;") && String(midOut.at(-1)?.content).includes("Carry on"));

  // 3. Expanded supersedeReads: repeated changes(), symbols outline, resolved failed edit_file dump, and alias/onlyOfName reads.
  const supChat = Engine.newChat();
  const big = "Z".repeat(1500);
  supChat.messages.push(
    { role: "user", content: "work" },
    { role: "assistant", content: "", tool_calls: [
      stored("r1", "read_file", { file_path: "sub/x.js" }),
      stored("ch1", "changes", {}),
      stored("sym1", "symbols", { path: "sub/x.js" }),
      stored("e1", "edit_file", { path: "sub/x.js", old_text: "a", new_text: "b" }),
    ] },
    { role: "tool", tool_call_id: "r1", content: big, meta: { name: "read_file", summary: "Read sub/x.js · 100 lines" } },
    { role: "tool", tool_call_id: "ch1", content: big, meta: { name: "changes", summary: "Changes · 2 files" } },
    { role: "tool", tool_call_id: "sym1", content: big, meta: { name: "symbols", summary: "Outline of sub/x.js · 10 entries" } },
    { role: "tool", tool_call_id: "e1", content: "Error: old_text wasn't found.\n" + big, meta: { name: "edit_file", summary: "edit_file failed", failed: true } },
    { role: "assistant", content: "", tool_calls: [
      stored("r2", "read_file", { path: "x.js" }), // onlyOfName redirected to sub/x.js in summary
      stored("ch2", "changes", {}),
      stored("sym2", "symbols", { path: "sub/x.js" }),
      stored("e2", "edit_file", { path: "sub/x.js", old_text: "a", new_text: "b" }),
    ] },
    { role: "tool", tool_call_id: "r2", content: big, meta: { name: "read_file", summary: "Read sub/x.js · 100 lines" } },
    { role: "tool", tool_call_id: "ch2", content: big, meta: { name: "changes", summary: "Changes · 1 file" } },
    { role: "tool", tool_call_id: "sym2", content: big, meta: { name: "symbols", summary: "Outline of sub/x.js · 10 entries" } },
    { role: "tool", tool_call_id: "e2", content: "Edited sub/x.js.", meta: { name: "edit_file", summary: "Edited sub/x.js" } },
  );
  assert.equal(supersedeReads(supChat), 4, "all 4 stale earlier results superseded");
  for (const id of ["r1", "ch1", "sym1"]) assert.equal(supChat.messages.find((m) => m.tool_call_id === id)?.meta.superseded, true, id);
  const e1Msg = supChat.messages.find((m) => m.tool_call_id === "e1");
  assert.equal(e1Msg?.meta.stub, true, "resolved failed edit_file is stubbed");
  assert.equal(e1Msg?.meta.superseded, undefined, "resolved failed edit_file does not set superseded");
  const supOut = outbound(supChat, "SYS");
  assert.equal(supOut.find((m) => m.tool_call_id === "e1")?.content, TEXTS.stub("edit_file failed"));
  assert.ok(transcriptOf(supChat, 0, supChat.messages.length, 20_000).includes("Result: (edit_file failed)"));

  // 4. Implicit thinking tokens (total > prompt + completion without reasoning_tokens) counted accurately in usage & tokenReport.
  const tChat = Engine.newChat();
  const tClient = fakeClient([{ content: "Hi.", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 370 } }]);
  await engine(tClient, fakeHost()).ask(tChat, "hi");
  assert.equal(tChat.usage.thinking, 250);
  const report = tokenReport(tChat, "SYS", []).join("\n");
  assert.match(report, /250 thinking/);
  assert.doesNotMatch(report, /from before this was recorded/);

  // 5. Free Assist compaction candidate caps transcript at 160k and skips uncertain retry on timeout before falling back to own model.
  const cChat = Engine.newChat();
  for (let i = 0; i < 6; i++) {
    cChat.messages.push({ role: "user", content: `q${i} ` + "Q".repeat(60_000), meta: { typed: `q${i}` } }, { role: "assistant", content: `a${i}` });
  }
  const seenReqs = [];
  const cClient = {
    async reply(req) {
      seenReqs.push(req);
      if (req.model === "assist-twin") throw new GatewayError("The gateway went quiet.", { transient: true, uncertain: true });
      return { content: "OWN SUMMARY", calls: [], finishReason: "stop", usage: { total_tokens: 50 }, credits: null };
    },
  };
  await engine(cClient, fakeHost(), [], { model: "model-a-tools", compactAt: 500_000, toolModels: "-tools$", assistTwinOf: () => "assist-twin" }).compactNow(cChat);
  assert.equal(seenReqs.filter((r) => r.model === "assist-twin").length, 1, "no second uncertain retry on timed-out free Assist twin");
  assert.ok(seenReqs[0].messages[0].content.length <= 165_000, `Assist compaction transcript capped (~160k): ${seenReqs[0].messages[0].content.length}`);
  assert.equal(cChat.compaction?.summary, "OWN SUMMARY");
});

test("audit fixes: unclosed turns keep Tool signatures / fold Assist calls, multimodal pushUser merges, orphan tool_calls dropped, undone writes skipped", () => {
  const { supersedeReads, breakdown } = require("../src/engine.js");
  const stored = (id, name, args, extra) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) }, ...(extra ? { extra_content: extra } : {}) });
  const sig = { google: { thought_signature: "SIG_UNCLOSED" } };

  // 1. Interrupted/unclosed earlier Tool turn (no closing assistant reply before Turn 2 user) preserves extra_content.
  const unclosedTool = Engine.newChat();
  unclosedTool.messages.push(
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "", tool_calls: [stored("t1", "read_file", { path: "a.js" }, sig)] },
    { role: "tool", tool_call_id: "t1", content: "1\ta", meta: { name: "read_file", summary: "Read a.js · 1 line" } },
    { role: "user", content: "turn 2" },
  );
  const utOut = outbound(unclosedTool, "SYS");
  assert.deepEqual(utOut.find((m) => m.tool_calls?.some((c) => c.id === "t1"))?.tool_calls[0].extra_content, sig, "unclosed earlier Tool turn preserves extra_content");
  assert.equal(breakdown(unclosedTool, "SYS", []).signatures, JSON.stringify(sig).length, "breakdown preserves unclosed Tool turn signature");

  // 2. Interrupted/unclosed earlier Assist turn folds to text and merges cleanly with a Turn 2 multimodal user message (with image).
  const unclosedAssist = Engine.newChat();
  unclosedAssist.messages.push(
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "Reading.", meta: { lane: "assist" }, tool_calls: [stored("a1", "read_file", { path: "b.js" })] },
    { role: "tool", tool_call_id: "a1", content: "1\tconst b = 2;", meta: { name: "read_file", summary: "Read b.js · 1 line" } },
    { role: "user", content: "Look at this screenshot", meta: { images: [{ id: "img1", name: "shot.png", mediaType: "image/png" }] } },
  );
  const uaOut = outbound(unclosedAssist, "SYS", () => "data:image/png;base64,AAA");
  assert.ok(!uaOut.some((m) => m.tool_calls?.some((c) => c.id === "a1")), "unclosed earlier Assist turn folds out of tool_calls");
  for (let i = 1; i < uaOut.length; i++) assert.ok(!(uaOut[i - 1].role === "user" && uaOut[i].role === "user"), "no consecutive role:user messages");
  const lastUser = uaOut.at(-1);
  assert.equal(lastUser?.role, "user");
  assert.ok(Array.isArray(lastUser?.content), "merged multimodal user message stays an array");
  assert.ok(lastUser.content.some((p) => p.type === "text" && p.text.includes("const b = 2;")), "folded tool result text preserved");
  assert.ok(lastUser.content.some((p) => p.type === "text" && p.text.includes("Look at this screenshot")), "Turn 2 user text preserved");
  assert.ok(lastUser.content.some((p) => p.type === "image_url" && p.image_url?.url === "data:image/png;base64,AAA"), "Turn 2 image preserved");

  // 3. Orphaned assistant.tool_calls (no matching tool result) are dropped cleanly by outbound().
  const orphanChat = Engine.newChat();
  orphanChat.messages.push(
    { role: "user", content: "go" },
    { role: "assistant", content: "Trying.", tool_calls: [stored("ok1", "read_file", { path: "a.js" }), stored("bad1", "read_file", { path: "b.js" })] },
    { role: "tool", tool_call_id: "ok1", content: "1\ta", meta: { name: "read_file", summary: "Read a.js" } },
    { role: "assistant", content: "Also orphaned only.", tool_calls: [stored("bad2", "read_file", { path: "c.js" })] },
    { role: "user", content: "next" },
  );
  const orOut = outbound(orphanChat, "SYS");
  const firstAsst = orOut.find((m) => m.role === "assistant" && m.content === "Trying.");
  assert.deepEqual(firstAsst?.tool_calls?.map((c) => c.id), ["ok1"], "only answered tool_calls remain");
  const secondAsst = orOut.find((m) => m.role === "assistant" && m.content === "Also orphaned only.");
  assert.equal(secondAsst?.tool_calls, undefined, "all-orphaned tool_calls removed cleanly");

  // 4. supersedeReads() skips undone write_file / edit_file results.
  const undoneChat = Engine.newChat();
  const big = "Y".repeat(1500);
  undoneChat.messages.push(
    { role: "user", content: "work" },
    { role: "assistant", content: "", tool_calls: [stored("r1", "read_file", { path: "a.js" }), stored("e1", "edit_file", { path: "a.js", old_text: "x", new_text: "y" })] },
    { role: "tool", tool_call_id: "r1", content: big, meta: { name: "read_file", summary: "Read a.js · 100 lines" } },
    { role: "tool", tool_call_id: "e1", content: "Error: old_text wasn't found.\n" + big, meta: { name: "edit_file", summary: "edit_file failed", failed: true } },
    { role: "assistant", content: "", tool_calls: [stored("w1", "write_file", { path: "a.js", content: "new" })] },
    { role: "tool", tool_call_id: "w1", content: "Wrote a.js.", meta: { name: "write_file", summary: "Wrote a.js", undone: true } },
  );
  assert.equal(supersedeReads(undoneChat), 0, "undone write does not supersede earlier read or failed edit");
  assert.equal(undoneChat.messages.find((m) => m.tool_call_id === "r1")?.meta.superseded, undefined);
  assert.equal(undoneChat.messages.find((m) => m.tool_call_id === "e1")?.meta.stub, undefined);
});

test("CacheDiscount live detection (single complete reply, streamed stretch, concurrent-client guard) and promptCaching mode", () => {
  const { CacheDiscount, discountShare, discountVerdict, promptCachingOf, effectiveCacheDiscount,
    KEEP_RESULTS_TOKENS, DEFAULT_COMPACT_AT_TOKENS, CACHED_COMPACT_AT_TOKENS } = require("../src/engine.js");
  assert.equal(DEFAULT_COMPACT_AT_TOKENS, 100_000);
  assert.equal(CACHED_COMPACT_AT_TOKENS, 225_000);
  assert.equal(promptCachingOf("on"), "on");
  assert.equal(promptCachingOf("OFF"), "off");
  assert.equal(promptCachingOf("auto"), "auto");
  assert.equal(promptCachingOf("bogus"), "auto");
  assert.equal(effectiveCacheDiscount("on", "off"), "on");
  assert.equal(effectiveCacheDiscount("off", "on"), "off");
  assert.equal(effectiveCacheDiscount("auto", "on"), "on");
  assert.equal(effectiveCacheDiscount("auto", "off"), "off");
  assert.equal(effectiveCacheDiscount("auto", null), null);

  assert.ok(discountShare(10_000, 1_900, 9_000) > 0.8);
  assert.equal(discountVerdict(0.9), "on");
  assert.equal(discountVerdict(0.05), "off");
  assert.equal(discountVerdict(0.35), null);

  // 1. Single complete reply with per-request `used` header detects initial state, requires >=10k & >=20% cached, and needs 2 opposing samples to flip.
  const single = new CacheDiscount();
  assert.equal(single.record(10_000, 1_500, { bucket: "tokens-day", remaining: 990_000, used: 10_000 }), null, "below CHECK_CACHED is inconclusive");
  assert.equal(single.record(80_000, 10_000, { bucket: "tokens-day", remaining: 910_000, used: 80_000 }), null, "below 20% cached share is inconclusive");
  const off = single.record(20_000, 15_000, { bucket: "tokens-day", remaining: 890_000, used: 20_000 });
  assert.equal(off?.changed, true);
  assert.equal(off?.state.value, "off");
  const blip = single.record(20_000, 15_000, { bucket: "tokens-day", remaining: 883_500, used: 6_500 });
  assert.equal(blip, null, "single opposing sample does not flip established state (hysteresis)");
  assert.equal(single.state?.value, "off");
  const on = single.record(20_000, 15_000, { bucket: "tokens-day", remaining: 877_000, used: 6_500 });
  assert.equal(on?.changed, true, "second consecutive opposing sample confirms flip");
  assert.equal(on?.state.value, "on");

  // 2. Streamed stretch (no `used` header: headers show allowance BEFORE each reply).
  const streamed = new CacheDiscount();
  // Reply 1: sets anchor at remaining=1,000,000, before={0, 0}; adds 25k total (20k cached), actually billed 7k (90% off 20k -> 2k + 5k).
  assert.equal(streamed.record(25_000, 20_000, { bucket: "tokens-day", remaining: 1_000_000 }), null);
  // Reply 2: headers arrive before reply 2, so remaining=993,000 (down 7k for reply 1); before={25k, 20k} -> under 40k stretch.
  assert.equal(streamed.record(25_000, 20_000, { bucket: "tokens-day", remaining: 993_000 }), null);
  // Reply 3: headers arrive showing remaining=986,000 (down 14k for replies 1+2); before={50k, 40k} -> stretch triggers!
  const stretchOn = streamed.record(5_000, 4_000, { bucket: "tokens-day", remaining: 986_000 });
  assert.equal(stretchOn?.changed, true);
  assert.equal(stretchOn?.state.value, "on");

  // 3. Concurrent-client guard: if another machine drains far more than stretchTokens, do NOT falsely flip to "off".
  const shared = new CacheDiscount({ value: "on", asOf: "2026-12-01T00:00:00.000Z", how: "seed" });
  shared.record(25_000, 20_000, { bucket: "tokens-day", remaining: 900_000 });
  shared.record(25_000, 20_000, { bucket: "tokens-day", remaining: 890_000 });
  // Another PC spent 200k on the same key before reply 3: spent=210k >> 50k * 1.15 -> inconclusive, stays "on".
  assert.equal(shared.record(5_000, 0, { bucket: "tokens-day", remaining: 690_000 }), null);
  assert.equal(shared.state?.value, "on");

  // 4. trim() skips completely when cacheDiscount === "on" (even > 60k tokens of earlier results), while trimming when off/unknown.
  const makeChat = () => {
    const c = Engine.newChat();
    const chunk = "A".repeat(80_000); // ~20,000 tokens each -> 60k tokens across 3 results
    c.messages.push(
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "", tool_calls: [
        { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } },
        { id: "c2", type: "function", function: { name: "read_file", arguments: '{"path":"b.js"}' } },
        { id: "c3", type: "function", function: { name: "read_file", arguments: '{"path":"c.js"}' } },
      ] },
      { role: "tool", tool_call_id: "c1", content: chunk, meta: { name: "read_file", summary: "Read a.js" } },
      { role: "tool", tool_call_id: "c2", content: chunk, meta: { name: "read_file", summary: "Read b.js" } },
      { role: "tool", tool_call_id: "c3", content: chunk, meta: { name: "read_file", summary: "Read c.js" } },
      { role: "assistant", content: "Done 1." },
      { role: "user", content: "turn 2" },
    );
    return c;
  };
  assert.ok(KEEP_RESULTS_TOKENS < 20_000);
  const uncachedChat = makeChat();
  assert.equal(trim(uncachedChat, 100_000, { cacheDiscount: "off" }), true, "uncached gateway trims 60k earlier results");
  const unknownChat = makeChat();
  assert.equal(trim(unknownChat, 100_000, { cacheDiscount: null }), true, "unknown gateway trims 60k earlier results");
  const cachedChat = makeChat();
  assert.equal(trim(cachedChat, 225_000, { cacheDiscount: "on" }), false, "active prompt caching never trims earlier results mid-prefix");
  assert.ok(cachedChat.messages.filter((m) => m.role === "tool").every((m) => !m.meta?.stub));
});

test("append-only prompt caching keeps earlier prefix byte-for-byte identical across turns and skips supersedeReads", async () => {
  const { breakdown } = require("../src/engine.js");
  // 1. outbound() + breakdown(): preserve thought_signatures, full-detail images, and writtenOver text when cacheDiscount === "on".
  const chat = Engine.newChat();
  const sig = { google: { thought_signature: "sig-turn-1-abcdef" } };
  const img = { file: "pic.png", name: "pic.png" };
  const imgUrl = () => "data:image/png;base64,AAAA";
  chat.messages.push(
    { role: "user", content: "Turn 1 with screenshot", meta: { images: [img] } },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' }, extra_content: sig }] },
    { role: "tool", tool_call_id: "t1", content: "old file text", meta: { name: "read_file", summary: "Read a.js", stub: true, writtenOver: true } },
    { role: "assistant", content: "Turn 1 answer." },
  );
  const turn1Cached = outbound(chat, "SYS", imgUrl, { cacheDiscount: "on" });
  chat.messages.push({ role: "user", content: "Turn 2 follow-up" });
  const turn2Cached = outbound(chat, "SYS", imgUrl, { cacheDiscount: "on" });
  const turn2Uncached = outbound(chat, "SYS", imgUrl, { cacheDiscount: "off" });

  // Every message sent before Turn 2 is byte-for-byte identical under prompt caching.
  assert.equal(JSON.stringify(turn2Cached.slice(0, turn1Cached.length)), JSON.stringify(turn1Cached),
    "prompt caching preserves exact prefix JSON across turn boundary");
  assert.deepEqual(turn2Cached[2].tool_calls[0].extra_content, sig, "thought_signature preserved under prompt caching");
  assert.equal(turn2Cached[1].content[1].image_url.detail, undefined, "image stays full detail under prompt caching");
  assert.equal(turn2Cached[3].content, turn1Cached[3].content, "writtenOver wording stays identical across turn boundary");

  // Uncached mode still shrinks all three to save prompt tokens.
  assert.equal(turn2Uncached[2].tool_calls[0].extra_content, undefined, "uncached mode strips earlier thought_signature");
  assert.equal(turn2Uncached[1].content[1].image_url.detail, "low", "uncached mode downgrades earlier image to low detail");
  assert.notEqual(turn2Uncached[3].content, turn1Cached[3].content, "uncached mode falls back writtenOver to plain stub on new turn");

  // breakdown() reflects preserved signatures and full-detail images when cacheDiscount === "on".
  const bdCached = breakdown(chat, "SYS", [], { cacheDiscount: "on" });
  const bdUncached = breakdown(chat, "SYS", [], { cacheDiscount: "off" });
  assert.ok(bdCached.signatures > 0 && bdUncached.signatures === 0, "breakdown counts preserved signatures only when cached");
  assert.ok(bdCached.images > bdUncached.images, "breakdown counts full-detail images when cached vs low-detail when uncached");

  // 2. Engine._batch() skips supersedeReads() when cacheDiscount === "on", but still supersedes when "off".
  const big = "X".repeat(2000);
  const runRepeatRead = async (/** @type {"on" | "off"} */ cacheDiscount) => {
    const client = fakeClient([
      { calls: [call("r1", "read_file", { path: "a.js" })], usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } },
      { calls: [call("r2", "read_file", { path: "a.js" })], usage: { prompt_tokens: 700, completion_tokens: 20, total_tokens: 720 } },
      { content: "All done.", usage: { prompt_tokens: 800, completion_tokens: 20, total_tokens: 820 } },
    ]);
    const host = fakeHost({ tools: { read_file: () => ({ output: big, summary: "Read a.js · 100 lines" }) } });
    const c = Engine.newChat();
    c.titleSource = "user";
    const events = [];
    await engine(client, host, events, { compactAt: 225_000, maxRounds: 10, cacheDiscount }).ask(c, "read a.js twice");
    assert.ok(events.some((e) => e.type === "done"), "run completed cleanly");
    return { chat: c, sent: client.sent };
  };
  const cachedRun = await runRepeatRead("on");
  const uncachedRun = await runRepeatRead("off");
  const firstReadCached = cachedRun.chat.messages.find((m) => m.tool_call_id === "r1");
  const firstReadUncached = uncachedRun.chat.messages.find((m) => m.tool_call_id === "r1");
  assert.ok(firstReadCached && firstReadUncached, "both runs recorded r1 tool result");
  assert.equal(firstReadCached.meta?.stub, undefined, "active prompt caching skips supersedeReads()");
  assert.equal(firstReadUncached.meta?.stub, true, "uncached mode supersedes duplicate read");
  // Every request's prefix in the cached run is strictly append-only over the previous request.
  assert.equal(cachedRun.sent.length, 3);
  assert.equal(JSON.stringify(cachedRun.sent[2].slice(0, cachedRun.sent[1].length)), JSON.stringify(cachedRun.sent[1]),
    "multi-step cached run sends strictly append-only messages");
  assert.notEqual(JSON.stringify(uncachedRun.sent[2].slice(0, uncachedRun.sent[1].length)), JSON.stringify(uncachedRun.sent[1]),
    "uncached run mutated earlier tool message to a stand-in");
});

test("prefix pinning keeps message [0] and tools immutable across mid-chat drift, delivers deltas once, refreshes on readOnly/compact, and preserves /fork cache", async () => {
  const { systemDelta, pinnedPrefixOf } = require("../src/engine.js");
  const { systemPrompt } = require("../src/prompt.js");

  // 1. systemDelta extracts only changed/added/removed sections and never splits on headings inside AGENTS.md.
  const baseSys = systemPrompt({
    workspace: "C:\\work",
    instructions: [{ path: "AGENTS.md", text: "# Project\n\n## Rules\nUse spaces." }],
    rules: "Be brief.",
  });
  const editedAgentsSys = systemPrompt({
    workspace: "C:\\work",
    instructions: [{ path: "AGENTS.md", text: "# Project\n\n## Rules\nUse tabs." }],
    rules: "Be brief.",
  });
  assert.equal(systemDelta(baseSys, baseSys), "");
  const agentsDelta = systemDelta(baseSys, editedAgentsSys);
  assert.match(agentsDelta, /^# Project instructions \(AGENTS\.md\)\n# Project\n\n## Rules\nUse tabs\.$/);
  assert.doesNotMatch(agentsDelta, /# The user's rules/, "unchanged rules section omitted from delta");

  const removedRulesSys = systemPrompt({
    workspace: "C:\\work",
    instructions: [{ path: "AGENTS.md", text: "# Project\n\n## Rules\nUse tabs." }],
    rules: "",
  });
  assert.equal(systemDelta(editedAgentsSys, removedRulesSys), "Removed: # The user's rules");

  // 2. End-to-end pinning across mid-task edits, new user turn delta, readOnly toggle, /fork, and /compact.
  let liveRules = "Rule v1.";
  let readOnly = false;
  let hasDocs = false;
  const requests = [];
  const client = {
    async reply(request) {
      requests.push({ messages: JSON.parse(JSON.stringify(request.messages)), tools: JSON.parse(JSON.stringify(request.tools || [])) });
      const n = requests.length;
      if (n === 1) return { content: "", calls: [call("c1", "read_file", { path: "AGENTS.md" })], finishReason: "tool_calls", usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 }, credits: null };
      if (n === 2) return { content: "Turn 1 done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 }, credits: null };
      if (n === 3) return { content: "Turn 2 done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1400, completion_tokens: 20, total_tokens: 1420 }, credits: null };
      if (n === 4) return { content: "Turn 3 done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1500, completion_tokens: 20, total_tokens: 1520 }, credits: null };
      if (n === 5) return { content: "Fork done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1600, completion_tokens: 20, total_tokens: 1620 }, credits: null };
      if (n === 6) return { content: "Read-only done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1700, completion_tokens: 20, total_tokens: 1720 }, credits: null };
      if (n === 7) return { content: "Summary of chat.", calls: [], finishReason: "stop", usage: { prompt_tokens: 1800, completion_tokens: 20, total_tokens: 1820 }, credits: null };
      return { content: "After compact.", calls: [], finishReason: "stop", usage: { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 }, credits: null };
    },
  };
  const host = fakeHost({
    tools: {
      read_file: () => {
        // Mutate live rules mid-task (between step 1 and step 2 of Turn 1): message [0] must stay pinned!
        liveRules = "Rule v2.";
        return { output: "1\tAGENTS", summary: "Read AGENTS.md" };
      },
    },
  });
  host.systemPrompt = async () => systemPrompt({ workspace: "C:\\work", rules: liveRules, readOnly });
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const eng = new Engine({
    client, host, retryDelays: [0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on", readOnly, hasDocs }),
    onEvent: () => {},
  });

  // Turn 1: step 1 snapshots v1; tool mutates liveRules -> v2; step 2 keeps message [0] byte-identical!
  await eng.ask(chat, "check agents");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].messages[0].content, requests[0].messages[0].content, "mid-task drift does not mutate message [0]");
  assert.equal(JSON.stringify(requests[1].messages.slice(0, 2)), JSON.stringify(requests[0].messages), "mid-task prefix stays byte-identical");

  // Turn 2: external change delivered once on Turn 2's user message while message [0] stays pinned to v1!
  await eng.ask(chat, "second turn");
  assert.equal(requests.length, 3);
  assert.equal(requests[2].messages[0].content, requests[0].messages[0].content, "message [0] stays immutable across turns");
  assert.match(requests[2].messages[requests[2].messages.length - 1].content, /Workspace instructions or settings were updated/);
  assert.match(requests[2].messages[requests[2].messages.length - 1].content, /Rule v2\./);
  assert.equal(pinnedPrefixOf(chat, await host.systemPrompt(), { cacheDiscount: "on", readOnly, hasDocs }).pinned, true);

  // Turn 3 with no further change: no duplicate systemUpdate, exact prefix match over Turn 2!
  await eng.ask(chat, "third turn");
  assert.equal(requests.length, 4);
  assert.doesNotMatch(requests[3].messages[requests[3].messages.length - 1].content, /Workspace instructions or settings were updated/);
  assert.equal(JSON.stringify(requests[3].messages.slice(0, requests[2].messages.length)), JSON.stringify(requests[2].messages),
    "Turn 3 extends Turn 2 strictly append-only (including earlier meta.systemUpdate)");

  // /fork preserves cachePrefix verbatim so the fork inherits Turn 3's exact warm prefix on step 1!
  const forked = Engine.fork(chat);
  await eng.ask(forked, "forked direction");
  assert.equal(requests.length, 5);
  assert.equal(requests[4].messages[0].content, requests[0].messages[0].content, "/fork inherits parent pinned message [0]");
  assert.equal(JSON.stringify(requests[4].messages.slice(0, requests[3].messages.length)), JSON.stringify(requests[3].messages),
    "/fork shares exact warm KV prefix with parent chat");

  // Security-sensitive readOnly toggle immediately refreshes systemPrompt and removes write tools.
  readOnly = true;
  await eng.ask(chat, "in read-only");
  assert.equal(requests.length, 6);
  assert.match(requests[5].messages[0].content, /# Read-only mode/);
  assert.ok(!requests[5].tools.some((t) => t.function.name === "edit_file"), "readOnly toggle immediately removes write tools");

  // Compaction releases pinned prefix so next turn snapshots fresh live system prompt (readOnly off + hasDocs on).
  readOnly = false;
  hasDocs = true;
  liveRules = "Rule v3.";
  await eng.compactNow(chat); // request 7 (warm compaction)
  assert.equal(/** @type {any} */ (chat).cachePrefix, undefined, "compaction releases cachePrefix for new epoch");
  await eng.ask(chat, "after compact"); // request 8
  assert.match(requests[7].messages[0].content, /Rule v3\./, "post-compaction epoch snapshots fresh live rules");
  assert.ok(JSON.stringify(requests[7].tools).includes('"docs"'), "post-compaction epoch picks up hasDocs");
});

test("warm-prefix Tool compaction reuses cached prefix and tools, falls back cleanly on tool call/error, and prefers free Assist twin", async () => {
  const { TEXTS } = require("../src/prompt.js");

  // 1. No Assist twin + cacheDiscount="on": warm compaction sends exact pinned system, tools, and prefix messages + compactionNoTools.
  const sent = [];
  const client = {
    async reply(req) {
      sent.push(JSON.parse(JSON.stringify({ messages: req.messages, tools: req.tools || [] })));
      if (sent.length === 1) return { content: "Answer 1.", calls: [], finishReason: "stop", usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 }, credits: null };
      if (sent.length === 2) return { content: "Warm summary.", calls: [], finishReason: "stop", usage: { prompt_tokens: 540, prompt_tokens_details: { cached_tokens: 480 }, completion_tokens: 30, total_tokens: 570 }, credits: null };
      throw new Error("unexpected request");
    },
  };
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const eng = new Engine({
    client, host: fakeHost(), retryDelays: [0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on" }),
    onEvent: () => {},
  });
  await eng.ask(chat, "first question");
  const res = await eng.compactNow(chat, "keep foo");
  assert.equal(res, "done");
  assert.equal(chat.compaction?.summary, "Warm summary.");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].messages[0].content, sent[0].messages[0].content, "warm compaction reuses exact system prompt");
  assert.deepEqual(sent[1].tools, sent[0].tools, "warm compaction preserves exact tools array for KV prefix match");
  assert.equal(JSON.stringify(sent[1].messages.slice(0, sent[0].messages.length)), JSON.stringify(sent[0].messages),
    "warm compaction preserves exact message prefix");
  const askMsg = sent[1].messages[sent[1].messages.length - 1];
  assert.equal(askMsg.role, "user");
  assert.ok(askMsg.content.includes(TEXTS.compactionNoTools));
  assert.ok(askMsg.content.includes("keep foo"));

  // 2. If warm compaction unexpectedly emits a tool call, fall back cleanly to cold transcript compaction.
  const fbSent = [];
  const fbClient = {
    async reply(req) {
      fbSent.push({ system: req.messages[0]?.content, tools: req.tools?.length || 0 });
      if (fbSent.length === 1) return { content: "Answer 1.", calls: [], finishReason: "stop", usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 }, credits: null };
      if (fbSent.length === 2) return { content: "", calls: [call("x", "read_file", { path: "a.js" })], finishReason: "tool_calls", usage: { prompt_tokens: 540, completion_tokens: 20, total_tokens: 560 }, credits: null };
      return { content: "Cold fallback summary.", calls: [], finishReason: "stop", usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 }, credits: null };
    },
  };
  const fbChat = Engine.newChat();
  fbChat.titleSource = "user";
  const fbEng = new Engine({
    client: fbClient, host: fakeHost(), retryDelays: [0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on" }),
    onEvent: () => {},
  });
  await fbEng.ask(fbChat, "hello");
  const fbRes = await fbEng.compactNow(fbChat);
  assert.equal(fbRes, "done");
  assert.equal(fbChat.compaction?.summary, "Cold fallback summary.");
  assert.equal(fbSent.length, 3);
  assert.equal(fbSent[1].system, "SYSTEM", "attempt 1 was warm in-prefix");
  assert.equal(fbSent[2].system, TEXTS.compactionSystem, "attempt 2 fell back to cold compaction");
  assert.equal(fbSent[2].tools, 0);
  assert.equal(fbChat.usage.side, 560 + 320, "both warm attempt and cold fallback billed spend tracked cleanly");

  // 3. When a free Assist twin exists, it is still preferred first (0x cost beats warm Tool).
  const twinModels = [];
  const twinClient = {
    async reply(req) {
      twinModels.push(req.model);
      if (twinModels.length === 1) return { content: "Answer 1.", calls: [], finishReason: "stop", usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 }, credits: null };
      return { content: "Free twin summary.", calls: [], finishReason: "stop", usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 }, credits: null };
    },
  };
  const twinChat = Engine.newChat();
  twinChat.titleSource = "user";
  const twinEng = new Engine({
    client: twinClient, host: fakeHost(), retryDelays: [0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "model-a-tools", toolModels: "-tools$", assistTwinOf: () => "model-a", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on" }),
    onEvent: () => {},
  });
  await twinEng.ask(twinChat, "hello");
  const twinRes = await twinEng.compactNow(twinChat);
  assert.equal(twinRes, "done");
  assert.equal(twinChat.compaction?.summary, "Free twin summary.");
  assert.deepEqual(twinModels, ["model-a-tools", "model-a"]);
});

test("CacheDiscount records discount share, Engine detects consecutive cache drops with idle time, and cached thresholds widen cleanly", async () => {
  const { CacheDiscount, ASSIST_TO_TOOL_TOKENS, CACHED_ASSIST_TO_TOOL_TOKENS, CACHED_RESULT_CHARS, CACHED_BATCH_RESULT_CHARS } = require("../src/engine.js");

  // 1. CacheDiscount records measured discount share and preserves it across reset().
  const cd = new CacheDiscount();
  const verdict = cd.record(20_000, 15_000, { bucket: "tokens-day", remaining: 990_000, used: 8_750 }); // 11,250 off 15,000 = 0.75
  assert.equal(verdict?.state.value, "on");
  assert.equal(verdict?.state.share, 0.75);
  const restored = new CacheDiscount(verdict?.state);
  assert.equal(restored.state?.share, 0.75);

  // 2. Cache drop detection tracks sharp drops within same epoch & model, reports idleMs, and shows in tokenReport.
  let clock = new Date(2026, 10, 4, 14, 0, 0).getTime();
  const events = [];
  const client = fakeClient([
    { content: "Turn 1.", usage: { prompt_tokens: 40_000, prompt_tokens_details: { cached_tokens: 35_000 }, completion_tokens: 50, total_tokens: 40_050 } },
    { content: "Turn 2 warm.", usage: { prompt_tokens: 42_000, prompt_tokens_details: { cached_tokens: 38_000 }, completion_tokens: 50, total_tokens: 42_050 } },
    { content: "Turn 3 dropped.", usage: { prompt_tokens: 44_000, prompt_tokens_details: { cached_tokens: 2_000 }, completion_tokens: 50, total_tokens: 44_050 } },
  ]);
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const eng = new Engine({
    client, host: fakeHost(), retryDelays: [0], now: () => new Date(clock),
    settings: () => ({ model: "m", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on" }),
    onEvent: (ev) => events.push(ev),
  });
  await eng.ask(chat, "one");
  clock += 10_000; // 10s later, stays warm
  await eng.ask(chat, "two");
  assert.equal(events.filter((e) => e.type === "cache-drop").length, 0, "warm hit does not fire cache-drop");
  clock += 7 * 60_000 + 12_000; // 7m 12s later, cache expired
  await eng.ask(chat, "three");
  const drops = events.filter((e) => e.type === "cache-drop");
  assert.equal(drops.length, 1);
  assert.equal(drops[0].idleMs, 7 * 60_000 + 12_000);
  assert.equal(drops[0].prevCached, 38_000);
  assert.equal(drops[0].cached, 2_000);
  const report = tokenReport(chat, "SYSTEM", [], { cacheDiscount: "on", discountShare: 0.75 }).join("\n");
  assert.match(report, /saved by cache \(~75% discount\)/);
  assert.match(report, /1 cache drop/);

  // 3. ASSIST_TO_TOOL_TOKENS widens from 15k (uncached) to 60k (cached).
  assert.equal(ASSIST_TO_TOOL_TOKENS, 15_000);
  assert.equal(CACHED_ASSIST_TO_TOOL_TOKENS, 60_000);
  const switchChat = Engine.newChat();
  switchChat.model = "model-a";
  // ~25k tokens (~100k chars): triggers uncached (>15k), silent when cached (<60k).
  switchChat.messages.push({ role: "user", content: "A".repeat(100_000) }, { role: "assistant", content: "ok" });
  const uncachedEng = new Engine({
    client: fakeClient([]), host: fakeHost(), retryDelays: [0],
    settings: () => ({ model: "model-a", toolModels: "-tools$", compactAt: 100_000, maxRounds: 10, cacheDiscount: "off" }),
    onEvent: () => {},
  });
  const cachedEng = new Engine({
    client: fakeClient([]), host: fakeHost(), retryDelays: [0],
    settings: () => ({ model: "model-a", toolModels: "-tools$", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on" }),
    onEvent: () => {},
  });
  const advOff = await uncachedEng.switchAdvice(switchChat, "model-a-tools");
  const advOn = await cachedEng.switchAdvice(switchChat, "model-a-tools");
  assert.equal(advOff?.kind, "assist-to-tool");
  assert.equal(advOn, null, "25k Assist history switches to cached Tool model without nagging");
  switchChat.messages.push({ role: "user", content: "B".repeat(160_000) }, { role: "assistant", content: "ok" }); // now ~65k tokens
  const advOnBig = await cachedEng.switchAdvice(switchChat, "model-a-tools");
  assert.equal(advOnBig?.kind, "assist-to-tool");
  assert.equal(/** @type {any} */ (advOnBig)?.cached, true);

  // 4. Cached Tool batch & single-result caps widen to 60k / 180k (vs 40k / 110k uncached).
  assert.equal(CACHED_RESULT_CHARS, 60_000);
  assert.equal(CACHED_BATCH_RESULT_CHARS, 180_000);
  const big50k = "Z".repeat(50_000);
  const runBatch = async (/** @type {"on" | "off"} */ cacheDiscount) => {
    const c = Engine.newChat();
    c.titleSource = "user";
    const cl = fakeClient([
      { calls: [call("r1", "read_file", { path: "a.js" }), call("r2", "read_file", { path: "b.js" }),
        call("r3", "read_file", { path: "c.js" }), call("r4", "read_file", { path: "d.js" })] },
      { content: "done" },
    ]);
    const h = fakeHost({ tools: { read_file: () => ({ output: big50k, summary: "Read file" }) } });
    await engine(cl, h, [], { compactAt: 225_000, maxRounds: 10, cacheDiscount }).ask(c, "read four 50k files");
    return c.messages.filter((m) => m.role === "tool");
  };
  const cachedRes = await runBatch("on");
  const uncachedRes = await runBatch("off");
  assert.equal(cachedRes[0].content.length, 50_000, "50k result fits uncut under 60k cached cap");
  assert.equal(cachedRes[2].meta?.failed, false, "3x50k (150k) fits in one 180k cached batch");
  assert.equal(cachedRes[3].meta?.failed, false, "4th starts before 180k limit is reached (150k < 180k)");
  assert.ok(uncachedRes[0].content.length < 50_000, "50k result is capped at 40k uncached");
  assert.equal(uncachedRes[3].meta?.failed, true, "4th call hits 110k uncached batch cap (3x40k > 110k)");
});

test("turn-scoped read-only (/plan, /review) and one-turn effort boost keep prompt cache warm across plan -> implement and Resume", async () => {
  const { higherEffort, DEFAULT_MAX_ROUNDS, CACHED_MAX_ROUNDS } = require("../src/engine.js");
  assert.equal(DEFAULT_MAX_ROUNDS, 0);
  assert.equal(CACHED_MAX_ROUNDS, 0);
  assert.equal(higherEffort("low", "medium"), "medium");
  assert.equal(higherEffort("high", "medium"), "high", "workflow boost never downgrades high effort");
  assert.equal(higherEffort("xhigh", "medium"), "xhigh", "workflow boost never downgrades xhigh effort");
  assert.equal(higherEffort("high", "xhigh"), "xhigh");
  assert.equal(higherEffort("low", "low"), "low");

  const sent = [];
  let effortLocked = false;
  let chatEffort = "low";
  const client = {
    async reply(req) {
      sent.push({ messages: JSON.parse(JSON.stringify(req.messages)), tools: JSON.parse(JSON.stringify(req.tools || [])), effort: req.effort });
      const n = sent.length;
      // Turn 1 (normal warm-up)
      if (n === 1) return { content: "Ready.", calls: [], finishReason: "stop", usage: { prompt_tokens: 400, completion_tokens: 10, total_tokens: 410 }, credits: null };
      // Turn 2 (/plan readOnlyTurn + effort: medium): reads 3 files AND tries an edit (blocked!)
      if (n === 2) return {
        content: "", calls: [
          call("r1", "read_file", { path: "a.js" }),
          call("r2", "read_file", { path: "b.js" }),
          call("r3", "read_file", { path: "c.js" }),
          call("e1", "edit_file", { path: "a.js", old_text: "x", new_text: "y" }),
        ], finishReason: "tool_calls", usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 }, credits: null,
      };
      // Step 2 of Turn 2: fails transiently so we test Resume preserving readOnlyTurn + effort!
      if (n === 3) throw new GatewayError("temporary hiccup", { transient: true, uncertain: false });
      // Resume of Turn 2: tries another write (still blocked!) then answers
      if (n === 4) return { content: "", calls: [call("w1", "write_file", { path: "new.js", content: "x" })], finishReason: "tool_calls", usage: { prompt_tokens: 600, completion_tokens: 15, total_tokens: 615 }, credits: null };
      if (n === 5) return { content: "Here is the plan.", calls: [], finishReason: "stop", usage: { prompt_tokens: 650, completion_tokens: 20, total_tokens: 670 }, credits: null };
      // Turn 3 ("Go ahead"): normal writable turn, effort returns to low, edit succeeds, prefix stays 100% warm!
      if (n === 6) return { content: "", calls: [call("e2", "edit_file", { path: "a.js", old_text: "x", new_text: "y" })], finishReason: "tool_calls", usage: { prompt_tokens: 700, completion_tokens: 15, total_tokens: 715 }, credits: null };
      if (n === 7) return { content: "Implemented.", calls: [], finishReason: "stop", usage: { prompt_tokens: 750, completion_tokens: 15, total_tokens: 765 }, credits: null };
      // Turn 4: effortLocked ignores turn effort boost
      return { content: "Locked effort reply.", calls: [], finishReason: "stop", usage: { prompt_tokens: 800, completion_tokens: 15, total_tokens: 815 }, credits: null };
    },
  };
  const host = fakeHost();
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const eng = new Engine({
    client, host, retryDelays: [0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", effort: chatEffort, effortLocked, compactAt: 225_000, maxRounds: 50, cacheDiscount: "on" }),
    onEvent: () => {},
  });

  await eng.ask(chat, "warm up");
  // Turn 2: /plan with readOnlyTurn + effort: medium + short typed label
  await eng.ask(chat, "FULL PLAN PROMPT", { typed: "/plan refactor a.js", chips: ["Plan · read-only"], readOnlyTurn: true, effort: "medium" });
  const editBlocked = chat.messages.find((m) => m.tool_call_id === "e1");
  assert.equal(editBlocked?.content, TEXTS.readOnlyTurn, "edit_file blocked during readOnlyTurn");
  assert.equal(host.ran.filter(([name]) => name === "edit_file").length, 0, "no edits ran during /plan");
  assert.equal(host.ran.filter(([name]) => name === "read_file").length, 3, "read_file still ran during /plan");
  const planUser = chat.messages.find((m) => m.meta?.typed === "/plan refactor a.js");
  assert.ok(planUser && planUser.content.includes("FULL PLAN PROMPT"), "meta.typed keeps short slash command while full prompt is sent");
  // No groupChanges cue during read-only turn even after 3 reads
  assert.ok(!chat.messages.some((m) => m.meta?.groupCue), "groupChanges cue suppressed during readOnlyTurn");

  // Resume on Turn 2: still enforces readOnlyTurn AND still sends effort: medium!
  await eng.resume(chat);
  const writeBlocked = chat.messages.find((m) => m.tool_call_id === "w1");
  assert.equal(writeBlocked?.content, TEXTS.readOnlyTurn, "Resume preserves turn-scoped readOnlyTurn");
  assert.equal(sent[1].effort, "medium", "/plan turn bumped effort to medium");
  assert.equal(sent[3].effort, "medium", "Resume on /plan kept effort at medium");

  // Turn 3: normal implementation turn immediately allows edits, returns to low effort, and preserves message [0] + tools!
  await eng.ask(chat, "looks good, go ahead");
  assert.equal(host.ran.filter(([name]) => name === "edit_file").length, 1, "edit_file succeeds on next turn after /plan");
  assert.equal(sent[5].effort, "low", "effort automatically returns to low on next turn");
  assert.equal(sent[5].messages[0].content, sent[0].messages[0].content, "message [0] never mutated entering or leaving /plan");
  assert.deepEqual(sent[5].tools, sent[0].tools, "tools array never mutated entering or leaving /plan");
  assert.equal(JSON.stringify(sent[5].messages.slice(0, sent[0].messages.length)), JSON.stringify(sent[0].messages),
    "entire prefix stays byte-for-byte cache-warm across normal -> /plan -> implement");

  // Turn 4: org effortLocked prevents one-turn boost
  effortLocked = true;
  await eng.ask(chat, "PLAN LOCKED", { readOnlyTurn: true, effort: "medium" });
  assert.equal(sent[sent.length - 1].effort, "low", "effortLocked overrides workflow boost");
});

test("pruneCompacted caps unreachable pre-compaction tool tails and strips old extra_content without touching active turns", async () => {
  const { pruneCompacted, COMPACTED_TOOL_KEEP_CHARS } = require("../src/engine.js");
  const bigBefore = "B".repeat(25_000);
  const bigAfter = "A".repeat(25_000);
  const sig = { google: { thought_signature: "SIG".repeat(100) } };
  const chat = Engine.newChat();
  chat.messages.push(
    { role: "user", content: "turn 1" },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "read_file", arguments: "{}" }, extra_content: sig }] },
    { role: "tool", tool_call_id: "t1", content: bigBefore },
    { role: "assistant", content: "done 1" },
    { role: "user", content: "turn 2" },
    { role: "assistant", content: "", tool_calls: [{ id: "t2", type: "function", function: { name: "read_file", arguments: "{}" }, extra_content: sig }] },
    { role: "tool", tool_call_id: "t2", content: bigAfter },
    { role: "assistant", content: "done 2" },
  );
  chat.compaction = { through: 4, summary: "Recap of turn 1." };
  pruneCompacted(chat);

  // Pre-compaction messages (0..3) are pruned cleanly.
  assert.equal(chat.messages[2].content.length, COMPACTED_TOOL_KEEP_CHARS + 2, "pre-compaction tool result capped at 6k + ellipsis");
  assert.ok(chat.messages[2].content.endsWith("\n…"));
  assert.equal(chat.messages[1].tool_calls[0].extra_content, undefined, "pre-compaction thought signature stripped");

  // Active-epoch messages (4..7) stay byte-for-byte untouched for prompt caching.
  assert.equal(chat.messages[6].content, bigAfter, "active-epoch tool result untouched");
  assert.deepEqual(chat.messages[5].tool_calls[0].extra_content, sig, "active-epoch thought signature preserved");
});

test("Phase 1 & 3 hardening: cached IN_TASK_CEILING trim, per-epoch cache pinning, pruneCompacted args/raw, removeTurn liveHash reset, locked Assist fold, mid-turn systemPrompt skip, and incremental prefixHash", async () => {
  const { pruneCompacted, epochCacheSettings, pinnedPrefixOf, removeTurn, IN_TASK_CEILING } = require("../src/engine.js");
  const { prefixHash } = require("../src/assist.js");
  const { GatewayError } = require("../src/gateway.js");
  const { systemPrompt } = require("../src/prompt.js");

  // 1. Cached trim() skips normal 60k history, but still triggers last-resort stubbing past IN_TASK_CEILING * compactAt.
  const runaway = Engine.newChat();
  const giant = "X".repeat(200_000); // ~50k tokens each -> 250k across 5 results (> 2 * 100k ceiling)
  runaway.messages.push(
    { role: "user", content: "huge task" },
    { role: "assistant", content: "", tool_calls: [1, 2, 3].map((n) => ({ id: `g${n}`, type: "function", function: { name: "read_file", arguments: `{"path":"f${n}.js"}` } })) },
    ...[1, 2, 3].map((n) => ({ role: "tool", tool_call_id: `g${n}`, content: giant, meta: { name: "read_file", summary: `Read f${n}.js` } })),
    { role: "assistant", content: "", tool_calls: [{ id: "g4", type: "function", function: { name: "read_file", arguments: '{"path":"f4.js"}' } }] },
    { role: "tool", tool_call_id: "g4", content: giant, meta: { name: "read_file", summary: "Read f4.js" } },
    { role: "assistant", content: "", tool_calls: [{ id: "g5", type: "function", function: { name: "read_file", arguments: '{"path":"f5.js"}' } }] },
    { role: "tool", tool_call_id: "g5", content: giant, meta: { name: "read_file", summary: "Read f5.js" } },
  );
  assert.equal(IN_TASK_CEILING, 2);
  assert.equal(trim(runaway, 225_000, { cacheDiscount: "on" }), false, "250k stays under 450k cached ceiling");
  assert.equal(trim(runaway, 100_000, { cacheDiscount: "on" }), true, "250k exceeds 200k ceiling -> last-resort trim engages");
  assert.equal(runaway.messages.find((m) => m.tool_call_id === "g1").meta.stub, true, "oldest non-fresh result stubbed");
  assert.equal(runaway.messages.find((m) => m.tool_call_id === "g5").meta.stub, undefined, "freshest result kept");

  // 2. Per-epoch pinning: mid-epoch "auto" flip to "off" keeps pinned epoch on + compactAt, while explicit "off" unpins.
  const epChat = Engine.newChat();
  epChat.messages.push({ role: "user", content: "hi" });
  /** @type {any} */ (epChat).cachePrefix = { epoch: 0, readOnly: false, hasDocs: true, hasGit: true, system: "SYS", liveHash: "h", compactAt: 225_000 };
  assert.deepEqual(epochCacheSettings(epChat, { promptCaching: "auto", cacheDiscount: "off", compactAt: 100_000 }),
    { cacheDiscount: "on", compactAt: 225_000 }, "auto flip mid-epoch preserves pinned mode & compactAt");
  assert.deepEqual(epochCacheSettings(epChat, { promptCaching: "off", cacheDiscount: "off", compactAt: 100_000 }),
    { cacheDiscount: "off", compactAt: 100_000 }, "explicit user off takes effect immediately");

  // 3. pruneCompacted slims oversized pre-compaction write_file args (>2KB) to { path } and drops meta.raw/meta.sent.
  const pChat = Engine.newChat();
  pChat.messages.push(
    { role: "user", content: "write big", meta: { sent: "huge sent blob" } },
    { role: "assistant", content: "ok", meta: { raw: "huge raw blob" }, tool_calls: [
      { id: "w1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "src/app.js", content: "A".repeat(10_000) }) } },
    ] },
    { role: "tool", tool_call_id: "w1", content: "Wrote src/app.js." },
    { role: "assistant", content: "done" },
    { role: "user", content: "active" },
  );
  pChat.compaction = { through: 4, summary: "Recap" };
  pruneCompacted(pChat);
  assert.equal(pChat.messages[0].meta.sent, undefined);
  assert.equal(pChat.messages[1].meta.raw, undefined);
  assert.deepEqual(JSON.parse(pChat.messages[1].tool_calls[0].function.arguments), { path: "src/app.js" });

  // 4. removeTurn resets cachePrefix.liveHash when removing a turn that carried meta.systemUpdate, AND mid-turn steps skip systemPrompt().
  let sysCalls = 0;
  let liveRule = "Rule A";
  const host = fakeHost({ tools: { read_file: () => ({ output: "1\tok", summary: "Read a.js" }) } });
  host.systemPrompt = async () => { sysCalls++; return systemPrompt({ workspace: "C:\\w", rules: liveRule }); };
  const sentReqs = [];
  const client = {
    async reply(req) {
      sentReqs.push(JSON.parse(JSON.stringify(req.messages)));
      if (sentReqs.length === 1) return { content: "", calls: [call("r1", "read_file", { path: "a.js" })], finishReason: "tool_calls", usage: { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510 }, credits: null };
      return { content: "Answer.", calls: [], finishReason: "stop", usage: { prompt_tokens: 600, completion_tokens: 10, total_tokens: 610 }, credits: null };
    },
  };
  const chat = Engine.newChat();
  chat.titleSource = "user";
  const eng = new Engine({ client, host, retryDelays: [0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 225_000, maxRounds: 10, cacheDiscount: "on" }), onEvent: () => {} });
  await eng.ask(chat, "turn 1"); // 2 steps: step 1 calls systemPrompt(), step 2 skips it!
  assert.equal(sysCalls, 1, "mid-turn cached step skipped redundant host.systemPrompt() call");
  liveRule = "Rule B";
  await eng.ask(chat, "turn 2"); // delivers Rule B via meta.systemUpdate
  const turn2Idx = chat.messages.findIndex((m) => m.role === "user" && m.meta?.typed === "turn 2");
  assert.ok(chat.messages[turn2Idx].meta?.systemUpdate, "turn 2 received systemUpdate");
  removeTurn(chat, turn2Idx, true);
  assert.ok(pinnedPrefixOf(chat, "", { cacheDiscount: "on" }).pinned, "cachePrefix survives removing turn 2");
  await eng.ask(chat, "turn 2 retry"); // must re-deliver Rule B since the earlier turn carrying it was removed!
  assert.match(sentReqs.at(-1).at(-1).content, /Rule B/, "removeTurn reset liveHash so active rules update is re-delivered");

  // 5. Locked Assist fold: once Tool lane sends an unclosed Assist call folded, closing on Tool lane keeps it folded forever.
  const foldChat = Engine.newChat();
  foldChat.messages.push(
    { role: "user", content: "start" },
    { role: "assistant", content: "Checking.", meta: { lane: "assist", raw: 'Checking.\n```tool\n{"tool":"read_file","path":"a.js"}\n```' },
      tool_calls: [{ id: "a1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }] },
    { role: "tool", tool_call_id: "a1", content: "1\thello", meta: { name: "read_file", summary: "Read a.js" } },
  );
  const firstSent = outbound(foldChat, "SYS", () => "", { cacheDiscount: "on", lockFold: true });
  assert.equal(foldChat.messages[1].meta.folded, true, "lockFold records fold decision on first Tool send");
  foldChat.messages.push({ role: "assistant", content: "Finished on Tool lane." }, { role: "user", content: "next turn" });
  const secondSent = outbound(foldChat, "SYS", () => "", { cacheDiscount: "on", lockFold: true });
  assert.equal(JSON.stringify(secondSent.slice(0, firstSent.length)), JSON.stringify(firstSent), "Assist call stays folded across Tool completion (prefix byte-identical)");

  // 6. Stateful Assist uncertain reset (0 partial text) skips in-session retry and carries over cleanly.
  let assistReqCount = 0;
  const assistSent = [];
  const assistClient = {
    async reply(req) {
      assistReqCount++;
      assistSent.push({ session: req.session, noUncertainRetry: req.noUncertainRetry });
      if (assistReqCount === 1) throw new GatewayError("socket reset", { transient: true, uncertain: true });
      return { content: "Recovered cleanly.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }, credits: null, session: { fields: { id: "s2" } } };
    },
  };
  const aChat = Engine.newChat();
  aChat.titleSource = "user";
  aChat.messages.push({ role: "user", content: "first" }, { role: "assistant", content: "hi", meta: { lane: "assist", raw: "hi" } });
  aChat.assist = { fields: { id: "s1" }, model: "a-model", held: 2, heldHash: prefixHash(aChat.messages, 2), told: "", startedAt: Date.now(), usedAt: Date.now() };
  const aEng = new Engine({ client: assistClient, host: { ...fakeHost(), assistContext: async () => ({ workspace: "C:\\w" }) }, retryDelays: [0],
    settings: () => ({ model: "a-model", assistModels: ["a-model"], assistSessionBlock: "sess", compactAt: 100_000, maxRounds: 10 }), onEvent: () => {} });
  await aEng.ask(aChat, "second");
  assert.equal(assistSent.length, 2, "failed once stateful, then carried over once (never retried inside same session)");
  assert.equal(assistSent[0].noUncertainRetry, true);
  assert.ok(assistSent[0].session && !assistSent[1].session, "carry-over started a clean session");

  // 7. Incremental prefixHash matches fresh hash bit-for-bit across appends AND detects deep in-place arg mutation.
  const msgs = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "read_file", arguments: '{"path":"a.js"}' } }] },
  ];
  const h1 = prefixHash(msgs, 2);
  msgs.push({ role: "tool", tool_call_id: "1", content: "ok" });
  const h2Inc = prefixHash(msgs, 3);
  const h2Fresh = prefixHash(msgs.map((m) => JSON.parse(JSON.stringify(m))), 3);
  assert.equal(h2Inc, h2Fresh, "incremental prefixHash is bit-for-bit identical to fresh hash");
  msgs[1].tool_calls[0].function.arguments = '{"path":"b.js"}';
  const h2Mut = prefixHash(msgs, 3);
  assert.notEqual(h2Mut, h2Inc, "incremental prefixHash detects deep in-place argument mutation");
});

test("Tool chats run past 50 rounds with default maxRounds: 0 without hitting a cap or wrap-up cutoff", async () => {
  const replies = [
    ...Array.from({ length: 55 }, (_, i) => ({ calls: [call(`c${i}`, "read_file", { path: `file_${i}.js` })] })),
    { content: "All 55 steps finished." },
  ];
  const client = fakeClient(replies);
  const events = [];
  const chat = Engine.newChat();
  chat.titleSource = "user";
  await engine(client, fakeHost(), events, { maxRounds: 0 }).ask(chat, "Finish 55 steps");
  const results = chat.messages.filter((m) => m.role === "tool");
  assert.equal(results.length, 55);
  assert.equal(chat.limitHit, undefined);
  assert.ok(!results.some((m) => /replies? with tool calls left|last reply with tool calls allowed/i.test(m.content)));
  const done = events.find((e) => e.type === "done");
  assert.ok(done && done.limit === undefined);

  // Resuming an older chat that previously hit a finite round cap under uncapped maxRounds: 0 never mentions "Infinity".
  const oldCapped = Engine.newChat();
  oldCapped.titleSource = "user";
  oldCapped.limitHit = true;
  oldCapped.messages.push({ role: "user", content: "Start" }, { role: "assistant", content: "Paused at limit." });
  const resumeClient = fakeClient([{ content: "Finished." }]);
  await engine(resumeClient, fakeHost(), [], { maxRounds: 0 }).resume(oldCapped);
  const resumePrompt = oldCapped.messages.find((m) => m.role === "user" && m.meta?.resume)?.content || "";
  assert.match(resumePrompt, /round limit has been lifted/i);
  assert.doesNotMatch(resumePrompt, /Infinity/);
});

test("panel responsiveness: prompt publish, two-window batch ownership through final save, and single Worked accounting on failed saves", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const { ChatStore } = require("../src/store.js");

  // 1. Plain turn: user message publishes before save, finishing fires before the single combined final checkpoint.
  const order = [];
  let saveCount = 0;
  const host = {
    ...fakeHost(),
    async save() {
      const n = ++saveCount;
      order.push(`save-start:${n}`);
      await new Promise((r) => setTimeout(r, 15));
      order.push(`save-end:${n}`);
    },
  };
  const chat = Engine.newChat();
  chat.titleSource = "user";
  await new Engine({
    client: fakeClient([{ content: "Fast clean answer." }]),
    host,
    settings: () => ({ model: "model-a", effort: "low", maxRounds: 0, compactAt: 100_000 }),
    onEvent: (e) => {
      if (["busy", "message", "finishing", "done"].includes(e.type)) {
        order.push(e.type === "busy" ? `busy:${e.busy}` : e.type);
      }
    },
  }).ask(chat, "Ping");
  assert.ok(order.indexOf("message") < order.indexOf("save-end:1"), `expected user message before save-end:1, got ${order.join(", ")}`);
  assert.ok(order.indexOf("finishing") !== -1 && order.indexOf("finishing") < order.indexOf("save-start:2"), `expected finishing before final save, got ${order.join(", ")}`);
  assert.equal(saveCount, 2, "clean single-turn reply uses 2 saves total (user + combined final answer/worked)");
  assert.ok(typeof chat.messages[0]?.meta?.worked === "number" && chat.messages[0].meta.worked > 0);

  // 2. Two-window tool-batch race: final answer save keeps batchOwner intact, blocking a second window until release in finally.
  const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), "solder-race-"));
  try {
    const owner = new ChatStore(raceDir), peer = new ChatStore(raceDir);
    const c = Engine.newChat();
    c.titleSource = "user";
    let n = 0, attempted = false, peerCalls = 0, peerErr = "";
    const read = () => ({ content: "", calls: [call("r1", "read_file", { path: "a" })] });
    const settings = () => ({ model: "model-a", maxRounds: 5, compactAt: 100_000 });
    const eng2 = new Engine({
      settings,
      client: { reply: async () => (peerCalls++, { content: "peer done", calls: [] }) },
      host: { ...fakeHost(), save: (ch) => peer.save(ch) },
      onEvent: () => {},
    });
    const events = [];
    const eng1 = new Engine({
      settings,
      client: { reply: async () => n++ ? { content: "owner final", calls: [] } : read() },
      host: {
        ...fakeHost(),
        save: async (ch) => {
          if (!attempted && ch.messages.at(-1)?.content === "owner final") {
            attempted = true;
            assert.ok(ch.batchOwner, "batchOwner must stay set through the final answer checkpoint");
            const loaded = peer.load(c.id);
            try { await eng2.ask(loaded, "peer message"); }
            catch (e) { peerErr = e instanceof Error ? e.message : String(e); }
          }
          await owner.save(ch);
        },
      },
      onEvent: (e) => { if (e.type === "error" || e.type === "done") events.push(e.type); },
    });
    await eng1.ask(c, "owner request");
    const disk = new ChatStore(raceDir).load(c.id);
    assert.equal(peerCalls, 0, "second window must be blocked while owner holds batch through final save");
    assert.match(peerErr, /Another window is still working on this batch/);
    assert.deepEqual(events, ["done"]);
    assert.equal(disk.messages.at(-1)?.content, "owner final");
    assert.equal(disk.batchOwner, undefined, "batchOwner must be released on disk in finally");
  } finally {
    fs.rmSync(raceDir, { recursive: true, force: true });
  }

  // 3. Rejected final checkpoint never doubles meta.worked (both tool-batch and plain turns) and always releases batchOwner.
  for (const kind of ["batch", "plain"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `solder-fail-${kind}-`));
    try {
      const store = new ChatStore(dir);
      const c = Engine.newChat();
      c.titleSource = "user";
      let n = 0, failedOnce = false;
      const start = Date.now();
      const eng = new Engine({
        settings: () => ({ model: "model-a", maxRounds: 5, compactAt: 100_000 }),
        client: {
          reply: async () => {
            await new Promise((r) => setTimeout(r, 90));
            return (kind === "plain" || n++) ? { content: "final", calls: [] } : { content: "", calls: [call("r1", "read_file", { path: "a" })] };
          },
        },
        host: {
          ...fakeHost(),
          save: async (ch) => {
            if (!failedOnce && ch.messages.at(-1)?.content === "final") {
              failedOnce = true;
              throw new Error("final checkpoint failed");
            }
            await store.save(ch);
          },
        },
        onEvent: () => {},
      });
      await eng.ask(c, "try");
      const elapsed = Date.now() - start;
      const disk = new ChatStore(dir).load(c.id);
      const worked = Number(disk.messages[0]?.meta?.worked || 0);
      assert.ok(worked > 0 && worked <= elapsed + 60, `${kind}: worked (${worked}ms) must not exceed wall time (${elapsed}ms)`);
      assert.equal(disk.batchOwner, undefined, `${kind}: batchOwner released after failed final checkpoint`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4. Combined memory step + steering + finishing + Stop: steer passes through memory.steer(), finishing clears
  //    before save, and memory.finish receives "" on clean finish vs "stopped" on Stop and "message queued" on unsent steer.
  for (const mode of ["clean", "stop", "queued"]) {
    const finishReasons = [];
    const steered = [];
    let step = 0;
    const chatM = Engine.newChat();
    chatM.titleSource = "user";
    let engM;
    const mem = {
      recall: async () => ({ binding: "b", mode: "Keywords", matches: [], change: "" }),
      estimateChars: () => 0,
      context: () => "",
      prepare: (req) => req,
      stream: () => (c) => c,
      extract: (r) => r,
      operate: () => {},
      steer: (t) => steered.push(t),
      finish: (reason) => { finishReasons.push(reason); return false; },
      done: false,
    };
    const saveGate = mode === "clean" ? null : (() => { let r; const p = new Promise((x) => { r = x; }); return { p, r }; })();
    let hitFinalSave = false;
    engM = new Engine({
      settings: () => ({ model: "model-a", maxRounds: 6, compactAt: 100_000 }),
      host: {
        ...fakeHost(),
        memory: mem,
        save: async (ch) => {
          if (saveGate && !hitFinalSave && ch.messages.at(-1)?.role === "assistant") {
            hitFinalSave = true;
            if (mode === "stop") engM.stop();
            if (mode === "queued") engM.steer("follow up during save");
            saveGate.r();
          }
        },
      },
      client: {
        reply: async () => {
          step++;
          if (step === 1 && mode === "clean") {
            engM.steer("steer during memory step");
            return { content: "", calls: [], memoryStep: { kind: "search" }, finishReason: "stop", usage: { total_tokens: 10 } };
          }
          return { content: "Final memory answer.", calls: [], finishReason: "stop", usage: { total_tokens: 10 } };
        },
      },
      onEvent: () => {},
    });
    await engM.ask(chatM, "Use tabs for ledger exports.");
    assert.deepEqual(finishReasons, [mode === "clean" ? "" : mode === "stop" ? "stopped" : "message queued"]);
    if (mode === "clean") assert.deepEqual(steered, ["steer during memory step"]);
  }
});
