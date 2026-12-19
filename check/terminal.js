// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js terminal` (see check/README.md).
// Paste in terminal into a real Windows PowerShell: several lines go in as one command (`Invoke-Expression @'…'@`),
// wait for Enter, and run as a script would, an `else` on its own line included. Pasted line by line, PowerShell runs the `if { }`
// as soon as its line ends, and the `else` line then fails on its own.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
let REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "terminal.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function () {
  fs.writeFileSync(LOG, `=== terminal ${new Date().toISOString()}\n`);
  try { await Promise.race([main(), sleep(90000).then(() => log("!!! timed out: something is waiting for an answer"))]); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

/** A file the terminal wrote, or null. */
const read = (file) => { try { return fs.readFileSync(file, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n").replace(/\n$/, ""); } catch { return null; } };
async function until(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(200); } return fn(); }

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  await ext.activate();
  check("activates", ext.isActive);
  if (process.platform !== "win32") { log("NOTE Windows PowerShell is only on Windows: nothing to check here"); return; }
  const loaded = Object.keys(require.cache).filter((key) => /[\\/]src[\\/]policy\.js$/i.test(key));
  if (loaded.length) REPO = path.dirname(path.dirname(loaded[0]));
  const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));
  const own = require("node:module").createRequire(path.join(REPO, "src", "panel.js"))("vscode");
  const warned = [];
  const old = own.window.showWarningMessage;
  own.window.showWarningMessage = async (text) => { warned.push(String(text)); return undefined; };
  const term = vscode.window.createTerminal({ name: "PowerShell", shellPath: "powershell.exe", shellArgs: ["-NoLogo", "-NoProfile"] });
  try {
    const panel = new SolderPanel({ secrets: { get: async () => "", store: async () => {}, delete: async () => {} }, subscriptions: [], extension: ext,
      globalStorageUri: vscode.Uri.file(path.join(T, "gs-terminal")), storageUri: undefined, extensionUri: ext.extensionUri }, { appendLine() {}, show() {} });
    panel.refreshModels = async () => {};
    term.show(false);
    const shell = await until(() => term.state?.shell, 15000);
    if (shell !== "pwsh") { log(`NOTE VS Code didn't say this terminal is PowerShell (it said ${shell}): Paste in terminal goes in line by line there, as before`); return; }
    await sleep(2500); // the prompt, ready for input
    const enter = () => term.sendText("", true); // you, pressing Enter

    const ran = path.join(T, "if-else.txt");
    await panel.onMessage({ type: "pasteInTerminal", text: `$n = 1\nif ($n -eq 2) {\n    'two' | Set-Content '${ran}'\n}\nelse {\n    'else ran' | Set-Content '${ran}'\n}\n` });
    await sleep(2500);
    check("several lines into PowerShell: nothing runs before Enter, and nothing is asked", read(ran) === null && warned.length === 0, [read(ran), warned]);
    enter();
    check("... Enter runs it as one command: an else on its own line works", await until(() => read(ran), 8000) === "else ran", String(read(ran)));

    const kept = path.join(T, "kept.txt");
    await panel.onMessage({ type: "pasteInTerminal", text: "$solderKept = 'still here'\n$null = 0" });
    enter();
    await sleep(1500);
    term.sendText(`$solderKept | Set-Content '${kept}'`, true);
    check("... in your session, so its variables are still there afterwards", await until(() => read(kept), 8000) === "still here", String(read(kept)));

    const here = path.join(T, "here.txt");
    await panel.onMessage({ type: "pasteInTerminal", text: `$text = @"\nline one\n\n    line three \`$x\n"@\n$text | Set-Content '${here}'` });
    enter();
    check("... a here-string keeps its blank line, indent and escapes", await until(() => read(here), 8000) === "line one\n\n    line three $x", String(read(here)));

    // Braces, comments and quotes can't end the wrapper early: it's a single-quoted here-string. Here a } closes
    // nothing PowerShell can see before Enter (the old `. { }` wrapper closed early on `}#{`, and the next line ran
    // as it arrived); after Enter the code is parsed whole, and its stray } runs none of it.
    const early = path.join(T, "early.txt");
    await panel.onMessage({ type: "pasteInTerminal", text: `if ($true) {}#{\n}\n'ran early' | Set-Content '${early}'\nGet-Date` });
    await sleep(2500);
    check("code that ended the old wrapper early (}#{) is wrapped, not asked about, and nothing runs before Enter", warned.length === 0 && read(early) === null, [warned, read(early)]);
    enter();
    await sleep(2500);
    check("... after Enter its syntax error (the stray }) runs none of it", read(early) === null, String(read(early)));

    // A line starting with '@ would close the here-string early: such code is asked about first (no answer here).
    const closer = path.join(T, "closer.txt");
    await panel.onMessage({ type: "pasteInTerminal", text: `$t = @'\nx\n'@\n'ran early' | Set-Content '${closer}'` });
    await sleep(2500);
    check("code with its own '@ line isn't wrapped: it's asked about first, and nothing runs", warned.length === 1 && read(closer) === null, [warned, read(closer)]);

    // Terminal Bridge Phase 1: auto-capture after Paste in terminal (exit 0) and on failed commands (exit != 0), replacing prior auto-chip.
    panel.attachments = [];
    panel._pastedTerminal = { terminal: term, at: Date.now(), code: "npm test" };
    const execOk = { commandLine: { value: "npm test" }, read: async function* () { yield "\x1b[32mPASS\x1b[0m 10 tests\r\n"; } };
    panel.captureTerminalStart({ terminal: term, execution: execOk });
    await panel.captureTerminalEnd({ terminal: term, execution: execOk, exitCode: 0 });
    check("Terminal Bridge: pasted command output auto-feeds back as a chip (ANSI stripped)", panel.attachments.length === 1
      && panel.attachments[0].kind === "terminal" && panel.attachments[0].failed === false
      && /PASS 10 tests/.test(panel.attachments[0].text) && !/\x1b/.test(panel.attachments[0].text), panel.attachments[0]);

    const execFail = { commandLine: { value: "node --test" }, read: async function* () { yield "\x1b[31mFAIL\x1b[0m app.test.js\r\n"; } };
    panel.captureTerminalStart({ terminal: term, execution: execFail });
    await panel.captureTerminalEnd({ terminal: term, execution: execFail, exitCode: 1 });
    check("Terminal Bridge: failed command replaces prior auto-chip with a failed chip showing what ran", panel.attachments.length === 1
      && panel.attachments[0].failed === true && /Terminal · node --test · exit 1/.test(panel.attachments[0].label)
      && /Command: node --test/.test(panel.attachments[0].text)
      && /FAIL app\.test\.js/.test(panel.attachments[0].text), panel.attachments[0]);

    // Single latest terminal chip invariant: manual attaches and subsequent captures never stack duplicate chips.
    panel.attachTerminal({ command: "pytest", exitCode: 1, output: "AssertionError: boom", lines: 1 }, { auto: false });
    panel.attachTerminal({ command: "cargo test", exitCode: 1, output: "test failed", lines: 1 }, { auto: false });
    check("Terminal Bridge: manual terminal attaches keep at most one chip (latest wins)",
      panel.attachments.filter((a) => a.kind === "terminal").length === 1
      && /Terminal · cargo test · exit 1/.test(panel.attachments[0].label), panel.attachments);

    // Hollow capture (neither command nor output, no active shell-integration buffer) does not auto-attach a useless empty chip.
    panel.attachments = [];
    const hollowExec = { commandLine: { value: "" }, read: async function* () {} };
    panel.captureTerminalStart({ terminal: term, execution: hollowExec });
    await panel.captureTerminalEnd({ terminal: term, execution: hollowExec, exitCode: 1 });
    check("Terminal Bridge: empty capture with no command or output does not auto-attach a hollow chip",
      panel.attachments.length === 0 && panel.lastTerminal?.exitCode === 1, { attachments: panel.attachments, last: panel.lastTerminal });

    // Real VS Code Shell Integration on default Windows PowerShell: captures both command name and error output,
    // AND recovers them from the xterm buffer if execution.read()/commandLine came back empty (while restoring clipboard).
    const siTerm = vscode.window.createTerminal({ name: "SolderSI" });
    try {
      siTerm.show(false);
      const hasSI = await until(() => !!siTerm.shellIntegration, 12000);
      if (hasSI) {
        await sleep(1500);
        panel.attachments = [];
        panel.lastTerminal = null;
        siTerm.sendText("get-datee", true);
        const got = await until(() => panel.lastTerminal && panel.lastTerminal.exitCode === 1 && /get-datee/i.test(panel.lastTerminal.output || ""), 10000);
        check("Terminal Bridge (real PowerShell SI): captures command name and error output for get-datee",
          !!got && panel.lastTerminal.command === "get-datee"
          && /not recognized/i.test(panel.lastTerminal.output)
          && panel.attachments.length === 1
          && /Terminal · get-datee · exit 1/.test(panel.attachments[0].label)
          && /Command: get-datee/.test(panel.attachments[0].text),
          { last: panel.lastTerminal, chip: panel.attachments[0]?.label });

        // Simulate empty execution.read() + empty commandLine on the same active terminal: buffer fallback recovers both & restores clipboard.
        const keepClip = "solder-keep-clipboard-test";
        await vscode.env.clipboard.writeText(keepClip);
        panel.attachments = [];
        const emptyExec = { commandLine: { value: "", confidence: 0 }, cwd: siTerm.shellIntegration.cwd, read: async function* () {} };
        panel.captureTerminalStart({ terminal: siTerm, execution: emptyExec });
        await panel.captureTerminalEnd({ terminal: siTerm, execution: emptyExec, exitCode: 1 });
        await sleep(150);
        const clipAfter = await vscode.env.clipboard.readText();
        check("Terminal Bridge (real PowerShell buffer fallback): recovers command & output when stream is empty and preserves clipboard",
          panel.lastTerminal?.command === "get-datee"
          && /not recognized/i.test(panel.lastTerminal?.output || "")
          && panel.attachments.length === 1
          && /Terminal · get-datee · exit 1/.test(panel.attachments[0].label)
          && clipAfter === keepClip,
          { cmd: panel.lastTerminal?.command, outLen: panel.lastTerminal?.output?.length, chip: panel.attachments[0]?.label, clipAfter });
      } else {
        log("NOTE VS Code shell integration did not activate in SolderSI terminal: skipping live SI check");
      }
    } finally {
      siTerm.dispose();
    }
  } finally {
    own.window.showWarningMessage = old;
    term.dispose();
  }
}
