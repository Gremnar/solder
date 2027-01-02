// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");

/** Load modules under a stubbed `vscode` without polluting Node's module cache.
 * @param {any} fakeVscode @param {string[]} relPaths */
function requireWith(fakeVscode, relPaths) {
  const origLoad = /** @type {any} */ (Module)._load;
  const fresh = [
    "../src/panel.js",
    "../src/tools.js",
    "../src/config.js",
    "../src/preview-host.js",
    "../src/setup.js",
    "../src/settings.js",
    "../src/visual-preview.js",
  ].map((p) => require.resolve(p));
  for (const p of fresh) delete require.cache[p];
  /** @type {any} */ (Module)._load = function (/** @type {string} */ name, /** @type {any[]} */ ...rest) {
    if (name === "vscode") return fakeVscode;
    return origLoad.call(Module, name, ...rest);
  };
  try { return relPaths.map((p) => require(p)); } finally {
    /** @type {any} */ (Module)._load = origLoad;
    for (const p of fresh) delete require.cache[p];
  }
}

/** Minimal `vscode` stub capturing opened documents, selections, warnings, clipboard, and commands. */
function makeVscode(/** @type {string[]} */ folders) {
  /** @type {any[]} */ const shown = [];
  /** @type {string[]} */ const warnings = [];
  /** @type {any[]} */ const commands = [];
  /** @type {string[]} */ const external = [];
  let clip = "";
  class Position {
    constructor(/** @type {number} */ line, /** @type {number} */ character) { this.line = line; this.character = character; }
  }
  class Range {
    constructor(/** @type {Position} */ start, /** @type {Position} */ end) { this.start = start; this.end = end; }
  }
  const fakeVscode = {
    Position,
    Range,
    ViewColumn: { Active: 1 },
    Uri: {
      file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file", toString: () => pathToFileURL(p).href }),
      joinPath: (/** @type {any} */ base, .../** @type {string[]} */ parts) => ({ fsPath: path.join(base.fsPath, ...parts), scheme: "file" }),
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: folders.map((f) => ({ uri: { fsPath: f, scheme: "file" }, name: path.basename(f) })),
      textDocuments: [],
      getConfiguration: () => ({ get: (_k, d) => d, inspect: () => undefined }),
      openTextDocument: async (/** @type {any} */ uri) => {
        const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
        return { uri, lineCount: lines.length, lineAt: (/** @type {number} */ i) => ({ text: lines[i] ?? "" }), getText: () => lines.join("\n") };
      },
    },
    window: {
      showTextDocument: async (/** @type {any} */ doc, /** @type {any} */ opts) => { shown.push({ fsPath: doc.uri.fsPath, selection: opts?.selection, preview: opts?.preview }); },
      showWarningMessage: async (/** @type {string} */ msg) => { warnings.push(msg); },
      showInformationMessage: async () => undefined,
      setStatusBarMessage: () => ({ dispose() {} }),
    },
    commands: {
      getCommands: async () => [],
      executeCommand: async (/** @type {string} */ id, .../** @type {any[]} */ args) => { commands.push([id, ...args]); },
    },
    env: {
      clipboard: { writeText: async (/** @type {string} */ t) => { clip = t; }, readText: async () => clip },
      openExternal: async (/** @type {any} */ u) => { external.push(String(u)); return true; },
    },
    languages: { onDidChangeDiagnostics: () => ({ dispose() {} }), getDiagnostics: () => [] },
  };
  return { fakeVscode, shown, warnings, commands, external, getClip: () => clip };
}

test("parseChatFileRef decodes Windows file:// URIs, spaces, fragments, and :line:col while rejecting unsafe schemes", { skip: process.platform !== "win32" }, () => {
  const { fakeVscode } = makeVscode([]);
  const [{ parseChatFileRef }] = requireWith(fakeVscode, ["../src/panel.js"]);

  assert.deepEqual(
    parseChatFileRef("file:///C:/Users/alice/My%20Folder/state.txt"),
    { path: "C:\\Users\\alice\\My Folder\\state.txt", line: undefined, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file:///C:/Users/alice/My%20Folder/state.txt#L12"),
    { path: "C:\\Users\\alice\\My Folder\\state.txt", line: 12, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file:///C:/Users/alice/My%20Folder/state.txt#L12-L20"),
    { path: "C:\\Users\\alice\\My Folder\\state.txt", line: 12, column: undefined, endLine: 20, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file:///C:/Users/alice/My%20Folder/state.txt:12:3"),
    { path: "C:\\Users\\alice\\My Folder\\state.txt", line: 12, column: 3, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file:///c%3A/Work/c%23/app.cs?v=1#L12C5"),
    { path: "c:\\Work\\c#\\app.cs", line: 12, column: 5, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file://localhost/C:/Work/README.md#overview"),
    { path: "C:\\Work\\README.md", line: undefined, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("<file:///C:/My Folder/a (1).txt#L4>"),
    { path: "C:\\My Folder\\a (1).txt", line: 4, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file://trusted-server/share/repo/app.js#L7"),
    { path: "\\\\trusted-server\\share\\repo\\app.js", line: 7, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("file:////trusted-server/share/repo/app.js"),
    { path: "\\\\trusted-server\\share\\repo\\app.js", line: undefined, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: true }
  );
  assert.deepEqual(
    parseChatFileRef("src/app.js:12:3"),
    { path: "src/app.js", line: 12, column: 3, endLine: undefined, endColumn: undefined, fromFileUrl: false }
  );
  assert.deepEqual(
    parseChatFileRef("solder:help"),
    { path: "solder:help", line: undefined, column: undefined, endLine: undefined, endColumn: undefined, fromFileUrl: false }
  );

  for (const bad of [
    "javascript:alert(1)",
    "javascript:123",
    "command:workbench.action.terminal.new",
    "vscode://file/C:/Windows/win.ini",
    "vscode-insiders://file/C:/Windows/win.ini",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "smb://evil-host/share/secret.txt",
    "file:relative.txt",
    "file:///",
    "file:///C:/Work/%ZZ/a.txt",
    "file:///C:/Work/a%00b.txt",
    "file://./C:/Windows/win.ini",
    "file://evil-host",
    "\\\\.\\COM1",
  ]) {
    assert.throws(() => parseChatFileRef(bad), `must reject ${bad}`);
  }
});

test("openFile and pathAction open workspace, scratch, and local file:/// links, report decoded missing paths cleanly, and block unsafe schemes and untrusted UNC", { skip: process.platform !== "win32" }, async (t) => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-file-links-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ws = path.join(tmp, "work");
  const globalStorage = path.join(tmp, "globalStorage", "gremnar.solder");
  const chatId = "myd9owvpd1w9sd";
  const scratchDir = path.join(globalStorage, "scratch", chatId, "r2");
  const otherLocal = path.join(tmp, "local notes");
  fs.mkdirSync(path.join(ws, "My Folder"), { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(otherLocal, { recursive: true });

  const wsFile = path.join(ws, "My Folder", "app.js");
  const scratchFile = path.join(scratchDir, "state.txt");
  const localFile = path.join(otherLocal, "report.txt");
  const localHtml = path.join(otherLocal, "outside.html");
  fs.writeFileSync(wsFile, "const x = 1;\n");
  fs.writeFileSync(scratchFile, "scratch state\n");
  fs.writeFileSync(localFile, "local notes\n");
  fs.writeFileSync(localHtml, "<h1>outside</h1>");

  const { fakeVscode, shown, warnings, commands, external, getClip } = makeVscode([ws]);
  const [{ SolderPanel }, { WorkspaceTools }] = requireWith(fakeVscode, ["../src/panel.js", "../src/tools.js"]);
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: globalStorage }, subscriptions: [] }));
  tools.roots = () => [ws];
  tools.referenceFolders = () => [];

  const panel = Object.create(SolderPanel.prototype);
  panel.chat = { id: chatId };
  panel.tools = tools;
  panel.useChat = () => { tools.scratchDir = tools.scratchPath(chatId); };
  panel.preview = { open: async () => ({ ok: true }) };

  // 1. Workspace file with %20 spaces and #L12-L20 and :12:3
  const wsUrl = pathToFileURL(wsFile).href;
  await panel.openFile(`${wsUrl}#L12-L20`);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].fsPath.toLowerCase(), wsFile.toLowerCase());
  assert.equal(shown[0].selection.start.line, 11);
  assert.equal(shown[0].selection.start.character, 0);
  assert.equal(shown[0].selection.end.line, 19);

  await panel.openFile(`${wsUrl}:12:3`);
  assert.equal(shown.length, 2);
  assert.equal(shown[1].selection.start.line, 11);
  assert.equal(shown[1].selection.start.character, 2);

  // 2. Reported reproducer: Solder scratch file outside workspace via file:///C:/...
  const scratchUrl = pathToFileURL(scratchFile).href;
  await panel.openFile(scratchUrl);
  assert.equal(shown.length, 3);
  assert.equal(shown[2].fsPath.toLowerCase(), scratchFile.toLowerCase());

  await panel.pathAction("copyPath", `${scratchUrl}#L5`, "Open state.txt");
  assert.equal(getClip().toLowerCase(), scratchFile.toLowerCase());

  // 3. Ordinary local file outside workspace opens as text document, while Live Preview still refuses external HTML
  await panel.openFile(pathToFileURL(localFile).href);
  assert.equal(shown.length, 4);
  assert.equal(shown[3].fsPath.toLowerCase(), localFile.toLowerCase());

  await panel.pathAction("preview", pathToFileURL(localHtml).href, "outside.html");
  assert.match(warnings.at(-1) || "", /only previews files inside the workspace or scratch/);

  // 4. Non-existent file:///... shows clean decoded path in `couldn't find ...` (never raw file:/// or %20 or #L12)
  const missingFile = path.join(ws, "My Folder", "missing file.txt");
  const missingUrl = pathToFileURL(missingFile).href;
  await panel.openFile(`${missingUrl}#L12`);
  const missingMsg = warnings.at(-1) || "";
  assert.equal(missingMsg, `Solder: couldn't find ${missingFile}.`);
  assert.doesNotMatch(missingMsg, /file:\/\/|%20|#L12/);

  // 5. Unsafe schemes are strictly rejected without opening documents, commands, or external URLs
  const shownBefore = shown.length;
  for (const unsafe of ["javascript:alert(1)", "command:workbench.action.terminal.new", "vscode://file/C:/Windows/win.ini", "data:text/html,hi"]) {
    await panel.openFile(unsafe);
    await panel.pathAction("reveal", unsafe, unsafe);
  }
  assert.equal(shown.length, shownBefore);
  assert.deepEqual(commands, []);
  assert.deepEqual(external, []);

  // 6. Untrusted remote UNC host is rejected BEFORE any filesystem probe (zero SMB/NTLM touches)
  const probed = /** @type {string[]} */ ([]);
  const origExists = fs.existsSync, origLstat = fs.lstatSync, origReal = fs.realpathSync.native;
  const isUnc = (/** @type {any} */ p) => /^[\\/]{2}/.test(String(p));
  t.mock.method(fs, "existsSync", (/** @type {any} */ p) => { if (isUnc(p)) probed.push(`exists:${p}`); return isUnc(p) ? false : origExists(p); });
  t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any} */ o) => { if (isUnc(p)) probed.push(`lstat:${p}`); return isUnc(p) ? undefined : origLstat(p, o); });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p, /** @type {any[]} */ ...r) => { if (isUnc(p)) probed.push(`real:${p}`); return isUnc(p) ? String(p) : origReal(p, ...r); });

  await panel.openFile("file://evil-host/share/secret.txt");
  await panel.openFile("file:////evil-host/share/secret.txt");
  await panel.pathAction("reveal", "file://evil-host/share/secret.txt", "secret.txt");
  assert.equal(shown.length, shownBefore);
  assert.deepEqual(probed, [], "untrusted remote UNC hosts must never be probed on the filesystem/network");
});

test("UNC file:// links inside a trusted workspace root open cleanly while sibling shares remain blocked", { skip: process.platform !== "win32" }, async (t) => {
  const trustedRoot = "\\\\trusted-server\\team-share\\repo";
  const trustedFile = `${trustedRoot}\\src\\app.js`;
  const { fakeVscode, shown } = makeVscode([trustedRoot]);
  const [{ SolderPanel }, { WorkspaceTools }] = requireWith(fakeVscode, ["../src/panel.js", "../src/tools.js"]);
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(os.tmpdir(), "solder-unc-test") }, subscriptions: [] }));
  tools.roots = () => [trustedRoot];
  tools.referenceFolders = () => [];

  const panel = Object.create(SolderPanel.prototype);
  panel.chat = { id: "c1" };
  panel.tools = tools;
  panel.useChat = () => {};

  const probedUntrusted = /** @type {string[]} */ ([]);
  const origExists = fs.existsSync, origLstat = fs.lstatSync, origReal = fs.realpathSync.native;
  const inTrusted = (/** @type {string} */ p) => {
    const low = p.toLowerCase();
    return low === trustedRoot.toLowerCase() || low.startsWith(trustedRoot.toLowerCase() + "\\");
  };
  const fakeStat = (/** @type {boolean} */ isFile) => ({
    isSymbolicLink: () => false,
    isDirectory: () => !isFile,
    isFile: () => isFile,
    size: 10,
    dev: 1n,
    ino: 1n,
    birthtimeNs: 1n,
  });
  t.mock.method(fs, "existsSync", (/** @type {any} */ p) => {
    const s = String(p);
    if (/^[\\/]{2}/.test(s)) {
      if (!inTrusted(s)) { probedUntrusted.push(`exists:${s}`); return false; }
      return s.toLowerCase() === trustedFile.toLowerCase();
    }
    return origExists(p);
  });
  t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any} */ o) => {
    const s = String(p);
    if (/^[\\/]{2}/.test(s)) {
      if (!inTrusted(s)) { probedUntrusted.push(`lstat:${s}`); return undefined; }
      return fakeStat(s.toLowerCase() === trustedFile.toLowerCase());
    }
    return origLstat(p, o);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p, /** @type {any[]} */ ...r) => {
    const s = String(p);
    if (/^[\\/]{2}/.test(s)) {
      if (!inTrusted(s)) { probedUntrusted.push(`real:${s}`); return s; }
      return s;
    }
    return origReal(p, ...r);
  });

  await panel.openFile("file://trusted-server/team-share/repo/src/app.js#L15");
  await panel.openFile("file:////trusted-server/team-share/repo/src/app.js:8:2");
  assert.equal(shown.length, 2);
  assert.equal(shown[0].fsPath.toLowerCase(), trustedFile.toLowerCase());
  assert.equal(shown[0].selection.start.line, 14);
  assert.equal(shown[1].fsPath.toLowerCase(), trustedFile.toLowerCase());
  assert.equal(shown[1].selection.start.line, 7);
  assert.equal(shown[1].selection.start.character, 1);

  // Sibling share on the same host and another host must still be blocked with zero filesystem probes
  await panel.openFile("file://trusted-server/other-share/secret.txt");
  await panel.openFile("file://evil-host/share/secret.txt");
  assert.equal(shown.length, 2);
  assert.deepEqual(probedUntrusted, []);
});
