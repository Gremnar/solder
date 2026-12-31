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
