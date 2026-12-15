// @ts-check
"use strict";

const { COORDINATION: text } = require("./prompt.js");
const { normalizeLockPath, pathsOverlap } = require("./runs.js");
const { MAX_REPORT_CHARS } = require("./subagents.js");

// Extra space reserved BEFORE any worker starts, including when the token ratio is high.
const REPORT_CHARS = 9000;
const MAX_SAMPLES = 12;

/**
 * One explicit turn. Only the live Engine holds the grant, never a chat, fork or Resume.
 * @typedef {{task: string, context: string, model: string, review: boolean}} Grant
 * @typedef {{logical: string[], normalized: string[]}} Scope
 */

/** @param {Grant} grant @param {string} contract @param {any[]} parsed @param {number} room
 * @param {(paths: string[]) => Scope | null} resolve */
function prepare(grant, contract, parsed, room, resolve) {
  if (parsed.length < 2 || parsed.length > 3 || !contract.trim() || !grant.task.trim()
    || parsed.length * MAX_REPORT_CHARS + REPORT_CHARS > room) return null;
  const assignments = [];
  /** @type {Scope[]} */
  const scopes = [];
  /** @type {{logical: string, real: string}[]} */
  const all = [];
  for (const { args, problem, ignored } of parsed) {
    const { role, task, paths, mode } = args;
    if (problem || ignored?.length || mode !== "edit" || !role?.trim() || !task?.trim()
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
  if (before.length + after.length > 500000) return null;
  const a = before.split(/\r\n?|\n/), b = after.split(/\r\n?|\n/);
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  start = Math.max(0, start - 2);
  end = Math.max(0, end - 2);
  const old = a.slice(start, a.length - end).join("\n");
  const saved = b.slice(start, b.length - end).join("\n");
  return { startLine: start + 1, before: old.slice(0, 700), after: saved.slice(0, 1500),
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
    this.attempts = 0;
  }

  /** @param {any} change @param {{before:string, after:string}} [snapshot] */
  record(change, snapshot) {
    if (!this.grant.review || !change.path) return;
    const key = normalizeLockPath(change.path);
    // When a file was saved repeatedly, never present a superseded sample as
    // the final state. Missing earlier spans still count as an evidence gap.
    for (const previous of this.samples.keys()) {
      if (normalizeLockPath(previous.path) === key) this.samples.delete(previous);
    }
    if (!snapshot || this.attempts >= MAX_SAMPLES) return;
    this.attempts++;
    const sample = excerpt(snapshot.before, snapshot.after);
    if (sample) this.samples.set(change, sample);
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
      const changed = new Set();
      const changes = meta.changes || [];
      let unavailable = 0, clipped = 0;
      for (const change of changes) {
        const i = change.path ? scope.logical.indexOf(normalizeLockPath(change.path)) : -1;
        if (i < 0 || change.uncertain || change.moved || !change.targets?.[0]
          || scope.normalized[i] !== normalizeLockPath(change.targets[0])) { unavailable++; continue; }
        changed.add(paths[i]);
        if (!this.grant.review) continue;
        const sample = this.samples.get(change);
        if (!sample) { unavailable++; continue; }
        if (sample.clipped) clipped++;
        samples.push({ path: paths[i], ...sample });
      }
      const missing = paths.filter((p) => !changed.has(p));
      if (meta.failed || meta.partial || missing.length || unavailable || clipped) incomplete = true;
      return { assignment: index + 1, role: this.assignments[index].role, failed: !!meta.failed, partial: !!meta.partial,
        recorded: changes.length, missing, unavailable, clipped };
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
  if (signal.aborted || !evidence.samples.length) return blocked;
  try {
    const messages = [
      { role: "system", content: (await system()) + "\n\n" + text.reviewer },
      { role: "user", content: [group.plan, evidence.summary, JSON.stringify(evidence.samples)].join("\n\n") },
    ];
    if (signal.aborted || JSON.stringify(messages).length > 60000) return blocked;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
    const reply = await send({ model: group.grant.model, messages, signal: deadline });
    if (!reply || deadline.aborted) return blocked;
    const answer = String(reply.content || "").trim();
    const verdict = /^(?:\*\*)?(FINDINGS|INCOMPLETE|CLEAR)\b/.exec(answer)?.[1];
    if (!reply.calls?.length && reply.finishReason === "stop" && answer) {
      const clipped = answer.length > 4000;
      return { status: verdict === "FINDINGS" ? "review findings" :
        clipped || evidence.incomplete || verdict !== "CLEAR" ? "review incomplete" : "review returned",
        body: (clipped ? text.clipped + "\n" : "") + text.result(answer.slice(0, 4000)) };
    }
  } catch { /* Never ask again on an ambiguous failure. */ }
  return { status: "review incomplete", body: text.failed };
}

module.exports = { prepare, review };
