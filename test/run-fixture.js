// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = /** @type {any} */ (require("node:module"));
const uri = (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" });
const api = {
  Uri: { file: uri }, FileType: { File: 1, Directory: 2 },
  window: { showInformationMessage: (/** @type {string} */ _text) => {} },
  workspace: {
    textDocuments: [], workspaceFolders: /** @type {any[]} */ ([]),
    getConfiguration: () => ({ get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? false : d }),
    fs: {
      stat: async (/** @type {any} */ u) => ({ type: fs.statSync(u.fsPath).isDirectory() ? 2 : 1 }),
      createDirectory: async (/** @type {any} */ u) => fs.mkdirSync(u.fsPath, { recursive: true }),
      rename: async (/** @type {any} */ from, /** @type {any} */ to) => fs.renameSync(from.fsPath, to.fsPath),
      copy: async (/** @type {any} */ from, /** @type {any} */ to) => fs.cpSync(from.fsPath, to.fsPath, { recursive: true }),
    },
    openTextDocument: async (/** @type {any} */ u) => {
      const text = fs.readFileSync(u.fsPath, "utf8"), lines = text.split(/\r?\n/);
      return { uri: u, getText: () => text, lineCount: lines.length, lineAt: (/** @type {number} */ i) => ({ text: lines[i] }) };
    },
  },
};
const load = Module._load;
Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { WorkspaceTools } = require("../src/tools.js");
const { SolderPanel } = require("../src/panel.js");
const { Engine, tokenReport, removeTurn } = require("../src/engine.js");
const { ChatStore } = require("../src/store.js");
const { SubagentPool } = require("../src/subagents.js");
const { PathLock } = require("../src/runs.js");
const { GatewayClient, GatewayError } = require("../src/gateway.js");
Module._load = load;

/** @param {any} t */
function fixture(t) {
  // Under the temp folder's real path: a TEMP given by its 8.3 short name (C:\Users\RUNNER~1\…) isn't a real path.
  const top = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "scope-"));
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

/** A full parent and real child engines. Only the transport and editor are simulated.
 * @param {any} t @param {string} [cacheDiscount] */
function iterative(t, cacheDiscount = "on") {
  const f = fixture(t);
  const { panel, requests, host, chat, a } = f;
  const settings = { ...panel.settings(), cacheDiscount, readOnly: false };
  panel.settings = () => settings;
  const parents = /** @type {any[]} */ ([]);
  const followups = /** @type {any[]} */ ([]);
  const next = {
    jobs: /** @type {any[]} */ ([]),
    beforeSend: () => {},
    child: (/** @type {any} */ req) => {
      const last = req.messages.at(-1);
      if (last.role !== "user") return reply([]);
      const name = last.content.includes("blue") ? "blue" : "red";
      const file = name + (last.content.includes("extra") ? "-extra" : "") + ".txt";
      const reading = /Read (blue|red)/.test(last.content);
      return reply([{ id: "call" + requests.length, name: reading ? "read_file" : "write_file",
        arguments: JSON.stringify(reading ? { path: file } : { path: file, content: name }) }]);
    },
  };
  panel._client = { async reply(/** @type {any} */ req) {
    next.beforeSend();
    req.beforeSend();
    requests.push(req);
    return { ...next.child(req), usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, prompt_tokens_details: { cached_tokens: 3 } } };
  } };
  panel.client = () => panel._client;
  let seq = 0;
  const engine = new Engine({ settings: panel.settings, host, onEvent() {},
    client: { async reply(/** @type {any} */ req) {
      if (req.messages.at(-1).role !== "user") { followups.push(req); return reply([]); }
      parents.push(req);
      return reply(next.jobs.map(args => ({ name: "delegate", id: "step" + (++seq), arguments: JSON.stringify(args) })));
    } },
  });
  /** @param {any[]} jobs @param {any} [options] */
  const ask = async (jobs, options) => {
    next.jobs = jobs;
    const start = chat.messages.length;
    await engine.ask(chat, "Iteration " + (parents.length + 1), options);
    return chat.messages.slice(start).filter((/** @type {any} */ m) => m.role === "tool");
  };
  const edits = ["blue", "red"].map(name => ({ role: name, mode: "edit", task: "Write " + name,
    paths: [name + ".txt", name + "-extra.txt"] }));
  const reads = ["blue", "red"].map(name => ({ role: name, task: "Read " + name }));
  function seed() {
    for (const name of ["blue", "red"]) fs.writeFileSync(path.join(a, name + ".txt"), "Secret " + name);
  }
  t.after(() => panel.subagents.threads.clear());
  return { ...f, next, settings, parents, followups, engine, edits, reads, seed, ask };
}

module.exports = { uri, api, SolderPanel, Engine, tokenReport, removeTurn, ChatStore, SubagentPool, GatewayClient, GatewayError, fixture, write, job, reply, iterative };
