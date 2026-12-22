// @ts-check
"use strict";
// Personal notes, shared scope and source checks. No chat transcripts, indexing or model calls.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { decodeText } = require("./docs.js");
const { ProjectList, isProject, projectKey } = require("./projects.js");

const MAX_NOTES = 100;
const MAX_TEXT = 2000;
const MAX_SOURCE = 2 * 1024 * 1024;
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+(?:\S{20,}|\S{10,}$)|(?:password|passwd|api[_-]?key|secret(?:[_-]?key)?|token)["']?\s*[:=]\s*["']?[^\s'"]{7,}|:\/\/[^/\s]+:[^/\s]+@/i;
const CHANGED = "This note changed or was forgotten. Open Project knowledge again.";
const UNSAFE = "Choose a saved local text file inside this folder (up to 2 MiB, no links or credential files).";

/** Only these messages may reach the UI. Raw filesystem errors can contain private paths. */
class KnowledgeError extends Error {}

/** @typedef {{file:string, line:number, hash:string}} Source */
/** @typedef {{kind:string, text:string, source:Source|null}} Entry */
/** @typedef {Entry & {id:string, rev:string, updated:number}} Note */
/** @typedef {{root:string, folder:string, key:string, binding:string, nested:string[]}} Scope */

/** @param {string|Buffer} data */
function digest(data) { return crypto.createHash("sha256").update(data).digest("hex"); }

/** @param {string} text */
function problem(text) {
  if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT || CONTROL.test(text))
    return "Use one line of plain text, up to " + MAX_TEXT + " characters.";
  if (SECRET.test(text)) return "This looks like a credential. Remove sensitive details before saving.";
  return "";
}

/** Require both the directory entry and its resolved target to be in the same grant.
 * Compare canonical paths exactly, including in case-sensitive Windows directories.
 * @param {string} folder @param {string} full */
function inside(folder, full) {
  return full === folder || full.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
}

// Case folding only selects lexical candidates. Resolved paths always compare
// exactly, including a case-sensitive subdirectory on Windows.
/** @param {string} name */
function spelling(name) { return process.platform === "win32" ? name.toLowerCase() : name; }

/** @param {string} folder @param {string} full */
function candidate(folder, full) { return inside(spelling(folder), spelling(full)); }

/** @param {string} full */
function local(full) {
  if (!path.isAbsolute(full) || /^[\\/]{2}/.test(full) || CONTROL.test(full))
    throw new KnowledgeError("Project knowledge needs a local folder.");
  return path.resolve(full);
}

/** @param {string} full */
function canonical(full) { return local(fs.realpathSync.native(local(full))); }

/**
 * An unfocused multi-root chat must choose a root explicitly. Never substitute another
 * root on loss of a project, its trust, a working folder, or the chat's home.
 * @param {{roots:string[], chat:any, storage:string, trusted:boolean, remote:boolean}} env
 * @returns {Scope[]}
 */
function scopes({ roots, chat, storage, trusted, remote }, automatic = false) {
  if (!trusted || remote || !roots.length) throw new KnowledgeError("Open a trusted local workspace to use Project knowledge.");
  const listed = roots.map(local);
  const real = listed.map(canonical);
  // Do not create the database inside a workspace, even through a junction.
  local(storage);
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  const store = canonical(storage);
  if (real.some((root) => inside(root, store))) throw new KnowledgeError("Solder storage must be outside this workspace.");
  const project = chat.project ? local(chat.project) : "";
  const home = chat.home ? local(chat.home) : listed[0];
  const working = chat.folder ? local(path.resolve(home, chat.folder)) : project;
  let added = 0;
  const unavailable = "Open this chat's trusted project or working folder in this workspace first.";
  // The tools resolve relative paths against the first workspace folder
  // when projectKey matches. Don't bind a note to a different real home.
  if (chat.folder && !path.isAbsolute(chat.folder) && projectKey(home) === projectKey(listed[0]) &&
      canonical(home) !== real[0]) throw new KnowledgeError(unavailable);
  const owner = (/** @type {string} */ full) => {
    const root = listed.filter((r, i) => candidate(r, full) && inside(real[i], canonical(full))).sort((a, b) => b.length - a.length)[0];
    if (!root || !fs.statSync(full).isDirectory())
      throw new KnowledgeError(unavailable);
    return root;
  };
  if (project) {
    // A fresh list fails closed even when another window removed the list or it is unreadable.
    const item = new ProjectList(path.join(storage, "projects.json")).items.find((i) =>
      spelling(i.path) === spelling(project) && canonical(i.path) === canonical(project));
    if (!item || owner(project) !== owner(working) || !candidate(project, working)
        || !inside(canonical(project), canonical(working)) || !isProject(project)) throw new KnowledgeError(unavailable);
    added = item.added;
  } else if (!working && chat.home) owner(home);
  const workspace = working && !project ? owner(working) : "";
  const choices = project ? [project] : working ? [automatic ? working : workspace] : listed;
  return choices.map((folder) => {
    const root = canonical(folder);
    const stat = fs.statSync(root, { bigint: true });
    if (!stat.isDirectory()) throw new KnowledgeError(unavailable);
    const key = digest(JSON.stringify([!!project, root, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]));
    const nested = real.filter((r) => r !== root && inside(root, r));
    const binding = digest(JSON.stringify([chat.id, key, spelling(folder), listed.map(spelling), real, spelling(home), canonical(home),
      spelling(working), working && canonical(working), added, store]));
    return { root, folder, key, binding, nested };
  });
}

/** @param {Source} source */
function validSource(source) {
  const file = source?.file;
  return typeof file === "string" && file.length > 0 && file.length <= 1024 && !CONTROL.test(file)
    && !file.includes(":") && file.split(/[\\/]/).every((part) => part && part !== "." && part !== ".." && !/[. ]$/.test(part)
      && !/^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.npmrc|\.netrc|id_(rsa|ed25519)|credentials(?:\..*)?|.*\.(?:pem|key|pfx|p12))$/i.test(part))
    && Number.isSafeInteger(source.line) && source.line > 0 && source.line <= MAX_SOURCE + 1
    && typeof source.hash === "string" && /^[0-9a-f]{64}$/.test(source.hash);
}

/** A relative link and a fingerprint only. Recheck on open, refresh, attachment and send.
 * @param {Scope} scope @param {string} full @param {number} line @param {string[]} [dirty]
 * @param {string} [observed] Full document text seen by read_file. @returns {Source} */
function snapshot(scope, full, line, dirty = [], observed) {
  try {
    if (!candidate(scope.folder, local(full)) || canonical(scope.folder) !== scope.root) throw new KnowledgeError(UNSAFE);
    const resolved = canonical(full);
    const file = path.relative(scope.root, resolved);
    const source = { file, line, hash: "0".repeat(64) };
    if (!validSource(source) || !inside(scope.root, resolved) || spelling(path.relative(scope.folder, full)) !== spelling(file))
      throw new KnowledgeError(UNSAFE);
    let target = scope.root;
    for (const part of file.split(path.sep)) {
      target = path.join(target, part);
      if (fs.lstatSync(target).isSymbolicLink()) throw new KnowledgeError(UNSAFE);
    }
    if (scope.nested.some((r) => inside(r, target)) || resolved !== target || unsaved(target, dirty)) throw new KnowledgeError(UNSAFE);
    const before = fs.statSync(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_SOURCE) throw new KnowledgeError(UNSAFE);
    const fd = fs.openSync(target, "r");
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || canonical(full) !== target)
        throw new KnowledgeError(UNSAFE);
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
      const content = bytes.subarray(0, n);
      if (n !== Number(stat.size) || content.includes(0) || stat.mtimeNs !== fs.fstatSync(fd, { bigint: true }).mtimeNs)
        throw new KnowledgeError(UNSAFE);
      if (observed !== undefined) {
        // Compare the same bytes we fingerprint. Editors strip the BOM and
        // can normalize line endings, but any later byte change still matters.
        const disk = decodeText(content);
        if (disk === null || disk.includes("\uFFFD") ||
            disk.replace(/\r\n?/g, "\n") !== observed.replace(/\r\n?/g, "\n")) throw new KnowledgeError(UNSAFE);
      }
      return { file, line, hash: digest(content) };
    } finally { fs.closeSync(fd); }
  } catch { throw new KnowledgeError(UNSAFE); }
}

/** @param {string} target @param {string[]} dirty */
function unsaved(target, dirty) {
  return dirty.some((p) => {
    try { return canonical(p) === target; } catch { return p === target; }
  });
}

/** @param {Scope} scope @param {Source|null} source @param {string[]} [dirty] */
function freshness(scope, source, dirty = []) {
  if (!source) return "No source";
  if (validSource(source)) {
    try {
      const now = snapshot(scope, path.join(scope.folder, source.file), source.line);
      if (unsaved(path.join(scope.root, now.file), dirty)) return "Unsaved edits";
      return now.hash === source.hash ? "Unchanged" : "Changed";
    } catch { /* missing, unsaved, unreadable, or outside the scope */ }
  }
  return "Unavailable";
}

/** @param {Entry} entry */
function validate(entry) {
  if (!["Decision", "Finding"].includes(entry.kind) || (entry.source !== null && !validSource(entry.source)))
    throw new KnowledgeError("Invalid note or source.");
  const why = problem(entry.text);
  if (why) throw new KnowledgeError(why);
}

/** SQLite serializes writers across windows. Manual notes use one guarded statement.
 * Never keep a transaction or handle open while waiting for a person. */
class Knowledge {
  /** @param {string} storage */
  constructor(storage) { this.file = path.join(storage, "knowledge.sqlite"); }

  /** @template T @param {(db:import("node:sqlite").DatabaseSync)=>T} fn @returns {T} */
  withDB(fn) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new KnowledgeError("Unsafe project knowledge storage.");
      const db = new DatabaseSync(this.file);
      try {
        // An ordinary SQLite preview (including read_file) samples text columns.
        // Keep the body and source together in a BLOB. This is not encryption.
        db.exec("PRAGMA busy_timeout=150; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS notes (" +
          "scope TEXT, id TEXT, rev TEXT, updated INTEGER, data BLOB CHECK(length(data)<=24000), PRIMARY KEY(scope,id)) STRICT");
        return fn(db);
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError("Local project knowledge is busy or unavailable. Check SQLite support in VS Code and try again.");
    }
  }

  /** @param {Scope} scope */
  inspect(scope) {
    /** @type {Note[]} */
    const notes = [];
    /** @type {{id:string, rev:string|null}[]} */
    const damaged = [];
    // Converting a corrupt 64-bit timestamp to a JS number in SQLite would
    // throw before any other row reaches the per-note validation below.
    const rows = this.withDB((db) => db.prepare("SELECT id,rev,CAST(updated AS TEXT) AS stamp,data FROM notes WHERE scope=? ORDER BY updated DESC,id LIMIT ?")
      .all(scope.key, MAX_NOTES));
    for (const row of rows) {
      try {
        const updated = Number(row.stamp);
        if (typeof row.id !== "string" || typeof row.rev !== "string" || !Number.isSafeInteger(updated) ||
            updated <= 0 || !Number.isFinite(new Date(updated).getTime())) throw new KnowledgeError("Damaged project knowledge.");
        const data = Buffer.from(/** @type {Uint8Array} */ (row.data));
        if (!row.rev.endsWith("-" + digest(data))) throw new KnowledgeError("Damaged project knowledge. No notes were changed.");
        const entry = JSON.parse(data.toString("utf8"));
        validate(entry);
        notes.push({ ...entry, id: row.id, rev: row.rev, updated });
      } catch { damaged.push({ id: String(row.id), rev: row.rev === null ? null : String(row.rev) }); }
    }
    return { notes, damaged };
  }

  /** @param {Scope} scope */
  list(scope) { return this.inspect(scope).notes; }

  /** @param {Scope} scope @param {Pick<Note,"id"|"rev">} ref */
  read(scope, ref) {
    const { notes, damaged } = this.inspect(scope);
    if (damaged.some((n) => n.id === ref.id)) throw new KnowledgeError("Damaged project knowledge.");
    const note = notes.find((n) => n.id === ref.id && n.rev === ref.rev);
    if (!note) throw new KnowledgeError(CHANGED);
    return note;
  }

  /** @param {Scope} scope @param {Entry} entry @param {Note} [previous] @returns {Note} */
  save(scope, { kind, text, source }, previous) {
    const entry = { kind, text: text.trim(), source };
    validate(entry);
    const data = Buffer.from(JSON.stringify(entry));
    const id = previous?.id ?? crypto.randomUUID();
    const rev = crypto.randomUUID() + "-" + digest(data);
    const updated = Date.now();
    this.withDB((db) => {
      const result = previous
        ? db.prepare("UPDATE notes SET rev=?,updated=?,data=? WHERE scope=? AND id=? AND rev=?")
          .run(rev, updated, data, scope.key, id, previous.rev)
        : db.prepare("INSERT INTO notes SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM notes WHERE scope=?) < ?")
          .run(scope.key, id, rev, updated, data, scope.key, MAX_NOTES);
      if (!result.changes) throw new KnowledgeError(previous ? CHANGED : "This folder has 100 notes. Forget one to make room.");
    });
    return { ...entry, id, rev, updated };
  }

  /** @param {Scope} scope @param {{id:string, rev:string|null}} note */
  forget(scope, note) {
    this.withDB((db) => {
      if (!db.prepare("DELETE FROM notes WHERE scope=? AND id=? AND rev IS ?").run(scope.key, note.id, note.rev).changes)
        throw new KnowledgeError(CHANGED);
    });
  }
}

module.exports = { MAX_NOTES, digest, validate, Knowledge, KnowledgeError, scopes, snapshot, freshness, problem };
