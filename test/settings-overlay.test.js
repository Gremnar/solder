// @ts-check
"use strict";
// Settings validation on Done (item 10) and showing chat on explicit actions while preserving unsaved overlays (item 7).
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = /** @type {any} */ (require("node:module"));

/** @type {Map<string, any>} */
const cfgValues = new Map();
/** @type {string[]} */
const infos = [];
/** @type {(() => Promise<void>) | null} */
let updateGate = null;
/** @type {((k: string) => any) | null} */
let inspectOverride = null;
/** @type {string[]} */
const executedCommands = [];

const api = /** @type {any} */ ({
  ConfigurationTarget: { Global: 1 },
  Uri: { file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file" }) },
  commands: { async executeCommand(/** @type {string} */ cmd) { executedCommands.push(cmd); } },
  window: {
    showInformationMessage(/** @type {string} */ m) { infos.push(m); },
    showWarningMessage(/** @type {string} */ m) { infos.push(m); },
    showOpenDialog: async () => undefined,
  },
  workspace: {
    textDocuments: [],
    isTrusted: true,
    getConfiguration: () => ({
      inspect: (/** @type {string} */ k) => inspectOverride ? inspectOverride(k) : ({ defaultValue: "", globalValue: cfgValues.get(k) }),
      get: (/** @type {string} */ k, /** @type {any} */ fallback) => cfgValues.has(k) ? cfgValues.get(k) : fallback,
      async update(/** @type {string} */ k, /** @type {any} */ v) {
        if (updateGate) await updateGate();
        cfgValues.set(k, v);
      },
    }),
  },
});

const load = Module._load;
Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => name === "vscode" ? api : load.call(Module, name, ...rest);
const { SettingsScreen } = require("../src/settings.js");
const { SolderPanel } = require("../src/panel.js");
const { Engine } = require("../src/engine.js");
Module._load = load;

function makeSettings() {
  let posts = 0;
  let savedKey = "";
  const screen = new SettingsScreen(
    /** @type {any} */ ({ globalStorageUri: { fsPath: "C:\\temp\\solder-storage" }, extension: { packageJSON: { version: "0.12.4" } } }),
    /** @type {any} */ ({ get: async () => savedKey, elsewhere: async () => false, save: async (/** @type {string} */ k) => { savedKey = k; } }),
    /** @type {any} */ ({
      models: () => [], docs: () => null, refreshDocs() {}, startEmbedding() {}, stopEmbedding() {}, raiseEmbedBudget() {},
      instructions: () => ({ folder: "", name: "AGENTS.md", found: [] }), openInstructions: async () => "",
      refreshModels: async () => {}, skills: () => [], skillsHome: () => "", newSkill: async () => "",
      interviewSkill: async () => {}, createSkill: async () => ({ file: "" }), deleteSkill: async () => false,
      orgSkillsFolders: () => [], testEmbedding: async () => ({ dims: 1, tokens: 1 }), visible: () => true,
    }),
    () => { posts++; },
  );
  return { screen, getPosts: () => posts, getSavedKey: () => savedKey };
}

test("Settings waits for pending validation on Done: invalid value stays visible, valid value saves and closes, key requires explicit Save", async (t) => {
  cfgValues.clear();
  updateGate = null;
  const { screen, getSavedKey } = makeSettings();
  t.after(() => { updateGate = null; screen.close(); });
  await screen.open("advanced");
  assert.ok(screen.view);

  // Invalid scratch folder followed immediately by Done stays open with field + red notice.
  const bad = "\\\\server\\share\\bad";
  await Promise.all([
    screen.handle({ action: "set", field: "scratchFolder", value: bad }),
    screen.handle({ action: "close" }),
  ]);
  assert.ok(screen.view, "Settings stays open after validation failure on Done");
  assert.equal(screen.view.noticeKind, "bad");
  assert.match(screen.view.notice, /local full path/i);
  assert.equal(screen.view.rejected.scratchFolder.tab, "advanced");
  assert.equal(screen.view.rejected.scratchFolder.value, bad);
  assert.equal(cfgValues.get("scratchFolder"), undefined);

  // A deliberate second Done click closes Settings so the user is never trapped.
  await screen.handle({ action: "close", seenRejections: [screen.view.rejected.scratchFolder.seq] });
  assert.equal(screen.view, null);

  // Enter already showed the error. Refreshing another tab or saving effort must not erase it.
  await screen.open("advanced");
  await screen.handle({ action: "set", field: "scratchFolder", value: "relative/bad" });
  await screen.handle({ action: "tab", tab: "connection" });
  await screen.handle({ action: "set", field: "effort", value: "high" });
  assert.equal(screen.view.rejected.scratchFolder.value, "relative/bad");
  await screen.handle({ action: "close", seenRejections: [screen.view.rejected.scratchFolder.seq] });
  assert.equal(screen.view, null);

  // An actual save rejection arriving after Done keeps the input available for correction.
  await screen.open("advanced");
  const blocked = Promise.withResolvers();
  updateGate = async () => { await blocked.promise; throw new Error("Save failed"); };
  const failed = screen.handle({ action: "set", field: "maxRounds", value: "5" });
  const done = screen.handle({ action: "close", seenRejections: [] });
  blocked.resolve();
  await Promise.all([failed, done]);
  assert.equal(screen.view.rejected.maxRounds.value, "5");
  assert.match(screen.view.notice, /Save failed/);
  updateGate = null;
  await screen.handle({ action: "set", field: "maxRounds", value: "6" });
  assert.deepEqual(screen.view.rejected, {});
  screen.close();

  // A later, visible error does not acknowledge a failed save on a different tab.
  await screen.open("advanced");
  const pending = Promise.withResolvers();
  updateGate = async () => { await pending.promise; throw new Error("Write failed"); };
  const write = screen.handle({ action: "set", field: "maxRounds", value: "5" });
  await screen.handle({ action: "tab", tab: "connection" });
  pending.resolve();
  await write;
  updateGate = null;
  await screen.handle({ action: "set", field: "endpoint", value: "invalid" });
  const { endpoint, maxRounds } = screen.view.rejected;
  await screen.handle({ action: "close", seenRejections: [endpoint.seq] });
  assert.equal(screen.view.tab, "advanced");
  assert.equal(screen.view.reveal, "maxRounds");
  assert.equal(maxRounds.value, "5");
  assert.equal(cfgValues.get("maxRounds"), 6);
  await screen.handle({ action: "close", seenRejections: [endpoint.seq, maxRounds.seq] });
  assert.equal(screen.view, null);

  // Valid scratch folder with an async save followed immediately by Done waits for save, then closes cleanly.
  await screen.open("advanced");
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  updateGate = () => { entered.resolve(); return gate.promise; };
  const setP = screen.handle({ action: "set", field: "scratchFolder", value: "C:\\Work\\scratch" });
  const closeP = screen.handle({ action: "close" });
  await entered.promise;
  assert.ok(screen.view, "close waits while valid save is still in flight");
  gate.resolve();
  await Promise.all([setP, closeP]);
  updateGate = null;
  assert.equal(cfgValues.get("scratchFolder"), "C:\\Work\\scratch");
  assert.equal(screen.view, null, "valid save followed by Done closes Settings");

  // Typing an API key without clicking Save does not auto-save on Done; explicit key action saves it.
  await screen.open("connection");
  await screen.handle({ action: "keyDirty", dirty: true });
  assert.equal(screen.view.keyDirty, true);
  await screen.handle({ action: "close" });
  assert.equal(getSavedKey(), "", "Done never auto-saves an unsubmitted key");
  await screen.open("connection");
  await screen.handle({ action: "key", key: "test-key-123" });
  assert.equal(getSavedKey(), "test-key-123");
  assert.equal(screen.view.keyDirty, false);
  screen.close();
});

test("User-invoked editor and chat actions show chat from clean overlays, but preserve unsaved Settings/Projects forms and errors", async (t) => {
  cfgValues.clear();
  infos.length = 0;
  updateGate = null;
  const { screen } = makeSettings();
  const sendCalls = /** @type {any[]} */ ([]);
  const chat = Object.assign(Engine.newChat(), { title: "Initial" });
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    chat,
    setup: { view: null },
    settingsScreen: screen,
    projectsView: null,
    projects: { has: () => false },
    knowledge: { pending: new Map(), memory: { cancel() {}, page: { busy: false, invalidate() {} } } },
    runs: new Map(),
    drafts: new Map(),
    errors: new Map(),
    tools: { shown: () => "app.js" },
    post() {},
    useChat() {},
    _resetPostedLive() {},
    selectionBlock: () => ({ block: "code", chip: "app.js:1-2" }),
    selectionPlace: () => "place-1",
    async send(/** @type {any} */ msg) {
      if (!msg.composer && !(await this.showChat())) return;
      sendCalls.push(msg);
    },
  });
  api.window.activeTextEditor = {
    document: { uri: { scheme: "file", fsPath: "C:\\Work\\app.js" } },
    selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 1, character: 4 } },
  };
  t.after(() => { delete api.window.activeTextEditor; screen.close(); });

  // 1. Clean Settings: fromEditor("explain") closes Settings and sends visibly.
  await screen.open("connection");
  await panel.fromEditor("explain");
  assert.equal(screen.view, null, "clean Settings closed");
  assert.equal(sendCalls.length, 1, "Explain ran after closing Settings");

  // 2. Clean Settings: New Chat closes Settings and switches conversation.
  await screen.open("connection");
  const beforeId = panel.chat.id;
  await panel.onMessage({ type: "new" });
  assert.equal(screen.view, null, "New Chat closed Settings");
  assert.notEqual(panel.chat.id, beforeId);

  // 3. Clean Projects: fromEditor("explain") closes Projects and sends visibly.
  panel.projectsView = { page: "", skillForm: false, notice: "", noticeKind: "" };
  await panel.fromEditor("explain");
  assert.equal(panel.projectsView, null, "clean Projects closed");
  assert.equal(sendCalls.length, 2);

  // Successful navigation supersedes a Settings open that has yet to publish a view.
  panel.projectsView = null;
  const skills = screen.hooks.skills;
  Object.assign(panel, { store: { load: (/** @type {string} */ id) => id === chat.id ? chat : null, unreadable: () => false },
    syncChat: () => "same", awayDone: [], unreadChats: new Map() });
  for (const action of ["explain", "open", "new", "missing"]) {
    const started = Promise.withResolvers();
    const listing = Promise.withResolvers();
    screen.hooks.skills = () => { started.resolve(); return listing.promise; };
    const opening = screen.open("skills");
    await started.promise;
    if (action === "explain") {
      await panel.fromEditor("explain");
      assert.equal(sendCalls.pop().chatId, panel.chat.id);
    } else {
      const current = panel.chat;
      const nav = panel.onMessage({ type: action === "new" ? "new" : "open", id: action === "missing" ? "missing" : chat.id });
      assert.equal(panel.chat === current, action === "missing", "switch synchronously in chat");
      await nav;
    }
    listing.resolve([]);
    await opening;
    assert.equal(!!screen.view, action === "missing");
  }
  screen.close();
  screen.hooks.skills = skills;

  // Switching while focus is pending leaves the new chat and both drafts alone.
  const origin = panel.chat;
  const other = Engine.newChat();
  panel.drafts.set(origin.id, [{ id: "one", kind: "paste", text: "first" }]);
  panel.drafts.set(other.id, [{ id: "two", kind: "paste", text: "second" }]);
  const explain = panel.fromEditor("explain");
  panel.chat = other;
  await explain;
  assert.equal(panel.chat, other);
  assert.equal(sendCalls.length, 2);
  assert.deepEqual([...panel.drafts.values()].map(a => a[0].text), ["first", "second"]);
  assert.match(infos.at(-1) || "", /chat changed/i);

  // 4. Settings with New skill form open: blocks Explain and New Chat, preserving the form.
  await screen.open("skills");
  await screen.handle({ action: "newSkill" });
  assert.equal(screen.view.skillForm, true);
  const idWhileSkillForm = panel.chat.id;
  await panel.fromEditor("explain");
  await panel.onMessage({ type: "new" });
  assert.ok(screen.view && screen.view.skillForm, "Settings New skill form preserved");
  assert.equal(sendCalls.length, 2, "no hidden Explain turn behind skill form");
  assert.equal(panel.chat.id, idWhileSkillForm, "no hidden chat switch behind skill form");

  // 5. Settings with validation error (including pending blur validation): blocks Explain and preserves error.
  await screen.open("advanced");
  await screen.handle({ action: "set", field: "scratchFolder", value: "\\\\srv\\share\\x" });
  await panel.fromEditor("explain");
  assert.ok(screen.view && screen.view.noticeKind === "bad", "validation error preserved");
  assert.equal(sendCalls.length, 2);

  // 6. Settings with unsaved API key typed: blocks Explain and preserves Settings.
  await screen.open("connection");
  await screen.handle({ action: "keyDirty", dirty: true });
  await panel.fromEditor("explain");
  assert.ok(screen.view && screen.view.keyDirty, "unsaved API key preserved");
  assert.equal(sendCalls.length, 2);
  screen.close();

  // 7. Projects with New skill form open: blocks Explain and preserves the form.
  panel.projectsView = { page: "C:\\Work\\Proj", skillForm: true, notice: "", noticeKind: "" };
  await panel.fromEditor("explain");
  assert.ok(panel.projectsView && panel.projectsView.skillForm, "Projects New skill form preserved");
  assert.equal(sendCalls.length, 2);

  panel.projectsView = { page: "", noticeKind: "bad", notice: "Project unavailable" };
  await panel.fromEditor("explain");
  assert.equal(panel.projectsView, null);
  await screen.open("connection");
  screen.notice("Connection check failed", "bad");
  await panel.fromEditor("explain");
  assert.equal(screen.view, null);
  assert.equal(sendCalls.length, 4);
});

test("dismissAway clears the finished-chat banner without switching chats, preserves unread state, and shows subsequent completions", async () => {
  const active = Object.assign(Engine.newChat(), { title: "Chat B" });
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    chat: active,
    runs: new Map(),
    errors: new Map(),
    unreadChats: new Map([["chat-a", "done"], ["chat-d", "done"]]),
    awayDone: [{ id: "chat-a", title: "Chat A" }, { id: "chat-d", title: "Chat D" }],
    post() {},
  });
  assert.equal(panel.elsewhere()?.id, "chat-a");
  await panel.onMessage({ type: "dismissAway", id: "chat-a" });
  assert.equal(panel.chat, active, "stays on current chat");
  assert.equal(panel.unreadChats.get("chat-a"), "done", "unread marker preserved for dismissed chat");
  assert.equal(panel.elsewhere()?.id, "chat-d", "subsequent completion remains visible");
  await panel.onMessage({ type: "dismissAway", id: "chat-d" });
  assert.equal(panel.elsewhere(), null);
  assert.equal(panel.unreadChats.get("chat-d"), "done");
});

test("Unregistered Solder settings after an in-place update surface Reload Window guidance instead of a generic form error", async (t) => {
  cfgValues.clear();
  executedCommands.length = 0;
  updateGate = null;
  inspectOverride = null;
  const origPicker = api.window.showOpenDialog;
  const { screen } = makeSettings();
  t.after(() => {
    updateGate = null;
    inspectOverride = null;
    api.window.showOpenDialog = origPicker;
    screen.close();
  });

  // Simulate an in-place 0.12.10 -> 0.13.0 update where automaticMemory is registered, but new Brain settings are not yet loaded.
  inspectOverride = (k) => k === "automaticMemory" ? { defaultValue: false } : undefined;
  await screen.open("memory");
  assert.equal(screen.view.memoryMissing, false);
  assert.equal(screen.view.brainMissing, true);

  // Choosing a Brain folder via picker when VS Code rejects solder.brainFolder as unregistered gives clear reload guidance and does not trap Done.
  api.window.showOpenDialog = async () => [{ fsPath: "\\\\files.invalid\\share\\brain" }];
  updateGate = async () => {
    throw new Error("Unable to write to user settings because solder.brainFolder is not a registered configuration.");
  };
  await screen.handle({ action: "pickBrainFolder" });
  assert.equal(screen.view.needsReload, true);
  assert.equal(screen.view.noticeKind, "bad");
  assert.match(screen.view.notice, /solder\.brainFolder/);
  assert.match(screen.view.notice, /Developer: Reload Window/);
  assert.doesNotMatch(screen.view.notice, /Correct it or choose Done/);
  assert.deepEqual(screen.view.rejected, {});

  // Clicking Reload Window invokes workbench.action.reloadWindow.
  await screen.handle({ action: "reloadWindow" });
  assert.deepEqual(executedCommands, ["workbench.action.reloadWindow"]);

  // Any other unregistered Brain setting (brainRecall, brainAutoReview, brainEmbed) gets the same reload recovery path.
  for (const field of ["brainRecall", "brainAutoReview", "brainEmbed"]) {
    screen.view.needsReload = false;
    updateGate = async () => {
      throw new Error(`Unable to write to user settings because solder.${field} is not a registered configuration.`);
    };
    await screen.handle({ action: "set", field, value: field === "brainEmbed" ? "on" : "off" });
    assert.equal(screen.view.needsReload, true);
    assert.match(screen.view.notice, new RegExp(`solder\\.${field}`));
    assert.match(screen.view.notice, /close all VS Code windows/i);
    assert.match(screen.view.notice, /Developer: Reload Window/);
  }

  // Saving brainFolder successfully surfaces immediate confirmation that existing files were not moved or deleted.
  updateGate = null;
  inspectOverride = null;
  api.window.showOpenDialog = async () => [{ fsPath: "\\\\files.invalid\\share\\brain" }];
  await screen.handle({ action: "pickBrainFolder" });
  assert.equal(screen.view.noticeKind, "ok");
  assert.match(screen.view.notice, /Brain folder saved: \\\\files\.invalid\\share\\brain/);
  assert.match(screen.view.notice, /not moved or deleted/i);

  // P1 #5: Late pickBrainFolder validation completing AFTER Reset to default must NOT overwrite the default!
  const valEntered = Promise.withResolvers();
  const valGate = Promise.withResolvers();
  screen.hooks.validateBrainFolder = async () => { valEntered.resolve(); await valGate.promise; };
  api.window.showOpenDialog = async () => [{ fsPath: "Q:\\StalePickedBrain" }];
  const slowPick = screen.handle({ action: "pickBrainFolder" });
  await valEntered.promise;
  await screen.handle({ action: "resetBrainFolder" });
  assert.equal(cfgValues.get("brainFolder"), "", "resetBrainFolder saved empty default immediately");
  valGate.resolve();
  await slowPick;
  assert.equal(cfgValues.get("brainFolder"), "", "stale pickBrainFolder did not overwrite Reset to default");
  delete screen.hooks.validateBrainFolder;

  // P2 #1 (recheck): Serialized config.update writes guarantee Reset still wins even if pickBrainFolder already entered config.update
  const updEntered = Promise.withResolvers();
  const updGate = Promise.withResolvers();
  let firstUpdate = true;
  updateGate = async () => {
    if (firstUpdate) {
      firstUpdate = false;
      updEntered.resolve();
      await updGate.promise;
    }
  };
  api.window.showOpenDialog = async () => [{ fsPath: "Q:\\SlowUpdateBrain" }];
  const inFlightPick = screen.handle({ action: "pickBrainFolder" });
  await updEntered.promise;
  const resetAfter = screen.handle({ action: "resetBrainFolder" });
  updGate.resolve();
  await Promise.all([inFlightPick, resetAfter]);
  updateGate = null;
  assert.equal(cfgValues.get("brainFolder"), "", "serialized Reset runs after in-flight pickBrainFolder and wins");

  // Done closes cleanly without trapping the user on an uncorrectable registration error.
  await screen.handle({ action: "close" });
  assert.equal(screen.view, null);
});
