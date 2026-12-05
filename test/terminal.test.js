// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  stripAnsi, createCapture, boundedAppend, boundedText, isErrorLine, extractErrorSummary, terminalLimits,
  truncateOutput, formatTerminalText, terminalLabel, DEFAULT_MAX_CHARS, CACHED_MAX_CHARS,
} = require("../src/terminal.js");

test("stripAnsi removes colors, VS Code 633 OSC markers, progress-bar CRs, and backspaces", () => {
  const osc = "\x1b]633;A\x07\x1b]633;C\x07";
  const colored = "\x1b[31mError:\x1b[0m failed at line 42\r\n";
  const progress = "Downloading 10%\rDownloading 50%\rDownloading 100%\r\n";
  const bs = "ab\bc\n";
  assert.equal(stripAnsi(osc + colored + progress + bs), "Error: failed at line 42\nDownloading 100%\nac\n");
});

test("bounded capture keeps head and rolling tail without unbounded memory growth", () => {
  const buf = createCapture(4000);
  boundedAppend(buf, "HEADER LINE 1\nHEADER LINE 2\n");
  for (let i = 0; i < 400; i++) boundedAppend(buf, `middle noise line ${i} ${"x".repeat(40)}\n`);
  boundedAppend(buf, "FINAL ERROR: exit 1\n");
  const out = boundedText(buf);
  assert.equal(buf.overflow, true);
  assert.ok(out.includes("HEADER LINE 1"), "keeps start of output");
  assert.ok(out.includes("FINAL ERROR: exit 1"), "keeps end of output");
  assert.match(out, /raw characters omitted during capture/);
  assert.ok(out.length < 5000, "stays bounded near capture ceiling");
});

test("truncateOutput leaves short logs whole and head+tail truncates fat logs", () => {
  const short = truncateOutput("\n\n  \x1b[32mPASS\x1b[0m 12 tests\n\n");
  assert.equal(short.truncated, false);
  assert.equal(short.lines, 1);
  assert.equal(short.text, "  PASS 12 tests");

  const big = Array.from({ length: 400 }, (_, i) => `line ${i + 1}: payload`).join("\n");
  const cut = truncateOutput(big, { maxChars: 12_000, headLines: 20, tailLines: 50 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.totalLines, 400);
  assert.equal(cut.omittedLines, 330);
  assert.ok(cut.text.includes("line 1: payload"));
  assert.ok(cut.text.includes("line 20: payload"));
  assert.ok(!cut.text.includes("line 200: payload"));
  assert.ok(cut.text.includes("line 400: payload"));
  assert.match(cut.text, /330 lines of terminal output omitted/);

  // Giant minified single line: character truncation still caps it cleanly.
  const minified = "START_" + "A".repeat(25_000) + "_END_ERROR";
  const cutChar = truncateOutput(minified, { maxChars: 2_000 });
  assert.equal(cutChar.truncated, true);
  assert.ok(cutChar.text.startsWith("START_"));
  assert.ok(cutChar.text.endsWith("_END_ERROR"));
  assert.ok(cutChar.text.length < 2_200);
  assert.match(cutChar.text, /characters of terminal output omitted/);
});

test("formatTerminalText and terminalLabel format exit codes, selections, and empty output", () => {
  assert.equal(terminalLabel({ exitCode: 1, lines: 42 }), "Terminal · exit 1 · 42 lines");
  assert.equal(terminalLabel({ exitCode: 0, lines: 1 }), "Terminal · ok · 1 line");
  assert.equal(terminalLabel({ lines: 15, selection: true }), "Terminal selection · 15 lines");
  const formatted = formatTerminalText({ command: "npm test", exitCode: 1, output: "FAIL foo.test.js", cwd: "C:\\work" });
  assert.equal(formatted, "Command: npm test\nFolder: C:\\work\nExit code: 1\n\nFAIL foo.test.js");
  assert.equal(formatTerminalText({ command: "dir", exitCode: 0, output: "" }), "Command: dir\nExit code: 0\n\n(no output)");
});

test("isErrorLine, extractErrorSummary, terminalLimits, and middle-of-log failure extraction", () => {
  assert.equal(isErrorLine("FAIL src/auth.test.js"), true);
  assert.equal(isErrorLine("src/app.ts(12,5): error TS2304: Cannot find name 'foo'."), true);
  assert.equal(isErrorLine("At C:\\work\\deploy.ps1:42 char:5"), true);
  assert.equal(isErrorLine("ℹ fail 0"), false, "zero failures is not an error line");
  assert.equal(isErrorLine("Build succeeded. 0 errors, 2 warnings"), false);
  assert.equal(extractErrorSummary("ok 1\nTypeError: cannot read property 'id' of undefined\nstack"), "TypeError: cannot read property 'id' of undefined");

  assert.equal(terminalLimits("off").maxChars, DEFAULT_MAX_CHARS);
  assert.equal(terminalLimits("on").maxChars, CACHED_MAX_CHARS);
  assert.ok(terminalLimits("on").tailLines > terminalLimits("off").tailLines);

  // Build a 400-line log with two distinct errors buried in the omitted middle (lines 160 and 240).
  const lines = Array.from({ length: 400 }, (_, i) => `verbose info line ${i + 1}`);
  lines[159] = "FAIL test/auth.test.js";
  lines[160] = "AssertionError: expected 200 to equal 401";
  lines[239] = "src/api.ts(88,3): error TS2322: Type 'string' is not assignable to type 'number'.";
  const cut = truncateOutput(lines.join("\n"), { maxChars: 12_000, headLines: 20, tailLines: 50, middleLines: 36 });
  assert.equal(cut.truncated, true);
  assert.ok(cut.extractedLines >= 6, `expected extracted failure context lines, got ${cut.extractedLines}`);
  assert.ok(cut.text.includes("FAIL test/auth.test.js"), "preserves first middle failure");
  assert.ok(cut.text.includes("AssertionError: expected 200 to equal 401"), "preserves assertion detail");
  assert.ok(cut.text.includes("error TS2322"), "preserves second middle compiler error");
  assert.ok(cut.text.includes("verbose info line 1") && cut.text.includes("verbose info line 400"), "keeps head and tail");
  assert.match(cut.text, /showing \d+ failure lines? from the middle/);
});
