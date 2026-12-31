// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  BrainWiki,
  MARKER_FILE,
  MARKER_TEXT,
  WRITE_LOCK_FILE,
  digest,
  isoTimestampNs,
  revisionId,
  legacyId,
  visible,
  modelRecord,
  isProtectedPath,
  publishNew,
} = require("../src/brain-wiki.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "solder-brain-wiki-"));
}

test("Alloy 3.2.29 wire format, --> escaping, revision suffix hash, and index/log catalogs", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const wiki = new BrainWiki(dir);
  const p1 = wiki.save({
    title: "Build --> Pipeline",
    body: "# Build Pipeline\n\nUses Node 24 built-in test runner.",
    category: "Engineering",
    scope: "global",
    summary: "Run tests --> verify",
  });

  // Sentinel marker exact ASCII bytes (LF)
  const markerPath = path.join(dir, "wiki", MARKER_FILE);
  const marker = fs.readFileSync(markerPath, "utf8");
  assert.equal(marker, MARKER_TEXT);
  assert.equal(Buffer.byteLength(marker, "utf8"), 39);
  const markerStatBefore = fs.statSync(markerPath);

  // Revision ID formula <08d>-sha256(id + str(number))[:32]
  const expectedRev1 = revisionId(p1.id, 1);
  assert.equal(p1.revision, expectedRev1);
  assert.equal(expectedRev1, "00000001-" + digest(p1.id + "1").slice(0, 32));

  // Exact line-1 JSON comment & --> escaping as --\u003e
  const revFile = path.join(dir, "wiki", p1.id, `${p1.revision}.md`);
  const raw = fs.readFileSync(revFile, "utf8");
  const [headerLine, ...rest] = raw.split("\n");
  assert.ok(headerLine.startsWith("<!-- alloy "));
  assert.ok(headerLine.endsWith(" -->"));
  assert.ok(!headerLine.slice(11, -4).includes("-->"));
  assert.ok(headerLine.includes("--\\u003e"));
  assert.equal(rest.join("\n"), `${p1.body}\n`);

  // Exact index.md and log.md catalog formats
  const indexMd = fs.readFileSync(path.join(dir, "wiki", "index.md"), "utf8");
  assert.ok(indexMd.startsWith("# Brain index\n\n"));
  assert.ok(indexMd.includes(`- global · Engineering · [Build --> Pipeline](${p1.id}/${p1.revision}.md) — Run tests --> verify\n`));

  const logMd = fs.readFileSync(path.join(dir, "wiki", "log.md"), "utf8");
  assert.ok(logMd.startsWith("# Brain changes\n\n"));
  assert.ok(logMd.includes(`- ${p1.updated_at} · Created · Build --> Pipeline · Run tests --> verify\n`));

  // Casefold-unique active titles per (scope, owner)
  assert.throws(() => wiki.save({
    title: "build --> pipeline",
    body: "Duplicate title",
    scope: "global",
  }), /already exists/);

  // Corrupt log.md triggers catalogError on next save, then rebuild() recovers cleanly
  fs.writeFileSync(path.join(dir, "wiki", "log.md"), "BROKEN HEADER\n", "utf8");
  const p2 = wiki.save({
    id: p1.id,
    expected: p1.revision,
    title: p1.title,
    body: "Updated body content.",
  });
  assert.equal(p2.revision, revisionId(p1.id, 2));
  assert.ok(wiki.catalogError.includes("Damaged change log"));
  wiki.rebuild();
  assert.equal(wiki.catalogError, "");
  const rebuiltLog = fs.readFileSync(path.join(dir, "wiki", "log.md"), "utf8");
  assert.ok(rebuiltLog.startsWith("# Brain changes\n\n"));
  assert.ok(rebuiltLog.includes("Created"));
  assert.ok(rebuiltLog.includes("Updated"));

  // .alloy-wiki sentinel is never extended or overwritten after creation (safe with Alloy's byte lock at offset 1024)
  const markerStatAfter = fs.statSync(markerPath);
  assert.equal(markerStatAfter.size, 39);
  assert.equal(markerStatAfter.mtimeMs, markerStatBefore.mtimeMs);
});

test("Legacy facts/sessions read-only import, supersededNote, and post-import drift warning", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const factsDir = path.join(dir, "facts");
  fs.mkdirSync(factsDir, { recursive: true });
  const legacyFile = path.join(factsDir, "printer.md");
  fs.writeFileSync(legacyFile, "# Lab Printer\n\nIP is 10.0.0.50.\n", "utf8");

  const wiki = new BrainWiki(dir);
  const expectedId = legacyId("facts", "printer.md");
  const listed = wiki.pages({ allScopes: true });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, expectedId);
  assert.equal(listed[0].revision, "legacy");
  assert.equal(listed[0].title, "Lab Printer");
  assert.equal(listed[0].category, "Facts");
  assert.equal(wiki.supersededNote(legacyFile), false);

  // First edit writes 00000001 (Imported) + 00000002 (Updated) and leaves legacy file untouched
  const updated = wiki.save({
    id: expectedId,
    expected: "legacy",
    title: "Lab Printer",
    body: "# Lab Printer\n\nMoved to 10.0.0.51.",
  });
  assert.equal(updated.revision, revisionId(expectedId, 2));
  assert.equal(fs.readFileSync(legacyFile, "utf8"), "# Lab Printer\n\nIP is 10.0.0.50.\n");
  assert.equal(wiki.supersededNote(legacyFile), true);

  const hist = wiki.history({ id: expectedId, allScopes: true });
  assert.equal(hist.length, 2);
  assert.equal(hist.find((r) => r.action === "Imported")?.revision, revisionId(expectedId, 1));

  // Mutating legacy file externally triggers post-import drift warning
  fs.writeFileSync(legacyFile, "# Lab Printer\n\nEdited externally.\n", "utf8");
  wiki.pages({ allScopes: true });
  const folder = path.join(dir, "wiki", expectedId);
  assert.equal(wiki.issues.get(folder), "The legacy Markdown changed after import. Review both copies.");
});

test("Sync-conflict copies, colliding head quarantine, damaged head refusal, soft-delete, and Timeline restore", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const wiki = new BrainWiki(dir);
  const v1 = wiki.save({ title: "Deploy Notes", body: "Step 1: build.", scope: "global" });
  const v2 = wiki.save({ id: v1.id, expected: v1.revision, title: "Deploy Notes", body: "Step 1: build.\nStep 2: tag." });

  // Simulate cloud sync conflict copy at seq 00000002
  const folder = path.join(dir, "wiki", v1.id);
  const origFile = path.join(folder, `${v2.revision}.md`);
  const conflictName = `${v2.revision}-PC2.md`;
  fs.copyFileSync(origFile, path.join(folder, conflictName));

  // Page is quarantined: disappears from active pages() and cannot be edited directly
  assert.equal(wiki.pages({ allScopes: true }).length, 0);
  assert.throws(() => wiki.save({ id: v1.id, expected: v2.revision, title: "Deploy Notes", body: "New edit" }), /Timeline/);

  // Timeline shows conflict copy with conflict-<sha256> and recovery-<sha256> token
  const hist = wiki.history({ id: v1.id, allScopes: true });
  const conflictRevId = "conflict-" + digest(`${v1.id}/${conflictName}`);
  const conflictEntry = hist.find((r) => r.revision === conflictRevId);
  assert.ok(conflictEntry);
  assert.equal(conflictEntry.action, "Conflict · Updated");
  assert.ok(conflictEntry.current_revision.startsWith("recovery-"));

  // Restore from Timeline using exact recovery token
  const restored = wiki.restore(v1.id, conflictRevId, { expected: conflictEntry.current_revision });
  assert.equal(restored.action, "Restored");
  assert.equal(restored.restored_from, conflictRevId);
  assert.equal(restored.revision, revisionId(v1.id, 3));
  assert.equal(wiki.pages({ allScopes: true }).length, 1);

  // Damaged head at seq 4 refuses to fall back to seq 3
  const rev4Name = revisionId(v1.id, 4) + ".md";
  fs.writeFileSync(path.join(folder, rev4Name), "not a valid header\n", "utf8");
  assert.equal(wiki.pages({ allScopes: true }).length, 0);
  fs.unlinkSync(path.join(folder, rev4Name));

  // Soft-delete (Archived) excludes from pages() and restores cleanly
  const archived = wiki.archive(v1.id, restored.revision);
  assert.equal(archived.action, "Archived");
  assert.equal(wiki.pages({ allScopes: true }).length, 0);
  const unarchived = wiki.restore(v1.id, restored.revision, { expected: archived.revision });
  assert.equal(unarchived.action, "Restored");
  assert.equal(wiki.pages({ allScopes: true }).length, 1);
});

test("Logical scopes, wikilinks, foreign-chat provenance stripping, and Retained unknown-UUID coexistence", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const wiki = new BrainWiki(dir);
  const globalPage = wiki.save({
    title: "Company VPN",
    body: "Connect via WireGuard. See [[Missing Target]].",
    scope: "global",
    chatId: "chat-a",
    sources: [{ chat_id: "chat-a", message: 2, digest: "aaa" }, { title: "handbook" }],
  });
  const projPage = wiki.save({
    title: "API Spec",
    body: `Uses [[Company VPN]] and [[${globalPage.id}]].`,
    scope: "project",
    projectId: "proj-1",
  });
  const retainedPage = wiki.save({
    title: "External Alloy Chat Note",
    body: "Owned by an unknown external UUID.",
    scope: "chat",
    owner: "alloy-unknown-uuid-9999",
  });

  // Visibility and Retained coexistence (never deleted or errored)
  assert.equal(visible(retainedPage, "chat-b", "proj-1"), false);
  const vis = wiki.pages({ chatId: "chat-b", projectId: "proj-1" });
  assert.equal(vis.length, 2);
  assert.equal(wiki.pages({ allScopes: true }).length, 3);

  // Wikilink resolution (links, missing, backlinks)
  const readProj = wiki.read(projPage.id, { chatId: "chat-b", projectId: "proj-1" });
  assert.ok(readProj);
  assert.equal(readProj.links.length, 1);
  assert.equal(readProj.links[0].id, globalPage.id);

  const readGlobal = wiki.read(globalPage.id, { chatId: "chat-b", projectId: "proj-1" });
  assert.ok(readGlobal);
  assert.deepEqual(readGlobal.missing, ["Missing Target"]);
  assert.equal(readGlobal.backlinks.length, 1);
  assert.equal(readGlobal.backlinks[0].id, projPage.id);

  // Foreign-chat provenance stripping
  const sanitized = modelRecord(readGlobal, { chatId: "chat-b", projectId: "proj-1" });
  assert.equal(sanitized.chat_id, undefined);
  assert.equal(sanitized.message, undefined);
  assert.deepEqual(sanitized.sources, [{ title: "handbook" }]);
});

test("Marker _managed() validation, exclusive publishNew EEXIST race, stale lock recovery, and aboutme protection", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Foreign file in wiki/ must be rejected
  const foreignRoot = path.join(dir, "foreign");
  fs.mkdirSync(path.join(foreignRoot, "wiki"), { recursive: true });
  fs.writeFileSync(path.join(foreignRoot, "wiki", "random.txt"), "not alloy\n", "utf8");
  const badWiki = new BrainWiki(foreignRoot);
  assert.equal(badWiki._managed(false), null);
  assert.throws(() => badWiki._managed(true), /not managed by Alloy/);

  // Ignored temp files (.alloy-*.tmp and matching tmp*.tmp) do not block recognition
  const validRoot = path.join(dir, "valid");
  fs.mkdirSync(path.join(validRoot, "wiki"), { recursive: true });
  fs.writeFileSync(path.join(validRoot, "wiki", ".alloy-stale.tmp"), "tmp", "utf8");
  fs.writeFileSync(path.join(validRoot, "wiki", "tmp123.tmp"), MARKER_TEXT, "utf8");
  const goodWiki = new BrainWiki(validRoot);
  assert.ok(goodWiki._managed(true));
  assert.equal(fs.readFileSync(path.join(validRoot, "wiki", MARKER_FILE), "utf8"), MARKER_TEXT);

  // Exclusive publishNew never overwrites an existing file
  const target = path.join(dir, "exclusive.md");
  publishNew(target, "first\n");
  assert.throws(() => publishNew(target, "second\n"), (err) => /** @type {any} */ (err)?.code === "EEXIST");
  assert.equal(fs.readFileSync(target, "utf8"), "first\n");

  // Stale .alloy-write.tmp lock recovery (foreign/dead host aged > 60s)
  const lockFile = path.join(validRoot, "wiki", WRITE_LOCK_FILE);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, host: "other-host", at: Date.now() - 90_000 }), "utf8");
  const past = new Date(Date.now() - 90_000);
  fs.utimesSync(lockFile, past, past);
  const saved = goodWiki.save({ title: "After Stale Lock", body: "Recovered cleanly.", scope: "global" });
  assert.equal(saved.title, "After Stale Lock");
  assert.equal(fs.existsSync(lockFile), false);

  // Top-level aboutme*.md files are recognized as protected and untouched
  const aboutPath = path.join(validRoot, "aboutme.md");
  fs.writeFileSync(aboutPath, "User standing notes.\n", "utf8");
  assert.equal(isProtectedPath(validRoot, aboutPath), true);
  assert.equal(isProtectedPath(validRoot, path.join(validRoot, "aboutme-custom.md")), true);
  goodWiki.setUp();
  assert.equal(fs.readFileSync(aboutPath, "utf8"), "User standing notes.\n");
});

test("Wire edge cases: UTF-8 fatal decode, numeric-prefix damaged head, non-ASCII recovery hash, casefold ß, UUIDv4, lock & wx cleanup", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wiki = new BrainWiki(dir);

  // 1. UUIDv4 page ID + German casefold uniqueness (Straße === STRASSE) + astral code-point length
  const p1 = wiki.save({ title: "Hauptstraße", body: "😀".repeat(20_000), scope: "global" });
  assert.equal(p1.id[12], "4", "new page ID is UUIDv4 hex");
  assert.throws(() => wiki.save({ title: "HAUPTSTRASSE", body: "Dup.", scope: "global" }), /already exists/);

  // 2. Invalid UTF-8 (0xff) at head is rejected as damaged (never treated as live)
  const badRev = revisionId(p1.id, 2);
  const badPath = path.join(dir, "wiki", p1.id, `${badRev}.md`);
  fs.writeFileSync(badPath, Buffer.concat([
    Buffer.from(`<!-- alloy {"id":"${p1.id}","revision":"${badRev}","title":"Bad","category":"K","scope":"global","owner":"","owner_title":"","summary":"s","action":"Updated","updated_at":"2026-01-01T00:00:00+00:00","chat_id":"","message":null,"sources":[]} -->\n`, "utf8"),
    Buffer.from([0xff, 0xfe, 0x0a]),
  ]));
  assert.equal(wiki.read(p1.id, { allScopes: true }), null, "invalid UTF-8 head refuses live read");
  fs.unlinkSync(badPath);

  // 3. Numeric-prefix 00000003.md (11 chars) is recognized at sequence 3 and fails as damaged head
  const shortPath = path.join(dir, "wiki", p1.id, "00000003.md");
  fs.writeFileSync(shortPath, "corrupt\n", "utf8");
  assert.equal(wiki.read(p1.id, { allScopes: true }), null, "00000003.md marks head damaged instead of being ignored");
  fs.unlinkSync(shortPath);

  // 4. Non-ASCII conflict filename recovery hash uses Python ensure_ascii (\uXXXX) escaping
  const conflictName = `${p1.revision} copie \u00e9.md`;
  const conflictPath = path.join(dir, "wiki", p1.id, conflictName);
  fs.copyFileSync(path.join(dir, "wiki", p1.id, `${p1.revision}.md`), conflictPath);
  const hist = wiki.history({ id: p1.id, allScopes: true });
  const st1 = fs.statSync(path.join(dir, "wiki", p1.id, `${p1.revision}.md`), { bigint: true });
  const st2 = fs.statSync(conflictPath, { bigint: true });
  const ct1 = process.platform === "win32" ? st1.birthtimeNs : st1.ctimeNs;
  const ct2 = process.platform === "win32" ? st2.birthtimeNs : st2.ctimeNs;
  const pyExpected = "recovery-" + require("node:crypto").createHash("sha256").update(
    p1.id + `[["${p1.revision} copie \\u00e9.md", ${Number(st2.size)}, ${st2.mtimeNs}, ${ct2}], ["${p1.revision}.md", ${Number(st1.size)}, ${st1.mtimeNs}, ${ct1}]]`
  ).digest("hex");
  assert.equal(hist[0].current_revision, pyExpected);

  // 5. wx fallback partial-write failure cleans up the partial destination file
  const origLink = fs.linkSync;
  const origWrite = fs.writeFileSync;
  const wxDst = path.join(dir, "wx-fail.md");
  /** @type {any} */ (fs).linkSync = () => { const e = new Error("EPERM"); /** @type {any} */ (e).code = "EPERM"; throw e; };
  let writeCount = 0;
  /** @type {any} */ (fs).writeFileSync = function (...args) {
    writeCount++;
    if (writeCount === 2) { const e = new Error("EIO"); /** @type {any} */ (e).code = "EIO"; throw e; }
    return origWrite.apply(fs, args);
  };
  try {
    assert.throws(() => publishNew(wxDst, "body\n"), /EIO/);
    assert.equal(fs.existsSync(wxDst), false, "failed wx fallback unlinks partial destination");
  } finally {
    /** @type {any} */ (fs).linkSync = origLink;
    /** @type {any} */ (fs).writeFileSync = origWrite;
  }

  // 6. Lock refuses to reclaim a live same-PID lock even when aged > 30s (fails fast on AbortSignal)
  const lockFile = path.join(dir, "wiki", WRITE_LOCK_FILE);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() - 40_000, token: "live" }), "utf8");
  const oldTime = new Date(Date.now() - 40_000);
  fs.utimesSync(lockFile, oldTime, oldTime);
  const ac = new AbortController();
  ac.abort();
  assert.throws(() => wiki.save({ title: "Blocked", body: "No.", scope: "global", signal: ac.signal }), /cancelled/i);
  assert.equal(fs.existsSync(lockFile), true, "live same-PID lock was not reclaimed");
  fs.unlinkSync(lockFile);

  // 7. headsForIds ignores a stray directory named 00000002.md above valid revision 1 (matches _scanAll)
  fs.unlinkSync(conflictPath);
  const strayDir = path.join(dir, "wiki", p1.id, "00000002.md");
  fs.mkdirSync(strayDir);
  const heads = wiki.headsForIds([p1.id], { allScopes: true });
  assert.equal(heads.get(p1.id)?.revision, p1.revision, "stray 00000002.md directory does not shadow revision 1");
  fs.rmdirSync(strayDir);

  // 8. Legacy mtimeNs rounds to nearest microsecond matching Python datetime.fromtimestamp().isoformat()
  const baseSec = 1700000000n * 1_000_000_000n;
  assert.equal(isoTimestampNs(baseSec + 123_456_800n), "2023-11-14T22:13:20.123457+00:00");
  assert.equal(isoTimestampNs(baseSec + 123_456_400n), "2023-11-14T22:13:20.123456+00:00");
  assert.equal(isoTimestampNs(baseSec + 999_999_600n), "2023-11-14T22:13:21+00:00");
});

test("BrainWiki validateFolder is side-effect-free for read-only mode and publishNew handles SMB hard-link errors", (t) => {
  const emptyDir = makeTempDir();
  const foreignDir = makeTempDir();
  const smbDir = makeTempDir();
  t.after(() => {
    for (const d of [emptyDir, foreignDir, smbDir]) fs.rmSync(d, { recursive: true, force: true });
  });
  const roWiki = new BrainWiki(emptyDir, { writable: false });
  assert.doesNotThrow(() => roWiki.validateFolder(), "empty folder validates without writable mode");
  assert.equal(fs.existsSync(path.join(emptyDir, "wiki")), false, "validateFolder does not create wiki/ prematurely");

  fs.mkdirSync(path.join(foreignDir, "wiki"), { recursive: true });
  fs.writeFileSync(path.join(foreignDir, "wiki", "notes.txt"), "foreign\n", "utf8");
  assert.throws(() => new BrainWiki(foreignDir, { writable: false }).validateFolder(), /not managed by Alloy/i);

  // SMB / network shares often return ENOTSUP or EACCES from CreateHardLinkW while open(wx) succeeds.
  const origLinkSync = fs.linkSync;
  t.after(() => { fs.linkSync = origLinkSync; });
  for (const code of ["ENOTSUP", "EACCES"]) {
    fs.linkSync = () => {
      const err = /** @type {any} */ (new Error(`mock ${code}`));
      err.code = code;
      throw err;
    };
    const w = new BrainWiki(smbDir, { writable: true });
    const saved = w.save({ title: `SMB ${code}`, body: `Saved under ${code}.`, scope: "global" });
    assert.ok(saved.id && saved.revision);
  }
});

test("Async head-only scan & local SQLite head cache skip historical revisions 1..N-1, avoid re-reads, and invalidate on edit", async (t) => {
  const brainDir = makeTempDir();
  const localDir = makeTempDir();
  t.after(() => {
    for (const d of [brainDir, localDir]) fs.rmSync(d, { recursive: true, force: true });
  });

  // Refuse placing brain-cache.sqlite inside brainFolder
  assert.throws(() => new BrainWiki(brainDir, { localStorage: brainDir }), /never inside/i);

  // Create 3 pages, each with 4 revisions (12 revision files total; 9 are historical 1..3, 3 are heads rev 4)
  // Writer has no localStorage (simulating another PC / Alloy writing to the shared SMB folder).
  const writer = new BrainWiki(brainDir, { writable: true });
  const heads = [];
  for (let i = 1; i <= 3; i++) {
    let cur = writer.save({ title: `Page ${i}`, body: `Body ${i} v1`, scope: "global" });
    for (let v = 2; v <= 4; v++) {
      cur = writer.save({ id: cur.id, expected: cur.revision, title: `Page ${i}`, body: `Body ${i} v${v}`, scope: "global" });
    }
    heads.push(cur);
  }

  // Track every readFile / readFileSync call against brainDir
  /** @type {string[]} */
  const reads = [];
  const origReadAsync = fs.promises.readFile;
  const origReadSync = fs.readFileSync;
  /** @type {any} */ (fs.promises).readFile = async function (p, ...rest) {
    if (String(p).startsWith(brainDir)) reads.push(path.basename(String(p)));
    return origReadAsync.call(fs.promises, p, ...rest);
  };
  /** @type {any} */ (fs).readFileSync = function (p, ...rest) {
    if (String(p).startsWith(brainDir)) reads.push(path.basename(String(p)));
    return origReadSync.call(fs, p, ...rest);
  };
  t.after(() => {
    fs.promises.readFile = origReadAsync;
    fs.readFileSync = origReadSync;
  });

  // 1. Cold pagesAsync() reads ONLY the 3 head files (00000004-*.md), NEVER revisions 00000001..00000003!
  const reader1 = new BrainWiki(brainDir, { writable: false, localStorage: localDir });
  const firstPages = await reader1.pagesAsync({ allScopes: true });
  assert.equal(firstPages.length, 3);
  assert.equal(reads.length, 3, "cold scan reads only the 3 head files");
  assert.ok(reads.every((name) => name.startsWith("00000004-")), `no historical revisions read: ${reads.join(", ")}`);
  assert.equal(fs.existsSync(path.join(localDir, "brain-cache.sqlite")), true, "cache DB created in local storage only");
  assert.equal(fs.existsSync(path.join(brainDir, "brain-cache.sqlite")), false, "cache DB never created in brainFolder");

  // 2. Warm repeat pagesAsync() on SAME instance AND fresh instance (restarted VS Code) makes ZERO readFile calls!
  reads.length = 0;
  const secondPages = await reader1.pagesAsync({ allScopes: true });
  assert.equal(secondPages.length, 3);
  assert.equal(reads.length, 0, "warm in-memory repeat scan does 0 readFile calls");

  const reader2 = new BrainWiki(brainDir, { writable: false, localStorage: localDir });
  const restartPages = await reader2.pagesAsync({ allScopes: true });
  assert.equal(restartPages.length, 3);
  assert.equal(reads.length, 0, "warm local SQLite cache across restart does 0 readFile calls");

  // 3. Updating 1 page adds revision 5 -> next pagesAsync() reads ONLY that 1 new head file (00000005-*)
  writer.save({ id: heads[0].id, expected: heads[0].revision, title: "Page 1", body: "Body 1 v5", scope: "global" });
  reads.length = 0;
  const afterEdit = await reader2.pagesAsync({ allScopes: true });
  assert.equal(afterEdit.length, 3);
  assert.equal(reads.length, 1, "only the 1 updated page head is read");
  assert.ok(reads[0].startsWith("00000005-"));
  assert.ok(afterEdit.some((p) => p.id === heads[0].id && p.body === "Body 1 v5"));

  // 4. Explicit historyAsync() still reads all historical revisions cleanly without blocking
  const history = await reader2.historyAsync({ allScopes: true });
  assert.equal(history.length, 13, "4+4+5 revisions visible in Timeline historyAsync");
});

test("Review P1/P2 hardening: EBUSY never cached or truncates index, headsForIds catches same-size/mtime edit, malformed cache rejected, markerless garbage/read-only, EIO surfaces error, busy cache fail-fast, legacy rev-1 cached", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const brainDir = makeTempDir();
  const localDir = makeTempDir();
  const garbageDir = makeTempDir();
  const validMarkerless = makeTempDir();
  const legacyDir = makeTempDir();
  const legacyLocal = makeTempDir();
  t.after(() => {
    for (const d of [brainDir, localDir, garbageDir, validMarkerless, legacyDir, legacyLocal]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // Setup two pages in brainDir
  const writer = new BrainWiki(brainDir, { writable: true });
  const p1 = writer.save({ title: "Alpha Page", body: "Content AAA", scope: "global" });
  const p2 = writer.save({ title: "Beta Page", body: "Content BBB", scope: "global" });
  const p1File = path.join(brainDir, "wiki", p1.id, `${p1.revision}.md`);

  // 1. P1 #1: Transient EBUSY on p1 head is NOT cached, next scan recovers, and saving p3 during EBUSY does not truncate index.md
  const origReadAsync = fs.promises.readFile;
  const origReadSync = fs.readFileSync;
  const origLstatAsync = fs.promises.lstat;
  t.after(() => {
    fs.promises.readFile = origReadAsync;
    fs.readFileSync = origReadSync;
    fs.promises.lstat = origLstatAsync;
  });

  let failP1Once = true;
  /** @type {any} */ (fs.promises).readFile = async function (p, ...rest) {
    if (failP1Once && path.resolve(String(p)) === path.resolve(p1File)) {
      failP1Once = false;
      const err = /** @type {any} */ (new Error("EBUSY mock"));
      err.code = "EBUSY";
      throw err;
    }
    return origReadAsync.call(fs.promises, p, ...rest);
  };
  const rBusy = new BrainWiki(brainDir, { writable: false, localStorage: localDir });
  const duringBusy = await rBusy.pagesAsync({ allScopes: true });
  assert.equal(duringBusy.length, 1, "EBUSY hides p1 only during the failed read");
  const afterBusy = await rBusy.pagesAsync({ allScopes: true });
  assert.equal(afterBusy.length, 2, "next scan retries and recovers p1 (EBUSY was not cached)");
  const afterRestart = await new BrainWiki(brainDir, { writable: false, localStorage: localDir }).pagesAsync({ allScopes: true });
  assert.equal(afterRestart.length, 2, "p1 remains visible after restart");

  // B1: save() reuses already-scanned active pages for incremental catalog update (0 re-reads of unrelated p1File),
  // while standalone incremental _updateCatalogs() and full rebuild() still guard against EBUSY and preserve index.md & log.md!
  const beforeIndex = fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8");
  assert.ok(beforeIndex.includes("Alpha Page"));
  let syncBusyActive = false;
  const wBusy = new BrainWiki(brainDir, { writable: true, localStorage: localDir });
  /** @type {any} */ (fs).readFileSync = function (p, ...rest) {
    if (syncBusyActive && path.resolve(String(p)) === path.resolve(p1File)) {
      const err = /** @type {any} */ (new Error("EBUSY sync mock"));
      err.code = "EBUSY";
      throw err;
    }
    return origReadSync.call(fs, p, ...rest);
  };
  const p3 = wBusy.save({
    title: "Gamma Page",
    body: "Content CCC",
    scope: "global",
    onAfterPublish: () => {
      wBusy._headCache.delete("wiki:" + p1.id);
      wBusy._cacheLoaded = true;
      syncBusyActive = true;
    },
  });
  syncBusyActive = false;
  assert.ok(p3.id);
  assert.equal(wBusy.catalogError, "", "incremental catalog update reused active list without re-reading p1File");
  assert.ok(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8").includes("Alpha Page"), "index.md was not truncated on 1st save");
  assert.ok(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8").includes("Gamma Page"), "index.md includes new page");

  // Standalone incremental catalog update (without knownActive) under EBUSY throws and preserves index.md
  wBusy._headCache.delete("wiki:" + p1.id);
  wBusy._cacheLoaded = true;
  syncBusyActive = true;
  assert.throws(() => wBusy._updateCatalogs([], false), /temporarily unreadable/i);
  assert.ok(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8").includes("Alpha Page"), "index.md preserved under standalone incremental EBUSY");

  // Force full-rebuild path via catalogError, then inject EBUSY after publishNew -> _scanAll() fails closed and preserves index.md & log.md
  wBusy.catalogError = "prior catalog issue";
  syncBusyActive = false;
  const beforeLog = fs.readFileSync(path.join(brainDir, "wiki", "log.md"), "utf8");
  const p4 = wBusy.save({
    title: "Delta Page",
    body: "Content DDD",
    scope: "global",
    onAfterPublish: () => { syncBusyActive = true; },
  });
  syncBusyActive = false;
  fs.readFileSync = origReadSync;
  assert.ok(p4.id);
  assert.ok(wBusy.catalogError, "catalogError stays set on full rebuild under ongoing EBUSY");
  assert.ok(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8").includes("Alpha Page"), "index.md preserved across full rebuild under EBUSY");
  assert.equal(fs.readFileSync(path.join(brainDir, "wiki", "log.md"), "utf8"), beforeLog, "log.md preserved across full rebuild under EBUSY");

  // One-shot readdirSync EIO on wiki/ during duplicate-title save must reject before publishNew, and subsequent healthy retry enforces title uniqueness normally.
  const origReaddirSync = fs.readdirSync;
  t.after(() => { fs.readdirSync = origReaddirSync; });
  let wikiReaddirEioOnce = true;
  /** @type {any} */ (fs).readdirSync = function (p, ...rest) {
    if (wikiReaddirEioOnce && path.resolve(String(p)) === path.resolve(path.join(brainDir, "wiki"))) {
      wikiReaddirEioOnce = false;
      const err = /** @type {any} */ (new Error("EIO wiki readdir"));
      err.code = "EIO";
      throw err;
    }
    return origReaddirSync.call(fs, p, ...rest);
  };
  assert.throws(() => wBusy.save({ title: "Alpha Page", body: "Duplicate under EIO", scope: "global" }), /could not be read completely/i);
  fs.readdirSync = origReaddirSync;
  assert.throws(() => wBusy.save({ title: "Alpha Page", body: "Duplicate on healthy retry", scope: "global" }), /already exists/i);
  assert.equal(wBusy.pages({ allScopes: true }).filter((p) => p.title === "Alpha Page").length, 1, "no duplicate global page created under wiki/ EIO");

  // Recover catalogs cleanly, then inject EIO on wikiDir lstatSync during incremental catalog update -> index.md must NOT be emptied!
  wBusy.rebuild();
  assert.equal(wBusy.catalogError, "");
  const indexBeforeEio = fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8");
  assert.ok(indexBeforeEio.includes("Alpha Page") && indexBeforeEio.includes("Delta Page"));
  const origLstatSync = fs.lstatSync;
  t.after(() => { fs.lstatSync = origLstatSync; });
  let wikiEio = false;
  /** @type {any} */ (fs).lstatSync = function (p, ...rest) {
    if (wikiEio && path.resolve(String(p)) === path.resolve(path.join(brainDir, "wiki"))) {
      const err = /** @type {any} */ (new Error("EIO wiki dir"));
      err.code = "EIO";
      throw err;
    }
    return origLstatSync.call(fs, p, ...rest);
  };
  wikiEio = true;
  assert.throws(() => wBusy._updateCatalogs([], false), /temporarily unreadable/i);
  wikiEio = false;
  fs.lstatSync = origLstatSync;
  assert.equal(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8"), indexBeforeEio, "wiki dir EIO never empties index.md");

  // P2 #3: headsForIds batches cache writes to 1 _persistHeadCache call and retains cached row on transient EBUSY
  let persistCalls = 0;
  const origPersist = rBusy._persistHeadCache.bind(rBusy);
  rBusy._persistHeadCache = (...args) => { persistCalls++; return origPersist(...args); };
  const p2File = path.join(brainDir, "wiki", p2.id, `${p2.revision}.md`);
  // Make two heads have stale cached bodies so both need persisting in one headsForIds call
  await rBusy.pagesAsync({ allScopes: true });
  rBusy._headCache.get("wiki:" + p2.id).page.body = "Stale B";
  rBusy._headCache.get("wiki:" + p3.id).page.body = "Stale C";
  persistCalls = 0;
  rBusy.headsForIds([p2.id, p3.id], { allScopes: true });
  assert.equal(persistCalls, 1, "headsForIds persists multiple refreshed IDs in one batched call");

  // Transient EBUSY on p2 during headsForIds must NOT delete p2's cached row!
  let busyHeadOnce = true;
  /** @type {any} */ (fs).readFileSync = function (p, ...rest) {
    if (busyHeadOnce && path.resolve(String(p)) === path.resolve(p2File)) {
      busyHeadOnce = false;
      const err = /** @type {any} */ (new Error("EBUSY head"));
      err.code = "EBUSY";
      throw err;
    }
    return origReadSync.call(fs, p, ...rest);
  };
  rBusy.headsForIds([p2.id], { allScopes: true });
  fs.readFileSync = origReadSync;
  assert.ok(rBusy._headCache.has("wiki:" + p2.id), "transient EBUSY in headsForIds retains existing cached row");
  rBusy._persistHeadCache = origPersist;

  // 2. P1 #2: Equal-size + restored-mtime edit AAA -> ZZZ caught by headsForIds and updates cache; malformed cache row rejected
  const origBytes = fs.readFileSync(p1File, "utf8");
  const origStat = fs.statSync(p1File);
  const editedBytes = origBytes.replaceAll("Content AAA", "Content ZZZ");
  assert.equal(Buffer.byteLength(editedBytes), Buffer.byteLength(origBytes));
  fs.writeFileSync(p1File, editedBytes, "utf8");
  fs.utimesSync(p1File, origStat.atime, origStat.mtime);
  const liveHeads = rBusy.headsForIds([p1.id], { allScopes: true });
  assert.equal(liveHeads.get(p1.id)?.body, "Content ZZZ", "headsForIds reads actual disk bytes even with equal size & mtime");
  const postEditPages = await new BrainWiki(brainDir, { writable: false, localStorage: localDir }).pagesAsync({ allScopes: true });
  assert.equal(postEditPages.find((p) => p.id === p1.id)?.body, "Content ZZZ", "stale cache row was updated on revalidation");

  // Inject malformed JSON row (`{"scope":"global"}`) into brain-cache.sqlite -> treated as cache miss & re-read from disk
  const cacheDb = new DatabaseSync(path.join(localDir, "brain-cache.sqlite"));
  cacheDb.prepare("UPDATE page_heads SET page_json = ? WHERE entry_key = ?").run(JSON.stringify({ scope: "global" }), "wiki:" + p2.id);
  cacheDb.close();
  const validatedPages = await new BrainWiki(brainDir, { writable: false, localStorage: localDir }).pagesAsync({ allScopes: true });
  assert.equal(validatedPages.find((p) => p.id === p2.id)?.title, "Beta Page", "malformed cache row ignored and re-read from disk");

  // 3. P1 #4: Markerless 32-hex dir with garbage revision file does NOT claim wiki; valid markerless read stays read-only
  const fakeId = "a".repeat(32);
  const fakeRev = revisionId(fakeId, 1);
  fs.mkdirSync(path.join(garbageDir, "wiki", fakeId), { recursive: true });
  fs.writeFileSync(path.join(garbageDir, "wiki", fakeId, `${fakeRev}.md`), "not valid alloy header\n", "utf8");
  const garbageWiki = new BrainWiki(garbageDir, { writable: true });
  assert.deepEqual(await garbageWiki.pagesAsync({ allScopes: true }), []);
  assert.equal(fs.existsSync(path.join(garbageDir, "wiki", MARKER_FILE)), false, "garbage file never triggers .alloy-wiki creation");

  // Valid markerless page dir -> readable by writable pagesAsync without creating .alloy-wiki
  const seedTmp = new BrainWiki(validMarkerless, { writable: true });
  seedTmp.save({ title: "Markerless Valid", body: "Valid body.", scope: "global" });
  fs.unlinkSync(path.join(validMarkerless, "wiki", MARKER_FILE));
  const readOnlyScan = await new BrainWiki(validMarkerless, { writable: true }).pagesAsync({ allScopes: true });
  assert.equal(readOnlyScan.length, 1);
  assert.equal(fs.existsSync(path.join(validMarkerless, "wiki", MARKER_FILE)), false, "pagesAsync never writes .alloy-wiki");

  // 4. P2 #1: Offline EIO on folder lstat surfaces an error instead of returning 0 pages
  /** @type {any} */ (fs.promises).lstat = async function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(brainDir)) {
      const err = /** @type {any} */ (new Error("EIO offline share"));
      err.code = "EIO";
      throw err;
    }
    return origLstatAsync.call(fs.promises, p, ...rest);
  };
  await assert.rejects(() => new BrainWiki(brainDir, { writable: false }).validateFolderAsync(), /unavailable.*EIO/i);
  await assert.rejects(() => new BrainWiki(brainDir, { writable: false }).pagesAsync({ allScopes: true }), /unavailable.*EIO/i);
  fs.promises.lstat = origLstatAsync;

  // 5. P2 #2: Busy local brain-cache.sqlite fails fast (< 500 ms) instead of blocking 5s
  const lockDb = new DatabaseSync(path.join(localDir, "brain-cache.sqlite"));
  lockDb.exec("BEGIN IMMEDIATE");
  try {
    const t0 = Date.now();
    const fastPages = await new BrainWiki(brainDir, { writable: false, localStorage: localDir }).pagesAsync({ allScopes: true });
    const elapsed = Date.now() - t0;
    assert.equal(fastPages.length, 4);
    assert.ok(elapsed < 500, `busy cache skipped fast (${elapsed} ms < 500 ms)`);
  } finally {
    lockDb.exec("ROLLBACK");
    lockDb.close();
  }

  // P2 #2: headsForIds refreshes equal-size/same-mtime unimported legacy note in brain-cache.sqlite
  fs.mkdirSync(path.join(brainDir, "facts"), { recursive: true });
  const unimpFile = path.join(brainDir, "facts", "unimported.md");
  fs.writeFileSync(unimpFile, "# Unimported\nLegacy AAA\n", "utf8");
  const unimpReader = new BrainWiki(brainDir, { writable: false, localStorage: localDir });
  const seededUnimp = (await unimpReader.pagesAsync({ allScopes: true })).find((p) => p.title === "Unimported");
  assert.equal(seededUnimp?.body, "# Unimported\nLegacy AAA");
  const uStat = fs.statSync(unimpFile);
  fs.writeFileSync(unimpFile, "# Unimported\nLegacy ZZZ\n", "utf8");
  fs.utimesSync(unimpFile, uStat.atime, uStat.mtime);
  const refreshedUnimp = unimpReader.headsForIds([seededUnimp.id], { allScopes: true });
  assert.equal(refreshedUnimp.get(seededUnimp.id)?.body, "# Unimported\nLegacy ZZZ");
  const afterRestartUnimp = (await new BrainWiki(brainDir, { writable: false, localStorage: localDir }).pagesAsync({ allScopes: true }))
    .find((p) => p.id === seededUnimp.id);
  assert.equal(afterRestartUnimp?.body, "# Unimported\nLegacy ZZZ", "unimported legacy cache row refreshed across restart");

  // 6. P2 #3: Warm legacy import caches rev-1 digest (0 rev-1 re-reads) while still detecting legacy drift
  fs.mkdirSync(path.join(legacyDir, "facts"), { recursive: true });
  const factFile = path.join(legacyDir, "facts", "prefs.md");
  fs.writeFileSync(factFile, "# Prefs\nOriginal legacy text.\n", "utf8");
  const legWriter = new BrainWiki(legacyDir, { writable: true });
  const [legPage] = legWriter.pages({ allScopes: true });
  legWriter.save({ id: legPage.id, expected: "legacy", title: "Prefs", body: "Updated managed body.", scope: "global" });

  const legReader = new BrainWiki(legacyDir, { writable: false, localStorage: legacyLocal });
  await legReader.pagesAsync({ allScopes: true }); // warms cache (head + legacy + rev-1 import)

  /** @type {string[]} */
  const warmReads = [];
  /** @type {any} */ (fs.promises).readFile = async function (p, ...rest) {
    if (String(p).startsWith(legacyDir)) warmReads.push(path.basename(String(p)));
    return origReadAsync.call(fs.promises, p, ...rest);
  };
  await new BrainWiki(legacyDir, { writable: false, localStorage: legacyLocal }).pagesAsync({ allScopes: true });
  assert.deepEqual(warmReads, [], "warm scan with legacy import does 0 reads of rev-1 or facts/*.md");

  // Mutate legacy fact file -> drift still detected without re-reading rev 1!
  fs.writeFileSync(factFile, "# Prefs\nDrifted legacy text after import!\n", "utf8");
  const driftedReader = new BrainWiki(legacyDir, { writable: false, localStorage: legacyLocal });
  await driftedReader.pagesAsync({ allScopes: true });
  assert.equal(driftedReader.issues.get(path.join(legacyDir, "wiki", legPage.id)), "The legacy Markdown changed after import. Review both copies.");
  assert.equal(warmReads.filter((n) => n.startsWith("00000001-")).length, 0, "drift check used cached rev-1 digest without re-reading rev 1");
});

test("0.13.2 B1/B3/QW4: save/restore skip unrelated histories & duplicate catalog scan, offline non-default root preserves cache, publishNew handles UNKNOWN", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { importLegacyPersonalToWiki } = require("../src/brain.js");
  const dir = makeTempDir();
  const brainDir = path.join(dir, "custom-brain");
  const localDir = path.join(dir, "local");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const w = new BrainWiki(brainDir, { writable: true, localStorage: localDir });
  // Create unrelated page with 3 revisions (revs 1..2 must never be read on save/restore of another page)
  let other = w.save({ title: "Unrelated History", body: "v1 body", scope: "global" });
  const otherRev1 = other.revision;
  other = w.save({ id: other.id, expected: other.revision, title: other.title, body: "v2 body" });
  const otherRev2 = other.revision;
  other = w.save({ id: other.id, expected: other.revision, title: other.title, body: "v3 head body" });
  // Create target page with 2 revisions
  const target1 = w.save({ title: "Target Page", body: "target v1", scope: "global" });
  const target2 = w.save({ id: target1.id, expected: target1.revision, title: target1.title, body: "target v2" });

  // Warm brain-cache.sqlite cleanly
  const cachedWiki = new BrainWiki(brainDir, { writable: true, localStorage: localDir, requireExistingRoot: true });
  await cachedWiki.pagesAsync({ allScopes: true });

  // Track sync file reads & _scanHeads calls during save() and restore()
  const origReadSync = fs.readFileSync;
  const origScanHeads = cachedWiki._scanHeads.bind(cachedWiki);
  /** @type {string[]} */
  const readPaths = [];
  let scanHeadsCalls = 0;
  /** @type {any} */ (fs).readFileSync = function (p, ...rest) {
    readPaths.push(String(p));
    return origReadSync.call(fs, p, ...rest);
  };
  cachedWiki._scanHeads = function () {
    scanHeadsCalls++;
    return origScanHeads();
  };
  try {
    const target3 = cachedWiki.save({ id: target2.id, expected: target2.revision, title: target2.title, body: "target v3" });
    assert.equal(scanHeadsCalls, 1, "save() performs exactly 1 _scanHeads() (0 extra catalog scan)");
    assert.equal(readPaths.some((p) => p.includes(otherRev1) || p.includes(otherRev2)), false, "save() never reads revisions 1..N-1 of unrelated pages");
    assert.ok(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8").includes(target3.revision));

    readPaths.length = 0;
    scanHeadsCalls = 0;
    const restored = cachedWiki.restore(target1.id, target1.revision);
    assert.equal(scanHeadsCalls, 1, "restore() performs exactly 1 _scanHeads() (0 extra catalog scan)");
    assert.equal(readPaths.some((p) => p.includes(otherRev1) || p.includes(otherRev2)), false, "restore() never reads revisions 1..N-1 of unrelated pages");
    assert.equal(restored.body, "target v1");
    assert.ok(fs.readFileSync(path.join(brainDir, "wiki", "index.md"), "utf8").includes(restored.revision));

    // importLegacyPersonalToWiki performs only 1 _scanHeads() (never double-scans)
    const legacyDbPath = path.join(dir, "knowledge.sqlite");
    const ldb = new DatabaseSync(legacyDbPath);
    ldb.exec("CREATE TABLE memory_items (scope TEXT, id TEXT, rev TEXT, created INTEGER, updated INTEGER, data BLOB)");
    ldb.prepare("INSERT INTO memory_items VALUES ('personal', 'm1', 'r1', 1, 2, ?)").run(
      Buffer.from(JSON.stringify({ topic: "Shell", kind: "Preference", text: "Prefer PowerShell 7." }), "utf8")
    );
    ldb.close();
    scanHeadsCalls = 0;
    const imp = importLegacyPersonalToWiki(legacyDbPath, cachedWiki);
    assert.equal(imp.imported, 1);
    assert.equal(scanHeadsCalls, 1, "importLegacyPersonalToWiki performs only 1 _scanHeads()");
  } finally {
    fs.readFileSync = origReadSync;
    cachedWiki._scanHeads = origScanHeads;
  }

  // B3: Offline configured non-default brainFolder (ENOENT / EIO / ENETUNREACH) throws BEFORE pruning brain-cache.sqlite
  const cacheDbPath = path.join(localDir, "brain-cache.sqlite");
  const countCacheRows = () => {
    const db = new DatabaseSync(cacheDbPath);
    try { return Number(db.prepare("SELECT COUNT(*) AS n FROM page_heads").get()?.n || 0); }
    finally { db.close(); }
  };
  const beforeRows = countCacheRows();
  assert.ok(beforeRows >= 2, "warm cache has entries before offline event");

  const offlinePath = path.join(dir, "disconnected-u-drive");
  const offlineWiki = new BrainWiki(offlinePath, { writable: false, localStorage: localDir, requireExistingRoot: true });
  // Point cache root key to brainDir to confirm an offline ENOENT never prunes warm rows either
  const origLstatAsync = fs.promises.lstat;
  const origLstatSync = fs.lstatSync;
  t.after(() => { fs.promises.lstat = origLstatAsync; fs.lstatSync = origLstatSync; });
  for (const code of ["ENOENT", "EIO", "ENETUNREACH"]) {
    /** @type {any} */ (fs.promises).lstat = async function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(brainDir)) throw Object.assign(new Error(code), { code });
      return origLstatAsync.call(fs.promises, p, ...rest);
    };
    /** @type {any} */ (fs).lstatSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(brainDir)) throw Object.assign(new Error(code), { code });
      return origLstatSync.call(fs, p, ...rest);
    };
    const reader = new BrainWiki(brainDir, { writable: false, localStorage: localDir, requireExistingRoot: true });
    await assert.rejects(() => reader.pagesAsync({ allScopes: true }), new RegExp(`unavailable.*${code}`, "i"));
    await assert.rejects(() => reader.historyAsync({ allScopes: true }), new RegExp(`unavailable.*${code}`, "i"));
    assert.throws(() => reader.pages({ allScopes: true }), new RegExp(`unavailable.*${code}`, "i"));
    assert.equal(countCacheRows(), beforeRows, `${code}: warm brain-cache.sqlite rows must NOT be pruned when offline`);
  }
  fs.promises.lstat = origLstatAsync;
  fs.lstatSync = origLstatSync;
  await assert.rejects(() => offlineWiki.pagesAsync({ allScopes: true }), /unavailable.*ENOENT/i);

  // B3 (P1): Disconnected custom root on save/archive/restore throws BEFORE creating wiki/ or pruning brain-cache.sqlite
  const renamedDir = brainDir + "-disconnected";
  fs.renameSync(brainDir, renamedDir);
  try {
    const disconnWriter = new BrainWiki(brainDir, { writable: true, localStorage: localDir, requireExistingRoot: true });
    assert.throws(() => disconnWriter.save({ id: target1.id, expected: target1.revision, title: target1.title, body: "offline edit" }), /unavailable.*ENOENT/i);
    assert.throws(() => disconnWriter.save({ title: "Brand New Offline", body: "must not recreate", scope: "global" }), /unavailable.*ENOENT/i);
    assert.throws(() => disconnWriter.archive(target1.id, target1.revision), /unavailable.*ENOENT/i);
    assert.throws(() => disconnWriter.restore(target1.id, target1.revision), /unavailable.*ENOENT/i);
    assert.equal(fs.existsSync(brainDir), false, "save/archive/restore must NEVER create replacement root/wiki on disconnected custom folder");
    assert.equal(countCacheRows(), beforeRows, "save/archive/restore on disconnected custom folder must NEVER prune brain-cache.sqlite");
  } finally {
    fs.renameSync(renamedDir, brainDir);
  }

  // QW4: publishNew falls back on UNKNOWN (Windows SMB libuv error) while keeping EEXIST strictly fatal
  const origLink = fs.linkSync;
  t.after(() => { fs.linkSync = origLink; });
  const dst = path.join(dir, "unknown-fallback.md");
  /** @type {any} */ (fs).linkSync = () => { throw Object.assign(new Error("UNKNOWN"), { code: "UNKNOWN" }); };
  publishNew(dst, "hello unknown\n");
  assert.equal(fs.readFileSync(dst, "utf8"), "hello unknown\n");
  /** @type {any} */ (fs).linkSync = () => { throw Object.assign(new Error("EEXIST"), { code: "EEXIST" }); };
  assert.throws(() => publishNew(dst, "overwrite\n"), (err) => /** @type {any} */ (err)?.code === "EEXIST");
});
