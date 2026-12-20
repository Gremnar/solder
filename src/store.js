// @ts-check
"use strict";
/**
 * Chats saved as one JSON file each, in Solder's global storage, each marked with its home: the workspace folder it
 * was started in. A window lists the chats whose home is one of its folders, so adding a folder to the window (which
 * makes it a different workspace to VS Code) doesn't hide them, and a chat follows its folder into any window.
 *
 * Every VS Code window has its own store over the same files, and a chat can be open in two of them. So a window
 * remembers each chat's file as it last read or wrote it, and looks again before using or saving its copy:
 * - a chat another window changed is read again when it's next opened here;
 * - a save from a copy that's behind (a pin, a rename, a model picked) is made to the chat as the file has it now,
 *   so the turns added in the other window stay;
 * - a copy that's only behind doesn't bring back a chat the other window deleted;
 * - when both windows added turns, both are kept: this window's under the chat's name, the other's as a copy.
 */
const { TEXTS } = require("./prompt.js");
const { taskStart, modelOf, recoverMcpCall, recoveredMeta, labelOfCall, WRAPPERS } = require("./mcp-flow.js");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/** @typedef {{stamp: string, hash: string, body: string, set: Record<string, any>}} Revision */

/** @type {Map<string, {chat: any, close?: () => void}>} */
const batches = new Map();

/** @param {any} chat */
function ownsBatch(chat) {
  return !!chat?.batchOwner && batches.get(chat.batchOwner.id)?.chat === chat;
}

/** Publish the owner before dispatching the first call and keep it through
 * the final settlement, including silent model waits. @param {any} chat */
function beginBatch(chat) {
  if (ownsBatch(chat)) return;
  const id = crypto.randomBytes(16).toString("hex");
  chat.batchOwner = { pid: process.pid, id };
  batches.set(id, { chat });
}

/** @param {any} chat */
function endBatch(chat) {
  const id = chat.batchOwner?.id;
  const batch = ownsBatch(chat) ? batches.get(id) : null;
  delete chat.batchOwner;
  if (batch) {
    batches.delete(id);
    batch.close?.();
  }
}

/** A local, empty SQLite file gives us a kernel-held lock that vanishes on
 * process exit. No heartbeat, PID lifetime or wall clock determines ownership.
 * The random filename belongs only to this run. Never reuse another run's lock.
 * @param {any} chat @param {string} folder */
function holdBatch(chat, folder) {
  const owner = chat.batchOwner;
  const batch = batches.get(owner?.id);
  if (!batch || batch.chat !== chat || batch.close) return;
  let DatabaseSync;
  try { ({ DatabaseSync } = require("node:sqlite")); }
  catch {
    // Older extension hosts without SQLite retain the previous process guard.
    owner.guard = "process";
    batch.close = () => {};
    return;
  }
  const file = path.join(folder, owner.id + ".batch");
  const db = new DatabaseSync(file);
  try { db.exec("BEGIN EXCLUSIVE"); }
  catch (error) { db.close(); throw error; }
  owner.guard = "lock";
  batch.close = () => {
    try { db.close(); } catch { /* process exit releases the lock */ }
    try { fs.unlinkSync(file); } catch { /* an unlocked empty file is harmless */ }
  };
}

/** @param {any} owner @param {string} [folder] */
function batchAlive(owner, folder) {
  if (!owner || !/^[a-f0-9]{32}$/.test(owner.id)) return false;
  if (batches.has(owner.id)) return true;
  if (owner.guard === "lock") {
    // Only a store can resolve this marker. A raw snapshot never grants a run.
    if (!folder) return true;
    const file = path.join(folder, owner.id + ".batch");
    try { fs.statSync(file); }
    catch (error) { return /** @type {any} */ (error).code !== "ENOENT"; }
    let db;
    try {
      const { DatabaseSync } = require("node:sqlite");
      db = new DatabaseSync(file, { readOnly: true });
      db.prepare("PRAGMA schema_version").get();
      return false;
    } catch { return true; } // busy or unreadable, so no evidence of abandonment
    finally { db?.close(); }
  }
  if (owner.guard !== "process" || owner.pid === process.pid || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff) return false;
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return /** @type {any} */ (error).code !== "ESRCH"; }
}

/** What you set on a chat, apart from what's said in it: carried onto the other window's turns when a copy is behind. */
const SETTABLE = ["title", "titleSource", "titledAt", "pinned", "archived", "model", "effort", "folder", "project", "notes", "pasteUnasked"];
const USAGE_TOTALS = ["tokens", "side", "assistTokens"];
/** Caps on searchable body length per chat and total in-memory search/chat caches. */
const MAX_SEARCH_BODY_CHARS = 400_000;
const MAX_SEARCH_INDEX_CHARS = 24_000_000;
const MAX_HELD_CHATS = 24;
const MAX_HELD_BYTES = 32_000_000;
const SEARCH_STAMP_TTL_MS = 2_000;

const sha = (/** @type {string} */ text) => crypto.createHash("sha1").update(text).digest("hex");
/** What's said in a chat, as one value to compare: its messages and its summary. @param {any} chat */
const bodyOf = (chat) => sha(JSON.stringify([chat.messages, chat.compaction ?? null]));
const same = (/** @type {any} */ a, /** @type {any} */ b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What's set on a chat that may merge into an MCP attempt marker's write: how it's shown, not what it does. */
const COSMETIC = ["title", "titleSource", "titledAt", "pinned", "archived"];
/** What's set on a chat that's part of what an MCP call was approved in. */
const CONTEXT_SETTINGS = ["effort", "folder", "project", "notes", "pasteUnasked"];

/** An MCP attempt marker's write found the chat's approved context changed, and wrote nothing. */
class ContextChanged extends Error {
  /** @param {"model" | "settings" | "turns" | "owner" | "deleted"} reason */
  constructor(reason) {
    super(`The chat changed (${reason}) since the MCP call was approved.`);
    this.name = "ContextChanged";
    this.reason = reason;
  }
}

const sha256 = (/** @type {string} */ text) => crypto.createHash("sha256").update(text).digest("hex");

/** A message as the approved context sees it: without its MCP record, which the attempt marker writes under it. @param {any} message */
function withoutMcp(message) {
  if (!message?.meta || typeof message.meta !== "object" || !Object.hasOwn(message.meta, "mcp")) return message;
  const { mcp: _mcp, ...meta } = message.meta;
  const { meta: _meta, ...rest } = message;
  return Object.keys(meta).length ? { ...rest, meta } : rest; // a meta that held only the record wasn't there before it
}

/** The attempt states the marker's own write leaves or replaces: the attempt it begins (sending), or begins again (unsent). */
const MARKED = new Set(["sending", "unsent"]);

/**
 * The task's first message as the approved context sees it: its MCP record without what the attempt marker's own
 * write changes (attempts sending or unsent), so the marker leaves the context as it was, while a Skip planted on it,
 * another version or any other attempt still counts (security review S6). A record left with nothing but its version
 * reads as none, as before the marker made it. @param {any} message
 */
function markerView(message) {
  const record = message?.meta?.mcp;
  if (!record || typeof record !== "object" || Array.isArray(record)) return message;
  const { attempts, ...rest } = record;
  const plain = !!attempts && typeof attempts === "object" && !Array.isArray(attempts);
  const kept = plain ? Object.fromEntries(Object.entries(attempts).filter(([, attempt]) => !MARKED.has(attempt?.state))) : attempts;
  const view = { ...rest, ...(kept === undefined || (plain && !Object.keys(kept).length) ? {} : { attempts: kept }) };
  if (Object.keys(view).length === 1 && view.v === 1) return withoutMcp(message);
  return { ...message, meta: { ...message.meta, mcp: view } };
}

/**
 * What an MCP call was approved in (plan B3.4): the chat's model (the organisation's lock honoured), its effort,
 * folder, project, notes and paste choice, the batch owner, the task's first message (where and what), and every
 * message with the summary. mcp_call is alone in its reply, so nothing joins the chat between the approval and the
 * outcome: a result or a message added after it counts (security review S6), and so does every MCP record but what
 * the attempt marker itself writes on the task's first message. Titles, pins and usage aren't part of it. Frozen,
 * with its SHA-256 as `hash`. @param {any} chat @param {any} settings
 */
function approvedContextOf(chat, settings) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  const marker = messages.length ? taskStart(chat) : -1;
  const fields = {
    model: modelOf(chat, settings || {}) ?? null,
    ...Object.fromEntries(CONTEXT_SETTINGS.map((name) => [name, chat?.[name] ?? null])),
    owner: chat?.batchOwner?.id ?? null,
    marker,
    markerHash: marker >= 0 ? sha256(JSON.stringify(markerView(messages[marker]))) : "",
    messages: sha256(JSON.stringify([messages.map((message, index) => index === marker ? markerView(message) : message), chat?.compaction ?? null])),
  };
  return Object.freeze({ ...fields, hash: sha256(JSON.stringify(fields)) });
}

/**
 * The first way a context differs from the expected one, as ContextChanged's reason, or "" when it doesn't.
 * @param {any} actual @param {any} expected @returns {"" | "model" | "settings" | "turns" | "owner"}
 */
function contextDiffers(actual, expected) {
  if (!expected || typeof expected !== "object") return "turns";
  if (actual.owner !== expected.owner) return "owner";
  if (actual.model !== expected.model) return "model";
  if (CONTEXT_SETTINGS.some((name) => !same(actual[name], expected[name]))) return "settings";
  if (actual.hash !== expected.hash) return "turns";
  return "";
}

/**
 * Serialize a chat once, returning both its JSON text and its exact `bodyOf(chat)` hash without double-stringifying
 * `chat.messages` (which can be megabytes on long multi-compaction chats). @param {any} chat
 */
function serializeChat(chat) {
  const messagesJson = JSON.stringify(chat.messages);
  const hasCompaction = chat.compaction !== undefined;
  const compactionJson = JSON.stringify(chat.compaction ?? null);
  const body = sha(`[${messagesJson},${compactionJson}]`);
  /** @type {Record<string, any>} */
  const outer = {};
  for (const [k, v] of Object.entries(chat)) {
    if (k === "messages" || k === "compaction") continue;
    outer[k] = v;
  }
  const base = JSON.stringify(outer);
  const tail = [`"messages":${messagesJson}`, ...(hasCompaction ? [`"compaction":${compactionJson}`] : [])].join(",");
  const text = base === "{}" ? `{${tail}}` : `${base.slice(0, -1)},${tail}}`;
  return { text, body };
}

/** A file's stamp: "" when it isn't there, null when that can't be told (a drive that didn't answer). @param {string} file */
function stampOf(file) {
  try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}`; }
  catch (error) { return /** @type {any} */ (error)?.code === "ENOENT" ? "" : null; }
}

/** How far into a chat file its list entry is looked for before the whole file is read instead. */
const HEAD_MAX_BYTES = 256 * 1024;
const HEAD_CHUNK_BYTES = 16 * 1024;
/** How much of a file's end is looked at for its compaction: a little first, then enough for a long summary. */
const TAIL_BYTES = [4 * 1024, 128 * 1024];
const MESSAGES_KEY = Buffer.from('"messages"');
const COMPACTION_KEY = Buffer.from(',"compaction":');

/**
 * A chat's outer fields, read from the start of its file without its messages: serializeChat writes every outer field
 * before "messages", and a list entry needs nothing after it. null whenever the file isn't plainly in that shape, so
 * the whole file is read as before: written by 0.3.26 or earlier (its usage and home come after its messages), named
 * for another chat, not ending with its compaction, messages that aren't a list, no messages in the first 256 KB, or
 * anything else unusual. @param {string} file @param {string} id the chat the file is named for @returns {any}
 */
function readHead(file, id) {
  let fd;
  try { fd = fs.openSync(file, "r"); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    // A whole file ends as serializeChat ends a chat: its compaction (null or an object) last, after its messages. Those
    // bytes can't be inside a string, where a quote is always escaped, so a file cut short doesn't end that way.
    let whole = false;
    for (const want of TAIL_BYTES) {
      const tail = Buffer.alloc(Math.min(want, size));
      if (fs.readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length) return null; // cut while read
      const key = tail.lastIndexOf(COMPACTION_KEY);
      if (key < 0) { if (tail.length < size) continue; break; }
      const rest = tail.subarray(key + COMPACTION_KEY.length).toString("utf8").trimEnd();
      if (!rest.endsWith("}")) break;
      const compaction = JSON.parse(rest.slice(0, -1));
      whole = compaction === null || (typeof compaction === "object" && !Array.isArray(compaction));
      break;
    }
    if (!whole) return null;
    // JSON's structure is all ASCII, and no byte of a multi-byte UTF-8 character is, so the bytes are scanned as is.
    // Only the bytes read so far (below `have`) are ever looked at.
    const head = Buffer.allocUnsafe(Math.min(size, HEAD_MAX_BYTES));
    let have = 0, depth = 0, inString = false, escaped = false, expectKey = false;
    let keyStart = -1, keyEnd = -1, lastComma = -1, listAt = -1;
    for (let at = 0; ; at++) {
      if (at >= have) {
        if (have >= head.length) return null;
        const got = fs.readSync(fd, head, have, Math.min(HEAD_CHUNK_BYTES, head.length - have), have);
        if (!got) return null;
        have += got;
      }
      const byte = head[at];
      if (listAt >= 0) {
        if (byte !== 0x5b) return null; // "messages": [
        const outer = JSON.parse(head.subarray(0, lastComma).toString("utf8") + "}");
        const usage = outer?.usage;
        if (outer?.id !== id || typeof outer.home !== "string" || !usage || typeof usage !== "object" || Array.isArray(usage)) return null;
        return outer;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === 0x5c) escaped = true;
        else if (byte === 0x22) { inString = false; if (keyStart >= 0 && keyEnd < 0) keyEnd = at + 1; }
      } else if (byte === 0x22) {
        inString = true;
        if (depth === 1 && expectKey) { keyStart = at; keyEnd = -1; expectKey = false; }
      } else if (byte === 0x7b || byte === 0x5b) {
        if (depth === 0 && byte !== 0x7b) return null;
        depth++;
        if (depth === 1) expectKey = true;
      } else if (byte === 0x7d || byte === 0x5d) {
        if (--depth <= 0) return null; // the chat ended with no messages
      } else if (depth === 1 && byte === 0x2c) {
        lastComma = at;
        expectKey = true;
      } else if (depth === 1 && byte === 0x3a) {
        if (keyStart >= 0 && keyEnd > keyStart && head.subarray(keyStart, keyEnd).equals(MESSAGES_KEY)) {
          if (lastComma < 0) return null; // messages first: nothing to list it by
          listAt = at + 1;
        }
        keyStart = -1;
      } else if (depth === 0 && byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) return null;
    }
  } catch { return null; } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** A home as it's compared: one form per folder, whatever the case or a trailing slash. @param {string | undefined} home */
function homeKey(home) {
  return home ? path.resolve(home).toLowerCase() : "";
}

class ChatStore {
  /**
   * @param {string} folder Solder's global storage (its chats are in folder/chats)
   * @param {{homes?: () => string[], homeOf?: (chat: any) => string, settings?: () => any}} [scope] the window's
   *   folders ([] for none), the home a new chat gets, and the settings (for an MCP call's approved context)
   */
  constructor(folder, scope = {}) {
    this.folder = path.join(folder, "chats");
    this.batchAlive = (/** @type {any} */ owner) => batchAlive(owner, this.folder);
    fs.mkdirSync(this.folder, { recursive: true });
    this.homes = scope.homes || (() => []);
    this.homeOf = scope.homeOf || (() => "");
    /** The settings an MCP call's approved context is told with (the chat's model). */
    this.settings = scope.settings || (() => ({}));
    /** The last pass over the folder, kept for a moment (see all). @type {{at: number, items: any[]} | null} */
    this.listed = null;
    /** The last pass that could list the folder: what's shown while it can't be (see all). @type {any[]} */
    this.lastListed = [];
    /** @type {Map<string, any>} whole chats, once opened (LRU-bounded) */
    this.cache = new Map();
    /** @type {Map<string, number>} estimated byte size per held chat for bounded cache eviction */
    this._cacheBytes = new Map();
    this._cacheTotalBytes = 0;
    /** Optional hook returning chat IDs that must not be evicted from `this.cache` (e.g. open/running chats). @type {() => Iterable<string>} */
    this.pinnedIds = () => [];
    /** @type {Map<string, Promise<void>>} each chat's save in progress, so the next waits for it */
    this.saving = new Map();
    /** Chats deleted in this window: a save that was waiting (or writing) when one went doesn't bring it back. */
    this.removed = new Set();
    /** A lookup can observe a peer deletion before a delayed Send settles. IDs only. @type {Set<string>} */
    this.missing = new Set();
    /** @type {Map<string, {stamp: string, summary: any}>} each file's list entry, until the file changes */
    this.summaries = new Map();
    /** @type {Map<string, {stamp: string, validatedAt: number, title: string, titleLow: string, body: string, bodyLow: string, chars: number}>} cached searchable chat text (no raw tool output) */
    this.searchIndex = new Map();
    this._searchIndexChars = 0;
    /**
     * Each chat's file as this window last read or wrote it: its stamp ("" for no file), its text and what's said in
     * it as hashes, and what was set on it. What another window did since is told from these.
     * @type {Map<string, Revision>}
     */
    this.known = new Map();
    /** Peer revision already merged into this exact object, pending a
     * successful write. @type {WeakMap<object, {base: Revision, peer: Revision}>} */
    this.merged = new WeakMap();
    /** @type {Map<string, string>} by chat: the copy that holds another window's turns, when both added some */
    this.copies = new Map();
  }

  /** This window's chats, newest first: {id, title, updated, pinned, archived, project}. */
  list() {
    const homes = new Set(this.homes().map(homeKey));
    if (!homes.size) homes.add(""); // no folder open: the chats started with none
    return this.all().filter((summary) => homes.has(homeKey(summary.home)))
      .map(({ id, title, updated, pinned, archived, project }) => ({ id, title, updated, pinned, archived, project }));
  }

  /**
   * Every chat there is, newest first, whichever window it was started in: a project's chats are found by the
   * project they name, not by the window. {id, title, updated, pinned, archived, home, project}
   */
  all() {
    // One pass over the folder serves a whole redraw (which asks three times), and the next for a moment: where the
    // profile's storage is on a network drive, every chat file is a round trip. Anything this store saves or removes
    // throws it away at once; a chat changed by another window shows a moment later.
    if (this.listed && Date.now() - this.listed.at < 1000) return this.listed.items.slice();
    let names;
    // The folder can't be listed just now (a profile on a network drive): the last good list, never "no chats".
    try { names = fs.readdirSync(this.folder); } catch { return this.lastListed.slice(); }
    const found = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const summary = this.summary(name);
      if (summary) found.push(summary);
    }
    found.sort((a, b) => b.updated - a.updated);
    this.listed = { at: Date.now(), items: found };
    this.lastListed = found;
    return found.slice();
  }

  /** A file's list entry, read again only when the file changed (the chats of every workspace live here). @param {string} name */
  summary(name) {
    let stat;
    try { stat = fs.statSync(path.join(this.folder, name)); } catch { return null; }
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    const known = this.summaries.get(name);
    if (known && known.stamp === stamp) return known.summary;
    // This window's own copy when the file is as it left it; the file's, when another window wrote it since. From a
    // file, the fields before its messages are enough when it was written that way: every start lists every chat.
    const id = name.slice(0, -5);
    const mine = this.cache.get(id);
    const chat = mine && (this.saving.has(id) || this.known.get(id)?.stamp === stamp) ? mine
      : readHead(this.file(id), id) ?? this.read(id) ?? mine;
    const summary = chat ? { id: chat.id, title: chat.title, updated: chat.updated, pinned: !!chat.pinned, archived: !!chat.archived,
      home: chat.home ?? "", project: typeof chat.project === "string" ? chat.project : "" } : null;
    this.summaries.set(name, { stamp, summary });
    return summary;
  }

  /**
   * Search across chats by title, user messages, assistant replies, and step one-line summaries (never raw tool output).
   * Uses pre-lowercased, bounded cached entries so repeated keystrokes are fast and auto-invalidate on changes.
   * @param {string} query @param {string[]} ids chat ids in display order @returns {{id: string, snippet: string}[]}
   */
  search(query, ids) {
    const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    /** @type {{id: string, snippet: string}[]} */
    const hits = [];
    for (const id of ids) {
      if (this.removed.has(id)) continue;
      const entry = this._searchable(id);
      if (!entry) continue;
      const hit = matchSearchEntry(entry, terms);
      if (hit !== null) hits.push({ id, snippet: hit });
    }
    return hits;
  }

  /**
   * Asynchronous cancellable chat search: reuses validated search stamps while typing, reads uncached transcripts
   * asynchronously via `fs.promises`, and aborts immediately when a newer query supersedes this one.
   * @param {string} query @param {string[]} ids @param {{isCancelled?: () => boolean}} [options]
   * @returns {Promise<{id: string, snippet: string}[]>}
   */
  async searchAsync(query, ids, options = {}) {
    const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const cancelled = () => !!options.isCancelled?.();
    /** @type {{id: string, snippet: string}[]} */
    const hits = [];
    for (const id of ids) {
      if (cancelled()) return [];
      if (this.removed.has(id)) continue;
      const entry = await this._searchableAsync(id, cancelled);
      if (cancelled()) return [];
      if (!entry) continue;
      const hit = matchSearchEntry(entry, terms);
      if (hit !== null) hits.push({ id, snippet: hit });
    }
    return hits;
  }

  /** @param {string} id @param {any} chat @param {string} stamp */
  _indexSearchEntry(id, chat, stamp) {
    const entry = buildSearchEntry(chat, stamp);
    const prev = this.searchIndex.get(id);
    if (prev) {
      this.searchIndex.delete(id);
      this._searchIndexChars -= prev.chars;
    }
    this.searchIndex.set(id, entry);
    this._searchIndexChars += entry.chars;
    while (this._searchIndexChars > MAX_SEARCH_INDEX_CHARS && this.searchIndex.size > 1) {
      const oldestKey = this.searchIndex.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.searchIndex.get(oldestKey);
      this.searchIndex.delete(oldestKey);
      if (oldest) this._searchIndexChars -= oldest.chars;
    }
    return entry;
  }

  /** @param {string} id */
  _searchable(id) {
    const now = Date.now();
    const cached = this.searchIndex.get(id);
    const mine = this.cache.get(id);
    const saving = this.saving.has(id);
    if (cached && !saving && now - cached.validatedAt < SEARCH_STAMP_TTL_MS && !mine) {
      this.searchIndex.delete(id);
      this.searchIndex.set(id, cached);
      return cached;
    }
    const stamp = stampOf(this.file(id));
    if (stamp === null) return null;
    if (cached && cached.stamp === stamp && !(mine && saving)) {
      cached.validatedAt = now;
      this.searchIndex.delete(id);
      this.searchIndex.set(id, cached);
      return cached;
    }
    const chat = mine && (saving || this.known.get(id)?.stamp === stamp) ? mine : this.read(id) ?? mine;
    if (!chat) return null;
    return this._indexSearchEntry(id, chat, stamp);
  }

  /** @param {string} id @param {() => boolean} cancelled */
  async _searchableAsync(id, cancelled) {
    const now = Date.now();
    const cached = this.searchIndex.get(id);
    const mine = this.cache.get(id);
    const saving = this.saving.has(id);
    // Reuse recently validated stamp without hitting the filesystem during rapid keystrokes.
    if (cached && !saving && now - cached.validatedAt < SEARCH_STAMP_TTL_MS && !(mine && this.known.get(id)?.stamp !== cached.stamp)) {
      this.searchIndex.delete(id);
      this.searchIndex.set(id, cached);
      return cached;
    }
    const file = this.file(id);
    let stamp = "";
    try {
      const stat = await fs.promises.stat(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch (error) {
      if (/** @type {any} */ (error)?.code === "ENOENT") stamp = "";
      else return null;
    }
    if (cancelled()) return null;
    if (cached && cached.stamp === stamp && !(mine && saving)) {
      cached.validatedAt = Date.now();
      this.searchIndex.delete(id);
      this.searchIndex.set(id, cached);
      return cached;
    }
    let chat = mine && (saving || this.known.get(id)?.stamp === stamp) ? mine : null;
    if (!chat && stamp) {
      try {
        const text = await fs.promises.readFile(file, "utf8");
        if (cancelled()) return null;
        chat = parse(text);
      } catch { chat = null; }
    }
    if (!chat) chat = mine ?? null;
    if (!chat) return null;
    return this._indexSearchEntry(id, chat, stamp);
  }

  /** Track a chat in the LRU-bounded `this.cache`, evicting unpinned idle chats when over budget. @param {string} id @param {any} chat @param {number} [estBytes] */
  _cacheSet(id, chat, estBytes) {
    this.missing.delete(id);
    const prev = this._cacheBytes.get(id) || 0;
    this.cache.delete(id);
    this.cache.set(id, chat);
    const size = typeof estBytes === "number" && estBytes > 0 ? estBytes : estimateChatBytes(chat);
    this._cacheBytes.set(id, size);
    this._cacheTotalBytes += size - prev;
    if (this.cache.size <= MAX_HELD_CHATS && this._cacheTotalBytes <= MAX_HELD_BYTES) return;
    const pinned = new Set(this.pinnedIds());
    for (const oldId of [...this.cache.keys()]) {
      if (this.cache.size <= MAX_HELD_CHATS && this._cacheTotalBytes <= MAX_HELD_BYTES) break;
      if (oldId === id || pinned.has(oldId) || this.saving.has(oldId)) continue;
      this._cacheDelete(oldId);
    }
  }

  /** @param {string} id */
  _cacheDelete(id) {
    this.cache.delete(id);
    const prev = this._cacheBytes.get(id) || 0;
    this._cacheBytes.delete(id);
    this._cacheTotalBytes = Math.max(0, this._cacheTotalBytes - prev);
  }

  /**
   * A chat, as this window has it, or as its file has it when another window changed it since (null when it was
   * deleted there, or was never saved). A window has one object for a chat, for as long as it's open: a chat read
   * again is that same object with the file's contents, so whoever holds it has the chat as it is now, and no older
   * copy is left anywhere to be saved by mistake. @param {string} id
   */
  load(id) {
    const mine = this.cache.get(id);
    if (mine && (this.saving.has(id) || ownsBatch(mine))) return mine;
    const file = this.file(id);
    const stamp = stampOf(file);
    const known = this.known.get(id);
    if (mine) {
      if (stamp === null) return mine; // drive didn't answer: keep current copy
      if (known && stamp === known.stamp) { this._cacheSet(id, mine); return mine.batchOwner ? this.view(mine) : mine; }
      if (stamp === "") {
        if (!known || known.stamp === "") { this._cacheSet(id, mine); return mine; }
        // Deleted in another window: gone here too.
        this._cacheDelete(id);
        this.known.delete(id);
        this.missing.add(id);
        if (this.missing.size > 32) this.missing.delete([...this.missing][0]);
        return null;
      }
      // Single read + single hash when stamp changed (eliminates prior 3x sync read in refresh/load).
      const text = this.text(id);
      if (text === null) return mine;
      const hash = sha(text);
      if (known && hash === known.hash) {
        known.stamp = stamp;
        this._cacheSet(id, mine);
        return mine;
      }
      const parsed = this.view(parse(text));
      if (!parsed) return mine;
      for (const key of Object.keys(mine)) delete mine[key];
      const merged = Object.assign(mine, parsed);
      this._cacheSet(id, merged, text.length);
      this.known.set(id, { stamp, hash, body: bodyOf(merged), set: settable(merged) });
      return merged;
    }
    const text = this.text(id);
    const chat = text === null ? null : this.view(parse(text));
    if (chat) {
      this._cacheSet(id, chat, /** @type {string} */ (text).length);
      this.known.set(id, { stamp: stamp ?? "", hash: sha(/** @type {string} */ (text)), body: bodyOf(chat), set: settable(chat) });
    }
    return chat;
  }

  /**
   * Brings the chat a window is showing up to date: "same" when its file is as this window left it; "changed" when
   * another window changed it since (the chat, the same object, now has the file's contents); "gone" when it was
   * deleted there. Performs at most ONE disk read and ONE SHA pass. With `force`, the file is read even when its stamp
   * is as this window knew it: another window's same-size edit can leave the time and size as they were.
   * @param {any} chat @param {{force?: boolean}} [options] @returns {"same" | "changed" | "gone"}
   */
  refresh(chat, { force = false } = {}) {
    if (this.removed.has(chat.id)) return "gone";
    // Not one of this store's (new, and not saved yet), or in this window's hands: as it is.
    if (this.cache.get(chat.id) !== chat || this.saving.has(chat.id) || ownsBatch(chat)) return "same";
    const file = this.file(chat.id);
    const stamp = stampOf(file);
    if (stamp === null) return "same";
    const known = this.known.get(chat.id);
    // An interrupted batch's results, filled in as a reader sees them: a change to the chat whatever the file says.
    let filled = false;
    if (known && stamp === known.stamp) {
      if (chat.batchOwner && !this.batchAlive(chat.batchOwner)) { this.view(chat); filled = true; }
      // Forced, the file is read again: another window's edit can leave its stamp as it was.
      if (!force) return filled ? "changed" : "same";
    }
    if (stamp === "") {
      if (!known || known.stamp === "") return "same";
      this._cacheDelete(chat.id);
      this.known.delete(chat.id);
      this.listed = null; // the draft may now be reachable under a fresh ID
      return "gone";
    }
    const text = this.text(chat.id);
    if (text === null) return "same";
    const hash = sha(text);
    if (known && hash === known.hash) {
      known.stamp = stamp;
      return filled ? "changed" : "same";
    }
    const parsed = this.view(parse(text));
    if (!parsed) return "same";
    for (const key of Object.keys(chat)) delete chat[key];
    Object.assign(chat, parsed);
    this._cacheSet(chat.id, chat, text.length);
    this.known.set(chat.id, { stamp, hash, body: bodyOf(chat), set: settable(chat) });
    return "changed";
  }

  /** A chat as this window holds it, without looking at its file (the one a task here is working in). @param {string} id */
  held(id) {
    return this.cache.get(id) ?? null;
  }

  /** Final consent check for a visual turn. A matching timestamp alone isn't sufficient,
   * and an unavailable chat file can't authorize transport. @param {string} id */
  atKnownRevision(id) {
    if (this.removed.has(id) || this.saving.has(id)) return false;
    const file = this.file(id);
    const known = this.known.get(id);
    if (!known?.hash) return stampOf(file) === "";
    const text = this.text(id);
    return text !== null && sha(text) === known.hash;
  }

  /** Whether a chat's file isn't as this window last read or wrote it: changed, or deleted, by another. @param {string} id */
  changedElsewhere(id) {
    const file = this.file(id);
    const stamp = stampOf(file);
    if (stamp === null) return false; // can't tell: as this window has it
    const known = this.known.get(id);
    if (!known) return stamp !== "";
    if (stamp === known.stamp) return false;
    if (stamp === "") return true;
    // A stamp alone can move (a network drive can give a file's time differently later): only other text is a change.
    const text = this.text(id);
    if (text === null) return false;
    if (sha(text) !== known.hash) return true;
    known.stamp = stamp;
    return false;
  }

  /** Consume a confirmed peer deletion for an offscreen draft. An unknown ID,
   * unsaved chat, local removal or unreadable drive is not evidence. @param {string} id */
  takePeerDeletion(id) {
    if (this.removed.has(id) || this.saving.has(id) || ownsBatch(this.cache.get(id)) ||
        (!this.known.get(id)?.stamp && !this.missing.has(id)) || stampOf(this.file(id)) !== "") return false;
    this._cacheDelete(id);
    this.known.delete(id);
    this.missing.delete(id);
    this.listed = null;
    return true;
  }

  /** For sensitive Sends, check actual bytes even if a file stamp was reused.
   * An unreadable or concurrently written chat is not a valid baseline. @param {string} id */
  currentOnDisk(id) {
    if (this.removed.has(id) || this.saving.has(id)) return false;
    const known = this.known.get(id);
    try {
      const text = fs.readFileSync(this.file(id), "utf8");
      return !!known?.stamp && sha(text) === known.hash;
    } catch (error) { return /** @type {any} */ (error)?.code === "ENOENT" && !known?.stamp; }
  }

  /** A chat's file as text, or null. @param {string} id */
  text(id) {
    try { return fs.readFileSync(this.file(id), "utf8"); } catch { return null; }
  }

  /**
   * Whether a chat's file is there but isn't a chat Solder can read (damaged): the list can still show it from its
   * head and end, but it won't open. A file that's gone or won't read just now isn't damaged. @param {string} id
   */
  unreadable(id) {
    const text = this.text(id);
    return text !== null && !parse(text);
  }

  /** @param {string} id */
  read(id) {
    const text = this.text(id);
    return text === null ? null : this.view(parse(text));
  }

  /** Only materialize interrupted results on a reader's view. Reconciliation
   * always compares raw snapshots, so a pin cannot detach a live assistant.
   * @param {any} chat */
  view(chat) {
    if (!chat || this.batchAlive(chat.batchOwner)) return chat;
    const last = chat.messages.findLastIndex((/** @type {any} */ m) => m.role === "assistant");
    const reply = chat.messages[last];
    const pending = reply?.meta?.pendingChanges;
    if ((pending || chat.batchOwner) && Array.isArray(reply?.tool_calls)) {
      for (let at = chat.messages.length - last - 1; at < reply.tool_calls.length; at++) {
        const call = reply.tool_calls[at];
        const name = call.function.name;
        if (reply.meta?.mcp && WRAPPERS.includes(name)) {
          // A reply that offered MCP's wrappers: recovered as the engine's settle and Resume recover them.
          const recovered = recoverMcpCall(chat, call);
          chat.messages.push({ role: "tool", tool_call_id: call.id, content: recovered.output,
            meta: { name, label: labelOfCall(call), summary: recovered.summary, failed: true, interrupted: true,
              ...recoveredMeta(recovered) } });
          continue;
        }
        const changes = pending?.[at];
        const summary = changes ? "Recovered changes: " + name : "Interrupted: " + name;
        chat.messages.push({ role: "tool", tool_call_id: call.id,
          content: changes ? TEXTS.recovered : TEXTS.unknownOutcome,
          meta: { name, label: name, summary, failed: true, interrupted: true,
            ...(changes ? (name === "delegate" ? { changes } : { change: changes[0] }) : {}) } });
      }
      if (pending) delete reply.meta.pendingChanges;
    }
    delete chat.batchOwner;
    return chat;
  }

  /** Written to a temporary file first, so a crash mid-save never leaves half a chat.
   * An Edit needs to know if even an emptying save failed, so it can restore the original turn.
   * @param {any} chat @param {{strict?: boolean}} [options] */
  async save(chat, { strict = false } = {}) {
    // Deleted in this window: a late save (a title arriving afterwards) doesn't bring it back, here or on disk.
    const skipped = () => {
      if (!this.removed.has(chat.id)) return false;
      if (strict || ownsBatch(chat)) throw new Error("The active chat was deleted before its changes were saved.");
      return true;
    };
    if (skipped()) return;
    this._cacheSet(chat.id, chat);
    if (!chat.messages.length) {
      // An empty chat isn't worth a file; one that had turns and lost them all (deleted, or its first message being
      // edited) loses its file too, in its turn, or the old conversation would be back after a reload. What another
      // window did since is settled first, as for any save: turns it added are kept (as a copy, when this window took
      // turns away; as this chat's, when this window had none to lose), never deleted with it.
      const before = this.saving.get(chat.id) || Promise.resolve();
      const gone = before.catch(() => {}).then(async () => {
        if (skipped()) return;
        const release = await acquireFileLock(this.file(chat.id));
        try {
          if (skipped()) return;
          // Settling failed (the other window's turns couldn't be kept): the file stays as it is.
          if (!(await this.settle(chat))) {
            if (strict) throw new Error("The edited chat could not be saved.");
            return;
          }
          if (chat.messages.length) { // the other window's turns, now this chat's (or turns added here meanwhile)
            if (chat.home === undefined) chat.home = this.homeOf(chat);
            return await this.write(chat);
          }
          await fs.promises.rm(this.file(chat.id), { force: true });
          this.listed = null;
          this.known.set(chat.id, { stamp: "", hash: "", body: bodyOf(chat), set: settable(chat) });
        } finally { release(); }
      }).catch(error => { if (strict) throw error; });
      this.listed = null;
      this.summaries.delete(chat.id + ".json");
      this.saving.set(chat.id, gone);
      gone.finally(() => { if (this.saving.get(chat.id) === gone) this.saving.delete(chat.id); }).catch(() => {});
      return gone;
    }
    if (chat.home === undefined) chat.home = this.homeOf(chat);
    // One chat's saves run one after another (a title saved meanwhile would race for the same temporary file);
    // each writes the chat as it is when its turn comes, so the newest state is what lands.
    const prior = this.saving.get(chat.id) || Promise.resolve();
    const mine = prior.catch(() => {}).then(async () => {
      if (skipped()) return; // deleted while this save waited: it doesn't come back
      const release = await acquireFileLock(this.file(chat.id));
      try {
        if (skipped()) return;
        // What another window did to this chat since this one read or wrote it, settled first.
        if (!(await this.settle(chat))) {
          if (strict || ownsBatch(chat)) throw new Error("The active chat could not be saved.");
          return;
        }
        holdBatch(chat, this.folder);
        await this.write(chat);
      } finally { release(); }
    });
    this._upsertListed(chat);
    this.saving.set(chat.id, mine);
    mine.finally(() => { if (this.saving.get(chat.id) === mine) this.saving.delete(chat.id); }).catch(() => {});
    return mine;
  }

  /**
   * The MCP attempt marker's write (plan B3.4): in the chat's save queue and under its lock, like save, but only if
   * the chat's approved context, both in this window's copy and in its file, is still `expected`, and nothing else
   * changed in the file since this window last read or wrote it but a title, a pin, an archive flag or usage, which
   * are merged. Anything else (another setting, a turn added, removed or changed, another owner, the chat deleted)
   * throws ContextChanged and writes nothing. None of settle's other merges run.
   * @param {any} chat @param {any} expected approvedContextOf as approved @returns {Promise<{contextHash: string}>}
   */
  async saveExpecting(chat, expected) {
    const prior = this.saving.get(chat.id) || Promise.resolve();
    const mine = prior.catch(() => {}).then(async () => {
      if (this.removed.has(chat.id)) throw new ContextChanged("deleted");
      const target = this.file(chat.id);
      const release = await acquireFileLock(target);
      try {
        if (this.removed.has(chat.id)) throw new ContextChanged("deleted");
        const settings = this.settings();
        const local = contextDiffers(approvedContextOf(chat, settings), expected);
        if (local) throw new ContextChanged(local);
        const base = this.known.get(chat.id);
        const pending = this.merged.get(chat);
        const known = base && pending?.base === base ? pending.peer : base;
        let text;
        try { text = await fs.promises.readFile(target, "utf8"); } catch (error) {
          if (/** @type {any} */ (error)?.code === "ENOENT") throw new ContextChanged("deleted");
          throw error;
        }
        if (!known?.stamp) throw new ContextChanged("turns"); // no file this window knows of to compare with
        const hash = sha(text);
        if (hash !== known.hash) {
          const theirs = parse(text);
          if (!theirs) throw new ContextChanged("turns");
          const peer = contextDiffers(approvedContextOf(theirs, settings), expected);
          if (peer) throw new ContextChanged(peer);
          if (bodyOf(theirs) !== known.body) throw new ContextChanged("turns");
          const set = settable(theirs);
          for (const name of SETTABLE) {
            if (!COSMETIC.includes(name) && !same(set[name], known.set[name])) throw new ContextChanged(name === "model" ? "model" : "settings");
          }
          // Only how it's shown merges: an explicit name wins over an automatic one, then whichever side changed it.
          if (chat.titleSource === "auto" && theirs.titleSource === "user") {
            chat.title = theirs.title;
            chat.titleSource = "user";
          }
          const renamed = chat.title !== known.set.title || chat.titleSource !== known.set.titleSource;
          for (const name of COSMETIC) {
            const mineChanged = name === "title" || name === "titleSource" ? renamed : !same(chat[name], known.set[name]);
            const value = mineChanged ? chat[name] : theirs[name];
            if (value === undefined) delete chat[name]; else chat[name] = value;
          }
          for (const key of USAGE_TOTALS) {
            const delta = (theirs.usage?.[key] ?? 0) - (known.set.usage?.[key] ?? 0);
            if (Number.isFinite(delta) && delta > 0) {
              chat.usage ??= { tokens: 0 };
              chat.usage[key] = (chat.usage[key] || 0) + delta;
            }
          }
          this.merged.set(chat, { base: /** @type {Revision} */ (base), peer: { stamp: stampOf(target) ?? "", hash, body: bodyOf(theirs), set } });
        }
        // The last await was the file's read: from here to the snapshot nothing else runs, so the file's context
        // (checked above, under the lock) and this window's copy (checked again now: a setting changed while the
        // file was read) are the snapshot's. What's written is that snapshot, and the hash returned describes it.
        holdBatch(chat, this.folder);
        const now = approvedContextOf(chat, settings);
        const drift = contextDiffers(now, expected);
        if (drift) throw new ContextChanged(drift);
        const snapshot = { ...serializeChat(chat), set: settable(chat) };
        await this.write(chat, snapshot);
        return { contextHash: now.hash };
      } finally { release(); }
    });
    this._cacheSet(chat.id, chat);
    this.saving.set(chat.id, /** @type {Promise<any>} */ (mine));
    mine.finally(() => { if (this.saving.get(chat.id) === mine) this.saving.delete(chat.id); }).catch(() => {});
    return mine;
  }

  /**
   * Whether an MCP call's approved context still holds (plan B3.4), synchronously: false once the chat was removed
   * here or its file is missing (or can't be read just now). This window's copy must match; and unless the file is
   * as this window last read or wrote it, the file's must too. This window's own saves don't fail it unless they
   * change the context. @param {string} id @param {string} contextHash
   */
  atContext(id, contextHash) {
    if (this.removed.has(id)) return false;
    const chat = this.cache.get(id);
    if (!chat) return false;
    const settings = this.settings();
    if (approvedContextOf(chat, settings).hash !== contextHash) return false;
    const text = this.text(id);
    if (text === null) return false;
    if (sha(text) === this.known.get(id)?.hash) return true;
    const theirs = parse(text);
    return !!theirs && approvedContextOf(theirs, settings).hash === contextHash;
  }

  /**
   * Update an already-cached `this.listed` summary in place on save so subsequent `post()` calls don't rescan the
   * entire chats directory synchronously on every tool step. Only updates when `this.listed` is already populated.
   * @param {any} chat @param {string} [stamp]
   */
  _upsertListed(chat, stamp) {
    const summary = {
      id: chat.id,
      title: chat.title,
      updated: chat.updated,
      pinned: !!chat.pinned,
      archived: !!chat.archived,
      home: chat.home ?? "",
      project: typeof chat.project === "string" ? chat.project : "",
    };
    if (stamp) this.summaries.set(chat.id + ".json", { stamp, summary });
    if (!this.listed) return;
    const items = this.listed.items;
    const at = items.findIndex((item) => item.id === chat.id);
    if (at >= 0) items[at] = summary;
    else items.push(summary);
    items.sort((a, b) => b.updated - a.updated);
    this.lastListed = items;
  }

  /**
   * The chat written to its file, once settled: as it is now, or as `snapshot` caught it (the MCP marker's write,
   * whose context was checked on that very snapshot). @param {any} chat
   * @param {{text: string, body: string, set: any}} [snapshot]
   */
  async write(chat, snapshot) {
    const target = this.file(chat.id);
    // A temporary file of this window's own: two windows saving the same chat don't write into each other's.
    const temporary = `${target}.${process.pid}.tmp`;
    const { text, body, set } = snapshot ?? { ...serializeChat(chat), set: settable(chat) };
    try {
      await fs.promises.writeFile(temporary, text, "utf8");
      if (this.removed.has(chat.id)) {
        if (ownsBatch(chat)) throw new Error("The active chat was deleted during a save.");
        await fs.promises.rm(temporary, { force: true });
        return;
      }
      await renameWithRetry(temporary, target);
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    const stamp = stampOf(target) ?? "";
    this.known.set(chat.id, { stamp, hash: sha(text), body, set });
    this.merged.delete(chat);
    this._upsertListed(chat, stamp);
  }

  /**
   * Before a save: what another window did to the chat's file since this window read or wrote it.
   * - Nothing, or only what was set on it there (a pin, a name): this window's copy is saved as it is.
   * - It added turns, and this window didn't: this window's copy becomes the file's chat, with what was set here kept
   *   (the object itself is changed, so whoever holds it has the newer turns).
   * - Both added turns: the other window's are kept as a copy of the chat, and this window's are saved.
   * - It deleted the chat: a copy that's only behind isn't saved (false), so the chat stays deleted; turns added
   *   here since are saved, since they exist nowhere else.
   * @param {any} chat @returns {Promise<boolean>} whether to go on and save
   */
  async settle(chat) {
    // A failed write leaves the merge and any later local work in memory.
    // Retry from the peer revision already incorporated, without certifying
    // the failed save to readers or to the dispatch guards.
    const base = this.known.get(chat.id);
    const pending = this.merged.get(chat);
    const known = base && pending?.base === base ? pending.peer : base;
    const target = this.file(chat.id);
    const stamp = stampOf(target);
    // On first claim check the saved owner under the chat lock even when
    // this window has no baseline yet or the file stamp happens to match.
    const own = ownsBatch(chat);
    const claiming = own && !batches.get(chat.batchOwner.id)?.close;
    const foreign = !own && !!chat.batchOwner;
    // A peer's same-length edit can reuse the stamp (a coarse or time-keeping file system), so a matching stamp
    // isn't taken as "unchanged": the file's text is hashed under the lock below, before anything is written over it.
    // Lists still go by the stamp alone (summary).
    const renamed = () => known && (chat.title !== known.set.title || chat.titleSource !== known.set.titleSource);
    if (stamp === null) {
      if (!known?.stamp && !claiming && !foreign) return true;
      const err = new Error(`Couldn't inspect ${path.basename(target)} before saving.`);
      /** @type {any} */ (err).code = "EIO";
      throw err;
    }
    const changedBody = () => !known || own || bodyOf(chat) !== known.body;
    if (stamp === "") {
      if (!known?.stamp || changedBody()) return true;
      // Deleted there, and nothing new here: deleted here too, as if it had been done in this window.
      this.removed.add(chat.id);
      this._cacheDelete(chat.id);
      this.known.delete(chat.id);
      this.listed = null;
      return false;
    }
    let text;
    try { text = await fs.promises.readFile(target, "utf8"); } catch (error) {
      if (/** @type {any} */ (error)?.code === "ENOENT") {
        if (!known?.stamp || changedBody()) return true;
        this.removed.add(chat.id);
        this._cacheDelete(chat.id);
        this.known.delete(chat.id);
        this.listed = null;
        return false;
      }
      throw error;
    }
    const hash = sha(text);
    const unchanged = known && hash === known.hash;
    if (known && unchanged && !claiming && !foreign) { known.stamp = stamp; return true; }
    const theirs = parse(text);
    if (!theirs) return true;
    // A local turn or rename may have arrived during the read.
    const mineAdded = changedBody();
    const active = this.batchAlive(theirs.batchOwner);
    if (mineAdded && active && (!own || theirs.batchOwner.id !== chat.batchOwner.id)) {
      throw new Error("Another window is still working on this batch.");
    }
    if (!known || !base) return true;
    if (unchanged) { known.stamp = stamp; return true; }
    // An explicit name wins even if this window already set an automatic
    // one before acquiring the lock. Keep text and source together.
    if (chat.titleSource === "auto" && theirs.titleSource === "user") {
      chat.title = theirs.title;
      chat.titleSource = "user";
    }
    const body = bodyOf(theirs);
    const newer = body !== known.body;
    if (!newer || !mineAdded) {
      const localTitle = renamed();
      const mine = settable(chat);
      const peer = { stamp, hash, body, set: settable(theirs) };
      if (newer) {
        for (const key of Object.keys(chat)) delete chat[key];
        Object.assign(chat, theirs);
      } else if (!mineAdded) {
        if (active) chat.batchOwner = theirs.batchOwner;
        else delete chat.batchOwner;
      }
      // The window without new turns can still have paid for a title.
      // Carry only its increments onto the retained transcript, once.
      const other = newer ? mine : theirs;
      for (const key of USAGE_TOTALS) {
        const delta = (other.usage?.[key] ?? 0) - (known.set.usage?.[key] ?? 0);
        if (Number.isFinite(delta) && delta > 0) {
          chat.usage ??= { tokens: 0 };
          chat.usage[key] = (chat.usage[key] || 0) + delta;
        }
      }
      for (const name of SETTABLE) {
        const local = name === "title" || name === "titleSource" ? localTitle : !same(mine[name], known.set[name]);
        const value = local ? mine[name] : theirs[name];
        if (value === undefined) delete chat[name]; else chat[name] = value;
      }
      this.merged.set(chat, { base, peer });
      return true;
    }
    // Reuse this window's conflict copy only while it still matches what we wrote; if the user continued editing it, allocate a fresh id.
    let id = this.copies.get(chat.id);
    if (id) {
      const expectedHash = this._copyHashes?.get(id);
      try {
        const curCopy = await fs.promises.readFile(this.file(id), "utf8");
        if (!expectedHash || sha(curCopy) !== expectedHash) id = undefined;
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== "ENOENT") id = undefined;
      }
    }
    if (!id) {
      id = Date.now().toString(36) + crypto.randomBytes(4).toString("hex");
      this.copies.set(chat.id, id);
    }
    const copy = { ...theirs, id, title: `${String(theirs.title || "New chat").replace(/ \(from another window\)$/, "").slice(0, 96)} (from another window)`, titleSource: "user" };
    // A gateway's session goes on with one conversation: the copy starts its own, and if both windows wrote into
    // the same server-side session, this chat's session is diverged too.
    if (copy.assist) {
      if (chat.assist && !chat.assist.lost && !copy.assist.lost && same(chat.assist.fields, copy.assist.fields)) {
        chat.assist = { lost: true, why: "fork", since: Date.now() };
      }
      copy.assist = { lost: true, why: "fork", since: Date.now() };
    }
    // Laid out as every chat is saved (see readHead): a title source new to it would otherwise come last.
    const serializedCopy = serializeChat(copy).text;
    const temporary = `${this.file(id)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.promises.writeFile(temporary, serializedCopy, "utf8");
      await renameWithRetry(temporary, this.file(id));
      if (!this._copyHashes) this._copyHashes = new Map();
      this._copyHashes.set(id, sha(serializedCopy));
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    this.summaries.delete(id + ".json");
    this.listed = null;
    return true;
  }

  /**
   * What's said in a chat as this window shows it, brought up to date first (its file read even if its stamp looks
   * the same): what a delete is confirmed against (remove's `revision`). Its title isn't part of it, so a new automatic
   * title doesn't ask again. null when its file was deleted elsewhere. @param {any} chat @returns {string | null}
   */
  revision(chat) {
    if (this.refresh(chat, { force: true }) === "gone") return null;
    return bodyOf(chat);
  }

  /**
   * What's said in a chat's file as this window last read or wrote it (remove's `seen`): ahead of it, this window's
   * copy holds a save that didn't land. undefined when this window hasn't read or written it. @param {string} id
   */
  seen(id) {
    return this.known.get(id)?.body;
  }

  /**
   * Delete a chat's file. With `revision` (see revision), only if what's said in it is still what was shown when
   * the delete was confirmed, or, with `seen` (see seen, taken then too), what this window last read or wrote: a save
   * here that didn't land leaves the file behind what's shown, and nothing in it is another window's. "changed" when
   * another window added to it meanwhile, and nothing is deleted. With `unreadable`, only while its file still isn't a
   * chat Solder can read: "changed" once it reads again.
   * @param {string} id @param {{revision?: string, seen?: string, unreadable?: boolean}} [options] @returns {boolean | "changed"}
   */
  remove(id, { revision, seen, unreadable = false } = {}) {
    // Share the writer's lock. Decline a busy delete instead of cleaning up a
    // live chat or deleting a new checkpoint between inspection and unlink.
    const target = this.file(id);
    const lock = target + ".lock";
    let fd;
    try { fd = fs.openSync(lock, "wx"); }
    catch (error) {
      if (/** @type {any} */ (error).code === "EEXIST") return false;
      throw error;
    }
    try {
      let current;
      try { current = parse(fs.readFileSync(target, "utf8")); }
      catch (error) { if (/** @type {any} */ (error).code !== "ENOENT") throw error; }
      if (this.batchAlive(current?.batchOwner) || ownsBatch(this.cache.get(id))) return false;
      if (unreadable && current) return "changed";
      // Compared as a reader sees it (an interrupted batch's results filled in), as it was shown.
      if (revision !== undefined && current) {
        const now = bodyOf(this.view(current));
        if (now !== revision && (seen === undefined || now !== seen)) return "changed";
      }
      fs.rmSync(target, { force: true });
    } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
    this.removed.add(id);
    this.missing.delete(id);
    this.listed = null;
    this._cacheDelete(id);
    this.known.delete(id);
    this.summaries.delete(id + ".json");
    const prevSearch = this.searchIndex.get(id);
    if (prevSearch) {
      this.searchIndex.delete(id);
      this._searchIndexChars = Math.max(0, this._searchIndexChars - prevSearch.chars);
    }
    return true;
  }

  /** @param {string} id */
  file(id) {
    if (!/^[a-z0-9]+$/i.test(id)) throw new Error("Not a chat id.");
    return path.join(this.folder, id + ".json");
  }
}

/** How long a cross-window chat save lockfile may sit before being considered stale and recoverable. */
const CHAT_LOCK_STALE_MS = 15_000;
const CHAT_LOCK_WAIT_MS = 3_000;

/** The wait between tries for a chat lock that's taken or can't be had just now. */
const CHAT_LOCK_SLEEP_MS = 25;
/** Tries at once, before waiting, after a lock went away (removed as stale, or gone as it was looked at). */
const CHAT_LOCK_QUICK_TRIES = 3;
/** Errors creating a lock file that pass on Windows (a lock being deleted, a scanner holding it): tried until the deadline. */
const CHAT_LOCK_PASSING = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Acquire a recoverable per-file lockfile so cross-window settle -> rename/delete runs atomically. Every way of not
 * getting it waits (a few quick tries only for a lock that just went away) and gives up at the deadline, naming the
 * last I/O error met on the way, so a lock that can't be cleared never spins or hangs a save.
 * @param {string} target @param {{waitMs?: number}} [options]
 */
async function acquireFileLock(target, { waitMs = CHAT_LOCK_WAIT_MS } = {}) {
  const lock = `${target}.lock`;
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const payload = JSON.stringify({ pid: process.pid, token, at: Date.now() });
  const deadline = Date.now() + waitMs;
  /** @type {any} the last I/O failure met while trying, reported if the wait runs out */
  let problem = null;
  let quick = 0;
  /** Not this time: past the deadline, give up saying why; else wait a moment, or try at once after a lock went away. */
  const again = async (/** @type {boolean} */ gone = false) => {
    if (Date.now() >= deadline) {
      const why = problem ? `: ${problem.code || problem.message}` : "";
      const busyErr = new Error(`Timed out waiting for chat lock on ${path.basename(target)}${why}.`);
      /** @type {any} */ (busyErr).code = "EBUSY";
      if (problem) /** @type {any} */ (busyErr).cause = problem;
      throw busyErr;
    }
    if (gone && quick < CHAT_LOCK_QUICK_TRIES) { quick++; return; }
    quick = 0;
    await new Promise((resolve) => setTimeout(resolve, CHAT_LOCK_SLEEP_MS));
  };
  for (;;) {
    let fh;
    try { fh = await fs.promises.open(lock, "wx"); } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code !== "EEXIST") {
        if (!CHAT_LOCK_PASSING.has(code)) throw error;
        problem = error;
        await again();
        continue;
      }
    }
    if (fh) {
      try { await fh.writeFile(payload, "utf8"); await fh.close(); } catch (error) {
        // Ours, and empty or half written: removed, so nobody waits on it.
        await fh.close().catch(() => {});
        await fs.promises.rm(lock, { force: true }).catch(() => {});
        throw error;
      }
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lock, "utf8"));
          if (cur?.token === token) fs.rmSync(lock, { force: true });
        } catch { /* already gone */ }
      };
    }
    let stale = false;
    let prevRaw = "";
    try {
      const st = await fs.promises.stat(lock);
      const age = Date.now() - st.mtimeMs;
      if (age > CHAT_LOCK_STALE_MS) stale = true;
      else {
        prevRaw = await fs.promises.readFile(lock, "utf8");
        if (!prevRaw.trim()) {
          if (age > 2_000) stale = true; // creator just opened with "wx" and hasn't finished writing payload
        } else {
          const info = JSON.parse(prevRaw);
          const pid = Number(info?.pid);
          if (pid && pid !== process.pid) {
            try { process.kill(pid, 0); } catch (e) { if (/** @type {any} */ (e)?.code === "ESRCH") stale = true; }
          }
        }
      }
    } catch (e) {
      if (/** @type {any} */ (e)?.code === "ENOENT") { await again(true); continue; }
      if (/** @type {any} */ (e)?.code) problem = e;
      let age = 0;
      try { age = Date.now() - (await fs.promises.stat(lock)).mtimeMs; } catch (statError) {
        if (/** @type {any} */ (statError)?.code === "ENOENT") { await again(true); continue; }
        problem = statError;
        await again();
        continue;
      }
      if (age > 2_000) stale = true;
    }
    if (stale) {
      let cleared = false;
      try {
        if (!prevRaw || (await fs.promises.readFile(lock, "utf8")) === prevRaw) {
          await fs.promises.rm(lock, { force: true });
        }
        cleared = true; // removed, or another contender replaced it: try again at once
      } catch (e) {
        if (/** @type {any} */ (e)?.code === "ENOENT") cleared = true; // another contender removed it
        else problem = e; // it can't be cleared just now: wait, and say so if the wait runs out
      }
      await again(cleared);
      continue;
    }
    await again();
  }
}

/** Rename with brief retries for transient Windows antivirus/multi-window reader locks. @param {string} from @param {string} to */
async function renameWithRetry(from, to) {
  const waits = [40, 100, 200];
  for (let attempt = 0; ; attempt++) {
    try { await fs.promises.rename(from, to); return; } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt >= waits.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
}

/** Build a pre-lowercased, size-capped search index entry for one chat. @param {any} chat @param {string} stamp */
function buildSearchEntry(chat, stamp) {
  /** @type {string[]} */
  const parts = [];
  if (chat.compaction?.summary) parts.push(String(chat.compaction.summary));
  for (const m of chat.messages || []) {
    if (m.role === "user") {
      const text = typeof m.meta?.typed === "string" ? m.meta.typed : String(m.content || "");
      if (text.trim() && !m.meta?.resume) parts.push(text);
    } else if (m.role === "assistant") {
      if (String(m.content || "").trim()) parts.push(String(m.content));
    } else if (m.role === "tool" && m.meta?.summary) {
      parts.push(String(m.meta.summary));
    }
  }
  let body = parts.join(" · ").replace(/\s+/g, " ").trim();
  if (body.length > MAX_SEARCH_BODY_CHARS) {
    const half = Math.floor(MAX_SEARCH_BODY_CHARS / 2);
    body = body.slice(0, half) + " … " + body.slice(-half);
  }
  const title = String(chat.title || "");
  const titleLow = title.toLowerCase();
  const bodyLow = body.toLowerCase();
  return { stamp, validatedAt: Date.now(), title, titleLow, body, bodyLow, chars: (title.length + body.length) * 2 };
}

/** Match search terms against a pre-lowercased entry; returns snippet string (possibly "") on match, or null on miss. */
function matchSearchEntry(/** @type {{titleLow: string, body: string, bodyLow: string}} */ entry, /** @type {string[]} */ terms) {
  if (!terms.every((t) => entry.titleLow.includes(t) || entry.bodyLow.includes(t))) return null;
  if (terms.every((t) => entry.titleLow.includes(t))) return "";
  const firstTerm = terms.find((t) => entry.bodyLow.includes(t)) || terms[0];
  const at = entry.bodyLow.indexOf(firstTerm);
  if (at < 0) return "";
  const from = Math.max(0, at - 24);
  const to = Math.min(entry.body.length, from + 80);
  return (from > 0 ? "…" : "") + entry.body.slice(from, to).trim() + (to < entry.body.length ? "…" : "");
}

/** Cheap byte-size estimate of a held chat for bounded cache eviction. @param {any} chat */
function estimateChatBytes(chat) {
  let chars = String(chat?.compaction?.summary || "").length;
  for (const m of chat?.messages || []) {
    chars += String(m?.content || "").length + String(m?.meta?.raw || "").length + String(m?.meta?.sent || "").length;
    for (const c of m?.tool_calls || []) chars += String(c?.function?.arguments || "").length;
  }
  return Math.max(256, chars);
}

/** A chat from its file's text, or null when it isn't one. @param {string} text */
function parse(text) {
  try {
    const chat = JSON.parse(text);
    if (!chat || !Array.isArray(chat.messages)) return null;
    chat.usage = chat.usage || { tokens: 0 };
    chat.compaction = chat.compaction || null;
    return chat;
  } catch { return null; }
}

/** Metadata and usage at serialization time, to compare later. @param {any} chat @returns {Record<string, any>} */
function settable(chat) {
  return { ...Object.fromEntries(SETTABLE.map((name) => [name, chat[name]])), usage: { ...chat.usage } };
}

/**
 * A chat file as found before a copy is put in its place: "valid" (a chat, never written over), "missing", "invalid"
 * (not a chat: what an interrupted copy leaves), or "unknown" (it couldn't be read just now). @param {string} file
 */
function chatFileState(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) { return /** @type {any} */ (error)?.code === "ENOENT" ? "missing" : "unknown"; }
  return parse(text) ? "valid" : "invalid";
}

/**
 * Put `text` in place as the chat file `target`, never over a chat already there: written to a temporary file, read
 * back and compared, then linked in (a link fails if the name is taken; where links aren't supported, it's moved in
 * after one more look). A file there that isn't a chat (an interrupted copy) is moved aside first, kept but out of
 * the list. True when put in place, false when a chat got there first; throws when it couldn't be done.
 * @param {string} target @param {string} text
 */
function publishChat(target, text) {
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, text, "utf8");
    if (fs.readFileSync(temporary, "utf8") !== text) throw new Error("The copy didn't read back the same.");
    const state = chatFileState(target);
    if (state === "valid") return false;
    if (state === "unknown") throw new Error(`Couldn't look at ${path.basename(target)} before copying.`);
    if (state === "invalid") fs.renameSync(target, `${target}.${Date.now().toString(36)}.unreadable`);
    try { fs.linkSync(temporary, target); } catch (error) {
      if (fs.existsSync(target)) {
        if (chatFileState(target) === "valid") return false;
        throw error;
      }
      fs.renameSync(temporary, target);
    }
    return true;
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* a temporary file left over is ignored by the list */ }
  }
}

/**
 * Chats a workspace kept in its own storage (Solder 0.1.3 and before), copied into the store and marked as `home`'s.
 * The old files stay where they were. They're marked moved only once every chat among them is in the store: one
 * whose copy couldn't be made (or checked) is tried again at the next start; a file that isn't a chat is left out for
 * good; a chat already in the store under its name is never written over.
 * @param {string} old the workspace's storage @param {ChatStore} store @param {string} home
 * @returns {number} how many were copied
 */
function adoptChats(old, store, home) {
  const from = path.join(old, "chats");
  const marker = path.join(from, "moved.txt");
  if (!home || path.resolve(from).toLowerCase() === path.resolve(store.folder).toLowerCase()) return 0;
  if (!fs.existsSync(from) || fs.existsSync(marker)) return 0;
  let copied = 0;
  let incomplete = false;
  for (const name of fs.readdirSync(from)) {
    if (!/^[a-z0-9]+\.json$/i.test(name)) continue;
    const target = path.join(store.folder, name);
    const state = chatFileState(target);
    if (state === "valid") continue; // already in
    if (state === "unknown") { incomplete = true; continue; }
    let text;
    try { text = fs.readFileSync(path.join(from, name), "utf8"); } catch (error) {
      if (/** @type {any} */ (error)?.code !== "ENOENT") incomplete = true; // can't be read just now: next time
      continue;
    }
    let chat;
    try { chat = JSON.parse(text); } catch { continue; } // not a chat: left where it is, for good
    if (!chat || typeof chat !== "object" || !Array.isArray(chat.messages)) continue;
    if (chat.home === undefined) chat.home = home;
    try { if (publishChat(target, JSON.stringify(chat))) copied++; }
    catch { incomplete = true; }
  }
  if (!incomplete) fs.writeFileSync(marker, "Solder copied these chats to its global storage, where it keeps them now. These files are left as they were.\n");
  return copied;
}

module.exports = { beginBatch, endBatch, batchAlive, ChatStore, adoptChats, homeKey, serializeChat, bodyOf, acquireFileLock, approvedContextOf, ContextChanged };
