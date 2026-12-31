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
const SCAN_CONCURRENCY = 10;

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

/** Sync lstat distinguishing missing (`ENOENT`) from transient/OS transport errors (`EIO`, `EBUSY`, `EACCES`, etc.).
 * @param {string} p @returns {{stat: fs.Stats | null, transient: boolean}} */
function lstatSyncStatus(p) {
  try { return { stat: fs.lstatSync(p), transient: false }; }
  catch (err) { return { stat: null, transient: /** @type {any} */ (err)?.code !== "ENOENT" }; }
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

/** Check whether `child` is inside `parent` (normalized Windows-safe comparison).
 * @param {string} parent @param {string} child */
function isInsideFolder(parent, child) {
  if (!parent || !child) return false;
  const p = path.resolve(parent).toLowerCase().replace(/[\\/]+$/, "");
  const c = path.resolve(child).toLowerCase();
  return c === p || c.startsWith(p + path.sep);
}

/** @param {string} p */
async function lstatAsyncOrNull(p) {
  try { return await fs.promises.lstat(p); } catch { return null; }
}

/** Format an unavailable Brain storage error cleanly. @param {string} p @param {any} err */
function unavailableStorageError(p, err) {
  const code = err?.code ? String(err.code) : "";
  const detail = code || (err instanceof Error ? err.message : String(err));
  const out = new Error(`Brain folder is unavailable (${detail}): ${p}. Check your connection or choose another folder.`);
  /** @type {any} */ (out).code = code;
  return out;
}

/** Distinguish truly missing (`ENOENT`) from offline/unreadable storage (`EIO`, `EACCES`, `ENETDOWN`, `ETIMEDOUT`, `ENOTDIR`, etc.).
 * @param {string} p @returns {Promise<fs.Stats | null>} */
async function lstatAsyncOrMissing(p) {
  try {
    return await fs.promises.lstat(p);
  } catch (err) {
    if (/** @type {any} */ (err)?.code === "ENOENT") return null;
    throw unavailableStorageError(p, err);
  }
}

/** Strictly validate a decoded page object loaded from `brain-cache.sqlite` before trusting it.
 * @param {any} page @param {string} expectedId @param {"wiki" | "legacy" | "import"} expectedKind */
function validCachedPage(page, expectedId, expectedKind) {
  if (!page || typeof page !== "object" || Array.isArray(page)) return false;
  if (typeof page.id !== "string" || !ID_RE.test(page.id)) return false;
  if (expectedId && page.id !== expectedId) return false;
  if (typeof page.revision !== "string") return false;
  if (expectedKind === "legacy") {
    if (page.revision !== "legacy") return false;
  } else if (!REVISION_RE.test(page.revision) && !page.revision.startsWith("conflict-")) {
    return false;
  }
  if (typeof page.title !== "string" || !page.title.trim()) return false;
  if (typeof page.category !== "string") return false;
  if (typeof page.scope !== "string" || !SCOPES.has(page.scope)) return false;
  if (typeof page.owner !== "string" || (page.scope === "global") !== (page.owner === "")) return false;
  if (page.owner_title !== undefined && typeof page.owner_title !== "string") return false;
  if (typeof page.summary !== "string") return false;
  if (typeof page.action !== "string" || !ACTIONS.has(page.action)) return false;
  if (typeof page.updated_at !== "string") return false;
  if (page.chat_id !== undefined && typeof page.chat_id !== "string") return false;
  if (page.message !== undefined && page.message !== null && !Number.isInteger(page.message)) return false;
  if (typeof page.body !== "string" || !page.body.trim()) return false;
  if (!Array.isArray(page.sources) || !page.sources.every((s) => s && typeof s === "object" && !Array.isArray(s))) return false;
  return true;
}

/** @param {string} p */
async function lstatBigIntAsyncOrNull(p) {
  try { return await fs.promises.lstat(p, { bigint: true }); } catch { return null; }
}

/** @param {string} p */
async function isRegularFileAsync(p) {
  const st = await lstatAsyncOrNull(p);
  return !!st && !st.isSymbolicLink() && st.isFile();
}

/** @param {string} p */
async function isRegularDirAsync(p) {
  const st = await lstatAsyncOrNull(p);
  return !!st && !st.isSymbolicLink() && st.isDirectory();
}

/** @param {string} file @param {number} maxBytes */
async function readHeadBytesAsync(file, maxBytes) {
  const fh = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Run async mapper with bounded concurrency so SMB/VPN scans stay responsive without flooding file handles.
 * @template T, R @param {T[]} items @param {number} limit @param {(item: T, index: number) => Promise<R>} fn @returns {Promise<R[]>} */
async function mapConcurrent(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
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
      if (code === "ENOSYS" || code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EINVAL" || code === "EACCES" || code === "UNKNOWN") {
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
   * @param {{writable?: boolean, localStorage?: string, requireExistingRoot?: boolean}} [options]
   */
  constructor(brainFolder, options = {}) {
    if (typeof brainFolder !== "string" || !brainFolder.trim()) {
      throw new Error("Brain folder path is required.");
    }
    this.root = path.resolve(brainFolder);
    this.wikiDir = path.join(this.root, "wiki");
    this.markerPath = path.join(this.wikiDir, MARKER_FILE);
    this.writable = options.writable !== false;
    this.requireExistingRoot = options.requireExistingRoot === true;
    this._cacheRootKey = this.root.toLowerCase();
    this._cacheDbPath = "";
    if (typeof options.localStorage === "string" && options.localStorage.trim()) {
      const dbPath = path.join(path.resolve(options.localStorage), "brain-cache.sqlite");
      if (isInsideFolder(this.root, dbPath)) {
        throw new Error("brain-cache.sqlite must stay in local storage, never inside the Brain folder.");
      }
      this._cacheDbPath = dbPath;
    }
    /** In-memory head cache keyed by `wiki:<id>` or `legacy:<sub>/<name>`.
     * @type {Map<string, {name: string, size: number, mtimeNs: string, page: Record<string, any> | null, issue: string}>} */
    this._headCache = new Map();
    this._cacheLoaded = false;
    /** @type {Map<string, string>} */
    this.issues = new Map();
    /** @type {string} */
    this.catalogError = "";
    this._lockDepth = 0;
  }

  /** Open local `brain-cache.sqlite` (strictly in `<localStorage>`, never in `<brainFolder>`).
   * Uses a fail-fast 50 ms busy timeout so a concurrent SQLite writer never stalls the event loop. */
  _openCacheDB() {
    if (!this._cacheDbPath) return null;
    let db = null;
    try {
      fs.mkdirSync(path.dirname(this._cacheDbPath), { recursive: true });
      const { DatabaseSync } = require("node:sqlite");
      db = new DatabaseSync(this._cacheDbPath);
      db.exec(
        "PRAGMA busy_timeout = 50; " +
        "PRAGMA journal_mode = WAL; " +
        "CREATE TABLE IF NOT EXISTS page_heads (" +
        "  brain_root TEXT NOT NULL," +
        "  entry_key TEXT NOT NULL," +
        "  file_name TEXT NOT NULL," +
        "  size INTEGER NOT NULL," +
        "  mtime_ns TEXT NOT NULL," +
        "  page_json TEXT," +
        "  issue TEXT NOT NULL DEFAULT ''," +
        "  updated_at INTEGER NOT NULL," +
        "  PRIMARY KEY (brain_root, entry_key)" +
        ");"
      );
      return db;
    } catch {
      try { db?.close(); } catch { /* ignore */ }
      return null;
    }
  }

  /** Lazily warm `_headCache` from local `brain-cache.sqlite` (fail-fast & strictly validated). */
  _ensureCacheLoaded() {
    if (this._cacheLoaded) return;
    this._cacheLoaded = true;
    if (!this._cacheDbPath || !fs.existsSync(this._cacheDbPath)) return;
    let db = null;
    try {
      db = this._openCacheDB();
      if (!db) return;
      const rows = db.prepare(
        "SELECT entry_key, file_name, size, mtime_ns, page_json, issue FROM page_heads WHERE brain_root = ?"
      ).all(this._cacheRootKey);
      for (const r of rows) {
        if (typeof r.page_json !== "string" || !r.page_json) continue;
        let page = null;
        try { page = JSON.parse(r.page_json); } catch { continue; }
        const entryKey = String(r.entry_key || "");
        const kind = entryKey.startsWith("wiki:") ? "wiki"
          : entryKey.startsWith("import:") ? "import"
            : entryKey.startsWith("legacy:") ? "legacy" : "";
        if (!kind) continue;
        const expectedId = kind === "wiki" ? entryKey.slice(5) : kind === "import" ? entryKey.slice(7) : "";
        if (!validCachedPage(page, expectedId, kind)) continue;
        this._headCache.set(entryKey, {
          name: String(r.file_name),
          size: Number(r.size),
          mtimeNs: String(r.mtime_ns),
          page,
          issue: String(r.issue || ""),
        });
      }
    } catch { /* non-fatal fail-fast local cache miss */ }
    finally { try { db?.close(); } catch { /* ignore */ } }
  }

  /** Persist updated/removed head cache rows to local `brain-cache.sqlite` (fail-fast, never caches null/failed reads).
   * @param {Map<string, {name: string, size: number, mtimeNs: string, page: Record<string, any> | null, issue: string}>} dirty
   * @param {string[]} removed */
  _persistHeadCache(dirty, removed) {
    if (!this._cacheDbPath || (!dirty.size && !removed.length)) return;
    let db = null;
    try {
      db = this._openCacheDB();
      if (!db) return;
      const now = Date.now();
      const upsert = db.prepare(
        "INSERT INTO page_heads (brain_root, entry_key, file_name, size, mtime_ns, page_json, issue, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(brain_root, entry_key) DO UPDATE SET " +
        "file_name = excluded.file_name, size = excluded.size, mtime_ns = excluded.mtime_ns, " +
        "page_json = excluded.page_json, issue = excluded.issue, updated_at = excluded.updated_at"
      );
      const del = db.prepare("DELETE FROM page_heads WHERE brain_root = ? AND entry_key = ?");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [key, entry] of dirty.entries()) {
          if (!entry.page) continue; // Never persist null/failed reads into local cache
          upsert.run(
            this._cacheRootKey,
            key,
            entry.name,
            entry.size,
            entry.mtimeNs,
            JSON.stringify(entry.page),
            entry.issue || "",
            now
          );
        }
        for (const key of removed) del.run(this._cacheRootKey, key);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    } catch { /* non-fatal fail-fast local cache write skip */ }
    finally { try { db?.close(); } catch { /* ignore */ } }
  }

  /** Invalidate cached head for one page ID after a local write/archive/restore. @param {string} pageId */
  _invalidateHead(pageId) {
    const keys = ["wiki:" + pageId, "import:" + pageId];
    for (const k of keys) this._headCache.delete(k);
    if (this._cacheDbPath && fs.existsSync(this._cacheDbPath)) {
      this._persistHeadCache(new Map(), keys);
    }
  }

  /** When `requireExistingRoot` is set (configured custom `brainFolder`), verify `this.root` exists
   * as a directory BEFORE creating `wiki/`, acquiring the write lock, or pruning `brain-cache.sqlite`. */
  _assertExistingRoot() {
    if (!this.requireExistingRoot) return;
    let st;
    try {
      st = fs.lstatSync(this.root);
    } catch (err) {
      throw unavailableStorageError(this.root, err);
    }
    if (!st.isDirectory() && !st.isSymbolicLink()) {
      throw unavailableStorageError(this.root, { code: "ENOTDIR" });
    }
  }

  /** Ensure README.md exists only if absent (never clobbers user edits or aboutme*.md). */
  setUp() {
    if (!this.writable) throw new Error("Brain is read-only.");
    this._assertExistingRoot();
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
   * Inspect `wiki/` without modifying disk: reports Alloy marker/evidence/occupancy/foreign entries.
   * @returns {{marker: boolean, occupied: boolean, evidence: boolean, foreign: boolean}}
   */
  _inspectWikiDir() {
    if (isRegularFile(this.markerPath)) {
      return { marker: true, occupied: true, evidence: true, foreign: false };
    }
    const wikiStat = lstatOrNull(this.wikiDir);
    if (!wikiStat) return { marker: false, occupied: false, evidence: false, foreign: false };
    if (wikiStat.isSymbolicLink() || !wikiStat.isDirectory()) {
      return { marker: false, occupied: true, evidence: false, foreign: true };
    }
    let evidence = false;
    let occupied = false;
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
      return { marker: false, occupied: true, evidence, foreign: true };
    }
    return { marker: false, occupied, evidence, foreign: false };
  }

  /**
   * Side-effect-free validation for choosing a Brain folder in Settings (works in read-only mode
   * and never creates `wiki/.alloy-wiki` before settings are saved).
   */
  validateFolder() {
    const info = this._inspectWikiDir();
    if (info.foreign) {
      throw new Error("The existing wiki folder is not managed by Alloy. Choose an empty Brain location.");
    }
  }

  /**
   * Async non-blocking inspection of `wiki/` without modifying disk.
   * Distinguishes missing (`ENOENT`) from unavailable storage (`EIO`, `EACCES`, `ENOTDIR`, etc.).
   * @returns {Promise<{marker: boolean, occupied: boolean, evidence: boolean, foreign: boolean}>}
   */
  async _inspectWikiDirAsync() {
    const rootStat = await lstatAsyncOrMissing(this.root);
    if (!rootStat) return { marker: false, occupied: false, evidence: false, foreign: false };
    if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
      throw unavailableStorageError(this.root, { code: "ENOTDIR" });
    }
    const markerStat = await lstatAsyncOrMissing(this.markerPath);
    if (markerStat && !markerStat.isSymbolicLink() && markerStat.isFile()) {
      return { marker: true, occupied: true, evidence: true, foreign: false };
    }
    const wikiStat = await lstatAsyncOrMissing(this.wikiDir);
    if (!wikiStat) return { marker: false, occupied: false, evidence: false, foreign: false };
    if (wikiStat.isSymbolicLink() || !wikiStat.isDirectory()) {
      return { marker: false, occupied: true, evidence: false, foreign: true };
    }
    let evidence = false;
    let occupied = false;
    let entries;
    try {
      entries = await fs.promises.readdir(this.wikiDir, { withFileTypes: true });
    } catch (err) {
      if (/** @type {any} */ (err)?.code === "ENOENT") {
        return { marker: false, occupied: false, evidence: false, foreign: false };
      }
      throw unavailableStorageError(this.wikiDir, err);
    }
    for (const entry of entries) {
      const name = entry.name;
      const full = path.join(this.wikiDir, name);
      if (name.startsWith(".alloy-") && name.endsWith(".tmp")) continue;
      if (name.startsWith("tmp") && name.endsWith(".tmp") && entry.isFile() && !entry.isSymbolicLink()) {
        try {
          if ((await readHeadBytesAsync(full, 100)).equals(MARKER_BYTES)) continue;
        } catch { /* fall through to foreign check */ }
      }
      occupied = true;
      if (ID_RE.test(name) && entry.isDirectory() && !entry.isSymbolicLink()) {
        if (!evidence) {
          try {
            const subEntries = await fs.promises.readdir(full, { withFileTypes: true });
            // Check highest-sequence head first to avoid reading historical revisions unnecessarily.
            const { headNames } = this._pickHeadEntries(subEntries);
            const probeOrder = [...headNames];
            for (const sub of subEntries) {
              if (!sub.isFile() || sub.isSymbolicLink() || !sub.name.toLowerCase().endsWith(".md")) continue;
              if (!probeOrder.includes(sub.name)) probeOrder.push(sub.name);
            }
            for (const subName of probeOrder) {
              const stem = subName.slice(0, -3);
              if (!REVISION_RE.test(stem)) continue;
              const parsed = await this._readFileAsync(path.join(full, subName), name, false);
              if (parsed && parsed.page) { evidence = true; break; }
            }
          } catch { /* unreadable page dir still allowed as 32-hex dir */ }
        }
        continue;
      }
      if (name === "index.md" && entry.isFile() && !entry.isSymbolicLink()) {
        try {
          const firstLine = (await readHeadBytesAsync(full, 32)).toString("utf8").split(/\r?\n/, 1)[0].trim();
          if (firstLine === "# Brain index") continue;
        } catch { /* fall through */ }
      }
      if (name === "log.md" && entry.isFile() && !entry.isSymbolicLink()) {
        try {
          const firstLine = (await readHeadBytesAsync(full, 32)).toString("utf8").split(/\r?\n/, 1)[0].trim();
          if (firstLine === "# Brain changes") continue;
        } catch { /* fall through */ }
      }
      return { marker: false, occupied: true, evidence, foreign: true };
    }
    return { marker: false, occupied, evidence, foreign: false };
  }

  /** Async non-blocking side-effect-free validation for choosing a Brain folder in Settings. */
  async validateFolderAsync() {
    const info = await this._inspectWikiDirAsync();
    if (info.foreign) {
      throw new Error("The existing wiki folder is not managed by Alloy. Choose an empty Brain location.");
    }
  }

  /** Async strictly read-only check for Alloy wiki management (NEVER writes `.alloy-wiki` on read paths).
   * @param {boolean} [create] @returns {Promise<string | null>} */
  async _managedAsync(create = false) {
    if (create && this.requireExistingRoot) {
      const rootStat = await lstatAsyncOrMissing(this.root);
      if (!rootStat) throw unavailableStorageError(this.root, { code: "ENOENT" });
      if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) throw unavailableStorageError(this.root, { code: "ENOTDIR" });
    }
    const { marker, evidence, occupied, foreign } = await this._inspectWikiDirAsync();
    if (marker) return this.markerPath;
    if (create && !this.writable) throw new Error("Brain is read-only.");
    if (foreign) {
      if (create) {
        throw new Error("The existing wiki folder is not managed by Alloy. Choose an empty Brain location.");
      }
      return null;
    }
    if (!create) return evidence ? this.markerPath : null;
    if (evidence || !occupied) {
      await fs.promises.mkdir(this.wikiDir, { recursive: true });
      try {
        publishNew(this.markerPath, MARKER_TEXT);
      } catch (err) {
        if (/** @type {any} */ (err)?.code !== "EEXIST" || !(await isRegularFileAsync(this.markerPath))) throw err;
      }
      return this.markerPath;
    }
    return null;
  }

  /**
   * Exact Alloy 3.2.29 `Wiki._managed()` recognition and creation rules.
   * @param {boolean} [create]
   * @returns {string | null}
   */
  _managed(create = false) {
    if (create) this._assertExistingRoot();
    if (isRegularFile(this.markerPath)) return this.markerPath;
    if (create && !this.writable) throw new Error("Brain is read-only.");
    if (!create && !isRegularDir(this.wikiDir)) return null;

    const { evidence, occupied, foreign } = this._inspectWikiDir();
    if (foreign) {
      if (create) {
        throw new Error("The existing wiki folder is not managed by Alloy. Choose an empty Brain location.");
      }
      return null;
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
    this._assertExistingRoot();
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
   * Pure parser for a single revision buffer (shared by sync and async readers).
   * @param {Buffer} buf @param {string} filePath @param {string} folderId
   * @returns {{page: Record<string, any> | null, issue: string}}
   */
  _parseRevisionBuffer(buf, filePath, folderId) {
    let raw;
    try {
      raw = UTF8_FATAL.decode(buf);
    } catch {
      return { page: null, issue: "Unreadable or invalid UTF-8 revision file." };
    }
    if (hasLoneSurrogate(raw)) {
      return { page: null, issue: "Damaged revision encoding." };
    }
    const normalized = raw.replace(/\r\n?/g, "\n");
    const nl = normalized.indexOf("\n");
    if (nl < 0) {
      return { page: null, issue: "Damaged revision header." };
    }
    const headerLine = normalized.slice(0, nl);
    const body = normalized.slice(nl + 1).trim();
    if (!headerLine.startsWith("<!-- alloy ") || !headerLine.endsWith(" -->") || !body) {
      return { page: null, issue: "Damaged revision header or empty body." };
    }
    let meta;
    try {
      meta = JSON.parse(headerLine.slice(11, -4));
    } catch {
      return { page: null, issue: "Damaged revision JSON header." };
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta) || !validJsonValue(meta)) {
      return { page: null, issue: "Invalid revision header." };
    }
    const name = path.basename(filePath);
    const stem = name.slice(0, -path.extname(name).length);
    if (typeof meta.id !== "string" || meta.id !== folderId || !ID_RE.test(meta.id)) return { page: null, issue: "" };
    if (typeof meta.revision !== "string" || !REVISION_RE.test(meta.revision) || !stem.startsWith(meta.revision)) return { page: null, issue: "" };
    if (typeof meta.title !== "string" || !meta.title.trim()) return { page: null, issue: "" };
    if (typeof meta.category !== "string") return { page: null, issue: "" };
    if (typeof meta.scope !== "string" || !SCOPES.has(meta.scope)) return { page: null, issue: "" };
    if (typeof meta.owner !== "string" || (meta.scope === "global") !== (meta.owner === "")) return { page: null, issue: "" };
    if (meta.owner_title !== undefined && typeof meta.owner_title !== "string") return { page: null, issue: "" };
    if (typeof meta.summary !== "string") return { page: null, issue: "" };
    if (typeof meta.action !== "string" || !ACTIONS.has(meta.action)) return { page: null, issue: "" };
    if (typeof meta.updated_at !== "string") return { page: null, issue: "" };
    if (meta.chat_id !== undefined && typeof meta.chat_id !== "string") return { page: null, issue: "" };
    if (meta.message !== undefined && meta.message !== null && (!Number.isInteger(meta.message))) return { page: null, issue: "" };
    if (!Array.isArray(meta.sources) || !meta.sources.every((s) => s && typeof s === "object" && !Array.isArray(s))) return { page: null, issue: "" };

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

    let issue = "";
    if (stem !== meta.revision) {
      page.revision = "conflict-" + digest(folderId + "/" + name);
      page.is_conflict = true;
      issue = "Conflicting revision. Inspect and restore from Timeline.";
    }
    return { page, issue };
  }

  /**
   * Parse and validate a single revision file on disk (sync), distinguishing transient OS/transport errors.
   * @param {string} filePath @param {string} folderId @param {boolean} [recordIssues]
   * @returns {{page: Record<string, any> | null, issue: string, transient: boolean}}
   */
  _readFileDetailed(filePath, folderId, recordIssues = true) {
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      const issue = "Unreadable or oversized revision file.";
      if (recordIssues) this.issues.set(filePath, issue);
      return { page: null, issue, transient };
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_REVISION) {
      const issue = "Unreadable or oversized revision file.";
      if (recordIssues) this.issues.set(filePath, issue);
      return { page: null, issue, transient: false };
    }
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      const issue = "Unreadable or invalid UTF-8 revision file.";
      if (recordIssues) this.issues.set(filePath, issue);
      return { page: null, issue, transient };
    }
    const parsed = this._parseRevisionBuffer(buf, filePath, folderId);
    if (recordIssues && parsed.issue) this.issues.set(filePath, parsed.issue);
    return { ...parsed, transient: false };
  }

  /**
   * Parse and validate a single revision file on disk (sync).
   * @param {string} filePath @param {string} folderId @param {boolean} [recordIssues]
   * @returns {Record<string, any> | null}
   */
  _readFile(filePath, folderId, recordIssues = true) {
    return this._readFileDetailed(filePath, folderId, recordIssues).page;
  }

  /**
   * Parse and validate a single revision file on disk (async).
   * Marks `transient: true` on OS/transport read errors so callers never cache transient failures.
   * @param {string} filePath @param {string} folderId @param {boolean} [recordIssues] @param {fs.BigIntStats | null} [knownStat]
   * @returns {Promise<{page: Record<string, any> | null, issue: string, transient: boolean}>}
   */
  async _readFileAsync(filePath, folderId, recordIssues = true, knownStat = null) {
    let st = knownStat;
    if (!st) {
      try {
        st = await fs.promises.lstat(filePath, { bigint: true });
      } catch (err) {
        const transient = /** @type {any} */ (err)?.code !== "ENOENT";
        const issue = "Unreadable or oversized revision file.";
        if (recordIssues) this.issues.set(filePath, issue);
        return { page: null, issue, transient };
      }
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || Number(st.size) > MAX_REVISION) {
      const issue = "Unreadable or oversized revision file.";
      if (recordIssues) this.issues.set(filePath, issue);
      return { page: null, issue, transient: false };
    }
    let buf;
    try {
      buf = await fs.promises.readFile(filePath);
    } catch {
      const issue = "Unreadable or invalid UTF-8 revision file.";
      if (recordIssues) this.issues.set(filePath, issue);
      return { page: null, issue, transient: true };
    }
    const parsed = this._parseRevisionBuffer(buf, filePath, folderId);
    if (recordIssues && parsed.issue) this.issues.set(filePath, parsed.issue);
    return { ...parsed, transient: false };
  }

  /**
   * Scan all revisions inside a managed page directory (`wiki/<32-hex-id>`).
   * Implements head selection, sync-conflict detection, colliding-head quarantine, and damaged-head refusal.
   * @param {string} folderPath @param {string} folderId
   */
  _scanFolder(folderPath, folderId) {
    /** @type {{name: string, full: string, seq: number, stat: fs.BigIntStats}[]} */
    const candidates = [];
    let transientErrors = 0;
    let entries;
    try {
      entries = fs.readdirSync(folderPath, { withFileTypes: true });
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== "ENOENT") transientErrors++;
      return { current: null, revisions: [], highest: 0, recovery: "", scopeConflict: false, transientErrors };
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.length < 11 || !/^[0-9]{8}/.test(name) || !name.toLowerCase().endsWith(".md")) continue;
      const full = path.join(folderPath, name);
      let stat;
      try { stat = fs.lstatSync(full, { bigint: true }); }
      catch (err) {
        if (/** @type {any} */ (err)?.code !== "ENOENT") transientErrors++;
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      candidates.push({ name, full, seq: Number(name.slice(0, 8)), stat });
    }
    if (!candidates.length) {
      return { current: null, revisions: [], highest: 0, recovery: "", scopeConflict: false, transientErrors };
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
      const res = this._readFileDetailed(c.full, folderId, true);
      if (res.transient) transientErrors++;
      const parsed = res.page;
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
      transientErrors,
    };
  }

  /**
   * Async version of `_scanFolder` for Timeline and single-page `readAsync()` without blocking Extension Host.
   * @param {string} folderPath @param {string} folderId
   */
  async _scanFolderAsync(folderPath, folderId) {
    /** @type {{name: string, full: string, seq: number, stat: fs.BigIntStats}[]} */
    const candidates = [];
    let entries;
    try {
      entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
    } catch {
      return { current: null, revisions: [], highest: 0, recovery: "", scopeConflict: false };
    }
    const matching = entries.filter((entry) => {
      if (entry.isSymbolicLink() || !entry.isFile()) return false;
      const name = entry.name;
      return name.length >= 11 && /^[0-9]{8}/.test(name) && name.toLowerCase().endsWith(".md");
    });
    const stats = await mapConcurrent(matching, SCAN_CONCURRENCY, async (entry) => {
      const full = path.join(folderPath, entry.name);
      const stat = await lstatBigIntAsyncOrNull(full);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
      return { name: entry.name, full, seq: Number(entry.name.slice(0, 8)), stat };
    });
    for (const c of stats) if (c) candidates.push(c);
    if (!candidates.length) {
      return { current: null, revisions: [], highest: 0, recovery: "", scopeConflict: false };
    }
    let highest = 0;
    for (const c of candidates) if (c.seq > highest) highest = c.seq;
    const headCandidates = candidates.filter((c) => c.seq === highest);
    const heads = headCandidates.length;

    candidates.sort((a, b) => (a.seq - b.seq) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const parsedList = await mapConcurrent(candidates, SCAN_CONCURRENCY, async (c) => ({
      c,
      parsed: (await this._readFileAsync(c.full, folderId, true, c.stat)).page,
    }));

    /** @type {Record<string, any>[]} */
    const revisions = [];
    /** @type {Record<string, any> | null} */
    let current = null;
    const scopesSeen = new Set();

    for (const { c, parsed } of parsedList) {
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

  /**
   * Pure parser for a single legacy `facts/*.md` or `sessions/*.md` file buffer.
   * @param {"facts" | "sessions"} sub @param {string} filename @param {string} full @param {string} raw @param {bigint} mtimeNs
   */
  _parseLegacyText(sub, filename, full, raw, mtimeNs) {
    const body = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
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
      updated_at: isoTimestampNs(mtimeNs),
      chat_id: "",
      message: null,
      sources: [{ title: full }],
      body,
      path: full,
      legacy_digest: digest(body),
    };
  }

  /** Read a single legacy `facts/*.md` or `sessions/*.md` file (read-only, sync), distinguishing transient OS errors.
   * @param {"facts" | "sessions"} sub @param {string} filename @param {string} full @param {boolean} [recordIssues]
   * @returns {{page: Record<string, any> | null, stat: fs.BigIntStats | null, transient: boolean}} */
  _readLegacyFileDetailed(sub, filename, full, recordIssues = true) {
    let st;
    try { st = fs.lstatSync(full, { bigint: true }); }
    catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient && recordIssues) this.issues.set(full, "Unreadable legacy Markdown file.");
      return { page: null, stat: null, transient };
    }
    if (st.isSymbolicLink() || !st.isFile()) return { page: null, stat: st, transient: false };
    if (Number(st.size) > MAX_LEGACY_BYTES) {
      if (recordIssues) this.issues.set(full, `Legacy Markdown file exceeds ${MAX_LEGACY_BYTES} bytes.`);
      return { page: null, stat: st, transient: false };
    }
    let raw;
    try {
      raw = fs.readFileSync(full, "utf8");
    } catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (recordIssues) this.issues.set(full, "Unreadable legacy Markdown file.");
      return { page: null, stat: st, transient };
    }
    return { page: this._parseLegacyText(sub, filename, full, raw, st.mtimeNs), stat: st, transient: false };
  }

  /** Read a single legacy `facts/*.md` or `sessions/*.md` file (read-only, sync).
   * @param {"facts" | "sessions"} sub @param {string} filename @param {string} full @param {boolean} [recordIssues] */
  _readLegacyFile(sub, filename, full, recordIssues = true) {
    return this._readLegacyFileDetailed(sub, filename, full, recordIssues).page;
  }

  /** Read a single legacy `facts/*.md` or `sessions/*.md` file (async, with head cache; never caches failures).
   * @param {"facts" | "sessions"} sub @param {string} filename @param {string} full @param {Map<string, any>} dirty @param {Set<string>} seenKeys
   * @returns {Promise<{page: Record<string, any> | null, transient: boolean}>} */
  async _readLegacyFileCachedAsync(sub, filename, full, dirty, seenKeys) {
    let st;
    try {
      st = await fs.promises.lstat(full, { bigint: true });
    } catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient) this.issues.set(full, "Unreadable legacy Markdown file.");
      return { page: null, transient };
    }
    if (st.isSymbolicLink() || !st.isFile()) return { page: null, transient: false };
    const key = `legacy:${sub}/${filename}`;
    seenKeys.add(key);
    const size = Number(st.size);
    const mtimeNs = st.mtimeNs.toString();
    const cached = this._headCache.get(key);
    if (cached && cached.name === filename && cached.size === size && cached.mtimeNs === mtimeNs
        && validCachedPage(cached.page, "", "legacy")) {
      if (cached.issue) this.issues.set(full, cached.issue);
      return { page: cached.page, transient: false };
    }
    if (size > MAX_LEGACY_BYTES) {
      this.issues.set(full, `Legacy Markdown file exceeds ${MAX_LEGACY_BYTES} bytes.`);
      return { page: null, transient: false };
    }
    let raw;
    try {
      raw = await fs.promises.readFile(full, "utf8");
    } catch {
      this.issues.set(full, "Unreadable legacy Markdown file.");
      return { page: null, transient: true };
    }
    const page = this._parseLegacyText(sub, filename, full, raw, st.mtimeNs);
    if (page) {
      const entry = { name: filename, size, mtimeNs, page, issue: "" };
      this._headCache.set(key, entry);
      dirty.set(key, entry);
    }
    return { page, transient: false };
  }

  /** Sync cached legacy reader used by head-only `_scanHeads()` (never caches failures).
   * @param {"facts" | "sessions"} sub @param {string} filename @param {string} full @param {Map<string, any>} dirty @param {Set<string>} seenKeys
   * @returns {{page: Record<string, any> | null, transient: boolean}} */
  _readLegacyFileCached(sub, filename, full, dirty, seenKeys) {
    let st;
    try { st = fs.lstatSync(full, { bigint: true }); }
    catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient) this.issues.set(full, "Unreadable legacy Markdown file.");
      return { page: null, transient };
    }
    if (st.isSymbolicLink() || !st.isFile()) return { page: null, transient: false };
    const key = `legacy:${sub}/${filename}`;
    seenKeys.add(key);
    const size = Number(st.size);
    const mtimeNs = st.mtimeNs.toString();
    const cached = this._headCache.get(key);
    if (cached && cached.name === filename && cached.size === size && cached.mtimeNs === mtimeNs
        && validCachedPage(cached.page, "", "legacy")) {
      if (cached.issue) this.issues.set(full, cached.issue);
      return { page: cached.page, transient: false };
    }
    if (size > MAX_LEGACY_BYTES) {
      this.issues.set(full, `Legacy Markdown file exceeds ${MAX_LEGACY_BYTES} bytes.`);
      return { page: null, transient: false };
    }
    let raw;
    try {
      raw = fs.readFileSync(full, "utf8");
    } catch {
      this.issues.set(full, "Unreadable legacy Markdown file.");
      return { page: null, transient: true };
    }
    const page = this._parseLegacyText(sub, filename, full, raw, st.mtimeNs);
    if (page) {
      const entry = { name: filename, size, mtimeNs, page, issue: "" };
      this._headCache.set(key, entry);
      dirty.set(key, entry);
    }
    return { page, transient: false };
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
    const dirty = new Map();
    /** @type {string[]} */
    const removed = [];
    this._ensureCacheLoaded();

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
      const headName = highestNames[0];
      const headFull = path.join(folderPath, headName);
      // Final request revalidation ALWAYS reads actual head bytes from disk (never trusts cached size/mtime alone).
      let headStat;
      try { headStat = fs.lstatSync(headFull, { bigint: true }); } catch { continue; }
      if (headStat.isSymbolicLink() || !headStat.isFile()) continue;
      const res = this._readFileDetailed(headFull, id, false);
      const head = res.page;
      const cacheKey = "wiki:" + id;
      const cached = this._headCache.get(cacheKey);
      if (head) {
        const size = Number(headStat.size);
        const mtimeNs = headStat.mtimeNs.toString();
        const changed = !cached || cached.name !== headName || cached.size !== size || cached.mtimeNs !== mtimeNs
          || JSON.stringify(cached.page) !== JSON.stringify(head);
        if (changed) {
          const entry = { name: headName, size, mtimeNs, page: head, issue: "" };
          this._headCache.set(cacheKey, entry);
          dirty.set(cacheKey, entry);
        }
      } else if (!res.transient && cached) {
        // Only evict cached row on genuine missing/damaged file; never evict on transient EBUSY/EIO.
        this._headCache.delete(cacheKey);
        removed.push(cacheKey);
      }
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
          const full = path.join(dir, name);
          const res = this._readLegacyFileDetailed(sub, name, full, false);
          const leg = res.page;
          const legacyKey = `legacy:${sub}/${name}`;
          const cached = this._headCache.get(legacyKey);
          if (leg && res.stat) {
            const size = Number(res.stat.size);
            const mtimeNs = res.stat.mtimeNs.toString();
            const changed = !cached || cached.name !== name || cached.size !== size || cached.mtimeNs !== mtimeNs
              || JSON.stringify(cached.page) !== JSON.stringify(leg);
            if (changed) {
              const entry = { name, size, mtimeNs, page: leg, issue: "" };
              this._headCache.set(legacyKey, entry);
              dirty.set(legacyKey, entry);
            }
          } else if (!res.transient && cached) {
            this._headCache.delete(legacyKey);
            removed.push(legacyKey);
          }
          if (!leg) continue;
          if (!opts.allScopes && !visible(leg, opts.chatId, opts.projectId)) continue;
          out.set(id, leg);
          if (!maybeLegacy.size) break;
        }
      }
    }
    this._persistHeadCache(dirty, removed);
    return out;
  }

  /** Scan all managed wiki folders + legacy notes and detect post-import legacy drift. */
  _scanAll() {
    this.issues.clear();
    let transientErrors = 0;
    const rootSt = lstatSyncStatus(this.root);
    if (rootSt.transient) transientErrors++;

    /** @type {Map<string, Record<string, any>>} */
    const legacy = new Map();
    for (const sub of /** @type {("facts" | "sessions")[]} */ (["facts", "sessions"])) {
      const dir = path.join(this.root, sub);
      const subSt = lstatSyncStatus(dir);
      if (subSt.transient) { transientErrors++; continue; }
      if (!subSt.stat || subSt.stat.isSymbolicLink() || !subSt.stat.isDirectory()) continue;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) {
        if (/** @type {any} */ (err)?.code !== "ENOENT") transientErrors++;
        continue;
      }
      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        const res = this._readLegacyFileDetailed(sub, entry.name, path.join(dir, entry.name), true);
        if (res.transient) transientErrors++;
        if (res.page) legacy.set(res.page.id, res.page);
      }
    }

    /** @type {Map<string, ReturnType<BrainWiki["_scanFolder"]>>} */
    const managed = new Map();
    const markerSt = lstatSyncStatus(this.markerPath);
    if (markerSt.transient) transientErrors++;
    const wikiSt = lstatSyncStatus(this.wikiDir);
    if (wikiSt.transient) transientErrors++;
    if (this._managed(false) && wikiSt.stat && !wikiSt.stat.isSymbolicLink() && wikiSt.stat.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(this.wikiDir, { withFileTypes: true }); }
      catch (err) {
        if (/** @type {any} */ (err)?.code !== "ENOENT") transientErrors++;
        entries = [];
      }
      for (const entry of entries) {
        if (!ID_RE.test(entry.name)) continue;
        const folderPath = path.join(this.wikiDir, entry.name);
        const dirSt = lstatSyncStatus(folderPath);
        if (dirSt.transient) { transientErrors++; continue; }
        if (!dirSt.stat || dirSt.stat.isSymbolicLink() || !dirSt.stat.isDirectory()) continue;
        const scan = this._scanFolder(folderPath, entry.name);
        if (scan.transientErrors) transientErrors += scan.transientErrors;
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
    return { managed, legacy, transientErrors };
  }

  /** Pick ONLY the highest 8-digit sequence `.md` file(s) from a page directory's Dirent list (never reads `1..N-1`).
   * @param {fs.Dirent[]} entries */
  _pickHeadEntries(entries) {
    let highest = -1;
    /** @type {string[]} */
    let headNames = [];
    /** @type {string} */
    let firstSeqName = "";
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const name = entry.name;
      if (name.length < 11 || !/^[0-9]{8}/.test(name) || !name.toLowerCase().endsWith(".md")) continue;
      const seq = Number(name.slice(0, 8));
      if (seq === 1 && !firstSeqName) firstSeqName = name;
      if (seq < highest) continue;
      if (seq > highest) {
        highest = seq;
        headNames = [name];
      } else {
        headNames.push(name);
      }
    }
    return { highest, headNames, firstSeqName };
  }

  /** Fast head-only sync scan of a single page folder with local/in-memory head cache (skips revisions `1..N-1`).
   * Never caches transient transport errors (`EBUSY`, `EIO`, etc.) or `null` pages.
   * @param {string} folderPath @param {string} folderId @param {Map<string, any>} dirty @param {Set<string>} seenKeys @param {Record<string, any> | undefined} legacyMatch */
  _scanHeadFolder(folderPath, folderId, dirty, seenKeys, legacyMatch) {
    let entries;
    try { entries = fs.readdirSync(folderPath, { withFileTypes: true }); }
    catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient) this.issues.set(folderPath, "Unreadable Brain page folder.");
      return { current: null, hasRevs: transient, transient };
    }
    const { highest, headNames, firstSeqName } = this._pickHeadEntries(entries);
    if (!headNames.length) return { current: null, hasRevs: false, transient: false };
    if (headNames.length > 1) {
      this.issues.set(folderPath, "Conflicting latest revisions. Inspect and restore from Timeline.");
      return { current: null, hasRevs: true, transient: false };
    }
    const headName = headNames[0];
    const headFull = path.join(folderPath, headName);
    let st;
    try { st = fs.lstatSync(headFull, { bigint: true }); }
    catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient) this.issues.set(headFull, "Unreadable revision file.");
      return { current: null, hasRevs: true, transient };
    }
    if (st.isSymbolicLink() || !st.isFile()) return { current: null, hasRevs: true, transient: false };
    const key = "wiki:" + folderId;
    seenKeys.add(key);
    const size = Number(st.size);
    const mtimeNs = st.mtimeNs.toString();
    const cached = this._headCache.get(key);
    /** @type {Record<string, any> | null} */
    let parsed;
    if (cached && cached.name === headName && cached.size === size && cached.mtimeNs === mtimeNs
        && validCachedPage(cached.page, folderId, "wiki")) {
      if (cached.issue) this.issues.set(headFull, cached.issue);
      parsed = cached.page;
    } else {
      if (size > MAX_REVISION) {
        this.issues.set(headFull, "Unreadable or oversized revision file.");
        return { current: null, hasRevs: true, transient: false };
      }
      let buf;
      try { buf = fs.readFileSync(headFull); } catch {
        this.issues.set(headFull, "Unreadable or invalid UTF-8 revision file.");
        return { current: null, hasRevs: true, transient: true };
      }
      const res = this._parseRevisionBuffer(buf, headFull, folderId);
      if (res.issue) this.issues.set(headFull, res.issue);
      parsed = res.page;
      if (parsed) {
        const entry = { name: headName, size, mtimeNs, page: parsed, issue: res.issue };
        this._headCache.set(key, entry);
        dirty.set(key, entry);
      }
    }

    if (legacyMatch && firstSeqName) {
      let imp = highest === 1 ? parsed : null;
      if (highest !== 1) {
        const impFull = path.join(folderPath, firstSeqName);
        const impKey = "import:" + folderId;
        let impStat;
        try { impStat = fs.lstatSync(impFull, { bigint: true }); } catch { impStat = null; }
        if (impStat && !impStat.isSymbolicLink() && impStat.isFile()) {
          seenKeys.add(impKey);
          const impSize = Number(impStat.size);
          const impMtimeNs = impStat.mtimeNs.toString();
          const impCached = this._headCache.get(impKey);
          if (impCached && impCached.name === firstSeqName && impCached.size === impSize && impCached.mtimeNs === impMtimeNs
              && validCachedPage(impCached.page, folderId, "import")) {
            imp = impCached.page;
          } else {
            imp = this._readFile(impFull, folderId, false);
            if (imp) {
              const entry = { name: firstSeqName, size: impSize, mtimeNs: impMtimeNs, page: imp, issue: "" };
              this._headCache.set(impKey, entry);
              dirty.set(impKey, entry);
            }
          }
        }
      }
      if (imp && imp.action === "Imported" && imp.legacy_digest && imp.legacy_digest !== legacyMatch.legacy_digest) {
        this.issues.set(folderPath, "The legacy Markdown changed after import. Review both copies.");
      }
    }
    const current = parsed && !parsed.is_conflict ? parsed : null;
    return { current, hasRevs: true, transient: false };
  }

  /** Fast head-only async scan of a single page folder with local/in-memory head cache (skips revisions `1..N-1`).
   * Never caches transient transport errors (`EBUSY`, `EIO`, etc.) or `null` pages.
   * @param {string} folderPath @param {string} folderId @param {Map<string, any>} dirty @param {Set<string>} seenKeys @param {Record<string, any> | undefined} legacyMatch */
  async _scanHeadFolderAsync(folderPath, folderId, dirty, seenKeys, legacyMatch) {
    let entries;
    try { entries = await fs.promises.readdir(folderPath, { withFileTypes: true }); }
    catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient) this.issues.set(folderPath, "Unreadable Brain page folder.");
      return { current: null, hasRevs: transient, transient };
    }
    const { highest, headNames, firstSeqName } = this._pickHeadEntries(entries);
    if (!headNames.length) return { current: null, hasRevs: false, transient: false };
    if (headNames.length > 1) {
      this.issues.set(folderPath, "Conflicting latest revisions. Inspect and restore from Timeline.");
      return { current: null, hasRevs: true, transient: false };
    }
    const headName = headNames[0];
    const headFull = path.join(folderPath, headName);
    let st;
    try { st = await fs.promises.lstat(headFull, { bigint: true }); }
    catch (err) {
      const transient = /** @type {any} */ (err)?.code !== "ENOENT";
      if (transient) this.issues.set(headFull, "Unreadable revision file.");
      return { current: null, hasRevs: true, transient };
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) return { current: null, hasRevs: true, transient: false };
    const key = "wiki:" + folderId;
    seenKeys.add(key);
    const size = Number(st.size);
    const mtimeNs = st.mtimeNs.toString();
    const cached = this._headCache.get(key);
    /** @type {Record<string, any> | null} */
    let parsed;
    if (cached && cached.name === headName && cached.size === size && cached.mtimeNs === mtimeNs
        && validCachedPage(cached.page, folderId, "wiki")) {
      if (cached.issue) this.issues.set(headFull, cached.issue);
      parsed = cached.page;
    } else {
      const res = await this._readFileAsync(headFull, folderId, true, st);
      if (res.transient) return { current: null, hasRevs: true, transient: true };
      parsed = res.page;
      if (parsed) {
        const entry = { name: headName, size, mtimeNs, page: parsed, issue: res.issue };
        this._headCache.set(key, entry);
        dirty.set(key, entry);
      }
    }

    if (legacyMatch && firstSeqName) {
      let imp = highest === 1 ? parsed : null;
      if (highest !== 1) {
        const impFull = path.join(folderPath, firstSeqName);
        const impKey = "import:" + folderId;
        const impStat = await lstatBigIntAsyncOrNull(impFull);
        if (impStat && !impStat.isSymbolicLink() && impStat.isFile()) {
          seenKeys.add(impKey);
          const impSize = Number(impStat.size);
          const impMtimeNs = impStat.mtimeNs.toString();
          const impCached = this._headCache.get(impKey);
          if (impCached && impCached.name === firstSeqName && impCached.size === impSize && impCached.mtimeNs === impMtimeNs
              && validCachedPage(impCached.page, folderId, "import")) {
            imp = impCached.page;
          } else {
            const impRes = await this._readFileAsync(impFull, folderId, false, impStat);
            if (!impRes.transient && impRes.page) {
              imp = impRes.page;
              const entry = { name: firstSeqName, size: impSize, mtimeNs: impMtimeNs, page: imp, issue: "" };
              this._headCache.set(impKey, entry);
              dirty.set(impKey, entry);
            }
          }
        }
      }
      if (imp && imp.action === "Imported" && imp.legacy_digest && imp.legacy_digest !== legacyMatch.legacy_digest) {
        this.issues.set(folderPath, "The legacy Markdown changed after import. Review both copies.");
      }
    }
    const current = parsed && !parsed.is_conflict ? parsed : null;
    return { current, hasRevs: true, transient: false };
  }

  /** Head-only sync scan across all managed pages + legacy notes using local/in-memory cache. */
  _scanHeads() {
    let rootStat = null;
    try {
      rootStat = fs.lstatSync(this.root);
    } catch (err) {
      if (/** @type {any} */ (err)?.code === "ENOENT") {
        if (this.requireExistingRoot) throw unavailableStorageError(this.root, err);
        this.issues.clear();
        return { active: [], managedIds: new Set(), legacy: new Map(), alloyDetected: false, transientErrors: 0 };
      }
      throw unavailableStorageError(this.root, err);
    }
    if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
      throw unavailableStorageError(this.root, { code: "ENOTDIR" });
    }
    this._ensureCacheLoaded();
    this.issues.clear();
    const dirty = new Map();
    /** @type {Set<string>} */
    const seenKeys = new Set();
    let transientErrors = 0;

    /** @type {Map<string, Record<string, any>>} */
    const legacy = new Map();
    for (const sub of /** @type {("facts" | "sessions")[]} */ (["facts", "sessions"])) {
      const dir = path.join(this.root, sub);
      const subSt = lstatSyncStatus(dir);
      if (subSt.transient) { transientErrors++; continue; }
      if (!subSt.stat || subSt.stat.isSymbolicLink() || !subSt.stat.isDirectory()) continue;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) {
        if (/** @type {any} */ (err)?.code !== "ENOENT") transientErrors++;
        continue;
      }
      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        const res = this._readLegacyFileCached(sub, entry.name, path.join(dir, entry.name), dirty, seenKeys);
        if (res.transient) transientErrors++;
        if (res.page) legacy.set(res.page.id, res.page);
      }
    }

    /** @type {Record<string, any>[]} */
    const active = [];
    /** @type {Set<string>} */
    const managedIds = new Set();
    const markerSt = lstatSyncStatus(this.markerPath);
    if (markerSt.transient) transientErrors++;
    const wikiSt = lstatSyncStatus(this.wikiDir);
    if (wikiSt.transient) transientErrors++;
    const alloyDetected = this._managed(false) !== null;
    if (alloyDetected && wikiSt.stat && !wikiSt.stat.isSymbolicLink() && wikiSt.stat.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(this.wikiDir, { withFileTypes: true }); }
      catch (err) {
        if (/** @type {any} */ (err)?.code !== "ENOENT") transientErrors++;
        entries = [];
      }
      for (const entry of entries) {
        if (!ID_RE.test(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const folderPath = path.join(this.wikiDir, entry.name);
        managedIds.add(entry.name);
        const scan = this._scanHeadFolder(folderPath, entry.name, dirty, seenKeys, legacy.get(entry.name));
        if (scan.transient) transientErrors++;
        if (scan.current && scan.current.action !== "Archived") {
          active.push(scan.current);
        }
      }
    }
    for (const [id, leg] of legacy.entries()) {
      if (!managedIds.has(id)) active.push(leg);
    }

    /** @type {string[]} */
    const removed = [];
    if (transientErrors === 0) {
      for (const key of this._headCache.keys()) {
        if (!seenKeys.has(key)) {
          this._headCache.delete(key);
          removed.push(key);
        }
      }
    }
    this._persistHeadCache(dirty, removed);
    return { active, managedIds, legacy, alloyDetected, transientErrors };
  }

  /** Head-only async bounded-concurrency scan across all managed pages + legacy notes (never blocks Extension Host).
   * Distinguishes truly missing (`ENOENT`) from unavailable storage (`EIO`, `EACCES`, `ENETDOWN`, `ETIMEDOUT`, etc.). */
  async _scanHeadsAsync() {
    const rootStat = await lstatAsyncOrMissing(this.root);
    if (!rootStat) {
      if (this.requireExistingRoot) {
        throw unavailableStorageError(this.root, { code: "ENOENT" });
      }
      this.issues.clear();
      return { active: [], managedIds: new Set(), legacy: new Map(), alloyDetected: false, transientErrors: 0 };
    }
    if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
      throw unavailableStorageError(this.root, { code: "ENOTDIR" });
    }
    this._ensureCacheLoaded();
    this.issues.clear();
    const dirty = new Map();
    /** @type {Set<string>} */
    const seenKeys = new Set();
    let transientErrors = 0;

    /** @type {Map<string, Record<string, any>>} */
    const legacy = new Map();
    const legacyTasks = [];
    for (const sub of /** @type {("facts" | "sessions")[]} */ (["facts", "sessions"])) {
      const dir = path.join(this.root, sub);
      const subStat = await lstatAsyncOrMissing(dir);
      if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch (err) {
        if (/** @type {any} */ (err)?.code === "ENOENT") continue;
        throw unavailableStorageError(dir, err);
      }
      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        legacyTasks.push({ sub, name: entry.name, full: path.join(dir, entry.name) });
      }
    }
    const legacyResults = await mapConcurrent(legacyTasks, SCAN_CONCURRENCY, (t) =>
      this._readLegacyFileCachedAsync(t.sub, t.name, t.full, dirty, seenKeys)
    );
    for (const res of legacyResults) {
      if (res.transient) transientErrors++;
      if (res.page) legacy.set(res.page.id, res.page);
    }

    /** @type {Record<string, any>[]} */
    const active = [];
    /** @type {Set<string>} */
    const managedIds = new Set();
    const alloyDetected = (await this._managedAsync(false)) !== null;
    if (alloyDetected) {
      const wikiStat = await lstatAsyncOrMissing(this.wikiDir);
      if (wikiStat && !wikiStat.isSymbolicLink() && wikiStat.isDirectory()) {
        let entries;
        try { entries = await fs.promises.readdir(this.wikiDir, { withFileTypes: true }); }
        catch (err) {
          if (/** @type {any} */ (err)?.code === "ENOENT") entries = [];
          else throw unavailableStorageError(this.wikiDir, err);
        }
        const pageIds = entries
          .filter((e) => ID_RE.test(e.name) && !e.isSymbolicLink() && e.isDirectory())
          .map((e) => e.name);
        for (const id of pageIds) managedIds.add(id);
        const scans = await mapConcurrent(pageIds, SCAN_CONCURRENCY, (id) =>
          this._scanHeadFolderAsync(path.join(this.wikiDir, id), id, dirty, seenKeys, legacy.get(id))
        );
        for (const scan of scans) {
          if (scan.transient) transientErrors++;
          if (scan.current && scan.current.action !== "Archived") {
            active.push(scan.current);
          }
        }
      }
    }
    for (const [id, leg] of legacy.entries()) {
      if (!managedIds.has(id)) active.push(leg);
    }

    /** @type {string[]} */
    const removed = [];
    if (transientErrors === 0) {
      for (const key of this._headCache.keys()) {
        if (!seenKeys.has(key)) {
          this._headCache.delete(key);
          removed.push(key);
        }
      }
    }
    this._persistHeadCache(dirty, removed);
    return { active, managedIds, legacy, alloyDetected, transientErrors };
  }

  /**
   * List active (non-Archived, non-quarantined) pages (sync, head-only + cached).
   * @param {{chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   * @returns {Record<string, any>[]}
   */
  pages(opts = {}) {
    const { active } = this._scanHeads();
    if (opts.allScopes) return active;
    return active.filter((p) => visible(p, opts.chatId, opts.projectId));
  }

  /**
   * Async non-blocking list of active pages plus Alloy detection metadata (single head-only concurrent scan).
   * @param {{chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   * @returns {Promise<{pages: Record<string, any>[], alloyDetected: boolean}>}
   */
  async pagesWithMetaAsync(opts = {}) {
    const { active, alloyDetected } = await this._scanHeadsAsync();
    const pages = opts.allScopes ? active : active.filter((p) => visible(p, opts.chatId, opts.projectId));
    return { pages, alloyDetected };
  }

  /**
   * Async non-blocking list of active pages (head-only + bounded concurrency + local cache).
   * @param {{chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   * @returns {Promise<Record<string, any>[]>}
   */
  async pagesAsync(opts = {}) {
    return (await this.pagesWithMetaAsync(opts)).pages;
  }

  /**
   * Read a page (live head or specific revision), attaching `links`, `missing`, `backlinks`.
   * Only scans all revisions of the single requested page folder; uses head-only cache for wikilink resolution.
   * @param {string} id
   * @param {{revision?: string, chatId?: string, projectId?: string, allScopes?: boolean, withCurrent?: boolean}} [opts]
   */
  read(id, opts = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    const { active, managedIds, legacy } = this._scanHeads();
    const folderPath = path.join(this.wikiDir, id);
    const hasManaged = managedIds.has(id) || isRegularDir(folderPath);
    /** @type {Record<string, any> | null} */
    let page = null;
    let currentRevision = "";
    let scopeConflict = false;

    if (hasManaged) {
      const scan = this._scanFolder(folderPath, id);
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

    const visibleActive = opts.allScopes ? active : active.filter((p) => visible(p, opts.chatId, opts.projectId));
    const linkInfo = resolveLinks(visibleActive, page, { chatId: opts.chatId, projectId: opts.projectId });
    const result = { ...page, ...linkInfo };
    if (opts.withCurrent) {
      result.current_revision = currentRevision;
      result.scope_conflict = scopeConflict;
    }
    return result;
  }

  /**
   * Async non-blocking read of a single page (live head or specific revision) with wikilinks.
   * @param {string} id
   * @param {{revision?: string, chatId?: string, projectId?: string, allScopes?: boolean, withCurrent?: boolean}} [opts]
   */
  async readAsync(id, opts = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) return null;
    const { active, managedIds, legacy } = await this._scanHeadsAsync();
    const folderPath = path.join(this.wikiDir, id);
    const hasManaged = managedIds.has(id) || await isRegularDirAsync(folderPath);
    /** @type {Record<string, any> | null} */
    let page = null;
    let currentRevision = "";
    let scopeConflict = false;

    if (hasManaged) {
      const scan = await this._scanFolderAsync(folderPath, id);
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

    const visibleActive = opts.allScopes ? active : active.filter((p) => visible(p, opts.chatId, opts.projectId));
    const linkInfo = resolveLinks(visibleActive, page, { chatId: opts.chatId, projectId: opts.projectId });
    const result = { ...page, ...linkInfo };
    if (opts.withCurrent) {
      result.current_revision = currentRevision;
      result.scope_conflict = scopeConflict;
    }
    return result;
  }

  /**
   * Async non-blocking timeline history across all pages (or one page ID) with bounded concurrency.
   * @param {{id?: string, chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   */
  async historyAsync(opts = {}) {
    const rootStat = await lstatAsyncOrMissing(this.root);
    if (!rootStat) {
      if (this.requireExistingRoot) {
        throw unavailableStorageError(this.root, { code: "ENOENT" });
      }
      this.issues.clear();
      return [];
    }
    if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
      throw unavailableStorageError(this.root, { code: "ENOTDIR" });
    }
    this._ensureCacheLoaded();
    this.issues.clear();
    const dirty = new Map();
    const seenKeys = new Set();
    /** @type {Map<string, Record<string, any>>} */
    const legacy = new Map();
    const legacyTasks = [];
    for (const sub of /** @type {("facts" | "sessions")[]} */ (["facts", "sessions"])) {
      const dir = path.join(this.root, sub);
      if (!(await isRegularDirAsync(dir))) continue;
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        legacyTasks.push({ sub, name: entry.name, full: path.join(dir, entry.name) });
      }
    }
    for (const res of await mapConcurrent(legacyTasks, SCAN_CONCURRENCY, (t) =>
      this._readLegacyFileCachedAsync(t.sub, t.name, t.full, dirty, seenKeys)
    )) {
      if (res.page) legacy.set(res.page.id, res.page);
    }

    /** @type {Map<string, ReturnType<BrainWiki["_scanFolder"]>>} */
    const managed = new Map();
    const filterId = opts.id || "";
    if ((await this._managedAsync(false)) && await isRegularDirAsync(this.wikiDir)) {
      let entries;
      try { entries = await fs.promises.readdir(this.wikiDir, { withFileTypes: true }); } catch { entries = []; }
      const pageIds = entries
        .filter((e) => ID_RE.test(e.name) && !e.isSymbolicLink() && e.isDirectory() && (!filterId || e.name === filterId))
        .map((e) => e.name);
      const scans = await mapConcurrent(pageIds, SCAN_CONCURRENCY, async (id) => {
        const folderPath = path.join(this.wikiDir, id);
        const scan = await this._scanFolderAsync(folderPath, id);
        const leg = legacy.get(id);
        if (leg && scan.revisions.length) {
          const imported = scan.revisions.find((r) => r.action === "Imported");
          if (imported && imported.legacy_digest && imported.legacy_digest !== leg.legacy_digest) {
            this.issues.set(folderPath, "The legacy Markdown changed after import. Review both copies.");
          }
        }
        return { id, scan };
      });
      for (const { id, scan } of scans) managed.set(id, scan);
    }

    /** @type {Record<string, any>[]} */
    const rows = [];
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
   * Return full timeline history across all pages (or one page ID), including Archived and Conflict copies.
   * @param {{id?: string, chatId?: string, projectId?: string, allScopes?: boolean}} [opts]
   */
  history(opts = {}) {
    const { managed, legacy, transientErrors } = this._scanAll();
    if (transientErrors > 0) {
      throw new Error("Skipped Brain catalog rebuild because one or more pages were temporarily unreadable.");
    }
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
   * Uses head-only `_scanHeads()` (reusing local head cache) for active title uniqueness and scans
   * revisions `1..N` ONLY for the single target `pageId`, never reading unrelated page histories.
   * @param {{
   *   id?: string, revision?: string, expected?: string, title?: string, body?: string,
   *   category?: string, scope?: string, owner?: string, owner_title?: string, summary?: string,
   *   action?: "Archived" | "", chatId?: string, projectId?: string, sources?: Record<string, any>[],
   *   enforceScope?: boolean, upsertByTitle?: boolean,
   *   onBeforeCommit?: (info: {pageId: string, expected: string, nextRevision: string, scope: string, owner: string}) => void,
   *   onAfterPublish?: (info: {page: Record<string, any>}) => void,
   *   onCommitError?: (err: unknown) => void, signal?: AbortSignal
   * }} input
   */
  save(input) {
    return this._withWriteLock(() => {
      const { active, managedIds, legacy, transientErrors } = this._scanHeads();
      if (transientErrors > 0) {
        throw new Error("Brain folder could not be read completely. Retry shortly.");
      }
      const actionOverride = input.action || "";
      if (actionOverride && actionOverride !== "Archived") {
        throw new Error(`Unsupported save action: ${actionOverride}`);
      }
      let expected = input.expected ?? input.revision ?? "";
      let isExisting = !!input.id;
      let pageId = isExisting ? String(input.id) : "";

      if (!isExisting && input.upsertByTitle && actionOverride !== "Archived") {
        const upsertTitle = clean(input.title ?? "", MAX_TITLE);
        const upsertScope = input.scope || (input.projectId ? "project" : "global");
        const upsertOwner = upsertScope === "global"
          ? ""
          : upsertScope === "project"
            ? String(input.owner ?? input.projectId ?? "")
            : String(input.owner ?? input.chatId ?? "");
        if (upsertTitle) {
          const folded = casefold(upsertTitle);
          const match = active.find((p) => p.scope === upsertScope && p.owner === upsertOwner && casefold(p.title) === folded);
          if (match) {
            isExisting = true;
            pageId = match.id;
            expected = match.revision;
          }
        }
      }

      if (!isExisting) pageId = crypto.randomUUID().replace(/-/g, "");
      if (!ID_RE.test(pageId)) throw new Error("Invalid page ID.");

      const targetFolder = path.join(this.wikiDir, pageId);
      const existingScan = managedIds.has(pageId) ? this._scanFolder(targetFolder, pageId) : undefined;
      if (existingScan && existingScan.transientErrors > 0) {
        throw new Error("Brain folder could not be read completely. Retry shortly.");
      }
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
        for (const other of active) {
          if (other.id === pageId) continue;
          if (other.scope === scope && other.owner === owner && casefold(other.title) === folded) {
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
      this._invalidateHead(pageId);
      input.onAfterPublish?.({ page: newPage });

      // Update catalogs using the already-computed active list (zero extra directory scan on incremental updates).
      const nextActive = active.filter((p) => p.id !== pageId);
      if (newPage.action !== "Archived") nextActive.push(newPage);
      try {
        this._updateCatalogs(written, false, nextActive);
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
      const { active, managedIds, legacy, transientErrors } = this._scanHeads();
      if (transientErrors > 0) {
        throw new Error("Brain folder could not be read completely. Retry shortly.");
      }
      const scan = managedIds.has(id) ? this._scanFolder(path.join(this.wikiDir, id), id) : undefined;
      if (scan && scan.transientErrors > 0) {
        throw new Error("Brain folder could not be read completely. Retry shortly.");
      }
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
        for (const other of active) {
          if (other.id === id) continue;
          if (other.scope === original.scope && other.owner === original.owner && casefold(other.title) === folded) {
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
      this._invalidateHead(id);
      const nextActive = active.filter((p) => p.id !== id);
      nextActive.push(restored);
      try {
        this._updateCatalogs([restored], false, nextActive);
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
   * @param {Record<string, any>[]} [newRevisions] @param {boolean} [forceRebuild] @param {Record<string, any>[] | null} [knownActive] */
  _updateCatalogs(newRevisions = [], forceRebuild = false, knownActive = null) {
    const logPath = path.join(this.wikiDir, "log.md");
    const incremental = !forceRebuild && !this.catalogError && isRegularFile(logPath);
    if (incremental) {
      let active;
      if (Array.isArray(knownActive)) {
        active = [...knownActive];
      } else {
        const scanned = this._scanHeads();
        if (scanned.transientErrors > 0) {
          throw new Error("Skipped Brain index update because one or more pages were temporarily unreadable.");
        }
        active = scanned.active;
      }
      active.sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
      const indexText = "# Brain index\n\n" + (active.length ? active.map((p) => this._indexLine(p)).join("\n") + "\n" : "");
      atomicReplace(path.join(this.wikiDir, "index.md"), indexText);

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

    const { managed, legacy, transientErrors } = this._scanAll();
    if (transientErrors > 0) {
      throw new Error("Skipped Brain catalog rebuild because one or more pages were temporarily unreadable.");
    }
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
