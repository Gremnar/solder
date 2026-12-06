// @ts-check
"use strict";
// node --test   (or, with no Node installed: $env:ELECTRON_RUN_AS_NODE=1; & code.exe --test test)
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const docs = require("../src/docs.js");

/** A stand-in embeddings model: one dimension per concept (as in docs.test.js). */
const CONCEPTS = [["password", "credential", "passphrase"], ["reset", "recovery", "restore"], ["printer", "print", "spooler"],
  ["backup", "copy", "robocopy"]];
/** @param {string[]} texts @param {number | null} [tokens] the gateway's count (null: its own) */
function fakeEmbed(texts, tokens = null) {
  const vectors = texts.map((text) => {
    const words = text.toLowerCase().match(/[a-z]+/g) || [];
    return CONCEPTS.map((group) => words.filter((word) => group.includes(word)).length + 0.01);
  });
  return Promise.resolve({ vectors, tokens: tokens ?? texts.join(" ").split(/\s+/).length });
}

// ---------------------------------------------------------------- 5: two windows, one index file --

test("search by meaning sees another window's reindex: the vectors in memory follow the shared file", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-two-windows-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "accounts.md"), "# Credential recovery\nHow a user account gets its passphrase restored.");
  fs.writeFileSync(path.join(folder, "printers.md"), "# Printers\nRestart the spooler when a print job hangs.");
  fs.writeFileSync(path.join(folder, "backups.md"), "# Backups\nThe nightly robocopy job copies the share.");
  const file = path.join(base, "index", "docs.sqlite");
  const one = new docs.DocsIndex(file);
  const two = new docs.DocsIndex(file);
  const embed = { model: "embed-a", fn: (/** @type {string[]} */ texts) => fakeEmbed(texts) };
  try {
    await one.refresh([folder], { ms: 20_000, embed });
    const [query] = (await fakeEmbed(["print spooler"])).vectors;
    assert.equal(two.nearest(query, "embed-a", 10).length, 3, "window two loads the vectors");
    // Window one drops a file (and its vector): window two's next search mustn't use the old snapshot.
    fs.rmSync(path.join(folder, "printers.md"));
    await one.refresh([folder], { ms: 20_000, embed });
    assert.equal(one.nearest(query, "embed-a", 10).length, 2);
    assert.equal(two.nearest(query, "embed-a", 10).length, 2, "window two sees the change");
    // Nothing changed: the snapshot is kept (the same object).
    const kept = two.loaded;
    two.nearest(query, "embed-a", 10);
    assert.equal(two.loaded, kept);
    // Closed: the snapshot goes with the connection.
    two.close();
    assert.equal(two.loaded, null);
    assert.equal(two.nearest(query, "embed-a", 10).length, 2);
  } finally {
    one.close();
    two.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 6: a gateway that gives no token count --

test("a gateway that sends vectors without a token count still spends from today's budget (four characters a token)", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-no-usage-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  for (let n = 0; n < 40; n++) fs.writeFileSync(path.join(folder, `n${n}.md`), `# Note ${n}\n\nSome text about topic ${n}, long enough to be a passage of its own.\n`);
  const index = new docs.DocsIndex(path.join(base, "index", "docs.sqlite"));
  let spent = 0;
  /** @type {number[]} */
  const batches = [];
  const embed = { model: "embed-a", fn: (/** @type {string[]} */ texts) => fakeEmbed(texts, 0), left: () => 10 - spent,
    spend: (/** @type {number} */ tokens) => { spent += tokens; batches.push(tokens); } };
  try {
    await index.refresh([folder], { ms: 20_000, embed });
    const partway = index.vectorCount("embed-a");
    assert.ok(partway.embedded > 0 && partway.embedded < partway.passages, `one batch, then paused: ${partway.embedded} of ${partway.passages}`);
    assert.equal(index.embedding.paused, true);
    assert.equal(batches.length, 1);
    assert.ok(batches[0] > 32 * 10, `the batch's characters / 4: ${batches[0]}`);
    assert.equal(index.embedding.tokens, 0, "what's shown as the gateway's count stays the gateway's count");
  } finally {
    index.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the gateway's own token count is what's spent when it gives one", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-usage-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "a.md"), "# A\nSome text.");
  const index = new docs.DocsIndex(path.join(base, "index", "docs.sqlite"));
  /** @type {number[]} */
  const batches = [];
  const embed = { model: "embed-a", fn: (/** @type {string[]} */ texts) => fakeEmbed(texts, 7), spend: (/** @type {number} */ tokens) => { batches.push(tokens); } };
  try {
    await index.refresh([folder], { ms: 20_000, embed });
    assert.deepEqual(batches, [7]);
  } finally {
    index.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Phase 5: multi-window safety, poison pills, Office & noise --

test("EmbedBudget syncs spend and raises across windows without clobbering", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-budget-"));
  const file = path.join(base, "embed-budget.json");
  const now = () => new Date("2026-11-29T12:00:00Z");
  try {
    const winA = new docs.EmbedBudget(file, now);
    const winB = new docs.EmbedBudget(file, now);
    winA.spend(1_000);
    assert.equal(winB.used(), 1_000, "window B sees window A's spend");
    winB.spend(500);
    assert.equal(winA.used(), 1_500, "window A sees combined spend");
    assert.equal(winB.used(), 1_500);
    winA.raiseToday(500_000);
    assert.equal(winB.allowed(250_000), 500_000, "window B sees window A's raise");
    winB.raiseToday(null);
    assert.equal(winA.allowed(250_000), 250_000, "clearing raise syncs across windows");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("cross-window embed lease blocks concurrent double-embedding and recovers stale locks", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-lease-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "a.md"), "# Doc\nSome searchable content.");
  const dbFile = path.join(base, "index", "docs.sqlite");
  const lockFile = path.join(base, "index", "embed.lock");
  const index = new docs.DocsIndex(dbFile);
  let calls = 0;
  const embed = { model: "embed-a", fn: (/** @type {string[]} */ texts) => { calls++; return fakeEmbed(texts); } };
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    // Live lease held by current PID: skips embedding without calling gateway.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await index.refresh([folder], { ms: 20_000, embed });
    assert.equal(calls, 0, "did not double-embed while active lock exists");
    assert.equal(index.vectorCount("embed-a").embedded, 0);
    // Stale lease (>90s old): cleared and embedding proceeds.
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lockFile, old, old);
    await index.refresh([folder], { ms: 20_000, embed });
    assert.equal(calls, 1, "recovered stale lock and embedded once");
    assert.equal(index.vectorCount("embed-a").embedded, 1);
    assert.equal(fs.existsSync(lockFile), false, "lock removed on completion");
  } finally {
    index.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("HTTP 400 poison-pill passage is bisected and skipped while remaining passages embed cleanly", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-poison-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(folder, `doc${i}.md`), i === 2 ? "# Bad\nPOISON_PASSAGE triggers 400" : `# Good ${i}\nNormal text ${i}`);
  }
  const index = new docs.DocsIndex(path.join(base, "index", "docs.sqlite"));
  const embed = {
    model: "embed-a",
    fn: async (/** @type {string[]} */ texts) => {
      if (texts.some((t) => t.includes("POISON_PASSAGE"))) throw Object.assign(new Error("Bad Request"), { status: 400 });
      return fakeEmbed(texts);
    },
  };
  try {
    await index.refresh([folder], { ms: 20_000, embed });
    const counts = index.vectorCount("embed-a");
    assert.equal(counts.passages, 6);
    assert.equal(counts.embedded, 5, "all 5 good passages embedded despite 1 poison pill");
    assert.equal(index.embedding.error, "", "single 400 poison pill did not stall the run");
  } finally {
    index.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Office extraction fixes: Word nested textbox <w:p>, Excel sparse columns + <rPh>, PowerPoint notes, surrogate safety, and noise skip", async () => {
  const zlib = require("node:zlib");
  const zip = (/** @type {Record<string, string>} */ entries) => {
    const locals = [], centrals = [];
    let offset = 0;
    for (const [name, text] of Object.entries(entries)) {
      const raw = Buffer.from(text, "utf8");
      const packed = zlib.deflateRawSync(raw);
      const nameBytes = Buffer.from(name, "utf8");
      const crc = zlib.crc32(raw);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
      local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
      central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(raw.length, 24);
      central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
      locals.push(local, nameBytes, packed);
      centrals.push(central, nameBytes);
      offset += 30 + nameBytes.length + packed.length;
    }
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
  };
  // Word: nested <w:p> inside a textbox doesn't truncate the outer paragraph's trailing text.
  const nestedDocx = zip({
    "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>Before </w:t></w:r><w:r><w:txbxContent><w:p><w:r><w:t>[Box] </w:t></w:r></w:p></w:txbxContent></w:r><w:r><w:t>After</w:t></w:r></w:p></w:body></w:document>`,
  });
  assert.equal(docs.officeText(nestedDocx, ".docx"), "Before [Box] After");
  // Excel: sparse cell ref D2 stays in column 4, and <rPh> phonetic runs are stripped from shared strings.
  const sparseXlsx = zip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1" r:id="r1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst><si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="D1"><v>42</v></c></row></sheetData></worksheet>`,
  });
  assert.equal(docs.officeText(sparseXlsx, ".xlsx"), "## Sheet: S\n東京 |  |  | 42");
  // PowerPoint: speaker notes included under their slide.
  const notedPptx = zip({
    "ppt/slides/slide1.xml": `<p:sld><a:p><a:r><a:t>Title</a:t></a:r></a:p></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": `<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    "ppt/notesSlides/notesSlide1.xml": `<p:notes><a:p><a:r><a:t>Talk about latency here.</a:t></a:r></a:p><a:p><a:r><a:t>1</a:t></a:r></a:p></p:notes>`,
  });
  assert.equal(docs.officeText(notedPptx, ".pptx"), "## Slide 1\nTitle\nNotes: Talk about latency here.");
  // Surrogate pair at MAX_LINE_CHARS boundary: no lone trailing high surrogate.
  const emojiBoundary = "a".repeat(3999) + "😀rest";
  const cutLine = docs.sections(emojiBoundary, false)[0].body;
  const lastCode = cutLine.charCodeAt(cutLine.length - 1);
  assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff), "no split UTF-16 surrogate pair");
  // Lockfiles, sourcemaps, and minified bundles skipped when indexing a docs folder.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-skip-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "guide.md"), "# Guide\nReal doc");
  fs.writeFileSync(path.join(folder, "package-lock.json"), '{"name":"x"}');
  fs.writeFileSync(path.join(folder, "bundle.min.js"), "var a=1;");
  fs.writeFileSync(path.join(folder, "app.js.map"), "{}");
  const index = new docs.DocsIndex(path.join(base, "index", "docs.sqlite"));
  try {
    const res = await index.refresh([folder]);
    assert.equal(res.files, 1, "only guide.md indexed; lockfile, .min.js, and .map skipped");
  } finally {
    index.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test(".ps1xml Authenticode signature folding, Windows-1252 decoding/round-trip, and read-only SQLite overview", () => {
  // 1. .ps1xml XML-comment Authenticode signature folding.
  const xml = [
    "<Configuration><ViewDefinitions /></Configuration>",
    "<!-- SIG # Begin signature block -->",
    "<!-- MIIEowYJKoZIhvcNAQcCoIIElDCCBJACAQExCzAJBgUrDgMCGgUAMGkGCisGAQQB -->",
    "<!-- gjcCAQSgWzBZMDQGCisGAQQBgjcCAR4wJgIDAQAABBAfzDtgWUsITrck0sYpfvNR -->",
    "<!-- SIG # End signature block -->",
  ].join("\n");
  assert.equal(docs.SIGNED.test(xml), true);
  assert.deepEqual(docs.signatureBlocks(xml.split("\n")), [[2, 3]]);
  const stripped = docs.withoutSignatures(xml);
  assert.ok(stripped.includes("<Configuration>") && stripped.includes("Begin signature block") && !stripped.includes("MIIEow"));

  // 2. Legacy Windows-1252 / ANSI bytes decode losslessly (no U+FFFD) and round-trip cleanly.
  // Bytes: "Cost: " + 0xA3 (£) + "10 " + 0x97 (—) + " 20" + 0xB0 (°) + "C " + 0x93 (“) + "ok" + 0x94 (”)
  const ansiBytes = Buffer.from([0x43, 0x6f, 0x73, 0x74, 0x3a, 0x20, 0xa3, 0x31, 0x30, 0x20, 0x97, 0x20, 0x32, 0x30, 0xb0, 0x43, 0x20, 0x93, 0x6f, 0x6b, 0x94]);
  assert.equal(docs.isWindows1252(ansiBytes), true);
  assert.equal(docs.isWindows1252(Buffer.from("plain utf8 — ✓", "utf8")), false);
  const decoded = docs.decodeText(ansiBytes);
  assert.equal(decoded, "Cost: £10 — 20°C “ok”");
  assert.ok(!decoded.includes("\uFFFD"));
  const reencoded = docs.encodeWindows1252(decoded);
  assert.ok(reencoded && reencoded.equals(ansiBytes), "exact Windows-1252 round-trip");
  assert.equal(docs.encodeWindows1252("has checkmark ✓"), null, "non-CP1252 char signals UTF-8 upgrade");

  // 3. Read-only SQLite auto-inspection: magic header check, schema + row count + sample rows + blobs/NULL.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-db-"));
  try {
    const fakeDb = path.join(base, "fake.db");
    fs.writeFileSync(fakeDb, "not a sqlite database");
    assert.equal(docs.isSqlite(fakeDb), false);
    if (docs.available()) {
      const { DatabaseSync } = require("node:sqlite");
      const dbPath = path.join(base, "app.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, note TEXT, raw BLOB);");
      db.exec("CREATE VIEW active_users AS SELECT id, name FROM users WHERE note IS NOT NULL;");
      db.exec("INSERT INTO users VALUES (1, 'Alice', 'hi', X'deadbeef'), (2, 'Bob', NULL, NULL);");
      db.close();
      assert.equal(docs.isSqlite(dbPath), true);
      const beforeStat = fs.statSync(dbPath);
      const text = docs.sqliteOverview(dbPath);
      assert.ok(text);
      assert.match(text, /## table users · 2 rows/);
      assert.match(text, /CREATE TABLE users/);
      assert.match(text, /id \| name \| note \| raw/);
      assert.match(text, /1 \| Alice \| hi \| <4 bytes>/);
      assert.match(text, /2 \| Bob \| NULL \| NULL/);
      assert.match(text, /## view active_users · view/);
      assert.match(text, /CREATE VIEW active_users/);
      assert.equal(fs.statSync(dbPath).mtimeMs, beforeStat.mtimeMs, "read-only inspection did not modify DB");
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Phase 4 & 5 docs/worker hardening: view-safe SQLite, half-saved Office zip preserves vectors, off-host vector worker & ReDoS kill", async (t) => {
  if (!docs.available()) { t.skip("no node:sqlite with FTS5 here"); return; }
  const { DatabaseSync } = require("node:sqlite");
  const { runWorkerTask, WorkerTimeoutError, disposeWorkers } = require("../src/worker.js");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-p5-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  const dbPath = path.join(base, "index", "docs.sqlite");
  const index = new docs.DocsIndex(dbPath);
  try {
    // 1. Recursive CTE view does NOT stall sqliteOverview (definition shown without evaluating).
    const viewDb = path.join(base, "views.sqlite");
    const vdb = new DatabaseSync(viewDb);
    vdb.exec("CREATE VIEW infinite_view AS WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 100000000) SELECT x FROM cnt;");
    vdb.close();
    const t0 = Date.now();
    const overview = await runWorkerTask("sqliteOverview", { full: viewDb }, { timeoutMs: 2_000 });
    assert.ok(Date.now() - t0 < 1500, "recursive view overview did not evaluate view");
    assert.match(String(overview), /## view infinite_view · view/);
    assert.match(String(overview), /CREATE VIEW infinite_view/);

    // 2. Half-saved/corrupt .docx preserves previously indexed passages AND paid vectors (does not wipe them).
    const { writeZip } = require("../src/zip.js");
    const docxFile = path.join(folder, "spec.docx");
    await writeZip(docxFile, [{ name: "word/document.xml", data: Buffer.from("<w:document><w:body><w:p><w:r><w:t>Valuable hydraulics spec.</w:t></w:r></w:p></w:body></w:document>", "utf8") }]);
    const goodDocx = fs.readFileSync(docxFile);
    const embed = { model: "embed-a", fn: (/** @type {string[]} */ texts) => fakeEmbed(texts) };
    await index.refresh([folder], { ms: 20_000, embed });
    assert.equal(index.vectorCount("embed-a").embedded, 1);
    // Simulate Word half-writing a truncated zip with a newer mtime.
    fs.writeFileSync(docxFile, goodDocx.subarray(0, Math.floor(goodDocx.length / 2)));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(docxFile, future, future);
    const partial = await index.refresh([folder], { ms: 20_000, embed });
    assert.equal(partial.unread, 1, "truncated .docx counted as unread");
    assert.equal(index.vectorCount("embed-a").embedded, 1, "existing paid vector preserved across half-saved Office zip");

    // 3. Off-host vector worker returns exact similarity hits and root-only commits do NOT bump vec_gen.
    const [qVec] = (await fakeEmbed(["hydraulics spec"])).vectors;
    const genBefore = index._vectorGen(index._open());
    const workerHits = await index.nearestAsync(qVec, "embed-a", 5, 0);
    assert.equal(workerHits.length, 1);
    assert.ok(workerHits[0][1] > 0.9, "off-host worker ranked hydraulics spec");
    // Unrelated roots bookkeeping write must not invalidate vector generation.
    index._open().prepare("INSERT OR REPLACE INTO roots (root, seen) VALUES (?, ?)").run("other-root", Date.now());
    assert.equal(index._vectorGen(index._open()), genBefore, "root bookkeeping leaves vec_gen untouched");

    // 4. Terminable worker kills catastrophic ReDoS promptly and recovers cleanly.
    const t1 = Date.now();
    await assert.rejects(
      runWorkerTask("regexSearch", {
        pattern: "(a+)+$",
        flags: "",
        items: [{ shown: "bad.txt", text: "a".repeat(35) + "!" }],
        one: true,
        countOnly: false,
        maxPerFile: 20,
        maxLines: 50,
        maxFound: 50,
        maxFileBytes: 1e6,
        deadlineMs: 5_000,
      }, { timeoutMs: 250 }),
      (err) => err instanceof WorkerTimeoutError,
    );
    assert.ok(Date.now() - t1 < 1500, "catastrophic regex killed promptly by worker timeout");
    const ping = await runWorkerTask("ping", {});
    assert.deepEqual(ping, { ok: true, worker: true });
  } finally {
    index.close();
    disposeWorkers();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
