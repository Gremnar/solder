// @ts-check
"use strict";
// Fixes in src/tools.js found in review (0.3.14): write_file's order and stat failures, Undo's hash after a save,
// an old_text of only a line number, ripgrep's output and start failures, git conflicts, a drive root's AGENTS.md.
// A stand-in for the vscode module with open documents, edits and saves, enough for write_file and edit_file.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** @type {any[]} the open documents */
const docs = [];
/** @type {{stat: ((uri: any) => any) | null, onDiagnostics: (() => void) | null}} */
const hooks = { stat: null, onDiagnostics: null };
class Range { constructor(/** @type {number} */ start, /** @type {number} */ end) { this.start = start; this.end = end; } }
class WorkspaceEdit {
  constructor() { /** @type {any[]} */ this.ops = []; }
  replace(/** @type {any} */ uri, /** @type {Range} */ range, /** @type {string} */ text) { this.ops.push({ kind: "replace", uri, range, text }); }
  createFile(/** @type {any} */ uri, /** @type {any} */ options) { this.ops.push({ kind: "create", uri, options }); }
}
const same = (/** @type {any} */ a, /** @type {string} */ b) => a.fsPath.toLowerCase() === b.toLowerCase();
/** An open, saved document of a file, as VS Code has it. @param {string} full @param {string} [text] its text (else the disk's) */
function openDoc(full, text) {
  const doc = {
    uri: { fsPath: full, scheme: "file" }, languageId: "plaintext", isDirty: false, eol: 1, text: text ?? fs.readFileSync(full, "utf8"),
    getText() { return this.text; },
    get lineCount() { return this.text.split(/\r\n|\r|\n/).length; },
    lineAt(/** @type {number} */ index) { return { text: this.text.split(/\r\n|\r|\n/)[index] ?? "" }; },
    positionAt(/** @type {number} */ offset) { return offset; },
    async save() { fs.writeFileSync(full, this.text); this.isDirty = false; return true; },
  };
  docs.push(doc);
  return doc;
}
const vscodeStub = {
  Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) },
  FileType: { File: 1, Directory: 2 }, EndOfLine: { LF: 1, CRLF: 2 }, DiagnosticSeverity: { Error: 0, Warning: 1 },
  Range, WorkspaceEdit, env: { appRoot: "" },
  RelativePattern: class { constructor(/** @type {string} */ base, /** @type {string} */ pattern) { this.base = base; this.pattern = pattern; } },
  languages: {
    onDidChangeDiagnostics: () => { hooks.onDiagnostics?.(); return { dispose() {} }; },
    getDiagnostics: () => [],
  },
  workspace: {
    textDocuments: docs,
    getConfiguration: () => ({ get: (/** @type {string} */ _key, /** @type {any} */ fallback) => fallback }),
    fs: {
      stat: async (/** @type {any} */ uri) => {
        if (hooks.stat) return hooks.stat(uri);
        let st;
        try { st = fs.statSync(uri.fsPath); } catch (error) {
          // As VS Code's FileSystemError says it.
          if (/** @type {any} */ (error).code === "ENOENT") throw Object.assign(new Error("no file"), { code: "FileNotFound", name: "EntryNotFound (FileSystemError)" });
          throw error;
        }
        return { type: st.isDirectory() ? 2 : 1, size: st.size };
      },
      writeFile: async (/** @type {any} */ uri, /** @type {Buffer} */ bytes) => fs.writeFileSync(uri.fsPath, bytes),
      createDirectory: async (/** @type {any} */ uri) => { fs.mkdirSync(uri.fsPath, { recursive: true }); },
      delete: async (/** @type {any} */ uri, /** @type {any} */ opts) => { fs.rmSync(uri.fsPath, { recursive: !!opts?.recursive, force: true }); },
      rename: async (/** @type {any} */ from, /** @type {any} */ to) => { fs.renameSync(from.fsPath, to.fsPath); },
    },
    // VS Code's file search takes a moment (and finds nothing here: the walk does).
    findFiles: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return []; },
    openTextDocument: async (/** @type {any} */ uri) => docs.find((d) => same(d.uri, uri.fsPath)) ?? openDoc(uri.fsPath),
    applyEdit: async (/** @type {WorkspaceEdit} */ edit) => {
      for (const op of edit.ops) {
        const doc = docs.find((d) => same(d.uri, op.uri.fsPath));
        if (op.kind === "replace") { doc.text = doc.text.slice(0, op.range.start) + op.text + doc.text.slice(op.range.end); doc.isDirty = true; }
        else { fs.writeFileSync(op.uri.fsPath, op.options.contents); if (doc) { doc.text = fs.readFileSync(op.uri.fsPath, "utf8"); doc.isDirty = false; } }
      }
      return true;
    },
  },
};
const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? vscodeStub : load.call(this, request, ...rest);
};
const { WorkspaceTools, ToolError, planEdit, parseStatus, stripSignatureBlock, validGitRef, formatBlame, validScratchRoot, runGit } = require("../src/tools.js");
const { RESULTS, TEXTS } = require("../src/prompt.js");
const NUL = String.fromCharCode(0);

/** Short diagnostics waits: the stand-ins report within 10 ms. Tests about the waits themselves use the real ones. */
const QUICK = { edit: 100, short: 100, problems: 100, cold: 100, unknown: 100, settle: 20 };

/** A workspace in a new folder, with no documents open. */
function workspace(/** @type {string} */ name) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), `solder-${name}-`));
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, ".store") }, subscriptions: [] }), { waits: QUICK });
  tools.roots = () => [top];
  /** @type {any} */ (tools)._pruned = Date.now(); // no pruning timer left running
  docs.length = 0;
  hooks.stat = null;
  hooks.onDiagnostics = null;
  const backups = () => { try { return fs.readdirSync(path.join(top, ".store", "backups", "c1")); } catch { return []; } };
  return { top, tools, backups, done: () => fs.rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}
const chat = { id: "c1" };

test("only the root closes the shared docs database, once, with no lazy reopen", async () => {
  const { tools, done } = workspace("close");
  try {
    const child = tools.forChat();
    const index = /** @type {any} */ (child.docsIndex());
    assert.ok(index);
    index.count();
    let closes = 0;
    const close = index.close.bind(index);
    index.close = () => { closes++; close(); };
    child.dispose();
    assert.ok(index.db);
    tools.dispose();
    tools.dispose();
    await child.refreshDocs();
    assert.equal(child.docsIndex(), null);
    assert.equal(index.db, null);
    assert.equal(closes, 1);
  } finally { done(); }
});

test("disposal aborts active indexing, drains a reader and suppresses queued refreshes", async () => {
  const { tools, top, done } = workspace("drain");
  const owner = /** @type {any} */ (tools);
  const api = /** @type {any} */ (vscodeStub);
  const oldWindow = api.window, oldLocation = api.ProgressLocation;
  const indexing = Promise.withResolvers(), reading = Promise.withResolvers();
  let closes = 0, starts = 0;
  try {
    api.ProgressLocation = { Window: 1 };
    api.window = { withProgress: async (/** @type {any} */ _, /** @type {any} */ fn) => fn() };
    owner.docsFolders = () => [{ path: top }];
    owner.semantic = () => "";
    owner._docs = {
      active: null, count: () => 0, setRoots() {}, walkedAt: () => 0,
      close: () => { closes++; }, search: () => reading.promise,
      refresh() { starts++; return this.active = indexing.promise; },
    };
    const work = tools.refreshDocs();
    const signal = owner._docsRun.controller.signal;
    const child = tools.forChat();
    await child.refreshDocs();
    assert.ok(owner._docsAgain);
    const search = child.searchDocs("term", new AbortController().signal);
    tools.dispose();
    tools.dispose();
    assert.ok(signal.aborted);
    indexing.resolve({});
    await work;
    assert.equal(closes, 0);
    reading.resolve([]);
    await assert.rejects(search, { name: "AbortError" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closes, 1);
    assert.equal(starts, 1);
    assert.equal(owner._docsAgain, false);
    assert.equal(owner._docsReaders.size, 0);
  } finally {
    api.window = oldWindow;
    api.ProgressLocation = oldLocation;
    done();
  }
});

test("write_file to an open file changed on disk unnoticed: the disk's text is what's backed up and compared", async () => {
  const { top, tools, backups, done } = workspace("stale");
  try {
    const full = path.join(top, "a.txt");
    fs.writeFileSync(full, "old\n");
    const open = openDoc(full);
    const notify = () => setImmediate(() => { open.text = fs.readFileSync(full, "utf8"); });
    notify();
    fs.writeFileSync(full, "changed on disk\n"); // VS Code never heard (a network drive)
    const result = await tools.writeFile({ path: "a.txt", content: "written\n" }, chat);
    assert.equal(fs.readFileSync(result.change.backup, "utf8"), "changed on disk\n", "Undo puts back what was there");
    assert.equal(fs.readFileSync(full, "utf8"), "written\n");
    // The stale text again: it isn't "unchanged", the disk has something else.
    fs.writeFileSync(full, "changed again\n");
    notify();
    const again = await tools.writeFile({ path: "a.txt", content: "written\n" }, chat);
    assert.ok(again.change, again.output);
    assert.equal(fs.readFileSync(again.change.backup, "utf8"), "changed again\n");
    assert.equal(backups().length, 2);
  } finally { done(); }
});

test("write_file: unchanged content leaves no backup behind; a binary file is refused cleanly", async () => {
  const { top, tools, backups, done } = workspace("binary");
  try {
    fs.writeFileSync(path.join(top, "same.txt"), "same\n");
    const same = await tools.writeFile({ path: "same.txt", content: "same\n" }, chat);
    assert.equal(same.output, RESULTS.sameContent("same.txt"));
    assert.deepEqual(backups(), []);
    fs.writeFileSync(path.join(top, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d]));
    await assert.rejects(tools.writeFile({ path: "logo.png", content: "text" }, chat),
      (error) => error instanceof ToolError && error.message === RESULTS.notText("logo.png"));
    assert.deepEqual(backups(), []);
    assert.equal(fs.readFileSync(path.join(top, "logo.png"))[4], 0, "not written");
  } finally { done(); }
});

test("write_file: a stat that fails for another reason than 'not found' writes nothing (no unbacked overwrite)", async () => {
  const { top, tools, backups, done } = workspace("flaky");
  try {
    const full = path.join(top, "kept.txt");
    fs.writeFileSync(full, "keep me\n");
    hooks.stat = () => { throw Object.assign(new Error("the network name is no longer available"), { code: "Unknown" }); };
    await assert.rejects(tools.writeFile({ path: "kept.txt", content: "new\n" }, chat),
      (error) => error instanceof ToolError && error.message === RESULTS.notWritable("kept.txt"));
    assert.equal(fs.readFileSync(full, "utf8"), "keep me\n");
    assert.deepEqual(backups(), []);
    // Node's ENOENT (as some file systems say it) is a new file, as VS Code's FileNotFound is.
    hooks.stat = () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
    const made = await tools.writeFile({ path: "new.txt", content: "hi\n" }, chat);
    assert.equal(made.change.created, true);
    hooks.stat = null;
    const fresh = await tools.writeFile({ path: "sub/newer.txt", content: "hi\n" }, chat);
    assert.equal(fresh.change.created, true);
    assert.equal(fs.readFileSync(path.join(top, "sub", "newer.txt"), "utf8"), "hi\n");
  } finally { done(); }
});

test("typing during the problems check after a save isn't Solder's: Undo refuses instead of erasing it", async () => {
  const { top, tools, done } = workspace("typing");
  try {
    const full = path.join(top, "b.txt");
    fs.writeFileSync(full, "one\ntwo\n");
    const doc = openDoc(full);
    // You type while the problems check waits (the check listens for diagnostics then).
    const typing = () => { hooks.onDiagnostics = () => { hooks.onDiagnostics = null; doc.text += "typed\n"; doc.isDirty = true; }; };
    typing();
    const edited = await tools.editFile({ path: "b.txt", old_text: "two", new_text: "TWO" }, chat);
    assert.equal(doc.text, "one\nTWO\ntyped\n");
    await assert.rejects(tools.undo(edited.change), /has changed since that step/);
    await doc.save();
    typing();
    const written = await tools.writeFile({ path: "b.txt", content: "all new\n" }, chat);
    assert.equal(doc.text, "all new\ntyped\n");
    await assert.rejects(tools.undo(written.change), /has changed since that step/);
  } finally { done(); }
});

test("old_text that is only a line number (a blank line copied from read_file) is refused at once, not looked for", () => {
  const text = "one\n\ntwo\n";
  const started = Date.now();
  assert.throws(() => planEdit("a.js", text, { old_text: "12\t", new_text: "x" }, "\n"),
    (error) => error instanceof ToolError && error.message === RESULTS.emptyOldText);
  assert.throws(() => planEdit("a.js", text, { old_text: "12\t", new_text: "x", replace_all: true }, "\n"), ToolError);
  assert.ok(Date.now() - started < 1000);
  // The same characters really in the file (a tab-separated line) are still found.
  assert.equal(planEdit("a.tsv", "a\n12\tb\n", { old_text: "12\t", new_text: "13\t" }, "\n").found.start, 2);
});

test("git status: every merge conflict pair is a conflict, not added or deleted", () => {
  const pairs = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];
  const status = parseStatus([...pairs.map((xy) => `${xy} ${xy}.js`), "A  added.js", " D gone.js", ""].join(NUL));
  assert.deepEqual(status.map((e) => [e.path, e.label]), [...pairs.map((xy) => [`${xy}.js`, "conflicted"]),
    ["added.js", "added (staged)"], ["gone.js", "deleted"]]);
});

test("a workspace that is a drive root still brings a subfolder's AGENTS.md along", async (t) => {
  if (process.platform !== "win32") { t.skip("drive roots are Windows'"); return; }
  const { top, tools, done } = workspace("driveroot");
  try {
    const drive = path.parse(top).root; // C:\
    const sub = path.join(top, "sub");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "AGENTS.md"), "Sub folder rule: tabs only.");
    fs.writeFileSync(path.join(sub, "f.js"), "x\n");
    tools.roots = () => [drive];
    const notes = await tools.nestedAgents({ full: path.join(sub, "f.js"), inside: true }, { agentsSeen: [] });
    assert.match(notes, /Sub folder rule: tabs only\./);
  } finally { done(); }
});

/** VS Code's own ripgrep, when VS Code is installed where it usually is. */
function findRipgrep() {
  const homes = [path.join(process.env.LOCALAPPDATA || "", "Programs", "Microsoft VS Code"), path.join(process.env.ProgramFiles || "", "Microsoft VS Code")];
  for (const home of homes) {
    let entries = [];
    try { entries = fs.readdirSync(home); } catch { continue; }
    for (const name of ["", ...entries]) {
      const app = path.join(home, name, "resources", "app");
      // Exercise the same modern and legacy layouts as WorkspaceTools.ripgrep.
      for (const rg of [
        path.join(app, "node_modules.asar.unpacked", "@vscode", "ripgrep-universal", "bin", process.platform + "-" + process.arch, "rg.exe"),
        path.join(app, "node_modules.asar.unpacked", "@vscode", "ripgrep", "bin", "rg.exe"),
        path.join(app, "node_modules", "@vscode", "ripgrep", "bin", "rg.exe"),
      ]) if (fs.existsSync(rg)) return rg;
    }
  }
  return null;
}

test("ripgrep's lines keep their text as found: backslashes in it, and characters split between chunks", async (t) => {
  const rg = findRipgrep();
  if (!rg) { t.skip("no VS Code ripgrep here"); return; }
  const { top, tools, done } = workspace("rg");
  try {
    fs.mkdirSync(path.join(top, "sub"));
    fs.writeFileSync(path.join(top, "sub", "a.txt"), 'out = "C:\\Temp\\out.txt"\n');
    const lines = await tools.searchWithRipgrep(rg, top, "Temp", false, undefined, AbortSignal.timeout(15_000));
    assert.deepEqual(lines, ['sub/a.txt:1:out = "C:\\Temp\\out.txt"']);
    // Enough two-byte characters that ripgrep's output comes in many chunks, some ending mid-character.
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(top, `f${i}.txt`), Array.from({ length: 50 }, (_, k) => "é".repeat(100 + ((i + k) % 7)) + " mark").join("\n") + "\n");
    }
    const many = await tools.searchWithRipgrep(rg, top, "mark", false, undefined, AbortSignal.timeout(15_000));
    assert.equal(many.length, 40 * 50);
    assert.ok(many.every((line) => !line.includes("\uFFFD")), "no character garbled");
  } finally { done(); }
});

test("ripgrep that can't start: the first search gives the fallback's answer, not nothing", async () => {
  const { top, tools, done } = workspace("norg");
  try {
    fs.writeFileSync(path.join(top, "x.js"), "say hello\n");
    const lines = await tools.searchWithRipgrep(path.join(top, "no-such-rg.exe"), top, "hello", false, undefined, AbortSignal.timeout(15_000));
    assert.deepEqual([...lines], ["x.js:1:say hello"]);
    assert.equal(/** @type {any} */ (tools)._rg, null, "falls back from now on");
  } finally { done(); }
});

test("stripSignatureBlock removes Authenticode blocks completely across script formats", () => {
  const ps1 = "Write-Host 'hi'\r\n\r\n# SIG # Begin signature block\r\n# MIIF...\r\n# AAAA==\r\n# SIG # End signature block\r\n";
  assert.equal(stripSignatureBlock(ps1), "Write-Host 'hi'");
  const ps1xml = "<Types>\n</Types>\n<!-- SIG # Begin signature block -->\n<!-- MIIF... -->\n<!-- SIG # End signature block -->\n";
  assert.equal(stripSignatureBlock(ps1xml), "<Types>\n</Types>");
  assert.equal(stripSignatureBlock("plain\n\n"), "plain");
});

test("force-undo: signed PowerShell script, multi-turn rollback, deleted file, and removed target collision", async () => {
  const { top, tools, done } = workspace("force-undo");
  try {
    // 1. Newly written .ps1 immediately signed by the user
    const script = path.join(top, "deploy.ps1");
    const created = await tools.writeFile({ path: "deploy.ps1", content: "Write-Host 'v1'\n" }, chat);
    fs.writeFileSync(script, "Write-Host 'v1'\r\n\r\n# SIG # Begin signature block\r\n# MIIF\r\n# SIG # End signature block\r\n");
    assert.equal(tools.undoStatus(created.change), "signed");
    await assert.rejects(tools.undo(created.change), /has changed since that step/);
    await tools.undo(created.change, { force: true });
    assert.equal(fs.existsSync(script), false, "force-undo removes signed created file");

    // 2. Multi-turn edits + signing, then force-undoing back 3 turns to v0
    const app = path.join(top, "app.ps1");
    fs.writeFileSync(app, "Write-Host 'v0'\n");
    const t1 = await tools.editFile({ path: "app.ps1", old_text: "v0", new_text: "v1" }, chat);
    const t2 = await tools.editFile({ path: "app.ps1", old_text: "v1", new_text: "v2" }, chat);
    const t3 = await tools.editFile({ path: "app.ps1", old_text: "v2", new_text: "v3" }, chat);
    // Signing t3 only changes the signature relative to t3, but changes code relative to t1
    fs.writeFileSync(app, "Write-Host 'v3'\r\n\r\n# SIG # Begin signature block\r\n# MIIF\r\n# SIG # End signature block\r\n");
    // Drop open doc so undo reads disk freshly, as after an external signing command
    docs.length = 0;
    assert.equal(tools.undoStatus(t3.change), "signed");
    assert.equal(tools.undoStatus(t2.change), "changed");
    assert.equal(tools.undoStatus(t1.change), "changed");
    await tools.undo(t1.change, { force: true });
    assert.equal(fs.readFileSync(app, "utf8"), "Write-Host 'v0'\n");

    // 3. Force-undoing an edit after the file was deleted restores it from backup
    fs.rmSync(app, { force: true });
    docs.length = 0;
    assert.equal(tools.undoStatus(t2.change), "changed");
    await tools.undo(t2.change, { force: true });
    assert.equal(fs.readFileSync(app, "utf8"), "Write-Host 'v1'\n");

    // 4. Force-undoing a remove_item when another file now occupies that path replaces it
    const rm = await tools.removeItem({ path: "app.ps1" }, chat);
    fs.writeFileSync(app, "Write-Host 'replacement'\n");
    assert.equal(tools.undoStatus(rm.change), "exists");
    await assert.rejects(tools.undo(rm.change), /Something is already at/);
    await tools.undo(rm.change, { force: true });
    assert.equal(fs.readFileSync(app, "utf8"), "Write-Host 'v1'\n");
  } finally { done(); }
});

test("commitDiff reads staged changes first, falls back to unstaged + untracked, and omits signatures", async () => {
  const { top, tools } = workspace("commit-diff");
  const gitBin = process.platform === "win32" ? "git.exe" : "git";
  const git = (/** @type {string[]} */ args) => runGit(gitBin, top, args);
  try {
    await git(["init", "-q"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(top, "a.txt"), "one\n");
    await git(["add", "a.txt"]);
    await git(["commit", "-q", "-m", "initial"]);

    // Clean tree → empty diff
    const empty = await tools.commitDiff(top, AbortSignal.timeout(10_000));
    assert.equal(empty.diff, "");

    // Unstaged modification + new untracked file
    fs.writeFileSync(path.join(top, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(top, "fresh.txt"), "hello\n");
    const unstaged = await tools.commitDiff(top, AbortSignal.timeout(10_000));
    assert.equal(unstaged.staged, false);
    assert.match(unstaged.diff, /\+two/);
    assert.match(unstaged.diff, /fresh\.txt/);

    // Once staged, commitDiff focuses on staged changes only
    await git(["add", "a.txt"]);
    const staged = await tools.commitDiff(top, AbortSignal.timeout(10_000));
    assert.equal(staged.staged, true);
    assert.match(staged.diff, /\+two/);
    assert.doesNotMatch(staged.diff, /fresh\.txt/);
  } finally { await fs.promises.rm(top, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("validGitRef rejects flags and range syntax; formatBlame caches commit metadata; validScratchRoot rejects shares and roots", () => {
  assert.equal(validGitRef("main"), true);
  assert.equal(validGitRef("origin/feature-1"), true);
  assert.equal(validGitRef("HEAD~3"), true);
  assert.equal(validGitRef("v0.3.22"), true);
  assert.equal(validGitRef("--output=x"), false);
  assert.equal(validGitRef("main..HEAD"), false);
  assert.equal(validGitRef("main branch"), false);
  assert.equal(validGitRef(""), false);

  const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  const porcelain = [
    `${sha} 1 1 2`,
    "author Ada Lovelace",
    "author-time 1700000000",
    "filename app.js",
    "\tconst a = 1;",
    `${sha} 2 2`,
    "\tconst b = 2;",
    "0000000000000000000000000000000000000000 3 3 1",
    "author Not Committed Yet",
    "author-time 1700000100",
    "\tconst c = 3;",
  ].join("\n");
  const lines = formatBlame(porcelain).split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "1 | a1b2c3d4 | 2023-11-14 | Ada Lovelace | const a = 1;");
  assert.equal(lines[1], "2 | a1b2c3d4 | 2023-11-14 | Ada Lovelace | const b = 2;");
  assert.match(lines[2], /^3 \| uncommitted \| 2023-11-14 \| Not Committed Yet \| const c = 3;$/);

  assert.equal(validScratchRoot(""), "");
  assert.equal(validScratchRoot("relative/path"), "");
  assert.equal(validScratchRoot("\\\\server\\share\\scratch"), "");
  assert.equal(validScratchRoot(path.parse(os.tmpdir()).root), "");
  assert.ok(validScratchRoot(path.join(os.tmpdir(), "solder-scratch-ok")));
});

test("changes names the sole Git folder, asks when ambiguous and respects a working folder", async () => {
  const { top, tools, done } = workspace("git-roots");
  const main = path.join(top, "main"), other = path.join(top, "other");
  try {
    for (const root of [main, other]) fs.mkdirSync(root);
    tools.roots = () => [main, other];
    tools.gitPath = () => "git.exe";
    const init = (/** @type {string} */ root) => runGit(tools.gitPath(), root, ["init", "-q"]);
    await init(other);
    fs.writeFileSync(path.join(other, "only.txt"), "text");
    const changes = (args = {}) => tools.run("changes", args, { signal: AbortSignal.timeout(10000) });
    assert.ok(tools.hasGit());
    const sole = await changes();
    assert.equal(sole.observed?.path, other, sole.output);
    assert.ok(sole.output.includes(other) && sole.output.includes("only.txt"));
    tools.useFolder(main);
    assert.equal(tools.hasGit(), false);
    assert.ok((await changes()).failed);
    tools.useFolder("");
    await init(main);
    const both = await changes();
    assert.ok(both.failed && both.output.includes(main) && both.output.includes(other));
    assert.match((await changes({ path: other })).output, /only.txt/);
    tools.useFolder(other);
    assert.match((await changes()).output, /only.txt/);
  } finally { done(); }
});

test("changes supports base branch diff, commit log, and line-range blame (and rejects invalid refs)", async () => {
  const { top, tools } = workspace("git-ext");
  const gitBin = process.platform === "win32" ? "git.exe" : "git";
  const git = (/** @type {string[]} */ args) => runGit(gitBin, top, args);
  try {
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test Author"]);
    fs.writeFileSync(path.join(top, "app.js"), "line 1\nline 2\nline 3\n");
    await git(["add", "app.js"]);
    await git(["commit", "-q", "-m", "initial commit"]);

    await git(["checkout", "-q", "-b", "feat"]);
    fs.writeFileSync(path.join(top, "app.js"), "line 1\nline 2 changed\nline 3\n");
    await git(["add", "app.js"]);
    await git(["commit", "-q", "-m", "update line 2"]);
    fs.writeFileSync(path.join(top, "extra.js"), "export const x = 1;\n");
    await git(["add", "extra.js"]);
    await git(["commit", "-q", "-m", "add extra"]);

    // 1. base diff against main (PR review mode)
    const pr = await tools.changes({ base: "main" }, AbortSignal.timeout(10_000));
    assert.match(pr.output, /Changed against main \(2 files\)/);
    assert.match(pr.output, /Commits since main:/);
    assert.match(pr.output, /update line 2/);
    assert.match(pr.output, /\+line 2 changed/);

    // 2. base diff scoped to one file
    const prOne = await tools.changes({ base: "main", path: "app.js" }, AbortSignal.timeout(10_000));
    assert.match(prOne.output, /\+line 2 changed/);
    assert.doesNotMatch(prOne.output, /export const x/);

    // 3. log (last 2 commits, and scoped to base..HEAD)
    const log = await tools.changes({ log: 2 }, AbortSignal.timeout(10_000));
    assert.match(log.output, /add extra/);
    assert.match(log.output, /update line 2/);
    const logSince = await tools.changes({ log: 10, base: "main", path: "app.js" }, AbortSignal.timeout(10_000));
    assert.match(logSince.output, /update line 2/);
    assert.doesNotMatch(logSince.output, /initial commit/);

    // 4. blame with line range
    const blame = await tools.changes({ blame: true, path: "app.js", start_line: 1, end_line: 3 }, AbortSignal.timeout(10_000));
    assert.match(blame.output, /^1 \| [0-9a-f]{8} \| \d{4}-\d{2}-\d{2} \| Test Author \| line 1$/m);
    assert.match(blame.output, /^2 \| [0-9a-f]{8} \| \d{4}-\d{2}-\d{2} \| Test Author \| line 2 changed$/m);

    assert.equal(blame.observed.clipped, false);
    const tooMany = await tools.changes({ log: 51 }, AbortSignal.timeout(10_000));
    assert.equal(tooMany.observed.clipped, true);
    fs.writeFileSync(path.join(top, "app.js"), "change".repeat(6000));
    const summary = await tools.changes({}, AbortSignal.timeout(10_000));
    const diff = await tools.changes({ path: "app.js" }, AbortSignal.timeout(10_000));
    assert.ok(summary.observed.clipped && diff.observed.clipped);

    // 5. blame without path & invalid/flag base refs fail cleanly
    await assert.rejects(tools.changes({ blame: true }, AbortSignal.timeout(10_000)), /blame needs a file path/);
    await assert.rejects(tools.changes({ base: "--no-index" }, AbortSignal.timeout(10_000)), /isn't a valid git/);
    await assert.rejects(tools.changes({ base: "no-such-branch-xyz" }, AbortSignal.timeout(10_000)), /isn't a valid git/);
  } finally { await fs.promises.rm(top, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("per-chat scratch folder: lazy creation, no approval inside scratch, guards stay active, and chat deletion cleans only that chat", async () => {
  const { top, done } = workspace("scratch");
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "solder-scratch-store-"));
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: store }, subscriptions: [] }));
  tools.roots = () => [top];
  /** @type {any} */ (tools)._pruned = Date.now();
  try {
    const scratch1 = tools.scratchPath("chat-1");
    const scratch2 = tools.scratchPath("chat-2");
    assert.equal(fs.existsSync(scratch1), false, "lazily created only on first write");
    tools.scratchDir = scratch1;

    const draft = path.join(scratch1, "query.sql");
    const other = path.join(scratch2, "other.sql");
    assert.equal(tools.needsApproval("write_file", { path: draft, content: "SELECT 1;" }), null, "write inside own scratch needs no approval");
    assert.equal(tools.needsApproval("read_file", { path: draft }), null, "read inside own scratch needs no approval");
    assert.match(String(tools.needsApproval("write_file", { path: other, content: "x" })), /outside the workspace/, "another chat's scratch still asks");
    assert.match(String(tools.needsApproval("write_file", { path: path.join(scratch1, "AGENTS.md"), content: "x" })), /rules/, "instruction files inside scratch still ask");
    assert.match(String(tools.needsApproval("write_file", { path: path.join(scratch1, ".vscode", "tasks.json"), content: "{}" })), /make programs run/, "program-running files inside scratch still ask");

    // Lazily writes inside scratch without touching workspace git
    const written = await tools.writeFile({ path: draft, content: "SELECT 1;\n" }, { id: "chat-1" });
    assert.equal(written.change.created, true);
    assert.equal(fs.readFileSync(draft, "utf8"), "SELECT 1;\n");

    // Creating a file in chat-2 scratch and deleting chat-1 must leave chat-2 intact
    fs.mkdirSync(scratch2, { recursive: true });
    fs.writeFileSync(other, "SELECT 2;\n");
    tools.removeScratch("chat-1");
    assert.equal(fs.existsSync(scratch1), false, "chat-1 scratch removed on delete");
    assert.equal(fs.existsSync(other), true, "chat-2 scratch untouched");
    // Cannot remove the scratch root itself via remove_item
    tools.scratchDir = scratch2;
    await assert.rejects(tools.removeItem({ path: scratch2 }, { id: "chat-2" }), ToolError);
  } finally {
    fs.rmSync(store, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    done();
  }
});

test("solder:help virtual reference: resolves read-only without approval, searchable with context, and blocks mutations", async () => {
  const { tools, done } = workspace("solder-help");
  try {
    for (const alias of ["solder:help", "solder:docs", "solder:reference", "SOLDER:HELP"]) {
      const resolved = tools.resolve(alias);
      assert.equal(resolved.builtin, true, alias);
      assert.equal(resolved.shown, "solder:help", alias);
      assert.equal(path.basename(resolved.full), "REFERENCE.md");
      assert.equal(fs.existsSync(resolved.full), true);
    }

    // Zero approval required for read-only tools even from an unrelated workspace.
    assert.equal(tools.needsApproval("read_file", { path: "solder:help" }), null);
    assert.equal(tools.needsApproval("search", { path: "solder:help", query: "CSP" }), null);
    assert.equal(tools.needsApproval("symbols", { path: "solder:help" }), null);

    // Readable with line ranges.
    const read = await tools.readFile({ path: "solder:help", start_line: 1, end_line: 30 }, { id: "c1" });
    assert.match(read.output, /# Solder Reference/);
    assert.match(read.output, /Live Preview/);
    assert.match(read.summary, /solder:help/);

    // Searchable with context lines (JS worker path) and clean virtual label.
    tools.ripgrep = () => "";
    const hit = await tools.search({ path: "solder:help", query: "connect-src", context_lines: 1 }, AbortSignal.timeout(10_000));
    assert.match(hit.output, /solder:help/);
    assert.match(hit.output, /connect-src 'none'/);

    // Mutations are refused cleanly as read-only.
    await assert.rejects(tools.writeFile({ path: "solder:help", content: "x" }, { id: "c1" }), /read-only reference/);
    await assert.rejects(tools.editFile({ path: "solder:help", old_text: "Solder", new_text: "X" }, { id: "c1" }), /read-only reference/);
    await assert.rejects(tools.moveItem({ from: "solder:help", to: "copy.md" }, { id: "c1" }), /read-only reference/);
    await assert.rejects(tools.removeItem({ path: "solder:help" }, { id: "c1" }), /read-only reference/);

    // build/vsix.js includes docs/REFERENCE.md in the shipped archive.
    const vsixScript = fs.readFileSync(path.resolve(__dirname, "..", "build", "vsix.js"), "utf8");
    assert.match(vsixScript, /"docs\/REFERENCE\.md"/);
  } finally {
    done();
  }
});

test("Undo protects typing during edit and write saves, during document open and during failed or successful restores", async () => {
  for (const kind of ["edit", "write"]) {
    const { top, tools, done } = workspace("during");
    const open = vscodeStub.workspace.openTextDocument;
    try {
      const file = path.join(top, "a.txt");
      fs.writeFileSync(file, "before");
      const doc = openDoc(file);
      const type = () => { doc.text += " USER"; doc.isDirty = true; };
      doc.save = async () => { fs.writeFileSync(file, doc.text); type(); return true; };
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      const { change } = kind === "edit"
        ? await tools.editFile({ path: file, old_text: "before", new_text: "after" }, chat)
        : await tools.writeFile({ path: file, content: "after" }, chat);
      assert.equal(tools.undoStatus(change), "changed");
      const confirmed = tools.undoStamp(change);
      type();
      await assert.rejects(tools.undo(change, { force: true, confirmed }), /changed while waiting/);
      doc.text = "after"; doc.isDirty = false;
      vscodeStub.workspace.openTextDocument = async () => { type(); return doc; };
      await assert.rejects(tools.undo(change), /changed while waiting/);
      assert.equal(doc.text, "after USER");
      vscodeStub.workspace.openTextDocument = open;
      const save = doc.save;
      doc.save = async () => { type(); return false; };
      await assert.rejects(tools.undo(change, { force: true }));
      assert.equal(doc.text, "before USER");
      doc.save = save;
      await tools.undo(change, { force: true });
      assert.equal(doc.text, "before USER");
      assert.equal(fs.readFileSync(file, "utf8"), "before");
    } finally { vscodeStub.workspace.openTextDocument = open; done(); }
  }
});

test("exclusive create, provider rejection, diagnostics failure and shared fork backups", async () => {
  const { top, tools, done } = workspace("recovery");
  const api = vscodeStub.workspace.fs;
  const mkdir = api.createDirectory, apply = vscodeStub.workspace.applyEdit;
  try {
    const file = path.join(top, "a.txt");
    const args = { path: file, content: "replacement" };
    api.createDirectory = async () => { fs.writeFileSync(file, "competitor"); };
    await assert.rejects(tools.writeFile(args, chat));
    assert.equal(fs.readFileSync(file, "utf8"), "competitor");
    api.createDirectory = mkdir;
    // Closed writes also go through a versioned editor operation now.
    vscodeStub.workspace.applyEdit = async () => { fs.writeFileSync(file, "rep"); docs.length = 0; throw new Error("partial"); };
    const records = [];
    const ctx = { chat, onChange: async (c) => { records.push(c); } };
    const first = await tools.run("write_file", args, ctx);
    assert.equal(first.failed, true);
    assert.equal(tools.undoStatus(first.change), "changed");
    assert.equal(fs.readFileSync(records[0].backup, "utf8"), "competitor");
    vscodeStub.workspace.applyEdit = apply;
    tools.problemsAfter = async () => { throw new Error("diagnostics"); };
    const second = await tools.run("write_file", args, ctx);
    assert.equal(second.failed, true);
    assert.equal(second.change, records[1]);
    const { ChatStore } = require("../src/store.js");
    const { Engine } = require("../src/engine.js");
    const store = new ChatStore(path.join(top, ".store"));
    const fork = Engine.fork({ ...Engine.newChat(), messages: [{ role: "tool", meta: { changes: records } }] });
    await store.save(fork);
    tools.removeBackups(chat.id);
    const retained = store.read(fork.id).messages[0].meta.changes;
    assert.equal(fs.readFileSync(retained[0].backup, "utf8"), "competitor");
    await tools.undo(retained[1]);
    assert.equal(fs.readFileSync(file, "utf8"), "rep");
  } finally { api.createDirectory = mkdir; vscodeStub.workspace.applyEdit = apply; done(); }
});

test("a panel read resolves once at admission, sees later disk and rule changes, and refuses a redirected folder", async t => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("read");
  try {
    const root = path.join(top, "project"), dir = path.join(root, "src", "lib"), file = path.join(dir, "a.ps1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, "one");
    tools.roots = () => [root];
    const scoped = tools.forChat({ folder: "src" });
    const panel = Object.assign(Object.create(SolderPanel.prototype), { tools, pathLock: new PathLock() });
    const host = panel.host({ tools: scoped });
    const args = { path: "lib/a.ps1" }, ctx = { chat: { messages: [] }, signal: new AbortController().signal };
    const native = fs.realpathSync.native;
    let resolutions = 0;
    t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => {
      if (p === file) resolutions++;
      return native(p);
    });
    assert.equal(host.needsApproval("read_file", args), null);
    assert.match((await host.runTool("read_file", args, ctx)).output, /one/);
    assert.ok(resolutions <= 2, "one decision and one fresh admission");
    fs.writeFileSync(file, "two");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "new rule");
    const next = await host.runTool("read_file", args, ctx);
    assert.match(next.output, /two/);
    assert.match(next.keep, /new rule/);
    fs.mkdirSync(path.join(top, "outside"));
    fs.writeFileSync(path.join(top, "outside", "a.ps1"), "private");
    docs.length = 0;
    const open = vscodeStub.workspace.openTextDocument;
    t.mock.method(vscodeStub.workspace, "openTextDocument", async (/** @type {any} */ uri) => {
      const document = await open(uri);
      fs.renameSync(dir, path.join(root, "old"));
      fs.symlinkSync(path.join(top, "outside"), dir, "junction");
      return document;
    });
    const redirected = await host.runTool("read_file", args, ctx);
    assert.ok(redirected.failed && redirected.output.includes(TEXTS.targetChanged));
    assert.doesNotMatch(redirected.output, /private/);
    assert.equal((await host.runTool("read_file", args, ctx)).output, TEXTS.targetChanged);
    fs.renameSync(path.join(root, "src"), path.join(root, "moved"));
    fs.mkdirSync(path.join(root, "src"));
    assert.equal((await host.runTool("find_files", { glob: "." }, ctx)).output, TEXTS.targetChanged);
  } finally { done(); }
});

for (const listing of [false, true]) test(`${listing ? "Listing" : "Warm read"} refuses a replacement workspace at the same path while waiting`, async t => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("replacement");
  try {
    const root = path.join(top, "workspace"), file = path.join(root, "a.ps1");
    const replace = () => {
      fs.renameSync(root, path.join(top, "old"));
      fs.mkdirSync(root);
      fs.writeFileSync(file, "replacement");
      fs.writeFileSync(path.join(root, "replacement.ps1"), "");
    };
    tools.roots = () => [root];
    const panel = Object.assign(Object.create(SolderPanel.prototype), { tools, pathLock: new PathLock() });
    const read = fs.promises.readFile;
    fs.mkdirSync(root);
    fs.writeFileSync(file, "original");
    const host = panel.host({ tools: tools.forChat({}) });
    const ctx = { chat: { messages: [] }, signal: new AbortController().signal };
    assert.match((await host.runTool("read_file", { path: "a.ps1" }, ctx)).output, /original/);
    if (listing) t.mock.method(vscodeStub.workspace, "findFiles", async () => {
      replace();
      return [vscodeStub.Uri.file(path.join(root, "replacement.ps1"))];
    });
    else t.mock.method(fs.promises, "readFile", async (/** @type {any} */ name, /** @type {any} */ opts) => {
      if (name === file) replace();
      return read(name, opts);
    });
    const result = listing ? await host.runTool("find_files", { glob: "*.ps1" }, ctx) : await host.runTool("read_file", { path: "a.ps1" }, ctx);
    assert.ok(result.failed && result.output.includes(TEXTS.targetChanged), result.output);
    assert.doesNotMatch(result.output, /replacement/);
  } finally { done(); }
});

test("parallel panel reads give the first result its folder rules even when the second file opens first", { timeout: 4000 }, async t => {
  const { Engine } = require("../src/engine.js");
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("reads");
  try {
    const folder = path.join(top, "src");
    fs.mkdirSync(folder);
    for (const name of ["a.ps1", "b.ps1", "AGENTS.md"]) fs.writeFileSync(path.join(folder, name), name);
    const second = Promise.withResolvers();
    const open = vscodeStub.workspace.openTextDocument;
    t.mock.method(vscodeStub.workspace, "openTextDocument", async (/** @type {any} */ uri) => {
      if (uri.fsPath.endsWith("a.ps1")) await second.promise;
      const doc = await open(uri);
      second.resolve();
      return doc;
    });
    const panel = Object.assign(Object.create(SolderPanel.prototype), { pathLock: new PathLock() });
    const host = panel.host({ tools: tools.forChat({ folder: "src" }) });
    const chat = Engine.newChat();
    const calls = ["a", "b"].map(id => ({ id, name: "read_file", arguments: JSON.stringify({ path: id + ".ps1" }) }));
    const engine = new Engine({ host: { ...host, systemPrompt: async () => "", save: async () => {}, workerRoster: () => "" },
      client: { reply: async () => ({ content: "", calls: calls.splice(0) }) },
      settings: () => ({ model: "model-a", compactAt: 100000, maxRounds: 0 }), onEvent() {} });
    await engine.ask(chat, "Read both");
    const [a, b] = chat.messages.filter(m => m.role === "tool");
    assert.match(a.content, /a\.ps1[\s\S]*AGENTS\.md/);
    assert.equal(b.content, "1\tb.ps1");
  } finally { done(); }
});

test("read ranges and capped searches report observed limits with no source text", async () => {
  const { top, tools, done } = workspace("coverage");
  try {
    fs.writeFileSync(path.join(top, "a.txt"), "x\n".repeat(2200) + "end");
    const read = await tools.readFile({ path: "a.txt" }, chat);
    assert.deepEqual(read.observed, { path: "a.txt", start: 1, end: 2000, total: 2201, partial: true, clipped: false, extracted: false });
    fs.writeFileSync(path.join(top, "b.txt"), "y".repeat(50000));
    assert.equal((await tools.readFile({ path: "b.txt" }, chat)).observed.clipped, true);
    tools.ripgrep = () => "";
    tools.searchInJs = async () => Object.assign(["a.txt:1:x"], { capped: true, incomplete: true });
    const hits = await tools.search({ path: "a.txt", query: "x" });
    assert.equal(hits.observed.clipped, true);
    assert.equal(hits.observed.incomplete, true);
  } finally { done(); }
});

test("panel and real child loops drain a queued write on Stop and reload the committed sibling for Undo", { timeout: 6000 }, async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { Engine } = require("../src/engine.js");
  const { ChatStore } = require("../src/store.js");
  const { PathLock } = require("../src/runs.js");
  const { SubagentPool } = require("../src/subagents.js");
  const { top, tools, done } = workspace("drain");
  const old = vscodeStub.workspace.getConfiguration;
  const a = path.join(top, "a.txt"), b = path.join(top, "b.txt");
  const blocked = Promise.withResolvers(), committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pathLock = new PathLock();
  const held = pathLock.withPaths([b], () => release.promise);
  try {
    fs.writeFileSync(a, "A");
    fs.writeFileSync(b, "B");
    vscodeStub.workspace.getConfiguration = () => ({ get: (key, fallback) => key === "readOnly" ? false : fallback });
    tools.problemsAfter = async () => ({ text: "", summary: "" });
    const chat = Engine.newChat();
    chat.titleSource = "user";
    const run = { chat, id: chat.id, tools, counted: true };
    const dir = path.join(top, ".store");
    const panel = Object.assign(Object.create(SolderPanel.prototype), {
      chat, tools, pathLock, subagents: new SubagentPool(), runs: new Map([[chat.id, run]]), childRuns: new Map(),
      settings: () => ({ model: "model-a", compactAt: 100000, maxRounds: 6 }), models: [],
      toolsFor: () => tools.forChat(), store: new ChatStore(dir), post() {}, updateStatusBar() {},
      preview: { onFileChanged: async () => false }, previewRootsFor: () => [], log: { event() {} },
      promptContext: () => ({ workspace: top }),
      client: () => ({ async reply(req) {
        if (req.messages.at(-1).role === "tool") {
          committed.resolve();
          await new Promise((resolve, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }));
        }
        const file = req.messages.at(-1).content.includes("task-a") ? a : b;
        return { content: "", calls: [{ id: "write", name: "write_file", arguments: JSON.stringify({ path: file, content: "new" }) }] };
      } }),
    });
    const acquire = pathLock.withPaths.bind(pathLock);
    pathLock.withPaths = (paths, fn, signal) => {
      const work = acquire(paths, fn, signal);
      if (paths.includes(b)) blocked.resolve();
      return work;
    };
    const engine = new Engine({ host: panel.host(run), settings: panel.settings, onEvent() {},
      client: { reply: async () => ({ content: "", calls: ["a", "b"].map((id) => ({ id, name: "delegate",
        arguments: JSON.stringify({ role: id, task: "task-" + id, mode: " EDIT ", paths: [id + ".txt"] }) })) }) } });
    const asking = engine.ask(chat, "Change both");
    await Promise.all([committed.promise, blocked.promise]);
    const reload = () => {
      const fresh = new ChatStore(dir);
      fresh.batchAlive = () => false; // simulate the original extension host having exited
      return fresh.read(chat.id).messages.filter((m) => m.role === "tool");
    };
    assert.equal(reload()[0].meta.changes.length, 1);
    engine.stop();
    await asking;
    assert.equal(panel.childRuns.size, 0);
    assert.equal(panel.subagents.tool.active, 0);
    fs.writeFileSync(b, "USER");
    release.resolve();
    await held;
    assert.equal(fs.readFileSync(b, "utf8"), "USER");
    const results = reload();
    assert.equal(results.length, 2);
    assert.equal(results[1].meta.changes, undefined);
    assert.equal(results[0].meta.changes.length, 1);
    const record = results[0].meta.changes[0];
    assert.equal(path.basename(path.dirname(record.backup)), chat.id);
    await tools.undo(record);
    assert.equal(fs.readFileSync(a, "utf8"), "A");
  } finally {
    release.resolve();
    await held;
    vscodeStub.workspace.getConfiguration = old;
    done();
  }
});

test("delegated directory scope allows unrelated dirty descendants but refuses the dirty file, a junction escape and the workspace root", async () => {
  const { resolveSubagentScope, createSubagentTools } = require("../src/subagents.js");
  const { top, tools, done } = workspace("scope");
  try {
    fs.mkdirSync(path.join(top, "owned"));
    fs.mkdirSync(path.join(top, "other"));
    fs.symlinkSync(path.join(top, "other"), path.join(top, "owned", "link"), process.platform === "win32" ? "junction" : "dir");
    const dirty = path.join(top, "owned", "dirty.txt");
    fs.writeFileSync(dirty, "original");
    openDoc(dirty).isDirty = true;
    assert.equal(resolveSubagentScope(["."], tools).ok, false);
    const scope = resolveSubagentScope(["owned"], tools);
    assert.equal(scope.ok, true);
    const child = createSubagentTools(tools, { mode: "edit", normalizedScope: scope.normalized, logicalScope: scope.logical });
    const run = (file) => child.run("write_file", { path: file, content: "new" }, { chat });
    assert.equal((await run(dirty)).failed, true);
    assert.equal((await run("owned/link/out.txt")).failed, true);
    assert.equal(fs.existsSync(path.join(top, "other", "out.txt")), false);
  } finally { done(); }
});

test("a conflict copy retains direct and delegated backups when the original chat is deleted", async () => {
  const { ChatStore } = require("../src/store.js");
  const { Engine } = require("../src/engine.js");
  const { top, tools, done } = workspace("copies");
  try {
    const dir = path.join(top, ".store");
    const a = new ChatStore(dir), b = new ChatStore(dir);
    const original = { ...Engine.newChat(), id: "c1", messages: [{ role: "user", content: "Edit" }] };
    await a.save(original);
    const second = b.load(original.id);
    tools.problemsAfter = async () => ({ text: "", summary: "" });
    for (const name of ["direct", "delegate"]) {
      const file = path.join(top, name);
      fs.writeFileSync(file, "old");
      const { change } = await tools.writeFile({ path: name, content: "new" }, second);
      second.messages.push({ role: "tool", content: "saved", meta: name === "direct" ? { change } : { changes: [change] } });
    }
    await b.save(second);
    original.messages.push({ role: "assistant", content: "Other window" });
    await a.save(original);
    const id = a.copies.get(original.id);
    assert.ok(id);
    a.remove(original.id);
    tools.removeBackups(original.id);
    const records = new ChatStore(dir).read(id).messages.slice(1).map((m) => m.meta.change || m.meta.changes[0]);
    assert.equal(records.length, 2);
    for (const record of records) {
      await tools.undo(record);
      assert.equal(fs.readFileSync(record.path, "utf8"), "old");
    }
  } finally { done(); }
});

test("a second clean save during write and a force decision for a different file never silently erase typing", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("force");
  const old = vscodeStub.window;
  try {
    tools.problemsAfter = async () => ({ text: "", summary: "" });
    const a = path.join(top, "a"), b = path.join(top, "b");
    fs.writeFileSync(a, "before");
    fs.writeFileSync(b, "before");
    const first = await tools.writeFile({ path: a, content: "first" }, chat);
    const doc = openDoc(b);
    doc.save = async () => { doc.text += " typed"; fs.writeFileSync(b, doc.text); doc.isDirty = false; return true; };
    const second = await tools.writeFile({ path: b, content: "second" }, chat);
    assert.equal(tools.undoStatus(second.change), "changed");
    let marked = 0;
    const mock = { tools, pathLock: new PathLock(), isChatBusy: () => false, post() {}, store: { save: async () => {} } };
    vscodeStub.window = { showWarningMessage: async () => {
      fs.writeFileSync(a, "during dialog");
      return "Undo all anyway";
    } };
    await SolderPanel.prototype.undoEntries.call(mock, chat, [first, second].map((r) =>
      ({ change: r.change, summary: r.summary, markUndone() { marked++; } })), "this task");
    assert.equal(marked, 0);
    assert.equal(fs.readFileSync(a, "utf8"), "during dialog");
    assert.equal(fs.readFileSync(b, "utf8"), "second typed");
  } finally { vscodeStub.window = old; done(); }
});

test("a worker cannot rename a junction entry or edit through an alias of a newly dirty document", async () => {
  const { createSubagentTools, resolveSubagentScope } = require("../src/subagents.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("links");
  try {
    const real = path.join(top, "owned"), other = path.join(top, "else");
    fs.mkdirSync(path.join(real, "sub"), { recursive: true });
    fs.mkdirSync(other);
    fs.symlinkSync(path.join(real, "sub"), path.join(other, "x"), "junction");
    fs.symlinkSync(real, path.join(top, "alias"), "junction");
    const pathLock = new PathLock();
    const child = (folder) => {
      const scope = resolveSubagentScope([folder], tools);
      assert.ok(scope.ok);
      return createSubagentTools(tools, { mode: "edit", normalizedScope: scope.normalized, logicalScope: scope.logical, pathLock });
    };
    const move = await child("owned").run("move_item", { from: "else/x", to: "owned/new" }, { chat });
    assert.equal(move.failed, true);
    assert.ok(fs.lstatSync(path.join(other, "x")).isSymbolicLink());
    assert.equal(fs.existsSync(path.join(real, "new")), false);
    const file = path.join(real, "a.txt");
    fs.writeFileSync(file, "original");
    const gate = Promise.withResolvers();
    const held = pathLock.withPaths([file], () => gate.promise);
    const args = { path: "alias/a.txt", content: "wrong" };
    const work = child("alias").run("write_file", args, { chat });
    const doc = openDoc(file, "UNSAVED");
    doc.isDirty = true;
    gate.resolve();
    await held;
    assert.match(tools.needsApproval("write_file", args), /unsaved/);
    assert.equal((await work).failed, true);
    assert.equal((await child("owned").run("write_file", args, { chat })).failed, true);
    assert.equal(doc.text, "UNSAVED");
    assert.equal(fs.readFileSync(file, "utf8"), "original");
  } finally { done(); }
});

test("step and task Undo wait for the real path and refuse a retargeted alias even with identical contents", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  for (const mode of ["step", "task", "redirect"]) {
    const { top, tools, done } = workspace("target");
    const oldWindow = vscodeStub.window;
    try {
      vscodeStub.window = { showWarningMessage: async () => "Undo all" };
      const real = path.join(top, "dir"), alias = path.join(top, "alias"), other = path.join(top, "other");
      fs.mkdirSync(real);
      fs.mkdirSync(other);
      fs.symlinkSync(real, alias, "junction");
      const file = path.join(real, "a.txt");
      fs.writeFileSync(file, "original");
      fs.writeFileSync(path.join(other, "a.txt"), "edited");
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      const { change } = await tools.writeFile({ path: "alias/a.txt", content: "edited" }, chat);
      if (mode === "redirect") {
        fs.unlinkSync(alias);
        fs.symlinkSync(other, alias, "junction");
        assert.equal(tools.undoStatus(change), "changed");
        await assert.rejects(tools.undo(change, { force: true }), /points somewhere else/);
        assert.equal(fs.readFileSync(file, "utf8"), "edited");
        assert.equal(fs.readFileSync(path.join(other, "a.txt"), "utf8"), "edited");
        continue;
      }
      const pathLock = new PathLock();
      const release = Promise.withResolvers();
      // TEMP itself can be a short name or a junction. Hold the actual target of the write.
      const target = fs.realpathSync.native(file);
      assert.ok(tools.lockPaths("write_file", { path: file }).includes(target));
      const held = pathLock.withPaths([target], () => release.promise);
      const panel = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock, chat: { id: "c1", messages: [{ role: "user" }, { role: "tool", tool_call_id: "t", meta: { change } }] },
        isChatBusy: () => false, preview: { onFileChanged: async () => {} }, store: { save: async () => {} }, post() {},
      });
      const work = mode === "step" ? panel.undo("t") : panel.undoTask(0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fs.readFileSync(file, "utf8"), "edited");
      release.resolve();
      await Promise.all([held, work]);
      assert.equal(fs.readFileSync(file, "utf8"), "original");
    } finally { vscodeStub.window = oldWindow; done(); }
  }
});

test("clean edits and Undo survive touches, but stop for replacement, typing or a writer hidden by stale path reads", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("touch");
  const api = vscodeStub.workspace, apply = api.applyEdit, config = api.getConfiguration, read = fs.readFileSync;
  const stat = fs.statSync;
  try {
    api.getConfiguration = () => ({ get: (key, fallback) => key === "readOnly" ? false : fallback });
    const host = Object.assign(Object.create(SolderPanel.prototype), { tools, pathLock: new PathLock(),
      previewRootsFor: () => [], preview: { onFileChanged: async () => false } }).host();
    tools.problemsAfter = async () => ({ text: "", summary: "" });
    const queued = path.join(top, "queued.txt");
    fs.writeFileSync(queued, "old");
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    const stopped = await host.runTool("edit_file", { path: queued, old_text: "old", new_text: "new" },
      { chat, signal: controller.signal });
    assert.ok(stopped.failed && !stopped.change);
    assert.equal(fs.readFileSync(queued, "utf8"), "old");
    for (const kind of ["before", "during", "replace", "cached", "cachedWrite", "typing"]) {
      const file = path.join(top, kind + ".txt");
      fs.writeFileSync(file, "\uFEFFold\r\ntail\n");
      const original = read(file), doc = openDoc(file, "old\ntail\n");
      const touch = () => fs.utimesSync(file, new Date(), new Date(Date.now() - 10000));
      const name = kind === "during" || kind === "cachedWrite" ? "write_file" : "edit_file";
      const args = name === "edit_file" ? { path: file, old_text: "old", new_text: "new" } : { path: file, content: "new\ntail\n" };
      const stamp = host.approvalStamp(name, args);
      if (kind === "before") touch();
      api.applyEdit = async edit => {
        const ok = await apply(edit);
        if (kind === "typing") doc.text += "typed";
        if (kind === "replace") { fs.renameSync(file, file + ".prev"); fs.writeFileSync(file, original); }
        if (kind.startsWith("cached")) {
          const previous = stat(file, { bigint: true });
          if (kind === "cachedWrite") fs.renameSync(file, file + ".prev");
          fs.writeFileSync(file, Buffer.from("\uFEFFEXT\r\ntail\n"));
          // Even the path timestamps look unchanged. Only the opened handle sees the writer.
          fs.statSync = /** @type {any} */ ((p, opts) => p === file && opts?.bigint ? previous : stat(p, opts));
          fs.readFileSync = /** @type {any} */ ((p, ...rest) => p === file ? original : read(p, ...rest));
        }
        if (kind !== "before") touch();
        return ok;
      };
      const result = await host.runTool(name, args, { chat, stamp, reason: null });
      fs.readFileSync = read;
      fs.statSync = stat;
      assert.equal(doc.text, "new\ntail\n" + (kind === "typing" ? "typed" : ""), result.output);
      assert.equal(read(result.change.backup, "utf8"), "old\ntail\n");
      if (kind === "before" || kind === "during") {
        assert.ok(!result.failed && !doc.isDirty && !result.change.uncertain, result.output);
        assert.equal(read(file, "utf8"), doc.text);
        if (kind === "during") {
          // The same touch now occurs while restoring the original text.
          await tools.undo(result.change);
          assert.equal(read(file, "utf8"), "old\ntail\n");
          assert.equal(doc.isDirty, false);
        } else {
          api.applyEdit = async edit => { const ok = await apply(edit); fs.writeFileSync(file, "EXT"); return ok; };
          await assert.rejects(tools.undo(result.change), /before\.txt.*unsaved changes/);
          assert.equal(read(file, "utf8"), "EXT");
          assert.ok(doc.isDirty);
        }
      } else {
        assert.ok(result.failed && result.change.uncertain && doc.isDirty, result.output);
        assert.match(result.output, /unsaved changes/);
        assert.equal(read(file, "utf8"), kind.startsWith("cached") ? "\uFEFFEXT\r\ntail\n" : original.toString());
        assert.equal(tools.undoStatus(result.change), "changed");
      }
    }
  } finally { fs.statSync = stat; fs.readFileSync = read; api.applyEdit = apply; api.getConfiguration = config; done(); }
});

test("a provider with zero file IDs can save a stable edit but cannot establish a harmless touch", async () => {
  const { top, tools, done } = workspace("zero-id");
  const stat = fs.statSync, fstat = fs.fstatSync, api = vscodeStub.workspace, apply = api.applyEdit;
  const file = path.join(top, "a.txt");
  const zero = (/** @type {any} */ st) => { st.ino = typeof st.ino === "bigint" ? 0n : 0; return st; };
  try {
    fs.writeFileSync(file, "old");
    const doc = openDoc(file);
    fs.statSync = /** @type {any} */ ((p, opts) => p === file ? zero(stat(p, opts)) : stat(p, opts));
    fs.fstatSync = /** @type {any} */ ((fd, opts) => zero(fstat(fd, opts)));
    tools.problemsAfter = async () => ({ text: "", summary: "" });
    const edit = await tools.run("edit_file", { path: file, old_text: "old", new_text: "new" }, { chat });
    assert.ok(!edit.failed && !doc.isDirty, edit.output);
    api.applyEdit = async edit => {
      const ok = await apply(edit);
      fs.utimesSync(file, new Date(), new Date(Date.now() - 10000));
      return ok;
    };
    const write = await tools.run("write_file", { path: file, content: "later" }, { chat });
    assert.ok(write.failed && write.change.uncertain && doc.isDirty, write.output);
    assert.equal(fs.readFileSync(file, "utf8"), "new");
  } finally { fs.statSync = stat; fs.fstatSync = fstat; api.applyEdit = apply; done(); }
});

test("a failed or stale clean-editor read cannot overwrite a same-size external revision", async () => {
  const { top, tools, done } = workspace("freshness");
  const read = fs.readFileSync;
  try {
    for (const name of ["edit_file", "write_file"]) for (const fault of ["EIO", "once", "cached"]) {
      const full = path.join(top, name + fault + ".txt");
      fs.writeFileSync(full, "EXT");
      const doc = openDoc(full, "old");
      // The cache can affect every path read, including the two commit stamps.
      const stale = /** @type {any} */ ((p, ...rest) => p === full ? Buffer.from("old") : read(p, ...rest));
      if (fault === "cached") fs.readFileSync = stale;
      hooks.stat = () => {
        if (fault !== "cached") fs.readFileSync = /** @type {any} */ ((p, ...rest) => {
          if (p !== full) return read(p, ...rest);
          fs.readFileSync = read;
          if (fault === "EIO") throw Object.assign(new Error("unavailable"), { code: "EIO" });
          return Buffer.from("old");
        });
        return { type: 1, size: 3 };
      };
      const result = await tools.run(name, { path: full, content: "new", old_text: "old", new_text: "new" }, { chat });
      fs.readFileSync = read;
      assert.ok(result.failed && !result.change && !doc.isDirty, result.output);
      assert.equal(doc.text, "old");
      assert.equal(read(full, "utf8"), "EXT");
    }
  } finally { fs.readFileSync = read; done(); }
});

test("Stop while checking a missing file or a stale editor causes no side effects, and a competing save wins", async () => {
  const { top, tools, done } = workspace("dispatch");
  const apply = vscodeStub.workspace.applyEdit;
  try {
    const stop = new AbortController();
    hooks.stat = () => { stop.abort(); throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
    const run = (file, signal) => tools.run("write_file", { path: file, content: "new" }, { chat, signal });
    const folder = path.join(top, "new");
    assert.ok((await run(path.join(folder, "sub", "f"), stop.signal)).failed);
    assert.equal(fs.existsSync(folder), false);
    hooks.stat = null;
    const file = path.join(top, "a");
    fs.writeFileSync(file, "disk");
    openDoc(file, "stale");
    const waiting = new AbortController();
    let attempts = 0;
    vscodeStub.workspace.applyEdit = async () => { attempts++; return true; };
    const work = run(file, waiting.signal);
    await new Promise((resolve) => setImmediate(resolve));
    waiting.abort();
    assert.ok((await work).failed);
    assert.ok((await run(file)).failed);
    assert.equal(attempts, 0);
    assert.equal(fs.readFileSync(file, "utf8"), "disk");
    docs.length = 0;
    vscodeStub.workspace.applyEdit = async (edit) => { fs.writeFileSync(file, "USER SAVED"); return apply(edit); };
    const competed = await run(file);
    assert.ok(competed.failed);
    assert.ok(competed.change.uncertain);
    assert.equal(fs.readFileSync(file, "utf8"), "USER SAVED");
  } finally { vscodeStub.workspace.applyEdit = apply; done(); }
});

test("partial trash or permanent deletion records the backup once and never replaces a survivor", async () => {
  const { ChatStore } = require("../src/store.js");
  for (const trash of [true, false]) {
    const { top, tools, done } = workspace("partial");
    const remove = vscodeStub.workspace.fs.delete;
    try {
      const folder = path.join(top, "d");
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "a"), "old");
      fs.writeFileSync(path.join(folder, "b"), "kept");
      const dir = path.join(top, ".store");
      const store = new ChatStore(dir);
      let attempts = 0;
      vscodeStub.workspace.fs.delete = async (_uri, opts) => {
        attempts++;
        if (trash === opts.useTrash) {
          fs.unlinkSync(path.join(folder, "a"));
          fs.writeFileSync(path.join(folder, "b"), "USER");
        }
        throw new Error("locked");
      };
      const messages = [];
      const result = await tools.run("remove_item", { path: folder }, { chat, onChange: async (change) => {
        messages.push({ role: "tool", meta: { change } });
        await store.save({ ...chat, messages });
      } });
      assert.equal(attempts, trash ? 1 : 2);
      assert.ok(result.failed && result.change.uncertain);
      assert.equal(messages.length, 1);
      const change = new ChatStore(dir).load(chat.id).messages[0].meta.change;
      assert.equal(fs.readFileSync(path.join(change.backup, "a"), "utf8"), "old");
      await assert.rejects(tools.undo(change, { force: true }), /Recover missing items/);
      assert.equal(fs.readFileSync(path.join(folder, "b"), "utf8"), "USER");
    } finally { vscodeStub.workspace.fs.delete = remove; done(); }
  }
});

test("another store deleting the chat cannot remove the backup of an outstanding worker", async () => {
  const { ChatStore } = require("../src/store.js");
  const { top, tools, done } = workspace("other-window");
  try {
    const dir = path.join(top, ".store"), owner = new ChatStore(dir), other = new ChatStore(dir);
    const parent = { id: "parent", messages: [{ role: "user", content: "Change" }] };
    const file = path.join(top, "a.txt");
    fs.writeFileSync(file, "before");
    tools.problemsAfter = async () => ({ text: "", summary: "" });
    const worker = { id: "worker", backupChatId: parent.id };
    const { change } = await tools.writeFile({ path: file, content: "after" }, worker);
    parent.messages.push({ role: "assistant", meta: { pendingChanges: { 0: [change] } } });
    await owner.save(parent);
    assert.ok(other.load(parent.id));
    other.remove(parent.id);
    tools.removeBackups(parent.id);
    assert.ok(fs.existsSync(change.backup));
    parent.messages.push({ role: "tool", meta: { changes: [change] } });
    await owner.save(parent);
    await tools.undo(new ChatStore(dir).load(parent.id).messages.at(-1).meta.changes[0]);
    assert.equal(fs.readFileSync(file, "utf8"), "before");
  } finally { done(); }
});

test("Undo all rechecks a path just restored by a move or create and confirms earlier uncertain edits", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { createSubagentTools, resolveSubagentScope } = require("../src/subagents.js");
  for (const kind of ["edit-move", "move-create", "uncertain", "delegated", "intervening"]) {
    const { top, tools, done } = workspace("chain");
    const old = vscodeStub.window;
    try {
      const a = path.join(top, "a"), b = path.join(top, "b");
      fs.writeFileSync(a, "original");
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      const panel = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock: new PathLock(), isChatBusy: () => false, post() {}, store: { save: async () => {} },
        preview: { onFileChanged: async () => {} },
      });
      const records = [];
      if (kind === "move-create") {
        records.push((await tools.moveItem({ from: a, to: b }, chat)).change);
        records.push((await tools.writeFile({ path: a, content: "new file" }, chat)).change);
      } else {
        const doc = openDoc(a);
        const save = doc.save;
        if (kind !== "edit-move") doc.save = async () => { doc.text += " formatted"; return save.call(doc); };
        const args = { path: a, old_text: "original", new_text: "edited" };
        const ctx = { chat, onChange: async c => { records.push(c); } };
        let result;
        if (kind === "delegated") {
          const scope = resolveSubagentScope([a], tools);
          assert.ok(scope.ok);
          const child = createSubagentTools(tools, { mode: "edit", normalizedScope: scope.normalized, logicalScope: scope.logical, onChange: ctx.onChange });
          result = await child.run("edit_file", args, { chat });
        } else result = await tools.run("edit_file", args, ctx);
        assert.ok(result.change, result.output);
        assert.equal(result.change, records[0]);
        if (kind === "delegated") assert.equal(records[0].summary, result.summary);
        doc.save = save;
        if (kind === "edit-move") {
          docs.length = 0;
          records.push((await tools.moveItem({ from: a, to: b }, chat)).change);
        } else {
          assert.equal(records[0].uncertain, true);
          records.push((await tools.writeFile({ path: a, content: "second" }, chat)).change);
        }
      }
      let count = 0, offered = false;
      vscodeStub.window = { showWarningMessage: async (_message, _options, button) => {
        if (button === "Undo all anyway") offered = true;
        return button;
      } };
      const entries = records.reverse().map(change => ({ change, summary: "test", markUndone: () => {
        count++;
        if (kind === "intervening" && count === 1) fs.writeFileSync(a, "user");
      } }));
      await panel.undoEntries({ ...chat }, entries, "test");
      assert.equal(offered, true, kind);
      assert.equal(count, kind === "intervening" ? 1 : 2);
      assert.equal(fs.readFileSync(a, "utf8"), kind === "intervening" ? "user" : "original");
      assert.equal(fs.existsSync(b), false);
    } finally { vscodeStub.window = old; done(); }
  }
});

test("missing remove is accurate, unapproved delete is refused and exclusive-create errors hide the full path", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("missing");
  const write = fs.writeFileSync, old = vscodeStub.workspace.getConfiguration;
  try {
    vscodeStub.workspace.getConfiguration = () => ({ get: (key, fallback) => key === "readOnly" ? false : fallback });
    const panel = Object.assign(Object.create(SolderPanel.prototype), { tools, pathLock: new PathLock() });
    const run = () => panel.host().runTool("remove_item", { path: "a.txt" }, { chat });
    const missing = await run();
    assert.ok(missing.failed && missing.output.includes(RESULTS.missing("a.txt")), missing.output);
    fs.writeFileSync(path.join(top, "a.txt"), "user");
    assert.ok((await run()).failed);
    assert.equal(fs.readFileSync(path.join(top, "a.txt"), "utf8"), "user");
    fs.writeFileSync = () => { throw Object.assign(new Error("Failed in " + top), { code: "EACCES" }); };
    const result = await tools.run("write_file", { path: "new.txt", content: "new" }, { chat });
    assert.ok(result.failed && !result.output.includes(top));
    assert.ok(result.output.includes(RESULTS.notWritable("new.txt")));
  } finally { fs.writeFileSync = write; vscodeStub.workspace.getConfiguration = old; done(); }
});

test("observed limits cover text matches, reference previews, unfinished docs, extracted text and diagnostics", async () => {
  const { tools, top, done } = workspace("evidence");
  const original = vscodeStub.languages.getDiagnostics;
  try {
    const many = Array.from({ length: 201 }, (_, i) => "a:" + i + ": hit");
    assert.ok((await tools.textMatches("hit", undefined, many)).observed.clipped);
    tools.wordMatches = async () => [];
    tools.mayRead = () => false;
    const full = path.join(top, "a.txt"), uri = vscodeStub.Uri.file(full);
    const places = many.map((_, line) => ({ uri, range: { start: { line } } }));
    const refs = await tools.references("hit", places);
    assert.ok(refs.observed.clipped && refs.observed.incomplete);
    tools.docsFolders = () => [{ path: top }];
    tools.semantic = () => "";
    tools.docsIndex = () => ({ setRoots() {}, walkedAt: () => 0,
      refresh: async () => ({ files: 2, unfinished: true, truncated: true }), search: async () => [] });
    const docs = await tools.searchDocs("test");
    assert.ok(docs.observed.incomplete && docs.observed.clipped);
    fs.writeFileSync(full, "example");
    for (const filesOnly of [false, true]) {
      const found = await tools.searchOffice(tools.resolve(full), "example", false, filesOnly);
      assert.ok(found.observed.extracted);
      assert.equal(found.observed.path, "a.txt");
    }
    vscodeStub.languages.getDiagnostics = () => [[uri, many.map(message => ({ severity: 0, message, range: { start: { line: 1, character: 1 } } }))]];
    assert.ok((await tools.problems({})).observed.clipped);
  } finally { vscodeStub.languages.getDiagnostics = original; done(); }
});

test("case variants of the same Windows file support write, edit and both Undos", { skip: process.platform !== "win32" }, async () => {
  const { top, tools, done } = workspace("win-case");
  try {
    const full = path.join(top, "App.txt");
    const request = path.join(top, "app.txt").replace(/^[a-z]:/i, (d) => d.toUpperCase());
    fs.writeFileSync(full, "before\n");
    const doc = openDoc(full.replace(/^[a-z]:/i, (d) => d.toLowerCase()));
    const write = await tools.run("write_file", { path: request, content: "written\n" }, { chat });
    assert.ok(write.change, write.output);
    assert.equal(doc.text, "written\n");
    const edit = await tools.run("edit_file", { path: request, old_text: "written", new_text: "edited" }, { chat });
    assert.ok(edit.change, edit.output);
    assert.equal(doc.text, "edited\n");
    await tools.undo(edit.change);
    assert.equal(doc.text, "written\n");
    await tools.undo(write.change);
    assert.equal(doc.text, "before\n");
    assert.equal(fs.readFileSync(full, "utf8"), doc.text);
    openDoc(request);
    await assert.rejects(tools.writeFile({ path: request, content: "ambiguous" }, chat), /target/);
  } finally { done(); }
});

test("a clean editor through a different junction URI is still ambiguous", async () => {
  const { top, tools, done } = workspace("uri");
  try {
    const real = path.join(top, "real"), alias = path.join(top, "alias");
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, "junction");
    const full = path.join(real, "app.txt");
    fs.writeFileSync(full, "before\n");
    openDoc(full);
    await assert.rejects(tools.writeFile({ path: "alias/app.txt", content: "after" }, chat), /target/);
    assert.equal(fs.readFileSync(full, "utf8"), "before\n");
  } finally { done(); }
});

test("direct moves and copies refuse a junction entry before touching the destination", async () => {
  const { top, tools, done } = workspace("entry");
  try {
    const real = path.join(top, "real"), alias = path.join(top, "alias");
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, "junction");
    for (const copy of [false, true]) {
      const result = await tools.run("move_item", { from: "alias", to: "nested/y", copy }, { chat });
      assert.ok(result.failed && result.output.includes(RESULTS.moveLink), result.output);
      assert.ok(fs.lstatSync(alias).isSymbolicLink());
      assert.equal(fs.existsSync(path.join(top, "nested")), false);
    }
  } finally { done(); }
});

test("move Undo rechecks the source and both names after mkdir or staging, restoring any staged collision", async () => {
  for (const race of ["mkdir", "mkdir-staged", "rename-staged", "replace", "destination"]) {
    const { top, tools, done } = workspace("move-wait");
    const api = vscodeStub.workspace.fs, { createDirectory, rename } = api;
    try {
      const real = path.join(top, "real"), other = path.join(top, "other"), alias = path.join(top, "alias");
      fs.mkdirSync(real);
      fs.mkdirSync(other);
      fs.symlinkSync(real, alias, "junction");
      // Undo renames via the resolved parent, even when the workspace uses an alias.
      const x = path.join(fs.realpathSync.native(top), "x"), y = path.join(real, "y"), user = path.join(other, "y");
      const targetSwap = race === "destination";
      const before = targetSwap ? path.join(real, "x") : x;
      fs.writeFileSync(before, "original");
      fs.writeFileSync(user, "USER");
      const result = await tools.run("move_item", targetSwap ? { from: "alias/x", to: "x" } : { from: "x", to: "alias/y" }, { chat });
      assert.ok(result.change, result.output);
      const staged = race.includes("staged");
      if (staged) fs.writeFileSync(x, "collision");
      let injected = 0;
      const redirect = () => {
        injected++;
        fs.unlinkSync(alias);
        fs.symlinkSync(other, alias, "junction");
      };
      if (race === "rename-staged") {
        api.rename = async (from, to) => {
          await rename(from, to);
          if (from.fsPath === x) redirect();
        };
      } else {
        api.createDirectory = async (uri) => {
          await createDirectory(uri);
          if (race === "replace") { injected++; fs.writeFileSync(y, "changed meanwhile"); }
          else redirect();
        };
      }
      await assert.rejects(tools.undo(result.change, { force: staged }), /changed while waiting/);
      assert.equal(injected, 1, race);
      assert.equal(fs.readFileSync(user, "utf8"), "USER");
      assert.equal(fs.readFileSync(targetSwap ? x : y, "utf8"), race === "replace" ? "changed meanwhile" : "original");
      if (staged) assert.equal(fs.readFileSync(x, "utf8"), "collision");
      else assert.equal(fs.existsSync(before), false);
      assert.equal(fs.existsSync(path.join(other, "x")), false);
      assert.ok(!fs.readdirSync(top).some((name) => name.includes("solder-undo")));
    } finally { api.createDirectory = createDirectory; api.rename = rename; done(); }
  }
});

test("closed Windows-1252 writes preserve bytes, reject unsupported text and undo exactly after reload", async () => {
  const { top, tools, backups, done } = workspace("legacy");
  try {
    const full = path.join(top, "legacy.txt");
    const original = Buffer.from("caf\xe9 \x80\r\n", "latin1");
    fs.writeFileSync(full, original);
    const overwrite = (/** @type {string} */ content) => tools.run("write_file", { path: "legacy.txt", content }, { chat });
    const bad = await overwrite("snow \u2603");
    assert.ok(bad.failed && bad.output.includes(RESULTS.legacyEncoding), bad.output);
    assert.deepEqual(fs.readFileSync(full), original);
    assert.deepEqual(backups(), []);
    const write = await overwrite("crème €\n");
    assert.ok(write.change && !write.failed, write.output);
    assert.equal(docs.length, 0);
    const after = Buffer.from("cr\xe8me \x80\r\n", "latin1");
    assert.deepEqual(fs.readFileSync(full), after);
    const record = JSON.parse(JSON.stringify(write.change));
    assert.equal(tools.undoStatus(record), "");
    fs.writeFileSync(full, "USER");
    await assert.rejects(tools.undo(record), /has changed/);
    assert.equal(fs.readFileSync(full, "utf8"), "USER");
    fs.writeFileSync(full, after);
    await tools.undo(record);
    assert.deepEqual(fs.readFileSync(full), original);
    openDoc(full);
    const wrong = await overwrite("after");
    assert.ok(wrong.failed && wrong.output.includes(RESULTS.legacyOpen), wrong.output);
    assert.deepEqual(fs.readFileSync(full), original);
  } finally { done(); }
});

test("closed legacy writes refuse an intervening save or newly opened editor", async () => {
  for (const open of [false, true]) {
    const { top, tools, done } = workspace("legacy-race");
    try {
      const full = path.join(top, "legacy.txt");
      const original = Buffer.from("caf\xe9\n", "latin1");
      fs.writeFileSync(full, original);
      const backup = tools.backup.bind(tools);
      tools.backup = async (...args) => {
        const saved = await backup(...args);
        if (open) openDoc(full, "unsaved").isDirty = true;
        else fs.writeFileSync(full, "USER");
        return saved;
      };
      const result = await tools.run("write_file", { path: full, content: "after" }, { chat });
      assert.ok(result.failed && !result.change, result.output);
      assert.deepEqual(fs.readFileSync(full), open ? original : Buffer.from("USER"));
      if (open) assert.equal(docs[0].text, "unsaved");
    } finally { done(); }
  }
});

/** An open document VS Code holds in a legacy encoding. Its save writes what that encoding keeps, "?" for the rest,
 * as VS Code's own encoder does. @param {string} full @param {string} [encoding] @param {string} [text] */
function openLegacy(full, encoding = "windows1252", text = undefined) {
  const { encodeWindows1252 } = require("../src/docs.js");
  const doc = openDoc(full, text ?? fs.readFileSync(full, "latin1"));
  Object.assign(doc, {
    encoding, eol: doc.text.includes("\r\n") ? 2 : 1,
    async save() {
      fs.writeFileSync(full, Buffer.concat(Array.from(doc.text, (ch) => encodeWindows1252(ch) ?? Buffer.from("?"))));
      doc.isDirty = false;
      return true;
    },
  });
  return doc;
}

test("an open Windows-1252 document refuses text it can't keep, before anything changes, and keeps what it can", async () => {
  for (const name of ["write_file", "edit_file"]) {
    const { top, tools, backups, done } = workspace("legacy-open");
    try {
      const full = path.join(top, "single.txt");
      const original = Buffer.from("caf\xe9\r\n", "latin1");
      fs.writeFileSync(full, original);
      const doc = openLegacy(full);
      const change = (/** @type {string} */ value) => tools.run(name, name === "write_file" ? { path: "single.txt", content: value + "\r\n" }
        : { path: "single.txt", old_text: doc.text.replace(/\r\n$/, ""), new_text: value }, { chat });
      // A NUL too, as when the file is closed: Solder would read the file as binary afterwards.
      for (const value of ["snow \u2603", "nul " + NUL]) {
        const bad = await change(value);
        assert.ok(bad.failed && !bad.change && bad.output.includes(RESULTS.legacyEncoding), name + ": " + bad.output);
        assert.deepEqual(fs.readFileSync(full), original, name);
        assert.equal(doc.text, "caf\xe9\r\n", name);
        assert.equal(doc.isDirty, false, name);
        assert.deepEqual(backups(), [], name);
      }
      const good = await change("cr\xe8me \u20ac");
      assert.ok(good.change && !good.failed && !good.change.uncertain, name + ": " + good.output);
      assert.deepEqual(fs.readFileSync(full), Buffer.from("cr\xe8me \x80\r\n", "latin1"), name);
    } finally { done(); }
  }
});

test("a file VS Code opens as Windows-1252 though its bytes are plain ASCII is checked by the editor's encoding", async () => {
  const { top, tools, backups, done } = workspace("legacy-ascii");
  try {
    const full = path.join(top, "plain.txt");
    fs.writeFileSync(full, "plain\n");
    openLegacy(full, "windows1252");
    const bad = await tools.run("write_file", { path: "plain.txt", content: "snow \u2603\n" }, { chat });
    assert.ok(bad.failed && bad.output.includes(RESULTS.legacyEncoding), bad.output);
    assert.equal(fs.readFileSync(full, "utf8"), "plain\n");
    assert.deepEqual(backups(), []);
    // UTF-8 and UTF-16 documents keep any text.
    for (const encoding of ["utf8", "utf8bom", "utf16le"]) {
      const doc = docs[0];
      doc.encoding = encoding;
      doc.save = async function () { fs.writeFileSync(full, this.text, "utf8"); this.isDirty = false; return true; };
      const text = `snow \u2603 ${encoding}\n`;
      const ok = await tools.run("write_file", { path: "plain.txt", content: text }, { chat });
      assert.ok(ok.change && !ok.failed, encoding + ": " + ok.output);
      assert.equal(fs.readFileSync(full, "utf8"), text);
    }
  } finally { done(); }
});

test("a save in a legacy encoding that changed the text is reported as one to check, with its backup kept", async () => {
  const api = /** @type {any} */ (vscodeStub.workspace);
  for (const name of ["write_file", "edit_file"]) {
    const { top, tools, backups, done } = workspace("legacy-verify");
    // Another legacy encoding, whose text VS Code reads back through its own decoder.
    api.decode = async (/** @type {Uint8Array} */ bytes, /** @type {any} */ options) => {
      assert.equal(options.encoding, "windows1250");
      return Buffer.from(bytes).toString("latin1");
    };
    try {
      const full = path.join(top, "other.txt");
      fs.writeFileSync(full, "abc\r\n");
      const doc = openLegacy(full, "windows1250");
      const result = await tools.run(name, name === "write_file" ? { path: "other.txt", content: "snow \u2603\r\n" }
        : { path: "other.txt", old_text: "abc", new_text: "snow \u2603" }, { chat });
      assert.ok(result.failed && result.change?.uncertain && result.output.includes(TEXTS.recovered), name + ": " + result.output);
      assert.equal(fs.readFileSync(full, "latin1"), "snow ?\r\n");
      assert.equal(backups().length, 1, name);
      // A save that kept every character, with the document's own line endings, is a plain success.
      doc.text = fs.readFileSync(full, "latin1");
      const fine = await tools.run(name, name === "write_file" ? { path: "other.txt", content: "fine\n" }
        : { path: "other.txt", old_text: "snow ?", new_text: "fine" }, { chat });
      assert.ok(fine.change && !fine.failed && !fine.change.uncertain, name + ": " + fine.output);
    } finally { delete api.decode; done(); }
  }
});

test("a lossy legacy save is one to check even when its bytes are the old ones, or when typing came during it", async () => {
  const api = /** @type {any} */ (vscodeStub.workspace);
  for (const typing of [false, true]) {
    for (const name of ["write_file", "edit_file"]) {
      const { top, tools, backups, done } = workspace("legacy-same");
      api.decode = async (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("latin1");
      try {
        const full = path.join(top, "same.txt");
        fs.writeFileSync(full, "snow ?\r\n");
        const doc = openLegacy(full, "windows1250");
        if (typing) {
          // Someone types while VS Code saves: the editor is newer than the disk afterwards.
          const save = doc.save;
          doc.save = async function () { await save.call(this); this.text += "typed"; this.isDirty = true; return true; };
        }
        const result = await tools.run(name, name === "write_file" ? { path: "same.txt", content: "snow \u2603\r\n" }
          : { path: "same.txt", old_text: "snow ?", new_text: "snow \u2603" }, { chat });
        const what = `${name}${typing ? " with typing" : ""}: ${result.output}`;
        assert.ok(result.failed && result.change?.uncertain && result.output.includes(TEXTS.recovered), what);
        assert.equal(fs.readFileSync(full, "latin1"), "snow ?\r\n", what);
        assert.equal(backups().length, 1, what);
      } finally { delete api.decode; done(); }
    }
  }
});

test("a legacy save whose bytes can't be read back in its encoding is one to check, even when they are the old ones", async () => {
  const api = /** @type {any} */ (vscodeStub.workspace);
  for (const name of ["write_file", "edit_file"]) {
    const { top, tools, backups, done } = workspace("legacy-undecoded");
    // VS Code's decoder works until the save, then fails on reading it back.
    let saved = false;
    api.decode = async (/** @type {Uint8Array} */ bytes) => {
      if (saved) throw new Error("decoder failed");
      return Buffer.from(bytes).toString("latin1");
    };
    try {
      const full = path.join(top, "same.txt");
      fs.writeFileSync(full, "snow ?\r\n");
      const doc = openLegacy(full, "windows1250");
      const save = doc.save;
      doc.save = async function () { const ok = await save.call(this); saved = true; return ok; };
      const result = await tools.run(name, name === "write_file" ? { path: "same.txt", content: "snow \u2603\r\n" }
        : { path: "same.txt", old_text: "snow ?", new_text: "snow \u2603" }, { chat });
      assert.ok(saved, name);
      assert.ok(result.failed && result.change?.uncertain && result.output.includes(TEXTS.recovered), name + ": " + result.output);
      assert.equal(fs.readFileSync(full, "latin1"), "snow ?\r\n", name);
      assert.equal(backups().length, 1, name);
    } finally { delete api.decode; done(); }
  }
});

test("an open legacy document with characters outside ASCII is compared with the disk in its own encoding", async () => {
  const api = /** @type {any} */ (vscodeStub.workspace);
  // Enough of Windows-1250 for this file: its s with an acute accent is 0x9c, read by Solder's own decoder as another letter.
  const CP = new Map([["\u015b", 0x9c]]);
  for (const name of ["write_file", "edit_file"]) {
    const { top, tools, done } = workspace("legacy-1250");
    api.decode = async (/** @type {Uint8Array} */ bytes, /** @type {any} */ options) => {
      assert.equal(options.encoding, "windows1250");
      return Array.from(bytes, (b) => [...CP].find(([, v]) => v === b)?.[0] ?? String.fromCharCode(b)).join("");
    };
    try {
      const full = path.join(top, "polish.txt");
      fs.writeFileSync(full, Buffer.from([0x9c, 0x0d, 0x0a]));
      const doc = openLegacy(full, "windows1250", "\u015b\r\n");
      doc.save = async function () {
        fs.writeFileSync(full, Buffer.from(Array.from(this.text, (ch) => CP.get(ch) ?? (ch.charCodeAt(0) < 0x80 ? ch.charCodeAt(0) : 0x3f))));
        this.isDirty = false;
        return true;
      };
      const result = await tools.run(name, name === "write_file" ? { path: "polish.txt", content: "\u015b\u015b\r\n" }
        : { path: "polish.txt", old_text: "\u015b", new_text: "\u015b\u015b" }, { chat });
      assert.ok(result.change && !result.failed && !result.change.uncertain, name + ": " + result.output);
      assert.deepEqual(fs.readFileSync(full), Buffer.from([0x9c, 0x9c, 0x0d, 0x0a]), name);
    } finally { delete api.decode; done(); }
  }
});

test("the JavaScript search and find_files skip files reached through a link that leaves the folder", async (t) => {
  const { top, tools, done } = workspace("search-links");
  const api = /** @type {any} */ (vscodeStub.workspace), { findFiles } = api;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "solder-search-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "needle outside\n");
    fs.writeFileSync(path.join(top, "mine.txt"), "needle inside\n");
    fs.writeFileSync(path.join(top, "alias.txt"), "needle alias\n");
    fs.symlinkSync(outside, path.join(top, "linked"), "junction");
    // VS Code's file search follows links. A file link is a directory entry Windows won't let a test make: stood in for.
    api.findFiles = async () => ["mine.txt", "alias.txt", "linked/secret.txt"].map((name) => ({ fsPath: path.join(top, name), scheme: "file" }));
    const readdir = fs.promises.readdir, real = fs.promises.realpath;
    t.mock.method(fs.promises, "readdir", async (/** @type {string} */ dir, /** @type {any} */ options) => {
      const list = await readdir(dir, options);
      return options?.withFileTypes && dir === top
        ? list.map((/** @type {any} */ entry) => entry.name === "alias.txt" ? Object.assign(Object.create(entry), { isSymbolicLink: () => true, isFile: () => false }) : entry)
        : list;
    });
    t.mock.method(fs.promises, "realpath", async (/** @type {string} */ p) => p === path.join(top, "alias.txt") ? path.join(outside, "secret.txt") : real(p));
    /** @type {any} */ (tools)._rg = null;
    const result = await tools.run("search", { query: "needle" }, { chat, signal: AbortSignal.timeout(15_000) });
    assert.match(result.output, /needle inside/);
    assert.doesNotMatch(result.output, /needle (outside|alias)/);
    const found = await tools.run("find_files", { glob: "*.txt" }, { chat });
    assert.match(found.output, /mine\.txt/);
    assert.doesNotMatch(found.output, /alias|secret/);
  } finally { api.findFiles = findFiles; fs.rmSync(outside, { recursive: true, force: true }); done(); }
});

test("the JavaScript search checks every file's real path in a folder it can't list", async (t) => {
  const { top, tools, done } = workspace("search-unlisted");
  const api = /** @type {any} */ (vscodeStub.workspace), { findFiles } = api;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "solder-search-unlisted-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "needle outside\n");
    fs.writeFileSync(path.join(top, "mine.txt"), "needle inside\n");
    fs.writeFileSync(path.join(top, "alias.txt"), "needle alias\n");
    api.findFiles = async () => ["mine.txt", "alias.txt"].map((name) => ({ fsPath: path.join(top, name), scheme: "file" }));
    // A folder whose entries can't be listed (it can still be passed through): which of them are links is unknown.
    const readdir = fs.promises.readdir, real = fs.promises.realpath;
    t.mock.method(fs.promises, "readdir", async (/** @type {string} */ dir, /** @type {any} */ options) => {
      if (options?.withFileTypes && dir === top) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return readdir(dir, options);
    });
    t.mock.method(fs.promises, "realpath", async (/** @type {string} */ p) => p === path.join(top, "alias.txt") ? path.join(outside, "secret.txt") : real(p));
    /** @type {any} */ (tools)._rg = null;
    const result = await tools.run("search", { query: "needle" }, { chat, signal: AbortSignal.timeout(15_000) });
    assert.match(result.output, /needle inside/);
    assert.doesNotMatch(result.output, /needle (outside|alias)/);
  } finally { api.findFiles = findFiles; fs.rmSync(outside, { recursive: true, force: true }); done(); }
});

test("problems with no path reports only the workspace's files", async (t) => {
  const { top, tools, done } = workspace("problems-scope");
  const api = /** @type {any} */ (vscodeStub.languages), { getDiagnostics } = api;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "solder-problems-outside-"));
  try {
    fs.symlinkSync(outside, path.join(top, "linked"), "junction");
    const at = (/** @type {string} */ full, /** @type {string} */ message) => [{ fsPath: full, scheme: "file" },
      [{ severity: 0, message, range: { start: { line: 0, character: 0 } } }]];
    api.getDiagnostics = () => [at(path.join(top, "mine.ts"), "inside problem"), at(path.join(top, "more.ts"), "inside problem"),
      at(path.join(outside, "private.ts"), "outside problem"),
      at(path.join(top, "linked", "other.ts"), "linked problem"), at("\\\\server\\share\\remote.ts", "remote problem")];
    for (const name of ["mine.ts", "more.ts"]) fs.writeFileSync(path.join(top, name), "");
    // A file outside the workspace as written is left out before anything about it is looked up.
    const looked = /** @type {string[]} */ ([]);
    const lstat = fs.lstatSync, real = fs.realpathSync.native, stat = fs.statSync;
    t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => (looked.push(String(p)), lstat(p, o)));
    t.mock.method(fs, "statSync", (/** @type {string} */ p, /** @type {any} */ o) => (looked.push(String(p)), stat(p, o)));
    const reals = /** @type {string[]} */ ([]);
    t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => (looked.push(String(p)), reals.push(String(p).toLowerCase()), real(p)));
    const result = await tools.run("problems", {}, { chat });
    assert.match(result.output, /mine\.ts:1:1 error: inside problem/);
    assert.doesNotMatch(result.output, /outside problem|linked problem|remote problem|private\.ts/);
    // (The link inside it is followed to where it leads, as it must be: only the files outside as written are left alone.)
    const leftAlone = path.join(outside, "private.ts").toLowerCase();
    assert.deepEqual(looked.filter((p) => p.toLowerCase() === leftAlone || /^[\\/]{2}/.test(p)), []);
    // The workspace's own real path is looked up once for all its files.
    assert.equal(reals.filter((p) => p === top.toLowerCase()).length, 1);
  } finally { api.getDiagnostics = getDiagnostics; fs.rmSync(outside, { recursive: true, force: true }); done(); }
});

/** 200 problems in files six folders down, in four folders side by side. @param {string} top */
function deepProblems(top) {
  const files = Array.from({ length: 200 }, (_, i) => path.join(top, "a", "b", "c", "d", `e${i % 4}`, `file${i}.ts`));
  for (const file of files) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ""); }
  return { files, list: () => files.map((full) => [{ fsPath: full, scheme: "file" }, [{ severity: 0, message: "m", range: { start: { line: 0, character: 0 } } }]]) };
}

test("problems with no path walks each folder's links once for all its files", async (t) => {
  const { top, tools, done } = workspace("problems-walk");
  const api = /** @type {any} */ (vscodeStub.languages), { getDiagnostics } = api;
  try {
    const { list } = deepProblems(top);
    api.getDiagnostics = list;
    const calls = { lstat: 0, readdir: 0 };
    const lstat = fs.lstatSync, readdir = fs.readdirSync;
    t.mock.method(fs, "lstatSync", (/** @type {any[]} */ ...a) => (calls.lstat++, lstat(...a)));
    t.mock.method(fs, "readdirSync", (/** @type {any[]} */ ...a) => (calls.readdir++, readdir(...a)));
    const result = await tools.run("problems", {}, { chat });
    assert.match(result.summary, /200 errors/);
    // Eight folders below the workspace (a, b, c, d and e0 to e3), each looked at once, and the four that hold files
    // listed once to tell which of their files are links: not six looks for every file.
    assert.ok(calls.lstat <= 8 && calls.readdir <= 4, JSON.stringify(calls));
    // Nothing is kept for the next call: it walks again.
    calls.lstat = 0;
    await tools.run("problems", {}, { chat });
    assert.equal(calls.lstat, 8);
  } finally { api.getDiagnostics = getDiagnostics; done(); }
});

test("problems with no path refuses every file below a link whose walk refused, and lists those below a folder it can't look at", { skip: process.platform !== "win32" }, async (t) => {
  const { top, tools, done } = workspace("problems-link");
  const api = /** @type {any} */ (vscodeStub.languages), { getDiagnostics } = api;
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "solder-problems-elsewhere-"));
  try {
    const { files, list } = deepProblems(top);
    // e0 becomes a link whose text says a share, and e1 a folder that can't be looked at. In e2, file2.ts is a file link
    // to a share: a directory entry Windows won't let a test make, so its folder's listing and its own entry stand in.
    const e0 = path.dirname(files[0]), e1 = path.dirname(files[1]), e2 = path.dirname(files[2]);
    fs.cpSync(e0, elsewhere, { recursive: true });
    fs.rmSync(e0, { recursive: true, force: true });
    fs.symlinkSync(elsewhere, e0, "junction");
    api.getDiagnostics = list;
    const reads = /** @type {string[]} */ ([]), looks = /** @type {string[]} */ ([]);
    const read = fs.readlinkSync, lstat = fs.lstatSync, real = fs.realpathSync.native, readdir = fs.readdirSync;
    t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) => (reads.push(p), p === e0 ? "\\\\server\\share\\tests"
      : p === files[2] ? "\\\\server\\share\\x.ts" : read(p)));
    t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => {
      looks.push(p);
      if (p === e1) throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (p === files[2]) return { isSymbolicLink: () => true };
      return /^[\\/]{2}/.test(p) ? undefined : lstat(p, o);
    });
    t.mock.method(fs, "readdirSync", (/** @type {string} */ dir, /** @type {any} */ options) => {
      const entries = readdir(dir, options);
      return options?.withFileTypes && dir === e2 ? entries.map((/** @type {any} */ entry) => entry.name === "file2.ts"
        ? Object.assign(Object.create(entry), { isSymbolicLink: () => true, isFile: () => false }) : entry) : entries;
    });
    t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => /^[\\/]{2}/.test(p) ? p : real(p));
    const result = await tools.run("problems", {}, { chat });
    // All but e0's and the file link's: 149 of them. A folder that can't be looked at isn't known to be a link, as it
    // isn't to a call about one of its files: its real path decides, and its files are inside.
    assert.match(result.summary, /149 errors/);
    assert.doesNotMatch(result.output, /\/e0\/|file2\.ts/);
    assert.match(result.output, /\/e1\/file1\.ts:1:1 error/);
    assert.deepEqual(reads, [e0, files[2]], "each link is read once");
    assert.equal(looks.filter((p) => p === e1).length, 1, "the folder is looked at once");
    // The same as a call about one file, which has no memo.
    assert.equal(tools.resolve(files[1]).inside, true);
    assert.throws(() => tools.resolve(files[0]), /Network paths/);
  } finally { api.getDiagnostics = getDiagnostics; fs.rmSync(elsewhere, { recursive: true, force: true }); done(); }
});

test("problems with no path looks at a file whose name its folder's listing doesn't give as written", { skip: process.platform !== "win32" }, async (t) => {
  const { top, tools, done } = workspace("problems-alias");
  const api = /** @type {any} */ (vscodeStub.languages), { getDiagnostics } = api;
  try {
    const { files, list } = deepProblems(top);
    const e2 = path.dirname(files[2]);
    // e2 holds two file links to a share (directory entries Windows won't let a test make: its listing and their own
    // entries stand in). Windows also finds them by names the listing doesn't give: a short 8.3 name, a trailing dot
    // or space, another case; and another normal form stands for a file system that folds those. A folder that tells
    // case apart can also hold a plain file whose name differs from a link's only in case: the link's own name, as
    // listed, is still looked at. So is a link listed with no type, as some file systems list every entry on POSIX.
    const share = "\\\\server\\share\\x.ts", nfd = "cafe\u0301.ts";
    const aliases = ["link_to_share.ts", "LINK_T~1.TS", "link_to_share.ts.", "link_to_share.ts ", "Link_To_Share.ts", "caf\u00e9.ts",
      "untyped.ts"].map((name) => path.join(e2, name));
    const link = (/** @type {string} */ p) => path.dirname(p) === e2 && ["link_to_share.ts", "link_t~1.ts", "caf\u00e9.ts", "untyped.ts"]
      .includes(path.basename(p).normalize("NFC").replace(/[. ]+$/, "").toLowerCase());
    const shown = /** @type {any[]} */ ([...list(), ...aliases.map((full) => [{ fsPath: full, scheme: "file" },
      [{ severity: 0, message: "alias problem", range: { start: { line: 0, character: 0 } } }]])]);
    api.getDiagnostics = () => shown;
    const looks = /** @type {string[]} */ ([]), reals = /** @type {string[]} */ ([]);
    const lstat = fs.lstatSync, read = fs.readlinkSync, real = fs.realpathSync.native, readdir = fs.readdirSync;
    t.mock.method(fs, "readdirSync", (/** @type {string} */ dir, /** @type {any} */ options) => {
      const entries = readdir(dir, options);
      if (!options?.withFileTypes || dir !== e2) return entries;
      const fake = (/** @type {string} */ name, linked = true) => Object.assign(Object.create(entries[0]), { name, isSymbolicLink: () => linked, isFile: () => !linked });
      const untyped = Object.assign(Object.create(entries[0]), { name: "untyped.ts", isSymbolicLink: () => false, isFile: () => false,
        isDirectory: () => false });
      return [...entries, fake("link_to_share.ts"), fake(nfd), fake("LINK_TO_SHARE.TS", false), untyped];
    });
    t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => {
      if (!link(p)) return lstat(p, o);
      looks.push(p);
      return { isSymbolicLink: () => true };
    });
    t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) => link(p) ? share : read(p));
    // Following one of them (as a real path does) would reach the share.
    t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => link(p) ? (reals.push(p), share) : /^[\\/]{2}/.test(p) ? p : real(p));
    const result = await tools.run("problems", {}, { chat });
    assert.match(result.summary, /200 errors/);
    assert.doesNotMatch(result.output, /alias problem/);
    // Each is told a link by its own entry, before anything follows it (a space at the end of a whole path is trimmed
    // off first, which leaves the listed name).
    for (const alias of aliases) assert.ok(looks.includes(alias.trimEnd()), `${JSON.stringify(path.basename(alias))} is looked at`);
    assert.deepEqual(reals, []);
  } finally { api.getDiagnostics = getDiagnostics; done(); }
});

test("Start embedding (and Try again) sends again for the model whose vectors came back another size, and no other", () => {
  const { tools, done } = workspace("embed-again");
  try {
    const index = { embedding: { waiting: { passages: 1, tokens: 1 } }, resized: new Map([["embed-a", "changed"], ["embed-b", "changed"]]) };
    let refreshed = 0;
    Object.assign(/** @type {any} */ (tools), { semantic: () => "embed-a", docsIndex: () => index, setEmbedState() {}, refreshDocs: () => { refreshed++; } });
    tools.startEmbedding();
    assert.deepEqual([...index.resized.keys()], ["embed-b"]);
    assert.equal(index.embedding.waiting, null);
    assert.equal(refreshed, 1);
  } finally { done(); }
});

test("git is looked up on the trusted search path when VS Code's Git doesn't say, never in the workspace", async () => {
  const { top, tools, done } = workspace("git-path");
  const before = process.env.PATH;
  try {
    // A program named git in the workspace, which a bare "git.exe" with "." on the search path would start.
    const fake = path.join(top, process.platform === "win32" ? "git.exe" : "git");
    if (process.platform === "win32") fs.copyFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "where.exe"), fake);
    else fs.writeFileSync(fake, "#!/bin/sh\necho fake\nexit 3\n", { mode: 0o755 });
    process.env.PATH = [".", top].join(path.delimiter);
    assert.equal(tools.gitPath(), "");
    const result = await tools.run("changes", {}, { chat, signal: AbortSignal.timeout(15_000) });
    assert.ok(result.failed && result.output.includes(RESULTS.noGit), result.output);
    // VS Code's Git is believed only for a whole path: a bare name is looked up as above.
    const stub = /** @type {any} */ (vscodeStub);
    for (const [given, expected] of [["git", ""], [".\\git.exe", ""], ["git.exe", ""], [path.join(path.parse(top).root, "Git", "git.exe"), path.join(path.parse(top).root, "Git", "git.exe")]]) {
      stub.extensions = { getExtension: () => ({ exports: { getAPI: () => ({ git: { path: given } }) } }) };
      try { assert.equal(tools.gitPath(), expected, given); } finally { delete stub.extensions; }
    }
    process.env.PATH = [".", top, before].join(path.delimiter);
    const found = tools.gitPath();
    assert.ok(found === "" || (path.isAbsolute(found) && !found.toLowerCase().startsWith(top.toLowerCase())), found);
  } finally { process.env.PATH = before; done(); }
});

test("move refuses a destination junction redirected while preparing the parent", async () => {
  const { top, tools, done } = workspace("move-redirect");
  const api = vscodeStub.workspace.fs, { createDirectory } = api;
  try {
    const real = path.join(top, "real"), other = path.join(top, "other"), alias = path.join(top, "alias");
    fs.mkdirSync(real);
    fs.mkdirSync(other);
    fs.symlinkSync(real, alias, "junction");
    fs.writeFileSync(path.join(top, "x"), "original");
    api.createDirectory = async (uri) => {
      await createDirectory(uri);
      fs.unlinkSync(alias);
      fs.symlinkSync(other, alias, "junction");
    };
    const result = await tools.run("move_item", { from: "x", to: "alias/y" }, { chat });
    assert.ok(result.failed && !result.change, result.output);
    assert.deepEqual(fs.readdirSync(other), []);
    assert.equal(fs.readFileSync(path.join(top, "x"), "utf8"), "original");
  } finally { api.createDirectory = createDirectory; done(); }
});

test("Undo retries Trash or deletes only the confirmed copy after rechecking under the lock", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  for (const mode of ["retry", "permanent", "changed", "dirty", "failed"]) {
    const { top, tools, done } = workspace("trash");
    const window = vscodeStub.window, api = /** @type {any} */ (vscodeStub.workspace.fs);
    const original = { ...api };
    try {
      fs.writeFileSync(path.join(top, "one"), "original");
      api.copy = async (/** @type {any} */ from, /** @type {any} */ to) => fs.copyFileSync(from.fsPath, to.fsPath);
      const { change } = await tools.moveItem({ from: "one", to: "two", copy: true }, chat);
      const meta = { change, undone: false };
      const pathLock = new PathLock();
      const panel = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock, chat: { id: "c1", messages: [{ role: "tool", tool_call_id: "t", meta }] },
        isChatBusy: () => false, preview: { onFileChanged: async () => {} }, store: { save: async () => {} }, post() {},
      });
      const calls = /** @type {boolean[]} */ ([]);
      api.delete = async (/** @type {any} */ uri, /** @type {any} */ options) => {
        calls.push(options.useTrash);
        if (calls.length === 1 || mode === "failed") throw new Error("busy");
        await original.delete(uri, options);
      };
      vscodeStub.window = { showWarningMessage: async (_msg, options, ...buttons) => {
        assert.ok(options.modal && options.detail.includes(change.path) && buttons.includes("Delete permanently"));
        if (mode === "changed") {
          void pathLock.withPaths([change.path], async () => {
            await new Promise(resolve => setImmediate(resolve));
            fs.writeFileSync(change.path, "updated");
          });
        }
        if (mode === "dirty") openDoc(change.path).isDirty = true;
        return mode === "retry" || mode === "failed" ? "Retry Recycle Bin" : "Delete permanently";
      } };
      if (mode === "changed" || mode === "dirty" || mode === "failed") {
        await assert.rejects(panel.undo("t"), /changed while waiting|busy/);
        assert.ok(!meta.undone && fs.existsSync(change.path));
        assert.deepEqual(calls, mode === "failed" ? [true, true] : [true]);
      } else {
        await panel.undo("t");
        assert.ok(meta.undone && !fs.existsSync(change.path));
        assert.deepEqual(calls, [true, mode === "retry"]);
      }
    } finally { vscodeStub.window = window; delete api.copy; Object.assign(api, original); done(); }
  }
});

test("cancelling a Recycle Bin failure saves earlier Undo all progress and leaves the rest actionable", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { top, tools, done } = workspace("undo-stop");
  const window = vscodeStub.window, api = vscodeStub.workspace.fs, remove = api.delete;
  try {
    const items = [];
    for (const name of ["one.txt", "two.txt", "three.txt"]) {
      const { change } = await tools.writeFile({ path: name, content: name }, chat);
      items.push({ role: "tool", tool_call_id: name, meta: { change, undone: false } });
    }
    const source = { id: "c1", messages: items, notes: [] };
    let saved = "";
    const panel = Object.assign(Object.create(SolderPanel.prototype), { tools, pathLock: new PathLock(), chat: source,
      isChatBusy: () => false, preview: { onFileChanged: async () => {} }, store: { save: async () => { saved = JSON.stringify(source); } }, post() {} });
    api.delete = async (uri, options) => {
      assert.equal(options.useTrash, true);
      if (uri.fsPath === path.join(top, "two.txt")) throw new Error("busy");
      await remove(uri, options);
    };
    vscodeStub.window = { showWarningMessage: async (msg) => msg.includes("Undo all") ? "Undo all" : undefined };
    await panel.undoEntries(source, items.flatMap(item => panel.messageChanges(item)), "this task");
    assert.deepEqual(JSON.parse(saved).messages.map((/** @type {any} */ m) => m.meta.undone), [true, false, false]);
    assert.equal(source.notes.length, 1);
    assert.deepEqual(items.map(m => fs.existsSync(m.meta.change.path)), [false, true, true]);
  } finally { vscodeStub.window = window; api.delete = remove; done(); }
});

test("forced move Undo only trashes the exact collision confirmed in the panel", async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { ChatStore } = require("../src/store.js");
  for (const race of ["normal", "replace", "same-bytes", "open-handle", "late", "arrival", "during-return", "unverified"]) {
    const { top, tools, done } = workspace("forced");
    const api = vscodeStub.workspace.fs, { createDirectory, rename, delete: remove } = api, window = vscodeStub.window;
    let fd, staged = "", prompts = 0;
    try {
      const parent = fs.realpathSync.native(top);
      const x = path.join(parent, "x"), y = path.join(parent, "y");
      fs.writeFileSync(x, "original");
      const { change } = await tools.moveItem({ from: "x", to: "y" }, chat);
      const item = { role: "tool", tool_call_id: "t", content: "moved", meta: { change, summary: "moved", undone: false } };
      const store = new ChatStore(path.join(top, ".store"));
      const current = { ...chat, messages: [{ role: "user", content: "move" }, item], notes: undefined };
      await store.save(current);
      const panel = Object.assign(Object.create(SolderPanel.prototype), {
        chat: current, tools, store, pathLock: new PathLock(), isChatBusy: () => false, post() {},
        preview: { onFileChanged: async () => {} },
      });
      const approved = "approved", edit = "new text";
      fs.writeFileSync(x, approved);
      if (race === "unverified") fs.truncateSync(x, 5 * 1024 * 1024 + 1);
      if (race === "open-handle") fd = fs.openSync(x, "r+");
      const originalId = fs.statSync(x, { bigint: true }).ino;
      const trash = [];
      vscodeStub.window = { showWarningMessage: async (_msg, options) => {
        prompts++;
        assert.match(options.detail, /Recycle Bin/);
        return "Undo anyway";
      } };
      api.rename = async (from, to) => {
        if (from.fsPath === x && (race === "replace" || race === "same-bytes")) {
          const tmp = path.join(top, "save");
          fs.writeFileSync(tmp, race === "replace" ? edit : approved);
          fs.renameSync(tmp, x);
          assert.notEqual(fs.statSync(x, { bigint: true }).ino, originalId);
        }
        assert.ok(!fs.existsSync(to.fsPath), "a later arrival must not be overwritten");
        await rename(from, to);
        if (from.fsPath === x) {
          staged = to.fsPath;
          if (fd !== undefined) fs.writeSync(fd, edit, 0, "utf8");
          if (race === "arrival") fs.writeFileSync(x, "unrelated");
        } else if (from.fsPath === y && race === "during-return") fs.writeFileSync(staged, edit);
      };
      api.createDirectory = async (uri) => {
        await createDirectory(uri);
        if (race === "late") fs.writeFileSync(staged, edit);
      };
      api.delete = async (uri, options) => {
        assert.equal(options.useTrash, true);
        trash.push(fs.readFileSync(uri.fsPath, "utf8"));
        fs.renameSync(uri.fsPath, path.join(top, "bin"));
      };
      if (race === "normal") {
        await panel.undo("t");
        assert.equal(fs.readFileSync(x, "utf8"), "original");
        assert.deepEqual(trash, [approved]);
      } else {
        await assert.rejects(panel.undo("t"), (error) => {
          const message = String(error);
          assert.ok(!message.includes(top), message);
          assert.ok(!message.includes(parent), message);
          if (race === "unverified") assert.match(message, /Cannot verify/);
          else assert.ok(staged && message.includes(path.basename(staged)), message);
          return true;
        });
        assert.deepEqual(trash, []);
        assert.equal(fs.readFileSync(race === "during-return" ? x : y, "utf8"), "original");
        if (race === "arrival") assert.equal(fs.readFileSync(x, "utf8"), "unrelated");
        if (race === "unverified") {
          assert.equal(staged, "");
          assert.equal(fs.statSync(x).size, 5 * 1024 * 1024 + 1);
        } else {
          assert.equal(fs.readFileSync(staged, "utf8"), ["arrival", "same-bytes"].includes(race) ? approved : edit);
        }
        assert.equal(current.notes, undefined, "recovery locations stay out of the next model request");
      }
      assert.equal(prompts, 1);
      assert.equal(!!staged, race !== "unverified", race);
      assert.equal(!!item.meta.undone, race === "normal");
      assert.equal(!!new ChatStore(path.join(top, ".store")).load(chat.id).messages[1].meta.undone, race === "normal");
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      Object.assign(api, { createDirectory, rename, delete: remove });
      vscodeStub.window = window;
      done();
    }
  }
});

test("forced directory collision tolerates a rename but detects a nested edit", async () => {
  for (const edit of [false, true]) {
    const { top, tools, done } = workspace("staged-folder");
    const api = vscodeStub.workspace.fs, { rename } = api;
    try {
      const x = path.join(fs.realpathSync.native(top), "x"), y = path.join(top, "y");
      fs.writeFileSync(x, "moved");
      const { change } = await tools.moveItem({ from: "x", to: "y" }, chat);
      fs.mkdirSync(x);
      fs.writeFileSync(path.join(x, "child"), "before");
      const confirmed = tools.undoStamp(change);
      let staged = "";
      api.rename = async (from, to) => {
        await rename(from, to);
        if (from.fsPath === x) {
          staged = to.fsPath;
          if (edit) fs.writeFileSync(path.join(staged, "child"), "edited");
        }
      };
      const work = tools.undo(change, { force: true, confirmed });
      if (edit) {
        await assert.rejects(work, /solder-undo/);
        assert.equal(fs.readFileSync(path.join(staged, "child"), "utf8"), "edited");
        assert.equal(fs.readFileSync(y, "utf8"), "moved");
      } else {
        await work;
        assert.ok(!fs.existsSync(staged));
        assert.equal(fs.readFileSync(x, "utf8"), "moved");
      }
      assert.ok(staged, "observed the directory being staged");
    } finally { api.rename = rename; done(); }
  }
});

test("mapped and UNC shares recover from native realpath errors across Tool, Assist, multi-file, encodings, dirty approvals and Undo", { skip: process.platform !== "win32" }, async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { Engine } = require("../src/engine.js");
  const origLstat = fs.lstatSync, origRead = fs.readFileSync, origWrite = fs.writeFileSync;
  const origStat = fs.statSync, origReal = fs.realpathSync.native;
  const api = vscodeStub.workspace, origConfig = api.getConfiguration;

  // Normal local path must not invoke lstat fallback during edit verification.
  {
    const { top, tools, done } = workspace("normal-local");
    let lstats = 0;
    try {
      const file = path.join(fs.realpathSync.native(top), "local.ps1");
      fs.writeFileSync(file, "Write-Host 'local'\r\n");
      tools.roots = () => [fs.realpathSync.native(top)];
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ f) => k === "readOnly" ? false : f });
      const host = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false },
      }).host();
      fs.lstatSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => {
        if (o?.bigint && typeof p === "string" && p.toLowerCase() === file.toLowerCase()) lstats++;
        return origLstat(p, o);
      });
      const args = { path: "local.ps1", old_text: "local", new_text: "updated" };
      const stamp = host.approvalStamp("edit_file", args);
      const res = await host.runTool("edit_file", args, { chat, stamp, reason: null });
      assert.ok(!res.failed, res.output);
      assert.equal(origRead(file, "utf8"), "Write-Host 'updated'\r\n");
      assert.equal(lstats, 0, "editRevision fallback lstat never runs on the normal path");
    } finally { fs.lstatSync = origLstat; api.getConfiguration = origConfig; done(); }
  }

  const FS_PATH_OPS = /^(access|stat|read|write|open|lstat|exists|readdir|realpath|mkdir|unlink|rm|link|symlink|copyFile|rename|opendir|watch|append|utime|lch|ch|truncate|createRead|createWrite)/;
  const FS_TWO_PATH_OPS = /(symlink|rename|copyFile|^link)/;

  for (const scenario of [
    { kind: "mapped-leaf-eacces", root: "Z:\\proj", unc: "\\\\server\\share\\proj", fail: "leaf", code: "EACCES" },
    { kind: "mapped-leaf-einval", root: "Z:\\proj", unc: "\\\\server\\share\\proj", fail: "leaf", code: "EINVAL" },
    { kind: "mapped-all-eacces", root: "Z:\\proj", unc: "\\\\server\\share\\proj", fail: "all", code: "EACCES" },
    { kind: "mapped-all-enosys", root: "Z:\\proj", unc: "\\\\server\\share\\proj", fail: "all", code: "ENOSYS" },
    { kind: "unc-leaf-einval", root: "\\\\server\\share\\proj", unc: "\\\\server\\share\\proj", fail: "leaf", code: "EINVAL" },
    { kind: "unc-all-eacces", root: "\\\\server\\share\\proj", unc: "\\\\server\\share\\proj", fail: "all", code: "EACCES" },
  ]) {
    const backing = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-share-")));
    const subBacking = path.join(backing, "sub");
    fs.mkdirSync(subBacking, { recursive: true });
    const backingDrive = backing.slice(0, 2).toLowerCase();
    const virtualRoot = scenario.root;
    const uncShareRoot = "\\\\server\\share";

    /** Normalize extended/slash variants for synthetic matching without touching OS. @param {string} raw */
    const normalizeSynthetic = (raw) => {
      let s = raw.trim().replace(/\//g, "\\");
      const ext = /^(?:\\\?\?\\|\\\\[?.]\\)(.*)$/s.exec(s);
      if (ext) {
        if (/^UNC\\/i.test(ext[1])) s = "\\\\" + ext[1].slice(4);
        else if (/^[a-z]:/i.test(ext[1])) s = ext[1];
      }
      return s;
    };
    /** Any drive other than the backing TEMP drive or any UNC/device/NT namespace path is synthetic. @param {any} raw */
    const isSynthetic = (raw) => {
      if (typeof raw !== "string") return false;
      const s = raw.trim();
      if (/^(?:[\\/]{2}|\\\?\?\\)/.test(s)) return true;
      if (/^[a-z]:/i.test(s) && s.slice(0, 2).toLowerCase() !== backingDrive) return true;
      return false;
    };
    /** Translate a virtual workspace path (or its UNC alias) to its backing TEMP path; null if synthetic outside workspace. @param {string} raw */
    const mapToBacking = (raw) => {
      const norm = normalizeSynthetic(raw);
      const low = norm.toLowerCase();
      for (const prefix of [virtualRoot, scenario.unc]) {
        const pLow = prefix.toLowerCase();
        if (low === pLow || low.startsWith(pLow + "\\")) return backing + norm.slice(prefix.length);
      }
      return null;
    };
    /** Whether a synthetic path is the drive root or share root above the virtual workspace. @param {string} raw */
    const isSyntheticParentRoot = (raw) => {
      const low = normalizeSynthetic(raw).toLowerCase().replace(/\\+$/, "");
      return low === "z:" || low === uncShareRoot;
    };

    /** @type {Array<[any, string, any, any]>} */
    const savedFs = [];
    let escaped = 0;
    /** Reject any synthetic path before OS. @param {string} key @param {any} arg */
    const guardBeforeOs = (key, arg) => {
      if (typeof arg === "number" || arg == null) return;
      const text = arg instanceof URL ? require("node:url").fileURLToPath(arg) : String(arg);
      if (isSynthetic(text)) {
        escaped++;
        throw new Error(`Synthetic path escaped to OS (${key}): ${text}`);
      }
    };
    /** Translate or handle a synthetic path argument without ever forwarding synthetic addresses to OS. @param {string} key @param {any} arg */
    const translateArg = (key, arg) => {
      if (typeof arg !== "string" || !isSynthetic(arg)) return { kind: "pass", value: arg };
      const mapped = mapToBacking(arg);
      if (mapped !== null) return { kind: "mapped", value: mapped };
      if (isSyntheticParentRoot(arg)) return { kind: "root", value: arg };
      // Ancestor probe such as Z:\.git during Git discovery stays synthetic and never touches OS.
      if (key === "existsSync" && /^z:\\\.git$|^\\\\server\\share\\\.git$/i.test(normalizeSynthetic(arg))) {
        return { kind: "handled", result: false };
      }
      escaped++;
      throw new Error(`Unexpected synthetic path fallthrough (${key}): ${arg}`);
    };

    try {
      docs.length = 0;
      hooks.stat = null;
      for (const mod of [fs, fs.promises]) {
        for (const key of Object.keys(mod)) {
          if (!FS_PATH_OPS.test(key) || typeof (/** @type {any} */ (mod))[key] !== "function") continue;
          const origFn = /** @type {any} */ (mod)[key];
          const origNative = origFn.native;
          savedFs.push([mod, key, origFn, origNative]);
          /** @param {any[]} args */
          const wrapped = function (...args) {
            if (key === "realpathSync" || (mod === fs.promises && key === "realpath")) {
              if (typeof args[0] === "string" && isSynthetic(args[0])) {
                const mapped = mapToBacking(args[0]);
                if (mapped !== null) {
                  const isLeaf = origStat(mapped).isFile();
                  if (scenario.fail === "all" || (scenario.fail === "leaf" && isLeaf)) {
                    const err = Object.assign(new Error("native realpath refused"), { code: scenario.code });
                    return mod === fs.promises ? Promise.reject(err) : (() => { throw err; })();
                  }
                  const out = scenario.unc + mapped.slice(backing.length);
                  return mod === fs.promises ? Promise.resolve(out) : out;
                }
                if (isSyntheticParentRoot(args[0])) {
                  if (scenario.fail === "all") {
                    const err = Object.assign(new Error("native realpath refused"), { code: scenario.code });
                    return mod === fs.promises ? Promise.reject(err) : (() => { throw err; })();
                  }
                  const out = uncShareRoot + "\\";
                  return mod === fs.promises ? Promise.resolve(out) : out;
                }
                escaped++;
                throw new Error(`Unexpected synthetic path fallthrough (${key}): ${args[0]}`);
              }
              guardBeforeOs(key, args[0]);
              return origFn.apply(this, args);
            }
            const first = translateArg(key, args[0]);
            if (first.kind === "handled") return first.result;
            if (first.kind === "root") {
              if (key === "existsSync") return true;
              const err = Object.assign(new Error("synthetic root"), { code: scenario.code });
              return mod === fs.promises ? Promise.reject(err) : (() => { throw err; })();
            }
            args[0] = first.value;
            if (FS_TWO_PATH_OPS.test(key)) {
              const second = translateArg(key, args[1]);
              if (second.kind !== "pass" && second.kind !== "mapped") {
                escaped++;
                throw new Error(`Unexpected synthetic second path (${key}): ${args[1]}`);
              }
              args[1] = second.value;
            }
            guardBeforeOs(key, args[0]);
            if (FS_TWO_PATH_OPS.test(key)) guardBeforeOs(key, args[1]);
            return origFn.apply(this, args);
          };
          if (origNative) {
            /** @param {any[]} args */
            wrapped.native = function (...args) {
              if (typeof args[0] === "string" && isSynthetic(args[0])) {
                const mapped = mapToBacking(args[0]);
                if (mapped !== null) {
                  const isLeaf = origStat(mapped).isFile();
                  if (scenario.fail === "all" || (scenario.fail === "leaf" && isLeaf)) {
                    throw Object.assign(new Error("native realpath refused"), { code: scenario.code });
                  }
                  return scenario.unc + mapped.slice(backing.length);
                }
                if (isSyntheticParentRoot(args[0])) {
                  if (scenario.fail === "all") {
                    throw Object.assign(new Error("native realpath refused"), { code: scenario.code });
                  }
                  return uncShareRoot + "\\";
                }
                escaped++;
                throw new Error(`Unexpected synthetic path fallthrough (${key}.native): ${args[0]}`);
              }
              guardBeforeOs(key + ".native", args[0]);
              return origNative.apply(this, args);
            };
          }
          /** @type {any} */ (mod)[key] = wrapped;
        }
      }

      api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ f) => k === "readOnly" ? false : f });
      const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(backing, ".store") }, subscriptions: [] }), { waits: QUICK });
      tools.roots = () => [virtualRoot];
      /** @type {any} */ (tools)._pruned = Date.now();
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      const host = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false },
      }).host();

      // 1. Existing PowerShell files with UTF-8 BOM + CRLF, UTF-16 LE BOM, and Windows-1252.
      origWrite(path.join(subBacking, "bom.ps1"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Write-Host 'one'\r\n")]));
      origWrite(path.join(subBacking, "u16.ps1"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Write-Host 'utf16'\r\n", "utf16le")]));
      origWrite(path.join(subBacking, "legacy.ps1"), Buffer.from("Write-Host 'caf\xe9'\r\n", "latin1"));
      // 2. Multi-file + recently created file -> immediate second edit in Tool lane, then Assist lane.
      for (const lane of /** @type {Array<"tool"|"assist">} */ (["tool", "assist"])) {
        const createdName = `sub/fresh-${lane}.ps1`;
        const script = lane === "tool" ? [
          { calls: [
            { id: "c1", name: "write_file", arguments: JSON.stringify({ path: createdName, content: "Write-Host 'v1'\r\n" }) },
            { id: "c2", name: "edit_file", arguments: JSON.stringify({ path: "sub/bom.ps1", old_text: "'one'", new_text: "'two'" }) },
          ] },
          { calls: [
            { id: "c3", name: "edit_file", arguments: JSON.stringify({ path: createdName, old_text: "v1", new_text: "v2" }) },
            { id: "c4", name: "write_file", arguments: JSON.stringify({ path: "sub/legacy.ps1", content: "Write-Host 'cr\xe8me'\r\n" }) },
          ] },
          { content: "Done." },
        ] : [
          { content: "```tool\n" + JSON.stringify({ tool: "write_file", path: createdName, content: "Write-Host 'v1'\r\n" }) + "\n```" },
          { content: "```tool\n" + JSON.stringify({ tool: "edit_file", path: createdName, old_text: "v1", new_text: "v2" }) + "\n```" },
          { content: "Done." },
        ];
        const client = {
          async reply() {
            const next = script.shift();
            if (!next) throw new Error("no more scripted replies");
            return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...next };
          },
        };
        const engine = new Engine({
          client: /** @type {any} */ (client),
          host: /** @type {any} */ ({
            ...host,
            systemPrompt: async () => "sys",
            assistContext: async () => ({ workspace: virtualRoot }),
            save: async () => {},
          }),
          retryDelays: [0, 0],
          settings: () => ({ model: "model-a", assistModels: lane === "assist" ? ["model-a"] : [], compactAt: 100_000, maxRounds: 6 }),
          onEvent: () => {},
        });
        const c = Engine.newChat();
        await engine.ask(c, "update scripts");
        assert.equal(origRead(path.join(subBacking, `fresh-${lane}.ps1`), "utf8"), "Write-Host 'v2'\r\n", `${scenario.kind} ${lane}`);
        if (lane === "tool") {
          assert.match(origRead(path.join(subBacking, "bom.ps1"), "utf8"), /'two'/);
          assert.ok(origRead(path.join(subBacking, "legacy.ps1")).equals(Buffer.from("Write-Host 'cr\xe8me'\r\n", "latin1")));
        }
      }
      // 3. UTF-16 LE open editor + Undo.
      const u16Virtual = path.join(virtualRoot, "sub", "u16.ps1");
      const u16Doc = openDoc(u16Virtual, "Write-Host 'utf16'\r\n");
      const u16Args = { path: "sub/u16.ps1", old_text: "utf16", new_text: "updated16" };
      const u16Res = await host.runTool("edit_file", u16Args, { chat, stamp: host.approvalStamp("edit_file", u16Args), reason: null });
      assert.ok(!u16Res.failed && !u16Doc.isDirty, `${scenario.kind}: ${u16Res.output}`);
      assert.equal(origRead(path.join(subBacking, "u16.ps1"), "utf8"), "Write-Host 'updated16'\r\n");
      await tools.undo(u16Res.change);
      assert.equal(origRead(path.join(subBacking, "u16.ps1"), "utf8"), "Write-Host 'utf16'\r\n");
      // 4. Dirty editor requires approval card, then applies once approved.
      const dirtyVirtual = path.join(virtualRoot, "sub", "dirty.ps1");
      origWrite(path.join(subBacking, "dirty.ps1"), "Write-Host 'disk'\r\n");
      const dirtyDoc = openDoc(dirtyVirtual, "Write-Host 'typed'\r\n");
      dirtyDoc.isDirty = true;
      const dirtyArgs = { path: "sub/dirty.ps1", old_text: "typed", new_text: "approved" };
      const dirtyReason = host.needsApproval("edit_file", dirtyArgs);
      assert.match(String(dirtyReason), /unsaved/);
      const dirtyRes = await host.runTool("edit_file", dirtyArgs, { chat, stamp: host.approvalStamp("edit_file", dirtyArgs), reason: dirtyReason });
      assert.ok(!dirtyRes.failed && !dirtyDoc.isDirty, `${scenario.kind}: ${dirtyRes.output}`);
      assert.equal(origRead(path.join(subBacking, "dirty.ps1"), "utf8"), "Write-Host 'approved'\r\n");
      assert.equal(escaped, 0, `${scenario.kind}: zero synthetic paths may reach OS`);
    } finally {
      for (const [mod, key, origFn, origNative] of savedFs.reverse()) {
        if (origNative) origFn.native = origNative;
        /** @type {any} */ (mod)[key] = origFn;
      }
      api.getConfiguration = origConfig;
      fs.rmSync(backing, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("verification fallback preserves link, remap, skew, unstable-stat, zero-ID, writer and I/O guards with privacy-safe diagnostics", { skip: process.platform !== "win32" }, async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const origStat = fs.statSync, origLstat = fs.lstatSync, origRead = fs.readFileSync, origFstat = fs.fstatSync;
  const origReal = fs.realpathSync.native;
  const api = vscodeStub.workspace, origConfig = api.getConfiguration, origApply = api.applyEdit;

  const assertPrivate = (/** @type {string} */ out, /** @type {string} */ top, /** @type {string} */ secret = "TOPSECRET") => {
    assert.ok(!out.includes(top), `must not leak full path: ${out}`);
    assert.ok(!out.includes(secret), `must not leak file text: ${out}`);
    assert.ok(!/\bat\s+\S+:\d+/.test(out), `must not leak stack trace: ${out}`);
  };

  // 1. Symlink leaf and unresolvable junction refused; resolvable junction catches mid-edit remap even with identical bytes.
  {
    const { top, tools, done } = workspace("link-guards");
    const realTop = fs.realpathSync.native(top);
    try {
      tools.roots = () => [realTop];
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ f) => k === "readOnly" ? false : f });
      const host = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false },
      }).host();
      const dirA = path.join(realTop, "a"), dirB = path.join(realTop, "b"), junc = path.join(realTop, "junc");
      fs.mkdirSync(dirA); fs.mkdirSync(dirB);
      fs.symlinkSync(dirA, junc, "junction");
      const fileA = path.join(dirA, "s.ps1"), fileB = path.join(dirB, "s.ps1"), jFile = path.join(junc, "s.ps1");
      fs.writeFileSync(fileA, "TOPSECRET old\r\n");
      fs.writeFileSync(fileB, "TOPSECRET old\r\n");

      // 1a. Simulated symlink leaf (in-workspace target) when native realpath fails -> refused in initial stamp.
      const origReadlink = fs.readlinkSync;
      fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => p === fileA ? (() => { throw Object.assign(new Error("EINVAL"), { code: "EINVAL" }); })() : origReal(p));
      fs.readlinkSync = /** @type {any} */ ((/** @type {any} */ p) => p === fileA ? fileB : origReadlink(p));
      fs.lstatSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => {
        const st = origLstat(p, o);
        if (p === fileA) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { isFile: () => false, isSymbolicLink: () => true });
        return st;
      });
      const symArgs = { path: "a/s.ps1", old_text: "old", new_text: "new" };
      const symRes = await host.runTool("edit_file", symArgs, { chat, stamp: host.approvalStamp("edit_file", symArgs), reason: null });
      fs.readlinkSync = origReadlink;
      assert.ok(symRes.failed && symRes.summary === "No edit applied: a/s.ps1", symRes.summary);
      assert.match(symRes.output, /initial stamp: leaf is a link or not a regular file/);
      assertPrivate(symRes.output, realTop);

      // 1a-ii. Non-allowlisted native realpath error (EIO) never falls back; true deletion during native ENOENT fails closed without creating a file.
      fs.lstatSync = origLstat;
      fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => p === fileA
        ? (() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); })() : origReal(p));
      const eioRes = await host.runTool("edit_file", symArgs, { chat, stamp: host.approvalStamp("edit_file", symArgs), reason: null });
      assert.ok(eioRes.failed && eioRes.summary === "No edit applied: a/s.ps1", eioRes.summary);
      assert.match(eioRes.output, /initial stamp: native path check failed \(EIO\)/);
      assertPrivate(eioRes.output, realTop);

      // True disappearance between initial stat and native lookup -> lstat sees ENOENT and fails closed.
      const vanish = path.join(dirA, "vanish.ps1");
      fs.writeFileSync(vanish, "TOPSECRET old\r\n");
      let vanishStated = false;
      fs.statSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => {
        if (p === vanish && o?.bigint) vanishStated = true;
        return origStat(p, o);
      });
      fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => {
        if (p === vanish && vanishStated) {
          if (fs.existsSync(vanish)) fs.unlinkSync(vanish);
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return origReal(p);
      });
      const vArgs = { path: "a/vanish.ps1", old_text: "old", new_text: "new" };
      const vRes = await host.runTool("edit_file", vArgs, { chat, stamp: host.approvalStamp("edit_file", vArgs), reason: null });
      fs.statSync = origStat;
      assert.ok(vRes.failed && vRes.summary === "No edit applied: a/vanish.ps1", vRes.summary);
      assert.match(vRes.output, /initial stamp: leaf lstat failed \(ENOENT\)/);
      assert.equal(fs.existsSync(vanish), false, "must not recreate a deleted file");
      assertPrivate(vRes.output, realTop);

      // Truly missing file before approvalStamp -> normal missing-file refusal.
      fs.realpathSync.native = origReal;
      const missArgs = { path: "a/never-existed.ps1", old_text: "old", new_text: "new" };
      const missRes = await host.runTool("edit_file", missArgs, { chat, stamp: host.approvalStamp("edit_file", missArgs), reason: null });
      assert.ok(missRes.failed && /doesn't exist/.test(missRes.output) && !fs.existsSync(path.join(dirA, "never-existed.ps1")), missRes.output);

      // 1b. Unresolvable parent junction when native realpath fails on both leaf and junction -> refused.
      fs.lstatSync = origLstat;
      fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => (p === jFile || p === junc)
        ? (() => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); })() : origReal(p));
      const jArgs = { path: "junc/s.ps1", old_text: "old", new_text: "new" };
      const jUnres = await host.runTool("edit_file", jArgs, { chat, stamp: host.approvalStamp("edit_file", jArgs), reason: null });
      assert.ok(jUnres.failed && jUnres.summary === "No edit applied: junc/s.ps1", jUnres.summary);
      assert.match(jUnres.output, /initial stamp: link target could not be verified \(EACCES\)/);
      assertPrivate(jUnres.output, realTop);

      // 1c. Leaf-only failure on resolvable junction: retargeting junction mid-edit with identical bytes is caught before save.
      fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => p === jFile
        ? (() => { throw Object.assign(new Error("EINVAL"), { code: "EINVAL" }); })() : origReal(p));
      const jStamp = host.approvalStamp("edit_file", jArgs);
      assert.ok(jStamp && typeof jStamp === "object" && !jStamp.unverified);
      let swapped = false;
      const openDocOrig = api.openTextDocument;
      api.openTextDocument = async (/** @type {any} */ u) => {
        const d = await openDocOrig(u);
        if (!swapped) {
          swapped = true;
          fs.unlinkSync(junc);
          fs.symlinkSync(dirB, junc, "junction");
        }
        return d;
      };
      try {
        const remapped = await host.runTool("edit_file", jArgs, { chat, stamp: jStamp, reason: null });
        assert.ok(remapped.failed, remapped.output);
        assert.equal(origRead(fileA, "utf8"), "TOPSECRET old\r\n");
        assert.equal(origRead(fileB, "utf8"), "TOPSECRET old\r\n");
      } finally { api.openTextDocument = openDocOrig; }
    } finally {
      fs.lstatSync = origLstat; fs.realpathSync.native = origReal; api.getConfiguration = origConfig; done();
    }
  }

  // 2. Path-vs-fstat skew on every checked field (dev/ino/size/birthtime/mtime/ctime), unstable stat-on-read vs one-time refresh,
  //    wholly unsupported zero-ID + no-native-realpath, and genuine I/O/stat errors.
  {
    const { top, tools, done } = workspace("diag-guards");
    const realTop = fs.realpathSync.native(top);
    try {
      tools.roots = () => [realTop];
      tools.problemsAfter = async () => ({ text: "", summary: "" });
      api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ f) => k === "readOnly" ? false : f });
      const host = Object.assign(Object.create(SolderPanel.prototype), {
        tools, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false },
      }).host();
      const target = path.join(realTop, "target.ps1");
      fs.writeFileSync(target, "TOPSECRET one\r\n");

      // 2a. Path-vs-fstat skew for each field produces distinct stage + field diagnostics.
      for (const [field, mutate] of /** @type {Array<[string, (st: any) => void]>} */ ([
        ["dev", (st) => { st.dev += 1n; }],
        ["ino", (st) => { st.ino += 1n; }],
        ["size", (st) => { st.size += 1n; }],
        ["birthtime", (st) => { st.birthtimeNs += 1000n; }],
        ["mtime", (st) => { st.mtimeNs += 1000n; }],
        ["ctime", (st) => { st.ctimeNs += 1000n; }],
      ])) {
        docs.length = 0;
        fs.fstatSync = /** @type {any} */ ((/** @type {number} */ fd, /** @type {any} */ o) => {
          const st = origFstat(fd, o);
          if (o?.bigint) mutate(st);
          return st;
        });
        const args = { path: "target.ps1", old_text: "one", new_text: "two" };
        const res = await host.runTool("edit_file", args, { chat, stamp: host.approvalStamp("edit_file", args), reason: null });
        fs.fstatSync = origFstat;
        assert.ok(res.failed && !res.change, field);
        assert.match(res.output, new RegExp(`pre-apply handle: path and handle metadata disagreed: ${field}`));
        assertPrivate(res.output, realTop);
        assert.equal(origRead(target, "utf8"), "TOPSECRET one\r\n");
      }

      // 2b. Genuine stat/read I/O errors fail closed with exact stage + errno.
      for (const [where, code] of /** @type {Array<["stat"|"read", string]>} */ ([["stat", "EACCES"], ["read", "EIO"]])) {
        if (where === "stat") {
          fs.statSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => {
            if (p === target && o?.bigint) throw Object.assign(new Error("denied " + realTop), { code });
            return origStat(p, o);
          });
        } else {
          fs.readFileSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any[]} */ ...a) => {
            if (p === target) throw Object.assign(new Error("io " + realTop), { code });
            return origRead(p, ...a);
          });
        }
        const args = { path: "target.ps1", old_text: "one", new_text: "two" };
        const res = await host.runTool("edit_file", args, { chat, stamp: host.approvalStamp("edit_file", args), reason: null });
        fs.statSync = origStat; fs.readFileSync = origRead;
        assert.ok(res.failed && res.summary === "No edit applied: target.ps1", res.summary);
        assert.match(res.output, new RegExp(`initial stamp: ${where} failed \\(${code}\\)`));
        assertPrivate(res.output, realTop);
      }

      // 2c. Persistent unstable stat-on-read (mtime or ino) refused; one-time SMB cache refresh with identical bytes settles safely.
      for (const mode of ["unstable-mtime", "unstable-ino", "one-time-refresh"]) {
        docs.length = 0;
        fs.writeFileSync(target, "TOPSECRET one\r\n");
        let n = 0;
        fs.statSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => {
          const st = origStat(p, o);
          if (p === target && o?.bigint) {
            n++;
            if (mode === "unstable-mtime") st.mtimeNs += BigInt(n) * 1000n;
            if (mode === "unstable-ino") st.ino += BigInt(n);
            if (mode === "one-time-refresh" && n === 1) st.mtimeNs -= 5000n;
          }
          return st;
        });
        const args = { path: "target.ps1", old_text: "one", new_text: "settled" };
        const res = await host.runTool("edit_file", args, { chat, stamp: host.approvalStamp("edit_file", args), reason: null });
        fs.statSync = origStat;
        if (mode === "one-time-refresh") {
          assert.ok(!res.failed, res.output);
          assert.equal(origRead(target, "utf8"), "TOPSECRET settled\r\n");
        } else {
          assert.ok(res.failed && res.summary === "No edit applied: target.ps1", `${mode}: ${res.summary}`);
          assert.match(res.output, new RegExp(`initial stamp: metadata changed during read: ${mode === "unstable-mtime" ? "mtime" : "ino"}`));
          assertPrivate(res.output, realTop);
        }
      }

      // 2d. Wholly unsupported metadata (zero-ID + NO native anchor at all) MUST refuse; zero-ID WITH native parent anchor allows stable edit and refuses touch.
      docs.length = 0;
      fs.writeFileSync(target, "TOPSECRET old\r\n");
      const zero = (/** @type {any} */ st) => { st.ino = typeof st.ino === "bigint" ? 0n : 0; st.dev = typeof st.dev === "bigint" ? 0n : 0; return st; };
      fs.statSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => zero(origStat(p, o)));
      fs.lstatSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => zero(origLstat(p, o)));
      fs.fstatSync = /** @type {any} */ ((/** @type {number} */ fd, /** @type {any} */ o) => zero(origFstat(fd, o)));
      fs.realpathSync.native = /** @type {any} */ (() => { throw Object.assign(new Error("ENOSYS"), { code: "ENOSYS" }); });
      const zArgs = { path: "target.ps1", old_text: "old", new_text: "new" };
      const zNoAnchor = await host.runTool("edit_file", zArgs, { chat, stamp: host.approvalStamp("edit_file", zArgs), reason: null });
      assert.ok(zNoAnchor.failed && !zNoAnchor.change, zNoAnchor.output);
      assert.match(zNoAnchor.output, /editor sync: no native anchor and zero file ID/);
      assertPrivate(zNoAnchor.output, realTop);
      assert.equal(origRead(target, "utf8"), "TOPSECRET old\r\n");

      // With native parent anchor (leaf-only ENOSYS), stable zero-ID edit succeeds, while timestamp change is refused.
      fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => p === target
        ? (() => { throw Object.assign(new Error("ENOSYS"), { code: "ENOSYS" }); })() : origReal(p));
      const zOk = await host.runTool("edit_file", zArgs, { chat, stamp: host.approvalStamp("edit_file", zArgs), reason: null });
      assert.ok(!zOk.failed, zOk.output);
      assert.equal(origRead(target, "utf8"), "TOPSECRET new\r\n");

      // Timestamp change during pre-apply on zero-ID file -> refused with clear zero-ID diagnostic.
      docs.length = 0;
      const touchDoc = openDoc(target, "TOPSECRET new\r\n");
      const origStatWrap = fs.statSync;
      let seenFreshen = 0;
      fs.statSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ o) => {
        const st = origStatWrap(p, o);
        if (p === target && o?.bigint) {
          seenFreshen++;
          if (seenFreshen <= 2) st.mtimeNs -= 5000n;
        }
        return st;
      });
      const zTouch = await tools.run("edit_file", { path: "target.ps1", old_text: "new", new_text: "newer" }, { chat });
      assert.ok(zTouch.failed && !zTouch.change && !touchDoc.isDirty, zTouch.output);
      assert.match(zTouch.output, /pre-apply: timestamp changed on zero-ID file/);
      assertPrivate(zTouch.output, realTop);

      // 2e. Late external writer (same-size in-place with preserved mtime, replacement, and leaf-fallback) during
      //     post-apply native realpath lookup MUST be caught before save in edit_file and Undo.
      fs.statSync = origStat; fs.lstatSync = origLstat; fs.fstatSync = origFstat;
      for (const mode of ["late", "replace", "fallback-late", "undo-late"]) {
        docs.length = 0;
        const f = path.join(realTop, `${mode}.ps1`);
        fs.writeFileSync(f, 'Write-Output "old"\r\n');
        const fixedTime = new Date(1750840200000);
        fs.utimesSync(f, fixedTime, fixedTime);
        const doc = openDoc(f, 'Write-Output "old"\r\n');
        let injected = false;
        const injectDuringNative = () => {
          fs.realpathSync.native = /** @type {any} */ ((/** @type {any} */ p) => {
            if (typeof p === "string" && p.toLowerCase() === f.toLowerCase()) {
              if (!injected && doc.isDirty) {
                injected = true;
                if (mode === "replace") fs.renameSync(f, f + ".prev");
                fs.writeFileSync(f, 'Write-Output "EXT"\r\n');
                fs.utimesSync(f, fixedTime, fixedTime);
              }
              if (mode === "fallback-late") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            }
            return origReal(p);
          });
        };
        if (mode === "undo-late") {
          fs.realpathSync.native = origReal;
          const edArgs = { path: `${mode}.ps1`, old_text: '"old"', new_text: '"new"' };
          const edited = await host.runTool("edit_file", edArgs, { chat, stamp: host.approvalStamp("edit_file", edArgs), reason: null });
          assert.ok(!edited.failed && !doc.isDirty, edited.output);
          fs.utimesSync(f, fixedTime, fixedTime);
          injectDuringNative();
          await assert.rejects(tools.undo(edited.change), /unsaved changes/);
          fs.realpathSync.native = origReal;
          assert.ok(injected, "writer ran during Undo post-apply realpath");
          assert.equal(doc.isDirty, true);
          assert.equal(origRead(f, "utf8"), 'Write-Output "EXT"\r\n');
        } else {
          injectDuringNative();
          const edArgs = { path: `${mode}.ps1`, old_text: '"old"', new_text: '"new"' };
          const res = await host.runTool("edit_file", edArgs, { chat, stamp: host.approvalStamp("edit_file", edArgs), reason: null });
          fs.realpathSync.native = origReal;
          assert.ok(injected, `${mode}: writer ran during post-apply realpath`);
          assert.ok(res.failed && res.change?.uncertain && doc.isDirty, `${mode}: ${res.summary} | ${res.output}`);
          assert.equal(res.summary, `Check unsaved edit: ${mode}.ps1`);
          assert.equal(origRead(f, "utf8"), 'Write-Output "EXT"\r\n');
          assert.equal(doc.getText(), 'Write-Output "new"\r\n');
        }
      }
    } finally {
      fs.statSync = origStat; fs.lstatSync = origLstat; fs.fstatSync = origFstat; fs.readFileSync = origRead;
      fs.realpathSync.native = origReal; api.getConfiguration = origConfig; api.applyEdit = origApply; done();
    }
  }
});

test("Undo stays bound to the original share destination across unbound panel, reload, batch and forced Undo", { skip: process.platform !== "win32" }, async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { Engine } = require("../src/engine.js");
  const origStat = fs.statSync, origReal = fs.realpathSync.native, origRead = fs.readFileSync, origWrite = fs.writeFileSync;
  const api = vscodeStub.workspace, origConfig = api.getConfiguration, origWindow = vscodeStub.window;
  const FS_PATH_OPS = /^(access|stat|read|write|open|lstat|exists|readdir|realpath|mkdir|unlink|rm|link|symlink|copyFile|rename|opendir|watch|append|utime|lch|ch|truncate|createRead|createWrite)/;
  const FS_TWO_PATH_OPS = /(symlink|rename|copyFile|^link)/;

  for (const form of /** @type {Array<"mapped"|"unc">} */ (["mapped", "unc"])) {
    for (const fail of /** @type {Array<"all"|"leaf">} */ (["all", "leaf"])) {
      const rootA = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-undo-a-")));
      const rootB = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-undo-b-")));
      const storage = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-undo-s-")));
      const nested = path.join("team", "scripts");
      fs.mkdirSync(path.join(rootA, nested), { recursive: true });
      fs.mkdirSync(path.join(rootB, nested), { recursive: true });
      const backingDrive = rootA.slice(0, 2).toLowerCase();
      const virtualRoot = form === "mapped" ? "Z:\\Project" : "\\\\unit.invalid\\stub\\Project";
      const uncRoot = "\\\\unit.invalid\\stub\\Project";
      const shareRoot = "\\\\unit.invalid\\stub";
      let activeBacking = rootA;
      let escaped = 0;

      const normalizeSynthetic = (/** @type {string} */ raw) => {
        let s = raw.trim().replace(/\//g, "\\");
        const ext = /^(?:\\\?\?\\|\\\\[?.]\\)(.*)$/s.exec(s);
        if (ext) {
          if (/^UNC\\/i.test(ext[1])) s = "\\\\" + ext[1].slice(4);
          else if (/^[a-z]:/i.test(ext[1])) s = ext[1];
        }
        return s;
      };
      const isSynthetic = (/** @type {any} */ raw) => {
        if (typeof raw !== "string") return false;
        const s = raw.trim();
        return /^(?:[\\/]{2}|\\\?\?\\)/.test(s) || (/^[a-z]:/i.test(s) && s.slice(0, 2).toLowerCase() !== backingDrive);
      };
      const mapToBacking = (/** @type {string} */ raw) => {
        const norm = normalizeSynthetic(raw), low = norm.toLowerCase();
        for (const pre of [virtualRoot, uncRoot]) {
          const pLow = pre.toLowerCase();
          if (low === pLow || low.startsWith(pLow + "\\")) return activeBacking + norm.slice(pre.length);
        }
        return null;
      };
      const isSyntheticRoot = (/** @type {string} */ raw) => {
        const low = normalizeSynthetic(raw).toLowerCase().replace(/\\+$/, "");
        return low === "z:" || low === shareRoot;
      };

      /** @type {Array<[any, string, any, any]>} */
      const savedFs = [];
      const guardOs = (/** @type {string} */ k, /** @type {any} */ arg) => {
        if (typeof arg === "number" || arg == null) return;
        const text = arg instanceof URL ? require("node:url").fileURLToPath(arg) : String(arg);
        if (isSynthetic(text)) { escaped++; throw new Error(`Synthetic path escaped (${k}): ${text}`); }
      };

      try {
        docs.length = 0;
        hooks.stat = null;
        for (const mod of [fs, fs.promises]) {
          for (const key of Object.keys(mod)) {
            if (!FS_PATH_OPS.test(key) || typeof (/** @type {any} */ (mod))[key] !== "function") continue;
            const origFn = /** @type {any} */ (mod)[key], origNative = origFn.native;
            savedFs.push([mod, key, origFn, origNative]);
            const handleNative = (/** @type {string} */ raw) => {
              const mapped = mapToBacking(raw);
              if (mapped !== null) {
                const isLeaf = origStat(mapped).isFile();
                if (fail === "all" || (fail === "leaf" && isLeaf)) {
                  throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
                }
                return uncRoot + mapped.slice(activeBacking.length);
              }
              if (isSyntheticRoot(raw)) {
                if (fail === "all") throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
                return shareRoot + "\\";
              }
              escaped++;
              throw new Error(`Unexpected synthetic fallthrough (${key}): ${raw}`);
            };
            /** @param {any[]} args */
            const wrapped = function (...args) {
              if (key === "realpathSync" || (mod === fs.promises && key === "realpath")) {
                if (typeof args[0] === "string" && isSynthetic(args[0])) {
                  try {
                    const out = handleNative(args[0]);
                    return mod === fs.promises ? Promise.resolve(out) : out;
                  } catch (e) {
                    return mod === fs.promises ? Promise.reject(e) : (() => { throw e; })();
                  }
                }
                guardOs(key, args[0]);
                return origFn.apply(this, args);
              }
              if (typeof args[0] === "string" && isSynthetic(args[0])) {
                const mapped = mapToBacking(args[0]);
                if (mapped !== null) args[0] = mapped;
                else if (isSyntheticRoot(args[0])) {
                  if (key === "existsSync") return true;
                  const err = Object.assign(new Error("EINVAL"), { code: "EINVAL" });
                  return mod === fs.promises ? Promise.reject(err) : (() => { throw err; })();
                } else {
                  escaped++;
                  throw new Error(`Unexpected synthetic fallthrough (${key}): ${args[0]}`);
                }
              }
              if (FS_TWO_PATH_OPS.test(key) && typeof args[1] === "string" && isSynthetic(args[1])) {
                const mapped = mapToBacking(args[1]);
                if (mapped === null) { escaped++; throw new Error(`Unexpected synthetic second path (${key}): ${args[1]}`); }
                args[1] = mapped;
              }
              guardOs(key, args[0]);
              if (FS_TWO_PATH_OPS.test(key)) guardOs(key, args[1]);
              return origFn.apply(this, args);
            };
            if (origNative) {
              /** @param {any[]} args */
              wrapped.native = function (...args) {
                if (typeof args[0] === "string" && isSynthetic(args[0])) return handleNative(args[0]);
                guardOs(key + ".native", args[0]);
                return origNative.apply(this, args);
              };
            }
            /** @type {any} */ (mod)[key] = wrapped;
          }
        }

        api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ f) => k === "readOnly" ? false : f });
        const top = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: storage }, subscriptions: [] }), { waits: QUICK });
        top.roots = () => [virtualRoot];
        /** @type {any} */ (top)._pruned = Date.now();
        top.problemsAfter = async () => ({ text: "", summary: "" });
        top.useFolder(nested);
        const bound = top.forChat({ folder: nested });
        const c = Engine.newChat();
        c.folder = nested;

        const fileA = path.join(rootA, nested, "file.ps1");
        const fileB = path.join(rootB, nested, "file.ps1");
        origWrite(fileA, 'Write-Output "old"\r\n');
        const createdA = path.join(rootA, nested, "new.ps1");
        const createdB = path.join(rootB, nested, "new.ps1");

        // Edit existing file AND create new file through bound forChat tools.
        const unboundPanel = Object.assign(Object.create(SolderPanel.prototype), {
          tools: top, chat: c, pathLock: new PathLock(), previewRootsFor: () => [],
          preview: { onFileChanged: async () => false }, isChatBusy: () => false,
          post() {}, store: { save: async () => {} }, _itemsGen: 0, runs: new Map(),
        });
        const h = unboundPanel.host({ tools: bound, id: c.id, chat: c, interactive: false });
        const editArgs = { path: "file.ps1", old_text: '"old"', new_text: '"new"' };
        const edited = await h.runTool("edit_file", editArgs, { chat: c, stamp: h.approvalStamp("edit_file", editArgs), reason: null });
        assert.ok(!edited.failed && edited.change, edited.output);
        const createArgs = { path: "new.ps1", content: 'Write-Output "created"\r\n' };
        const created = await h.runTool("write_file", createArgs, { chat: c, stamp: h.approvalStamp("write_file", createArgs), reason: null });
        assert.ok(!created.failed && created.change, created.output);

        // Anchor is compact and privacy-safe (depth + sha256 hex only, no raw paths or IDs).
        assert.equal(typeof edited.change.anchor?.depth, "number");
        assert.match(String(edited.change.anchor?.digest), /^[0-9a-f]{64}$/);
        assert.deepEqual(Object.keys(edited.change.anchor).sort(), ["depth", "digest"]);

        // Simulate reload: fresh JSON-cloned chat + fresh unbound panel.tools, closed docs.
        const reloadedChat = JSON.parse(JSON.stringify({
          id: c.id, folder: nested,
          messages: [
            { role: "user", content: "edit" },
            { role: "tool", tool_call_id: "t1", content: "ok", meta: { change: edited.change, summary: edited.summary, undone: false } },
            { role: "tool", tool_call_id: "t2", content: "ok", meta: { change: created.change, summary: created.summary, undone: false } },
          ],
        }));
        const reloadedPanel = Object.assign(Object.create(SolderPanel.prototype), {
          tools: top, chat: reloadedChat, pathLock: new PathLock(), previewRootsFor: () => [],
          preview: { onFileChanged: async () => false }, isChatBusy: () => false,
          post() {}, store: { save: async () => {} }, _itemsGen: 0, runs: new Map(),
        });

        // Remap same drive/UNC spelling to B with identical saved bytes but distinct root & dir IDs.
        docs.length = 0;
        origWrite(fileB, 'Write-Output "new"\r\n');
        origWrite(createdB, 'Write-Output "created"\r\n');
        activeBacking = rootB;

        assert.equal(top.redirected(reloadedChat.messages[1].meta.change), true, `${form}/${fail}: redirected on edit`);
        assert.equal(top.undoStatus(reloadedChat.messages[1].meta.change), "changed", `${form}/${fail}: undoStatus on edit`);
        assert.equal(top.redirected(reloadedChat.messages[2].meta.change), true, `${form}/${fail}: redirected on create`);

        // Unbound step Undo, forced step Undo, and batch Undo all MUST refuse without touching B.
        let prompts = 0;
        vscodeStub.window = { showWarningMessage: async () => { prompts++; return "Undo anyway"; } };
        await assert.rejects(reloadedPanel.undo("t1"), /points somewhere else/);
        assert.equal(prompts, 1);
        assert.equal(reloadedChat.messages[1].meta.undone, false);
        assert.equal(origRead(fileB, "utf8"), 'Write-Output "new"\r\n');

        const warnings = [];
        vscodeStub.window = { showWarningMessage: async (/** @type {string} */ msg) => { warnings.push(msg); return "Undo all anyway"; } };
        await reloadedPanel.undoTask(0);
        assert.ok(warnings.some((w) => /Solder undid 0 of 2 changes, then stopped:.*points somewhere else/.test(w)), JSON.stringify(warnings));
        assert.equal(reloadedChat.messages[1].meta.undone, false);
        assert.equal(reloadedChat.messages[2].meta.undone, false);
        assert.equal(origRead(fileB, "utf8"), 'Write-Output "new"\r\n');
        assert.equal(origRead(createdB, "utf8"), 'Write-Output "created"\r\n');
        await assert.rejects(top.undo(reloadedChat.messages[1].meta.change, { force: true }), /points somewhere else/);

        // Back on original share A: ordinary step Undo and older records without anchor work cleanly.
        activeBacking = rootA;
        docs.length = 0;
        assert.equal(top.redirected(reloadedChat.messages[1].meta.change), false, `${form}/${fail}: not redirected on A`);
        assert.equal(top.undoStatus(reloadedChat.messages[1].meta.change), "", `${form}/${fail}: clean status on A`);
        await reloadedPanel.undo("t1");
        assert.equal(reloadedChat.messages[1].meta.undone, true);
        assert.equal(origRead(fileA, "utf8"), 'Write-Output "old"\r\n');

        // Legacy change without anchor field remains compatible.
        const legacyChange = { ...edited.change };
        delete legacyChange.anchor;
        assert.equal(top.redirected(legacyChange), false);
        assert.equal(escaped, 0, `${form}/${fail}: zero synthetic paths escaped to OS`);
      } finally {
        for (const [mod, key, origFn, origNative] of savedFs.reverse()) {
          if (origNative) origFn.native = origNative;
          /** @type {any} */ (mod)[key] = origFn;
        }
        api.getConfiguration = origConfig;
        vscodeStub.window = origWindow;
        fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        fs.rmSync(rootB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        fs.rmSync(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }
});

test("native realpath ENOENT on mapped and UNC nested paths (../ and ./, consistent and transient) recovers safely without weakening deletion or remap guards", { skip: process.platform !== "win32" }, async () => {
  const { SolderPanel } = require("../src/panel.js");
  const { PathLock } = require("../src/runs.js");
  const { Engine } = require("../src/engine.js");
  const origStat = fs.statSync, origReal = fs.realpathSync.native, origRead = fs.readFileSync, origWrite = fs.writeFileSync;
  const api = vscodeStub.workspace, origConfig = api.getConfiguration, origWindow = vscodeStub.window;
  const FS_PATH_OPS = /^(access|stat|read|write|open|lstat|exists|readdir|realpath|mkdir|unlink|rm|link|symlink|copyFile|rename|opendir|watch|append|utime|lch|ch|truncate|createRead|createWrite)/;
  const FS_TWO_PATH_OPS = /(symlink|rename|copyFile|^link)/;

  for (const form of /** @type {Array<"mapped"|"unc">} */ (["mapped", "unc"])) {
    for (const pattern of /** @type {Array<"leaf"|"all"|"transient-odd"|"transient-even">} */ (["leaf", "all", "transient-odd", "transient-even"])) {
      const rootA = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-enoent-a-")));
      const rootB = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-enoent-b-")));
      const storage = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-enoent-s-")));
      const nested = "nested";
      fs.mkdirSync(path.join(rootA, nested), { recursive: true });
      fs.mkdirSync(path.join(rootB, nested), { recursive: true });
      const backingDrive = rootA.slice(0, 2).toLowerCase();
      const virtualRoot = form === "mapped" ? "Z:\\proj" : "\\\\unit.invalid\\stub\\proj";
      const uncRoot = "\\\\unit.invalid\\stub\\proj";
      const shareRoot = "\\\\unit.invalid\\stub";
      let activeBacking = rootA;
      let leafCall = 0;
      let escaped = 0;

      const normalizeSynthetic = (/** @type {string} */ raw) => {
        let s = raw.trim().replace(/\//g, "\\");
        const ext = /^(?:\\\?\?\\|\\\\[?.]\\)(.*)$/s.exec(s);
        if (ext) {
          if (/^UNC\\/i.test(ext[1])) s = "\\\\" + ext[1].slice(4);
          else if (/^[a-z]:/i.test(ext[1])) s = ext[1];
        }
        return s;
      };
      const isSynthetic = (/** @type {any} */ raw) => {
        if (typeof raw !== "string") return false;
        const s = raw.trim();
        return /^(?:[\\/]{2}|\\\?\?\\)/.test(s) || (/^[a-z]:/i.test(s) && s.slice(0, 2).toLowerCase() !== backingDrive);
      };
      const mapToBacking = (/** @type {string} */ raw) => {
        const norm = normalizeSynthetic(raw), low = norm.toLowerCase();
        for (const pre of [virtualRoot, uncRoot]) {
          const pLow = pre.toLowerCase();
          if (low === pLow || low.startsWith(pLow + "\\")) return activeBacking + norm.slice(pre.length);
        }
        return null;
      };
      const isSyntheticRoot = (/** @type {string} */ raw) => {
        const low = normalizeSynthetic(raw).toLowerCase().replace(/\\+$/, "");
        return low === "z:" || low === shareRoot;
      };
      const isOutsideProbe = (/** @type {string} */ raw) => {
        const low = normalizeSynthetic(raw).toLowerCase();
        return low === "z:\\outside.ps1" || low === `${shareRoot}\\outside.ps1`;
      };

      /** @type {Array<[any, string, any, any]>} */
      const savedFs = [];
      const guardOs = (/** @type {string} */ k, /** @type {any} */ arg) => {
        if (typeof arg === "number" || arg == null) return;
        const text = arg instanceof URL ? require("node:url").fileURLToPath(arg) : String(arg);
        if (isSynthetic(text)) { escaped++; throw new Error(`Synthetic path escaped (${k}): ${text}`); }
      };

      try {
        docs.length = 0;
        hooks.stat = null;
        for (const mod of [fs, fs.promises]) {
          for (const key of Object.keys(mod)) {
            if (!FS_PATH_OPS.test(key) || typeof (/** @type {any} */ (mod))[key] !== "function") continue;
            const origFn = /** @type {any} */ (mod)[key], origNative = origFn.native;
            savedFs.push([mod, key, origFn, origNative]);
            const handleNative = (/** @type {string} */ raw) => {
              const mapped = mapToBacking(raw);
              if (mapped !== null) {
                const st = origStat(mapped);
                const isLeaf = st.isFile();
                if (pattern === "all") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                if (isLeaf) {
                  leafCall++;
                  if (pattern === "leaf"
                    || (pattern === "transient-odd" && leafCall % 2 === 1)
                    || (pattern === "transient-even" && leafCall % 2 === 0)) {
                    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                  }
                }
                return uncRoot + mapped.slice(activeBacking.length);
              }
              if (isSyntheticRoot(raw) || isOutsideProbe(raw)) {
                if (pattern === "all" || isOutsideProbe(raw)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                return shareRoot + "\\";
              }
              escaped++;
              throw new Error(`Unexpected synthetic fallthrough (${key}): ${raw}`);
            };
            /** @param {any[]} args */
            const wrapped = function (...args) {
              if (key === "realpathSync" || (mod === fs.promises && key === "realpath")) {
                if (typeof args[0] === "string" && isSynthetic(args[0])) {
                  try {
                    const out = handleNative(args[0]);
                    return mod === fs.promises ? Promise.resolve(out) : out;
                  } catch (e) {
                    return mod === fs.promises ? Promise.reject(e) : (() => { throw e; })();
                  }
                }
                guardOs(key, args[0]);
                return origFn.apply(this, args);
              }
              if (typeof args[0] === "string" && isSynthetic(args[0])) {
                const mapped = mapToBacking(args[0]);
                if (mapped !== null) args[0] = mapped;
                else if (isSyntheticRoot(args[0]) || isOutsideProbe(args[0])) {
                  if (key === "existsSync") return isSyntheticRoot(args[0]);
                  if (key === "lstatSync" && args[1]?.throwIfNoEntry === false && isOutsideProbe(args[0])) return undefined;
                  const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                  return mod === fs.promises ? Promise.reject(err) : (() => { throw err; })();
                } else {
                  escaped++;
                  throw new Error(`Unexpected synthetic fallthrough (${key}): ${args[0]}`);
                }
              }
              if (FS_TWO_PATH_OPS.test(key) && typeof args[1] === "string" && isSynthetic(args[1])) {
                const mapped = mapToBacking(args[1]);
                if (mapped === null) { escaped++; throw new Error(`Unexpected synthetic second path (${key}): ${args[1]}`); }
                args[1] = mapped;
              }
              guardOs(key, args[0]);
              if (FS_TWO_PATH_OPS.test(key)) guardOs(key, args[1]);
              return origFn.apply(this, args);
            };
            if (origNative) {
              /** @param {any[]} args */
              wrapped.native = function (...args) {
                if (typeof args[0] === "string" && isSynthetic(args[0])) return handleNative(args[0]);
                guardOs(key + ".native", args[0]);
                return origNative.apply(this, args);
              };
            }
            /** @type {any} */ (mod)[key] = wrapped;
          }
        }

        api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ f) => k === "readOnly" ? false : f });
        const top = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: storage }, subscriptions: [] }), { waits: QUICK });
        top.roots = () => [virtualRoot];
        /** @type {any} */ (top)._pruned = Date.now();
        top.problemsAfter = async () => ({ text: "", summary: "" });
        top.useFolder(nested);
        const bound = top.forChat({ folder: nested });
        const c = Engine.newChat();
        c.folder = nested;
        const panel = Object.assign(Object.create(SolderPanel.prototype), {
          tools: top, chat: c, pathLock: new PathLock(), previewRootsFor: () => [],
          preview: { onFileChanged: async () => false }, isChatBusy: () => false,
          post() {}, store: { save: async () => {} }, _itemsGen: 0, runs: new Map(),
        });
        const host = panel.host({ tools: bound, id: c.id, chat: c, interactive: false });

        // Existing ../test-script.ps1 (parent folder inside workspace) and ./local.ps1 (nested folder) with UTF-8 BOM + CRLF.
        const parentScript = path.join(rootA, "test-script.ps1");
        const localScript = path.join(rootA, nested, "local.ps1");
        origWrite(parentScript, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Write-Output "v1"\r\n')]));
        origWrite(localScript, 'Write-Output "nested-1"\r\n');

        // Outside-workspace ../../outside.ps1 must NOT gain free rights (requires approval on mapped, network refused on UNC outside root).
        if (form === "mapped") {
          assert.match(String(host.needsApproval("edit_file", { path: "../../outside.ps1", old_text: "a", new_text: "b" })), /outside the workspace/);
        } else {
          assert.throws(() => bound.resolve("../../outside.ps1"), /Network paths/);
        }

        // Edit ../test-script.ps1, overwrite ./local.ps1, create ./created.ps1 -> edit ./created.ps1, and verify Undo.
        const edParent = { path: "../test-script.ps1", old_text: '"v1"', new_text: '"v2"' };
        const r1 = await host.runTool("edit_file", edParent, { chat: c, stamp: host.approvalStamp("edit_file", edParent), reason: null });
        assert.ok(!r1.failed && r1.change, `${form}/${pattern} ../test-script.ps1: ${r1.summary} | ${r1.output}`);
        assert.match(origRead(parentScript, "utf8"), /"v2"/);

        const wrLocal = { path: "./local.ps1", content: 'Write-Output "nested-2"\r\n' };
        const r2 = await host.runTool("write_file", wrLocal, { chat: c, stamp: host.approvalStamp("write_file", wrLocal), reason: null });
        assert.ok(!r2.failed && r2.change, `${form}/${pattern} ./local.ps1: ${r2.summary} | ${r2.output}`);
        assert.equal(origRead(localScript, "utf8").replace(/\r\n/g, "\n"), 'Write-Output "nested-2"\n');

        const crArgs = { path: "./created.ps1", content: 'Write-Output "c1"\r\n' };
        const r3 = await host.runTool("write_file", crArgs, { chat: c, stamp: host.approvalStamp("write_file", crArgs), reason: null });
        assert.ok(!r3.failed && r3.change?.created, `${form}/${pattern} create: ${r3.output}`);
        const edCr = { path: "./created.ps1", old_text: '"c1"', new_text: '"c2"' };
        const r4 = await host.runTool("edit_file", edCr, { chat: c, stamp: host.approvalStamp("edit_file", edCr), reason: null });
        assert.ok(!r4.failed && r4.change, `${form}/${pattern} edit created: ${r4.output}`);
        assert.equal(origRead(path.join(rootA, nested, "created.ps1"), "utf8"), 'Write-Output "c2"\r\n');

        // Persistent remap to B under all-ENOENT or leaf-ENOENT must catch Undo for BOTH edited and newly created files.
        if (pattern === "all" || pattern === "leaf") {
          const parentScriptB = path.join(rootB, "test-script.ps1");
          const createdB = path.join(rootB, nested, "created.ps1");
          origWrite(parentScriptB, origRead(parentScript));
          origWrite(createdB, origRead(path.join(rootA, nested, "created.ps1")));
          assert.ok(r3.change.anchor && typeof r3.change.anchor.digest === "string", `${form}/${pattern}: created file recorded Undo anchor`);
          activeBacking = rootB;
          assert.equal(top.redirected(r1.change), true, `${form}/${pattern}: remap caught on ../test-script.ps1`);
          assert.equal(top.undoStatus(r1.change), "changed");
          await assert.rejects(top.undo(r1.change, { force: true }), /points somewhere else/);
          assert.equal(top.redirected(r3.change), true, `${form}/${pattern}: remap caught on created ./created.ps1`);
          assert.equal(top.undoStatus(r3.change), "changed");
          await assert.rejects(top.undo(r3.change, { force: true }), /points somewhere else/);
          assert.equal(origRead(createdB, "utf8"), 'Write-Output "c2"\r\n', `${form}/${pattern}: createdB preserved`);
          activeBacking = rootA;
        }
        await top.undo(r1.change);
        assert.match(origRead(parentScript, "utf8"), /"v1"/);
        assert.equal(escaped, 0, `${form}/${pattern}: zero synthetic paths escaped to OS`);
      } finally {
        for (const [mod, key, origFn, origNative] of savedFs.reverse()) {
          if (origNative) origFn.native = origNative;
          /** @type {any} */ (mod)[key] = origFn;
        }
        api.getConfiguration = origConfig;
        vscodeStub.window = origWindow;
        fs.rmSync(rootA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        fs.rmSync(rootB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        fs.rmSync(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }
});

test("mixed anchor-plain recovery proves before handle read and stale birthtimeNs settles", async () => {
  if (process.platform !== "win32") return;
  const origStat = fs.statSync, origReal = fs.realpathSync.native, origRead = fs.readFileSync, origWrite = fs.writeFileSync;
  const api = vscodeStub.workspace;
  const origConfig = api.getConfiguration, origWindow = vscodeStub.window;
  const ws = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-recov-")));
  const storage = origReal(fs.mkdtempSync(path.join(os.tmpdir(), "solder-recov-s-")));
  const fixedTime = new Date(1750840200000);
  const oldText = 'Write-Output "old"\r\n';
  const nextText = 'Write-Output "new"\r\n';
  const extText = 'Write-Output "EXT"\r\n';
  let fsDuringSameRev = 0;

  try {
    api.getConfiguration = () => ({ get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? false : d });
    vscodeStub.window = { ...origWindow, visibleTextEditors: [], activeTextEditor: undefined };
    const top = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: storage }, subscriptions: [] }), { waits: QUICK });
    top.roots = () => [ws];
    /** @type {any} */ (top)._pruned = Date.now();
    top.problemsAfter = async () => ({ text: "", summary: "" });
    const { SolderPanel } = require("../src/panel.js");
    const { PathLock } = require("../src/runs.js");
    const { Engine } = require("../src/engine.js");

    // 1. Mixed anchor-plain -> native recovery on dirty editor: clean passes, late EXT write during
    // leaf lookup OR provePlainMatches root lookup is caught before save, and native -> anchor-plain refuses.
    for (const lane of /** @type {Array<"tool"|"assist">} */ (["tool", "assist"])) {
      for (const when of /** @type {Array<"none"|"beforeHandle"|"reconcile"|"downgrade">} */ (["none", "beforeHandle", "reconcile", "downgrade"])) {
        docs.length = 0;
        hooks.stat = null;
        const name = `mix-${lane}-${when}.ps1`;
        const full = path.join(ws, name);
        origWrite(full, oldText);
        fs.utimesSync(full, fixedTime, fixedTime);
        const init = origStat(full, { bigint: true });
        openDoc(full, oldText);
        let injected = 0;
        const fullLow = full.toLowerCase(), wsLow = ws.toLowerCase();

        fs.realpathSync.native = (/** @type {any} */ p) => {
          const stack = new Error().stack || "";
          if (stack.includes("sameRevisionIdentity")) fsDuringSameRev++;
          const low = String(p).toLowerCase();
          const dirty = !!docs[0]?.isDirty;
          if (when === "downgrade") {
            if (dirty && (low === fullLow || low === wsLow)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            return origReal(p);
          }
          if (low === fullLow) {
            if (dirty) {
              if (when === "beforeHandle" && !injected) {
                injected++;
                origWrite(full, extText);
                fs.utimesSync(full, fixedTime, fixedTime);
              }
              return origReal(p);
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          if (low === wsLow) {
            if (dirty && stack.includes("provePlainMatches")) {
              if (when === "reconcile" && !injected) {
                injected++;
                origWrite(full, extText);
                fs.utimesSync(full, fixedTime, fixedTime);
              }
              return origReal(p);
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          return origReal(p);
        };

        const c = Engine.newChat();
        const panel = Object.assign(Object.create(SolderPanel.prototype), {
          tools: top, chat: c, pathLock: new PathLock(), previewRootsFor: () => [],
          preview: { onFileChanged: async () => false }, isChatBusy: () => false,
          post() {}, store: { save: async () => {} }, _itemsGen: 0, runs: new Map(),
        });
        const host = panel.host({ tools: top, id: c.id, chat: c, interactive: false });
        const script = lane === "tool"
          ? [{ calls: [{ id: "m1", name: "edit_file", arguments: JSON.stringify({ path: name, old_text: '"old"', new_text: '"new"' }) }] }, { content: "Done." }]
          : [{ content: "```tool\n" + JSON.stringify({ tool: "edit_file", path: name, old_text: '"old"', new_text: '"new"' }) + "\n```" }, { content: "Done." }];
        const eng = new Engine({
          client: { async reply() { return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...(script.shift() || { content: "Done." }) }; } },
          host: { ...host, askApproval: async () => { throw new Error("unexpected approval"); }, systemPrompt: async () => "sys", assistContext: async () => ({ workspace: ws }), save: async () => {} },
          retryDelays: [0, 0],
          settings: () => ({ model: "model-a", assistModels: lane === "assist" ? ["model-a"] : [], compactAt: 100_000, maxRounds: 4 }),
          onEvent: () => {},
        });
        await eng.ask(c, "edit");
        fs.realpathSync.native = origReal;
        const step = c.messages.find((m) => m.role === "tool");
        const disk = origRead(full, "utf8");
        if (when === "none") {
          assert.equal(disk, nextText, `${lane}/none saved`);
          assert.equal(docs[0]?.isDirty, false);
        } else if (when === "downgrade") {
          assert.equal(disk, oldText, `${lane}/downgrade preserved original`);
          assert.equal(docs[0]?.isDirty, true);
          assert.equal(step?.meta?.summary, `Check unsaved edit: ${name}`);
        } else {
          assert.equal(injected, 1, `${lane}/${when} injected`);
          const afterSt = origStat(full, { bigint: true });
          assert.equal(afterSt.ino, init.ino);
          assert.equal(afterSt.size, init.size);
          assert.equal(afterSt.mtimeNs, init.mtimeNs);
          assert.equal(disk, extText, `${lane}/${when} preserved EXT`);
          assert.equal(docs[0]?.isDirty, true, `${lane}/${when} left dirty`);
          assert.equal(step?.meta?.summary, `Check unsaved edit: ${name}`);
          assert.equal(step?.meta?.change?.uncertain, true);
        }
      }
    }
    assert.equal(fsDuringSameRev, 0, "sameRevisionIdentity must perform zero filesystem calls");

    // 2. One stale birthtimeNs on first BigInt statSync settles cleanly when path and bytes are stable.
    docs.length = 0;
    const birthFile = path.join(ws, "birth-refresh.ps1");
    origWrite(birthFile, oldText);
    openDoc(birthFile, oldText);
    let birthStale = true;
    fs.statSync = /** @type {any} */ ((/** @type {any} */ p, /** @type {any} */ opts) => {
      const st = origStat(p, opts);
      if (birthStale && opts?.bigint && String(p).toLowerCase() === birthFile.toLowerCase()) {
        birthStale = false;
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { birthtimeNs: st.birthtimeNs - 5_000_000_000n });
      }
      return st;
    });
    const c2 = Engine.newChat();
    const panel2 = Object.assign(Object.create(SolderPanel.prototype), {
      tools: top, chat: c2, pathLock: new PathLock(), previewRootsFor: () => [],
      preview: { onFileChanged: async () => false }, isChatBusy: () => false,
      post() {}, store: { save: async () => {} }, _itemsGen: 0, runs: new Map(),
    });
    const host2 = panel2.host({ tools: top, id: c2.id, chat: c2, interactive: false });
    const bArgs = { path: "birth-refresh.ps1", old_text: '"old"', new_text: '"new"' };
    const bRes = await host2.runTool("edit_file", bArgs, { chat: c2, stamp: host2.approvalStamp("edit_file", bArgs), reason: null });
    fs.statSync = origStat;
    assert.ok(!bRes.failed && bRes.change, `birthRefresh settled: ${bRes.summary} | ${bRes.output}`);
    assert.equal(origRead(birthFile, "utf8"), nextText);
  } finally {
    fs.statSync = origStat;
    fs.realpathSync.native = origReal;
    api.getConfiguration = origConfig;
    vscodeStub.window = origWindow;
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
