// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readZip, checkRelease } = require("./release-check.js");

const ADMX = '<?xml version="1.0"?>\n<policyDefinitions revision="1.0">\n  <policies />\n</policyDefinitions>\n';
const ADML = '<?xml version="1.0"?>\n<policyDefinitionResources revision="1.0">\n  <displayName>Solder — policy</displayName>\n</policyDefinitionResources>\n';
// A PNG's bytes hold CR LF: they must never be normalised.
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 13, 10]);

/**
 * An extension tree like the repository's, with build/vsix.js and (for a checked tag) build/release-check.js.
 * @param {string} root
 * @param {{version?: string, publisher?: string, eol?: string, marker?: boolean, policy?: boolean,
 *   files?: Record<string, string | null>}} [options]
 */
function tree(root, { version = "1.2.3", publisher = "gremnar", eol = "\n", marker = true, policy = true, files = {} } = {}) {
  const text = /** @type {Record<string, string | null>} */ ({
    "package.json": JSON.stringify({ name: "solder", publisher, version, displayName: "Solder", description: "Test",
      engines: { vscode: "^1.90.0" }, repository: { url: "https://github.com/example/solder.git" } }, null, 2) + "\n",
    "README.md": "# Solder\n\n![icon](media/icon.png)\n", "CHANGELOG.md": "# Changes\n", "SECURITY.md": "Report it.\n",
    "LICENSE": "MIT\n", "docs/REFERENCE.md": "Reference\n", "src/a.js": "exports.a = 1;\n", "src/b.js": "exports.b = 2;\n",
    "media/panel.css": "body {}\n",
    ...(policy ? { "policy/Solder.admx": ADMX, "policy/en-US/Solder.adml": ADML } : {}),
    ...files,
  });
  for (const [name, content] of Object.entries(text)) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content.replace(/\n/g, eol));
  }
  fs.writeFileSync(path.join(root, "media/icon.png"), PNG);
  fs.mkdirSync(path.join(root, "build"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "vsix.js"), path.join(root, "build/vsix.js"));
  if (marker) fs.copyFileSync(path.join(__dirname, "release-check.js"), path.join(root, "build/release-check.js"));
  return root;
}

/** Runs a tree's build/vsix.js, as a maintainer would. @param {string} root @param {string} [TZ] */
function build(root, TZ = "America/Los_Angeles") {
  const env = { ...process.env, TZ };
  delete env.SOURCE_DATE_EPOCH;
  const result = spawnSync(process.execPath, ["build/vsix.js"], { cwd: root, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const name = fs.readdirSync(root).find((f) => f.endsWith(".vsix"));
  assert.ok(name);
  return path.join(root, name);
}

/**
 * A zip from members, laid out as build/vsix.js lays them out, with any header field or the raw name, and bytes after
 * the deflate stream (trailing), set by hand.
 * @param {{name: string, data: Buffer, raw?: Buffer, time?: number, flags?: number, method?: number, made?: number,
 *   needed?: number, internal?: number, external?: number, trailing?: Buffer}[]} entries @param {number} [level]
 */
function zipOf(entries, level = 9) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data, raw = Buffer.from(name, "utf8"), time = 0x00210000, flags = 0x0800, method = 8, made = 20, needed = 20,
    internal = 0, external = 0, trailing = Buffer.alloc(0) } of entries) {
    const packed = Buffer.concat([method === 8 ? zlib.deflateRawSync(data, { level }) : data, trailing]);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(needed, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(time, 10); local.writeUInt32LE(zlib.crc32(data) >>> 0, 14); local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(raw.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(made, 4); central.writeUInt16LE(needed, 6); central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(time, 12); central.writeUInt32LE(zlib.crc32(data) >>> 0, 16);
    central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(raw.length, 28);
    central.writeUInt16LE(internal, 36); central.writeUInt32LE(external >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, raw, packed);
    centrals.push(central, raw);
    offset += 30 + raw.length + packed.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * A clean checkout of the tag (LF, as CI checks it out) and a release made from a maintainer's CRLF checkout.
 * @param {import("node:test").TestContext} t
 * @param {Parameters<typeof tree>[1] & {maintainer?: Parameters<typeof tree>[1], policyEol?: string}} [options]
 */
function release(t, { maintainer = {}, policyEol = "\r\n", ...tag } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = tree(path.join(root, "tag"), tag);
  const desk = tree(path.join(root, "desk"), { eol: "\r\n", ...tag, ...maintainer });
  const assets = path.join(root, "assets");
  fs.mkdirSync(assets);
  const vsix = build(desk);
  fs.copyFileSync(vsix, path.join(assets, path.basename(vsix)));
  if (tag.policy !== false) {
    fs.writeFileSync(path.join(assets, "Solder.admx"), ADMX.replace(/\n/g, policyEol));
    fs.writeFileSync(path.join(assets, "Solder.adml"), ADML.replace(/\n/g, policyEol));
  }
  const check = (/** @type {Partial<Parameters<typeof checkRelease>[0]>} */ more = {}) =>
    checkRelease({ tag: `v${tag.version || "1.2.3"}`, source, assets, ...more });
  return { root, source, assets, check, vsix: (/** @type {string} */ v = tag.version || "1.2.3") => path.join(assets, `gremnar.solder-${v}.vsix`) };
}

/** @param {{problems: string[]}} result @param {RegExp} pattern */
function fails(result, pattern) {
  assert.ok(result.problems.some((p) => pattern.test(p)), `expected a problem matching ${pattern}, got: ${JSON.stringify(result.problems)}`);
}

test("A release built from a CRLF checkout in another time zone matches a clean LF build of its tag in full", (t) => {
  for (const policyEol of ["\r\n", "\n"]) {
    const r = release(t, { policyEol });
    const result = r.check();
    assert.deepEqual(result.problems, []);
    assert.equal(result.vsix, "gremnar.solder-1.2.3.vsix");
    assert.equal(result.sha256, createHash("sha256").update(fs.readFileSync(r.vsix())).digest("hex"));
    assert.ok(result.notes.some((n) => /the same archive as the clean build/.test(n)), result.notes.join("\n"));
    assert.ok(!result.notes.some((n) => /older tag/.test(n)));
  }
});

test("An earlier version's package renamed for the tag is refused by its identity and its members", (t) => {
  const r = release(t);
  const old = path.join(r.root, "old");
  fs.copyFileSync(build(tree(old, { version: "1.2.2", eol: "\r\n" })), r.vsix());
  const result = r.check();
  fails(result, /extension\/package\.json is gremnar\.solder 1\.2\.2, not gremnar\.solder 1\.2\.3/);
  fails(result, /extension\.vsixmanifest is gremnar\.solder 1\.2\.2, not gremnar\.solder 1\.2\.3/);
  fails(result, /differ from a clean build of the tag: .*extension\/package\.json/);
  assert.equal(result.vsix, "gremnar.solder-1.2.3.vsix"); // named, but the CLI refuses it for the problems
});

test("The same version with one stale file, an extra member or a missing member is refused, naming the member", (t) => {
  fails(release(t, { maintainer: { files: { "src/a.js": "exports.a = 0;\n" } } }).check(), /1 member\(s\) of the \.vsix differ.*extension\/src\/a\.js/);
  fails(release(t, { maintainer: { files: { "media/extra.css": "a {}\n" } } }).check(), /has 1 member\(s\) a clean build of the tag hasn't: extension\/media\/extra\.css/);
  fails(release(t, { maintainer: { files: { "src/b.js": null } } }).check(), /lacks 1 member\(s\) a clean build of the tag has: extension\/src\/b\.js/);
  // A binary is compared byte for byte, even for an older tag.
  const r = release(t, { marker: false });
  const members = readZip(fs.readFileSync(r.vsix())).map((m) => m.name === "extension/media/icon.png" ? { ...m, data: Buffer.from(PNG.toString("latin1").replace(/\r\n/g, "\n"), "latin1") } : m);
  fs.writeFileSync(r.vsix(), zipOf(members));
  fails(r.check({ older: true }), /differ.*extension\/media\/icon\.png/);
});

test("The policy templates must be the tag's: a wrong ADML, a missing ADMX or mixed line endings are refused", (t) => {
  const wrong = release(t);
  fs.writeFileSync(path.join(wrong.assets, "Solder.adml"), ADML.replace("policy", "policies"));
  fails(wrong.check(), /release's Solder\.adml isn't the tag's policy\/en-US\/Solder\.adml/);
  const missing = release(t);
  fs.rmSync(path.join(missing.assets, "Solder.admx"));
  const result = missing.check();
  fails(result, /release lacks Solder\.admx \(attach policy\/Solder\.admx\)/);
  assert.equal(result.problems.length, 1);
  const mixed = release(t);
  fs.writeFileSync(path.join(mixed.assets, "Solder.admx"), ADMX.replace("\n", "\r\n"));
  fails(mixed.check(), /Solder\.admx mixes LF and CRLF/);
  // A tag from before the policy templates expects none, and refuses ones it can't check.
  const before = release(t, { policy: false });
  assert.deepEqual(before.check().problems, []);
  fs.writeFileSync(path.join(before.assets, "Solder.admx"), ADMX);
  fails(before.check(), /release has Solder\.admx, but the tag has no policy\/Solder\.admx/);
});

test("The release must hold exactly one .vsix by the tag's name, and the tag must be gremnar.solder at that version", (t) => {
  const r = release(t);
  fs.renameSync(r.vsix(), r.vsix("1.2.4"));
  fails(r.check(), /exactly one \.vsix, named gremnar\.solder-1\.2\.3\.vsix \(found: gremnar\.solder-1\.2\.4\.vsix\)/);
  fs.copyFileSync(r.vsix("1.2.4"), r.vsix());
  fails(r.check(), /exactly one \.vsix.*found: gremnar\.solder-1\.2\.3\.vsix, gremnar\.solder-1\.2\.4\.vsix/);
  fs.rmSync(r.vsix("1.2.4"));
  fs.writeFileSync(path.join(r.assets, "notes.txt"), "x");
  const ok = r.check();
  assert.deepEqual(ok.problems, []);
  assert.ok(ok.notes.some((n) => /Not checked or published: the release's notes\.txt/.test(n)));
  fails(r.check({ tag: "v1.2.4" }), /tag v1\.2\.4's package\.json is gremnar\.solder 1\.2\.3, not gremnar\.solder 1\.2\.4/);
  fails(r.check({ tag: "1.2.3" }), /isn't a release tag/);
  fails(release(t, { publisher: "someone" }).check(), /package\.json is someone\.solder 1\.2\.3, not gremnar\.solder 1\.2\.3/);
});

test("Only a strictly plain zip is read: no junk before, between or after entries, no duplicate, unsafe or mismatched entries", () => {
  const good = [{ name: "extension/a.js", data: Buffer.from("a") }, { name: "extension/b.js", data: Buffer.from("b") }];
  assert.deepEqual(readZip(zipOf(good)).map((m) => [m.name, m.data.toString()]), [["extension/a.js", "a"], ["extension/b.js", "b"]]);
  const zip = zipOf(good);
  assert.throws(() => readZip(Buffer.concat([zip, Buffer.from("x")])), /end record at the very end/);
  assert.throws(() => readZip(Buffer.concat([Buffer.from("x"), zip])), /central directory doesn't end where the end record starts/);
  const moved = Buffer.from(zip);
  moved.writeUInt32LE(1, moved.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 42);
  assert.throws(() => readZip(moved), /doesn't start where the entry before it ends/);
  assert.throws(() => readZip(zipOf([...good, { name: "extension/A.js", data: Buffer.from("c") }])), /twice/);
  for (const name of ["extension/../x.js", "/x.js", "extension\\x.js", "extension/", "C:/x.js", "extension//x.js"]) {
    assert.throws(() => readZip(zipOf([{ name, data: Buffer.from("x") }])), /unsafe or directory/, name);
  }
  assert.throws(() => readZip(zipOf([{ name: "x.js", data: Buffer.from("x"), flags: 0x0801 }])), /flags/);
  assert.throws(() => readZip(zipOf([{ name: "x.js", data: Buffer.from("x"), flags: 0x0808 }])), /flags/);
  const crc = Buffer.from(zip);
  crc.writeUInt32LE((crc.readUInt32LE(14) ^ 1) >>> 0, 14);
  assert.throws(() => readZip(crc), /local header doesn't match/);
  const central = crc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  crc.writeUInt32LE((crc.readUInt32LE(central + 16) ^ 1) >>> 0, central + 16);
  assert.throws(() => readZip(crc), /CRC doesn't match/);
  const size = Buffer.from(zip);
  size.writeUInt32LE(2, 22);
  size.writeUInt32LE(2, size.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
  assert.throws(() => readZip(size), /stated size|not the 2/);
  const gap = Buffer.from(zip);
  gap.writeUInt32LE(gap.readUInt32LE(gap.length - 6) - 1, gap.length - 6);
  assert.throws(() => readZip(gap), /central directory doesn't end where the end record starts/);
});

test("Entry names are read as the Marketplace reads them: a leading BOM is kept, and a name not marked UTF-8 must be ASCII", (t) => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const [member] = readZip(zipOf([{ name: "", raw: Buffer.concat([bom, Buffer.from("extension/a.js")]), data: Buffer.from("a") }]));
  assert.equal(member.name, "\ufeffextension/a.js");
  assert.ok(Buffer.from(member.name, "utf8").equals(Buffer.concat([bom, Buffer.from("extension/a.js")])));
  // extension/package.json behind a BOM, in a release checked in full: another name, so refused.
  const r = release(t);
  const members = readZip(fs.readFileSync(r.vsix()));
  fs.writeFileSync(r.vsix(), zipOf(members.map((m) => m.name === "extension/package.json" ? { ...m, raw: Buffer.concat([bom, Buffer.from(m.name)]) } : m)));
  const result = r.check();
  fails(result, /lacks 1 member\(s\) a clean build of the tag has: extension\/package\.json\./);
  fails(result, /has 1 member\(s\) a clean build of the tag hasn't: \\ufeffextension\/package\.json\./); // shown, not invisible
  fails(result, /no readable extension\/package\.json/);
  // A direction mark can't hide in a name either: it's shown escaped.
  fs.writeFileSync(r.vsix(), zipOf([...members, { name: "extension/media/evil\u202esj.css", data: Buffer.from("a {}\n") }]));
  fails(r.check(), /hasn't: extension\/media\/evil\\u202esj\.css\./);
  // Without the UTF-8 flag other readers take a name in their code page: only ASCII reads the same either way.
  assert.deepEqual(readZip(zipOf([{ name: "extension/a.js", data: Buffer.from("a"), flags: 0 }])).map((m) => m.name), ["extension/a.js"]);
  assert.throws(() => readZip(zipOf([{ name: "extension/caf\u00e9.js", data: Buffer.from("a"), flags: 0 }])), /isn't ASCII and isn't marked UTF-8/);
});

test("A member's compressed data is its deflate stream and nothing more, and no zip64 locator sits before the end record", (t) => {
  const data = Buffer.from("exports.a = 1;\n");
  assert.throws(() => readZip(zipOf([{ name: "extension/a.js", data, trailing: Buffer.from("SMUGGLED") }])), /extension\/a\.js has 8 bytes after its deflate stream/);
  assert.throws(() => readZip(zipOf([{ name: "extension/a.js", data, trailing: zlib.deflateRawSync(data) }])), /bytes after its deflate stream/);
  assert.throws(() => readZip(zipOf([{ name: "extension/a.js", data, method: 0, trailing: Buffer.from("x") }])), /not the 15 its header says/);
  const r = release(t);
  const members = readZip(fs.readFileSync(r.vsix()));
  fs.writeFileSync(r.vsix(), zipOf(members.map((m) => m.name === "extension/package.json" ? { ...m, trailing: Buffer.alloc(4300, 65) } : m)));
  fails(r.check(), /isn't a plain zip: extension\/package\.json has 4300 bytes after its deflate stream/);
  // The last entry's external attributes spell a zip64 locator's signature 20 bytes before the end record.
  const locator = zipOf([{ name: "extension/a1", data, external: 0x07064b50 }]);
  assert.equal(locator.readUInt32LE(locator.length - 42), 0x07064b50);
  assert.throws(() => readZip(locator), /zip64 locator/);
});

test("An older tag's package has only its dates relaxed: method, flags, made-by, needed and attributes must match", (t) => {
  const r = release(t, { marker: false });
  const members = readZip(fs.readFileSync(r.vsix()));
  const swap = (/** @type {object} */ change) => {
    fs.writeFileSync(r.vsix(), zipOf(members.map((m) => m.name === "extension/LICENSE.txt" ? { ...m, ...change } : m)));
    return r.check({ older: true });
  };
  assert.deepEqual(swap({ time: 0x5a210000 }).problems, []);
  for (const [change, fields] of /** @type {[object, string][]} */ ([[{ made: 0x0314, external: 0xa1ff0000 }, "made, external"],
    [{ external: 0x10 }, "external"], [{ method: 0 }, "method"], [{ flags: 0 }, "flags"], [{ needed: 10 }, "needed"], [{ internal: 1 }, "internal"]])) {
    fails(swap(change), new RegExp(`extension/LICENSE\\.txt \\(same contents, different zip header fields: ${fields}\\)`));
  }
});

test("The manifest's identity is read strictly: one Identity element, no comments, each attribute once", (t) => {
  const r = release(t);
  const members = readZip(fs.readFileSync(r.vsix()));
  const text = members.find((m) => m.name === "extension.vsixmanifest")?.data.toString("utf8") || "";
  const identity = /<Identity [^>]*\/>/.exec(text)?.[0] || "";
  assert.ok(identity);
  for (const variant of [
    text.replace(identity, `<!-- ${identity} -->\n    ${identity.replace('Id="solder"', 'Id="other"')}`),
    text.replace(identity, `${identity}\n    ${identity.replace('Id="solder"', 'Id="other"')}`),
    text.replace('Publisher="gremnar"', 'Publisher="gremnar" Publisher="other"'),
  ]) {
    fs.writeFileSync(r.vsix(), zipOf(members.map((m) => m.name === "extension.vsixmanifest" ? { ...m, data: Buffer.from(variant) } : m)));
    fails(r.check(), /extension\.vsixmanifest must have one plain Identity element/);
  }
});

test("package.json and the manifest are read as strict UTF-8", (t) => {
  const r = release(t);
  const members = readZip(fs.readFileSync(r.vsix()));
  for (const name of ["extension/package.json", "extension.vsixmanifest"]) {
    const data = members.find((m) => m.name === name)?.data || Buffer.alloc(0);
    const at = data.indexOf("Solder");
    assert.ok(at > 0);
    const broken = Buffer.concat([data.subarray(0, at), Buffer.from([0xff]), data.subarray(at)]);
    fs.writeFileSync(r.vsix(), zipOf(members.map((m) => m.name === name ? { ...m, data: broken } : m)));
    fails(r.check(), name === "extension/package.json" ? /no readable extension\/package\.json/ : /extension\.vsixmanifest isn't UTF-8/);
  }
});

test("A checked tag needs the same member order and zip header fields; only the compressed bytes may differ", (t) => {
  const r = release(t);
  const members = readZip(fs.readFileSync(r.vsix()));
  fs.writeFileSync(r.vsix(), zipOf([members[1], members[0], ...members.slice(2)]));
  fails(r.check(), /members are in a different order/);
  fs.writeFileSync(r.vsix(), zipOf(members.map((m) => ({ ...m, time: 0x5a210000 }))));
  fails(r.check(), /same contents, different zip header fields: time/);
  // Deflated as stored blocks: other compressed bytes, the same members.
  fs.writeFileSync(r.vsix(), zipOf(members, 0));
  const result = r.check();
  assert.deepEqual(result.problems, []);
  assert.ok(result.notes.some((n) => /compressed bytes may differ/.test(n)));
  // A CRLF member is a different member for a checked tag, even with "older".
  fs.writeFileSync(r.vsix(), zipOf(members.map((m) => m.name.endsWith(".js") ? { ...m, data: Buffer.from(m.data.toString().replace(/\n/g, "\r\n")) } : m)));
  const older = r.check({ older: true });
  fails(older, /differ.*extension\/src\/a\.js/);
  assert.ok(older.notes.some((n) => /checked in full \("older" applies only to tags without it\)/.test(n)));
});

test("An older tag is refused unless asked for; then line endings, member order and dates are ignored, but not content", (t) => {
  const r = release(t, { marker: false });
  const refused = r.check();
  fails(refused, /released before these checks \(its tag has no build\/release-check\.js\).*"older" ticked/);
  assert.equal(refused.problems.length, 1);
  // As older builds made it: text with CRLF, members in another order, today's date.
  const members = readZip(fs.readFileSync(r.vsix()));
  const crlf = members.map((m) => /\.(js|json|md|txt|css|xml|vsixmanifest)$/.test(m.name) ? { ...m, data: Buffer.from(m.data.toString().replace(/\n/g, "\r\n")), time: 0x5a210000 } : { ...m, time: 0x5a210000 });
  fs.writeFileSync(r.vsix(), zipOf([...crlf].reverse()));
  const result = r.check({ older: true });
  assert.deepEqual(result.problems, []);
  assert.equal(result.vsix, "gremnar.solder-1.2.3.vsix");
  assert.ok(result.notes.some((n) => /older tag: text members compared with line endings normalised/.test(n)));
  fs.writeFileSync(r.vsix(), zipOf(crlf.map((m) => m.name === "extension/src/b.js" ? { ...m, data: Buffer.from("exports.b = 3;\r\n") } : m)));
  fails(r.check({ older: true }), /differ.*extension\/src\/b\.js/);
});

test("The command line exits 1 on a problem and writes the checked package's name and digest for the publish job", (t) => {
  const r = release(t);
  const output = path.join(r.root, "output.txt");
  const run = () => spawnSync(process.execPath, [path.join(__dirname, "release-check.js"), "--tag", "v1.2.3", "--source", r.source, "--assets", r.assets],
    { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
  const ok = run();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /v1\.2\.3's release assets match the tag/);
  assert.match(ok.stdout, /^[0-9a-f]{64} {2}extension\/src\/a\.js$/m); // the tag build's digest list
  const digest = createHash("sha256").update(fs.readFileSync(r.vsix())).digest("hex");
  assert.equal(fs.readFileSync(output, "utf8"), `vsix=gremnar.solder-1.2.3.vsix\nsha256=${digest}\n`);
  fs.rmSync(output);
  fs.rmSync(path.join(r.assets, "Solder.adml"));
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error::The release lacks Solder\.adml/m);
  assert.ok(!fs.existsSync(output));
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, "release-check.js"), "--tag", "v1.2.3"]).status, 2);
});
