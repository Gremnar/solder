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
const UNSAFE = "Choose a saved text file inside this folder (up to 2 MiB, no links or credential files).";
const UNRESOLVED = "Solder couldn't confirm this folder. Check access, reconnect the drive or open the share directly in desktop VS Code.";
const INACCESSIBLE = "Solder couldn't access";

/** Only these messages may reach the UI. Raw filesystem errors can contain private paths. */
class KnowledgeError extends Error {}

/** Use Explorer order, never a private folder name or a raw OS error.
 * @param {number} position @param {string} [reason] */
function unresolved(position, reason = "Windows couldn't confirm the location of") {
  return new KnowledgeError(position ? `${reason} workspace folder ${position} in VS Code Explorer. ` +
    "Check access to every workspace folder or open the one you need in a separate window." : UNRESOLVED);
}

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
  if (!path.isAbsolute(full) || /^[\\/]{2}/.test(full) || CONTROL.test(full) ||
      (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(full)))
    throw new KnowledgeError("Project knowledge needs a local folder.");
  return path.resolve(full);
}

/** Only ordinary server/share names. Normalize native UNC prefixes and the
 * server and share, never the case of the path within the share.
 * @param {string} full */
function sharePath(full) {
  if (process.platform !== "win32" || !full || CONTROL.test(full)) return "";
  const name = full.replaceAll("/", "\\").replace(/^(?:\\\\[?.]|\\\?\?)\\UNC\\/i, "\\\\");
  const m = /^\\\\([^\\/:?*"<>|@ ]+)\\([^\\/:?*"<>|]+)(\\[^:?*"<>|]*)?$/.exec(name);
  if (!m || /[. ]$/.test(m[1]) || /[. ]$/.test(m[2])) return "";
  return path.resolve("\\\\" + m[1].toLowerCase() + "\\" + m[2].toLowerCase() + (m[3] || ""));
}

/** A mapped DFS folder can fail native resolution below a known share.
 * Use a confirmed UNC ancestor plus plain directory entries only. Never
 * invent a target from a drive letter or open a server named by a link.
 * @param {string} full @param {string} boundary @param {number} position
 * @param {Map<string,string>} [targets] Already resolved in this scope check only. */
function canonical(full, boundary = "", position = 0, targets) {
  if (!boundary) {
    try { return local(fs.realpathSync.native(local(full))); }
    catch (error) {
      if (!position || error instanceof KnowledgeError) throw error;
      throw unresolved(position);
    }
  }
  let current = full, reason;
  try {
    for (;;) {
      let real = "", plainOnly = false;
      try { real = fs.realpathSync.native(current); }
      catch (error) {
        // A redirector can report a missing final name even on a readable share.
        // Still require a plain entry and a confirmed UNC ancestor.
        const code = /** @type {any} */ (error).code;
        plainOnly = ["ENOENT", "EACCES", "ENOSYS"].includes(code);
        if (plainOnly) {
          if (path.dirname(current) === current || !candidate(boundary, full)) break;
        } else if (!["EPERM", "EINVAL", "UNKNOWN", "ENOTSUP"].includes(code)) break;
      }
      const unc = sharePath(real);
      if (unc) return path.join(unc, path.relative(current, full));
      const drive = real.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
      if (/^[a-z]:\\/i.test(drive) && current === full && !sharePath(full)) return local(drive);
      let entry;
      try { entry = fs.lstatSync(current); }
      catch {
        if (current === full) reason = INACCESSIBLE;
        break;
      }
      if (entry.isSymbolicLink()) {
        if (plainOnly || !candidate(current, boundary)) break;
        const link = sharePath(fs.readlinkSync(current));
        if (link) return path.join(link, path.relative(current, full));
        break;
      }
      if (plainOnly && !entry.isDirectory() && !(current === full && entry.isFile())) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      const known = targets?.get(parent);
      if (known && sharePath(known)) return path.join(known, path.relative(parent, full));
      current = parent;
    }
  } catch { /* unavailable */ }
  throw unresolved(position, reason);
}

/** @param {string} storage */
function storagePath(storage) {
  try { return local(fs.realpathSync.native(local(storage))); }
  catch { throw new KnowledgeError("Project knowledge needs local Solder storage. Use a local VS Code desktop profile and folder."); }
}

/**
 * An unfocused multi-root chat must choose a root explicitly. Never substitute another
 * root on loss of a project, its trust, a working folder, or the chat's home.
 * @param {{roots:string[], chat:any, storage:string, trusted:boolean, remote:boolean, shares?:boolean}} env
 * @returns {Scope[]}
 */
function scopes({ roots, chat, storage, trusted, remote, shares = false }, automatic = false) {
  if (!trusted || remote || !roots.length) throw new KnowledgeError("Open a trusted folder in a local VS Code desktop window to use Project knowledge.");
  const workspacePath = (/** @type {string} */ full) => (shares && sharePath(full)) || local(full);
  const listed = roots.map(workspacePath);
  const position = (/** @type {string} */ full) => listed.length > 1 ? listed.indexOf(full) + 1 : 0;
  const unavailable = "Open this chat's trusted project or working folder in this workspace first.";
  // Resolve once per check. A saved home or project is not authority to probe another share.
  /** @type {Map<string,string>} */
  const targets = new Map();
  const resolve = (/** @type {string} */ full) => {
    const known = targets.get(full);
    if (known) return known;
    const boundary = listed.filter(r => candidate(r, full)).sort((a, b) => b.length - a.length)[0];
    if (!boundary && shares) throw new KnowledgeError(unavailable);
    const target = canonical(full, shares ? boundary : "", position(full), targets);
    targets.set(full, target);
    return target;
  };
  const real = listed.map(resolve);
  // Do not create the database inside a workspace, even through a junction.
  local(storage);
  if (!fs.lstatSync(storage, { throwIfNoEntry: false })) {
    storagePath(path.dirname(storage));
    fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  }
  const store = storagePath(storage);
  if (real.some((root) => inside(root, store))) throw new KnowledgeError("Solder storage must be outside this workspace.");
  const project = chat.project ? workspacePath(chat.project) : "";
  const home = chat.home ? workspacePath(chat.home) : listed[0];
  const working = chat.folder ? workspacePath(path.resolve(home, chat.folder)) : project;
  let added = 0;
  // The tools resolve relative paths against the first workspace folder
  // when projectKey matches. Don't bind a note to a different real home.
  if (chat.folder && !path.isAbsolute(chat.folder) && projectKey(home) === projectKey(listed[0]) &&
      resolve(home) !== real[0]) throw new KnowledgeError(unavailable);
  /** @type {Map<string,string[]>} */
  const ids = new Map();
  const identity = (/** @type {string} */ full) => {
    const known = ids.get(full);
    if (known) return known;
    let stat;
    try { stat = fs.statSync(full, { bigint: true }); }
    catch { throw unresolved(position(full), INACCESSIBLE); }
    if (!stat.isDirectory()) throw new KnowledgeError(unavailable);
    const target = resolve(full);
    const id = [target, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
    if (sharePath(target)) {
      if (!stat.ino) throw unresolved(position(full), "Windows didn't provide a directory ID for");
      // Keep distinct DFS namespaces separate even when referred to one backend.
      if (sharePath(full) && path.parse(full).root !== path.parse(target).root) id.push(full);
    }
    ids.set(full, id);
    return id;
  };
  const owner = (/** @type {string} */ full) => {
    const root = listed.filter((r, i) => candidate(r, full) && inside(real[i], resolve(full))).sort((a, b) => b.length - a.length)[0];
    if (!root) throw new KnowledgeError(unavailable);
    identity(full);
    return root;
  };
  if (project) {
    // A fresh list fails closed even when another window removed the list or it is unreadable.
    const item = new ProjectList(path.join(storage, "projects.json")).items.find((i) =>
      spelling(i.path) === spelling(project) && resolve(workspacePath(i.path)) === resolve(project));
    // The marker and its folder must use the same namespace even if only one has a native name.
    if (!item || owner(project) !== owner(working) || !candidate(project, working)
        || !inside(resolve(project), resolve(working)) || !isProject(project, sharePath(resolve(project)) ? resolve : undefined))
      throw new KnowledgeError(unavailable);
    added = item.added;
  } else if (!working && chat.home) owner(home);
  const workspace = working && !project ? owner(working) : "";
  const choices = project ? [project] : working ? [automatic ? working : workspace] : listed;
  return choices.map((folder) => {
    const root = resolve(folder);
    const key = digest(JSON.stringify([!!project, ...identity(folder)]));
    const nested = real.filter((r) => r !== root && inside(root, r));
    const workingTarget = working && resolve(working);
    const binding = digest(JSON.stringify([chat.id, key, spelling(folder), listed.map(spelling), real, spelling(home), resolve(home),
      spelling(working), sharePath(workingTarget) ? identity(working) : workingTarget, added, store]));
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
    const boundary = sharePath(scope.root) ? scope.folder : "";
    if (!candidate(scope.folder, (boundary && sharePath(full)) || local(full)) || canonical(scope.folder, boundary) !== scope.root) throw new KnowledgeError(UNSAFE);
    const resolved = canonical(full, boundary);
    const file = path.relative(scope.root, resolved);
    const source = { file, line, hash: "0".repeat(64) };
    if (!validSource(source) || !inside(scope.root, resolved) || spelling(path.relative(scope.folder, full)) !== spelling(file))
      throw new KnowledgeError(UNSAFE);
    let target = scope.folder;
    for (const part of file.split(path.sep)) {
      target = path.join(target, part);
      if (fs.lstatSync(target).isSymbolicLink()) throw new KnowledgeError(UNSAFE);
    }
    if (scope.nested.some((r) => inside(r, resolved)) || resolved !== path.join(scope.root, file) || unsaved(scope, file, dirty)) throw new KnowledgeError(UNSAFE);
    const before = fs.statSync(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_SOURCE) throw new KnowledgeError(UNSAFE);
    const fd = fs.openSync(target, "r");
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || canonical(target, boundary) !== resolved)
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

/** @param {Scope} scope @param {string} file @param {string[]} dirty */
function unsaved(scope, file, dirty) {
  const target = path.join(scope.root, file);
  return dirty.some((p) => {
    if (sharePath(scope.root)) {
      if (spelling(sharePath(p)) === spelling(target) || spelling(p) === spelling(path.join(scope.folder, file))) return true;
      if (sharePath(p) && !candidate(scope.folder, p)) return false;
    }
    try { return canonical(p, sharePath(scope.root) ? scope.folder : "") === target; } catch { return p === target; }
  });
}

/** @param {Scope} scope @param {Source|null} source @param {string[]} [dirty] */
function freshness(scope, source, dirty = []) {
  if (!source) return "No source";
  if (validSource(source)) {
    try {
      const now = snapshot(scope, path.join(scope.folder, source.file), source.line);
      if (unsaved(scope, now.file, dirty)) return "Unsaved edits";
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

  exists() {
    storagePath(path.dirname(this.file));
    return fs.existsSync(this.file);
  }

  /** @template T @param {(db:import("node:sqlite").DatabaseSync)=>T} fn @returns {T} */
  withDB(fn) {
    try {
      storagePath(path.dirname(this.file));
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

module.exports = { MAX_NOTES, digest, validate, Knowledge, KnowledgeError, scopes, snapshot, freshness, problem, sharePath };
