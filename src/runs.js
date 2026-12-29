// @ts-check
"use strict";
/**
 * Per-chat concurrent run bookkeeping and path-level async write locking.
 * Plain Node (no `vscode` import) so it is exercised directly under `node --test`, and kept free of webview
 * assumptions so future non-interactive subagent runs can share the exact same registry, cap and lock.
 */

const path = require("node:path");

/** Normalize a filesystem path for cross-chat overlap comparison. @param {string} target */
function normalizeLockPath(target) {
  const resolved = path.resolve(String(target || ""));
  const trimmed = resolved.length > 1 && /[\\/]$/.test(resolved) && !/^[A-Za-z]:[\\/]$/.test(resolved)
    ? resolved.replace(/[\\/]+$/, "")
    : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** Whether two normalized paths are identical or one is an ancestor directory of the other. @param {string} a @param {string} b */
function pathsOverlap(a, b) {
  if (a === b) return true;
  const sep = path.sep;
  const aPrefix = a.endsWith(sep) ? a : a + sep;
  const bPrefix = b.endsWith(sep) ? b : b + sep;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
}

/**
 * Fair FIFO async mutex over normalized filesystem paths.
 * Exact paths and ancestor/descendant pairs serialize against each other; unrelated paths proceed concurrently.
 * Multi-path requests (such as `move_item` source + destination) are sorted and granted atomically as a set so
 * opposite-direction operations cannot deadlock.
 */
class PathLock {
  constructor() {
    /** @type {Set<string>} currently held normalized paths */
    this._held = new Set();
    /** @type {Array<{paths: string[], grant: () => void}>} */
    this._queue = [];
  }

  /** @param {string[]} paths */
  _canAcquire(paths, before = this._queue.length) {
    for (const wanted of paths) {
      // Don't pass an earlier waiter for an overlapping path, even if it
      // is blocked on a different member of a multi-path operation.
      for (let i = 0; i < before; i++) {
        if (this._queue[i].paths.some((p) => pathsOverlap(wanted, p))) return false;
      }
      for (const active of this._held) {
        if (pathsOverlap(wanted, active)) return false;
      }
    }
    return true;
  }

  _drain() {
    let i = 0;
    while (i < this._queue.length) {
      const next = this._queue[i];
      if (!this._canAcquire(next.paths, i)) { i++; continue; }
      this._queue.splice(i, 1);
      for (const p of next.paths) this._held.add(p);
      next.grant();
    }
  }

  /**
   * Run `fn` while exclusively holding `rawPaths` (plus any ancestor/descendant overlap).
   * Always releases the lock when `fn` settles (or throws synchronously).
   * @template T
   * @param {string[]} rawPaths
   * @param {() => Promise<T> | T} fn
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  async withPaths(rawPaths, fn, signal) {
    signal?.throwIfAborted();
    const normalized = [...new Set((rawPaths || []).filter(Boolean).map(normalizeLockPath))].sort();
    if (!normalized.length) return await fn();
    if (this._canAcquire(normalized)) {
      for (const p of normalized) this._held.add(p);
    } else {
      await new Promise((resolve, reject) => {
        const entry = { paths: normalized, grant: () => {
          signal?.removeEventListener("abort", abort);
          resolve(undefined);
        } };
        const abort = () => {
          const index = this._queue.indexOf(entry);
          if (index >= 0) this._queue.splice(index, 1);
          reject(signal?.reason);
          this._drain();
        };
        this._queue.push(entry);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      for (const p of normalized) this._held.delete(p);
      this._drain();
    }
  }
}

/**
 * Active executions keyed by chat ID.
 * Only runs with `counted !== false` (Tool-lane runs) count toward `maxRuns`; Assist runs stay uncapped so
 * lightweight/free-lane conversations never block or consume billed-lane concurrency slots.
 */
class RunRegistry {
  /** @param {{maxRuns?: number}} [opts] */
  constructor(opts = {}) {
    this.maxRuns = Number.isInteger(opts.maxRuns) && /** @type {number} */ (opts.maxRuns) > 0
      ? /** @type {number} */ (opts.maxRuns)
      : 4;
    /** @type {Map<string, any>} */
    this._runs = new Map();
  }

  /** Total active runs (Tool + Assist, interactive + non-interactive). */
  get size() { return this._runs.size; }

  /** Active runs that count toward the concurrency cap (Tool-lane runs). */
  countedSize() {
    let n = 0;
    for (const run of this._runs.values()) if (run.counted !== false) n++;
    return n;
  }

  /** Active Tool-lane runs count toward `maxRuns`; Assist runs (`counted === false`) do not. @param {string} id @param {boolean} [counted] */
  canStart(id, counted = true) {
    if (!id || this._runs.has(id)) return false;
    return !counted || this.countedSize() < this.maxRuns;
  }

  /** @param {string} id */
  has(id) { return !!id && this._runs.has(id); }

  /** @param {string} id */
  get(id) { return id ? this._runs.get(id) : undefined; }

  /** @returns {string[]} */
  ids() { return [...this._runs.keys()]; }

  /** @returns {any[]} */
  values() { return [...this._runs.values()]; }

  /**
   * Register a new run record for `run.id`. Throws if the chat is already active or the Tool-lane cap is reached.
   * @param {{id: string, chat: any, engine: any, tools: any, interactive?: boolean, readOnly?: boolean, counted?: boolean,
   *          live?: string, status?: string, statusUntil?: number, running?: string, runningSince?: number,
   *          approvals?: any[], answerTokens?: number, compactProblem?: string, billedOverlap?: boolean}} run
   */
  add(run) {
    const counted = run.counted !== false;
    if (!this.canStart(run.id, counted)) {
      throw new Error(this._runs.has(run.id) ? `Run already active for ${run.id}.` : `At most ${this.maxRuns} Tool-lane chats may run at once.`);
    }
    const startedAt = Date.now();
    const entry = {
      live: "",
      status: "",
      statusUntil: 0,
      statusStartedAt: startedAt,
      finishing: false,
      running: "",
      runningSince: 0,
      runningRepeat: false,
      queuedCommand: "",
      /** @type {Map<string, any>} */
      steps: new Map(),
      approvals: [],
      answerTokens: 0,
      compactProblem: "",
      billedOverlap: false,
      interactive: true,
      readOnly: false,
      ...run,
      counted,
      startedAt,
    };
    this._runs.set(entry.id, entry);
    if (counted && this.countedSize() > 1) {
      for (const active of this._runs.values()) if (active.counted) active.billedOverlap = true;
    }
    return entry;
  }

  /** Remove `id` (optionally only if it still points to `expected`). @param {string} id @param {any} [expected] */
  delete(id, expected) {
    if (!id) return false;
    if (expected !== undefined && this._runs.get(id) !== expected) return false;
    return this._runs.delete(id);
  }

  /** Stop every active run (best effort). */
  stopAll() {
    for (const run of this._runs.values()) {
      try { run.engine?.stop?.(); } catch { /* best effort during shutdown */ }
    }
  }
}

module.exports = { PathLock, RunRegistry, normalizeLockPath, pathsOverlap };
