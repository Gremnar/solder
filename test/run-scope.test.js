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
  window: { showInformationMessage: (/** @type {string} */ _text) => {} },
  workspace: {
    textDocuments: [], workspaceFolders: /** @type {any[]} */ ([]),
    getConfiguration: () => ({ get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? false : d }),
    fs: {
      stat: async (/** @type {any} */ u) => ({ type: fs.statSync(u.fsPath).isDirectory() ? 2 : 1 }),
      createDirectory: async (/** @type {any} */ u) => fs.mkdirSync(u.fsPath, { recursive: true }),
      copy: async (/** @type {any} */ from, /** @type {any} */ to) => fs.cpSync(from.fsPath, to.fsPath, { recursive: true }),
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
const { GatewayClient, GatewayError } = require("../src/gateway.js");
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

test("Preflight preserves a protected path's approval reason and starts neither editor", async t => {
  const { a, panel, host, chat, requests } = fixture(t);
  const engine = new Engine({ settings: panel.settings, host, onEvent() {},
    client: { async reply(/** @type {any} */ req) {
      if (req.messages.at(-1).role === "tool") return reply([]);
      return reply([job, { ...job, paths: ["AGENTS.md"] }].map((args, i) => ({
        name: "delegate", id: "d" + i, arguments: JSON.stringify(args),
      })));
    } },
  });
  await engine.ask(chat, "Check these paths");
  const results = chat.messages.filter((/** @type {any} */ m) => m.role === "tool");
  assert.equal(results.length, 2);
  assert.match(results[1].content, /requires direct approval/);
  assert.equal(requests.length, 0);
  assert.deepEqual(fs.readdirSync(a), []);
});

for (const source of ["setFolder", "second window"]) for (const kind of ["delegate", "direct"]) {
  test(source + " while waiting for a reply keeps " + kind + " writes in the original folder", async t => {
    const { a, b, root, panel, storage, host, chat, run, requests } = fixture(t);
    // Exercise a real parallel assignment. A single automatic editor is refused.
    const sibling = { ...job, task: "Save the example", paths: ["example.txt"] };
    const original = panel.client();
    panel.client = () => ({ reply: async (/** @type {any} */ req) => {
      const last = req.messages.at(-1);
      if (last.role !== "user" || !last.content.includes(sibling.task)) return original.reply(req);
      requests.push(req);
      return reply([{ ...write, arguments: JSON.stringify({ path: "example.txt", content: "example" }) }]);
    } });
    const engine = new Engine({ settings: panel.settings, host, onEvent() {},
      client: { async reply(/** @type {any} */ req) {
        if (req.messages.at(-1).role === "tool") return reply([]);
        if (source === "setFolder") await panel.setFolder(b);
        else {
          const db = new ChatStore(storage), changed = db.read(chat.id);
          changed.folder = "b";
          await db.save(changed);
        }
        return reply(kind === "direct" ? [write] : [job, sibling].map((args, i) =>
          ({ name: kind, id: "d" + i, arguments: JSON.stringify(args) })));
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
    assert.equal(requests.length, kind === "delegate" ? 4 : 0);
    if (kind === "delegate") {
      assert.equal(fs.readFileSync(path.join(a, "example.txt"), "utf8"), "example");
      assert.equal(fs.existsSync(path.join(root, "example.txt")), false);
      assert.equal(saved.messages.filter((/** @type {any} */ m) => m.role === "tool" && m.meta.changes?.length === 1 && !m.meta.failed).length, 2);
    }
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

test("a real coordinated batch uses exact file grants at both dispatch sites, including after setFolder", async t => {
  const { a, b, panel, host, chat } = fixture(t);
  const source = path.join(a, "source");
  fs.mkdirSync(source);
  for (let i = 0; i < 13; i++) fs.writeFileSync(path.join(source, i + ".txt"), "copy");
  const paths = ["one.txt", "two.txt", "three.txt", "four.txt"];
  assert.equal(host.editScope(["source"]), null);
  const call = (/** @type {string} */ name, /** @type {any} */ args) => ({ name, arguments: JSON.stringify(args), id: args.path || args.role || "copy" });
  let workers = 0, reviews = 0;
  panel.client = () => ({ reply: async (/** @type {any} */ req) => {
    if (req.messages.at(-1).role === "tool") return reply([]);
    workers++;
    return reply([call("write_file", { path: /assignment 1/.test(req.messages.at(-1).content) ? "one.txt/extra" : "three.txt/extra", content: "extra" }),
      call("move_item", { from: "source", to: "two.txt", copy: true })]);
  } });
  const engine = new Engine({ host, settings: panel.settings, onEvent() {}, client: { async reply(/** @type {any} */ req) {
    if (!req.tools) { reviews++; return reply([]); }
    if (req.messages.at(-1).role === "tool") return reply([]);
    await panel.setFolder(b);
    return { ...reply([0, 2].map(i => call("delegate", { ...job, role: String(i), paths: paths.slice(i, i + 2) }))),
      content: "Contract: Keep one record per file. Check: Count the records." };
  } } });
  await engine.ask(chat, "Update all records", { coordinate: "review" });
  assert.equal(workers, 2);
  assert.equal(reviews, 0);
  assert.deepEqual(fs.readdirSync(a), ["source"]);
  assert.deepEqual(fs.readdirSync(b), []);
  assert.match(chat.messages.findLast((/** @type {any} */ m) => m.role === "tool").content, /Incomplete evidence/);
});

test("exact grants deny directory copies before calling the provider and ordinary folders still allow descendants", async t => {
  const { a, panel, host, ctx } = fixture(t);
  fs.mkdirSync(path.join(a, "source"));
  const exactScope = { ...host.editScope(job.paths), model: "model-a" };
  let called = false;
  t.mock.method(api.workspace.fs, "copy", async () => { called = true; });
  let action = { name: "move_item", id: "copy", arguments: JSON.stringify({ from: "source", to: "result.txt", copy: true }) };
  panel.client = () => ({ reply: async (/** @type {any} */ req) => reply(req.messages.at(-1).role === "tool" ? [] : [action]) });
  const result = await host.runTool("delegate", job, { ...ctx, exactScope });
  assert.equal(result.failed, true);
  assert.equal(called, false);
  action = { ...write, arguments: JSON.stringify({ path: "source/extra.txt", content: "ok" }) };
  assert.equal((await host.runTool("delegate", { ...job, paths: ["source"] }, ctx)).failed, false);
  assert.equal(fs.readFileSync(path.join(a, "source", "extra.txt"), "utf8"), "ok");
});

test("hard links reject both nominal owners and cannot appear during a path lock wait", async t => {
  const { a, panel, host, ctx } = fixture(t);
  const file = path.join(a, "result.txt"), other = path.join(a, "other.txt");
  fs.writeFileSync(file, "original");
  const exactScope = { ...host.editScope(job.paths), model: "model-a" };
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  const held = panel.pathLock.withPaths([file], () => release.promise);
  const acquire = panel.pathLock.withPaths.bind(panel.pathLock);
  panel.pathLock.withPaths = (.../** @type {any[]} */ args) => { entered.resolve(); return acquire(...args); };
  const work = host.runTool("delegate", job, { ...ctx, exactScope });
  await entered.promise;
  try {
    fs.linkSync(file, other);
    assert.equal(host.editScope(job.paths), null);
    assert.equal(host.editScope(["other.txt"]), null);
  } finally { release.resolve(); await held; }
  assert.equal((await work).failed, true);
  assert.equal(fs.readFileSync(other, "utf8"), "original");
});

test("a different resolved path after directory creation stops the exact write at commit", async t => {
  const { a, panel, host, ctx, requests } = fixture(t);
  const exactScope = { ...host.editScope(job.paths), model: "model-a" };
  let changed = false;
  t.mock.method(api.workspace.fs, "createDirectory", async () => {
    changed = true;
    panel.tools.canonical = (/** @type {string} */ p) => p === path.join(a, job.paths[0]) ? path.join(a, "other.txt") : p;
  });
  const result = await host.runTool("delegate", job, { ...ctx, exactScope });
  assert.ok(changed);
  assert.equal(result.failed, true);
  assert.deepEqual(fs.readdirSync(a), []);
  assert.equal(requests.length, 1);
});

for (const fault of ["readOnly", "lane", "scope", "model", "route"]) {
  test("a queued editor spends nothing after a change to " + fault, async t => {
    const { panel, host, ctx, run, requests } = fixture(t);
    const exactScope = { ...host.editScope(job.paths), model: "model-a" };
    const settings = panel.settings();
    panel.settings = () => settings;
    panel._client = panel.client();
    Object.assign(run, { route: panel._client });
    panel.subagents = new SubagentPool({ toolLimit: 1 });
    const release = await panel.subagents.acquire("tool");
    const work = host.runTool("delegate", job, { ...ctx, exactScope });
    if (fault === "readOnly") settings.readOnly = true;
    if (fault === "lane") settings.assistModels = ["model-a"];
    if (fault === "model") settings.modelAllowed = () => false;
    if (fault === "route") panel._client = null;
    if (fault === "scope") panel.tools.canonical = () => "different";
    release();
    assert.equal((await work).failed, true);
    assert.equal(requests.length, 0);
    assert.equal(panel.subagents.tool.active, 0);
  });
}

test("policy changed after a worker's save stops the follow-up request and retains Undo", async t => {
  const { panel, host, ctx, requests, a } = fixture(t);
  const settings = panel.settings();
  panel.settings = () => settings;
  const result = await host.runTool("delegate", job, { ...ctx, onChange: async () => { settings.readOnly = true; } });
  assert.equal(requests.length, 1);
  assert.equal(result.failed, true);
  assert.equal(result.changes[0].path, path.join(a, "result.txt"));
});

for (const stream of [true, false]) for (const phase of ["cooldown", "backoff"]) {
  test("policy and client identity checked after " + phase + " before " + (stream ? "stream" : "whole") + " send", async t => {
    for (const fault of ["model", "route", "lane"]) {
      const { panel, run } = fixture(t);
      const client = /** @type {any} */ (new GatewayClient({ endpoint: "https://example.invalid", apiKey: "", maxRetries: 1 }));
      panel._client = client;
      panel.client = () => panel._client;
      const settings = panel.settings();
      panel.settings = () => settings;
      const revoke = () => {
        if (fault === "model") settings.modelAllowed = () => false;
        if (fault === "route") panel._client = {};
        if (fault === "lane") settings.assistModels = ["model-a"];
      };
      let calls = 0;
      client._streamOnce = client._wholeOnce = async (/** @type {Buffer} */ body) => {
        calls++;
        assert.doesNotMatch(body.toString(), /beforeSend/);
        throw Object.assign(new GatewayError("busy", { transient: true, status: 503 }), { retryAfterMs: 0 });
      };
      if (phase === "cooldown") client._waitCooldown = async () => revoke();
      await assert.rejects(panel.replyFor(run, { stream, messages: [{ role: "user", content: "review" }], model: "model-a", onRetry: revoke }), e => !(e instanceof GatewayError));
      assert.equal(calls, phase === "cooldown" ? 0 : 1);
    }
  });
}

test("reviewer keeps workspace instructions and rules without unrelated skills, scratch or docs metadata", async t => {
  const { panel, host, chat } = fixture(t);
  const unrelated = "unrelated " + "x".repeat(60000);
  panel.promptContext = () => ({ workspace: "workspace", instructions: [{ path: "AGENTS.md", text: "required instruction" }],
    rules: "required rule", docs: [{ path: "unrelated", about: unrelated }], skills: [{ name: "unused", path: unrelated, when: unrelated }],
    skillsFolder: unrelated, scratchFolder: unrelated });
  const system = await host.reviewSystem(chat);
  assert.match(system, /required instruction/);
  assert.match(system, /required rule/);
  assert.doesNotMatch(system, /unrelated/);
  assert.ok(system.length < 60000);
});

test("superseded panel clients stop before any transport, including a retry of an embedding request", async t => {
  const { panel } = fixture(t);
  const endpoint = "https://example.invalid/v1/chat/completions";
  t.mock.method(api.workspace, "getConfiguration", () => ({
    get: (/** @type {string} */ k, /** @type {any} */ fallback) => k === "endpoint" ? endpoint : fallback,
  }));
  delete panel.client;
  panel.savedKey = { get: async () => "" };
  await panel.loadKey();
  const client = panel.client();
  await panel.loadKey();
  assert.equal(panel.client(), client);
  let calls = 0;
  client._request = client._streamOnce = async () => {
    calls++;
    panel._client = null;
    throw Object.assign(new GatewayError("busy", { transient: true, status: 503 }), { retryAfterMs: 0 });
  };
  await assert.rejects(client.embed({ model: "model-a", input: ["sample"] }));
  assert.equal(calls, 1);
  await assert.rejects(client.models());
  for (const stream of [true, false]) {
    await assert.rejects(client.reply({ stream, model: "model-a", messages: [{ role: "user", content: "sample" }] }));
  }
  assert.equal(calls, 1);
});

test("the panel budgets only deliberate context and hands the full Undo history to the parent", async t => {
  const { panel, chat } = fixture(t);
  panel.runs.clear();
  panel.drafts = new Map();
  panel.useChat = () => {};
  panel.syncChat = () => {};
  panel.folderMissing = () => false;
  panel.scratchNoteFor = () => "parent-scratch";
  panel.errors = new Map();
  panel.knowledge = { pending: new Map() };
  panel.preview = {};
  const ask = t.mock.fn();
  panel.beginRun = () => ({ engine: { ask } });
  panel.executeRun = async (/** @type {any} */ _run, /** @type {Function} */ start) => start();
  const notices = Array.from({ length: 65 }, (_, i) => "Undo " + i + " " + "x".repeat(100));
  for (const picked of [null, { block: "selected text", chip: "selected" }]) {
    chat.notes = [...notices];
    panel.attachments = [];
    await panel.send({ text: "align examples", picked }, "review");
    const [, text, extra] = ask.mock.calls.at(-1).arguments;
    assert.equal(text, "align examples");
    assert.equal(extra.coordinationContext, picked?.block ?? "");
    assert.ok(extra.context.startsWith(notices.join("\n\n")));
    assert.match(extra.context, /parent-scratch/);
    assert.deepEqual(chat.notes, []);
  }
  assert.equal(ask.mock.callCount(), 2);
});

test("oversized selection and attachment restore the exact command, notes and attachments with no run", async t => {
  const { panel, chat, requests } = fixture(t);
  panel.runs.clear();
  panel.drafts = new Map();
  panel.knowledge = { pending: new Map() };
  panel.preview = {};
  panel.useChat = () => {};
  panel.syncChat = () => {};
  panel.folderMissing = () => false;
  panel.scratchNoteFor = () => "";
  const posted = [];
  panel.view = { webview: { postMessage: (/** @type {any} */ m) => posted.push(m) } };
  const info = t.mock.method(api.window, "showInformationMessage");
  const typed = "/coordinate --review align examples";
  chat.notes = ["note"];
  for (const selection of [true, false]) {
    const attachments = selection ? [] : [{ kind: "paste", lines: 1, text: "x".repeat(9800) }];
    panel.attachments = attachments;
    await panel.send({ text: "align examples", typed, picked: selection ? { chip: "selected", block: "x".repeat(9800) } : null }, "review");
    assert.deepEqual(posted.at(-1), { type: "restore", text: typed });
    assert.match(info.mock.calls.at(-1).arguments[0], /shorten the selection or remove attachments/i);
    assert.deepEqual(chat.notes, ["note"]);
    assert.deepEqual(panel.attachments, attachments);
    assert.equal(panel.runs.size + requests.length + chat.messages.length, 0);
  }
});
