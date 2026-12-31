// @ts-check
"use strict";
/**
 * Focused tests for Alloy-parity mid-loop clarification question cards (`ask_user`):
 * - Pure validation & wire/history formatting (`src/asks.js`)
 * - Engine sequential 1..5 batching, sibling blocking, rejection, duplicate-skip, read-only & /plan, Stop, Steer, wait deduction, compaction/trim
 * - Store crash/reload recovery, search indexing, and Undo isolation
 * - Panel cross-kind approval isolation, chatId guard, privacy-preserving waiting status, and transcript projection
 * - Webview `#ask-dock` keyed DOM stability, drafts, Escape no-op, Ctrl+Enter submit, limit warning, double-submit lock/ack, XSS safety, and `<details class="ask-history">`
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const Module = /** @type {any} */ (require("node:module"));

const asks = require("../src/asks.js");
const { parseReply, carryPieces } = require("../src/assist.js");
const { Engine, pinnedPrefixOf, parseArguments, labelOf, outbound, trim, pruneCompacted, transcriptOf } = require("../src/engine.js");
const { ASK, TEXTS, systemPrompt } = require("../src/prompt.js");
const { ChatStore } = require("../src/store.js");
const { RunRegistry } = require("../src/runs.js");

const askCall = (/** @type {string} */ id, /** @type {any} */ args) => ({
  id,
  name: asks.ASK_TOOL_NAME,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
});

// ================================================================ 1. Pure src/asks.js validation & formatting

test("asks: schema, validText surrogates/codepoints, normalizeQuestion, duplicate options, recommended & text-only rules", () => {
  assert.equal(asks.ASK_TOOL_NAME, "ask_user");
  assert.equal(asks.TOOL_DEF.function.name, "ask_user");
  assert.equal(asks.SCHEMA.additionalProperties, false);
  assert.deepEqual(asks.SCHEMA.required, ["question"]);

  // Codepoint counting & surrogate rejection
  assert.equal(asks.validText("😀".repeat(500), 500), true, "surrogate pairs count as 1 codepoint each");
  assert.equal(asks.validText("😀".repeat(501), 500), false);
  assert.equal(asks.validText("ok\uD800bad", 100), false, "lone high surrogate rejected");
  assert.equal(asks.validText("ok\uDC00bad", 100), false, "lone low surrogate rejected");
  assert.equal(asks.validText("ok\uD800", 100), false, "trailing high surrogate rejected");

  // Valid normalization (trims question/options, defaults mode to single)
  const norm = asks.normalizeQuestion({ question: "  Pick DB?  ", options: ["  Postgres ", "SQLite"], recommended: 0 });
  assert.deepEqual(norm, { question: "Pick DB?", mode: "single", options: ["Postgres", "SQLite"], recommended: 0 });
  assert.deepEqual(asks.normalizeQuestion({ question: "Port number?" }), { question: "Port number?", mode: "single", options: [] });
  assert.deepEqual(asks.normalizeQuestion({ question: "Pick features", mode: "multiple", options: ["Auth", "Metrics", "Cache"] }),
    { question: "Pick features", mode: "multiple", options: ["Auth", "Metrics", "Cache"] });

  // Invalid cases
  assert.equal(asks.normalizeQuestion({ question: "Q", extra: 1 }), null, "unknown key rejected");
  assert.equal(asks.normalizeQuestion({ question: "   " }), null, "blank question rejected");
  assert.equal(asks.normalizeQuestion({ question: "a".repeat(501) }), null, ">500 codepoints rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q\uD800" }), null, "unpaired surrogate rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", mode: "multiple" }), null, "text-only requires mode=single");
  assert.equal(asks.normalizeQuestion({ question: "Q", recommended: 0 }), null, "text-only forbids recommended");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["Only one"] }), null, "<2 options rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["1", "2", "3", "4", "5", "6", "7"] }), null, ">6 options rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["Use  SQL", "use sql"] }), null, "whitespace+case duplicate rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["a".repeat(101), "b"] }), null, ">100 option rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["A", "B"], recommended: true }), null, "boolean recommended rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["A", "B"], recommended: 2 }), null, "out-of-range recommended rejected");
  assert.equal(asks.normalizeQuestion({ question: "Q", options: ["A", "B"], recommended: 0.5 }), null, "float recommended rejected");

  // Canonical key ignores key order and surrounding whitespace / implicit single mode
  const k1 = asks.canonicalKey(/** @type {any} */ (asks.normalizeQuestion({ question: " Pick? ", options: ["A", "B"] })));
  const k2 = asks.canonicalKey(/** @type {any} */ (asks.normalizeQuestion({ mode: "single", options: [" A", "B "], question: "Pick?" })));
  assert.equal(k1, k2);
});

test("asks: validateAnswer, formatToolOutput, buildRecord, validRecord, formatSummary & formatHistoryLine", () => {
  const single = /** @type {any} */ (asks.normalizeQuestion({ question: "Target?", options: ["Alpha", "Beta"], recommended: 1 }));
  const multi = /** @type {any} */ (asks.normalizeQuestion({ question: "Targets?", mode: "multiple", options: ["A", "B", "C"] }));
  const textOnly = /** @type {any} */ (asks.normalizeQuestion({ question: "Port?" }));

  // Skip validation
  assert.deepEqual(asks.validateAnswer(single, "skip", [], ""), { ok: true, result: { status: "skipped" } });
  assert.equal(asks.validateAnswer(single, "skip", [0], "").ok, false, "skip with selection rejected");
  assert.equal(asks.validateAnswer(single, "skip", [], "note").ok, false, "skip with text rejected");

  // Answer validation
  assert.equal(asks.validateAnswer(single, "answer", [], "   ").ok, false, "empty answer rejected");
  assert.equal(asks.validateAnswer(single, "answer", [0, 1], "").ok, false, "single mode >1 rejected");
  assert.equal(asks.validateAnswer(single, "answer", [true], "").ok, false, "boolean index rejected");
  assert.equal(asks.validateAnswer(multi, "answer", [1, 1], "").ok, false, "duplicate index rejected");
  assert.equal(asks.validateAnswer(textOnly, "answer", [0], "").ok, false, "index on text-only rejected");
  assert.equal(asks.validateAnswer(textOnly, "answer", [], "x".repeat(2001)).ok, false, ">2000 codepoints rejected");
  assert.equal(asks.validateAnswer(textOnly, "answer", [], "😀".repeat(2000)).ok, true, "2000 emoji codepoints accepted");
  assert.equal(asks.validateAnswer(textOnly, "answer", [], "bad\uDC00").ok, false, "unpaired surrogate rejected");

  const ans = asks.validateAnswer(multi, "answer", [2, 0], "  keep spaces  ");
  assert.equal(ans.ok, true);
  if (ans.ok && ans.result.status === "answered") {
    assert.deepEqual(ans.result.selected, [0, 2], "indices sorted ascending");
    assert.equal(ans.result.text, "  keep spaces  ", "raw text preserved");
    assert.equal(asks.formatToolOutput(multi, ans.result), '{"status":"answered","selected":["A","C"],"text":"  keep spaces  "}');
  }
  assert.equal(asks.formatToolOutput(single, { status: "skipped" }), '{"status":"skipped"}');

  // Records: index/total included only when total > 1
  const rec1 = asks.buildRecord(single, 1, 1, { status: "answered", selected: [1], text: "" });
  assert.equal("index" in rec1, false);
  assert.equal("total" in rec1, false);
  assert.equal(asks.validRecord(rec1), true);
  assert.equal(asks.formatSummary(rec1), "Target? — Beta");
  assert.match(asks.formatHistoryLine(rec1), /Question: Target\?\nAnswer: Beta/);

  const rec2 = asks.buildRecord(single, 2, 3, { status: "skipped" });
  assert.equal(rec2.index, 2);
  assert.equal(rec2.total, 3);
  assert.equal(asks.validRecord(rec2), true);
  assert.equal(asks.formatSummary(rec2), "Target? — Skipped");
  assert.equal(asks.validRecord({ ...rec1, selected: [9] }), false, "invalid index fails validRecord");
  assert.equal(asks.validRecord({ ...rec2, selected: [0] }), false, "skipped record with selected fails validRecord");

  // Codepoint-safe clipping never splits surrogate pairs (isWellFormed() === true)
  const boundaryQ = "a".repeat(138) + "😀" + "tail";
  const boundaryAns = "b".repeat(138) + "😀" + "more";
  const normEmoji = /** @type {any} */ (asks.normalizeQuestion({ question: boundaryQ }));
  const recEmoji = asks.buildRecord(normEmoji, 1, 1, { status: "answered", selected: [], text: boundaryAns });
  const sumEmoji = asks.formatSummary(recEmoji);
  assert.equal(sumEmoji.isWellFormed(), true, "formatSummary never splits emoji surrogate pair");
  assert.equal(labelOf("ask_user", { question: "a".repeat(78) + "😀" + "tail" }).isWellFormed(), true, "labelOf never splits emoji surrogate pair");
});

// ================================================================ 2. Engine lifecycle, batching, stop, steer, compaction

/** @param {any} [opts] */
function engineFixture(opts = {}) {
  const chat = Object.assign(Engine.newChat(), { titleSource: "user", title: "Ask Test" });
  const settings = { model: "model-a", maxRounds: 10, compactAt: 100_000, cacheDiscount: "on", ...opts.settings };
  const requests = /** @type {any[]} */ ([]);
  const events = /** @type {any[]} */ ([]);
  const ranTools = /** @type {string[]} */ ([]);
  const saveSnapshots = /** @type {number[]} */ ([]);
  const script = /** @type {any[]} */ ([...(opts.script || [])]);
  let nowMs = 1_000_000;
  const engine = new Engine({
    settings: () => settings,
    now: () => new Date(nowMs),
    retryDelays: [0, 0],
    client: {
      async reply(/** @type {any} */ req) {
        requests.push(JSON.parse(JSON.stringify(req)));
        const step = script.shift() || { content: "Done", calls: [] };
        return {
          content: step.content ?? "",
          calls: step.calls ?? [],
          finishReason: step.finishReason ?? (step.calls?.length ? "tool_calls" : "stop"),
          usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
        };
      },
    },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: "C:\\work\\app", readOnly: !!settings.readOnly }),
      needsApproval: () => null,
      runTool: async (name) => { ranTools.push(name); return { output: `${name} ok`, summary: `${name} ok` }; },
      save: async (c) => { saveSnapshots.push(c.messages.filter((/** @type {any} */ m) => m.role === "tool").length); },
    },
    onEvent: (e) => {
      events.push(e);
      if (e.type === "approval" && opts.onApproval) opts.onApproval(e, engine, { advance: (/** @type {number} */ ms) => { nowMs += ms; } });
    },
  });
  return { engine, chat, settings, requests, events, ranTools, saveSnapshots };
}

test("engine: sequential 1..5 batching, immediate per-card save, mixed-batch sibling blocking, raw args preserved, and wait-time deduction", async () => {
  const seenCards = /** @type {any[]} */ ([]);
  const rawArgs1 = '{ "question": "  Framework?  ", "options": ["React", "Vue"], "recommended": 0 }';
  const rawArgs2 = '{ "question": "Port?" }';
  const f = engineFixture({
    script: [
      {
        calls: [
          { id: "c0", name: "read_file", arguments: JSON.stringify({ path: "a.js" }) },
          askCall("c1", rawArgs1),
          { id: "c2", name: "edit_file", arguments: JSON.stringify({ path: "a.js", old_text: "x", new_text: "y" }) },
          askCall("c3", rawArgs2),
        ],
      },
      { content: "Proceeding with React on 3000." },
    ],
    onApproval(e, engine) {
      seenCards.push(e);
      assert.equal(e.kind, "ask_user");
      setTimeout(() => {
        if (e.index === 1) {
          assert.equal(f.chat.messages.filter((m) => m.role === "tool" && m.meta?.ask).length, 0, "card 1 not saved before answer");
          engine.decide(e.id, { decision: "answer", selected: [0], text: "strict mode" });
        } else {
          // Card 1 must already be persisted before card 2 appears!
          assert.equal(f.chat.messages.filter((m) => m.role === "tool" && m.meta?.ask).length, 1, "card 1 saved before card 2 shown");
          engine.decide(e.id, { decision: "answer", selected: [], text: "3000" });
        }
      }, 30);
    },
  });

  await f.engine.ask(f.chat, "Scaffold app");

  assert.equal(f.ranTools.length, 0, "non-ask_user siblings never execute");
  assert.equal(seenCards.length, 2);
  assert.deepEqual(seenCards.map((c) => [c.index, c.total]), [[1, 2], [2, 2]]);
  assert.equal(f.requests.length, 2, "single continuation request after all cards settle");

  // Original tool_call_id order preserved on continuation request
  const contTools = f.requests[1].messages.filter((/** @type {any} */ m) => m.role === "tool");
  assert.deepEqual(contTools.map((/** @type {any} */ m) => m.tool_call_id), ["c0", "c1", "c2", "c3"]);
  assert.equal(contTools[0].content, ASK.pendingSibling);
  assert.equal(contTools[1].content, '{"status":"answered","selected":["React"],"text":"strict mode"}');
  assert.equal(contTools[2].content, ASK.pendingSibling);
  assert.equal(contTools[3].content, '{"status":"answered","selected":[],"text":"3000"}');

  // Raw assistant tool_calls arguments preserved untouched
  const assistant = f.chat.messages.find((m) => m.role === "assistant" && m.tool_calls?.length);
  assert.equal(assistant?.tool_calls?.[1].function.arguments, rawArgs1);
  assert.equal(assistant?.tool_calls?.[3].function.arguments, rawArgs2);

  // Wait time deducted from meta.worked
  assert.ok(f.engine.waited >= 40, `waited ${f.engine.waited}ms tracked`);
  const worked = Number(f.chat.messages[0].meta?.worked) || 0;
  assert.ok(worked < f.engine.waited + 200, `worked (${worked}ms) excludes human wait (${f.engine.waited}ms)`);
});

test("engine: >5, malformed, cut-off, and ineligible (subagent, non-interactive, Assist) batches show 0 cards and store 0 ask records", async () => {
  const six = Array.from({ length: 6 }, (_, i) => askCall(`q${i}`, { question: `Q${i}?` }));
  const cases = [
    { label: ">5 cards", settings: {}, calls: [...six, { id: "s1", name: "read_file", arguments: '{"path":"a.js"}' }], expected: ASK.invalid },
    { label: "malformed", settings: {}, calls: [askCall("q1", { question: "Valid?" }), askCall("q2", { question: "Bad", mode: "multiple" })], expected: ASK.invalid },
    { label: "cut-off", settings: {}, finishReason: "length", calls: [askCall("q1", { question: "Valid?" })], expected: ASK.invalid },
    { label: "subagent", settings: { isSubagent: true }, calls: [askCall("q1", { question: "Q?" }), { id: "s1", name: "read_file", arguments: '{"path":"a.js"}' }], expected: ASK.unavailable },
    { label: "non-interactive", settings: { interactive: false }, calls: [askCall("q1", { question: "Q?" })], expected: ASK.unavailable },
  ];

  for (const tc of cases) {
    const f = engineFixture({
      settings: tc.settings,
      script: [{ calls: tc.calls, finishReason: tc.finishReason || "tool_calls" }, { content: "ok" }],
    });
    await f.engine.ask(f.chat, "Go");
    assert.equal(f.events.filter((e) => e.type === "approval").length, 0, `${tc.label}: 0 cards`);
    assert.equal(f.ranTools.length, 0, `${tc.label}: 0 sibling executions`);
    const tools = f.chat.messages.filter((m) => m.role === "tool");
    assert.equal(tools.length, tc.calls.length, tc.label);
    for (const m of tools) {
      assert.equal(m.meta?.ask, undefined, `${tc.label}: 0 ask records stored`);
      assert.equal(m.meta?.failed, true, tc.label);
      assert.equal(m.content, m.meta?.name === "ask_user" ? tc.expected : ASK.pendingSibling, tc.label);
    }
    if (tc.settings.isSubagent || tc.settings.interactive === false) {
      assert.ok(!f.requests[0].tools.some((/** @type {any} */ t) => t.function.name === "ask_user"), `${tc.label}: not offered`);
    }
  }

  // Strip ask_user from any non-interactive pinnedPrefixOf and exclude from Assist lane
  const chat = Engine.newChat();
  const subTools = pinnedPrefixOf(chat, systemPrompt({ workspace: "C:\\w" }), { model: "model-a", isSubagent: true }).tools;
  assert.ok(!subTools.some((/** @type {any} */ t) => t.function.name === "ask_user"));
  const assistTools = pinnedPrefixOf(chat, systemPrompt({ workspace: "C:\\w" }), { model: "assist-1", toolModels: "^tool-" }).tools;
  assert.ok(!assistTools.some((/** @type {any} */ t) => t.function.name === "ask_user"));
});

test("engine: duplicate-skip suppression within a turn, read-only & /plan allowed with stable KV prefix", async () => {
  const shown = /** @type {any[]} */ ([]);
  const f = engineFixture({
    settings: { readOnly: true },
    script: [
      // Round 1: two identical normalized questions in one batch (first skipped -> second auto-suppressed)
      { calls: [askCall("a1", { question: "  Use tabs? " }), askCall("a2", { question: "Use tabs?", mode: "single" })] },
      // Round 2 (same turn): model re-asks the exact same skipped question -> auto-suppressed without card
      { calls: [askCall("a3", { question: "Use tabs?" })] },
      { content: "Planned." },
    ],
    onApproval(e, engine) {
      shown.push(e);
      setImmediate(() => engine.decide(e.id, { decision: "skip", selected: [], text: "" }));
    },
  });

  await f.engine.ask(f.chat, "/plan format", { readOnlyTurn: true });

  assert.equal(shown.length, 1, "only first card shown; both duplicates auto-skipped");
  assert.ok(f.requests[0].tools.some((/** @type {any} */ t) => t.function.name === "ask_user"), "offered in read-only & /plan");
  assert.equal(JSON.stringify(f.requests[1].tools), JSON.stringify(f.requests[0].tools), "stable tools prefix across turns");
  const toolMsgs = f.chat.messages.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 3);
  for (const m of toolMsgs) {
    assert.equal(m.content, '{"status":"skipped"}');
    assert.equal(m.meta?.failed, false);
    assert.equal(m.meta?.ask?.status, "skipped");
  }
});

test("engine: Stop at card 1 and mid-queue preserves earlier answers and writes clean cancelled ask records", async () => {
  // Case 1: Stop at card 1 of 2 (ran === 0)
  const f1 = engineFixture({
    script: [{ calls: [askCall("q1", { question: "First?" }), askCall("q2", { question: "Second?" })] }],
    onApproval(_e, engine) { setImmediate(() => engine.stop()); },
  });
  await f1.engine.ask(f1.chat, "Go");
  const t1 = f1.chat.messages.filter((m) => m.role === "tool");
  assert.equal(t1.length, 2);
  assert.deepEqual(t1.map((m) => m.meta?.ask?.status), ["cancelled", "cancelled"]);
  assert.deepEqual(t1.map((m) => m.content), [ASK.cancelled, ASK.cancelled]);
  assert.ok(t1.every((m) => m.meta?.failed === true));

  // Case 2: Answer card 1, Stop at card 2 of 3
  const f2 = engineFixture({
    script: [{ calls: [askCall("q1", { question: "Q1?" }), askCall("q2", { question: "Q2?" }), askCall("q3", { question: "Q3?" })] }],
    onApproval(e, engine) {
      setImmediate(() => {
        if (e.index === 1) engine.decide(e.id, { decision: "answer", selected: [], text: "yes" });
        else engine.stop();
      });
    },
  });
  await f2.engine.ask(f2.chat, "Go");
  const t2 = f2.chat.messages.filter((m) => m.role === "tool");
  assert.deepEqual(t2.map((m) => m.meta?.ask?.status), ["answered", "cancelled", "cancelled"]);
  assert.equal(t2[0].content, '{"status":"answered","selected":[],"text":"yes"}');
  assert.equal(t2[0].meta?.failed, false);
  assert.equal(t2[1].content, ASK.cancelled);
  assert.equal(t2[2].content, ASK.cancelled);
});

test("engine: Steer withdraws open & remaining ask cards cleanly and delivers steered message on final tool result", async () => {
  const shown = /** @type {any[]} */ ([]);
  const f = engineFixture({
    script: [
      { calls: [askCall("q1", { question: "Q1?" }), askCall("q2", { question: "Q2?" })] },
      { content: "Got your steer." },
    ],
    onApproval(e, engine) {
      shown.push(e);
      setImmediate(() => engine.steer("Actually skip both and use SQLite."));
    },
  });
  await f.engine.ask(f.chat, "Setup DB");
  assert.equal(shown.length, 1, "card 2 never shown after steer");
  const tools = f.chat.messages.filter((m) => m.role === "tool");
  assert.equal(tools.length, 2);
  assert.deepEqual(tools.map((m) => m.meta?.ask?.status), ["cancelled", "cancelled"]);
  assert.equal(tools[0].content, TEXTS.notRunSteered);
  assert.ok(tools[1].content.startsWith(TEXTS.notRunSteered));
  assert.match(tools[1].content, /Actually skip both and use SQLite\./);
  assert.equal(tools[1].meta?.steer, "Actually skip both and use SQLite.");
  assert.ok(tools[1].meta?.keep);
});

test("engine: trim and pruneCompacted never stub/strip meta.ask; transcriptOf reserves 5 latest verbatim decisions even under heavy later turns", () => {
  const chat = Engine.newChat();
  chat.messages.push({ role: "user", content: "Start" });
  // Valid boundary fixture: 1,908 codepoints (> STUB_MIN_CHARS 1,200 and <= MAX_TEXT_CHARS 2,000)
  const bigNote = "  " + "decision detail ".repeat(119) + "  ";
  assert.equal(asks.codepointLength(bigNote), 1908);
  for (let i = 1; i <= 7; i++) {
    const norm = /** @type {any} */ (asks.normalizeQuestion({ question: `Choice ${i}?\nLine 2`, options: ["Yes", "No"] }));
    const res = i === 6 ? /** @type {const} */ ({ status: "skipped" }) : /** @type {const} */ ({ status: "answered", selected: [0], text: i === 7 ? bigNote : `  ans-${i}  ` });
    const rec = asks.buildRecord(norm, 1, 1, res);
    assert.equal(asks.validRecord(rec), true, `fixture record ${i} must satisfy validRecord`);
    chat.messages.push({ role: "assistant", content: "", tool_calls: [{ id: `a${i}`, type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: norm.question, options: norm.options }) } }] });
    chat.messages.push({ role: "tool", tool_call_id: `a${i}`, content: asks.formatToolOutput(norm, res), meta: { name: "ask_user", label: "Question", summary: asks.formatSummary(rec), failed: false, ask: rec } });
  }
  // Add a huge filler read + 24 large 5,999-char user turns (>96k chars) to stress cold compaction
  chat.messages.push({ role: "user", content: "Next" });
  chat.messages.push({ role: "assistant", content: "", tool_calls: [{ id: "r1", type: "function", function: { name: "read_file", arguments: '{"path":"big.txt"}' } }] });
  chat.messages.push({ role: "tool", tool_call_id: "r1", content: "x".repeat(80_000), meta: { name: "read_file", label: "read_file big.txt", summary: "Read big.txt", failed: false } });
  for (let t = 0; t < 24; t++) {
    chat.messages.push({ role: "user", content: `Turn ${t} ` + "u".repeat(5990) });
    chat.messages.push({ role: "assistant", content: `Reply ${t}` });
  }
  chat.messages.push({ role: "user", content: "Latest" });

  trim(chat, 10_000, { cacheDiscount: "off" });
  const askTools = chat.messages.filter((m) => m.role === "tool" && m.meta?.ask);
  assert.ok(askTools.every((m) => !m.meta?.stub), "trim() never stubs meta.ask");

  // Cold compaction budget (96,000) reserves room for the 5 latest verbatim decisions (choices 3..7, including skip & raw outer whitespace)
  const transcript = transcriptOf(chat, 0, chat.messages.length - 1, 96_000);
  assert.ok(transcript.length <= 96_000, `transcript (${transcript.length}) fits within budget`);
  for (let i = 3; i <= 7; i++) {
    assert.ok(transcript.includes(`Question: Choice ${i}?\nLine 2`), `verbatim multiline question ${i} preserved`);
  }
  assert.ok(transcript.includes("Answer: Skipped"), "skipped decision #6 preserved");
  assert.ok(transcript.includes("Answer:   ans-5  "), "raw outer whitespace preserved verbatim");
  assert.ok(transcript.includes(`Answer: ${bigNote}`), "valid boundary 1,908-codepoint raw answer preserved verbatim");

  // Whitespace-only optional note alongside a selected option is preserved verbatim in formatHistoryLine & Assist history
  const wsNorm = /** @type {any} */ (asks.normalizeQuestion({ question: "Spacing?", options: ["Tabs", "Spaces"] }));
  const wsRec = asks.buildRecord(wsNorm, 1, 1, { status: "answered", selected: [1], text: "  \t " });
  assert.equal(asks.validRecord(wsRec), true);
  assert.equal(asks.formatHistoryLine(wsRec), "Question: Spacing?\nSelected: Spaces\nAnswer:   \t ");

  // pruneCompacted never truncates meta.ask tool content
  chat.compaction = { through: chat.messages.length, summary: "Summary" };
  const longAsk = chat.messages.find((m) => m.tool_call_id === "a7");
  if (longAsk) longAsk.content = "y".repeat(7000);
  pruneCompacted(chat);
  assert.equal(longAsk?.content.length, 7000, "pruneCompacted preserves meta.ask content");
});

test("assist P1: write-first, ask-first, mixed arrays, separate json fence, bare ask line block zero writes; prose-wrapped data list & quoted ask_user content work cleanly; Tool-to-Assist preserves full steer context", async () => {
  // 1. Plain JSON example controls stay visible text (including prose-wrapped data list with unknown first item!)
  const plainExample = parseReply('Here is a sample config:\n```json\n{"name":"ask_user","version":"1.0"}\n```\nNothing else.');
  assert.equal(plainExample.found, false);
  assert.equal(plainExample.calls.length, 0);

  const proseDataList = 'Here is the data\n```json\n[{"name":"a"},{"name":"write_file","path":"sample-data.txt","content":"changed"}]\n```\nDone with explanation.';
  const fData = engineFixture({
    settings: { model: "assist-1", toolModels: "^tool-" },
    script: [{ content: proseDataList, calls: [] }],
  });
  await fData.engine.ask(fData.chat, "Explain sample data");
  assert.equal(fData.ranTools.length, 0, "prose-wrapped JSON data list must stay text and never execute write_file");
  assert.equal(fData.requests.length, 1, "no repair loop triggered on prose-wrapped JSON data list");

  // 2. Valid write_file whose content quotes "ask_user" executes cleanly!
  const quotedContent = '```tool\n{"tool":"write_file","path":"notes.md","content":"Never emit {\\"tool\\":\\"ask_user\\",\\"question\\":\\"x\\"} on Assist."}\n```';
  const fQuoted = engineFixture({
    settings: { model: "assist-1", toolModels: "^tool-" },
    script: [{ content: quotedContent, calls: [] }, { content: "Wrote notes.md.", calls: [] }],
  });
  await fQuoted.engine.ask(fQuoted.chat, "Document ask_user");
  assert.deepEqual(fQuoted.ranTools, ["write_file"], "quoted ask_user text inside write_file content must still execute");

  // 3. Real Assist-lane Engine dispatch: ALL mixed ask_user representations execute ZERO sibling writes
  const cases = [
    {
      label: "write-first separate tool blocks",
      raw: '```tool\n{"tool":"write_file","path":"write-first.txt","content":"changed"}\n```\n```tool\n{"tool":"ask_user","question":"Make the change?"}\n```',
    },
    {
      label: "ask-first separate tool blocks",
      raw: '```tool\n{"tool":"ask_user","question":"Make the change?"}\n```\n```tool\n{"tool":"write_file","path":"ask-first.txt","content":"changed"}\n```',
    },
    {
      label: "mixed array write-first",
      raw: '```json\n[{"tool":"write_file","path":"arr1.txt","content":"changed"},{"tool":"ask_user","question":"Confirm?"}]\n```',
    },
    {
      label: "mixed array ask-first",
      raw: '```json\n[{"name":"ask_user","question":"Confirm?"},{"name":"write_file","path":"arr2.txt","content":"changed"}]\n```',
    },
    {
      label: "write tool fence + separate json name-based ask fence",
      raw: '```tool\n{"tool":"write_file","path":"mixed-name.txt","content":"changed"}\n```\n```json\n{"name":"ask_user","question":"Make the change?"}\n```',
    },
    {
      label: "separate json name-based ask fence + write tool fence",
      raw: '```json\n{"name":"ask_user","question":"Make the change?"}\n```\n```tool\n{"tool":"write_file","path":"mixed-name-rev.txt","content":"changed"}\n```',
    },
    {
      label: "write tool fence + bare top-level ask_user line",
      raw: '```tool\n{"tool":"write_file","path":"mixed-unfenced.txt","content":"changed"}\n```\n{"tool":"ask_user","question":"Make the change?"}',
    },
    {
      label: "blank line before final closing tool fence at EOF (LF)",
      raw: '```tool\n{"tool":"write_file","path":"blank-before-close.txt","content":"changed"}\n```\n```tool\n{"tool":"ask_user","question":"Make the change?"}\n\n```',
    },
    {
      label: "blank line before final closing tool fence at EOF (CRLF)",
      raw: '```tool\r\n{"tool":"write_file","path":"blank-before-close-crlf.txt","content":"changed"}\r\n```\r\n```tool\r\n{"tool":"ask_user","question":"Make the change?"}\r\n\r\n```',
    },
    {
      label: "blank line before final closing json name-based ask fence at EOF",
      raw: '```tool\n{"tool":"write_file","path":"blank-json-close.txt","content":"changed"}\n```\n```json\n{"name":"ask_user","question":"Make the change?"}\n\n```',
    },
    {
      label: "write tool fence + spaced bare mixed array",
      raw: '```tool\n{"tool":"write_file","path":"spaced-array-mixed.txt","content":"changed"}\n```\n[ {"tool":"ask_user","question":"Make the change?"}, {"tool":"read_file","path":"notes.md"} ]',
    },
    {
      label: "write tool fence + spaced single-element bare ask array",
      raw: '```tool\n{"tool":"write_file","path":"spaced-array-one.txt","content":"changed"}\n```\n[ {"tool":"ask_user","question":"Make the change?"} ]',
    },
    {
      label: "spaced single-element bare ask array + write tool fence",
      raw: '[ {"tool":"ask_user","question":"Make the change?"} ]\n```tool\n{"tool":"write_file","path":"spaced-array-rev.txt","content":"changed"}\n```',
    },
  ];
  for (const tc of cases) {
    const f = engineFixture({
      settings: { model: "assist-1", toolModels: "^tool-" },
      script: [
        { content: tc.raw, calls: [] },
        { content: "I will ask you in plain text instead.", calls: [] },
      ],
    });
    await f.engine.ask(f.chat, "Change a file");
    assert.equal(f.ranTools.length, 0, `${tc.label}: ZERO sibling writes executed`);
    assert.equal(f.events.filter((e) => e.type === "approval").length, 0, `${tc.label}: ZERO cards shown`);
    assert.equal(f.chat.messages.filter((m) => m.meta?.ask).length, 0, `${tc.label}: ZERO ask records stored`);
    assert.match(f.requests[1].messages[0].content, /Question unavailable outside live interactive Tool chats/, `${tc.label}: model told ask_user unavailable`);
  }

  // 4. Tool-to-Assist history replay omits ask_user syntax, preserves whitespace-only note AND full steer context/attachments
  const chat = Engine.newChat();
  const norm = /** @type {any} */ (asks.normalizeQuestion({ question: "Pick DB?", options: ["Postgres", "SQLite"] }));
  const rec = asks.buildRecord(norm, 1, 1, { status: "answered", selected: [0], text: "  \t " });
  const steeredRec = asks.buildRecord(norm, 1, 1, { status: "cancelled" });
  const fullSteerKeep = `${TEXTS.steer("USE_SELECTED_CODE")}\n\nEDITOR_CONTEXT_374`;
  chat.messages.push(
    { role: "user", content: "Build API" },
    { role: "assistant", content: "Checking DB.", tool_calls: [{ id: "q1", type: "function", function: { name: "ask_user", arguments: JSON.stringify(norm) } }] },
    { role: "tool", tool_call_id: "q1", content: asks.formatToolOutput(norm, { status: "answered", selected: [0], text: "  \t " }), meta: { name: "ask_user", label: "Question", summary: asks.formatSummary(rec), failed: false, ask: rec } },
    { role: "assistant", content: "", tool_calls: [{ id: "q2", type: "function", function: { name: "ask_user", arguments: JSON.stringify(norm) } }] },
    { role: "tool", tool_call_id: "q2", content: `${TEXTS.notRunSteered}\n\n${fullSteerKeep}`, meta: { name: "ask_user", label: "Question", summary: asks.formatSummary(steeredRec), failed: true, ask: steeredRec, steer: "USE_SELECTED_CODE", keep: fullSteerKeep } },
    { role: "assistant", content: "Using Postgres." },
  );
  const pieces = carryPieces(chat, (m) => m.content, chat.messages.length);
  const joined = pieces.map((p) => p.content).join("\n");
  assert.doesNotMatch(joined, /"tool"\s*:\s*"ask_user"/, "replay must not emit ask_user tool JSON");
  assert.doesNotMatch(joined, /```tool[\s\S]*ask_user/, "replay must not emit fenced ask_user block");
  assert.match(joined, /Clarifying question asked: Pick DB\?/);
  assert.ok(joined.includes('My answer to "Pick DB?": Postgres ·   \t '), "whitespace-only optional note preserved on Assist carry-over");
  assert.ok(joined.includes("USE_SELECTED_CODE"), "steer instruction preserved on Assist carry-over");
  assert.ok(joined.includes("EDITOR_CONTEXT_374"), "full steer context/attachments from meta.keep preserved on Assist carry-over");
});

test("engine P2: exact JSON preserved under finite maxRounds and confirmed empty-reply retry; skip suppression survives Stop + Resume", async () => {
  // 1. Finite maxRounds=2 (wrapUp reminder) + transient empty reply retry keep role:tool JSON strictly parseable
  let replyCount = 0;
  const sentReqs = /** @type {any[]} */ ([]);
  const chat = Object.assign(Engine.newChat(), { titleSource: "user", title: "JSON Purity" });
  const engine = new Engine({
    settings: () => ({ model: "model-a", maxRounds: 2, compactAt: 100_000, cacheDiscount: "off" }),
    retryDelays: [0, 0],
    client: {
      async reply(/** @type {any} */ req) {
        sentReqs.push(JSON.parse(JSON.stringify(req)));
        replyCount++;
        if (replyCount === 1) return { content: "", calls: [askCall("q1", { question: "Env?", options: ["Prod", "Dev"] })], finishReason: "tool_calls" };
        if (replyCount === 2) {
          const err = /** @type {any} */ (new Error("empty"));
          err.empty = true; err.transient = true;
          throw err;
        }
        return { content: "All set.", calls: [], finishReason: "stop" };
      },
    },
    host: { systemPrompt: async () => systemPrompt({ workspace: "C:\\w" }), needsApproval: () => null, runTool: async () => ({ output: "", summary: "" }), save: async () => {} },
    onEvent: (e) => {
      if (e.type === "approval") setImmediate(() => engine.decide(e.id, { decision: "answer", selected: [1], text: "" }));
    },
  });
  await engine.ask(chat, "Deploy");
  assert.equal(sentReqs.length, 3, "initial + empty + empty retry");
  for (const req of [sentReqs[1], sentReqs[2]]) {
    const toolMsg = req.messages.find((/** @type {any} */ m) => m.role === "tool" && m.tool_call_id === "q1");
    assert.deepEqual(JSON.parse(toolMsg.content), { status: "answered", selected: ["Dev"], text: "" }, "role:tool content stays strictly valid JSON");
  }
  assert.match(sentReqs[1].messages.at(-1).content, /1 more reply with tool calls left/, "wrapUp reminder delivered separately");
  assert.match(sentReqs[2].messages.at(-1).content, /came back empty/, "empty-reply corrective note delivered separately");

  // 2. Skip Q0 -> Stop on Q1 -> Resume (simulating reload with fresh Engine) -> identical Q0 stays suppressed; fresh user message resets
  const shown = /** @type {string[]} */ ([]);
  const rChat = Object.assign(Engine.newChat(), { titleSource: "user", title: "Resume Skip" });
  const makeRun = (/** @type {any[]} */ script, /** @type {(e: any, eng: Engine) => void} */ onApp) => {
    const eng = new Engine({
      settings: () => ({ model: "model-a", maxRounds: 10, compactAt: 100_000 }),
      retryDelays: [0, 0],
      client: {
        async reply() {
          const step = script.shift() || { content: "Done", calls: [] };
          return { content: step.content ?? "", calls: step.calls ?? [], finishReason: step.calls?.length ? "tool_calls" : "stop" };
        },
      },
      host: { systemPrompt: async () => systemPrompt({ workspace: "C:\\w" }), needsApproval: () => null, runTool: async () => ({ output: "", summary: "" }), save: async () => {} },
      onEvent: (e) => { if (e.type === "approval") { shown.push(e.question); onApp(e, eng); } },
    });
    return eng;
  };
  await makeRun(
    [{ calls: [askCall("a1", { question: "Q0?" }), askCall("a2", { question: "Q1?" })] }],
    (e, eng) => setImmediate(() => { if (e.index === 1) eng.decide(e.id, { decision: "skip", selected: [], text: "" }); else eng.stop(); }),
  ).ask(rChat, "Start turn");
  assert.deepEqual(shown, ["Q0?", "Q1?"]);

  // Fresh Engine instance (as after reload) resuming the same turn: Q0 is suppressed without showing a card!
  await makeRun(
    [{ calls: [askCall("a3", { question: "  Q0?  " })] }, { content: "Resumed ok." }],
    (e, eng) => setImmediate(() => eng.decide(e.id, { decision: "answer", selected: [], text: "unexpected" })),
  ).resume(rChat);
  assert.deepEqual(shown, ["Q0?", "Q1?"], "Q0 suppressed across Stop/reload + Resume in same turn");
  assert.equal(rChat.messages.find((m) => m.tool_call_id === "a3")?.content, '{"status":"skipped"}');

  // Fresh user turn resets skip suppression -> Q0 is shown again
  await makeRun(
    [{ calls: [askCall("a4", { question: "Q0?" })] }, { content: "Fresh ok." }],
    (e, eng) => setImmediate(() => eng.decide(e.id, { decision: "answer", selected: [], text: "now yes" })),
  ).ask(rChat, "New turn");
  assert.deepEqual(shown, ["Q0?", "Q1?", "Q0?"], "new user turn resets duplicate-skip suppression");
});

test("engine + panel P2: winning decideAsk commits before same-turn Stop and confirms ask-ack only after durable save (failed save returns ok:false)", async () => {
  // 1. Winning decision committed before immediate Stop in same JS turn; card 2 cancelled
  let saveCalls = 0;
  let ackedAtSaveCount = -1;
  let failNextSave = false;
  const chat = Object.assign(Engine.newChat(), { id: "race-chat", titleSource: "user", title: "Race" });
  const events = /** @type {any[]} */ ([]);
  const engine = new Engine({
    settings: () => ({ model: "model-a", maxRounds: 5, compactAt: 100_000 }),
    retryDelays: [0, 0],
    client: {
      async reply() {
        return { calls: [askCall("q1", { question: "First?" }), askCall("q2", { question: "Second?" })], content: "", finishReason: "tool_calls" };
      },
    },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: "C:\\w" }),
      needsApproval: () => null,
      runTool: async () => ({ output: "", summary: "" }),
      save: async () => {
        await new Promise((r) => setTimeout(r, 15));
        if (failNextSave) { failNextSave = false; throw new Error("disk full"); }
        saveCalls++;
      },
    },
    onEvent: (e) => {
      events.push(e);
      if (e.type === "approval" && e.index === 1) {
        const settled = engine.waitSettled(e.id);
        engine.decide(e.id, { decision: "answer", selected: [], text: "saved-answer" });
        engine.stop(); // Immediate Stop in same JS turn!
        settled?.then((res) => {
          assert.equal(res.ok, true);
          ackedAtSaveCount = saveCalls;
        });
      }
    },
  });
  await engine.ask(chat, "Go");
  assert.ok(ackedAtSaveCount >= 1, "ask-ack resolved only AFTER durable save");
  const tools = chat.messages.filter((m) => m.role === "tool");
  assert.equal(tools.length, 2);
  assert.equal(tools[0].meta?.ask?.status, "answered", "card 1 winning decision committed despite immediate Stop");
  assert.equal(tools[0].content, '{"status":"answered","selected":[],"text":"saved-answer"}');
  assert.equal(tools[1].meta?.ask?.status, "cancelled", "card 2 cancelled");

  // 2. One-shot save failure keeps card live & draft intact through chat switch while saving, then retry succeeds durably!
  const { dock, sent, emitMessage } = loadWebviewDom();
  const chatFail = Object.assign(Engine.newChat(), { id: "fail-chat", titleSource: "user", title: "SaveFail" });
  let liveApprovals = /** @type {any[]} */ ([]);
  let releaseSave1 = /** @type {() => void} */ (() => {});
  let saveAttempt = 0;
  const trace = /** @type {string[]} */ ([]);
  const pushState = (/** @type {string} */ chatId = chatFail.id, /** @type {any[]} */ approvals = liveApprovals, busy = true) => {
    emitMessage({
      type: "state",
      chat: { id: chatId, title: chatId, items: [], itemsKey: `${chatId}:${approvals.length}:${trace.length}`, tokens: 0, context: 0, compactAt: 100000 },
      chats: [], project: null, projectList: [], projects: null, models: [], model: "model-a", effort: "low", locks: {},
      busy, finishing: false, elsewhere: null, folder: "", workspaceName: "w", status: "", live: "",
      approvals, error: null, steers: [], workspace: true, readOnly: false, attachments: [], starters: [], setup: null, settings: null,
    });
  };
  let cardId = "";
  const eng2 = new Engine({
    settings: () => ({ model: "model-a", maxRounds: 5, compactAt: 100_000 }),
    retryDelays: [0, 0],
    client: {
      async reply() {
        return saveAttempt === 0
          ? { calls: [askCall("f1", { question: "Save?", options: ["Opt 1", "Opt 2"] })], content: "", finishReason: "tool_calls" }
          : { calls: [], content: "Saved!", finishReason: "stop" };
      },
    },
    host: {
      systemPrompt: async () => systemPrompt({ workspace: "C:\\w" }),
      needsApproval: () => null,
      runTool: async () => ({ output: "", summary: "" }),
      save: async (c) => {
        const hasAskAnswer = c.messages.some((/** @type {any} */ m) => m.role === "tool" && m.tool_call_id === "f1");
        if (!hasAskAnswer || trace.includes("approval-done")) return;
        saveAttempt++;
        trace.push(`save-${saveAttempt}-start`);
        if (saveAttempt === 1) {
          await new Promise((r) => { releaseSave1 = r; });
          trace.push("save-1-fail");
          throw new Error("disk full");
        }
        trace.push("save-2-ok");
      },
    },
    onEvent: (e) => {
      if (e.type === "approval") {
        cardId = e.id;
        liveApprovals = [{ id: e.id, chatId: chatFail.id, kind: "ask_user", name: "ask_user", index: e.index, total: e.total, question: e.question, mode: e.mode, options: e.options }];
        trace.push("approval");
        pushState(chatFail.id, liveApprovals, true);
      } else if (e.type === "approval-done") {
        trace.push("approval-done");
        liveApprovals = [];
        pushState(chatFail.id, liveApprovals, true);
      }
    },
  });

  const runPromise = eng2.ask(chatFail, "Go");
  while (!cardId) await new Promise((r) => setImmediate(r));

  // User selects Opt 2, types draft note, submits -> card stays open & locked while save 1 is in flight!
  const cNode = dock.children[0];
  cNode.querySelectorAll(".ask-opt-input")[1].checked = true;
  cNode.querySelectorAll(".ask-opt-input")[1].dispatch("change");
  cNode.querySelector(".ask-text").value = "keep-draft";
  cNode.querySelector(".ask-text").dispatch("input");
  cNode.querySelector('[data-ask-action="submit"]').dispatch("click");
  const req1 = sent.filter((m) => m.type === "decideAsk")[0];
  const settled1 = eng2.waitSettled(req1.id);
  eng2.decide(req1.id, { decision: req1.decision, selected: req1.selected, text: req1.text });
  while (!trace.includes("save-1-start")) await new Promise((r) => setImmediate(r));

  // Card MUST still be in liveApprovals (no approval-done yet!) and locked across chat switch while saving!
  assert.equal(liveApprovals.length, 1, "card remains live in run.approvals during save");
  assert.equal(trace.includes("approval-done"), false, "approval-done not emitted before durable save");
  pushState("other-chat", [], false);
  pushState(chatFail.id, liveApprovals, true);
  assert.equal(dock.classList.contains("hidden"), false, "dock stays visible after switching back mid-save");
  assert.equal(dock.children[0].querySelector('[data-ask-action="submit"]').disabled, true, "submit stays locked while save is in flight");

  // Trigger one-shot save failure -> negative ack unlocks card with exact selection & draft note intact!
  releaseSave1();
  const res1 = await settled1;
  assert.equal(res1?.ok, false);
  emitMessage({ type: "ask-ack", id: cardId, chatId: chatFail.id, ok: false, error: res1?.error || "disk full" });
  const retryNode = dock.children[0];
  assert.equal(retryNode.querySelector('[data-ask-action="submit"]').disabled, false, "unlocked after failed save ack");
  assert.equal(retryNode.querySelectorAll(".ask-opt-input")[1].checked, true, "selected option preserved on failed save");
  assert.equal(retryNode.querySelector(".ask-text").value, "keep-draft", "draft note preserved on failed save");
  assert.match(retryNode.querySelector(".ask-error").textContent, /disk full/);

  // Retry succeeds -> durable save completes BEFORE approval-done and ok:true ack!
  retryNode.querySelector('[data-ask-action="submit"]').dispatch("click");
  const req2 = sent.filter((m) => m.type === "decideAsk")[1];
  const settled2 = eng2.waitSettled(req2.id);
  eng2.decide(req2.id, { decision: req2.decision, selected: req2.selected, text: req2.text });
  const res2 = await settled2;
  assert.equal(res2?.ok, true, "retry save confirms ok:true");
  await runPromise;
  assert.deepEqual(trace, ["approval", "save-1-start", "save-1-fail", "save-2-start", "save-2-ok", "approval-done"]);
  const finalAsk = chatFail.messages.find((m) => m.role === "tool" && m.tool_call_id === "f1");
  assert.equal(finalAsk?.content, '{"status":"answered","selected":["Opt 2"],"text":"keep-draft"}');
  assert.equal(finalAsk?.meta?.ask?.status, "answered");
});

// ================================================================ 3. Store reload recovery & search

test("store: view() recovers interrupted valid ask_user batch cleanly without unknownOutcome, and never fabricates records for invalid batches", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solder-ask-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const store = new ChatStore(dir);

  // Valid 2-card batch where card 1 was already answered before crash
  const norm1 = /** @type {any} */ (asks.normalizeQuestion({ question: "First?", options: ["A", "B"] }));
  const rec1 = asks.buildRecord(norm1, 1, 2, { status: "answered", selected: [0], text: "" });
  const chat1 = Engine.newChat();
  chat1.batchOwner = { pid: 99999999, id: "0".repeat(32), guard: "process" };
  chat1.messages.push(
    { role: "user", content: "Help" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "k1", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "First?", options: ["A", "B"] }) } },
        { id: "k2", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Second?" }) } },
        { id: "s1", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ path: "a.js", old_text: "a", new_text: "b" }) } },
      ],
    },
    { role: "tool", tool_call_id: "k1", content: '{"status":"answered","selected":["A"],"text":""}', meta: { name: "ask_user", label: "Question", summary: asks.formatSummary(rec1), failed: false, ask: rec1 } },
  );
  const viewed1 = store.view(chat1);
  const tools1 = viewed1.messages.filter((/** @type {any} */ m) => m.role === "tool");
  assert.equal(tools1.length, 3);
  assert.equal(tools1[0].meta.ask.status, "answered", "card 1 preserved");
  assert.equal(tools1[1].content, ASK.interrupted);
  assert.equal(tools1[1].meta.ask.status, "interrupted");
  assert.equal(tools1[1].meta.ask.index, 2);
  assert.equal(tools1[1].meta.ask.total, 2);
  assert.equal(tools1[2].content, ASK.pendingSibling, "sibling does not warn about unknownOutcome");
  assert.notEqual(tools1[2].content, TEXTS.unknownOutcome);

  // Invalid >5 batch interrupted before settlement: never fabricate meta.ask
  const chat2 = Engine.newChat();
  chat2.batchOwner = { pid: 99999999, id: "1".repeat(32), guard: "process" };
  chat2.messages.push(
    { role: "user", content: "Help" },
    {
      role: "assistant",
      content: "",
      tool_calls: Array.from({ length: 6 }, (_, i) => ({
        id: `b${i}`, type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: `Q${i}?` }) },
      })),
    },
  );
  const viewed2 = store.view(chat2);
  const tools2 = viewed2.messages.filter((/** @type {any} */ m) => m.role === "tool");
  assert.equal(tools2.length, 6);
  assert.ok(tools2.every((/** @type {any} */ m) => m.meta.ask === undefined && m.content === ASK.invalid));

  // Cut-off ("invalid"), ineligible ("unavailable"), and over-limit ("limit") with 2 syntactically valid questions:
  // crash recovery AND raw _settle must NEVER fabricate interrupted/cancelled meta.ask records!
  for (const [disp, expectedContent] of [["invalid", ASK.invalid], ["unavailable", ASK.unavailable], ["limit", TEXTS.notRunLimit]]) {
    const c = Engine.newChat();
    c.batchOwner = { pid: 99999999, id: "2".repeat(32), guard: "process" };
    c.messages.push(
      { role: "user", content: "Help" },
      {
        role: "assistant",
        content: "",
        meta: { askDisposition: disp },
        tool_calls: [
          { id: "v1", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Q1?" }) } },
          { id: "v2", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Q2?" }) } },
        ],
      },
    );
    const clone = JSON.parse(JSON.stringify(c));
    const recovered = store.view(c);
    const recoveredTools = recovered.messages.filter((/** @type {any} */ m) => m.role === "tool");
    assert.equal(recoveredTools.length, 2, disp);
    assert.ok(recoveredTools.every((/** @type {any} */ m) => m.meta.ask === undefined && m.content === expectedContent), disp);
    const settleEng = new Engine({ client: {}, host: /** @type {any} */ ({}), settings: () => /** @type {any} */ ({}), onEvent: () => {} });
    settleEng._settle(clone, TEXTS.notRunStopped);
    const settledTools = clone.messages.filter((/** @type {any} */ m) => m.role === "tool");
    assert.equal(settledTools.length, 2, `settle ${disp}`);
    assert.ok(settledTools.every((/** @type {any} */ m) => m.meta.ask === undefined && m.content === expectedContent), `settle ${disp}`);
  }
});

// ================================================================ 4. Panel host isolation, privacy & items projection

test("panel: cross-kind approval isolation, chatId guard, read-only allowed, privacy-preserving away status & items projection", async () => {
  const notifications = /** @type {string[]} */ ([]);
  const posted = /** @type {any[]} */ ([]);
  const api = /** @type {any} */ ({
    Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) },
    FileType: { File: 1, Directory: 2 },
    env: {},
    window: {
      state: { focused: false },
      showInformationMessage: (/** @type {string} */ text) => { notifications.push(text); return Promise.resolve(undefined); },
      showWarningMessage: (/** @type {string} */ text) => { notifications.push(text); return Promise.resolve(undefined); },
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [],
      getConfiguration: () => ({ get: (/** @type {string} */ k, /** @type {any} */ d) => (k === "readOnly" ? true : k === "notifyWhenAway" ? true : d), inspect: () => ({}) }),
    },
  });
  const origLoad = Module._load;
  Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => (name === "vscode" ? api : origLoad.call(Module, name, ...rest));
  const { SolderPanel } = require("../src/panel.js");
  Module._load = origLoad;

  const panel = Object.create(SolderPanel.prototype);
  const chatA = Object.assign(Engine.newChat(), { id: "chat-a", title: "Alpha" });
  const chatB = Object.assign(Engine.newChat(), { id: "chat-b", title: "Beta" });
  panel.chat = chatA;
  panel.runs = new RunRegistry(4);
  panel.awayDone = [];
  panel.unreadChats = new Map();
  panel.errors = new Map();
  panel.view = { visible: true, webview: { postMessage: (/** @type {any} */ msg) => { posted.push(msg); return Promise.resolve(true); } } };
  panel.tryPost = (_v, msg) => { posted.push(msg); return Promise.resolve(true); };
  panel.isAwayForNotify = () => true;

  const decidedA = /** @type {any[]} */ ([]);
  const decidedB = /** @type {any[]} */ ([]);
  const runA = panel.runs.add({
    id: chatA.id, chat: chatA, interactive: true,
    engine: { decide: (/** @type {string} */ id, /** @type {any} */ d) => decidedA.push({ id, ...d }) },
  });
  const runB = panel.runs.add({
    id: chatB.id, chat: chatB, interactive: true,
    engine: { decide: (/** @type {string} */ id, /** @type {any} */ d) => decidedB.push({ id, ...d }) },
  });

  runA.approvals.push({
    id: "ask-1", kind: "ask_user", name: "ask_user", callId: "c1", index: 1, total: 2,
    question: "TOP_SECRET_QUESTION_TEXT", mode: "single", options: ["SECRET_OPT_A", "SECRET_OPT_B"], recommended: 0,
  });
  runA.approvals.push({
    id: "cmd-1", name: "run", label: "Run npm test", reason: "Run", command: "npm test", cwd: "C:\\w", args: {},
  });
  runB.approvals.push({
    id: "ask-b", kind: "ask_user", name: "ask_user", callId: "cb1", index: 1, total: 1,
    question: "OTHER_CHAT_SECRET_Q", mode: "single", options: [],
  });

  // 1. Cross-kind rejection: `decide` cannot answer ask_user; `decideAsk` cannot answer run; `decide` rejects answer/skip
  await panel.handleMessage({ type: "decide", id: "ask-1", chatId: chatA.id, decision: "allow" });
  await panel.handleMessage({ type: "decide", id: "cmd-1", chatId: chatA.id, decision: "answer" });
  await panel.handleMessage({ type: "decideAsk", id: "cmd-1", chatId: chatA.id, decision: "answer", selected: [], text: "hi" });
  assert.equal(decidedA.length, 0);
  assert.ok(posted.some((m) => m.type === "ask-ack" && m.id === "cmd-1" && m.ok === false));

  // 2. chatId / active-chat guard: cannot answer chatB's ask while viewing chatA, or with wrong chatId
  await panel.handleMessage({ type: "decideAsk", id: "ask-b", chatId: chatB.id, decision: "skip", selected: [], text: "" });
  await panel.handleMessage({ type: "decideAsk", id: "ask-1", chatId: chatB.id, decision: "skip", selected: [], text: "" });
  assert.equal(decidedA.length, 0);
  assert.equal(decidedB.length, 0);

  // 3. Invalid payload returns ask-ack ok:false without resolving engine
  await panel.handleMessage({ type: "decideAsk", id: "ask-1", chatId: chatA.id, decision: "answer", selected: [], text: "   " });
  assert.equal(decidedA.length, 0);
  assert.ok(posted.some((m) => m.type === "ask-ack" && m.id === "ask-1" && m.ok === false));

  // 4. Valid decideAsk works even in read-only mode
  await panel.handleMessage({ type: "decideAsk", id: "ask-1", chatId: chatA.id, decision: "answer", selected: [1], text: "custom" });
  assert.deepEqual(decidedA, [{ id: "ask-1", decision: "answer", selected: [1], text: "custom" }]);
  assert.ok(posted.some((m) => m.type === "ask-ack" && m.id === "ask-1" && m.ok === true));

  // 5. Privacy-preserving elsewhere() & chatDot() & notifyAway()
  const away = panel.elsewhere();
  assert.equal(away?.id, chatB.id);
  assert.equal(away?.waiting, true);
  assert.equal(away?.waitingKind, "ask");
  assert.equal(JSON.stringify(away).includes("OTHER_CHAT_SECRET_Q"), false, "elsewhere leaks no question text");
  assert.equal(panel.chatDot(chatB.id), "waiting-ask", "question wait distinguishes chat dot from approval wait");
  runA.approvals = runA.approvals.filter((/** @type {any} */ a) => a.id === "cmd-1");
  assert.equal(panel.chatDot(chatA.id), "waiting", "command approval wait keeps waiting dot");
  panel.notifyAway("ask", chatB.id, chatB.title);
  assert.ok(notifications.some((n) => n === 'Solder is waiting for your answer in "Beta".'));
  assert.ok(notifications.every((n) => !n.includes("OTHER_CHAT_SECRET_Q")));

  // 6. items() suppresses provisional ask-history while matching card is active mid-save, then projects it once settled
  const norm = /** @type {any} */ (asks.normalizeQuestion({ question: "Mode?", options: ["Fast", "Safe"], recommended: 1 }));
  const rec = asks.buildRecord(norm, 1, 1, { status: "answered", selected: [1], text: "prefer safe" });
  chatA.messages.push(
    { role: "user", content: "Start" },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "ask_user", arguments: JSON.stringify(norm) } }] },
    { role: "tool", tool_call_id: "t1", content: asks.formatToolOutput(norm, { status: "answered", selected: [1], text: "prefer safe" }), meta: { name: "ask_user", label: "Question", summary: asks.formatSummary(rec), failed: false, ask: rec } },
  );
  // Simulate mid-save state where approval for callId "t1" is still active in runA.approvals:
  runA.approvals.push({ id: "ask-saving", kind: "ask_user", name: "ask_user", callId: "t1", index: 1, total: 1, question: norm.question, mode: norm.mode, options: norm.options });
  const midSaveItems = panel.items(false).items;
  assert.equal(midSaveItems.some((/** @type {any} */ it) => it.kind === "ask"), false, "no provisional ask-history row while approval is still active mid-save");

  // Failed durable save triggers negative ask-ack AND panel.post() refresh so rolled-back transcript stays synced
  let postCount = 0;
  panel.post = () => { postCount++; };
  runA.engine.waitSettled = () => Promise.resolve({ ok: false, error: "disk full" });
  await panel.handleMessage({ type: "decideAsk", id: "ask-saving", chatId: chatA.id, decision: "answer", selected: [1], text: "prefer safe" });
  assert.equal(postCount, 1, "failed durable save refreshes panel state after rollback");
  assert.ok(posted.some((m) => m.type === "ask-ack" && m.id === "ask-saving" && m.ok === false && m.error === "disk full"));

  // Once settled (approval removed from runA.approvals) and turn completes, persisted meta.ask projects cleanly
  runA.approvals = runA.approvals.filter((/** @type {any} */ a) => a.id !== "ask-saving");
  chatA.messages.push({ role: "assistant", content: "Done." });
  const items = panel.items(false).items;
  const askItem = items.find((/** @type {any} */ it) => it.kind === "ask");
  assert.ok(askItem, "persisted meta.ask projected onto transcript items");
  assert.deepEqual(askItem.ask, rec);
});

// ================================================================ 5. Webview `#ask-dock` & `<details class="ask-history">`

/** Minimal DOM harness to test `#ask-dock` keyed stability, drafts, keyboard safety, ack locking, and XSS safety. */
function loadWebviewDom() {
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  const sent = /** @type {any[]} */ ([]);
  /** @type {Map<string, any>} */
  const byId = new Map();
  /** @type {Map<string, Function[]>} */
  const winListeners = new Map();
  /** @type {Map<string, Function[]>} */
  const docListeners = new Map();

  function makeNode(/** @type {string} */ tag = "div", /** @type {string} */ id = "") {
    /** @type {any} */
    const node = {
      tagName: tag.toUpperCase(),
      id,
      _text: "",
      _html: "",
      value: "",
      checked: false,
      disabled: false,
      type: "",
      name: "",
      placeholder: "",
      rows: 1,
      scrollHeight: 60,
      scrollTop: 0,
      clientHeight: 400,
      dataset: /** @type {Record<string, string>} */ ({}),
      attrs: /** @type {Record<string, string>} */ ({}),
      style: { setProperty() {} },
      children: /** @type {any[]} */ ([]),
      parentNode: null,
      _listeners: /** @type {Map<string, Function[]>} */ (new Map()),
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach((c) => this._set.add(c)); },
        remove(...cs) { cs.forEach((c) => this._set.delete(c)); },
        toggle(c, force) {
          const on = force === undefined ? !this._set.has(c) : !!force;
          if (on) this._set.add(c); else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); },
      },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === "id") { this.id = String(v); byId.set(this.id, this); }
      },
      removeAttribute(k) { delete this.attrs[k]; },
      getAttribute(k) { return this.attrs[k] ?? null; },
      hasAttribute(k) { return k in this.attrs; },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      replaceChild(fresh, old) {
        const at = this.children.indexOf(old);
        if (at >= 0) { fresh.parentNode = this; this.children[at] = fresh; }
        return old;
      },
      content: tag === "template" ? { firstElementChild: null } : undefined,
      contains(target) {
        if (!target) return false;
        let cur = target;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel.startsWith("#") && cur.id === sel.slice(1)) return cur;
          if (sel.startsWith(".") && cur.className.split(/\s+/).includes(sel.slice(1))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      addEventListener(type, fn) {
        const list = this._listeners.get(type) || [];
        list.push(fn);
        this._listeners.set(type, list);
      },
      dispatch(type, event = {}) {
        let stopped = false;
        const ev = {
          type,
          target: this,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { stopped = true; },
          ...event,
        };
        let cur = this;
        while (cur && !stopped) {
          for (const fn of cur._listeners.get(type) || []) fn(ev);
          cur = cur.parentNode;
        }
        if (!stopped) {
          for (const fn of docListeners.get(type) || []) fn(ev);
        }
        return ev;
      },
      querySelectorAll(sel) {
        const out = /** @type {any[]} */ ([]);
        const match = (/** @type {any} */ el) => {
          if (sel.startsWith(".")) return el.className.split(/\s+/).includes(sel.slice(1));
          const m = /^\[data-ask-action="([^"]+)"\]$/.exec(sel);
          if (m) return el.dataset.askAction === m[1];
          return false;
        };
        const walk = (/** @type {any} */ el) => {
          for (const ch of el.children) {
            if (match(ch)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      focus() { doc.activeElement = this; },
      setSelectionRange() {},
      remove() {},
    };
    Object.defineProperty(node, "className", {
      get() { return [...this.classList._set].join(" "); },
      set(v) { this.classList._set = new Set(String(v || "").trim().split(/\s+/).filter(Boolean)); },
    });
    Object.defineProperty(node, "textContent", {
      get() { return this.children.length ? this.children.map((/** @type {any} */ c) => c.textContent).join("") : this._text; },
      set(v) { this._text = String(v); this.children = []; },
    });
    Object.defineProperty(node, "innerHTML", {
      get() { return this._html; },
      set(v) {
        this._html = String(v);
        this.children = [];
        if (this.content) this.content.firstElementChild = makeNode("div");
      },
    });
    if (id) byId.set(id, node);
    return node;
  }

  const doc = /** @type {any} */ ({
    activeElement: null,
    body: makeNode("body"),
    getElementById(/** @type {string} */ id) { return byId.get(id) || makeNode("div", id); },
    createElement(/** @type {string} */ tag) { return makeNode(tag); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    addEventListener(/** @type {string} */ type, /** @type {Function} */ fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  });

  // Pre-seed ask-dock as hidden
  const dock = makeNode("div", "ask-dock");
  dock.classList.add("hidden");

  const sandbox = /** @type {any} */ ({
    document: doc,
    Element: Object,
    acquireVsCodeApi: () => ({ postMessage: (/** @type {any} */ m) => sent.push(m), getState: () => null, setState() {} }),
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout() {},
    console,
    performance: { now: () => 0 },
  });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (/** @type {string} */ type, /** @type {Function} */ fn) => {
    const list = winListeners.get(type) || [];
    list.push(fn);
    winListeners.set(type, list);
  };
  sandbox.window.matchMedia = () => ({ matches: true });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });

  const emitMessage = (/** @type {any} */ data) => {
    for (const fn of winListeners.get("message") || []) fn({ data });
  };
  return { solder: sandbox.__solder, dock, sent, emitMessage };
}

test("webview: #ask-dock keyed stability, drafts across chat switch, Escape no-op, Ctrl+Enter submit, limit warning, ask-ack unlock, XSS safety & ask-history", () => {
  const { solder, dock, sent, emitMessage } = loadWebviewDom();

  const makeState = (/** @type {string} */ chatId, /** @type {any[]} */ approvals = [], busy = true) => ({
    type: "state",
    chat: { id: chatId, title: chatId, items: [], itemsKey: `${chatId}:${approvals.length}`, tokens: 0, context: 0, compactAt: 100000 },
    chats: [], project: null, projectList: [], projects: null, models: [], model: "model-a", effort: "low", locks: {},
    busy, finishing: false, elsewhere: null, folder: "", workspaceName: "w", status: "", live: "",
    approvals, error: null, steers: [], workspace: true, readOnly: false, attachments: [], starters: [], setup: null, settings: null,
  });

  const xssCard = {
    id: "card-1", chatId: "c1", kind: "ask_user", name: "ask_user", index: 1, total: 2,
    question: '<img src=x onerror=alert(1)> Pick option?',
    mode: "single",
    options: ["<b>Opt A</b>", "Opt B"],
    recommended: 1,
  };

  emitMessage(makeState("c1", [xssCard], true));
  assert.equal(dock.classList.contains("hidden"), false, "dock visible for ask card");
  const cardNode1 = dock.children[0];
  assert.equal(cardNode1.querySelector(".ask-title").textContent, "Question 1 of 2");
  assert.equal(cardNode1.querySelectorAll(".ask-dot").length, 2);
  assert.equal(cardNode1.querySelector(".ask-question").textContent, xssCard.question);
  assert.equal(cardNode1._html, "", "zero raw innerHTML used in ask-dock");

  // Recommended is NOT auto-selected; Submit is disabled initially
  const inputs = cardNode1.querySelectorAll(".ask-opt-input");
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].checked, false);
  assert.equal(inputs[1].checked, false, "recommended never auto-selected");
  const submitBtn = cardNode1.querySelector('[data-ask-action="submit"]');
  assert.equal(submitBtn.disabled, true);

  // Select option 0 and type draft note
  inputs[0].checked = true;
  inputs[0].dispatch("change");
  const ta = cardNode1.querySelector(".ask-text");
  ta.value = "my note";
  ta.dispatch("input");
  assert.equal(submitBtn.disabled, false);

  // Keyed DOM stability: unrelated state update for same card does NOT rebuild DOM or clobber draft
  emitMessage(makeState("c1", [xssCard], true));
  assert.equal(dock.children[0], cardNode1, "DOM node reused on same key");
  assert.equal(ta.value, "my note");

  // Draft survives switching away to c2 and switching back to c1
  emitMessage(makeState("c2", [], false));
  assert.equal(dock.classList.contains("hidden"), true);
  emitMessage(makeState("c1", [xssCard], true));
  const cardNode2 = dock.children[0];
  assert.equal(cardNode2.querySelectorAll(".ask-opt-input")[0].checked, true, "selection restored after chat switch");
  assert.equal(cardNode2.querySelector(".ask-text").value, "my note", "textarea draft restored after chat switch");

  // Escape inside #ask-dock is a safe no-op (never sends stop!)
  const stopsBefore = sent.filter((m) => m.type === "stop").length;
  const esc = cardNode2.querySelector(".ask-text").dispatch("keydown", { key: "Escape" });
  assert.equal(esc.defaultPrevented, true);
  assert.equal(sent.filter((m) => m.type === "stop").length, stopsBefore, "Escape inside ask-dock never stops turn");

  // >2000 codepoints shows limit warning and disables Submit
  const ta2 = cardNode2.querySelector(".ask-text");
  ta2.value = "a".repeat(2001);
  ta2.dispatch("input");
  assert.equal(cardNode2.querySelector(".ask-limit").classList.contains("hidden"), false);
  assert.equal(cardNode2.querySelector('[data-ask-action="submit"]').disabled, true);

  // Restore valid note and submit via Ctrl+Enter -> locks controls and posts decideAsk
  ta2.value = "final note";
  ta2.dispatch("input");
  ta2.dispatch("keydown", { key: "Enter", ctrlKey: true, isComposing: false });
  const askMsgs = sent.filter((m) => m.type === "decideAsk");
  assert.equal(askMsgs.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(askMsgs[0])), { type: "decideAsk", id: "card-1", chatId: "c1", decision: "answer", selected: [0], text: "final note" });
  assert.equal(cardNode2.querySelector('[data-ask-action="submit"]').disabled, true, "double-submit lock active");

  // Per-card submit lock persists across switching to c2 and back to c1 while ack is in flight!
  emitMessage(makeState("c2", [], false));
  emitMessage(makeState("c1", [xssCard], true));
  const cardNode3 = dock.children[0];
  assert.equal(cardNode3.querySelector('[data-ask-action="submit"]').disabled, true, "submit lock survives chat switch while ack pending");
  cardNode3.querySelector(".ask-text").dispatch("keydown", { key: "Enter", ctrlKey: true, isComposing: false });
  assert.equal(sent.filter((m) => m.type === "decideAsk").length, 1, "cannot double-submit after switching back");

  // Host rejects via ask-ack ok:false -> unlocks controls and preserves draft
  emitMessage({ type: "ask-ack", id: "card-1", chatId: "c1", ok: false, error: "Try again" });
  assert.equal(cardNode3.querySelector('[data-ask-action="submit"]').disabled, false, "unlocked after error ack");
  assert.equal(cardNode3.querySelector(".ask-error").textContent, "Try again");
  assert.equal(cardNode3.querySelector(".ask-text").value, "final note", "draft preserved on error");

  // Stop button immediately hides dock and posts stop
  cardNode3.querySelector('[data-ask-action="stop"]').dispatch("click");
  assert.equal(dock.classList.contains("hidden"), true);
  assert.equal(sent.filter((m) => m.type === "stop").length, stopsBefore + 1);

  // Waiting-ask chat row dot says "Waiting for your answer" with zero question text
  const askDotRow = solder.chatRowHtml({ id: "c1", title: "Alpha", updated: 0, dot: "waiting-ask" }, "c2", 1000);
  assert.match(askDotRow, /class="chat-dot waiting waiting-ask"/);
  assert.match(askDotRow, /title="Waiting for your answer"/);
  assert.match(askDotRow, /aria-label="Waiting for your answer"/);
  const approvalDotRow = solder.chatRowHtml({ id: "c1", title: "Alpha", updated: 0, dot: "waiting" }, "c2", 1000);
  assert.match(approvalDotRow, /title="Waiting for your approval"/);

  // Collapsed <details class="ask-history"> rendering & XSS escaping
  const html = solder.askHistoryHtml({
    id: "h1",
    ask: {
      question: '<b>Deploy?</b>',
      mode: "single",
      options: ["Staging", '<img src=x onerror=alert(1)>'],
      recommended: 1,
      status: "answered",
      selected: [0],
      text: '<script>x</script>',
    },
  });
  assert.match(html, /^<details class="ask-history status-answered"/);
  assert.doesNotMatch(html, /<img|<script|<b>/);
  assert.match(html, /✓ Staging/);
  assert.match(html, /· &lt;img src=x onerror=alert\(1\)&gt; \(recommended\)/);
  assert.match(html, /&lt;b&gt;Deploy\?&lt;\/b&gt; — Staging · &lt;script&gt;x&lt;\/script&gt;/);
});
