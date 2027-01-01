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

test("project labels and pages load off the panel, ignore late results and show changed switches", async t => {
  const { a, b, panel } = fixture(t);
  const { createProject, projectKey, renameProject } = require("../src/projects.js");
  for (const folder of [a, b]) createProject(folder);
  renameProject(a, "First");
  renameProject(b, "Second");
  fs.writeFileSync(path.join(b, ".solder", "skills", "build.md"), "When to use: Build\n\nCheck output");
  let shown;
  Object.assign(panel, {
    projectNames: new Map(), projects: { has: () => true, paths: () => [a, b] },
    projectsView: { page: a }, foundProjects: () => [], post() { shown = panel.projectsState()?.page; },
  });
  t.after(() => panel._projectReader?.dispose());
  assert.equal(panel.projectName(b), "b");
  const label = panel.projectNames.get(projectKey(b)).pending;
  assert.equal(panel.projectsState().page, null);
  const first = panel._projectPageCache.pending;
  panel.projectsView = { page: b };
  assert.equal(panel.projectsState().page, null);
  const second = panel._projectPageCache.pending;
  await Promise.all([first, second, label]);
  assert.equal(shown.name, "Second");
  assert.equal(shown.skills[0].on, true);
  panel.post();
  panel.switchProjectSkill(b, "build", false);
  assert.equal(shown.name, "Second");
  await panel._projectPageCache.pending;
  assert.equal(shown.skills[0].on, false);
});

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
  const subWrite = { name: "write_file", id: "w", arguments: JSON.stringify({ path: "sub/result.txt", content: "ok" }) };
  const subJob = { ...job, paths: ["sub/result.txt"] };
  panel.client = () => ({ reply: async (/** @type {any} */ req) => { requests.push(req); return reply(req.messages.at(-1).role === "tool" ? [] : [subWrite]); } });
  const exactScope = { ...host.editScope(subJob.paths), model: "model-a" };
  let changed = false;
  t.mock.method(api.workspace.fs, "createDirectory", async () => {
    changed = true;
    panel.tools.canonical = (/** @type {string} */ p) => p === path.join(a, subJob.paths[0]) ? path.join(a, "other.txt") : p;
  });
  const result = await host.runTool("delegate", subJob, { ...ctx, exactScope });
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

for (const cache of ["on", "off"]) {
  test("An editor can continue alone with only its own history and new charges, cache " + cache, async t => {
    const { a, requests, parents, chat, edits, ask, storage } = iterative(t, cache);
    const first = await ask(edits);
    assert.equal(first.length, 2);
    const resume = first[0].meta.worker;
    assert.match(resume || "", /^w[a-f0-9]+$/, JSON.stringify(first.map((/** @type {any} */ m) => m.content)));
    assert.ok(first[1].meta.worker && first[1].meta.worker !== resume);
    assert.equal(requests.length, 4);
    assert.equal(chat.usage.subagentTokens, 44);
    const second = await ask([{ ...edits[0], resume, task: "Write blue extra", paths: ["blue-extra.txt"] }]);
    assert.equal(second[0].meta.worker, resume, second[0].content);
    assert.match(second[0].meta.summary, /^Resumed/);
    assert.equal(second[0].meta.changes.length, 1);
    assert.equal(second[0].meta.changes[0].shown, "blue-extra.txt");
    assert.equal(fs.readFileSync(path.join(a, "blue-extra.txt"), "utf8"), "blue");
    assert.equal(requests.length, 6);
    assert.equal(chat.usage.subagentTokens, 66);
    assert.equal(chat.usage.tokens, 66);
    assert.ok(parents[1].messages.at(-1).content.includes(resume));
    assert.match(parents[1].messages.at(-1).content, /red\.txt/);
    const prefix = requests.find(r => r.messages.at(-1).role === "tool" && JSON.stringify(r.messages).includes("Write blue"));
    assert.ok(prefix);
    assert.deepEqual(requests[4].messages.slice(0, prefix.messages.length), prefix.messages);
    assert.doesNotMatch(requests[4].messages.at(-1).content, /Workspace instructions or settings were updated/);
    assert.match(requests[4].messages.at(-1).content, /only within \["blue-extra.txt"\]/);
    const previous = JSON.stringify(requests[4].messages);
    assert.match(previous, /Write blue"/);
    assert.doesNotMatch(previous, /Write red|red\.txt|Iteration 1/);
    const saved = new ChatStore(storage).read(chat.id);
    assert.equal(saved.usage.subagentTokens, 66);
    assert.equal(saved.usage.workerRuns, 3);
    assert.equal(saved.usage.workerResumes, 1);
    assert.equal(saved.usage.workerRequests, 6);
    assert.equal(saved.usage.workerPrompt, 54);
    assert.equal(saved.usage.workerCached, 18);
    assert.equal(saved.usage.cached || 0, 0);
    assert.match(tokenReport(saved, "System", []).join("\n"), /worker runs: 3 \(1 resumed\) · 6 requests · 54 input tokens \(18 cached, 33%\)/);
    assert.doesNotMatch(JSON.stringify(saved), /Current workers for this chat|Follow-up\. Earlier/);
  });
}

test("A scout's private reads are available only to that same scout on its next assignment", async t => {
  const { requests, parents, reads, seed, ask, next, chat } = iterative(t);
  seed();
  const [one, two] = await ask(reads);
  assert.ok(one.meta.worker && two.meta.worker, one.content);
  next.child = () => reply([]);
  const [result] = await ask([{ ...reads[0], resume: one.meta.worker, task: "Reconsider blue" }]);
  assert.equal(result.meta.worker, one.meta.worker, result.content);
  assert.equal(requests.length, 5);
  assert.match(JSON.stringify(requests.at(-1).messages), /Secret blue/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Secret red/);
  assert.doesNotMatch(JSON.stringify(parents) + JSON.stringify(chat), /Secret (red|blue)/);
});

for (const kind of ["file", "dirty", "rules", "recipient", "model", "undo", "lost receipt", "age", "compaction", "restart"]) {
  test("An old worker cannot start after a change to " + kind, async t => {
    const { panel, chat, requests, parents, run, edits, ask, a } = iterative(t);
    const [one] = await ask(edits);
    const resume = one.meta.worker;
    assert.ok(resume);
    const file = path.join(a, "blue.txt");
    const pool = panel.subagents.threads;
    switch (kind) {
      case "file": fs.writeFileSync(file, "BLUE"); break;
      case "dirty":
        /** @type {any[]} */ (api.workspace.textDocuments).push({ uri: uri(file), fileName: file, isDirty: true });
        t.after(() => { api.workspace.textDocuments.length = 0; });
        break;
      case "rules": panel.promptContext = () => ({ rules: "Use new instructions" }); break;
      case "model": chat.model = "model-b"; break;
      case "recipient": panel._client = { ...panel._client }; run.route = panel._client; break;
      case "undo": one.meta.changes[0].undone = true; break;
      case "lost receipt": delete one.meta.worker; break;
      case "age": pool.entries.get(resume).expires = Date.now() - 100; break;
      case "compaction": chat.compaction = { through: chat.messages.length, summary: "Done" }; break;
      case "restart": panel.subagents = new SubagentPool(); t.after(() => pool.clear()); break;
    }
    const [result] = await ask([{ ...edits[0], task: "Write blue extra", resume }]);
    assert.ok(result?.meta.failed, JSON.stringify(result));
    assert.equal(requests.length, 4);
    assert.ok(!parents[1].messages.at(-1).content.includes(resume));
    assert.ok(!fs.existsSync(path.join(a, "blue-extra.txt")));
  });
}

for (const kind of ["direct", "read-only", "expanded scope", "swapped scope", "change role", "revoked", "cooldown"]) {
  test("Reusing an editor rechecks " + kind, async t => {
    const { a, panel, parents, edits, requests, ask, settings, next } = iterative(t);
    const [one] = await ask(edits);
    const resume = one.meta.worker;
    const job = { ...edits[0], task: "Write blue extra", resume };
    switch (kind) {
      case "expanded scope": job.paths = [...job.paths, "new.txt"]; break;
      case "swapped scope": job.paths = edits[1].paths; break;
      case "change role": job.mode = "read"; delete job.paths; break;
      case "read-only": settings.readOnly = true; break;
      case "revoked": next.beforeSend = () => panel.subagents.threads.clear(); break;
      case "cooldown": next.beforeSend = () => fs.writeFileSync(path.join(a, "blue.txt"), "blue2"); break;
    }
    const [result] = await ask([job], { direct: kind === "direct" });
    assert.ok(result?.meta.failed, JSON.stringify(result));
    assert.equal(requests.length, 4);
    if (kind === "direct" || kind === "read-only") assert.ok(!parents[1].messages.at(-1).content.includes(resume));
    assert.ok(!fs.existsSync(path.join(a, "blue-extra.txt")));
  });
}

test("A duplicated continuation runs once, even with two names", async t => {
  const { edits, ask, requests } = iterative(t);
  const [one] = await ask(edits);
  const job = { ...edits[0], task: "Write blue extra", resume: one.meta.worker };
  const results = await ask([job, { ...job, role: "other", task: "Again" }]);
  assert.equal(results.length, 2);
  assert.equal(results[0].meta.worker, one.meta.worker);
  assert.equal(results[1].meta.worker, undefined);
  assert.equal(requests.length, 6);
});

test("A returning editor and a fresh one can work immediately on unrelated files", async t => {
  const { edits, ask, requests, next } = iterative(t);
  const [one] = await ask(edits);
  const normal = next.child;
  next.child = req => req.messages.at(-1).role === "user" && req.messages.at(-1).content.includes("Write green")
    ? reply([{ ...write, arguments: JSON.stringify({ path: "green.txt", content: "green" }) }]) : normal(req);
  const result = await ask([{ ...edits[0], task: "Write blue extra", resume: one.meta.worker },
    { ...edits[1], task: "Write green", paths: ["green.txt"] }]);
  assert.equal(result[0].meta.worker, one.meta.worker);
  assert.ok(result[1].meta.worker && result[1].meta.worker !== one.meta.worker, result[1].content);
  assert.equal(requests.length, 8);
  const green = requests.find(req => req.messages.at(-1).content.includes("Write green"));
  assert.doesNotMatch(JSON.stringify(green.messages), /blue|red\.txt/);
});

test("A different chat cannot claim another's worker even with copied tool results", async t => {
  const { edits, ask, host, chat, requests } = iterative(t);
  const [one] = await ask(edits);
  const fork = { ...structuredClone(chat), id: Engine.newChat().id };
  assert.match(host.workerRoster(fork, false), /No previous worker/);
  assert.equal(host.canResumeWorker(fork, { ...edits[0], resume: one.meta.worker }), false);
  assert.equal(host.canResumeWorker(chat, { ...edits[0], resume: one.meta.worker }), true);
  assert.equal(requests.length, 4);
});

for (const kind of ["unchanged write", "move"]) {
  test("A returning editor can finish its own " + kind, async t => {
    const { next, a, ask, edits, requests, panel } = iterative(t);
    panel.tools.textLines = async () => [];
    const [first] = await ask(edits);
    const job = { ...edits[0], resume: first.meta.worker, task: "Write blue again" };
    if (kind === "move") next.child = req => reply(req.messages.at(-1).role === "user"
      ? [{ name: "move_item", id: "move", arguments: JSON.stringify({ from: "blue.txt", to: "blue-extra.txt" }) }] : []);
    const [again] = await ask([job]);
    assert.equal(again.meta.failed, false, again.content);
    assert.equal(requests.length, 6);
    if (kind === "move") {
      assert.equal(again.meta.worker, undefined);
      assert.equal(fs.readFileSync(path.join(a, "blue-extra.txt"), "utf8"), "blue");
    } else assert.equal(again.meta.worker, first.meta.worker);
  });
}

for (const reverse of [false, true]) {
  test("A sibling writing a prior dependency keeps both edits direct, reverse " + reverse, async t => {
    const { edits, ask, requests } = iterative(t);
    const [first] = await ask(edits);
    const jobs = [{ ...edits[0], task: "Write blue extra", resume: first.meta.worker, paths: ["blue-extra.txt"] },
      { ...edits[1], task: "Rework the original", paths: ["blue.txt"] }];
    const results = await ask(reverse ? jobs.reverse() : jobs);
    assert.equal(results.length, 2);
    assert.ok(results.every((/** @type {any} */ r) => r.meta.failed));
    assert.equal(requests.length, 4);
  });
}

test("The parent cache survives a store refresh, with no old lists across /direct or a recipient change", async t => {
  const { ask, edits, parents, chat, panel, run, storage } = iterative(t);
  const [first] = await ask(edits);
  await ask([{ ...edits[0], task: "Write blue extra", resume: first.meta.worker }]);
  const prefix = parents[1].messages;
  assert.match(JSON.stringify(prefix), /Current workers for this chat/);
  Object.assign(chat, new ChatStore(storage).read(chat.id));
  await ask([]);
  assert.deepEqual(parents[2].messages.slice(0, prefix.length), prefix);
  await ask([], { direct: true });
  assert.doesNotMatch(JSON.stringify(parents[3].messages), /Current workers for this chat/);
  panel._client = { ...panel._client };
  run.route = panel._client;
  await ask([]);
  assert.doesNotMatch(JSON.stringify(parents[4].messages), /Current workers for this chat/);
  assert.equal(panel.subagents.threads.entries.size, 0);
});

for (const property of ["visualFrame", "coordinated"]) {
  test("Carry on cannot import private worker context on a " + property + " task", async t => {
    const { ask, edits, chat, host, parents, next, engine, requests } = iterative(t);
    const [first] = await ask(edits);
    const job = { ...edits[0], task: "Write blue extra", resume: first.meta.worker };
    chat.messages.push({ role: "user", content: "Use only this turn", meta: { [property]: true } });
    assert.ok(!host.canResumeWorker(chat, job));
    next.jobs = [job];
    await engine.resume(chat);
    assert.equal(requests.length, 4);
    assert.doesNotMatch(JSON.stringify(parents.at(-1)?.messages || []), /Current workers for this chat/);
  });
}

test("A receipt released during this request's compaction is absent from the worker list", async t => {
  const { ask, edits, parents, chat, engine, requests } = iterative(t);
  const [first] = await ask(edits);
  const through = chat.messages.length;
  engine._compactIfDue = async () => {
    chat.compaction = { through, summary: "Earlier steps" };
    return "done";
  };
  await ask([{ ...edits[0], task: "Write blue extra", resume: first.meta.worker }]);
  assert.equal(requests.length, 4);
  assert.ok(!JSON.stringify(parents.at(-1).messages).includes(first.meta.worker));
});

test("A long cached chat keeps one stable worker list when no jobs change", async t => {
  const { ask, edits, parents, chat, storage } = iterative(t);
  await ask(edits);
  let previous = [];
  for (let pass = 0; pass < 12; pass++) {
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    await ask([]);
    const current = parents.at(-1).messages;
    assert.deepEqual(current.slice(0, previous.length), previous);
    assert.equal(JSON.stringify(current).split("Current workers for this chat").length, 2);
    previous = current;
  }
});

test("An identical follow-up reaches both private histories without mixing their contents", async t => {
  const { ask, reads, requests, next, seed } = iterative(t);
  seed();
  const first = await ask(reads);
  next.child = () => reply([]);
  const results = await ask(reads.map((row, i) => ({ ...row, resume: first[i].meta.worker, task: "Cite the line." })));
  assert.equal(requests.length, 6);
  assert.deepEqual(results.map((/** @type {any} */ r) => r.meta.worker), first.map((/** @type {any} */ r) => r.meta.worker));
  for (const r of requests.slice(-2)) {
    const text = JSON.stringify(r.messages);
    assert.notEqual(text.includes("Secret red"), text.includes("Secret blue"));
  }
});

test("A repeat in the same parent task shares one worker prompt cap and a new task gets a new cap", async t => {
  const { ask, panel, host, edits, chat, requests, ctx } = iterative(t);
  const first = await ask(edits);
  for (const m of first) panel.subagents.threads.entries.get(m.meta.worker).chat.workerBudget.used = 249999;
  const next = edits.map((job, i) => ({ ...job, resume: first[i].meta.worker, task: job.task + " extra" }));
  const limited = await host.runTool("delegate", next[0], { ...ctx, callId: "second-round" });
  assert.equal(limited.failed, true);
  assert.match(limited.output, /worker prompt budget/);
  assert.equal(requests.length, 4);
  assert.equal(chat.usage.subagentTokens, 44);
  const [another] = await ask([next[1]]);
  assert.equal(another.meta.failed, false);
  assert.equal(requests.length, 6);
  assert.equal(chat.usage.subagentTokens, 66);
  assert.equal(panel.subagents.threads.entries.get(first[1].meta.worker).chat.workerBudget.used, 18);
  assert.doesNotMatch(JSON.stringify(chat), /workerBudget/);
});

test("a worker binding sees immediate instruction, skill and permission changes in its own project", t => {
  const { panel, root, run, chat } = fixture(t);
  panel.projects = new Set([root]);
  panel._client = {};
  panel.tools.docsFolders = () => [];
  panel.tools._gitCache = { key: "", at: 0 };
  delete panel.promptContext;
  chat.project = root;
  run.tools = panel.toolsFor(chat);
  const metadata = path.join(root, ".solder", "project.json");
  const skill = path.join(root, ".solder", "skills", "demo.md");
  const rules = path.join(root, "AGENTS.md");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(metadata, "{}");
  fs.writeFileSync(skill, "When to use: Testing.\n\nRun checks.\n");
  fs.writeFileSync(rules, "First.");
  const { bind } = panel.workerContext(run, chat, run.tools);
  const first = bind();
  assert.ok(first);
  assert.equal(bind(), first);
  fs.writeFileSync(rules, "Other.");
  const second = bind();
  assert.notEqual(second, first);
  fs.writeFileSync(metadata, '{"skills":{"demo":false}}');
  assert.notEqual(bind(), second);
  fs.writeFileSync(metadata, "{}");
  assert.equal(bind(), second);
  panel.settings = () => ({ modelAllowed: () => false });
  assert.equal(bind(), "");
});

test("Windows accepts the worker's applied edit through another case spelling of the same file", { skip: process.platform !== "win32" }, t => {
  const { run, a } = fixture(t);
  const file = path.join(a, "Mixed.txt");
  fs.writeFileSync(file, "before");
  const version = run.tools.workerVersion("Mixed.txt");
  assert.ok(version);
  /** @type {any[]} */ (api.workspace.textDocuments).push({ uri: uri(file), fileName: file, isDirty: true });
  t.after(() => { api.workspace.textDocuments.length = 0; });
  assert.equal(run.tools.workerVersion("Mixed.txt"), null);
  assert.equal(run.tools.workerVersion("Mixed.txt", undefined, path.join(a, "mixed.txt")).stamp, version.stamp);
  assert.equal(run.tools.workerVersion("Mixed.txt", undefined, path.join(a, "other.txt")), null);
});

test("Losing the window pool gives a cached chat one stable notice across store reloads", async t => {
  const { ask, reads, seed, panel, chat, storage, parents } = iterative(t);
  seed();
  await ask(reads);
  await ask([]);
  assert.match(JSON.stringify(parents.at(-1).messages), /Current workers for this chat/);
  panel.subagents.threads.clear();
  let prior = [];
  for (let pass = 0; pass < 8; pass++) {
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    await ask([]);
    const current = parents.at(-1).messages;
    assert.deepEqual(current.slice(0, prior.length), prior);
    assert.equal(JSON.stringify(current).split("No previous worker").length, 2);
    assert.doesNotMatch(JSON.stringify(current), /Current workers for this chat/);
    assert.doesNotMatch(JSON.stringify(chat), /No previous worker/);
    prior = current;
  }
});

test("Carry on preserves the worker list on the initiating message", async t => {
  const { ask, reads, seed, chat, storage, parents, engine } = iterative(t);
  seed();
  await ask(reads);
  await ask([]);
  const prior = parents.at(-1).messages;
  assert.match(prior.at(-1).content, /Current workers for this chat/);
  Object.assign(chat, new ChatStore(storage).read(chat.id));
  await engine.resume(chat);
  const current = parents.at(-1).messages;
  assert.ok(current.length > prior.length);
  assert.deepEqual(current.slice(0, prior.length), prior);
  assert.equal(JSON.stringify(current).split("Current workers for this chat").length, 2);
});

for (const cache of ["on", "off"]) {
  test("A successful new pair removes evicted IDs from the very next parent request, cache " + cache, async t => {
    const { ask, reads, seed, panel, followups } = iterative(t, cache);
    seed();
    for (let step = 0; step < 3; step++) await ask(reads);
    const prior = [...panel.subagents.threads.entries.keys()];
    assert.equal(prior.length, 6);
    const next = await ask(reads);
    assert.ok(next.every((/** @type {any} */ m) => m.meta.worker));
    const users = followups.at(-1).messages.filter((/** @type {any} */ m) => m.role === "user");
    const listed = JSON.stringify(users);
    for (const id of prior) assert.equal(listed.includes(id), panel.subagents.threads.entries.has(id));
    for (const m of next) assert.ok(listed.includes(m.meta.worker));
  });

  test("Deleting an older turn never transfers a cap to a new task at the same index, cache " + cache, async t => {
    const { ask, reads, seed, chat, panel, storage, requests } = iterative(t, cache);
    seed();
    await ask(reads);
    const second = await ask(reads);
    const id = second[0].meta.worker;
    panel.subagents.threads.entries.get(id).chat.workerBudget.used = 249999;
    assert.ok(removeTurn(chat, 0));
    await panel.store.save(chat);
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    const [third] = await ask([{ ...reads[0], resume: id }]);
    assert.equal(third.meta.worker, id, third.content);
    assert.equal(requests.length, 10);
    assert.equal(panel.subagents.threads.entries.get(id).chat.workerBudget.used, 18);
  });
}

test("Paid worker compaction and the ordinary continuation count once in parent diagnostics", async t => {
  const { ask, reads, seed, chat, panel, requests, next } = iterative(t);
  seed();
  const [first] = await ask(reads);
  const id = first.meta.worker;
  const child = panel.subagents.threads.entries.get(id).chat;
  child.messages[0].content += "x".repeat(20000);
  child.cachePrefix.compactAt = 2000;
  next.child = () => reply([]);
  const [second] = await ask([{ ...reads[0], resume: id }]);
  assert.equal(second.meta.worker, id, second.content);
  assert.ok(child.compaction?.through);
  assert.equal(requests.length, 6);
  assert.equal(chat.usage.workerRuns, 3);
  assert.equal(chat.usage.workerResumes, 1);
  assert.equal(chat.usage.workerRequests, 6);
  assert.equal(chat.usage.workerPrompt, 54);
  assert.equal(chat.usage.workerCached, 18);
  assert.equal(chat.usage.subagentTokens, 66);
  assert.equal(chat.usage.tokens, 66);
});

test("Even a summary that consumes the rest of a returning worker's guard is attributed once", async t => {
  const { ask, reads, seed, chat, panel, requests } = iterative(t);
  seed();
  const [first] = await ask(reads);
  const id = first.meta.worker;
  const child = panel.subagents.threads.entries.get(id).chat;
  child.messages[0].content += "x".repeat(20000);
  child.cachePrefix.compactAt = 2000;
  panel._client.reply = async (/** @type {any} */ req) => {
    req.beforeSend();
    requests.push(req);
    // Actual use can exceed the preflight estimate. No ordinary reply fits.
    return { ...reply([]), usage: { prompt_tokens: 250000, completion_tokens: 2, cached_tokens: 190000 } };
  };
  const [second] = await ask([{ ...reads[0], resume: id }]);
  assert.match(second.content, /worker prompt budget/);
  assert.ok(child.compaction?.through);
  assert.equal(requests.length, 5);
  assert.equal(chat.usage.workerRuns, 3);
  assert.equal(chat.usage.workerResumes, 1);
  assert.equal(chat.usage.workerRequests, 5);
  assert.equal(chat.usage.workerPrompt, 250036);
  assert.equal(chat.usage.workerCached, 190012);
  assert.equal(chat.usage.subagentTokens, 250046);
  assert.equal(chat.usage.tokens, 250046);
});

test("A worker leaves room for a useful reply when choosing how to summarize", async t => {
  const { ask, reads, seed, panel, requests, next, host, ctx } = iterative(t);
  seed();
  const first = await ask(reads);
  next.child = () => reply([]);
  const { estimate, estimateMessages } = require("../src/engine.js");
  let allowance = 250000;
  for (const [i, receipt] of first.entries()) {
    const resume = receipt.meta.worker;
    const child = panel.subagents.threads.entries.get(resume).chat;
    child.messages[0].content += "x".repeat(60000);
    child.cachePrefix.compactAt = 2000;
    child.tokenRatio = 1;
    child.workerBudget.used = 250000 - allowance;
    const at = requests.length;
    const result = await host.runTool("delegate", { ...reads[i], resume }, { ...ctx, callId: "summarize" + i });
    assert.equal(result.worker, resume, result.output);
    assert.equal(requests.length - at, 2);
    const summary = requests[at];
    if (!i) {
      assert.ok(summary.tools?.length);
      // Give the second worker just over the price of an equivalent warm
      // summary. It needs the shorter transcript to leave room for the reply.
      allowance = estimateMessages(summary.messages) + estimate(JSON.stringify(summary.tools)) + 200;
    } else {
      assert.ok(!summary.tools?.length);
      assert.ok(estimateMessages(summary.messages) < allowance / 2);
    }
  }
});

for (const cache of ["on", "off"]) {
  test("A later receipt cannot restore worker history from a deleted turn, cache " + cache, async t => {
    const { ask, reads, seed, panel, storage, chat, requests, parents } = iterative(t, cache);
    seed();
    const marker = "HISTORY_FROM_REMOVED_USER";
    const [one] = await ask([{ ...reads[0], task: "Read blue " + marker }, reads[1]]);
    const resume = one.meta.worker;
    assert.ok(resume);
    const [two] = await ask([{ ...reads[0], resume, task: "Read blue second" }]);
    assert.equal(two.meta.worker, resume);
    const n = requests.length;
    assert.ok(removeTurn(chat, 0));
    await panel.store.save(chat);
    Object.assign(chat, new ChatStore(storage).read(chat.id));
    assert.ok(!JSON.stringify(chat).includes(marker));
    const [three] = await ask([{ ...reads[0], resume, task: "Read blue third" }]);
    assert.equal(requests.length, n);
    assert.ok(three.meta.failed);
    assert.ok(!JSON.stringify(parents.at(-1).messages).includes(marker));
    assert.equal(panel.subagents.threads.entries.has(resume), false);
  });

  test("A file changed during a fresh pair retires the earlier worker before the next request, cache " + cache, async t => {
    const { ask, reads, seed, next, a, followups, panel } = iterative(t, cache);
    seed();
    const [one] = await ask(reads);
    const resume = one.meta.worker;
    assert.ok(resume);
    const choose = next.child;
    let changed = false;
    next.child = req => {
      if (!changed) {
        fs.writeFileSync(path.join(a, "blue.txt"), "New data");
        changed = true;
      }
      return choose(req);
    };
    const results = await ask(reads.map(r => ({ ...r, task: r.task + " from scratch" })));
    assert.ok(results.every((/** @type {any} */ m) => m.meta.worker));
    const users = followups.at(-1).messages.filter((/** @type {any} */ m) => m.role === "user");
    const listed = JSON.stringify(users);
    assert.ok(!listed.includes(resume));
    assert.equal(panel.subagents.threads.entries.has(resume), false);
    for (const m of results) assert.ok(listed.includes(m.meta.worker));
  });
}

test("A refused proposal can preserve a warm list without reopening the current task", async t => {
  const { ask, reads, seed, host, chat, requests, parents, followups } = iterative(t);
  seed();
  const [one] = await ask(reads);
  const job = { ...reads[0], resume: one.meta.worker };
  await ask([]);
  assert.equal(host.canResumeWorker(chat, job), true);
  const n = requests.length;
  const [refused] = await ask([reads[0]]);
  assert.ok(refused.meta.failed);
  assert.equal(host.canResumeWorker(chat, job), false);
  const before = parents.at(-1).messages;
  const after = followups.at(-1).messages;
  assert.match(JSON.stringify(before), /Current workers for this chat/);
  assert.deepEqual(after.slice(0, before.length), before);
  await ask([]);
  assert.equal(requests.length, n);
  assert.equal(host.canResumeWorker(chat, job), true);
  assert.deepEqual(parents.at(-1).messages.slice(0, after.length), after);
});

test("A refusal after a successful resume keeps that task's original warm list", async t => {
  const { ask, reads, seed, host, chat, requests, engine, followups } = iterative(t);
  seed();
  const [first] = await ask(reads);
  const job = { ...reads[0], task: "Read blue again", resume: first.meta.worker };
  const prior = engine.client.reply;
  let attempted = false;
  engine.client.reply = async req => {
    const result = await prior(req);
    if (attempted || req.messages.at(-1).role !== "tool") return result;
    attempted = true;
    return reply([{ name: "delegate", id: "lone", arguments: JSON.stringify(reads[1]) }]);
  };
  const n = requests.length;
  const [returned, refused] = await ask([job]);
  assert.equal(returned.meta.worker, job.resume);
  assert.ok(refused.meta.failed);
  assert.equal(host.canResumeWorker(chat, job), false);
  assert.equal(requests.length, n + 2);
  const before = followups.at(-2).messages;
  const after = followups.at(-1).messages;
  assert.match(JSON.stringify(before), /Current workers for this chat/);
  assert.deepEqual(after.slice(0, before.length), before);
  await ask([]);
  assert.equal(host.canResumeWorker(chat, job), true);
});

for (const plan of [false, true]) {
  test("A current worker list replaces the same-turn empty notice after " + (plan ? "a plan" : "pool loss"), async t => {
    const { ask, seed, reads, edits, panel, engine, parents, followups } = iterative(t);
    if (plan) await ask(edits);
    else {
      seed();
      await ask(reads);
      panel.subagents.threads.clear();
      const prior = engine.client.reply;
      engine.client.reply = async req => {
        const result = await prior(req);
        if (req.messages.at(-1).role === "user" && result.calls?.length) {
          result.calls.push(write);
        }
        return result;
      };
    }
    const options = { readOnlyTurn: plan };
    const jobs = plan ? [...reads, { role: "green", mode: "edit", task: "Write green", paths: ["green.txt"] }] : reads;
    const [one, two] = await ask(jobs, options);
    assert.ok(one.meta.worker && two.meta.worker);
    const initial = parents.at(-1).messages.at(-1).content;
    assert.match(initial, /No previous worker/);
    const after = followups.at(-1).messages;
    const current = after.findLast((/** @type {any} */ m) => m.role === "user").content;
    assert.match(current, /Current workers for this chat/);
    assert.doesNotMatch(current, /No previous worker/);
    for (const receipt of [one, two]) assert.ok(current.includes(receipt.meta.worker));
    await ask([], options);
    assert.deepEqual(parents.at(-1).messages.slice(0, after.length), after);
  });
}

const standaloneNode = path.basename(process.execPath) === (process.platform === "win32" ? "node.exe" : "node") && Number(process.versions.node.split(".")[0]) >= 24;
const testHost = { skip: !standaloneNode && "Needs a standalone Node.js 24+ runtime" };

/** @param {any} t */
async function testScope(t) {
  const f = fixture(t);
  const { panel, chat, run, a } = f;
  const { TestPermissions } = require("../src/test-runner.js");
  const old = api.workspace.getConfiguration;
  const settings = { program: process.execPath, enabled: true };
  const workspace = /** @type {any} */ (api.workspace);
  workspace.isTrusted = true;
  workspace.getConfiguration = () => ({
    get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? !settings.enabled : d,
    inspect: (/** @type {string} */ k) => k === "nodeTestRunner" ? { globalValue: settings.program } : {},
  });
  t.after(() => {
    delete workspace.isTrusted;
    workspace.textDocuments = [];
    api.workspace.getConfiguration = old;
  });
  panel._client = run.route = panel.client();
  panel.testPermissions = new TestPermissions();
  panel.testEpoch = 0;
  run.interactive = true;
  run.approvals = [];
  const target = path.join(a, "price.test.cjs");
  const source = 'require("node:test")("quote", () => require("node:assert/strict").equal(1+1, 2));\n';
  fs.writeFileSync(target, source);
  await panel.store.save(chat, { strict: true });
  const args = { files: ["price.test.cjs"] };
  const plan = () => panel.prepareTests(run, chat, args);
  return { ...f, settings, workspace, target, source, args, plan };
}

test("Approved workspace and scratch tests use different exact commands, with chat-local revoke", testHost, async t => {
  const { panel, chat, run, plan, target, a, args, source } = await testScope(t);
  const first = plan();
  assert.ok(first && !first.allowed);
  assert.equal(first.cwd, a);
  assert.ok(first.command.endsWith(" -- ./price.test.cjs"));
  const r = await first.execute(true, new AbortController().signal, () => true);
  assert.equal(r.failed, false, r.output);
  assert.equal(plan()?.allowed, true);
  const scratch = run.tools.scratchDir;
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(scratch, "price.test.cjs"), source);
  const other = panel.prepareTests(run, chat, { ...args, scratch: true });
  assert.ok(other && !other.allowed);
  assert.equal(other.cwd, scratch);
  assert.equal((await other.execute(false, new AbortController().signal, () => true)).failed, false);
  await panel.onMessage({ type: "forgetTests", chatId: "another" });
  assert.equal(plan()?.allowed, true);
  const pending = plan();
  await panel.onMessage({ type: "forgetTests", chatId: chat.id });
  assert.equal(plan()?.allowed, false);
  assert.ok((await pending.execute(false, new AbortController().signal, () => true)).failed);
  fs.appendFileSync(target, "// changed");
  assert.ok((await first.execute(true, new AbortController().signal, () => true)).failed);
  assert.equal(panel.testPermissions.count(chat.id), 0);
});

test("A working folder named by its 8.3 short name runs its tests, locked by both names; one through a junction is refused and told once",
  { skip: testHost.skip || (process.platform !== "win32" && "Windows short names and junctions") }, async t => {
  const { panel, run, chat, args, a, root, source } = await testScope(t);
  /** @type {string[]} */
  const warned = [];
  const window = /** @type {any} */ (api.window);
  window.showWarningMessage = async (/** @type {string} */ text) => { warned.push(text); };
  t.after(() => { delete window.showWarningMessage; });
  /** @type {string[][]} */
  const locked = [];
  const withPaths = panel.pathLock.withPaths.bind(panel.pathLock);
  panel.pathLock.withPaths = (/** @type {string[]} */ paths, /** @type {any} */ fn, /** @type {any} */ signal) => { locked.push(paths); return withPaths(paths, fn, signal); };
  const long = path.join(a, "Long Folder Name");
  fs.mkdirSync(long);
  fs.writeFileSync(path.join(long, "price.test.cjs"), source);
  const { execFileSync } = require("node:child_process");
  const short = execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `for %I in ("${long}") do @echo %~sI`],
    { encoding: "utf8", windowsVerbatimArguments: true }).trim();
  if (short.toLowerCase() !== long.toLowerCase()) {
    // A workspace opened by its short name has its folders spelled that way too.
    const rootOf = run.tools.rootOf.bind(run.tools);
    run.tools.rootOf = (/** @type {string} */ full) => full === short ? root : rootOf(full);
    run.tools.base = () => short;
    const plan = panel.prepareTests(run, chat, args);
    assert.ok(plan);
    assert.equal(plan.cwd, long, "the card shows the real path the tests run in");
    const result = await plan.execute(false, new AbortController().signal, () => true);
    assert.equal(result.failed, false, result.output);
    assert.deepEqual(locked.at(-1)?.map(p => p.toLowerCase()).sort(), [long, short].map(p => p.toLowerCase()).sort());
  } else t.diagnostic("This volume keeps no 8.3 short names: the short-name half is skipped");
  // Through a junction: no card, the tests don't run, and the user is told why, once for the folder.
  const linked = path.join(root, "linked");
  fs.symlinkSync(long, linked, "junction");
  run.tools.base = () => linked;
  assert.equal(panel.prepareTests(run, chat, args), null);
  assert.equal(panel.prepareTests(run, chat, args), null);
  assert.equal(warned.length, 1);
  assert.equal(warned[0], `Tests didn't run. The Node.js test runner runs tests only in a folder opened by its real path, and ${linked} `
    + `leads to ${long} through a link, a junction or another drive. Open ${long} as the workspace folder to run tests there.`);
});

for (const change of ["trust", "workspace", "runtime", "mode", "dirty", "connection", "delete", "contents", "switch", "config", "stop"]) {
  test("Pending Node test approval is rechecked after the lock for " + change, testHost, async t => {
    const { root, a, b, panel, chat, workspace, settings, target, plan } = await testScope(t);
    const original = plan();
    assert.ok(original && !original.allowed);
    const controller = new AbortController();
    let result;
    await panel.pathLock.withPaths([target], async () => {
      result = original.execute(true, controller.signal, () => !controller.signal.aborted);
      switch (change) {
        case "trust": workspace.isTrusted = false; break;
        case "workspace": workspace.workspaceFolders = [{ uri: uri(b) }]; break;
        case "runtime": settings.program = ""; break;
        case "mode": settings.enabled = false; break;
        case "dirty": workspace.textDocuments = [{ isDirty: true, uri: uri(target) }]; break;
        case "connection": panel._client = {}; break;
        case "delete": assert.ok(panel.store.remove(chat.id) !== false); break;
        case "contents": fs.appendFileSync(target, "// revision"); break;
        case "switch": panel.chat = { id: "other", messages: [] }; break;
        case "config": panel.resetTests(); break;
        case "stop": controller.abort(); break;
      }
    });
    const refused = await /** @type {any} */ (result)?.catch((/** @type {Error} */ e) => ({ failed: e.name === "AbortError", summary: "Tests not run" }));
    assert.ok(refused.failed);
    assert.equal(refused.summary, "Tests not run");
    assert.equal(panel.testPermissions.count(chat.id), 0);
    assert.equal(fs.existsSync(path.join(root, "price.test.cjs")), false);
    assert.equal(fs.existsSync(path.join(a, "price.test.cjs")), true);
  });
}

test("Read-only, inactive runs and organisation restrictions never prepare a command", testHost, async t => {
  const { panel, run, plan, workspace, settings } = await testScope(t);
  const { policy } = require("../src/policy.js");
  t.after(() => policy.apply(new Map(), ""));
  assert.ok(plan());
  for (const k of ["note", "visual", "readOnly"]) {
    run[k] = true;
    assert.equal(plan(), null);
    // Still offered, so the cached prefix holds: the engine refuses a call on such a turn, and nothing is prepared.
    assert.equal(panel.createEngine(run).settings().testRunner, true, k + ": offered");
    delete run[k];
  }
  run.interactive = false;
  assert.equal(plan(), null);
  run.interactive = true;
  policy.apply(new Map([["allowtestruns", 0]]), "");
  assert.equal(plan(), null);
  policy.apply(new Map([["allowtestruns", "broken"]]), "");
  assert.equal(plan(), null);
  policy.apply(new Map(), "policy unavailable");
  assert.equal(plan(), null);
  policy.apply(new Map([["allowtestruns", 1]]), "");
  assert.ok(plan());
  settings.enabled = false;
  assert.equal(plan(), null);
  settings.enabled = true;
  workspace.getConfiguration = () => ({
    get: (/** @type {string} */ k) => k === "nodeTestRunner" ? process.execPath : false,
    inspect: () => ({ workspaceValue: process.execPath }),
  });
  assert.equal(panel.testRuntime(run), "");
});

test("A remembered command requested offscreen waits for approval in its own chat", testHost, async t => {
  const { panel, chat, plan } = await testScope(t);
  const signal = new AbortController().signal;
  assert.equal((await plan().execute(true, signal, () => true)).failed, false);
  assert.equal(plan().allowed, true);
  panel.chat = { id: "neighbour", messages: [] };
  const card = plan();
  assert.equal(card.allowed, false);
  assert.equal(panel.testPermissions.count(chat.id), 0);
  panel.chat = chat;
  assert.equal((await card.execute(false, signal, () => true)).failed, false);
  assert.equal(plan().allowed, false);
});

test("Unavailable machine settings disable test execution without breaking ordinary replies", testHost, async t => {
  const { panel, run, workspace, plan } = await testScope(t);
  workspace.getConfiguration = () => { throw new Error("Configuration unavailable"); };
  assert.equal(panel.testRuntime(run), "");
  assert.equal(plan(), null);
});

test("Details show the requested command without implying a skipped run took place", () => {
  const posted = /** @type {any[]} */ ([]);
  const panel = Object.create(SolderPanel.prototype);
  const metadata = { testStep: "skip-id", invocation: { command: "node --test ./price.test.cjs", cwd: "project", repeat: false } };
  panel.runs = new Map();
  panel.chat = { messages: [{ role: "tool", content: "Tests did not run.", meta: metadata }] };
  panel.view = { webview: { postMessage: (/** @type {any} */ message) => posted.push(message) } };
  panel.sendStepOutput("skip-id");
  assert.match(posted[0].output, /Test request[\s\S]*price\.test\.cjs[\s\S]*Tests did not run/);
  assert.doesNotMatch(posted[0].output, /Approved for this run/);
});

test("steering during a folder lock wait skips the queued write before it reaches the provider", async t => {
  const { a, panel, host, chat } = fixture(t);
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  const held = panel.pathLock.withPaths([a], () => release.promise);
  const acquire = panel.pathLock.withPaths.bind(panel.pathLock);
  panel.pathLock.withPaths = (.../** @type {any[]} */ args) => { entered.resolve(); return acquire(...args); };
  const requests = /** @type {any[]} */ ([]);
  const engine = new Engine({ host, settings: panel.settings, onEvent() {},
    client: { async reply(req) { requests.push(req); return reply(requests.length === 1 ? [write] : []); } } });
  const work = engine.ask(chat, "Write the result.");
  await entered.promise;
  engine.steer("Leave it alone.");
  release.resolve();
  await Promise.all([held, work]);
  assert.equal(fs.existsSync(path.join(a, "result.txt")), false);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /Not run:.*[\s\S]*Leave it alone/);
});

test("a steer queued during write preflight still arrives before the file is created", async t => {
  const { a, panel, host, chat } = fixture(t);
  const subWrite = { name: "write_file", id: "w", arguments: JSON.stringify({ path: "sub/result.txt", content: "ok" }) };
  const requests = /** @type {any[]} */ ([]);
  const engine = new Engine({ host, settings: panel.settings, onEvent() {},
    client: { async reply(req) { requests.push(req); return reply(requests.length === 1 ? [subWrite] : []); } } });
  t.mock.method(api.workspace.fs, "createDirectory", async () => {
    setImmediate(() => engine.steer("Keep the original."));
  });
  await engine.ask(chat, "Write the result.");
  assert.equal(fs.existsSync(path.join(a, "sub", "result.txt")), false);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /Keep the original/);
});

test("Stop while checking the workspace starts no new prompt reads or requests", async t => {
  const { root, panel, run, chat, requests } = fixture(t);
  delete panel.promptContext;
  panel.onEvent = () => {};
  const engine = panel.createEngine(run);
  const stat = fs.promises.stat;
  const late = [];
  let stopped = false;
  t.mock.method(fs.promises, "stat", async (/** @type {any} */ file, /** @type {any} */ options) => {
    if (stopped) late.push(file);
    const result = await stat(file, options);
    if (file === root) { stopped = true; engine.stop(); }
    return result;
  });
  await engine.ask(chat, "Read the project");
  assert.ok(stopped);
  assert.deepEqual(late, []);
  assert.equal(requests.length, 0);
});

test("promptContextAsync and workerVersionAsync match sync results and detect same-size edits and late rules", async t => {
  const { a, panel, run, chat } = fixture(t);
  delete panel.promptContext;
  panel.tools.docsFolders = () => [];
  t.mock.method(api.workspace, "getConfiguration", () => ({
    get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? false : d,
    inspect: () => ({}),
  }));
  const sub = path.join(a, "sub", "nested");
  fs.mkdirSync(path.join(a, ".solder", "skills"), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(a, "AGENTS.md"), "Root guidance");
  fs.writeFileSync(path.join(a, ".solder", "project.json"), JSON.stringify({ name: "Demo" }));
  fs.writeFileSync(path.join(a, ".solder", "skills", "ops.md"), "When to use: ops\n\nFollow ops.");
  fs.writeFileSync(path.join(sub, "item.txt"), "same1");
  chat.project = a;
  panel.projects = { has: (/** @type {string} */ p) => p === a, paths: () => [a] };
  run.tools = panel.toolsFor(chat);
  const syncCtx = panel.promptContext({ ...chat, agentsSeen: [] });
  const asyncCtx = await panel.promptContextAsync({ ...chat, agentsSeen: [] });
  assert.deepEqual(asyncCtx, syncCtx);
  const vSync = run.tools.workerVersion("sub/nested/item.txt");
  const vAsync = await run.tools.workerVersionAsync("sub/nested/item.txt");
  assert.ok(vSync && vAsync);
  assert.deepEqual(vAsync, vSync);
  // Same-size disk edit must change stamp.
  fs.writeFileSync(path.join(sub, "item.txt"), "same2");
  const vChanged = await run.tools.workerVersionAsync("sub/nested/item.txt");
  assert.ok(vChanged && vChanged.stamp !== vSync.stamp);
  // Late ancestor AGENTS.md must also change stamp.
  fs.writeFileSync(path.join(a, "sub", "AGENTS.md"), "Nested rule");
  const vLateRule = await run.tools.workerVersionAsync("sub/nested/item.txt");
  assert.ok(vLateRule && vLateRule.stamp !== vChanged.stamp);
});

test("request-side step sharing avoids duplicate prompt reads for retained workers while detecting mid-turn staleness", async t => {
  const { a, panel, run, chat } = fixture(t);
  delete panel.promptContext;
  panel.tools.docsFolders = () => [];
  panel.projects = { has: () => false, paths: () => [] };
  t.mock.method(api.workspace, "getConfiguration", () => ({
    get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? false : d,
    inspect: () => ({}),
  }));
  fs.writeFileSync(path.join(a, "AGENTS.md"), "Root note");
  fs.writeFileSync(path.join(a, "target.txt"), "ver1");
  fs.writeFileSync(path.join(a, "read.txt"), "hello");
  const settings = { ...panel.settings(), cacheDiscount: "off", readOnly: false };
  panel.settings = () => settings;
  const sent = /** @type {any[]} */ ([]);
  panel._client = { async reply(/** @type {any} */ req) {
    req.beforeSend?.();
    sent.push(req);
    if (sent.length === 1) {
      // Mutate the retained worker's file (same byte length) before round 2.
      fs.writeFileSync(path.join(a, "target.txt"), "ver2");
      return reply([{ id: "r1", name: "read_file", arguments: JSON.stringify({ path: "read.txt" }) }]);
    }
    return reply([]);
  } };
  panel.client = () => panel._client;
  const wctx = panel.workerContext(run, chat, run.tools, "w0");
  assert.ok(wctx);
  const job = panel.subagents.threads.start(wctx, undefined, null);
  assert.ok(job);
  const before = run.tools.workerVersion("target.txt");
  assert.ok(before);
  job.observe("read_file", { path: "target.txt" }, { observed: { path: before.shown } }, before);
  const wid = job.finish(Engine.newChat(), "reader", "Check target");
  assert.ok(wid);
  chat.messages.push(
    { role: "user", content: "Prior." },
    { role: "assistant", content: "", tool_calls: [{ id: "w0", type: "function", function: { name: "delegate", arguments: "{}" } }] },
    { role: "tool", content: "OK", tool_call_id: "w0", meta: { name: "delegate", worker: wid } },
    { role: "assistant", content: "Done." },
  );
  let promptCalls = 0;
  const origAsync = panel.promptContextAsync.bind(panel);
  panel.promptContextAsync = async (.../** @type {any[]} */ args) => { promptCalls++; return origAsync(...args); };
  panel.onEvent = () => {};
  const engine = panel.createEngine(run);
  await engine.ask(chat, "Inspect read.txt");
  assert.equal(sent.length, 2);
  // One promptContextAsync per round (reused by workerRosterAsync / view.valid), not two.
  assert.equal(promptCalls, 2);
  assert.ok(sent[0].messages.at(-1).content.includes(wid));
  assert.ok(!JSON.stringify(sent[1].messages).includes(wid));
  assert.equal(panel.subagents.threads.entries.has(wid), false);
});

test("replyFor avoids duplicate location check on uninterrupted send and rechecks after cooldown or retry", async t => {
  for (const mode of ["direct", "cooldown", "retry"]) {
    const { root, panel, run } = fixture(t);
    const base = path.join(root, "sub");
    fs.mkdirSync(base);
    run.tools = panel.toolsFor({ folder: "sub" });
    let locChecks = 0;
    const origCurrent = run.tools.location.current;
    run.tools.location.current = (/** @type {any} */ homes) => { locChecks++; return origCurrent(homes); };
    const client = /** @type {any} */ (new GatewayClient({ endpoint: "https://example.invalid", apiKey: "", maxRetries: 1 }));
    panel._client = client;
    panel.client = () => panel._client;
    const settings = panel.settings();
    panel.settings = () => settings;
    const swap = () => { fs.renameSync(base, path.join(root, "old")); fs.mkdirSync(base); };
    let attempts = 0;
    client._streamOnce = async () => {
      attempts++;
      if (mode === "retry" && attempts === 1) {
        throw Object.assign(new GatewayError("busy", { transient: true, status: 503 }), { retryAfterMs: 0 });
      }
      return { content: "ok", calls: [], finishReason: "stop" };
    };
    if (mode === "cooldown") client._waitCooldown = async () => swap();
    if (mode === "direct") {
      await panel.replyFor(run, { stream: true, messages: [{ role: "user", content: "hi" }], model: "model-a" });
      assert.equal(attempts, 1);
      assert.equal(locChecks, 1);
    } else {
      await assert.rejects(
        panel.replyFor(run, { stream: true, messages: [{ role: "user", content: "hi" }], model: "model-a", onRetry: mode === "retry" ? swap : undefined }),
        e => !(e instanceof GatewayError),
      );
      assert.equal(attempts, mode === "cooldown" ? 0 : 1);
      assert.equal(locChecks, 2);
    }
  }
});

test("read-only mode skips writable skillsFolder probes and createEngine keeps hasGit lazy", async t => {
  const { panel, run, chat } = fixture(t);
  delete panel.settings;
  delete panel.promptContext;
  panel.tools.docsFolders = () => [];
  panel.projects = { has: () => false, paths: () => [] };
  t.mock.method(api.workspace, "getConfiguration", () => ({
    get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? true : d,
    inspect: () => ({}),
  }));
  let gitCalls = 0, skillsFolderCalls = 0;
  run.tools.hasGit = () => { gitCalls++; return false; };
  panel.skillsFolder = () => { skillsFolderCalls++; return ""; };
  panel.skillsFolderAsync = async () => { skillsFolderCalls++; return ""; };
  const engine = panel.createEngine(run);
  const snap = engine.settings();
  assert.equal(gitCalls, 0);
  assert.equal(snap.hasGit, false);
  assert.equal(gitCalls, 1);
  const syncCtx = panel.promptContext(chat);
  const asyncCtx = await panel.promptContextAsync(chat);
  assert.equal(syncCtx.readOnly, true);
  assert.equal(syncCtx.skillsFolder, "");
  assert.equal(asyncCtx.readOnly, true);
  assert.equal(asyncCtx.skillsFolder, "");
  assert.equal(skillsFolderCalls, 0);
});
