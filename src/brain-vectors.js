// @ts-check
"use strict";
/**
 * Strictly local content-addressed SQLite vector cache (`brain-vectors.sqlite`) for Solder's Brain.
 *
 * Stored ONLY inside local globalStorage — never inside `<brainFolder>`.
 * Matches Alloy 3.2.29 chunking, section hashing, provider hashing, float32 LE normalization,
 * skip-when-no-vectors rule, 64-entry LRU query cache, similarity floors, and 14-day disused pruning.
 */
const fs = require("node:fs");
const path = require("node:path");
const { digest } = require("./brain-wiki.js");

const SECTION_CHARS = 1_400;
const MAX_HEADING_PREFIX = 160;
const MAX_QUERY_CHARS = 2_000;
const QUERY_CACHE_CAP = 64;
const DISUSED_PRUNE_SECONDS = 14 * 24 * 60 * 60;
const GEMMA_QUERY_PREFIX = "task: search result | query: ";

const HEADING_RE = /^ {0,3}#{1,6}[ \t]+\S.*/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)/;

/** Check whether `child` is inside `parent` (normalized Windows-safe comparison).
 * @param {string} parent @param {string} child */
function isInsideFolder(parent, child) {
  if (!parent || !child) return false;
  const p = path.resolve(parent).toLowerCase().replace(/[\\/]+$/, "");
  const c = path.resolve(child).toLowerCase();
  return c === p || c.startsWith(p + path.sep);
}

/**
 * Split Markdown body into heading-bounded sections while respecting fenced code blocks.
 * @param {string} body
 * @returns {{heading: string, text: string}[]}
 */
function splitHeadingSections(body) {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n");
  /** @type {{heading: string, lines: string[]}[]} */
  const raw = [];
  let currentHeading = "";
  /** @type {string[]} */
  let currentLines = [];
  /** @type {{char: string, len: number} | null} */
  let fence = null;

  for (const line of lines) {
    const f = FENCE_RE.exec(line);
    if (!fence && f) {
      fence = { char: f[1][0], len: f[1].length };
      currentLines.push(line);
      continue;
    }
    if (fence) {
      currentLines.push(line);
      if (f && f[1][0] === fence.char && f[1].length >= fence.len && !f[2].trim()) {
        fence = null;
      }
      continue;
    }
    if (HEADING_RE.test(line)) {
      if (currentLines.some((l) => l.trim())) {
        raw.push({ heading: currentHeading, lines: currentLines });
      }
      currentHeading = line.trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.some((l) => l.trim())) {
    raw.push({ heading: currentHeading, lines: currentLines });
  }
  return raw.map((s) => ({ heading: s.heading, text: s.lines.join("\n").trim() })).filter((s) => s.text.length > 0);
}

/**
 * Split Markdown body into embedding chunks of at most `SECTION_CHARS` (1,400) characters.
 * Continuation chunks prepend `heading.slice(0, 160) + "\n"`.
 * @param {string} body @param {number} [limit]
 * @returns {{heading: string, text: string, sectionIndex: number}[]}
 */
function chunkMarkdown(body, limit = SECTION_CHARS) {
  const sections = splitHeadingSections(body);
  /** @type {{heading: string, text: string, sectionIndex: number}[]} */
  const chunks = [];

  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
    const { heading, text } = sections[sectionIndex];
    if (text.length <= limit) {
      chunks.push({ heading, text, sectionIndex });
      continue;
    }
    const prefix = heading ? heading.slice(0, MAX_HEADING_PREFIX) + "\n" : "";
    let remaining = text;
    let first = true;
    while (remaining.length > 0) {
      const activePrefix = first ? "" : prefix;
      const budget = Math.max(100, limit - activePrefix.length);
      if (remaining.length <= budget) {
        chunks.push({ heading, text: (activePrefix + remaining).trim(), sectionIndex });
        break;
      }
      const slice = remaining.slice(0, budget);
      const half = Math.floor(budget / 2);
      let cut = slice.lastIndexOf("\n");
      if (cut < half) cut = slice.lastIndexOf(" ");
      if (cut < half) cut = budget;
      const part = remaining.slice(0, cut).trimEnd();
      if (part) chunks.push({ heading, text: (activePrefix + part).trim(), sectionIndex });
      remaining = remaining.slice(cut).trimStart();
      first = false;
    }
  }
  return chunks;
}

/** Exact Alloy `section_sha256 = sha256(title + "\n" + category + "\n" + excerpt)`.
 * @param {string} title @param {string} category @param {string} excerpt */
function sectionHash(title, category, excerpt) {
  return digest(`${title}\n${category}\n${excerpt}`);
}

/** Exact Alloy `provider_hash = sha256(endpoint + "\0" + embed_model)` (prefix `explicit:` if custom endpoint ends with `/chat/completions`).
 * @param {string} endpoint @param {string} embedModel */
function providerHash(endpoint, embedModel) {
  const cleanEp = String(endpoint ?? "").trim();
  const cleanModel = String(embedModel ?? "").trim();
  const normalized = cleanEp.replace(/\/+$/, "").toLowerCase().endsWith("/chat/completions")
    ? "explicit:" + cleanEp
    : cleanEp;
  return digest(`${normalized}\0${cleanModel}`);
}

/** L2-normalize a numeric vector and serialize as IEEE 754 float32 little-endian Buffer.
 * Returns null if the vector is empty, non-finite, or zero-norm.
 * @param {ArrayLike<number>} vec @returns {Buffer | null} */
function encodeVector(vec) {
  const len = vec?.length || 0;
  if (!len) return null;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) return null;
    sumSq += v * v;
  }
  if (sumSq <= 0 || !Number.isFinite(sumSq)) return null;
  const invNorm = 1 / Math.sqrt(sumSq);
  const buf = Buffer.allocUnsafe(len * 4);
  for (let i = 0; i < len; i++) {
    buf.writeFloatLE(Number(vec[i]) * invNorm, i * 4);
  }
  return buf;
}

/** Decode IEEE 754 float32 LE bytes into a Float32Array.
 * @param {Uint8Array | Buffer} bytes @returns {Float32Array} */
function decodeVector(bytes) {
  const len = Math.floor(bytes.byteLength / 4);
  const out = new Float32Array(len);
  const view = new DataView(bytes.buffer, bytes.byteOffset, len * 4);
  for (let i = 0; i < len; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/** Cosine similarity (dot product of unit-normalized vectors).
 * @param {Float32Array} a @param {Float32Array} b */
function cosineDot(a, b) {
  if (a.length === 0 || a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** Compute Alloy similarity floor for explicit search vs automatic contextual recall.
 * @param {string} embedModel @param {{contextual?: boolean, meaningFloor?: number}} [opts] */
function similarityFloor(embedModel, opts = {}) {
  const custom = Number(opts.meaningFloor);
  let base;
  if (Number.isFinite(custom) && custom > 0 && custom <= 1) {
    base = custom;
  } else {
    base = /gemini/i.test(String(embedModel || "")) ? 0.58 : 0.60;
  }
  return opts.contextual ? Math.min(0.99, Number((base + 0.05).toFixed(4))) : base;
}

/** Prepare query text for embedding (cap 2,000 chars; prepend embeddinggemma prefix when needed).
 * @param {string} query @param {string} embedModel */
function prepareQueryText(query, embedModel) {
  const q = String(query ?? "").trim().slice(0, MAX_QUERY_CHARS);
  return /embeddinggemma/i.test(String(embedModel || "")) ? GEMMA_QUERY_PREFIX + q : q;
}

class BrainVectors {
  /**
   * @param {string} localStorageDir Local per-installation storage directory (NEVER `<brainFolder>`).
   * @param {{brainFolder?: string, endpoint?: string, embedModel?: string, meaningFloor?: number}} [opts]
   */
  constructor(localStorageDir, opts = {}) {
    if (typeof localStorageDir !== "string" || !localStorageDir.trim()) {
      throw new Error("Local storage directory is required for brain-vectors.sqlite.");
    }
    this.dir = path.resolve(localStorageDir);
    this.dbPath = path.join(this.dir, "brain-vectors.sqlite");
    if (opts.brainFolder && isInsideFolder(opts.brainFolder, this.dbPath)) {
      throw new Error("brain-vectors.sqlite must stay in local storage, never inside the Brain folder.");
    }
    this.endpoint = String(opts.endpoint || "");
    this.embedModel = String(opts.embedModel || "");
    this.meaningFloor = Number(opts.meaningFloor || 0);
    /** 64-entry LRU query embedding cache keyed by `${provider}\0${preparedQuery}`. @type {Map<string, Float32Array>} */
    this.queryCache = new Map();
  }

  /** Current provider hash (empty string if endpoint or model unconfigured). */
  get provider() {
    if (!this.endpoint.trim() || !this.embedModel.trim()) return "";
    return providerHash(this.endpoint, this.embedModel);
  }

  /** Update provider configuration and clear query cache if changed.
   * @param {{endpoint?: string, embedModel?: string, meaningFloor?: number}} cfg */
  configure(cfg) {
    const before = this.provider;
    if (cfg.endpoint !== undefined) this.endpoint = String(cfg.endpoint || "");
    if (cfg.embedModel !== undefined) this.embedModel = String(cfg.embedModel || "");
    if (cfg.meaningFloor !== undefined) this.meaningFloor = Number(cfg.meaningFloor || 0);
    if (this.provider !== before) this.queryCache.clear();
  }

  /** Open `brain-vectors.sqlite` briefly with exact schema and `PRAGMA user_version = 1`.
   * @template T @param {(db: import("node:sqlite").DatabaseSync) => T} fn @returns {T} */
  _withDB(fn) {
    fs.mkdirSync(this.dir, { recursive: true });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(
        "PRAGMA busy_timeout = 5000; " +
        "PRAGMA journal_mode = WAL; " +
        "PRAGMA user_version = 1; " +
        "CREATE TABLE IF NOT EXISTS vectors (" +
        "  provider TEXT NOT NULL," +
        "  hash TEXT NOT NULL," +
        "  vector BLOB NOT NULL," +
        "  created REAL NOT NULL," +
        "  PRIMARY KEY (provider, hash)" +
        ");"
      );
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** Store normalized float32 vectors for the current provider (active rows have `created = 0`).
   * @param {{hash: string, vector: ArrayLike<number> | Buffer}[]} items */
  put(items) {
    const provider = this.provider;
    if (!provider || !items.length) return 0;
    return this._withDB((db) => {
      const stmt = db.prepare("INSERT OR REPLACE INTO vectors (provider, hash, vector, created) VALUES (?, ?, ?, 0)");
      let saved = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const item of items) {
          const buf = Buffer.isBuffer(item.vector) ? item.vector : encodeVector(item.vector);
          if (!buf) continue;
          stmt.run(provider, item.hash, buf);
          saved++;
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
      return saved;
    });
  }

  /**
   * Manually embed missing sections of `pages` and perform 14-day disused pruning.
   * @param {Record<string, any>[]} pages
   * @param {(texts: string[]) => Promise<ArrayLike<number>[]>} embedBatchFn
   * @param {{batchSize?: number, nowSec?: number}} [opts]
   */
  async embedNow(pages, embedBatchFn, opts = {}) {
    const provider = this.provider;
    if (!provider) throw new Error("Embedding endpoint and model must be configured before embedding.");
    const batchSize = Math.max(1, Math.min(64, opts.batchSize || 32));
    const nowSec = typeof opts.nowSec === "number" ? opts.nowSec : Date.now() / 1000;

    /** @type {Map<string, string>} */
    const activeTexts = new Map();
    for (const page of pages) {
      for (const chunk of chunkMarkdown(page.body)) {
        const h = sectionHash(page.title, page.category, chunk.text);
        if (!activeTexts.has(h)) {
          activeTexts.set(h, `${page.title}\n${page.category}\n${chunk.text}`);
        }
      }
    }

    const existingHashes = this._withDB((db) => {
      const rows = db.prepare("SELECT hash FROM vectors WHERE provider = ?").all(provider);
      return new Set(rows.map((r) => String(r.hash)));
    });

    /** @type {{hash: string, text: string}[]} */
    const missing = [];
    for (const [h, text] of activeTexts.entries()) {
      if (!existingHashes.has(h)) missing.push({ hash: h, text });
    }

    let embedded = 0;
    for (let i = 0; i < missing.length; i += batchSize) {
      if (opts.signal?.aborted) throw new Error("Embedding cancelled.");
      const batch = missing.slice(i, i + batchSize);
      const vecs = await embedBatchFn(batch.map((b) => b.text));
      if (opts.signal?.aborted) throw new Error("Embedding cancelled.");
      if (!Array.isArray(vecs) || vecs.length !== batch.length) {
        throw new Error("Embedding provider returned an unexpected vector count.");
      }
      /** @type {{hash: string, vector: Buffer}[]} */
      const toStore = [];
      for (let j = 0; j < batch.length; j++) {
        const encoded = encodeVector(vecs[j]);
        if (encoded) toStore.push({ hash: batch[j].hash, vector: encoded });
      }
      embedded += this.put(toStore);
    }

    // Mark active hashes as in-use (created = 0), mark newly disused hashes with nowSec,
    // and prune hashes that have been disused for >= 14 days.
    const pruned = this._withDB((db) => {
      const rows = db.prepare("SELECT hash, created FROM vectors WHERE provider = ?").all(provider);
      const markActive = db.prepare("UPDATE vectors SET created = 0 WHERE provider = ? AND hash = ?");
      const markDisused = db.prepare("UPDATE vectors SET created = ? WHERE provider = ? AND hash = ?");
      const del = db.prepare("DELETE FROM vectors WHERE provider = ? AND hash = ?");
      let removed = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of rows) {
          const h = String(row.hash);
          const created = Number(row.created || 0);
          if (activeTexts.has(h)) {
            if (created !== 0) markActive.run(provider, h);
          } else if (created <= 0) {
            markDisused.run(nowSec, provider, h);
          } else if (nowSec - created >= DISUSED_PRUNE_SECONDS) {
            del.run(provider, h);
            removed++;
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
      return removed;
    });

    return { totalSections: activeTexts.size, embedded, pruned };
  }

  /**
   * Semantic search over `pages`. Implements the skip-when-no-vectors rule, 64-entry LRU query cache,
   * `embeddinggemma` query prefix, and contextual vs explicit similarity floor.
   * @param {string} query
   * @param {Record<string, any>[]} pages
   * @param {(text: string) => Promise<ArrayLike<number>>} embedQueryFn
   * @param {{contextual?: boolean, meaningFloor?: number, limit?: number}} [opts]
   * @returns {Promise<{id: string, score: number, excerpt: string, heading: string, sectionIndex: number}[]>}
   */
  async search(query, pages, embedQueryFn, opts = {}) {
    const provider = this.provider;
    if (!provider || !pages.length || !String(query ?? "").trim()) return [];
    if (!fs.existsSync(this.dbPath)) return [];

    /** @type {{page: Record<string, any>, chunk: {heading: string, text: string, sectionIndex: number}, hash: string}[]} */
    const candidates = [];
    const hashSet = new Set();
    for (const page of pages) {
      for (const chunk of chunkMarkdown(page.body)) {
        const h = sectionHash(page.title, page.category, chunk.text);
        candidates.push({ page, chunk, hash: h });
        hashSet.add(h);
      }
    }
    if (!hashSet.size) return [];

    /** @type {Map<string, Float32Array>} */
    const cachedVectors = this._withDB((db) => {
      const map = new Map();
      const stmt = db.prepare("SELECT vector FROM vectors WHERE provider = ? AND hash = ?");
      for (const h of hashSet) {
        const row = stmt.get(provider, h);
        if (row?.vector) {
          map.set(h, decodeVector(/** @type {Uint8Array} */ (row.vector)));
        }
      }
      return map;
    });

    // Skip-when-no-vectors rule: never spend a query embedding call when no visible page has vectors.
    if (cachedVectors.size === 0) return [];

    const prepared = prepareQueryText(query, this.embedModel);
    if (!prepared) return [];
    const cacheKey = `${provider}\0${prepared}`;
    let queryVec = this.queryCache.get(cacheKey);
    if (queryVec) {
      // Refresh LRU position
      this.queryCache.delete(cacheKey);
      this.queryCache.set(cacheKey, queryVec);
    } else {
      const raw = await embedQueryFn(prepared);
      const encoded = encodeVector(raw);
      if (!encoded) return [];
      queryVec = decodeVector(encoded);
      if (this.queryCache.size >= QUERY_CACHE_CAP) {
        const oldest = this.queryCache.keys().next().value;
        if (oldest !== undefined) this.queryCache.delete(oldest);
      }
      this.queryCache.set(cacheKey, queryVec);
    }

    const floor = similarityFloor(this.embedModel, {
      contextual: opts.contextual,
      meaningFloor: opts.meaningFloor ?? this.meaningFloor,
    });

    /** @type {Map<string, {id: string, score: number, excerpt: string, heading: string, sectionIndex: number}>} */
    const bestByPage = new Map();
    for (const c of candidates) {
      const vec = cachedVectors.get(c.hash);
      if (!vec) continue;
      const score = cosineDot(queryVec, vec);
      if (score < floor) continue;
      const prev = bestByPage.get(c.page.id);
      if (!prev || score > prev.score) {
        bestByPage.set(c.page.id, {
          id: c.page.id,
          score,
          excerpt: c.chunk.text,
          heading: c.chunk.heading,
          sectionIndex: c.chunk.sectionIndex,
        });
      }
    }

    const results = [...bestByPage.values()].sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return opts.limit ? results.slice(0, opts.limit) : results;
  }
}

module.exports = {
  BrainVectors,
  SECTION_CHARS,
  MAX_HEADING_PREFIX,
  MAX_QUERY_CHARS,
  QUERY_CACHE_CAP,
  DISUSED_PRUNE_SECONDS,
  GEMMA_QUERY_PREFIX,
  splitHeadingSections,
  chunkMarkdown,
  sectionHash,
  providerHash,
  encodeVector,
  decodeVector,
  cosineDot,
  similarityFloor,
  prepareQueryText,
};
