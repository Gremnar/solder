// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = /** @type {any} */ (require("node:module"));
const uri = (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" });
const api = {
  Uri: { file: uri }, FileType: { File: 1, Directory: 2 },
  workspace: {
    textDocuments: [], workspaceFolders: /** @type {any[]} */ ([]),
    getConfiguration: () => ({ get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? false : d }),
    fs: {
      stat: async (/** @type {any} */ u) => ({ type: fs.statSync(u.fsPath).isDirectory() ? 2 : 1 }),
      createDirectory: async (/** @type {any} */ u) => fs.mkdirSync(u.fsPath, { recursive: true }),
    },
    openTextDocument: async (/** @type {any} */ u) => ({ uri: u, getText: () => fs.readFileSync(u.fsPath, "utf8") }),
  },
};
const load = Module._load;
Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { WorkspaceTools } = require("../src/tools.js");
const { SolderPanel } = require("../src/panel.js");
const { Engine } = require("../src/engine.js");
const { ChatStore } = require("../src/store.js");
const { SubagentPool } = require("../src/subagents.js");
const { PathLock } = require("../src/runs.js");
Module._load = load;

/** @param {any} t */
function fixture(t) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "scope-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(top, "workspace"), storage = path.join(top, "store");
  const a = path.join(root, "a"), b = path.join(root, "b");
  for (const dir of [a, b]) fs.mkdirSync(dir, { recursive: true });
  api.workspace.workspaceFolders = [{ uri: uri(root) }];
  const tools = Object.assign(Object.create(WorkspaceTools.prototype), {
    context: { globalStorageUri: uri(storage) }, baseline: () => [], problemsAfter: async () => ({ summary: "", text: "" }),
  });
  const chat = { ...Engine.newChat(), folder: "a", model: "model-a", titleSource: "user" };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    tools, chat, store: new ChatStore(storage), runs: new Map(), childRuns: new Map(), pathLock: new PathLock(),
    subagents: new SubagentPool(), models: [], post() {}, updateStatusBar() {}, log: { event() {} },
    settings: () => ({ model: "model-a", maxRounds: 4, compactAt: 100000 }), attachedPaths: () => new Set(["old"]),
    preview: { onFileChanged: async () => false, currentInfo: () => null }, previewRootsFor: () => [],
    promptContext: () => ({ workspace: root }),
  });
  const run = { id: chat.id, chat, tools: panel.toolsFor(chat), counted: true };
  panel.runs.set(chat.id, run);
  const host = panel.host(run);
  const requests = /** @type {any[]} */ ([]);
  const client = { reply: async (/** @type {any} */ req) => { requests.push(req); return reply(req.messages.at(-1).role === "tool" ? [] : [write]); } };
  panel.client = () => client;
  const ctx = { chat, signal: new AbortController().signal, callId: "job" };
  return { a, b, root, storage, panel, run, chat, ctx, host, requests };
}
const write = { name: "write_file", id: "w", arguments: JSON.stringify({ path: "result.txt", content: "ok" }) };
const job = { role: "worker", task: "Write the result", mode: "edit", paths: ["result.txt"] };
const reply = (/** @type {any[]} */ calls) => ({ content: "Done", calls, finishReason: calls.length ? "tool_calls" : "stop" });

for (const source of ["setFolder", "second window"]) for (const kind of ["delegate", "direct"]) {
  test(source + " while waiting for a reply keeps " + kind + " writes in the original folder", async t => {
    const { a, b, root, panel, storage, host, chat, run, requests } = fixture(t);
    const engine = new Engine({ settings: panel.settings, host, onEvent() {},
      client: { async reply(/** @type {any} */ req) {
        if (req.messages.at(-1).role === "tool") return reply([]);
        if (source === "setFolder") await panel.setFolder(b);
        else {
          const db = new ChatStore(storage), changed = db.read(chat.id);
          changed.folder = "b";
          await db.save(changed);
        }
        return reply([kind === "direct" ? write : { name: kind, id: "d", arguments: JSON.stringify(job) }]);
      } },
    });
    await engine.ask(chat, "Write a result");
    const saved = new ChatStore(storage).read(chat.id);
    assert.equal(saved.folder, "b");
    assert.equal(panel.toolsFor(saved).base(), b);
    assert.equal(run.tools.base(), a);
    assert.equal(fs.readFileSync(path.join(a, "result.txt"), "utf8"), "ok");
    assert.deepEqual(fs.readdirSync(b), []);
    assert.equal(fs.existsSync(path.join(root, "result.txt")), false);
    assert.equal(requests.length, kind === "delegate" ? 2 : 0);
    assert.equal(saved.messages.find((/** @type {any} */ m) => m.role === "tool").meta.failed, false);
  });
}

for (const kind of ["delegate", "direct"]) for (const fault of ["roots", "missing", "replacement"]) {
  test(kind + " blocks " + fault + " during the path lock wait", async t => {
    const { a, b, root, panel, host, ctx } = fixture(t);
    const release = Promise.withResolvers(), entered = Promise.withResolvers();
    const held = panel.pathLock.withPaths([a], () => release.promise);
    const acquire = panel.pathLock.withPaths.bind(panel.pathLock);
    panel.pathLock.withPaths = (.../** @type {any[]} */ args) => { entered.resolve(); return acquire(...args); };
    const work = kind === "delegate" ? host.runTool("delegate", job, ctx) : host.runTool(write.name, JSON.parse(write.arguments), ctx);
    await entered.promise;
    if (fault === "roots") api.workspace.workspaceFolders = [{ uri: uri(b) }, { uri: uri(root) }];
    else {
      fs.renameSync(a, path.join(root, "previous"));
      if (fault === "replacement") fs.mkdirSync(a);
    }
    release.resolve();
    await held;
    assert.equal((await work).failed, true);
    assert.ok(!fs.readdirSync(root, { recursive: true }).some(p => String(p).includes("result.txt")));
  });
}

test("worker slot admission checks the workspace, including the original root order", async t => {
  const { b, root, panel, host, ctx, requests } = fixture(t);
  panel.subagents = new SubagentPool({ toolLimit: 1 });
  const release = await panel.subagents.acquire("tool");
  const work = host.runTool("delegate", job, ctx);
  api.workspace.workspaceFolders = [{ uri: uri(b) }, { uri: uri(root) }];
  release();
  assert.equal((await work).failed, true);
  assert.equal(requests.length, 0);
});
