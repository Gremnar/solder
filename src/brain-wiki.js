// @ts-check
"use strict";
/**
 * Alloy 3.2.29 wire-compatible versioned Markdown wiki store for Solder's Brain.
 *
 * Layout under <brainFolder>:
 *   wiki/.alloy-wiki                 Sentinel file ("Versioned knowledge. Use Brain search.\n")
 *   wiki/index.md                    Derived catalog ("# Brain index")
 *   wiki/log.md                      Derived change log ("# Brain changes")
 *   wiki/<32-hex-id>/<08d>-<32-hex>.md  Immutable append-only Markdown revisions
 *   facts/*.md, sessions/*.md        Read-only legacy global pages (never modified in place)
 *
 * Windows cross-process safety:
 *   - Exclusive publish uses temp file + fsync + fs.linkSync (fails EEXIST) + unlink,
 *     falling back to fs.openSync(..., "wx") only on ENOSYS/EPERM/EXDEV.
 *   - Cross-process writer lock uses wiki/.alloy-write.tmp (ignored by Alloy's _managed())
 *     with stale-lock recovery and 15s polling, never extending/overwriting .alloy-wiki.
 *   - Zero workspace-folder or mapped-drive path verification: only validates <brainFolder>.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

const MARKER_FILE = ".alloy-wiki";
const MARKER_TEXT = "Versioned knowledge. Use Brain search.\n";
const MARKER_BYTES = Buffer.from(MARKER_TEXT, "utf8");
const WRITE_LOCK_FILE = ".alloy-write.tmp";

const MAX_BODY = 20_000;
const MAX_REVISION = 1_500_000;
const MAX_LEGACY_BYTES = 1_000_000;
const MAX_REVISION_NUMBER = 99_999_999;
const MAX_TITLE = 160;
const MAX_CATEGORY = 64;
const MAX_SUMMARY = 280;
const MAX_OWNER_TITLE = 160;
const MAX_SOURCES = 100;

const LOCK_TIMEOUT_MS = 15_000;
const LOCK_POLL_MS = 25;
const FOREIGN_STALE_LOCK_MS = 60_000;
const REPLACE_RETRIES = 10;

const ID_RE = /^[0-9a-f]{32}$/;
const REVISION_RE = /^[0-9]{8}-[0-9a-f]{32}$/;
const LINK_RE = /\[\[([^\[\]\n]{1,160})\]\]/g;
const PROTECTED_TOP_MD = /^aboutme.*\.md$/i;
const ACTIONS = new Set(["Created", "Updated", "Archived", "Restored", "Imported"]);
const SCOPES = new Set(["chat", "project", "global"]);

class BrainCancelledError extends Error {
  /** @param {string} [message] */
  constructor(message = "Brain operation cancelled.") {
    super(message);
    this.name = "BrainCancelledError";
  }
}

/** @param {string | Buffer} data */
function digest(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Count Unicode code points (matching Python `len(str)`). @param {unknown} text */
function codePointLen(text) {
  return Array.from(String(text ?? "")).length;
}

/** Collapse ASCII/Unicode whitespace like Python `" ".join(s.split())` and optionally clip by code points.
 * @param {unknown} text @param {number} [limit] */
function clean(text, limit = 0) {
  const joined = String(text ?? "").trim().split(/\s+/).filter(Boolean).join(" ");
  if (limit <= 0) return joined;
  const cps = Array.from(joined);
  return cps.length > limit ? cps.slice(0, limit).join("") : joined;
}

/** Unicode-aware casefold matching Python `.casefold()` for title uniqueness (including `ß` -> `ss`).
 * @param {string} text */
function casefold(text) {
  return String(text ?? "").replace(/[ßẞ]/g, "ss").toLowerCase();
}

/** @param {string} body */
function firstParagraph(body) {
  const stripped = String(body ?? "").replace(/\r\n?/g, "\n").trim();
  const para = stripped.split(/\n\s*\n/, 1)[0] || stripped;
  return clean(para.replace(/^[# ]+/, ""), MAX_SUMMARY);
}

/** UTC ISO-8601 timestamp with `+00:00` offset (preserving fractional seconds when requested).
 * @param {Date | number} [when] @param {{preserveMs?: boolean}} [opts] */
function isoTimestamp(when = Date.now(), opts = {}) {
  const d = when instanceof Date ? when : new Date(when);
  const iso = d.toISOString();
  if (opts.preserveMs) {
    return iso.replace(/\.000Z$/, "+00:00").replace(/Z$/, "+00:00");
  }
  return iso.replace(/\.\d{3}Z$/, "+00:00");
}

/** UTC ISO-8601 timestamp from BigInt nanoseconds rounded to nearest microsecond (6-digit precision when fractional),
 * matching Python `datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat()`.
 * @param {bigint} ns */
function isoTimestampNs(ns) {
  const totalUs = (ns >= 0n ? ns + 500n : ns - 500n) / 1000n;
  let sec = totalUs / 1_000_000n;
  let us = totalUs % 1_000_000n;
  if (us < 0n) { us += 1_000_000n; sec -= 1n; }
  const base = new Date(Number(sec) * 1000).toISOString().replace(/\.\d{3}Z$/, "");
  if (us === 0n) return `${base}+00:00`;
  return `${base}.${us.toString().padStart(6, "0")}+00:00`;
}

/** Check for lone UTF-16 surrogates (rejected by Python UTF-8 JSON encode). @param {string} text */
function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Validate an object recursively against non-finite numbers and lone surrogates. @param {unknown} val */
function validJsonValue(val) {
  if (val === null || typeof val === "boolean") return true;
  if (typeof val === "number") return Number.isFinite(val);
  if (typeof val === "string") return !hasLoneSurrogate(val);
  if (Array.isArray(val)) return val.every(validJsonValue);
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (hasLoneSurrogate(k) || !validJsonValue(v)) return false;
    }
    return true;
  }
  return false;
}

/** @param {string} p */
function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

/** @param {string} p */
function isRegularFile(p) {
  const st = lstatOrNull(p);
  return !!st && !st.isSymbolicLink() && st.isFile();
}

/** @param {string} p */
function isRegularDir(p) {
  const st = lstatOrNull(p);
  return !!st && !st.isSymbolicLink() && st.isDirectory();
}

/** Synchronous brief pause without spawning shells (used only inside short lock/rename retry loops).
 * @param {number} ms */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/** Compute deterministic Alloy revision ID `<08d>-<sha256(id+str(number))[:32]>`.
 * @param {string} pageId @param {number} number */
function revisionId(pageId, number) {
  if (!ID_RE.test(pageId)) throw new Error("Invalid page ID.");
  if (!Number.isInteger(number) || number < 1 || number > MAX_REVISION_NUMBER) {
    throw new Error("Revision number out of range.");
  }
  const suffix = digest(pageId + String(number)).slice(0, 32);
  return String(number).padStart(8, "0") + "-" + suffix;
}

/** Compute Alloy legacy page ID `sha256("legacy/" + sub + "/" + filename)[:32]`.
 * @param {"facts" | "sessions"} sub @param {string} filename */
function legacyId(sub, filename) {
  return digest("legacy/" + sub + "/" + filename).slice(0, 32);
}

/** Build a source provenance record matching Alloy's `knowledge.source()`.
 * @param {{chat_id?: string, message?: number, content?: string, title?: string, [k: string]: any}} entry */
function makeSource(entry) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(entry || {})) {
    if (k === "content" || v === undefined) continue;
    out[k] = v;
  }
  if (typeof entry?.content === "string") out.digest = digest(entry.content);
  return out;
}

/** Logical visibility predicate matching Alloy `knowledge.visible(item, chat_id, project_id)`.
 * @param {{scope: string, owner: string}} item @param {string} [chatId] @param {string} [projectId] */
function visible(item, chatId = "", projectId = "") {
  if (!item) return false;
  if (item.scope === "global") return true;
  if (item.scope === "project") return !!projectId && item.owner === projectId;
  if (item.scope === "chat") return !!chatId && item.owner === chatId;
  return false;
}

/** Strip foreign-chat provenance fields before presenting a record to the model.
 * @param {Record<string, any>} page @param {{chatId?: string, projectId?: string}} [context] */
function modelRecord(page, context = {}) {
  const activeChat = String(context.chatId || "");
  const out = { ...page };
  delete out.legacy_digest;
  delete out.path;
  delete out.current_revision;
  delete out.scope_conflict;
  delete out.is_conflict;
  const pageChat = typeof out.chat_id === "string" ? out.chat_id : "";
  if (pageChat && pageChat !== activeChat) {
    delete out.chat_id;
    delete out.message;
    delete out.project_id;
  }
  if (Array.isArray(out.sources)) {
    out.sources = out.sources
      .filter((ref) => ref && typeof ref === "object" && (!ref.chat_id || ref.chat_id === activeChat))
      .map((ref) => ({ ...ref }));
  }
  return out;
}

/** Check whether a path targets a top-level protected `aboutme*.md` or legacy `facts/`/`sessions/` file.
 * @param {string} brainFolder @param {string} targetPath */
function isProtectedPath(brainFolder, targetPath) {
  const root = path.resolve(brainFolder);
  const full = path.resolve(targetPath);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  if (parts.length === 1 && PROTECTED_TOP_MD.test(parts[0])) return true;
  if (parts.length >= 2 && (parts[0].toLowerCase() === "facts" || parts[0].toLowerCase() === "sessions")) return true;
  return false;
}

/** Extract `[[target]]` wikilink targets from Markdown body. @param {string} body @returns {string[]} */
function extractLinks(body) {
  /** @type {string[]} */
  const targets = [];
  const seen = new Set();
  for (const m of String(body ?? "").matchAll(LINK_RE)) {
    const raw = m[1].trim();
    if (!raw) continue;
    const key = casefold(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(raw);
  }
  return targets;
}

/** Check if a link from `source` to `target` respects Alloy's wikilink scope boundary.
 * @param {{scope: string, owner: string}} source @param {{scope: string, owner: string}} target
 * @param {{chatId?: string, projectId?: string}} [context] */
function linkAllowed(source, target, context = {}) {
  if (target.scope === "global") return true;
  if (source.scope === target.scope && source.owner === target.owner) return true;
  if (source.scope === "chat" && context.chatId && source.owner === context.chatId &&
      target.scope === "project" && context.projectId && target.owner === context.projectId) {
    return true;
  }
  return false;
}

/** Attach `links`, `missing`, and `backlinks` to a page given the list of active pages.
 * @param {Record<string, any>[]} allActive @param {Record<string, any>} page
 * @param {{chatId?: string, projectId?: string}} [context] */
function resolveLinks(allActive, page, context = {}) {
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const byScopeTitle = new Map();
  for (const p of allActive) {
    byId.set(p.id, p);
    byScopeTitle.set(`${p.scope}\0${p.owner}\0${casefold(p.title)}`, p);
  }

  /** @param {Record<string, any>} from @param {string} target */
  const lookup = (from, target) => {
    const folded = casefold(target);
    if (ID_RE.test(folded)) {
      const hit = byId.get(folded);
      return hit && linkAllowed(from, hit, context) ? hit : null;
    }
    const localHit = byScopeTitle.get(`${from.scope}\0${from.owner}\0${folded}`);
    if (localHit && linkAllowed(from, localHit, context)) return localHit;
    if (from.scope === "chat" && context.chatId && from.owner === context.chatId && context.projectId) {
      const projHit = byScopeTitle.get(`project\0${context.projectId}\0${folded}`);
      if (projHit && linkAllowed(from, projHit, context)) return projHit;
    }
    const globalHit = byScopeTitle.get(`global\0\0${folded}`);
    if (globalHit) return globalHit;
    return null;
  };

  /** @type {{id: string, title: string, scope: string}[]} */
  const links = [];
  /** @type {string[]} */
  const missing = [];
  const seenLinkIds = new Set();
  for (const raw of extractLinks(page.body)) {
    const hit = lookup(page, raw);
    if (hit) {
      if (hit.id !== page.id && !seenLinkIds.has(hit.id)) {
        seenLinkIds.add(hit.id);
        links.push({ id: hit.id, title: hit.title, scope: hit.scope });
      }
    } else {
      missing.push(raw);
    }
  }

  /** @type {{id: string, title: string, scope: string}[]} */
  const backlinks = [];
  for (const other of allActive) {
    if (other.id === page.id) continue;
    for (const raw of extractLinks(other.body)) {
      const hit = lookup(other, raw);
      if (hit && hit.id === page.id) {
        backlinks.push({ id: other.id, title: other.title, scope: other.scope });
        break;
      }
    }
  }

  return { links, missing, backlinks };
}

/** Serialize a page revision to Alloy's exact line-1 JSON comment wire format.
 * @param {Record<string, any>} page */
function serializeRevision(page) {
  /** @type {Record<string, any>} */
  const headerObj = {
    id: page.id,
    revision: page.revision,
    title: page.title,
    category: page.category,
    scope: page.scope,
    owner: page.owner,
    owner_title: page.owner_title ?? "",
    summary: page.summary,
    action: page.action,
    updated_at: page.updated_at,
    chat_id: page.chat_id ?? "",
    message: page.message ?? null,
    sources: Array.isArray(page.sources) ? page.sources : [],
  };
  if (page.action === "Restored" && page.restored_from) {
    headerObj.restored_from = page.restored_from;
  }
  if (!validJsonValue(headerObj) || typeof page.body !== "string" || hasLoneSurrogate(page.body)) {
    throw new Error("Invalid revision metadata or body.");
  }
  const body = page.body.replace(/\r\n?/g, "\n").trim();
  if (!body) throw new Error("Page body cannot be empty.");
  const header = JSON.stringify(headerObj).replaceAll("-->", "--\\u003e");
  const text = `<!-- alloy ${header} -->\n${body}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_REVISION) {
    throw new Error(`Revision exceeds ${MAX_REVISION} bytes.`);
  }
  return text;
}

/** Serialize a JSON string with Python `json.dumps(..., ensure_ascii=True)` escaping.
 * @param {string} text */
function pyJsonString(text) {
  return JSON.stringify(text).replace(/[^\x00-\x7f]/g, (ch) =>
    "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")
  );
}

/** Format quarantine recovery token matching Python `json.dumps(sorted(head_states), ensure_ascii=True)`.
 * @param {string} pageId @param {[string, number, bigint, bigint][]} headStates */
function recoveryToken(pageId, headStates) {
  const sorted = [...headStates].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const serialized = "[" + sorted.map(([name, size, mtimeNs, ctimeNs]) =>
    `[${pyJsonString(name)}, ${size}, ${mtimeNs.toString()}, ${ctimeNs.toString()}]`
  ).join(", ") + "]";
  return "recovery-" + digest(pageId + serialized);
}

/** Write UTF-8 LF text to a same-directory `.alloy-<rand>.tmp` file with fsync.
 * @param {string} dir @param {string} text */
function writeTemp(dir, text) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.alloy-${crypto.randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "wx");
  try {
    fs.writeFileSync(fd, Buffer.from(text, "utf8"));
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
  return tmp;
}

/** Publish a brand-new immutable file exclusively (never overwrites `dst`).
 * On Windows, Node's `fs.renameSync` overwrites existing files, so we use `fs.linkSync`
 * + `fs.unlinkSync`, falling back to `fs.openSync(dst, "wx")` only when hard links are unsupported.
 * @param {string} dst @param {string} text */
function publishNew(dst, text) {
  const dir = path.dirname(dst);
  const tmp = writeTemp(dir, text);
  try {
    try {
      fs.linkSync(tmp, dst);
      return;
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      if (code === "EEXIST") throw err;
      if (code === "ENOSYS" || code === "EPERM" || code === "EXDEV") {
        const fd = fs.openSync(dst, "wx");
        let ok = false;
        try {
          fs.writeFileSync(fd, Buffer.from(text, "utf8"));
          fs.fsyncSync(fd);
          ok = true;
        } finally {
          try { fs.closeSync(fd); } catch { /* ignore */ }
          if (!ok) {
            try { fs.unlinkSync(dst); } catch { /* best effort cleanup of partial file */ }
          }
        }
        return;
      }
      throw err;
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
  }
}

/** Atomically replace a derived file (`index.md` / `log.md`), retrying transient Windows locks.
 * @param {string} dst @param {string} text */
function atomicReplace(dst, text) {
  const tmp = writeTemp(path.dirname(dst), text);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, dst);
        return;
      } catch (err) {
        const code = /** @type {any} */ (err)?.code;
        if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < REPLACE_RETRIES) {
          sleepSync(LOCK_POLL_MS);
          continue;
        }
        throw err;
      }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
  }
}

/** Deduplicate and cap provenance sources to the most recent 100 entries.
 * @param {Record<string, any>[]} existing @param {Record<string, any>[]} added */
function mergeSources(existing, added) {
  /** @type {Record<string, any>[]} */
  const merged = [];
  const seen = new Set();
  for (const src of [...(existing || []), ...(added || [])]) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    const key = JSON.stringify(Object.keys(src).sort().map((k) => [k, src[k]]));
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(src);
  }
  return merged.slice(-MAX_SOURCES);
}

/** Read up to `maxBytes` from the start of a regular file. @param {string} file @param {number} maxBytes */
function readHeadBytes(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/** Check whether a PID is still alive on this host. @param {number} pid */
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {any} */ (err)?.code !== "ESRCH";
  }
}

class BrainWiki {
  /**
   * @param {string} brainFolder Root folder of the Brain (e.g. `<dataRoot>/brain` or shared folder).
   * @param {{writable?: boolean}} [options]
   */
  constructor(brainFolder, options = {}) {
    if (typeof brainFolder !== "string" || !brainFolder.trim()) {
      throw new Error("Brain folder path is required.");
    }
    this.root = path.resolve(brainFolder);
    this.wikiDir = path.join(this.root, "wiki");
    this.markerPath = path.join(this.wikiDir, MARKER_FILE);
    this.writable = options.writable !== false;
    /** @type {Map<string, string>} */
    this.issues = new Map();
    /** @type {string} */
    this.catalogError = "";
    this._lockDepth = 0;
  }

  /** Ensure README.md exists only if absent (never clobbers user edits or aboutme*.md). */
  setUp() {
    if (!this.writable) throw new Error("Brain is read-only.");
    fs.mkdirSync(this.root, { recursive: true });
    const readme = path.join(this.root, "README.md");
    if (!lstatOrNull(readme)) {
      try {
        publishNew(readme, "# Brain\n\nVersioned Markdown knowledge store shared with Solder and Alloy.\n");
      } catch (err) {
        if (/** @type {any} */ (err)?.code !== "EEXIST") throw err;
      }
    }
    this._managed(true);
  }

  /**
   * Exact Alloy 3.2.29 `Wiki._managed()` recognition and creation rules.
   * @param {boolean} [create]
   * @returns {string | null}
   */
  _managed(create = false) {
    if (isRegularFile(this.markerPath)) return this.markerPath;
    if (create && !this.writable) throw new Error("Brain is read-only.");
    if (!create && !isRegularDir(this.wikiDir)) return null;

    let evidence = false;
    let occupied = false;
    if (isRegularDir(this.wikiDir)) {
      const entries = fs.readdirSync(this.wikiDir, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name;
        const full = path.join(this.wikiDir, name);
        if (name.startsWith(".alloy-") && name.endsWith(".tmp")) continue;
        if (name.startsWith("tmp") && name.endsWith(".tmp") && isRegularFile(full)) {
          try {
            if (readHeadBytes(full, 100).equals(MARKER_BYTES)) continue;
          } catch { /* fall through to foreign check */ }
        }
        occupied = true;
        if (ID_RE.test(name) && isRegularDir(full)) {
          try {
            for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
              if (!sub.name.toLowerCase().endsWith(".md")) continue;
              const stem = sub.name.slice(0, -3);
              if (!REVISION_RE.test(stem)) continue;
              const parsed = this._readFile(path.join(full, sub.name), name, false);
              if (parsed) { evidence = true; break; }
            }
          } catch { /* unreadable page dir still allowed as 32-hex dir */ }
          continue;
        }
        if (name === "index.md" && isRegularFile(full)) {
          try {
            const firstLine = readHeadBytes(full, 32).toString("utf8").split(/\r?\n/, 1)[0].trim();
            if (firstLine === "# Brain index") continue;
          } catch { /* fall through */ }
        }
        if (name === "log.md" && isRegularFile(full)) {
          try {
            const firstLine = readHeadBytes(full, 32).toString("utf8").split(/\r?\n/, 1)[0].trim();
            if (firstLine === "# Brain changes") continue;
          } catch { /* fall through */ }
        }
        if (create) {
          throw new Error("The existing wiki folder is not managed by Alloy. Choose an empty Brain location.");
        }
        return null;
      }
    }

    if (evidence && !this.writable) return this.markerPath;
    if (evidence || (create && !occupied)) {
      fs.mkdirSync(this.wikiDir, { recursive: true });
      try {
        publishNew(this.markerPath, MARKER_TEXT);
      } catch (err) {
        if (/** @type {any} */ (err)?.code !== "EEXIST" || !isRegularFile(this.markerPath)) throw err;
      }
      return this.markerPath;
    }
    return null;
  }

  /**
   * Cross-process advisory writer lock using `wiki/.alloy-write.tmp` (ignored by Alloy's `_managed()`).
   * Never extends or overwrites `.alloy-wiki`. Respects `signal` cancellation and polls up to 15s.
   * @template T @param {() => T} fn @param {{signal?: AbortSignal}} [opts] @returns {T}
   */
  _withWriteLock(fn, opts = {}) {
    if (!this.writable) throw new Error("Brain is read-only.");
    if (opts.signal?.aborted) throw new BrainCancelledError();
    if (this._lockDepth > 0) {
      this._lockDepth++;
      try { return fn(); } finally { this._lockDepth--; }
    }
    this._managed(true);
    const lockPath = path.join(this.wikiDir, WRITE_LOCK_FILE);
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    const token = crypto.randomBytes(8).toString("hex");
    const host = os.hostname();
    const payload = JSON.stringify({ pid: process.pid, host, at: Date.now(), token });

    let acquired = false;
    while (!acquired) {
      if (opts.signal?.aborted) throw new BrainCancelledError();
      if (Date.now() >= deadline) {
        throw new Error("The Brain is busy. Retry the save shortly.");
      }
      try {
        const fd = fs.openSync(lockPath, "wx");
        try {
          fs.writeFileSync(fd, payload, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
      } catch (err) {
        const code = /** @type {any} */ (err)?.code;
        // Fail fast on permission/read-only/missing errors instead of looping.
        if (code !== "EEXIST" && code !== "EBUSY") throw err;
        // Stale-lock recovery: never reclaim a live same-PID lock; check PID liveness only on the same host.
        let retriedUnlink = false;
        try {
          const st = fs.statSync(lockPath);
          const age = Date.now() - st.mtimeMs;
          let info = null;
          try { info = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { info = null; }
          const sameHost = !!(info && typeof info.host === "string" && info.host === host);
          const sameProcess = sameHost && typeof info.pid === "number" && info.pid === process.pid;
          let stale = false;
          if (!sameProcess) {
            if (sameHost && typeof info.pid === "number" && age > 1_000) {
              stale = !pidAlive(info.pid);
            } else if (age >= FOREIGN_STALE_LOCK_MS) {
              stale = true;
            }
          }
          if (stale) {
            try { fs.unlinkSync(lockPath); retriedUnlink = true; } catch { /* raced with another process */ }
          }
        } catch (statErr) {
          const sc = /** @type {any} */ (statErr)?.code;
          if (sc === "ENOENT") retriedUnlink = true;
        }
        if (Date.now() >= deadline) {
          throw new Error("The Brain is busy. Retry the save shortly.");
        }
        if (retriedUnlink) continue;
        sleepSync(Math.min(LOCK_POLL_MS, Math.max(1, deadline - Date.now())));
      }
    }

    this._lockDepth++;
    try {
      return fn();
    } finally {
      this._lockDepth--;
      try {
        // Verify we still own the lock file before deleting it
        const current = fs.readFileSync(lockPath, "utf8");
        if (current.includes(token)) fs.unlinkSync(lockPath);
      } catch { /* best effort */ }
    }
  }

  /**
   * Parse and validate a single revision file on disk.
   * @param {string} filePath @param {string} folderId @param {boolean} [recordIssues]
   * @returns {Record<string, any> | null}
   */
  _readFile(filePath, folderId, recordIssues = true) {
    const st = lstatOrNull(filePath);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_REVISION) {
      if (recordIssues) this.issues.set(filePath, "Unreadable or oversized revision file.");
      return null;
    }
    let raw;
    try {
      raw = UTF8_FATAL.decode(fs.readFileSync(filePath));
    } catch {
      if (recordIssues) this.issues.set(filePath, "Unreadable or invalid UTF-8 revision file.");
      return null;
    }
    if (hasLoneSurrogate(raw)) {
      if (recordIssues) this.issues.set(filePath, "Damaged revision encoding.");
      return null;
    }
    const normalized = raw.replace(/\r\n?/g, "\n");
    const nl = normalized.indexOf("\n");
    if (nl < 0) {
      if (recordIssues) this.issues.set(filePath, "Damaged revision header.");
      return null;
    }
    const headerLine = normalized.slice(0, nl);
    const body = normalized.slice(nl + 1).trim();
    if (!headerLine.startsWith("<!-- alloy ") || !headerLine.endsWith(" -->") || !body) {
      if (recordIssues) this.issues.set(filePath, "Damaged revision header or empty body.");
      return null;
    }
    let meta;
    try {
      meta = JSON.parse(headerLine.slice(11, -4));
    } catch {
      if (recordIssues) this.issues.set(filePath, "Damaged revision JSON header.");
      return null;
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta) || !validJsonValue(meta)) {
      if (recordIssues) this.issues.set(filePath, "Invalid revision header.");
      return null;
    }
    const name = path.basename(filePath);
    const stem = name.slice(0, -path.extname(name).length);
    if (typeof meta.id !== "string" || meta.id !== folderId || !ID_RE.test(meta.id)) return null;
    if (typeof meta.revision !== "string" || !REVISION_RE.test(meta.revision) || !stem.startsWith(meta.revision)) return null;
    if (typeof meta.title !== "string" || !meta.title.trim()) return null;
    if (typeof meta.category !== "string") return null;
    if (typeof meta.scope !== "string" || !SCOPES.has(meta.scope)) return null;
    if (typeof meta.owner !== "string" || (meta.scope === "global") !== (meta.owner === "")) return null;
    if (meta.owner_title !== undefined && typeof meta.owner_title !== "string") return null;
    if (typeof meta.summary !== "string") return null;
    if (typeof meta.action !== "string" || !ACTIONS.has(meta.action)) return null;
    if (typeof meta.updated_at !== "string") return null;
    if (meta.chat_id !== undefined && typeof meta.chat_id !== "string") return null;
    if (meta.message !== undefined && meta.message !== null && (!Number.isInteger(meta.message))) return null;
    if (!Array.isArray(meta.sources) || !meta.sources.every((s) => s && typeof s === "object" && !Array.isArray(s))) return null;

    /** @type {Record<string, any>} */
    const page = {
      id: meta.id,
      revision: meta.revision,
      title: meta.title,
      category: meta.category,
      scope: meta.scope,
      owner: meta.owner,
      owner_title: meta.owner_title ?? "",
      summary: meta.summary,
      action: meta.action,
      updated_at: meta.updated_at,
      chat_id: meta.chat_id ?? "",
      message: meta.message ?? null,
      sources: meta.sources,
      body,
      path: filePath,
    };
    if (meta.restored_from !== undefined) page.restored_from = meta.restored_from;
    if (meta.action === "Imported") page.legacy_digest = digest(body);

    if (stem !== meta.revision) {
      page.revision = "conflict-" + digest(folderId + "/" + name);
      page.is_conflict = true;
      if (recordIssues) {
        this.issues.set(filePath, "Conflicting revision. Inspect and restore from Timeline.");
      }
    }
    return page;
  }

  /**
   * Scan all revisions inside a managed page directory (`wiki/<32-hex-id>`).
   * Implements head selection, sync-conflict detection, colliding-head quarantine, and damaged-head refusal.
   * @param {string} folderPath @param {string} folderId
   */
  _scanFolder(folderPath, folderId) {
    /** @type {{name: string, full: string, seq: number, stat: fs.BigIntStats}[]} */
    const candidates = [];
    let entries;
    try {
      entries = fs.readdirSync(folderPath, { withFileTypes: true });
    } catch {
      return { current: null, revisions: [], highest: 0, recovery: "", scopeConflict: false };
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.length < 11 || !/^[0-9]{8}/.test(name) || !name.toLowerCase().endsWith(".md")) continue;
      const full = path.join(folderPath, name);
      const lst = lstatOrNull(full);
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
      const stat = fs.statSync(full, { bigint: true });
      candidates.push({ name, full, seq: Number(name.slice(0, 8)), stat });
    }
    if (!candidates.length) {
      return { current: null, revisions: [], highest: 0, recovery: "", scopeConflict: false };
    }
    let highest = 0;
    for (const c of candidates) if (c.seq > highest) highest = c.seq;
    const headCandidates = candidates.filter((c) => c.seq === highest);
    const heads = headCandidates.length;

    /** @type {Record<string, any>[]} */
    const revisions = [];
    /** @type {Record<string, any> | null} */
    let current = null;
    const scopesSeen = new Set();

    candidates.sort((a, b) => (a.seq - b.seq) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const c of candidates) {
      const parsed = this._readFile(c.full, folderId, true);
      if (!parsed) continue;
      scopesSeen.add(`${parsed.scope}\0${parsed.owner}`);
      revisions.push(parsed);
      if (heads === 1 && c.seq === highest && !parsed.is_conflict) {
        current = parsed;
      }
    }

    if (heads > 1) {
      this.issues.set(folderPath, "Conflicting latest revisions. Inspect and restore from Timeline.");
      current = null;
    }

    const recovery = current
      ? current.revision
      : recoveryToken(
        folderId,
        headCandidates.map((c) => [
          c.name,
          Number(c.stat.size),
          c.stat.mtimeNs,
          process.platform === "win32" ? c.stat.birthtimeNs : c.stat.ctimeNs,
        ])
      );

    return {
      current,
      revisions,
      highest,
      recovery,
      scopeConflict: scopesSeen.size > 1,
    };
  }

  /** Read a single legacy `facts/*.md` or `sessions/*.md` file (read-only).
   * @param {"facts" | "sessions"} sub @param {string} filename @param {string} full @param {boolean} [recordIssues] */
  _readLegacyFile(sub, filename, full, recordIssues = true) {
    let st;
    try { st = fs.lstatSync(full, { bigint: true }); } catch { return null; }
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (Number(st.size) > MAX_LEGACY_BYTES) {
      if (recordIssues) this.issues.set(full, `Legacy Markdown file exceeds ${MAX_LEGACY_BYTES} bytes.`);
      return null;
    }
    let raw;
    try {
      raw = fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "");
    } catch {
      if (recordIssues) this.issues.set(full, "Unreadable legacy Markdown file.");
      return null;
    }
    const body = raw.replace(/\r\n?/g, "\n").trim();
    if (!body) return null;
    const stem = filename.slice(0, -path.extname(filename).length);
    const firstLine = body.split("\n", 1)[0];
    const title = clean(firstLine.startsWith("#") ? firstLine.replace(/^[# ]+/, "") : stem, MAX_TITLE) || clean(stem, MAX_TITLE);
    const id = legacyId(sub, filename);
    const category = sub === "facts" ? "Facts" : "Sessions";
    return {
      id,
      revision: "legacy",
      title,
      category,
      scope: "global",
      owner: "",
      owner_title: "",
      summary: clean(body.slice(0, 180).replace(/^[# ]+/, ""), MAX_SUMMARY),
      action: "Imported",
      updated_at: isoTimestampNs(st.mtimeNs),
      chat_id: "",
      message: null,
      sources: [{ title: full }],
      body,
      path: full,
      legacy_digest: digest(body),
    };
  }

  /**
   * Read legacy `facts/*.md` and `sessions/*.md` pages (read-only, never modified in place).
   * @returns {Map<string, Record<string, any>>}
   */
  _legacy() {
    /** @type {Map<string, Record<string, any>>} */
    const out = new Map();
    for (const sub of /** @type {("facts" | "sessions")[]} */ (["facts", "sessions"])) {
      const dir = path.join(this.root, sub);
      if (!isRegularDir(dir)) continue;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        const page = this._readLegacyFile(sub, entry.name, path.join(dir, entry.name), true);
        if (page) out.set(page.id, page);
      }
    }
    return out;
  }

  /**
   * Returns true if a legacy note `<brainFolder>/{facts,sessions}/*.md` already has a managed wiki revision.
   * Fails closed (`true`) on OS error, matching Alloy's `Wiki.superseded_note()`.
   * @param {string} notePath
   */
  supersededNote(notePath) {
    try {
      const full = path.resolve(notePath);
      const rel = path.relative(this.root, full);
      const parts = rel.split(path.sep);
      if (parts.length !== 2) return false;
      const sub = parts[0].toLowerCase();
      if (sub !== "facts" && sub !== "sessions") return false;
      if (!parts[1].toLowerCase().endsWith(".md")) return false;
      const id = legacyId(/** @type {"facts" | "sessions"} */ (sub), parts[1]);
      const folder = path.join(this.wikiDir, id);
      if (!isRegularDir(folder)) return false;
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.name.length >= 11 && /^[0-9]{8}/.test(entry.name) && entry.name.toLowerCase().endsWith(".md")) {
          return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Targeted head-only lookup for specific page IDs (used by pre-request revalidation).
   * Performs 0 filesystem calls when `ids` is empty and reads ONLY the highest-sequence head file
   * of each requested managed page (never parsing historical revisions or scanning unrelated pages).
   * @param {Iterable<string>} ids @param {{chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   * @returns {Map<string, Record<string, any>>}
   */
  headsForIds(ids, opts = {}) {
    /** @type {Map<string, Record<string, any>>} */
    const out = new Map();
    const list = [...new Set(ids)].filter((id) => typeof id === "string" && ID_RE.test(id));
    if (!list.length) return out;

    /** @type {Set<string>} */
    const maybeLegacy = new Set();
    for (const id of list) {
      const folderPath = path.join(this.wikiDir, id);
      if (!isRegularDir(folderPath)) {
        maybeLegacy.add(id);
        continue;
      }
      let entries;
      try { entries = fs.readdirSync(folderPath, { withFileTypes: true }); } catch { continue; }
      // Find highest numeric prefix strictly from regular-file Dirent names FIRST (zero lstat/read on older revisions or stray subdirs).
      let highest = -1;
      /** @type {string[]} */
      let highestNames = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (name.length < 11 || !/^[0-9]{8}/.test(name) || !name.toLowerCase().endsWith(".md")) continue;
        const seq = Number(name.slice(0, 8));
        if (seq < highest) continue;
        if (seq > highest) {
          highest = seq;
          highestNames = [name];
        } else {
          highestNames.push(name);
        }
      }
      if (highestNames.length !== 1) continue;
      const head = this._readFile(path.join(folderPath, highestNames[0]), id, false);
      if (!head || head.is_conflict || head.action === "Archived") continue;
      if (!opts.allScopes && !visible(head, opts.chatId, opts.projectId)) continue;
      out.set(id, head);
    }

    if (maybeLegacy.size) {
      // Match requested legacy IDs by filename hash FIRST, then read ONLY the exact matching file(s).
      for (const sub of /** @type {("facts" | "sessions")[]} */ (["facts", "sessions"])) {
        if (!maybeLegacy.size) break;
        const dir = path.join(this.root, sub);
        if (!isRegularDir(dir)) continue;
        let names;
        try { names = fs.readdirSync(dir); } catch { continue; }
        for (const name of names) {
          if (!name.toLowerCase().endsWith(".md")) continue;
          const id = legacyId(sub, name);
          if (!maybeLegacy.has(id)) continue;
          maybeLegacy.delete(id);
          const leg = this._readLegacyFile(sub, name, path.join(dir, name), false);
          if (!leg) continue;
          if (!opts.allScopes && !visible(leg, opts.chatId, opts.projectId)) continue;
          out.set(id, leg);
          if (!maybeLegacy.size) break;
        }
      }
    }
    return out;
  }

  /** Scan all managed wiki folders + legacy notes and detect post-import legacy drift. */
  _scanAll() {
    this.issues.clear();
    const legacy = this._legacy();
    /** @type {Map<string, ReturnType<BrainWiki["_scanFolder"]>>} */
    const managed = new Map();
    if (this._managed(false) && isRegularDir(this.wikiDir)) {
      for (const entry of fs.readdirSync(this.wikiDir, { withFileTypes: true })) {
        if (!ID_RE.test(entry.name)) continue;
        const folderPath = path.join(this.wikiDir, entry.name);
        if (!isRegularDir(folderPath)) continue;
        const scan = this._scanFolder(folderPath, entry.name);
        managed.set(entry.name, scan);
        // Post-import drift check against untouched legacy Markdown
        const leg = legacy.get(entry.name);
        if (leg && scan.revisions.length) {
          const imported = scan.revisions.find((r) => r.action === "Imported");
          if (imported && imported.legacy_digest && imported.legacy_digest !== leg.legacy_digest) {
            this.issues.set(folderPath, "The legacy Markdown changed after import. Review both copies.");
          }
        }
      }
    }
    return { managed, legacy };
  }

  /**
   * List active (non-Archived, non-quarantined) pages.
   * @param {{chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   * @returns {Record<string, any>[]}
   */
  pages(opts = {}) {
    const { managed, legacy } = this._scanAll();
    /** @type {Record<string, any>[]} */
    const out = [];
    for (const scan of managed.values()) {
      if (scan.current && scan.current.action !== "Archived") {
        if (opts.allScopes || visible(scan.current, opts.chatId, opts.projectId)) {
          out.push(scan.current);
        }
      }
    }
    for (const [id, leg] of legacy.entries()) {
      if (managed.has(id)) continue;
      if (opts.allScopes || visible(leg, opts.chatId, opts.projectId)) {
        out.push(leg);
      }
    }
    return out;
  }

  /**
   * Read a page (live head or specific revision), attaching `links`, `missing`, `backlinks`.
   * @param {string} id
   * @param {{revision?: string, chatId?: string, projectId?: string, allScopes?: boolean, withCurrent?: boolean}} [opts]
   */
  read(id, opts = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    const { managed, legacy } = this._scanAll();
    const scan = managed.get(id);
    /** @type {Record<string, any> | null} */
    let page = null;
    let currentRevision = "";
    let scopeConflict = false;

    if (scan) {
      currentRevision = scan.recovery;
      scopeConflict = scan.scopeConflict;
      if (opts.revision) {
        page = scan.revisions.find((r) => r.revision === opts.revision) || null;
      } else if (scan.current && (opts.allScopes || scan.current.action !== "Archived")) {
        page = scan.current;
      }
    } else if (legacy.has(id)) {
      const leg = legacy.get(id);
      if (!opts.revision || opts.revision === "legacy") {
        page = leg || null;
        currentRevision = "legacy";
      }
    }

    if (!page) return null;
    if (!opts.allScopes && !visible(page, opts.chatId, opts.projectId)) return null;

    // Collect active visible pages for wikilink resolution
    /** @type {Record<string, any>[]} */
    const active = [];
    for (const s of managed.values()) {
      if (s.current && s.current.action !== "Archived") {
        if (opts.allScopes || visible(s.current, opts.chatId, opts.projectId)) active.push(s.current);
      }
    }
    for (const [legId, leg] of legacy.entries()) {
      if (!managed.has(legId) && (opts.allScopes || visible(leg, opts.chatId, opts.projectId))) active.push(leg);
    }

    const linkInfo = resolveLinks(active, page, { chatId: opts.chatId, projectId: opts.projectId });
    const result = { ...page, ...linkInfo };
    if (opts.withCurrent) {
      result.current_revision = currentRevision;
      result.scope_conflict = scopeConflict;
    }
    return result;
  }

  /**
   * Return full timeline history across all pages (or one page ID), including Archived and Conflict copies.
   * @param {{id?: string, chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   */
  history(opts = {}) {
    const { managed, legacy } = this._scanAll();
    /** @type {Record<string, any>[]} */
    const rows = [];
    const filterId = opts.id || "";
    for (const [id, scan] of managed.entries()) {
      if (filterId && id !== filterId) continue;
      for (const rev of scan.revisions) {
        if (!opts.allScopes && !visible(rev, opts.chatId, opts.projectId)) continue;
        rows.push({
          ...rev,
          action: rev.is_conflict ? `Conflict · ${rev.action}` : rev.action,
          current_revision: scan.recovery,
          quarantined: !scan.current && scan.revisions.length > 0,
        });
      }
    }
    for (const [id, leg] of legacy.entries()) {
      if (managed.has(id)) continue;
      if (filterId && id !== filterId) continue;
      if (!opts.allScopes && !visible(leg, opts.chatId, opts.projectId)) continue;
      rows.push({ ...leg, current_revision: "legacy", quarantined: false });
    }
    rows.sort((a, b) => (b.updated_at < a.updated_at ? -1 : b.updated_at > a.updated_at ? 1 : b.revision.localeCompare(a.revision)));
    return rows;
  }

  /**
   * Save (create, update, or archive) a page under the cross-process write lock.
   * @param {{
   *   id?: string, revision?: string, expected?: string, title?: string, body?: string,
   *   category?: string, scope?: string, owner?: string, owner_title?: string, summary?: string,
   *   action?: "Archived" | "", chatId?: string, projectId?: string, sources?: Record<string, any>[],
   *   enforceScope?: boolean, onBeforeCommit?: (info: {pageId: string, expected: string, nextRevision: string, scope: string, owner: string}) => void,
   *   onCommitError?: (err: unknown) => void, signal?: AbortSignal
   * }} input
   */
  save(input) {
    return this._withWriteLock(() => {
      const { managed, legacy } = this._scanAll();
      const actionOverride = input.action || "";
      if (actionOverride && actionOverride !== "Archived") {
        throw new Error(`Unsupported save action: ${actionOverride}`);
      }
      const expected = input.expected ?? input.revision ?? "";
      const isExisting = !!input.id;
      const pageId = isExisting ? String(input.id) : crypto.randomUUID().replace(/-/g, "");
      if (!ID_RE.test(pageId)) throw new Error("Invalid page ID.");

      const existingScan = managed.get(pageId);
      const existingLegacy = !existingScan ? legacy.get(pageId) : undefined;

      /** @type {Record<string, any> | null} */
      let old = null;
      let highest = 0;
      let importingLegacy = false;

      if (isExisting) {
        if (existingScan) {
          if (!existingScan.current) {
            throw new Error("This page has a conflicting or damaged latest revision. Restore it from Timeline.");
          }
          if (existingScan.current.action === "Archived") {
            throw new Error("This page is archived. Restore it from Timeline before editing.");
          }
          old = existingScan.current;
          highest = existingScan.highest;
        } else if (existingLegacy) {
          old = existingLegacy;
          highest = 0;
          importingLegacy = true;
        } else {
          throw new Error("Page not found.");
        }
        // Enforce logical scope visibility inside the write lock for model mutations.
        if (input.enforceScope && !visible(old, input.chatId, input.projectId)) {
          throw new Error("Page not found.");
        }
        if (expected && expected !== old.revision) {
          throw new Error("The page changed. Read it again before editing.");
        }
        if (!expected) {
          throw new Error("Expected revision is required when updating or archiving an existing page.");
        }
      }

      // Resolve scope and owner
      let scope = "";
      let owner = "";
      let ownerTitle = "";
      if (old) {
        if (input.scope && input.scope !== old.scope) {
          throw new Error("Cannot change a page's scope on update.");
        }
        scope = old.scope;
        owner = old.owner;
        ownerTitle = clean(old.owner_title || input.owner_title || "", MAX_OWNER_TITLE);
      } else {
        scope = input.scope || (input.projectId ? "project" : "global");
        if (!SCOPES.has(scope)) throw new Error(`Invalid scope: ${scope}`);
        if (scope === "global") {
          owner = "";
          ownerTitle = "";
        } else if (scope === "project") {
          owner = String(input.owner ?? input.projectId ?? "");
          if (!owner) throw new Error("Project scope requires a project owner ID.");
          ownerTitle = clean(input.owner_title || "", MAX_OWNER_TITLE);
        } else {
          owner = String(input.owner ?? input.chatId ?? "");
          if (!owner) throw new Error("Chat scope requires a chat owner ID.");
          ownerTitle = clean(input.owner_title || "", MAX_OWNER_TITLE);
        }
      }

      const title = actionOverride === "Archived"
        ? old.title
        : clean(input.title ?? old?.title ?? "", MAX_TITLE);
      if (!title) throw new Error("Page title is required.");

      const body = actionOverride === "Archived"
        ? old.body
        : String(input.body ?? "").replace(/\r\n?/g, "\n").trim();
      if (!body) throw new Error("Page body cannot be empty.");
      if (!actionOverride && codePointLen(body) > MAX_BODY) {
        throw new Error(`Page body exceeds ${MAX_BODY} characters.`);
      }

      // Casefold-unique active titles per (scope, owner)
      if (actionOverride !== "Archived") {
        const folded = casefold(title);
        for (const [otherId, scan] of managed.entries()) {
          if (otherId === pageId || !scan.current || scan.current.action === "Archived") continue;
          if (scan.current.scope === scope && scan.current.owner === owner && casefold(scan.current.title) === folded) {
            throw new Error("A page with that title already exists. Read and update it.");
          }
        }
        for (const [legId, leg] of legacy.entries()) {
          if (legId === pageId || managed.has(legId)) continue;
          if (leg.scope === scope && leg.owner === owner && casefold(leg.title) === folded) {
            throw new Error("A page with that title already exists. Read and update it.");
          }
        }
      }

      const category = clean(input.category || old?.category || "Knowledge", MAX_CATEGORY) || "Knowledge";
      const summary = clean(input.summary || (actionOverride === "Archived" ? old.summary : firstParagraph(body)), MAX_SUMMARY);
      const addedSources = Array.isArray(input.sources) ? input.sources : [];
      const sources = mergeSources(old?.sources || [], addedSources);
      const origin = addedSources.length ? addedSources[addedSources.length - 1] : null;
      const chatId = typeof origin?.chat_id === "string" ? origin.chat_id : (input.chatId || "");
      const message = Number.isInteger(origin?.message) ? origin.message : null;
      const now = isoTimestamp();

      const nextNum = (importingLegacy ? 1 : highest) + 1;
      const rev = revisionId(pageId, nextNum);

      // Run optional caller hook inside the write lock immediately before publishing (e.g. consent/commit reservation).
      if (typeof input.onBeforeCommit === "function") {
        input.onBeforeCommit({ pageId, expected: old?.revision || "", nextRevision: rev, scope, owner });
      }

      const folder = path.join(this.wikiDir, pageId);
      /** @type {Record<string, any>[]} */
      const written = [];

      // Legacy first edit writes 00000001 (Imported) + 00000002 (Updated/Archived)
      if (importingLegacy && existingLegacy) {
        const impRev = revisionId(pageId, 1);
        const importedPage = {
          id: pageId,
          revision: impRev,
          title: existingLegacy.title,
          category: existingLegacy.category,
          scope: "global",
          owner: "",
          owner_title: "",
          summary: existingLegacy.summary,
          action: "Imported",
          updated_at: existingLegacy.updated_at,
          chat_id: "",
          message: null,
          sources: existingLegacy.sources,
          body: existingLegacy.body,
        };
        const impText = serializeRevision(importedPage);
        try {
          publishNew(path.join(folder, impRev + ".md"), impText);
        } catch (err) {
          input.onCommitError?.(err);
          if (/** @type {any} */ (err)?.code === "EEXIST") {
            throw new Error("The page changed. Read it again before editing.");
          }
          throw err;
        }
        written.push(importedPage);
      }

      const action = actionOverride || (old ? "Updated" : "Created");
      const newPage = {
        id: pageId,
        revision: rev,
        title,
        category,
        scope,
        owner,
        owner_title: ownerTitle,
        summary,
        action,
        updated_at: now,
        chat_id: chatId,
        message,
        sources,
        body,
      };
      const text = serializeRevision(newPage);
      try {
        publishNew(path.join(folder, rev + ".md"), text);
      } catch (err) {
        input.onCommitError?.(err);
        if (/** @type {any} */ (err)?.code === "EEXIST") {
          throw new Error("The page changed. Read it again before editing.");
        }
        throw err;
      }
      written.push(newPage);
      input.onAfterPublish?.({ page: newPage });

      // Update catalogs (commit point was publishNew; catalog failure does not roll back revision)
      try {
        this._updateCatalogs(written);
      } catch (err) {
        this.catalogError = String(/** @type {any} */ (err)?.message || err);
      }
      return newPage;
    }, { signal: input.signal });
  }

  /**
   * Soft-delete a page by appending an `Archived` revision.
   * @param {string} id @param {string} revision
   * @param {{chatId?: string, projectId?: string, sources?: Record<string, any>[], enforceScope?: boolean, onBeforeCommit?: any, onAfterPublish?: any, onCommitError?: any, signal?: AbortSignal}} [opts]
   */
  archive(id, revision, opts = {}) {
    return this.save({
      id,
      expected: revision,
      action: "Archived",
      chatId: opts.chatId,
      projectId: opts.projectId,
      sources: opts.sources,
      enforceScope: opts.enforceScope,
      onBeforeCommit: opts.onBeforeCommit,
      onAfterPublish: opts.onAfterPublish,
      onCommitError: opts.onCommitError,
      signal: opts.signal,
    });
  }

  /**
   * Timeline restore: appends a new `Restored` revision at `highest + 1` from any prior or conflict revision.
   * Performs ONE single scan inside the write lock for both `expected` verification and `highest + 1` numbering.
   * @param {string} id @param {string} revision
   * @param {{title?: string, expected?: string, signal?: AbortSignal}} [opts]
   */
  restore(id, revision, opts = {}) {
    return this._withWriteLock(() => {
      if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("Revision not found.");
      const { managed, legacy } = this._scanAll();
      const scan = managed.get(id);
      /** @type {Record<string, any> | null} */
      let original = null;
      let currentRevision = "";
      let scopeConflict = false;
      if (scan) {
        currentRevision = scan.recovery;
        scopeConflict = scan.scopeConflict;
        original = scan.revisions.find((r) => r.revision === revision) || null;
      } else if (legacy.has(id) && revision === "legacy") {
        original = legacy.get(id) || null;
        currentRevision = "legacy";
      }
      if (!original) throw new Error("Revision not found.");
      if (scopeConflict) {
        throw new Error("Cannot restore: revisions in this page folder disagree on scope or owner.");
      }
      const explicitExpected = opts.expected ?? "";
      if (explicitExpected && explicitExpected !== currentRevision) {
        throw new Error("The page changed. Reload Timeline before restoring.");
      }
      if (scan?.current && (scan.current.scope !== original.scope || scan.current.owner !== original.owner)) {
        throw new Error("Cannot restore across different scopes or owners.");
      }

      const explicitTitle = opts.title ? clean(opts.title, MAX_TITLE) : "";
      let title = explicitTitle || clean(original.title, MAX_TITLE);

      /** @param {string} candidate */
      const titleTaken = (candidate) => {
        const folded = casefold(candidate);
        for (const [otherId, s] of managed.entries()) {
          if (otherId === id || !s.current || s.current.action === "Archived") continue;
          if (s.current.scope === original.scope && s.current.owner === original.owner && casefold(s.current.title) === folded) {
            return true;
          }
        }
        for (const [legId, leg] of legacy.entries()) {
          if (legId === id || managed.has(legId)) continue;
          if (leg.scope === original.scope && leg.owner === original.owner && casefold(leg.title) === folded) {
            return true;
          }
        }
        return false;
      };

      if (titleTaken(title)) {
        if (explicitTitle || explicitExpected) {
          throw new Error("A page with that title already exists. Read and update it.");
        }
        const base = title;
        let candidate = clean(`${base} (restored)`, MAX_TITLE);
        let n = 2;
        while (titleTaken(candidate)) {
          candidate = clean(`${base} (restored ${n})`, MAX_TITLE);
          n++;
        }
        title = candidate;
      }

      const nextNum = (scan?.highest || 0) + 1;
      const rev = revisionId(id, nextNum);
      const restored = {
        id,
        revision: rev,
        title,
        category: clean(original.category || "Knowledge", MAX_CATEGORY) || "Knowledge",
        scope: original.scope,
        owner: original.owner,
        owner_title: clean(original.owner_title || "", MAX_OWNER_TITLE),
        summary: clean("Restored " + original.updated_at, MAX_SUMMARY),
        action: "Restored",
        updated_at: isoTimestamp(),
        chat_id: "",
        message: null,
        sources: Array.isArray(original.sources) ? original.sources.slice(-MAX_SOURCES) : [],
        restored_from: revision,
        body: original.body,
      };
      const text = serializeRevision(restored);
      try {
        publishNew(path.join(this.wikiDir, id, rev + ".md"), text);
      } catch (err) {
        if (/** @type {any} */ (err)?.code === "EEXIST") {
          throw new Error("The page changed. Read it again before editing.");
        }
        throw err;
      }
      try {
        this._updateCatalogs([restored]);
      } catch (err) {
        this.catalogError = String(/** @type {any} */ (err)?.message || err);
      }
      return restored;
    }, { signal: opts.signal });
  }

  /** Format a single `wiki/index.md` line. @param {Record<string, any>} p */
  _indexLine(p) {
    if (p.revision === "legacy") return `- Legacy · ${p.title}`;
    return `- ${p.scope} · ${p.category} · [${p.title}](${p.id}/${p.revision}.md) — ${p.summary}`;
  }

  /** Format a single `wiki/log.md` line. @param {Record<string, any>} p */
  _logLine(p) {
    return `- ${p.updated_at} · ${p.action} · ${p.title} · ${p.summary}`;
  }

  /** Regenerate `wiki/index.md` and incrementally append (or rebuild) `wiki/log.md`.
   * @param {Record<string, any>[]} [newRevisions] @param {boolean} [forceRebuild] */
  _updateCatalogs(newRevisions = [], forceRebuild = false) {
    const { managed, legacy } = this._scanAll();
    /** @type {Record<string, any>[]} */
    const active = [];
    for (const scan of managed.values()) {
      if (scan.current && scan.current.action !== "Archived") active.push(scan.current);
    }
    for (const [id, leg] of legacy.entries()) {
      if (!managed.has(id)) active.push(leg);
    }
    active.sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
    const indexText = "# Brain index\n\n" + (active.length ? active.map((p) => this._indexLine(p)).join("\n") + "\n" : "");
    atomicReplace(path.join(this.wikiDir, "index.md"), indexText);

    const logPath = path.join(this.wikiDir, "log.md");
    if (!forceRebuild && !this.catalogError && isRegularFile(logPath)) {
      const previous = fs.readFileSync(logPath, "utf8").replace(/\r\n?/g, "\n");
      if (!previous.startsWith("# Brain changes\n")) {
        throw new Error("Damaged change log. Rebuild the Brain catalogs.");
      }
      const sortedNew = [...newRevisions].sort((a, b) =>
        (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.revision.localeCompare(b.revision))
      );
      if (sortedNew.length) {
        const prefix = previous.endsWith("\n") ? previous : previous + "\n";
        const body = prefix === "# Brain changes\n" ? prefix + "\n" : prefix;
        atomicReplace(logPath, body + sortedNew.map((p) => this._logLine(p)).join("\n") + "\n");
      }
      this.catalogError = "";
      return;
    }

    /** @type {Record<string, any>[]} */
    const allRevs = [];
    for (const scan of managed.values()) {
      for (const rev of scan.revisions) allRevs.push(rev);
    }
    allRevs.sort((a, b) =>
      (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.revision.localeCompare(b.revision))
    );
    const logText = "# Brain changes\n\n" + (allRevs.length ? allRevs.map((p) => this._logLine(p)).join("\n") + "\n" : "");
    atomicReplace(logPath, logText);
    this.catalogError = "";
  }

  /** Full catalog rebuild (`wiki/index.md` and `wiki/log.md`) under the write lock.
   * @param {{signal?: AbortSignal}} [opts] */
  rebuild(opts = {}) {
    return this._withWriteLock(() => {
      this._updateCatalogs([], true);
    }, opts);
  }
}

module.exports = {
  BrainWiki,
  BrainCancelledError,
  MARKER_FILE,
  MARKER_TEXT,
  WRITE_LOCK_FILE,
  MAX_BODY,
  MAX_REVISION,
  MAX_LEGACY_BYTES,
  MAX_REVISION_NUMBER,
  MAX_TITLE,
  MAX_CATEGORY,
  MAX_SUMMARY,
  MAX_OWNER_TITLE,
  MAX_SOURCES,
  ID_RE,
  REVISION_RE,
  LINK_RE,
  ACTIONS,
  SCOPES,
  digest,
  clean,
  casefold,
  isoTimestamp,
  isoTimestampNs,
  revisionId,
  legacyId,
  makeSource,
  visible,
  modelRecord,
  isProtectedPath,
  extractLinks,
  resolveLinks,
  serializeRevision,
  recoveryToken,
  publishNew,
  atomicReplace,
};
