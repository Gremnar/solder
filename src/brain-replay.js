// @ts-check
"use strict";
/**
 * Alloy-parity prompt-cache replay & eviction for Solder's Brain.
 *
 * Keeps Tool-lane prompt prefixes byte-identical across turns by re-injecting earlier turns'
 * recalled `<brain_evidence>` suffixes onto their original user questions from clean stored
 * copies (never mutating stored messages), up to `TOOL_BYTES` (256 KiB, oldest-first).
 * Also tracks Assist stateful session `held` passages (cap 2,048).
 */
const { formatEvidence } = require("./brain-recall.js");

const MAX_CHATS = 64;
const TOOL_BYTES = 256 * 1024;
const HELD_CAP = 2_048;
const VISIBLE_MIN_LEN = 16;

/**
 * Check whether an excerpt (len >= 16) is already verbatim in any active assistant reply
 * or successful tool result message.
 * @param {string} excerpt
 * @param {Record<string, any>[]} activeMessages
 */
function alreadyVisible(excerpt, activeMessages) {
  if (typeof excerpt !== "string" || excerpt.length < VISIBLE_MIN_LEN || !Array.isArray(activeMessages)) {
    return false;
  }
  for (const msg of activeMessages) {
    if (!msg) continue;
    const role = msg.role;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content) continue;
    if (role === "assistant" && content.includes(excerpt)) return true;
    if (role === "tool" && !msg.error && !msg.failed && content.includes(excerpt)) return true;
  }
  return false;
}

/**
 * Append `<brain_evidence>` suffix to either a string or a multipart content array
 * without mutating the original array or coercing image parts to "[object Object]".
 * @param {any} content @param {string} suffix
 */
function appendContentSuffix(content, suffix) {
  if (!suffix) return content;
  if (Array.isArray(content)) {
    const cloned = content.map((part) => (part && typeof part === "object" ? { ...part } : part));
    for (let i = cloned.length - 1; i >= 0; i--) {
      if (cloned[i] && cloned[i].type === "text" && typeof cloned[i].text === "string") {
        cloned[i].text = cloned[i].text + suffix;
        return cloned;
      }
    }
    cloned.push({ type: "text", text: suffix.trimStart() });
    return cloned;
  }
  return String(content ?? "") + suffix;
}

/** @typedef {{id: string, revision: string, title: string, scope: string, updated_at: string, excerpt: string, reason: string}} EvidenceRow */
/** @typedef {{turnIndex: number, rows: EvidenceRow[], versions: Map<string, [string, string]>}} ReplayGroup */
/** @typedef {{accessKey: string, compaction: number, generation: number, sessionKey: string, groups: ReplayGroup[], held: Set<string>}} ChatReplayState */

class BrainReplay {
  constructor() {
    /** In-memory per-chat replay state (FIFO-capped at 64 chats). @type {Map<string, ChatReplayState>} */
    this.chats = new Map();
    /** Global settings/access generation; bumped on Brain/embedding/tool/route/key changes. */
    this.generation = 0;
  }

  /** Bump global generation (invalidates all retained replay groups and Assist held sets). */
  bumpGeneration() {
    this.generation++;
    this.chats.clear();
  }

  /** Evict all replay state for a chat (on chat mutation, delete, or model change). @param {string} chatId */
  clearChat(chatId) {
    this.chats.delete(chatId);
  }

  /**
   * Ensure a chat entry exists and matches `(generation, accessKey, compaction)`.
   * Resets groups & held passages on access/compaction/generation change; enforces 64-chat FIFO cap.
   * @param {string} chatId
   * @param {{accessKey?: string, compaction?: number}} [meta]
   * @returns {ChatReplayState}
   */
  ensureChat(chatId, meta = {}) {
    const accessKey = String(meta.accessKey ?? "");
    const compaction = Number(meta.compaction ?? 0);
    let entry = this.chats.get(chatId);
    if (entry) {
      if (entry.generation !== this.generation || entry.accessKey !== accessKey || entry.compaction !== compaction) {
        entry.generation = this.generation;
        entry.accessKey = accessKey;
        entry.compaction = compaction;
        entry.groups = [];
        entry.held.clear();
      }
      return entry;
    }
    if (this.chats.size >= MAX_CHATS) {
      const oldest = this.chats.keys().next().value;
      if (oldest !== undefined) this.chats.delete(oldest);
    }
    entry = {
      accessKey,
      compaction,
      generation: this.generation,
      sessionKey: "",
      groups: [],
      held: new Set(),
    };
    this.chats.set(chatId, entry);
    return entry;
  }

  /**
   * Bind `held` to the active Assist session identifier; when a session rolls over (e.g. 502 cold carry-over
   * or a new session ID), clears `held` so undelivered topics from the lost session are delivered again.
   * @param {string} chatId @param {string} sessionKey @param {{accessKey?: string, compaction?: number}} [meta]
   */
  syncAssistSession(chatId, sessionKey, meta = {}) {
    const entry = this.ensureChat(chatId, meta);
    const nextKey = String(sessionKey || "");
    if (!nextKey || entry.sessionKey !== nextKey) {
      entry.held.clear();
      entry.sessionKey = nextKey;
    }
  }

  /**
   * Explicitly clear Assist `held` passages and bound session key (used on 502/uncertain cold carry-over
   * so even if the new session reuses identical session field values, earlier topics are re-delivered).
   * @param {string} chatId
   */
  clearAssistHeld(chatId) {
    const entry = this.chats.get(chatId);
    if (!entry) return;
    entry.held.clear();
    entry.sessionKey = "";
  }

  /**
   * Record recalled evidence rows for `turnIndex` (replaces any prior group for that turn).
   * @param {string} chatId
   * @param {number} turnIndex
   * @param {EvidenceRow[]} rows
   * @param {Map<string, [string, string]>} versions
   * @param {{accessKey?: string, compaction?: number}} [meta]
   */
  record(chatId, turnIndex, rows, versions, meta = {}) {
    const entry = this.ensureChat(chatId, meta);
    entry.groups = entry.groups.filter((g) => g.turnIndex !== turnIndex);
    if (rows.length) {
      entry.groups.push({
        turnIndex,
        rows: rows.map((r) => ({ ...r })),
        versions: new Map(versions),
      });
      entry.groups.sort((a, b) => a.turnIndex - b.turnIndex);
    }
  }

  /**
   * In-turn write drop: evict any retained rows referencing `pageId` from a chat (or all chats).
   * @param {string} chatId @param {string} pageId
   */
  evictPage(chatId, pageId) {
    const entry = this.chats.get(chatId);
    if (!entry) return false;
    let changed = false;
    /** @type {ReplayGroup[]} */
    const next = [];
    for (const group of entry.groups) {
      const filtered = group.rows.filter((r) => r.id !== pageId);
      if (filtered.length !== group.rows.length) changed = true;
      group.versions.delete(pageId);
      if (filtered.length) {
        next.push({ turnIndex: group.turnIndex, rows: filtered, versions: group.versions });
      }
    }
    entry.groups = next;
    return changed;
  }

  /** Evict `pageId` from every tracked chat. @param {string} pageId */
  evictPageEverywhere(pageId) {
    let changed = false;
    for (const chatId of this.chats.keys()) {
      if (this.evictPage(chatId, pageId)) changed = true;
    }
    return changed;
  }

  /**
   * Request-guard revalidation before every HTTP attempt/retry:
   * checks every retained row's `(revision, content_digest)` against live disk state.
   * Evicts any row whose live fingerprint changed or disappeared.
   * @param {string} chatId
   * @param {(pageId: string) => [string, string] | null} currentVersionFn
   * @returns {{changed: boolean, evictedIds: string[]}}
   */
  revalidate(chatId, currentVersionFn) {
    const entry = this.chats.get(chatId);
    if (!entry || !entry.groups.length) return { changed: false, evictedIds: [] };
    /** @type {Set<string>} */
    const evicted = new Set();
    /** @type {ReplayGroup[]} */
    const next = [];
    for (const group of entry.groups) {
      /** @type {EvidenceRow[]} */
      const kept = [];
      for (const row of group.rows) {
        const expected = group.versions.get(row.id);
        const live = currentVersionFn(row.id);
        const matches = !!expected && !!live && expected[0] === live[0] && expected[1] === live[1];
        if (matches) {
          kept.push(row);
        } else {
          evicted.add(row.id);
          group.versions.delete(row.id);
        }
      }
      if (kept.length) {
        next.push({ turnIndex: group.turnIndex, rows: kept, versions: group.versions });
      }
    }
    entry.groups = next;
    return { changed: evicted.size > 0, evictedIds: [...evicted] };
  }

  /**
   * Build outbound Tool-lane messages from clean stored copies by re-injecting retained earlier
 * `<brain_evidence>` groups oldest-first up to `TOOL_BYTES` (256 KiB), plus all eligible
 * hits for the current turn (preserved across multi-step tool calls on the same turn).
 * Deduplicates by `(scope, excerpt)` only for retained groups, preserves multipart image arrays,
 * and skips excerpts already verbatim in active assistant/tool messages unless supplied by
 * multiple distinct scopes.
 *
 * @param {string} chatId
 * @param {Record<string, any>[]} cleanMessages
 * @param {number} currentTurnIndex
 * @param {EvidenceRow[]} newRows
 * @param {{accessKey?: string, compaction?: number, newVersions?: Map<string, [string, string]>}} [opts]
 */
  applyToolReplay(chatId, cleanMessages, currentTurnIndex, newRows = [], opts = {}) {
    const entry = this.ensureChat(chatId, opts);
    // Shallow-clone messages so clean stored copies are never mutated
    const outbound = cleanMessages.map((m) => ({
      ...m,
      content: Array.isArray(m.content) ? m.content.map((p) => (p && typeof p === "object" ? { ...p } : p)) : m.content,
    }));

    // When `newRows` is empty (follow-up tool step within the same turn), include the current turn's
    // already-recorded group so `<brain_evidence>` remains attached across all steps of the turn.
    const hasNew = Array.isArray(newRows) && newRows.length > 0;
    const replayGroups = entry.groups.filter((g) =>
      g.turnIndex >= 0 && g.turnIndex < outbound.length && (hasNew ? g.turnIndex < currentTurnIndex : g.turnIndex <= currentTurnIndex)
    );
    const earlierGroups = replayGroups.filter((g) => g.turnIndex < currentTurnIndex);
    const existingCurrentGroup = !hasNew ? replayGroups.find((g) => g.turnIndex === currentTurnIndex) || null : null;

    // Determine scopes supplying each excerpt across earlier groups + current turn
    /** @type {Map<string, Set<string>>} */
    const scopesByExcerpt = new Map();
    const registerScope = (/** @type {EvidenceRow} */ r) => {
      let s = scopesByExcerpt.get(r.excerpt);
      if (!s) { s = new Set(); scopesByExcerpt.set(r.excerpt, s); }
      s.add(r.scope);
    };
    for (const g of earlierGroups) for (const r of g.rows) registerScope(r);
    for (const r of (hasNew ? newRows : (existingCurrentGroup?.rows || []))) registerScope(r);

    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {Map<string, string>} pageId -> revision already injected into this request (ensures 1 consistent revision/page) */
    const seenPageRev = new Map();
    /** @type {number[]} */
    const injectedTurns = [];
    /** @type {Map<string, [string, string]>} */
    const injectedVersions = new Map();
    let bytesUsed = 0;

    // If the current turn recalled a newer revision of a page, never inject an older revision of that same page.
    /** @type {Map<string, string>} */
    const currentTurnPageRev = new Map();
    if (hasNew) {
      for (const r of newRows) currentTurnPageRev.set(r.id, r.revision);
    }

    /** Preview eligible rows without mutating `seenKeys` until the group is actually retained.
     * @param {EvidenceRow[]} rows @param {boolean} isEarlier */
    const previewRows = (rows, isEarlier = false) => {
      /** @type {EvidenceRow[]} */
      const out = [];
      /** @type {Set<string>} */
      const localSeen = new Set();
      for (const r of rows) {
        if (isEarlier && currentTurnPageRev.has(r.id) && currentTurnPageRev.get(r.id) !== r.revision) continue;
        if (seenPageRev.has(r.id) && seenPageRev.get(r.id) !== r.revision) continue;
        const key = `${r.scope}\0${r.excerpt}`;
        if (seenKeys.has(key) || localSeen.has(key)) continue;
        const multiScope = (scopesByExcerpt.get(r.excerpt)?.size || 0) > 1;
        if (!multiScope && alreadyVisible(r.excerpt, cleanMessages)) continue;
        localSeen.add(key);
        out.push(r);
      }
      return out;
    };

    /** @param {EvidenceRow[]} rows @param {Map<string, [string, string]> | undefined} versions */
    const commitSeen = (rows, versions) => {
      for (const r of rows) {
        seenKeys.add(`${r.scope}\0${r.excerpt}`);
        seenPageRev.set(r.id, r.revision);
        const ver = versions?.get(r.id);
        if (ver) injectedVersions.set(r.id, ver);
      }
    };

    // Retain oldest earlier groups first up to TOOL_BYTES (only mark seen if actually retained!)
    for (const g of earlierGroups) {
      const target = outbound[g.turnIndex];
      if (!target || target.role !== "user") continue;
      const kept = previewRows(g.rows, true);
      if (!kept.length) continue;
      const suffix = formatEvidence(kept);
      if (!suffix) continue;
      const bytes = Buffer.byteLength(suffix, "utf8");
      if (bytesUsed + bytes > TOOL_BYTES) break;
      target.content = appendContentSuffix(target.content, suffix);
      commitSeen(kept, g.versions);
      bytesUsed += bytes;
      injectedTurns.push(g.turnIndex);
    }

    // Current turn always receives all its eligible hits (both on step 1 and on follow-up tool steps)
    const activeCurrentRows = hasNew ? newRows : (existingCurrentGroup?.rows || []);
    const activeCurrentVersions = hasNew ? opts.newVersions : existingCurrentGroup?.versions;
    const currentEligible = previewRows(activeCurrentRows, false);
    if (currentEligible.length && currentTurnIndex >= 0 && currentTurnIndex < outbound.length) {
      const suffix = formatEvidence(currentEligible);
      if (suffix) {
        outbound[currentTurnIndex].content = appendContentSuffix(outbound[currentTurnIndex].content, suffix);
        commitSeen(currentEligible, activeCurrentVersions);
        bytesUsed += Buffer.byteLength(suffix, "utf8");
        injectedTurns.push(currentTurnIndex);
      }
    }

    if (hasNew && opts.newVersions) {
      this.record(chatId, currentTurnIndex, currentEligible, opts.newVersions, opts);
    }

    return { messages: outbound, injectedTurns, bytesUsed, currentRows: currentEligible, versions: injectedVersions };
  }

  /**
   * Select passages not already held in a stateful Assist session without mutating `held` yet.
   * Call `markAssistHeld()` only once delivery succeeds so a failed/502 cold retry still sends full evidence.
   * @param {string} chatId @param {EvidenceRow[]} rows @param {{accessKey?: string, compaction?: number}} [meta]
   * @returns {EvidenceRow[]}
   */
  selectAssistRows(chatId, rows, meta = {}) {
    const entry = this.ensureChat(chatId, meta);
    /** @type {EvidenceRow[]} */
    const fresh = [];
    const seen = new Set();
    for (const r of rows) {
      const key = `${r.scope}\0${r.excerpt}`;
      if (entry.held.has(key) || seen.has(key)) continue;
      seen.add(key);
      fresh.push(r);
    }
    return fresh;
  }

  /**
   * Seed/record delivered passages into the Assist stateful session `held` set (FIFO-capped at 2,048).
   * @param {string} chatId @param {EvidenceRow[]} rows @param {{accessKey?: string, compaction?: number}} [meta]
   */
  markAssistHeld(chatId, rows, meta = {}) {
    const entry = this.ensureChat(chatId, meta);
    for (const r of rows) {
      const key = `${r.scope}\0${r.excerpt}`;
      if (entry.held.has(key)) continue;
      if (entry.held.size >= HELD_CAP) {
        const oldest = entry.held.keys().next().value;
        if (oldest !== undefined) entry.held.delete(oldest);
      }
      entry.held.add(key);
    }
  }

  /**
   * Filter passages for an Assist stateful session, omitting passages already delivered in this
   * stateful session and recording newly delivered ones (FIFO-capped at 2,048).
   * @param {string} chatId
   * @param {EvidenceRow[]} rows
   * @param {{accessKey?: string, compaction?: number}} [meta]
   * @returns {EvidenceRow[]}
   */
  filterAssistHeld(chatId, rows, meta = {}) {
    const fresh = this.selectAssistRows(chatId, rows, meta);
    this.markAssistHeld(chatId, fresh, meta);
    return fresh;
  }
}

module.exports = {
  BrainReplay,
  MAX_CHATS,
  TOOL_BYTES,
  HELD_CAP,
  VISIBLE_MIN_LEN,
  alreadyVisible,
};
