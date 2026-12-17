// @ts-check
"use strict";

const { COORDINATION: text } = require("./prompt.js");
const { normalizeLockPath, pathsOverlap } = require("./runs.js");
const { MAX_REPORT_CHARS } = require("./subagents.js");

// Extra space reserved BEFORE any worker starts, including when the token ratio is high.
const REPORT_CHARS = 9000;
const MAX_PAIR = 500000;
const MAX_RETAINED = 1000000;
const tooLarge = "The request and shared context exceed 6,000 encoded characters. Shorten the selection or remove attachments, or send directly without /coordinate.";

/** Leave room for the contract and assignments before making even a parent request.
 * @param {string} task @param {string} context */
function fits(task, context) {
  return JSON.stringify({ request: task, context }).length <= 6000;
}

/**
 * One explicit turn. Only the live Engine holds the grant, never a chat, fork or Resume.
 * @typedef {{task: string, context: string, model: string, review: boolean}} Grant
 * @typedef {{logical: string[], normalized: string[]}} Scope
 */

/** @param {Grant} grant @param {string} contract @param {any[]} parsed @param {number} room
 * @param {(paths: string[]) => Scope | null} resolve */
function prepare(grant, contract, parsed, room, resolve) {
  // Require an explicit agreement and a check, without pretending to grade either.
  if (parsed.length < 2 || parsed.length > 3 || !grant.task.trim() || !fits(grant.task, grant.context) || contract.length > 10000
    || parsed.length * MAX_REPORT_CHARS + REPORT_CHARS > room) return null;
  const body = contract.split(/\bcontract[ \t]*:(?:\*\*)?/i, 2)[1];
  if (!body) return null;
  // A labelled check takes precedence. Without one, an inline "must"
  // clause can state the testable requirement without shortening its subject.
  const [agreement, check] = body.split(/(?:\*\*)?\bchecks?[ \t]*:(?:\*\*)?/i, 2);
  const requirement = check ?? /\bmust[ \t]+(.+)/i.exec(agreement)?.[1];
  if (agreement.trim().length < 10 || !requirement || requirement.trim().length < 5) return null;
  const assignments = [];
  /** @type {Scope[]} */
  const scopes = [];
  /** @type {{logical: string, real: string}[]} */
  const all = [];
  for (const { args, problem, ignored } of parsed) {
    const { role, task, paths, mode } = args;
    if (problem || ignored?.length || Object.hasOwn(args, "resume") || mode !== "edit" || !role?.trim() || !task?.trim()
      || !Array.isArray(paths) || !paths.length || paths.length > 12
      || paths.some((/** @type {any} */ p) => typeof p !== "string" || !p.trim() || /[\\/]$/.test(p)
        || JSON.stringify(p).length > 200)) return null;
    let scope;
    try { scope = resolve(paths); } catch { return null; }
    if (!scope || scope.logical.length !== paths.length || scope.normalized.length !== paths.length) return null;
    for (let i = 0; i < paths.length; i++) {
      const logical = scope.logical[i], real = scope.normalized[i];
      if (all.some((other) => pathsOverlap(other.logical, logical) || pathsOverlap(other.real, real))) return null;
      all.push({ logical, real });
    }
    scopes.push(scope);
    assignments.push({ number: scopes.length, role, task, paths });
  }
  if (all.length < 4 || all.length > 12) return null;
  const plan = JSON.stringify({ request: grant.task, context: grant.context, contract, assignments });
  if (plan.length > 10000) return null;
  return new Group(plan, assignments, scopes, grant);
}

/** A short changed span from the saved text, including line numbers even in a large file.
 * @param {string} before @param {string} after */
function excerpt(before, after) {
  const a = before.split(/\r\n?|\n/), b = after.split(/\r\n?|\n/);
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  start = Math.max(0, start - 2);
  end = Math.max(0, end - 2);
  const old = a.slice(start, a.length - end).join("\n");
  const saved = b.slice(start, b.length - end).join("\n");
  return { startLine: start + 1, before: old.slice(0, old.length > 700 ? 350 : 700),
    after: saved.slice(0, saved.length > 1500 ? 750 : 1500),
    ...(old.length > 700 ? { beforeTail: old.slice(-350), beforeEndLine: a.length - end } : {}),
    ...(saved.length > 1500 ? { afterTail: saved.slice(-750), afterEndLine: b.length - end } : {}),
    clipped: old.length > 700 || saved.length > 1500 };
}

class Group {
  /** @param {string} plan @param {{paths:string[], role:string}[]} assignments @param {Scope[]} scopes @param {Grant} grant */
  constructor(plan, assignments, scopes, grant) {
    this.plan = plan;
    this.assignments = assignments;
    this.scopes = scopes;
    this.grant = grant;
    /** Transient only. Never put file contents on a persisted change or read a backup from history. */
    this.samples = new Map();
    this.retained = 0;
  }

  /** @param {((paths:string[]) => Scope | null) | undefined} resolve */
  current(resolve) {
    if (!resolve) return false;
    return this.assignments.every(({ paths }, i) => {
      const now = resolve(paths);
      return now && now.logical.length === paths.length && this.scopes[i].logical.every((p, j) =>
        now.logical[j] === p && now.normalized[j] === this.scopes[i].normalized[j]);
    });
  }

  /** @param {string} key */
  forget(key) {
    const previous = this.samples.get(key);
    if (previous) this.retained -= previous.before.length + previous.after.length;
    this.samples.delete(key);
    return previous;
  }

  /** @param {any} change @param {{before:string, after:string}} [snapshot] */
  record(change, snapshot) {
    if (!this.grant.review || !change.path) return;
    const key = normalizeLockPath(change.path);
    if (change.moved && change.from) this.forget(normalizeLockPath(change.from));
    const previous = this.forget(key);
    if (!snapshot || change.moved || change.copied || (change.uncertain && !change.after) || !change.targets?.[0]
      || !this.scopes.some(s => s.normalized[s.logical.indexOf(key)] === normalizeLockPath(change.targets[0]))) return;
    // Collapse only a continuous chain of observed saves. Keep a bounded pair
    // in memory per target, never intermediate file bodies on the Undo record.
    const continuous = previous && previous.after === snapshot.before;
    const before = continuous ? previous.before : snapshot.before;
    const size = before.length + snapshot.after.length;
    if (size > MAX_PAIR || this.retained + size > MAX_RETAINED) return;
    this.retained += size;
    this.samples.set(key, { before, after: snapshot.after, change,
      count: continuous ? previous.count + 1 : 1, uncertain: !!(change.uncertain || previous?.uncertain) });
  }

  /** Match recorded changes to original grants. Moves, retargeting, extra descendants and
   * missing samples are evidence gaps. Prose and tool arguments cannot supply a sample.
   * @param {any[]} messages */
  evidence(messages) {
    let incomplete = false;
    /** @type {any[]} */
    const samples = [];
    const workers = messages.map(({ meta }, index) => {
      const scope = this.scopes[index];
      const paths = this.assignments[index].paths;
      const latest = new Map();
      const changes = meta.changes || [];
      let unavailable = 0, clipped = 0, uncertain = 0;
      for (const change of changes) {
        if (change.moved && change.from) latest.delete(scope.logical.indexOf(normalizeLockPath(change.from)));
        const i = change.path ? scope.logical.indexOf(normalizeLockPath(change.path)) : -1;
        if (i < 0 || change.moved || change.copied || (change.uncertain && !change.after) || !change.targets?.[0]
          || scope.normalized[i] !== normalizeLockPath(change.targets[0])) {
          latest.delete(i);
          unavailable++;
          continue;
        }
        latest.set(i, { change, count: (latest.get(i)?.count || 0) + 1 });
        if (change.uncertain) uncertain++;
      }
      for (const [i, { change, count }] of latest) {
        if (!this.grant.review) continue;
        const pair = this.samples.get(scope.logical[i]);
        if (!pair || pair.change !== change) { unavailable++; continue; }
        if (pair.count !== count) unavailable++;
        const sample = excerpt(pair.before, pair.after);
        if (sample.clipped) clipped++;
        samples.push({ path: paths[i], ...sample, ...(pair.uncertain ? { uncertain: true } : {}) });
      }
      const missing = paths.filter((_, i) => !latest.has(i));
      if (meta.failed || meta.partial || missing.length || unavailable || clipped || uncertain) incomplete = true;
      return { assignment: index + 1, role: this.assignments[index].role, failed: !!meta.failed, partial: !!meta.partial,
        recorded: changes.length, missing, unavailable, clipped, uncertain };
    });
    const summary = text.evidence(workers, incomplete);
    return { summary, samples, incomplete };
  }
}

/**
 * Only a fresh system and two sources of evidence: the original plan and commit observations.
 * One gateway invocation on the parent slot. No tool loop, session, history, repair or fallback.
 * @param {Group} group @param {ReturnType<Group["evidence"]>} evidence
 * @param {AbortSignal} signal @param {() => Promise<string>} system
 * @param {(request:any) => Promise<any>} send
 */
async function review(group, evidence, signal, system, send) {
  if (!group.grant.review) return { status: "plan only", body: text.skipped };
  const blocked = { status: "review incomplete", body: text.blocked };
  const stopped = { status: "review incomplete (stopped)", body: text.stopped };
  if (signal.aborted) return stopped;
  if (!evidence.samples.length) return blocked;
  try {
    const messages = [
      { role: "system", content: (await system()) + "\n\n" + text.reviewer },
      { role: "user", content: [group.plan, evidence.summary, JSON.stringify(evidence.samples)].join("\n\n") },
    ];
    if (signal.aborted) return stopped;
    if (JSON.stringify(messages).length > 60000) return blocked;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
    const reply = await send({ model: group.grant.model, messages, signal: deadline });
    if (signal.aborted) return stopped;
    if (!reply || deadline.aborted) return blocked;
    const answer = typeof reply.content === "string" ? reply.content.trim() : "";
    const reason = String(reply.finishReason || "").trim().toLowerCase();
    if (!reply.calls?.length && !/length|filter|truncat|limit|max_(output_)?tokens|tool_call|tool_use|function_call|incomplete|error|cancel|safety|blocked/.test(reason) && answer) {
      const clipped = answer.length > 4000;
      // Check the entire original reply before clipping. A heading followed
      // by a caveat or contradictory verdict cannot certify a clean result.
      const label = answer.replace(/^#{1,6}[ \t]+/, "").replace(/^(?:Verdict:|\*\*Verdict:\*\*)[ \t]+/, "");
      const clear = /^(?:CLEAR|\*\*CLEAR\*\*)\.?$/.test(label);
      const findings = /^(?:>[ \t]*)?(?:\*\*)?FINDINGS\b/.test(label);
      return { status: findings ? "review findings" :
        !clear || clipped || evidence.incomplete ? "review incomplete" : "review returned",
        body: (clipped ? text.clipped + "\n" : "") + text.result(answer.slice(0, 4000)) };
    }
  } catch { if (signal.aborted) return stopped; /* Never ask again on an ambiguous failure. */ }
  return { status: "review incomplete", body: text.failed };
}

module.exports = { fits, tooLarge, prepare, review };
