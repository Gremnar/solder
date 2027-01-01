// @ts-check
"use strict";
// High-latency share regressions for async attachments, queued path revalidation, and Settings instructions/skills.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = /** @type {any} */ (require("node:module"));

/** @type {Map<string, any>} */
const cfgVals = new Map();
/** @type {string[]} */
const infos = [];
const vscodeApi = /** @type {any} */ ({
  ConfigurationTarget: { Global: 1 },
  Uri: { file: (/** @type {string} */ fsPath) => ({ scheme: "file", fsPath }) },
  window: {
    showInformationMessage: async (/** @type {string} */ m) => { infos.push(m); },
    showWarningMessage: async () => undefined,
  },
  workspace: {
    isTrusted: true,
    textDocuments: [],
    getConfiguration: () => ({
      inspect: (/** @type {string} */ k) => ({ defaultValue: "", globalValue: cfgVals.get(k) }),
      get: (/** @type {string} */ k, /** @type {any} */ d) => cfgVals.has(k) ? cfgVals.get(k) : d,
      update: async (/** @type {string} */ k, /** @type {any} */ v) => { cfgVals.set(k, v); },
    }),
  },
});

const load = Module._load;
Module._load = (/** @type {string} */ name, /** @type {any[]} */ ...rest) => name === "vscode" ? vscodeApi : load.call(Module, name, ...rest);
const { SolderPanel } = require("../src/panel.js");
const { SettingsScreen } = require("../src/settings.js");
const { Engine } = require("../src/engine.js");
const { listSkills, listSkillsAsync } = require("../src/skills.js");
const { RunRegistry } = require("../src/runs.js");
Module._load = load;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** @param {string} root */
function makePanel(root) {
  const chatA = Object.assign(Engine.newChat(), { model: "model-a", title: "Chat A", titleSource: "user" });
  const chatB = Object.assign(Engine.newChat(), { model: "model-assist", title: "Chat B", titleSource: "user" });
  const removed = new Set();
  const panel = Object.assign(Object.create(SolderPanel.prototype), {
    context: { globalStorageUri: { fsPath: path.join(root, "storage") } },
    chat: chatA,
    drafts: new Map(),
    draftChats: new Map(),
    runs: new RunRegistry(),
    errors: new Map(),
    store: { removed, known: new Set(), save: async () => {} },
    knowledge: { pending: new Map(), memory: { cancel() {}, start() {} } },
    preview: {},
    setup: { view: null },
    settingsScreen: { view: null },
    projectsView: null,
    tools: {
      skillPaths: require("../src/tools.js").WorkspaceTools.prototype.skillPaths,
      root: () => root,
      roots: () => [root],
      rootOf: (/** @type {string} */ full) => full.toLowerCase().startsWith(root.toLowerCase()) ? root : "",
    },
    settings: () => ({ model: "model-a", modelLocked: false, toolModels: "", assistModels: ["model-assist"], readOnly: false, cacheDiscount: "off" }),
    folderOf: () => "",
    folderMissing: () => false,
    scratchNoteFor: () => "",
    showChat: async () => true,
    post() {},
    trackDraft(/** @type {any} */ c) { this.draftChats.set(c.id, c); },
  });
  return { panel, chatA, chatB, removed };
}

test("async attachFiles preserves exact order under out-of-order delays, stays bound to original chat and model, and drops if deleted", async (t) => {
  infos.length = 0;
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-lat-att-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  const f1 = path.join(root, "first.txt");
  const f2 = path.join(root, "second.txt");
  const f3 = path.join(root, "third.txt");
  const img = path.join(root, "pic.png");
  fs.writeFileSync(f1, "one\n");
  fs.writeFileSync(f2, "two\n");
  fs.writeFileSync(f3, "three\n");
  fs.writeFileSync(img, PNG_1X1);

  const origReadFile = fs.promises.readFile;
  const origStat = fs.promises.stat;
  let statCalls = 0;
  let readGate = /** @type {ReturnType<typeof Promise.withResolvers<void>> | null} */ (null);
  t.after(() => {
    fs.promises.readFile = origReadFile;
    fs.promises.stat = origStat;
  });

  // Delay first.txt longer than third.txt so completion order is reversed, and count stat calls.
  fs.promises.stat = async (/** @type {any} */ p, /** @type {any} */ opts) => {
    if (String(p).startsWith(root)) statCalls++;
    return origStat(p, opts);
  };
  fs.promises.readFile = async (/** @type {any} */ p, /** @type {any} */ opts) => {
    const s = String(p);
    if (readGate && s === f1) await readGate.promise;
    else if (s === f1) await new Promise((r) => setTimeout(r, 40));
    else if (s === f2) await new Promise((r) => setTimeout(r, 15));
    return origReadFile(p, opts);
  };

  // 1. Out-of-order async completion preserves exact input order AND skips duplicate stat when Explorer prefetches sizes.
  const { panel, chatA, chatB, removed } = makePanel(root);
  const sizes = new Map([[f1, 4], [f2, 4], [f3, 6], [img, PNG_1X1.length]]);
  await panel.attachFiles([f1, f2, f3, img].map((p) => vscodeApi.Uri.file(p)), sizes);
  assert.equal(statCalls, 0, "prefetched Explorer sizes avoid duplicate stat calls");
  assert.deepEqual(panel.attachments.map((/** @type {any} */ a) => a.name), ["first.txt", "second.txt", "third.txt", "pic.png"]);

  // 2. Switching to an Assist chat (chatB) while chatA's image+text attach is in flight still attaches to chatA using chatA's Tool model.
  panel.attachments = [{ id: "old", name: "old.txt", kind: "file" }];
  readGate = Promise.withResolvers();
  const pending = panel.attachFiles([vscodeApi.Uri.file(f1), vscodeApi.Uri.file(img)]);
  await new Promise((r) => setTimeout(r, 10));
  panel.removeAttachment("old");
  panel.chat = chatB;
  readGate.resolve();
  await pending;
  readGate = null;
  assert.deepEqual((panel.drafts.get(chatA.id) || []).map((/** @type {any} */ a) => a.name), ["first.txt", "pic.png"], "lands in original chat A with Tool model check");
  assert.deepEqual(panel.drafts.get(chatB.id) || [], [], "never leaks into switched chat B");

  // Explorer must capture the draft even before its first stat completes.
  panel.chat = chatA;
  panel.drafts.delete(chatA.id);
  const fromExplorer = panel.attachFromExplorer([vscodeApi.Uri.file(f1)]);
  panel.chat = chatB;
  await fromExplorer;
  assert.equal(panel.drafts.get(chatA.id)[0].name, "first.txt");
  assert.deepEqual(panel.drafts.get(chatB.id) || [], []);

  // A new draft while the Explorer stat is pending must not receive the earlier pick.
  panel.chat = chatA;
  const replaced = panel.attachFromExplorer([vscodeApi.Uri.file(f2)]);
  panel.attachments = [{ id: "fresh", kind: "paste", text: "another draft" }];
  await replaced;
  assert.deepEqual(panel.attachments.map((/** @type {any} */ a) => a.id), ["fresh"]);
  assert.match(infos.at(-1) || "", /draft changed/i);

  // 3. Deleting the target chat mid-async-read drops the draft cleanly without notices or resurrection.
  panel.chat = chatA;
  panel.drafts.delete(chatA.id);
  readGate = Promise.withResolvers();
  const pendingDel = panel.attachFiles([vscodeApi.Uri.file(f1), vscodeApi.Uri.file(f2)]);
  await new Promise((r) => setTimeout(r, 10));
  removed.add(chatA.id);
  readGate.resolve();
  await pendingDel;
  readGate = null;
  assert.equal(panel.drafts.get(chatA.id), undefined, "deleted chat never gets a resurrected draft");

  // 4. Image modified between stat and read is rejected cleanly.
  removed.delete(chatA.id);
  infos.length = 0;
  await panel.attachFiles([vscodeApi.Uri.file(img)], new Map([[img, PNG_1X1.length + 5]]));
  assert.equal(panel.attachments.length, 0);
  assert.ok(infos.some((m) => /changed while it was being read/.test(m)));
});

test("a failed Recycle Bin request never retries deletion on a replaced personal or project skill", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "solder-skill-"));
  const { panel } = makePanel(root);
  require("../src/projects.js").createProject(root);
  panel.projects = { has: () => true };
  const skills = path.join(root, "skills");
  cfgVals.set("skillsFolders", [skills]);
  t.after(() => {
    cfgVals.delete("skillsFolders");
    delete vscodeApi.workspace.fs;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const personal = path.join(skills, "sample.md");
  const project = path.join(root, ".solder", "skills", "other.md");
  for (const file of [personal, project]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "When to use: Testing\n\nExample");
  }
  const calls = /** @type {any[]} */ ([]);
  infos.length = 0;
  t.mock.method(vscodeApi.window, "showWarningMessage", async () => "Delete");
  vscodeApi.workspace.fs = { async delete(/** @type {{fsPath: string}} */ { fsPath }, /** @type {{useTrash: boolean}} */ { useTrash }) {
    calls.push([fsPath, useTrash]);
    await fs.promises.writeFile(fsPath, "newer revision");
    throw new Error("Recycle Bin unavailable");
  } };
  assert.equal(await panel.deleteSkill("sample"), false);
  await panel.projectSkill(root, "other", "delete");
  assert.deepEqual(calls, [[personal, true], [project, true]]);
  assert.equal(infos.filter(m => /Recycle Bin/.test(m)).length, 2);
});

test("sendQueued revalidates path attachments asynchronously without duplicate sync checks and honors deletion/recovery", async (t) => {
  infos.length = 0;
  cfgVals.clear();
  cfgVals.set("endpoint", "https://example.invalid/");
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-lat-q-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const present = path.join(root, "present.log");
  const missing = path.join(root, "missing.log");
  fs.writeFileSync(present, "ok\n");

  const origAccess = fs.promises.access;
  const origExistsSync = fs.existsSync;
  let syncPathChecks = 0;
  let asyncAccessCalls = 0;
  let gate = /** @type {ReturnType<typeof Promise.withResolvers<void>> | null} */ (null);
  t.after(() => {
    fs.promises.access = origAccess;
    fs.existsSync = origExistsSync;
  });
  fs.existsSync = (/** @type {any} */ p) => {
    if (String(p).startsWith(root)) syncPathChecks++;
    return origExistsSync(p);
  };
  fs.promises.access = async (/** @type {any} */ p, /** @type {any} */ mode) => {
    if (String(p).startsWith(root)) {
      asyncAccessCalls++;
      if (gate) await gate.promise;
    }
    return origAccess(p, mode);
  };

  // 1. Missing path triggers async check + recoverSteering reuse with ZERO sync share checks.
  const { panel, chatA, removed } = makePanel(root);
  panel.deliverDraftReply = () => {};
  const atts = [
    { id: "p1", kind: "path", full: present, name: "present.log", lines: 10 },
    { id: "p2", kind: "path", full: missing, name: "missing.log", lines: 10 },
  ];
  await panel.sendQueued(chatA, {
    text: "Check logs",
    restore: [{
      typed: "Check logs", chatId: chatA.id, kept: atts, attachments: atts,
      recipient: { model: "model-a", endpoint: "https://example.invalid/", project: "", readOnly: false },
    }],
  });
  assert.equal(asyncAccessCalls, 2, "both paths checked via fs.promises.access");
  assert.equal(syncPathChecks, 0, "recoverSteering reuses knownExists without sync existsSync");
  assert.deepEqual((panel.drafts.get(chatA.id) || []).map((/** @type {any} */ a) => a.name), ["present.log"]);
  assert.ok(infos.some((m) => /missing\.log \(no longer there\)/.test(m)));

  const beginMock = t.mock.method(panel, "beginRun", () => null);
  for (const change of ["folder", "permissions", "run"]) {
    panel.drafts.delete(chatA.id);
    gate = Promise.withResolvers();
    const pending = panel.sendQueued(chatA, { text: "Wait", restore: [{
      typed: "Wait", chatId: chatA.id, kept: [atts[0]], attachments: [atts[0]], recipient: panel.steerRecipient(chatA),
    }] });
    if (change === "folder") panel.folderOf = () => "new";
    if (change === "permissions") vscodeApi.workspace.isTrusted = false;
    if (change === "run") panel.runs.add({ id: chatA.id, chat: chatA, engine: {}, tools: {} });
    gate.resolve();
    await pending;
    assert.equal(beginMock.mock.callCount(), 0, change);
    assert.equal(panel.drafts.get(chatA.id)[0].name, "present.log", change);
    panel.folderOf = () => "";
    vscodeApi.workspace.isTrusted = true;
    panel.runs = new RunRegistry();
  }

  // 2. Chat deleted while async path revalidation is in flight starts nothing and recovers nothing.
  panel.drafts.delete(chatA.id);
  gate = Promise.withResolvers();
  const qPromise = panel.sendQueued(chatA, {
    text: "Should drop",
    restore: [{
      typed: "Should drop", chatId: chatA.id, kept: [atts[0]], attachments: [atts[0]],
      recipient: { model: "model-a", endpoint: "https://example.invalid/", project: "", readOnly: false },
    }],
  });
  await new Promise((r) => setTimeout(r, 10));
  removed.add(chatA.id);
  gate.resolve();
  await qPromise;
  gate = null;
  assert.equal(beginMock.mock.callCount(), 0, "deleted chat never begins a run");
  assert.equal(panel.drafts.get(chatA.id), undefined, "deleted chat never recovers a draft");
});

test("instructionsStatusAsync and listSkillsAsync match sync semantics off the UI thread, and Settings avoids 1.5s Skills polling and unrelated rescans", async (t) => {
  cfgVals.clear();
  cfgVals.set("instructionFiles", ["AGENTS.md", "CLAUDE.md"]);
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-lat-set-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const orgSkills = path.join(root, "org-skills");
  const userSkills = path.join(root, "user-skills");
  for (const d of [ws, outside, orgSkills, userSkills]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "# Rules\n");
  fs.writeFileSync(path.join(outside, "escape.md"), "# Outside\n");
  // Verify symlink escape containment if platform permits creating file symlinks; always verify normal matching.
  let symlinkCreated = false;
  try { fs.symlinkSync(path.join(outside, "escape.md"), path.join(ws, "CLAUDE.md")); symlinkCreated = true; } catch { /* unprivileged Windows without Developer Mode */ }

  fs.writeFileSync(path.join(orgSkills, "shared.md"), "When to use: Org version.\n\nOrg body.\n");
  fs.writeFileSync(path.join(orgSkills, "alpha.md"), "When to use: Alpha.\n\nAlpha body.\n");
  fs.writeFileSync(path.join(userSkills, "shared.md"), "When to use: User duplicate.\n\nUser body.\n");
  fs.writeFileSync(path.join(userSkills, "beta.md"), "When to use: Beta.\n\nBeta body.\n");

  const { panel } = makePanel(ws);
  const asyncInstr = await panel.instructionsStatusAsync();
  const syncInstr = panel.instructionsStatus();
  assert.deepEqual(asyncInstr, syncInstr);
  assert.deepEqual(asyncInstr.found, ["AGENTS.md"], symlinkCreated ? "symlink escaping workspace is rejected" : "normal instruction file found");

  const syncSkills = listSkills([orgSkills, userSkills]);
  const asyncSkills = await listSkillsAsync([orgSkills, userSkills]);
  assert.deepEqual(asyncSkills, syncSkills, "listSkillsAsync matches sync folder priority and alphabetical ordering");
  assert.deepEqual(asyncSkills.map((s) => `${s.name}:${s.when}`), ["alpha:Alpha.", "shared:Org version.", "beta:Beta."]);

  // SettingsScreen: no 1.5s Skills polling, no share rescan on unrelated field save, and stale async refresh discarded on close.
  let instrCalls = 0;
  let skillCalls = 0;
  let homeCalls = 0;
  let skillGate = /** @type {ReturnType<typeof Promise.withResolvers<any[]>> | null} */ (null);
  const screen = new SettingsScreen(
    /** @type {any} */ ({ globalStorageUri: { fsPath: path.join(root, "storage") }, extension: { packageJSON: { version: "0.12.4" } } }),
    /** @type {any} */ ({ get: async () => "k", elsewhere: async () => false, save: async () => {} }),
    /** @type {any} */ ({
      models: () => [], docs: () => null, refreshDocs() {}, startEmbedding() {}, stopEmbedding() {}, raiseEmbedBudget() {},
      instructions: async () => { instrCalls++; return asyncInstr; },
      openInstructions: async () => "",
      refreshModels: async () => {},
      skills: async () => {
        skillCalls++;
        if (skillGate) return skillGate.promise;
        return asyncSkills;
      },
      skillsHome: async () => { homeCalls++; return userSkills; }, newSkill: async () => "", interviewSkill: async () => {},
      createSkill: async () => ({ file: "" }), deleteSkill: async () => false,
      orgSkillsFolders: async () => [orgSkills],
      testEmbedding: async () => ({ dims: 1, tokens: 1 }), visible: () => true,
    }),
    () => {},
  );
  t.after(() => screen.close());

  await screen.open("connection");
  assert.equal(instrCalls, 1);
  assert.equal(skillCalls, 1);

  // Unrelated field save (effort) must not rescan instructions or skills.
  await screen.handle({ action: "set", field: "effort", value: "medium" });
  assert.equal(instrCalls, 1, "unrelated field save reuses instructionsHere");
  assert.equal(skillCalls, 1, "unrelated field save reuses skills");
  assert.equal(homeCalls, 1, "unrelated field save reuses the skills home");
  assert.equal(screen.view.skillsHome, userSkills);

  // Switching to Skills refreshes once; waiting >1.7s does NOT poll skills again.
  await screen.handle({ action: "tab", tab: "skills" });
  assert.equal(skillCalls, 2, "tab switch to Skills triggers one async refresh");
  await new Promise((r) => setTimeout(r, 1750));
  assert.equal(skillCalls, 2, "idle Skills tab does not poll every 1.5s");

  // A save waiting on key storage must not roll back a newer Skills refresh.
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  const keyRead = t.mock.method(screen.key, "get", async () => { started.resolve(); await wait.promise; return "k"; });
  const save = screen.handle({ action: "set", field: "effort", value: "high" });
  await started.promise;
  skillGate = Promise.withResolvers();
  skillGate.resolve([]);
  await screen.refreshSkills();
  wait.resolve();
  await save;
  keyRead.mock.restore();
  assert.deepEqual(screen.view.skills, []);

  // Stale async refresh that resolves after close/reopen does not clobber the newer screen.
  skillGate = Promise.withResolvers();
  const staleRefresh = screen.refreshSkills();
  screen.close();
  skillGate.resolve([{ name: "stale", when: "old", text: "old", path: path.join(userSkills, "stale.md"), cut: false, problem: "" }]);
  skillGate = null;
  await staleRefresh;
  assert.equal(screen.view, null, "late async skills result never resurrects closed screen");
});

test("SMB syscall reductions: cold/warm read_file, mapped-drive edit/write without diag stall, symbols namedPaths fix, and parallel worker regexSearch", async (t) => {
  const { WorkspaceTools, namedPaths } = require("../src/tools.js");
  const { runWorkerTask } = require("../src/worker.js");
  const { PathLock } = require("../src/runs.js");

  // 1. namedPaths ignores outline symbol lines like "function Get-Greeting 1–4" while keeping real paths.
  const parsed = namedPaths("sub/app.ps1: 42 lines. Each entry: kind, name, lines.\nfunction Get-Greeting 1–4\n  method Helper 5–9\nsrc/util.js 10–15:");
  assert.deepEqual(parsed, ["sub/app.ps1", "src/util.js"]);

  // 2. Parallel worker regexSearch preserves deterministic input order across multiple files.
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "solder-lat-smb-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const ws = path.join(root, "ws");
  const deep = path.join(ws, "a", "b", "c", "d");
  fs.mkdirSync(deep, { recursive: true });
  const psFile = path.join(deep, "script.ps1");
  fs.writeFileSync(psFile, "function Get-Greeting {\r\n  return 'hello'\r\n}\r\n");
  const ps2 = path.join(deep, "other.ps1");
  fs.writeFileSync(ps2, "function Get-Other {\r\n  return 'hello'\r\n}\r\n");

  const searchRes = await runWorkerTask("regexSearch", {
    pattern: "hello", flags: "i",
    items: [
      { shown: "a/b/c/d/script.ps1", file: psFile },
      { shown: "a/b/c/d/other.ps1", file: ps2 },
    ],
    one: false, countOnly: false, maxPerFile: 50, maxLines: 200, maxFound: 300, maxFileBytes: 1_000_000, deadlineMs: 5_000,
  }, { timeoutMs: 6_000 });
  assert.equal(searchRes.badRegex, false);
  assert.deepEqual(searchRes.lines.map((/** @type {string} */ l) => l.split(":")[0]), ["a/b/c/d/script.ps1", "a/b/c/d/other.ps1"]);

  // 3. Measure workspace syscalls on 5-segment path through real SolderPanel.host -> WorkspaceTools.forChat.
  const isWs = (/** @type {any} */ p) => typeof p === "string" && path.resolve(p).toLowerCase().startsWith(ws.toLowerCase());
  const origStatSync = fs.statSync, origLstatSync = fs.lstatSync, origOpenSync = fs.openSync, origReadSync = fs.readFileSync, origRealNative = fs.realpathSync.native;
  const origPStat = fs.promises.stat, origPLstat = fs.promises.lstat, origPRead = fs.promises.readFile, origPReal = fs.promises.realpath;
  let wsSync = 0, wsAsync = 0, wsVsc = 0, openDocCalls = 0;
  const reset = () => { wsSync = 0; wsAsync = 0; wsVsc = 0; openDocCalls = 0; };
  const mappedOf = (/** @type {string} */ p) => "\\\\fileserver\\share\\ws" + path.resolve(p).slice(ws.length);

  t.mock.method(fs, "statSync", (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsSync++; return origStatSync.call(fs, p, ...a); });
  t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsSync++; return origLstatSync.call(fs, p, ...a); });
  t.mock.method(fs, "openSync", (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsSync++; return origOpenSync.call(fs, p, ...a); });
  t.mock.method(fs, "readFileSync", (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsSync++; return origReadSync.call(fs, p, ...a); });
  t.mock.method(fs.realpathSync, "native", (/** @type {any} */ p, /** @type {any[]} */ ...a) => {
    if (isWs(p)) { wsSync++; return mappedOf(origRealNative.call(fs.realpathSync, p, ...a)); }
    return origRealNative.call(fs.realpathSync, p, ...a);
  });
  t.mock.method(fs.promises, "stat", async (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsAsync++; return origPStat.call(fs.promises, p, ...a); });
  t.mock.method(fs.promises, "lstat", async (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsAsync++; return origPLstat.call(fs.promises, p, ...a); });
  t.mock.method(fs.promises, "readFile", async (/** @type {any} */ p, /** @type {any[]} */ ...a) => { if (isWs(p)) wsAsync++; return origPRead.call(fs.promises, p, ...a); });
  t.mock.method(fs.promises, "realpath", async (/** @type {any} */ p, /** @type {any[]} */ ...a) => {
    if (isWs(p)) { wsAsync++; return mappedOf(await origPReal.call(fs.promises, p, ...a)); }
    return origPReal.call(fs.promises, p, ...a);
  });

  const docs = /** @type {any[]} */ ([]);
  const prevWsFolders = vscodeApi.workspace.workspaceFolders;
  const prevDocs = vscodeApi.workspace.textDocuments;
  const prevFs = vscodeApi.workspace.fs;
  const prevOpen = vscodeApi.workspace.openTextDocument;
  const prevApply = vscodeApi.workspace.applyEdit;
  const prevLangs = vscodeApi.languages;
  const prevRange = vscodeApi.Range;
  const prevWE = vscodeApi.WorkspaceEdit;
  const prevEol = vscodeApi.EndOfLine;
  const prevFT = vscodeApi.FileType;
  const prevDiagSev = vscodeApi.DiagnosticSeverity;
  const prevTabGroups = vscodeApi.window.tabGroups;
  const prevVis = vscodeApi.window.visibleTextEditors;
  t.after(() => {
    vscodeApi.workspace.workspaceFolders = prevWsFolders;
    vscodeApi.workspace.textDocuments = prevDocs;
    vscodeApi.workspace.fs = prevFs;
    vscodeApi.workspace.openTextDocument = prevOpen;
    vscodeApi.workspace.applyEdit = prevApply;
    vscodeApi.languages = prevLangs;
    vscodeApi.Range = prevRange;
    vscodeApi.WorkspaceEdit = prevWE;
    vscodeApi.EndOfLine = prevEol;
    vscodeApi.FileType = prevFT;
    vscodeApi.DiagnosticSeverity = prevDiagSev;
    vscodeApi.window.tabGroups = prevTabGroups;
    vscodeApi.window.visibleTextEditors = prevVis;
  });

  vscodeApi.FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
  vscodeApi.EndOfLine = { LF: 1, CRLF: 2 };
  vscodeApi.DiagnosticSeverity = { Error: 0, Warning: 1 };
  vscodeApi.Range = class { constructor(/** @type {any} */ a, /** @type {any} */ b) { this.start = a; this.end = b; } };
  vscodeApi.WorkspaceEdit = class { constructor() { this.ops = /** @type {any[]} */ ([]); } replace(/** @type {any} */ uri, /** @type {any} */ range, /** @type {string} */ text) { this.ops.push({ uri, range, text }); } };
  vscodeApi.languages = { onDidChangeDiagnostics: () => ({ dispose() {} }), getDiagnostics: () => [] };
  vscodeApi.window.tabGroups = { all: [], close: async () => {} };
  vscodeApi.window.visibleTextEditors = [];
  vscodeApi.workspace.workspaceFolders = [{ uri: { scheme: "file", fsPath: ws }, name: "ws", index: 0 }];
  vscodeApi.workspace.textDocuments = docs;
  vscodeApi.workspace.fs = {
    stat: async (/** @type {{fsPath: string}} */ uri) => {
      if (isWs(uri.fsPath)) wsVsc++;
      const st = await origPStat.call(fs.promises, uri.fsPath);
      return { type: st.isDirectory() ? 2 : 1, size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs };
    },
    createDirectory: async (/** @type {{fsPath: string}} */ uri) => {
      if (isWs(uri.fsPath)) wsVsc++;
      await fs.promises.mkdir(uri.fsPath, { recursive: true });
    },
  };
  vscodeApi.workspace.openTextDocument = async (/** @type {{fsPath: string}} */ uri) => {
    const existing = docs.find((d) => d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase());
    if (existing) return existing;
    if (isWs(uri.fsPath)) { wsVsc++; openDocCalls++; }
    const text = await origPRead.call(fs.promises, uri.fsPath, "utf8");
    const doc = {
      uri, languageId: "powershell", isDirty: false, isClosed: false, version: 1, eol: 2, _text: text,
      get lineCount() { return this._text.split(/\r?\n/).length; },
      lineAt(/** @type {number} */ i) { return { text: this._text.split(/\r?\n/)[i] || "" }; },
      getText() { return this._text; },
      positionAt(/** @type {number} */ off) { const h = this._text.slice(0, off).split("\n"); return { line: h.length - 1, character: h[h.length - 1].length }; },
      offsetAt(/** @type {{line: number, character: number}} */ pos) { const ls = this._text.split("\n"); let o = 0; for (let i = 0; i < pos.line; i++) o += ls[i].length + 1; return o + pos.character; },
      save: async () => { wsVsc++; fs.writeFileSync(uri.fsPath, doc._text, "utf8"); doc.isDirty = false; return true; },
    };
    docs.push(doc);
    return doc;
  };
  vscodeApi.workspace.applyEdit = async (/** @type {any} */ edit) => {
    wsVsc++;
    for (const op of edit.ops) {
      const d = docs.find((x) => x.uri.fsPath.toLowerCase() === op.uri.fsPath.toLowerCase());
      if (!d) return false;
      const s = d.offsetAt(op.range.start), e = d.offsetAt(op.range.end);
      d._text = d._text.slice(0, s) + op.text + d._text.slice(e);
      d.isDirty = true; d.version++;
    }
    return true;
  };

  const gs = path.join(root, "gs");
  fs.mkdirSync(gs, { recursive: true });
  cfgVals.set("readOnly", false);
  t.after(() => cfgVals.delete("readOnly"));
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: gs }, subscriptions: [] }));
  const scoped = tools.forChat({});
  const chat = Object.assign(Engine.newChat(), { model: "model-a", messages: [{ role: "user", content: "edit" }] });
  const host = Object.assign(Object.create(SolderPanel.prototype), {
    tools: scoped, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false, currentInfo: () => null },
  }).host({ tools: scoped });
  const ctx = { chat, signal: new AbortController().signal, reason: null, waitedApproval: false, onChange: async () => {} };

  // Cold read_file: 0 sync calls, 0 openTextDocument calls (single async read).
  reset();
  const r1 = { path: "a/b/c/d/script.ps1" };
  let launch = await host.prepareReads([r1], ctx.signal);
  const res1 = await launch(() => { host.needsApproval("read_file", r1); return host.runTool("read_file", r1, ctx); });
  assert.ok(!res1.failed && res1.output.includes("Get-Greeting"));
  assert.equal(wsSync, 0, "cold read_file does zero sync workspace syscalls");
  assert.equal(openDocCalls, 0, "cold read_file skips openTextDocument");

  // Same-dir 2nd read_file: <= 8 total workspace calls, 0 sync calls.
  reset();
  const r2 = { path: "a/b/c/d/other.ps1" };
  launch = await host.prepareReads([r2], ctx.signal);
  const res2 = await launch(() => { host.needsApproval("read_file", r2); return host.runTool("read_file", r2, ctx); });
  assert.ok(!res2.failed && res2.output.includes("Get-Other"));
  assert.equal(wsSync, 0, "warm read_file does zero sync workspace syscalls");
  assert.ok(wsSync + wsAsync + wsVsc <= 8, `expected <=8 total ws ops for same-dir read_file, got ${wsSync + wsAsync + wsVsc}`);

  // Mapped-drive edit_file on closed .ps1: <= 12 total ws ops, plainAnchor recorded, and NO 2-4s diag stall!
  reset();
  const tEdit = Date.now();
  const eArgs = { path: "a/b/c/d/script.ps1", old_text: "'hello'", new_text: "'world'" };
  host.needsApproval("edit_file", eArgs);
  const ed = await host.runTool("edit_file", eArgs, ctx);
  const editMs = Date.now() - tEdit;
  assert.ok(!ed.failed && ed.change?.plainAnchor, "mapped-drive edit succeeds and preserves plainAnchor");
  assert.ok(wsSync + wsAsync + wsVsc <= 12, `expected <=12 total ws ops for edit_file, got ${wsSync + wsAsync + wsVsc}`);
  assert.ok(editMs < 500, `clean closed .ps1 edit must not stall 2-4s on diagnostics (took ${editMs}ms)`);
});
