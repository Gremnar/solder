// @ts-check
"use strict";
// Looking inside a database or an Office file from a workspace: the database is opened read-only and immutable,
// with its schema untrusted and its virtual tables never run; a zip's unpacked size is counted as it really unpacks.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const sqlite = require("node:sqlite");
const docs = require("../src/docs.js");

/** Record what sqliteOverview asks of SQLite while `fn` runs. @param {() => any} fn */
function recording(fn) {
  const Real = sqlite.DatabaseSync;
  /** @type {{opened: {target: string, options: any}[], sql: string[]}} */
  const log = { opened: [], sql: [] };
  class Recorded extends Real {
    /** @param {any[]} args (the target, and options when given: an explicit undefined is refused) */
    constructor(...args) { super(.../** @type {[any, any]} */ (args)); log.opened.push({ target: String(args[0]), options: args[1] }); }
    /** @param {string} sql */
    exec(sql) { log.sql.push(sql); return super.exec(sql); }
    /** @param {string} sql */
    prepare(sql) { log.sql.push(sql); return super.prepare(sql); }
  }
  /** @type {any} */ (sqlite).DatabaseSync = Recorded;
  try { return { result: fn(), log }; } finally { /** @type {any} */ (sqlite).DatabaseSync = Real; }
}

function database(/** @type {(db: any) => void} */ fill) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "solder-sqlite-")), "data.db");
  const db = new sqlite.DatabaseSync(file);
  fill(db);
  db.close();
  return file;
}

test("a database is opened read-only and immutable first, with its schema untrusted before anything is read", () => {
  const file = database((db) => db.exec("CREATE TABLE people(name TEXT); INSERT INTO people VALUES ('Ada');"));
  const { result, log } = recording(() => docs.sqliteOverview(file));
  assert.match(String(result), /people/);
  const opened = log.opened.filter((o) => o.target !== ":memory:"); // the check that SQLite is there at all
  assert.match(opened[0].target, /^file:.*\?mode=ro&immutable=1$/, "immutable first");
  assert.equal(opened[0].options?.readOnly, true);
  assert.equal(opened.length, 1, "the plain path wasn't needed");
  const untrusted = log.sql.findIndex((sql) => /trusted_schema\s*=\s*OFF/i.test(sql));
  const firstRead = log.sql.findIndex((sql) => /\bSELECT\b/i.test(sql));
  assert.ok(untrusted >= 0, "trusted_schema is turned off");
  assert.ok(untrusted < firstRead, "before the first read");
});

test("a virtual table is shown by its definition and never counted or sampled", () => {
  const file = database((db) => db.exec("CREATE VIRTUAL TABLE notes USING fts5(body); INSERT INTO notes VALUES ('some words'); CREATE TABLE plain(x); INSERT INTO plain VALUES (1);"));
  const { result, log } = recording(() => docs.sqliteOverview(file));
  const text = String(result);
  assert.match(text, /## table notes · virtual table/);
  assert.match(text, /CREATE VIRTUAL TABLE notes USING fts5\(body\)/);
  assert.ok(!log.sql.some((sql) => /FROM\s+"notes"(?!_)/i.test(sql) || /table_info\("notes"\)/i.test(sql)), "the virtual table itself is never run");
  assert.match(text, /## table plain · 1 row/, "ordinary tables still are");
});

test("a WAL database still opens when nothing beside it can be read", () => {
  const file = database((db) => db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1); PRAGMA wal_checkpoint(TRUNCATE);"));
  assert.match(String(docs.sqliteOverview(file)), /## table t · 1 row/);
});

/** A zip whose entries each claim `claimed` bytes unpacked but unpack to `real`. @param {number} count */
function lyingZip(count, claimed, real) {
  const locals = [], centrals = [];
  let offset = 0;
  for (let n = 0; n < count; n++) {
    const name = Buffer.from(`word/part${n}.xml`);
    const body = zlib.deflateRawSync(Buffer.alloc(real, 0x61));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(claimed, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(claimed, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test("unzip counts what entries really unpack to, not what they claim, against its cap", () => {
  // Ten entries claiming nothing, each unpacking to 1,000 bytes: 10,000 real bytes against a cap of 5,000.
  assert.throws(() => docs.unzip(lyingZip(10, 0, 1000), () => true, 5000), /too large unpacked/);
  // Honest entries under the cap unpack as ever.
  const files = docs.unzip(lyingZip(4, 1000, 1000), () => true, 5000);
  assert.equal(files.size, 4);
  assert.equal(files.get("word/part0.xml")?.length, 1000);
});
