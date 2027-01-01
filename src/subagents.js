// @ts-check
"use strict";
/**
 * Isolated subagent runner (Phase A read-only Assist-first scouts + Phase B scoped Tool-lane edit workers).
 * Pure Node (no `vscode` import) so concurrency queuing, path-scope enforcement, approval suppression,
 * depth=1 recursion blocking, usage accumulation and Undo-change collection are unit-tested directly under Node.
 */

const crypto = require("node:crypto");
const { WorkerThreads } = require("./worker-threads.js");
const path = require("node:path");
const { READ_ONLY, SUBAGENT, TEXTS, assistText } = require("./prompt.js");
const { normalizeLockPath, pathsOverlap } = require("./runs.js");

/** One classification for scheduling, authorization and execution. @param {any} args */
function delegateMode(args) {
  return args?.mode === undefined || args.mode === "" ? "read" : String(args.mode).trim().toLowerCase();
}

/**
 * A normal proposal needs at least two distinct assignments of one kind.
 * Labels and extra fields don't split a task. Only an editor owns paths.
 * Don't rewrite the actual instructions (indentation and case can matter).
 * Keep this separate from /coordinate, which validates its own shared plan.
 * @param {({mode?: string, task?: string, resume?: string} | null)[]} jobs Null separates adjacent groups.
 * @param {(index: number) => string[]} scopeAt
 * @param {Map<string,Set<string>>} previous Complete scouts from the immediately preceding read batch.
 * @param {(index: number) => number} extraChars Result suffix for ignored arguments.
 * @param {(index: number) => string} denial The actual refusal, including a path approval reason.
 * @param {(index:number, evidence:string[])=>boolean} [canResume] Only a verified continuation may run by itself.
 */
function automaticWorkers(jobs, scopeAt, previous, extraChars, denial, canResume = () => false) {
  /** @type {Map<number,string>} */
  const issued = new Map();
  const resumed = new Set();
  /** @type {Map<number, "run" | "duplicate" | "direct" | "full">} */
  const decision = new Map();
  function cost(/** @type {number} */ at) {
    if (decision.get(at) === "duplicate") return TEXTS.repeat.length;
    if (decision.get(at) === "direct") return denial(at).length;
    return MAX_REPORT_CHARS + extraChars(at);
  }
  // Called only in request order. Until earlier reads settle, the scheduler
  // cannot spend their remaining space or safely inspect newly edited paths.
  function admit(/** @type {number} */ i, /** @type {number} */ remaining) {
    if (!jobs[i]) return;
    if (decision.has(i)) {
      // Earlier reports can fill the batch after an eligible group has started.
      // Only this group has decisions beyond i. Retry its remaining jobs together
      // when possible. A verified continuation can still run on its own.
      if (decision.get(i) === "run" && cost(i) > remaining) {
        const waiting = [...decision].filter(([at, value]) => at >= i && value === "run");
        for (const [at] of waiting) decision.set(at, waiting.length > 1 || jobs[at]?.resume ? "full" : "direct");
      }
      return;
    }
    const first = i;
    const mode = delegateMode(jobs[i]);
    /** @type {Map<number,string>} */
    const group = new Map();
    /** @type {string[]} */
    const owned = [];
    /** @type {string[]} */
    const priorReads = [];
    let conflict = false;
    const continuations = new Set();
    while (i < jobs.length && jobs[i] && delegateMode(jobs[i]) === mode) {
      // A leading duplicate or refusal consumes result space before the first
      // runnable job. Wait until that next call to measure the space again.
      if (i > first && !group.size) return;
      const at = i++, job = jobs[at];
      decision.set(at, "direct");
      const task = String(job?.task || "").trim().replace(/\r\n/g, "\n");
      if (!task || (mode !== "read" && mode !== "edit")) continue;
      const prior = previous.get(task);
      if (mode === "read" && prior && (!job?.resume || prior.has("") || prior.has(job.resume))) continue;
      const paths = mode === "edit" ? scopeAt(at) : [];
      if (mode === "edit" && (!paths.length || paths.some(p => typeof p !== "string" || !p.trim()))) continue;
      /** @type {string[]} */
      const evidence = [];
      if (job && Object.hasOwn(job, "resume")) {
        if (resumed.has(job.resume) || continuations.has(job.resume)) { decision.set(at, "duplicate"); continue; }
        if (!canResume(at, evidence)) continue;
      }
      // Identical follow-up wording can refer to two different histories.
      // A fresh copy or a second call to the same ID is still a duplicate.
      const key = JSON.stringify([mode, task, [...new Set(paths)].sort()]);
      if ([...issued, ...group].some(([i, k]) => k === key && (!job?.resume || !jobs[i]?.resume))) {
        decision.set(at, "duplicate");
        continue;
      }
      if (job?.resume) continuations.add(job.resume);
      if (mode === "edit") {
        // Disjoint write grants can still invalidate a returning editor's
        // saved evidence. Keep a dependent group direct before either starts.
        if ((owned.length && scopesOverlap(owned, paths.concat(evidence)))
          || (priorReads.length && scopesOverlap(priorReads, paths))) conflict = true;
        priorReads.push(...evidence);
        for (const p of paths) owned.push(p);
      }
      group.set(at, key);
    }
    if (conflict || (group.size < 2 && !continuations.size)) return;
    // Reserve both full reports and every result in between. A declined call
    // still occupies a position and consumes characters in the transcript.
    const [one, second = one] = group.keys();
    for (const at of group.keys()) decision.set(at, "run");
    for (let at = first; at <= second; at++) remaining -= cost(at);
    for (const [at, key] of group) {
      if (remaining < 0) decision.set(at, "full");
      else {
        issued.set(at, key);
        if (jobs[at]?.resume) resumed.add(jobs[at]?.resume);
      }
    }
  }
  return { admit, decision, cost };
}

const MAX_READ_STEPS = 12;
const MAX_EDIT_STEPS = 18;
const MAX_REPORT_CHARS = 14_000;
const WORKER_PROMPT_BUDGET = 250_000;
const MAX_ASSIST_SUBAGENTS = 4;
const MAX_TOOL_SUBAGENTS = 3;
const SUBAGENT_TIMEOUT_MS = 240_000;

/**
 * Simple abort-aware FIFO counting semaphore so fan-outs exceeding the concurrency ceiling queue cleanly
 * instead of failing sibling subagent calls with transient slot errors.
 */
class Semaphore {
  /** @param {number} limit */
  constructor(limit) {
    this.limit = Math.max(1, Math.floor(limit));
    this.active = 0;
    /** @type {Array<{grant: () => void, reject: (err: Error) => void, cleanup: () => void}>} */
    this._waiters = [];
  }

  /** @param {AbortSignal} [signal] @returns {Promise<() => void>} release function */
  async acquire(signal) {
    if (signal?.aborted) throw abortError();
    if (this.active < this.limit) {
      this.active++;
      return this._releaser();
    }
    await new Promise((resolve, reject) => {
      /** @type {{grant: () => void, reject: (err: Error) => void, cleanup: () => void}} */
      const entry = {
        grant: () => { entry.cleanup(); resolve(undefined); },
        reject: (err) => { entry.cleanup(); reject(err); },
        cleanup: () => { signal?.removeEventListener("abort", onAbort); },
      };
      const onAbort = () => {
        const idx = this._waiters.indexOf(entry);
        if (idx >= 0) this._waiters.splice(idx, 1);
        entry.reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this._waiters.push(entry);
    });
    // A released slot is already ours. If cancelled in the handoff microtask,
    // pass it straight on without giving a newcomer a chance to jump the queue.
    const release = this._releaser();
    if (signal?.aborted) { release(); throw abortError(); }
    return release;
  }

  _releaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this._waiters.shift();
      if (next) next.grant();
      else this.active--;
    };
  }
}

function abortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/** True only when `fullPath` is equal to or nested inside at least one entry in `normalizedScope` (never an ancestor).
 *  @param {string} fullPath @param {string[]} normalizedScope */
function isWithinScope(fullPath, normalizedScope) {
  const target = normalizeLockPath(fullPath);
  const sep = path.sep;
  for (const root of normalizedScope) {
    if (target === root) return true;
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (target.startsWith(prefix)) return true;
  }
  return false;
}

/** Whether two raw edit-subagent scope arrays overlap lexically (used to keep overlapping workers sequential).
 *  @param {string[]} listA @param {string[]} listB */
function scopesOverlap(listA, listB) {
  // Without a scoped host, relative and absolute paths cannot safely be
  // compared using the extension process's working directory.
  if (new Set([...(listA || []), ...(listB || [])].filter((p) => typeof p === "string").map((p) => path.isAbsolute(p))).size > 1) return true;
  const normA = (listA || []).filter((p) => typeof p === "string" && p.trim()).map(normalizeLockPath);
  const normB = (listB || []).filter((p) => typeof p === "string" && p.trim()).map(normalizeLockPath);
  if (!normA.length || !normB.length) return true;
  for (const a of normA) for (const b of normB) if (pathsOverlap(a, b)) return true;
  return false;
}

/**
 * Validate and resolve an edit subagent's explicit `paths` list up front so invalid, out-of-workspace,
 * or approval-protected scopes fail immediately before spending any model turn.
 * @param {any} rawPaths @param {any} tools
 * @returns {{ok: true, normalized: string[], logical: string[], shown: string[]} | {ok: false, error: string}}
 */
function resolveSubagentScope(rawPaths, tools) {
  if (!Array.isArray(rawPaths) || !rawPaths.length) return { ok: false, error: SUBAGENT.needsPaths };
  /** @type {string[]} */
  const normalized = [];
  /** @type {string[]} */
  const logical = [];
  /** @type {string[]} */
  const shown = [];
  const seen = new Set();
  for (const entry of rawPaths) {
    const raw = typeof entry === "string" ? entry.trim() : "";
    if (!raw) return { ok: false, error: SUBAGENT.invalidScope(String(entry ?? "")) };
    let resolved;
    try { resolved = tools.resolve(raw); } catch { return { ok: false, error: SUBAGENT.invalidScope(raw) }; }
    if (!resolved?.full || resolved.builtin) return { ok: false, error: SUBAGENT.invalidScope(raw) };
    const allowedArea = !!resolved.inside || (typeof tools.inScratch === "function" && !!tools.inScratch(resolved.full));
    if (!allowedArea) return { ok: false, error: SUBAGENT.invalidScope(raw) };
    const roots = tools.roots?.() || [];
    const key = normalizeLockPath(tools.canonical?.(resolved.full) || resolved.full);
    if (roots.some((/** @type {string} */ root) => normalizeLockPath(tools.canonical?.(root) || root) === key)) {
      return { ok: false, error: SUBAGENT.invalidScope(raw) };
    }
    const approval = tools.needsApproval?.("write_file", { path: raw }, true);
    if (approval) return { ok: false, error: SUBAGENT.needsParentApproval(resolved.shown || raw, approval) };
    const entryKey = normalizeLockPath(resolved.full);
    if (seen.has(entryKey)) continue;
    seen.add(entryKey);
    logical.push(entryKey);
    normalized.push(key);
    shown.push(resolved.shown || raw);
  }
  return normalized.length ? { ok: true, normalized, logical, shown } : { ok: false, error: SUBAGENT.needsPaths };
}

/**
 * Wrap a chat-scoped `WorkspaceTools` instance with non-interactive subagent boundaries:
 * - Blocks nested `delegate` calls (maxDepth = 1).
 * - Blocks all mutations in `read` mode, and blocks `remove_item` plus writes outside `normalizedScope` in `edit` mode.
 * - Fails closed with `SUBAGENT.needsParentApproval` instead of raising unreachable background approval prompts.
 * - Serializes mutating calls against sibling runs/chats through `pathLock` and collects applied `change` records.
 * @param {any} baseTools
 * @param {{mode: "read" | "edit", assist?: boolean, normalizedScope?: string[], logicalScope?: string[], shownScope?: string[],
 *          pathLock?: {withPaths: <T>(paths: string[], fn: () => Promise<T> | T, signal?: AbortSignal) => Promise<T>},
 *          onChange?: (change: any, snapshot?: {before:string, after:string}) => Promise<void>, readOnlyNow?: () => boolean,
 *          exact?: boolean, checkAdmission?: () => boolean, eligible?: () => boolean, assignment?: any,
 *          changes?: any[], onFileChanged?: (fullPath: string, shown: string) => void}} opts
 */
function createSubagentTools(baseTools, opts) {
  const mode = opts.mode;
  const assist = !!opts.assist;
  const normalizedScope = opts.normalizedScope || [];
  const shownScope = opts.shownScope || [];
  const changes = opts.changes || [];
  const phrase = (/** @type {string} */ text) => assist ? assistText(text) : text;
  const deny = (/** @type {string} */ output, /** @type {string} */ summary) => ({ output: phrase(output), summary, failed: true });

  /** @param {string} raw */
  const checkWriteTarget = (raw) => {
    let resolved;
    try { resolved = baseTools.resolve(raw); } catch { return { ok: false, target: String(raw || ""), shown: String(raw || "") }; }
    if (!resolved?.full || resolved.builtin) return { ok: false, target: resolved?.full || "", shown: resolved?.shown || String(raw || "") };
    const real = baseTools.canonical?.(resolved.full) || resolved.full;
    const logical = opts.logicalScope || normalizedScope;
    // A rename changes the directory entry. The two names must belong to the same grant.
    const ok = normalizedScope.some((root, i) => opts.exact
      ? normalizeLockPath(real) === root && normalizeLockPath(resolved.full) === logical[i] && baseTools.singleFile(resolved.full)
      : isWithinScope(real, [root]) && isWithinScope(resolved.full, [logical[i]]));
    return { ok, target: resolved.full, shown: resolved.shown || String(raw || "") };
  };

  return {
    needsApproval: () => null,
    settleEdits: (/** @type {string} */ group) => baseTools.settleEdits ? baseTools.settleEdits(group) : [],
    commitPendingRules: (/** @type {any} */ chat, /** @type {any} */ result, /** @type {{delivered?: boolean, staleRuleKeys?: Set<string>} | undefined} */ options = undefined) => {
      baseTools.commitPendingRules?.(chat, result, options);
    },
    shown: (/** @type {string} */ full) => baseTools.shown ? baseTools.shown(full) : path.basename(full),
    async run(/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) {
      if (name === "delegate") return deny(SUBAGENT.noRecursion, "Blocked: nested subagent");
      if (mode === "read" && !READ_ONLY.has(name)) return deny(TEXTS.readOnly, `Blocked (read-only): ${name}`);
      if (name === "remove_item") return deny(SUBAGENT.noRemove, `Blocked (delete): ${args?.path || ""}`.trim());
      const stamp = baseTools.approvalStamp?.(name, args);
      const guard = () => {
        if (ctx?.signal?.aborted) return deny(TEXTS.notRunStopped, "Stopped");
        if (baseTools.location && !baseTools.location.current()) return deny(TEXTS.targetChanged, "Workspace changed");
        if (!READ_ONLY.has(name) && opts.readOnlyNow?.()) return deny(TEXTS.readOnly, "Read-only");
        if (opts.checkAdmission && !opts.checkAdmission()) return deny(TEXTS.targetChanged, "Worker scope changed");
        if (mode === "edit") {
          if (name === "edit_file" || name === "write_file") {
            const check = checkWriteTarget(args?.path);
            if (!check.ok) return deny(SUBAGENT.outsideScope(check.shown, shownScope), `Outside scope: ${check.shown}`);
          } else if (name === "move_item") {
            if (opts.exact && !baseTools.singleFile(baseTools.resolve(args?.from).full)) {
              return deny(TEXTS.targetChanged, "Only single files may be moved or copied");
            }
            const toCheck = checkWriteTarget(baseTools.moveDestination?.(args) || args?.to);
            if (!toCheck.ok) return deny(SUBAGENT.outsideScope(toCheck.shown, shownScope), `Outside scope: ${toCheck.shown}`);
            if (!args?.copy) {
              const fromCheck = checkWriteTarget(args?.from);
              if (!fromCheck.ok || baseTools.linkEntry?.(fromCheck.target)) return deny(SUBAGENT.outsideScope(fromCheck.shown, shownScope), `Outside scope: ${fromCheck.shown}`);
            }
          }
        }
        const approval = baseTools.needsApproval?.(name, args);
        if (approval) {
          const label = args?.from && args?.to ? `${args.from} → ${args.to}` : (args?.path || name);
          return deny(SUBAGENT.needsParentApproval(label, approval), `Needs approval: ${label}`);
        }
        if (stamp !== baseTools.approvalStamp?.(name, args)) return deny(TEXTS.targetChanged, "Target changed");
        return null;
      };
      const locks = typeof baseTools.lockPaths === "function" ? baseTools.lockPaths(name, args) : [];
      let recorded = false;
      const onChange = async (/** @type {any} */ change, /** @type {{before:string, after:string} | undefined} */ snapshot = undefined) => {
        recorded = true;
        opts.assignment?.committed(change);
        changes.push(change);
        await opts.onChange?.(change, snapshot);
      };
      // applyEdit made our own document dirty. At save time recheck the live
      // route and target pair without treating that edit as unsaved user input.
      const checkAdmission = () => {
        const target = checkWriteTarget(args?.path);
        return target.ok && (!opts.eligible || opts.eligible()) && (!opts.assignment || opts.assignment.valid(target.target));
      };
      const exec = async () => {
        const refusal = guard();
        if (refusal) return refusal;
        const before = opts.assignment?.track && name === "read_file" ? baseTools.workerVersion(args.path) : null;
        const result = await baseTools.run(name, args, { ...ctx, guard, onChange, checkAdmission });
        if (!recorded && opts.assignment && result?.change?.path) await onChange(result.change);
        opts.assignment?.observe(name, args, result, before);
        return result;
      };
      const res = opts.pathLock && locks.length ? await opts.pathLock.withPaths(locks, exec, ctx?.signal).catch((error) => {
        if (ctx?.signal?.aborted && error === ctx.signal.reason) return deny(TEXTS.notRunStopped, "Stopped");
        throw error;
      }) : await exec();
      if (mode === "edit" && res?.change?.path) {
        res.change.summary = res.summary || res.change.shown;
        if (!recorded) await onChange(res.change);
        try { opts.onFileChanged?.(res.change.path, res.change.shown || path.basename(res.change.path)); } catch { /* best effort */ }
      }
      return res;
    },
  };
}

/** Reserve the header and observed results before clipping the unverified prose.
 * @param {string} text @param {number} limit */
function clampReport(text, limit) {
  if (text.length <= limit) return text;
  const keep = Math.max(0, limit - 64);
  const head = Math.floor(keep * 0.75);
  return text.slice(0, head) + SUBAGENT.omitted(text.length - keep) + text.slice(text.length - (keep - head));
}

/** Summaries are tool-produced metadata, never inferred from the worker's claims.
 * @param {any[]} messages */
function observations(messages) {
  const results = messages.filter((m) => m.role === "tool").map((m) => m.meta || {});
  let failed = 0, limited = 0;
  /** @type {any[][]} */
  const priority = [[], [], []];
  for (const meta of results) {
    const o = meta.observed || {};
    const problem = meta.failed || meta.unread;
    const partial = o.partial || o.clipped || o.resultCut || o.incomplete;
    if (problem) failed++;
    if (partial) limited++;
    priority[problem ? 0 : partial ? 1 : 2].push(meta);
  }
  const rows = [];
  let chars = 0;
  for (const group of priority) for (const meta of group) {
    if (rows.length >= 24 || chars >= 4000) break;
    const row = SUBAGENT.observed(meta);
    if (chars + row.length + 1 > 4000) continue;
    chars += row.length + 1;
    rows.push(row);
  }
  return { rows, total: results.length, failed, limited };
}

/** Shared window-level concurrency queues for Assist-lane scouts and Tool-lane subagents. */
class SubagentPool {
  /** @param {{assistLimit?: number, toolLimit?: number}} [opts] */
  constructor(opts = {}) {
    this.threads = new WorkerThreads();
    this.assist = new Semaphore(opts.assistLimit ?? MAX_ASSIST_SUBAGENTS);
    this.tool = new Semaphore(opts.toolLimit ?? MAX_TOOL_SUBAGENTS);
  }
  /** @param {"assist" | "tool"} lane @param {AbortSignal} [signal] */
  acquire(lane, signal) {
    return (lane === "assist" ? this.assist : this.tool).acquire(signal);
  }
}

/**
 * Execute one isolated subagent turn and return a standard `ToolResult` plus optional rolled-up `changes`.
 * @param {{
 *   args: {role?: string, task?: string, mode?: string, paths?: string[], resume?: string},
 *   context?: import("./worker-threads.js").Context,
 *   parentChat: any,
 *   parentSignal?: AbortSignal,
 *   mayStart?: () => boolean,
 *   baseTools: any,
 *   exactScope?: {logical: string[], normalized: string[]},
 *   eligible?: (model:string, lane:"tool" | "assist") => boolean,
 *   pathLock?: any,
 *   onChange?: (change: any, snapshot?: {before:string, after:string}) => Promise<void>, readOnlyNow?: () => boolean,
 *   pool: SubagentPool,
 *   readOnly?: boolean,
 *   turnReadOnly?: boolean,
 *   assistModel?: string,
 *   toolModel?: string,
 *   newChat: () => any,
 *   createEngine: (opts: {childChat: any, lane: "assist" | "tool", mode: "read" | "edit", shownScope: string[], subTools: any, maxRounds: number, onEvent: (ev: any) => void, checkAdmission: () => boolean}) => any,
 *   onRegister?: (entry: {id: string, chat: any, engine: any, counted: boolean}) => () => void,
 *   onProgress?: (info: {role: string, mode: "read" | "edit", lane: "assist" | "tool", steps: number, detail: string, since: number}) => void,
 *   onFileChanged?: (fullPath: string, shown: string) => void,
 *   maxReadSteps?: number,
 *   maxEditSteps?: number,
 *   timeoutMs?: number,
 * }} opts
 */
async function runSubagent(opts) {
  const role = String(opts.args?.role || "").replace(/\s+/g, " ").trim().slice(0, 60) || "Subagent";
  const task = String(opts.args?.task || "").trim();
  if (!task) return { output: TEXTS.missing("delegate", ["task"], []), summary: "Missing subagent task", failed: true };
  const rawMode = delegateMode(opts.args);
  if (rawMode !== "read" && rawMode !== "edit") {
    return { output: SUBAGENT.badMode, summary: `delegate ${role} failed`, failed: true };
  }
  /** @type {"read" | "edit"} */
  const mode = rawMode;
  if (mode === "edit") {
    if (opts.readOnly) return { output: TEXTS.readOnly, summary: `Not run (read-only mode): ${role}`, failed: true };
    if (opts.turnReadOnly) return { output: TEXTS.readOnlyTurn, summary: `Not run (plan/review): ${role}`, failed: true };
  }
  const preferAssist = mode === "read" && !!opts.assistModel;
  /** @type {"assist" | "tool"} */
  const lane = preferAssist ? "assist" : "tool";
  const model = lane === "assist" ? String(opts.assistModel || "") : String(opts.toolModel || "");
  if (!model) {
    return { output: SUBAGENT.unavailable, summary: `Subagent ${role} failed`, failed: true };
  }

  /** @type {string[]} */
  let normalizedScope = [];
  /** @type {string[]} */
  let logicalScope = [];
  /** @type {string[]} */
  let shownScope = [];
  if (mode === "edit") {
    const scope = resolveSubagentScope(opts.args?.paths, opts.baseTools);
    if (!scope.ok) return { output: scope.error, summary: `Subagent ${role}: invalid scope`, failed: true };
    normalizedScope = opts.exactScope?.normalized || scope.normalized;
    logicalScope = opts.exactScope?.logical || scope.logical;
    shownScope = scope.shown;
  }

  const changed = { output: TEXTS.targetChanged, summary: "Worker scope changed", failed: true };
  const eligible = () => {
    if (opts.baseTools.location && !opts.baseTools.location.current()) return false;
    if (opts.eligible && !opts.eligible(model, lane)) return false;
    return mode === "read" || !opts.readOnlyNow?.();
  };
  /** @type {ReturnType<WorkerThreads["start"]>} */
  let assignment = null;
  const checkAdmission = () => {
    if (!eligible() || (assignment && !assignment.valid())) return false;
    if (mode === "read") return true;
    const now = resolveSubagentScope(opts.args.paths, opts.baseTools);
    return now.ok && now.logical.length === logicalScope.length && now.logical.every((p, i) =>
      p === logicalScope[i] && now.normalized[i] === normalizedScope[i] && (!opts.exactScope || opts.baseTools.singleFile?.(p)));
  };
  if (!checkAdmission()) return changed;
  const since = Date.now();
  let steps = 0;
  const reportProgress = (/** @type {string} */ detail) => {
    try { opts.onProgress?.({ role, mode, lane, steps, detail, since }); } catch { /* ignore UI tick failures */ }
  };
  reportProgress("waiting for slot…");

  const timeoutMs = opts.timeoutMs ?? SUBAGENT_TIMEOUT_MS;
  const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  // Keep the queue inside the same deadline. A slot with too little time left
  // for a useful round goes directly to the next waiter, without a paid call.
  const tooLate = () => timeoutMs > 0 && (deadline?.aborted || Date.now() - since >= timeoutMs - Math.min(60_000, timeoutMs / 2));
  const cancelled = () => !opts.parentSignal?.aborted && tooLate()
    ? { output: SUBAGENT.timeout(Math.round(timeoutMs / 1000)), summary: "Subagent " + role + " · queue timed out", failed: true, workerTokens: 0 }
    : { output: SUBAGENT.stopped, summary: "Subagent " + role + " · stopped", failed: true, workerTokens: 0 };
  const signal = deadline && opts.parentSignal ? AbortSignal.any([deadline, opts.parentSignal]) : deadline || opts.parentSignal;
  let release;
  try {
    release = await opts.pool.acquire(lane, signal);
  } catch {
    return cancelled();
  }

  // Setup may throw too (including registration). Always return the slot.
  try {
    if (signal?.aborted || tooLate()) return cancelled();
    // A message can arrive while this job is still waiting for a slot.
    // Already running workers still finish and keep their change records.
    if (opts.mayStart && !opts.mayStart()) {
      return { output: SUBAGENT.queued, summary: "Subagent " + role + " · skipped after new message", failed: true, workerTokens: 0 };
    }
    if (!checkAdmission()) return changed;
    /** @type {any[]} */
    const changes = [];
    let hitLimit = 0;
    let failureText = "";
    const maxRounds = mode === "edit" ? (opts.maxEditSteps ?? MAX_EDIT_STEPS) : (opts.maxReadSteps ?? MAX_READ_STEPS);
    const resume = Object.hasOwn(opts.args, "resume");
    if (lane === "tool" && opts.context && !opts.exactScope && (!resume || opts.args.resume)) {
      const scope = mode === "edit" ? { normalized: normalizedScope, logical: logicalScope, shown: shownScope } : null;
      assignment = opts.pool.threads.start(opts.context, opts.args.resume, scope);
    }
    if (resume && !assignment?.chat) return { output: SUBAGENT.expired, summary: "Worker no longer available", failed: true };
    const childChat = assignment?.chat || opts.newChat();
    if (!resume) childChat.id = "sub_" + crypto.randomBytes(6).toString("hex");
    // Only this assignment's requests and changes count towards the new turn.
    if (resume) childChat.usage = { tokens: 0 };
    if (assignment) {
      // Repeating one worker inside a parent task shares a prompt guard.
      // A new user task gets a fresh allowance. Neither is a billing counter.
      // Locate the receipt in this task rather than storing a message index.
      // An earlier Delete can shift both the task and its receipt on disk.
      const boundary = opts.parentChat.messages.findLast((/** @type {any} */ m) =>
        (m.role === "user" && !m.meta?.resume) || (m.role === "tool" && m.meta?.worker === assignment?.id));
      if (boundary?.role !== "tool" || !childChat.workerBudget) childChat.workerBudget = { used: 0 };
    }
    const start = childChat.messages.length;
    childChat.backupChatId = opts.parentChat?.id || childChat.id;
    childChat.model = model;
    childChat.titleSource = "user";
    childChat.title = `Subagent: ${role}`;
    const location = opts.baseTools.location || opts.parentChat;
    if (location?.folder) childChat.folder = location.folder;
    if (location?.project) childChat.project = location.project;
    if (location?.home) childChat.home = location.home;
    if (lane === "tool") {
      if (opts.parentChat?.effort) childChat.effort = opts.parentChat.effort;
      else delete childChat.effort;
    }

    const subTools = createSubagentTools(opts.baseTools, {
      mode,
      exact: !!opts.exactScope, checkAdmission, eligible, assignment,
      assist: lane === "assist",
      normalizedScope,
      logicalScope,
      shownScope,
      pathLock: opts.pathLock,
      onChange: opts.onChange, readOnlyNow: opts.readOnlyNow,
      changes,
      onFileChanged: opts.onFileChanged,
    });

    /** @type {any} */
    let childEngine = null;
    const seenCalls = new Set();
    const onEvent = (/** @type {any} */ ev) => {
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "thinking") reportProgress("thinking…");
      else if (ev.type === "running") {
        if (!ev.id || !seenCalls.has(ev.id)) {
          if (ev.id) seenCalls.add(ev.id);
          steps++;
        }
        const label = String(ev.label || "").trim();
        reportProgress(label || `step ${steps}`);
      } else if (ev.type === "retrying") {
        const secs = Number(ev.waitMs) >= 1000 ? ` (${Math.ceil(Number(ev.waitMs) / 1000)}s)` : "";
        reportProgress(ev.why === "rate-limit" ? `rate limit${secs}…` : `retrying${secs}…`);
      } else if (ev.type === "reply" && ev.finish === "content_filter") {
        failureText = SUBAGENT.filtered;
      } else if (ev.type === "done" && ev.limit && ev.refusedBatch) {
        hitLimit = Number(ev.limit) || maxRounds;
      } else if (ev.type === "error" && ev.message) {
        failureText = String(ev.message);
      }
    };

    // The system prefix names the original ceiling. The new grant is in
    // the follow-up and enforced by subTools and checkAdmission on this run.
    childEngine = opts.createEngine({ childChat, lane, mode, shownScope: assignment?.scope?.shown || shownScope,
      subTools, maxRounds, onEvent, checkAdmission });
    const unregister = opts.onRegister?.({ id: childChat.id, chat: childChat, engine: childEngine, counted: lane === "tool" }) || (() => {});

    const stopChild = () => { try { childEngine?.stop?.(); } catch { /* ignore */ } };
    signal?.addEventListener("abort", stopChild, { once: true });
    try {
      if (signal?.aborted || tooLate()) return cancelled();
      if (!checkAdmission()) return changed;
      reportProgress(resume ? "resuming…" : "starting…");
      const prompt = lane === "assist" ? SUBAGENT.readAssist(role, task) : resume ? SUBAGENT.follow(task, shownScope) : task;
      await childEngine.ask(childChat, prompt);
    } catch (error) {
      if (!failureText) failureText = error instanceof Error ? error.message : String(error);
    } finally {
      signal?.removeEventListener("abort", stopChild);
      try { unregister(); } catch { /* UI cleanup cannot discard recorded changes */ }
      if (assignment) childChat.workerBudget.used += Number(childEngine.workerPromptTokens) || 0;
      // Roll total session token spend onto the parent without altering its context-window gauge or last-turn prompt cache %.
      if (opts.parentChat?.usage && childChat.usage) {
        const paid = Number(childChat.usage.tokens) || 0;
        // This is a breakdown of this run's charges, never another debit.
        // A reported cache hit does not imply any particular discount.
        const u = opts.parentChat.usage;
        if (lane === "tool" && childChat.usage.requests > 0) {
          u.workerRuns = (Number(u.workerRuns) || 0) + 1;
          if (resume) u.workerResumes = (Number(u.workerResumes) || 0) + 1;
          u.workerRequests = (Number(u.workerRequests) || 0) + childChat.usage.requests;
          u.workerPrompt = (Number(u.workerPrompt) || 0) + (Number(childChat.usage.prompt) || 0);
          u.workerCached = (Number(u.workerCached) || 0) + (Number(childChat.usage.cached) || 0);
        }
        opts.parentChat.usage.subagentTokens = (Number(opts.parentChat.usage.subagentTokens) || 0) + paid;
        opts.parentChat.usage.tokens = (Number(opts.parentChat.usage.tokens) || 0) + paid;
        opts.parentChat.usage.assistTokens = (Number(opts.parentChat.usage.assistTokens) || 0) + (Number(childChat.usage.assistTokens) || 0);
      }
    }

    const timedOut = !!deadline?.aborted;
    const uniqueFiles = [...new Set(changes.map((c) => c.shown || path.basename(c.path)))];
    const fileList = uniqueFiles.length <= 6
      ? uniqueFiles.join(", ")
      : `${uniqueFiles.slice(0, 6).join(", ")} (+${uniqueFiles.length - 6} more)`;
    const laneTag = mode === "read" ? (lane === "assist" ? "read · assist" : "read · tool") : "edit";
    const last = childChat.messages.length > start ? childChat.messages.at(-1) : null;
    const final = last?.role === "assistant" && !last.tool_calls?.length && !last.meta?.incomplete;
    const answer = final && !failureText ? String(last.content || "").trim() : "";
    const evidence = observations(childChat.messages.slice(start));
    const reason = opts.parentSignal?.aborted ? SUBAGENT.stopped
      : timedOut ? SUBAGENT.timeout(Math.round(timeoutMs / 1000))
      : hitLimit ? SUBAGENT.cappedNote(hitLimit)
      : failureText ? failureText.slice(0, 600)
      : last?.meta?.incomplete ? SUBAGENT.cutShort
      : !answer ? SUBAGENT.emptyReply
      : evidence.failed ? SUBAGENT.toolFailure : "";
    const worker = !reason && !signal?.aborted && checkAdmission() ? assignment?.finish(childChat, role, task) : "";
    const header = SUBAGENT.report({ role, lane: laneTag, calls: steps, reason, worker, ...evidence,
      changed: fileList.length > 480 ? fileList.slice(0, 479) + "…" : fileList });
    const body = answer || (mode === "edit" && !changes.length ? SUBAGENT.noChanges : SUBAGENT.emptyReply);
    const truncated = body.length > MAX_REPORT_CHARS - header.length;
    const outcome = opts.parentSignal?.aborted ? "stopped" : timedOut ? "timed out" : hitLimit ? "round limit"
      : reason === SUBAGENT.promptBudget ? "prompt budget" : last?.meta?.finish === "length" ? "output limit" : reason ? "incomplete" : "";
    const changeTag = mode === "edit" ? " · " + uniqueFiles.length + (uniqueFiles.length === 1 ? " file changed" : " files changed") : "";
    return {
      output: header + clampReport(body, MAX_REPORT_CHARS - header.length),
      ...(worker ? { worker } : {}),
      summary: (resume ? "Resumed: " : "Subagent: ") + role + " · " + laneTag + " · " + model + " · " + steps + (steps === 1 ? " call" : " calls")
        + changeTag + (outcome ? " · " + outcome : "") + (evidence.limited ? " · partial results" : "")
        + (truncated ? " · report shortened" : ""),
      failed: !!reason,
      partial: !!(evidence.limited || truncated),
      workerTokens: Number(childChat.usage?.tokens) || 0,
      ...(changes.length ? { changes } : {}),
    };
  } finally {
    release();
  }
}

module.exports = {
  automaticWorkers,
  delegateMode,
  Semaphore,
  SubagentPool,
  isWithinScope,
  scopesOverlap,
  resolveSubagentScope,
  createSubagentTools,
  runSubagent,
  MAX_READ_STEPS,
  MAX_EDIT_STEPS,
  MAX_REPORT_CHARS,
  WORKER_PROMPT_BUDGET,
  MAX_ASSIST_SUBAGENTS,
  MAX_TOOL_SUBAGENTS,
  SUBAGENT_TIMEOUT_MS,
};
