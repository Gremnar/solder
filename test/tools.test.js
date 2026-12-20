// @ts-check
"use strict";
// The parts of src/tools.js that don't need a running VS Code, with a stand-in for the vscode module.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const KINDS = ["File", "Module", "Namespace", "Package", "Class", "Method", "Property", "Field", "Constructor", "Enum",
  "Interface", "Function", "Variable", "Constant", "String", "Number", "Boolean", "Array", "Object", "Key", "Null",
  "EnumMember", "Struct", "Event", "Operator", "TypeParameter"];
class Position { constructor(/** @type {number} */ line, /** @type {number} */ character) { this.line = line; this.character = character; } }
const SymbolKind = Object.fromEntries(KINDS.flatMap((name, index) => [[name, index], [index, name]]));
const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
  return request === "vscode" ? { SymbolKind, Position, Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) }, languages: { onDidChangeDiagnostics: () => ({ dispose() {} }) }, FileType: { File: 1, Directory: 2 },
    workspace: { textDocuments: [], getConfiguration: () => ({ get: (/** @type {string} */ _key, /** @type {any} */ fallback) => fallback }),
      fs: { stat: async (/** @type {any} */ uri) => { const st = fs.statSync(uri.fsPath); return { type: st.isDirectory() ? 2 : 1, size: st.size }; } },
      openTextDocument: async (/** @type {any} */ uri) => {
        const all = fs.readFileSync(uri.fsPath, "utf8").split(/\r\n|\r|\n/);
        return { lineCount: all.length, lineAt: (/** @type {number} */ i) => ({ text: all[i] }), getText: () => all.join("\n") };
      } } } : load.call(this, request, ...rest);
};
const { outlineEntries, parseStatus, parseNumstat, runGit, locations, positionOf } = require("../src/tools.js");

const at = (/** @type {number} */ start, /** @type {number} */ end) => ({ start: { line: start - 1 }, end: { line: end - 1 } });
const kind = (/** @type {number} */ k) => SymbolKind[k];
const NUL = String.fromCharCode(0);

test("an outline lists classes, methods and functions in file order, nested, with line ranges", () => {
  const symbols = [
    { name: "main", kind: SymbolKind.Function, range: at(205, 230), children: [
      { name: "local", kind: SymbolKind.Variable, range: at(206, 206) },
      { name: "helper", kind: SymbolKind.Function, range: at(210, 220) }] },
    { name: "App", kind: SymbolKind.Class, range: at(12, 200), children: [
      { name: "config", kind: SymbolKind.Property, range: at(14, 14) },
      { name: "start", kind: SymbolKind.Method, range: at(20, 45), children: [
        { name: "x", kind: SymbolKind.Constant, range: at(21, 21) },
        { name: "deep", kind: SymbolKind.Function, range: at(30, 40), children: [
          { name: "deeper", kind: SymbolKind.Function, range: at(31, 32) }] }] }] },
  ];
  assert.deepEqual(outlineEntries(symbols, kind), [
    "class App 12–200",
    "  property config 14",
    "  method start 20–45",
    "    function deep 30–40",
    "function main 205–230",
    "  function helper 210–220",
  ]);
});

test("flat symbol lists (SymbolInformation) work too, and odd names are tidied", () => {
  const symbols = [
    { name: "b", kind: SymbolKind.Function, location: { range: at(9, 12) } },
    { name: "  Heading\nwith a break ", kind: SymbolKind.String, location: { range: at(1, 8) } },
    { name: "", kind: SymbolKind.Function, location: { range: at(20, 21) } },
    { name: "no range", kind: SymbolKind.Function },
  ];
  assert.deepEqual(outlineEntries(symbols, kind), ["Heading with a break 1–8", "function b 9–12", "function (unnamed) 20–21"]);
});

test("a symbol's position: the given line, else where the outline declares it, else its first whole-word use", () => {
  const text = ["const total = 1; // subtotal", "function sum(a) { return total + a; }", "function total2() {}", "  total();"];
  const document = /** @type {any} */ ({ lineCount: text.length, lineAt: (/** @type {number} */ i) => ({ text: text[i] }) });
  const declared = [{ name: "total", kind: SymbolKind.Function, range: at(4, 4), selectionRange: at(4, 4) }];
  assert.deepEqual(positionOf(document, [], "total", 2), new Position(1, 25));
  assert.deepEqual(positionOf(document, declared, "total"), new Position(3, 2));
  assert.deepEqual(positionOf(document, [], "total"), new Position(0, 6), "not inside subtotal or total2");
  assert.equal(positionOf(document, [], "missing"), null);
  // An outline that names it with its parentheses (as TypeScript's workspace symbols do) still counts.
  assert.deepEqual(positionOf(document, [{ ...declared[0], name: "total()" }], "total"), new Position(3, 2));
});

test("a symbols name as meant: parentheses and a container are left off", () => {
  const { plainName } = require("../src/tools.js");
  assert.equal(plainName("parseRow()"), "parseRow");
  assert.equal(plainName(" parseRow(line: string) "), "parseRow");
  assert.equal(plainName("Parser.parse"), "parse");
  assert.equal(plainName("Parser::parse"), "parse");
  assert.equal(plainName("Parser#parse"), "parse");
  assert.equal(plainName("Get-Report"), "Get-Report");
  assert.equal(plainName("a.b.c"), "a.b.c", "a longer dotted name is left as it is");
});

test("Location and LocationLink results come out the same, without repeats", () => {
  const uri = { toString: () => "file:///a.js", fsPath: "a.js", scheme: "file" };
  const found = locations([{ uri, range: at(3, 3) }, { uri, range: at(3, 3) },
    { targetUri: uri, targetRange: at(10, 20), targetSelectionRange: at(10, 10) }]);
  assert.equal(found.length, 2);
  assert.equal(found[1].range.end.line, 19, "a link's whole target range, so the body can be shown");
  assert.deepEqual(locations(undefined), []);
});

test("git status and numstat output are read right: staged, unstaged, new, renamed, deleted, binary", () => {
  const status = parseStatus(["M  a.js", " M b.js", "MM c.js", "?? new.js", "R  d2.js", "d.js", " D e.js", "UU f.js", ""].join(NUL));
  assert.deepEqual(status.map((e) => [e.path, e.label]), [["a.js", "modified (staged)"], ["b.js", "modified"],
    ["c.js", "modified (staged and unstaged)"], ["new.js", "new, not in git yet"], ["d2.js", "renamed from d.js (staged)"],
    ["e.js", "deleted"], ["f.js", "conflicted"]]);
  assert.deepEqual(parseNumstat(["12\t3\ta.js", "-\t-\tlogo.png", "1\t1\t", "old.js", "new.js", ""].join(NUL)),
    [["a.js", "+12 −3"], ["logo.png", "binary"], ["new.js", "+1 −1"]]);
});

test("git runs as one fixed program with the safe options, in a real repository", async (t) => {
  const git = process.platform === "win32" ? "git.exe" : "git";
  const ok = await runGit(git, os.tmpdir(), ["--version"]).then(() => true, () => false);
  if (!ok) { t.skip("no git here"); return; }
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "solder-git-"));
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  try {
    const run = (/** @type {string[]} */ args) => runGit(git, repo, args);
    await run(["init", "-q"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    await run(["add", "a.txt"]);
    await run([...who, "commit", "-q", "-m", "a"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(repo, "b.txt"), "new\n");
    // A repository that asks for an external diff program and a textconv filter: neither may run.
    fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=evil\n");
    await run(["config", "diff.evil.command", "this-program-does-not-exist"]);
    await run(["config", "diff.evil.textconv", "this-program-does-not-exist"]);
    const status = parseStatus(await run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]));
    assert.deepEqual(status.map((e) => e.path).sort(), [".gitattributes", "a.txt", "b.txt"]);
    const diff = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "HEAD", "--", "a.txt"]);
    assert.match(diff, /^\+two$/m);
    await assert.rejects(runGit(git, os.tmpdir(), ["rev-parse", "--show-toplevel"]), /not a git repository/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("backups stay under the storage limit, oldest first; a deleted chat's backups go with it", () => {
  const { WorkspaceTools } = require("../src/tools.js");
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "solder-store-"));
  try {
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: store }, subscriptions: [] }));
    const root = tools.backupsRoot();
    const put = (/** @type {string} */ chat, /** @type {string} */ name, /** @type {number} */ bytes, /** @type {number} */ age) => {
      fs.mkdirSync(path.join(root, chat), { recursive: true });
      const file = path.join(root, chat, name);
      fs.writeFileSync(file, Buffer.alloc(bytes));
      const when = new Date(Date.now() - age * 1000);
      fs.utimesSync(file, when, when);
    };
    put("c1", "oldest.js", 4000, 300);
    put("c1", "older.js", 4000, 200);
    put("c2", "newer.js", 4000, 100);
    put("c2", "newest.js", 4000, 10);
    const result = tools.pruneBackups(10_000);
    assert.equal(result.removed, 2, "down to 90% of the limit, oldest first");
    assert.ok(!fs.existsSync(path.join(root, "c1", "oldest.js")) && !fs.existsSync(path.join(root, "c1", "older.js")));
    assert.ok(fs.existsSync(path.join(root, "c2", "newest.js")));
    assert.equal(tools.pruneBackups(10_000).removed, 0, "under the limit: nothing goes");
    tools.removeBackups("c2");
    assert.ok(!fs.existsSync(path.join(root, "c2")));
    tools.removeBackups("../escape"); // not a chat id: ignored
  } finally {
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test("asked first: git's and VS Code's files, links out of the workspace, reads outside it; plain instruction names only", () => {
  const { WorkspaceTools, plainNames, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-safe-"));
  try {
    const ws = path.join(top, "ws");
    const outside = path.join(top, "outside");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "s");
    fs.writeFileSync(path.join(ws, "a.js"), "a");
    fs.symlinkSync(outside, path.join(ws, "out"), "junction");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    assert.equal(ask("write_file", { path: "a.js" }), null);
    assert.match(String(ask("write_file", { path: ".git/config" })), /\.git, where a change can make programs run/);
    assert.match(String(ask("edit_file", { path: ".gitattributes" })), /programs run/);
    assert.match(String(ask("write_file", { path: ".VSCode/tasks.json" })), /\.vscode/);
    assert.match(String(ask("move_item", { from: "a.js", to: ".git/hooks/pre-commit" })), /programs run/);
    assert.match(String(ask("write_file", { path: "out/.bashrc" })), /outside the workspace/, "a junction out of the workspace is outside");
    assert.equal(tools.resolve("out/secret.txt").inside, false);
    assert.equal(ask("read_file", { path: "a.js" }), null);
    assert.match(String(ask("read_file", { path: path.join(outside, "secret.txt") })), /reads a file outside/);
    tools.docsFolders = () => [{ path: outside }];
    assert.equal(ask("read_file", { path: path.join(outside, "secret.txt") }), null, "docs folders are read freely");
    assert.match(String(ask("changes", { path: outside })), /runs git in a folder outside/);
    assert.throws(() => tools.resolve("\\\\server\\share\\a.txt"), /Network paths/);
    assert.equal(runsPrograms(path.join(ws, "src", "git.js")), "");
    assert.deepEqual(plainNames(["AGENTS.md", "../../.ssh/id_rsa", "sub/X.md", "C:x", "..", "CLAUDE.md", 3]), ["AGENTS.md", "CLAUDE.md"]);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("read_file shows a signed script with its signature as one line, and later lines keep their numbers", async () => {
  const { WorkspaceTools } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-sig-"));
  try {
    const base64 = Array.from({ length: 150 }, (_, i) => "# MIIfZwYJKoZIhvcNAQcCoIIfWDCCH1QCAQExCzAJBgUrDgMCGgUAMGkGCisG" + String(i).padStart(4, "A"));
    fs.writeFileSync(path.join(top, "run.ps1"), ["Write-Host 'one'", "Write-Host 'two'", "# SIG # Begin signature block", ...base64, "# SIG # End signature block", ""].join("\r\n"));
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [top];
    const { output } = await tools.readFile({ path: "run.ps1" }, {});
    const lines = output.split("\n");
    assert.equal(lines.length, 6, output.slice(0, 300));
    assert.equal(lines[2], "3\t# SIG # Begin signature block");
    assert.match(lines[3], /lines 4–153: the file's digital signature, left out/);
    assert.equal(lines[4], "154\t# SIG # End signature block");
    assert.ok(output.length < 400, "about 3,000 tokens of base64 become one line");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("a diff's run of signature lines is one line; ordinary comments are left alone", () => {
  const { withoutSignatureLines } = require("../src/tools.js");
  const { RESULTS } = require("../src/prompt.js");
  const sig = (/** @type {string} */ mark, /** @type {number} */ n) => Array.from({ length: n }, (_, i) => mark + "# MIIfZwYJKoZIhvcNAQcCoIIfWDCC" + String(i).padStart(6, "B"));
  const diff = ["@@ -10,8 +10,8 @@", " Write-Host 'done'", ...sig("-", 40), ...sig("+", 40), " # SIG # End signature block"].join("\n");
  assert.equal(withoutSignatureLines(diff), ["@@ -10,8 +10,8 @@", " Write-Host 'done'", "-" + RESULTS.signatureInDiff(40), "+" + RESULTS.signatureInDiff(40), " # SIG # End signature block"].join("\n"));
  const comments = ["+# This is a normal comment", "+# another one here", "+# and a third", "+# and a fourth"].join("\n");
  assert.equal(withoutSignatureLines(comments), comments);
});

test("an edit isn't refused as 'changed on disk' for mixed line endings, a BOM or UTF-16; a real change still is", () => {
  const { diskTextIfNewer } = require("../src/tools.js");
  const stale = (/** @type {any} */ document, /** @type {any} */ file) => { if (diskTextIfNewer(document, file.full) !== null) throw new Error("changed on disk a moment ago"); };
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-stale-"));
  try {
    const file = (/** @type {string} */ name, /** @type {Buffer | string} */ data) => {
      const full = path.join(top, name);
      fs.writeFileSync(full, data);
      return { full, shown: name };
    };
    // What VS Code holds: one kind of line ending, no BOM.
    const editor = (/** @type {string} */ text) => ({ isDirty: false, getText: () => text });
    // A script saved with LF, then signed (the signature block comes with CRLF): VS Code evens it out to one kind.
    const mixed = file("signed.ps1", "Write-Host 'a'\nWrite-Host 'b'\n# SIG # Begin signature block\r\n# MIIa\r\n# SIG # End signature block\r\n");
    assert.doesNotThrow(() => stale(editor("Write-Host 'a'\r\nWrite-Host 'b'\r\n# SIG # Begin signature block\r\n# MIIa\r\n# SIG # End signature block\r\n"), mixed));
    const bom = file("bom.ps1", "\uFEFFWrite-Host 'a'\r\n");
    assert.doesNotThrow(() => stale(editor("Write-Host 'a'\r\n"), bom));
    const utf16 = file("utf16.ps1", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Write-Host 'a'\r\n", "utf16le")]));
    assert.doesNotThrow(() => stale(editor("Write-Host 'a'\r\n"), utf16));
    const changed = file("changed.ps1", "Write-Host 'changed outside'\r\n");
    assert.throws(() => stale(editor("Write-Host 'a'\r\n"), changed), /changed on disk a moment ago/);
    assert.doesNotThrow(() => stale({ isDirty: true, getText: () => "unsaved typing" }, changed), "unsaved changes are the editor's, not stale");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("several workspace folders: each is inside; paths in the others are shown in full; the working folder can be in any", () => {
  const { WorkspaceTools } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-roots-"));
  try {
    const share = path.join(top, "share");
    const local = path.join(top, "local");
    const outside = path.join(top, "outside");
    for (const dir of [path.join(share, "src"), path.join(local, "lib"), outside]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(local, "lib", "a.ps1"), "x");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [share, local];
    tools.docsFolders = () => [];
    assert.equal(tools.root(), share, "the first is the main one");
    assert.equal(tools.rootOf(path.join(local, "lib", "a.ps1")), local);
    assert.equal(tools.rootOf(outside), "");
    // No working folder: relative paths start in the main folder; the other folder's files are shown in full.
    assert.equal(tools.resolve("src/x.js").full, path.join(share, "src", "x.js"));
    assert.equal(tools.resolve(path.join(local, "lib", "a.ps1")).inside, true);
    assert.equal(tools.shown(path.join(local, "lib", "a.ps1")), path.join(local, "lib", "a.ps1"));
    assert.equal(tools.resolve(path.join(outside, "b.txt")).inside, false);
    assert.equal(tools.needsApproval("write_file", { path: path.join(local, "lib", "a.ps1") }), null, "no asking in another workspace folder");
    assert.match(String(tools.needsApproval("write_file", { path: path.join(outside, "b.txt") })), /outside the workspace/);
    assert.deepEqual(tools.searchRoots(), [share, local], "searches cover every folder");
    // Working in the other folder (kept as its full path): relative paths and searches start there.
    tools.useFolder(path.join(local, "lib"));
    assert.equal(tools.base(), path.join(local, "lib"));
    assert.equal(tools.resolve("a.ps1").full, path.join(local, "lib", "a.ps1"));
    assert.equal(tools.shown(path.join(local, "lib", "a.ps1")), "a.ps1");
    assert.equal(tools.shown(path.join(share, "src", "x.js")), path.join(share, "src", "x.js"), "the main folder's files, in full from there");
    assert.deepEqual(tools.searchRoots(), [path.join(local, "lib")]);
    // A relative working folder is in the main folder, as before.
    tools.useFolder("src");
    assert.equal(tools.base(), path.join(share, "src"));
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("file names match regardless of case (VS Code's findFiles doesn't, even on Windows), and the walk finds them too", () => {
  const { caseless, globPattern, walkFiles } = require("../src/tools.js");
  assert.equal(caseless("**/*net*.ps1"), "**/*[nN][eE][tT]*.[pP][sS]1");
  assert.equal(caseless("src/[A-C]x.js"), "[sS][rR][cC]/[A-C][xX].[jJ][sS]", "a [...] class is left as it is");
  const cases = [
    ["**/*newdomainnetbioscheck*", "Scripts/AD/Checks/NewDomainNetbiosCheck.ps1", true],
    ["**/newdomainnetbioscheck.ps1", "a/b/c/NewDomainNetBIOSCheck.PS1", true],
    ["**/*.{ps1,psm1}", "x/y.psm1", true],
    ["src/*.js", "src/a/b.js", false],
    ["**/test_?.py", "t/test_1.py", true],
    ["**/*.ps1", "a.ps1", true],
    ["**/*.ps1", "a.ps1.bak", false],
  ];
  for (const [glob, file, expected] of cases) assert.equal(globPattern(glob).test(file), expected, glob + " vs " + file);
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-walk-"));
  try {
    fs.mkdirSync(path.join(top, "Scripts", "AD", "Checks"), { recursive: true });
    fs.mkdirSync(path.join(top, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(top, "Scripts", "AD", "Checks", "NewDomainNetbiosCheck.ps1"), "x");
    fs.writeFileSync(path.join(top, "node_modules", "x", "newdomainnetbioscheck.ps1"), "x");
    const found = walkFiles(top, globPattern("**/*newdomainnetbioscheck*"), 10).map((file) => path.relative(top, file).split(path.sep).join("/"));
    assert.deepEqual(found, ["Scripts/AD/Checks/NewDomainNetbiosCheck.ps1"], "node_modules is skipped");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("minified code: a search shows the text around each match in a long line; read_file shows a long line's start only", async () => {
  const { WorkspaceTools, around, aroundLongMatches } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-min-"));
  try {
    let bundle = "var a=1;";
    for (let i = 0; i < 3000; i++) bundle += `function f${i}(){return ${i}}`;
    bundle += 'vscode.commands.registerCommand("ext.hello",()=>{});' + "x".repeat(400) + 'vscode.commands.registerCommand("ext.bye",()=>{});';
    fs.writeFileSync(path.join(top, "extension.js"), bundle + "\nconsole.log(1)\n");
    // What ripgrep printed: the line's first columns, and its mark. Solder shows the matches instead.
    const shown = aroundLongMatches(["extension.js:1:var a=1;function f0(){return 0} [... omitted end of long line]"], top, "registerCommand", false, false);
    assert.match(shown[0], /^extension\.js:1:…/);
    assert.match(shown[0], /registerCommand\("ext\.hello"/);
    assert.match(shown[0], /registerCommand\("ext\.bye"/);
    assert.ok(shown[0].length < 700, `${shown[0].length} characters, not the whole line`);
    assert.equal(around("short line with a hit", /hit/i), "short line with a hit");
    // read_file: the long line by its start (with the note), and the next lines too.
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [top];
    const { output } = await tools.readFile({ path: "extension.js" }, {});
    assert.ok(output.length < 1600, `${output.length} characters`);
    assert.match(output, /line 1 is [\d,]+ characters long, more than one read can show/);
    assert.match(output, /\n2\tconsole\.log\(1\)/, "the lines after it are still read");
    // A long line that isn't huge (a long string, a Markdown paragraph): shown by its start in a wide read, with
    // how to see it whole; whole in a read of just that line.
    const long = "Write-Host '" + "word ".repeat(700) + "end of the line'";
    fs.writeFileSync(path.join(top, "long.ps1"), "# a script\n" + long + "\n# after\n");
    const wide = await tools.readFile({ path: "long.ps1" }, {});
    assert.match(wide.output, /line 2 is [\d,]+ characters long, so only its start is shown\. To see it whole, read just that line \(start_line and end_line 2\)/);
    assert.ok(!wide.output.includes("end of the line"));
    const one = await tools.readFile({ path: "long.ps1", start_line: 2, end_line: 2 }, {});
    assert.ok(one.output.includes("end of the line'"), "the whole line");
    assert.ok(!/characters long/.test(one.output));
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("edit_file's matching: one uniform indentation shift is forgiven, and new_text shifted with it; anything else isn't", () => {
  const { shiftedMatch, shiftLines, looseMatch } = require("../src/tools.js");
  const file = "function a() {\n    if (x) {\n        call(1);\n        call(2);\n    }\n}\n";
  // old_text two spaces short on every line
  const old = "  if (x) {\n      call(1);";
  assert.equal(looseMatch(file, old, "\n"), null);
  const hit = shiftedMatch(file, old, "\n");
  assert.ok(hit);
  assert.equal(file.slice(hit.start, hit.start + hit.length), "    if (x) {\n        call(1);");
  assert.deepEqual(hit.shift, { add: "  " });
  assert.equal(shiftLines("  if (y) {\n\n      call(3);", hit.shift, "\n"), "    if (y) {\n\n        call(3);");
  // too deep: taken off; a new_text line that can't lose it is refused
  const deep = shiftedMatch(file, "      if (x) {\n          call(1);", "\n");
  assert.deepEqual(deep && deep.shift, { remove: "  " });
  assert.equal(shiftLines(" x", deep.shift, "\n"), null);
  // uneven, tabs for spaces, or in two places: no guess
  assert.equal(shiftedMatch(file, "  if (x) {\n        call(1);", "\n"), null);
  assert.equal(shiftedMatch(file, "\tif (x) {\n\t\tcall(1);", "\n"), null);
  assert.equal(shiftedMatch("  a\n  b\n    a\n    b\n", "a\nb", "\n"), null);
  // tabs, one level short
  const tabs = "x {\n\t\tdo();\n\t\tthen();\n}\n";
  assert.deepEqual(shiftedMatch(tabs, "\tdo();\n\tthen();", "\n")?.shift, { add: "\t" });
});

test("a missed edit shows the file's lines around where it was meant to go; several places show each", () => {
  const { notFound, aroundPlaces } = require("../src/tools.js");
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  lines[29] = "    target();";
  const error = notFound("a.js", lines.join("\n"), "target();\nnot there", "\n");
  assert.match(error.message, /Closest lines \(28-34, 1\/2 matched\)/);
  assert.equal(error.detail.split("\n")[0], "28\tline 28");
  assert.equal(error.detail.split("\n")[2], "30\t    target();");
  assert.equal(error.detail.split("\n").length, 7);
  const none = notFound("a.js", lines.join("\n"), "nowhere", "\n");
  assert.equal(none.detail, "");
  assert.match(none.message, /Read the file again/);
  assert.equal(aroundPlaces("a\nx\nb\nx\nc", [2, 4], "\n"), "1\ta\n2\tx\n3\tb\n…\n3\tb\n4\tx\n5\tc");
});

test("a missed edit: the place most of old_text's lines point to, not just its first line; a tie shows nothing", () => {
  const { notFound } = require("../src/tools.js");
  const file = ["function a() {", "  const out = [];", "  for (const x of xs) {", "  }", "  return out;", "}",
    "function b() {", "  const list = [];", "  for (const y of ys) {", "  }", "  return list.filter(Boolean);", "}"].join("\n");
  // a generic first line ("}" is in both functions): the rest says b
  const generic = notFound("a.js", file, "  }\n  return list.filter(Boolean);\n}\nnot in the file", "\n");
  assert.match(generic.message, /Closest lines \(8-12, 3\/4 matched\)/);
  assert.match(generic.detail, /^8\t  const list = \[\];/);
  // the first line is the wrong one: the next two still find b
  const wrongFirst = notFound("a.js", file, "  for (const y of zs) {\n  }\n  return list.filter(Boolean);", "\n");
  assert.match(wrongFirst.message, /Closest lines \(7-12, 2\/3 matched\)/);
  // only generic lines, as likely in a as in b: no guess
  const tie = notFound("a.js", file, "  }\nnothing like this", "\n");
  assert.equal(tie.detail, "");
  assert.match(tie.message, /Read the file again/);
});

test("edit_file's matching: read_file's line numbers left in old_text are taken out; a trailing line break doesn't stop a shift", () => {
  const { withoutLineNumbers, locate } = require("../src/tools.js");
  assert.equal(withoutLineNumbers("12\tfoo();\n13\t\n14\tbar();", "\n"), "foo();\n\nbar();");
  assert.equal(withoutLineNumbers("12\tfoo();\n13\tbar();\n", "\n"), "foo();\nbar();\n");
  assert.equal(withoutLineNumbers("12\tfoo();\n14\tbar();", "\n"), null, "not counting up");
  assert.equal(withoutLineNumbers("foo();\n13\tbar();", "\n"), null);
  assert.equal(withoutLineNumbers("plain", "\n"), null);
  // old_text with a trailing line break, two spaces short: the shift still applies, and the break goes with it
  const text = "x {\n    do();\n    then();\n}\n";
  const kept = locate("a.js", text, "  do();\n  then();\n", "  do();\n", "\n");
  assert.ok(kept);
  assert.equal(text.slice(0, kept.start) + kept.replaced + text.slice(kept.start + kept.length), "x {\n    do();\n}\n");
  // (indented deeper than the file, so it isn't also an exact piece of the line)
  const removed = locate("a.js", text, "      then();\n", "", "\n");
  assert.ok(removed);
  assert.equal(text.slice(0, removed.start) + removed.replaced + text.slice(removed.start + removed.length), "x {\n    do();\n}\n");
});

test("a missing path suggests the files most like it; a folder read lists it; a search glob reads as find_files does", () => {
  const { rankNearby, rgGlob, folderEntries } = require("../src/tools.js");
  assert.deepEqual(rankNearby("U:/w/src/lib/dates.js", ["U:/w/old/dates.js", "U:/w/src/lib/x/dates.js", "U:/w/lib/dates.js"]),
    ["U:/w/src/lib/x/dates.js", "U:/w/lib/dates.js", "U:/w/old/dates.js"]);
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-near-"));
  try {
    fs.mkdirSync(path.join(top, "Scripts"));
    fs.writeFileSync(path.join(top, "a.txt"), "x");
    assert.equal(rgGlob(top, "Scripts"), "Scripts/**");
    assert.equal(rgGlob(top, "scripts\\"), "scripts/**");
    assert.equal(rgGlob(top, ".\\Scripts\\*.ps1"), "Scripts/*.ps1");
    assert.equal(rgGlob(top, "*.ps1"), "*.ps1");
    assert.equal(folderEntries(top), "It holds: Scripts/, a.txt.");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("edit_file: old_text that loosely matches two places is refused, not matched somewhere else by its indentation", () => {
  const { locate, ToolError } = require("../src/tools.js");
  assert.throws(() => locate("a.txt", "foo   \nfoo  \n  foo \n", "foo    ", "bar", "\n"), (e) => e instanceof ToolError && /appears 2 times/.test(e.message));
  assert.throws(() => locate("a.txt", "  foo \n  foo  \n    foo\n", "  foo\t", "  bar", "\n"), /appears 2 times/);
  // one loose match is still fine, and so is one shifted one
  assert.ok(locate("a.txt", "foo  \nbar\n", "foo", "baz", "\n"));
  assert.ok(locate("a.txt", "x {\n    do();\n}\n", "  do();", "  done();", "\n"));
});

test("a missed edit whose first line is a wrong extra one still finds the place", () => {
  const { notFound } = require("../src/tools.js");
  const error = notFound("a.js", "first line of file\nsecond line of file\nthird\n", "// a wrong extra line\nfirst line of file\nsecond line of file", "\n");
  assert.match(error.message, /Closest lines \(1-/);
  assert.match(error.detail, /^1\tfirst line of file/);
});

test("the search fallback (no ripgrep) reads a folder glob as everything in it", async () => {
  const { WorkspaceTools } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-fallback-"));
  try {
    fs.mkdirSync(path.join(top, "src", "a"), { recursive: true });
    fs.writeFileSync(path.join(top, "src", "a", "x.js"), "say hi\n");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [top];
    for (const glob of ["src", "src/", "*.js"]) {
      const lines = await tools.searchInJs(top, "hi", false, glob);
      assert.equal(lines.length, 1, `glob ${glob}: ${JSON.stringify(lines)}`);
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("a folder's tree stamp changes when anything in it does", () => {
  const { treeStamp } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-tree-"));
  try {
    fs.mkdirSync(path.join(top, "sub"));
    fs.writeFileSync(path.join(top, "sub", "a.txt"), "one");
    const first = treeStamp(top);
    assert.equal(treeStamp(top), first, "nothing changed");
    fs.writeFileSync(path.join(top, "b.txt"), "new");
    assert.notEqual(treeStamp(top), first, "a file added");
    const second = treeStamp(top);
    fs.writeFileSync(path.join(top, "sub", "a.txt"), "one, and more");
    assert.notEqual(treeStamp(top), second, "a file changed");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("a stream suffix on git's files (.gitattributes::$DATA) is still asked about: NTFS writes it to the file itself", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-ads-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // None of these files exist yet, so their real paths can't tell: the name as written has to.
    assert.match(String(ask("write_file", { path: ".gitattributes::$DATA" })), /\.gitattributes, where a change can make programs run/);
    assert.match(String(ask("write_file", { path: "src/.gitmodules:x" })), /\.gitmodules/);
    assert.match(String(ask("write_file", { path: ".GitConfig::$data" })), /\.gitconfig/);
    assert.match(String(ask("move_item", { from: "src", to: ".gitattributes::$DATA" })), /programs run/);
    assert.equal(ask("write_file", { path: "src/notes.txt::$DATA" }), null, "a stream on an ordinary file is ordinary");
    assert.equal(runsPrograms(path.join(ws, "src", "gitattributes.md")), "");
    assert.equal(runsPrograms(path.join(ws, ".gitattributes::$DATA")), ".gitattributes");
    assert.equal(runsPrograms(path.join(ws, ".vscode:zone", "tasks.json")), ".vscode");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("a name ending in a dot or a space (.vscode./tasks.json, AGENTS.md.) is still asked about: Windows drops those", () => {
  const { WorkspaceTools, runsPrograms, followedLater } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-dots-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    for (const [given, why] of [[".vscode./tasks.json", /\.vscode, where/], [".vscode /tasks.json", /\.vscode, where/],
      [".gitattributes.", /\.gitattributes, where/], [".git./hooks/pre-commit", /\.git, where/], ["app.code-workspace. ", /programs run/],
      ["AGENTS.md.", /AGENTS\.md, rules/], [".solder./skills/evil.md", /\.solder, a project/], [".gitmodules.::$DATA", /\.gitmodules/]]) {
      assert.match(String(ask("write_file", { path: given })), why, given);
    }
    assert.match(String(ask("move_item", { from: "src", to: ".vscode." })), /programs run/);
    assert.equal(ask("write_file", { path: "src/notes.txt." }), null, "an ordinary name stays ordinary");
    assert.equal(runsPrograms(path.join(ws, ".vscode. .", "settings.json")), ".vscode");
    assert.equal(followedLater(path.join(ws, "src", "agents.md "), ["AGENTS.md"]), "AGENTS.md");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("asked first: toolchain settings that start programs (.cargo, .devcontainer, .npmrc, .envrc, Directory.Build.props)", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-toolchain-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    for (const given of [".cargo/config.toml", "crate/.cargo/config", ".devcontainer/devcontainer.json", ".devcontainer.json", ".npmrc", "sub/.yarnrc",
      ".yarnrc.yml", ".envrc", "Directory.Build.props", "src/directory.build.targets"]) {
      for (const name of ["write_file", "edit_file"]) assert.match(String(ask(name, { path: given })), /where a change can make programs run/, name + " " + given);
    }
    assert.match(String(ask("move_item", { from: "src/a.txt", to: ".npmrc" })), /\.npmrc, where/);
    assert.match(String(ask("move_item", { from: "src", to: ".devcontainer" })), /\.devcontainer, where/);
    // Everyday build files stay free: Run's own approval rechecks them.
    for (const given of ["package.json", "Makefile", "pyproject.toml", "build.rs", ".github/workflows/ci.yml", "src/npmrc.md", "cargo/config.toml",
      "devcontainer.json"]) {
      assert.equal(ask("write_file", { path: given }), null, given);
    }
    assert.equal(runsPrograms(path.join(ws, ".Cargo", "config.toml")), ".cargo");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("asked first: the tool settings a remembered command watches (toolchain, MSBuild and NuGet files, pytest's own settings); everyday project files stay free", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-watched-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // rustup's toolchain file picks the cargo and compiler that run; MSBuild reads its response files as more of its
    // command line and imports the solution files, the central package versions and a project's .user file; NuGet's
    // settings and global.json decide which packages and SDK run; a solution filter and go.work which projects build;
    // pytest reads its own settings files and tox.ini.
    for (const given of ["rust-toolchain", "crate/rust-toolchain.toml", "MSBuild.rsp", "app/msbuild.rsp", "Directory.Build.rsp",
      "Directory.Packages.props", "Directory.Solution.props", "sln/Directory.Solution.targets", "before.App.sln.targets",
      "sln/after.App.slnx.targets", "nuget.config", "app/NuGet.Config", "global.json", "App.slnf", "app/App.csproj.user",
      "dirs.proj.user", "go.work", "gomod/go.work", "pytest.ini", ".pytest.ini", "tests/pytest.toml", ".pytest.toml", "tox.ini",
      "app/MSBUILD.RSP", "App.SLNF"]) {
      for (const name of ["write_file", "edit_file"]) assert.match(String(ask(name, { path: given })), /where a change can make programs run/, name + " " + given);
    }
    assert.match(String(ask("move_item", { from: "src/a.txt", to: "Directory.Packages.props" })), /Directory\.Packages\.props, where/i);
    assert.equal(runsPrograms(path.join(ws, "app", "App.csproj.user")), "app.csproj.user");
    assert.equal(runsPrograms(path.join(ws, "global.json:x")), "global.json");
    // Files edited in ordinary work stay free: a remembered command watches them too, and asks again after a change.
    for (const given of ["package.json", "Cargo.toml", "build.rs", "go.mod", "App.csproj", "app/Lib.fsproj", "dirs.proj", "App.sln",
      "App.slnx", "pyproject.toml", "setup.cfg", "conftest.py", "tests/conftest.py", "App.csproj.bak", "user", "notes.user",
      "before.App.txt", "after.sln.targets", "pytest.txt", "nuget.config.md", "global.json.bak", "go.work.sum", "rust-toolchain.md"]) {
      assert.equal(ask("write_file", { path: given }), null, given);
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("Hardening: asked first: the .props and .targets MSBuild imports beside a project from its obj folder, by folder or by name", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-obj-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // MSBuild imports every obj\<project file>.*.props and .targets: a target written there runs under the next build.
    // By name too (App.csproj.<anything>.props), wherever a project's settings move its obj folder.
    for (const given of ["obj/App.csproj.marker.targets", "obj/App.csproj.marker.props", "app/obj/Lib.fsproj.nuget.g.targets", "obj/x.props",
      "OBJ/App.csproj.X.TARGETS", "obj./y.targets", "artifacts/obj/App/App.csproj.nuget.g.props", "App.csproj.EntityFrameworkCore.targets",
      "dirs.proj.x.props", "obj/App.csproj.marker.targets::$DATA"]) {
      for (const name of ["write_file", "edit_file"]) assert.match(String(ask(name, { path: given })), /where a change can make programs run/, name + " " + given);
    }
    assert.match(String(ask("move_item", { from: "src/a.txt", to: "obj/App.csproj.y.targets" })), /app\.csproj\.y\.targets, where/);
    assert.equal(runsPrograms(path.join(ws, "obj", "App.csproj.marker.targets")), "app.csproj.marker.targets");
    // What else obj holds, and .props or .targets files elsewhere, stay free: a project names those it imports itself.
    for (const given of ["obj/project.assets.json", "obj/App.csproj.nuget.dgspec.json", "obj/Debug/x.targets", "obj/App.csproj",
      "build/App.props", "App.targets", "objects/x.targets", "src/obj.targets", "App.csproj.bak", "App.csproj.props.md"]) {
      assert.equal(ask("write_file", { path: given }), null, given);
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("Hardening: asked first: anything in npm's node_modules\\.bin, which npm puts first on its script line's search path", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-bin-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(ws, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");
    fs.writeFileSync(path.join(ws, "node_modules", ".bin", "eslint.cmd"), "");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // cmd.exe would start a node.cmd written there in place of node, under any npm script.
    for (const given of ["node_modules/.bin/node.cmd", "node_modules/.bin/eslint", "app/node_modules/.bin/x.exe", "NODE_MODULES/.BIN/node.cmd",
      "node_modules/.bin./node.cmd", "node_modules/.bin/node.cmd::$DATA", "node_modules/.bin/sub/x.cmd"]) {
      for (const name of ["write_file", "edit_file"]) assert.match(String(ask(name, { path: given })), /where a change can make programs run/, name + " " + given);
    }
    assert.match(String(ask("move_item", { from: "src/a.txt", to: "node_modules/.bin/node.cmd" })), /\.bin, where/);
    assert.match(String(ask("move_item", { from: "src/a.txt", to: "node_modules/.bin/" })), /\.bin, where/);
    assert.match(String(ask("move_item", { from: "src", to: "app/node_modules/.bin" })), /\.bin, where/);
    assert.match(String(ask("move_item", { from: "node_modules/.bin/eslint.cmd", to: "src/eslint.cmd" })), /\.bin, where/);
    assert.equal(runsPrograms(path.join(ws, "node_modules", ".bin", "node.cmd")), path.join("node_modules", ".bin"));
    // The rest of node_modules, and folders only named alike, stay free.
    for (const given of ["node_modules/pkg/index.js", "node_modules/.binx/a.cmd", ".bin/node.cmd", "src/.bin/node.cmd", "node_modules/.cache/x",
      "bin/node.cmd", "node_modules/pkg/.bin.md"]) {
      assert.equal(ask("write_file", { path: given }), null, given);
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("Hardening: asked first: Python's start-up files, a .pth file and the sitecustomize and usercustomize modules, anywhere", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-pth-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // Python runs a .pth file's import lines, and imports sitecustomize and usercustomize, before any script a virtual
    // environment's Python starts.
    for (const given of [".venv/Lib/site-packages/zz.pth", "x.pth", ".venv/zz.PTH", "Lib/site-packages/SITECUSTOMIZE.PY", "usercustomize.py",
      ".venv/Lib/site-packages/sitecustomize/__init__.py", "sitecustomize.pyc", "x.pth::$DATA", "x.pth."]) {
      for (const name of ["write_file", "edit_file"]) assert.match(String(ask(name, { path: given })), /where a change can make programs run/, name + " " + given);
    }
    assert.match(String(ask("move_item", { from: "src/a.txt", to: ".venv/Lib/site-packages/zz.pth" })), /zz\.pth, where/);
    assert.match(String(ask("move_item", { from: "src/pkg", to: ".venv/Lib/site-packages/sitecustomize" })), /sitecustomize, where/);
    assert.equal(runsPrograms(path.join(ws, "a.pth")), "a.pth");
    // Names only alike stay free.
    for (const given of ["pth.txt", "x.pth.md", "mysitecustomize.py", "sitecustomize_test.py", "site.py", "customize.py", "docs/pth/readme.md"]) {
      assert.equal(ask("write_file", { path: given }), null, given);
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("asked first: a change to a rules file, to a project's .solder folder, or to a workspace file", () => {
  const { WorkspaceTools, followedLater, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-rules-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, ".solder", "skills"), { recursive: true });
    fs.mkdirSync(path.join(ws, "src"));
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "rules");
    fs.writeFileSync(path.join(ws, "notes.md"), "notes");
    fs.writeFileSync(path.join(ws, ".solder", "skills", "way.md"), "When to use: always\n");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // The rules file, at the root or in any folder (a folder's own is read with the first file read there).
    assert.match(String(ask("edit_file", { path: "AGENTS.md" })), /AGENTS\.md, rules the model follows in later chats/);
    assert.match(String(ask("write_file", { path: "src/agents.MD" })), /rules the model follows/, "one not there yet, in a folder, whatever its case");
    assert.match(String(ask("write_file", { path: "AGENTS.md::$DATA" })), /rules the model follows/, "a stream suffix writes to the file itself");
    // The project's folder: its skills, its name and its skill switches.
    assert.match(String(ask("write_file", { path: ".solder/skills/new.md" })), /\.solder, a project's own folder/);
    assert.match(String(ask("edit_file", { path: ".solder/skills/way.md" })), /\.solder/);
    assert.match(String(ask("write_file", { path: ".Solder/project.json" })), /\.solder/);
    assert.match(String(ask("write_file", { path: "src/.solder/project.json" })), /\.solder/, "a project in a folder of the workspace");
    // Moved or copied into place, or away.
    assert.match(String(ask("move_item", { from: "notes.md", to: "AGENTS.md" })), /rules the model follows/);
    assert.match(String(ask("move_item", { from: "notes.md", to: ".solder/skills/", copy: true })), /\.solder/);
    assert.match(String(ask("move_item", { from: "AGENTS.md", to: "old-rules.md" })), /rules the model follows/);
    assert.match(String(ask("move_item", { from: "src", to: ".solder" })), /\.solder/);
    // Reading them is free, and so is changing a file that only looks alike.
    assert.equal(ask("read_file", { path: "AGENTS.md" }), null);
    assert.equal(ask("read_file", { path: ".solder/skills/way.md" }), null);
    assert.equal(ask("write_file", { path: "notes.md" }), null);
    assert.equal(ask("write_file", { path: "docs/AGENTS.md.txt" }), null);
    assert.equal(ask("write_file", { path: "src/solder/project.json" }), null);
    assert.equal(ask("move_item", { from: "notes.md", to: "src/notes.md" }), null);
    // The names come from the instruction files setting.
    assert.equal(followedLater(path.join(ws, "CLAUDE.md"), ["AGENTS.md"]), "");
    assert.equal(followedLater(path.join(ws, "claude.md"), ["AGENTS.md", "CLAUDE.md"]), "CLAUDE.md");
    assert.equal(followedLater(path.join(ws, ".solder"), []), ".solder");
    // A workspace file holds settings and tasks, as .vscode does.
    assert.match(String(ask("edit_file", { path: "team.code-workspace" })), /team\.code-workspace, where a change can make programs run/);
    assert.match(String(ask("write_file", { path: "src/New.Code-Workspace::$DATA" })), /programs run/);
    assert.match(String(ask("move_item", { from: "notes.md", to: "team.code-workspace" })), /programs run/);
    assert.equal(runsPrograms(path.join(ws, "code-workspace.md")), "");
    assert.equal(ask("write_file", { path: "src/workspace.json" }), null);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("asked first: a rules file or a project folder reached through a link or a short name", (t) => {
  const { WorkspaceTools } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-rules-link-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, ".solder", "skills"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "rules");
    try { fs.symlinkSync(path.join(ws, ".solder"), path.join(ws, "tidy"), "junction"); } catch { t.skip("no junctions here"); return; }
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    assert.match(String(tools.needsApproval("write_file", { path: "tidy/skills/new.md" })), /\.solder, a project's own folder/);
    assert.match(String(tools.needsApproval("move_item", { from: "AGENTS.md", to: "tidy/project.json" })), /rules the model follows|\.solder/);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("an instruction file is read only when it's the workspace's own: a link out of it (or a folder by that name) isn't", (t) => {
  const { WorkspaceTools, ownFile } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-agents-"));
  try {
    const ws = path.join(top, "ws");
    const outside = path.join(top, "outside");
    fs.mkdirSync(path.join(ws, "lib", "deep"), { recursive: true });
    fs.mkdirSync(path.join(ws, "AGENTS.md")); // a folder by that name at the root
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "AGENTS.md"), "secret instructions");
    fs.writeFileSync(path.join(ws, "lib", "AGENTS.md"), "lib rules");
    fs.writeFileSync(path.join(ws, "lib", "deep", "x.js"), "x");
    fs.symlinkSync(outside, path.join(ws, "linked"), "junction");
    assert.equal(ownFile(path.join(ws, "lib", "AGENTS.md"), ws), true);
    assert.equal(ownFile(path.join(ws, "AGENTS.md"), ws), false, "a folder");
    assert.equal(ownFile(path.join(ws, "missing", "AGENTS.md"), ws), false, "not there");
    assert.equal(ownFile(path.join(outside, "AGENTS.md"), ws), false, "outside");
    assert.equal(ownFile(path.join(ws, "linked", "AGENTS.md"), ws), false, "through a link out of the workspace");
    let fileLink = false;
    try { fs.symlinkSync(path.join(outside, "AGENTS.md"), path.join(ws, "lib", "deep", "AGENTS.md"), "file"); fileLink = true; }
    catch { t.diagnostic("file links can't be made here: that case isn't tried"); }
    if (fileLink) assert.equal(ownFile(path.join(ws, "lib", "deep", "AGENTS.md"), ws), false, "a file link out of the workspace");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    const chat = { agentsSeen: [] };
    const notes = tools.nestedAgents({ full: path.join(ws, "lib", "deep", "x.js"), inside: true }, chat);
    assert.match(notes, /lib rules/);
    assert.ok(!notes.includes("secret instructions"), "the link's target isn't read");
    assert.equal(chat.agentsSeen.length, 1, "only the folder's own file counts as seen");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("an edit worked out: one place as ever, or with replace_all every place old_text appears, exactly as written", () => {
  const { planEdit, ToolError } = require("../src/tools.js");
  const text = "const maxRetries = 3;\nif (maxRetries > 2) retry(maxRetries);\n// maxRetriesLeft is another name\n";
  const apply = (/** @type {string} */ t, /** @type {any} */ found) => t.slice(0, found.start) + found.replaced + t.slice(found.start + found.length);
  // One place, as before: more than one is refused, with where they are.
  assert.throws(() => planEdit("a.js", text, { old_text: "maxRetries", new_text: "retryLimit" }, "\n"), (e) => e instanceof ToolError && /appears 4 times/.test(e.message));
  let plan = planEdit("a.js", text, { old_text: "maxRetries = 3", new_text: "maxRetries = 5" }, "\n");
  assert.equal(apply(text, plan.found), text.replace("= 3", "= 5"));
  assert.equal(plan.found.places, undefined);
  // Every place.
  plan = planEdit("a.js", text, { old_text: "maxRetries", new_text: "retryLimit", replace_all: true }, "\n");
  assert.equal(apply(text, plan.found), text.replaceAll("maxRetries", "retryLimit"));
  assert.deepEqual(plan.found.places, [1, 2, 2, 3], "the line of each place");
  // Longer text keeps a name inside another word out of it.
  plan = planEdit("a.js", text, { old_text: "maxRetries)", new_text: "retryLimit)", replace_all: "true" }, "\n");
  assert.equal(apply(text, plan.found), "const maxRetries = 3;\nif (maxRetries > 2) retry(retryLimit);\n// maxRetriesLeft is another name\n");
  assert.deepEqual(plan.found.places, [2]);
  // Exactly as written: no forgiving of trailing spaces or indentation, and nowhere is a miss, with the file's lines.
  assert.throws(() => planEdit("a.js", text, { old_text: "MaxRetries", new_text: "x", replace_all: true }, "\n"), (e) => e instanceof ToolError && /wasn't found/.test(e.message));
  // Places that would overlap are taken one after another, never twice over the same text.
  plan = planEdit("a.txt", "aaaa bb aaa", { old_text: "aa", new_text: "b", replace_all: true }, "\n");
  assert.equal(apply("aaaa bb aaa", plan.found), "bb bb ba");
  assert.equal(plan.found.places?.length, 3);
  // Windows line endings: old_text and new_text are given the file's, in every place.
  const win = "a = 1\r\nb = 2\r\n\r\na = 1\r\nb = 2\r\n";
  plan = planEdit("a.ps1", win, { old_text: "a = 1\nb = 2", new_text: "a = 1\nb = 3", replace_all: true }, "\r\n");
  assert.equal(apply(win, plan.found), "a = 1\r\nb = 3\r\n\r\na = 1\r\nb = 3\r\n");
  // The same text for old and new, or no old text, is refused either way.
  assert.throws(() => planEdit("a.js", text, { old_text: "x", new_text: "x", replace_all: true }, "\n"), ToolError);
  assert.throws(() => planEdit("a.js", text, { old_text: "", new_text: "x", replace_all: true }, "\n"), ToolError);
});

test("search with the lines around each match: a stretch a place, numbered as read_file numbers them, near ones joined", () => {
  const { withContext } = require("../src/tools.js");
  const files = {
    "src/a.js": Array.from({ length: 30 }, (_, i) => `line ${i + 1}` + (i + 1 === 5 || i + 1 === 7 || i + 1 === 20 ? " MATCH" : "")),
    "C:\other\b.ps1": ["# top", "$x = MATCH", "# end"],
  };
  const linesOf = (/** @type {string} */ file) => /** @type {any} */ (files)[file] ?? null;
  const matches = ["src/a.js:5:line 5 MATCH", "src/a.js:7:line 7 MATCH", "src/a.js:20:line 20 MATCH", "C:\other\b.ps1:2:$x = MATCH", "gone.txt:3:a MATCH here"];
  const out = withContext(matches, linesOf, 2, 200);
  const blocks = out.split("\n\n");
  assert.equal(blocks.length, 4, out);
  // Lines 5 and 7, two lines around each: one stretch, 3 to 9, each line with its number and a tab.
  assert.equal(blocks[0], "src/a.js (lines 3–9):\n" + [3, 4, 5, 6, 7, 8, 9].map((n) => `${n}\tline ${n}` + (n === 5 || n === 7 ? " MATCH" : "")).join("\n"));
  assert.ok(blocks[1].startsWith("src/a.js (lines 18–22):\n18\tline 18\n"));
  // A full Windows path keeps its drive letter's colon; the file's ends are the stretch's limits.
  assert.equal(blocks[2], "C:\other\b.ps1 (lines 1–3):\n1\t# top\n2\t$x = MATCH\n3\t# end");
  // A file that can't be read keeps its bare matching line.
  assert.equal(blocks[3], "gone.txt:3:a MATCH here");
  // Up to so many lines in all: what's left over is counted, not dropped without a word.
  const capped = withContext(matches, linesOf, 2, 8);
  assert.ok(capped.startsWith("src/a.js (lines 3–9):"));
  assert.match(capped, /\(3 more matches not shown: narrow the search, or ask for fewer lines around each\.\)$/);
  assert.ok(!capped.includes("lines 18–22"));
  // A very long line is cut, so a minified file can't fill the result.
  const long = withContext(["m.js:1:x"], () => ["x".repeat(5000)], 1, 200);
  assert.ok(long.length < 400 && long.endsWith("…"));
  // A long line that matched is shown around its match, as the search found it, not by its start (minified code:
  // the match can be thousands of characters in). Its neighbours are still cut at their start.
  const minified = "x".repeat(3000) + 'registerCommand("ext.hello")' + "y".repeat(3000);
  const shown = withContext(['dist/m.js:2:…xxx registerCommand("ext.hello") yyy…'], () => ["z".repeat(1000), minified, "short"], 1, 200);
  assert.match(shown, /\n2\t…xxx registerCommand\("ext\.hello"\) yyy…\n/);
  assert.match(shown, /\n1\tz{300}…\n/);
  assert.ok(shown.length < 800, String(shown.length));
  // What an edit can then be made from: old_text copied with these numbers is read without them (as from read_file).
  const { planEdit } = require("../src/tools.js");
  const text = files["src/a.js"].join("\n");
  const plan = planEdit("src/a.js", text, { old_text: "5\tline 5 MATCH\n6\tline 6", new_text: "5\tline five\n6\tline 6" }, "\n");
  assert.equal(text.slice(0, plan.found.start) + plan.found.replaced + text.slice(plan.found.start + plan.found.length), text.replace("line 5 MATCH", "line five"));
});

test("edit_file recovery: IDF weighting beats boilerplate ties, nearby same-region ties merge, 0-vote token overlap catches minor mismatches", () => {
  const { notFound, withoutLineNumbers, aroundPlaces, planEdit } = require("../src/tools.js");
  // Boilerplate "  }" appears 3 times, unique line appears once: IDF tie-breaker picks the region with the unique line.
  const idfFile = [
    "function first() {",
    "  common();",
    "  }",
    "  }",
    "function target() {",
    "  computeUniqueChecksum(payload);",
    "  }",
  ].join("\n");
  const idfErr = notFound("a.js", idfFile, "  computeUniqueChecksum(payload);\n  missingLine();", "\n");
  assert.match(idfErr.message, /Closest lines \(4-7, 1\/2 matched\)/);
  assert.match(idfErr.detail, /6\t  computeUniqueChecksum\(payload\);/);

  // Nearby same-region tie: a 1-line concurrent insert splits old_text across two adjacent offsets (delta 1).
  const splitFile = [
    "function run() {",
    "  const a = initAlpha();",
    "  const extra = insertedByUser();",
    "  const b = finishBeta();",
    "}",
  ].join("\n");
  const splitErr = notFound("a.js", splitFile, "  const a = initAlpha();\n  const b = finishBeta();", "\n");
  assert.match(splitErr.message, /Closest lines \(1-5, 2\/2 matched\)/);
  assert.match(splitErr.detail, /3\t  const extra = insertedByUser\(\);/);

  // 0-vote token-overlap fallback: a unique line with an added inline comment still locates the block, while ambiguous lines don't.
  const tokFile = [
    "const alpha = 1;",
    "const timeoutMs = computeBackoffDelay(attempt, maxRetries); // tuned",
    "const omega = 2;",
  ].join("\n");
  const tokErr = notFound("a.js", tokFile, "const timeoutMs = computeBackoffDelay(attempt, maxRetries);", "\n");
  assert.match(tokErr.message, /Closest lines \(1-3, 1\/1 matched\)/);
  assert.match(tokErr.detail, /2\tconst timeoutMs = computeBackoffDelay/);
  const ambigFile = "const a = computeDelay(x, y, z); // 1\nconst b = computeDelay(x, y, z); // 2\n";
  const ambigErr = notFound("a.js", ambigFile, "const c = computeDelay(x, y, z);", "\n");
  assert.equal(ambigErr.detail, "", "ambiguous token overlap refuses to guess");

  // withoutLineNumbers accepts bare digit lines for blank lines when other lines have number+tab, but rejects bare digits alone.
  assert.equal(withoutLineNumbers("12\tfoo();\n13\n14\tbar();", "\n"), "foo();\n\nbar();");
  assert.equal(withoutLineNumbers("12\n13\n14", "\n"), null);

  // aroundPlaces shows up to 5 places when <= 5, and covers multi-line span.
  const five = Array.from({ length: 15 }, (_, i) => i % 3 === 1 ? "dup()\nbody()" : `sep ${i}`).join("\n");
  const places = aroundPlaces(five, [2, 6, 10, 14, 18], "\n", 2);
  assert.equal(places.split("\n…\n").length, 5, "shows all 5 occurrences");
  assert.ok(places.includes("3\tbody()"), "includes full 2-line span");

  // retabbedMatch ignores JSDoc " * " odd-space lines when inferring 4-space indent unit.
  const jsdocFile = "/**\n * Doc line.\n */\nfunction f() {\n    return 1;\n}\n";
  const retabbed = planEdit("a.js", jsdocFile, { old_text: "\treturn 1;", new_text: "\treturn 2;" }, "\n");
  assert.equal(retabbed.found.replaced, "    return 2;");
});

test("outlineEntries hides arrow-function locals, keeps describe/test callbacks, and flattens other callback wrappers", () => {
  const symbols = [
    { name: "config", kind: SymbolKind.Constant, range: at(1, 4), children: [
      { name: "host", kind: SymbolKind.Property, range: at(2, 2) },
    ] },
    { name: "Widget", kind: SymbolKind.Constant, range: at(6, 15), children: [
      { name: "localState", kind: SymbolKind.Constant, range: at(7, 7) },
      { name: "tmp", kind: SymbolKind.Variable, range: at(8, 8) },
      { name: "onClick", kind: SymbolKind.Function, range: at(9, 12) },
    ] },
    { name: 'describe("auth") callback', kind: SymbolKind.Function, range: at(20, 40), children: [
      { name: 'test("logs in") callback', kind: SymbolKind.Function, range: at(21, 30), children: [
        { name: "token", kind: SymbolKind.Constant, range: at(22, 22) },
      ] },
    ] },
    { name: "reduce() callback", kind: SymbolKind.Function, range: at(45, 55), children: [
      { name: "acc", kind: SymbolKind.Variable, range: at(46, 46) },
      { name: "nestedHelper", kind: SymbolKind.Function, range: at(48, 52) },
    ] },
  ];
  assert.deepEqual(outlineEntries(symbols, kind), [
    "constant config 1–4",
    "  property host 2",
    "constant Widget 6–15",
    "  function onClick 9–12",
    'function describe("auth") 20–40',
    '  function test("logs in") 21–30',
    "function nestedHelper 48–52",
  ]);
});

test("namedPaths parses outline headers; nestedAgents avoids self-duplication; readFile compacts repeated long-line notes", async () => {
  const { WorkspaceTools, namedPaths } = require("../src/tools.js");
  assert.equal(namedPaths("sub/app.js: 42 lines. Each entry: kind, name, lines.\nfunction main 1–10")[0], "sub/app.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-p6-"));
  try {
    fs.mkdirSync(path.join(top, "sub", "deep"), { recursive: true });
    fs.writeFileSync(path.join(top, "sub", "AGENTS.md"), "parent rules\n");
    fs.writeFileSync(path.join(top, "sub", "deep", "AGENTS.md"), "deep rules\n");
    const long1 = "a".repeat(2500);
    const long2 = "b".repeat(2600);
    fs.writeFileSync(path.join(top, "multi.log"), `${long1}\n${long2}\nok\n`);
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [top];
    const chat = { agentsSeen: [] };
    const deepFile = path.join(top, "sub", "deep", "AGENTS.md");
    const notes = tools.nestedAgents({ full: deepFile, inside: true }, chat);
    assert.ok(!notes.includes("deep rules"), "reading deep/AGENTS.md does not duplicate itself into keep");
    assert.ok(notes.includes("parent rules"), "parent folder rules still attach");
    assert.ok(chat.agentsSeen.includes(deepFile.toLowerCase()), "self rules file is marked seen");
    const read = await tools.readFile({ path: "multi.log" }, {});
    assert.equal((read.output.match(/To see it whole, read just that line/g) || []).length, 1, "full long-line advice emitted once");
    assert.match(read.output, /\(2,600 chars; truncated\)/, "second long line uses compact length marker");
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("Batch 2 tools: encodedLike preserves Windows-1252 (and upgrades cleanly on Unicode), readFile inspects SQLite read-only", async () => {
  const { WorkspaceTools, encodedLike } = require("../src/tools.js");
  const { available, decodeText } = require("../src/docs.js");
  // Windows-1252 round-trip via encodedLike: "Val — 1\r\n" -> stays CP1252 when compatible, upgrades to UTF-8 on ✓.
  const rawAnsi = Buffer.from([0x56, 0x61, 0x6c, 0x20, 0x97, 0x20, 0x31, 0x0d, 0x0a]);
  const prev = decodeText(rawAnsi);
  assert.equal(prev, "Val — 1\r\n");
  const keptAnsi = encodedLike(rawAnsi, prev, "Val — 2\n");
  assert.deepEqual(keptAnsi, Buffer.from([0x56, 0x61, 0x6c, 0x20, 0x97, 0x20, 0x32, 0x0d, 0x0a]));
  const upgraded = encodedLike(rawAnsi, prev, "Val ✓ 2\n");
  assert.equal(upgraded.toString("utf8"), "Val ✓ 2\r\n");

  // readFile automatically opens a SQLite DB read-only and returns numbered schema + sample rows.
  if (available()) {
    const { DatabaseSync } = require("node:sqlite");
    const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-read-db-"));
    try {
      const dbPath = path.join(top, "data.db");
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE jobs(id INTEGER, status TEXT); INSERT INTO jobs VALUES (1, 'done'), (2, 'queued');");
      db.close();
      const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
      tools.roots = () => [top];
      const read = await tools.readFile({ path: "data.db" }, {});
      assert.match(read.output, /## table jobs · 2 rows/);
      assert.match(read.output, /1 \| done/);
      assert.match(read.summary, /^Read data\.db · /);
    } finally {
      fs.rmSync(top, { recursive: true, force: true });
    }
  }
});

/** @param {string} root */
function pathTools(root) {
  const { WorkspaceTools } = require("../src/tools.js");
  const tools = new WorkspaceTools(/** @type {any} */ ({ subscriptions: [] }));
  tools.roots = () => [root];
  tools.referenceFolders = () => [];
  return tools;
}

test("resolve checks chained link targets before realpath and refuses a network result", { skip: process.platform !== "win32" }, t => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-links-")));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const tools = pathTools(ws);
  const a = path.join(ws, "first"), b = path.join(ws, "second");
  fs.symlinkSync(ws, b, "junction");
  fs.symlinkSync(b, a, "junction");
  const remote = "\\\\server\\share\\x";
  const read = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) => p === b ? remote : read(p));
  const real = fs.realpathSync.native;
  const calls = t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => p === path.join(ws, "plain") ? remote : real(p));
  assert.throws(() => tools.resolve("first/new.txt"), /Network paths/);
  assert.equal(calls.mock.callCount(), 0);
  assert.throws(() => tools.resolve("plain"), /Network paths/);
});

test("resolve keeps configured workspace, docs and skills shares", { skip: process.platform !== "win32" }, t => {
  const share = "\\\\server\\share\\";
  const tools = pathTools(share + "workspace");
  tools.referenceFolders = () => [share + "docs", share + "skills"];
  t.mock.method(fs, "lstatSync", () => ({ isSymbolicLink: () => false }));
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => p);
  assert.equal(tools.resolve("x").inside, true);
  for (const folder of ["docs", "skills"]) assert.equal(tools.resolve(share + folder + "\\x").inside, false);
  assert.throws(() => tools.resolve(share + "other\\x"), /Network paths/);
});

const { within } = require("../src/tools.js");

/** Network paths answered here, never by a server: missing to lstat, and their own real path. @param {any} t */
function noServer(t) {
  const lstat = fs.lstatSync, real = fs.realpathSync.native;
  const unc = (/** @type {string} */ p) => /^[\\/]{2}/.test(p);
  t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => unc(p) ? undefined : lstat(p, o));
  return t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => unc(p) ? p : real(p));
}

test("resolve follows a relative link target from the link's folder and refuses a link it can't read", { skip: process.platform !== "win32" }, t => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-links-")));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const tools = pathTools(ws);
  fs.mkdirSync(path.join(ws, "sub"));
  const a = path.join(ws, "sub", "first"), b = path.join(ws, "second"), c = path.join(ws, "third");
  for (const link of [a, b, c]) fs.symlinkSync(ws, link, "junction");
  const read = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) => {
    if (p === a) return "..\\second";
    if (p === b) return "\\\\server\\share";
    if (p === c) throw Object.assign(new Error("unreadable"), { code: "EINVAL" });
    return read(p);
  });
  const calls = noServer(t);
  assert.throws(() => tools.resolve("sub/first/x.txt"), /Network paths/);
  assert.throws(() => tools.resolve("third/x.txt"), /Network paths/);
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(tools.resolve("sub/x.txt").inside, true);
});

test("resolve keeps a docs folder linked to a share and links into a configured share", { skip: process.platform !== "win32" }, t => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-links-")));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const tools = pathTools(ws);
  const docs = path.join(ws, "docs"), into = path.join(ws, "into"), other = path.join(ws, "other");
  for (const link of [docs, into, other]) fs.symlinkSync(ws, link, "junction");
  const share = "\\\\server\\share";
  tools.referenceFolders = () => [docs, share + "\\skills"];
  const read = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) =>
    p === docs ? share + "\\docs" : p === into ? share + "\\skills\\a" : p === other ? share + "\\elsewhere" : read(p));
  const lstat = fs.lstatSync, real = fs.realpathSync.native;
  const unc = (/** @type {string} */ p) => /^[\\/]{2}/.test(p);
  t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => unc(p) ? undefined : lstat(p, o));
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => unc(p) ? p
    : within(p, docs) ? share + "\\docs" + p.slice(docs.length) : within(p, into) ? share + "\\skills\\a" + p.slice(into.length) : real(p));
  const doc = tools.resolve("docs/manual.txt");
  assert.equal(doc.inside, false);
  assert.equal(tools.inReferenceFolder(doc.full), true);
  assert.equal(tools.resolve("into/skill.md").inside, false);
  assert.throws(() => tools.resolve("other/x.txt"), /Network paths/);
});

test("resolve refuses a link to a mapped drive's network path but keeps that drive's own paths", { skip: process.platform !== "win32" }, t => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-links-")));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const tools = pathTools(ws);
  const data = path.join(ws, "data");
  fs.symlinkSync(ws, data, "junction");
  const read = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) => p === data ? "Q:\\data" : read(p));
  const lstat = fs.lstatSync, real = fs.realpathSync.native;
  const mapped = (/** @type {string} */ p) => /^q:/i.test(p);
  t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => mapped(p) ? undefined : lstat(p, o));
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p) => mapped(p) ? "\\\\server\\share" + p.slice(2)
    : within(p, data) ? "\\\\server\\share\\data" + p.slice(data.length) : real(p));
  assert.equal(tools.resolve("Q:\\specs\\a.txt").inside, false);
  assert.throws(() => tools.resolve("data/a.txt"), /Network paths/);
});

test("resolve reads Windows' namespace prefixes in a link's target: NT network paths refused, local drives and volumes kept", { skip: process.platform !== "win32" }, t => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-links-")));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const tools = pathTools(ws);
  fs.mkdirSync(path.join(ws, "sub"));
  // What each link's reparse data could say. The junctions themselves lead back into the workspace.
  /** @type {Record<string, string>} */
  const said = {
    "nt-unc": "\\??\\UNC\\server\\share", "long-unc": "\\\\?\\UNC\\server\\share", "device-unc": "\\\\.\\UNC\\server\\share",
    "redirector": "\\\\?\\GLOBALROOT\\Device\\Mup\\server\\share",
    "long-local": "\\\\?\\" + path.join(ws, "sub"), "nt-local": "\\??\\" + path.join(ws, "sub"),
    "volume": "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\",
  };
  for (const name of Object.keys(said)) fs.symlinkSync(ws, path.join(ws, name), "junction");
  const read = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (/** @type {string} */ p) => said[path.relative(ws, p)] ?? read(p));
  const calls = noServer(t);
  for (const name of ["nt-unc", "long-unc", "device-unc", "redirector"]) assert.throws(() => tools.resolve(name + "/x.txt"), /Network paths/, name);
  assert.equal(calls.mock.callCount(), 0, "refused before anything follows a link");
  for (const name of ["long-local", "nt-local", "volume"]) assert.equal(tools.resolve(name + "/x.txt").inside, true, name);
});

test("Hardening: Python's start-up modules ask under the names Python imports them by; every .pth, and a ._pth, asks", () => {
  const { WorkspaceTools, runsPrograms } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-pth-"));
  try {
    const ws = path.join(top, "ws");
    fs.mkdirSync(path.join(ws, "src", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "a");
    const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
    tools.roots = () => [ws];
    tools.docsFolders = () => [];
    const ask = (/** @type {string} */ name, /** @type {any} */ args) => tools.needsApproval(name, args);
    // What Python 3.14 imports as sitecustomize or usercustomize when it starts, from any folder on its path: a file with
    // an ending it imports, a sourceless .pyc, a cached .pyc in __pycache__ (which runs in place of the source beside it),
    // a package folder. A .pth file's import lines run in a site folder, which a virtual environment's own folder is
    // whatever its name, so a model checkpoint's .pth asks too; an embedded Python reads a ._pth beside it as its path.
    for (const given of ["sitecustomize.py", "sitecustomize.pyw", "sitecustomize.pyc", "sitecustomize.pyd", "sitecustomize.cp314-win_amd64.pyd",
      "__pycache__/sitecustomize.cpython-314.pyc", "__pycache__/usercustomize.cpython-314.opt-1.pyc", "sitecustomize/__init__.py",
      "sitecustomize/other.py", "usercustomize.py", "lib/USERCUSTOMIZE.PYW", "sitecustomize", "model/checkpoint.pth", "python314._pth",
      "embed/python._pth", "x._PTH", "x._pth::$DATA"]) {
      assert.match(String(ask("write_file", { path: given })), /where a change can make programs run/, given);
    }
    assert.match(String(ask("move_item", { from: "src/a.txt", to: "sitecustomize.py" })), /sitecustomize\.py, where/);
    assert.match(String(ask("move_item", { from: "src/pkg", to: "usercustomize" })), /usercustomize, where/);
    assert.equal(runsPrograms(path.join(ws, "python._pth")), "python._pth");
    // Names Python never imports those modules by: another ending, or a folder whose name isn't the module's.
    for (const given of ["sitecustomize.md", "sitecustomize.txt", "sitecustomize.py.md", "usercustomize.notes/doc.txt", "sitecustomize.notes/doc.py",
      "docs/sitecustomize.html", "usercustomize.py.bak", "pth._txt"]) {
      assert.equal(ask("write_file", { path: given }), null, given);
    }
    assert.equal(ask("move_item", { from: "src/a.txt", to: "notes/sitecustomize.md" }), null);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test("Hardening: moving or copying a folder asks only when it would bring a .bin into being in a folder named node_modules, or an import in one named obj; no other move lists anything", t => {
  const { WorkspaceTools } = require("../src/tools.js");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "solder-move-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const ws = path.join(top, "ws");
  for (const [name, text] of Object.entries({ "staging/.bin/node.cmd": "@echo other", "Upper/.BIN/x.cmd": "", "props/x.targets": "<Project />",
    "locked/notes.txt": "", "project/.npmrc": "", "project/.vscode/settings.json": "{}", "project/x.pth": "", "project/sitecustomize.py": "",
    "app/App.csproj": "<Project />", "lib/node_modules/pkg/index.js": "" })) {
    fs.mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
    fs.writeFileSync(path.join(ws, name), text);
  }
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(top, "store") }, subscriptions: [] }));
  tools.roots = () => [ws];
  tools.docsFolders = () => [];
  // Every folder listed, and one that can't be.
  const open = fs.opendirSync, listed = /** @type {string[]} */ ([]);
  t.mock.method(fs, "opendirSync", (/** @type {any} */ at, /** @type {any[]} */ ...rest) => {
    listed.push(path.relative(ws, String(at)));
    if (path.basename(String(at)) === "locked") throw Object.assign(new Error("denied"), { code: "EACCES" });
    return open(at, ...rest);
  });
  const ask = (/** @type {any} */ args) => tools.needsApproval("move_item", args);
  // Writing staging\.bin\node.cmd asks nothing, as .bin isn't in a node_modules there; moving or copying staging to
  // node_modules makes it node_modules\.bin\node.cmd, which npm runs in place of node. An import in a folder now named obj
  // is the other such name; a folder moved to obj that can't be listed asks too.
  for (const [args, what] of /** @type {[any, RegExp][]} */ ([
    [{ from: "staging", to: "node_modules" }, /node_modules.\.bin, where/], [{ from: "staging", to: "node_modules", copy: true }, /\.bin, where/],
    [{ from: "Upper", to: "app/NODE_MODULES." }, /\.bin, where/], [{ from: "props", to: "app/obj" }, /x\.targets, where/],
    [{ from: "locked", to: "app/obj" }, /obj, where/],
  ])) assert.match(String(ask(args)), what, JSON.stringify(args));
  // Names that ask wherever they're written don't make a project's rename ask, and no other move lists anything: into an
  // existing node_modules (a .bin is then a level further down, not npm's), elsewhere, or a folder with no .bin.
  listed.length = 0;
  for (const args of [{ from: "project", to: "versioned" }, { from: "project", to: "versioned", copy: true }, { from: "staging", to: "node_modules/" },
    { from: "staging", to: "lib/node_modules" }, { from: "staging", to: "tools" }, { from: "props", to: "node_modules" }]) {
    assert.equal(ask(args), null, JSON.stringify(args));
  }
  assert.deepEqual(listed, []);
});
