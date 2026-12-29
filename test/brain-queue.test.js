// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { BrainWiki } = require("../src/brain-wiki.js");
const { BrainQueue, freezeAnchors, verifyAnchors, parseProposal } = require("../src/brain-queue.js");
const { Brain, exportLegacyKnowledge, importLegacyPersonalToWiki } = require("../src/brain.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "solder-brain-queue-"));
}

test("Maintenance queue: 5th-turn freshOnly veto, lint, 8-message anchors, strict JSON validation, commit reservation, Assist grant, approval token", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const brainDir = path.join(dir, "brain");
  const localDir = path.join(dir, "local");
  // Refuse storing brain-queue.sqlite inside brainFolder
  assert.throws(() => new BrainQueue(brainDir, { brainFolder: brainDir }), /never inside/);

  const wiki = new BrainWiki(brainDir);
  const queue = new BrainQueue(localDir, { brainFolder: brainDir });

  // 8-message anchor freezing & verification
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `msg ${i}` }));
  const anchors = freezeAnchors(messages);
  assert.equal(anchors.length, 8);
  assert.equal(anchors[0].position, 2);
  assert.equal(verifyAnchors(anchors, messages), true);
  const mutated = messages.map((m, i) => (i === 9 ? { ...m, content: "edited" } : m));
  assert.equal(verifyAnchors(anchors, mutated), false);

  // Every 5th completed user turn queues with freshOnly=true
  assert.equal(queue.queueFifthTurn({ chatId: "c1", projectId: "p1", completedUserTurns: 4, messages }).queued, false);
  const fifth = queue.queueFifthTurn({ chatId: "c1", projectId: "p1", completedUserTurns: 5, messages });
  assert.equal(fifth.queued, true);
  const item = queue.list()[0];
  assert.equal(item.fresh_only, true);

  // Cross-project veto rejects freshOnly review when active project changed
  const vetoed = queue.buildEvidence(item, { messages, activeProjectId: "p2", wiki });
  assert.equal(vetoed.eligible, false);
  assert.ok(vetoed.vetoReason?.includes("Cross-project"));

  // Matching project & intact anchors succeed
  const okEv = queue.buildEvidence(item, { messages, activeProjectId: "p1", wiki });
  assert.equal(okEv.eligible, true);
  assert.equal(okEv.evidence?.messages.length, 8);

  // Lint trigger detects missing [[links]] and strips chat history
  const linked = wiki.save({ title: "Broken Ref", body: "Refers to [[No Such Page]].", scope: "global" });
  const linted = queue.queueLint(wiki);
  assert.equal(linted.length, 1);
  const lintItem = queue.list().find((r) => r.id === linted[0].id);
  const lintEv = queue.buildEvidence(lintItem, { messages, wiki });
  assert.equal(lintEv.eligible, true);
  assert.deepEqual(lintEv.evidence?.messages, []); // chat history strictly stripped

  // Strict JSON proposal validation: duplicate keys, >1 edit, no-op discard
  assert.equal(parseProposal('{"changes": [], "changes": []}').ok, false);
  assert.equal(parseProposal('{"changes": [{"action":"save","title":"A","body":"B"},{"action":"save","title":"C","body":"D"}]}').ok, false);
  assert.equal(parseProposal('{"changes": []}').ok, true);
  const noop = parseProposal(JSON.stringify({
    changes: [{ action: "save", id: linked.id, revision: linked.revision, title: linked.title, body: linked.body }],
  }), { wiki });
  assert.equal(noop.ok, true);
  assert.equal(noop.discardedNoop, true);
  assert.equal(noop.changes.length, 0);

  // Atomic review_commit reservation prevents double-commit
  assert.equal(queue.reserveCommit(item.id, linked.id, linked.revision).reserved, true);
  assert.equal(queue.reserveCommit(item.id, linked.id, linked.revision).reserved, false);
  queue.finalizeCommit(item.id, "00000002-abc");

  // Assist grant binding & attempts < 2 cap
  const grant = { grantId: "g1", model: "assist-model-a", endpointHash: "ep-1" };
  queue.setAssistGrant(grant);
  assert.equal(queue.claimNextAssist({ grantId: "wrong", model: "assist-model-a", endpointHash: "ep-1" }), null);
  const claim1 = queue.claimNextAssist(grant, "test-owner");
  assert.equal(claim1?.id, linted[0].id);
  assert.equal(claim1?.attempts, 1);
  // While leased by test-owner, another window cannot claim the same item
  assert.equal(queue.claimNextAssist(grant, "other-window"), null);
  queue.releaseClaim(claim1.id, "test-owner");
  const claim2 = queue.claimNextAssist(grant, "test-owner");
  assert.equal(claim2?.attempts, 2);
  queue.releaseClaim(claim2.id, "test-owner");
  assert.equal(queue.claimNextAssist(grant, "test-owner"), null); // attempts >= 2 exhausted

  // Single-use manual batch approval token
  const batch = queue.createApprovalToken([linted[0].id]);
  assert.equal(queue.consumeApprovalToken(batch.token, [linted[0].id]), true);
  assert.equal(queue.consumeApprovalToken(batch.token, [linted[0].id]), false);
});

test("Brain facade: tool dispatch, read-only narrowing, introduction, # The PC, and legacy knowledge.sqlite export", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const brain = new Brain({ brainFolder: path.join(dir, "brain"), localStorage: path.join(dir, "local") });

  // Tool definitions & read-only narrowing
  const writeTools = brain.toolDefinitions({ readOnly: false });
  assert.deepEqual(writeTools.map((tool) => tool.function.name), ["brain_page", "recall_history", "queue_brain_maintenance"]);
  assert.deepEqual(writeTools[0].function.parameters.properties.action.enum, ["index", "search", "read", "save", "archive"]);

  const roTools = brain.toolDefinitions({ readOnly: true });
  assert.deepEqual(roTools.map((tool) => tool.function.name), ["brain_page", "recall_history"]);
  assert.deepEqual(roTools[0].function.parameters.properties.action.enum, ["index", "search", "read"]);

  // # The PC & introduction framing
  assert.ok(brain.pcContext().startsWith("# The PC\nSolder is running on "));
  assert.ok(brain.introduction({ readOnly: false }).includes("About Me (Settings -> Rules)"));
  assert.ok(brain.introduction({ readOnly: true }).includes("read-only"));

  // Save, search (boolean rejection & 0-hit fallback), read, queue_brain_maintenance, recall_history
  const saved = await brain.dispatchTool("brain_page", {
    action: "save",
    title: "Test Harness",
    body: "Use `node --test` for unit checks.",
    scope: "global",
  }, { chatId: "c1" });
  assert.equal(saved.title, "Test Harness");

  await assert.rejects(() => brain.dispatchTool("brain_page", { action: "search", query: "unit AND checks" }), /boolean/i);
  const zeroHit = await brain.dispatchTool("brain_page", { action: "search", query: "nonexistenttermxyz" }, { chatId: "c1" });
  assert.deepEqual(zeroHit.matches, []);
  assert.equal(zeroHit.index.length, 1);

  const readRes = await brain.dispatchTool("brain_page", { action: "read", id: saved.id }, { chatId: "c1" });
  assert.equal(readRes.body, "Use `node --test` for unit checks.");

  const queuedMsg = await brain.dispatchTool("queue_brain_maintenance", { reason: "Consolidate build notes." }, { chatId: "c1" });
  assert.equal(queuedMsg, "Queued locally. Only the human can start maintenance.");

  // Read-only dispatch rejects save, archive, and queue_brain_maintenance
  await assert.rejects(() => brain.dispatchTool("brain_page", { action: "save", title: "X", body: "Y" }, { readOnly: true }), /read-only/i);
  await assert.rejects(() => brain.dispatchTool("queue_brain_maintenance", { reason: "No" }, { readOnly: true }), /read-only/i);

  const hist = await brain.dispatchTool("recall_history", { query: "migration" }, {
    chats: [
      { id: "old", title: "Old", updated: 100, messages: [{ role: "user", content: "Old migration note." }] },
      { id: "new", title: "New", updated: 200, messages: [{ role: "user", content: "Latest migration plan." }] },
    ],
  });
  assert.equal(hist.matches.length, 2);
  assert.equal(hist.matches[0].chat_id, "new");

  // Non-destructive legacy knowledge.sqlite export & Personal import helper
  const legacyDbPath = path.join(dir, "knowledge.sqlite");
  const db = new DatabaseSync(legacyDbPath);
  try {
    db.exec(
      "CREATE TABLE notes (scope TEXT, id TEXT, rev TEXT, updated INTEGER, data BLOB, PRIMARY KEY(scope, id));" +
      "CREATE TABLE memory_items (scope TEXT, id TEXT, rev TEXT NOT NULL, created INTEGER, updated INTEGER, topic TEXT, body TEXT, data BLOB, PRIMARY KEY(scope, id));"
    );
    db.prepare("INSERT INTO notes VALUES (?, ?, ?, ?, ?)").run(
      "proj-hash", "n1", "r1", 1700000000000, Buffer.from(JSON.stringify({ kind: "Decision", text: "Use CommonJS", source: null }))
    );
    db.prepare("INSERT INTO memory_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "personal", "m1", "r1", 1700000000000, 1700000000000, "t1", "b1",
      Buffer.from(JSON.stringify({ topic: "shell", kind: "Decision", text: "Prefer PowerShell on Windows", source: null, pinned: true }))
    );
    db.prepare("INSERT INTO memory_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "proj-hash", "m2", "r2", 1700000000000, 1700000000000, "t2", "b2",
      Buffer.from(JSON.stringify({ topic: "tests", kind: "Finding", text: "Uses node:test", source: null }))
    );
  } finally {
    db.close();
  }

  const statBefore = fs.statSync(legacyDbPath);
  const exported = exportLegacyKnowledge(legacyDbPath);
  assert.equal(exported.exists, true);
  assert.equal(exported.notes.length, 1);
  assert.equal(exported.personal.length, 1);
  assert.equal(exported.project.length, 1);
  assert.equal(exported.damaged, 0);

  const imported = importLegacyPersonalToWiki(legacyDbPath, brain.wiki);
  assert.equal(imported.imported, 1);
  assert.ok(imported.page?.body.includes("Prefer PowerShell on Windows"));
  const statAfter = fs.statSync(legacyDbPath);
  assert.equal(statAfter.size, statBefore.size);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);
});
