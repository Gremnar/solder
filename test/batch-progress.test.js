// @ts-check
"use strict";
// Focused behavior tests for live per-tool batch progress (Tool & Assist lanes, out-of-order completion,
// equal names, subfolder AGENTS.md ordering, Stop/error/skip truthfulness, cross-chat independence, and persistence).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));

/** @type {string} */
let activeWs = "";
const vscodeStub = /** @type {any} */ ({
  ConfigurationTarget: { Global: 1 },
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  StatusBarAlignment: { Right: 2 },
  Uri: { file: (/** @type {string} */ fsPath) => ({ scheme: "file", fsPath, toString: () => "file://" + fsPath }) },
  RelativePattern: class RelativePattern { constructor(/** @type {any} */ base, /** @type {string} */ pattern) { this.base = base; this.pattern = pattern; } },
  languages: { onDidChangeDiagnostics: () => ({ dispose() {} }), getDiagnostics: () => [] },
  commands: { executeCommand: async () => [] },
  window: {
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    visibleTextEditors: [],
    activeTextEditor: undefined,
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeWindowState: () => ({ dispose() {} }),
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
  },
  workspace: {
    isTrusted: true,
    get workspaceFolders() { return activeWs ? [{ uri: { scheme: "file", fsPath: activeWs }, name: path.basename(activeWs), index: 0 }] : []; },
    textDocuments: [],
    fs: {
      stat: async (/** @type {{fsPath: string}} */ uri) => {
        const st = await fs.promises.stat(uri.fsPath);
        return { type: st.isDirectory() ? 2 : 1, size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs };
      },
    },
    openTextDocument: async (/** @type {{fsPath: string}} */ uri) => {
      const text = await fs.promises.readFile(uri.fsPath, "utf8");
      const lines = text.split(/\r?\n/);
      return {
        uri, isDirty: false, isClosed: false, version: 1,
        lineCount: lines.length,
        lineAt: (/** @type {number} */ i) => ({ text: lines[i] || "" }),
        getText: () => text,
      };
    },
    findFiles: async () => [],
    getConfiguration: () => ({
      inspect: () => ({ defaultValue: "", globalValue: undefined }),
      get: (/** @type {string} */ _k, /** @type {any} */ d) => d,
      update: async () => {},
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
});

const origLoad = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? vscodeStub : origLoad.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
const { Engine } = require("../src/engine.js");
const { WorkspaceTools } = require("../src/tools.js");
const { RunRegistry, PathLock } = require("../src/runs.js");
const { Log } = require("../src/log.js");
const { ChatStore } = require("../src/store.js");
Module._load = origLoad;

const gate = () => { /** @type {() => void} */ let resolve = () => {}; const promise = new Promise((r) => { resolve = () => r(undefined); }); return { promise, resolve }; };
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
async function until(/** @type {() => any} */ fn, ms = 4000, step = 15) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await sleep(step);
  }
  return fn();
}

/** @param {string} root @param {{assist?: boolean, realStore?: boolean}} [opts] */
function makeHarness(root, opts = {}) {
  activeWs = root;
  const gs = path.join(root, ".gs-" + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(gs, { recursive: true });
  /** @type {string[]} */
  const logs = [];
  /** @type {any[]} */
  const posted = [];
  let saveCount = 0;
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: gs }, subscriptions: [] }));
  const chat = Object.assign(Engine.newChat(), { model: opts.assist ? "model-assist" : "model-a", title: "Batch", titleSource: "user" });
  const realStore = opts.realStore ? new ChatStore(gs, { homes: () => [root], homeOf: () => root }) : null;
  const store = realStore ? Object.assign(realStore, {
    save: async (/** @type {any} */ c, /** @type {any} */ o) => { saveCount++; return ChatStore.prototype.save.call(realStore, c, o); },
  }) : {
    removed: new Set(), known: new Set(),
    save: async () => { saveCount++; },
    held: () => chat,
    batchAlive: () => false,
  };
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    context: { globalStorageUri: { fsPath: gs }, extensionUri: { fsPath: path.resolve(__dirname, "..") } },
    log: new Log({ appendLine: (/** @type {string} */ l) => logs.push(l) }),
    tools,
    store,
    runs: new RunRegistry(),
    pathLock: new PathLock(),
    errors: new Map(),
    lastAnswers: new Map(),
    unreadChats: new Map(),
    awayDone: [],
    compactHolds: new Map(),
    drafts: new Map(),
    draftReceipts: new Map(),
    noteReceipts: new Map(),
    submitting: new Set(),
    editing: new Set(),
    childRuns: new Map(),
    chat,
    _chat: chat,
    models: [{ id: "model-a", name: "Model A" }, { id: "model-assist", name: "Model Assist" }],
    projects: { has: () => false, paths: () => [] },
    projectNames: new Map(),
    knowledge: { pending: new Map(), memory: null },
    preview: { onFileChanged: async () => false, currentInfo: () => null },
    setup: { view: null },
    settingsScreen: { view: null },
    projectsView: null,
    _itemsGen: 0,
    _itemsCache: { key: "", items: [] },
    _postedItems: null,
    _itemsExtra: 0,
    view: { visible: true, webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); return Promise.resolve(true); } } },
    tryPost: (/** @type {any} */ _v, /** @type {any} */ m) => { posted.push(m); return Promise.resolve(true); },
    updateStatusBar() {},
    notifyAway() {},
    scopedChats: () => [],
    elsewhere: () => [],
    pet: () => ({ on: false, pet: "bit", corner: false }),
    inlineAttachments: () => new Set(),
    composerVersion: () => "v1",
    settings: () => ({
      model: "model-a", modelLocked: false, effortLocked: false, effort: "medium",
      compactAt: 100000, maxRounds: 0, assistMaxRounds: 10,
      assistModels: opts.assist ? ["model-assist"] : [], toolModels: "",
      readOnly: false, cacheDiscount: "off", allowDelegate: false,
    }),
    recipientModel: (/** @type {any} */ c, /** @type {any} */ s) => c.model || s.model,
    countsTowardCap: (/** @type {any} */ _c, /** @type {string} */ m) => m !== "model-assist",
    toolsFor: (/** @type {any} */ c) => tools.forChat(c),
    promptContext: () => ({ workspace: root, folders: [root], instructions: [], rules: "", docs: [], skills: [], skillsFolder: "" }),
    testsOffered: () => false,
    commandsOffered: () => false,
    _removeAwayDone() {},
    _clearLiveTimer() {},
    _resetPostedLive() {},
    _resetRunLive(/** @type {any} */ r) { r.live = ""; },
  });
  return { panel, chat, tools, logs, posted, getSaves: () => saveCount, realStore };
}

test("Tool lane batch shows per-tool start, independent out-of-order completion and errors while slow sibling is held, preserving wire order, fold/reload and minimal saves", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-tool-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  fs.mkdirSync(path.join(root, "a"), { recursive: true });
  fs.mkdirSync(path.join(root, "b"), { recursive: true });
  fs.writeFileSync(path.join(root, "a", "index.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, "b", "index.js"), "export const b = 2;\n");

  const { panel, chat, tools, logs, posted, getSaves, realStore } = makeHarness(root, { realStore: true });
  const findStarted = gate(), findRelease = gate();
  const aGate = gate();
  const childTools = tools.forChat(chat);
  const origRun = childTools.run.bind(childTools);
  childTools.run = async (name, args, ctx) => {
    if (name === "find_files") { findStarted.resolve(); await findRelease.promise; }
    if (name === "read_file" && args.path === "a/index.js") await aGate.promise;
    return origRun(name, args, ctx);
  };
  panel.toolsFor = () => childTools;

  let turn = 0;
  panel.replyFor = async () => {
    turn++;
    if (turn === 1) {
      return {
        content: "",
        calls: [
          { id: "c1", name: "find_files", arguments: JSON.stringify({ glob: "**/*.js" }) },
          { id: "c2", name: "read_file", arguments: JSON.stringify({ path: "a/index.js" }) },
          { id: "c3", name: "read_file", arguments: JSON.stringify({ path: "b/index.js" }) },
          { id: "c4", name: "read_file", arguments: JSON.stringify({ path: "missing.js" }) },
        ],
        finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 10,
      };
    }
    return { content: "All checked.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 10 };
  };

  const run = panel.beginRun(chat, { tools: childTools });
  const exec = panel.executeRun(run, () => run.engine.ask(chat, "Check files"));
  await findStarted.promise;

  // Phase 1: c3 (b/index.js) and c4 (missing.js) finish while c1 (find_files) and c2 (a/index.js) are still running.
  const phase1 = await until(() => {
    const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    return steps.length === 4 && !steps[2].pending && !steps[3].pending ? steps : null;
  });
  assert.ok(phase1, "fast siblings settle while slow siblings remain running");
  assert.deepEqual(phase1.map((/** @type {any} */ s) => s.id), ["c1", "c2", "c3", "c4"], "stable authored order");
  assert.equal(phase1[0].pending, true);
  assert.equal(phase1[0].running, true, "slow find_files keeps spinner");
  assert.equal(phase1[1].pending, true);
  assert.equal(phase1[1].running, true, "held a/index.js keeps spinner simultaneously");
  assert.equal(phase1[2].pending, false);
  assert.equal(phase1[2].failed, false);
  assert.match(phase1[2].summary, /Read b\/index\.js/);
  assert.equal(phase1[3].pending, false);
  assert.equal(phase1[3].failed, true, "missing file immediately shows real error");
  assert.match(phase1[3].summary, /missing\.js/);

  // Clicking a completed sibling before the batch ends serves its output immediately.
  panel.sendStepOutput("c3");
  const liveOut = posted.findLast((m) => m.type === "stepOutput" && m.id === "c3");
  assert.match(liveOut?.output || "", /export const b = 2/);

  // No repeated persistence while reads complete in-flight (only ask + beginBatch so far).
  const savesMid = getSaves();
  assert.equal(savesMid, 2, "no per-read disk saves mid-batch");

  // Phase 2: release a/index.js while find_files is STILL held -> c2 completes independently.
  aGate.resolve();
  const phase2 = await until(() => {
    const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    return !steps[1].pending ? steps : null;
  });
  assert.equal(phase2[0].pending, true);
  assert.equal(phase2[0].running, true, "find_files still spinning");
  assert.equal(phase2[1].pending, false);
  assert.equal(phase2[1].failed, false);
  assert.match(phase2[1].summary, /Read a\/index\.js/);
  // Output channel log count matches exactly the 3 finished tools (no extra log traffic).
  assert.equal(logs.filter((l) => / tool /.test(l)).length, 3);

  // Release find_files and finish turn.
  findRelease.resolve();
  await exec;

  // Authored result order in persisted chat.messages is strictly preserved.
  const toolMsgs = chat.messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["c1", "c2", "c3", "c4"]);
  assert.equal(logs.filter((l) => / tool /.test(l)).length, 4, "one ran log line per tool");

  // Folded turn and reloaded chat preserve summaries, failures, and durations.
  const fold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
  assert.ok(fold);
  assert.equal(fold.steps, 4);
  assert.equal(fold.failed, 1);
  const reloaded = /** @type {any} */ (realStore).load(chat.id);
  panel.chat = reloaded;
  panel._itemsGen++;
  const reloadFold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
  assert.equal(reloadFold.steps, 4);
  assert.equal(reloadFold.failed, 1);
  assert.deepEqual(reloadFold.items.filter((/** @type {any} */ i) => i.kind === "step").map((/** @type {any} */ s) => s.id), ["c1", "c2", "c3", "c4"]);
});

test("parallel read_file calls finish independently when no subfolder AGENTS.md exists, and still preserve rule ordering when one does", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-rules-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  fs.mkdirSync(path.join(root, "plain"), { recursive: true });
  fs.mkdirSync(path.join(root, "ruled"), { recursive: true });
  fs.writeFileSync(path.join(root, "plain", "slow.js"), "const s = 1;\n");
  fs.writeFileSync(path.join(root, "plain", "fast.js"), "const f = 2;\n");
  fs.writeFileSync(path.join(root, "ruled", "first.js"), "const r1 = 1;\n");
  fs.writeFileSync(path.join(root, "ruled", "second.js"), "const r2 = 2;\n");
  fs.writeFileSync(path.join(root, "ruled", "AGENTS.md"), "Always keep rule on first read.\n");

  // Part A: no subfolder rules -> fast.js completes immediately while slow.js is held, with true short ms.
  {
    const { panel, chat, tools } = makeHarness(root);
    const slowHit = gate(), slowRelease = gate();
    const childTools = tools.forChat(chat);
    const origRead = childTools.readResolved.bind(childTools);
    childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
      if (file.shown === "plain/slow.js") { slowHit.resolve(); await slowRelease.promise; }
      return origRead(file, args, c, signal, bytes, ctx);
    };
    panel.toolsFor = () => childTools;
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        { id: "p1", name: "read_file", arguments: JSON.stringify({ path: "plain/slow.js" }) },
        { id: "p2", name: "read_file", arguments: JSON.stringify({ path: "plain/fast.js" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5,
    } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, ms: 5 };

    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read plain files"));
    await slowHit.promise;
    const mid = await until(() => {
      const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
      return steps.length === 2 && !steps[1].pending ? steps : null;
    });
    assert.ok(mid, "plain/fast.js completes while plain/slow.js is still held");
    assert.equal(mid[0].pending, true);
    assert.equal(mid[0].running, true);
    assert.equal(mid[1].pending, false);
    assert.equal(mid[1].failed, false);
    await sleep(120);
    slowRelease.resolve();
    await exec;
    const [m1, m2] = chat.messages.filter((m) => m.role === "tool");
    assert.ok((m1.meta.ms || 0) >= 100 && (m2.meta.ms || 0) < (m1.meta.ms || 0), "fast read keeps its real shorter duration");
  }

  // Part B: subfolder AGENTS.md present -> first.js still claims the rule even when second.js opens first.
  {
    const { panel, chat, tools } = makeHarness(root);
    const secondOpened = gate();
    const origOpen = vscodeStub.workspace.openTextDocument;
    t.mock.method(vscodeStub.workspace, "openTextDocument", async (/** @type {any} */ uri) => {
      if (String(uri.fsPath).endsWith("first.js")) await secondOpened.promise;
      const doc = await origOpen(uri);
      if (String(uri.fsPath).endsWith("second.js")) secondOpened.resolve();
      return doc;
    });
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        { id: "r1", name: "read_file", arguments: JSON.stringify({ path: "ruled/first.js" }) },
        { id: "r2", name: "read_file", arguments: JSON.stringify({ path: "ruled/second.js" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5,
    } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, ms: 5 };

    const run = panel.beginRun(chat);
    await panel.executeRun(run, () => run.engine.ask(chat, "Read ruled files"));
    const [m1, m2] = chat.messages.filter((m) => m.role === "tool");
    assert.match(m1.content, /Always keep rule on first read\./, "first read in request order owns subfolder AGENTS.md");
    assert.doesNotMatch(m2.content, /Always keep rule on first read\./, "second read does not duplicate AGENTS.md");
  }
});

test("Assist lane staggered batch shows independent completion while slow sibling is held", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-assist-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  fs.writeFileSync(path.join(root, "one.js"), "export const one = 1;\n");
  fs.writeFileSync(path.join(root, "two.js"), "export const two = 2;\n");

  const { panel, chat, tools } = makeHarness(root, { assist: true });
  const findStarted = gate(), findRelease = gate();
  const childTools = tools.forChat(chat);
  const origRun = childTools.run.bind(childTools);
  childTools.run = async (name, args, ctx) => {
    if (name === "find_files") { findStarted.resolve(); await findRelease.promise; }
    return origRun(name, args, ctx);
  };
  panel.toolsFor = () => childTools;

  let turn = 0;
  panel.replyFor = async (_run, req) => {
    turn++;
    if (turn === 1) {
      const body = 'Inspecting files.\n```tool\n[{"tool":"find_files","glob":"**/*.js"},{"tool":"read_file","path":"one.js"},{"tool":"read_file","path":"two.js"}]\n```';
      req.onText?.(body);
      return { content: body, calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 10 };
    }
    req.onText?.("Assist complete.");
    return { content: "Assist complete.", calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 5 }, ms: 10 };
  };

  const run = panel.beginRun(chat, { tools: childTools, counted: false });
  const exec = panel.executeRun(run, () => run.engine.ask(chat, "Check on Assist"));
  await findStarted.promise;

  const mid = await until(() => {
    const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    return steps.length === 3 && !steps[1].pending && !steps[2].pending ? steps : null;
  });
  assert.ok(mid, "Assist fast reads settle while find_files is held");
  assert.equal(mid[0].pending, true);
  assert.equal(mid[0].running, true);
  assert.equal(mid[1].pending, false);
  assert.equal(mid[1].failed, false);
  assert.equal(mid[2].pending, false);
  assert.equal(mid[2].failed, false);

  findRelease.resolve();
  await exec;
  assert.equal(chat.messages.filter((m) => m.role === "tool").length, 3);
});

test("Stop, approval decline/skip never show false success, and background chat batches stay isolated from viewed chat", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-stop-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  fs.writeFileSync(path.join(root, "fast.js"), "export const f = 1;\n");
  fs.writeFileSync(path.join(root, "slow.js"), "export const s = 2;\n");

  // 1. Stop mid-batch: completed sibling keeps ok; running siblings become stopped (never ok); unstarted repeat/later call becomes skipped.
  {
    const { panel, chat, tools, posted } = makeHarness(root);
    const findStarted = gate(), neverResolve = gate();
    const childTools = tools.forChat(chat);
    const origRun = childTools.run.bind(childTools);
    childTools.run = async (name, args, ctx) => {
      if (name === "find_files") { findStarted.resolve(); await neverResolve.promise; }
      if (name === "read_file" && args.path === "slow.js") await neverResolve.promise;
      return origRun(name, args, ctx);
    };
    panel.toolsFor = () => childTools;

    const observedStates = /** @type {Map<string, any[]>} */ (new Map());
    const origPost = panel.tryPost;
    panel.tryPost = (_v, m) => {
      if (m.type === "state" && Array.isArray(m.chat?.items)) {
        for (const it of m.chat.items) {
          if (it.kind === "step") (observedStates.get(it.id) ?? observedStates.set(it.id, []).get(it.id)).push({ pending: it.pending, running: it.running, failed: it.failed, runOutcome: it.runOutcome });
        }
      }
      return origPost(_v, m);
    };

    panel.replyFor = async () => ({
      content: "",
      calls: [
        { id: "s1", name: "find_files", arguments: JSON.stringify({ glob: "**/*.js" }) },
        { id: "s2", name: "read_file", arguments: JSON.stringify({ path: "fast.js" }) },
        { id: "s3", name: "read_file", arguments: JSON.stringify({ path: "slow.js" }) },
        // Duplicate of s2 breaks startAhead so s4 stays unstarted until wire turn -> skipped on Stop.
        { id: "s4", name: "read_file", arguments: JSON.stringify({ path: "fast.js" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5,
    });

    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Run and stop"));
    await findStarted.promise;
    await until(() => {
      const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
      return steps.length === 4 && !steps[1].pending && steps[0].running && steps[2].running && !steps[3].running;
    });
    run.engine.stop();
    await exec;

    // Stopped (s1, s3) and skipped (s4) NEVER appeared as pending:false, failed:false!
    for (const id of ["s1", "s3", "s4"]) {
      const history = observedStates.get(id) || [];
      assert.equal(history.some((h) => !h.pending && !h.failed), false, `${id} never showed false success`);
    }
    const fold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
    const finalSteps = fold.items.filter((/** @type {any} */ i) => i.kind === "step");
    assert.equal(finalSteps[0].runOutcome, "stopped");
    assert.equal(finalSteps[1].failed, false, "already-completed sibling kept truthful ok");
    assert.equal(finalSteps[2].runOutcome, "stopped");
    assert.equal(finalSteps[3].runOutcome, "skipped");
  }

  // 1b. Approval-gated call: sibling after it stays waiting (no synthetic progress), decline marks declined + skipped (never ok).
  {
    const { panel, chat, tools, posted } = makeHarness(root);
    const outside = path.join(os.tmpdir(), "solder-bp-outside-" + Date.now().toString(36) + ".txt");
    fs.writeFileSync(outside, "outside\n");
    t.after(() => fs.rmSync(outside, { force: true }));
    const childTools = tools.forChat(chat);
    panel.toolsFor = () => childTools;

    const observed = /** @type {Map<string, any[]>} */ (new Map());
    const origPost = panel.tryPost;
    panel.tryPost = (_v, m) => {
      if (m.type === "state" && Array.isArray(m.chat?.items)) {
        for (const it of m.chat.items) {
          if (it.kind === "step") (observed.get(it.id) ?? observed.set(it.id, []).get(it.id)).push({ pending: it.pending, running: it.running, failed: it.failed });
        }
      }
      return origPost(_v, m);
    };

    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        { id: "a1", name: "read_file", arguments: JSON.stringify({ path: outside }) },
        { id: "a2", name: "read_file", arguments: JSON.stringify({ path: "fast.js" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5,
    } : { content: "Understood.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, ms: 5 };

    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read outside"));
    await until(() => run.approvals.length === 1);
    const mid = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    assert.equal(mid[0].pending, true);
    assert.equal(mid[0].running, false, "approval-gated call is not running before decision");
    assert.equal(mid[1].pending, true);
    assert.equal(mid[1].running, false, "later sibling stays waiting behind approval");
    run.engine.decide(run.approvals[0].id, { decision: "decline" });
    await exec;

    for (const id of ["a1", "a2"]) {
      assert.equal((observed.get(id) || []).some((h) => !h.pending && !h.failed), false, `${id} never showed false success`);
    }
    const fold = panel.items().items.find((/** @type {any} */ i) => i.kind === "fold");
    const finalSteps = fold.items.filter((/** @type {any} */ i) => i.kind === "step");
    assert.equal(finalSteps[0].runOutcome, "declined");
    assert.equal(finalSteps[1].runOutcome, "skipped");
  }

  // 2. Cross-chat independence: background chat batch never posts to viewed chat or bleeds steps/drafts.
  {
    const { panel, chat: chatA, tools, posted } = makeHarness(root);
    const chatB = Object.assign(Engine.newChat(), { model: "model-a", title: "Background B", titleSource: "user" });
    panel.drafts.set(chatA.id, [{ id: "d1", kind: "paste", name: "keep.txt", lines: 1, text: "draft" }]);
    const bHold = gate(), bRelease = gate();
    const bTools = tools.forChat(chatB);
    const origRun = bTools.run.bind(bTools);
    bTools.run = async (name, args, ctx) => {
      if (name === "find_files") { bHold.resolve(); await bRelease.promise; }
      return origRun(name, args, ctx);
    };
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        { id: "b1", name: "find_files", arguments: JSON.stringify({ glob: "**/*.js" }) },
        { id: "b2", name: "read_file", arguments: JSON.stringify({ path: "fast.js" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5,
    } : { content: "B done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 50, completion_tokens: 5 }, ms: 5 };

    const runB = panel.beginRun(chatB, { tools: bTools });
    const execB = panel.executeRun(runB, () => runB.engine.ask(chatB, "Bg work"));
    await bHold.promise;
    await sleep(40);
    const postsBeforeSwitch = posted.length;
    // Wait for b2 to complete in background while viewing chatA.
    await until(() => runB.steps.get("b2")?.status === "done");
    await sleep(30);
    assert.equal(posted.length, postsBeforeSwitch, "background tool progress causes zero redraw posts to viewed chat A");
    assert.deepEqual(panel.items().items, [], "viewed chat A has zero step bleed");
    assert.equal(panel.drafts.get(chatA.id)?.length, 1, "viewed chat A draft untouched");

    // Switching to chatB immediately renders b1 running and b2 done.
    panel.chat = chatB;
    const bSteps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    assert.equal(bSteps[0].running, true);
    assert.equal(bSteps[1].pending, false);
    assert.equal(bSteps[1].failed, false);

    bRelease.resolve();
    await execB;
  }
});

test("budget-uncertain parallel reads withhold premature green checks and file output until known to fit, then commit accurately", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-budget-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const body = Array.from({ length: 1000 }, (_, i) => `LINE_${String(i + 1).padStart(4, "0")}_ABCDEFGHIJKLMNOPQ`).join("\n");
  for (let k = 1; k <= 6; k++) fs.writeFileSync(path.join(root, `f${k}.txt`), `FILE_${k}_MARKER\n` + body);
  fs.writeFileSync(path.join(root, "tiny.txt"), "tiny\n");

  // 1. Six ~30k reads with cacheDiscount off (110k batch limit), first held -> rows 2-4 settle as known fits,
  //    rows 5-6 stay pending without premature green checkmarks or expandable file output, then settle to Not run.
  {
    const { panel, chat, tools, posted } = makeHarness(root);
    const f1Hit = gate(), f1Release = gate();
    let othersDone = 0;
    const childTools = tools.forChat(chat);
    const origRead = childTools.readResolved.bind(childTools);
    childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
      if (file.shown === "f1.txt") { f1Hit.resolve(); await f1Release.promise; }
      const r = await origRead(file, args, c, signal, bytes, ctx);
      if (file.shown !== "f1.txt") othersDone++;
      return r;
    };
    panel.toolsFor = () => childTools;
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [1, 2, 3, 4, 5, 6].map((k) => ({ id: "r" + k, name: "read_file", arguments: JSON.stringify({ path: `f${k}.txt` }) })),
      finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 10,
    } : { content: "Budget checked.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 10 };

    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read 6 large files"));
    await f1Hit.promise;
    await until(() => othersDone === 5);
    await sleep(40);

    const mid = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    assert.equal(mid.length, 6);
    assert.equal(mid[0].pending, true);
    assert.equal(mid[0].running, true, "held first read keeps spinner");
    for (const idx of [1, 2, 3]) {
      assert.equal(mid[idx].pending, false, `known-fit row ${idx + 1} settles early`);
      assert.equal(mid[idx].failed, false);
      assert.equal(mid[idx].hasOutput, true);
    }
    for (const idx of [4, 5]) {
      assert.equal(mid[idx].pending, true, `budget-uncertain row ${idx + 1} withholds premature checkmark`);
      assert.equal(mid[idx].running, false, `finished uncertain row ${idx + 1} does not spin forever`);
      assert.ok(!mid[idx].hasOutput, `uncertain row ${idx + 1} does not expose expandable file output`);
    }
    // Even direct sendStepOutput for uncertain r5 returns empty (no leaked provisional file text).
    panel.sendStepOutput("r5");
    assert.equal(posted.findLast((m) => m.type === "stepOutput" && m.id === "r5")?.output, "");

    f1Release.resolve();
    await exec;

    const msgs = chat.messages.filter((m) => m.role === "tool");
    assert.deepEqual(msgs.map((m) => m.tool_call_id), ["r1", "r2", "r3", "r4", "r5", "r6"]);
    assert.equal(msgs[4].meta.failed, true);
    assert.match(msgs[4].meta.summary, /^Not run: read_file f5\.txt$/);
    assert.match(msgs[4].content, /size limit for one step/);
    assert.equal(msgs[5].meta.failed, true);
    assert.match(msgs[5].meta.summary, /^Not run: read_file f6\.txt$/);
    panel.sendStepOutput("r5");
    const finalOut = posted.findLast((m) => m.type === "stepOutput" && m.id === "r5")?.output || "";
    assert.match(finalOut, /size limit for one step/);
    assert.doesNotMatch(finalOut, /FILE_5_MARKER/);
  }

  // 2. Previously uncertain row promotes immediately once an earlier sibling finishes small while another stays held.
  {
    const { panel, chat, tools } = makeHarness(root);
    const f2Hit = gate(), f2Release = gate(), tinyRelease = gate();
    let tailDone = 0;
    const childTools = tools.forChat(chat);
    const origRead = childTools.readResolved.bind(childTools);
    childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
      if (file.shown === "f1.txt") await tinyRelease.promise;
      if (file.shown === "f2.txt") { f2Hit.resolve(); await f2Release.promise; }
      const r = await origRead(file, args, c, signal, bytes, ctx);
      if (file.shown === "f3.txt" || file.shown === "f4.txt" || file.shown === "f5.txt") tailDone++;
      return r;
    };
    panel.toolsFor = () => childTools;
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        // Narrow 1-line read of a 28 KB file: upper bound stays conservative until it finishes small (narrow reads can contain long lines).
        { id: "p1", name: "read_file", arguments: JSON.stringify({ path: "f1.txt", start_line: 1, end_line: 1 }) },
        { id: "p2", name: "read_file", arguments: JSON.stringify({ path: "f2.txt" }) },
        { id: "p3", name: "read_file", arguments: JSON.stringify({ path: "f3.txt" }) },
        { id: "p4", name: "read_file", arguments: JSON.stringify({ path: "f4.txt" }) },
        { id: "p5", name: "read_file", arguments: JSON.stringify({ path: "f5.txt" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 10,
    } : { content: "Promoted.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 10 };

    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Promote on small first read"));
    await f2Hit.promise;
    await until(() => tailDone === 3);
    await sleep(30);
    // While both p1 (28 KB file) and p2 (28 KB file) are held, worst(p5) = 31024 + 31024 + 30037 + 30037 > 110000 -> p5 held.
    let mid = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    assert.equal(mid[4].pending, true, "p5 held while both p1 and p2 have large upper bounds");

    // Releasing p1 (1-line read, ~20 chars) while p2 stays held makes worst(p5) < 110000 -> p5 promotes!
    tinyRelease.resolve();
    const promoted = await until(() => {
      const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
      return steps[1].pending && !steps[4].pending ? steps : null;
    });
    assert.ok(promoted, "p5 promotes to green check once p1 resolves small even while p2 stays held");
    assert.equal(promoted[4].failed, false);

    f2Release.resolve();
    await exec;
  }
});

test("8-call parallel read_file batch emits live checkmarks for #4..#8 before #1..#3 finish without reverting to waiting, decouples subfolder AGENTS.md ordering, and uses async preflight", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-8call-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const deep = path.join(root, "a", "b", "c", "d");
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(root, "a", "b", "AGENTS.md"), "Subfolder rule for batch.\n");
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(deep, `f${i}.ps1`), `function Invoke-Step${i} { return ${i} }\n`);

  const { panel, chat, tools } = makeHarness(root);
  const childTools = tools.forChat(chat);
  const gates = [1, 2, 3].map(() => gate());
  const origRead = childTools.readResolved.bind(childTools);
  childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
    const m = /f([123])\.ps1$/.exec(file.shown);
    if (m) await gates[Number(m[1]) - 1].promise;
    return origRead(file, args, c, signal, bytes, ctx);
  };
  panel.toolsFor = () => childTools;

  // Count synchronous workspace lstat/realpath calls during batch launch & execution.
  const origLstatSync = fs.lstatSync;
  const origRealNative = fs.realpathSync.native;
  let syncPreflightCalls = 0;
  const inRoot = (/** @type {any} */ p) => typeof p === "string" && path.resolve(p).toLowerCase().startsWith(root.toLowerCase());
  t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
    if (inRoot(p)) syncPreflightCalls++;
    return origLstatSync.call(fs, p, ...rest);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
    if (inRoot(p)) syncPreflightCalls++;
    return origRealNative.call(fs.realpathSync, p, ...rest);
  });

  /** @type {string[][]} */
  const history = [];
  const origPost = panel.tryPost;
  panel.tryPost = (_v, msg) => {
    if (msg.type === "state" && Array.isArray(msg.chat?.items)) {
      const row = msg.chat.items.filter((/** @type {any} */ i) => i.kind === "step")
        .map((/** @type {any} */ s) => s.pending ? (s.running ? "RUN" : s.held ? "HELD" : "WAIT") : (s.failed ? "FAIL" : "DONE"));
      if (row.length === 8) history.push(row);
    }
    return origPost(_v, msg);
  };

  let turn = 0;
  panel.replyFor = async () => ++turn === 1 ? {
    content: "",
    calls: Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, name: "read_file", arguments: JSON.stringify({ path: `a/b/c/d/f${i + 1}.ps1` }) })),
    finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 30 }, ms: 10,
  } : { content: "All 8 done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 120, completion_tokens: 5 }, ms: 10 };

  const run = panel.beginRun(chat, { tools: childTools });
  const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read 8 files in parallel"));

  // Calls #4..#8 MUST settle with live checkmarks while #1..#3 are still held!
  const mid = await until(() => {
    const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
    return steps.length === 8 && steps.slice(3).every((/** @type {any} */ s) => !s.pending && !s.failed) ? steps : null;
  });
  assert.ok(mid, "calls #4..#8 show live checkmarks immediately while #1..#3 remain running");
  assert.deepEqual(mid.slice(0, 3).map((/** @type {any} */ s) => s.pending && s.running), [true, true, true], "#1..#3 remain spinning");
  assert.equal(syncPreflightCalls, 0, "async parallel-read preflight avoids sync lstatSync/realpathSync.native on workspace");

  // No step may ever revert from RUN back to WAIT!
  const reverted = history.some((row, idx) => idx > 0 && row.some((st, col) => st === "WAIT" && history.slice(0, idx).some((prev) => prev[col] === "RUN")));
  assert.equal(reverted, false, "running steps never revert to hollow waiting");

  for (const g of gates) g.resolve();
  await exec;

  const toolMsgs = chat.messages.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 8);
  const ruleOwners = toolMsgs.filter((m) => /Subfolder rule for batch\./.test(m.content)).map((m) => m.tool_call_id);
  assert.deepEqual(ruleOwners, ["c1"], "first eligible read in request order still claims subfolder AGENTS.md once");
});

test("P2-1/P2-2/P3-3 regressions: genuine 30k overflow holds #5..#8, overflowed self-read never consumes rule, mixed search defers rules, single-file symbols keeps rules, and held first realpath does not block siblings", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-bp-p2p3-"));
  t.after(() => { activeWs = ""; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const bigBody = Array.from({ length: 1000 }, (_, i) => `LINE_${String(i + 1).padStart(4, "0")}_ABCDEFGHIJKLMNOPQ`).join("\n");
  for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(root, `big${i}.txt`), `BIG_${i}\n` + bigBody);
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "AGENTS.md"), "SUB_RULE_UNIQUE\n");
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(sub, `s${i}.ps1`), `function Invoke-Item${i} { return ${i} }\n`);

  // 1. P2-1 + P2-2: 4 x 30 KB reads (1..3 gated) + 5th self-read of sub/AGENTS.md -> #5 stays held (no false green check,
  //    no sendStepOutput leak), and when overflowed to Not run, sub/AGENTS.md is NOT falsely committed to agentsSeen!
  {
    const { panel, chat, tools, posted } = makeHarness(root);
    const childTools = tools.forChat(chat);
    const gates = [1, 2, 3].map(() => gate());
    const origRead = childTools.readResolved.bind(childTools);
    childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
      const m = /^big([123])\.txt$/.exec(file.shown);
      if (m) await gates[Number(m[1]) - 1].promise;
      return origRead(file, args, c, signal, bytes, ctx);
    };
    panel.toolsFor = () => childTools;
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        { id: "o1", name: "read_file", arguments: JSON.stringify({ path: "big1.txt" }) },
        { id: "o2", name: "read_file", arguments: JSON.stringify({ path: "big2.txt" }) },
        { id: "o3", name: "read_file", arguments: JSON.stringify({ path: "big3.txt" }) },
        { id: "o4", name: "read_file", arguments: JSON.stringify({ path: "big4.txt" }) },
        { id: "o5", name: "read_file", arguments: JSON.stringify({ path: "sub/AGENTS.md" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 5,
    } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 5 };
    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Overflow test"));
    const mid = await until(() => {
      const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
      return steps.length === 5 && !steps[3].pending && steps[4].held ? steps : null;
    });
    assert.ok(mid, "P2-1: big4 settles while overflow-bound #5 stays truthfully held");
    assert.equal(mid[4].pending, true);
    assert.equal(mid[4].held, true);
    panel.sendStepOutput("o5");
    assert.equal(posted.findLast((m) => m.type === "stepOutput" && m.id === "o5")?.output, "", "P2-1: held row leaks no output");
    for (const g of gates) g.resolve();
    await exec;
    const o5Msg = chat.messages.find((m) => m.tool_call_id === "o5");
    assert.equal(o5Msg?.meta?.failed, true);
    assert.ok(!(chat.agentsSeen || []).includes(path.join(sub, "AGENTS.md").toLowerCase()), "P2-2: overflowed self-read never consumes selfRuleKey without delivery");
  }

  // 2. P2-2: Mixed batch (gated read #1 + fast search #2) still delivers folder rule to read #1 in request order;
  //    single-file symbols outline still delivers its explicit folder's AGENTS.md.
  {
    const { panel, chat, tools } = makeHarness(root);
    const childTools = tools.forChat(chat);
    const r1Gate = gate();
    const origRead = childTools.readResolved.bind(childTools);
    childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
      if (file.shown === "sub/s1.ps1") await r1Gate.promise;
      return origRead(file, args, c, signal, bytes, ctx);
    };
    panel.toolsFor = () => childTools;
    let turn = 0;
    panel.replyFor = async () => ++turn === 1 ? {
      content: "",
      calls: [
        { id: "m1", name: "read_file", arguments: JSON.stringify({ path: "sub/s1.ps1" }) },
        { id: "m2", name: "search", arguments: JSON.stringify({ query: "Invoke-Item2", path: "sub" }) },
      ],
      finishReason: "tool_calls", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5,
    } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 5 }, ms: 5 };
    const run = panel.beginRun(chat, { tools: childTools });
    const exec = panel.executeRun(run, () => run.engine.ask(chat, "Mixed batch"));
    await until(() => {
      const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
      return steps.length === 2 && !steps[1].pending;
    });
    r1Gate.resolve();
    await exec;
    const owners = chat.messages.filter((m) => m.role === "tool" && /SUB_RULE_UNIQUE/.test(m.content)).map((m) => m.tool_call_id);
    assert.deepEqual(owners, ["m1"], "P2-2: read #1 claims folder rule ahead of faster search #2");

    // Single-file symbols outline preserves its explicit folder's AGENTS.md.
    const freshChat = Engine.newChat();
    const symRes = await childTools.run("symbols", { path: "sub/s1.ps1" }, { chat: freshChat, signal: new AbortController().signal });
    assert.match(String(symRes.keep || ""), /SUB_RULE_UNIQUE/, "P2-2: single-file symbols outline preserves folder rules");
  }

  // 3. P3-3: Holding fs.promises.realpath on call #1 does not stall calls #2..#8 in preflight.
  {
    const { panel, chat, tools } = makeHarness(root);
    const childTools = tools.forChat(chat);
    panel.toolsFor = () => childTools;
    const realGate = gate();
    const origPReal = fs.promises.realpath;
    t.mock.method(fs.promises, "realpath", async (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
      if (String(p).endsWith("s1.ps1")) await realGate.promise;
      return origPReal.call(fs.promises, p, ...rest);
    });
    try {
      let turn = 0;
      panel.replyFor = async () => ++turn === 1 ? {
        content: "",
        calls: Array.from({ length: 8 }, (_, i) => ({ id: `pf${i + 1}`, name: "read_file", arguments: JSON.stringify({ path: `sub/s${i + 1}.ps1` }) })),
        finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 5,
      } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 5 };
      const run = panel.beginRun(chat, { tools: childTools });
      const exec = panel.executeRun(run, () => run.engine.ask(chat, "Preflight non-blocking"));
      const mid = await until(() => {
        const steps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
        return steps.length === 8 && steps[0].running && steps.slice(1).every((/** @type {any} */ s) => !s.pending && !s.failed) ? steps : null;
      });
      assert.ok(mid, "P3-3: calls #2..#8 finish live while call #1 realpath is held");
      realGate.resolve();
      await exec;
    } finally {
      t.mock.restoreAll();
    }
  }

  // 4. P3-1 + P2-1: Stalling call #1's leaf fs.promises.lstat does not block calls #2..#8 from preflighting lstat
  //    concurrently, while keeping calls #2..#8 behind call #1's admission barrier until call #1's lstat resolves.
  {
    const { panel, chat, tools } = makeHarness(root);
    const childTools = tools.forChat(chat);
    panel.toolsFor = () => childTools;
    const lstatGate = gate();
    const origPLstat = fs.promises.lstat;
    let lstatOthers = 0;
    t.mock.method(fs.promises, "lstat", async (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
      const base = path.basename(String(p));
      if (base === "s1.ps1") await lstatGate.promise;
      else if (/^s[2-8]\.ps1$/.test(base)) lstatOthers++;
      return origPLstat.call(fs.promises, p, ...rest);
    });
    try {
      let turn = 0;
      panel.replyFor = async () => ++turn === 1 ? {
        content: "",
        calls: Array.from({ length: 8 }, (_, i) => ({ id: `ls${i + 1}`, name: "read_file", arguments: JSON.stringify({ path: `sub/s${i + 1}.ps1` }) })),
        finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 5,
      } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 5 };
      const run = panel.beginRun(chat, { tools: childTools });
      const exec = panel.executeRun(run, () => run.engine.ask(chat, "Leaf lstat non-blocking"));
      const preflighted = await until(() => lstatOthers >= 7, 1500);
      assert.ok(preflighted, "P3-1: calls #2..#8 preflight lstat concurrently while call #1 leaf lstat is stalled");
      const midSteps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
      assert.equal(midSteps.length, 8);
      assert.equal(midSteps.slice(1).every((/** @type {any} */ s) => s.pending && !s.running), true,
        "P2-1: calls #2..#8 stay pending behind call #1's unresolved admission");
      lstatGate.resolve();
      await exec;
      assert.equal(chat.messages.filter((m) => m.role === "tool").length, 8);
    } finally {
      t.mock.restoreAll();
    }
  }

  // 5. P2-1/P2-2/P2-3: Delegated multi-read delivers folder rules, readUpperBound does 0 sync stats with open tabs,
  //    and growing gated files #1..#3 mid-flight enforces their reserved budget so #5..#8 never flip from ✓ to Not run.
  {
    const { createSubagentTools } = require("../src/subagents.js");
    // P2-1: Delegated 2-call read_file delivers folder rule both with and without host.commitRules.
    for (const withCommit of [true, false]) {
      const { chat, tools } = makeHarness(root);
      const child = tools.forChat(chat);
      const subTools = createSubagentTools(child, { mode: "read" });
      const host = {
        systemPrompt: async () => "sys",
        runTool: (/** @type {string} */ n, /** @type {any} */ a, /** @type {any} */ c) => subTools.run(n, a, c),
        settleEdits: (/** @type {string} */ g) => subTools.settleEdits(g),
        ...(withCommit ? { commitRules: (/** @type {any} */ c, /** @type {any} */ r, /** @type {any} */ o) => subTools.commitPendingRules(c, r, o) } : {}),
        needsApproval: () => null, save: async () => {}, imageUrl: () => "",
      };
      let turn = 0;
      const eng = new Engine({
        client: { reply: async () => ({ content: turn ? "done" : "", calls: turn++ ? [] : [
          { id: "d1", name: "read_file", arguments: JSON.stringify({ path: "sub/s1.ps1" }) },
          { id: "d2", name: "read_file", arguments: JSON.stringify({ path: "sub/s2.ps1" }) },
        ], finishReason: turn === 1 ? "tool_calls" : "stop", usage: { prompt_tokens: 40, completion_tokens: 10 }, ms: 5 }) },
        host, onEvent: () => {},
        settings: () => ({ model: "model-a", assistModels: [], compactAt: 100000, maxRounds: 4, readOnly: true, isSubagent: true }),
      });
      await eng.ask(chat, "read");
      const owners = chat.messages.filter((m) => m.role === "tool" && /SUB_RULE_UNIQUE/.test(m.content));
      assert.equal(owners.length, 1, `P2-1 (commitRules=${withCommit}): delegated 2-call read delivers folder rule once`);
      assert.equal(chat.agentsSeen?.length, 1);
    }

    // P2-2: readUpperBound does 0 sync statSync calls with unrelated clean open tab and never throws.
    {
      const { tools } = makeHarness(root);
      const unrelated = path.join(root, "big1.txt");
      vscodeStub.workspace.textDocuments.push({ uri: vscodeStub.Uri.file(unrelated), isDirty: false, isClosed: false, version: 1, getText: () => "" });
      const origStat = fs.statSync;
      let syncStats = 0;
      t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
        syncStats++;
        return origStat.call(fs, p, ...rest);
      });
      try {
        const b = tools.readUpperBound({ full: path.join(sub, "s1.ps1"), leafSize: 30 }, {}, 40256);
        assert.ok(typeof b === "number" && b < 2000, "P2-2: small file gets tight upper bound");
        assert.equal(syncStats, 0, "P2-2: readUpperBound performs 0 sync statSync calls with clean open tab");
      } finally {
        vscodeStub.workspace.textDocuments.length = 0;
        t.mock.restoreAll();
      }
    }

    // P2-3: Growing tiny files #1..#3 to 30 KB mid-flight after #4..#8 settle caps #1..#3 so #5..#8 never flip to Not run.
    {
      const gDir = path.join(root, "grow");
      fs.mkdirSync(gDir, { recursive: true });
      for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(gDir, `g${i}.txt`), i === 4 ? bigBody : "tiny\n");
      const { panel, chat, tools, posted } = makeHarness(root);
      const childTools = tools.forChat(chat);
      const gates = [1, 2, 3].map(() => gate());
      const origRead = childTools.readResolved.bind(childTools);
      childTools.readResolved = async (file, args, c, signal, bytes, ctx) => {
        const m = /g([123])\.txt$/.exec(file.shown);
        if (m) await gates[Number(m[1]) - 1].promise;
        return origRead(file, args, c, signal, bytes, ctx);
      };
      panel.toolsFor = () => childTools;
      let turn = 0;
      panel.replyFor = async () => ++turn === 1 ? {
        content: "",
        calls: Array.from({ length: 8 }, (_, i) => ({ id: `gr${i + 1}`, name: "read_file", arguments: JSON.stringify({ path: `grow/g${i + 1}.txt` }) })),
        finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 20 }, ms: 5,
      } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 80, completion_tokens: 5 }, ms: 5 };
      const run = panel.beginRun(chat, { tools: childTools });
      const exec = panel.executeRun(run, () => run.engine.ask(chat, "Grow test"));
      const settledMid = await until(() => {
        const lastState = [...posted].reverse().find((m) => m.type === "state" && Array.isArray(m.chat?.items));
        const steps = (lastState?.chat?.items || []).filter((/** @type {any} */ i) => i.kind === "step");
        return steps.length === 8 && steps.slice(3).every((/** @type {any} */ s) => !s.pending && !s.failed) ? steps : null;
      });
      assert.ok(settledMid, "P2-3: posted state message actually showed g4..g8 settled before growing g1..g3");
      // Grow g1..g3 to 30 KB AFTER g4..g8 already received live checkmarks!
      for (const i of [1, 2, 3]) fs.writeFileSync(path.join(gDir, `g${i}.txt`), bigBody);
      for (const g of gates) g.resolve();
      await exec;
      const msgs = chat.messages.filter((m) => m.role === "tool");
      assert.equal(msgs.length, 8);
      for (const idx of [4, 5, 6, 7]) {
        assert.equal(msgs[idx].meta.failed, false, `P2-3: g${idx + 1} never retroactively flips from checkmark to Not run`);
      }
    }

    // 6. P2-1: Async junction approval preserves decline & Steer ordering (later siblings stay waiting, skipped on decline, no stale card on Steer).
    if (process.platform === "win32") {
      const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "solder-bp-ext-"));
      t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));
      fs.writeFileSync(path.join(extDir, "outside.txt"), "EXTERNAL_SECRET\n");
      const jLink = path.join(root, "jlink");
      fs.symlinkSync(extDir, jLink, "junction");
      fs.writeFileSync(path.join(root, "before.txt"), "INTERNAL_BEFORE\n");
      fs.writeFileSync(path.join(root, "fast.txt"), "INTERNAL_LATER\n");

      for (const calls of [
        ["jlink/outside.txt", "fast.txt"],
        ["before.txt", "jlink/outside.txt", "fast.txt"],
      ]) {
        const { panel, chat, tools } = makeHarness(root);
        const child = tools.forChat(chat);
        const readCalls = /** @type {string[]} */ ([]);
        const origRead = child.readResolved.bind(child);
        child.readResolved = async (f, ...rest) => { readCalls.push(f.shown); return origRead(f, ...rest); };
        let turn = 0;
        panel.replyFor = async () => ++turn === 1 ? {
          content: "",
          calls: calls.map((p, i) => ({ id: `jl${i + 1}`, name: "read_file", arguments: JSON.stringify({ path: p }) })),
          finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 15 }, ms: 5,
        } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 5 }, ms: 5 };
        const run = panel.beginRun(chat, { tools: child });
        const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read junction"));
        const card = await until(() => run.approvals?.[0], 2000);
        assert.ok(card, "P2-1: junction read opens approval card");
        await sleep(60);
        assert.equal(readCalls.includes("fast.txt"), false, "P2-1: later sibling never reads before junction decision");
        const midSteps = panel.items().items.filter((/** @type {any} */ i) => i.kind === "step");
        assert.equal(midSteps.at(-1).pending, true, "P2-1: later sibling stays waiting in UI");
        assert.equal(midSteps.at(-1).running, false, "P2-1: later sibling is not running in UI");
        run.engine.decide(card.id, { decision: "decline" });
        await exec;
        const toolMsgs = chat.messages.filter((m) => m.role === "tool");
        assert.equal(toolMsgs.some((m) => m.content.includes("INTERNAL_LATER")), false, "P2-1: declined junction skips fast.txt cleanly");
      }

      // Steer arriving while junction lstat is pending finishes without opening a stale card.
      {
        const { panel, chat, tools } = makeHarness(root);
        const child = tools.forChat(chat);
        const lstatHit = gate(), lstatGo = gate();
        const origPLstat = fs.promises.lstat;
        t.mock.method(fs.promises, "lstat", async (/** @type {any} */ p, /** @type {any[]} */ ...rest) => {
          if (path.resolve(String(p)).toLowerCase() === path.resolve(jLink).toLowerCase()) {
            lstatHit.resolve();
            await lstatGo.promise;
          }
          return origPLstat.call(fs.promises, p, ...rest);
        });
        try {
          let turn = 0;
          panel.replyFor = async () => ++turn === 1 ? {
            content: "",
            calls: [
              { id: "st1", name: "read_file", arguments: JSON.stringify({ path: "jlink/outside.txt" }) },
              { id: "st2", name: "read_file", arguments: JSON.stringify({ path: "fast.txt" }) },
            ],
            finishReason: "tool_calls", usage: { prompt_tokens: 50, completion_tokens: 15 }, ms: 5,
          } : { content: "Steered.", calls: [], finishReason: "stop", usage: { prompt_tokens: 60, completion_tokens: 5 }, ms: 5 };
          const run = panel.beginRun(chat, { tools: child });
          const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read junction steer"));
          await lstatHit.promise;
          run.engine.steer("change task");
          lstatGo.resolve();
          await exec;
          assert.equal(run.approvals.length, 0, "P2-1: Steer during pending junction lstat never opens stale approval card");
          const toolMsgs = chat.messages.filter((m) => m.role === "tool");
          assert.equal(toolMsgs.some((m) => m.content.includes("INTERNAL_LATER")), false, "P2-1: steered batch never commits fast.txt");
        } finally {
          lstatGo.resolve();
          t.mock.restoreAll();
        }
      }
    }

    // 7. P2-2: Grown AGENTS.md uses spare batch room without needless truncation, and if truncated by real budget cap,
    //    never marks selfRuleKey as seen so the next read still delivers the rule.
    {
      const rDir = path.join(root, "rule-grow");
      fs.mkdirSync(rDir, { recursive: true });
      const ruleFile = path.join(rDir, "AGENTS.md");
      fs.writeFileSync(ruleFile, "TINY_RULE\n");
      for (let i = 2; i <= 8; i++) fs.writeFileSync(path.join(rDir, `r${i}.txt`), `val${i}\n`);
      const { panel, chat, tools } = makeHarness(root);
      const child = tools.forChat(chat);
      const g1 = gate();
      const origRead = child.readResolved.bind(child);
      child.readResolved = async (f, ...rest) => {
        if (f.shown.endsWith("AGENTS.md")) {
          await g1.promise;
          fs.writeFileSync(ruleFile, "123456789\n".repeat(120) + "CRITICAL_MIDDLE_RULE\n" + "123456789\n".repeat(120));
        }
        return origRead(f, ...rest);
      };
      let turn = 0;
      panel.replyFor = async () => ++turn === 1 ? {
        content: "",
        calls: [
          { id: "rg1", name: "read_file", arguments: JSON.stringify({ path: "rule-grow/AGENTS.md" }) },
          ...Array.from({ length: 7 }, (_, i) => ({ id: `rg${i + 2}`, name: "read_file", arguments: JSON.stringify({ path: `rule-grow/r${i + 2}.txt` }) })),
        ],
        finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 20 }, ms: 5,
      } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 70, completion_tokens: 5 }, ms: 5 };
      const run = panel.beginRun(chat, { tools: child });
      const exec = panel.executeRun(run, () => run.engine.ask(chat, "Read grown rule"));
      const mid = await until(() => Array.from(run.steps?.values() ?? []).filter((x) => x.status === "done").length === 7, 2000);
      assert.ok(mid, "P2-2: siblings #2..#8 finished live");
      g1.resolve();
      await exec;
      const msgs = chat.messages.filter((m) => m.role === "tool");
      assert.match(msgs[0].content, /CRITICAL_MIDDLE_RULE/, "P2-2: grown AGENTS.md uses spare batch room without truncation");

      // Tight-budget case with many short lines where grown AGENTS.md hits a real batch-budget cut:
      // selfRuleKey is NOT marked seen, later siblings drop their stale OLD_RULE snapshot, and the next read gets fresh content.
      const tDir = path.join(root, "rule-tight");
      fs.mkdirSync(tDir, { recursive: true });
      const tightRule = path.join(tDir, "AGENTS.md");
      fs.writeFileSync(tightRule, "OLD_STALE_RULE\n");
      const tightSizes = [30000, 30000, 30000, 18000, 20];
      tightSizes.forEach((n, i) => fs.writeFileSync(path.join(tDir, `t${i + 2}.txt`), "x".repeat(n - 2)));
      fs.writeFileSync(path.join(tDir, "extra.txt"), "follow\n");
      const h2 = makeHarness(root);
      const child2 = h2.tools.forChat(h2.chat);
      const gTight = gate(), gStart = gate();
      const origRead2 = child2.readResolved.bind(child2);
      child2.readResolved = async (f, ...rest) => {
        if (f.shown.endsWith("AGENTS.md")) { gStart.resolve(); await gTight.promise; }
        else await gStart.promise;
        return origRead2(f, ...rest);
      };
      let turn2 = 0;
      h2.panel.replyFor = async () => ++turn2 === 1 ? {
        content: "",
        calls: [
          { id: "rt1", name: "read_file", arguments: JSON.stringify({ path: "rule-tight/AGENTS.md" }) },
          ...tightSizes.map((_, i) => ({ id: `rt${i + 2}`, name: "read_file", arguments: JSON.stringify({ path: `rule-tight/t${i + 2}.txt`, start_line: 1, end_line: 1 }) })),
        ],
        finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 20 }, ms: 5,
      } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 70, completion_tokens: 5 }, ms: 5 };
      const run2 = h2.panel.beginRun(h2.chat, { tools: child2 });
      const exec2 = h2.panel.executeRun(run2, () => run2.engine.ask(h2.chat, "Read tight rule"));
      const mid2 = await until(() => Array.from(run2.steps?.values() ?? []).filter((x) => x.status === "done").length === 5, 2000);
      assert.ok(mid2, "P2-2: tight-budget siblings #2..#6 finished live before growth");
      fs.writeFileSync(tightRule, "123456789\n".repeat(120) + "TIGHT_RULE_MARKER\n" + "123456789\n".repeat(120));
      gTight.resolve();
      await exec2;
      const msgs2 = h2.chat.messages.filter((m) => m.role === "tool");
      assert.match(msgs2[0].content, /left out here/, "P2-2: call #1 actually hit a batch-budget cut");
      assert.equal(msgs2.some((m) => m.content.includes("OLD_STALE_RULE")), false,
        "P2-1: siblings drop stale pre-growth AGENTS.md snapshot after truncated explicit read");
      assert.equal((h2.chat.agentsSeen || []).length, 0, "P2-1: truncated explicit rule read leaves agentsSeen empty");
      const followRule = await child2.run("read_file", { path: "rule-tight/extra.txt" }, { chat: h2.chat, signal: new AbortController().signal });
      assert.match(String(followRule.keep || ""), /TIGHT_RULE_MARKER/, "P2-1: subsequent read delivers fresh AGENTS.md content");
    }

    // 8. P2-4: Ignored-argument notice length is included in live settled sizing so call #6 stays held instead of flipping ✓ -> Not run.
    {
      const igDir = path.join(root, "ignored-len");
      fs.mkdirSync(igDir, { recursive: true });
      const sizes = [5, 30000, 30000, 30000, 18955, 20];
      sizes.forEach((n, i) => fs.writeFileSync(path.join(igDir, `f${i + 1}.txt`), "x".repeat(n - 2)));
      const { panel, chat, tools, posted } = makeHarness(root);
      const child = tools.forChat(chat);
      const hold1 = gate();
      const origRead = child.readResolved.bind(child);
      child.readResolved = async (f, ...rest) => {
        if (f.shown.endsWith("f1.txt")) await hold1.promise;
        return origRead(f, ...rest);
      };
      const c6Events = /** @type {any[]} */ ([]);
      const origOnEvent = panel.onEvent.bind(panel);
      panel.onEvent = (ev, r) => {
        if (ev.id === "ig6" && (ev.type === "ran" || ev.type === "step-done")) c6Events.push(ev);
        return origOnEvent(ev, r);
      };
      let turn = 0;
      panel.replyFor = async () => ++turn === 1 ? {
        content: "",
        calls: sizes.map((_, i) => ({
          id: `ig${i + 1}`,
          name: "read_file",
          arguments: JSON.stringify({ path: `ignored-len/f${i + 1}.txt`, start_line: 1, end_line: 1, ...(i === 1 ? { format: "raw" } : {}) }),
        })),
        finishReason: "tool_calls", usage: { prompt_tokens: 60, completion_tokens: 20 }, ms: 5,
      } : { content: "Done.", calls: [], finishReason: "stop", usage: { prompt_tokens: 70, completion_tokens: 5 }, ms: 5 };
      const run = panel.beginRun(chat, { tools: child });
      const exec = panel.executeRun(run, () => run.engine.ask(chat, "Ignored arg budget"));
      const mid = await until(() => Array.from(run.steps?.values() ?? []).filter((x) => x.status === "done" || x.status === "held").length === 5, 2000);
      assert.ok(mid, "P2-4: calls #2..#6 settled while #1 is held");
      panel.sendStepOutput("ig6");
      const leaked = posted.filter((m) => m.type === "stepOutput" && m.id === "ig6").some((m) => (m.output || "").length > 0);
      assert.equal(leaked, false, "P2-4: held call #6 exposes zero output before resolution");
      assert.equal(c6Events.some((e) => !e.uncertain), false, "P2-4: call #6 never emits premature green checkmark");
      fs.writeFileSync(path.join(igDir, "f1.txt"), "x".repeat(1033));
      hold1.resolve();
      await exec;
      const msgs = chat.messages.filter((m) => m.role === "tool");
      assert.equal(msgs[5].meta.failed, true, "P2-4: call #6 truthfully settles as Not run from held");
    }
  }
});
