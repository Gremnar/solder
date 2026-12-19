// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { inflateRawSync } = require("node:zlib");

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsix-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["docs", "src", "media"]) fs.mkdirSync(path.join(root, dir));
  fs.mkdirSync(path.join(root, "build"));
  fs.copyFileSync(path.join(__dirname, "vsix.js"), path.join(root, "build", "vsix.js"));
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8"));
  const name = `${pkg.publisher}.${pkg.name}-${pkg.version}.vsix`;
  const png = Buffer.from([137,80,78,71,13,10,26,10]);
  fs.writeFileSync(path.join(root, "media/icon.png"), png);
  /** @param {string} eol */
  function write(eol) {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg) + eol);
    // B.js sorts before a.js by code unit, but NTFS lists it after: the order must come from the sort, not the disk.
    for (const file of ["README.md", "LICENSE", "SECURITY.md", "CHANGELOG.md", "docs/REFERENCE.md", "src/z.js", "src/a.js", "src/B.js", "media/a.svg"]) {
      fs.writeFileSync(path.join(root, file), "line" + eol);
    }
  }
  write("\r\n");
  function build(TZ = "UTC", epoch = "") {
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, TZ };
    delete env.SOURCE_DATE_EPOCH;
    if (epoch) env.SOURCE_DATE_EPOCH = epoch;
    return spawnSync(process.execPath, ["build/vsix.js"], { cwd: root, encoding: "utf8", env });
  }
  return { root, write, build, png, name, read: () => fs.readFileSync(path.join(root, name)) };
}

test("VSIX bytes, member order, digests and DOS dates are independent of checkout and time zone", (t) => {
  const f = fixture(t);
  const first = f.build();
  assert.equal(first.status, 0, first.stderr);
  const data = f.read();
  f.write("\n");
  const second = f.build("America/Los_Angeles");
  assert.equal(second.status, 0, second.stderr);
  assert.ok(data.equals(f.read()));
  const log = first.stdout.trim().split(/\r?\n/);
  const names = [];
  let pos = 0;
  while (data.readUInt32LE(pos) === 0x04034b50) {
    assert.equal(data.readUInt32LE(pos + 10), 0x00210000); // 1980-01-01 UTC
    const start = pos + 30 + data.readUInt16LE(pos + 26);
    const name = data.toString("utf8", pos + 30, start);
    names.push(name);
    pos = start + data.readUInt32LE(pos + 18);
    const bytes = inflateRawSync(data.subarray(start, pos));
    if (name.endsWith(".png")) assert.deepEqual(bytes, f.png);
    else assert.ok(!bytes.includes(13), name);
    assert.equal(log.shift(), createHash("sha256").update(bytes).digest("hex") + "  " + name);
  }
  assert.deepEqual(names.filter(n => n.endsWith(".js")), ["extension/src/B.js", "extension/src/a.js", "extension/src/z.js"]);
  assert.ok(names.includes("extension/media/icon.png"));
  assert.equal(log.shift(), createHash("sha256").update(data).digest("hex") + "  " + f.name);
  assert.equal(f.build("Asia/Tokyo", "946684800").status, 0);
  assert.equal(f.read().readUInt32LE(10), 0x28210000); // 2000-01-01 UTC
  assert.notEqual(f.build("UTC", "invalid").status, 0);
});

test("VSIX refuses linked directories within and above included files", (t) => {
  const f = fixture(t);
  for (const dir of ["media", "docs"]) {
    const source = path.join(f.root, dir);
    fs.renameSync(source, source + "-target");
    fs.symlinkSync(source + "-target", source, "junction");
    const result = f.build();
    assert.notEqual(result.status, 0, dir);
    assert.match(result.stderr, /symlink/);
    fs.unlinkSync(source);
    fs.renameSync(source + "-target", source);
  }
});
