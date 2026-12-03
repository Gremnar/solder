// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  stripAnsi, createCapture, boundedAppend, boundedText, truncateOutput, formatTerminalText, terminalLabel,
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
