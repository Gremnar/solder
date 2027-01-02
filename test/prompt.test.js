// @ts-check
"use strict";
/**
 * Pins every fixed text the model sees (src/prompt.js). If you changed one on purpose, record it in docs/HARNESS_LOG.md
 * (the hypothesis and what was measured, if anything), then put the new fingerprint printed by the failing test into PINNED.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { ASK, brainToolDefinitions, TESTS, testSystem, RUN, runSystem, RULES, TOOLS, READ_ONLY, TEXTS, RESULTS, SUBAGENT, STARTERS, WORKFLOWS, SELECTION, TERMINAL, PREVIEW, SKILL, CONTEXT, PROBE, systemPrompt, toolDefinitions, timeNote, ASSIST, assistText } = require("../src/prompt.js");

const PINNED = "dcb3336a8e6f7508";
const { COORDINATION } = require("../src/prompt.js");

/** Sample arguments for every text that's a function: name → a list of argument lists. */
const SAMPLES = {
  imageGone: [["Pasted image"]], notRunBatch: [[8]], resumeLimit: [[30], [Infinity]], userNote: [["NOTE"]], unknownTool: [["nope", ["a", "b"]]],
  missing: [["edit_file", ["path"]], ["edit_file", ["old_text", "new_text"], ["old_string", "new_string"]]], ignored: [["read_file", ["offset"]], ["read_file", ["offset", "limit", "mode"]]],
  wrongType: [["read_file", "start_line", "integer"], ["search", "regex", "boolean"], ["search", "query", "string"]],
  wrapUp: [[0], [1], [3]], steer: [["STEER"]], titleRequest: [["EXCERPT"]], commitMessageRequest: [["DIFF", true], ["DIFF", false]], compactionFocus: [["FOCUS"]], systemUpdated: [["CHANGES"]], stub: [["SUMMARY"]], superseded: [["SUMMARY"]], writtenOver: [["SUMMARY"]], resultCut: [[12345]],
};
const RESULT_SAMPLES = {
  unverified: [["a.js"], ["a.js", "initial stamp: read failed (EIO)"]], unsavedEdit: [["a.js"]], checkSave: [["a.js"]],
  signatureLeftOut: [[412, 520]], signatureInDiff: [[150]], error: [["E"]], noTool: [["nope"]], missing: [["a.js"]], isFolder: [["src"]], readFolder: [["src"]], tooLarge: [["a.bin", 21]],
  notText: [["a.bin"]], outlineHead: [["a.js", 412], ["b.js", 1]], outlineCapped: [[52]], noOutline: [["a.txt", 3]], notInFile: [["total", "a.js"]], definitions: [["total", 1], ["total", 3]],
  references: [["total", 1, 1], ["total", 2, 1, 1], ["total", 1200, 9, 2]], referencesCapped: [[1100]], noLanguageHits: [["total"], ["total", "client.ts"]], noHitsAtAll: [["total"], ["total", "client.ts"]],
  reversedRange: [[4, 2]], otherOccurrences: [["countStars", "client.ts", 5, [1]], ["countStars", "client.ts", 5, [1, 2, 3]]],
  mixedEolNormalized: [["CRLF"], ["LF"]], noNewProblems: [[""], ["base.ts"]],
  notGit: [["src"]], gitFailed: [["bad"]], noChanges: [[""], ["src"]], changedFiles: [[1, false], [7, true]], changedCapped: [[30]],
  chooseGit: [[["first", "second"]]], gitFolder: [["second"]],
  badRef: [["main"]], blameCapped: [[200]], noLog: [["", ""], ["src/a.js", "main"]], noBaseChanges: [["main", ""], ["main", "src"]], baseChanges: [["main", 1, false], ["main", 4, true]],
  newFiles: [[["a.js", "b.js"]]], unsaved: [[["a.js"]]], docsHits: [["pump", 1], ["pump", 10]], docsLoose: [[1, 6]],
  docsNoMatches: [["pump"]], docsBuilding: [[1234]], longLine: [[1, 250000, false], [14, 3400, true]], alsoDefined: [["parse", ["src/b.js 4", "lib/c.js 10"]]], readPart: [[1, 2000, 4100]], folderAgents: [["sub/AGENTS.md", "TEXT"]], skillRead: [["python_scripts", 0], ["big", 20000]], skillAgain: [["python_scripts"]],
  skillText: [["python_scripts", "WHEN", "TEXT"], ["bare", "", "TEXT"]], noMatches: [["q", ""], ["q", "*.py"]],
  searchCapped: [[200]], noFiles: [["*.x"]], filesCapped: [[300]], manyMatches: [[3, "a.js", [4, 9, 12]], [2, "a.txt", ["1 (columns 1, 2)"]]],
  notFound: [["a.js", 0, 0, 0, 0], ["a.js", 28, 34, 2, 3], ["a.js", 5, 9, 1, 1]], nearby: [[["src/a.js", "lib/a.js"], true], [["src/a.ts"], false]],
  folderHas: [[["lib/", "a.js"], 2], [["a.js"], 150]], searchTimedOut: [[30]], searchIncomplete: [[30]], reindented: [["4 spaces", true], ["1 tab", false]], notApplied: [["a.js"]], edited: [["a.js", 1, 1, 5], ["a.js", 3, 0, 9]], searchAround: [["src/a.js", 3, 9]], searchAroundCapped: [[1], [12]], editedAll: [["a.js", 1, [4]], ["a.js", 14, [1, 2, 2, 9, 12, 13, 20, 21, 22, 30, 31, 40]]],
  written: [[true, "a.js", 1], [false, "b.js", 40]], newProblems: [["a.js", ["- line 3: X"], 0], ["a.js", ["- line 3: X"], 2]],
  problemsNow: [["a.ts", ["- line 3: X"], 0], ["a.ts", ["- line 3: X"], 2]], changeNotChecked: [["run.ps1"]],
  previewShown: [["index.html", "html"], ["chart.svg", "svg"], ["notes.md", "md"]],
  rulesFirst: [["src/plant/pump.js", ["src/plant/AGENTS.md"], true, false], ["a.js", ["x/AGENTS.md", "AGENTS.md"], false, true], ["a.js", ["x/AGENTS.md"], true, true]],
  readInstead: [["greet.js", "src/greet.js"]],
  textOutlineHead: [["a.ps1", 1500], ["b.st", 1]], textDefinitions: [["Get-Thing", 1], ["Get-Thing", 2]], retabbed: [[4, true], [2, false]],
  noProblems: [[""], ["a.js"]], alsoText: [["total"]], pastEnd: [["a.js", 18], ["b.js", 1]], changedOnDisk: [["a.js"]], notChecked: [["src/x.ts"]], notReported: [["src/x.ps1"]], notSaved: [["a.js"]], notWritable: [["a.js"]], sameContent: [["a.js"]], moveExists: [["b.js"]], moveUnsaved: [["a.js"]], moveMentions: [["old-helpers", ["src/app.js:1: require('./old-helpers')"]]], moved: [[false, "a.js", "lib/a.js", null], [true, "src", "backup/src", 12]], moreProblems: [[4]], removeNoTrash: [["big"]], removed: [["a.js", null], ["src", 1], ["src", 1200]],
};

const SUBAGENT_SAMPLES = {
  roster: [[[{ id: "w1", mode: "read", role: "Scout", task: "Inspect", files: ["a.js"] },
    { id: "w2", mode: "edit", role: "Editor", task: "Change", files: ["b.js"], paths: ["src"] }]]],
  follow: [["Check a", []], ["Fix b", ["b.js"]]],
  readAssist: [["Auth audit", "Check src/auth."]],
  editSystem: [[["src/a.js", "src/b.js"]]],
  outsideScope: [["src/other.js", ["src/a.js"]]],
  needsParentApproval: [[".git/config", "Protected."]],
  invalidScope: [["../escape"]],
  omitted: [[123]],
  report: [[{ role: "Audit", lane: "read", calls: 1, worker: "w1", reason: "Stopped", rows: ["result"], total: 2, failed: 1, limited: 1, changed: "a.js" }]],
  observed: [[{ name: "read_file", observed: { path: "a.js", start: 1, end: 2, total: 5, partial: true, clipped: true } }],
    [{ name: "search", summary: "hits", failed: true, observed: { incomplete: true, resultCut: true } }]],
  cappedNote: [[12]],
  timeout: [[240]],
};

/** @param {Record<string, any>} group @param {Record<string, any[][]>} samples @param {string} name */
function filled(group, samples, name) {
  /** @type {Record<string, string>} */
  const texts = {};
  for (const [key, value] of Object.entries(group)) {
    if (typeof value === "string") { texts[key] = value; continue; }
    assert.ok(samples[key], `${name}.${key} is a function: add sample arguments for it in this test`);
    samples[key].forEach((args, index) => { texts[`${key}#${index}`] = value(...args); });
  }
  return texts;
}

/** Every text, with the functions filled in with fixed sample values. */
function everything() {
  return {
    system: systemPrompt({ workspace: "C:\\work", os: "Windows", instructions: [{ path: "AGENTS.md", text: "AGENTS" }], rules: "RULE" }),
    bare: systemPrompt({ workspace: "C:\\work" }),
    withDocs: systemPrompt({ workspace: "C:\\work", docs: [{ path: "D:\\Docs", about: "ABOUT" }, { path: "E:\\Specs" }] }),
    severalFolders: systemPrompt({ workspace: "S:\\repo", folders: ["S:\\repo", "C:\\local\\tools", "C:\\local\\site"] }),
    withSkills: systemPrompt({ workspace: "C:\\work", skills: [{ name: "ps_scripts", path: "C:\\Skills\\ps_scripts.md", when: "WHEN" },
      { name: "bare", path: "C:\\Skills\\bare.md", when: "" }], skillsFolder: "C:\\Skills" }),
    orgSkillsOnly: systemPrompt({ workspace: "C:\\work", skills: [{ name: "review", path: "\\\\share\\skills\\review.md", when: "WHEN" }] }),
    noSkillsYet: systemPrompt({ workspace: "C:\\work", skillsFolder: "C:\\Skills" }),
    withScratch: systemPrompt({ workspace: "C:\\work", scratchFolder: "C:\\Scratch\\c1" }),
    readOnly: systemPrompt({ workspace: "C:\\work", skillsFolder: "C:\\Skills", scratchFolder: "C:\\Scratch\\c1", readOnly: true }),
    tools: toolDefinitions(), brainTools: [brainToolDefinitions(false), brainToolDefinitions(true)],
    ask: ASK,
    testTool: TESTS, testSystem: testSystem(systemPrompt({ workspace: "fixture" })),
    command: { ...RUN, declined: [RUN.declined(), RUN.declined("use pytest -k auth")] },
    commandTools: [false, true].map(tests => ({
      tool: RUN.tool(tests), system: runSystem(systemPrompt({ workspace: "fixture" }), tests),
    })),
    commandReports: [
      RUN.report({ issue: "", code: 0, excerpt: "Ready", clipped: false }),
      RUN.report({ issue: "", code: 0, excerpt: "", clipped: false }),
      RUN.report({ issue: "", code: 1, excerpt: "FAIL", clipped: true }),
      RUN.report({ issue: "timeout", code: null, excerpt: "", clipped: false }),
      RUN.report({ issue: "stopped", code: null, excerpt: "", clipped: false, detached: true }),
    ],
    testReports: [
      TESTS.report({ issue: "", code: 0, passed: 2, failed: 0, skipped: 1, todo: 1, cancelled: 0, ok: true, complete: true, excerpt: "", clipped: false }),
      TESTS.report({ issue: "", code: 1, passed: 0, failed: 1, skipped: 0, todo: 0, cancelled: 0, ok: false, complete: true, excerpt: "FAIL", clipped: true }),
      TESTS.report({ issue: "", code: null, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, ok: false, complete: false, excerpt: "", clipped: false }),
    ],
    readOnlyTools: toolDefinitions(true),
    noDelegateTools: toolDefinitions(false, true, true, false),
    noDelegateSystem: systemPrompt({ workspace: "C:\\work", allowDelegate: false, subagentPrompt: SUBAGENT.readSystem }),
    subagent: filled(SUBAGENT, SUBAGENT_SAMPLES, "SUBAGENT"),
    coordination: filled(COORDINATION, { task: [["TASK"]], editor: [[1, "PLAN"]],
      evidence: [[[{ assignment: 1, role: "Output", recorded: 2, failed: true, partial: true, missing: ["a.js"], unavailable: 1, clipped: 1, uncertain: 1 }], true], [[], false]],
      result: [["ANSWER"]] }, "COORDINATION"),
    starters: STARTERS,
    workflows: [WORKFLOWS.planTask("TASK"), WORKFLOWS.planChat, WORKFLOWS.reviewBase("main"), WORKFLOWS.reviewFork(""), WORKFLOWS.reviewFork("main")],
    context: [CONTEXT.workingIn("src"), CONTEXT.openFile("a.js"), CONTEXT.selected("a.js", 1, 2, "js", "X", "```"), CONTEXT.cutShort, CONTEXT.undid("a.js", "Edited a.js"),
      CONTEXT.pasted(132, "LOG", "```"), CONTEXT.pasted(1, "LOG", "```"), CONTEXT.attached("app.log", 320, "LOG", "````"), CONTEXT.attachedPath("logs/big.log", 5000), CONTEXT.pastedPath("C:\\store\\pastes\\abc.txt", 5000), CONTEXT.attachedOnly,
      CONTEXT.terminal("Terminal · exit 1 · 12 lines", "FAIL", "```"),
      CONTEXT.scratch("C:\\Scratch\\c1"),
      CONTEXT.image("Pasted image", 1920, 1080), CONTEXT.image("chart.png", 0, 0)],
    selection: { explain: SELECTION.explain, fix: SELECTION.fix, problems: SELECTION.problems(["- line 3: X"]) },
    terminal: { explain: TERMINAL.explain, fix: TERMINAL.fix },
    preview: { explain: PREVIEW.explain, fix: PREVIEW.fix },
    skill: [SKILL.fromChat, SKILL.about("WHAT"), SKILL.interview],
    texts: filled(TEXTS, SAMPLES, "TEXTS"),
    results: filled(RESULTS, RESULT_SAMPLES, "RESULTS"),
    time: timeNote(new Date(2026, 10, 4, 14, 5)),
    probe: PROBE,
  };
}

test("the model-facing texts match the pinned fingerprint", () => {
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify(everything())).digest("hex").slice(0, 16);
  assert.equal(fingerprint, PINNED,
    `src/prompt.js changed. If that was deliberate, record it in docs/HARNESS_LOG.md, then set PINNED to "${fingerprint}".`);
});

test("the tools: a fixed order, every argument described and typed, required ones defined", () => {
  const definitions = toolDefinitions();
  assert.deepEqual(definitions.map((d) => d.function.name),
    ["read_file", "symbols", "search", "find_files", "changes", "edit_file", "write_file", "move_item", "remove_item", "problems", "delegate"]);
  assert.deepEqual(toolDefinitions(), definitions, "the same every time");
  for (const { type, function: fn } of definitions) {
    assert.equal(type, "function");
    assert.ok(fn.description.length > 20 && fn.description.length < 400, `${fn.name}: a short description`);
    assert.equal(fn.parameters.type, "object");
    for (const [arg, schema] of Object.entries(fn.parameters.properties)) {
      assert.ok(["string", "integer", "boolean", "array"].includes(schema.type), `${fn.name}.${arg}: a type`);
      if (schema.type === "array") assert.ok(schema.items && schema.items.type, `${fn.name}.${arg}: its items' type`);
      assert.ok(schema.description && schema.description.endsWith("."), `${fn.name}.${arg}: a one-line description`);
    }
    for (const arg of fn.parameters.required) assert.ok(arg in fn.parameters.properties, `${fn.name}: ${arg} is defined`);
  }
  for (const name of READ_ONLY) assert.ok(name in TOOLS, `${name} is a tool`);
  assert.ok(!READ_ONLY.has("edit_file") && !READ_ONLY.has("write_file") && !READ_ONLY.has("remove_item"));
});

test("the rules say there's no shell, and stay small; the tools' own definitions say what each does", () => {
  // Every tool is named in its definition, sent with every request: the rules don't list them again (2026-11-26).
  for (const name of Object.keys(TOOLS)) assert.ok(toolDefinitions().some((tool) => tool.function.name === name), name);
  assert.match(RULES, /use symbols rather than search/);
  assert.match(RULES, /can't run commands/);
  assert.match(RULES, /Never guess what a file says/);
  assert.match(RULES, /don't put your reasoning, drafts or second thoughts in it/);
  // Every request resends these: keep the rules under ~600 tokens, base tools under ~1,450, ASK under ~250, and combined interactive prefix under ~1,700.
  assert.ok(RULES.length / 4 < 600, `RULES is ${Math.ceil(RULES.length / 4)} tokens`);
  assert.ok(JSON.stringify(toolDefinitions()).length / 4 < 1450, `the tool definitions are ${Math.ceil(JSON.stringify(toolDefinitions()).length / 4)} tokens`);
  assert.ok(JSON.stringify(ASK.tool).length / 4 < 250, `ASK.tool is ${Math.ceil(JSON.stringify(ASK.tool).length / 4)} tokens`);
  assert.ok(JSON.stringify([...toolDefinitions(), ASK.tool]).length / 4 < 1700, `interactive tools+ask prefix is ${Math.ceil(JSON.stringify([...toolDefinitions(), ASK.tool]).length / 4)} tokens`);
  assert.ok(JSON.stringify(toolDefinitions(false, false)).length < JSON.stringify(toolDefinitions()).length);
  assert.ok(!JSON.stringify(toolDefinitions(false, false)).includes('"docs"'), "no docs folders: no docs argument");
  assert.ok(!toolDefinitions(false, true, false).some((tool) => tool.function.name === "changes"), "no git repo: changes tool omitted");
  assert.ok(!ASSIST.setup({ workspace: "C:\\work", hasGit: false }).includes("- changes:"), "no git repo: changes omitted in Assist setup");
});

test("the system prompt is stable: no time, instructions and rules only when given", () => {
  const plain = systemPrompt({ workspace: "C:\\work" });
  assert.equal(systemPrompt({ workspace: "C:\\work" }), plain);
  assert.equal(systemPrompt({ workspace: "C:\\work", scratchFolder: "C:\\Scratch\\c1" }), plain, "per-chat scratch path never enters systemPrompt");
  assert.ok(plain.startsWith(RULES.split("\n\n# How to answer")[0]));
  assert.match(plain, /parallel delegate/);
  assert.doesNotMatch(systemPrompt({ workspace: "C:\\work", allowDelegate: false }), /parallel delegate/);
  assert.doesNotMatch(plain, /\d{1,2}:\d{2}|20\d\d/, "no time or date in it");
  assert.doesNotMatch(plain, /Project instructions|The user's rules/);
  assert.match(plain, /There's no project instructions file/, "so the model doesn't go looking for one");
  assert.match(plain, /Workspace folder: C:\\work\./);
  assert.match(systemPrompt({ workspace: "" }), /\(none open\)/);
  assert.match(systemPrompt({ workspace: "C:\\work", rules: "   " }), /your first read there\.$/, "blank rules add nothing");
  const full = systemPrompt({ workspace: "C:\\work", instructions: [{ path: "AGENTS.md", text: "\nUse tabs.\n" }], rules: " Be brief. " });
  assert.doesNotMatch(full, /There's no project instructions file/);
  assert.ok(full.endsWith("# Project instructions (AGENTS.md)\nUse tabs.\n\n# The user's rules\nBe brief."));
});

test("each user message starts with the local date and time", () => {
  assert.equal(timeNote(new Date(2026, 10, 4, 14, 5)), "(Wednesday, 4 November 2026, 14:05)");
  assert.equal(timeNote(new Date(2026, 0, 9, 9, 7)), "(Friday, 9 January 2026, 09:07)");
});

test("the notes read right", () => {
  assert.equal(TEXTS.wrapUp(1), "1 more reply with tool calls left for this message: finish up, then say what's done.");
  assert.match(TEXTS.wrapUp(3), /^3 more replies/);
  assert.match(TEXTS.wrapUp(0), /answer now/);
  assert.equal(TEXTS.wrongType("a", "b", "integer"), "a's b must be a whole number; it wasn't run.");
  assert.match(TEXTS.unknownTool("run", ["read_file", "search"]), /no tool called run\. The tools are: read_file, search\./);
  assert.ok(TEXTS.emptyReply.startsWith("\n\n"), "it's appended to a result");
  // Negative search guidance stays calibrated: acknowledges scope/pattern/filters without overconfident "probably doesn't exist".
  for (const text of [RESULTS.noMatches("foo", ""), RESULTS.noMatches("foo", "src, *.py"), RESULTS.docsNoMatches("pump"), RESULTS.noFiles("*.x")]) {
    assert.doesNotMatch(text, /probably doesn't|probably not in them|carry on without it/i, text);
    assert.doesNotMatch(text, /the user/i, text);
  }
  assert.match(RESULTS.noMatches("foo", "src"), /pattern.*case.*scope.*folder searches also skip gitignored.*repeating the same search/i);
  assert.match(RESULTS.docsNoMatches("pump"), /keyword|identifier|exact name/i);
  assert.match(RESULTS.noFiles("*.x"), /\.gitignore.*files\.exclude/);
});

// ================================================================ the Assist lane, pinned on its own

/** The Assist lane's fingerprint: a change to its texts moves this one, never the Tool lane's (and the reverse). */
const ASSIST_PINNED = "c557047a73d2bec8";

function assistEverything() {
  return {
    intro: ASSIST.introduce({ workspace: "C:\work", instructions: [{ path: "AGENTS.md", text: "AGENTS" }], rules: "RULE",
      docs: [{ path: "D:\Docs", about: "ABOUT" }] }, "MESSAGE"),
    bare: ASSIST.introduce({ workspace: "C:\work" }, "MESSAGE"),
    severalFolders: ASSIST.setup({ workspace: "S:\repo", folders: ["S:\repo", "C:\local\tools"] }),
    withSkills: ASSIST.setup({ workspace: "C:\\work", skills: [{ name: "ps_scripts", path: "C:\\Skills\\ps_scripts.md", when: "WHEN" },
      { name: "bare", path: "C:\\Skills\\bare.md", when: "" }], skillsFolder: "C:\\Skills" }),
    noSkillsYet: ASSIST.setup({ workspace: "C:\\work", skillsFolder: "C:\\Skills" }),
    withScratch: ASSIST.setup({ workspace: "C:\\work", scratchFolder: "C:\\Scratch\\c1" }),
    readOnly: ASSIST.setup({ workspace: "C:\\work", skillsFolder: "C:\\Skills", scratchFolder: "C:\\Scratch\\c1", readOnly: true }),
    changed: ASSIST.setupChanged("SETUP"),
    results: [ASSIST.resultOk("read_file a.js"), ASSIST.resultFailed("read_file a.js"), ASSIST.resultClosing],
    unread: [ASSIST.unread("PROBLEM", 0), ASSIST.unread("PROBLEM", 1), ASSIST.unread("PROBLEM", 3)],
    cut: [ASSIST.dropped, ASSIST.restLost],
    carry: [ASSIST.carryOverLead, ASSIST.carryOverLeftOut(1), ASSIST.carryOverLeftOut(4), ASSIST.carryOverEnd],
    repairs: [ASSIST.repair("PROBLEM"), ASSIST.unknownTool("x", ["a", "b"]), ASSIST.cutOff, ASSIST.gaveUp],
    swaps: ASSIST.swaps,
  };
}

test("the Assist lane's texts match their own pinned fingerprint", () => {
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify(assistEverything())).digest("hex").slice(0, 16);
  assert.equal(fingerprint, ASSIST_PINNED, `The Assist texts changed. If that was deliberate, record it in docs/HARNESS_LOG.md, then set ASSIST_PINNED to "${fingerprint}".`);
});

test("every shared text, as the Assist lane says it, is in first person: none says \"the user\"", () => {
  const all = everything();
  const texts = [...Object.values(all.texts), ...Object.values(all.results), ...Object.values(all.subagent), ...all.context,
    RUN.unavailable, RUN.steered, RUN.declined(), RUN.declined("NOTE"), RUN.skippedAfterDecline, RUN.skippedAfterSteer, RUN.stopped, RUN.problems.other.output,
    TESTS.unavailable, TESTS.steered, TESTS.declined,
    ASK.tool.function.description, ASK.unavailable, ASK.invalid, ASK.pendingSibling, ASK.cancelled, ASK.interrupted,
    ...Object.values(toolDefinitions()).map((/** @type {any} */ d) => d.function.description)];
  const left = texts.map((t) => assistText(String(t))).filter((t) => /the user/i.test(t));
  assert.deepEqual(left, []);
});

test("read-only mode: only the tools that look are offered, the model is told why, and it isn't told how to save a skill", () => {
  const names = toolDefinitions(true).map((t) => t.function.name);
  assert.deepEqual(names, toolDefinitions().map((t) => t.function.name).filter((name) => READ_ONLY.has(name)));
  for (const change of ["edit_file", "write_file", "move_item", "remove_item"]) assert.ok(!names.includes(change), change);
  const system = systemPrompt({ workspace: "C:\\work", skillsFolder: "C:\\Skills", scratchFolder: "C:\\Scratch\\c1", readOnly: true });
  assert.match(system, /# Read-only mode\n.*edit_file, write_file, move_item and remove_item aren't available/);
  assert.doesNotMatch(system, /To save a new skill/);
  assert.doesNotMatch(system, /# Scratch folder/);
  assert.equal(systemPrompt({ workspace: "C:\\work" }).includes("Read-only mode"), false, "not a word of it otherwise");
  const assist = ASSIST.setup({ workspace: "C:\\work", skillsFolder: "C:\\Skills", scratchFolder: "C:\\Scratch\\c1", readOnly: true });
  assert.match(assist, /read-only mode for now/);
  assert.doesNotMatch(assist, /^- edit_file:/m);
  assert.doesNotMatch(assist, /To save a new skill/);
  assert.doesNotMatch(assist, /throwaway scripts/);
  assert.equal(assistText(TEXTS.readOnly).includes("the user"), false, "the refusal reads in the first person on the Assist lane");
});
