// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { Engine, parseArguments, supersedeReads, repeatReads } = require("../src/engine.js");
const { TEXTS, RESULTS } = require("../src/prompt.js");

/** A fake gateway: each reply() takes the next scripted answer (an object, or a function of the request). @param {any[]} script */
function fakeClient(script) {
  return {
    async reply(/** @type {any} */ request) {
      const next = script.shift();
      if (!next) throw new Error("no more scripted replies");
      const value = typeof next === "function" ? next(request) : next;
      return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...value };
    },
  };
}
const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) => ({ id, name, arguments: JSON.stringify(args) });

/** @param {any} [options] */
function fakeHost({ tools = {}, approval = /** @type {any} */ (null), needsApproval = (/** @type {string} */ name, /** @type {any} */ args) => name === "write_file" && String(args.path).startsWith("C:") ? "outside" : null } = {}) {
  const ran = /** @type {any[]} */ ([]);
  return {
    ran, approval, needsApproval,
    async systemPrompt() { return "SYSTEM"; },
    async runTool(/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) {
      ran.push([name, args, ctx]);
      const fn = /** @type {any} */ (tools)[name];
      return fn ? fn(args, ctx) : { output: `${name} ok`, summary: `${name} done` };
    },
    /** @type {(chat: any) => Promise<void>} */
    async save() {},
  };
}

/** @param {any} client @param {any} host @param {any[]} [events] */
function engine(client, host, events = []) {
  const e = new Engine({ client, host, retryDelays: [0, 0], now: () => new Date(2026, 10, 4, 14, 5),
    settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30 }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "approval" && host.approval) setImmediate(() => e.decide(event.id, host.approval(event)));
    } });
  return e;
}

test("Tool lane: valid arguments are taken as written, and a path's single backslashes keep their \\t and \\n", () => {
  assert.deepEqual(parseArguments("write_file", '{"path": "a.js", "content": "x = [1,]; re = /a{1,}/",}', false).args, { path: "a.js", content: "x = [1,]; re = /a{1,}/" });
  assert.equal(parseArguments("read_file", String.raw`{"path": "src\tools\run.ps1"}`, false).args.path, "src\\tools\\run.ps1");
  assert.equal(parseArguments("read_file", String.raw`{"file_path": "C:\Users\me\new\b.ps1"}`, false).args.path, "C:\\Users\\me\\new\\b.ps1");
  assert.deepEqual(parseArguments("edit_file", String.raw`{"path": "a\b.txt", "old_text": "a\tb", "new_text": "c\nd"}`, false).args,
    { path: "a\\b.txt", old_text: "a\tb", new_text: "c\nd" }, "text arguments are never touched");
});

test("a read that brought back no lines (past the end, a skill already read) or shortened long lines never cuts an earlier read", () => {
  const body = "x".repeat(3000);
  /** @param {[string, any, string, string][]} reads id, args, summary, output */
  const chatOf = (reads) => ({ ...Engine.newChat(), messages: [
    { role: "user", content: "go", meta: {} },
    ...reads.flatMap(([id, args, summary, output]) => [
      { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: JSON.stringify(args) } }] },
      { role: "tool", tool_call_id: id, content: output, meta: { name: "read_file", summary } }]),
  ] });
  const whole = /** @type {[string, any, string, string]} */ (["1", { path: "app.js" }, "Read app.js · 120 lines", body]);
  // Past the end.
  let chat = chatOf([whole, ["2", { path: "app.js", start_line: 500 }, "Read app.js · past the end", RESULTS.pastEnd("app.js", 120)]]);
  assert.equal(supersedeReads(chat), 0);
  assert.equal(repeatReads(chat).again, 0, "not a repeat read either");
  // A skill, already in the chat.
  chat = chatOf([whole, ["2", { path: "app.js" }, "Skill app · already in this chat", RESULTS.skillAgain("app")]]);
  assert.equal(supersedeReads(chat), 0);
  // All of it again, but with a long line shown only by its start: it doesn't hold every line.
  const shortened = "1\tconst a = 1;\n2\t" + "y".repeat(200) + "…\n" + RESULTS.longLine(2, 9000, true) + "\n3\tend";
  chat = chatOf([whole, ["2", { path: "app.js" }, "Read app.js · 120 lines", shortened]]);
  assert.equal(supersedeReads(chat), 0);
  chat = chatOf([whole, ["2", { path: "app.js" }, "Read app.js · 120 lines", "1\t" + "z".repeat(100) + "…\n" + RESULTS.longLine(1, 90_000, false)]]);
  assert.equal(supersedeReads(chat), 0, "the other wording too");
  // As before: a whole read again cuts the older one, and a part of it covered.
  chat = chatOf([["1", { path: "app.js", start_line: 10, end_line: 50 }, "Read app.js · lines 10–50 of 120", body], ["2", { path: "app.js" }, "Read app.js · 120 lines · with your note", body]]);
  assert.equal(supersedeReads(chat), 1);
  assert.equal(repeatReads(chatOf([whole, ["2", { path: "app.js", start_line: 3, end_line: 9 }, "Read app.js · lines 3–9 of 120", body]])).again, 1);
});

test("a batch of reads leaves no abort listeners behind on the signal", async () => {
  let signal = /** @type {AbortSignal | null} */ (null);
  let left = -1;
  const reads = Array.from({ length: 24 }, (_, i) => call(`r${i}`, "read_file", { path: `f${i}.js` }));
  const host = fakeHost({ tools: { read_file: (/** @type {any} */ args, /** @type {any} */ ctx) => { signal = ctx.signal; return { output: "1\tx", summary: `Read ${args.path} · 1 lines` }; } } });
  const client = fakeClient([{ calls: reads }, () => { left = signal ? getEventListeners(signal, "abort").length : -2; return { content: "Done." }; }]);
  await engine(client, host).ask(Engine.newChat(), "read them");
  assert.equal(host.ran.length, 24);
  assert.equal(left, 0);
});

test("Stop pressed while the final answer is saved: the answer is kept, and a queued message goes back, not out", async () => {
  const events = /** @type {any[]} */ ([]);
  const host = fakeHost();
  /** @type {Engine} */
  let e;
  const client = fakeClient([() => { e.steer("and then this"); return { content: "Here's the answer." }; }]);
  e = engine(client, host, events);
  host.save = async (/** @type {any} */ chat) => { if (chat.messages.at(-1)?.role === "assistant" && e.controller && !e.controller.signal.aborted) e.stop(); };
  const chat = Engine.newChat();
  await e.ask(chat, "a question");
  assert.equal(chat.messages.at(-1)?.content, "Here's the answer.");
  const unsent = events.find((event) => event.type === "steer-unsent");
  assert.ok(unsent);
  assert.equal(unsent.text, "and then this");
  assert.equal(unsent.send, false);
});

test("a read you decline stops the rest of the reply, a change after it included", async () => {
  const host = fakeHost({ approval: () => ({ decision: "decline" }),
    needsApproval: (/** @type {string} */ name, /** @type {any} */ args) => String(args.path).startsWith("C:") ? "outside" : null });
  const chat = Engine.newChat();
  await engine(fakeClient([{ calls: [call("r", "read_file", { path: "C:/elsewhere/a.txt" }), call("w", "write_file", { path: "b.txt", content: "x" }),
    call("f", "find_files", { glob: "*.js" })] }, { content: "ok" }]), host).ask(chat, "go");
  assert.deepEqual(host.ran, [], "nothing ran");
  const said = (/** @type {string} */ id) => chat.messages.find((m) => m.tool_call_id === id)?.content;
  assert.equal(said("r"), TEXTS.declined);
  assert.equal(said("w"), TEXTS.notRun);
  assert.equal(said("f"), TEXTS.notRun);
});

test("problems settled after a reply's edits are saved and shown, and edits by another agent's name for path are grouped", async () => {
  const events = /** @type {any[]} */ ([]);
  const host = fakeHost();
  /** @type {any[]} */
  const hints = [];
  host.runTool = async (name, args, ctx) => { hints.push([args.path, ctx.edit]); return { output: `${name} ok`, summary: "Edited" }; };
  /** @type {any} */ (host).settleEdits = async (/** @type {string} */ group) => group === "e1" ? [{ path: "src/a.js", text: "\nNew problems in src/a.js", summary: " · 1 new problem" }] : [];
  let saved = "";
  host.save = async (chat) => { saved = JSON.stringify(chat); };
  let savedBeforeNext = "";
  const client = fakeClient([
    { calls: [call("e1", "edit_file", { file_path: "src/a.js", old_text: "1", new_text: "2" }), call("e2", "edit_file", { file_path: "src/a.js", old_text: "3", new_text: "4" })] },
    () => { savedBeforeNext = saved; return { content: "ok" }; },
  ]);
  const chat = Engine.newChat();
  await engine(client, host, events).ask(chat, "edit");
  assert.deepEqual(hints, [["src/a.js", { group: "e1", more: true }], ["src/a.js", { group: "e1", more: true }]]);
  const e2 = chat.messages.find((m) => m.tool_call_id === "e2");
  assert.match(String(e2?.content), /New problems in src\/a\.js$/);
  assert.match(savedBeforeNext, /New problems in src\/a\.js/, "saved before the next request");
  const second = events.indexOf(events.filter((event) => event.type === "thinking")[1]);
  assert.equal(events.slice(0, second).filter((event) => event.type === "message").length, 5, "your message, the reply, two results, then once more with the problems");
});

test("steering during a file edit pauses unstarted edits, approvals and lookahead in Tool and Assist while keeping Stop distinct", async () => {
  const calls = [
    call("e1", "edit_file", { path: "a.js", old_text: "1", new_text: "2" }),
    call("e2", "edit_file", { path: "b.js", old_text: "1", new_text: "2" }),
    call("w1", "write_file", { path: "c.js", content: "hi" }),
    call("r1", "remove_item", { path: "d.js" }),
  ];
  const assistReply = calls.map((c) => "```tool\n" + JSON.stringify({ tool: c.name, ...JSON.parse(c.arguments) }) + "\n```").join("\n");
  for (const lane of ["tool", "assist"]) {
    const ran = /** @type {string[]} */ ([]);
    const approvals = /** @type {string[]} */ ([]);
    const events = /** @type {any[]} */ ([]);
    const sent = /** @type {any[]} */ ([]);
    /** @type {Engine} */
    let eng;
    let step = 0;
    eng = new Engine({
      settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 0, assistMaxRounds: 10,
        ...(lane === "assist" ? { assistModels: ["model-a"] } : {}) }),
      client: { async reply(req) {
        sent.push(req);
        step++;
        if (step === 1) return lane === "assist"
          ? { content: assistReply, calls: [], finishReason: "stop", usage: { total_tokens: 10 } }
          : { content: "", calls, finishReason: "tool_calls", usage: { total_tokens: 10 } };
        return { content: "redirected", calls: [], finishReason: "stop", usage: { total_tokens: 10 } };
      } },
      host: {
        systemPrompt: async () => "SYSTEM",
        assistContext: async () => ({ workspace: "W" }),
        save: async () => {},
        needsApproval: (name) => (name === "remove_item" ? "remove?" : null),
        settleEdits: async () => [{ path: "a.js", text: "\nNo new problems.", summary: "" }],
        runTool: async (name, args) => {
          ran.push(`${name}:${args.path}`);
          if (args.path === "a.js") eng.steer("Leave b, c and d alone.");
          return { output: `Edited ${args.path}`, summary: `Edited ${args.path}`, change: { path: args.path, backup: "b-" + args.path } };
        },
      },
      onEvent: (ev) => {
        events.push(ev);
        if (ev.type === "approval") { approvals.push(`${ev.name}:${ev.args.path}`); setImmediate(() => eng.decide(ev.id, { decision: "allow" })); }
      },
    });
    const chat = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "Steer" };
    await eng.ask(chat, "update all four");
    assert.deepEqual(ran, ["edit_file:a.js"], `${lane}: only the started edit ran`);
    assert.deepEqual(approvals, [], `${lane}: no approval card opened after steer`);
    const tools = chat.messages.filter((m) => m.role === "tool");
    assert.equal(tools.length, 4, `${lane}: 1:1 protocol pairing preserved`);
    assert.equal(tools[0].meta.change.backup, "b-a.js", `${lane}: started Undo record kept`);
    assert.match(tools[0].content, /No new problems\./, `${lane}: settled diagnostics kept`);
    assert.equal(tools[1].content, TEXTS.notRunSteered);
    assert.equal(tools[2].content, TEXTS.notRunSteered);
    assert.ok(tools[3].content.startsWith(TEXTS.notRunSteered));
    assert.equal(events.filter((e) => e.type === "steer-sent").length, 1, `${lane}: steer delivered once`);
    assert.equal(sent.length, 2, `${lane}: model received steer on next step`);
    const nextPayload = JSON.stringify(sent[1].messages);
    assert.match(nextPayload, /Leave b, c and d alone\./);
    if (lane === "assist") {
      assert.doesNotMatch(nextPayload, /the user sent a new message/, "Assist receives first-person wording");
      assert.match(nextPayload, /I sent a new message/);
    }
  }

  // Already-started lookahead reads complete and keep their results; unstarted reads and trailing edits are skipped.
  const ranReads = /** @type {string[]} */ ([]);
  const readCalls = [
    ...Array.from({ length: 10 }, (_, i) => call(`r${i}`, "read_file", { path: `f${i}.js` })),
    call("ed", "edit_file", { path: "f0.js", old_text: "1", new_text: "2" }),
  ];
  /** @type {Engine} */
  let engLook;
  let lookStep = 0;
  engLook = new Engine({
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 0 }),
    client: { async reply() {
      lookStep++;
      if (lookStep === 1) return { content: "", calls: readCalls, finishReason: "tool_calls", usage: { total_tokens: 10 } };
      return { content: "done", calls: [], finishReason: "stop", usage: { total_tokens: 10 } };
    } },
    host: {
      systemPrompt: async () => "SYSTEM",
      save: async () => {},
      needsApproval: () => null,
      runTool: async (name, args) => {
        ranReads.push(`${name}:${args.path}`);
        if (args.path === "f0.js") {
          await new Promise((r) => setImmediate(r)); // let initial lookahead start
          engLook.steer("Stop after current reads");
        }
        return { output: `content of ${args.path}`, summary: `Read ${args.path}` };
      },
    },
    onEvent: () => {},
  });
  const lookChat = Engine.newChat();
  await engLook.ask(lookChat, "read 10 then edit");
  assert.ok(ranReads.includes("read_file:f0.js") && ranReads.includes("read_file:f1.js"), "already-started lookahead reads ran");
  assert.ok(!ranReads.includes("read_file:f8.js") && !ranReads.includes("read_file:f9.js"), "unstarted reads beyond lookahead were skipped");
  assert.ok(!ranReads.includes("edit_file:f0.js"), "trailing edit did not run");
  const lookTools = lookChat.messages.filter((m) => m.role === "tool");
  assert.equal(lookTools.length, 11);
  assert.equal(lookTools[1].content, "content of f1.js", "already-started read result preserved");
  assert.equal(lookTools[8].content, TEXTS.notRunSteered);
  assert.ok(lookTools[10].content.startsWith(TEXTS.notRunSteered));

  // Contrasting Stop control: halts with notRunStopped, sends no second request, preserves started Undo record.
  const stopRan = /** @type {string[]} */ ([]);
  const stopEvents = /** @type {any[]} */ ([]);
  let stopReqs = 0;
  /** @type {Engine} */
  let engStop;
  engStop = new Engine({
    settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 0 }),
    client: { async reply() {
      stopReqs++;
      return { content: "", calls, finishReason: "tool_calls", usage: { total_tokens: 10 } };
    } },
    host: {
      systemPrompt: async () => "SYSTEM",
      save: async () => {},
      needsApproval: (name) => (name === "remove_item" ? "remove?" : null),
      runTool: async (name, args) => {
        stopRan.push(`${name}:${args.path}`);
        if (args.path === "a.js") {
          engStop.steer("queued before stop");
          engStop.stop();
        }
        return { output: `Edited ${args.path}`, summary: `Edited ${args.path}`, change: { path: args.path, backup: "b-stop" } };
      },
    },
    onEvent: (ev) => stopEvents.push(ev),
  });
  const stopChat = Engine.newChat();
  await engStop.ask(stopChat, "update all four");
  assert.deepEqual(stopRan, ["edit_file:a.js"]);
  assert.equal(stopReqs, 1, "Stop does not send another request");
  const stopTools = stopChat.messages.filter((m) => m.role === "tool");
  assert.equal(stopTools.length, 4);
  assert.equal(stopTools[0].meta.change.backup, "b-stop");
  assert.equal(stopTools[1].content, TEXTS.notRunStopped);
  assert.equal(stopTools[3].content, TEXTS.notRunStopped);
  assert.ok(stopEvents.some((e) => e.type === "stopped"));
  assert.ok(stopEvents.some((e) => e.type === "steer-unsent" && e.send === false));
});

test("#15/#23: cached prefix refreshes when switching non-Git -> Git pin without mid-turn lookups, and keeps warm prefix on Git -> non-Git", async () => {
  const { pinnedPrefixOf } = require("../src/engine.js");
  const { systemPrompt } = require("../src/prompt.js");
  let hasGit = false;
  let folder = "C:\\work\\plain";
  let systemCalls = 0;
  const requests = /** @type {{tools: string[], sys: string}[]} */ ([]);
  const dropEvents = /** @type {any[]} */ ([]);
  let script = /** @type {{calls?: any[], content?: string, cached: number}[]} */ ([]);
  const eng = new Engine({
    settings: () => ({ model: "model-a", compactAt: 225_000, maxRounds: 0, cacheDiscount: "on", hasGit }),
    host: {
      systemPrompt: async () => { systemCalls++; return systemPrompt({ workspace: folder }); },
      save: async () => {},
      needsApproval: () => null,
      runTool: async () => ({ output: "ok", summary: "ok" }),
    },
    client: {
      async reply(req) {
        const next = script.shift() || { content: "ok", cached: 45_000 };
        requests.push({
          tools: (req.tools || []).map((/** @type {any} */ t) => t.function.name),
          sys: req.messages[0]?.content || "",
        });
        return {
          content: next.content ?? "",
          calls: next.calls || [],
          finishReason: next.calls?.length ? "tool_calls" : "stop",
          usage: { prompt_tokens: 50_000, completion_tokens: 10, total_tokens: 50_010, prompt_tokens_details: { cached_tokens: next.cached } },
        };
      },
    },
    onEvent: (e) => { if (e.type === "cache-drop") dropEvents.push(e); },
  });
  const chat = { ...Engine.newChat(), titleSource: /** @type {const} */ ("user"), title: "GitPin" };

  // 1. Non-Git pin (2 steps): changes omitted, systemPrompt called once (zero mid-turn re-fetches).
  script = [{ calls: [call("r1", "read_file", { path: "a.txt" })], cached: 45_000 }, { content: "done 1", cached: 45_000 }];
  await eng.ask(chat, "check plain folder");
  assert.equal(systemCalls, 1, "mid-turn step reuses pinned prefix with zero extra systemPrompt calls");
  assert.ok(!requests[0].tools.includes("changes"));
  assert.ok(!requests[1].tools.includes("changes"));

  // 2. Switch pin to a Git folder (false -> true): refreshes prefix once so changes becomes available, no false cache-drop.
  hasGit = true;
  folder = "C:\\work\\repo";
  assert.equal(pinnedPrefixOf(chat, "", { model: "model-a", cacheDiscount: "on", hasGit: true }).pinned, false);
  script = [{ calls: [call("r2", "read_file", { path: "b.txt" })], cached: 0 }, { content: "done 2", cached: 45_000 }];
  await eng.ask(chat, "check git folder");
  assert.equal(systemCalls, 2, "one refresh on non-Git -> Git, zero mid-turn lookups");
  assert.ok(requests[2].tools.includes("changes"), "changes tool exposed immediately after non-Git -> Git switch");
  assert.ok(requests[3].tools.includes("changes"));
  assert.equal(dropEvents.length, 0, "intentional non-Git -> Git tool refresh is not reported as an unexplained cache drop");

  // 3. Reverse switch Git -> non-Git (true -> false): keeps warm prefix intact per SIM-023 (mirroring hasDocs), zero mid-turn lookups.
  hasGit = false;
  folder = "C:\\work\\plain";
  assert.equal(pinnedPrefixOf(chat, "", { model: "model-a", cacheDiscount: "on", hasGit: false }).pinned, true);
  script = [{ calls: [call("r3", "read_file", { path: "c.txt" })], cached: 45_000 }, { content: "done 3", cached: 45_000 }];
  await eng.ask(chat, "back to plain folder");
  assert.equal(systemCalls, 3, "only the turn-start delta check ran, zero mid-turn lookups");
  assert.equal(requests[4].sys, requests[2].sys, "warm message [0] stays pinned on Git -> non-Git");
  assert.ok(requests[4].tools.includes("changes"), "warm prefix preserved until compaction");

  // 4. After compaction, new epoch snapshots fresh hasGit: false.
  script = [{ content: "Summary.", cached: 45_000 }];
  await eng.compactNow(chat);
  script = [{ content: "after compact", cached: 0 }];
  await eng.ask(chat, "post-compact plain");
  assert.ok(!requests.at(-1)?.tools.includes("changes"), "new epoch after compaction drops stale changes tool");
});

test("a steer withdraws a pending file approval before a late Allow can start the change", async () => {
  const host = fakeHost({ needsApproval: () => "confirm", approval: () => {
    e.steer("Keep the file.");
    return { decision: "allow" };
  } });
  const events = /** @type {any[]} */ ([]);
  const calls = [call("r", "remove_item", { path: "keep.js" }), call("w", "write_file", { path: "other.js", content: "test" })];
  const e = engine(fakeClient([{ calls }, { content: "Kept." }]), host, events);
  const chat = Engine.newChat();
  chat.titleSource = "user";
  await e.ask(chat, "Remove the file.");
  assert.deepEqual(host.ran, []);
  assert.equal(events.find(ev => ev.type === "approval-done")?.decision, "withdrawn");
  assert.equal(events.filter(ev => ev.type === "steer-sent").length, 1);
  const results = chat.messages.filter(m => m.role === "tool");
  assert.equal(results.length, 2);
  assert.ok(results.every(m => m.content.startsWith(TEXTS.notRunSteered)));
});
