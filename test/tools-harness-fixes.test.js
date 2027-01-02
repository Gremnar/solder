// @ts-check
"use strict";
// Targeted regression tests for tool truthfulness and harness ergonomics:
// 02 same-line symbol reference counting, 03 scoped clean edit diagnostics, 04 targeted rename hints & external sibling
// search, 05 dirty buffer read flag & approved/declined dirty save notes, 06 mixed-EOL closed-file preservation + BOM/Undo
// and open-tab normalization notice, 07 no workspace fallback spam on semantic LSP references, 08 ambiguous symbols(file, name)
// multi-occurrence disclosure, 09 target-file inclusion & scope distinction in symbols fallback, 10 multiline literal & regex
// search across ripgrep + JS worker on LF/CRLF, 11 deduplicated column-grouped overlap errors in edit_file, 12 reversed read_file bounds.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const uriOf = (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file", toString: () => "file:" + fsPath.toLowerCase() });
const LANGUAGES = /** @type {Record<string, string>} */ ({
  ".ts": "typescript", ".js": "javascript", ".ps1": "powershell", ".md": "markdown", ".txt": "plaintext",
});
/** @type {any[]} */
const docs = [];
/** @type {any[]} */
const tabs = [];
/** @type {Map<string, any[]>} */
const diagnostics = new Map();
/** @type {Set<(event: any) => void>} */
const listeners = new Set();
const hooks = {
  /** @type {((full: string) => void) | null} */ onTab: null,
  /** @type {((full: string) => void) | null} */ onSave: null,
  /** @type {((id: string, uri: any, pos: any) => any) | null} */ onCommand: null,
};
const same = (/** @type {any} */ a, /** @type {string} */ b) => a.fsPath.toLowerCase() === b.toLowerCase();

class Range {
  /** @param {any} start @param {any} end */
  constructor(start, end) { this.start = start; this.end = end; }
}
class Position {
  /** @param {number} line @param {number} character */
  constructor(line, character) { this.line = line; this.character = character; }
}
class WorkspaceEdit {
  constructor() { /** @type {any[]} */ this.ops = []; }
  replace(/** @type {any} */ uri, /** @type {Range} */ range, /** @type {string} */ text) { this.ops.push({ kind: "replace", uri, range, text }); }
  createFile(/** @type {any} */ uri, /** @type {any} */ options) { this.ops.push({ kind: "create", uri, options }); }
}

/** @param {string} full @param {{eol?: number, text?: string, isDirty?: boolean}} [opts] */
function openDoc(full, opts = {}) {
  const rawText = opts.text ?? fs.readFileSync(full, "utf8");
  const eol = opts.eol ?? (rawText.includes("\r\n") ? 2 : 1);
  // Mirror VS Code's real openTextDocument behavior: normalizes mixed EOLs to `eol` on load.
  const norm = opts.text !== undefined ? opts.text : rawText.replace(/\r\n|\r|\n/g, eol === 2 ? "\r\n" : "\n");
  const doc = {
    uri: uriOf(full),
    languageId: LANGUAGES[path.extname(full).toLowerCase()] ?? "plaintext",
    isDirty: !!opts.isDirty,
    isClosed: false,
    version: 1,
    eol,
    text: norm,
    get lineCount() { return this.text.split(/\r\n|\n/).length; },
    getText() { return this.text; },
    lineAt(/** @type {number} */ i) { return { text: this.text.split(/\r\n|\n/)[i] }; },
    positionAt(/** @type {number} */ offset) { return offset; },
    async save() {
      fs.writeFileSync(full, this.text, "utf8");
      this.isDirty = false;
      setTimeout(() => hooks.onSave?.(full), 5);
      return true;
    },
  };
  docs.push(doc);
  return doc;
}

/** @param {string} full @param {string[]} errors */
function report(full, errors) {
  diagnostics.set(full.toLowerCase(), errors.map((message, line) => ({ severity: 0, message, source: "ts", range: { start: { line, character: 0 } } })));
  for (const listener of [...listeners]) listener({ uris: [uriOf(full)] });
}

const vscodeStub = {
  Uri: { file: uriOf },
  Position,
  Range,
  WorkspaceEdit,
  SymbolKind: { Function: 11, Variable: 12, Constant: 13 },
  FileType: { File: 1, Directory: 2 },
  EndOfLine: { LF: 1, CRLF: 2 },
  DiagnosticSeverity: { Error: 0, Warning: 1 },
  env: { appRoot: "" },
  RelativePattern: class { constructor(/** @type {string} */ base, /** @type {string} */ pattern) { this.base = base; this.pattern = pattern; } },
  languages: {
    onDidChangeDiagnostics: (/** @type {any} */ listener) => { listeners.add(listener); return { dispose() { listeners.delete(listener); } }; },
    getDiagnostics: (/** @type {any} */ uri) => uri ? (diagnostics.get(uri.fsPath.toLowerCase()) ?? []) : [...diagnostics.entries()].map(([k, v]) => [uriOf(k), v]),
  },
  window: {
    activeTextEditor: undefined,
    tabGroups: {
      all: [{ tabs }],
      close: async (/** @type {any[]} */ list) => { for (const tab of list) { const idx = tabs.indexOf(tab); if (idx >= 0) tabs.splice(idx, 1); } },
    },
  },
  commands: {
    executeCommand: async (/** @type {string} */ id, /** @type {any} */ uri, /** @type {any} */ pos) => {
      if (id === "vscode.open") {
        tabs.push({ input: { uri: uriOf(uri.fsPath) }, isDirty: false });
        setTimeout(() => hooks.onTab?.(uri.fsPath), 5);
        return undefined;
      }
      if (hooks.onCommand) return hooks.onCommand(id, uri, pos);
      return [];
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
      copy: async (/** @type {any} */ from, /** @type {any} */ to) => { fs.cpSync(from.fsPath, to.fsPath, { recursive: true }); },
    },
    findFiles: async () => [],
    openTextDocument: async (/** @type {any} */ uri) => docs.find((d) => same(d.uri, uri.fsPath)) ?? openDoc(uri.fsPath),
    applyEdit: async (/** @type {WorkspaceEdit} */ edit) => {
      for (const op of edit.ops) {
        const doc = docs.find((d) => same(d.uri, op.uri.fsPath));
        if (op.kind === "replace") {
          doc.text = doc.text.slice(0, op.range.start) + op.text + doc.text.slice(op.range.end);
          doc.isDirty = true;
          doc.version++;
        } else {
          fs.writeFileSync(op.uri.fsPath, op.options.contents);
          if (doc) { doc.text = fs.readFileSync(op.uri.fsPath, "utf8"); doc.isDirty = false; }
        }
      }
      return true;
    },
  },
};

const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? vscodeStub : load.call(this, request, ...rest);
};

const { WorkspaceTools } = require("../src/tools.js");
const { Engine } = require("../src/engine.js");
const { RESULTS, TEXTS } = require("../src/prompt.js");

const QUICK = { edit: 80, short: 80, problems: 80, cold: 80, unknown: 80, settle: 15 };
const chat = { id: "c1", messages: [{ role: "user", content: "go" }] };

function workspace(/** @type {string} */ name) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), `solder-hf-${name}-`));
  const ws = path.join(top, "ws");
  const scratch = path.join(top, "scratch");
  const outside = path.join(top, "outside");
  fs.mkdirSync(ws);
  fs.mkdirSync(scratch);
  fs.mkdirSync(outside);
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, ".store") }, subscriptions: [] }), { waits: QUICK });
  tools.roots = () => [ws];
  tools.scratchDir = scratch;
  /** @type {any} */ (tools)._pruned = Date.now();
  docs.length = 0;
  tabs.length = 0;
  diagnostics.clear();
  hooks.onTab = null;
  hooks.onSave = null;
  hooks.onCommand = null;
  return { top, ws, scratch, outside, tools, done: () => fs.rmSync(top, { recursive: true, force: true }) };
}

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
const ENGINES = /** @type {[string, string | null][]} */ ([...(RG ? [["ripgrep", RG]] : []), ["no ripgrep", null]]);

/** Helper to create an exact LSP Range { start, end }. */
const span = (/** @type {number} */ line, /** @type {number} */ startChar, /** @type {number} */ endChar) =>
  ({ start: { line, character: startChar }, end: { line, character: endChar } });

// ------------------------------------------------------------------ 02 & 07: same-line refs + no workspace spam --

test("02 & 07: same-line references count exact declaration/uses without collapsing lines or appending workspace text noise", async () => {
  const { ws, tools, done } = workspace("refs-same-line");
  try {
    /** @type {any} */ (tools)._rg = null;
    const countPath = path.join(ws, "count.ts");
    const countSrc = [
      "function twice(n: number) { return n + n; }",
      "const chosen = twice(twice(1)); const out = chosen;",
      "// comment mentioning n chosen twice and 'twice'",
    ].join("\n") + "\n";
    fs.writeFileSync(countPath, countSrc);
    // Unrelated workspace file full of lookalike occurrences (`n`, `chosen`, `twice`, PowerShell `` `n ``).
    fs.writeFileSync(path.join(ws, "unrelated.ps1"), Array.from({ length: 40 }, () => 'Write-Output "line`n" # n chosen twice').join("\n") + "\n");

    const countUri = uriOf(countPath);
    const signal = AbortSignal.timeout(10_000);

    // `n`: 1 declaration (col 15..16) + 2 references (col 35..36, col 39..40) on line 1 (plus duplicate entry to test dedup).
    const nHits = [
      { uri: countUri, range: span(0, 15, 16) },
      { uri: countUri, range: span(0, 15, 16) }, // duplicate exact range
      { uri: countUri, range: span(0, 35, 36) },
      { uri: countUri, range: span(0, 39, 40) },
    ];
    const nDefs = [{ uri: countUri, range: span(0, 15, 16) }];
    const nRes = await tools.references("n", nHits, signal, nDefs);
    assert.match(nRes.output, /^n — 3 locations in 1 file \(1 declaration, 2 references\):/);
    assert.match(nRes.output, /count\.ts:1 \[declaration col 16; 2 references cols 36, 40\]: function twice\(n: number\) \{ return n \+ n; \}/);
    assert.ok(!nRes.output.includes("unrelated.ps1"), "07: semantic LSP success does not append unrelated workspace text matches");

    // `chosen`: 1 declaration + 1 reference on line 2.
    const chosenHits = [
      { uri: countUri, range: span(1, 6, 12) },
      { uri: countUri, range: span(1, 44, 50) },
    ];
    const chosenDefs = [{ uri: countUri, range: span(1, 6, 12) }];
    const chosenRes = await tools.references("chosen", chosenHits, signal, chosenDefs);
    assert.match(chosenRes.output, /^chosen — 2 locations in 1 file \(1 declaration, 1 reference\):/);
    assert.match(chosenRes.output, /count\.ts:2 \[declaration col 7; reference col 45\]:/);
    assert.ok(!chosenRes.output.includes("unrelated.ps1"));

    // `twice`: 1 declaration on line 1 + 2 references on line 2 (comment/string on line 3 excluded by LSP).
    const twiceHits = [
      { uri: countUri, range: span(0, 9, 14) },
      { uri: countUri, range: span(1, 15, 20) },
      { uri: countUri, range: span(1, 21, 26) },
    ];
    const twiceDefs = [{ uri: countUri, range: span(0, 9, 14) }];
    const twiceRes = await tools.references("twice", twiceHits, signal, twiceDefs);
    assert.match(twiceRes.output, /^twice — 3 locations in 1 file \(1 declaration, 2 references\):/);
    assert.match(twiceRes.output, /count\.ts:1 \[declaration\]:/);
    assert.match(twiceRes.output, /count\.ts:2 \[2 references cols 16, 22\]:/);
    assert.ok(!twiceRes.output.includes("comment mentioning"), "comments/strings excluded");
    assert.ok(!twiceRes.output.includes("unrelated.ps1"));
  } finally { done(); }
});

// ------------------------------------------------------------------ 03: scoped edit diagnostics --

test("03: clean edit diagnostics explicitly scope to the edited file rather than implying workspace-wide validation", async () => {
  const { ws, tools, done } = workspace("scoped-diag");
  try {
    const basePath = path.join(ws, "base.ts");
    const clientPath = path.join(ws, "client.ts");
    fs.writeFileSync(basePath, "export const x: number = 1;\n");
    fs.writeFileSync(clientPath, "import { x } from './base';\nexport const y: number = x;\n");
    tabs.push({ input: { uri: uriOf(basePath) }, isDirty: false });
    // Even if client.ts has an error elsewhere in the workspace, editing base.ts reports clean scope for base.ts ONLY.
    report(clientPath, ["Type '2' is not assignable to type 'string'."]);
    hooks.onSave = (full) => { if (full === basePath) report(full, []); };
    const edited = await tools.editFile({ path: "base.ts", old_text: "x: number = 1", new_text: "x: 2 = 2" }, chat);
    assert.ok(edited.output.endsWith(" No new problems in base.ts."), edited.output);
    assert.ok(!edited.output.endsWith(" No new problems."), "never reports unscoped 'No new problems.'");

    // Errors in the checked file itself are still reported as before.
    hooks.onSave = (full) => { if (full === basePath) report(full, ["Cannot find name 'broken'."]); };
    const bad = await tools.editFile({ path: "base.ts", old_text: "x: 2 = 2", new_text: "x: 2 = broken" }, chat);
    assert.match(bad.output, /New problems in base\.ts now:/);
    assert.match(bad.output, /Cannot find name 'broken'/);
  } finally { done(); }
});

// ------------------------------------------------------------------ 04: targeted rename hints --

test("04: move_item uses full filename / path-qualified module stems and scopes external/scratch hints to parent dir only", async () => {
  const { ws, scratch, outside, tools, done } = workspace("rename-hints");
  try {
    /** @type {any} */ (tools)._rg = null;
    // Noisy workspace full of generic "move" identifiers and prose.
    fs.writeFileSync(path.join(ws, "script.ps1"), "Move-Item a b\n# move files around\n");
    fs.writeFileSync(path.join(ws, "helper.py"), "import shutil\nshutil.move('a', 'b')\n");
    fs.writeFileSync(path.join(ws, "doc.txt"), "Remember to move things carefully.\nSee ./move.txt for details.\n");

    // 1. Scratch rename move.txt -> moved.txt must NOT spray workspace Move-Item / shutil.move / doc.txt!
    const scratchMove = path.join(scratch, "move.txt");
    fs.writeFileSync(scratchMove, "scratch content\n");
    const scratchRes = await tools.moveItem({ from: scratchMove, to: path.join(scratch, "moved.txt") }, chat);
    assert.ok(!scratchRes.output.includes("Move-Item") && !scratchRes.output.includes("shutil.move") && !scratchRes.output.includes("doc.txt"),
      `scratch rename must not spray workspace: ${scratchRes.output}`);

    // 2. External/scratch rename solderRef924.txt -> renamed924.txt finds sibling refs.txt's ./solderRef924.txt!
    const extSrc = path.join(outside, "solderRef924.txt");
    fs.writeFileSync(extSrc, "hello\n");
    fs.writeFileSync(path.join(outside, "refs.txt"), "Read ./solderRef924.txt before starting.\n");
    fs.mkdirSync(path.join(outside, "nested"));
    fs.writeFileSync(path.join(outside, "nested", "deep.txt"), "solderRef924.txt deep\n");
    const extRes = await tools.moveItem({ from: extSrc, to: path.join(outside, "renamed924.txt") }, chat);
    assert.match(extRes.output, /These lines mention solderRef924\.txt/);
    assert.match(extRes.output, /refs\.txt:1:Read \.\/solderRef924\.txt/);
    assert.ok(!extRes.output.includes("deep.txt"), "external sibling scan stays bounded to parent directory");
    assert.ok(!extRes.output.includes("Move-Item"), "never sprays workspace");

    // 3. Workspace rename move.txt -> moved.txt matches exact move.txt in doc.txt, NOT Move-Item / shutil.move / prose!
    fs.writeFileSync(path.join(ws, "move.txt"), "ws content\n");
    const wsRes = await tools.moveItem({ from: "move.txt", to: "moved.txt" }, chat);
    assert.match(wsRes.output, /doc\.txt:2:See \.\/move\.txt/);
    assert.ok(!wsRes.output.includes("script.ps1"), "ignores Move-Item and prose");
    assert.ok(!wsRes.output.includes("helper.py"), "ignores shutil.move");
    assert.ok(!wsRes.output.includes("doc.txt:1:"), "ignores prose 'move' without .txt");

    // 4. Unsearchable external folder reports that external references weren't checked.
    const ext2 = path.join(outside, "lonely.txt");
    fs.writeFileSync(ext2, "x\n");
    const origSibling = tools.siblingMentions.bind(tools);
    tools.siblingMentions = async () => ({ checked: false, lines: [] });
    const unchecked = await tools.moveItem({ from: ext2, to: path.join(outside, "lonely2.txt") }, chat);
    tools.siblingMentions = origSibling;
    assert.ok(unchecked.output.includes(RESULTS.moveUnchecked), unchecked.output);
  } finally { done(); }
});

// ------------------------------------------------------------------ 05: dirty editor read + approved/declined save --

test("05: read_file flags dirty buffer; edit_file/write_file note unsaved save after Allow and leave buffer+disk intact on Decline", async () => {
  const { ws, tools, done } = workspace("dirty-ux");
  try {
    const filePath = path.join(ws, "draft.txt");
    fs.writeFileSync(filePath, "saved on disk\nline two\n");

    // Clean read has no unsaved warning.
    const cleanRead = await tools.readFile({ path: "draft.txt" }, chat);
    assert.ok(!cleanRead.output.includes(RESULTS.readUnsaved), cleanRead.output);
    assert.ok(!cleanRead.summary.includes("unsaved"), cleanRead.summary);

    // Dirty open document: read_file flags unsaved state clearly.
    const doc = openDoc(filePath, { text: "unsaved editor edit\nline two\n", isDirty: true });
    const dirtyRead = await tools.readFile({ path: "draft.txt" }, chat);
    assert.ok(dirtyRead.output.startsWith(RESULTS.readUnsaved + "\n"), dirtyRead.output);
    assert.ok(dirtyRead.output.includes("unsaved editor edit"), dirtyRead.output);
    assert.match(dirtyRead.summary, /· unsaved$/);

    // Engine approval flow: Decline leaves both dirty editor buffer and disk untouched; Allow saves and reports unsaved inclusion.
    const runViaEngine = async (/** @type {"decline" | "allow"} */ decision, /** @type {"edit_file" | "write_file"} */ toolName, /** @type {any} */ args) => {
      let askedReason = "";
      let turn = 0;
      const client = {
        reply: async () => turn++ === 0
          ? { content: "", finishReason: "tool_calls", calls: [{ id: "c1", name: toolName, arguments: JSON.stringify(args) }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
          : { content: "Done.", finishReason: "stop", calls: [], usage: { prompt_tokens: 20, completion_tokens: 5 } },
      };
      const host = {
        systemPrompt: async () => "SYSTEM",
        needsApproval: (/** @type {string} */ n, /** @type {any} */ a) => tools.needsApproval(n, a),
        approvalStamp: (/** @type {string} */ n, /** @type {any} */ a) => tools.approvalStamp(n, a),
        runTool: (/** @type {string} */ n, /** @type {any} */ a, /** @type {any} */ c) => tools.run(n, a, c),
        save: async () => {},
      };
      const engine = new Engine({
        client: /** @type {any} */ (client),
        host: /** @type {any} */ (host),
        retryDelays: [0, 0],
        settings: () => /** @type {any} */ ({ model: "model-a", compactAt: 100_000, maxRounds: 5, readOnly: false }),
        onEvent: (/** @type {any} */ ev) => {
          if (ev.type === "approval") {
            askedReason = ev.reason;
            setImmediate(() => engine.decide(ev.id, { decision }));
          }
        },
      });
      const c = Engine.newChat();
      await engine.ask(c, "update draft");
      const toolMsg = c.messages.find((m) => m.role === "tool");
      return { askedReason, toolContent: String(toolMsg?.content || "") };
    };

    // Decline edit_file: both dirty buffer and disk remain untouched!
    const declined = await runViaEngine("decline", "edit_file", { path: "draft.txt", old_text: "line two", new_text: "LINE TWO" });
    assert.match(declined.askedReason, /unsaved changes/i);
    assert.equal(declined.toolContent, TEXTS.declined);
    assert.equal(doc.isDirty, true, "dirty buffer remains dirty after decline");
    assert.equal(doc.getText(), "unsaved editor edit\nline two\n", "dirty buffer unchanged after decline");
    assert.equal(fs.readFileSync(filePath, "utf8"), "saved on disk\nline two\n", "disk unchanged after decline");

    // Allow edit_file: saves both existing unsaved changes and the edit, and tells the agent!
    const allowedEdit = await runViaEngine("allow", "edit_file", { path: "draft.txt", old_text: "line two", new_text: "LINE TWO" });
    assert.match(allowedEdit.askedReason, /unsaved changes/i);
    assert.ok(allowedEdit.toolContent.includes(RESULTS.savedUnsaved), allowedEdit.toolContent);
    assert.equal(doc.isDirty, false);
    assert.equal(fs.readFileSync(filePath, "utf8"), "unsaved editor edit\nLINE TWO\n");

    // Dirty again -> Allow write_file explains whole-buffer replacement (distinct from edit_file's savedUnsaved).
    doc.text = "another unsaved edit\n";
    doc.isDirty = true;
    const allowedWrite = await runViaEngine("allow", "write_file", { path: "draft.txt", content: "full replacement\n" });
    assert.match(allowedWrite.askedReason, /replace the whole buffer.*Undo/i);
    assert.ok(allowedWrite.toolContent.includes(RESULTS.replacedUnsaved), allowedWrite.toolContent);
    assert.ok(!allowedWrite.toolContent.includes(RESULTS.savedUnsaved), allowedWrite.toolContent);
    assert.equal(fs.readFileSync(filePath, "utf8"), "full replacement\n");
  } finally { done(); }
});

// ------------------------------------------------------------------ 06: mixed line endings --

test("06: closed mixed-EOL edit preserves unrelated line endings, BOM, Undo and conflict checks; open mixed-EOL tab warns on normalization", async () => {
  const { ws, tools, done } = workspace("mixed-eol");
  try {
    // 1. Plain UTF-8 closed file with mixed CRLF and LF: unrelated two\n stays LF byte-for-byte.
    const mixedPath = path.join(ws, "mixed.txt");
    const orig = "one\r\ntwo\nthree\r\nfour";
    fs.writeFileSync(mixedPath, orig, "utf8");
    const res = await tools.editFile({ path: "mixed.txt", old_text: "four", new_text: "FOUR" }, chat);
    assert.equal(fs.readFileSync(mixedPath, "utf8"), "one\r\ntwo\nthree\r\nFOUR", "unrelated two\\n preserved byte-for-byte");
    assert.ok(!res.output.includes("normalized mixed line endings"), res.output);
    // Undo restores exact original bytes!
    await tools.undo(res.change);
    assert.equal(fs.readFileSync(mixedPath, "utf8"), orig, "Undo restores exact mixed-EOL bytes");

    // 2. replace_all on closed mixed-EOL file preserves unrelated mixed EOLs between matches.
    const allPath = path.join(ws, "mixed-all.txt");
    fs.writeFileSync(allPath, "aa\r\ntwo\nthree\r\naa", "utf8");
    await tools.editFile({ path: "mixed-all.txt", old_text: "aa", new_text: "BB", replace_all: true }, chat);
    assert.equal(fs.readFileSync(allPath, "utf8"), "BB\r\ntwo\nthree\r\nBB");

    // 3. UTF-8 BOM and UTF-16LE BOM closed mixed-EOL files preserve BOM + exact mixed EOLs + Undo.
    const bom8Path = path.join(ws, "bom8.txt");
    const bom8Orig = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\nfour", "utf8")]);
    fs.writeFileSync(bom8Path, bom8Orig);
    const bom8Edit = await tools.editFile({ path: "bom8.txt", old_text: "four", new_text: "FOUR" }, chat);
    const bom8Expected = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\nFOUR", "utf8")]);
    assert.ok(fs.readFileSync(bom8Path).equals(bom8Expected), "UTF-8 BOM + mixed EOLs preserved");
    await tools.undo(bom8Edit.change);
    assert.ok(fs.readFileSync(bom8Path).equals(bom8Orig), "UTF-8 BOM + mixed EOLs restored by Undo");

    const bom16Path = path.join(ws, "bom16.txt");
    const bom16Orig = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("one\r\ntwo\nfour", "utf16le")]);
    fs.writeFileSync(bom16Path, bom16Orig);
    const bom16Edit = await tools.editFile({ path: "bom16.txt", old_text: "four", new_text: "FOUR" }, chat);
    const bom16Expected = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("one\r\ntwo\nFOUR", "utf16le")]);
    assert.ok(fs.readFileSync(bom16Path).equals(bom16Expected), "UTF-16LE BOM + mixed EOLs preserved");
    await tools.undo(bom16Edit.change);
    assert.ok(fs.readFileSync(bom16Path).equals(bom16Orig), "UTF-16LE BOM + mixed EOLs restored by Undo");

    // 3b. Conflict check: external modification before commit aborts closed mixed-EOL edit cleanly without clobbering.
    const conflictPath = path.join(ws, "conflict.txt");
    fs.writeFileSync(conflictPath, "one\r\ntwo\nfour", "utf8");
    const origBackup = tools.backupBytes.bind(tools);
    tools.backupBytes = async (/** @type {any} */ ch, /** @type {any} */ f, /** @type {Buffer} */ d) => {
      const b = await origBackup(ch, f, d);
      fs.writeFileSync(conflictPath, "external\r\nchange\n", "utf8");
      return b;
    };
    const conflictRes = await tools.run("edit_file", { path: "conflict.txt", old_text: "four", new_text: "FOUR" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000) }));
    tools.backupBytes = origBackup;
    assert.equal(conflictRes.failed, true);
    assert.equal(fs.readFileSync(conflictPath, "utf8"), "external\r\nchange\n", "concurrent external edit is preserved");

    // 4. Open VS Code TextDocument backed by mixed-EOL disk file: warns explicitly when VS Code normalizes to CRLF.
    const openMixedPath = path.join(ws, "open-mixed.txt");
    fs.writeFileSync(openMixedPath, "one\r\ntwo\nthree\r\nfour", "utf8");
    openDoc(openMixedPath, { eol: 2 }); // VS Code loads with CRLF
    const openEdit = await tools.editFile({ path: "open-mixed.txt", old_text: "four", new_text: "FOUR" }, chat);
    assert.ok(openEdit.output.includes(RESULTS.mixedEolNormalized("CRLF")), openEdit.output);
    assert.equal(fs.readFileSync(openMixedPath, "utf8"), "one\r\ntwo\r\nthree\r\nFOUR");
  } finally { done(); }
});

test("P1-1, P1-2, P2-3 & P3-11: Review->Undo mixed-EOL fidelity, EOL-only undoStatus, lossy round-trip refusal, and closed mixed .ts diagnostics", async () => {
  const { ws, tools, done } = workspace("mixed-review-fidelity");
  try {
    // P1-1 & P2-3: Closed mixed.ts loads an actual TextDocument before background TypeScript diagnostics on Edit #1 and Edit #2
    // while keeping // second\n intact, AND Review -> Undo (with clean target tab open) restores exact original mixed-EOL bytes!
    const tsPath = path.join(ws, "mixed.ts");
    const tsOrig = 'export const a: number = 1;\r\n// second\n// third\r\n// fourth';
    fs.writeFileSync(tsPath, tsOrig, "utf8");
    hooks.onTab = (full) => {
      if (full === tsPath) {
        // Mirror real VS Code: TypeScript only diagnoses when a TextDocument is actually loaded in textDocuments!
        const loaded = docs.find((d) => d.uri.fsPath.toLowerCase() === full.toLowerCase());
        if (!loaded) return;
        const text = loaded.getText();
        report(full, text.includes('"type error"') ? ["Type 'string' is not assignable to type 'number'."] : []);
      }
    };
    const edit1 = await tools.editFile({ path: "mixed.ts", old_text: "= 1", new_text: '= "type error"' }, chat);
    assert.match(edit1.output, /Type 'string' is not assignable to type 'number'/, "P2-3: closed mixed-EOL .ts loads doc and reports TS error");
    assert.equal(fs.readFileSync(tsPath, "utf8"), 'export const a: number = "type error";\r\n// second\n// third\r\n// fourth');
    assert.equal(edit1.change.rawBackup, true);
    assert.ok(fs.readFileSync(edit1.change.backup).equals(Buffer.from(tsOrig, "utf8")), "P1-2: backup stores exact raw bytes");

    // Simulate lingering clean doc left behind after background diagnostic tab closed, then Edit #2 still stays byte-safe
    // AND syncs its real `text` field on disk change so TypeScript sees the fixed text!
    const lingering = docs.find((d) => d.uri.fsPath.toLowerCase() === tsPath.toLowerCase()) || openDoc(tsPath, { eol: 2 });
    hooks.onTab = (full) => {
      if (full === tsPath) {
        lingering.text = fs.readFileSync(full, "utf8");
        report(full, lingering.getText().includes('"type error"') ? ["Type 'string' is not assignable to type 'number'."] : []);
      }
    };
    const edit2 = await tools.editFile({ path: "mixed.ts", old_text: '= "type error"', new_text: "= 2" }, chat);
    assert.ok(edit2.output.endsWith(" No new problems in mixed.ts."), edit2.output);
    assert.equal(fs.readFileSync(tsPath, "utf8"), "export const a: number = 2;\r\n// second\n// third\r\n// fourth", "P2-3: subsequent edit stays byte-safe");

    // Empty editor area auto-activation: when no activeTextEditor exists, VS Code activates the diagnostic tab;
    // Solder closes the clean diagnostic-only tab so a follow-up edit stays byte-safe.
    const emptyPath = path.join(ws, "empty-editor.ts");
    const emptyOrig = "export const e: number = 1;\r\n// keep-lf\n// third\r\n";
    fs.writeFileSync(emptyPath, emptyOrig, "utf8");
    const origExec = vscodeStub.commands.executeCommand;
    vscodeStub.window.activeTextEditor = undefined;
    vscodeStub.commands.executeCommand = async (/** @type {string} */ id, /** @type {any} */ uri, /** @type {any} */ pos) => {
      if (id === "vscode.open" && uri.fsPath.toLowerCase() === emptyPath.toLowerCase()) {
        const wasEmpty = !vscodeStub.window.activeTextEditor;
        tabs.push({ input: { uri: uriOf(uri.fsPath) }, isDirty: false, isActive: wasEmpty });
        if (wasEmpty) vscodeStub.window.activeTextEditor = { document: { uri: uriOf(uri.fsPath) } };
        setTimeout(() => {
          const d = docs.find((x) => x.uri.fsPath.toLowerCase() === emptyPath.toLowerCase());
          if (d) d.text = fs.readFileSync(emptyPath, "utf8");
          report(emptyPath, []);
        }, 5);
        return undefined;
      }
      return origExec(id, uri, pos);
    };
    try {
      const e1 = await tools.editFile({ path: "empty-editor.ts", old_text: "= 1", new_text: "= 2" }, chat);
      assert.equal(tabs.length, 0, "auto-activated diagnostic tab is closed when editor area started empty");
      vscodeStub.window.activeTextEditor = undefined;
      const e2 = await tools.editFile({ path: "empty-editor.ts", old_text: "= 2", new_text: "= 3" }, chat);
      assert.ok(!e2.output.includes("normalized mixed line endings"), e2.output);
      assert.equal(fs.readFileSync(emptyPath, "utf8"), "export const e: number = 3;\r\n// keep-lf\n// third\r\n");
      await tools.undo(e2.change);
      await tools.undo(e1.change);
      assert.equal(fs.readFileSync(emptyPath, "utf8"), emptyOrig, "two successive Undos restore exact bytes");

      // Exact Tab-instance & user-interaction protection: reopen-closed, split-right, cursor-move-then-switch-away,
      // and switch-away-and-back (without cursor move) must NEVER close user tabs.
      const activeListeners = new Set();
      const selListeners = new Set();
      const tabListeners = new Set();
      vscodeStub.window.onDidChangeActiveTextEditor = (/** @type {any} */ fn) => { activeListeners.add(fn); return { dispose() { activeListeners.delete(fn); } }; };
      vscodeStub.window.onDidChangeTextEditorSelection = (/** @type {any} */ fn) => { selListeners.add(fn); return { dispose() { selListeners.delete(fn); } }; };
      vscodeStub.window.tabGroups.onDidChangeTabs = (/** @type {any} */ fn) => { tabListeners.add(fn); return { dispose() { tabListeners.delete(fn); } }; };
      try {
        for (const mode of ["reopen", "split", "move-switch", "switch-back"]) {
          tabs.length = 0;
          vscodeStub.window.activeTextEditor = undefined;
          const p = path.join(ws, `tab-${mode}.ts`);
          fs.writeFileSync(p, "export const x: number = 1;\r\n// lf\n// end\r\n", "utf8");
          vscodeStub.commands.executeCommand = async (/** @type {string} */ id, /** @type {any} */ uri, /** @type {any} */ pos) => {
            if (id === "vscode.open" && uri.fsPath.toLowerCase() === p.toLowerCase()) {
              const created = { input: { uri: uriOf(p) }, isDirty: false, isActive: true };
              tabs.push(created);
              vscodeStub.window.activeTextEditor = { document: { uri: uriOf(p) } };
              setTimeout(() => {
                if (mode === "reopen") {
                  tabs.splice(tabs.indexOf(created), 1);
                  const reopened = { input: { uri: uriOf(p) }, isDirty: false, isActive: true };
                  tabs.push(reopened);
                  for (const fn of tabListeners) fn({ closed: [created], opened: [reopened], changed: [] });
                } else if (mode === "split") {
                  const split = { input: { uri: uriOf(p) }, isDirty: false, isActive: true };
                  tabs.push(split);
                  for (const fn of tabListeners) fn({ closed: [], opened: [split], changed: [] });
                } else if (mode === "move-switch") {
                  for (const fn of selListeners) fn({ textEditor: { document: { uri: uriOf(p) } }, kind: 1, selections: [] });
                  created.isActive = false;
                  vscodeStub.window.activeTextEditor = { document: { uri: uriOf(path.join(ws, "other.md")) } };
                } else if (mode === "switch-back") {
                  const otherEd = { document: { uri: uriOf(path.join(ws, "notes.md")) } };
                  created.isActive = false;
                  vscodeStub.window.activeTextEditor = otherEd;
                  for (const fn of activeListeners) fn(otherEd);
                  const backEd = { document: { uri: uriOf(p) } };
                  created.isActive = true;
                  vscodeStub.window.activeTextEditor = backEd;
                  for (const fn of activeListeners) fn(backEd);
                }
                report(p, []);
              }, 5);
              return undefined;
            }
            return origExec(id, uri, pos);
          };
          await tools.editFile({ path: `tab-${mode}.ts`, old_text: "= 1", new_text: "= 2" }, chat);
          assert.equal(tabs.length, mode === "split" ? 2 : 1, `user-tab protection (${mode}) keeps user tab(s) open`);
        }
      } finally {
        tabs.length = 0;
        delete vscodeStub.window.onDidChangeActiveTextEditor;
        delete vscodeStub.window.onDidChangeTextEditorSelection;
        delete vscodeStub.window.tabGroups.onDidChangeTabs;
      }
    } finally {
      vscodeStub.commands.executeCommand = origExec;
      vscodeStub.window.activeTextEditor = undefined;
    }

    // Stale lingering doc + early empty diagnostic event: freshness failure MUST override early `heard=true` and withhold clean claim!
    const stalePath = path.join(ws, "stale-early.ts");
    fs.writeFileSync(stalePath, "export const s: number = 1;\r\n// lf\n// end\r\n", "utf8");
    const staleDoc = openDoc(stalePath, { text: "export const s: number = 1;\r\n// lf\r\n// end\r\n", eol: 2 });
    tools._bgClosedMixed.add(stalePath.toLowerCase());
    hooks.onTab = (full) => {
      if (full === stalePath) {
        // Emit early empty diagnostic event while staleDoc.text is NEVER refreshed to the edited text!
        report(full, []);
      }
    };
    const staleEdit = await tools.editFile({ path: "stale-early.ts", old_text: "= 1", new_text: '= "still broken"' }, chat);
    assert.ok(!/No new problems/.test(staleEdit.output), `stale doc must override early heard event and withhold clean claim: ${staleEdit.output}`);
    assert.equal(staleDoc.text, "export const s: number = 1;\r\n// lf\r\n// end\r\n");

    // Cold unprimed closed CODE_FILE timing out silently (!heard, !_diagnosed.has(lang)) MUST withhold "No new problems"!
    const coldWs = workspace("cold-unprimed-timeout");
    try {
      const coldPath = path.join(coldWs.ws, "cold.ts");
      fs.writeFileSync(coldPath, "export const c: number = 1;\r\n// lf\n// end\r\n", "utf8");
      hooks.onTab = null; // never emits diagnostics (simulating slow/unprimed tsserver timeout)
      const coldRes = await coldWs.tools.editFile({ path: "cold.ts", old_text: "= 1", new_text: '= "broken"' }, chat);
      assert.ok(!/No new problems/.test(coldRes.output), `cold unprimed timeout must withhold clean claim: ${coldRes.output}`);
    } finally { coldWs.done(); }

    // P2-3 negative guard: if openTextDocument fails for a closed mixed-EOL .ts file, NEVER emit a false "No new problems".
    const unloadablePath = path.join(ws, "unloadable.ts");
    fs.writeFileSync(unloadablePath, "export const b: number = 1;\r\n// two\n// three\r\n", "utf8");
    const origOpenTextDoc = vscodeStub.workspace.openTextDocument;
    vscodeStub.workspace.openTextDocument = async (/** @type {any} */ u) => {
      if (String(u?.fsPath || u).toLowerCase() === unloadablePath.toLowerCase()) throw new Error("load failed");
      return origOpenTextDoc(u);
    };
    try {
      const noDocEdit = await tools.editFile({ path: "unloadable.ts", old_text: "= 1", new_text: '= "broken"' }, chat);
      assert.ok(!/No new problems/.test(noDocEdit.output), `P2-3: must withhold clean claim when document fails to load: ${noDocEdit.output}`);
    } finally {
      vscodeStub.workspace.openTextDocument = origOpenTextDoc;
    }

    // Simulate Review opening a clean tab on mixed.ts, then Undo restores exact bytes (// second\n stays LF!).
    tabs.push({ input: { uri: uriOf(tsPath) }, isDirty: false });
    assert.equal(tools.undoStatus(edit2.change), "", "clean reviewed tab reports empty undoStatus");
    await tools.undo(edit2.change);
    assert.equal(fs.readFileSync(tsPath, "utf8"), 'export const a: number = "type error";\r\n// second\n// third\r\n// fourth', "P1-1: Review -> Undo preserves mixed EOLs byte-for-byte");

    // EOL-only external write is detected consistently by BOTH undoStatus and undo.
    fs.writeFileSync(tsPath, 'export const a: number = "type error";\r\n// second\r\n// third\r\n// fourth', "utf8");
    assert.equal(tools.undoStatus(edit1.change), "changed", "P1-1: EOL-only external edit detected by undoStatus");
    await assert.rejects(() => tools.undo(edit1.change), /has changed since that step/);

    // Silent closed .ps1 still opens 0 background tabs (preserves VPN/SMB speedup).
    const psPath = path.join(ws, "silent.ps1");
    fs.writeFileSync(psPath, "Write-Host 1\r\n# two\nWrite-Host 3\r\n", "utf8");
    let psTabs = 0;
    hooks.onTab = (full) => { if (full === psPath) psTabs++; };
    await tools.editFile({ path: "silent.ps1", old_text: "Write-Host 3", new_text: "Write-Host 4" }, chat);
    assert.equal(psTabs, 0, "silent closed .ps1 never opens a background diagnostic tab");

    // P1-2: Lossy decode inputs (double UTF-8 BOM, UTF-8 BOM + invalid UTF-8 byte 0xE9, truncated odd-length UTF-16LE) are refused with disk untouched.
    const lossyCases = [
      ["double-bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from("one\r\ntwo\nthree\r\nfour", "utf8")])],
      ["bom-bad-utf8.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0x63, 0x61, 0x66, 0xe9, 0x0a]), Buffer.from("one\r\ntwo\nthree\r\nfour", "utf8")])],
      ["odd-utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("one\r\ntwo\nthree\r\nfour", "utf16le"), Buffer.from([0x41])])],
    ];
    for (const [name, bytes] of lossyCases) {
      const full = path.join(ws, /** @type {string} */ (name));
      fs.writeFileSync(full, /** @type {Buffer} */ (bytes));
      const res = await tools.run("edit_file", { path: name, old_text: "four", new_text: "FOUR" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000) }));
      assert.equal(res.failed, true, `P1-2 (${name}) must refuse lossy round-trip`);
      assert.ok(fs.readFileSync(full).equals(/** @type {Buffer} */ (bytes)), `P1-2 (${name}) leaves disk bytes untouched`);
    }

    // P3-11: Large mixed-EOL edit via compact crlfLfPos map preserves exact bytes cleanly.
    const bigPath = path.join(ws, "big-mixed.txt");
    const bigOrig = "line\r\n".repeat(20_000) + "bare\n" + "line\r\n".repeat(20_000) + "tail_end";
    fs.writeFileSync(bigPath, bigOrig, "utf8");
    await tools.editFile({ path: "big-mixed.txt", old_text: "tail_end", new_text: "TAIL_END" }, chat);
    const bigAfter = fs.readFileSync(bigPath, "utf8");
    assert.equal(bigAfter, "line\r\n".repeat(20_000) + "bare\n" + "line\r\n".repeat(20_000) + "TAIL_END");
  } finally { done(); }
});

// ------------------------------------------------------------------ 08 & 09: ambiguous symbols + external fallback --

test("08 & 09: ambiguous symbols(file, name) discloses other occurrences; external fallback checks target file and names scope", async () => {
  const { outside, tools, done } = workspace("symbols-ambig-fallback");
  try {
    /** @type {any} */ (tools)._rg = null;
    const basePath = path.join(outside, "base.ts");
    const clientPath = path.join(outside, "client.ts");
    fs.writeFileSync(basePath, "export function countStars(n: number) { return n; }\n");
    fs.writeFileSync(clientPath, [
      "import { countStars } from './base';",
      "// countStars comment on line 2",
      "const label = 'countStars';",
      "const a = countStars(1);",
      "function countStars() { return 0; }",
    ].join("\n") + "\n");
    tools.attached.add(path.resolve(basePath).toLowerCase());
    tools.attached.add(path.resolve(clientPath).toLowerCase());

    const signal = AbortSignal.timeout(10_000);
    hooks.onCommand = (id, uri, pos) => {
      if (id === "vscode.executeDocumentSymbolProvider" && same(uri, clientPath)) {
        return [{ name: "countStars", kind: 11, range: span(4, 0, 35), selectionRange: span(4, 9, 19), children: [] }];
      }
      if (id === "vscode.executeDefinitionProvider" && same(uri, clientPath)) {
        if (pos.line === 4) return [{ uri: uriOf(clientPath), range: span(4, 9, 19) }];
        if (pos.line === 0) return [{ uri: uriOf(basePath), range: span(0, 16, 26) }];
        // Line 2 (comment) / line 3 (string): no semantic definition.
        return [];
      }
      if (id === "vscode.executeReferenceProvider" && same(uri, clientPath)) {
        if (pos.line === 4) return [{ uri: uriOf(clientPath), range: span(4, 9, 19) }];
        return [];
      }
      return [];
    };

    // 08a: symbols(client.ts, countStars) without `line` picks line 5 AND discloses lines 1, 2, 3, 4.
    const ambigDef = await tools.symbols({ path: clientPath, name: "countStars" }, signal);
    assert.match(ambigDef.output, /Looked up countStars at .*client\.ts:5\./);
    assert.match(ambigDef.output, /also appears on lines 1, 2, 3, 4; pass line to target another occurrence/);

    // 08b: symbols(client.ts, countStars, find: "references") without `line` discloses lines not in found (1, 2, 3, 4).
    const ambigRef = await tools.symbols({ path: clientPath, name: "countStars", find: "references" }, signal);
    assert.match(ambigRef.output, /Looked up countStars at .*client\.ts:5\./);
    assert.match(ambigRef.output, /also appears on lines 1, 2, 3, 4; pass line to target another occurrence/);

    // 08c: explicit `line: 1` resolves to base.ts:1 with NO ambiguity note.
    const explicitDef = await tools.symbols({ path: clientPath, name: "countStars", line: 1 }, signal);
    assert.match(explicitDef.output, /base\.ts 1–1:/);
    assert.ok(!explicitDef.output.includes("also appears on"), explicitDef.output);

    // 09a: semantic definition on line 2 (comment) returns [] -> fallback includes external client.ts itself!
    const commentDef = await tools.symbols({ path: clientPath, name: "countStars", line: 2 }, signal);
    assert.ok(!commentDef.output.includes("no whole-word text matches"), commentDef.output);
    assert.match(commentDef.output, /Whole-word text matches in .*client\.ts instead/);
    assert.match(commentDef.output, /client\.ts:1:import \{ countStars \}/);
    assert.match(commentDef.output, /use search to check elsewhere/i);

    // 09b: genuinely absent name in external file names the scope searched cleanly (via textFallback directly).
    const doc = await vscodeStub.workspace.openTextDocument(uriOf(clientPath));
    const none = await tools.textFallback("nonexistentSymbol", "definition", signal, { file: tools.resolve(clientPath), document: doc });
    assert.match(none.output, /no whole-word text matches were found in .*client\.ts\. Use search to check other files\./);

    // P2-4: External/scratch name miss (no position in file) stays scoped to external file, never searching workspace!
    const { ws, scratch, tools: tools2, done: done2 } = workspace("ext-miss-dirty-scratch");
    try {
      /** @type {any} */ (tools2)._rg = null;
      fs.writeFileSync(path.join(ws, "x.txt"), "export const uniqueworkspaceword = 1;\n");
      const badExt = path.join(outside, "bad.txt");
      fs.writeFileSync(badExt, "only word here\n");
      tools2.attached.add(path.resolve(badExt).toLowerCase());
      const extMiss = await tools2.symbols({ path: badExt, name: "uniqueworkspaceword", find: "references" }, signal);
      assert.ok(!extMiss.output.includes("x.txt"), `P2-4: external miss must not search workspace: ${extMiss.output}`);
      assert.match(extMiss.output, /no whole-word text matches were found in .*bad\.txt/);

      // P2-5: Dirty target buffer in scratch supersedes stale disk lines before merging sibling matches.
      const targetScratch = path.join(scratch, "target.txt");
      const siblingScratch = path.join(scratch, "sibling.txt");
      fs.writeFileSync(targetScratch, "token disk stale\ntoken removed\n");
      fs.writeFileSync(siblingScratch, "token sibling hit\n");
      openDoc(targetScratch, { text: "token live draft\nremoved\n", isDirty: true });
      const scratchDirty = await tools2.symbols({ path: targetScratch, name: "token", find: "references" }, signal);
      assert.ok(scratchDirty.output.includes("token live draft"), `P2-5: must include live dirty line: ${scratchDirty.output}`);
      assert.ok(scratchDirty.output.includes("token sibling hit"), `P2-5: keeps sibling match: ${scratchDirty.output}`);
      assert.ok(!scratchDirty.output.includes("token disk stale"), `P2-5: must exclude stale disk line 1: ${scratchDirty.output}`);
      assert.ok(!scratchDirty.output.includes("token removed"), `P2-5: must exclude stale disk line 2: ${scratchDirty.output}`);

      // P3-10: Omitted-line lookup with multiple matching lines and no semantic hit still notes checked line + pass line guidance.
      const multiComment = path.join(outside, "markers.ts");
      fs.writeFileSync(multiComment, "// marker one\nconst s = 'marker';\n// marker three\n");
      tools2.attached.add(path.resolve(multiComment).toLowerCase());
      const noHitMulti = await tools2.symbols({ path: multiComment, name: "marker" }, signal);
      assert.match(noHitMulti.output, /Looked up marker at .*markers\.ts:1\./);
      assert.match(noHitMulti.output, /also appears on lines 2, 3; pass line to target another occurrence/);
    } finally { done2(); }
  } finally { done(); }
});

// ------------------------------------------------------------------ 10: multiline search (rg + JS worker, LF + CRLF) --

for (const [label, rgPath] of ENGINES) {
  test(`10: multiline literal and regex search match LF and CRLF identically (${label})`, async () => {
    const { ws, tools, done } = workspace(`multiline-${label.replace(/\s+/g, "-")}`);
    try {
      /** @type {any} */ (tools)._rg = rgPath;
      fs.mkdirSync(path.join(ws, "sub"));
      fs.writeFileSync(path.join(ws, "sub", "lf.txt"), "top\nalpha\ncafé\nmid\nalpha\ncafé\nbottom\n");
      fs.writeFileSync(path.join(ws, "sub", "crlf.txt"), "top\r\nalpha\r\ncafé\r\nmid\r\nalpha\r\ncafé\r\nbottom\r\n");
      const signal = AbortSignal.timeout(15_000);

      // 1. Literal multiline (regex: false) with real newline matches BOTH LF and CRLF with exact 1-based line numbers.
      const lit = await tools.run("search", { query: "alpha\ncafé", regex: false, path: "sub" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(lit.failed, undefined, lit.output);
      assert.deepEqual(lit.output.split("\n").sort(), [
        "sub/crlf.txt:2:alpha", "sub/crlf.txt:3:café", "sub/crlf.txt:5:alpha", "sub/crlf.txt:6:café",
        "sub/lf.txt:2:alpha", "sub/lf.txt:3:café", "sub/lf.txt:5:alpha", "sub/lf.txt:6:café",
      ]);

      // 2. Literal multiline with files_only: true returns exact match counts per file.
      const litFiles = await tools.run("search", { query: "alpha\ncafé", regex: false, path: "sub", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(litFiles.output, "sub/crlf.txt (2)\nsub/lf.txt (2)");

      // 3. Literal multiline with context_lines: 1 shows merged numbered context cleanly.
      const litCtx = await tools.run("search", { query: "alpha\ncafé", regex: false, path: "sub/crlf.txt", context_lines: 1 }, /** @type {any} */ ({ chat, signal }));
      assert.match(litCtx.output, /sub\/crlf\.txt \(lines 1–7\):/);
      assert.match(litCtx.output, /2\talpha\n3\tcafé/);

      // 4. Regex multiline alpha\r?\ncafé and ^alpha\r?\ncafé$ match BOTH LF and CRLF.
      for (const query of ["alpha\\r?\\ncafé", "^alpha\\r?\\ncafé$"]) {
        const rx = await tools.run("search", { query, regex: true, path: "sub" }, /** @type {any} */ ({ chat, signal }));
        assert.equal(rx.failed, undefined, `${query}: ${rx.output}`);
        assert.deepEqual(rx.output.split("\n").sort(), [
          "sub/crlf.txt:2:alpha", "sub/crlf.txt:3:café", "sub/crlf.txt:5:alpha", "sub/crlf.txt:6:café",
          "sub/lf.txt:2:alpha", "sub/lf.txt:3:café", "sub/lf.txt:5:alpha", "sub/lf.txt:6:café",
        ], query);
      }

      // 5. Mandatory CR multiline regex matches ONLY CRLF.
      const crOnly = await tools.run("search", { query: "alpha\\r\\ncafé", regex: true, path: "sub", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(crOnly.output, "sub/crlf.txt (2)");

      // 6. P2-7: Raw multiline regex parity: alpha\ncafé matches LF only; alpha[\r\n]{2}café matches CRLF only.
      const lfOnlyRx = await tools.run("search", { query: "alpha\\ncafé", regex: true, path: "sub", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(lfOnlyRx.output, "sub/lf.txt (2)", `P2-7 (${label}): alpha\\ncafé regex matches LF only`);
      const crlfClassRx = await tools.run("search", { query: "alpha[\\r\\n]{2}café", regex: true, path: "sub", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(crlfClassRx.output, "sub/crlf.txt (2)", `P2-7 (${label}): alpha[\\r\\n]{2}café matches CRLF only`);

      // 6b. P2-2: Multiline ^ and $ anchors treat \r\n as an atomic line boundary (never matching between \r and \n)
      // across single-file, directory, and files_only modes in both engines.
      fs.mkdirSync(path.join(ws, "anchors"));
      fs.writeFileSync(path.join(ws, "anchors", "crlf-none.txt"), "first\r\nsecond\r\n");
      fs.writeFileSync(path.join(ws, "anchors", "crlf-blank.txt"), "first\r\n\r\nsecond\r\n");
      fs.writeFileSync(path.join(ws, "anchors", "lf-blank.txt"), "first\n\nsecond\n");
      fs.writeFileSync(path.join(ws, "anchors", "controls.txt"), "same\r\nother \r\nother\r\n");
      // Absent blank line on CRLF: ^\r?\n -> 0 matches in single-file and files_only.
      const noBlankOne = await tools.run("search", { query: "^\\r?\\n", regex: true, path: "anchors/crlf-none.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.match(noBlankOne.output, /No matches/, `P2-2 (${label}) single-file ^\\r?\\n on CRLF without blank line`);
      const noBlankFiles = await tools.run("search", { query: "^\\r?\\n", regex: true, path: "anchors/crlf-none.txt", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.match(noBlankFiles.output, /No matches/, `P2-2 (${label}) files_only ^\\r?\\n on CRLF without blank line`);
      // Real blank line on CRLF: ^\r?\n -> line 2 only in single-file, directory, and files_only.
      const oneBlankOne = await tools.run("search", { query: "^\\r?\\n", regex: true, path: "anchors/crlf-blank.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(oneBlankOne.output, "anchors/crlf-blank.txt:2:", `P2-2 (${label}) single-file ^\\r?\\n on CRLF with one blank line`);
      const oneBlankDir = await tools.run("search", { query: "^\\r?\\n", regex: true, path: "anchors" }, /** @type {any} */ ({ chat, signal }));
      assert.deepEqual(oneBlankDir.output.split("\n").sort(), ["anchors/crlf-blank.txt:2:", "anchors/lf-blank.txt:2:"], `P2-2 (${label}) dir ^\\r?\\n`);
      const oneBlankDirFiles = await tools.run("search", { query: "^\\r?\\n", regex: true, path: "anchors", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.equal(oneBlankDirFiles.output, "anchors/crlf-blank.txt (1)\nanchors/lf-blank.txt (1)", `P2-2 (${label}) dir files_only ^\\r?\\n`);
      // Mid-CRLF $ blocked: ^first\r?\nsecond\r$ -> 0 matches; ^first\r?\nsecond$ -> lines 1-2.
      const midCrDollar = await tools.run("search", { query: "^first\\r?\\nsecond\\r$", regex: true, path: "anchors/crlf-none.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.match(midCrDollar.output, /No matches/, `P2-2 (${label}) ^first\\r?\\nsecond\\r$ never matches mid-CRLF`);
      const midCrDollarDir = await tools.run("search", { query: "^first\\r?\\nsecond\\r$", regex: true, path: "anchors", files_only: true }, /** @type {any} */ ({ chat, signal }));
      assert.match(midCrDollarDir.output, /No matches/, `P2-2 (${label}) dir files_only ^first\\r?\\nsecond\\r$`);
      const crlfAnchored = await tools.run("search", { query: "^first\\r?\\nsecond$", regex: true, path: "anchors/crlf-none.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(crlfAnchored.output, "anchors/crlf-none.txt:1:first\nanchors/crlf-none.txt:2:second", `P2-2 (${label}) ^first\\r?\\nsecond$ matches CRLF lines 1-2`);
      // Controls: ^same$, same\r, ^same$|^other[\r ].
      const ctrlSame = await tools.run("search", { query: "^same$", regex: true, path: "anchors/controls.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(ctrlSame.output, "anchors/controls.txt:1:same", `P2-2 (${label}) ^same$ control`);
      const ctrlSameCr = await tools.run("search", { query: "same\\r", regex: true, path: "anchors/controls.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(ctrlSameCr.output, "anchors/controls.txt:1:same", `P2-2 (${label}) same\\r control`);
      const ctrlAlt = await tools.run("search", { query: "^same$|^other[\\r ]", regex: true, path: "anchors/controls.txt" }, /** @type {any} */ ({ chat, signal }));
      assert.equal(ctrlAlt.output, "anchors/controls.txt:1:same\nanchors/controls.txt:2:other ", `P2-2 (${label}) ^same$|^other[\\r ] control`);

      // 7. P2-6: Negated newline classes (a[^\n], a[^\r\n]) stay single-line and count matching lines (2, not 6/61).
      fs.writeFileSync(path.join(ws, "sub", "neg.txt"), "aa aa aa\r\naa aa aa\n");
      fs.writeFileSync(path.join(ws, "sub", "neg60.txt"), "aa ".repeat(60) + "\r\naa\n");
      for (const q of ["a[^\\n]", "a[^\\r\\n]"]) {
        const neg2 = await tools.run("search", { query: q, regex: true, path: "sub/neg.txt", files_only: true }, /** @type {any} */ ({ chat, signal }));
        assert.equal(neg2.output, "sub/neg.txt (2)", `P2-6 (${label}) ${q}`);
        const neg60 = await tools.run("search", { query: q, regex: true, path: "sub/neg60.txt", files_only: true }, /** @type {any} */ ({ chat, signal }));
        assert.equal(neg60.output, "sub/neg60.txt (2)", `P2-6 (${label}) 60-on-line1 ${q}`);
      }

      // 8. P2-7: Directory-mode 30 repeats of 2-line literal (60 lines) caps consistently at 50 lines with accurate "matching lines" note in both engines.
      fs.mkdirSync(path.join(ws, "rep"));
      fs.writeFileSync(path.join(ws, "rep", "many.txt"), "alpha\ncafé\n".repeat(30));
      const repDir = await tools.run("search", { query: "alpha\ncafé", regex: false, path: "rep" }, /** @type {any} */ ({ chat, signal }));
      const repLines = repDir.output.split("\n").filter((l) => l.startsWith("rep/many.txt:"));
      assert.equal(repLines.length, 50, `P2-7 (${label}): directory multiline caps at 50 emitted lines`);
      assert.match(repDir.output, /\(50\+ matching lines in: rep\/many\.txt\)/, `P2-7 (${label}): accurate matching-lines unit`);
      assert.ok(!repDir.output.includes("50+ matches in:"), `P2-7 (${label}): never emits misleading '50+ matches' for 30 two-line hits`);

      // 9. P3-8: Filename rename boundaries exclude ./my-app.ts and ./app.ts.map while matching ./app, ./lib/app, and ./app.ts.
      fs.mkdirSync(path.join(ws, "ren"));
      fs.writeFileSync(path.join(ws, "ren", "app.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(ws, "ren", "imports.ts"), [
        "import './app';",
        "import './lib/app';",
        "import './app.ts';",
        "import './my-app.ts';",
        "//# sourceMappingURL=./app.ts.map",
      ].join("\n") + "\n");
      const renMove = await tools.moveItem({ from: "ren/app.ts", to: "ren/renamed.ts" }, chat);
      assert.ok(renMove.output.includes("imports.ts:1:"), `P3-8 (${label}): matches ./app`);
      assert.ok(renMove.output.includes("imports.ts:2:"), `P3-8 (${label}): matches ./lib/app`);
      assert.ok(renMove.output.includes("imports.ts:3:"), `P3-8 (${label}): matches ./app.ts`);
      assert.ok(!renMove.output.includes("my-app.ts"), `P3-8 (${label}): excludes ./my-app.ts`);
      assert.ok(!renMove.output.includes("app.ts.map"), `P3-8 (${label}): excludes ./app.ts.map`);
    } finally { done(); }
  });
}

// ------------------------------------------------------------------ 11: overlapping matches in edit_file --

test("11: overlapping same-line matches in edit_file group into one context excerpt with 1-based column numbers", async () => {
  const { ws, tools, done } = workspace("overlap-edit");
  try {
    const filePath = path.join(ws, "a.txt");
    fs.writeFileSync(filePath, "aaa\nsecond\n");
    const res = await tools.run("edit_file", { path: "a.txt", old_text: "aa", new_text: "b" }, /** @type {any} */ ({ chat, signal: AbortSignal.timeout(10_000) }));
    assert.equal(res.failed, true);
    assert.equal(fs.readFileSync(filePath, "utf8"), "aaa\nsecond\n", "file left untouched");
    assert.match(res.output, /old_text appears 2 times in a\.txt \(at line 1 \(columns 1, 2\)\);/);
    assert.equal((res.output.match(/1\taaa/g) || []).length, 1, `context block must not be duplicated:\n${res.output}`);
    assert.ok(!res.output.includes("\n…\n"), "no separator between duplicate excerpts");
  } finally { done(); }
});

// ------------------------------------------------------------------ 12: reversed read_file bounds --

test("12: read_file rejects reversed bounds (end_line < start_line) before clamping while preserving EOF clipping", async () => {
  const { ws, tools, done } = workspace("read-bounds");
  try {
    const filePath = path.join(ws, "client.ts");
    fs.writeFileSync(filePath, "line1\nline2\nline3\nline4\nline5\n");
    const signal = AbortSignal.timeout(10_000);

    const rev1 = await tools.run("read_file", { path: "client.ts", start_line: 4, end_line: 2 }, /** @type {any} */ ({ chat, signal }));
    assert.equal(rev1.failed, true);
    assert.match(rev1.output, /Invalid line range: end_line \(2\) is less than start_line \(4\)\./);

    const rev2 = await tools.run("read_file", { path: "client.ts", start_line: 2100, end_line: 2099 }, /** @type {any} */ ({ chat, signal }));
    assert.equal(rev2.failed, true);
    assert.match(rev2.output, /Invalid line range: end_line \(2099\) is less than start_line \(2100\)\./);

    // Valid EOF clipping when start_line <= end_line and end_line > lineCount stays preserved.
    const eof = await tools.run("read_file", { path: "client.ts", start_line: 3, end_line: 999 }, /** @type {any} */ ({ chat, signal }));
    assert.equal(eof.failed, undefined, eof.output);
    assert.match(eof.output, /\(lines 3–6 of 6;/);
    assert.match(eof.output, /3\tline3\n4\tline4\n5\tline5/);
  } finally { done(); }
});
