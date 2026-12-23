// @ts-check
"use strict";
// Consent, the five-turn clock and individual observations have separate lifetimes.
// Callers hold BEGIN IMMEDIATE for mutations, never across a file read or model call.
const { randomUUID } = require("node:crypto");
const { KnowledgeError, digest } = require("./knowledge.js");

/** @typedef {import("node:sqlite").DatabaseSync} DB */
/** @typedef {import("./knowledge.js").Entry & {topic:string, updated:number, pinned?:boolean, id?:string, rev?:string, created?:number}} Fact */
/** @typedef {{id:string, rev:string}} Ref */
/** @typedef {{rev:string, endpoint:string, meaning?:string, grant?:string, exclude?:boolean, reviewModel:string,
 * cycle?:string, turns:number, reviewed?:string, epoch:number, facts:Fact[], damaged:Ref[]}} State */
/** @typedef {{old?:Fact|Ref, next?:Fact}} Change */
const CHANGED = "Automatic memory or its scope changed. Open Project knowledge again.";

/** @param {DB} db */
function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_settings(scope TEXT PRIMARY KEY,rev TEXT,data BLOB) STRICT;
    CREATE TABLE IF NOT EXISTS memory_clock(scope TEXT PRIMARY KEY,turns INTEGER,cycle TEXT,reviewed TEXT,epoch INTEGER DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS memory_items(scope TEXT,id TEXT,rev TEXT NOT NULL,created INTEGER,updated INTEGER,
      topic TEXT,body TEXT,data BLOB,PRIMARY KEY(scope,id),UNIQUE(scope,topic)) STRICT;
    CREATE INDEX IF NOT EXISTS memory_recent ON memory_items(scope,updated);
    CREATE INDEX IF NOT EXISTS memory_body ON memory_items(scope,body);
    CREATE TABLE IF NOT EXISTS memory_vectors(scope TEXT,id TEXT,data BLOB CHECK(length(data)<66000),PRIMARY KEY(scope,id)) STRICT`);
}

/** @param {DB} db @param {string} key @param {State} state */
function configure(db, key, state) {
  const { endpoint, meaning, grant, exclude = false, reviewModel } = state;
  const data = Buffer.from(JSON.stringify({ endpoint, meaning, grant, exclude, reviewModel }));
  state.rev = randomUUID() + "-" + digest(data);
  db.prepare("INSERT OR REPLACE INTO memory_settings VALUES (?,?,?)").run(key, state.rev, data);
}

/** @param {DB} db @param {string} key @param {State} state */
function clock(db, key, state) {
  db.prepare("INSERT OR REPLACE INTO memory_clock VALUES (?,?,?,?,?)")
    .run(key, state.turns, state.cycle ?? null, state.reviewed ?? null, state.epoch);
}

/** @param {DB} db @param {string} key @param {Change} change */
function change(db, key, { old, next }) {
  if (old) {
    if (typeof old.id !== "string" || typeof old.rev !== "string" || !db.prepare("DELETE FROM memory_items WHERE scope=? AND id=? AND rev=?").run(key, old.id, old.rev).changes)
      throw new KnowledgeError(CHANGED);
    db.prepare("DELETE FROM memory_vectors WHERE scope=? AND id=?").run(key, old.id);
  }
  if (!next) return;
  const { topic, text, source, kind, updated, pinned } = next;
  const body = digest(text.toLowerCase());
  if (db.prepare("SELECT 1 FROM memory_items WHERE scope=? AND body=?").get(key, body)) throw new KnowledgeError(CHANGED);
  const data = Buffer.from(JSON.stringify({ topic, kind, text, source, pinned }));
  const created = old && "created" in old ? old.created ?? updated : updated;
  const id = old?.id ?? randomUUID(), rev = randomUUID() + "-" + digest(data);
  if (!db.prepare("INSERT OR IGNORE INTO memory_items VALUES (?,?,?,?,?,?,?,?)")
    .run(key, id, rev, created, updated, digest(topic), body, data).changes) throw new KnowledgeError(CHANGED);
  Object.assign(next, { id, rev, created });
}

/** Upgrade just this scope under a writer lock. Preserve malformed items for explicit
 * removal. Never guess consent if the old envelope itself fails its checksum.
 * @param {DB} db @param {string} key @param {(fact:Fact)=>boolean} valid */
function migrate(db, key, valid) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automatic'").get() ||
      !db.prepare("SELECT 1 FROM automatic WHERE scope=?").get(key)) return;
  db.exec("BEGIN IMMEDIATE");
  const row = db.prepare("SELECT rev,data,CAST(turns AS TEXT) AS turns FROM automatic WHERE scope=?").get(key);
  if (row) {
    if (db.prepare("SELECT 1 FROM memory_settings WHERE scope=?").get(key)) throw new KnowledgeError(CHANGED);
    const bytes = Buffer.from(/** @type {Uint8Array} */ (row.data) || []);
    let old;
    if (typeof row.rev === "string" && row.rev.endsWith("-" + digest(bytes))) {
      try { old = JSON.parse(bytes.toString("utf8")); } catch { /* quarantine below */ }
    }
    if (!Array.isArray(old?.facts)) {
      // Preserve the unreadable envelope for explicit Forget and fail closed.
      db.prepare("INSERT INTO memory_items(scope,id,rev,data) VALUES (?,?,?,?)").run(key, randomUUID(), randomUUID(), bytes);
      old = { endpoint: "", exclude: true, facts: [] };
    }
    old.exclude ??= !old.endpoint;
    old.reviewModel ||= "";
    configure(db, key, old);
    clock(db, key, { ...old, turns: Number.isSafeInteger(Number(row.turns)) ? Number(row.turns) : 0, epoch: 0 });
    const insert = db.prepare("INSERT INTO memory_items VALUES (?,?,?,?,?,?,?,?)");
    const move = db.prepare("UPDATE memory_vectors SET id=? WHERE scope=? AND id=?");
    const seen = new Set();
    for (const fact of old.facts) {
      const id = randomUUID(), data = Buffer.from(JSON.stringify(fact));
      const updated = Number.isSafeInteger(fact?.updated) ? fact.updated : 0;
      let ok = false;
      try { ok = valid(fact) && !seen.has(fact.topic) && (key !== "personal" || fact.kind === "Decision"); }
      catch { /* preserve as unreadable */ }
      if (ok) seen.add(fact.topic);
      insert.run(key, id, randomUUID() + "-" + digest(data), updated, updated,
        ok ? digest(fact.topic) : null, ok ? digest(fact.text.toLowerCase()) : null, data);
      if (old.meaning && ok) move.run(id, key, digest(old.meaning + fact.text));
    }
    db.prepare("DELETE FROM memory_vectors WHERE scope=? AND NOT EXISTS " +
      "(SELECT 1 FROM memory_items i WHERE i.scope=memory_vectors.scope AND i.id=memory_vectors.id)").run(key);
    db.prepare("DELETE FROM automatic WHERE scope=?").run(key);
  }
  db.exec("COMMIT");
}

/** Cheap grant and clock check even during gateway retries. @param {DB} db @param {string} key @returns {State} */
function head(db, key) {
  const row = db.prepare("SELECT rev,data FROM memory_settings WHERE scope=?").get(key);
  const counter = db.prepare("SELECT * FROM memory_clock WHERE scope=?").get(key);
  let settings = { rev: "", endpoint: "", reviewModel: "" };
  if (row) {
    const bytes = Buffer.from(/** @type {Uint8Array} */ (row.data));
    if (typeof row.rev !== "string" || !row.rev.endsWith("-" + digest(bytes))) throw new KnowledgeError("Check memory consent.");
    settings = { ...JSON.parse(bytes.toString("utf8")), rev: row.rev };
  }
  return { ...settings, turns: Number(counter?.turns ?? 0), epoch: Number(counter?.epoch ?? 0),
    cycle: counter?.cycle ? String(counter.cycle) : undefined, reviewed: counter?.reviewed ? String(counter.reviewed) : undefined,
    facts: [], damaged: [] };
}

/** @param {DB} db @param {string} key @param {(fact:Fact)=>boolean} valid */
function settings(db, key, valid) {
  ensure(db);
  migrate(db, key, valid);
  return head(db, key);
}

/** Only explicit local searches scan text. Recent pages use the date index and
 * row actions fetch just the selected version. Always validate before display.
 * @param {DB} db @param {string} key @param {(fact:Fact)=>boolean} valid @param {string} [endpoint]
 * @param {{query:string,offset:number,limit:number,more:boolean}|Ref} [page] */
function read(db, key, valid, endpoint, page) {
  const state = settings(db, key, valid);
  if (endpoint && endpoint !== state.endpoint) return state;
  let where = "";
  const args = /** @type {(string|number)[]} */ ([key]);
  if (page && "id" in page) {
    where = " AND id=? AND rev=?";
    args.push(page.id, page.rev);
  } else if (page?.query) {
    where = ` AND CASE WHEN json_valid(CAST(data AS TEXT)) THEN
      instr(lower(json_extract(CAST(data AS TEXT),'$.topic') || ' ' || json_extract(CAST(data AS TEXT),'$.text')),lower(?)) END`;
    args.push(page.query);
  }
  const limit = page && "limit" in page ? " LIMIT ? OFFSET ?" : "";
  if (page && "limit" in page) args.push(page.limit + 1, page.offset);
  const rows = db.prepare(`SELECT id,rev,topic,CAST(created AS TEXT) AS created,CAST(updated AS TEXT) AS updated,data
    FROM memory_items WHERE scope=?${where} ORDER BY memory_items.updated DESC,rowid DESC${limit}`).iterate(...args);
  for (const row of rows) {
    if (page && "limit" in page && state.facts.length + state.damaged.length === page.limit) { page.more = true; break; }
    const id = String(row.id), rev = String(row.rev);
    try {
      const bytes = Buffer.from(/** @type {Uint8Array} */ (row.data));
      if (!row.topic || !rev.endsWith("-" + digest(bytes))) throw new Error();
      const f = { ...JSON.parse(bytes.toString("utf8")), id, rev, created: Number(row.created), updated: Number(row.updated) };
      if (!valid(f) || !Number.isSafeInteger(f.created) || f.created <= 0 || f.updated <= 0 ||
          !Number.isFinite(new Date(f.updated).getTime()) || (key === "personal" && f.kind !== "Decision")) throw new Error();
      state.facts.push(f);
    } catch { state.damaged.push({ id, rev }); }
  }
  return state;
}

/** @param {DB} db @param {string} key @param {(Fact|Ref)[]} facts */
function unchanged(db, key, facts) {
  if (!facts.length) return true;
  const find = db.prepare("SELECT data FROM memory_items WHERE scope=? AND id=? AND rev=?");
  return facts.every(f => {
    const row = f.id && f.rev && find.get(key, f.id, f.rev);
    return row && f.rev?.endsWith("-" + digest(Buffer.from(/** @type {Uint8Array} */ (row.data))));
  });
}

module.exports = { CHANGED, settings, read, head, change, clock, configure, unchanged };
