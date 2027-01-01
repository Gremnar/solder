// @ts-check
"use strict";
/**
 * Panel-side tests for the general `run` tool: Remember + Forget per chat, Decline with optional reason,
 * real boundaries (Workspace Trust, local-only, Read-Only, AllowRun / AllowTestRuns GPO), folder locking,
 * and concurrent execution in separate folders/chats.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = /** @type {any} */ (require("node:module"));

const uri = (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" });
const machine = { readOnly: false, writes: /** @type {any[]} */ ([]) };
const api = /** @type {any} */ ({
  Uri: { file: uri }, FileType: { File: 1, Directory: 2 },
  env: {},
  window: { showInformationMessage: () => Promise.resolve(undefined) },
  workspace: {
    isTrusted: true, textDocuments: /** @type {any[]} */ ([]), workspaceFolders: /** @type {any[]} */ ([]),
    getConfiguration: () => ({
      get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? machine.readOnly : d,
      inspect: () => ({}),
      update: (/** @type {any[]} */ ...write) => { machine.writes.push(write); return Promise.resolve(); },
    }),
  },
});
const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { WorkspaceTools } = require("../src/tools.js");
const { SolderPanel } = require("../src/panel.js");
const { Engine } = require("../src/engine.js");
const { ChatStore } = require("../src/store.js");
const { PathLock } = require("../src/runs.js");
const { TestPermissions } = require("../src/test-runner.js");
const { RUN } = require("../src/prompt.js");
const { policy } = require("../src/policy.js");
const runner = require("../src/command-runner.js");
Module._load = load;

const original = { commandPlan: runner.commandPlan, executeCommand: runner.executeCommand };

/** @param {any} t */
function fakeRunner(t) {
  const fake = {
    /** @type {any[]} */ plans: [],
    /** @type {{plan:any, signal:AbortSignal, settle:(r:any)=>void, done?:boolean}[]} */ started: [],
    /** @type {any} */ result: null,
    finish(/** @type {any} */ r = { code: 0, issue: "", excerpt: "ok", clipped: false }) {
      const next = fake.started.find(s => !s.done);
      assert.ok(next, "a command is running");
      next.done = true;
      next.settle(r);
    },
  };
  runner.commandPlan = (/** @type {any} */ context, /** @type {any} */ args, /** @type {any} */ reportProblem) => {
    if (!args || typeof args.command !== "string" || !args.command.trim()) return null;
    fake.plans.push({ context, args });
    let detail = "";
    const resolved = runner.resolveWorkspaceCwd(context.cwd, typeof args.cwd === "string" ? args.cwd : "", {
      workspaceRoot: context.workspaceRoot,
      onProblem: (/** @type {string} */ d) => { detail = d; },
    });
    if (!resolved) { reportProblem?.("folder", detail); return null; }
    const command = args.command.trim();
    const explanation = runner.normalizeExplanation(args.explanation);
    const key = JSON.stringify([context.binding, command, resolved.realCwd.toLowerCase()]);
    return { program: "powershell.exe", argv: ["-Command", command], ...resolved, command, explanation, key, stamp: key, repeatable: true, timeoutMs: 120_000, timeoutSeconds: 120, env: {} };
  };
  runner.executeCommand = (/** @type {any} */ plan, /** @type {AbortSignal} */ signal) => {
    if (fake.result) {
      fake.started.push({ plan, signal, settle() {}, done: true });
      return Promise.resolve(fake.result);
    }
    return new Promise(settle => {
      const entry = { plan, signal, settle, done: false };
      fake.started.push(entry);
      signal.addEventListener("abort", () => {
        if (!entry.done) { entry.done = true; settle({ code: null, issue: "stopped", excerpt: "", clipped: false }); }
      }, { once: true });
    });
  };
  t.after(() => Object.assign(runner, original));
  return fake;
}

/** @param {any} t */
async function fixture(t) {
  const top = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-run-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(top, "workspace"), storage = path.join(top, "store");
  const a = path.join(root, "a"), b = path.join(root, "b");
  for (const dir of [a, b]) fs.mkdirSync(dir, { recursive: true });
  Object.assign(machine, { readOnly: false, writes: [] });
  api.workspace.isTrusted = true;
  api.workspace.textDocuments = [];
  api.workspace.workspaceFolders = [{ uri: uri(root) }];
  delete api.env.remoteName;
  policy.apply(new Map(), "");
  t.after(() => policy.apply(new Map(), ""));
  const tools = Object.assign(Object.create(WorkspaceTools.prototype), {
    context: { globalStorageUri: uri(storage) }, baseline: () => [], problemsAfter: async () => ({ summary: "", text: "" }),
  });
  const first = { ...Engine.newChat(), folder: "a", model: "model-a", titleSource: "user" };
  const second = { ...Engine.newChat(), folder: "b", model: "model-a", titleSource: "user" };
  const client = { reply: async () => ({ content: "", calls: [], finishReason: "stop" }) };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    tools, chat: first, store: new ChatStore(storage), runs: new Map(), childRuns: new Map(), pathLock: new PathLock(),
    models: [], post() {}, updateStatusBar() {}, log: { event() {} },
    settings: () => ({ model: "model-a", maxRounds: 0, compactAt: 100000 }), attachedPaths: () => new Set(),
    preview: { onFileChanged: async () => false }, previewRootsFor: () => [], promptContext: () => ({ workspace: root }),
    testPermissions: new TestPermissions(), testEpoch: 0,
    runPermissions: new TestPermissions(), runEpoch: 0, runningCommands: new Map(),
  });
  panel.client = () => client;
  panel._client = client;
  const begin = (/** @type {any} */ chat) => {
    /** @type {any} */
    const run = { id: chat.id, chat, tools: panel.toolsFor(chat), counted: true, interactive: true, approvals: /** @type {any[]} */ ([]),
      route: client, decided: /** @type {any[]} */ ([]) };
    run.engine = { decide: (/** @type {string} */ id, /** @type {any} */ answer) => run.decided.push({ id, ...answer }) };
    panel.runs.set(chat.id, run);
    return run;
  };
  const run = begin(first), other = begin(second);
  await panel.store.save(first, { strict: true });
  await panel.store.save(second, { strict: true });
  const fake = fakeRunner(t);
  const args = { command: "npm test" };
  const live = () => new AbortController().signal;
  return { root, a, b, panel, run, other, first, second, fake, args, live, plan: () => panel.prepareCommand(run, first, args) };
}

const always = () => true;

test("an unpinned command can select an open root by full path, and approval stays with that folder", async t => {
  const { panel, run, first, root, args, fake, live } = await fixture(t);
  runner.commandPlan = (context, request, report) => original.commandPlan({ ...context, env: { PATH: "" } }, request, report);
  const other = path.join(path.dirname(root), "second");
  fs.mkdirSync(other);
  api.workspace.workspaceFolders.push({ uri: uri(other) });
  first.folder = "";
  run.tools = panel.toolsFor(first);
  const plan = (/** @type {string} */ cwd) => panel.prepareCommand(run, first, { ...args, cwd });
  assert.equal(plan("")?.cwd, root);
  assert.equal(plan(path.dirname(root)), null);
  const card = plan(other);
  assert.equal(card?.cwd, other);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  assert.equal((await card.execute(true, live(), always, { approved: true, started() {} })).failed, false);
  assert.equal(fake.started.at(-1)?.plan.cwd, other);
  assert.equal(plan(other)?.allowed, true);
  assert.equal(plan(root)?.allowed, false);
  const alias = path.join(other, "alias"), target = path.join(other, "target");
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, "junction");
  const linked = plan(alias);
  assert.equal(linked?.cwd, fs.realpathSync.native(target));
  await linked.execute(false, live(), always, { approved: true, started() {} });
  assert.equal(fake.started.at(-1)?.plan.cwd, linked.cwd);
  first.project = other;
  panel.projects = new Set([other]);
  run.tools = panel.toolsFor(first);
  assert.equal(plan("")?.cwd, other);
  assert.equal(plan(root), null);
});

test("Every run command can be remembered per chat and revoked with Forget independently of run_tests", async t => {
  const { panel, first, fake, a, plan, live } = await fixture(t);
  panel.testPermissions.remember(first.id, { key: "tests", stamp: "1" });
  const card = plan();
  assert.ok(card && !card.allowed && card.repeatable);
  assert.equal(card.cwd, a);
  assert.equal(card.command, "npm test");

  const running = card.execute(true, live(), always);
  await new Promise(setImmediate);
  fake.finish({ code: 0, issue: "", excerpt: "fine", clipped: false });
  assert.deepEqual(await running, RUN.report({ code: 0, issue: "", excerpt: "fine", clipped: false }));
  assert.equal(panel.runPermissions.count(first.id), 1);
  assert.equal(plan()?.allowed, true);

  await panel.onMessage({ type: "forgetTests", chatId: first.id });
  assert.equal(plan()?.allowed, true, "forgetting tests keeps remembered commands");
  await panel.onMessage({ type: "forgetRuns", chatId: first.id });
  assert.equal(plan()?.allowed, false);
  assert.equal(panel.runPermissions.count(first.id), 0);
});

test("Approval cards stay in their own chat, carry normalized explanation when present, and forward Decline with optional note", async t => {
  const { panel, run, other, first, second } = await fixture(t);
  run.approvals.push({ id: "r1", name: "run", repeatable: true, command: "Get-Date", cwd: "a", explanation: "Show your PC's current local date and time.\n", args: {} });
  other.approvals.push({ id: "r2", name: "run", repeatable: true, command: "npm run build", cwd: "b", explanation: "   ", args: {} });
  assert.equal(panel.approvalCards(first)[0].explanation, "Show your PC's current local date and time.");
  assert.equal("explanation" in panel.approvalCards(second)[0], false, "blank explanation omitted from card payload");
  const prepared = panel.prepareCommand(run, first, { command: "Get-Date", explanation: "Show current date." });
  assert.equal(prepared?.explanation, "Show current date.");
  assert.equal("explanation" in (panel.prepareCommand(run, first, { command: "Get-Date" }) || {}), false);

  // Wrong chat cannot answer r1 or r2.
  await panel.onMessage({ type: "decide", id: "r1", chatId: second.id, decision: "allow", remember: true });
  await panel.onMessage({ type: "decide", id: "r2", chatId: second.id, decision: "allow", remember: true });
  assert.deepEqual([run.decided, other.decided], [[], []]);

  await panel.onMessage({ type: "decide", id: "r1", chatId: first.id, decision: "decline", remember: false, note: "run only unit tests" });
  assert.deepEqual(run.decided, [{ id: "r1", decision: "decline", remember: false, note: "run only unit tests" }]);

  panel.chat = second;
  await panel.onMessage({ type: "decide", id: "r2", chatId: second.id, decision: "allow", remember: true, note: "" });
  assert.deepEqual(other.decided, [{ id: "r2", decision: "allow", remember: true, note: "" }]);
});

test("Real boundaries block commands: untrusted, remote, Read-Only, AllowRun=0, AllowTestRuns=0, unreadable policy", async t => {
  const { panel, run, plan } = await fixture(t);
  /** @type {[string, () => void, () => void][]} */
  const checks = [
    ["untrusted", () => { api.workspace.isTrusted = false; }, () => { api.workspace.isTrusted = true; }],
    ["remote", () => { api.env.remoteName = "ssh-remote"; }, () => { delete api.env.remoteName; }],
    ["read-only", () => { machine.readOnly = true; }, () => { machine.readOnly = false; }],
    ["AllowRun 0", () => policy.apply(new Map([["allowrun", 0]]), ""), () => policy.apply(new Map(), "")],
    ["AllowTestRuns 0", () => policy.apply(new Map([["allowtestruns", 0]]), ""), () => policy.apply(new Map(), "")],
    ["unreadable policy", () => policy.apply(new Map(), "unreadable"), () => policy.apply(new Map(), "")],
  ];
  for (const [label, off, on] of checks) {
    off();
    assert.equal(panel.commandsAllowed(run), false, label);
    assert.equal(plan(), null, label);
    on();
    assert.ok(plan(), label + " restored");
  }
});

test("Separate chats and folders run concurrently; targeted Stop ends only its own command", async t => {
  const { panel, run, other, first, second, fake, a, b, live } = await fixture(t);
  const stopA = new AbortController();
  const cardA = panel.prepareCommand(run, first, { command: "npm run build" });
  const runningA = cardA.execute(false, stopA.signal, () => !stopA.signal.aborted);
  await new Promise(setImmediate);
  panel.chat = second;
  const cardB = panel.prepareCommand(other, second, { command: "npm test" });
  assert.equal(cardB.cwd, b);
  const runningB = cardB.execute(false, live(), always);
  await new Promise(setImmediate);
  assert.deepEqual(fake.started.map(s => s.plan.cwd), [fs.realpathSync.native(a), fs.realpathSync.native(b)]);
  stopA.abort();
  assert.deepEqual(await runningA, RUN.report({ code: null, issue: "stopped", excerpt: "", clipped: false }));
  assert.equal(fake.started[1].signal.aborted, false);
  fake.finish({ code: 0, issue: "", excerpt: "b only", clipped: false });
  assert.deepEqual(await runningB, RUN.report({ code: 0, issue: "", excerpt: "b only", clipped: false }));
});

test("Swapping a junction while waiting on pathLock cancels launch before spawning", async t => {
  const { panel, run, first, a, root, fake, live } = await fixture(t);
  const realTarget = path.join(a, "real-sub");
  const outside = path.join(root, "b");
  const link = path.join(a, "link-sub");
  fs.mkdirSync(realTarget, { recursive: true });
  fs.symlinkSync(realTarget, link, process.platform === "win32" ? "junction" : "dir");
  const card = panel.prepareCommand(run, first, { command: "npm test", cwd: "link-sub" });
  assert.ok(card);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  let pending;
  await panel.pathLock.withPaths([link], async () => {
    pending = card.execute(false, live(), always, { approved: true, started() {} });
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  });
  const outcome = await /** @type {any} */ (pending);
  assert.equal(outcome.failed, true);
  assert.equal(outcome.output, RUN.changed);
  assert.equal(fake.started.length, 0, "command never started after junction swap");
});

test("SolderPanel.items() preserves readable labels for pre-0.11.0 legacy { program, args } run history", async t => {
  const { panel, first } = await fixture(t);
  first.messages.push(
    { role: "user", content: "Run tests" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "run", arguments: JSON.stringify({ program: "npm", args: ["test"], cwd: "pkg" }) } }] },
    { role: "tool", tool_call_id: "c1", content: "Command · exit 0\nAll passed", meta: { name: "run", testStep: "ts-1", summary: "Command · exit 0", failed: false } },
  );
  const rendered = panel.items().items;
  const step = rendered.find((/** @type {any} */ item) => item.kind === "step");
  assert.ok(step);
  assert.equal(step.label, "Run npm test · in pkg");
  assert.equal(step.summary, "Run npm test · in pkg · Command · exit 0");
});

test("Mapped network drive workspace keeps mapped-drive cwd across prepareCommand and under-lock recheck", { skip: process.platform !== "win32" && "Windows mapped drive path" }, async t => {
  const { panel, first, fake, live } = await fixture(t);
  const mappedRoot = "U:\\project";
  const mappedSub = "U:\\project\\sub";
  const realRootUnc = "\\\\?\\UNC\\fileserver\\share\\project";
  const realSubUnc = "\\\\?\\UNC\\fileserver\\share\\project\\sub";
  const dirStat = /** @type {any} */ ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 9n, ino: 42n, birthtimeNs: 1n });
  const realStat = fs.statSync, realLstat = fs.lstatSync, realRealpath = fs.realpathSync.native;
  const norm = (/** @type {string} */ p) => path.resolve(String(p)).toLowerCase();
  const isU = (/** @type {any} */ p) => /^u:[\\/]/i.test(String(p));
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

  t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    if (isU(p)) {
      const k = norm(p);
      if (k === mappedRoot.toLowerCase() || k === mappedSub.toLowerCase()) return dirStat;
      if (opts?.throwIfNoEntry === false) return undefined;
      throw enoent();
    }
    return realLstat(p, opts);
  });
  t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    assert.ok(!/^(?:\\\\|\/\/)/.test(String(p)), "must not stat UNC path: " + p);
    if (isU(p)) {
      const k = norm(p);
      if (k === mappedRoot.toLowerCase() || k === mappedSub.toLowerCase()) return dirStat;
      throw enoent();
    }
    return realStat(p, opts);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
    assert.ok(!/^(?:\\\\|\/\/)/.test(String(p)), "must not realpath UNC path: " + p);
    if (isU(p)) {
      const k = norm(p);
      if (k === mappedRoot.toLowerCase()) return realRootUnc;
      if (k === mappedSub.toLowerCase()) return realSubUnc;
      throw enoent();
    }
    return realRealpath(p);
  });

  api.workspace.workspaceFolders = [{ uri: uri(mappedRoot) }];
  const chat = { ...Engine.newChat(), folder: "", model: "model-a", titleSource: "user" };
  panel.chat = chat;
  const mappedRun = { id: chat.id, chat, tools: panel.toolsFor(chat), counted: true, interactive: true, approvals: [], route: panel._client, decided: [] };
  panel.runs.set(chat.id, mappedRun);
  await panel.store.save(chat, { strict: true });
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };

  const cardRoot = panel.prepareCommand(mappedRun, chat, { command: "get-date" });
  assert.ok(cardRoot);
  assert.equal(cardRoot.cwd, mappedRoot);
  assert.equal((await cardRoot.execute(true, live(), always, { approved: true, started() {} })).failed, false);
  assert.equal(fake.started.at(-1)?.plan.cwd, mappedRoot);

  const cardDot = panel.prepareCommand(mappedRun, chat, { command: "get-date", cwd: "." });
  assert.ok(cardDot);
  assert.equal(cardDot.allowed, true, "remember key matches across default cwd and '.'");
  assert.equal(cardDot.cwd, mappedRoot);

  const cardSub = panel.prepareCommand(mappedRun, chat, { command: "get-date", cwd: "sub" });
  assert.ok(cardSub);
  assert.equal(cardSub.cwd, mappedSub);
  assert.equal((await cardSub.execute(false, live(), always, { approved: true, started() {} })).failed, false);
  assert.equal(fake.started.at(-1)?.plan.cwd, mappedSub);

  assert.equal(panel.prepareCommand(mappedRun, chat, { command: "get-date", cwd: "\\\\other\\share" }), null);

  // Mapped-drive chat subfolder with repeated mixed-case prefix and DFS/realpath fallback works end-to-end.
  const subChatRoot = "U:\\project\\Projects\\Sample-App";
  const subChat = { ...Engine.newChat(), folder: "Projects/Sample-App", model: "model-a", titleSource: "user" };
  t.mock.restoreAll();
  const subNorm = (/** @type {string} */ p) => path.resolve(String(p)).toLowerCase();
  const subKnown = new Set([mappedRoot, subChatRoot].map(subNorm));
  t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    if (isU(p)) {
      if (subNorm(p) === subNorm(mappedRoot)) return /** @type {any} */ ({ isDirectory: () => false, isSymbolicLink: () => true });
      if (subKnown.has(subNorm(p))) return dirStat;
      if (opts?.throwIfNoEntry === false) return undefined;
      throw enoent();
    }
    return realLstat(p, opts);
  });
  t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
    assert.ok(!/^(?:\\\\|\/\/)/.test(String(p)), "must not stat external UNC: " + p);
    if (isU(p)) {
      if (subKnown.has(subNorm(p))) return dirStat;
      throw enoent();
    }
    return realStat(p, opts);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
    if (isU(p)) {
      if (subKnown.has(subNorm(p))) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      throw enoent();
    }
    return realRealpath(p);
  });
  panel.chat = subChat;
  const subRun = { id: subChat.id, chat: subChat, tools: panel.toolsFor(subChat), counted: true, interactive: true, approvals: [], route: panel._client, decided: [] };
  panel.runs.set(subChat.id, subRun);
  await panel.store.save(subChat, { strict: true });

  const cardDefault = panel.prepareCommand(subRun, subChat, { command: "get-date" });
  assert.ok(cardDefault);
  assert.equal(cardDefault.cwd, subChatRoot);
  assert.equal((await cardDefault.execute(true, live(), always, { approved: true, started() {} })).failed, false);
  assert.equal(fake.started.at(-1)?.plan.cwd, subChatRoot);

  const cardRepeated = panel.prepareCommand(subRun, subChat, { command: "get-date", cwd: "projects/sample-app" });
  assert.ok(cardRepeated);
  assert.equal(cardRepeated.cwd, subChatRoot);
  assert.equal(cardRepeated.allowed, true, "repeated chat working folder prefix shares remember key with default cwd");
  assert.equal((await cardRepeated.execute(false, live(), always, { approved: true, started() {} })).failed, false);
  assert.equal(fake.started.at(-1)?.plan.cwd, subChatRoot);

  // 0.13.2 B6: prepareCommand tolerates transient realpathSync.native fallback between approval and launch (sameTargetPath)
  let transientNativeFail = false;
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p) => {
    if (isU(p)) {
      if (transientNativeFail) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      if (subNorm(p) === subNorm(mappedRoot)) return "\\\\fileserver\\share\\project";
      if (subNorm(p) === subNorm(subChatRoot)) return "\\\\fileserver\\share\\project\\Projects\\Sample-App";
      throw enoent();
    }
    return realRealpath(p);
  });
  const cardFlip = panel.prepareCommand(subRun, subChat, { command: "get-date" });
  assert.ok(cardFlip);
  transientNativeFail = true;
  const flipRes = await cardFlip.execute(false, live(), always, { approved: true, started() {} });
  assert.equal(flipRes.failed, false, "transient realpath fallback between approval and launch must not abort with RUN.changed");

  panel.chat = first;
});

test("SolderPanel.items() and sendStepOutput() surface run explanation, lifecycle states, outcomes, and exact command access", async t => {
  const { panel, run, first, a } = await fixture(t);
  const posted = /** @type {any[]} */ ([]);
  panel.view = { webview: { postMessage: (/** @type {any} */ m) => posted.push(m) }, visible: true };
  const multiline = "$items = Get-ChildItem -File\n$items.Count";
  first.messages.push(
    { role: "user", content: "Check files" },
    { role: "assistant", content: "", tool_calls: [
      { id: "c-run-1", type: "function", function: { name: "run", arguments: JSON.stringify({ command: multiline, explanation: "Count files in the folder." }) } },
      { id: "c-run-2", type: "function", function: { name: "run", arguments: JSON.stringify({ command: "Get-Date" }) } },
    ] },
  );

  // 1. Waiting for approval on call 1, queued on call 2; no timer on either; key changes when approval changes.
  const keyQueued = panel.itemsKey(first);
  run.approvals.push({ id: "ap-1", callId: "c-run-1", name: "run", command: multiline, cwd: a, explanation: "Count files in the folder." });
  const keyApproval = panel.itemsKey(first);
  assert.notEqual(keyApproval, keyQueued, "itemsKey updates when run approval opens");
  let steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
  assert.equal(steps[0].explanation, "Count files in the folder.");
  assert.equal(steps[0].commandPreview, "$items = Get-ChildItem -File …");
  assert.equal(steps[0].runState, "approval");
  assert.equal(steps[0].runStatus, "Waiting for approval");
  assert.equal(steps[0].running, false);
  assert.equal(steps[0].since, undefined);
  assert.equal(steps[1].explanation, undefined);
  assert.equal(steps[1].runState, "queued");
  assert.equal(steps[1].runStatus, "Queued");

  // 2. Folder wait (command-queued) -> still no run timer.
  run.approvals = [];
  run.queuedCommand = "c-run-1";
  steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
  assert.equal(steps[0].runState, "folder");
  assert.equal(steps[0].runStatus, "Waiting for folder");
  assert.equal(steps[0].running, false);
  assert.equal(steps[0].since, undefined);

  // 3. Running -> carries exact runningSince and repeat flag; sendStepOutput returns exact command without raw output.
  run.queuedCommand = "";
  run.running = "c-run-1";
  run.runningSince = 123456;
  run.runningRepeat = true;
  steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
  assert.equal(steps[0].running, true);
  assert.equal(steps[0].since, 123456);
  assert.equal(steps[0].runState, "running");
  assert.equal(steps[0].runStatus, "Running · remembered");
  assert.equal(steps[0].hasOutput, true);
  panel.sendStepOutput("c-run-1");
  const liveDetail = posted.findLast(m => m.type === "stepOutput" && m.id === "c-run-1")?.output || "";
  assert.match(liveDetail, /Command request · remembered command/);
  assert.ok(liveDetail.includes(a) && liveDetail.includes(multiline), "pending step expand exposes exact multiline command and folder");

  // 4. All settled outcomes derive cleanly from existing tool metadata/content without extra stored fields.
  const cases = [
    { id: "o-ok", meta: { summary: "Command · exit 0", failed: false, ms: 340, invocation: { command: "Get-Date", cwd: a, repeat: false, kind: "run" } }, content: "Command · exit 0\nNo output.", wantOutcome: "ok", wantStatus: "Done" },
    { id: "o-rem", meta: { summary: "Command · exit 0", failed: false, ms: 120, invocation: { command: "Get-Date", cwd: a, repeat: true, kind: "run" } }, content: "Command · exit 0\nNo output.", wantOutcome: "ok", wantStatus: "Done · remembered" },
    { id: "o-fail", meta: { summary: "Command · exit 2", failed: true, ms: 850, invocation: { command: "exit 2", cwd: a, repeat: false, kind: "run" } }, content: "Command · exit 2\nboom", wantOutcome: "failed", wantStatus: "Failed · exit 2" },
    { id: "o-to", meta: { summary: RUN.timeout, failed: true, ms: 5000, invocation: { command: "sleep", cwd: a, repeat: false, kind: "run" } }, content: RUN.timeout + "\nNote: a detached background process may still be running.", wantOutcome: "timeout", wantStatus: "Timed out · background process may still be running", detached: true },
    { id: "o-stop", meta: { summary: RUN.stopped, failed: true, ms: 900, invocation: { command: "sleep", cwd: a, repeat: false, kind: "run" } }, content: RUN.stopped, wantOutcome: "stopped", wantStatus: "Stopped" },
    { id: "o-dec", meta: { summary: "Command declined", failed: true }, content: "Command declined by the user.", wantOutcome: "declined", wantStatus: "Declined" },
    { id: "o-unk", meta: { summary: "Command result unknown", failed: true, ms: 400 }, content: RUN.unknown, wantOutcome: "unknown", wantStatus: "Result unknown" },
    { id: "o-skip", meta: { summary: "Not run: Run echo x", failed: true }, content: RUN.skippedAfterDecline, wantOutcome: "skipped", wantStatus: "Skipped · earlier declined" },
  ];
  panel.runs.delete(first.id);
  first.messages = [
    { role: "user", content: "Outcomes" },
    { role: "assistant", content: "", tool_calls: cases.map(c => ({ id: c.id, type: "function", function: { name: "run", arguments: JSON.stringify({ command: "echo x", explanation: "Expl " + c.id }) } })) },
    ...cases.map(c => ({ role: "tool", tool_call_id: c.id, content: c.content, meta: { name: "run", testStep: "ts-" + c.id, ...c.meta } })),
  ];
  const fold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
  assert.ok(fold);
  // Genuine failures only (exit 2, timeout, unknown = 3); stopped/declined/skipped are counted separately; ok+remembered are clean.
  assert.equal(fold.failed, 3);
  assert.equal(fold.stopped, 1);
  assert.equal(fold.declined, 1);
  assert.equal(fold.notRun, 1);
  const settled = fold.items.filter((/** @type {any} */ i) => i.kind === "step");
  for (let i = 0; i < cases.length; i++) {
    assert.equal(settled[i].runOutcome, cases[i].wantOutcome, cases[i].id);
    assert.equal(settled[i].runStatus, cases[i].wantStatus, cases[i].id);
    if (cases[i].detached) assert.equal(settled[i].detached, true, cases[i].id);
  }
});

test("a declined command and skipped edits are neutral in a mixed turn", async t => {
  const { panel, first } = await fixture(t);
  panel.runs.delete(first.id);
  const rows = [
    ["run", "Command declined", "Command declined by the user."],
    ["edit_file", "Not run: edit_file app.js", RUN.skippedAfterDecline],
    ["write_file", "Not run: write_file doc.md", RUN.skippedAfterSteer],
    ["read_file", "Read sample · stopped", "Stopped"],
    ["edit_file", "Edit app.js failed", "Error"],
  ];
  first.messages = [
    { role: "user", content: "Check and edit" },
    { role: "assistant", content: "", tool_calls: rows.map(([name], i) => ({ id: String(i), type: "function", function: { name, arguments: "{}" } })) },
    ...rows.map(([name, summary, content], i) => ({ role: "tool", tool_call_id: String(i), content, meta: { name, summary, failed: true } })),
  ];
  const fold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
  assert.deepEqual([fold.failed, fold.declined, fold.stopped, fold.notRun], [1, 1, 1, 2]);
});

test("Approval notes on Allow/Decline keep run outcome classification intact and appear in step output", async t => {
  const { panel, run, first, a } = await fixture(t);
  const posted = /** @type {any[]} */ ([]);
  panel.view = { webview: { postMessage: (/** @type {any} */ m) => posted.push(m) }, visible: true };
  run.approvals.push({ id: "r-note", name: "run", repeatable: true, command: "Get-Date", cwd: a, args: {} });
  run.approvals.push({ id: "t-note", name: "run_tests", command: "node --test ./a.test.js", cwd: a, args: {} });

  await panel.onMessage({ type: "decide", id: "r-note", chatId: first.id, decision: "allow", remember: true, note: "My fruit is lychee." });
  await panel.onMessage({ type: "decide", id: "t-note", chatId: first.id, decision: "allow", remember: false, note: "Run only smoke." });
  assert.deepEqual(run.decided, [
    { id: "r-note", decision: "allow", remember: true, note: "My fruit is lychee." },
    { id: "t-note", decision: "allow", remember: false, note: "Run only smoke." },
  ]);

  panel.runs.delete(first.id);
  const cases = [
    { id: "n-ok", meta: { summary: "Command · exit 0 · with your note", failed: false, invocation: { command: "Get-Date", cwd: a, repeat: false, kind: "run" } }, content: "Command · exit 0\nCommand output\nMon\n\nThe user's note: My fruit is lychee.", wantOutcome: "ok", wantStatus: "Done" },
    { id: "n-fail", meta: { summary: "Command · exit 1 · with your note", failed: true, invocation: { command: "exit 1", cwd: a, repeat: false, kind: "run" } }, content: "Command · exit 1\nCommand output\nerr\n\nThe user's note: Check why.", wantOutcome: "failed", wantStatus: "Failed · exit 1" },
    { id: "n-dec", meta: { summary: "Command declined · with your note", failed: true }, content: "Command declined by the user. Reason: My fruit is lychee.", wantOutcome: "declined", wantStatus: "Declined" },
    { id: "n-unk", meta: { summary: "Command result unknown · with your note", failed: true }, content: RUN.unknown + "\n\nThe user's note: Verify state.", wantOutcome: "unknown", wantStatus: "Result unknown" },
  ];
  first.messages = [
    { role: "user", content: "Run with notes" },
    { role: "assistant", content: "", tool_calls: cases.map(c => ({ id: c.id, type: "function", function: { name: "run", arguments: JSON.stringify({ command: "Get-Date" }) } })) },
    ...cases.map(c => ({ role: "tool", tool_call_id: c.id, content: c.content, meta: { name: "run", testStep: "ts-" + c.id, ...c.meta } })),
  ];
  const fold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
  assert.ok(fold);
  assert.equal(fold.failed, 2);
  assert.equal(fold.declined, 1);
  const settled = fold.items.filter((/** @type {any} */ i) => i.kind === "step");
  for (let i = 0; i < cases.length; i++) {
    assert.equal(settled[i].runOutcome, cases[i].wantOutcome, cases[i].id);
    assert.equal(settled[i].runStatus, cases[i].wantStatus, cases[i].id);
  }
  panel.sendStepOutput("ts-n-ok");
  const out = posted.findLast(m => m.type === "stepOutput" && m.id === "ts-n-ok")?.output || "";
  assert.ok(out.includes("The user's note: My fruit is lychee."), "expanded run output shows attached note");
});
