// @ts-check
"use strict";
/** Read-only mode in the engine: the tools that change files are neither offered nor run. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine } = require("../src/engine.js");
const { TEXTS } = require("../src/prompt.js");

const call = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ args) => ({ id, name, arguments: JSON.stringify(args) });

/** @param {any[]} script @param {boolean} readOnly */
async function run(script, readOnly) {
  /** @type {any[]} */
  const offered = [];
  /** @type {any[]} */
  const sent = [];
  const client = {
    async reply(/** @type {any} */ request) {
      offered.push((request.tools || []).map((/** @type {any} */ t) => t.function.name));
      sent.push(JSON.parse(JSON.stringify(request.messages)));
      return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...script.shift() };
    },
  };
  /** @type {string[]} */
  const ran = [];
  const host = {
    async systemPrompt() { return "SYSTEM"; },
    needsApproval() { return null; },
    async runTool(/** @type {string} */ name) { ran.push(name); return { output: `${name} ok`, summary: `${name} done` }; },
    async save() {},
  };
  /** @type {any[]} */
  const events = [];
  const engine = new Engine({ client, host, retryDelays: [0, 0], onEvent: (event) => events.push(event),
    settings: () => ({ model: "m", compactAt: 100_000, maxRounds: 30, readOnly }) });
  const chat = Engine.newChat();
  await engine.ask(chat, "fix it");
  return { offered, sent, ran, events, chat };
}

test("read-only mode: the change tools aren't offered, and a change the model asks for anyway isn't run", async () => {
  const { offered, ran, sent, events } = await run([
    { calls: [call("a", "read_file", { path: "x.js" }), call("b", "edit_file", { path: "x.js", old_text: "a", new_text: "b" }),
      call("c", "write_file", { path: "y.js", content: "z" })] },
    { content: "Here's the change to make." },
  ], true);
  assert.ok(!offered[0].includes("edit_file") && !offered[0].includes("write_file") && !offered[0].includes("remove_item") && !offered[0].includes("move_item"));
  assert.ok(offered[0].includes("read_file") && offered[0].includes("problems"));
  assert.deepEqual(ran, ["read_file"], "only the read ran");
  const results = sent[1].filter((/** @type {any} */ m) => m.role === "tool").map((/** @type {any} */ m) => m.content);
  assert.equal(results[1], TEXTS.readOnly);
  assert.equal(results[2], TEXTS.readOnly, "each change says why");
  assert.ok(!events.some((e) => e.type === "error"));
});

test("with changes on, every tool is offered and runs", async () => {
  const { offered, ran } = await run([
    { calls: [call("b", "edit_file", { path: "x.js", old_text: "a", new_text: "b" })] },
    { content: "Done." },
  ], false);
  assert.ok(offered[0].includes("edit_file") && offered[0].includes("remove_item"));
  assert.deepEqual(ran, ["edit_file"]);
});

test("H2: policy.error fails closed in readOnly(), allowChanges(), and keepChanges()", async () => {
  const Module = require("node:module");
  const { policy } = require("../src/policy.js");
  const settings = new Map(/** @type {[string, any][]} */ ([["readOnly", false]]));
  /** @type {[string, any, any][]} */
  const updates = [];
  const fakeVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      getConfiguration: () => ({
        get: (/** @type {string} */ k, /** @type {any} */ d) => (settings.has(k) ? settings.get(k) : d),
        inspect: (/** @type {string} */ k) => (settings.has(k) ? { globalValue: settings.get(k) } : undefined),
        update: async (/** @type {string} */ k, /** @type {any} */ v, /** @type {any} */ t) => {
          updates.push([k, v, t]);
          if (v === undefined) settings.delete(k);
          else settings.set(k, v);
        },
      }),
    },
    window: { createOutputChannel: () => ({ appendLine() {}, show() {} }) },
    Uri: { file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file" }) },
  };
  const origLoad = Module._load;
  const configPath = require.resolve("../src/config.js");
  const extPath = require.resolve("../src/extension.js");
  const panelPath = require.resolve("../src/panel.js");
  delete require.cache[configPath];
  delete require.cache[extPath];
  /** @type {any} */
  let cfgMod;
  /** @type {any} */
  let extMod;
  Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => {
    if (name === "vscode") return fakeVscode;
    if (name === "./panel.js" && rest[0]?.filename === extPath) return { SolderPanel: class {}, KEY: "solder.apiKey" };
    return origLoad.call(Module, name, ...rest);
  };
  try {
    cfgMod = require(configPath);
    extMod = require(extPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[configPath];
    delete require.cache[extPath];
    delete require.cache[panelPath];
  }

  try {
    policy.apply(new Map(), "policy read failed");
    assert.equal(cfgMod.readOnly(), true, "readOnly() must fail closed when policy.error is set");
    assert.equal(await cfgMod.allowChanges(), false, "allowChanges() must refuse when policy.error is set");
    assert.deepEqual(updates, [], "allowChanges() must not update settings when policy.error is set");

    // Startup keepChanges() must not write readOnly=false or mark readOnlySettled when policy.error is set.
    settings.delete("readOnly");
    const globalState = new Map();
    const ctx = {
      globalStorageUri: { fsPath: "C:\\nonexistent-solder-h2-test" },
      globalState: { get: (/** @type {string} */ k) => globalState.get(k), update: async (/** @type {string} */ k, /** @type {any} */ v) => { globalState.set(k, v); } },
      secrets: { get: async () => "existing-key" },
    };
    await extMod.keepChanges(ctx);
    assert.equal(settings.has("readOnly"), false, "keepChanges() must not write readOnly=false when policy.error is set");
    assert.equal(globalState.get("readOnlySettled"), undefined, "keepChanges() must not mark readOnlySettled when policy.error is set");
    assert.deepEqual(updates, []);

    // Once policy.error clears, keepChanges() runs normally and marks settled.
    policy.apply(new Map(), "");
    await extMod.keepChanges(ctx);
    assert.equal(settings.get("readOnly"), false, "keepChanges() writes readOnly=false once policy read succeeds");
    assert.equal(globalState.get("readOnlySettled"), true, "keepChanges() marks settled once policy read succeeds");
  } finally {
    policy.apply(new Map(), "");
  }
});

/**
 * config.js and extension.js loaded against a stand-in vscode whose settings live in `settings` (panel.js stubbed out).
 * @param {Map<string, any>} settings @param {[string, any, any][]} updates
 */
function loadStubbed(settings, updates) {
  const Module = require("node:module");
  const fakeVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      getConfiguration: () => ({
        get: (/** @type {string} */ k, /** @type {any} */ d) => (settings.has(k) ? settings.get(k) : d),
        inspect: (/** @type {string} */ k) => ({ globalValue: settings.get(k) }),
        update: async (/** @type {string} */ k, /** @type {any} */ v, /** @type {any} */ t) => {
          updates.push([k, v, t]);
          if (v === undefined) settings.delete(k); else settings.set(k, v);
        },
      }),
    },
    window: { createOutputChannel: () => ({ appendLine() {}, show() {} }) },
    Uri: { file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file" }) },
  };
  const configPath = require.resolve("../src/config.js");
  const extPath = require.resolve("../src/extension.js");
  const panelPath = require.resolve("../src/panel.js");
  const origLoad = Module._load;
  for (const p of [configPath, extPath]) delete require.cache[p];
  Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => {
    if (name === "vscode") return fakeVscode;
    if (name === "./panel.js" && rest[0]?.filename === extPath) return { SolderPanel: class {}, KEY: "solder.apiKey" };
    return origLoad.call(Module, name, ...rest);
  };
  try {
    return { config: require(configPath), extension: require(extPath) };
  } finally {
    Module._load = origLoad;
    for (const p of [configPath, extPath, panelPath]) delete require.cache[p];
  }
}

test("S1: a profile with nothing to keep settles at its first start even when the policy can't be read; one with something to keep waits", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { policy } = require("../src/policy.js");
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), "solder-s1-"));
  /** @param {string} key @param {Map<string, any>} state */
  const context = (key, state) => ({
    globalStorageUri: { fsPath: storage },
    globalState: { get: (/** @type {string} */ k) => state.get(k), update: async (/** @type {string} */ k, /** @type {any} */ v) => { state.set(k, v); } },
    secrets: { get: async () => key },
  });
  try {
    // A fresh install (no key, no chats) whose first start can't read the policy: settled read-only at once.
    {
      const settings = new Map(), updates = /** @type {[string, any, any][]} */ ([]), state = new Map();
      const { extension } = loadStubbed(settings, updates);
      policy.apply(new Map(), "reg.exe couldn't run");
      await extension.keepChanges(context("", state));
      assert.equal(state.get("readOnlySettled"), true, "nothing to keep: settled even though the policy couldn't be read");
      // The user then saves a key in that session, and the next start reads the policy: changes are NOT turned on.
      policy.apply(new Map(), "");
      await extension.keepChanges(context("a-key", state));
      assert.deepEqual(updates, [], "a fresh install stays read-only: nothing is written");
      assert.equal(settings.has("readOnly"), false);
    }
    // Someone who chose already has nothing to keep either.
    {
      const settings = new Map([["readOnly", true]]), updates = /** @type {[string, any, any][]} */ ([]), state = new Map();
      const { extension } = loadStubbed(settings, updates);
      policy.apply(new Map(), "reg.exe couldn't run");
      await extension.keepChanges(context("a-key", state));
      assert.equal(state.get("readOnlySettled"), true);
      assert.deepEqual(updates, []);
    }
    // Used before (a key) with no choice made, while the policy can't be read: nothing written, decided at a later start.
    {
      const settings = new Map(), updates = /** @type {[string, any, any][]} */ ([]), state = new Map();
      const { extension } = loadStubbed(settings, updates);
      policy.apply(new Map(), "reg.exe couldn't run");
      await extension.keepChanges(context("a-key", state));
      assert.equal(state.get("readOnlySettled"), undefined, "something to keep and no policy yet: waits");
      assert.deepEqual(updates, []);
      policy.apply(new Map(), "");
      await extension.keepChanges(context("a-key", state));
      assert.deepEqual(updates.map(([k, v]) => [k, v]), [["readOnly", false]], "kept once the policy can be read");
      assert.equal(state.get("readOnlySettled"), true);
    }
  } finally {
    policy.apply(new Map(), "");
    fs.rmSync(storage, { recursive: true, force: true });
  }
});

test("Minor 2: while the organisation's settings can't be read, Settings locks the access switch, and Settings, setup and Enable tools say why", async () => {
  const Module = require("node:module");
  const path = require("node:path");
  const { policy } = require("../src/policy.js");
  const settings = new Map(), updates = /** @type {[string, any, any][]} */ ([]), told = /** @type {string[]} */ ([]);
  const fakeVscode = {
    ConfigurationTarget: { Global: 1 }, ViewColumn: { Active: 1 }, StatusBarAlignment: { Right: 2 },
    EventEmitter: class { fire() {} event() { return { dispose() {} }; } },
    Uri: { file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file", toString: () => `file://${p}` }),
      joinPath: (/** @type {any} */ b, /** @type {string[]} */ ...parts) => ({ fsPath: path.join(b.fsPath, ...parts) }) },
    commands: { getCommands: async () => [], executeCommand: async () => {} },
    env: { openExternal: async () => true },
    workspace: {
      isTrusted: true, workspaceFolders: [], textDocuments: [],
      getConfiguration: () => ({
        get: (/** @type {string} */ k, /** @type {any} */ d) => (settings.has(k) ? settings.get(k) : d),
        inspect: (/** @type {string} */ k) => ({ globalValue: settings.get(k) }),
        update: async (/** @type {string} */ k, /** @type {any} */ v, /** @type {any} */ t) => { updates.push([k, v, t]); settings.set(k, v); },
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }), onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    window: {
      showInformationMessage: async (/** @type {string} */ text) => { told.push(text); return undefined; },
      showWarningMessage: async (/** @type {string} */ text) => { told.push(text); return undefined; },
      createStatusBarItem: () => ({ show() {}, dispose() {} }), createOutputChannel: () => ({ appendLine() {}, show() {} }),
    },
  };
  const files = ["../src/config.js", "../src/settings.js", "../src/setup.js", "../src/panel.js", "../src/tools.js"].map((f) => require.resolve(f));
  for (const p of files) delete require.cache[p];
  const origLoad = Module._load;
  Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => (name === "vscode" ? fakeVscode : origLoad.call(Module, name, ...rest));
  /** @type {any} */ let SettingsScreen, SetupWizard, SolderPanel;
  try {
    ({ SettingsScreen } = require(files[1]));
    ({ SetupWizard } = require(files[2]));
    ({ SolderPanel } = require(files[3]));
  } finally {
    Module._load = origLoad;
    for (const p of files) delete require.cache[p];
  }
  const { read, platform } = policy;
  const key = { get: async () => "", elsewhere: async () => false };
  /** @type {any} */ let screen = null;
  try {
    // A read that fails, as reg.exe's would, then kept: opening Settings reads the policy again.
    Object.assign(policy, { platform: "win32", read: async () => { throw new Error("reg.exe couldn't run: ENOENT"); } });
    await policy.refresh();
    policy.refresh = async () => false;
    const unread = /organization's settings for Solder couldn't be read/;

    // Settings: the access switch is locked, a click says why (not "Your organization sets this"), nothing is saved,
    // and the screen's notice says Solder stays read-only.
    screen = new SettingsScreen({ globalStorageUri: { fsPath: path.join(require("node:os").tmpdir(), "solder-minor2") } }, key, {
      models: () => [], docs: () => ({}), skills: () => [], skillsHome: () => "", orgSkillsFolders: () => [],
      instructions: () => ({ folder: "", name: "AGENTS.md", found: [] }), cacheDiscount: () => null,
    }, () => {});
    await screen.open();
    assert.equal(screen.view.access, "read");
    assert.equal(screen.view.locked.access, true, "the access switch is locked");
    assert.match(screen.view.policyError, unread);
    assert.match(screen.view.policyError, /read-only/, "Settings says Solder stays read-only");
    await screen.handle({ action: "set", field: "access", value: "change" });
    assert.match(screen.view.notice, unread);
    assert.match(screen.view.notice, /read-only/);
    assert.deepEqual(updates, []);
    screen.close();

    // Setup: Enable tools says why and stays on the step; Keep read-only goes on.
    const wizard = new SetupWizard({}, key, () => {});
    await wizard.start();
    assert.ok(wizard.view.steps.includes("changes"));
    wizard.view.step = "changes";
    await wizard.handle({ action: "allowChanges" });
    assert.equal(wizard.view.step, "changes", "setup stays on the step");
    assert.match(wizard.view.error, unread);
    assert.equal(wizard.view.readOnly, true);
    await wizard.handle({ action: "next" });
    assert.notEqual(wizard.view.step, "changes");
    assert.deepEqual(updates, []);

    // The panel's Enable tools.
    await SolderPanel.prototype.allowChanges.call({ post() {} });
    assert.match(told.at(-1) || "", unread);
    assert.doesNotMatch(told.at(-1) || "", /keeps Solder in read-only mode/);
    assert.deepEqual(updates, []);

    // An organisation that enforces read-only mode still says so, as before.
    policy.apply(new Map([["readonly", 1]]), "");
    await SolderPanel.prototype.allowChanges.call({ post() {} });
    assert.match(told.at(-1) || "", /keeps Solder in read-only mode/);
    await screen.open();
    await screen.handle({ action: "set", field: "access", value: "change" });
    assert.match(screen.view.notice, /Your organization sets this/);
    // This host has no registered contribution for the new application switch.
    assert.equal(screen.view.memoryMissing, true);
    await screen.handle({ action: "set", field: "automaticMemory", value: "on" });
    assert.match(screen.view.notice, /Developer: Reload Window/);
    assert.equal(screen.view.saved, "");
    screen.close();
    assert.deepEqual(updates, []);
  } finally {
    screen?.close(); // its poll timer would keep the test running
    delete (/** @type {any} */ (policy)).refresh; // back to the class's own
    Object.assign(policy, { read, platform });
    policy.apply(new Map(), "");
  }
});
