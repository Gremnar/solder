// @ts-check
"use strict";
/**
 * The panel's side of the general `run` tool: who may be offered it, its own permission beside tests, the card's
 * answer staying in its own chat, the checks repeated under the folder lock, and runs in separate chats and folders.
 * The runtime is replaced by a recording double, so nothing here starts a process; its own tests are elsewhere.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = /** @type {any} */ (require("node:module"));

const uri = (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" });
/**
 * What the fixture's machine says: read-only mode, and the retired `solder.enableRun` left over at any scope, which
 * must neither count nor ever be written. Every settings write is recorded.
 */
const machine = { readOnly: false, legacy: /** @type {Record<string, any>} */ ({}), writes: /** @type {any[]} */ ([]) };
const api = /** @type {any} */ ({
  Uri: { file: uri }, FileType: { File: 1, Directory: 2 },
  env: {},
  window: { showInformationMessage: () => Promise.resolve(undefined) },
  workspace: {
    isTrusted: true, textDocuments: /** @type {any[]} */ ([]), workspaceFolders: /** @type {any[]} */ ([]),
    getConfiguration: () => ({
      get: (/** @type {string} */ k, /** @type {any} */ d) => k === "readOnly" ? machine.readOnly
        : k === "enableRun" ? machine.legacy.workspaceFolderValue ?? machine.legacy.workspaceValue ?? machine.legacy.globalValue ?? d : d,
      inspect: (/** @type {string} */ k) => k === "enableRun" ? { key: "solder.enableRun", ...machine.legacy } : {},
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

/**
 * A stand-in runtime. Plans name their inputs; `version` stands for the entry script and manifests, so changing it
 * changes the stamp. `finish(result)` settles the oldest command still running.
 * @param {any} t
 */
function fakeRunner(t) {
  const fake = {
    repeatable: true,
    version: 1,
    /** @type {any[]} */ plans: [],
    /** @type {{plan:any, signal:AbortSignal, settle:(r:any)=>void, done?:boolean}[]} */ started: [],
    /** @type {any} */ result: null,
    finish(/** @type {any} */ r = { code: 0, issue: "", excerpt: "ok", clipped: false }) {
      const next = fake.started.find(s => !(/** @type {any} */ (s)).done);
      assert.ok(next, "a command is running");
      /** @type {any} */ (next).done = true;
      next.settle(r);
    },
  };
  runner.commandPlan = (/** @type {any} */ context, /** @type {any} */ args) => {
    if (!args || typeof args.program !== "string" || !Array.isArray(args.args)) return null;
    fake.plans.push({ context, args });
    const cwd = path.resolve(context.cwd, args.cwd || ".");
    const key = JSON.stringify([context.binding, args.program, args.args, cwd]);
    const command = [args.program, ...args.args].join(" ");
    return { program: args.program, argv: args.args, cwd, command, key, env: {}, stamp: key + "#" + fake.version, repeatable: fake.repeatable };
  };
  runner.executeCommand = (/** @type {any} */ plan, /** @type {AbortSignal} */ signal) => {
    if (fake.result) {
      fake.started.push({ plan, signal, settle() {}, done: true });
      return Promise.resolve(fake.result);
    }
    return new Promise(settle => {
      const entry = { plan, signal, settle };
      fake.started.push(entry);
      // Like the real runtime: a stop ends the process and reports it, never a success.
      signal.addEventListener("abort", () => {
        if (!(/** @type {any} */ (entry)).done) { /** @type {any} */ (entry).done = true; settle({ code: null, issue: "stopped", excerpt: "", clipped: false }); }
      }, { once: true });
    });
  };
  t.after(() => Object.assign(runner, original));
  return fake;
}

/** How to end each process `hold` started that may still hold a file: a fixture ends them before it removes its folder. */
const holders = new Set(/** @type {(() => Promise<void>)[]} */ ([]));

/** Two chats in one trusted workspace, working in folders `a` and `b`; the first is on screen. @param {any} t */
async function fixture(t) {
  // Its real path, as the runtime takes the working folder only by that: the system Temp folder may have a short name.
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-run-")));
  // Removing the folder fails while another process still has a file in it open, and a clean-up step that throws skips
  // every step after it. So a holder still running is ended first, and a failed removal is reported only after the
  // fixture's other steps have run: one stuck file can't leave this file's tests running to their time limit.
  /** @type {unknown} */
  let removal = null;
  t.after(async () => {
    for (const end of [...holders]) await end();
    try {
      fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      removal = error;
    }
  });
  const root = path.join(top, "workspace"), storage = path.join(top, "store");
  const a = path.join(root, "a"), b = path.join(root, "b");
  for (const dir of [a, b]) fs.mkdirSync(dir, { recursive: true });
  Object.assign(machine, { readOnly: false, legacy: {}, writes: [] });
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
    settings: () => ({ model: "model-a", maxRounds: 4, compactAt: 100000 }), attachedPaths: () => new Set(),
    preview: { onFileChanged: async () => false }, previewRootsFor: () => [], promptContext: () => ({ workspace: root }),
    testPermissions: new TestPermissions(), testEpoch: 0,
    runPermissions: new TestPermissions(), runEpoch: 0, runningCommands: new Map(),
  });
  panel.client = () => client;
  panel._client = client;
  /** @param {any} chat */
  const begin = chat => {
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
  /** Another chat, running, working in `folder`. @param {string} folder */
  const addChat = async folder => {
    const chat = { ...Engine.newChat(), folder, model: "model-a", titleSource: "user" };
    await panel.store.save(chat, { strict: true });
    return begin(chat);
  };
  const fake = fakeRunner(t);
  t.after(() => { if (removal) throw removal; });
  const args = { program: "npm", args: ["test"] };
  const live = () => new AbortController().signal;
  return { root, a, b, panel, run, other, first, second, fake, args, live, addChat, plan: () => panel.prepareCommand(run, first, args) };
}

const always = () => true;

test("A command is its own permission: separate grants, count and Forget, never a test grant", async t => {
  const { panel, run, first, fake, a, plan, live } = await fixture(t);
  panel.testPermissions.remember(first.id, { key: "tests", stamp: "1" });
  const card = plan();
  assert.ok(card && !card.allowed && card.repeatable);
  assert.equal(card.cwd, a);
  assert.equal(card.command, "npm test");
  // The working folder is the runtime's root, never the chat's scratch folder.
  assert.equal(fake.plans[0].context.cwd, a);
  assert.deepEqual(fake.plans[0].context.folders, [...run.tools.roots(), run.tools.scratchRoot()]);
  assert.notEqual(fake.plans[0].context.cwd, run.tools.scratchDir);
  assert.equal(typeof fake.plans[0].context.binding, "string");
  assert.equal(typeof fake.plans[0].context.dirty, "function");
  const running = card.execute(true, live(), always);
  await new Promise(setImmediate);
  fake.finish({ code: 0, issue: "", excerpt: "fine", clipped: false });
  assert.deepEqual(await running, RUN.report({ code: 0, issue: "", excerpt: "fine", clipped: false }));
  assert.equal(panel.runPermissions.count(first.id), 1);
  assert.equal(panel.testPermissions.count(first.id), 1);
  assert.equal(plan()?.allowed, true);
  await panel.onMessage({ type: "forgetTests", chatId: first.id });
  assert.equal(panel.testPermissions.count(first.id), 0);
  assert.equal(plan()?.allowed, true, "forgetting tests leaves commands");
  await panel.onMessage({ type: "forgetRuns", chatId: "another" });
  assert.equal(plan()?.allowed, true);
  await panel.onMessage({ type: "forgetRuns", chatId: first.id });
  assert.equal(plan()?.allowed, false);
  assert.equal(panel.runPermissions.count(first.id), 0);
  // Every revocation of a chat's grants covers commands too.
  panel.runPermissions.remember(first.id, { key: "k", stamp: "s" });
  panel.forgetGrants(first.id);
  assert.equal(panel.runPermissions.count(first.id), 0);
});

test("Forget during a folder wait keeps the one explicit run but cancels the pending repeat grant", async t => {
  const { panel, first, a, fake, plan, live } = await fixture(t);
  panel.runPermissions.remember(first.id, { key: "earlier", stamp: "old" });
  fake.result = { code: 0, issue: "", excerpt: "one", clipped: false };
  let queued;
  await panel.pathLock.withPaths([a], async () => {
    queued = plan().execute(true, live(), always, { approved: true, started() {} });
    await panel.onMessage({ type: "forgetRuns", chatId: first.id });
    assert.equal(panel.runPermissions.count(first.id), 0);
    assert.equal(fake.started.length, 0);
  });
  const result = await /** @type {any} */ (queued);
  assert.ok(!result.failed);
  assert.equal(fake.started.length, 1);
  assert.equal(plan().allowed, false);
  assert.equal(panel.runPermissions.count(first.id), 0);
});

test("A command the runtime can't vouch for is never remembered, whatever the card answer says", async t => {
  const { panel, run, first, fake, plan, live } = await fixture(t);
  fake.repeatable = false;
  fake.result = { code: 0, issue: "", excerpt: "", clipped: false };
  const card = plan();
  assert.ok(card && !card.repeatable && !card.allowed);
  assert.equal((await card.execute(true, live(), always)).failed, RUN.report(fake.result).failed);
  assert.equal(panel.runPermissions.count(first.id), 0);
  assert.equal(plan()?.allowed, false);
  // Even a planted grant can't skip the card for an unrepeatable command.
  const { context, args } = fake.plans.at(-1);
  panel.runPermissions.remember(first.id, runner.commandPlan(context, args));
  assert.equal(plan()?.allowed, false);
  run.approvals.push({ id: "once", name: "run", repeatable: false, command: "npm test", cwd: card.cwd });
  await panel.onMessage({ type: "decide", id: "once", chatId: first.id, decision: "allow", remember: true });
  assert.deepEqual(run.decided, [{ id: "once", decision: "allow", remember: false }]);
});

test("Planning feedback reaches the requesting chat only after its command permission is checked", async t => {
  const { panel, run, first, second, args, fake } = await fixture(t);
  const reasons = /** @type {string[]} */ ([]);
  runner.commandPlan = (_context, _args, explain) => { explain?.("unsaved"); return null; };
  const host = panel.host(run);
  const report = (/** @type {string} */ code) => reasons.push(code);
  assert.equal(host.prepareCommand(second, args, report), null);
  assert.equal(reasons.length, 0);
  assert.equal(host.prepareCommand(first, args, report), null);
  assert.deepEqual(reasons, ["unsaved"]);
  assert.equal(fake.started.length, 0);
  assert.equal(panel.runPermissions.count(first.id), 0);
});

test("Resetting execution settings withdraws only the matching card in every chat", async t => {
  const { panel, run, other } = await fixture(t);
  const cancelled = /** @type {string[]} */ ([]);
  for (const current of [run, other]) {
    current.engine.withdrawExecution = (/** @type {string} */ name) => cancelled.push(current.id + ":" + name);
  }
  panel.resetRuns();
  assert.deepEqual(cancelled, [run.id + ":run", other.id + ":run"]);
  cancelled.length = 0;
  panel.resetTests();
  assert.deepEqual(cancelled, [run.id + ":run_tests", other.id + ":run_tests"]);
});

test("A card is answered only in its own chat, on screen, with allow or decline", async t => {
  const { panel, run, other, first, second } = await fixture(t);
  run.approvals.push({ id: "r1", name: "run", repeatable: true, command: "npm test", cwd: "a", args: {} });
  other.approvals.push({ id: "r2", name: "run", repeatable: true, command: "npm run build", cwd: "b", args: {} });
  await panel.onMessage({ type: "decide", id: "r1", chatId: second.id, decision: "allow", remember: true });
  await panel.onMessage({ type: "decide", id: "r2", chatId: second.id, decision: "allow", remember: true });
  await panel.onMessage({ type: "decide", id: "r1", chatId: first.id, decision: "maybe" });
  assert.deepEqual([run.decided, other.decided], [[], []], "the other chat's card waits for its own chat");
  await panel.onMessage({ type: "decide", id: "r1", chatId: first.id, decision: "allow", remember: true });
  assert.deepEqual(run.decided, [{ id: "r1", decision: "allow", remember: true }]);
  // Each chat shows only its own cards: switching never moves a question, its folder or command.
  assert.deepEqual(panel.approvalCards(first).map((/** @type {any} */ c) => [c.id, c.name, c.cwd, c.command, c.repeatable]),
    [["r1", "run", "a", "npm test", true]]);
  panel.chat = second;
  assert.deepEqual(panel.approvalCards(second).map((/** @type {any} */ c) => [c.id, c.chatId]), [["r2", second.id]]);
  await panel.onMessage({ type: "decide", id: "r2", chatId: second.id, decision: "decline", remember: true });
  assert.deepEqual(other.decided, [{ id: "r2", decision: "decline", remember: true }]);
});

/** The retired `solder.enableRun` as earlier versions may have left it: off, on, malformed, at each scope, and mixed. */
const LEGACY = [{}, { globalValue: false }, { globalValue: true }, { globalValue: "true" }, { globalValue: 0 },
  { workspaceValue: false }, { workspaceValue: true }, { workspaceFolderValue: false }, { workspaceFolderValue: true },
  { globalValue: true, workspaceValue: false, workspaceFolderValue: false }, { globalValue: false, workspaceValue: true, workspaceFolderValue: true }];

test("An interactive, writable Tool chat in a trusted local window is offered run with no setting of its own", async t => {
  const { panel, run, other, plan, fake } = await fixture(t);
  assert.equal(panel.commandsAllowed(run), true);
  assert.equal(panel.createEngine(run).settings().runEnabled, true);
  assert.ok(panel.host(run).prepareCommand(run.chat, { program: "npm", args: ["test"] }));
  for (const k of ["note", "visual", "readOnly", "testsMoved"]) {
    run[k] = true;
    assert.equal(panel.commandsAllowed(run), false, k);
    assert.equal(plan(), null, k);
    // A note, an inspection or a /plan is still offered run (the cached prefix holds; the engine refuses the call);
    // a run whose chat moved folder isn't.
    assert.equal(panel.createEngine(run).settings().runEnabled, k !== "testsMoved", k + ": offered");
    delete run[k];
  }
  run.interactive = false;
  assert.equal(plan(), null);
  run.interactive = true;
  assert.equal(panel.prepareCommand(run, other.chat, { program: "npm", args: ["test"] }), null, "another chat's run");
  panel.runs.delete(run.id);
  assert.equal(plan(), null, "a finished run");
  panel.runs.set(run.id, run);
  // Being offered is never being allowed: every new command still waits for its card, and nothing has started.
  for (const legacy of LEGACY) {
    machine.legacy = legacy;
    const card = plan();
    assert.ok(card && !card.allowed && card.repeatable, JSON.stringify(legacy));
    assert.equal(panel.commandsAllowed(run), true, JSON.stringify(legacy));
  }
  assert.equal(fake.started.length, 0);
  assert.equal(panel.runPermissions.count(run.id), 0);
  assert.deepEqual(machine.writes, [], "the retired setting is never written, nor any other");
});

test("Copy diagnostics reports the prefix a /plan, note or inspection run really sends: run still offered", async t => {
  const { panel, run } = await fixture(t);
  Object.assign(panel, { context: {}, log: { event() {}, recent: () => [] }, terminalShellStatus: () => ({ open: 0, withIntegration: 0 }),
    skillsOffered: () => [], projectOf: () => null });
  Object.assign(panel.tools, { docsState: () => ({ folders: 0, indexed: 0, active: false, available: true }), skills: () => [],
    pruneBackups: () => ({ bytes: 0 }), skillsFolders: () => [], _diagnosticTimes: new Map() });
  /** The tool definitions' line of "the next request as it stands". */
  const toolsLine = () => panel.diagnostics().split("\n").find((/** @type {string} */ l) => l.includes("the tool definitions")) || "";
  /** What the run's own engine offers. */
  const offered = () => panel.createEngine(run).settings().runEnabled;
  const normal = toolsLine();
  assert.ok(normal, "the tool definitions are reported");
  assert.equal(offered(), true);
  for (const k of ["note", "visual", "readOnly"]) {
    run[k] = true;
    assert.equal(offered(), true, k);
    assert.equal(toolsLine(), normal, k + ": the same prefix as a normal turn");
    delete run[k];
  }
  // A run whose chat moved folder isn't offered run: there the report shows the smaller prefix, as the engine sends.
  run.testsMoved = true;
  assert.equal(offered(), false);
  assert.notEqual(toolsLine(), normal, "the report follows what's offered");
  delete run.testsMoved;
  // The same report carries the problems checks' timings (another change in this release), beside the prefix it doesn't move.
  assert.match(panel.diagnostics(), /^Problems checks after saves: none yet$/m);
  panel.tools.timedDiagnostics("typescript", 450, 2000);
  assert.match(panel.diagnostics(), /^Problems checks after saves: typescript 1 check, 0 to the full wait \(0 ms\), first change after 450 ms on average, 450 ms at most$/m);
  assert.equal(toolsLine(), normal, "the timings don't change the reported prefix");
});

test("Unset and enabled execution policies leave every guard in place, whatever the retired setting says", async t => {
  const { panel, run, plan, fake } = await fixture(t);
  const getConfiguration = api.workspace.getConfiguration, settings = panel.settings;
  for (const [label, given] of /** @type {[string, [string, any][]][]} */ ([["unset", []], ["AllowRun 1", [["allowrun", 1]]],
    ["AllowTestRuns 1", [["allowtestruns", 1]]], ["both 1", [["allowrun", 1], ["allowtestruns", 1]]], ["ReadOnly 0", [["readonly", 0], ["allowrun", 1]]]])) {
    for (const legacy of [{}, { globalValue: true }, { workspaceValue: true, workspaceFolderValue: true }]) {
      const at = label + " " + JSON.stringify(legacy);
      const baseline = () => policy.apply(new Map(given), "");
      const blocked = (/** @type {[string, any][]} */ extra) => () => policy.apply(new Map([...given, ...extra]), "");
      baseline();
      machine.legacy = legacy;
      const card = plan();
      assert.ok(card && !card.allowed, at + ": offered, still asking");
      /** @type {[string, () => void, () => void][]} */
      const switches = [
        ["untrusted", () => { api.workspace.isTrusted = false; }, () => { api.workspace.isTrusted = true; }],
        ["remote", () => { api.env.remoteName = "ssh-remote"; }, () => { delete api.env.remoteName; }],
        ["read-only", () => { machine.readOnly = true; }, () => { machine.readOnly = false; }],
        ["ReadOnly 1", blocked([["readonly", 1]]), baseline],
        ["ReadOnly broken", blocked([["readonly", "broken"]]), baseline],
        ["AllowRun 0", blocked([["allowrun", 0]]), baseline],
        ["AllowRun 2", blocked([["allowrun", 2]]), baseline],
        ["AllowRun broken", blocked([["allowrun", "broken"]]), baseline],
        ["AllowTestRuns 0", blocked([["allowtestruns", 0]]), baseline],
        ["AllowTestRuns broken", blocked([["allowtestruns", "broken"]]), baseline],
        ["policy unreadable", () => policy.apply(new Map(given), "policy unavailable"), baseline],
        ["no settings", () => { api.workspace.getConfiguration = () => { throw new Error("unavailable"); }; }, () => { api.workspace.getConfiguration = getConfiguration; }],
        ["another folder set", () => { api.workspace.workspaceFolders = [...api.workspace.workspaceFolders, { uri: uri(os.tmpdir()) }]; },
          () => { api.workspace.workspaceFolders = api.workspace.workspaceFolders.slice(0, 1); }],
        ["new connection", () => { panel._client = {}; }, () => { panel._client = run.route; }],
        ["assist lane", () => { panel.settings = () => ({ model: "model-a", assistModels: ["model-a"], maxRounds: 4, compactAt: 100000 }); },
          () => { panel.settings = settings; }],
        ["not interactive", () => { run.interactive = false; }, () => { run.interactive = true; }],
        ["read-only task", () => { run.readOnly = true; }, () => { delete run.readOnly; }],
        ["moved folder", () => { run.testsMoved = true; }, () => { delete run.testsMoved; }],
      ];
      // An enforced ReadOnly of 0 keeps changes on, so the user's own read-only switch is not theirs to flip there.
      for (const [name, off, on] of switches.filter(([name]) => name !== "read-only" || !given.some(([k]) => k === "readonly"))) {
        off();
        assert.equal(plan(), null, at + ": " + name);
        // A changed connection or an Assist recipient is refused per command (and the engine keeps run off that lane).
        if (name !== "new connection" && name !== "assist lane") assert.equal(panel.commandsAllowed(run), false, at + ": " + name);
        on();
        const again = plan();
        assert.ok(again && !again.allowed, at + ": " + name + " restored");
      }
    }
  }
  assert.equal(fake.started.length, 0);
  assert.equal(panel.runPermissions.count(run.id), 0);
  assert.deepEqual(machine.writes, []);
});

for (const change of ["trust", "workspace", "policy", "tests policy", "broken policy", "unreadable policy", "mode", "connection", "delete", "contents", "switch", "reset", "moved", "stop", "dirty"]) {
  test("A pending command is checked again under the folder lock, before it starts: " + change, async t => {
    const { panel, first, second, a, fake, plan, root } = await fixture(t);
    const card = plan();
    assert.ok(card && !card.allowed);
    fake.result = { code: 0, issue: "", excerpt: "", clipped: false };
    const controller = new AbortController();
    let result;
    await panel.pathLock.withPaths([path.join(a, "package.json")], async () => {
      result = card.execute(true, controller.signal, () => !controller.signal.aborted);
      switch (change) {
        case "trust": api.workspace.isTrusted = false; break;
        case "workspace": api.workspace.workspaceFolders = [{ uri: uri(path.join(root, "b")) }]; break;
        case "policy": policy.apply(new Map([["allowrun", 0]]), ""); break;
        case "tests policy": policy.apply(new Map([["allowtestruns", 0]]), ""); break;
        case "broken policy": policy.apply(new Map([["allowrun", "broken"]]), ""); break;
        case "unreadable policy": policy.apply(new Map(), "policy unavailable"); break;
        case "mode": machine.readOnly = true; break;
        case "connection": panel._client = {}; break;
        case "delete": assert.ok(panel.store.remove(first.id) !== false); break;
        case "contents": fake.version++; break;
        case "switch": panel.chat = second; break;
        case "reset": panel.resetRuns(); break;
        case "moved": panel.runs.get(first.id).testsMoved = true; break;
        case "stop": controller.abort(); break;
        // The fake plan ignores dirty buffers; the real runtime refuses them. Model that by a changed stamp.
        case "dirty": api.workspace.textDocuments = [{ isDirty: true, uri: uri(path.join(a, "package.json")) }]; fake.version++; break;
      }
    });
    const refused = await /** @type {any} */ (result)?.catch((/** @type {Error} */ e) => ({ failed: e.name === "AbortError", output: RUN.changed }));
    assert.ok(refused.failed);
    assert.equal(refused.output, RUN.changed);
    assert.equal(fake.started.length, 0, "nothing started");
    assert.equal(panel.runPermissions.count(first.id), 0);
    assert.equal(panel.runningCommands.size, 0);
  });
}

test("A leftover enableRun appearing or changing while an approved command waits for its folder changes nothing", async t => {
  const { panel, first, a, fake, plan } = await fixture(t);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  for (const legacy of LEGACY) {
    const card = plan();
    assert.ok(card && !card.allowed, JSON.stringify(legacy));
    const controller = new AbortController();
    let result;
    await panel.pathLock.withPaths([path.join(a, "package.json")], async () => {
      result = card.execute(false, controller.signal, () => !controller.signal.aborted, { approved: true, started() {} });
      machine.legacy = legacy;
    });
    assert.deepEqual(await /** @type {any} */ (result), RUN.report(fake.result), JSON.stringify(legacy));
  }
  assert.equal(fake.started.length, LEGACY.length);
  assert.equal(panel.runPermissions.count(first.id), 0, "one-time approvals remember nothing");
  assert.deepEqual(machine.writes, []);
});

test("Only a fresh click survives a chat switch in the folder queue, and Stop or changed inputs still win", async t => {
  const { panel, first, second, a, fake, plan } = await fixture(t);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  for (const why of ["approved", "remembered", "stopped", "changed"]) {
    panel.chat = first;
    const card = plan();
    assert.equal(card.allowed, why === "remembered");
    const controller = new AbortController();
    const count = fake.started.length;
    let started = 0;
    let pending;
    await panel.pathLock.withPaths([a], async () => {
      pending = card.execute(why === "approved", controller.signal, always, {
        approved: why !== "remembered", started: () => ++started,
      });
      panel.chat = second;
      if (why === "stopped") controller.abort();
      if (why === "changed") fake.version++;
      assert.equal(started, 0);
      assert.equal(fake.started.length, count);
    });
    const result = await /** @type {any} */ (pending);
    assert.equal(!!result.failed, why !== "approved", why);
    assert.equal(started, Number(why === "approved"), why);
    assert.equal(fake.started.length, count + started);
    if (why !== "approved") {
      assert.equal(result.output, RUN.changed);
      panel.runPermissions.forget();
    }
  }
  panel.chat = first;
  assert.equal(plan().allowed, false);
});

test("A remembered command asked for offscreen waits for a card in its own chat; a hidden but selected chat goes on", async t => {
  const { panel, first, second, fake, plan, live } = await fixture(t);
  fake.result = { code: 0, issue: "", excerpt: "", clipped: false };
  assert.equal((await plan().execute(true, live(), always)).failed, RUN.report(fake.result).failed);
  assert.equal(plan().allowed, true);
  panel.view = { visible: false };
  assert.equal(plan().allowed, true, "a collapsed side bar keeps the selected chat's exception");
  panel.chat = second;
  const card = plan();
  assert.equal(card.allowed, false);
  assert.equal(panel.runPermissions.count(first.id), 0, "background use revokes the exception");
  assert.equal((await card.execute(false, live(), always)).output, RUN.changed, "and never starts offscreen");
  panel.chat = first;
  assert.equal((await card.execute(false, live(), always)).failed, RUN.report(fake.result).failed);
  assert.equal(plan().allowed, false);
});

test("A stop, time limit or capture problem revokes the exception and never reports success", async t => {
  const { panel, first, fake, plan, live } = await fixture(t);
  for (const issue of ["stopped", "timeout", "limit", "capture", "start"]) {
    fake.result = null;
    const card = plan();
    const running = card.execute(true, live(), always);
    await new Promise(setImmediate);
    assert.equal(panel.runPermissions.count(first.id), 1);
    const outcome = { code: null, issue, excerpt: "", clipped: false };
    fake.finish(outcome);
    assert.deepEqual(await running, RUN.report(outcome));
    assert.equal((await running).failed, true, issue);
    assert.equal(panel.runPermissions.count(first.id), 0, issue);
  }
  // A program's own failure is a result, not a reason to ask again.
  fake.result = { code: 3, issue: "", excerpt: "1 failed", clipped: false };
  await plan().execute(true, live(), always);
  assert.equal(plan().allowed, true);
});

test("Commands in other chats and folders run side by side; Stop and output stay with the chat that started them", async t => {
  const { panel, run, other, first, second, fake, a, b, live } = await fixture(t);
  const stopA = new AbortController();
  const cardA = panel.prepareCommand(run, first, { program: "npm", args: ["run", "build"] });
  const runningA = cardA.execute(false, stopA.signal, () => !stopA.signal.aborted);
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 1);
  assert.equal(panel.runningCommands.has(first.id), true);
  // You move to the other chat: the started command keeps going, and that chat starts its own in folder b.
  panel.chat = second;
  const cardB = panel.prepareCommand(other, second, { program: "npm", args: ["test"] });
  assert.equal(cardB.cwd, b);
  const runningB = cardB.execute(false, live(), always);
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 2, "independent folders don't wait for each other");
  assert.deepEqual(fake.started.map(s => s.plan.cwd), [a, b]);
  // Stop in the first chat ends its command only.
  stopA.abort();
  const resultA = await runningA;
  assert.deepEqual(resultA, RUN.report({ code: null, issue: "stopped", excerpt: "", clipped: false }));
  assert.equal(fake.started[1].signal.aborted, false);
  assert.equal(panel.runningCommands.has(second.id), true);
  fake.finish({ code: 0, issue: "", excerpt: "b only", clipped: false });
  assert.deepEqual(await runningB, RUN.report({ code: 0, issue: "", excerpt: "b only", clipped: false }));
  assert.equal(panel.runningCommands.size, 0);
});

test("A command holds its own folder: writes there wait for it, writes beside it go on", async t => {
  const { panel, run, first, fake, a, live } = await fixture(t);
  for (const dir of ["pkg", "other"]) fs.mkdirSync(path.join(a, dir));
  /** @type {() => void} */
  let release = () => {};
  const edit = panel.pathLock.withPaths([path.join(a, "pkg", "app.js")], () => new Promise(r => { release = () => r(undefined); }));
  const card = panel.prepareCommand(run, first, { program: "npm", args: ["test"], cwd: "pkg" });
  assert.equal(card.cwd, path.join(a, "pkg"));
  const running = card.execute(false, live(), always);
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 0, "an edit in the command's folder goes first");
  release();
  await edit;
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 1);
  let inside = false, beside = false, parent = false;
  await panel.pathLock.withPaths([path.join(a, "other", "notes.md")], () => { beside = true; });
  assert.equal(beside, true, "a sibling folder isn't held");
  const waiting = panel.pathLock.withPaths([path.join(a, "pkg", "dist", "out.js")], () => { inside = true; });
  const enclosing = panel.pathLock.withPaths([a], () => { parent = true; });
  await new Promise(setImmediate);
  assert.deepEqual([inside, parent], [false, false], "inside the folder, and a folder holding it, both wait");
  fake.finish();
  await running;
  await waiting;
  await enclosing;
  assert.deepEqual([inside, parent], [true, true]);
  assert.equal(panel.runningCommands.has(first.id), false);
});

test("Two chats in one repository run in sibling folders together, and a command over both waits", async t => {
  const { root, fake, live, addChat, panel } = await fixture(t);
  for (const dir of ["pkg-a", "pkg-b"]) fs.mkdirSync(path.join(root, dir));
  const one = await addChat(""), two = await addChat(""), three = await addChat("");
  // Each starts while its own chat is selected; switching after the start doesn't stop it.
  panel.chat = one.chat;
  const first = panel.prepareCommand(one, one.chat, { program: "npm", args: ["test"], cwd: "pkg-a" }).execute(false, live(), always);
  await new Promise(setImmediate);
  panel.chat = two.chat;
  const second = panel.prepareCommand(two, two.chat, { program: "npm", args: ["test"], cwd: "pkg-b" }).execute(false, live(), always);
  await new Promise(setImmediate);
  assert.deepEqual(fake.started.map(s => s.plan.cwd), [path.join(root, "pkg-a"), path.join(root, "pkg-b")]);
  panel.chat = three.chat;
  const whole = panel.prepareCommand(three, three.chat, { program: "npm", args: ["run", "lint"] });
  assert.equal(whole.cwd, root);
  const third = whole.execute(false, live(), always);
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 2, "the root overlaps both running folders");
  fake.finish();
  await first;
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 2, "still one running beneath it");
  fake.finish();
  await second;
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 3);
  fake.finish();
  await third;
});

test("A folder reached through a link is held by its real path too", async t => {
  const { panel, run, other, first, fake, a, b, live } = await fixture(t);
  const link = path.join(a, "linked");
  try { fs.symlinkSync(b, link, process.platform === "win32" ? "junction" : "dir"); }
  catch { t.skip("links can't be made here"); return; }
  // The temporary folder itself may have a short Windows name. Take both paths as a real edit does.
  const locks = other.tools.lockPaths("write_file", { path: "app.js" });
  assert.ok(locks.includes(path.join(fs.realpathSync.native(b), "app.js")));
  /** @type {() => void} */
  let release = () => {};
  const edit = panel.pathLock.withPaths(locks, () => new Promise(r => { release = () => r(undefined); }));
  const running = panel.prepareCommand(run, first, { program: "npm", args: ["test"], cwd: "linked" }).execute(false, live(), always);
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 0, "a write under the link's target goes first");
  release();
  await edit;
  await new Promise(setImmediate);
  assert.equal(fake.started.length, 1);
  fake.finish();
  await running;
});

test("A runtime that throws leaves no exception behind", async t => {
  const { panel, first, plan, live } = await fixture(t);
  runner.executeCommand = () => Promise.reject(new Error("spawn failed"));
  await assert.rejects(plan().execute(true, live(), always), /spawn failed/);
  assert.equal(panel.runPermissions.count(first.id), 0);
  assert.equal(panel.runningCommands.size, 0);
  assert.equal(plan()?.allowed, false);
});

test("A setting or policy change stops a running command and revokes every chat's exceptions", async t => {
  const { panel, first, fake, plan, live } = await fixture(t);
  const running = plan().execute(true, live(), always);
  await new Promise(setImmediate);
  assert.equal(panel.runPermissions.count(first.id), 1);
  panel.resetRuns();
  const result = await running;
  assert.equal(result.failed, true);
  assert.deepEqual(result, RUN.report({ code: null, issue: "stopped", excerpt: "", clipped: false }));
  assert.equal(panel.runPermissions.count(first.id), 0);
  assert.equal(plan()?.allowed, false);
  assert.equal(fake.started[0].signal.aborted, true);
});

test("A command's details say what was asked for, where, and whether a remembered approval was used", () => {
  const posted = /** @type {any[]} */ ([]);
  const panel = Object.create(SolderPanel.prototype);
  const ask = (/** @type {boolean} */ repeat) => ({ role: "tool", content: "Exit 1", meta: { name: "run", testStep: "step-" + repeat,
    invocation: { command: "& 'C:\\Program Files\\nodejs\\npm.cmd' test", cwd: "C:\\work\\a b", repeat, kind: "run" } } });
  panel.chat = { id: "c", messages: [ask(false), ask(true)] };
  panel.runs = new Map();
  panel.view = { webview: { postMessage: (/** @type {any} */ message) => posted.push(message) } };
  panel.sendStepOutput("step-false");
  panel.sendStepOutput("step-true");
  assert.match(posted[0].output, /^Command request\nWorking folder\nC:\\work\\a b\nCommand\n& 'C:\\Program Files\\nodejs\\npm\.cmd' test\n\nExit 1$/);
  assert.match(posted[1].output, /^Command request · remembered command\n/);
  assert.doesNotMatch(posted[0].output, /Test request/);
});

const win = process.platform === "win32";

/**
 * The real planner, on stand-ins for dotnet, npm (its batch file, its entry script and the Node.js beside it), python and
 * bash first on its search path. The fixture's recording runtime still starts nothing. @param {any} t
 */
function realPlanner(t) {
  const tools = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-run-tools-")));
  t.after(() => fs.rmSync(tools, { recursive: true, force: true, maxRetries: 5 }));
  for (const name of ["dotnet.exe", "python.exe", "bash.exe", "node.exe", "npm.cmd", path.join("node_modules", "npm", "bin", "npm-cli.js")]) {
    fs.mkdirSync(path.dirname(path.join(tools, name)), { recursive: true });
    fs.writeFileSync(path.join(tools, name), "");
  }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^path$/i.test(name))), PATH: tools };
  runner.commandPlan = (/** @type {any} */ context, /** @type {any} */ args, /** @type {any} */ report) =>
    original.commandPlan({ ...context, env }, args, report);
}

/** Writes `files` into `dir`. @param {string} dir @param {Record<string, string>} files */
function writeAll(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}

/**
 * The commands a scan of names or obj serves, the files each needs, and the folder or file whose read a test makes fail:
 * a file in obj that can't be read, npm's node_modules\.bin or the run folder that can't be opened, or a folder whose
 * real path Windows can't give. A folder that fails holds a program name, which the plan that reads it whole keeps and
 * the other can't.
 * @type {{program:string, args:string[], files:Record<string, string>, fails:string, how:"open"|"read"|"real"}[]}
 */
const SCANNED = [
  { program: "dotnet", args: ["build"], files: { "App.csproj": "<Project />", "obj/Unrelated.targets": "<Project />" }, fails: "obj/Unrelated.targets", how: "read" },
  { program: "npm", args: ["test"], files: { "package.json": JSON.stringify({ scripts: { test: "node test.js" } }), "node_modules/.bin/jest.cmd": "" },
    fails: "node_modules/.bin", how: "open" },
  { program: "python", args: ["test.py"], files: { "test.py": "", "build.cmd": "" }, fails: ".", how: "open" },
  { program: "bash", args: ["run.sh"], files: { "run.sh": "", "build.cmd": "" }, fails: ".", how: "open" },
  { program: "npm", args: ["test"], files: { "package.json": JSON.stringify({ scripts: { test: "node test.js" } }), "node_modules/.bin/jest.cmd": "" },
    fails: "node_modules/.bin", how: "real" },
  { program: "python", args: ["sub/test_x.py"], files: { "sub/test_x.py": "", "sub/build.cmd": "" }, fails: "sub", how: "real" },
];

/**
 * Makes the read `fault` names fail while it is set, and counts the failures. @param {any} t
 * @returns {{fault: {how: string, file: string} | null, hits: number}}
 */
function faults(t) {
  const state = { fault: /** @type {{how: string, file: string} | null} */ (null), hits: 0 };
  const open = fs.opendirSync, read = fs.readFileSync, real = fs.realpathSync.native;
  const hit = (/** @type {string} */ how, /** @type {unknown} */ at) =>
    state.fault?.how === how && typeof at === "string" && !path.relative(at, state.fault.file) && ++state.hits;
  t.mock.method(fs, "opendirSync", (/** @type {any} */ at, /** @type {any[]} */ ...rest) => {
    if (hit("open", at)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return open(at, ...rest);
  });
  t.mock.method(fs, "readFileSync", (/** @type {any} */ at, /** @type {any[]} */ ...rest) => {
    if (hit("read", at)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return read(at, ...rest);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ at, /** @type {any[]} */ ...rest) => {
    if (hit("real", at)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return real(at, ...rest);
  });
  return state;
}

test("Hardening: a click starts a command once when a scan of names or obj could read whole on only one of its two plans, and remembers nothing", { skip: !win && "Needs Windows' program names" }, async t => {
  const { panel, first, a, fake, args, plan, live } = await fixture(t);
  realPlanner(t);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  const state = faults(t);
  for (const scanned of SCANNED) {
    writeAll(a, scanned.files);
    Object.assign(args, { program: scanned.program, args: scanned.args });
    const fault = { how: scanned.how, file: path.join(a, scanned.fails) };
    assert.equal(plan()?.repeatable, true, scanned.program + ": read whole, it could be remembered");
    // The card's plan couldn't read whole, the start's could; then the other way round, with the box to remember ticked
    // on a card that offered it; then neither could.
    for (const [atCard, atStart] of [[true, false], [false, true], [true, true]]) {
      const label = scanned.program + " " + scanned.args.join(" ") + (atCard ? ", unreadable at the card" : "") + (atStart ? ", unreadable at the start" : "");
      state.fault = atCard ? fault : null;
      state.hits = 0;
      const card = plan();
      assert.ok(card && !card.allowed, label);
      assert.equal(card.repeatable, !atCard, label);
      state.fault = atStart ? fault : null;
      const count = fake.started.length;
      const result = await card.execute(true, live(), always, { approved: true, started() {} });
      state.fault = null;
      assert.ok(state.hits > 0, label + ": the failure was reached");
      assert.deepEqual(result, RUN.report(fake.result), label);
      assert.equal(fake.started.length, count + 1, label + ": started once");
      assert.equal(panel.runPermissions.count(first.id), 0, label + ": nothing remembered");
      assert.equal(plan()?.allowed, false, label);
    }
    for (const name of Object.keys(scanned.files)) fs.rmSync(path.join(a, name.split("/")[0]), { recursive: true, force: true });
  }
});

/** Why a test that needs a file held by another process skips where that can't be done. */
const UNHELD = "another process's open with no sharing doesn't stop a read here";

/**
 * Holds `file` open with no sharing from another process, as an editor or a virus scanner may, until the function it
 * gives back lets go. Null where a read still succeeds while it's held, as on GitHub's Windows runners, where it's held
 * against deletes only: the holder has ended by then, and the caller skips.
 * @param {any} t @param {string} file
 */
async function hold(t, file) {
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const holder = require("node:child_process").spawn(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "$f = [IO.File]::Open($env:SOLDER_LOCKED, 'Open', 'Read', 'None'); 'locked'; [void][Console]::In.ReadLine(); $f.Close()"],
  { env: { ...process.env, SOLDER_LOCKED: file }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const exited = new Promise(resolve => holder.on("exit", resolve));
  // Let go of the file whatever happens, and close Node's pipes to the holder: here when the hold has no effect, else by
  // the fixture's clean-up before it removes its folder, or by this test's own.
  const end = async () => {
    holders.delete(end);
    holder.kill();
    await exited;
    holder.stdin.destroy();
    holder.stdout.destroy();
  };
  holders.add(end);
  t.after(end);
  await new Promise((resolve, reject) => {
    holder.stdout.on("data", (/** @type {Buffer} */ data) => String(data).includes("locked") && resolve(undefined));
    holder.on("exit", () => reject(new Error("PowerShell ended before it held the file")));
  });
  let readable = true;
  try {
    fs.readFileSync(file);
  } catch (error) {
    if (/** @type {any} */ (error).code !== "EBUSY") throw error;
    readable = false;
  }
  if (readable) {
    await end();
    return null;
  }
  return async () => {
    holder.stdin.end();
    await exited;
    fs.readFileSync(file);
  };
}

test("Hardening: with an obj file held open by another program only while the card is made, or only after, a click still builds once", { skip: !win && "Needs Windows' file locks" }, async t => {
  const { panel, first, a, fake, args, plan, live } = await fixture(t);
  realPlanner(t);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  writeAll(a, { "App.csproj": "<Project />", "obj/Unrelated.targets": "<Project />" });
  Object.assign(args, { program: "dotnet", args: ["build"] });
  const file = path.join(a, "obj", "Unrelated.targets");
  for (const atCard of [true, false]) {
    let release = atCard ? await hold(t, file) : null;
    if (atCard && !release) return t.skip(UNHELD);
    const card = plan();
    assert.ok(card && !card.allowed);
    assert.equal(card.repeatable, !atCard);
    if (release) { await release(); release = null; } else {
      release = await hold(t, file);
      if (!release) return t.skip(UNHELD);
    }
    const count = fake.started.length;
    const result = await card.execute(true, live(), always, { approved: true, started() {} });
    if (release) await release();
    assert.deepEqual(result, RUN.report(fake.result), "held at the card: " + atCard);
    assert.equal(fake.started.length, count + 1);
    assert.equal(panel.runPermissions.count(first.id), 0);
  }
  assert.equal(plan()?.repeatable, true, "let go of, it can be remembered again");
});

test("Hardening: a click still doesn't start a command whose files, permission or folders changed, or whose names changed where both plans read them whole; a remembered repeat still asks", { skip: !win && "Needs Windows' program names" }, async t => {
  const { panel, first, a, fake, args, plan, live } = await fixture(t);
  realPlanner(t);
  fake.result = { code: 0, issue: "", excerpt: "ok", clipped: false };
  const state = faults(t);
  /**
   * The card's plan, a change before the click, then the click. `atCard` or `atStart` makes `fault` fail on that plan.
   * @param {string} label @param {{how: string, file: string} | null} atCard @param {{how: string, file: string} | null} atStart
   * @param {() => void} change
   */
  const clicked = async (label, atCard, atStart, change) => {
    state.fault = atCard;
    const card = plan();
    assert.ok(card && !card.allowed, label);
    state.fault = atStart;
    change();
    const count = fake.started.length;
    const result = await card.execute(true, live(), always, { approved: true, started() {} });
    state.fault = null;
    assert.equal(result.output, RUN.changed, label);
    assert.equal(fake.started.length, count, label + ": not started");
    assert.equal(panel.runPermissions.count(first.id), 0, label);
  };
  writeAll(a, { "App.csproj": "<Project />", "obj/Unrelated.targets": "<Project />", "obj/App.csproj.nuget.g.props": "<Project />" });
  Object.assign(args, { program: "dotnet", args: ["build"] });
  const unrelated = { how: "read", file: path.join(a, "obj", "Unrelated.targets") };
  // A project file that changed, the card's obj file unreadable at either plan.
  let edits = 0;
  for (const [atCard, atStart] of [[unrelated, null], [null, unrelated]]) {
    await clicked("dotnet build, App.csproj changed", atCard, atStart, () => fs.writeFileSync(path.join(a, "App.csproj"), "<Project /><!-- " + ++edits + " -->"));
  }
  // An obj import both plans read, changed, while another can't be read at the start.
  await clicked("dotnet build, an import read on both changed", null, unrelated,
    () => fs.writeFileSync(path.join(a, "obj", "App.csproj.nuget.g.props"), "<Project><Import Project=\"x\" /></Project>"));
  // A new import in an obj both plans listed whole.
  await clicked("dotnet build, an import added", null, unrelated, () => fs.writeFileSync(path.join(a, "obj", "App.csproj.x.targets"), "<Project />"));
  // Read-only mode turned on: no command may start.
  await clicked("dotnet build, read-only", unrelated, null, () => { machine.readOnly = true; });
  assert.equal(plan(), null);
  machine.readOnly = false;

  // A folder before a "..", swapped for a junction, the run folder unreadable at either plan.
  writeAll(a, { "run.sh": "", "sub/keep.txt": "", "other/keep.txt": "" });
  Object.assign(args, { program: "bash", args: ["sub/../run.sh"] });
  const runFolder = { how: "open", file: a };
  for (const [atCard, atStart] of [[runFolder, null], [null, runFolder]]) {
    await clicked("bash sub/../run.sh, sub swapped for a junction", atCard, atStart, () => {
      fs.rmSync(path.join(a, "sub"), { recursive: true });
      fs.symlinkSync(path.join(a, "other"), path.join(a, "sub"), "junction");
    });
    fs.unlinkSync(path.join(a, "sub"));
    writeAll(a, { "sub/keep.txt": "" });
  }

  // A program name added to the run folder, which both plans read whole, while npm's node_modules\.bin can't be read at
  // the start; and a module beside a Python script, both plans reading whole.
  writeAll(a, { "package.json": JSON.stringify({ scripts: { test: "node test.js" } }), "node_modules/.bin/keep.txt": "", "test.py": "" });
  Object.assign(args, { program: "npm", args: ["test"] });
  const bin = { how: "open", file: path.join(a, "node_modules", ".bin") };
  await clicked("npm test, node.cmd added", null, bin, () => fs.writeFileSync(path.join(a, "node.cmd"), ""));
  fs.rmSync(path.join(a, "node.cmd"));
  Object.assign(args, { program: "python", args: ["test.py"] });
  await clicked("python test.py, json.py added", null, null, () => fs.writeFileSync(path.join(a, "json.py"), ""));
  fs.rmSync(path.join(a, "json.py"));

  // A remembered npm test whose node_modules\.bin can't be read at the start doesn't start, and the next asks.
  Object.assign(args, { program: "npm", args: ["test"] });
  assert.deepEqual(await plan().execute(true, live(), always, { approved: true, started() {} }), RUN.report(fake.result));
  assert.equal(panel.runPermissions.count(first.id), 1);
  const repeat = plan();
  assert.equal(repeat.allowed, true);
  state.fault = bin;
  const count = fake.started.length;
  assert.equal((await repeat.execute(false, live(), always, { approved: false, started() {} })).output, RUN.changed);
  assert.equal(fake.started.length, count);
  const asks = plan();
  state.fault = null;
  assert.ok(asks && !asks.allowed && !asks.repeatable);
});
