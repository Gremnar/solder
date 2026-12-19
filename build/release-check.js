// @ts-check
"use strict";
/**
 * Checks a GitHub release's three assets against its tag before .github/workflows/marketplace.yml uploads the .vsix:
 * - the .vsix is the only one, named gremnar.solder-<version>.vsix, and says gremnar, solder and the tag's version in both
 *   extension/package.json and extension.vsixmanifest;
 * - it is a plain zip read strictly (nothing before, between or after its entries, no duplicate or unsafe names, every
 *   CRC and size right), and holds exactly the members of a clean build of the tag, each with the same bytes;
 * - Solder.admx and Solder.adml are the tag's policy/Solder.admx and policy/en-US/Solder.adml (LF or CRLF throughout).
 *
 * A tag that holds this file was built by the reproducible build/vsix.js, so its members must match byte for byte,
 * in the same order, with the same zip header fields (only the compressed bytes may differ between zlib builds).
 * An older tag (released before these checks) is refused unless --older is given: then text members are compared with
 * line endings normalised, and member order and dates are ignored, since older builds took them from the checkout,
 * the file system and the clock. Every other zip header field must still match. Releases before v0.4.3 named their package solder-<version>.vsix and can't be published.
 *
 * Run: node build/release-check.js --tag v1.2.3 --source <clean checkout of the tag> --assets <the release's assets> [--older]
 * It builds the tag in --source with the Node.js that runs it, prints what it found, and on success writes vsix=<name>
 * and sha256=<the release .vsix's digest> to $GITHUB_OUTPUT when that is set. Exit code 1 means don't publish.
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");

// The Marketplace upload in marketplace.yml is for this extension and no other.
const PUBLISHER = "gremnar";
const NAME = "solder";
const POLICY = [["Solder.admx", "policy/Solder.admx"], ["Solder.adml", "policy/en-US/Solder.adml"]];
// A tag with this file is checked in full; one without it is an older tag.
const MARKER = "build/release-check.js";
// Members compared with line endings normalised for older tags: what build/vsix.js treats as text, and its generated XML.
const TEXT = /\.(js|json|css|html|md|svg|txt|xml|vsixmanifest)$/i;
// The zip header fields compared with a clean build's: all of them for a checked tag, all but the date for an older one.
const HEADER = ["method", "flags", "time", "made", "needed", "internal", "external"];

/** A name as printed: anything but printable ASCII escaped, so a BOM or a direction mark can't hide. @param {string} name */
const shown = (name) => name.replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
/** @param {Buffer} data */
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** @param {Buffer} data */
const lf = (data) => Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
/** @param {Buffer} data */
const crlf = (data) => Buffer.from(lf(data).toString("latin1").replace(/\n/g, "\r\n"), "latin1");

/**
 * @typedef {{name: string, method: number, flags: number, time: number, crc: number, size: number, made: number,
 *   needed: number, internal: number, external: number, data: Buffer}} Member
 */

/**
 * Reads a zip strictly, as no other reader could read differently: one entry after another from the first byte, each
 * compressed stream ending exactly where its entry does, the central directory right after the last, its end record at
 * the very end with no comment and no zip64 locator before it, local and central headers agreeing, names that read back
 * as their own bytes (a BOM kept; non-ASCII only when marked UTF-8), and no zip64, encryption, data descriptors, extra
 * fields, directories or unsafe or duplicate names. Throws on anything else.
 * @param {Buffer} buf
 * @returns {Member[]}
 */
function readZip(buf) {
  const end = buf.length - 22;
  if (end < 0 || buf.readUInt32LE(end) !== 0x06054b50) throw new Error("no end record at the very end (a comment, zip64 or trailing data)");
  const count = buf.readUInt16LE(10 + end);
  const size = buf.readUInt32LE(12 + end);
  const start = buf.readUInt32LE(16 + end);
  if (buf.readUInt16LE(end + 4) || buf.readUInt16LE(end + 6) || buf.readUInt16LE(end + 8) !== count || buf.readUInt16LE(end + 20)) {
    throw new Error("a split archive, a comment or inconsistent entry counts");
  }
  if (count === 0xffff || start + size !== end) throw new Error("the central directory doesn't end where the end record starts");
  // A reader that finds a zip64 locator right before the end record goes by it instead.
  if (end >= 20 && buf.readUInt32LE(end - 20) === 0x07064b50) throw new Error("a zip64 locator sits before the end record");
  // A leading BOM stays in the name (by default TextDecoder drops it, and other readers don't).
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  /** @type {Member[]} */
  const members = [];
  const seen = new Set();
  let central = start;
  let local = 0;
  for (let i = 0; i < count; i++) {
    if (central + 46 > end || buf.readUInt32LE(central) !== 0x02014b50) throw new Error(`central entry ${i + 1} is missing`);
    const nameLength = buf.readUInt16LE(central + 28);
    const fields = {
      made: buf.readUInt16LE(central + 4), needed: buf.readUInt16LE(central + 6), flags: buf.readUInt16LE(central + 8),
      method: buf.readUInt16LE(central + 10), time: buf.readUInt32LE(central + 12), crc: buf.readUInt32LE(central + 16),
      packed: buf.readUInt32LE(central + 20), size: buf.readUInt32LE(central + 24),
    };
    const rawName = buf.subarray(central + 46, central + 46 + nameLength);
    if (buf.readUInt16LE(central + 30) || buf.readUInt16LE(central + 32) || buf.readUInt16LE(central + 34)) {
      throw new Error(`central entry ${i + 1} has extra fields, a comment or a disk number`);
    }
    const offset = buf.readUInt32LE(central + 42);
    const internal = buf.readUInt16LE(central + 36);
    const external = buf.readUInt32LE(central + 38);
    central += 46 + nameLength;
    if (central > end) throw new Error(`central entry ${i + 1} runs past the directory`);
    let name;
    try { name = decoder.decode(rawName); } catch { throw new Error(`entry ${i + 1}'s name isn't UTF-8`); }
    if (!Buffer.from(name, "utf8").equals(rawName)) throw new Error(`entry ${i + 1}'s name doesn't read back as its own bytes`);
    // Without the UTF-8 flag, other readers take a name in their code page: only ASCII reads the same either way.
    if (!(fields.flags & 0x0800) && rawName.some((byte) => byte > 0x7f)) throw new Error(`"${shown(name)}" isn't ASCII and isn't marked UTF-8`);
    if (!name || /[\\:\0-\x1f]/.test(name) || name.startsWith("/") || name.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error(`unsafe or directory entry name "${shown(name)}"`);
    }
    if (seen.has(name.toLowerCase())) throw new Error(`${shown(name)} is in the archive twice`);
    seen.add(name.toLowerCase());
    if (fields.flags & ~0x0800) throw new Error(`${shown(name)} has flags ${fields.flags} (encryption, data descriptors and the like aren't expected)`);
    if (fields.method !== 0 && fields.method !== 8) throw new Error(`${shown(name)} uses compression method ${fields.method}`);
    if (offset !== local) throw new Error(`${shown(name)} doesn't start where the entry before it ends`);
    if (local + 30 > start || buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`${shown(name)} has no local header`);
    const same = buf.readUInt16LE(local + 4) === fields.needed && buf.readUInt16LE(local + 6) === fields.flags &&
      buf.readUInt16LE(local + 8) === fields.method && buf.readUInt32LE(local + 10) === fields.time &&
      buf.readUInt32LE(local + 14) === fields.crc && buf.readUInt32LE(local + 18) === fields.packed &&
      buf.readUInt32LE(local + 22) === fields.size && buf.readUInt16LE(local + 26) === nameLength && buf.readUInt16LE(local + 28) === 0 &&
      buf.subarray(local + 30, local + 30 + nameLength).equals(rawName);
    if (!same) throw new Error(`${shown(name)}'s local header doesn't match its central entry`);
    const from = local + 30 + nameLength;
    local = from + fields.packed;
    if (local > start) throw new Error(`${shown(name)} runs into the central directory`);
    const stored = buf.subarray(from, local);
    let data, used = stored.length;
    try {
      if (fields.method === 0) data = Buffer.from(stored);
      else {
        const inflated = /** @type {any} */ (zlib.inflateRawSync(stored, { info: true, maxOutputLength: Math.max(1, fields.size) }));
        data = /** @type {Buffer} */ (inflated.buffer);
        used = inflated.engine.bytesWritten;
      }
    } catch (error) {
      throw new Error(`${shown(name)} doesn't inflate to its stated size (${/** @type {Error} */ (error).message})`);
    }
    // Inflating stops at the stream's last block: bytes after it would be read by nobody, and checked by nothing.
    if (used !== stored.length) throw new Error(`${shown(name)} has ${stored.length - used} bytes after its deflate stream`);
    if (data.length !== fields.size) throw new Error(`${shown(name)} is ${data.length} bytes, not the ${fields.size} its header says`);
    if ((zlib.crc32(data) >>> 0) !== fields.crc) throw new Error(`${shown(name)}'s CRC doesn't match its contents`);
    members.push({ name, method: fields.method, flags: fields.flags, time: fields.time, crc: fields.crc, size: fields.size,
      made: fields.made, needed: fields.needed, internal, external, data });
  }
  if (local !== start) throw new Error("there are bytes between the last entry and the central directory");
  if (central !== end) throw new Error("the central directory holds more than its entries");
  return members;
}

/**
 * The problems with a package's identity: it must be gremnar.solder at this version in package.json and the manifest.
 * @param {Member[]} members @param {string} version @param {string[]} problems
 */
function checkIdentity(members, version, problems) {
  // Strict UTF-8, BOM kept: invalid bytes aren't turned into U+FFFD and read on.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const get = (/** @type {string} */ name) => {
    const data = members.find((m) => m.name === name)?.data;
    try { return data && decoder.decode(data); } catch { return null; }
  };
  const want = `${PUBLISHER}.${NAME} ${version}`;
  let pkg;
  try { pkg = JSON.parse(get("extension/package.json") ?? ""); } catch { pkg = null; }
  if (!pkg) problems.push("The .vsix has no readable extension/package.json.");
  else if (`${pkg.publisher}.${pkg.name} ${pkg.version}` !== want) {
    problems.push(`The .vsix's extension/package.json is ${pkg.publisher}.${pkg.name} ${pkg.version}, not ${want}.`);
  }
  // Read as an XML reader would see it, or refused: one self-closing Identity, no comment or CDATA that could hide
  // another, and each attribute once in name="value" form.
  const text = get("extension.vsixmanifest");
  if (text === null) { problems.push("The .vsix's extension.vsixmanifest isn't UTF-8."); return; }
  const manifest = text ?? "";
  const elements = manifest.match(/<Identity\b[^>]*>/g) || [];
  const plain = elements.length === 1 && !/<!--|<!\[CDATA\[/.test(manifest) ? /^<Identity((?:\s+[A-Za-z][\w.:-]*="[^"<&]*")*)\s*\/>$/.exec(elements[0]) : null;
  /** @type {Record<string, string>} */
  const attrs = {};
  const unique = !!plain && [...plain[1].matchAll(/([\w.:-]+)="([^"]*)"/g)].every(([, key, value]) => !(key in attrs) && (attrs[key] = value, true));
  if (!unique) {
    problems.push(`The .vsix's extension.vsixmanifest must have one plain Identity element (found ${elements.length} Identity element(s)${/<!--|<!\[CDATA\[/.test(manifest) ? " and a comment or CDATA" : ""}).`);
  } else if (`${attrs.Publisher}.${attrs.Id} ${attrs.Version}` !== want) {
    problems.push(`The .vsix's extension.vsixmanifest is ${attrs.Publisher}.${attrs.Id} ${attrs.Version}, not ${want}.`);
  }
}

/**
 * The problems found comparing the release's members with a clean build's.
 * @param {Member[]} release @param {Member[]} clean @param {boolean} full @param {string[]} problems
 */
function compareMembers(release, clean, full, problems) {
  const names = new Set(release.map((m) => m.name));
  const cleanNames = new Set(clean.map((m) => m.name));
  const missing = clean.filter((m) => !names.has(m.name)).map((m) => shown(m.name));
  const extra = release.filter((m) => !cleanNames.has(m.name)).map((m) => shown(m.name));
  const list = (/** @type {string[]} */ items) => items.slice(0, 10).join(", ") + (items.length > 10 ? ` and ${items.length - 10} more` : "");
  if (missing.length) problems.push(`The .vsix lacks ${missing.length} member(s) a clean build of the tag has: ${list(missing)}.`);
  if (extra.length) problems.push(`The .vsix has ${extra.length} member(s) a clean build of the tag hasn't: ${list(extra)}.`);
  if (full && !missing.length && !extra.length && release.some((m, i) => m.name !== clean[i].name)) {
    problems.push("The .vsix's members are in a different order from a clean build of the tag.");
  }
  const changed = [];
  for (const m of release) {
    const c = clean.find((other) => other.name === m.name);
    if (!c) continue;
    const text = !full && TEXT.test(m.name);
    if (!(text ? lf(m.data).equals(lf(c.data)) : m.data.equals(c.data))) {
      changed.push(`${shown(m.name)} (release ${sha256(m.data).slice(0, 12)}, tag ${sha256(c.data).slice(0, 12)})`);
    } else {
      // Older builds took the date from the clock; every other header field came from the same code as now.
      const fields = HEADER.filter((key) => (full || key !== "time") && /** @type {any} */ (m)[key] !== /** @type {any} */ (c)[key]);
      if (fields.length) changed.push(`${shown(m.name)} (same contents, different zip header fields: ${fields.join(", ")})`);
    }
  }
  if (changed.length) problems.push(`${changed.length} member(s) of the .vsix differ from a clean build of the tag: ${list(changed)}.`);
}

/**
 * Checks the release's assets against the tag.
 * @param {{tag: string, source: string, assets: string, older?: boolean}} options
 * @returns {{problems: string[], notes: string[], vsix?: string, sha256?: string, log: string}}
 */
function checkRelease({ tag, source, assets, older = false }) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const notes = [];
  const done = (extra = {}) => ({ problems, notes, log: "", ...extra });
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!version) return problems.push(`${JSON.stringify(tag)} isn't a release tag such as v1.2.3.`), done();

  // What the tag says it is.
  let tagPkg;
  try { tagPkg = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8")); } catch { tagPkg = null; }
  if (!tagPkg) return problems.push(`The tag ${tag} has no readable package.json.`), done();
  if (`${tagPkg.publisher}.${tagPkg.name} ${tagPkg.version}` !== `${PUBLISHER}.${NAME} ${version}`) {
    problems.push(`The tag ${tag}'s package.json is ${tagPkg.publisher}.${tagPkg.name} ${tagPkg.version}, not ${PUBLISHER}.${NAME} ${version}.`);
    return done();
  }
  const full = fs.existsSync(path.join(source, MARKER));
  if (!full && !older) {
    problems.push(`${tag} was released before these checks (its tag has no ${MARKER}), so its package can't be compared byte for byte. ` +
      `To publish it anyway, run the workflow by hand with "older" ticked: line endings, member order and dates are then ignored.`);
    return done();
  }
  if (full && older) notes.push(`${tag} has ${MARKER}, so it is checked in full ("older" applies only to tags without it).`);
  if (!full) notes.push(`${tag} is an older tag: text members compared with line endings normalised; member order and dates ignored.`);

  // The release's assets: one .vsix by the expected name, and the policy templates.
  const files = fs.readdirSync(assets).sort();
  const expected = `${PUBLISHER}.${NAME}-${version}.vsix`;
  const packages = files.filter((f) => /\.vsix$/i.test(f));
  if (packages.length !== 1 || packages[0] !== expected) {
    problems.push(`The release must hold exactly one .vsix, named ${expected} (found: ${packages.join(", ") || "none"}).`);
  }
  for (const other of files.filter((f) => !/\.vsix$/i.test(f) && !POLICY.some(([asset]) => asset === f))) {
    notes.push(`Not checked or published: the release's ${other}.`);
  }
  for (const [asset, file] of POLICY) {
    const fromTag = path.join(source, file);
    const fromRelease = path.join(assets, asset);
    const inTag = fs.existsSync(fromTag);
    const inRelease = files.includes(asset);
    if (!inTag) {
      if (inRelease) problems.push(`The release has ${asset}, but the tag has no ${file} to check it against.`);
      else notes.push(`The tag has no ${file}, so no ${asset} is expected.`);
      continue;
    }
    if (!inRelease) { problems.push(`The release lacks ${asset} (attach ${file}).`); continue; }
    const want = fs.readFileSync(fromTag);
    const got = fs.readFileSync(fromRelease);
    if (!lf(got).equals(lf(want))) problems.push(`The release's ${asset} isn't the tag's ${file}.`);
    else if (!got.equals(lf(got)) && !got.equals(crlf(got))) problems.push(`The release's ${asset} mixes LF and CRLF line endings.`);
  }
  if (packages.length !== 1 || packages[0] !== expected) return done();

  const releaseFile = path.join(assets, expected);
  const releaseBytes = fs.readFileSync(releaseFile);
  let release;
  try { release = readZip(releaseBytes); } catch (error) {
    problems.push(`The release's ${expected} isn't a plain zip: ${/** @type {Error} */ (error).message}.`);
    return done();
  }
  checkIdentity(release, version, problems);

  // A clean build of the tag, by the tag's own build/vsix.js, with no SOURCE_DATE_EPOCH (the default dates).
  const out = path.join(source, expected);
  fs.rmSync(out, { force: true });
  const env = { ...process.env };
  delete env.SOURCE_DATE_EPOCH;
  const build = spawnSync(process.execPath, ["build/vsix.js"], { cwd: source, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const log = (build.stdout || "") + (build.stderr || "");
  if (build.status !== 0 || !fs.existsSync(out)) {
    problems.push(`A clean build of the tag failed (exit ${build.status}): ${log.trim().split(/\r?\n/).slice(-3).join(" / ")}`);
    return done({ log });
  }
  const cleanBytes = fs.readFileSync(out);
  let clean;
  try { clean = readZip(cleanBytes); } catch (error) {
    problems.push(`A clean build of the tag isn't a plain zip: ${/** @type {Error} */ (error).message}.`);
    return done({ log });
  }
  compareMembers(release, clean, full, problems);
  const digest = sha256(releaseBytes);
  notes.push(`${expected}: ${release.length} members, ${releaseBytes.length} bytes, SHA-256 ${digest}; ` +
    (digest === sha256(cleanBytes) ? "the same archive as the clean build." : `the clean build's archive is ${sha256(cleanBytes)} (compressed bytes may differ between zlib builds).`));
  return done({ log, vsix: expected, sha256: digest });
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const value = (/** @type {string} */ flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const tag = value("--tag"), source = value("--source"), assets = value("--assets");
  if (!tag || !source || !assets) {
    console.error("Usage: node build/release-check.js --tag v1.2.3 --source <checkout of the tag> --assets <release assets> [--older]");
    process.exit(2);
  }
  const result = checkRelease({ tag, source: path.resolve(source), assets: path.resolve(assets), older: args.includes("--older") });
  if (result.log) process.stdout.write("A clean build of the tag:\n" + result.log.replace(/\r?\n?$/, "\n"));
  for (const note of result.notes) console.log("::notice::" + note);
  for (const problem of result.problems) console.log("::error::" + problem);
  if (result.problems.length || !result.vsix || !result.sha256) {
    console.log(`Don't publish ${tag}: ${result.problems.length} problem(s).`);
    process.exit(1);
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `vsix=${result.vsix}\nsha256=${result.sha256}\n`);
  console.log(`${tag}'s release assets match the tag.`);
}

module.exports = { readZip, checkRelease };
