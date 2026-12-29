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

/** @typedef {{id: string, revision: string, title: string, scope: string, updated_at: string, excerpt: string, reason: string}} EvidenceRow */
/** @typedef {{turnIndex: number, rows: EvidenceRow[], versions: Map<string, [string, string]>}} ReplayGroup */
/** @typedef {{accessKey: string, compaction: number, generation: number, groups: ReplayGroup[], held: Set<string>}} ChatReplayState */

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
      groups: [],
      held: new Set(),
    };
    this.chats.set(chatId, entry);
    return entry;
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
   * hits for the current turn. Deduplicates by `(scope, excerpt)` and skips excerpts already
   * verbatim in active assistant/tool messages unless supplied by multiple distinct scopes.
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
    const outbound = cleanMessages.map((m) => ({ ...m }));

    // Determine scopes supplying each excerpt across earlier groups + current turn
    /** @type {Map<string, Set<string>>} */
    const scopesByExcerpt = new Map();
    const registerScope = (/** @type {EvidenceRow} */ r) => {
      let s = scopesByExcerpt.get(r.excerpt);
      if (!s) { s = new Set(); scopesByExcerpt.set(r.excerpt, s); }
      s.add(r.scope);
    };
    const earlierGroups = entry.groups.filter((g) => g.turnIndex < currentTurnIndex && g.turnIndex >= 0 && g.turnIndex < outbound.length);
    for (const g of earlierGroups) for (const r of g.rows) registerScope(r);
    for (const r of newRows) registerScope(r);

    /** @type {Set<string>} */
    const seenKeys = new Set();
    /** @type {number[]} */
    const injectedTurns = [];
    let bytesUsed = 0;

    /** @param {EvidenceRow[]} rows */
    const filterRows = (rows) => {
      /** @type {EvidenceRow[]} */
      const out = [];
      for (const r of rows) {
        const key = `${r.scope}\0${r.excerpt}`;
        if (seenKeys.has(key)) continue;
        const multiScope = (scopesByExcerpt.get(r.excerpt)?.size || 0) > 1;
        if (!multiScope && alreadyVisible(r.excerpt, cleanMessages)) continue;
        seenKeys.add(key);
        out.push(r);
      }
      return out;
    };

    // Retain oldest earlier groups first up to TOOL_BYTES
    for (const g of earlierGroups) {
      const target = outbound[g.turnIndex];
      if (!target || target.role !== "user") continue;
      const kept = filterRows(g.rows);
      if (!kept.length) continue;
      const suffix = formatEvidence(kept);
      if (!suffix) continue;
      const bytes = Buffer.byteLength(suffix, "utf8");
      if (bytesUsed + bytes > TOOL_BYTES) break;
      target.content = String(target.content ?? "") + suffix;
      bytesUsed += bytes;
      injectedTurns.push(g.turnIndex);
    }

    // Current turn always receives all its eligible new hits
    const currentEligible = filterRows(newRows);
    if (currentEligible.length && currentTurnIndex >= 0 && currentTurnIndex < outbound.length) {
      const suffix = formatEvidence(currentEligible);
      if (suffix) {
        outbound[currentTurnIndex].content = String(outbound[currentTurnIndex].content ?? "") + suffix;
        bytesUsed += Buffer.byteLength(suffix, "utf8");
        injectedTurns.push(currentTurnIndex);
      }
    }

    if (newRows.length && opts.newVersions) {
      this.record(chatId, currentTurnIndex, currentEligible, opts.newVersions, opts);
    }

    return { messages: outbound, injectedTurns, bytesUsed, currentRows: currentEligible };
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
    const entry = this.ensureChat(chatId, meta);
    /** @type {EvidenceRow[]} */
    const fresh = [];
    for (const r of rows) {
      const key = `${r.scope}\0${r.excerpt}`;
      if (entry.held.has(key)) continue;
      if (entry.held.size >= HELD_CAP) {
        const oldest = entry.held.keys().next().value;
        if (oldest !== undefined) entry.held.delete(oldest);
      }
      entry.held.add(key);
      fresh.push(r);
    }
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
