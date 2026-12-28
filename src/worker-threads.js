// @ts-check
"use strict";
// One window's completed Tool workers. Only the receipt travels with a chat.
// A receipt is a lookup hint. It never conveys permission to send or edit.
const crypto = require("node:crypto");
const { SUBAGENT } = require("./prompt.js");
const { normalizeLockPath } = require("./runs.js");
const path = require("node:path");

const QUERIES = new Set(["search", "find_files", "symbols", "problems", "changes"]);
const IDLE_MS = 2 * 60 * 60 * 1000;
const MAX_THREADS = 24;
const MAX_PER_CHAT = 6;
const MAX_CHARS = 160_000;
const MAX_VIEW_CHARS = 16_000;
const MAX_FILES = 24;
const MAX_BYTES = 2 * 1024 * 1024;

/**
 * @typedef {{shown:string, full:string, stamp:string, bytes:number}} FileVersion
 * @typedef {{logical:string[], normalized:string[], shown:string[]}} Scope
 * @typedef {{parent:any, tools:any, callId:string, bind:()=>string}} Context
 * @typedef {{at:number, hash:string, ids:string[], text:string}} View
 * @typedef {{id:string, parent:string, chain:string, binding:string, chat:any, role:string, task:string,
 *  scope:Scope|null, files:Map<string,FileVersion>, views:View[], expires:number, timer:ReturnType<typeof setTimeout>}} Thread
 */

/** @param {Context} ctx @param {any} [step] */
function binding(ctx, step) {
  try { return ctx.bind(step); } catch { return ""; }
}

/** @param {Context & {bindAsync?: (step?: any) => Promise<string>}} ctx @param {any} [step] */
async function bindingAsync(ctx, step) {
  try { return ctx.bindAsync ? await ctx.bindAsync(step) : ctx.bind(step); } catch { return ""; }
}

/** @param {string} root @param {string} file */
function inside(root, file) {
  return root === file || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** A new explicit grant must fit one old logical/physical pair. @param {Scope|null} old @param {Scope|null} next */
function covered(old, next) {
  if (!old || !next) return old === next;
  return !!next.logical.length && next.logical.every((file, i) => old.logical.some((root, j) =>
    inside(root, file) && inside(old.normalized[j], next.normalized[i])));
}

/** @param {Context} ctx @param {Map<string,FileVersion>} files @param {string} [applying] @param {any} [memo] */
function fresh(ctx, files, applying, memo) {
  try {
    const shared = memo || { reals: new Map(), walks: new Map(), rules: new Map() };
    for (const [name, old] of files) {
      const current = ctx.tools.workerVersion(name, undefined, applying, shared);
      if (!current || current.stamp !== old.stamp) return false;
    }
    return true;
  } catch { return false; }
}

/** Async counterpart of `fresh`, sharing one ephemeral resolution/rule memo across one freshness check with low concurrency.
 * @param {Context} ctx @param {Map<string,FileVersion>} files @param {any} [memo] */
async function freshAsync(ctx, files, memo) {
  try {
    const list = [...files.entries()];
    if (!list.length) return true;
    if (typeof ctx.tools.workerVersionAsync !== "function") return fresh(ctx, files, undefined, memo);
    const shared = memo || { reals: new Map(), walks: new Map(), rules: new Map() };
    let ok = true, cursor = 0;
    const workers = Math.min(3, list.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (ok && cursor < list.length) {
        const [name, old] = list[cursor++];
        const current = await ctx.tools.workerVersionAsync(name, undefined, undefined, shared);
        if (!current || current.stamp !== old.stamp) ok = false;
      }
    }));
    return ok;
  } catch { return false; }
}

// Every assignment contributed to this private conversation. Seeing only
// its most recent receipt would revive history after an earlier Delete.
/** @param {string} prior @param {string} callId */
function extend(prior, callId) {
  return crypto.createHash("sha256").update(JSON.stringify([prior, callId])).digest("hex");
}

/** @param {{parent:any}} ctx @param {string} id @param {string} chain */
function hasHistory(ctx, id, chain) {
  let seen = "";
  for (let i = ctx.parent.compaction?.through || 0; i < ctx.parent.messages.length; i++) {
    const m = ctx.parent.messages[i];
    if (m.role !== "tool" || m.meta?.worker !== id) continue;
    if (!m.tool_call_id || m.meta.failed || m.meta.undone || m.meta.changes?.some((/** @type {any} */ c) => c.undone)) return false;
    seen = extend(seen, m.tool_call_id);
  }
  return seen === chain;
}

class WorkerThreads {
  constructor() {
    /** @type {Map<string,Thread>} */
    this.entries = new Map();
    this.epoch = 0;
    // Remember only the position of a generic pool-loss notice, never its
    // surrounding chat. Keep it stable when this chat starts new workers.
    /** @type {Map<string,{at:number,last:number,receipt:string}>} */
    this.notices = new Map();
  }

  /** @param {string} id */
  drop(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  /** @param {string} [parent] */
  clear(parent) {
    if (!parent) { this.epoch++; this.notices.clear(); }
    else this.notices.delete(parent);
    for (const [id, entry] of this.entries) if (!parent || parent === entry.parent) this.drop(id);
  }

  /** Once hidden, do not reinsert a list near the start of a cached chat.
   * @param {string} parent */
  forgetViews(parent) {
    this.notices.delete(parent);
    for (const entry of this.entries.values()) if (entry.parent === parent) entry.views.length = 0;
  }

  /** Drop only histories affected by a successfully saved Edit or Delete.
   * @param {any} parent @param {number} [from] First affected message. */
  prune(parent, from = parent.messages.length) {
    const notice = this.notices.get(parent.id);
    if (notice && notice.at >= from) this.notices.delete(parent.id);
    for (const [id, entry] of this.entries) {
      if (entry.parent !== parent.id) continue;
      if (!hasHistory({ parent }, id, entry.chain)) this.drop(id);
      else entry.views = entry.views.filter(v => v.at < from);
    }
  }

  /** @param {Context} ctx @param {Thread} entry @param {string} key @param {any} [memo] */
  current(ctx, entry, key, memo) {
    if (ctx.parent.id !== entry.parent) return false;
    if (key && key === entry.binding && entry.expires > Date.now()
      && hasHistory(ctx, entry.id, entry.chain) && fresh(ctx, entry.files, undefined, memo)) return true;
    this.drop(entry.id);
    return false;
  }

  /** @param {Context} ctx @param {Thread} entry @param {string} key @param {any} [memo] */
  async currentAsync(ctx, entry, key, memo) {
    if (ctx.parent.id !== entry.parent) return false;
    const live = () => this.entries.get(entry.id) === entry && entry.expires > Date.now() && hasHistory(ctx, entry.id, entry.chain);
    const current = key && key === entry.binding && live() && await freshAsync(ctx, entry.files, memo);
    memo?.signal?.throwIfAborted();
    if (current && live()) return true;
    this.drop(entry.id);
    return false;
  }

  /** @param {Context} ctx @param {boolean} readOnly @param {boolean} hasAssist
   * @param {Map<number,string>} [prior] Earlier lists on this same cached route.
   * @param {{valid?:(step?:any)=>boolean|Promise<boolean>, replayOnly?:boolean}} [view] One parent's current request. */
  roster(ctx, readOnly, hasAssist, prior, view) {
    const rows = [];
    let key;
    const memo = { reals: new Map(), walks: new Map(), rules: new Map() };
    for (const entry of [...this.entries.values()].reverse()) {
      if (entry.parent !== ctx.parent.id) continue;
      if (entry.scope ? readOnly : hasAssist) { entry.views.length = 0; continue; }
      // Other chats and ineligible workers need no project or file reads.
      if (!this.current(ctx, entry, key ??= binding(ctx), memo)) continue;
      rows.push({ id: entry.id, mode: entry.scope ? "edit" : "read", role: entry.role,
        task: entry.task, files: [...entry.files.values()].map(f => f.shown),
        ...(entry.scope ? { paths: entry.scope.shown } : {}) });
    }
    return this._finishRoster(ctx, rows, readOnly, hasAssist, prior, view, false);
  }

  /** Async counterpart of `roster`, reusing the current step's prompt/location verification when uninterrupted.
   * @param {Context & {bindAsync?: (step?: any) => Promise<string>}} ctx @param {boolean} readOnly @param {boolean} hasAssist
   * @param {Map<number,string>} [prior] @param {{valid?:(step?:any)=>boolean|Promise<boolean>, replayOnly?:boolean}} [view] @param {any} [step] */
  async rosterAsync(ctx, readOnly, hasAssist, prior, view, step) {
    const rows = [];
    /** @type {string | undefined} */
    let key;
    /** @type {{reals: Map<string,string>, walks: Map<string,any>, rules: Map<string,any>, signal?:AbortSignal} | undefined} */
    let memo;
    for (const entry of [...this.entries.values()].reverse()) {
      if (entry.parent !== ctx.parent.id) continue;
      if (entry.scope ? readOnly : hasAssist) { entry.views.length = 0; continue; }
      if (key === undefined) {
        key = await bindingAsync(ctx, step);
        memo = { signal: step?.signal, reals: new Map(step?.homes || []), walks: new Map(), rules: new Map() };
      }
      const alreadyVerified = !!step?.verified?.has(entry.id) && key === step.verifiedKey
        && this.entries.get(entry.id) === entry;
      if (!alreadyVerified && !(await this.currentAsync(ctx, entry, key, memo))) continue;
      rows.push({ id: entry.id, mode: entry.scope ? "edit" : "read", role: entry.role,
        task: entry.task, files: [...entry.files.values()].map(f => f.shown),
        ...(entry.scope ? { paths: entry.scope.shown } : {}) });
    }
    return this._finishRoster(ctx, rows, readOnly, hasAssist, prior, view, true);
  }

  /** @param {Context & {bindAsync?: (step?: any) => Promise<string>}} ctx @param {any[]} rows
   * @param {boolean} readOnly @param {boolean} hasAssist @param {Map<number,string>|undefined} prior
   * @param {{valid?:(step?:any)=>boolean|Promise<boolean>, replayOnly?:boolean}|undefined} view @param {boolean} isAsync */
  _finishRoster(ctx, rows, readOnly, hasAssist, prior, view, isAsync) {
    // A loaded transcript can contain old IDs even when this window has no workers.
    if (!rows.length) {
      const messages = ctx.parent.messages;
      const last = messages.findLastIndex((/** @type {any} */ m) => m.meta?.worker);
      if (last < 0) return "";
      // Place this generic notice once after the last receipt. Moving it to
      // each new message would spoil the cached prefix on every follow-up.
      const note = SUBAGENT.roster([]);
      if (prior) {
        const at = messages.findIndex((/** @type {any} */ m, /** @type {number} */ i) =>
          i > last && i >= (ctx.parent.compaction?.through || 0) && m.role === "user");
        if (at >= 0) {
          this.notices.delete(ctx.parent.id);
          if (this.notices.size >= MAX_THREADS) this.notices.delete([...this.notices.keys()][0]);
          this.notices.set(ctx.parent.id, { at, last, receipt: messages[last].meta.worker });
          prior.set(at, note);
          return "";
        }
      }
      return note;
    }
    const ids = rows.map(r => r.id);
    // Recheck the displayed IDs on the next request. A successful sibling
    // can evict a worker or change a file, even during a batch of reads.
    if (view) view.valid = isAsync
      ? async (nextStep) => {
        const now = await bindingAsync(ctx, nextStep);
        const memo = { signal: nextStep?.signal, reals: new Map(nextStep?.homes || []), walks: new Map(), rules: new Map() };
        const verified = new Set();
        let all = true;
        for (const id of ids) {
          const entry = this.entries.get(id);
          if (entry && await this.currentAsync(ctx, entry, now, memo)) verified.add(id);
          else all = false;
        }
        if (nextStep) { nextStep.verified = verified; nextStep.verifiedKey = now; }
        return all;
      }
      : () => {
        const now = binding(ctx);
        const memo = { reals: new Map(), walks: new Map(), rules: new Map() };
        return ids.every(id => {
          const entry = this.entries.get(id);
          return !!entry && this.current(ctx, entry, now, memo);
        });
      };
    if (!prior && view?.replayOnly) return "";
    const text = SUBAGENT.roster(rows);
    if (prior) {
      // Preserve the append-only parent prefix across store refreshes. No list
      // is serialized. Replay only on the same turn, with every ID still live.
      const messages = ctx.parent.messages;
      const at = messages.findLastIndex((/** @type {any} */ m) => m.role === "user");
      const notice = this.notices.get(ctx.parent.id);
      // A pool can refill mid-turn. Replace the empty notice on that
      // message instead of sending two contradictory instructions.
      if (notice && notice.at === at && !view?.replayOnly) this.notices.delete(ctx.parent.id);
      else if (notice && notice.at >= (ctx.parent.compaction?.through || 0) && messages[notice.at]?.role === "user"
        && messages[notice.last]?.meta?.worker === notice.receipt) prior.set(notice.at, SUBAGENT.roster([]));
      const hash = (/** @type {number} */ at) => crypto.createHash("sha256")
        .update(JSON.stringify([readOnly, hasAssist, messages[at]?.content])).digest("hex");
      // A mid-task refresh replaces the list on the last user message.
      // Carry on and a refusal leave an eligible prior list in place.
      // A successful return can change a row just before a refusal.
      let size = 0;
      const retained = /** @type {View[]} */ ([]);
      for (const id of ids) {
        const entry = this.entries.get(id);
        if (!entry) continue;
        entry.views = entry.views.filter(v => {
          if (v.at < (ctx.parent.compaction?.through || 0) || messages[v.at]?.role !== "user"
            || (!view?.replayOnly && v.at === at && v.text !== text) || !v.ids.every(other => ids.includes(other)) || v.hash !== hash(v.at)) return false;
          prior.set(v.at, v.text);
          retained.push(v);
          size += v.text.length;
          return true;
        });
      }
      // Do not keep appending a list that the cached conversation already
      // contains. A rolling window would invalidate the same prefix every turn.
      const last = prior.size ? Math.max(...prior.keys()) : -1;
      const latest = prior.get(last);
      if (latest === text || view?.replayOnly) return "";
      if (size + text.length > MAX_VIEW_CHARS) {
        // If the last map still covers every eligible worker, rely on it
        // and the more recent assignments and receipts that follow it.
        const map = retained.find(v => v.at === last);
        if (map && map.ids.length === ids.length && ids.every(id => map.text.includes(JSON.stringify(id)))) return "";
        // New workers must be visible. Make room once, trimming the newest
        // lists first to preserve as much of the cached prefix as possible.
        for (const v of retained.sort((a, b) => b.at - a.at)) {
          prior.delete(v.at);
          size -= v.text.length;
          if (size + text.length <= MAX_VIEW_CHARS) break;
        }
        for (const id of ids) {
          const entry = this.entries.get(id);
          if (entry) entry.views = entry.views.filter(v => prior.has(v.at));
        }
      }
      if (at >= 0) this.entries.get(ids[0])?.views.push({ at, hash: hash(at), ids, text });
    }
    return text;
  }

  /** @param {Context} ctx @param {string} id @param {Scope|null} scope */
  match(ctx, id, scope) {
    const item = this.entries.get(id);
    return item && covered(item.scope, scope) && this.current(ctx, item, binding(ctx)) ? item : null;
  }

  /** Claim once after queueing. A failed continuation cannot leave the old copy available.
   * @param {Context} ctx @param {string|undefined} id @param {Scope|null} scope */
  start(ctx, id, scope) {
    const entry = id === undefined ? null : this.match(ctx, id, scope);
    if (id !== undefined && !entry) return null;
    if (entry) this.drop(entry.id);
    return new Assignment(this, ctx, scope, entry);
  }

  /** @param {Omit<Thread,"expires"|"timer">} value */
  keep(value) {
    const prior = [...this.entries.values()].filter(e => e.parent === value.parent);
    if (prior.length >= MAX_PER_CHAT) this.drop(prior[0].id);
    if (this.entries.size >= MAX_THREADS) this.drop([...this.entries.keys()][0]);
    const timer = setTimeout(() => this.drop(value.id), IDLE_MS);
    timer.unref?.();
    this.entries.set(value.id, { ...value, expires: Date.now() + IDLE_MS, timer });
  }
}

class Assignment {
  /** @param {WorkerThreads} pool @param {Context} ctx @param {Scope|null} scope @param {Thread|null} old */
  constructor(pool, ctx, scope, old) {
    this.pool = pool;
    this.ctx = ctx;
    this.epoch = pool.epoch;
    this.scope = old?.scope || scope;
    this.binding = old?.binding || binding(ctx);
    this.chat = old?.chat;
    this.chain = old?.chain || "";
    this.views = old?.views || [];
    this.id = old?.id || "w" + crypto.randomBytes(5).toString("hex");
    /** @type {Map<string,FileVersion>} */
    this.files = old?.files || new Map();
    this.track = !!this.binding;
  }

  /** Check reused evidence at the file lock, before saving and at the network boundary.
   * @param {string} [applying] Document just changed by our own validated editor operation. */
  valid(applying) {
    return !this.chat || (this.epoch === this.pool.epoch && this.binding === binding(this.ctx)
      && hasHistory(this.ctx, this.id, this.chain) && fresh(this.ctx, this.files, applying));
  }

  /** Stop checking only the file identities replaced by our own committed
   * operation. Other files are still checked even if we cannot keep this job.
   * @param {any} change */
  committed(change) {
    const paths = [change.path, ...(change.targets || []), ...(change.moved ? [change.from] : [])]
      .filter(Boolean).map(normalizeLockPath);
    for (const [key, old] of this.files) {
      if (paths.some(p => inside(p, normalizeLockPath(old.full)))) this.files.delete(key);
    }
    if (change.uncertain || change.moved || change.copied || change.removed) this.track = false;
  }

  /** Keep only versioned, local file evidence. A workspace query may help
   * discover a file, but it cannot establish which files are current.
   * @param {string} name @param {any} args @param {any} result @param {FileVersion|null} before */
  observe(name, args, result, before) {
    if (!this.track) return;
    if (!result?.failed && QUERIES.has(name) && !args.docs) {
      if (args.path) {
        try {
          const file = this.ctx.tools.resolve(args.path);
          if (file.builtin || (!file.inside && !this.ctx.tools.inScratch(file.full))) this.track = false;
        } catch { this.track = false; }
      }
      return;
    }
    const reading = name === "read_file";
    const after = reading ? undefined : result?.change?.after || result?.unchanged;
    if (result?.failed || (!reading && (!after || !["edit_file", "write_file"].includes(name)))) {
      this.track = false;
      return;
    }
    const version = this.ctx.tools.workerVersion(args.path, after);
    if (!version || (reading && (version.stamp !== before?.stamp || version.shown !== result.observed?.path))) {
      this.track = false;
      return;
    }
    // Replace a prior observation when the same file was saved using another spelling.
    for (const [key, v] of this.files) if (normalizeLockPath(v.full) === normalizeLockPath(version.full)) this.files.delete(key);
    this.files.set(args.path, version);
    if (this.files.size > MAX_FILES || [...this.files.values()].reduce((n,v) => n + v.bytes, 0) > MAX_BYTES) this.track = false;
  }

  /** @param {any} chat @param {string} role @param {string} task */
  finish(chat, role, task) {
    if (!this.track || !this.files.size || !this.ctx.callId || this.epoch !== this.pool.epoch
      || this.binding !== binding(this.ctx) || !fresh(this.ctx, this.files) || JSON.stringify(chat).length > MAX_CHARS) return "";
    // Do not replay stale directory listings, search snippets or diagnostics.
    // The parent already received its evidence from the original tool results.
    for (const m of chat.messages) if (m.role === "tool" && QUERIES.has(m.meta?.name)) {
      m.content = SUBAGENT.queryExpired;
      if (m.meta.keep) delete chat.agentsSeen;
      m.meta = { name: m.meta.name };
    }
    this.pool.keep({ id: this.id, parent: this.ctx.parent.id, chain: extend(this.chain, this.ctx.callId), binding: this.binding,
      chat, role, views: this.views, task: task.replace(/\s+/g, " ").trim().slice(0, 140), scope: this.scope, files: this.files });
    return this.id;
  }
}

module.exports = { WorkerThreads };
