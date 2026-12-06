// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  stripAnsi, createCapture, boundedAppend, boundedText, isErrorLine, extractErrorSummary, terminalLimits,
  truncateOutput, stripShellPrompt, cleanCommandLine, parseBufferCapture, shortCommand,
  formatTerminalText, terminalLabel, DEFAULT_MAX_CHARS, CACHED_MAX_CHARS,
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

test("formatTerminalText and terminalLabel include the command, exit codes, selections, and clear empty notes", () => {
  assert.equal(terminalLabel({ exitCode: 1, lines: 42 }), "Terminal · exit 1 · 42 lines");
  assert.equal(terminalLabel({ command: "get-datee", exitCode: 1, lines: 6 }), "Terminal · get-datee · exit 1 · 6 lines");
  assert.equal(terminalLabel({ command: "npm test", exitCode: 0, lines: 1 }), "Terminal · npm test · ok · 1 line");
  assert.equal(terminalLabel({ exitCode: 0, lines: 1 }), "Terminal · ok · 1 line");
  assert.equal(terminalLabel({ lines: 15, selection: true }), "Terminal selection · 15 lines");
  assert.equal(shortCommand("python -m pytest tests/test_authentication_flow.py -v", 28), "python -m pytest tests/test…");
  assert.equal(shortCommand("\n  $n = 1\n  if ($n -eq 2) {}\n"), "$n = 1");
  const formatted = formatTerminalText({ command: "npm test", exitCode: 1, output: "FAIL foo.test.js", cwd: "C:\\work" });
  assert.equal(formatted, "Command: npm test\nFolder: C:\\work\nExit code: 1\n\nFAIL foo.test.js");
  assert.equal(formatTerminalText({ command: "dir", exitCode: 0, output: "" }), "Command: dir\nExit code: 0\n\n(no output)");
  assert.match(formatTerminalText({ command: "", exitCode: 1, output: "", cwd: "C:\\work" }), /not captured by VS Code shell integration/);
});

test("stripShellPrompt, cleanCommandLine, and parseBufferCapture recover command and output across PowerShell quirks", () => {
  assert.equal(stripShellPrompt("PS C:\\Work\\proj> get-datee", "C:\\Work\\proj"), "get-datee");
  assert.equal(stripShellPrompt("PS > Get-ChildItem"), "Get-ChildItem");
  assert.equal(stripShellPrompt("C:\\Work\\proj> dir", "C:\\Work\\proj"), "dir");
  assert.equal(stripShellPrompt("C:\\tools\\app.exe > out.txt"), "C:\\tools\\app.exe > out.txt", "does not strip executable redirection");
  assert.equal(stripShellPrompt("alice@box:~/repo$ npm test"), "npm test");
  assert.equal(stripShellPrompt("$env:FOO = 'bar'"), "$env:FOO = 'bar'", "does not strip PowerShell variables");

  // High-confidence commandLine (OSC 633;E) stays verbatim.
  assert.deepEqual(cleanCommandLine("get-datee", { confidence: 2 }), { command: "get-datee", salvagedOutput: "" });

  // Low-confidence prompt-prefixed commandLine has the prompt stripped.
  assert.deepEqual(cleanCommandLine("PS C:\\Work\\proj> get-datee", { confidence: 0, cwd: "C:\\Work\\proj" }), { command: "get-datee", salvagedOutput: "" });

  // Low-confidence Windows PowerShell 5.1 glued-output bug (missing OSC 633;E/C): splits command & error lines.
  const glued = "PS C:\\Work\\proj> get-dateeget-datee : The term 'get-datee' is not recognized as the name of a cmdlet.At line:1 char:1+ get-datee+ ~~~~~~~~~    + CategoryInfo          : ObjectNotFound: (get-datee:String) [], CommandNotFoundException    + FullyQualifiedErrorId : CommandNotFoundException ";
  const salvaged = cleanCommandLine(glued, { confidence: 0, cwd: "C:\\Work\\proj" });
  assert.equal(salvaged.command, "get-datee");
  assert.match(salvaged.salvagedOutput, /^get-datee : The term 'get-datee' is not recognized/);
  assert.match(salvaged.salvagedOutput, /\nAt line:1 char:1\n\+ get-datee\n\+ ~~~~~~~~~/);
  assert.match(salvaged.salvagedOutput, /\n    \+ CategoryInfo/);
  assert.equal(isErrorLine("get-datee : The term 'get-datee' is not recognized as the name of a cmdlet."), true);
  assert.equal(isErrorLine("    + CategoryInfo          : ObjectNotFound"), true);
  assert.equal(extractErrorSummary(salvaged.salvagedOutput), "get-datee : The term 'get-datee' is not recognized as the name of a cmdlet.");

  // parseBufferCapture on VS Code copyLastCommandAndLastCommandOutput (normal + prompt echo + wrapped prompt).
  const bothNormal = "get-datee\nPS C:\\Work\\proj> get-datee\nget-datee : The term 'get-datee' is not recognized.\nAt line:1 char:1\n";
  assert.deepEqual(parseBufferCapture(bothNormal, { cwd: "C:\\Work\\proj" }), {
    command: "get-datee",
    output: "get-datee : The term 'get-datee' is not recognized.\nAt line:1 char:1",
  });

  // parseBufferCapture when line 0 has prompt glued on and line 1 echoes the same prompt+command.
  const bothDupPrompt = "PS C:\\Work\\proj> get-datee\nPS C:\\Work\\proj> get-datee\nget-datee : The term 'get-datee' is not recognized.\n";
  assert.deepEqual(parseBufferCapture(bothDupPrompt, { cwd: "C:\\Work\\proj" }), {
    command: "get-datee",
    output: "get-datee : The term 'get-datee' is not recognized.",
  });

  // parseBufferCapture when 80-col prompt wrapped onto line 1 ("t\\ws> get-datee").
  const bothWrappedPrompt = "get-datee\nt\\ws> get-datee\nget-datee : The term 'get-datee' is not recognized.\n";
  assert.deepEqual(parseBufferCapture(bothWrappedPrompt), {
    command: "get-datee",
    output: "get-datee : The term 'get-datee' is not recognized.",
  });

  // parseBufferCapture when 80-col command wrapped onto line 1 without prompt.
  const bothWrappedCmd = "Write-Output 'BEFORE_SLEEP'; Write-Error 'AFTER_SLEEP'\n 'BEFORE_SLEEP'; Write-Error 'AFTER_SLEEP'\nBEFORE_SLEEP\nWrite-Error : AFTER_SLEEP\n";
  assert.deepEqual(parseBufferCapture(bothWrappedCmd), {
    command: "Write-Output 'BEFORE_SLEEP'; Write-Error 'AFTER_SLEEP'",
    output: "BEFORE_SLEEP\nWrite-Error : AFTER_SLEEP",
  });

  // parseBufferCapture when copyLastCommandAndLastCommandOutput had no command header, only prompt+output.
  const promptOnly = "PS C:\\Work\\proj> get-datee\nget-datee : The term 'get-datee' is not recognized.\n";
  assert.deepEqual(parseBufferCapture(promptOnly, { cwd: "C:\\Work\\proj" }), {
    command: "get-datee",
    output: "get-datee : The term 'get-datee' is not recognized.",
  });

  // parseBufferCapture on single-line glued PowerShell error.
  const gluedBuf = parseBufferCapture(glued + "\n \n", { cwd: "C:\\Work\\proj" });
  assert.equal(gluedBuf.command, "get-datee");
  assert.match(gluedBuf.output, /^get-datee : The term 'get-datee'/);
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

test("Phase 2 terminal hardening: linear-time isErrorLine & unterminated ANSI, plus outputOnly buffer parsing", () => {
  // 1. Long indented non-matching line must not backtrack quadratically in isErrorLine.
  const t0 = Date.now();
  assert.equal(isErrorLine(" ".repeat(50_000) + "CategoryInfo without plus"), false);
  assert.ok(Date.now() - t0 < 200, "isErrorLine stayed linear on 50k indented non-match");

  // 2. Repeated unterminated OSC / DCS escape openers must strip linearly without quadratic rescan.
  const t1 = Date.now();
  const nastyAnsi = "\x1b]0;unterminated ".repeat(5_000) + "\x1bPfoo ".repeat(5_000) + "\x1b]0;terminated\x07tail";
  const cleaned = stripAnsi(nastyAnsi);
  assert.ok(Date.now() - t1 < 200, "stripAnsi stayed linear on 10,000 unterminated escape openers");
  assert.ok(cleaned.endsWith("tail") && !cleaned.includes("terminated\x07") && !cleaned.includes("\x1b"), "strips terminated OSC and all ESC controls");

  // 3. parseBufferCapture with outputOnly:true keeps legitimate prompt-shaped output lines.
  const output = "PS C:\\Work\\proj> status: ok\nsecond line\n";
  assert.deepEqual(parseBufferCapture(output, { cwd: "C:\\Work\\proj", outputOnly: true }), {
    command: "",
    output: "PS C:\\Work\\proj> status: ok\nsecond line",
  });
});
