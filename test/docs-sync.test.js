// @ts-check
"use strict";
// The docs index commits each file without waiting for the disk (synchronous = NORMAL), and only while it's in WAL,
// where a power cut can lose the last few commits but never spoil the file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const docs = require("../src/docs.js");

test("the docs index is in WAL and doesn't wait for the disk on each file's commit, every time it's opened", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "solder-sync-"));
  const folder = path.join(base, "docs");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "pump.md"), "# Pump\nThe pump runs at 1450 rpm.");
  const file = path.join(base, "index", "docs.sqlite");
  try {
    for (let open = 0; open < 2; open++) {
      const index = new docs.DocsIndex(file);
      try {
        await index.refresh([folder], { ms: 20_000 });
        const db = index._open();
        assert.equal(String(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase(), "wal", `open ${open}`);
        assert.equal(Number(db.prepare("PRAGMA synchronous").get()?.synchronous), 1, `open ${open}: NORMAL`);
        assert.equal((await index.search("pump rpm")).length > 0, true, "what was indexed is found");
      } finally { index.close(); }
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
