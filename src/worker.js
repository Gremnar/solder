// @ts-check
"use strict";
/**
 * Built-in `node:worker_threads` runner for CPU-heavy, ReDoS-prone, and SQLite/vector tasks.
 * Zero npm packages. Keeps the VS Code Extension Host responsive and allows hard OS-level termination
 * on timeout or AbortSignal. Automatically falls back to in-process execution if spawning workers is
 * unavailable in a restricted runtime.
 */
const fs = require("node:fs");
const { Worker, isMainThread, parentPort } = require("node:worker_threads");

/** Idle timeout before a pooled one-shot worker terminates itself to keep idle memory at 0. */
const TASK_WORKER_IDLE_MS = 60_000;
/** Idle timeout for the persistent vector-scoring worker. */
const VECTOR_WORKER_IDLE_MS = 5 * 60_000;
/** Max Float32 vector slab kept in the vector worker (~128 MiB); larger corpora use paged SQLite scoring. */
const VECTOR_SLAB_MAX_BYTES = 128 * 1024 * 1024;
const VECTOR_PAGE_ROWS = 4_096;

/** Line snippet around a match on a line > 300 chars (mirrors tools.js `around`). @param {string} line @param {RegExp} pattern */
function aroundMatch(line, pattern) {
  const hit = pattern.exec(line);
  if (!hit) return line.replace(/\r/g, "").slice(0, 300) + "…";
  const from = Math.max(0, hit.index - 100);
  const to = Math.min(line.length, hit.index + hit[0].length + 180);
  return ((from > 0 ? "…" : "") + line.slice(from, to) + (to < line.length ? "…" : "")).replace(/\r/g, "");
}

/**
 * Whether a non-Unicode JS regex pattern contains a CR-only match (`\r`, `\x0d`, `\u000d`, `\cM`,
 * raw CR, or a positive character class whose only members are CR atoms such as `[\r]`).
 * Negated classes (`[^...]`) and mixed classes (`[\r ]`, `[\rX]`) return false to match ripgrep's
 * `--crlf` handling, where only CR-only atoms trigger the non-`--crlf` retry.
 * @param {string} pattern
 */
function patternMatchesCr(pattern) {
  /** Read one regex atom at `pos`, returning `{ next, isCr }`. @param {number} pos */
  const readAtom = (pos) => {
    const ch = pattern[pos];
    if (ch === "\r") return { next: pos + 1, isCr: true };
    if (ch !== "\\") return { next: pos + 1, isCr: false };
    if (pos + 1 >= pattern.length) return { next: pos + 1, isCr: false };
    const esc = pattern[pos + 1];
    if (esc === "r") return { next: pos + 2, isCr: true };
    if (esc === "x" && /^0d/i.test(pattern.slice(pos + 2, pos + 4))) return { next: pos + 4, isCr: true };
    if (esc === "u" && /^000d/i.test(pattern.slice(pos + 2, pos + 6))) return { next: pos + 6, isCr: true };
    if (esc === "c" && (pattern[pos + 2] === "M" || pattern[pos + 2] === "m")) return { next: pos + 3, isCr: true };
    return { next: pos + 2, isCr: false };
  };

  for (let i = 0; i < pattern.length;) {
    const ch = pattern[i];
    if (ch === "[") {
      i += 1;
      const negated = pattern[i] === "^";
      if (negated) i += 1;
      let classHasCr = false;
      let classHasNonCr = false;
      while (i < pattern.length && pattern[i] !== "]") {
        const first = readAtom(i);
        i = first.next;
        // Handle character-class range (e.g. [\r-z] covers non-CR characters unless both endpoints are CR).
        if (pattern[i] === "-" && i + 1 < pattern.length && pattern[i + 1] !== "]") {
          const end = readAtom(i + 1);
          i = end.next;
          if (first.isCr && end.isCr) classHasCr = true;
          else classHasNonCr = true;
        } else if (first.isCr) {
          classHasCr = true;
        } else {
          classHasNonCr = true;
        }
      }
      if (i < pattern.length && pattern[i] === "]") i += 1;
      if (!negated && classHasCr && !classHasNonCr) return true;
      continue;
    }
    const atom = readAtom(i);
    if (atom.isCr) return true;
    i = atom.next;
  }
  return false;
}

/**
 * Whether a regex pattern requires at least one literal CR (not optional `?`, `*`, or `{0,...}`).
 * Used in multiline JS search so `alpha\r?\ncafé` matches both LF and CRLF on normalized text while
 * mandatory `alpha\r\ncafé` matches only CRLF on raw text.
 * @param {string} pattern
 */
function patternRequiresCr(pattern) {
  /** @param {number} pos */
  const readAtom = (pos) => {
    const ch = pattern[pos];
    if (ch === "\r") return { next: pos + 1, isCr: true };
    if (ch !== "\\") return { next: pos + 1, isCr: false };
    if (pos + 1 >= pattern.length) return { next: pos + 1, isCr: false };
    const esc = pattern[pos + 1];
    if (esc === "r") return { next: pos + 2, isCr: true };
    if (esc === "x" && /^0d/i.test(pattern.slice(pos + 2, pos + 4))) return { next: pos + 4, isCr: true };
    if (esc === "u" && /^000d/i.test(pattern.slice(pos + 2, pos + 6))) return { next: pos + 6, isCr: true };
    if (esc === "c" && (pattern[pos + 2] === "M" || pattern[pos + 2] === "m")) return { next: pos + 3, isCr: true };
    return { next: pos + 2, isCr: false };
  };
  /** @param {number} pos */
  const isOptionalQuantifier = (pos) => {
    const q = pattern[pos];
    if (q === "?" || q === "*") return true;
    if (q === "{") return /^\{0(?:,\d*)?\}/.test(pattern.slice(pos));
    return false;
  };
  for (let i = 0; i < pattern.length;) {
    const ch = pattern[i];
    if (ch === "[") {
      i += 1;
      const negated = pattern[i] === "^";
      if (negated) i += 1;
      let classHasCr = false;
      let classHasNonCr = false;
      while (i < pattern.length && pattern[i] !== "]") {
        const first = readAtom(i);
        i = first.next;
        if (pattern[i] === "-" && i + 1 < pattern.length && pattern[i + 1] !== "]") {
          const end = readAtom(i + 1);
          i = end.next;
          if (first.isCr && end.isCr) classHasCr = true;
          else classHasNonCr = true;
        } else if (first.isCr) {
          classHasCr = true;
        } else {
          classHasNonCr = true;
        }
      }
      if (i < pattern.length && pattern[i] === "]") i += 1;
      if (!negated && classHasCr && !classHasNonCr && !isOptionalQuantifier(i)) return true;
      continue;
    }
    const atom = readAtom(i);
    if (atom.isCr && !isOptionalQuantifier(atom.next)) return true;
    i = atom.next;
  }
  return false;
}

/**
 * Map a character offset inside a buffer to its 0-based line index via binary search over line start offsets.
 * @param {number[]} starts @param {number} offset
 */
function lineOfOffset(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Split text into physical lines, keeping clean display text (no trailing CR) alongside
 * CR-terminated raw text for explicit-CR regex matching.
 * @param {string} text
 * @returns {{clean: string, raw: string}[]}
 */
function splitLines(text) {
  if (text.length === 0) return [];
  const pieces = text.split(/(\r\n|\r|\n)/);
  const count = pieces.length > 1 && pieces[pieces.length - 1] === "" ? pieces.length - 1 : pieces.length;
  /** @type {{clean: string, raw: string}[]} */
  const out = [];
  for (let i = 0; i < count; i += 2) {
    const clean = pieces[i];
    const eol = pieces[i + 1] || "";
    out.push({ clean, raw: eol.startsWith("\r") ? clean + "\r" : clean });
  }
  return out;
}

/**
 * Pure regex/substring search task (runs inside worker thread or fallback).
 * Uses bounded-concurrency async file reads so high-latency shares overlap RTT instead of stalling serially.
 * @param {{pattern: string, flags: string, items: {shown: string, file?: string, text?: string}[],
 *          one: boolean, countOnly: boolean, multiline?: boolean, maxPerFile: number, maxLines: number, maxFound: number,
 *          maxFileBytes: number, deadlineMs: number}} p
 */
async function runRegexSearch(p) {
  const multiline = !!p.multiline;
  const baseFlags = multiline ? (p.flags.includes("m") ? p.flags : p.flags + "m").replace(/g/g, "") : p.flags;
  let re;
  let globalRe = null;
  try {
    re = new RegExp(p.pattern, baseFlags);
    if (multiline) globalRe = new RegExp(p.pattern, baseFlags + "g");
  } catch {
    return { badRegex: true, lines: [], busyFiles: [], timedOut: false };
  }
  /** @type {((raw: Buffer) => string | null) | null} */
  let decodeFn = null;
  const decode = (/** @type {Buffer} */ raw) => {
    if (!decodeFn) decodeFn = require("./docs.js").decodeText;
    return /** @type {(raw: Buffer) => string | null} */ (decodeFn)(raw);
  };
  const deadline = Date.now() + Math.max(50, Number(p.deadlineMs) || 15_000);
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const busyFiles = [];
  let timedOut = false;

  const CONCURRENCY = 8;
  /** @param {{shown: string, file?: string, text?: string}} item */
  const loadText = async (item) => {
    if (typeof item.text === "string") return item.text;
    if (!item.file || Date.now() > deadline) return null;
    try {
      const st = await fs.promises.stat(item.file);
      if (st.size > p.maxFileBytes) return null;
      const text = p.one ? decode(await fs.promises.readFile(item.file)) : await fs.promises.readFile(item.file, "utf8");
      if (text === null || text.includes("\u0000")) return null;
      return text;
    } catch { return null; }
  };

  const useRaw = multiline ? patternRequiresCr(p.pattern) : patternMatchesCr(p.pattern);
  for (let start = 0; start < p.items.length; start += CONCURRENCY) {
    if (Date.now() > deadline) { timedOut = true; break; }
    const batch = p.items.slice(start, start + CONCURRENCY);
    const texts = await Promise.all(batch.map(loadText));
    for (let b = 0; b < batch.length; b++) {
      if (Date.now() > deadline) { timedOut = true; break; }
      const item = batch[b];
      const text = texts[b];
      if (text === null) continue;
      const all = splitLines(text);
      if (multiline && globalRe) {
        if (!all.length) continue;
        const buf = useRaw ? text : text.replace(/\r\n/g, "\n");
        const lineStarts = [0];
        for (let pos = 0; pos < buf.length; pos++) {
          const ch = buf.charCodeAt(pos);
          if (ch === 10) lineStarts.push(pos + 1);
          else if (ch === 13) {
            if (buf.charCodeAt(pos + 1) === 10) pos++;
            lineStarts.push(pos + 1);
          }
        }
        globalRe.lastIndex = 0;
        let step = 0;
        if (p.countOnly) {
          let matching = 0;
          /** @type {RegExpExecArray | null} */
          let m;
          while ((m = globalRe.exec(buf)) !== null) {
            if ((++step & 255) === 0 && Date.now() > deadline) { timedOut = true; break; }
            const startLine = lineOfOffset(lineStarts, m.index);
            if (startLine < all.length) matching++;
            if (m[0].length === 0) {
              globalRe.lastIndex++;
              if (globalRe.lastIndex > buf.length) break;
            }
          }
          if (matching) lines.push(`${item.shown}:${matching}`);
          if (timedOut || lines.length > p.maxFound) break;
          continue;
        }
        let inFile = 0;
        /** @type {Set<number>} */
        const emitted = new Set();
        /** @type {RegExpExecArray | null} */
        let m;
        while ((m = globalRe.exec(buf)) !== null) {
          if ((++step & 255) === 0 && Date.now() > deadline) { timedOut = true; break; }
          const startLine = lineOfOffset(lineStarts, m.index);
          if (startLine < all.length) {
            inFile++;
            if (!p.one && inFile > p.maxPerFile) { busyFiles.push(item.shown); break; }
            const endOffset = m[0].length > 0 ? m.index + m[0].length - 1 : m.index;
            const endLine = Math.min(all.length - 1, lineOfOffset(lineStarts, endOffset));
            for (let ln = startLine; ln <= endLine; ln++) {
              if (emitted.has(ln)) continue;
              emitted.add(ln);
              if (lines.length <= p.maxLines) {
                lines.push(`${item.shown}:${ln + 1}:${all[ln].clean.length > 300 ? aroundMatch(all[ln].clean, re) : all[ln].clean}`);
              } else {
                break;
              }
            }
            if (lines.length > p.maxLines) break;
          }
          if (m[0].length === 0) {
            globalRe.lastIndex++;
            if (globalRe.lastIndex > buf.length) break;
          }
        }
        if (timedOut || lines.length > p.maxLines) break;
        continue;
      }
      if (p.countOnly) {
        let matching = 0;
        for (let i = 0; i < all.length; i++) {
          if ((i & 255) === 0 && Date.now() > deadline) { timedOut = true; break; }
          if (re.test(useRaw ? all[i].raw : all[i].clean)) matching++;
        }
        if (matching) lines.push(`${item.shown}:${matching}`);
        if (timedOut || lines.length > p.maxFound) break;
        continue;
      }
      let inFile = 0;
      for (let i = 0; i < all.length; i++) {
        if ((i & 255) === 0 && Date.now() > deadline) { timedOut = true; break; }
        const candidate = useRaw ? all[i].raw : all[i].clean;
        if (!re.test(candidate)) continue;
        inFile++;
        if (!p.one && inFile > p.maxPerFile) { busyFiles.push(item.shown); break; }
        if (lines.length <= p.maxLines) {
          lines.push(`${item.shown}:${i + 1}:${all[i].clean.length > 300 ? aroundMatch(candidate, re) : all[i].clean}`);
        } else {
          break;
        }
      }
      if (timedOut || lines.length > p.maxLines) break;
    }
    if (timedOut || (p.countOnly ? lines.length > p.maxFound : lines.length > p.maxLines)) break;
  }
  return { badRegex: false, lines, busyFiles, timedOut };
}

/**
 * Execute one task handler (used both in worker thread and main-thread fallback).
 * @param {string} task @param {any} payload @param {any} [state]
 */
async function executeTask(task, payload, state = {}) {
  switch (task) {
    case "ping":
      return { ok: true, worker: !isMainThread };
    case "regexSearch":
      return runRegexSearch(payload);
    case "projectPage": {
      const project = require("./projects.js").readProject(payload.folder, payload.names);
      if (!project) return null;
      return { ...project, yours: require("./skills.js").listSkills(payload.folders) };
    }
    case "sqliteOverview":
      return require("./docs.js").sqliteOverview(String(payload.full || ""));
    case "extractOffice":
      return require("./docs.js").extractOfficeBytes(payload.data, String(payload.ext || ""));
    case "vectorSearch":
      return runVectorSearch(payload, state);
    default:
      throw new Error(`Unknown worker task: ${task}`);
  }
}

/**
 * Exact dot-product ranking over stored passage vectors inside a dedicated worker thread.
 * Caches one Float32Array slab keyed by `(dbPath, model, generation)` when <= VECTOR_SLAB_MAX_BYTES,
 * and falls back to bounded paged SQLite iteration for larger corpora.
 * @param {{dbPath: string, model: string, generation: number, query: number[] | Float32Array,
 *          roots: string[], topK: number, floor: number}} p
 * @param {any} state
 */
function runVectorSearch(p, state) {
  const { DatabaseSync } = require("node:sqlite");
  const query = p.query instanceof Float32Array ? p.query : Float32Array.from(p.query || []);
  const dims = query.length;
  if (!dims) return { hits: [], best: 0, kept: 0, paged: false };
  const roots = Array.isArray(p.roots) ? p.roots : null;
  if (roots && !roots.length) return { hits: [], best: 0, kept: 0, paged: false };
  const topK = Math.max(1, Number(p.topK) || 30);
  const floor = Number(p.floor) || 0;

  const filterSql = roots ? `v.key IN (SELECT key FROM files WHERE root IN (${roots.map(() => "?").join(", ")}))` : "1";
  const filterVals = roots || [];
  const cacheKey = `${p.dbPath}\0${p.model}\0${dims}\0${p.generation}\0${roots ? roots.slice().sort().join("\0") : "*"}`;

  /** @param {number} id @param {number} score @param {{id: number, score: number}[]} top */
  const pushTop = (id, score, top) => {
    if (top.length < topK) {
      top.push({ id, score });
      if (top.length === topK) top.sort((a, b) => b.score - a.score);
      return;
    }
    if (score <= top[top.length - 1].score) return;
    top[top.length - 1] = { id, score };
    for (let j = top.length - 1; j > 0 && top[j].score > top[j - 1].score; j--) {
      const tmp = top[j - 1];
      top[j - 1] = top[j];
      top[j] = tmp;
    }
  };

  let slab = state.vectorSlab && state.vectorSlab.key === cacheKey && state.vectorSlab.dims === dims ? state.vectorSlab : null;
  if (!slab) {
    // Release any previous slab before allocating the new one so peak memory never doubles.
    state.vectorSlab = null;
    const db = new DatabaseSync(p.dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 250; PRAGMA query_only = ON;");
      const countRow = /** @type {any} */ (db.prepare(
        `SELECT COUNT(*) AS n FROM vectors v WHERE v.model = ? AND ${filterSql}`
      ).get(p.model, ...filterVals));
      const total = Number(countRow?.n) || 0;
      if (!total) return { hits: [], best: 0, kept: 0, paged: false };
      const slabBytes = total * dims * 4;
      if (slabBytes <= VECTOR_SLAB_MAX_BYTES) {
        const ids = new Float64Array(total);
        const vecs = new Float32Array(total * dims);
        const stmt = db.prepare(`SELECT v.sid, v.vec FROM vectors v WHERE v.model = ? AND ${filterSql}`);
        let written = 0;
        for (const row of stmt.iterate(p.model, ...filterVals)) {
          const buf = /** @type {any} */ (row).vec;
          if (!buf || buf.byteLength !== dims * 4 || written >= total) continue;
          const view = new Float32Array(buf.buffer, buf.byteOffset, dims);
          ids[written] = Number(/** @type {any} */ (row).sid);
          vecs.set(view, written * dims);
          written++;
        }
        slab = { key: cacheKey, ids, vecs, dims, count: written };
        state.vectorSlab = slab;
      } else {
        // Corpus exceeds slab memory cap: score in bounded pages directly from SQLite.
        /** @type {{id: number, score: number}[]} */
        const top = [];
        let best = 0;
        let kept = 0;
        let afterSid = 0;
        const pageStmt = db.prepare(
          `SELECT v.sid, v.vec FROM vectors v WHERE v.model = ? AND v.sid > ? AND ${filterSql} ORDER BY v.sid ASC LIMIT ${VECTOR_PAGE_ROWS}`
        );
        for (;;) {
          const rows = /** @type {any[]} */ (pageStmt.all(p.model, afterSid, ...filterVals));
          if (!rows.length) break;
          for (const row of rows) {
            const sid = Number(row.sid);
            if (sid > afterSid) afterSid = sid;
            const buf = row.vec;
            if (!buf || buf.byteLength !== dims * 4) continue;
            const view = new Float32Array(buf.buffer, buf.byteOffset, dims);
            let dot = 0;
            for (let d = 0; d < dims; d++) dot += view[d] * query[d];
            if (dot > best) best = dot;
            if (dot >= floor) { kept++; pushTop(sid, dot, top); }
          }
          if (rows.length < VECTOR_PAGE_ROWS) break;
        }
        top.sort((a, b) => b.score - a.score);
        return { hits: top, best, kept, paged: true };
      }
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }

  // Exact scoring over the cached off-host Float32Array slab.
  const { ids, vecs, count } = slab;
  /** @type {{id: number, score: number}[]} */
  const top = [];
  let best = 0;
  let kept = 0;
  for (let i = 0; i < count; i++) {
    const base = i * dims;
    let dot = 0;
    for (let d = 0; d < dims; d++) dot += vecs[base + d] * query[d];
    if (dot > best) best = dot;
    if (dot >= floor) { kept++; pushTop(ids[i], dot, top); }
  }
  top.sort((a, b) => b.score - a.score);
  return { hits: top, best, kept, paged: false };
}

// ================================================================ worker thread loop

if (!isMainThread && parentPort) {
  /** @type {Record<string, any>} */
  const state = {};
  parentPort.on("message", async (msg) => {
    if (!msg || typeof msg.id !== "number") return;
    try {
      const value = await executeTask(msg.task, msg.payload, state);
      parentPort?.postMessage({ id: msg.id, ok: true, value });
    } catch (error) {
      const err = /** @type {any} */ (error);
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: { message: err?.message || String(error), code: err?.code || "", name: err?.name || "Error" },
      });
    }
  });
}

// ================================================================ main-thread controller

class WorkerTimeoutError extends Error {
  constructor(message = "Worker task timed out.") {
    super(message);
    this.name = "WorkerTimeoutError";
    this.code = "ETIMEDOUT";
  }
}

class WorkerAbortError extends Error {
  constructor(message = "Worker task aborted.") {
    super(message);
    this.name = "WorkerAbortError";
    this.code = "ABORT_ERR";
  }
}

let _workersDisabled = false;

/**
 * Single sequential worker slot with automatic lazy start, idle teardown, instant termination on timeout/abort,
 * and transparent in-process fallback if worker threads cannot be started.
 */
class WorkerSlot {
  /** @param {number} [idleMs] */
  constructor(idleMs = TASK_WORKER_IDLE_MS) {
    this.idleMs = idleMs;
    /** @type {Worker | null} */
    this.worker = null;
    /** @type {any} */
    this.idleTimer = null;
    this.nextId = 1;
    /** @type {Promise<void>} */
    this.queue = Promise.resolve();
    /** @type {Record<string, any>} fallback in-process state */
    this._fallbackState = {};
    this._disposed = false;
  }

  /**
   * Run a task on this worker slot. If `timeoutMs` expires or `signal` aborts while running, the worker thread
   * is terminated immediately so runaway regexes or queries cannot linger.
   * @param {string} task @param {any} payload @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
   */
  run(task, payload, options = {}) {
    if (this._disposed) return Promise.reject(new WorkerAbortError("Worker slot has been disposed."));
    const work = this.queue.catch(() => {}).then(() => this._runOne(task, payload, options));
    this.queue = work.then(() => {}, () => {});
    return work;
  }

  /** @param {string} task @param {any} payload @param {{timeoutMs?: number, signal?: AbortSignal}} options */
  async _runOne(task, payload, options) {
    const signal = options.signal;
    if (this._disposed || signal?.aborted) throw new WorkerAbortError();
    if (_workersDisabled) {
      return executeTask(task, payload, this._fallbackState);
    }
    this._clearIdle();
    let worker = this.worker;
    if (!worker) {
      try {
        worker = new Worker(__filename);
        worker.unref();
        this.worker = worker;
      } catch {
        _workersDisabled = true;
        return executeTask(task, payload, this._fallbackState);
      }
    }
    const id = this.nextId++;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;

    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {any} */
      let timer = null;

      const killWorker = () => {
        const w = this.worker;
        if (w === worker) this.worker = null;
        try { w?.terminate(); } catch { /* ignore */ }
      };

      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        signal?.removeEventListener("abort", onAbort);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };

      const finish = (/** @type {boolean} */ ok, /** @type {any} */ val) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.worker === worker) this._armIdle();
        if (ok) resolve(val);
        else reject(val);
      };

      const onAbort = () => {
        killWorker();
        finish(false, new WorkerAbortError());
      };

      const onMessage = (/** @type {any} */ msg) => {
        if (!msg || msg.id !== id) return;
        if (msg.ok) finish(true, msg.value);
        else {
          const err = new Error(msg.error?.message || "Worker task failed.");
          if (msg.error?.code) /** @type {any} */ (err).code = msg.error.code;
          if (msg.error?.name) err.name = msg.error.name;
          finish(false, err);
        }
      };

      const onError = (/** @type {any} */ error) => {
        killWorker();
        finish(false, error instanceof Error ? error : new Error(String(error)));
      };

      const onExit = (/** @type {number} */ code) => {
        if (this.worker === worker) this.worker = null;
        finish(false, new Error(`Worker exited unexpectedly (code ${code}).`));
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs) {
        timer = setTimeout(() => {
          killWorker();
          finish(false, new WorkerTimeoutError(`Worker task '${task}' timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
      }
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      try {
        worker.postMessage({ id, task, payload });
      } catch (error) {
        killWorker();
        finish(false, error);
      }
    });
  }

  _clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  _retireIdle() {
    this._clearIdle();
    const w = this.worker;
    this.worker = null;
    if (w) try { w.terminate(); } catch { /* ignore */ }
  }

  _armIdle() {
    this._clearIdle();
    if (this._disposed || !this.worker || !(this.idleMs > 0)) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this._retireIdle();
    }, this.idleMs);
    if (typeof this.idleTimer.unref === "function") this.idleTimer.unref();
  }

  dispose() {
    this._disposed = true;
    this._retireIdle();
  }
}

const _taskSlot = isMainThread ? new WorkerSlot(TASK_WORKER_IDLE_MS) : null;
const _vectorSlot = isMainThread ? new WorkerSlot(VECTOR_WORKER_IDLE_MS) : null;

/** Run a terminable CPU/IO task off the Extension Host thread (with automatic main-thread fallback). */
function runWorkerTask(/** @type {string} */ task, /** @type {any} */ payload, /** @type {{timeoutMs?: number, signal?: AbortSignal}} */ options = {}) {
  if (!_taskSlot) return executeTask(task, payload);
  return _taskSlot.run(task, payload, options);
}

/** Run vector dot-product search on the persistent off-host vector worker (retaining slab off the host heap). */
function runVectorWorker(/** @type {any} */ payload, /** @type {{timeoutMs?: number, signal?: AbortSignal}} */ options = {}) {
  if (!_vectorSlot) return executeTask("vectorSearch", payload);
  return _vectorSlot.run("vectorSearch", payload, options);
}

/** Terminate any live worker threads (called on extension deactivation or test cleanup). */
function disposeWorkers() {
  _taskSlot?.dispose();
  _vectorSlot?.dispose();
}

module.exports = {
  runWorkerTask,
  runVectorWorker,
  disposeWorkers,
  WorkerSlot,
  WorkerTimeoutError,
  WorkerAbortError,
  VECTOR_SLAB_MAX_BYTES,
};
