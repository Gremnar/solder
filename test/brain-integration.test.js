// @ts-check
"use strict";
/**
 * Stage 2 Brain end-to-end integration tests:
 *  1. Zero workspace-folder filesystem calls even when workspace points at an unresolvable mapped path.
 *  2. Tool + Assist contextual recall (<brain_evidence>), prompt-cache replay, external edit revalidation,
 *     in-turn brain_page CRUD + read-only narrowing, and # The PC hostname injection.
 *  3. Maintenance auto-review (unbilled Assist) + manual Start (single-use Tool approval token).
 *  4. Settings -> Memory UI actions, legacy knowledge.sqlite import/export banner, and exportGuard protection.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Engine } = require("../src/engine.js");
const { systemPrompt } = require("../src/prompt.js");
const { BrainService, RECALLED_CHANGED_ERROR } = require("../src/brain-service.js");
const { logicalProject, createProject } = require("../src/projects.js");
const { exportGuard } = require("../src/export-guard.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "solder-brain-int-"));
}

/** Build a lightweight fake panel + VS Code API wired to BrainService. */
function makeServiceFixture(t, opts = {}) {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const storage = path.join(dir, "storage");
  const brainFolder = opts.brainFolder || path.join(storage, "brain");
  const posted = /** @type {any[]} */ ([]);
  const warnings = /** @type {string[]} */ ([]);
  const answers = /** @type {string[]} */ (opts.answers || []);
  const settingsObj = {
    endpoint: "https://gateway.invalid/v1/chat/completions",
    model: "model-tool",
    assistModels: ["model-assist"],
    toolModels: "",
    readOnly: !!opts.readOnly,
    automaticMemory: true,
    brainFolder: opts.brainFolder || "",
    brainRecall: true,
    brainAutoReview: true,
    brainEmbed: false,
    embeddingModel: "",
    meaningFloor: 0,
    compactAt: 100_000,
    maxRounds: 10,
    assistMaxRounds: 10,
    assistCarryTokens: 100_000,
    assistSessionBlock: "session",
  };
  const chat = { ...Engine.newChat(), titleSource: "user", project: opts.project || "" };
  const api = {
    workspace: { isTrusted: true },
    Uri: { file: (/** @type {string} */ p) => ({ fsPath: p }) },
    window: {
      showWarningMessage: async (/** @type {string} */ msg) => { warnings.push(msg); return answers.shift(); },
      showSaveDialog: async () => opts.saveTarget ? { fsPath: opts.saveTarget } : undefined,
    },
  };
  const panel = {
    context: { globalStorageUri: { fsPath: storage } },
    chat,
    models: [{ id: "model-tool", name: "Tool" }, { id: "model-assist", name: "Assist" }],
    runs: new Map(),
    view: { visible: true, webview: { postMessage: (/** @type {any} */ m) => { posted.push(m); return Promise.resolve(true); } } },
    settings: () => ({ ...settingsObj }),
    post: () => {},
    flashBrain: (/** @type {string} */ label) => posted.push({ type: "brainFlash", label }),
    replyFor: opts.replyFor || (async () => ({ content: '{"changes": []}', calls: [] })),
    store: { all: () => [], open: () => null },
  };
  const service = new BrainService(api, panel);
  service.grantEndpointConsent(settingsObj.endpoint);
  return { dir, storage, brainFolder, api, panel, settingsObj, chat, service, posted, warnings, answers };
}

test("Brain works with zero workspace-folder filesystem calls even on an unresolvable mapped path", async (t) => {
  const f = makeServiceFixture(t);
  // Spy on fs.realpathSync.native to prove Brain never probes workspace folders
  const origNative = fs.realpathSync.native;
  let nativeCalls = 0;
  /** @type {any} */ (fs.realpathSync).native = function (...args) {
    nativeCalls++;
    return origNative.apply(this, args);
  };
  t.after(() => { /** @type {any} */ (fs.realpathSync).native = origNative; });

  // Point chat at an unresolvable Z:\ mapped path
  f.chat.home = "Z:\\unresolvable-share\\project";
  f.chat.folder = "Z:\\unresolvable-share\\project\\sub";
  const saved = f.service.brain().wiki.save({
    title: "VPN Build Note",
    body: "Use offline artifacts on isolated networks.",
    scope: "global",
  });
  const res = await f.service.engineAdapter().recall(f.chat, 0, "offline artifacts VPN build");
  assert.ok(res && res.rows.length === 1);
  assert.equal(res.rows[0].id, saved.id);
  assert.equal(nativeCalls, 0, "Brain must never call fs.realpathSync.native on workspace folders");
});

test("End-to-end Tool + Assist recall, replay, external edit revalidation, brain_page CRUD, read-only narrowing, and # The PC", async (t) => {
  const f = makeServiceFixture(t);
  const b = f.service.brain();
  const seeded = b.wiki.save({
    title: "Firmware Checksum",
    body: "Firmware image checksums use SHA-256 on port 9100.",
    scope: "global",
  });
  const adapter = f.service.engineAdapter();

  // 1. Tool lane: recall injects <brain_evidence> ephemerally, # The PC + Brain intro appear in systemPrompt,
  //    brain_page save executes in-turn and drops edited page from replay, and external edit triggers revalidation error.
  const sentReqs = /** @type {any[]} */ ([]);
  let toolStep = 0;
  const host = {
    brain: adapter,
    systemPrompt: async (/** @type {any} */ ch) => {
      const st = adapter.active(ch);
      return systemPrompt({ workspace: "C:\\work\\app", brainIntro: st.brainIntro, pcNote: st.pcNote });
    },
    needsApproval: () => null,
    runTool: async () => ({ output: "ok", summary: "ok" }),
    save: async () => {},
  };
  const engine = new Engine({
    host,
    settings: () => f.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        req.beforeAttempt?.();
        sentReqs.push(req);
        toolStep++;
        if (toolStep === 1) {
          return {
            content: "",
            calls: [{
              id: "bp1",
              name: "brain_page",
              arguments: JSON.stringify({ action: "save", title: "Release Port", body: "Deploy proxy runs on port 9200." }),
            }],
            finishReason: "tool_calls",
          };
        }
        return { content: "Saved and checked.", calls: [], finishReason: "stop" };
      },
    },
    onEvent: () => {},
  });

  await engine.ask(f.chat, "Which checksum runs on port 9100?");
  assert.equal(sentReqs.length, 2);
  assert.ok(sentReqs[0].messages[0].content.includes("# The PC\nSolder is running on "));
  assert.ok(sentReqs[0].messages[0].content.includes("# The Brain"));
  assert.ok(sentReqs[0].tools.some((/** @type {any} */ td) => td.function.name === "brain_page"));
  assert.ok(sentReqs[0].tools.some((/** @type {any} */ td) => td.function.name === "queue_brain_maintenance"));
  assert.ok(sentReqs[0].messages[1].content.includes("<brain_evidence>"));
  assert.ok(!f.chat.messages[0].content.includes("<brain_evidence>"), "<brain_evidence> never persisted in chat JSON");
  assert.equal(f.chat.messages[0].meta.brainRecall.pages[0].id, seeded.id);
  // Default write scope outside a named project is "global"
  const created = b.wiki.pages({ allScopes: true }).find((p) => p.title === "Release Port");
  assert.ok(created && created.scope === "global");

  // External disk edit to the recalled page triggers pre-request revalidation failure
  b.wiki.save({ id: seeded.id, expected: seeded.revision, title: seeded.title, body: "Changed to SHA-512 on port 9100." });
  const events = /** @type {any[]} */ ([]);
  const engine2 = new Engine({
    host,
    settings: () => f.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        return { content: "should not reach", calls: [] };
      },
    },
    onEvent: (e) => events.push(e),
  });
  await engine2.ask(f.chat, "Follow-up question");
  assert.ok(events.some((e) => e.type === "error" && e.message === RECALLED_CHANGED_ERROR));

  // 2. Read-only mode narrows brain_page to index/search/read and omits queue_brain_maintenance
  f.settingsObj.readOnly = true;
  const roDefs = adapter.toolDefinitions(f.chat);
  assert.deepEqual(roDefs.map((d) => d.function.name), ["brain_page", "recall_history"]);
  assert.deepEqual(roDefs[0].function.parameters.properties.action.enum, ["index", "search", "read"]);

  // 3. Assist lane receives ephemeral <brain_evidence> on wire message without persisting it in meta.sent
  f.settingsObj.readOnly = false;
  const assistChat = { ...Engine.newChat(), model: "model-assist", titleSource: "user" };
  const assistSent = /** @type {any[]} */ ([]);
  const assistEngine = new Engine({
    host: {
      ...host,
      assistContext: async () => ({ workspace: "C:\\work\\app", readOnly: false }),
    },
    settings: () => f.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        assistSent.push(req);
        return { content: "Assist answer.", calls: [], finishReason: "stop", session: { id: "s1" } };
      },
    },
    onEvent: () => {},
  });
  await assistEngine.ask(assistChat, "What checksum algorithm is used on port 9100?");
  assert.equal(assistSent.length, 1);
  assert.ok(assistSent[0].messages[0].content.includes("<brain_evidence>"));
  assert.ok(assistSent[0].messages[0].content.includes("SHA-512"));
  assert.ok(!String(assistChat.messages[0].meta?.sent || "").includes("<brain_evidence>"));
});

test("Maintenance Assist auto-review, manual Start Tool billing confirmation, legacy banner, and exportGuard", async (t) => {
  const f = makeServiceFixture(t, {
    answers: ["Run maintenance"],
    replyFor: async () => ({
      content: JSON.stringify({
        changes: [{ action: "save", title: "Maintained Page", body: "Captured by maintenance review.", scope: "global" }],
      }),
      calls: [],
    }),
  });

  // Queue a review item and run automatic unbilled Assist IdleReview
  f.chat.messages.push({ role: "user", content: "Use UTF-8." });
  f.service.brain().queue.queueManual({ chatId: f.chat.id, reason: "Capture decision", messages: f.chat.messages });
  const committed = await f.service.runIdleReview();
  assert.equal(committed, true);
  assert.ok(f.service.brain().wiki.pages({ allScopes: true }).some((p) => p.title === "Maintained Page"));

  // Manual Start with no Assist models prompts for billed Tool model confirmation
  f.panel.models = [{ id: "model-tool", name: "Tool" }];
  f.chat.messages.push({ role: "user", content: "Use LF." });
  f.service.brain().queue.queueManual({ chatId: f.chat.id, reason: "Second review", messages: f.chat.messages });
  const manualRes = await f.service.startManualMaintenance();
  assert.equal(manualRes.processed, 1);
  assert.ok(f.warnings.some((w) => w.includes("model-tool")));

  // Logical project UUID persisted lazily in .solder/project.json with zero realpathSync checks
  const projDir = path.join(f.dir, "my-proj");
  fs.mkdirSync(projDir, { recursive: true });
  createProject(projDir, "My Proj");
  const lp1 = logicalProject(projDir);
  const lp2 = logicalProject(projDir);
  assert.ok(lp1 && lp2 && lp1.id === lp2.id && lp1.title === "My Proj");

  // Legacy knowledge.sqlite banner import leaves knowledge.sqlite untouched
  const legacyDb = path.join(f.storage, "knowledge.sqlite");
  fs.mkdirSync(f.storage, { recursive: true });
  const db = new DatabaseSync(legacyDb);
  db.exec("CREATE TABLE memory_items (scope TEXT, id TEXT, rev TEXT NOT NULL, created INTEGER, updated INTEGER, topic TEXT, body TEXT, data BLOB, PRIMARY KEY(scope, id));");
  db.prepare("INSERT INTO memory_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "personal", "m1", "r1", 1700000000000, 1700000000000, "t1", "b1",
    Buffer.from(JSON.stringify({ topic: "shell", kind: "Decision", text: "Always use PowerShell.", source: null }))
  );
  db.close();

  await f.service.handleUI({ reqId: 1, action: "overview" });
  const ov = f.posted.at(-1);
  assert.equal(ov.legacy.show, true);
  assert.equal(ov.legacy.personal, 1);
  await f.service.handleUI({ reqId: 2, action: "importLegacyPersonal" });
  assert.equal(f.posted.at(-1).imported, 1);
  assert.equal(fs.existsSync(legacyDb), true);

  // exportGuard protects brainFolder wiki/ and top-level aboutme*.md if user points brainFolder inside a project
  const insideBrain = path.join(projDir, "my-brain");
  fs.mkdirSync(path.join(insideBrain, "wiki"), { recursive: true });
  fs.writeFileSync(path.join(insideBrain, "aboutme.md"), "Private standing notes.\n");
  const guard = await exportGuard(projDir, path.join(f.dir, "out.zip"), f.storage, { brain: insideBrain });
  assert.equal(await guard.exclude(path.join(insideBrain, "wiki")), true);
  await assert.rejects(() => guard.read(path.join(insideBrain, "aboutme.md"), 1024));
});
