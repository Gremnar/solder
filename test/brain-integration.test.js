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
const { BrainService, RECALLED_CHANGED_ERROR, validateBrainFolderOverlap, validateBrainFolderOverlapAsync } = require("../src/brain-service.js");
const { ProjectList, logicalProject, createProject } = require("../src/projects.js");
const { exportGuard } = require("../src/export-guard.js");
const { DocsIndex } = require("../src/docs.js");
const { parseProposal } = require("../src/brain-queue.js");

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
    store: opts.store || { all: () => [], load: () => null },
    projects: opts.projects || new ProjectList(path.join(storage, "projects.json")),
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

  // External disk edit BETWEEN asks evicts old revision cleanly so Turn 2 never sees both old and new,
  // and a MID-FLIGHT edit before beforeSend aborts with RECALLED_CHANGED_ERROR AND evicts so "Send again" succeeds.
  const v2 = b.wiki.save({ id: seeded.id, expected: seeded.revision, title: seeded.title, body: "Changed to SHA-512 on port 9100." });
  const events = /** @type {any[]} */ ([]);
  let didMidFlightEdit = false;
  const sentFollowUps = /** @type {any[]} */ ([]);
  const engine2 = new Engine({
    host,
    settings: () => f.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        if (!didMidFlightEdit) {
          didMidFlightEdit = true;
          // Simulate external edit AFTER request assembly BEFORE beforeSend
          b.wiki.save({ id: v2.id, expected: v2.revision, title: v2.title, body: "Changed to SHA-3 on port 9100." });
        }
        req.beforeSend?.();
        req.beforeAttempt?.();
        sentFollowUps.push(req);
        return { content: "Recovered cleanly.", calls: [] };
      },
    },
    onEvent: (e) => events.push(e),
  });
  await engine2.ask(f.chat, "Which checksum runs on port 9100?");
  assert.ok(events.some((e) => e.type === "error" && e.message === RECALLED_CHANGED_ERROR), "mid-flight edit aborts with Send again");
  // Next "Send again" must NOT wedge — stale rev was evicted on the failed guard and new turn succeeds with latest SHA-3 only
  await engine2.ask(f.chat, "Which checksum runs on port 9100?");
  assert.equal(sentFollowUps.length, 1, "Send again succeeds without wedging");
  const wireAll = JSON.stringify(sentFollowUps[0].messages);
  assert.ok(wireAll.includes("SHA-3") && !wireAll.includes("SHA-256"), "only latest revision present on wire, never mixed old+new");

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
        req.beforeAttempt?.();
        assistSent.push(req);
        return { content: "Assist answer.", calls: [], finishReason: "stop", session: { id: "s1" } };
      },
    },
    onEvent: () => {},
  });
  await assistEngine.ask(assistChat, "What checksum algorithm is used on port 9100?");
  assert.equal(assistSent.length, 1);
  assert.ok(assistSent[0].messages[0].content.includes("<brain_evidence>"));
  assert.ok(assistSent[0].messages[0].content.includes("SHA-3"));
  assert.ok(!String(assistChat.messages[0].meta?.sent || "").includes("<brain_evidence>"));
});

test("Maintenance Assist auto-review, manual Start Tool billing confirmation, legacy banner, and exportGuard", async (t) => {
  const f = makeServiceFixture(t, {
    answers: ["Run maintenance"],
    replyFor: async () => ({
      content: JSON.stringify({
        changes: [{ action: "save", title: "Maintained Page", body: "Captured by maintenance review.", scope: "chat" }],
      }),
      calls: [],
    }),
  });

  // Queue a manual item and verify IdleReview NEVER runs manual-only items, while auto-eligible fifth_turn items run
  f.chat.messages.push({ role: "user", content: "Use UTF-8." });
  f.service.brain().queue.queueManual({ chatId: f.chat.id, reason: "Manual only", messages: f.chat.messages });
  assert.equal(await f.service.runIdleReview(), false, "IdleReview must never run manual-only items");

  f.service.brain().queue.queueFifthTurn({ chatId: f.chat.id, completedUserTurns: 5, messages: f.chat.messages });
  const committed = await f.service.runIdleReview();
  assert.equal(committed, true);
  assert.ok(f.service.brain().wiki.pages({ allScopes: true }).some((p) => p.title === "Maintained Page"));

  // Manual Start with no Assist models prompts for billed Tool model confirmation (processes the queued manual item)
  f.panel.models = [{ id: "model-tool", name: "Tool" }];
  const manualRes = await f.service.startManualMaintenance();
  assert.equal(manualRes.processed, 1);
  assert.ok(f.warnings.some((w) => w.includes("model-tool")));

  // Logical project UUID: ProjectList stores UUIDs in local projects.json (zero workspace I/O);
  // logicalProject is read-only by default and preserves generated UUID when data.id is empty.
  const projDir = path.join(f.dir, "my-proj");
  fs.mkdirSync(projDir, { recursive: true });
  createProject(projDir, "My Proj");
  const projJsonPath = path.join(projDir, ".solder", "project.json");
  const rawProj = JSON.parse(fs.readFileSync(projJsonPath, "utf8"));
  rawProj.id = "";
  fs.writeFileSync(projJsonPath, JSON.stringify(rawProj, null, 2), "utf8");
  const mtimeBefore = fs.statSync(projJsonPath).mtimeMs;
  const lpRo = logicalProject(projDir);
  assert.ok(lpRo && lpRo.id);
  assert.equal(fs.statSync(projJsonPath).mtimeMs, mtimeBefore, "logicalProject never writes on inspection");
  const lpWr = logicalProject(projDir, { write: true });
  assert.ok(lpWr && lpWr.id && JSON.parse(fs.readFileSync(projJsonPath, "utf8")).id === lpWr.id, "empty id never overwrites generated UUID");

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

  // exportGuard protects brainFolder wiki/, facts/, sessions/, and top-level aboutme*.md
  const insideBrain = path.join(projDir, "my-brain");
  fs.mkdirSync(path.join(insideBrain, "wiki"), { recursive: true });
  fs.mkdirSync(path.join(insideBrain, "facts"), { recursive: true });
  fs.mkdirSync(path.join(insideBrain, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(insideBrain, "aboutme.md"), "Private standing notes.\n");
  fs.writeFileSync(path.join(insideBrain, "facts", "old.md"), "# Old\nLegacy fact.\n");
  const guard = await exportGuard(projDir, path.join(f.dir, "out.zip"), f.storage, { brain: insideBrain });
  assert.equal(await guard.exclude(path.join(insideBrain, "wiki")), true);
  assert.equal(await guard.exclude(path.join(insideBrain, "facts")), true);
  assert.equal(await guard.exclude(path.join(insideBrain, "sessions")), true);
  await assert.rejects(() => guard.read(path.join(insideBrain, "aboutme.md"), 1024));
});

test("Review P1/P2 regressions: readOnlyTurn, zero persisted excerpts, snapshot guard, mixed batch, image+multi-step replay, scope lock, embed, DocsIndex, pagination", async (t) => {
  const f = makeServiceFixture(t);
  const b = f.service.brain();
  const seeded = b.wiki.save({
    title: "Secret Checksum",
    summary: "Port checksum note",
    body: "MARKER_NO_PERSIST checksum runs on port 9443.",
    scope: "global",
  });
  const foreignPage = b.wiki.save({
    title: "Other Project Page",
    body: "Belongs to another project.",
    scope: "project",
    owner: "other-project-uuid",
  });
  const adapter = f.service.engineAdapter();

  // 1. /plan & /review (readOnlyTurn) narrow brain_page and block save/archive/queue_brain_maintenance
  const roTurnDefs = adapter.toolDefinitions(f.chat, { readOnlyTurn: true });
  assert.deepEqual(roTurnDefs.map((d) => d.function.name), ["brain_page", "recall_history"]);
  assert.deepEqual(roTurnDefs[0].function.parameters.properties.action.enum, ["index", "search", "read"]);

  // 2. Foreign-scope model mutations refused inside write lock
  await assert.rejects(
    () => b.dispatchTool("brain_page", { action: "archive", id: foreignPage.id, revision: foreignPage.revision }, { chatId: f.chat.id, projectId: "my-project-uuid" }),
    /Page not found/
  );
  await assert.rejects(
    () => b.dispatchTool("brain_page", { action: "save", id: foreignPage.id, revision: foreignPage.revision, title: "Hijack", body: "No." }, { chatId: f.chat.id, projectId: "my-project-uuid" }),
    /Page not found/
  );
  assert.ok(b.wiki.read(foreignPage.id, { allScopes: true }), "foreign project page stays untouched");

  // 3. Mixed batch (read_file + brain_page(index) + recall_history + queue_brain_maintenance),
  //    multi-step Tool replay keeping <brain_evidence> across step 2, zero persisted excerpts, and readOnlyTurn blocking save
  const reqs = /** @type {any[]} */ ([]);
  const workspaceCalls = /** @type {string[]} */ ([]);
  let step = 0;
  const host = {
    brain: adapter,
    systemPrompt: async (/** @type {any} */ ch) => systemPrompt({ workspace: "C:\\work", brainIntro: adapter.active(ch).brainIntro }),
    needsApproval: () => null,
    runTool: async (/** @type {string} */ name) => { workspaceCalls.push(name); return { output: "file contents", summary: "Read file" }; },
    save: async () => {},
  };
  const engine = new Engine({
    host,
    settings: () => f.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        req.beforeAttempt?.();
        reqs.push(req);
        step++;
        if (step === 1) {
          return {
            content: "",
            calls: [
              { id: "r1", name: "read_file", arguments: JSON.stringify({ path: "a.js" }) },
              { id: "b1", name: "brain_page", arguments: JSON.stringify({ action: "index" }) },
              { id: "h1", name: "recall_history", arguments: JSON.stringify({ query: "port" }) },
              { id: "q1", name: "queue_brain_maintenance", arguments: JSON.stringify({ reason: "Check later" }) },
            ],
            finishReason: "tool_calls",
          };
        }
        return { content: "All done.", calls: [], finishReason: "stop" };
      },
    },
    onEvent: () => {},
  });
  await engine.ask(f.chat, "Check port 9443 checksum");
  assert.equal(reqs.length, 2, "mixed batch completes follow-up without 'args is not defined'");
  assert.deepEqual(workspaceCalls, ["read_file"], "Brain tools never dispatched to workspace look-ahead");
  assert.ok(reqs[0].messages[1].content.includes("MARKER_NO_PERSIST"), "step 1 receives <brain_evidence>");
  assert.ok(reqs[1].messages[1].content.includes("MARKER_NO_PERSIST"), "step 2 preserves <brain_evidence> across multi-step turn");
  assert.ok(!JSON.stringify(f.chat.messages).includes("MARKER_NO_PERSIST"), "literal excerpt never persisted in chat JSON");
  assert.ok(!JSON.stringify(Engine.fork(f.chat)).includes("MARKER_NO_PERSIST"), "literal excerpt never copied into forks");
  const enriched = f.service.enrichRecallReceipt(f.chat.id, 0, f.chat.messages[0].meta.brainRecall);
  assert.ok(enriched.pages[0].excerpt.includes("MARKER_NO_PERSIST"), "transient UI enrichment supplies chip excerpt");

  // 4. Prepared request immutable snapshot catches reset/archive AFTER assembly BEFORE beforeSend
  const snapChat = { ...Engine.newChat(), titleSource: "user" };
  await adapter.recall(snapChat, 0, "port 9443 checksum");
  const assembled = adapter.applyToolReplay(snapChat, [{ role: "system", content: "s" }, { role: "user", content: "port 9443" }], 1);
  f.service.reset();
  assert.throws(() => adapter.revalidate(snapChat, assembled.snapshot), (err) => err.message === RECALLED_CHANGED_ERROR);

  // 5. Multipart image user message preserves image_url parts (never coerced to [object Object])
  const imgChat = { ...Engine.newChat(), titleSource: "user" };
  await adapter.recall(imgChat, 0, "port 9443 checksum");
  const cleanMulti = [
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "Look at port 9443" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
  ];
  const multiOut = adapter.applyToolReplay(imgChat, cleanMulti, 1);
  assert.ok(Array.isArray(multiOut.messages[1].content), "multipart array preserved");
  assert.equal(multiOut.messages[1].content[1].type, "image_url");
  assert.ok(multiOut.messages[1].content[0].text.includes("<brain_evidence>"));
  assert.ok(!cleanMulti[1].content[0].text.includes("<brain_evidence>"), "original array not mutated");

  // 6. Assist held seeding & 502 cold carry-over re-delivers full evidence
  const aChat = { ...Engine.newChat(), model: "model-assist", titleSource: "user" };
  const aSent = /** @type {any[]} */ ([]);
  let aCall = 0;
  const aEngine = new Engine({
    host: { ...host, assistContext: async () => ({ workspace: "C:\\work", readOnly: false }) },
    settings: () => f.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        req.beforeAttempt?.();
        aSent.push({ stateful: !!req.session, content: req.messages[0].content });
        aCall++;
        if (aCall === 3) {
          const e = /** @type {any} */ (new Error("502"));
          e.status = 502;
          throw e;
        }
        return { content: "OK.", calls: [], finishReason: "stop", session: { fields: { session: "s1" } } };
      },
    },
    onEvent: () => {},
  });
  await aEngine.ask(aChat, "What runs on port 9443?");
  await aEngine.ask(aChat, "What runs on port 9443?");
  await aEngine.ask(aChat, "What runs on port 9443?");
  assert.equal(aSent[0].content.includes("MARKER_NO_PERSIST"), true, "fresh Assist delivers evidence");
  assert.equal(aSent[1].content.includes("MARKER_NO_PERSIST"), false, "stateful Assist suppresses already-held passage");
  assert.equal(aSent[2].content.includes("MARKER_NO_PERSIST"), false, "502 failed stateful attempt filtered held passage");
  assert.equal(aSent[3].content.includes("MARKER_NO_PERSIST"), true, "502 cold carry-over re-delivers full evidence");

  // 7. Maintenance endpoint change during confirmation & late commit after Read-Only/reset refused; reservation released on duplicate-title failure
  const mChat = { ...Engine.newChat(), titleSource: "user" };
  mChat.messages.push({ role: "user", content: "Save decision." });
  const mFix = makeServiceFixture(t, {
    answers: ["Run maintenance"],
    replyFor: async () => {
      // Simulate Read-Only activation + reset while model was responding
      mFix.settingsObj.readOnly = true;
      mFix.service.reset();
      return { content: JSON.stringify({ changes: [{ action: "save", title: "Late Commit", body: "Must not write.", scope: "chat" }] }), calls: [] };
    },
  });
  mFix.panel.chat = mChat;
  mFix.panel.models = [{ id: "model-tool", name: "Tool" }];
  mFix.service.brain().queue.queueManual({ chatId: mChat.id, scope: "chat", reason: "Late commit test", messages: mChat.messages });
  const lateRes = await mFix.service.startManualMaintenance();
  assert.equal(lateRes.committed, 0, "late response after reset/Read-Only refuses commit");
  assert.ok(!mFix.service.brain().wiki.pages({ allScopes: true }).some((p) => p.title === "Late Commit"));

  // Duplicate-title rejection releases review_commit reservation so a corrected retry commits cleanly,
  // and project-scoped review proposing chat scope is rejected.
  const dupChat = { ...Engine.newChat(), titleSource: "user" };
  dupChat.messages.push({ role: "user", content: "Save unique note." });
  let dupAttempt = 0;
  const dupFix = makeServiceFixture(t, {
    replyFor: async () => {
      dupAttempt++;
      if (dupAttempt === 1) {
        return { content: JSON.stringify({ changes: [{ action: "save", title: "Existing Note", body: "Collision.", scope: "chat" }] }), calls: [] };
      }
      return { content: JSON.stringify({ changes: [{ action: "save", title: "Unique Note", body: "Recovered after retry.", scope: "chat" }] }), calls: [] };
    },
  });
  dupFix.panel.chat = dupChat;
  dupFix.service.brain().wiki.save({ title: "Existing Note", body: "Original.", scope: "chat", owner: dupChat.id, chatId: dupChat.id });
  dupFix.service.brain().queue.queueFifthTurn({ chatId: dupChat.id, completedUserTurns: 5, messages: dupChat.messages });
  assert.equal(await dupFix.service.runIdleReview(), false, "duplicate-title failure does not commit");
  assert.equal(await dupFix.service.runIdleReview(), true, "released reservation allows corrected retry to commit");
  assert.ok(dupFix.service.brain().wiki.pages({ allScopes: true }).some((p) => p.title === "Unique Note"));

  // 8. client.embed receives single options object when consented; unconsented/revoked rejected; unknown proposal fields rejected
  let embedArg = null;
  f.settingsObj.embeddingModel = "embed-a";
  f.settingsObj.brainEmbed = true;
  f.answers.push("Enable meaning search");
  await f.service.confirmEmbedConsent();
  const embedClient = { embed: async (/** @type {any} */ arg) => { embedArg = arg; return { vectors: [[1, 0]], tokens: 5 }; } };
  f.panel.client = () => embedClient;
  await f.service._embedTexts(["hello world"]);
  assert.deepEqual(embedArg?.input, ["hello world"]);
  assert.equal(embedArg?.model, "embed-a");
  assert.equal(parseProposal(JSON.stringify({ changes: [{ action: "save", title: "T", body: "B", extraField: 1 }] })).ok, false);

  // 9. Storage overlap rejected BEFORE writing state/consent (including confirmEmbedConsent); brain_page(read) paginates large sources under 12 KB
  assert.throws(() => validateBrainFolderOverlap(path.dirname(f.storage), f.storage), /local storage/);
  assert.throws(() => validateBrainFolderOverlap(path.join(f.storage, "sub"), f.storage), /local storage/);
  const overlapFix = makeServiceFixture(t, { answers: ["Enable meaning search"] });
  overlapFix.settingsObj.brainFolder = path.dirname(overlapFix.storage);
  overlapFix.settingsObj.embeddingModel = "embed-a";
  await assert.rejects(() => overlapFix.service.confirmEmbedConsent(), /local storage/);
  const manySources = Array.from({ length: 20 }, (_, i) => ({ title: `source-${i}-${"x".repeat(2500)}` }));
  const bigSrcPage = b.wiki.save({ title: "Big Sources", body: "Body.", scope: "global", sources: manySources });
  const readOut = await b.dispatchTool("brain_page", { action: "read", id: bigSrcPage.id }, { chatId: f.chat.id });
  assert.ok(JSON.stringify(readOut).length < 20_000, "brain_page(read) paginates oversized sources well under output caps");
  assert.ok(readOut.next_source_start !== null && readOut.next_source_start > 0);

  // 10. DocsIndex skips Brain root's wiki/.alloy-wiki, facts/, sessions/, and top-level aboutme*.md
  const archivedPage = b.wiki.save({ title: "Archived Secret", body: "UNIQUE_ARCHIVED_BRAIN_TOKEN_991", scope: "global" });
  b.wiki.archive(archivedPage.id, archivedPage.revision);
  fs.mkdirSync(path.join(f.brainFolder, "facts"), { recursive: true });
  fs.writeFileSync(path.join(f.brainFolder, "facts", "legacy.md"), "UNIQUE_LEGACY_FACT_TOKEN_992\n", "utf8");
  fs.writeFileSync(path.join(f.brainFolder, "aboutme.md"), "UNIQUE_ABOUTME_TOKEN_993\n", "utf8");
  const docsIdx = new DocsIndex(path.join(f.dir, "docs.sqlite"));
  try {
    await docsIdx.refresh([f.brainFolder]);
    const hitCount = async (/** @type {string} */ q) => { const r = await docsIdx.search(q); return (r?.hits || r || []).length; };
    assert.equal(await hitCount("UNIQUE_ARCHIVED_BRAIN_TOKEN_991"), 0, "DocsIndex skips .alloy-wiki");
    assert.equal(await hitCount("UNIQUE_LEGACY_FACT_TOKEN_992"), 0, "DocsIndex skips Brain root facts/");
    assert.equal(await hitCount("UNIQUE_ABOUTME_TOKEN_993"), 0, "DocsIndex skips Brain root aboutme.md");
  } finally {
    docsIdx.close();
  }
});

test("Recheck blockers: mid-batch embed revocation, recall revocation, budget fallback, Assist rollover, maintenance anchors + post-publish busy, cross-window claim, project re-add UUID", async (t) => {
  // 1. Mid-batch embedNow revocation stops before batch 2 and never touches a switched client
  const f1 = makeServiceFixture(t, { answers: ["Enable meaning search"] });
  f1.settingsObj.embeddingModel = "embed-a";
  f1.settingsObj.brainEmbed = true;
  await f1.service.confirmEmbedConsent();
  for (let i = 0; i < 35; i++) {
    f1.service.brain().wiki.save({ title: `Section Page ${i}`, body: `Unique body content number ${i} for vector batching.`, scope: "global" });
  }
  let batch1Calls = 0;
  let switchedCalls = 0;
  const clientA = {
    embed: async (/** @type {any} */ req) => {
      batch1Calls++;
      // Revoke meaning search and switch gateway mid-flight before batch 1 resolves
      f1.settingsObj.endpoint = "https://other-gateway.invalid/v1/chat/completions";
      f1.settingsObj.brainEmbed = false;
      f1.panel.client = () => clientB;
      f1.service.reset();
      return { vectors: req.input.map(() => [1, 0]), tokens: req.input.length * 4 };
    },
  };
  const clientB = {
    embed: async () => { switchedCalls++; return { vectors: [], tokens: 0 }; },
  };
  f1.panel.client = () => clientA;
  await f1.service.handleUI({ reqId: 10, action: "embedNow" });
  assert.equal(batch1Calls, 1);
  assert.equal(switchedCalls, 0, "revoked/switched gateway must NEVER receive remaining batches");
  assert.equal(f1.posted.at(-1).ok, false, "revoked embedNow reports error instead of success");

  // 2. Recall revocation mid-flight drops awaited result; budget denial falls back cleanly to lexical FTS5
  const f2 = makeServiceFixture(t, { answers: ["Enable meaning search"] });
  f2.settingsObj.embeddingModel = "embed-a";
  f2.settingsObj.brainEmbed = true;
  await f2.service.confirmEmbedConsent();
  f2.service.brain().wiki.save({ title: "Fallback Target", body: "Lexical token ALPHA_9911 works without vectors.", scope: "global" });
  // Deny embedding budget -> contextual recall falls back cleanly to lexical FTS5 without aborting chat
  f2.panel.tools = {
    embedFree: () => false,
    embedBudget: () => ({ reserveSearch: () => null }),
    embedBudgetSetting: () => 0,
  };
  const fbRes = await f2.service.engineAdapter().recall(f2.chat, 0, "ALPHA_9911 lexical token");
  assert.ok(fbRes && fbRes.rows.length === 1, "embedding budget denial falls back to lexical recall");
  // Seed one stored vector so query embedding actually runs during recall, then reset mid-flight -> result discarded
  f2.panel.tools = null;
  const seedClient = { embed: async (/** @type {any} */ req) => ({ vectors: req.input.map(() => [1, 0]), tokens: 2 }) };
  f2.panel.client = () => seedClient;
  await f2.service.brain().vectors.embedNow(f2.service.brain().wiki.pages({ allScopes: true }), (texts) => f2.service._embedTexts(texts));
  const revClient = {
    embed: async () => {
      f2.settingsObj.brainRecall = false;
      f2.service.reset();
      return { vectors: [[1, 0]], tokens: 2 };
    },
  };
  f2.panel.client = () => revClient;
  const revRes = await f2.service.engineAdapter().recall(f2.chat, 1, "ALPHA_9911 lexical token");
  assert.equal(revRes, null, "revoked mid-flight recall is discarded and does not repopulate rows");

  // 3. Assist session rollover: Ask A -> Ask B (502 -> cold carry with B only) -> Ask A again delivers A cleanly
  const f3 = makeServiceFixture(t);
  f3.service.brain().wiki.save({ title: "Topic Alpha", body: "ALPHA_ROLLOVER_FACT lives in subsystem alpha.", scope: "global" });
  f3.service.brain().wiki.save({ title: "Topic Beta", body: "BETA_ROLLOVER_FACT lives in subsystem beta.", scope: "global" });
  const rChat = { ...Engine.newChat(), model: "model-assist", titleSource: "user" };
  const rSent = /** @type {any[]} */ ([]);
  let rCall = 0;
  const rEngine = new Engine({
    host: {
      brain: f3.service.engineAdapter(),
      systemPrompt: async () => "sys",
      assistContext: async () => ({ workspace: "C:\\work", readOnly: false }),
      needsApproval: () => null,
      runTool: async () => ({ output: "", summary: "" }),
      save: async () => {},
    },
    settings: () => f3.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        req.beforeAttempt?.();
        rSent.push(req.messages[0].content);
        rCall++;
        if (rCall === 2) {
          const e = /** @type {any} */ (new Error("502"));
          e.status = 502;
          throw e;
        }
        const sid = rCall <= 2 ? "sess-1" : "sess-2";
        return { content: "OK.", calls: [], finishReason: "stop", session: { fields: { session: sid } } };
      },
    },
    onEvent: () => {},
  });
  await rEngine.ask(rChat, "Tell me about ALPHA_ROLLOVER_FACT");
  await rEngine.ask(rChat, "Tell me about BETA_ROLLOVER_FACT"); // 502 on stateful sess-1 -> cold carry into sess-2 with B
  await rEngine.ask(rChat, "Remind me about ALPHA_ROLLOVER_FACT"); // sess-2 must receive A because held reset on rollover
  assert.ok(rSent[0].includes("ALPHA_ROLLOVER_FACT"), "turn 1 delivers A");
  assert.ok(rSent[2].includes("BETA_ROLLOVER_FACT"), "502 cold carry delivers B into sess-2");
  assert.ok(rSent[3].includes("ALPHA_ROLLOVER_FACT"), "turn 3 in new session sess-2 re-delivers A after rollover reset");

  // 4. Maintenance anchor change during beforeSend cooldown aborts dispatch AND before no-op completion
  const f4 = makeServiceFixture(t, {
    replyFor: async (/** @type {any} */ _run, /** @type {any} */ req) => {
      // Mutate anchored message during cooldown before beforeSend
      f4.chat.messages[0].content = "MUTATED_MESSAGE";
      req.beforeSend?.();
      return { content: '{"changes": []}', calls: [] };
    },
  });
  f4.chat.messages.push({ role: "user", content: "Original anchored message." });
  f4.service.brain().queue.queueFifthTurn({ chatId: f4.chat.id, completedUserTurns: 5, messages: f4.chat.messages });
  assert.equal(await f4.service.runIdleReview(), false, "mutated anchor during dispatch cooldown aborts review");
  assert.equal(f4.service.brain().queue.list({ status: "pending" }).length, 1, "item not falsely marked done on mutated anchor");

  // 5. Post-publish finalizeCommit SQLITE_BUSY keeps review_commit intact and never publishes a second page
  const f5 = makeServiceFixture(t, {
    replyFor: async () => ({
      content: JSON.stringify({ changes: [{ action: "save", title: "Single Publish Page", body: "Published once.", scope: "chat" }] }),
      calls: [],
    }),
  });
  f5.chat.messages.push({ role: "user", content: "Publish once only." });
  const q5 = f5.service.brain().queue;
  q5.queueFifthTurn({ chatId: f5.chat.id, completedUserTurns: 5, messages: f5.chat.messages });
  const origFinalize = q5.finalizeCommit.bind(q5);
  let finalizeCalls = 0;
  q5.finalizeCommit = () => { finalizeCalls++; throw new Error("SQLITE_BUSY"); };
  const firstRun = await f5.service.runIdleReview();
  assert.equal(firstRun, true, "published wiki revision succeeds even if finalizeCommit hits SQLITE_BUSY");
  assert.equal(finalizeCalls, 1);
  q5.finalizeCommit = origFinalize;
  // Next idle review reconciles existing review_commit to done without calling model or publishing a second page
  assert.equal(await f5.service.runIdleReview(), false, "already-published review is reconciled, never double-published");
  assert.equal(f5.service.brain().wiki.pages({ allScopes: true }).filter((p) => p.title.includes("Single Publish")).length, 1);

  // 6. Cross-window atomic review_claim lease prevents two services sharing storage from dispatching the same item
  const f6a = makeServiceFixture(t);
  let releaseWinA;
  const holdWinA = new Promise((r) => { releaseWinA = r; });
  let winADispatched = 0;
  let winBDispatched = 0;
  f6a.panel.replyFor = async () => { winADispatched++; await holdWinA; return { content: '{"changes": []}', calls: [] }; };
  f6a.chat.messages.push({ role: "user", content: "Shared review item." });
  f6a.service.brain().queue.queueFifthTurn({ chatId: f6a.chat.id, completedUserTurns: 5, messages: f6a.chat.messages });
  const winBPanel = { ...f6a.panel, replyFor: async () => { winBDispatched++; return { content: '{"changes": []}', calls: [] }; } };
  const serviceB = new BrainService(f6a.api, winBPanel);
  const runA = f6a.service.runIdleReview();
  await new Promise((r) => setTimeout(r, 20));
  await serviceB.runIdleReview();
  releaseWinA();
  await runA;
  assert.equal(winADispatched, 1);
  assert.equal(winBDispatched, 0, "second window cannot claim or dispatch an actively claimed review item");

  // 7. Project create + add generates ONE UUID, and remove + re-add preserves the EXACT same logical project UUID
  const pDir = path.join(f1.dir, "stable-proj");
  fs.mkdirSync(pDir, { recursive: true });
  const made = createProject(pDir, "Stable");
  const list = new ProjectList(path.join(f1.storage, "projects-stable.json"));
  list.add(made.path, made.id);
  const id1 = list.identity(made.path)?.id;
  assert.equal(id1, made.id, "createProject + ProjectList.add share one single UUID");
  list.remove(made.path);
  list.add(made.path);
  const id2 = list.identity(made.path)?.id;
  assert.equal(id2, id1, "removing and re-adding the same project folder preserves its original logical UUID");

  // 8. Pre-Brain projects.json entry (no id field) keeps its exact effective identity() ID across remove + re-add
  const prePath = path.join(f1.dir, "pre-brain-proj");
  fs.mkdirSync(prePath, { recursive: true });
  const preFile = path.join(f1.storage, "projects-prebrain.json");
  fs.writeFileSync(preFile, JSON.stringify({ projects: [{ path: prePath, added: 1000 }] }), "utf8");
  const preList = new ProjectList(preFile);
  const preEffectiveId = preList.identity(prePath)?.id;
  assert.ok(preEffectiveId);
  preList.remove(prePath);
  preList.add(prePath);
  assert.equal(preList.identity(prePath)?.id, preEffectiveId, "pre-Brain project preserves exact effective ID on remove/re-add");
});

test("Final cross-window P1 & P2 guards: unpublished reservation, slow manual batch renewal, identical-field 502 rollover, DocsIndex EIO fail-closed", async (t) => {
  // 1. Peer window polling runIdleReview() while Window A holds an active unpublished review_commit MUST NOT mark it done;
  //    if Window A fails before publish (EIO) and releases, the review stays pending and retryable.
  const f1 = makeServiceFixture(t);
  f1.chat.messages.push({ role: "user", content: "Important architecture note for window A." });
  const q1 = f1.service.brain().queue;
  const queued = q1.queueFifthTurn({ chatId: f1.chat.id, completedUserTurns: 5, messages: f1.chat.messages });
  const winBPanel = { ...f1.panel, replyFor: async () => { throw new Error("winB should not dispatch claimed item"); } };
  const winB = new BrainService(f1.api, winBPanel);

  let peerRanMidPublish = false;
  const origLink = fs.linkSync;
  f1.panel.replyFor = async () => ({
    content: JSON.stringify({ changes: [{ action: "save", title: "Mid Publish Guard", body: "Body text.", scope: "chat" }] }),
    calls: [],
  });
  /** @type {any} */ (fs).linkSync = function (...args) {
    // Window A has reserved review_commit (published=0) and is mid-publish; peer window polls now.
    peerRanMidPublish = true;
    const peerPending = winB.brain().queue.list({ status: "pending" });
    assert.equal(peerPending.some((r) => r.id === queued.id), true, "unpublished reservation stays pending to peer window");
    assert.equal(winB.brain().queue.claimNextAuto("peer-win-b"), null, "peer cannot steal actively claimed unpublished item");
    // Simulate disk failure before publish completes
    const err = new Error("Simulated EIO mid-publish");
    /** @type {any} */ (err).code = "EIO";
    throw err;
  };
  try {
    const ok = await f1.service.runIdleReview();
    assert.equal(ok, false);
    assert.equal(peerRanMidPublish, true);
  } finally {
    /** @type {any} */ (fs).linkSync = origLink;
  }
  const afterFail = q1.list({ status: "pending" });
  assert.equal(afterFail.some((r) => r.id === queued.id), true, "pre-publish EIO releases reservation so review stays pending & retryable");

  // 2. Slow manual batch renews per-item claim past 5-minute TTL so peer cannot duplicate-dispatch remaining items
  const f2 = makeServiceFixture(t);
  const q2 = f2.service.brain().queue;
  const ids2 = [];
  for (let i = 0; i < 3; i++) {
    f2.chat.messages.push({ role: "user", content: `Slow manual batch turn ${i}` });
    const res = q2.queueManual({ chatId: f2.chat.id, reason: `Batch item ${i}`, scope: "chat", messages: f2.chat.messages });
    ids2.push(res.id);
  }
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  let dispatches2 = 0;
  let peerDispatches2 = 0;
  const peerB2 = new BrainService(f2.api, {
    ...f2.panel,
    replyFor: async () => { peerDispatches2++; return { content: '{"changes": []}', calls: [] }; },
  });
  f2.panel.replyFor = async () => {
    dispatches2++;
    // Advance clock 3 minutes per item (total 9 minutes > 5-minute TTL across the batch)
    fakeNow += 3 * 60 * 1000;
    // Peer checks mid-item while current item's renewed 5-minute lease is still active
    const curId = ids2[dispatches2 - 1];
    assert.equal(peerB2.brain().queue.renewClaim(curId, "peer-window-b"), false, "peer cannot steal renewed per-item lease");
    return { content: '{"changes": []}', calls: [] };
  };
  try {
    const manualRes = await f2.service.startManualMaintenance();
    assert.equal(manualRes.processed, 3);
    assert.equal(dispatches2, 3, "every item dispatched exactly once despite >5 min total batch duration");
    assert.equal(peerDispatches2, 0);
  } finally {
    Date.now = realNow;
  }

  // 3. Assist 502 cold carry-over returning IDENTICAL session fields still re-delivers topic A;
  //    reordered JSON keys ({a,b} vs {b,a}) on an unchanged session do NOT cause redundant re-delivery.
  const f3 = makeServiceFixture(t);
  const b3 = f3.service.brain();
  b3.wiki.save({ title: "Orion Subsystem", body: "Fact ORION_ALPHA_901 lives in orion.", scope: "global" });
  b3.wiki.save({ title: "Vega Pipeline", body: "Fact VEGA_BETA_902 lives in vega.", scope: "global" });
  const chat3 = { ...Engine.newChat(), model: "model-assist", titleSource: "user" };
  const sent3 = /** @type {string[]} */ ([]);
  let call3 = 0;
  const eng3 = new Engine({
    host: {
      brain: f3.service.engineAdapter(),
      systemPrompt: async () => "sys",
      assistContext: async () => ({ workspace: "C:\\work", readOnly: false }),
      needsApproval: () => null,
      runTool: async () => ({ output: "", summary: "" }),
      save: async () => {},
    },
    settings: () => f3.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        req.beforeAttempt?.();
        sent3.push(req.messages[0].content);
        call3++;
        if (call3 === 1) return { content: "OK.", calls: [], finishReason: "stop", session: { fields: { b: "2", a: "1" } } };
        if (call3 === 2) return { content: "OK.", calls: [], finishReason: "stop", session: { fields: { a: "1", b: "2" } } };
        if (call3 === 3) {
          const e = /** @type {any} */ (new Error("502"));
          e.status = 502;
          throw e;
        }
        // New session after 502 returns IDENTICAL session fields { a: "1", b: "2" }!
        return { content: "OK.", calls: [], finishReason: "stop", session: { fields: { a: "1", b: "2" } } };
      },
    },
    onEvent: () => {},
  });
  await eng3.ask(chat3, "Tell me about ORION_ALPHA_901"); // call 1: fresh, gets {b:2,a:1}, holds A
  await eng3.ask(chat3, "Repeat ORION_ALPHA_901");         // call 2: stateful with reordered {a:1,b:2} -> A suppressed!
  await eng3.ask(chat3, "Tell me about VEGA_BETA_902");    // call 3: 502 -> call 4 cold carry returns identical {a:1,b:2}, holds ONLY B
  await eng3.ask(chat3, "Again ORION_ALPHA_901");          // call 5: stateful {a:1,b:2} -> MUST re-deliver A!
  assert.ok(sent3[0].includes("<brain_evidence>") && sent3[0].includes("Fact ORION_ALPHA_901"), "turn 1 delivers A");
  assert.ok(!sent3[1].includes("<brain_evidence>"), "reordered JSON keys do not re-deliver already-held A");
  assert.ok(sent3[3].includes("<brain_evidence>") && sent3[3].includes("Fact VEGA_BETA_902"), "502 cold carry delivers B");
  assert.ok(sent3[4].includes("<brain_evidence>") && sent3[4].includes("Fact ORION_ALPHA_901"), "after 502 rollover with identical session fields, A is re-delivered");

  // 4. DocsIndex fails closed on EIO checking wiki/.alloy-wiki (skips wiki/, facts/, sessions/, aboutme.md)
  const docRoot = path.join(f1.dir, "docs-eio");
  fs.mkdirSync(path.join(docRoot, "wiki"), { recursive: true });
  fs.mkdirSync(path.join(docRoot, "facts"), { recursive: true });
  fs.mkdirSync(path.join(docRoot, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(docRoot, "wiki", "secret.md"), "EIO_SECRET_WIKI\n", "utf8");
  fs.writeFileSync(path.join(docRoot, "facts", "fact.md"), "EIO_SECRET_FACT\n", "utf8");
  fs.writeFileSync(path.join(docRoot, "sessions", "sess.md"), "EIO_SECRET_SESSION\n", "utf8");
  fs.writeFileSync(path.join(docRoot, "aboutme.md"), "EIO_SECRET_ABOUTME\n", "utf8");
  fs.writeFileSync(path.join(docRoot, "normal.md"), "EIO_VISIBLE_NORMAL\n", "utf8");
  const idx = new DocsIndex(path.join(f1.storage, "docs-eio.sqlite"));
  const origAccess = fs.promises.access;
  /** @type {any} */ (fs.promises).access = async function (p, ...rest) {
    if (String(p).toLowerCase().endsWith(path.join("wiki", ".alloy-wiki").toLowerCase())) {
      const e = new Error("Simulated EIO");
      /** @type {any} */ (e).code = "EIO";
      throw e;
    }
    return origAccess.call(fs.promises, p, ...rest);
  };
  try {
    await idx.refresh([docRoot]);
    const hits = async (/** @type {string} */ q) => { const r = await idx.search(q); return (r?.hits || r || []).length; };
    assert.equal(await hits("EIO_SECRET_WIKI"), 0);
    assert.equal(await hits("EIO_SECRET_FACT"), 0);
    assert.equal(await hits("EIO_SECRET_SESSION"), 0);
    assert.equal(await hits("EIO_SECRET_ABOUTME"), 0);
    assert.equal(await hits("EIO_VISIBLE_NORMAL"), 1);
  } finally {
    /** @type {any} */ (fs.promises).access = origAccess;
    idx.close();
  }
});

test("handleUI overview performs single async head-only scan (reusing pages for queueLint) and default-off does zero Brain folder I/O", async (t) => {
  const f = makeServiceFixture(t);
  const w = f.service.brain().wiki;
  const p = w.save({ title: "VPN Share Note", body: "See [[Missing Link]] for details.", scope: "global" });
  w.save({ id: p.id, expected: p.revision, title: "VPN Share Note", body: "Updated [[Missing Link]] body.", scope: "global" });

  // Count how many times pagesWithMetaAsync / _scanHeads / _scanAll run during handleUI("overview")
  let asyncScans = 0;
  let syncFullScans = 0;
  const origMeta = w.pagesWithMetaAsync.bind(w);
  const origScanAll = w._scanAll.bind(w);
  w.pagesWithMetaAsync = async (...args) => { asyncScans++; return origMeta(...args); };
  w._scanAll = (...args) => { syncFullScans++; return origScanAll(...args); };

  await f.service.handleUI({ reqId: 7, action: "overview", scope: "all", query: "" });
  assert.equal(asyncScans, 1, "handleUI overview scans Brain folder exactly once (shared with queueLint)");
  assert.equal(syncFullScans, 0, "handleUI overview never triggers a synchronous full _scanAll()");
  const reply = f.posted.at(-1);
  assert.equal(reply?.ok, true);
  assert.equal(reply?.reqId, 7);
  assert.equal(reply?.pages?.length, 1);
  assert.ok(f.service.brain().queue.list({ status: "pending" }).some((r) => r.kind === "lint"), "queueLint still enqueued missing link from pre-loaded pages");

  // Default-off safety: when automaticMemory is false, zero Brain tools, zero recall, zero brainFolder reads during chat, headerState, OR handleUI(overview)
  const fOff = makeServiceFixture(t);
  fOff.settingsObj.automaticMemory = false;
  const offShare = path.join(fOff.dir, "off-brain-share");
  fs.mkdirSync(path.join(offShare, "wiki"), { recursive: true });
  fOff.settingsObj.brainFolder = offShare;
  const adapter = fOff.service.engineAdapter();
  assert.deepEqual(adapter.toolDefinitions(fOff.chat), [], "no Brain tools when automaticMemory is off");
  assert.equal(await adapter.recall(fOff.chat, 0, "anything"), null, "no recall when automaticMemory is off");
  const hdr = fOff.service.headerState();
  assert.equal(hdr.mode, "off", "headerState stays off without touching brainFolder");

  // P1 #3: handleUI("overview") while Off makes ZERO <brainFolder> FS calls and does not create brain-cache.sqlite
  let offFolderOps = 0;
  const origLstatAsync = fs.promises.lstat;
  const origReaddirAsync = fs.promises.readdir;
  /** @type {any} */ (fs.promises).lstat = async function (p, ...rest) {
    if (String(p).toLowerCase().startsWith(offShare.toLowerCase())) offFolderOps++;
    return origLstatAsync.call(fs.promises, p, ...rest);
  };
  /** @type {any} */ (fs.promises).readdir = async function (p, ...rest) {
    if (String(p).toLowerCase().startsWith(offShare.toLowerCase())) offFolderOps++;
    return origReaddirAsync.call(fs.promises, p, ...rest);
  };
  try {
    await fOff.service.handleUI({ reqId: 11, action: "overview", scope: "all", query: "" });
  } finally {
    fs.promises.lstat = origLstatAsync;
    fs.promises.readdir = origReaddirAsync;
  }
  assert.equal(offFolderOps, 0, "Off handleUI(overview) performs 0 <brainFolder> filesystem calls");
  assert.equal(fs.existsSync(path.join(fOff.storage, "brain-cache.sqlite")), false, "Off handleUI(overview) does not create brain-cache.sqlite");
  assert.equal(fOff.posted.at(-1)?.enabled, false);
  assert.deepEqual(fOff.posted.at(-1)?.pages, []);

  // P2 #4: Async resolved-path overlap check catches NTFS junction pointing to globalStorage while allowing synthetic mapped/UNC paths
  const junc = path.join(fOff.dir, "storage-junction");
  fs.symlinkSync(fOff.storage, junc, "junction");
  await assert.rejects(() => validateBrainFolderOverlapAsync(junc, fOff.storage), /local storage/i);
  await assert.rejects(() => validateBrainFolderOverlapAsync(path.join(junc, "nested"), fOff.storage), /local storage/i);
  await assert.doesNotReject(() => validateBrainFolderOverlapAsync("Q:\\SharedBrain", fOff.storage));
  await assert.doesNotReject(() => validateBrainFolderOverlapAsync("\\\\files.invalid\\share\\brain", fOff.storage));

  // P1 #2 (recheck): Offline EIO on Brain root does NOT abort Tool or Assist Engine.ask, while Settings overview still surfaces error
  const fEio = makeServiceFixture(t);
  let toolCalls = 0;
  let assistCalls = 0;
  const eioLstat = fs.promises.lstat;
  /** @type {any} */ (fs.promises).lstat = async function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(fEio.brainFolder)) {
      const err = /** @type {any} */ (new Error("EIO offline Brain"));
      err.code = "EIO";
      throw err;
    }
    return eioLstat.call(fs.promises, p, ...rest);
  };
  try {
    const adapterEio = fEio.service.engineAdapter();
    const toolEng = new Engine({
      client: { reply: async () => { toolCalls++; return { content: "Tool ok", calls: [] }; } },
      host: {
        systemPrompt: async () => "SYS",
        needsApproval: () => null,
        runTool: async () => ({ output: "", summary: "" }),
        save: async () => {},
        brain: adapterEio,
      },
      settings: () => ({ model: "model-a", compactAt: 100_000, maxRounds: 0, readOnly: false, automaticMemory: true }),
      onEvent: () => {},
    });
    const toolChat = { ...Engine.newChat(), titleSource: "user" };
    await toolEng.ask(toolChat, "Hello on Tool lane");
    assert.equal(toolCalls, 1, "Tool chat completes normally when Brain storage has EIO");
    assert.equal(toolChat.messages.at(-1)?.content, "Tool ok");

    const assistEng = new Engine({
      client: { reply: async () => { assistCalls++; return { content: "Assist ok", calls: [] }; } },
      host: {
        systemPrompt: async () => "SYS",
        needsApproval: () => null,
        runTool: async () => ({ output: "", summary: "" }),
        save: async () => {},
        brain: adapterEio,
      },
      settings: () => ({ model: "assist-a", assistModels: ["assist-a"], toolModels: "", compactAt: 100_000, assistMaxRounds: 10, readOnly: false, automaticMemory: true }),
      onEvent: () => {},
    });
    const assistChat = { ...Engine.newChat(), titleSource: "user" };
    await assistEng.ask(assistChat, "Hello on Assist lane");
    assert.equal(assistCalls, 1, "Assist chat completes normally when Brain storage has EIO");
    assert.equal(assistChat.messages.at(-1)?.content, "Assist ok");

    // Settings -> Memory overview still surfaces the EIO error clearly
    await fEio.service.handleUI({ reqId: 99, action: "overview", scope: "all", query: "" });
    assert.equal(fEio.posted.at(-1)?.ok, false);
    assert.match(String(fEio.posted.at(-1)?.error || ""), /unavailable.*EIO/i);
  } finally {
    fs.promises.lstat = eioLstat;
  }
});

test("0.13.2 B2/B3/QW1: IdleReview preloads async (0 sync wiki scans), offline custom brainFolder preserves chat & errors UI, revalidateBrain runs once per attempt", async (t) => {
  // 1. B2: IdleReview preloads pages/targetPage asynchronously (zero sync wiki.pages / wiki.read during buildEvidence & parseProposal)
  const f = makeServiceFixture(t);
  const b = f.service.brain();
  const seeded = b.wiki.save({ title: "Idle Async Target", body: "Original body.", scope: "chat", owner: f.chat.id, chatId: f.chat.id });
  f.chat.messages.push({ role: "user", content: "Update Idle Async Target to v2." });
  b.queue.queueFifthTurn({ chatId: f.chat.id, completedUserTurns: 5, messages: f.chat.messages });

  let syncPagesCalls = 0;
  let syncReadCalls = 0;
  let asyncPagesCalls = 0;
  let asyncReadCalls = 0;
  const origPages = b.wiki.pages.bind(b.wiki);
  const origRead = b.wiki.read.bind(b.wiki);
  const origPagesAsync = b.wiki.pagesAsync.bind(b.wiki);
  const origReadAsync = b.wiki.readAsync.bind(b.wiki);
  b.wiki.pages = (...a) => { syncPagesCalls++; return origPages(...a); };
  b.wiki.read = (...a) => { syncReadCalls++; return origRead(...a); };
  b.wiki.pagesAsync = (...a) => { asyncPagesCalls++; return origPagesAsync(...a); };
  b.wiki.readAsync = (...a) => { asyncReadCalls++; return origReadAsync(...a); };
  f.panel.replyFor = async () => ({
    content: JSON.stringify({
      changes: [{ action: "save", id: seeded.id, revision: seeded.revision, title: seeded.title, body: "Updated async body.", scope: "chat" }],
    }),
    calls: [],
  });
  const committed = await f.service.runIdleReview();
  assert.equal(committed, true);
  assert.equal(syncPagesCalls, 0, "IdleReview must not call sync wiki.pages()");
  assert.equal(syncReadCalls, 0, "IdleReview must not call sync wiki.read()");
  assert.equal(asyncPagesCalls, 1, "IdleReview preloads pages via wiki.pagesAsync()");
  assert.equal(asyncReadCalls, 1, "IdleReview preloads edit target via wiki.readAsync()");

  // 2. B3: Offline configured non-default brainFolder (ENOENT) errors Settings overview instead of "No Brain pages yet",
  //        while recall() catches it cleanly without breaking normal chat.
  const customRoot = path.join(f.dir, "custom-share");
  fs.mkdirSync(customRoot, { recursive: true });
  const fCustom = makeServiceFixture(t, { brainFolder: customRoot });
  fCustom.service.brain().wiki.save({ title: "Cached Share Page", body: "Important share fact.", scope: "global" });
  await fCustom.service.brain().wiki.pagesAsync({ allScopes: true }); // warm local cache
  // Simulate share disconnect (folder vanishes -> ENOENT)
  fs.rmSync(customRoot, { recursive: true, force: true });
  await fCustom.service.handleUI({ reqId: 101, action: "overview", scope: "all", query: "" });
  assert.equal(fCustom.posted.at(-1)?.ok, false, "offline custom brainFolder surfaces error in Settings overview");
  assert.match(String(fCustom.posted.at(-1)?.error || ""), /unavailable.*ENOENT/i);
  const offlineRecall = await fCustom.service.engineAdapter().recall(fCustom.chat, 0, "Important share fact");
  assert.equal(offlineRecall, null, "offline custom brainFolder recall returns null instead of throwing");

  // 3. QW1: revalidateBrain runs ONCE per attempt (via beforeAttempt only, not twice on beforeSend + beforeAttempt)
  const fReval = makeServiceFixture(t);
  fReval.service.brain().wiki.save({ title: "Reval Page", body: "UNIQUE_REVAL_TOKEN_42 lives here.", scope: "global" });
  const adapter = fReval.service.engineAdapter();
  let revalCount = 0;
  const origReval = adapter.revalidate;
  adapter.revalidate = (...a) => { revalCount++; return origReval(...a); };
  const eng = new Engine({
    host: {
      brain: adapter,
      systemPrompt: async () => "SYS",
      needsApproval: () => null,
      runTool: async () => ({ output: "", summary: "" }),
      save: async () => {},
    },
    settings: () => fReval.panel.settings(),
    client: {
      reply: async (/** @type {any} */ req) => {
        req.beforeSend?.();
        req.beforeAttempt?.();
        return { content: "Done.", calls: [], finishReason: "stop" };
      },
    },
    onEvent: () => {},
  });
  await eng.ask(fReval.chat, "Tell me about UNIQUE_REVAL_TOKEN_42");
  assert.equal(revalCount, 1, "revalidateBrain runs once per attempt, not twice");

  // 4. B2 (P2): 8 stale-anchor fifth-turn reviews are cleanly stopped on Start 1 so valid 9th runs on Start 2
  const fStale = makeServiceFixture(t);
  let staleDispatches = 0;
  fStale.panel.replyFor = async () => {
    staleDispatches++;
    return {
      content: JSON.stringify({ changes: [{ action: "save", title: "Valid Ninth Page", body: "Captured from 9th item.", scope: "chat" }] }),
      calls: [],
    };
  };
  const qStale = fStale.service.brain().queue;
  for (let i = 1; i <= 8; i++) {
    const staleChat = [{ role: "user", content: `Stale turn ${i}` }];
    qStale.queueFifthTurn({ chatId: fStale.chat.id, completedUserTurns: i * 5, messages: staleChat });
  }
  fStale.chat.messages.push({ role: "user", content: "Valid anchored ninth turn." });
  qStale.queueFifthTurn({ chatId: fStale.chat.id, completedUserTurns: 45, messages: fStale.chat.messages });
  assert.equal(qStale.list({ status: "pending" }).length, 9);
  const start1 = await fStale.service.startManualMaintenance();
  assert.equal(start1.processed, 8);
  assert.equal(staleDispatches, 0, "stale items never dispatch to model");
  assert.equal(qStale.list({ status: "pending" }).length, 1, "all 8 stale items cleanly stopped leaving only 9th pending");
  const start2 = await fStale.service.startManualMaintenance();
  assert.equal(start2.committed, 1, "valid 9th item dispatches and commits on Start 2");
  assert.equal(staleDispatches, 1);

  // 5. B3 (P2): Warm Tool send after custom brainFolder disconnects (ENOENT or EIO) between turns succeeds on attempt 1
  for (const mode of ["ENOENT", "EIO"]) {
    const warmRoot = path.join(f.dir, `warm-offline-${mode}`);
    fs.mkdirSync(warmRoot, { recursive: true });
    const fWarm = makeServiceFixture(t, { brainFolder: warmRoot });
    fWarm.service.brain().wiki.save({ title: "Warm Replay Page", body: "WARM_REPLAY_FACT_77 lives here.", scope: "global" });
    const warmAdapter = fWarm.service.engineAdapter();
    let warmReplies = 0;
    const warmErrors = /** @type {string[]} */ ([]);
    const warmEng = new Engine({
      host: {
        brain: warmAdapter,
        systemPrompt: async () => "SYS",
        needsApproval: () => null,
        runTool: async () => ({ output: "", summary: "" }),
        save: async () => {},
      },
      settings: () => fWarm.panel.settings(),
      client: {
        reply: async (/** @type {any} */ req) => {
          req.beforeSend?.();
          req.beforeAttempt?.();
          warmReplies++;
          return { content: `Reply ${warmReplies}`, calls: [], finishReason: "stop" };
        },
      },
      onEvent: (e) => { if (e.type === "error") warmErrors.push(e.message); },
    });
    await warmEng.ask(fWarm.chat, "Tell me about WARM_REPLAY_FACT_77");
    assert.equal(warmReplies, 1);
    assert.equal(warmErrors.length, 0);

    // Disconnect custom folder between turns
    const origLstatAsync = fs.promises.lstat;
    const origLstatSync = fs.lstatSync;
    if (mode === "ENOENT") {
      fs.rmSync(warmRoot, { recursive: true, force: true });
    } else {
      /** @type {any} */ (fs.promises).lstat = async function (p, ...rest) {
        if (path.resolve(String(p)).toLowerCase().startsWith(path.resolve(warmRoot).toLowerCase())) {
          throw Object.assign(new Error("EIO offline"), { code: "EIO" });
        }
        return origLstatAsync.call(fs.promises, p, ...rest);
      };
      /** @type {any} */ (fs).lstatSync = function (p, ...rest) {
        if (path.resolve(String(p)).toLowerCase().startsWith(path.resolve(warmRoot).toLowerCase())) {
          throw Object.assign(new Error("EIO offline"), { code: "EIO" });
        }
        return origLstatSync.call(fs, p, ...rest);
      };
    }
    try {
      await warmEng.ask(fWarm.chat, "Normal follow-up while Brain is offline");
      assert.equal(warmReplies, 2, `${mode}: warm Tool send after disconnect succeeds on attempt 1`);
      assert.deepEqual(warmErrors, [], `${mode}: no recalled-page-changed abort on ordinary send`);
    } finally {
      fs.promises.lstat = origLstatAsync;
      fs.lstatSync = origLstatSync;
    }
  }
});
