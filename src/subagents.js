// @ts-check
"use strict";
/**
 * Isolated subagent runner (Phase A read-only Assist-first scouts + Phase B scoped Tool-lane edit workers).
 * Pure Node (no `vscode` import) so concurrency queuing, path-scope enforcement, approval suppression,
 * depth=1 recursion blocking, usage accumulation and Undo-change collection are unit-tested directly under Node.
 */

const crypto = require("node:crypto");
const path = require("node:path");
const { READ_ONLY, SUBAGENT, TEXTS, assistText } = require("./prompt.js");
const { normalizeLockPath, pathsOverlap } = require("./runs.js");

/** One classification for scheduling, authorization and execution. @param {any} args */
function delegateMode(args) {
  return args?.mode === undefined || args.mode === "" ? "read" : String(args.mode).trim().toLowerCase();
}

const MAX_READ_STEPS = 12;
const MAX_EDIT_STEPS = 18;
const MAX_REPORT_CHARS = 14_000;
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
    this.active++;
    return this._releaser();
  }

  _releaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this._waiters.shift();
      if (next) next.grant();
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
 * @returns {{ok: true, normalized: string[], shown: string[]} | {ok: false, error: string}}
 */
function resolveSubagentScope(rawPaths, tools) {
  if (!Array.isArray(rawPaths) || !rawPaths.length) return { ok: false, error: SUBAGENT.needsPaths };
  /** @type {string[]} */
  const normalized = [];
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
    if (roots.some((/** @type {string} */ root) => normalizeLockPath(root) === normalizeLockPath(resolved.full))) {
      return { ok: false, error: SUBAGENT.invalidScope(raw) };
    }
    const approval = tools.needsApproval?.("write_file", { path: raw }, true);
    if (approval) return { ok: false, error: SUBAGENT.needsParentApproval(resolved.shown || raw, approval) };
    const key = normalizeLockPath(tools.canonical?.(resolved.full) || resolved.full);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
    shown.push(resolved.shown || raw);
  }
  return normalized.length ? { ok: true, normalized, shown } : { ok: false, error: SUBAGENT.needsPaths };
}

/**
 * Wrap a chat-scoped `WorkspaceTools` instance with non-interactive subagent boundaries:
 * - Blocks nested `delegate` calls (maxDepth = 1).
 * - Blocks all mutations in `read` mode, and blocks `remove_item` plus writes outside `normalizedScope` in `edit` mode.
 * - Fails closed with `SUBAGENT.needsParentApproval` instead of raising unreachable background approval prompts.
 * - Serializes mutating calls against sibling runs/chats through `pathLock` and collects applied `change` records.
 * @param {any} baseTools
 * @param {{mode: "read" | "edit", assist?: boolean, normalizedScope?: string[], shownScope?: string[],
 *          pathLock?: {withPaths: <T>(paths: string[], fn: () => Promise<T> | T) => Promise<T>},
 *          onChange?: (change: any) => Promise<void>, readOnlyNow?: () => boolean,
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
    return { ok: isWithinScope(baseTools.canonical?.(resolved.full) || resolved.full, normalizedScope), target: resolved.full, shown: resolved.shown || String(raw || "") };
  };

  return {
    needsApproval: () => null,
    settleEdits: (/** @type {string} */ group) => baseTools.settleEdits ? baseTools.settleEdits(group) : [],
    shown: (/** @type {string} */ full) => baseTools.shown ? baseTools.shown(full) : path.basename(full),
    async run(/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) {
      if (name === "delegate") return deny(SUBAGENT.noRecursion, "Blocked: nested subagent");
      if (mode === "read" && !READ_ONLY.has(name)) return deny(TEXTS.readOnly, `Blocked (read-only): ${name}`);
      if (name === "remove_item") return deny(SUBAGENT.noRemove, `Blocked (delete): ${args?.path || ""}`.trim());
      const stamp = baseTools.approvalStamp?.(name, args);
      const guard = () => {
        if (ctx?.signal?.aborted) return deny(TEXTS.notRunStopped, "Stopped");
        if (!READ_ONLY.has(name) && opts.readOnlyNow?.()) return deny(TEXTS.readOnly, "Read-only");
        if (mode === "edit") {
          if (name === "edit_file" || name === "write_file") {
            const check = checkWriteTarget(args?.path);
            if (!check.ok) return deny(SUBAGENT.outsideScope(check.shown, shownScope), `Outside scope: ${check.shown}`);
          } else if (name === "move_item") {
            const toCheck = checkWriteTarget(args?.to);
            if (!toCheck.ok) return deny(SUBAGENT.outsideScope(toCheck.shown, shownScope), `Outside scope: ${toCheck.shown}`);
            if (!args?.copy) {
              const fromCheck = checkWriteTarget(args?.from);
              if (!fromCheck.ok) return deny(SUBAGENT.outsideScope(fromCheck.shown, shownScope), `Outside scope: ${fromCheck.shown}`);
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
      const onChange = async (/** @type {any} */ change) => {
        recorded = true;
        changes.push(change);
        await opts.onChange?.(change);
      };
      const exec = () => guard() || baseTools.run(name, args, { ...ctx, guard, onChange });
      const res = opts.pathLock && locks.length ? await opts.pathLock.withPaths(locks, exec) : await exec();
      if (mode === "edit" && res?.change?.path) {
        res.change.summary = res.summary || res.change.shown;
        if (!recorded) await onChange(res.change);
        try { opts.onFileChanged?.(res.change.path, res.change.shown || path.basename(res.change.path)); } catch { /* best effort */ }
      }
      return res;
    },
  };
}

/** Trim the subagent's final report so one verbose worker cannot flood the parent's cached transcript. @param {string} text */
function clampReport(text) {
  const s = String(text || "").trim();
  if (s.length <= MAX_REPORT_CHARS) return s;
  const keepHead = Math.floor(MAX_REPORT_CHARS * 0.75);
  const keepTail = MAX_REPORT_CHARS - keepHead;
  return `${s.slice(0, keepHead).trimEnd()}\n\n…(${(s.length - MAX_REPORT_CHARS).toLocaleString("en-US")} characters omitted)…\n\n${s.slice(-keepTail).trimStart()}`;
}

/** Pull the last non-empty assistant prose answer from a finished subagent transcript. @param {any[]} messages */
function extractFinalText(messages) {
  for (let i = (messages?.length || 0) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "assistant" && typeof m.content === "string" && m.content.trim()) {
      return m.content.trim();
    }
  }
  return "";
}

/** Compact step trail appended only when a subagent stops short without producing a final written summary. @param {string[]} trail */
function formatTrail(trail) {
  if (!trail.length) return "";
  const shown = trail.slice(-16);
  const more = trail.length - shown.length;
  return "\n\nSteps completed:\n" + (more > 0 ? `- …(${more} earlier step${more === 1 ? "" : "s"})\n` : "")
    + shown.map((line) => `- ${line}`).join("\n");
}

/** Shared window-level concurrency queues for Assist-lane scouts and Tool-lane subagents. */
class SubagentPool {
  /** @param {{assistLimit?: number, toolLimit?: number}} [opts] */
  constructor(opts = {}) {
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
 *   args: {role?: string, task?: string, mode?: string, paths?: string[]},
 *   parentChat: any,
 *   parentSignal?: AbortSignal,
 *   baseTools: any,
 *   pathLock?: any,
 *   onChange?: (change: any) => Promise<void>, readOnlyNow?: () => boolean,
 *   pool: SubagentPool,
 *   readOnly?: boolean,
 *   turnReadOnly?: boolean,
 *   assistModel?: string,
 *   toolModel?: string,
 *   newChat: () => any,
 *   createEngine: (opts: {childChat: any, lane: "assist" | "tool", mode: "read" | "edit", shownScope: string[], subTools: any, maxRounds: number, onEvent: (ev: any) => void}) => any,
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
  let shownScope = [];
  if (mode === "edit") {
    const scope = resolveSubagentScope(opts.args?.paths, opts.baseTools);
    if (!scope.ok) return { output: scope.error, summary: `Subagent ${role}: invalid scope`, failed: true };
    normalizedScope = scope.normalized;
    shownScope = scope.shown;
  }

  const since = Date.now();
  let steps = 0;
  const reportProgress = (/** @type {string} */ detail) => {
    try { opts.onProgress?.({ role, mode, lane, steps, detail, since }); } catch { /* ignore UI tick failures */ }
  };
  reportProgress("waiting for slot…");

  let release;
  try {
    release = await opts.pool.acquire(lane, opts.parentSignal);
  } catch {
    return { output: SUBAGENT.stopped, summary: `Subagent ${role} · stopped`, failed: true };
  }

  /** @type {any[]} */
  const changes = [];
  /** @type {string[]} */
  const trail = [];
  let hitLimit = 0;
  let failureText = "";
  let timedOut = false;
  const maxRounds = mode === "edit" ? (opts.maxEditSteps ?? MAX_EDIT_STEPS) : (opts.maxReadSteps ?? MAX_READ_STEPS);
  const timeoutMs = opts.timeoutMs ?? SUBAGENT_TIMEOUT_MS;

  const childChat = opts.newChat();
  childChat.id = "sub_" + crypto.randomBytes(6).toString("hex");
  childChat.backupChatId = opts.parentChat?.id || childChat.id;
  childChat.model = model;
  childChat.title = `Subagent: ${role}`;
  if (opts.parentChat?.folder) childChat.folder = opts.parentChat.folder;
  if (opts.parentChat?.project) childChat.project = opts.parentChat.project;
  if (opts.parentChat?.home) childChat.home = opts.parentChat.home;
  if (lane === "tool" && opts.parentChat?.effort) childChat.effort = opts.parentChat.effort;

  const subTools = createSubagentTools(opts.baseTools, {
    mode,
    assist: lane === "assist",
    normalizedScope,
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
        const label = String(ev.label || "").trim();
        if (label) trail.push(label);
      }
      const label = String(ev.label || "").trim();
      reportProgress(label || `step ${steps}`);
    } else if (ev.type === "retrying") {
      const secs = Number(ev.waitMs) >= 1000 ? ` (${Math.ceil(Number(ev.waitMs) / 1000)}s)` : "";
      reportProgress(ev.why === "rate-limit" ? `rate limit${secs}…` : `retrying${secs}…`);
    } else if (ev.type === "done" && ev.limit) {
      hitLimit = Number(ev.limit) || maxRounds;
    } else if (ev.type === "error" && ev.message) {
      failureText = String(ev.message);
    }
  };

  childEngine = opts.createEngine({ childChat, lane, mode, shownScope, subTools, maxRounds, onEvent });
  const unregister = opts.onRegister?.({ id: childChat.id, chat: childChat, engine: childEngine, counted: lane === "tool" }) || (() => {});

  const stopChild = () => { try { childEngine?.stop?.(); } catch { /* ignore */ } };
  const onParentAbort = () => stopChild();
  opts.parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; stopChild(); }, timeoutMs) : null;
  timer?.unref?.();

  try {
    if (opts.parentSignal?.aborted) {
      return { output: SUBAGENT.stopped, summary: `Subagent ${role} · stopped`, failed: true };
    }
    reportProgress("starting…");
    const prompt = lane === "assist" ? SUBAGENT.readAssist(role, task) : task;
    await childEngine.ask(childChat, prompt);
  } catch (error) {
    if (!failureText && error instanceof Error && error.name !== "Cancelled") failureText = error.message;
  } finally {
    if (timer) clearTimeout(timer);
    opts.parentSignal?.removeEventListener("abort", onParentAbort);
    unregister();
    release();
    // Roll total session token spend onto the parent without altering its context-window gauge or last-turn prompt cache %.
    if (opts.parentChat?.usage && childChat.usage) {
      opts.parentChat.usage.tokens = (Number(opts.parentChat.usage.tokens) || 0) + (Number(childChat.usage.tokens) || 0);
      opts.parentChat.usage.assistTokens = (Number(opts.parentChat.usage.assistTokens) || 0) + (Number(childChat.usage.assistTokens) || 0);
    }
  }

  const uniqueFiles = [...new Set(changes.map((c) => c.shown || path.basename(c.path)))];
  const fileList = uniqueFiles.length <= 6
    ? uniqueFiles.join(", ")
    : `${uniqueFiles.slice(0, 6).join(", ")} (+${uniqueFiles.length - 6} more)`;
  const laneTag = mode === "read" ? (lane === "assist" ? "read · assist" : "read · tool") : "edit";
  const stepWord = `${steps} step${steps === 1 ? "" : "s"}`;
  const changeTag = mode === "edit" ? (changes.length ? ` · ${uniqueFiles.length} file${uniqueFiles.length === 1 ? "" : "s"} changed` : " · no changes") : "";
  const header = `[Subagent: ${role} · ${laneTag} · ${stepWord}${mode === "edit" && uniqueFiles.length ? ` · changed: ${fileList}` : ""}]`;

  const aborted = !!opts.parentSignal?.aborted;
  const answer = clampReport(extractFinalText(childChat.messages));
  /** @type {string[]} */
  const bodyParts = [];
  if (aborted) bodyParts.push(SUBAGENT.stopped);
  else if (timedOut) bodyParts.push(SUBAGENT.timeout(Math.round(timeoutMs / 1000)));
  else if (hitLimit) bodyParts.push(SUBAGENT.cappedNote(hitLimit));
  else if (failureText && !answer) bodyParts.push(`Error: ${failureText}`);

  if (answer) bodyParts.push(answer);
  else {
    bodyParts.push(mode === "edit" && !changes.length ? SUBAGENT.noChanges : SUBAGENT.emptyReply);
    const trailText = formatTrail(trail);
    if (trailText) bodyParts.push(trailText.trim());
  }

  const failed = aborted || (timedOut && !answer && !changes.length) || (!!failureText && !answer);
  const summary = `Subagent: ${role} · ${laneTag} · ${stepWord}${changeTag}${aborted ? " · stopped" : timedOut ? " · timed out" : ""}`;
  return {
    output: `${header}\n\n${bodyParts.join("\n\n")}`,
    summary,
    failed,
    ...(changes.length ? { changes } : {}),
  };
}

module.exports = {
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
  MAX_ASSIST_SUBAGENTS,
  MAX_TOOL_SUBAGENTS,
  SUBAGENT_TIMEOUT_MS,
};
