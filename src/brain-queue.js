// @ts-check
"use strict";
/**
 * Strictly local Brain maintenance queue (`brain-queue.sqlite`) & review protocol for Solder.
 *
 * Stored ONLY inside local globalStorage — never inside `<brainFolder>`.
 * Exact 5-table Alloy schema (`review`, `review_anchor`, `review_commit`, `review_assist`, `review_stopped`,
 * `PRAGMA foreign_keys = ON`), 8-message SHA-256 content anchors, deterministic dedup keys,
 * `freshOnly` cross-project veto, strict 1-edit JSON proposal validation with duplicate-key rejection,
 * atomic `review_commit` reservation, Assist grant binding (`attempts < 2`), and single-use manual batch approval.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { MAX_BODY, SCOPES, clean, digest, resolveLinks, visible } = require("./brain-wiki.js");

const ANCHOR_COUNT = 8;
const MAX_REASON_CHARS = 300;
const STALE_DAYS_DEFAULT = 90;
const MAX_ASSIST_ATTEMPTS = 2;
const MAX_MANUAL_BATCH = 8;
const HISTORY_SEARCH_WINDOW = 20;
const HISTORY_SEARCH_MIN = 2;

/** Check whether `child` is inside `parent` (normalized Windows-safe comparison).
 * @param {string} parent @param {string} child */
function isInsideFolder(parent, child) {
  if (!parent || !child) return false;
  const p = path.resolve(parent).toLowerCase().replace(/[\\/]+$/, "");
  const c = path.resolve(child).toLowerCase();
  return c === p || c.startsWith(p + path.sep);
}

/**
 * Freeze the last 8 messages as `{ position, role, content_hash }` SHA-256 anchors.
 * @param {Record<string, any>[]} messages
 * @returns {{position: number, role: string, content_hash: string}[]}
 */
function freezeAnchors(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];
  const start = Math.max(0, messages.length - ANCHOR_COUNT);
  /** @type {{position: number, role: string, content_hash: string}[]} */
  const anchors = [];
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i] || {};
    anchors.push({
      position: i,
      role: String(msg.role || ""),
      content_hash: digest(String(msg.content ?? "")),
    });
  }
  return anchors;
}

/**
 * Verify frozen anchors against current chat messages (exact position, role, and SHA-256 content).
 * @param {{position: number, role: string, content_hash: string}[]} anchors
 * @param {Record<string, any>[]} messages
 */
function verifyAnchors(anchors, messages) {
  if (!Array.isArray(anchors) || !anchors.length) return true;
  if (!Array.isArray(messages)) return false;
  for (const a of anchors) {
    const msg = messages[a.position];
    if (!msg) return false;
    if (String(msg.role || "") !== a.role) return false;
    if (digest(String(msg.content ?? "")) !== a.content_hash) return false;
  }
  return true;
}

/**
 * Scan raw JSON text for duplicate object keys at any nesting level before `JSON.parse`.
 * Throws a SyntaxError on malformed JSON or duplicate object keys.
 * @param {string} raw
 */
function parseStrictJsonNoDuplicateKeys(raw) {
  const s = String(raw ?? "");
  let i = 0;
  const len = s.length;

  const skipWs = () => {
    while (i < len && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i++;
  };

  const readString = () => {
    if (s[i] !== '"') throw new SyntaxError("Expected JSON string.");
    const start = i;
    i++;
    while (i < len) {
      const ch = s[i];
      if (ch === "\\") {
        i += 2;
      } else if (ch === '"') {
        i++;
        return JSON.parse(s.slice(start, i));
      } else {
        i++;
      }
    }
    throw new SyntaxError("Unterminated JSON string.");
  };

  const readValue = () => {
    skipWs();
    if (i >= len) throw new SyntaxError("Unexpected end of JSON.");
    const ch = s[i];
    if (ch === "{") {
      i++;
      skipWs();
      const seen = new Set();
      if (s[i] === "}") { i++; return; }
      for (;;) {
        skipWs();
        const key = readString();
        if (seen.has(key)) throw new SyntaxError(`Duplicate JSON key: ${key}`);
        seen.add(key);
        skipWs();
        if (s[i] !== ":") throw new SyntaxError("Expected ':' in JSON object.");
        i++;
        readValue();
        skipWs();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "}") { i++; return; }
        throw new SyntaxError("Expected ',' or '}' in JSON object.");
      }
    } else if (ch === "[") {
      i++;
      skipWs();
      if (s[i] === "]") { i++; return; }
      for (;;) {
        readValue();
        skipWs();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "]") { i++; return; }
        throw new SyntaxError("Expected ',' or ']' in JSON array.");
      }
    } else if (ch === '"') {
      readString();
    } else if (ch === "t" && s.startsWith("true", i)) {
      i += 4;
    } else if (ch === "f" && s.startsWith("false", i)) {
      i += 5;
    } else if (ch === "n" && s.startsWith("null", i)) {
      i += 4;
    } else {
      const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      if (!m) throw new SyntaxError("Invalid JSON token.");
      i += m[0].length;
    }
  };

  readValue();
  skipWs();
  if (i !== len) throw new SyntaxError("Unexpected trailing tokens in JSON.");
  return JSON.parse(s);
}

/**
 * Parse and validate a strict maintenance review JSON proposal:
 * - Rejects non-JSON, duplicate object keys, extra top-level keys, or >1 edit.
 * - Accepts `{"changes": []}` or at most 1 edit (`save` or `archive`).
 * - Discards no-op edits where title, body, category, and summary match the live page.
 *
 * @param {string} rawText
 * @param {{wiki?: import("./brain-wiki.js").BrainWiki, targetPage?: Record<string, any> | null, pages?: Record<string, any>[], allowedScopes?: Set<string>, chatId?: string, projectId?: string}} [opts]
 * @returns {{ok: boolean, error?: string, changes: Record<string, any>[], discardedNoop?: boolean}}
 */
function parseProposal(rawText, opts = {}) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return { ok: false, error: "Empty proposal.", changes: [] };

  let parsed;
  try {
    parsed = parseStrictJsonNoDuplicateKeys(trimmed);
  } catch (err) {
    return { ok: false, error: String(/** @type {any} */ (err)?.message || "Invalid JSON proposal."), changes: [] };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Proposal must be a JSON object.", changes: [] };
  }
  const topKeys = Object.keys(parsed);
  if (topKeys.length !== 1 || topKeys[0] !== "changes" || !Array.isArray(parsed.changes)) {
    return { ok: false, error: 'Proposal must contain only {"changes": [...]}.', changes: [] };
  }
  if (parsed.changes.length === 0) {
    return { ok: true, changes: [] };
  }
  if (parsed.changes.length > 1) {
    return { ok: false, error: "At most one Brain edit per review.", changes: [] };
  }

  const edit = parsed.changes[0];
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
    return { ok: false, error: "Edit entry must be an object.", changes: [] };
  }

  const action = String(edit.action || "");
  if (action !== "save" && action !== "archive") {
    return { ok: false, error: `Invalid edit action: ${action}`, changes: [] };
  }

  const allowedKeys = action === "archive"
    ? new Set(["action", "id", "revision"])
    : new Set(["action", "title", "body", "summary", "category", "id", "revision", "scope"]);
  for (const key of Object.keys(edit)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `Unknown edit field: ${key}`, changes: [] };
    }
  }

  const allowedScopes = opts.allowedScopes || SCOPES;
  /** Resolve a target page from preloaded `targetPage` / `pages` (zero sync I/O) or `wiki` fallback.
   * @param {string} id */
  const lookupLive = (id) => {
    if (opts.targetPage !== undefined) {
      return opts.targetPage && opts.targetPage.id === id ? opts.targetPage : null;
    }
    if (Array.isArray(opts.pages)) {
      return opts.pages.find((p) => p && p.id === id && visible(p, opts.chatId, opts.projectId)) || null;
    }
    if (opts.wiki) {
      return opts.wiki.read(id, { chatId: opts.chatId, projectId: opts.projectId });
    }
    return undefined;
  };
  if (action === "archive") {
    if (typeof edit.id !== "string" || !edit.id.trim() || typeof edit.revision !== "string" || !edit.revision.trim()) {
      return { ok: false, error: "Archive edit requires id and revision.", changes: [] };
    }
    const live = lookupLive(edit.id);
    if (live !== undefined) {
      if (!live) return { ok: false, error: "Target page not found for archive.", changes: [] };
      if (!allowedScopes.has(live.scope)) return { ok: false, error: "Target page scope not allowed.", changes: [] };
    }
    return { ok: true, changes: [{ action: "archive", id: edit.id, revision: edit.revision }] };
  }

  // action === "save"
  const title = clean(edit.title || "", 160);
  const body = typeof edit.body === "string" ? edit.body.replace(/\r\n?/g, "\n").trim() : "";
  if (!title) return { ok: false, error: "Save edit requires a non-empty title.", changes: [] };
  if (!body) return { ok: false, error: "Save edit requires a non-empty body.", changes: [] };
  if (Array.from(body).length > MAX_BODY) return { ok: false, error: `Save body exceeds ${MAX_BODY} characters.`, changes: [] };

  const scope = edit.scope ? String(edit.scope) : "";
  if (scope && !allowedScopes.has(scope)) {
    return { ok: false, error: `Scope not allowed: ${scope}`, changes: [] };
  }

  /** @type {Record<string, any>} */
  const normalized = {
    action: "save",
    title,
    body,
    category: edit.category ? clean(edit.category, 64) : undefined,
    summary: edit.summary ? clean(edit.summary, 280) : undefined,
    scope: scope || undefined,
    id: edit.id ? String(edit.id) : undefined,
    revision: edit.revision ? String(edit.revision) : undefined,
  };

  if (normalized.id && !normalized.revision) {
    return { ok: false, error: "Updating an existing page requires revision.", changes: [] };
  }

  if (normalized.id) {
    const live = lookupLive(normalized.id);
    if (live !== undefined) {
      if (!live) return { ok: false, error: "Target page not found.", changes: [] };
      if (!allowedScopes.has(live.scope)) return { ok: false, error: "Target page scope not allowed.", changes: [] };
      // Discard no-op edit
      const sameTitle = title === live.title;
      const sameBody = body === live.body.replace(/\r\n?/g, "\n").trim();
      const sameCategory = !normalized.category || normalized.category === live.category;
      const sameSummary = !normalized.summary || normalized.summary === live.summary;
      if (sameTitle && sameBody && sameCategory && sameSummary) {
        return { ok: true, changes: [], discardedNoop: true };
      }
    }
  }

  return { ok: true, changes: [normalized] };
}

class BrainQueue {
  /**
   * @param {string} localStorageDir Local per-installation storage directory (NEVER `<brainFolder>`).
   * @param {{brainFolder?: string}} [opts]
   */
  constructor(localStorageDir, opts = {}) {
    if (typeof localStorageDir !== "string" || !localStorageDir.trim()) {
      throw new Error("Local storage directory is required for brain-queue.sqlite.");
    }
    this.dir = path.resolve(localStorageDir);
    this.brainFolder = opts.brainFolder ? path.resolve(opts.brainFolder) : "";
    this.dbPath = path.join(this.dir, "brain-queue.sqlite");
    if (opts.brainFolder && isInsideFolder(opts.brainFolder, this.dbPath)) {
      throw new Error("brain-queue.sqlite must stay in local storage, never inside the Brain folder.");
    }
    /** Single-use in-memory approval tokens for billed Tool manual batch runs. @type {Map<string, {ids: string[], endpoint: string, model: string, generation: number, createdAt: number}>} */
    this._approvalTokens = new Map();
  }

  /** Open `brain-queue.sqlite` with exact 5-table schema and `PRAGMA foreign_keys = ON`.
   * @template T @param {(db: import("node:sqlite").DatabaseSync) => T} fn @returns {T} */
  _withDB(fn) {
    fs.mkdirSync(this.dir, { recursive: true });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(
        "PRAGMA foreign_keys = ON; " +
        "PRAGMA busy_timeout = 5000; " +
        "PRAGMA journal_mode = WAL; " +
        "CREATE TABLE IF NOT EXISTS review (" +
        "  id TEXT PRIMARY KEY," +
        "  dedup_key TEXT UNIQUE NOT NULL," +
        "  kind TEXT NOT NULL," +
        "  scope TEXT NOT NULL," +
        "  owner TEXT NOT NULL," +
        "  chat_id TEXT NOT NULL," +
        "  project_id TEXT NOT NULL," +
        "  reason TEXT NOT NULL," +
        "  status TEXT NOT NULL," +
        "  fresh_only INTEGER NOT NULL DEFAULT 0," +
        "  target_page_id TEXT NOT NULL DEFAULT ''," +
        "  target_version TEXT NOT NULL DEFAULT ''," +
        "  evidence_json TEXT NOT NULL DEFAULT ''," +
        "  created_at INTEGER NOT NULL," +
        "  updated_at INTEGER NOT NULL," +
        "  attempts INTEGER NOT NULL DEFAULT 0," +
        "  last_error TEXT NOT NULL DEFAULT ''" +
        ");" +
        "CREATE TABLE IF NOT EXISTS review_anchor (" +
        "  review_id TEXT NOT NULL," +
        "  position INTEGER NOT NULL," +
        "  role TEXT NOT NULL," +
        "  content_hash TEXT NOT NULL," +
        "  PRIMARY KEY (review_id, position)," +
        "  FOREIGN KEY (review_id) REFERENCES review(id) ON DELETE CASCADE" +
        ");" +
        "CREATE TABLE IF NOT EXISTS review_commit (" +
        "  review_id TEXT PRIMARY KEY," +
        "  page_id TEXT NOT NULL," +
        "  expected_revision TEXT NOT NULL," +
        "  reserved_at INTEGER NOT NULL," +
        "  committed_revision TEXT NOT NULL DEFAULT ''," +
        "  published INTEGER NOT NULL DEFAULT 0," +
        "  published_revision TEXT NOT NULL DEFAULT ''," +
        "  FOREIGN KEY (review_id) REFERENCES review(id) ON DELETE CASCADE" +
        ");" +
        "CREATE TABLE IF NOT EXISTS review_assist (" +
        "  id INTEGER PRIMARY KEY CHECK (id = 1)," +
        "  grant_id TEXT NOT NULL," +
        "  model TEXT NOT NULL," +
        "  endpoint_hash TEXT NOT NULL," +
        "  granted_at INTEGER NOT NULL" +
        ");" +
        "CREATE TABLE IF NOT EXISTS review_stopped (" +
        "  dedup_key TEXT PRIMARY KEY," +
        "  stopped_at INTEGER NOT NULL" +
        ");" +
        "CREATE TABLE IF NOT EXISTS review_claim (" +
        "  review_id TEXT PRIMARY KEY," +
        "  owner TEXT NOT NULL," +
        "  claimed_at INTEGER NOT NULL," +
        "  expires_at INTEGER NOT NULL," +
        "  FOREIGN KEY (review_id) REFERENCES review(id) ON DELETE CASCADE" +
        ");"
      );
      // Migrate pre-existing local review_commit tables cleanly without losing rows.
      const cols = new Set(db.prepare("PRAGMA table_info(review_commit)").all().map((c) => String(c.name)));
      if (!cols.has("published")) {
        db.exec("ALTER TABLE review_commit ADD COLUMN published INTEGER NOT NULL DEFAULT 0;");
      }
      if (!cols.has("published_revision")) {
        db.exec("ALTER TABLE review_commit ADD COLUMN published_revision TEXT NOT NULL DEFAULT '';");
      }
      return fn(db);
    } finally {
      db.close();
    }
  }

  /**
   * Enqueue a review item idempotently by `dedupKey`. Skips if already queued or stopped.
   * @param {{
   *   dedupKey: string, kind: string, scope: string, owner?: string, chatId?: string, projectId?: string,
   *   reason: string, freshOnly?: boolean, targetPageId?: string, targetVersion?: string,
   *   messages?: Record<string, any>[]
   * }} item
   * @returns {{queued: boolean, id: string, duplicate?: boolean, stopped?: boolean}}
   */
  enqueue(item) {
    const dedupKey = String(item.dedupKey || "").trim();
    if (!dedupKey) throw new Error("dedupKey is required.");
    const scope = SCOPES.has(item.scope) ? item.scope : "chat";
    const owner = scope === "global" ? "" : String(item.owner ?? (scope === "project" ? item.projectId : item.chatId) ?? "");
    const reason = clean(item.reason || "", MAX_REASON_CHARS);
    if (!reason) throw new Error("Maintenance reason is required.");
    const anchors = item.kind === "lint" || scope === "global" ? [] : freezeAnchors(item.messages || []);
    const now = Date.now();
    const id = crypto.randomBytes(16).toString("hex");

    return this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (db.prepare("SELECT 1 FROM review_stopped WHERE dedup_key = ?").get(dedupKey)) {
          db.exec("COMMIT");
          return { queued: false, id: "", stopped: true };
        }
        const existing = db.prepare("SELECT id FROM review WHERE dedup_key = ?").get(dedupKey);
        if (existing) {
          db.exec("COMMIT");
          return { queued: false, id: String(existing.id), duplicate: true };
        }
        db.prepare(
          "INSERT INTO review (id, dedup_key, kind, scope, owner, chat_id, project_id, reason, status, fresh_only, target_page_id, target_version, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)"
        ).run(
          id,
          dedupKey,
          String(item.kind || "manual"),
          scope,
          owner,
          String(item.chatId || ""),
          String(item.projectId || ""),
          reason,
          item.freshOnly ? 1 : 0,
          String(item.targetPageId || ""),
          String(item.targetVersion || ""),
          now,
          now
        );
        const insAnchor = db.prepare(
          "INSERT INTO review_anchor (review_id, position, role, content_hash) VALUES (?, ?, ?, ?)"
        );
        for (const a of anchors) {
          insAnchor.run(id, a.position, a.role, a.content_hash);
        }
        db.exec("COMMIT");
        return { queued: true, id };
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /** Trigger 1: Chat compaction. @param {{chatId: string, projectId?: string, messages: Record<string, any>[], compactionCount?: number}} opts */
  queueCompaction({ chatId, projectId = "", messages, compactionCount = 1 }) {
    const scope = projectId ? "project" : "chat";
    const anchors = freezeAnchors(messages);
    const anchorHash = digest(JSON.stringify(anchors));
    return this.enqueue({
      dedupKey: `compaction:${digest(JSON.stringify([chatId, projectId, compactionCount, anchorHash]))}`,
      kind: "compaction",
      scope,
      owner: projectId || chatId,
      chatId,
      projectId,
      reason: "Chat compacted; review durable decisions and facts.",
      messages,
    });
  }

  /**
   * Trigger 2: Recurring history searches (>= 2 `recall_history` calls in the last 20 messages).
   * @param {{chatId: string, projectId?: string, messages: Record<string, any>[], recentHistorySearches?: number}} opts
   */
  queueHistorySearch({ chatId, projectId = "", messages, recentHistorySearches }) {
    let count = typeof recentHistorySearches === "number" ? recentHistorySearches : 0;
    if (recentHistorySearches === undefined && Array.isArray(messages)) {
      const recent = messages.slice(-HISTORY_SEARCH_WINDOW);
      for (const m of recent) {
        if (m?.tool === "recall_history" || m?.name === "recall_history") count++;
        if (Array.isArray(m?.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (tc?.function?.name === "recall_history" || tc?.name === "recall_history") count++;
          }
        }
      }
    }
    if (count < HISTORY_SEARCH_MIN) return { queued: false, id: "" };
    const scope = projectId ? "project" : "chat";
    const anchors = freezeAnchors(messages);
    return this.enqueue({
      dedupKey: `history:${digest(JSON.stringify([chatId, projectId, anchors.map((a) => a.content_hash)]))}`,
      kind: "history_search",
      scope,
      owner: projectId || chatId,
      chatId,
      projectId,
      reason: "Recurring history searches suggest knowledge worth capturing in Brain.",
      messages,
    });
  }

  /**
   * Trigger 3: Every 5th completed user turn (`freshOnly = true`).
   * @param {{chatId: string, projectId?: string, completedUserTurns: number, messages: Record<string, any>[]}} opts
   */
  queueFifthTurn({ chatId, projectId = "", completedUserTurns, messages }) {
    if (!Number.isInteger(completedUserTurns) || completedUserTurns <= 0 || completedUserTurns % 5 !== 0) {
      return { queued: false, id: "" };
    }
    const scope = projectId ? "project" : "chat";
    const anchors = freezeAnchors(messages);
    return this.enqueue({
      dedupKey: `turn5:${digest(JSON.stringify([chatId, projectId, completedUserTurns, anchors.map((a) => a.content_hash)]))}`,
      kind: "fifth_turn",
      scope,
      owner: projectId || chatId,
      chatId,
      projectId,
      reason: `Completed turn ${completedUserTurns}; review recent durable facts.`,
      freshOnly: true,
      messages,
    });
  }

  /**
   * Trigger 4: Local lint for missing `[[links]]` or stale pages (>90 days old).
   * Exact Alloy key: `"lint:" + sha256(JSON.stringify([scope, owner, id, version]))`.
   * Accepts either a `BrainWiki` or an already-loaded pages array to avoid duplicate disk/SMB scans.
   * @param {import("./brain-wiki.js").BrainWiki | Record<string, any>[]} wikiOrPages
   * @param {{chatId?: string, projectId?: string, nowMs?: number, staleDays?: number}} [opts]
   */
  queueLint(wikiOrPages, opts = {}) {
    const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
    const staleMs = (opts.staleDays ?? STALE_DAYS_DEFAULT) * 24 * 60 * 60 * 1000;
    const active = Array.isArray(wikiOrPages)
      ? wikiOrPages.filter((p) => visible(p, opts.chatId, opts.projectId))
      : wikiOrPages.pages({ chatId: opts.chatId, projectId: opts.projectId });
    /** @type {{id: string, pageId: string, reason: string}[]} */
    const queued = [];

    for (const page of active) {
      const linkInfo = resolveLinks(active, page, { chatId: opts.chatId, projectId: opts.projectId });
      const updatedMs = Date.parse(String(page.updated_at || ""));
      const isStale = Number.isFinite(updatedMs) && (nowMs - updatedMs) > staleMs;
      const hasMissing = linkInfo.missing.length > 0;
      if (!isStale && !hasMissing) continue;

      const reasons = [];
      if (hasMissing) reasons.push(`Missing links: ${linkInfo.missing.slice(0, 5).join(", ")}`);
      if (isStale) reasons.push(`Not updated in over ${opts.staleDays ?? STALE_DAYS_DEFAULT} days`);
      const dedupKey = "lint:" + digest(JSON.stringify([page.scope, page.owner, page.id, page.revision]));
      const res = this.enqueue({
        dedupKey,
        kind: "lint",
        scope: page.scope,
        owner: page.owner,
        chatId: opts.chatId || "",
        projectId: opts.projectId || "",
        reason: reasons.join("; "),
        targetPageId: page.id,
        targetVersion: page.revision,
      });
      if (res.queued) queued.push({ id: res.id, pageId: page.id, reason: reasons.join("; ") });
    }
    return queued;
  }

  /**
   * Trigger 5: Manual / `queue_brain_maintenance` tool trigger.
   * @param {{chatId?: string, projectId?: string, scope?: string, reason: string, messages?: Record<string, any>[]}} opts
   */
  queueManual({ chatId = "", projectId = "", scope, reason, messages = [] }) {
    const cleanReason = clean(reason, MAX_REASON_CHARS);
    if (!cleanReason) throw new Error("Reason is required for Brain maintenance.");
    const resolvedScope = scope && SCOPES.has(scope) ? scope : (projectId ? "project" : chatId ? "chat" : "global");
    const owner = resolvedScope === "global" ? "" : (resolvedScope === "project" ? projectId : chatId);
    const anchors = resolvedScope === "global" ? [] : freezeAnchors(messages);
    const dedupKey = `manual:${digest(JSON.stringify([resolvedScope, owner, cleanReason, anchors.map((a) => a.content_hash)]))}`;
    return this.enqueue({
      dedupKey,
      kind: "manual",
      scope: resolvedScope,
      owner,
      chatId,
      projectId,
      reason: cleanReason,
      messages,
    });
  }

  /** List queued reviews (default pending, excluding items already published in `review_commit`).
   * @param {{status?: string, limit?: number}} [opts] */
  list(opts = {}) {
    const status = opts.status || "pending";
    const limit = opts.limit || 50;
    return this._withDB((db) => {
      const rows = status === "all"
        ? db.prepare("SELECT * FROM review ORDER BY created_at ASC LIMIT ?").all(limit)
        : status === "pending"
          ? db.prepare(
            "SELECT * FROM review WHERE status = 'pending' " +
            "AND NOT EXISTS (SELECT 1 FROM review_commit rc WHERE rc.review_id = review.id AND (rc.published = 1 OR rc.committed_revision != '')) " +
            "ORDER BY created_at ASC LIMIT ?"
          ).all(limit)
          : db.prepare("SELECT * FROM review WHERE status = ? ORDER BY created_at ASC LIMIT ?").all(status, limit);
      return rows.map((r) => ({ ...r, fresh_only: Boolean(r.fresh_only) }));
    });
  }

  /** Read anchors for a review item. @param {string} reviewId */
  anchorsOf(reviewId) {
    return this._withDB((db) =>
      db.prepare("SELECT position, role, content_hash FROM review_anchor WHERE review_id = ? ORDER BY position ASC")
        .all(reviewId)
        .map((r) => ({ position: Number(r.position), role: String(r.role), content_hash: String(r.content_hash) }))
    );
  }

  /**
   * Build review evidence for a queued item.
   * - Strips chat history completely for `global` scope or `lint` kind.
   * - Enforces `freshOnly` cross-project veto and 8-message anchor verification for chat-backed reviews.
   * Accepts preloaded `pages` / `targetPage` to avoid synchronous SMB scans on the Extension Host.
   * @param {Record<string, any>} item
   * @param {{messages?: Record<string, any>[], activeProjectId?: string, wiki?: import("./brain-wiki.js").BrainWiki, pages?: Record<string, any>[], targetPage?: Record<string, any> | null}} [opts]
   */
  buildEvidence(item, opts = {}) {
    const isGlobalOrLint = item.scope === "global" || item.kind === "lint";
    if (item.fresh_only) {
      const activeProject = String(opts.activeProjectId ?? "");
      if (activeProject !== String(item.project_id || "")) {
        return { eligible: false, vetoReason: "Cross-project change vetoed fresh-only review.", evidence: null };
      }
    }

    if (isGlobalOrLint) {
      const targetPage = opts.targetPage !== undefined
        ? opts.targetPage
        : (item.target_page_id && opts.wiki
          ? opts.wiki.read(item.target_page_id, { allScopes: true })
          : null);
      return {
        eligible: true,
        evidence: {
          kind: item.kind,
          scope: item.scope,
          reason: item.reason,
          targetPage: targetPage
            ? {
              id: targetPage.id,
              revision: targetPage.revision,
              title: targetPage.title,
              category: targetPage.category,
              updated_at: targetPage.updated_at,
              body: targetPage.body,
              missing: targetPage.missing,
            }
            : null,
          messages: [], // Chat history strictly stripped for global/lint reviews
        },
      };
    }

    const anchors = this.anchorsOf(item.id);
    const messages = opts.messages || [];
    if (anchors.length && !verifyAnchors(anchors, messages)) {
      return { eligible: false, vetoReason: "Chat messages changed since review anchors were frozen.", evidence: null };
    }
    const excerptMessages = anchors.map((a) => ({
      role: messages[a.position].role,
      content: String(messages[a.position].content ?? "").slice(0, 2_000),
    }));
    const visiblePages = Array.isArray(opts.pages)
      ? opts.pages.filter((p) => visible(p, item.chat_id, item.project_id))
      : (opts.wiki ? opts.wiki.pages({ chatId: item.chat_id, projectId: item.project_id }) : []);
    const pages = visiblePages.slice(0, 20).map((p) => ({
      id: p.id,
      revision: p.revision,
      title: p.title,
      scope: p.scope,
      summary: p.summary,
    }));
    return {
      eligible: true,
      evidence: {
        kind: item.kind,
        scope: item.scope,
        reason: item.reason,
        messages: excerptMessages,
        pages,
      },
    };
  }

  /**
   * Atomically reserve a commit slot in `review_commit` (prevents double-commit across retries/windows).
   * Records `published = 0` and optional `plannedRevision` so a peer window never treats an in-flight
   * unpublished reservation as `done`.
   * @param {string} reviewId @param {string} pageId @param {string} expectedRevision @param {string} [plannedRevision]
   */
  reserveCommit(reviewId, pageId, expectedRevision, plannedRevision = "") {
    return this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const rev = db.prepare("SELECT status FROM review WHERE id = ?").get(reviewId);
        if (!rev || (rev.status !== "pending" && rev.status !== "running")) {
          db.exec("COMMIT");
          return { reserved: false, reason: "Review item is no longer active." };
        }
        const existing = db.prepare("SELECT review_id, committed_revision, published FROM review_commit WHERE review_id = ?").get(reviewId);
        if (existing) {
          db.exec("COMMIT");
          return { reserved: false, reason: "Commit already reserved for this review." };
        }
        db.prepare(
          "INSERT INTO review_commit (review_id, page_id, expected_revision, reserved_at, committed_revision, published, published_revision) VALUES (?, ?, ?, ?, '', 0, ?)"
        ).run(reviewId, pageId, expectedRevision, Date.now(), String(plannedRevision || ""));
        db.exec("COMMIT");
        return { reserved: true };
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /** Record that the wiki revision file was atomically published on disk (`published = 1`).
   * @param {string} reviewId @param {string} publishedRevision */
  markPublished(reviewId, publishedRevision) {
    this._withDB((db) => {
      db.prepare("UPDATE review_commit SET published = 1, published_revision = ? WHERE review_id = ?")
        .run(String(publishedRevision || ""), reviewId);
    });
  }

  /** Delete an UNPUBLISHED `review_commit` reservation (e.g. if `wiki.save()` throws before publishing)
   * so retries are not stranded. Never deletes a row where `published = 1` or `committed_revision != ''`.
   * @param {string} reviewId */
  releaseCommit(reviewId) {
    this._withDB((db) => {
      db.prepare("DELETE FROM review_commit WHERE review_id = ? AND published = 0 AND committed_revision = ''").run(reviewId);
    });
  }

  /** Mark a reserved commit complete and transition the review item to `done` (releasing any active claim).
   * @param {string} reviewId @param {string} committedRevision */
  finalizeCommit(reviewId, committedRevision) {
    this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE review_commit SET committed_revision = ?, published = CASE WHEN ? != '' THEN 1 ELSE published END WHERE review_id = ?")
          .run(committedRevision, committedRevision, reviewId);
        db.prepare("UPDATE review SET status = 'done', updated_at = ? WHERE id = ?").run(Date.now(), reviewId);
        db.prepare("DELETE FROM review_claim WHERE review_id = ?").run(reviewId);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /**
   * Reconcile ONLY confirmed-published pending reviews (`published = 1` or `committed_revision != ''`,
   * OR an expired reservation whose planned revision file is verified present on disk) with NO active live
   * `review_claim` to `status = 'done'`. Never marks an active or unpublished reservation as `done`.
   * @param {import("node:sqlite").DatabaseSync} db
   */
  _reconcilePublished(db) {
    const now = Date.now();
    db.prepare("DELETE FROM review_claim WHERE expires_at <= ?").run(now);
    // Reconcile expired reservations whose planned file is verified on disk (even if markPublished itself hit SQLITE_BUSY).
    if (this.brainFolder) {
      const orphans = db.prepare(
        "SELECT rc.review_id, rc.page_id, rc.published_revision FROM review_commit rc " +
        "JOIN review r ON r.id = rc.review_id " +
        "WHERE r.status = 'pending' AND rc.published = 0 AND rc.committed_revision = '' " +
        "AND NOT EXISTS (SELECT 1 FROM review_claim c WHERE c.review_id = rc.review_id AND c.expires_at > ?)"
      ).all(now);
      for (const row of orphans) {
        const pageId = String(row.page_id || "");
        const plannedRev = String(row.published_revision || "");
        if (pageId && plannedRev && fs.existsSync(path.join(this.brainFolder, "wiki", pageId, `${plannedRev}.md`))) {
          db.prepare("UPDATE review_commit SET published = 1 WHERE review_id = ?").run(row.review_id);
        } else {
          // Stale unpublished reservation with no active claim and no published revision on disk: clear so a peer can retry.
          db.prepare("DELETE FROM review_commit WHERE review_id = ? AND published = 0 AND committed_revision = ''").run(row.review_id);
        }
      }
    }
    db.prepare(
      "UPDATE review SET status = 'done', updated_at = ? " +
      "WHERE status = 'pending' " +
      "AND EXISTS (SELECT 1 FROM review_commit rc WHERE rc.review_id = review.id AND (rc.published = 1 OR rc.committed_revision != '')) " +
      "AND NOT EXISTS (SELECT 1 FROM review_claim c WHERE c.review_id = review.id AND c.expires_at > ?)"
    ).run(now, now);
  }

  /** Verify `owner` still holds an active unexpired claim on a still-pending review item.
   * @param {string} reviewId @param {string} owner */
  hasActiveClaim(reviewId, owner) {
    return this._withDB((db) => {
      const now = Date.now();
      const row = db.prepare(
        "SELECT 1 FROM review_claim c JOIN review r ON r.id = c.review_id " +
        "WHERE c.review_id = ? AND c.owner = ? AND c.expires_at > ? AND r.status = 'pending'"
      ).get(reviewId, owner, now);
      return !!row;
    });
  }

  /**
   * Atomically acquire or renew a cross-window claim lease for one review item immediately before dispatch.
   * Returns `true` if `owner` holds the fresh lease on a still-pending unpublished item, `false` otherwise.
   * @param {string} reviewId @param {string} owner @param {number} [ttlMs]
   */
  renewClaim(reviewId, owner, ttlMs = 5 * 60 * 1000) {
    return this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        this._reconcilePublished(db);
        const now = Date.now();
        const eligible = db.prepare(
          "SELECT id FROM review WHERE id = ? AND status = 'pending' " +
          "AND NOT EXISTS (SELECT 1 FROM review_commit rc WHERE rc.review_id = review.id AND (rc.published = 1 OR rc.committed_revision != '')) " +
          "AND NOT EXISTS (SELECT 1 FROM review_claim c WHERE c.review_id = review.id AND c.expires_at > ? AND c.owner != ?)"
        ).get(reviewId, now, owner);
        if (!eligible) {
          db.exec("COMMIT");
          return false;
        }
        db.prepare("INSERT OR REPLACE INTO review_claim (review_id, owner, claimed_at, expires_at) VALUES (?, ?, ?, ?)")
          .run(reviewId, owner, now, now + ttlMs);
        db.exec("COMMIT");
        return true;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /** Acquire an atomic cross-window claim lease on specific review IDs (excluding already-published or claimed items).
   * @param {string[]} reviewIds @param {string} owner @param {number} [ttlMs] @returns {string[]} claimed IDs */
  claimItems(reviewIds, owner, ttlMs = 5 * 60 * 1000) {
    const unique = [...new Set(reviewIds.map(String).filter(Boolean))];
    if (!unique.length) return [];
    return this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        this._reconcilePublished(db);
        const now = Date.now();
        const expires = now + ttlMs;
        /** @type {string[]} */
        const claimed = [];
        const checkPending = db.prepare(
          "SELECT id FROM review WHERE id = ? AND status = 'pending' " +
          "AND NOT EXISTS (SELECT 1 FROM review_commit rc WHERE rc.review_id = review.id AND (rc.published = 1 OR rc.committed_revision != '')) " +
          "AND NOT EXISTS (SELECT 1 FROM review_claim c WHERE c.review_id = review.id AND c.expires_at > ? AND c.owner != ?)"
        );
        const insClaim = db.prepare(
          "INSERT OR REPLACE INTO review_claim (review_id, owner, claimed_at, expires_at) VALUES (?, ?, ?, ?)"
        );
        for (const id of unique) {
          if (checkPending.get(id, now, owner)) {
            insClaim.run(id, owner, now, expires);
            claimed.push(id);
          }
        }
        db.exec("COMMIT");
        return claimed;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /** Release a cross-window claim lease held by `owner`. @param {string} reviewId @param {string} owner */
  releaseClaim(reviewId, owner) {
    this._withDB((db) => {
      db.prepare("DELETE FROM review_claim WHERE review_id = ? AND owner = ?").run(reviewId, owner);
    });
  }

  /** Stop and suppress a review item so its dedup key is not re-queued automatically. @param {string} reviewId */
  stop(reviewId) {
    this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT dedup_key FROM review WHERE id = ?").get(reviewId);
        if (row) {
          db.prepare("INSERT OR REPLACE INTO review_stopped (dedup_key, stopped_at) VALUES (?, ?)").run(row.dedup_key, Date.now());
          db.prepare("UPDATE review SET status = 'stopped', updated_at = ? WHERE id = ?").run(Date.now(), reviewId);
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /** Bind an unbilled Assist model grant for automatic `IdleReview`.
   * @param {{grantId: string, model: string, endpointHash: string}} grant */
  setAssistGrant({ grantId, model, endpointHash }) {
    this._withDB((db) => {
      db.prepare(
        "INSERT OR REPLACE INTO review_assist (id, grant_id, model, endpoint_hash, granted_at) VALUES (1, ?, ?, ?, ?)"
      ).run(grantId, model, endpointHash, Date.now());
    });
  }

  /** Read the current Assist grant, or null if none is set. */
  getAssistGrant() {
    return this._withDB((db) => {
      const row = db.prepare("SELECT grant_id, model, endpoint_hash, granted_at FROM review_assist WHERE id = 1").get();
      if (!row) return null;
      return {
        grantId: String(row.grant_id),
        model: String(row.model),
        endpointHash: String(row.endpoint_hash),
        grantedAt: Number(row.granted_at),
      };
    });
  }

  /** Clear the Assist grant. */
  clearAssistGrant() {
    this._withDB((db) => { db.prepare("DELETE FROM review_assist").run(); });
  }

  /**
   * Claim the next pending auto-eligible review for automatic unbilled Assist execution (`attempts < 2`).
   * Never claims `kind = 'manual'` items (those require explicit user Start), never re-dispatches items
   * that already have a `review_commit` reservation (reconciling them to `done`), and acquires an atomic
   * cross-window `review_claim` lease so two Solder windows cannot dispatch the same item concurrently.
   * Requires exact match to stored `review_assist` grant.
   * @param {{grantId: string, model: string, endpointHash: string}} grant
   * @param {string} [claimOwner]
   * @param {number} [ttlMs]
   */
  claimNextAssist(grant, claimOwner = `pid:${process.pid}`, ttlMs = 5 * 60 * 1000) {
    return this._withDB((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        this._reconcilePublished(db);
        const stored = db.prepare("SELECT grant_id, model, endpoint_hash FROM review_assist WHERE id = 1").get();
        if (!stored || stored.grant_id !== grant.grantId || stored.model !== grant.model || stored.endpoint_hash !== grant.endpointHash) {
          db.exec("COMMIT");
          return null;
        }
        const now = Date.now();
        const item = db.prepare(
          "SELECT * FROM review WHERE status = 'pending' AND kind != 'manual' AND attempts < ? " +
          "AND NOT EXISTS (SELECT 1 FROM review_commit rc WHERE rc.review_id = review.id) " +
          "AND NOT EXISTS (SELECT 1 FROM review_claim c WHERE c.review_id = review.id AND c.expires_at > ?) " +
          "ORDER BY created_at ASC LIMIT 1"
        ).get(MAX_ASSIST_ATTEMPTS, now);
        if (!item) {
          db.exec("COMMIT");
          return null;
        }
        db.prepare("INSERT OR REPLACE INTO review_claim (review_id, owner, claimed_at, expires_at) VALUES (?, ?, ?, ?)")
          .run(item.id, claimOwner, now, now + ttlMs);
        db.prepare("UPDATE review SET attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now, item.id);
        db.exec("COMMIT");
        return { ...item, attempts: Number(item.attempts) + 1, fresh_only: Boolean(item.fresh_only) };
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  /** Record a failure/retry error on a review item. @param {string} reviewId @param {string} errorMessage */
  recordError(reviewId, errorMessage) {
    this._withDB((db) => {
      db.prepare("UPDATE review SET last_error = ?, updated_at = ? WHERE id = ?")
        .run(String(errorMessage || "").slice(0, 500), Date.now(), reviewId);
    });
  }

  /**
   * Issue a single-use approval token bound to up to 8 pending review IDs plus endpoint, model, and generation.
   * @param {string[]} itemIds @param {{endpoint?: string, model?: string, generation?: number}} [binding]
   */
  createApprovalToken(itemIds, binding = {}) {
    const unique = [...new Set(itemIds.map(String).filter(Boolean))].slice(0, MAX_MANUAL_BATCH);
    if (!unique.length) throw new Error("At least one review item is required for batch approval.");
    const token = crypto.randomBytes(16).toString("hex");
    this._approvalTokens.set(token, {
      ids: unique,
      endpoint: String(binding.endpoint || ""),
      model: String(binding.model || ""),
      generation: Number(binding.generation || 0),
      createdAt: Date.now(),
    });
    return { token, ids: unique };
  }

  /**
   * Consume a single-use manual batch approval token; returns true only if token exists and matches exact
   * `itemIds`, `endpoint`, `model`, and `generation`.
   * @param {string} token @param {string[]} itemIds @param {{endpoint?: string, model?: string, generation?: number}} [binding]
   */
  consumeApprovalToken(token, itemIds, binding = {}) {
    const entry = this._approvalTokens.get(token);
    this._approvalTokens.delete(token);
    if (!entry) return false;
    if (entry.endpoint !== String(binding.endpoint || "")) return false;
    if (entry.model !== String(binding.model || "")) return false;
    if (entry.generation !== Number(binding.generation || 0)) return false;
    const requested = [...new Set(itemIds.map(String).filter(Boolean))];
    if (requested.length !== entry.ids.length) return false;
    return entry.ids.every((id, idx) => id === requested[idx]);
  }
}

module.exports = {
  BrainQueue,
  ANCHOR_COUNT,
  MAX_REASON_CHARS,
  STALE_DAYS_DEFAULT,
  MAX_ASSIST_ATTEMPTS,
  MAX_MANUAL_BATCH,
  freezeAnchors,
  verifyAnchors,
  parseStrictJsonNoDuplicateKeys,
  parseProposal,
};
