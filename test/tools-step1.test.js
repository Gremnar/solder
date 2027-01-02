// @ts-check
"use strict";
// src/tools.js: backups that never share a name, whole-name matches for $variables and hyphenated names, search
// in one file or folder (an attached file outside the workspace) and files_only, and the problems check after a
// change: a closed file checked in a background tab, a note where nothing checks a kind of file, write_file in a
// reply's grouped check. A stand-in for the vscode module with documents, tabs and diagnostics.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const uriOf = (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file", toString: () => "file:" + fsPath.toLowerCase() });
const LANGUAGES = /** @type {Record<string, string>} */ ({ ".ts": "typescript", ".js": "javascript", ".ps1": "powershell", ".md": "markdown", ".txt": "plaintext", ".log": "log", ".st": "plaintext" });
/** @type {any[]} the open documents */
const docs = [];
/** @type {any[]} the editor tabs */
const tabs = [];
/** @type {string[]} files opened in a tab by Solder (vscode.open) */
const opened = [];
/** @type {Map<string, any[]>} diagnostics by file (lower case) */
const diagnostics = new Map();
/** @type {Set<(event: any) => void>} */
const listeners = new Set();
/** A language server, as the tests want it: what happens when a file opens in a tab, or is saved. */
const hooks = { /** @type {((full: string) => void) | null} */ onTab: null, /** @type {((full: string) => void) | null} */ onSave: null,
  /** @type {(() => void) | null} */ onGet: null };
const same = (/** @type {any} */ a, /** @type {string} */ b) => a.fsPath.toLowerCase() === b.toLowerCase();
class Range { constructor(/** @type {number} */ start, /** @type {number} */ end) { this.start = start; this.end = end; } }
class Position { constructor(/** @type {number} */ line, /** @type {number} */ character) { this.line = line; this.character = character; } }
class WorkspaceEdit {
  constructor() { /** @type {any[]} */ this.ops = []; }
  replace(/** @type {any} */ uri, /** @type {Range} */ range, /** @type {string} */ text) { this.ops.push({ kind: "replace", uri, range, text }); }
  createFile(/** @type {any} */ uri, /** @type {any} */ options) { this.ops.push({ kind: "create", uri, options }); }
}
/** @param {string} full */
function openDoc(full) {
  const doc = {
    uri: uriOf(full), languageId: LANGUAGES[path.extname(full).toLowerCase()] ?? "plaintext", isDirty: false, eol: 1, text: fs.readFileSync(full, "utf8"),
    get lineCount() { return this.text.split("\n").length; },
    getText() { return this.text; },
    lineAt(/** @type {number} */ i) { return { text: this.text.split("\n")[i] }; },
    positionAt(/** @type {number} */ offset) { return offset; },
    async save() { fs.writeFileSync(full, this.text); this.isDirty = false; setTimeout(() => hooks.onSave?.(full), 10); return true; },
  };
  docs.push(doc);
  return doc;
}
/** A language server reports the file's problems (an empty list too). @param {string} full @param {string[]} errors */
function report(full, errors) {
  diagnostics.set(full.toLowerCase(), errors.map((message, line) => ({ severity: 0, message, source: "ts", range: { start: { line, character: 0 } } })));
  for (const listener of [...listeners]) listener({ uris: [uriOf(full)] });
}
const vscodeStub = {
  Uri: { file: uriOf }, Position, Range, WorkspaceEdit,
  FileType: { File: 1, Directory: 2 }, EndOfLine: { LF: 1, CRLF: 2 }, DiagnosticSeverity: { Error: 0, Warning: 1 }, env: { appRoot: "" },
  RelativePattern: class { constructor(/** @type {string} */ base, /** @type {string} */ pattern) { this.base = base; this.pattern = pattern; } },
  languages: {
    onDidChangeDiagnostics: (/** @type {any} */ listener) => { listeners.add(listener); return { dispose() { listeners.delete(listener); } }; },
    getDiagnostics: (/** @type {any} */ uri) => { hooks.onGet?.(); return diagnostics.get(uri.fsPath.toLowerCase()) ?? []; },
  },
  window: {
    activeTextEditor: undefined,
    tabGroups: {
      all: [{ tabs }],
      close: async (/** @type {any[]} */ list) => { for (const tab of list) tabs.splice(tabs.indexOf(tab), 1); },
    },
  },
  commands: {
    executeCommand: async (/** @type {string} */ id, /** @type {any} */ uri) => {
      if (id !== "vscode.open") return undefined;
      tabs.push({ input: { uri: uriOf(uri.fsPath) }, isDirty: false });
      opened.push(uri.fsPath);
      setTimeout(() => hooks.onTab?.(uri.fsPath), 10);
      return undefined;
    },
  },
  workspace: {
    textDocuments: docs,
    getConfiguration: () => ({ get: (/** @type {string} */ _key, /** @type {any} */ fallback) => fallback }),
    fs: {
      stat: async (/** @type {any} */ uri) => {
        let st;
        try { st = fs.statSync(uri.fsPath); } catch { throw Object.assign(new Error("no file"), { code: "FileNotFound" }); }
        return { type: st.isDirectory() ? 2 : 1, size: st.size };
      },
      writeFile: async (/** @type {any} */ uri, /** @type {Buffer} */ bytes) => fs.writeFileSync(uri.fsPath, bytes),
      createDirectory: async (/** @type {any} */ uri) => { fs.mkdirSync(uri.fsPath, { recursive: true }); },
      delete: async (/** @type {any} */ uri) => { fs.rmSync(uri.fsPath, { recursive: true, force: true }); },
      rename: async (/** @type {any} */ from, /** @type {any} */ to) => { fs.renameSync(from.fsPath, to.fsPath); },
    },
    findFiles: async () => [],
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
const { WorkspaceTools, positionOf } = require("../src/tools.js");
const { RESULTS, TOOLS, CONTEXT } = require("../src/prompt.js");

/** Short diagnostics waits: the stand-ins report within 10 ms. Tests about the waits themselves use the real ones. */
const QUICK = { edit: 100, short: 100, problems: 100, cold: 100, unknown: 100, settle: 20 };

/** A workspace in a new folder, nothing open, and a folder outside it (where pastes are kept). Its diagnostics waits are
 * short unless a test about timing asks for the real ones (`{}`). */
function workspace(/** @type {string} */ name, waits = QUICK) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), `solder-${name}-`));
  const ws = path.join(top, "ws");
  const outside = path.join(top, "pastes");
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, ".store") }, subscriptions: [] }), { waits });
  tools.roots = () => [ws];
  /** @type {any} */ (tools)._pruned = Date.now(); // no pruning timer left running
  docs.length = 0;
  tabs.length = 0;
  opened.length = 0;
  diagnostics.clear();
  hooks.onTab = null;
  hooks.onSave = null;
  hooks.onGet = null;
  return { top, ws, outside, tools, done: () => fs.rmSync(top, { recursive: true, force: true }) };
}
const chat = { id: "c1", messages: [{ role: "user", content: "go" }] };

/** VS Code's own ripgrep, when VS Code is installed where it usually is. */
function findRipgrep() {
  const homes = [path.join(process.env.LOCALAPPDATA || "", "Programs", "Microsoft VS Code"), path.join(process.env.ProgramFiles || "", "Microsoft VS Code")];
  const exe = process.platform === "win32" ? "rg.exe" : "rg";
  for (const home of homes) {
    let entries = [];
    try { entries = fs.readdirSync(home); } catch { continue; }
    for (const name of ["", ...entries]) {
      for (const rel of [
        path.join("resources", "app", "node_modules.asar.unpacked", "@vscode", "ripgrep-universal", "bin", `${process.platform}-${process.arch}`, exe),
        path.join("resources", "app", "node_modules.asar.unpacked", "@vscode", "ripgrep", "bin", exe),
        path.join("resources", "app", "node_modules", "@vscode", "ripgrep", "bin", exe),
      ]) {
        const rg = path.join(home, name, rel);
        if (fs.existsSync(rg)) return rg;
      }
    }
  }
  return null;
}
const RG = findRipgrep();
/** Both searches: VS Code's ripgrep (when it's here) and the fallback with none. */
const ENGINES = /** @type {[string, string | null][]} */ ([...(RG ? [["ripgrep", RG]] : []), ["no ripgrep", null]]);

// ------------------------------------------------------------------------------------------------------ backups --

test("two files of the same name changed in the same moment each keep their own backup, and each Undo puts back its own", async () => {
  const { ws, tools, done } = workspace("backups");
  const realNow = Date.now;
  try {
    for (const folder of ["a", "b"]) {
      fs.mkdirSync(path.join(ws, "src", folder), { recursive: true });
      fs.writeFileSync(path.join(ws, "src", folder, "config.js"), `module.exports = "${folder}";\n`);
      fs.writeFileSync(path.join(ws, "src", folder, "old.txt"), `old ${folder}\n`);
    }
    hooks.onTab = (file) => report(file, []);
    Date.now = () => 1_800_000_000_000; // the same millisecond for every change
    const a = await tools.writeFile({ path: "src/a/config.js", content: "A\n" }, chat);
    const b = await tools.writeFile({ path: "src/b/config.js", content: "B\n" }, chat);
    assert.notEqual(a.change.backup, b.change.backup);
    assert.equal(fs.readFileSync(a.change.backup, "utf8"), 'module.exports = "a";\n');
    assert.equal(fs.readFileSync(b.change.backup, "utf8"), 'module.exports = "b";\n');
    assert.ok(path.basename(a.change.backup).endsWith("-config.js"), "Review still shows it as that kind of file");
    // Removed in the same moment too.
    const ra = await tools.removeItem({ path: "src/a/old.txt" }, chat);
    const rb = await tools.removeItem({ path: "src/b/old.txt" }, chat);
    assert.notEqual(ra.change.backup, rb.change.backup);
    Date.now = realNow;
    await tools.undo(a.change);
    await tools.undo(b.change);
    await tools.undo(ra.change);
    await tools.undo(rb.change);
    assert.equal(fs.readFileSync(path.join(ws, "src", "a", "config.js"), "utf8"), 'module.exports = "a";\n');
    assert.equal(fs.readFileSync(path.join(ws, "src", "b", "config.js"), "utf8"), 'module.exports = "b";\n');
    assert.equal(fs.readFileSync(path.join(ws, "src", "a", "old.txt"), "utf8"), "old a\n");
    assert.equal(fs.readFileSync(path.join(ws, "src", "b", "old.txt"), "utf8"), "old b\n");
  } finally { Date.now = realNow; done(); }
});

test("an Undo from before still works: a stored backup path is a full path, whatever its name", async () => {
  const { ws, tools, top, done } = workspace("oldbackup");
  try {
    fs.writeFileSync(path.join(ws, "x.txt"), "now\n");
    const store = path.join(top, ".store", "backups", "c1");
    fs.mkdirSync(store, { recursive: true });
    const old = path.join(store, "lz8k2-x.txt"); // as backups were named before
    fs.writeFileSync(old, "before\n");
    const { createHash } = require("node:crypto");
    await tools.undo({ path: path.join(ws, "x.txt"), shown: "x.txt", backup: old, created: false, after: createHash("sha1").update("now\n").digest("hex") });
    assert.equal(fs.readFileSync(path.join(ws, "x.txt"), "utf8"), "before\n");
  } finally { done(); }
});

// -------------------------------------------------------------------------------------------- whole-name matches --

for (const [engine, rg] of ENGINES) {
  test(`symbols' text matches (${engine}): a PowerShell $variable is found; a hyphenated name isn't found inside a longer one`, async () => {
    const { ws, tools, done } = workspace("words");
    try {
      fs.writeFileSync(path.join(ws, "up.ps1"), [
        "param($ComputerName)",
        "Write-Host $ComputerName",
        "$ComputerNameList = @()",
        "function My-Get-Uptime { }",
        "Get-Uptime -ComputerName $ComputerName",
        "$x = $total-1",
        "$subtotal = 2",
      ].join("\n") + "\n");
      /** @type {any} */ (tools)._rg = rg;
      const lines = async (/** @type {string} */ name) => (await tools.wordMatches(name, AbortSignal.timeout(15_000))).map((line) => Number(line.split(":")[1])).sort((a, b) => a - b);
      assert.deepEqual(await lines("$ComputerName"), [1, 2, 5]);
      assert.deepEqual(await lines("Get-Uptime"), [5], "not inside My-Get-Uptime");
      assert.deepEqual(await lines("My-Get-Uptime"), [4]);
      assert.deepEqual(await lines("$total"), [6], "a name with no hyphen still ends at one");
      assert.deepEqual(await lines("ComputerName"), [5], "a parameter's use (-ComputerName); a $variable is a name of its own");
    } finally { done(); }
  });
}

test("a symbol's position: a $variable and a hyphenated name are found whole, not inside a longer name", () => {
  const text = ["function My-Get-Uptime {}", "Get-Uptime", "$ComputerNameList = 1", "Write-Host $ComputerName"];
  const document = /** @type {any} */ ({ lineCount: text.length, lineAt: (/** @type {number} */ i) => ({ text: text[i] }) });
  assert.deepEqual(positionOf(document, [], "Get-Uptime"), new Position(1, 0));
  assert.deepEqual(positionOf(document, [], "$ComputerName"), new Position(3, 11));
});

// ----------------------------------------------------------------------------------------- search's path, files_only --

test("search's schema takes path and files_only, and the attached and pasted notes say to search the path", () => {
  const [description, properties] = TOOLS.search;
  assert.ok(/one file or folder/.test(description));
  assert.equal(/** @type {any} */ (properties).path.type, "string");
  assert.equal(/** @type {any} */ (properties).files_only.type, "boolean");
  assert.ok(/search with this path/.test(CONTEXT.attachedPath("big.log", 5000)));
  assert.ok(/search with this path/.test(CONTEXT.pastedPath("C:\\store\\pastes\\a.txt", 5000)));
});

for (const [engine, rg] of ENGINES) {
  test(`search with a path (${engine}): an attached file outside the workspace, a folder, files_only; a missing path says so`, async () => {
    const { ws, outside, tools, done } = workspace("searchpath");
    try {
      /** @type {any} */ (tools)._rg = rg;
      const log = path.join(outside, "abc.txt");
      fs.writeFileSync(log, Array.from({ length: 5000 }, (_, i) => i === 4210 ? "ERROR 42: pump failed" : `line ${i + 1} ok`).join("\r\n") + "\r\n");
      fs.mkdirSync(path.join(ws, "src"));
      fs.writeFileSync(path.join(ws, "src", "a.js"), "pump();\nconst pump = 1;\nother();\n");
      fs.writeFileSync(path.join(ws, "src", "b.js"), "pump();\n");
      fs.writeFileSync(path.join(ws, "notes.md"), "the pump\n");
      const signal = AbortSignal.timeout(15_000);
      // The workspace alone doesn't have it: before, a path was dropped and this came back as the answer.
      assert.equal((await tools.run("search", { query: "ERROR 42" }, /** @type {any} */ ({ chat, signal }))).output, RESULTS.noMatches("ERROR 42", ""));
      const found = await tools.run("search", { query: "ERROR 42", path: log }, /** @type {any} */ ({ chat, signal }));
      assert.equal(found.output, `${log}:4211:ERROR 42: pump failed`);
      // A folder: only what's in it.
      const inSrc = await tools.run("search", { query: "pump", path: "src" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(inSrc.output.split("\n").sort(), ["src/a.js:1:pump();", "src/a.js:2:const pump = 1;", "src/b.js:1:pump();"]);
      // files_only: each file once, with its count of matching lines.
      const files = await tools.run("search", { query: "pump", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(files.output, "notes.md (1)\nsrc/a.js (2)\nsrc/b.js (1)");
      const one = await tools.run("search", { query: "ok", path: log, files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(one.output, `${log} (4999)`);
      // More matching lines in one file than 50: as many as the line limit, then said to be capped.
      const many = await tools.run("search", { query: "ok", path: log }, /** @type {any} */ ({ chat, signal }));
      assert.equal(many.output.split("\n").filter((line) => line.startsWith(log)).length, 200);
      assert.ok(many.output.endsWith(RESULTS.searchCapped(200)));
      const gone = await tools.run("search", { query: "x", path: "nope.log" }, /** @type {any} */ ({ chat, signal }));
      assert.ok(gone.failed && gone.output.startsWith(RESULTS.error(RESULTS.missing("nope.log"))), gone.output);
      const none = await tools.run("search", { query: "absent", path: "src" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(none.output, RESULTS.noMatches("absent", "src"));
    } finally { done(); }
  });

  test(`regex search and symbols fallback match CRLF and LF identically (${engine})`, async () => {
    const { ws, tools, done } = workspace("searchcrlf");
    try {
      /** @type {any} */ (tools)._rg = rg;
      fs.mkdirSync(path.join(ws, "sub"));
      const lfBytes = Buffer.from("before\nsame\n\nafter\n", "utf8");
      const crlfBytes = Buffer.from("before\r\nsame\r\n\r\nafter\r\n", "utf8");
      const symCrlf = Buffer.from("function run() {\r\n  return crlfMarker\r\n}\r\n", "utf8");
      fs.writeFileSync(path.join(ws, "sub", "lf.txt"), lfBytes);
      fs.writeFileSync(path.join(ws, "sub", "crlf.txt"), crlfBytes);
      fs.writeFileSync(path.join(ws, "sub", "sym.txt"), symCrlf);
      const signal = AbortSignal.timeout(15_000);

      // 1. Single-file regex ^same$ matches both LF and CRLF with exact line numbers and no trailing \r.
      const oneLf = await tools.run("search", { query: "^same$", regex: true, path: "sub/lf.txt" }, /** @type {any} */ ({ chat, signal }));
      const oneCrlf = await tools.run("search", { query: "^same$", regex: true, path: "sub/crlf.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(oneLf.output, "sub/lf.txt:2:same");
      assert.equal(oneCrlf.output, "sub/crlf.txt:2:same");
      assert.equal(oneCrlf.output.includes("\r"), false);

      // 2. Directory search matches both LF and CRLF identically.
      const dirRes = await tools.run("search", { query: "^same$", regex: true, path: "sub" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(dirRes.output.split("\n").sort(), ["sub/crlf.txt:2:same", "sub/lf.txt:2:same"]);
      assert.equal(dirRes.output.includes("\r"), false);

      // 3. Contextual search (context_lines) matches both LF and CRLF cleanly.
      const ctxRes = await tools.run("search", { query: "^same$", regex: true, path: "sub", context_lines: 1 }, /** @type {any} */ ({ chat, signal }));
      assert.ok(ctxRes.output.includes("sub/crlf.txt (lines 1–3):\n1\tbefore\n2\tsame\n3\t"), ctxRes.output);
      assert.ok(ctxRes.output.includes("sub/lf.txt (lines 1–3):\n1\tbefore\n2\tsame\n3\t"), ctxRes.output);
      assert.equal(ctxRes.output.includes("\r"), false);

      // 4. files_only search matches both LF and CRLF identically.
      const filesRes = await tools.run("search", { query: "^same$", regex: true, path: "sub", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(filesRes.output, "sub/crlf.txt (1)\nsub/lf.txt (1)");

      // 5. Explicit ^same\r?$ still works on both LF and CRLF (no ripgrep exit-2 rejection).
      const optCr = await tools.run("search", { query: "^same\\r?$", regex: true, path: "sub" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(optCr.output.split("\n").sort(), ["sub/crlf.txt:2:same", "sub/lf.txt:2:same"]);

      // 6. ^$ matches the real blank line (line 3) without a phantom EOF line.
      const blank = await tools.run("search", { query: "^$", regex: true, path: "sub" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(blank.output.split("\n").sort(), ["sub/crlf.txt:3:", "sub/lf.txt:3:"]);

      // 7. Literal search still matches cleanly on CRLF & LF.
      const literal = await tools.run("search", { query: "same", path: "sub" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(literal.output.split("\n").sort(), ["sub/crlf.txt:2:same", "sub/lf.txt:2:same"]);

      // 8. symbols wordMatches fallback matches symbol at CRLF line end with no trailing \r.
      const symHits = await tools.wordMatches("crlfMarker", signal);
      assert.deepEqual(symHits, ["sub/sym.txt:2:  return crlfMarker"]);
      assert.equal(symHits[0].includes("\r"), false);

      // 9. Files on disk keep exact original CRLF/LF bytes untouched.
      assert.deepEqual(fs.readFileSync(path.join(ws, "sub", "lf.txt")), lfBytes);
      assert.deepEqual(fs.readFileSync(path.join(ws, "sub", "crlf.txt")), crlfBytes);
    } finally { done(); }
  });

  test(`required CR regex search matches only CR-terminated lines across all modes (${engine})`, async () => {
    const { ws, tools, done } = workspace("searchcrreq");
    try {
      /** @type {any} */ (tools)._rg = rg;
      fs.mkdirSync(path.join(ws, "cr"));
      // 5 CR-terminated "same" lines across 2 CRLF files; unterminated final "same" and LF files must NOT match same\r.
      fs.writeFileSync(path.join(ws, "cr", "crlf-eol.txt"), Buffer.from("same\r\nother\r\nsame\r\nsame\r\n", "utf8"));
      fs.writeFileSync(path.join(ws, "cr", "crlf-noeol.txt"), Buffer.from("same\r\nsame\r\nsame", "utf8"));
      fs.writeFileSync(path.join(ws, "cr", "lf-eol.txt"), Buffer.from("same\nother\nsame\n", "utf8"));
      fs.writeFileSync(path.join(ws, "cr", "lf-noeol.txt"), Buffer.from("same\nsame", "utf8"));
      const signal = AbortSignal.timeout(15_000);

      // 1. Directory search for same\r matches all 5 CR-terminated lines only, with clean display (no \r).
      const dirCr = await tools.run("search", { query: "same\\r", regex: true, path: "cr" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(dirCr.output.split("\n").sort(), [
        "cr/crlf-eol.txt:1:same",
        "cr/crlf-eol.txt:3:same",
        "cr/crlf-eol.txt:4:same",
        "cr/crlf-noeol.txt:1:same",
        "cr/crlf-noeol.txt:2:same",
      ]);
      assert.equal(dirCr.output.includes("\r"), false);

      // 2. Single-file search on CRLF vs LF.
      const oneCrlf = await tools.run("search", { query: "same\\r", regex: true, path: "cr/crlf-noeol.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(oneCrlf.output.split("\n"), ["cr/crlf-noeol.txt:1:same", "cr/crlf-noeol.txt:2:same"]);
      const oneLf = await tools.run("search", { query: "same\\r", regex: true, path: "cr/lf-eol.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(oneLf.output, RESULTS.noMatches("same\\r", "cr/lf-eol.txt"));

      // 3. Contextual search (context_lines: 1).
      const ctxCr = await tools.run("search", { query: "same\\r", regex: true, path: "cr", context_lines: 1 }, /** @type {any} */ ({ chat, signal }));
      assert.ok(ctxCr.output.includes("cr/crlf-eol.txt (lines 1–4):\n1\tsame\n2\tother\n3\tsame\n4\tsame"), ctxCr.output);
      assert.ok(ctxCr.output.includes("cr/crlf-noeol.txt (lines 1–3):\n1\tsame\n2\tsame\n3\tsame"), ctxCr.output);
      assert.equal(ctxCr.output.includes("cr/lf-"), false);
      assert.equal(ctxCr.output.includes("\r"), false);

      // 4. files_only search.
      const filesCr = await tools.run("search", { query: "same\\r", regex: true, path: "cr", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(filesCr.output, "cr/crlf-eol.txt (3)\ncr/crlf-noeol.txt (2)");

      // 5. Hex CR escape (\x0d) and CR-only class ([\r]) match identically, while negated class (^[^\r\n]+$)
      //    and mixed CR classes (^same$|^other[\r ], ^same$|^other[\rX]) match ripgrep's exact line identities.
      const hexCr = await tools.run("search", { query: "same\\x0d", regex: true, path: "cr", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(hexCr.output, "cr/crlf-eol.txt (3)\ncr/crlf-noeol.txt (2)");
      const clsCr = await tools.run("search", { query: "same[\\r]", regex: true, path: "cr", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(clsCr.output, "cr/crlf-eol.txt (3)\ncr/crlf-noeol.txt (2)");
      const negClass = await tools.run("search", { query: "^[^\\r\\n]+$", regex: true, path: "cr", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(negClass.output, "cr/crlf-eol.txt (4)\ncr/crlf-noeol.txt (3)\ncr/lf-eol.txt (3)\ncr/lf-noeol.txt (2)");

      fs.writeFileSync(path.join(ws, "cr", "mix.txt"), Buffer.from("same\r\nother\r\nsame\nsame", "utf8"));
      const mixedSpace = await tools.run("search", { query: "^same$|^other[\\r ]", regex: true, path: "cr/mix.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(mixedSpace.output.split("\n"), ["cr/mix.txt:1:same", "cr/mix.txt:3:same", "cr/mix.txt:4:same"]);
      const mixedChar = await tools.run("search", { query: "^same$|^other[\\rX]", regex: true, path: "cr/mix.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(mixedChar.output.split("\n"), ["cr/mix.txt:1:same", "cr/mix.txt:3:same", "cr/mix.txt:4:same"]);
      const crOnlyClass = await tools.run("search", { query: "^same$|^other[\\r]", regex: true, path: "cr/mix.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(crOnlyClass.output.split("\n"), ["cr/mix.txt:2:other", "cr/mix.txt:3:same", "cr/mix.txt:4:same"]);
    } finally { done(); }
  });
}

test("search with a path is asked about as read_file is: an attached file, the workspace and docs need no asking; a network path is refused", async () => {
  const { ws, outside, tools, done } = workspace("searchask");
  try {
    const log = path.join(outside, "abc.txt");
    fs.writeFileSync(log, "x\n");
    assert.equal(tools.needsApproval("search", { query: "x" }), null);
    assert.equal(tools.needsApproval("search", { query: "x", path: "src" }), null);
    assert.equal(tools.needsApproval("search", { query: "x", path: path.join(ws, "a.js") }), null);
    assert.match(String(tools.needsApproval("search", { query: "x", path: log })), /outside the workspace/);
    assert.match(String(tools.needsApproval("search", { query: "x", path: outside })), /outside the workspace/);
    tools.attached.add(log.toLowerCase());
    assert.equal(tools.needsApproval("search", { query: "x", path: log }), null, "attached: what you asked for");
    assert.match(String(tools.needsApproval("search", { query: "x", path: outside })), /outside/, "its folder isn't attached");
    assert.equal(tools.needsApproval("search", { query: "x", path: log, docs: true }), null);
    const network = await tools.run("search", { query: "x", path: "\\\\server\\share\\a.log" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(5000) }));
    assert.equal(network.output, RESULTS.error(RESULTS.networkPath));
  } finally { done(); }
});

// ------------------------------------------------------------------------------------ the problems check after a change --

test("an edit that breaks a file not open in a tab: checked in a background tab, the errors said honestly, the tab closed", async () => {
  const { ws, tools, done } = workspace("closed");
  try {
    const full = path.join(ws, "calc.ts");
    fs.writeFileSync(full, "export const a = 1;\n");
    // TypeScript checks a file only once it's in a tab.
    hooks.onTab = (file) => report(file, ["Cannot find name 'zero'."]);
    const result = await tools.editFile({ path: "calc.ts", old_text: "1", new_text: "zero" }, chat);
    assert.deepEqual(opened, [full], "opened in a background tab");
    assert.deepEqual(tabs, [], "and closed again");
    assert.ok(result.output.includes(RESULTS.problemsNow("calc.ts", ["- line 1: Cannot find name 'zero'. (ts)"], -9)), result.output);
    assert.ok(result.summary.endsWith(" · 1 problem"), result.summary);
  } finally { done(); }
});

test("an edit to a file in a tab: only the errors it brought, against what was there before", async () => {
  const { ws, tools, done } = workspace("intab");
  try {
    const full = path.join(ws, "calc.ts");
    fs.writeFileSync(full, "export const a = 1;\nlet old = nope;\n");
    tabs.push({ input: { uri: uriOf(full) }, isDirty: false });
    report(full, ["Cannot find name 'nope'."]);
    hooks.onSave = (file) => report(file, ["Cannot find name 'nope'.", "Cannot find name 'zero'."]);
    const result = await tools.editFile({ path: "calc.ts", old_text: "= 1", new_text: "= zero" }, chat);
    assert.deepEqual(opened, [], "no second tab");
    assert.equal(tabs.length, 1, "the user's tab stays");
    assert.ok(result.output.includes(RESULTS.newProblems("calc.ts", ["- line 2: Cannot find name 'zero'. (ts)"], -9)), result.output);
  } finally { done(); }
});

test("a kind of file nothing checks: said once a task for each file, so silence isn't taken as no errors; plain text and Markdown say nothing", async () => {
  const { ws, tools, done } = workspace("unchecked");
  try {
    fs.writeFileSync(path.join(ws, "run.ps1"), "Write-Host 1\n");
    fs.writeFileSync(path.join(ws, "notes.md"), "# a\n");
    fs.writeFileSync(path.join(ws, "notes.txt"), "a\n");
    const task = { id: "c9", messages: [{ role: "user", content: "fix it" }] };
    const first = await tools.editFile({ path: "run.ps1", old_text: "1", new_text: "2" }, task);
    assert.ok(first.output.endsWith(RESULTS.changeNotChecked("run.ps1")), first.output);
    const again = await tools.editFile({ path: "run.ps1", old_text: "2", new_text: "3" }, task);
    assert.ok(!again.output.includes("wasn't checked"), "once a task");
    task.messages.push({ role: "assistant", content: "done" }, { role: "user", content: "and again" });
    const next = await tools.writeFile({ path: "run.ps1", content: "Write-Host 4\n" }, task);
    assert.ok(next.output.endsWith(RESULTS.changeNotChecked("run.ps1")), "a new task: said again");
    for (const file of ["notes.md", "notes.txt"]) {
      const quiet = await tools.writeFile({ path: file, content: "b\n" }, task);
      assert.ok(!/checked/.test(quiet.output) && !quiet.output.includes(RESULTS.noNewProblems(file)), quiet.output);
    }
    // Once its kind has reported problems somewhere, a clean check confirms "No new problems in <file>." explicitly.
    report(path.join(ws, "run.ps1"), []);
    hooks.onTab = (file) => report(file, []);
    const known = await tools.editFile({ path: "run.ps1", old_text: "4", new_text: "5" }, { id: "c10", messages: [] });
    assert.ok(!/checked/.test(known.output) && known.output.endsWith(RESULTS.noNewProblems("run.ps1")), known.output);
  } finally { done(); }
});

test("hasGit detects a git repository at or above a workspace folder, and returns false outside one", () => {
  const { ws, tools, done } = workspace("git");
  try {
    assert.equal(tools.hasGit(), false, "fresh temp folder has no .git");
    fs.mkdirSync(path.join(ws, ".git"));
    tools._gitCache.at = 0; // expire short cache for the test
    assert.equal(tools.hasGit(), true, ".git at workspace root detected");
  } finally { done(); }
});

test("a reply that edits one file and writes another: neither waits, and the reply's check settles both once, against before the first change", async () => {
  // The real waits: a change that waited for its own check would take seconds, not milliseconds.
  const { ws, tools, done } = workspace("group", {});
  try {
    const calc = path.join(ws, "calc.ts");
    const tax = path.join(ws, "tax.ts");
    fs.writeFileSync(calc, "export const a = 1;\n");
    fs.writeFileSync(tax, "export const t = 2;\n");
    hooks.onTab = (file) => report(file, file === calc ? ["Cannot find name 'zero'."] : ["Cannot find name 'rate'."]);
    const began = Date.now();
    const e = await tools.run("edit_file", { path: "calc.ts", old_text: "1", new_text: "zero" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000), edit: { group: "g1", more: true } }));
    const w = await tools.run("write_file", { path: "tax.ts", content: "export const t = rate;\n" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000), edit: { group: "g1", more: true } }));
    const w2 = await tools.run("write_file", { path: "tax.ts", content: "export const t = rate * 2;\n" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000), edit: { group: "g1", more: true } }));
    assert.ok(Date.now() - began < 500, "no change waited for its own check");
    for (const r of [e, w, w2]) assert.equal(r.output.split("\n").length, 1, r.output);
    assert.deepEqual(opened, [], "nothing opened yet");
    const settled = await tools.settleEdits("g1");
    assert.deepEqual(settled.map((s) => s.path).sort(), ["calc.ts", "tax.ts"]);
    assert.ok(settled.find((s) => s.path === "tax.ts")?.text.includes("rate"));
    assert.deepEqual(opened.sort(), [calc, tax].sort(), "each opened once");
    assert.deepEqual(tabs, []);
    assert.deepEqual(await tools.settleEdits("g1"), [], "settled once");
  } finally { done(); }
});

test("a new file written in a reply: every error in it is the change's, said as new", async () => {
  const { tools, done } = workspace("newfile");
  try {
    hooks.onTab = (file) => report(file, ["Cannot find name 'q'."]);
    const made = await tools.writeFile({ path: "made.ts", content: "export const m = q;\n" }, chat);
    assert.ok(made.output.includes(RESULTS.newProblems("made.ts", ["- line 1: Cannot find name 'q'. (ts)"], -9)), made.output);
  } finally { done(); }
});

test("at most 8 background tabs a reply; every one closed, even when the check fails", async () => {
  const { ws, tools, done } = workspace("cap");
  try {
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(ws, `f${i}.ts`), `export const v${i} = 1;\n`);
    hooks.onTab = (file) => report(file, []);
    for (let i = 0; i < 10; i++) {
      await tools.run("edit_file", { path: `f${i}.ts`, old_text: "1", new_text: "2" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000), edit: { group: "g2", more: true } }));
    }
    const settled = await tools.settleEdits("g2");
    assert.equal(opened.length, 8);
    assert.deepEqual(tabs, []);
    // Only the 8 checked files get "No new problems in <file>."; unchecked overflow file f9.ts never claims it.
    assert.deepEqual(settled.map((s) => s.path).sort(), opened.map((p) => path.basename(p)).sort());
    assert.ok(!settled.some((s) => s.path === "f9.ts"), "overflow file past MAX_CHECK_TABS does not falsely claim No new problems.");
    assert.ok(settled.every((s) => s.text === RESULTS.noNewProblems(s.path)));
    // A check that throws: its tab is closed all the same.
    opened.length = 0;
    hooks.onTab = (file) => { hooks.onGet = () => { throw new Error("language service gone"); }; report(file, []); };
    await assert.rejects(tools.editFile({ path: "f0.ts", old_text: "2", new_text: "3" }, chat), /language service gone/);
    assert.equal(opened.length, 1);
    assert.deepEqual(tabs, [], "closed after the failure");
  } finally { done(); }
});

test("clean built-in code files confirm No new problems. even before any error occurs, and duplicate identical errors are caught", async () => {
  const { ws, tools, done } = workspace("clean-and-dup");
  try {
    const clean = path.join(ws, "clean.ts");
    fs.writeFileSync(clean, "export const x = 1;\n");
    tabs.push({ input: { uri: uriOf(clean) }, isDirty: false });
    // No diagnostics ever fired (_diagnosed is empty, heard is false): CODE_FILE in a tab still confirms cleanly.
    const ok = await tools.editFile({ path: "clean.ts", old_text: "1", new_text: "2" }, chat);
    assert.ok(ok.output.endsWith(RESULTS.noNewProblems("clean.ts")), ok.output);
    // Duplicate identical error: file already has one "Cannot find name 'nope'.", edit adds a second identical one.
    report(clean, ["Cannot find name 'nope'."]);
    hooks.onSave = (file) => report(file, ["Cannot find name 'nope'.", "Cannot find name 'nope'."]);
    const dup = await tools.editFile({ path: "clean.ts", old_text: "2", new_text: "nope" }, chat);
    assert.ok(dup.output.includes("Cannot find name 'nope'."), dup.output);
    assert.ok(dup.summary.endsWith(" · 1 new problem"), dup.summary);
  } finally { done(); }
});

test("Phase 6: search glob prefix stripping, multi-file cap summary, single context cap, find_files '.' & folder fast-path", async () => {
  const { ws, tools, done } = workspace("p6-search");
  try {
    /** @type {any} */ (tools)._rg = null;
    fs.mkdirSync(path.join(ws, "src", "nested"), { recursive: true });
    fs.mkdirSync(path.join(ws, "docs"));
    fs.writeFileSync(path.join(ws, "src", "nested", "a.js"), "needle();\n");
    fs.writeFileSync(path.join(ws, "docs", "readme.md"), "needle in docs\n");
    const signal = AbortSignal.timeout(15_000);
    // Redundant path prefix inside glob: path: "src", glob: "src/**/*.js" still finds src/nested/a.js.
    const stripped = await tools.run("search", { query: "needle", path: "src", glob: "src/**/*.js" }, /** @type {any} */ ({ chat, signal }));
    assert.equal(stripped.output, "src/nested/a.js:1:needle();");

    // Multi-file search with >50 hits in one file reports (50+ matches in: ...), and >200 total summarizes unshown files without double cap on context_lines.
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(ws, "src", `busy${i}.js`), Array.from({ length: 55 }, (_, k) => `hitToken_${k}();`).join("\n") + "\n");
    }
    const capped = await tools.run("search", { query: "hitToken_", path: "src" }, /** @type {any} */ ({ chat, signal }));
    assert.match(capped.output, /\(50\+ matches in: src\/busy0\.js/);
    assert.match(capped.output, /More matches in: src\/busy4\.js/);
    assert.ok(capped.output.endsWith(RESULTS.searchCapped(200)));
    const ctxCapped = await tools.run("search", { query: "hitToken_", path: "src", context_lines: 1 }, /** @type {any} */ ({ chat, signal }));
    assert.match(ctxCapped.output, /more match(?:es)? not shown/);
    assert.match(ctxCapped.output, /More matches in: src\/busy4\.js/);
    assert.ok(!ctxCapped.output.includes(RESULTS.searchCapped(200)), "context_lines does not emit a second contradicting searchCapped note");

    // find_files: "." maps to "**/*", folder fast-path works without duplicate scan, and >300 files lists top-level folders.
    const dot = await tools.run("find_files", { glob: "." }, /** @type {any} */ ({ chat, signal }));
    assert.ok(dot.output.includes("docs/readme.md") && dot.output.includes("src/nested/a.js"));
    const srcOnly = await tools.run("find_files", { glob: "src" }, /** @type {any} */ ({ chat, signal }));
    assert.ok(srcOnly.output.includes("src/nested/a.js") && !srcOnly.output.includes("docs/readme.md"));
    fs.mkdirSync(path.join(ws, "many"));
    for (let i = 0; i < 310; i++) fs.writeFileSync(path.join(ws, "many", `f${String(i).padStart(3, "0")}.txt`), "x");
    const over = await tools.run("find_files", { glob: "**/*" }, /** @type {any} */ ({ chat, signal }));
    assert.match(over.output, /Top-level folders: .*docs\/.*many\/.*src\//);
  } finally { done(); }
});

test("Phase 6: references dedup beyond 100 & doc filter, problems file-only error-first & active tab preservation, move_item word boundary", async () => {
  const { ws, tools, done } = workspace("p6-tools");
  const origGetDiag = vscodeStub.languages.getDiagnostics;
  const origFindFiles = vscodeStub.workspace.findFiles;
  try {
    /** @type {any} */ (tools)._rg = null;
    const signal = AbortSignal.timeout(15_000);
    // references: 105 LSP hits in big.js -> capped cleanly at 100 with (5 more left out...), and unrelated workspace text matches (notes.md, extra.js) are NOT appended when LSP succeeded.
    const bigPath = path.join(ws, "big.js");
    fs.writeFileSync(bigPath, Array.from({ length: 105 }, () => "mySym();").join("\n") + "\n");
    fs.writeFileSync(path.join(ws, "notes.md"), "mySym in markdown\n");
    fs.writeFileSync(path.join(ws, "extra.js"), Array.from({ length: 20 }, () => "// mySym here").join("\n") + "\n");
    const lspHits = Array.from({ length: 105 }, (_, i) => ({ uri: uriOf(bigPath), range: { start: { line: i, character: 0 } } }));
    const refs = await tools.references("mySym", lspHits, signal);
    assert.ok(!refs.output.includes("notes.md"), "doc files not appended when LSP answered");
    assert.ok(!refs.output.includes("extra.js"), "unrelated workspace text matches not appended when LSP answered");
    assert.ok(!refs.output.includes("big.js:105:"), "LSP hit beyond 100 stays capped");
    assert.match(refs.output, /\(5 more left out;/, "LSP hits past 100 report remaining count cleanly");

    // problems() workspace-wide filters non-file schemes and sorts errors before warnings before slicing to 100.
    const warnFile = path.join(ws, "warn.ts");
    const errFile = path.join(ws, "err.ts");
    vscodeStub.languages.getDiagnostics = /** @type {any} */ ((uri) => {
      if (uri) return origGetDiag(uri);
      return [
        [{ fsPath: "preview.ts", scheme: "solder-preview" }, [{ severity: 0, message: "phantom", range: { start: { line: 0, character: 0 } } }]],
        [uriOf(warnFile), Array.from({ length: 105 }, (_, i) => ({ severity: 1, message: `warn ${i}`, range: { start: { line: i, character: 0 } } }))],
        [uriOf(errFile), [{ severity: 0, message: "real error", range: { start: { line: 0, character: 0 } } }]],
      ];
    });
    const probs = await tools.problems({});
    assert.ok(!probs.output.includes("phantom"), "non-file URI diagnostics excluded");
    assert.ok(probs.output.startsWith("err.ts:1:1 error: real error"), "errors sorted before warnings before slicing to 100");
    assert.match(probs.output, /\(6 more\)$/);

    // closeTab does not close a tab the user activated during a problems check.
    vscodeStub.languages.getDiagnostics = origGetDiag;
    const actFile = path.join(ws, "active.ts");
    fs.writeFileSync(actFile, "export const a = 1;\n");
    hooks.onTab = (file) => {
      const t = tabs.find((x) => x.input.uri.fsPath.toLowerCase() === file.toLowerCase());
      if (t) t.isActive = true;
      report(file, []);
    };
    await tools.problems({ path: "active.ts" });
    assert.equal(tabs.length, 1, "active tab is not closed");
    tabs.length = 0;

    // read_file on missing path with 2 same-name files reuses onlyOfName candidates (only 1 findFiles call, not 2).
    let findCalls = 0;
    const dupA = path.join(ws, "a", "item.js");
    const dupB = path.join(ws, "b", "item.js");
    fs.mkdirSync(path.join(ws, "a"));
    fs.mkdirSync(path.join(ws, "b"));
    fs.writeFileSync(dupA, "1\n");
    fs.writeFileSync(dupB, "2\n");
    vscodeStub.workspace.findFiles = async () => { findCalls++; return [uriOf(dupA), uriOf(dupB)]; };
    await assert.rejects(tools.readFile({ path: "item.js" }, chat), /doesn't exist/);
    assert.equal(findCalls, 1, "onlyOfName candidates passed straight into nearby without a second findFiles scan");
    vscodeStub.workspace.findFiles = origFindFiles;

    // move_item matches whole-word/path-boundary stem (ignores wrapper/application) and reports (+N more) past 20.
    fs.writeFileSync(path.join(ws, "app.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(ws, "noise.js"), "const wrapper = 1;\nconst application = 2;\n");
    fs.writeFileSync(path.join(ws, "uses.js"), Array.from({ length: 23 }, (_, i) => `const u${i} = require('./app');`).join("\n") + "\n");
    const moved = await tools.moveItem({ from: "app.js", to: "core/app.js" }, chat);
    assert.ok(!moved.output.includes("noise.js"), "substring matches (wrapper, application) ignored");
    assert.ok(moved.output.includes("uses.js:1:"), "path-boundary import matched");
    assert.match(moved.output, /\(3 more\)$/, "mentions capped at 20 with (+N more)");
  } finally {
    vscodeStub.languages.getDiagnostics = origGetDiag;
    vscodeStub.workspace.findFiles = origFindFiles;
    done();
  }
});

test("SIM-026: symbols references previews scratch/attached/live buffers, labels [declaration] vs [reference], and avoids dangling colons", async () => {
  const { ws, tools, done } = workspace("sim026-refs");
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "solder-scratch-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "solder-outside-"));
  try {
    /** @type {any} */ (tools)._rg = null;
    tools.scratchDir = scratchDir;
    const signal = AbortSignal.timeout(15_000);

    // 1. Scratch file: mayRead allows scratch, previews load live, and [declaration]/[reference] labels apply when defLocs identifies the declaration.
    const probePath = path.join(scratchDir, "solder-probe.js");
    fs.writeFileSync(probePath, "function twice(n) {\n  return n * 2;\n}\n\nconst sample = twice(3);\n");
    assert.equal(tools.mayRead(probePath), true, "mayRead allows chat scratch folder");
    const probeUri = uriOf(probePath);
    const hits = [
      { uri: probeUri, range: { start: { line: 0, character: 9 } } },
      { uri: probeUri, range: { start: { line: 4, character: 15 } } },
    ];
    const defs = [{ uri: probeUri, range: { start: { line: 0, character: 9 } } }];
    const labelled = await tools.references("twice", hits, signal, defs);
    assert.match(labelled.output, /twice — 2 locations in 1 file \(1 declaration, 1 reference\):/);
    assert.match(labelled.output, /:1 \[declaration\]: function twice\(n\) \{/);
    assert.match(labelled.output, /:5 \[reference\]: const sample = twice\(3\);/);

    // 2. Neutral format (no guessed labels) when definition provider returns no matching declaration.
    const neutral = await tools.references("twice", hits, signal, []);
    assert.match(neutral.output, /twice — 2 locations in 1 file:/);
    assert.doesNotMatch(neutral.output, /\[declaration\]|\[reference\]/, "never guesses labels without semantic definitions");
    assert.match(neutral.output, /:1: function twice\(n\) \{/);
    assert.match(neutral.output, /:5: const sample = twice\(3\);/);

    // 3. Unapproved outside file shows outsideNotShown (no dangling colon, no content leak); attached outside file shows preview; missing line shows previewUnavailable.
    const secretPath = path.join(outsideDir, "secret.js");
    fs.writeFileSync(secretPath, "const secret = twice(7);\n");
    assert.equal(tools.mayRead(secretPath), false, "unapproved outside file stays blocked");
    const mixed = await tools.references("twice", [
      { uri: uriOf(secretPath), range: { start: { line: 0, character: 15 } } },
      { uri: probeUri, range: { start: { line: 99, character: 0 } } },
    ], signal, []);
    assert.match(mixed.output, /secret\.js:1: \(outside the workspace/);
    assert.ok(!mixed.output.includes("twice(7)"), "never leaks unapproved outside file line");
    assert.match(mixed.output, /solder-probe\.js:100: \(preview unavailable\)/, "out-of-range line reports preview unavailable rather than dangling colon");

    // Attached outside file is readable via mayRead.
    tools.attached.add(path.resolve(secretPath).toLowerCase());
    assert.equal(tools.mayRead(secretPath), true, "mayRead allows explicitly attached file");
    const withAttached = await tools.references("twice", [{ uri: uriOf(secretPath), range: { start: { line: 0, character: 15 } } }], signal, []);
    assert.match(withAttached.output, /secret\.js:1: const secret = twice\(7\);/);
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    done();
  }
});

test("the diagnostics waits are the real ones unless a test passes shorter", () => {
  const store = { globalStorageUri: { fsPath: path.join(os.tmpdir(), "solder-waits-unused") }, subscriptions: [] };
  assert.deepEqual({ ...new WorkspaceTools(/** @type {any} */ (store)).waits }, { edit: 1200, short: 600, problems: 1500, cold: 4000, unknown: 600, settle: 250 });
  const quick = new WorkspaceTools(/** @type {any} */ (store), { waits: { edit: 5 } });
  assert.deepEqual([quick.waits.edit, quick.waits.cold], [5, 4000]);
});

test("a problems check that ends at its full wait leaves no settle timer behind", async (t) => {
  const { ws, tools, done } = workspace("settle");
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  /** @type {any[]} */
  const settles = [];
  try {
    const full = path.join(ws, "a.ts");
    fs.writeFileSync(full, "");
    /** @type {any} */ (tools).waits = { ...tools.waits, settle: 60_000 };
    const cleared = new Set();
    t.mock.method(globalThis, "setTimeout", (/** @type {any} */ fn, /** @type {number} */ ms, /** @type {any[]} */ ...rest) => {
      const handle = real.set(fn, ms, ...rest);
      if (ms === 60_000) settles.push(handle);
      return handle;
    });
    t.mock.method(globalThis, "clearTimeout", (/** @type {any} */ handle) => { cleared.add(handle); return real.clear(handle); });
    // A change heard at once starts the pause to let more come, and the full wait (50 ms) ends first.
    const heard = tools.diagnosticsFor({ full }, 50, "typescript");
    report(full, []);
    assert.equal(await heard, true);
    assert.equal(settles.length, 1);
    assert.ok(cleared.has(settles[0]), "the pause's timer is cleared");
  } finally { for (const handle of settles) real.clear(handle); done(); }
});

test("problems checks after a save are timed per language for Copy diagnostics: how soon a change came, and how often none did", async () => {
  const { ws, tools, done } = workspace("timed");
  try {
    fs.writeFileSync(path.join(ws, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(ws, "notes.md"), "# notes\n");
    hooks.onTab = (file) => report(file, []);
    assert.equal(tools.diagnosticsTimes(), "none yet");
    const signal = AbortSignal.timeout(10_000);
    await tools.run("edit_file", { path: "a.ts", old_text: "1", new_text: "2" }, /** @type {any} */ ({ chat, signal }));
    await tools.forChat().run("write_file", { path: "notes.md", content: "# more\n" }, /** @type {any} */ ({ chat, signal }));
    await tools.problems({ path: "notes.md" }); // a check that follows no save isn't counted
    const times = tools.diagnosticsTimes();
    assert.match(times, /^markdown 1 check, 1 to the full wait \(100 ms\); typescript 1 check, 0 to the full wait \(0 ms\), first change after (\d+) ms on average, \1 ms at most$/, times);
    assert.ok(Number(/after (\d+) ms/.exec(times)?.[1]) < 100, times);
    assert.doesNotMatch(times, /a\.ts|notes|[\\/]/, "no file names");
  } finally { done(); }
});
